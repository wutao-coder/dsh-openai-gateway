/**
 * The panel's host-side contract: merge a draft into the raw row configuration,
 * then validate it exactly as `apply` will.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { configView, mergeOpenAiApiConfig, resolveConfig } from "../lib/index.js";

const raw = () => ({ pathPrefix: "/v1", model: "default" });

test("merges edited text and normalizes the route prefix", () => {
	const next = mergeOpenAiApiConfig(raw(), { pathPrefix: "api/v2/", model: " gpt-x ", modelOverride: "model-a" });
	assert.equal(next.pathPrefix, "/api/v2");
	assert.equal(next.model, "gpt-x");
	assert.equal(next.modelOverride, "model-a");
	assert.equal(resolveConfig(next).pathPrefix, "/api/v2");
});

test("an empty edit removes the key instead of persisting a blank", () => {
	const next = mergeOpenAiApiConfig(raw(), { modelOverride: "" });
	assert.equal(Object.hasOwn(next, "modelOverride"), false);
	assert.equal(Object.hasOwn(next, "sessionMapPath"), false, "the deprecated path key is never persisted");
	// The legacy cwd key is accepted but ignored: workspaces are not configurable.
	assert.equal(resolveConfig({ cwd: "C:\\legacy" }).workspaceRoot, undefined);
	assert.equal(resolveConfig({ sessionMapPath: "C:\\elsewhere\\map.db" }).workspaceRoot, undefined);
	assert.equal(Object.hasOwn(resolveConfig({ sessionMapPath: "C:\\elsewhere\\map.db" }), "sessionMapPath"), false, "the map location is fixed, not configurable");
	assert.equal(Object.hasOwn(mergeOpenAiApiConfig(raw(), { cwd: "C:\\legacy" }), "workspaceRoot"), false);
	assert.throws(() => resolveConfig({ cwd: "" }), /deprecated/);
});

test("per-preset models are normalized, cleared and validated", () => {
	const next = mergeOpenAiApiConfig(raw(), { modelByPreset: { " code ": " model-b ", empty: "" } });
	assert.deepEqual(next.modelByPreset, { code: "model-b" }, "blank models drop their row");
	const resolved = resolveConfig(next);
	assert.deepEqual(resolved.modelByPreset, { code: "model-b" });
	assert.deepEqual(configView(resolved, true).modelByPreset, { code: "model-b" });
	// A draft that removes every row clears the whole map.
	assert.equal(Object.hasOwn(mergeOpenAiApiConfig({ ...raw(), modelByPreset: { code: "model-b" } }, { modelByPreset: {} }), "modelByPreset"), false);
	assert.deepEqual(resolveConfig({ modelByPreset: undefined }).modelByPreset, {});
	assert.throws(() => resolveConfig({ modelByPreset: [] }), /modelByPreset/);
	assert.throws(() => resolveConfig({ modelByPreset: { code: "" } }), /non-empty model/);
	assert.throws(() => mergeOpenAiApiConfig(raw(), { modelByPreset: "code=model" }), /modelByPreset/);
	assert.throws(() => mergeOpenAiApiConfig(raw(), { modelByPreset: { code: 5 } }), /字符串/);
});

test("API keys are replaced wholesale or cleared, never merged blindly", () => {
	assert.deepEqual(mergeOpenAiApiConfig(raw(), { apiKeys: [" a ", "", "b"] }).apiKeys, ["a", "b"]);
	assert.equal(Object.hasOwn(mergeOpenAiApiConfig({ ...raw(), apiKeys: ["a"] }, { apiKeys: [] }), "apiKeys"), false);
	assert.equal(Object.hasOwn(mergeOpenAiApiConfig({ ...raw(), apiKeys: ["a"] }, { clearApiKeys: true }), "apiKeys"), false);
	// A key edit wins over the clear flag, so a draft cannot silently drop keys.
	const both = mergeOpenAiApiConfig({ ...raw(), apiKeys: ["a"] }, { clearApiKeys: true, apiKeys: ["b"] });
	assert.deepEqual(both.apiKeys, ["b"]);
});

test("size, origins and paths are normalized before validation", () => {
	const next = mergeOpenAiApiConfig(raw(), { maxBodyBytes: "1048576", allowedOrigins: [" https://a.test ", ""] });
	assert.equal(next.maxBodyBytes, 1048576);
	assert.deepEqual(next.allowedOrigins, ["https://a.test"]);
	assert.deepEqual(mergeOpenAiApiConfig(next, { allowedOrigins: [] }).allowedOrigins, undefined);
	assert.equal(Object.hasOwn(mergeOpenAiApiConfig(next, { maxBodyBytes: null }), "maxBodyBytes"), false);
});

test("the page appends and removes keys without ever replacing the array", () => {
	const withKeys = { ...raw(), apiKeys: ["a", "b", "c"] };
	assert.deepEqual(mergeOpenAiApiConfig(withKeys, { apiKeysAdd: ["d"] }).apiKeys, ["a", "b", "c", "d"]);
	assert.deepEqual(mergeOpenAiApiConfig(withKeys, { apiKeysAdd: ["a"] }).apiKeys, ["a", "b", "c"], "re-adding a key collapses");
	assert.deepEqual(mergeOpenAiApiConfig(withKeys, { apiKeysRemove: [1] }).apiKeys, ["a", "c"]);
	assert.deepEqual(mergeOpenAiApiConfig(withKeys, { apiKeysRemove: [0, 2], apiKeysAdd: ["d"] }).apiKeys, ["b", "d"]);
	assert.throws(() => mergeOpenAiApiConfig(withKeys, { apiKeysRemove: [3] }), /索引越界/);
	assert.throws(() => mergeOpenAiApiConfig(withKeys, { apiKeysRemove: [-1] }), /非负整数/);
	assert.throws(() => mergeOpenAiApiConfig(withKeys, { apiKeysAdd: [{}] }), /apiKeysAdd/);
	assert.equal(Object.hasOwn(mergeOpenAiApiConfig(withKeys, { apiKeysRemove: [0, 1, 2] }), "apiKeys"), false, "removing every key disables auth");
	assert.equal(mergeOpenAiApiConfig(withKeys, { clearApiKeys: true, apiKeysRemove: [9] }).apiKeys, undefined, "a clear subsumes stale removals");
});

test("invalid drafts fail with a message the panel can render", () => {
	assert.throws(() => mergeOpenAiApiConfig(raw(), { streamProgress: "yes" }), /streamProgress/);
	assert.equal(mergeOpenAiApiConfig(raw(), { streamProgress: false }).streamProgress, false);
	assert.throws(() => mergeOpenAiApiConfig(raw(), { sessionMapMax: -1 }), /会话映射容量/);
	assert.equal(mergeOpenAiApiConfig(raw(), { sessionMapMax: 0 }).sessionMapMax, 0, "0 disables size-based eviction");
	assert.equal(mergeOpenAiApiConfig(raw(), { sessionMapMax: " 3000 " }).sessionMapMax, 3000);
	assert.equal(mergeOpenAiApiConfig(raw(), { sessionMapTtlDays: 7.5 }).sessionMapTtlDays, 7.5);
	assert.throws(() => mergeOpenAiApiConfig(raw(), { sessionMapTtlDays: -1 }), /过期天数/);
	assert.equal(resolveConfig({ sessionMapTtlDays: undefined }).sessionMapTtlDays, 0, "no ttl by default");
	assert.throws(() => mergeOpenAiApiConfig(raw(), { pathPrefix: "" }), /路由前缀不能为空/);
	assert.throws(() => mergeOpenAiApiConfig(raw(), { maxBodyBytes: 10 }), /请求体上限/);
	assert.throws(() => mergeOpenAiApiConfig(raw(), { apiKeys: "abc" }), /apiKeys/);
	assert.throws(() => mergeOpenAiApiConfig(raw(), { pathPrefix: 5 }), /pathPrefix/);
	assert.throws(() => resolveConfig({ workspaceRoot: "C:\\x" }), /unknown key/, "workspace keys are gone from the schema");
	// Clearing the model field returns it to the advertised default.
	assert.equal(resolveConfig(mergeOpenAiApiConfig(raw(), { model: "" })).model, "default");
	assert.throws(() => resolveConfig({ ...raw(), extra: true }), /unknown key/);
});

test("the view exposes key hints and counts, never the keys", () => {
	const view = configView(resolveConfig({ ...raw(), apiKeys: ["sk-1234567890abcd", "sk-0987654321zyxw"] }), true);
	assert.equal(view.apiKeyCount, 2);
	assert.deepEqual(view.apiKeyEntries, [{ index: 0, hint: "…abcd" }, { index: 1, hint: "…zyxw" }]);
	assert.equal(JSON.stringify(view).includes("sk-"), false);
	assert.equal(view.canSave, true);
	assert.equal(view.dataDir.endsWith("openai-gateway"), true);
});
