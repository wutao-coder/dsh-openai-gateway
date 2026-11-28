/**
 * The panel's host-side contract: merge a draft into the raw row configuration,
 * then validate it exactly as `apply` will.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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

test("API keys are hashed into a map on arrival, replaced wholesale or cleared", () => {
	// Plaintext additions are hashed immediately; storage is a hash->hint map.
	const added = mergeOpenAiApiConfig(raw(), { apiKeysAdd: [" one ", "", "two"] });
	assert.equal(Object.hasOwn(added, "apiKeys"), false);
	assert.equal(Object.keys(added.apiKeyMap).length, 2);
	assert.deepEqual(Object.values(added.apiKeyMap), ["…one", "…two"]);
	assert.deepEqual(resolveConfig(added).apiKeyMap, added.apiKeyMap);
	// Re-adding the same plaintext collapses into the existing hash.
	const deduped = mergeOpenAiApiConfig(added, { apiKeysAdd: ["one"] });
	assert.equal(Object.keys(deduped.apiKeyMap).length, 2);
	// Whole-array replacement rebuilds the map; empty clears it.
	const replaced = mergeOpenAiApiConfig(added, { apiKeys: [" b ", "c"] });
	assert.deepEqual(Object.values(replaced.apiKeyMap), ["…b", "…c"]);
	assert.equal(Object.keys(replaced.apiKeyMap).length, 2);
	assert.equal(Object.hasOwn(mergeOpenAiApiConfig({ ...raw(), apiKeyMap: { a: "x" } }, { apiKeys: [] }), "apiKeyMap"), false);
	assert.equal(Object.hasOwn(mergeOpenAiApiConfig({ ...raw(), apiKeyMap: { a: "x" } }, { clearApiKeys: true }), "apiKeyMap"), false);
	// A key edit wins over the clear flag, so a draft cannot silently drop keys.
	const both = mergeOpenAiApiConfig({ ...raw(), apiKeyMap: { a: "…a" } }, { clearApiKeys: true, apiKeys: ["b"] });
	assert.equal(Object.keys(both.apiKeyMap).length, 1);
	assert.equal(JSON.stringify(Object.values(both.apiKeyMap)).includes("…b"), true);
});

test("size, origins and paths are normalized before validation", () => {
	const next = mergeOpenAiApiConfig(raw(), { maxBodyBytes: "1048576", allowedOrigins: [" https://a.test ", ""] });
	assert.equal(next.maxBodyBytes, 1048576);
	assert.deepEqual(next.allowedOrigins, ["https://a.test"]);
	assert.deepEqual(mergeOpenAiApiConfig(next, { allowedOrigins: [] }).allowedOrigins, undefined);
	assert.equal(Object.hasOwn(mergeOpenAiApiConfig(next, { maxBodyBytes: null }), "maxBodyBytes"), false);
});

test("key removal is keyed by hash and plaintext never persists", () => {
	const withKeys = resolveConfig({ apiKeys: ["a", "b", "c"] });
	const hashes = Object.keys(withKeys.apiKeyMap);
	const draft = { apiKeyMap: withKeys.apiKeyMap };
	const removed = mergeOpenAiApiConfig(draft, { apiKeysRemove: [hashes[1]] });
	assert.deepEqual(Object.keys(removed.apiKeyMap), [hashes[0], hashes[2]]);
	const cleared = mergeOpenAiApiConfig(draft, { apiKeysRemove: hashes });
	assert.equal(Object.hasOwn(cleared, "apiKeyMap"), false, "removing every key disables auth");
	assert.throws(() => mergeOpenAiApiConfig(draft, { apiKeysRemove: ["zzz"] }), /SHA-256/);
	assert.throws(() => mergeOpenAiApiConfig(draft, { apiKeysRemove: [42] }), /SHA-256/);
	assert.equal(JSON.stringify(mergeOpenAiApiConfig(draft, { apiKeysAdd: ["sk-shhh-secret"] })).includes("sk-shhh-secret"), false, "plaintext never persists");
});

test("legacy key configs migrate into the map at load time", () => {
	// Plaintext keys.
	const fromPlaintext = resolveConfig({ apiKeys: [" sk-legacy ", "sk-two"] });
	const plaintextHashes = Object.keys(fromPlaintext.apiKeyMap);
	assert.equal(plaintextHashes.length, 2);
	assert.deepEqual(Object.values(fromPlaintext.apiKeyMap), ["sk-l…gacy", "…-two"]);
	assert.equal(Object.hasOwn(fromPlaintext, "apiKeys"), false);
	// Old hash-array format (with and without hints).
	const fromArrays = resolveConfig({ apiKeyHashes: ["b".repeat(64), "c".repeat(64)], apiKeyHints: ["hint-b"] });
	assert.deepEqual(fromArrays.apiKeyMap, { ["b".repeat(64)]: "hint-b", ["c".repeat(64)]: "••••" });
	assert.throws(() => resolveConfig({ apiKeyHashes: ["nope"] }), /SHA-256/, "invalid hash arrays are rejected");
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
	const sha = (text) => createHash("sha256").update(text).digest("hex");
	const view = configView(resolveConfig({ ...raw(), apiKeys: ["sk-1234567890abcd", "sk-0987654321zyxw"] }), true);
	assert.equal(view.apiKeyCount, 2);
	assert.deepEqual(view.apiKeyEntries, [
		{ hash: sha("sk-1234567890abcd"), hint: "sk-1…abcd" },
		{ hash: sha("sk-0987654321zyxw"), hint: "sk-0…zyxw" },
	]);
	// Hints legitimately carry the first/last 4 chars; the FULL plaintext keys must not appear.
	assert.equal(JSON.stringify(view).includes("sk-1234567890abcd"), false);
	assert.equal(JSON.stringify(view).includes("sk-0987654321zyxw"), false);
	assert.equal(view.canSave, true);
	assert.equal(view.dataDir.endsWith("openai-gateway"), true);
});
