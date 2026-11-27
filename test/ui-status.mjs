/** Registration contract only; authentication remains the real Host's job. */
import assert from "node:assert/strict";
import test from "node:test";
import { mountUiStatus } from "../lib/ui-status.js";

const config = { pathPrefix: "/v1", model: "default", apiKeys: [] };
const server = { port: 57781, getOrigin() { return `http://127.0.0.1:${this.port}`; } };
const expected = { schemaVersion: 1, pathPrefix: "/v1", model: "default", authRequired: false, listenerOrigin: server.getOrigin(), listenPort: server.port };
const forbidden = new Proxy({}, { get() { throw new Error("private value accessed"); } });
const view = {
	schemaVersion: 1,
	pathPrefix: "/v1",
	model: "default",
	modelOverride: "",
	workspaceBase: "C:\\home\\.dsh\\openai-gateway\\workspaces",
	sessionMapDb: "/home/.dsh/openai-gateway/session-map.db",
	streamProgress: true,
	maxBodyBytes: 33554432,
	allowedOrigins: [],
	apiKeyCount: 0,
	apiKeyHints: [],
	canSave: true,
};

/** A control stub whose calls are recorded for the route tests. */
function control(overrides = {}) {
	return { read: () => view, save: async () => view, ...overrides };
}

function install(settings = config, listener = server, handlers = control()) {
	let activate;
	const handle = {};
	const routes = [];
	const result = mountUiStatus({
		inject(keys, callback) {
			assert.deepEqual(keys, ["connection"]);
			activate = callback;
			return handle;
		},
		get agents() { throw new Error("must not call agents"); },
		effect() { throw new Error("Connection owns disposal"); },
	}, settings, listener, handlers);
	assert.equal(result, handle);
	const scope = { connection: { fetch: { register(value) {
		routes.push(value);
		return () => {
			const index = routes.indexOf(value);
			if (index >= 0) routes.splice(index, 1);
		};
	} } } };
	assert.equal(routes.length, 0, "registration waits for Connection");
	assert.equal(activate(scope), undefined, "do not return a second disposer");
	return { routes, activate, at: (path) => routes.find((route) => route.path === path) };
}

async function read(route) {
	const response = await route.fetch(new Request(`http://127.0.0.1${route.path}`, { method: "GET" }));
	assert.equal(response.status, 200);
	assert.equal(response.headers.get("cache-control"), "no-store");
	assert.equal(response.headers.get("x-content-type-options"), "nosniff");
	assert.match(response.headers.get("content-type"), /^application\/json/);
	return response.json();
}

function post(route, body) {
	const request = new Request("http://127.0.0.1/api/openai-gateway/config", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: typeof body === "string" ? body : JSON.stringify(body),
	});
	return route.fetch(request);
}

test("registers the status descriptor and the configuration route", () => {
	const { routes, at } = install();
	assert.equal(routes.length, 2);
	const status = at("/api/openai-gateway/status");
	assert.deepEqual(Object.keys(status).sort(), ["fetch", "methods", "path", "requestBody"]);
	assert.deepEqual(status.methods, ["GET"]);
	assert.equal(status.requestBody, "buffered");
	const editor = at("/api/openai-gateway/config");
	assert.deepEqual(editor.methods, ["GET", "POST"]);
	assert.equal(editor.requestBody, "buffered");
});

test("status stays a six-field descriptor", async () => {
	const { at } = install();
	assert.deepEqual(await read(at("/api/openai-gateway/status")), expected);
});

test("never reads key contents or serializes private configuration", async () => {
	const settings = new Proxy({ ...config, pathPrefix: "/custom", model: "custom", apiKeys: new Proxy([], {
		get(_, key) { if (key === "length") return 1; throw new Error("key contents accessed"); },
	}) }, {
		get(target, key) { if (Object.hasOwn(target, key)) return target[key]; throw new Error("private config accessed"); },
	});
	const { at } = install(settings);
	assert.deepEqual(await read(at("/api/openai-gateway/status")), { ...expected, pathPrefix: "/custom", model: "custom", authRequired: true });
});

test("reads live ports with the correct getOrigin receiver", async () => {
	const listener = { port: undefined, getOrigin() {
		assert.equal(this, listener);
		if (!this.port) throw new Error("not bound");
		return `http://127.0.0.1:${this.port}`;
	} };
	const { at } = install(config, listener);
	for (const port of [undefined, 60123, 60124]) {
		listener.port = port;
		assert.deepEqual(await read(at("/api/openai-gateway/status")), { ...expected, listenPort: port ?? null, listenerOrigin: port ? listener.getOrigin() : null });
	}
});

test("missing or unusable listener origins stay null", async () => {
	for (const listener of [{}, { port: 0 }, { getOrigin: null }, { getOrigin() { throw new Error(); } }, { getOrigin() {} }]) {
		assert.deepEqual(await read(install(config, listener).at("/api/openai-gateway/status")), { ...expected, listenerOrigin: null, listenPort: listener.port ?? null });
	}
});

test("unsupported Host faces skip without reading config or agents", () => {
	for (const ctx of [undefined, null, {}, { inject: null }]) assert.equal(mountUiStatus(ctx, forbidden, forbidden, control()), undefined);
	for (const scoped of [{}, { connection: {} }, { connection: { fetch: {} } }]) {
		mountUiStatus({ inject(keys, callback) { assert.equal(callback(scoped), undefined); } }, forbidden, forbidden, control());
	}
});

test("replacement scopes own registration and cleanup, not the plugin", () => {
	const { activate } = install();
	for (let replacement = 0; replacement < 2; replacement++) {
		let live = 0;
		const scope = { connection: { fetch: { register() {
			live += 1;
			return () => { live -= 1; };
		} } } };
		assert.equal(activate(scope), undefined);
		assert.equal(live, 2);
	}
});

test("GET returns the host view and surfaces read failures", async () => {
	const { at } = install(config, server, control());
	assert.deepEqual(await read(at("/api/openai-gateway/config")), view);

	const failing = install(config, server, control({ read() { throw new Error("读取被拒绝"); } }));
	const response = await failing.at("/api/openai-gateway/config").fetch(new Request("http://127.0.0.1/api/openai-gateway/config", { method: "GET" }));
	assert.equal(response.status, 500);
	assert.deepEqual(await response.json(), { error: "读取被拒绝" });
});

test("POST rejects malformed bodies before touching the host", async () => {
	const seen = [];
	const handlers = control({ save: async (patch) => { seen.push(patch); return view; } });
	const { at } = install(config, server, handlers);
	assert.equal((await post(at("/api/openai-gateway/config"), "{")).status, 400);
	assert.equal((await post(at("/api/openai-gateway/config"), "[]")).status, 400);
	assert.equal((await post(at("/api/openai-gateway/config"), "null")).status, 400);
	assert.deepEqual(seen, []);
});

test("POST forwards a patch and reports host rejection", async () => {
	const seen = [];
	const ok = install(config, server, control({ save: async (patch) => { seen.push(patch); return { ...view, model: patch.model }; } }));
	const stored = await post(ok.at("/api/openai-gateway/config"), { model: "next" });
	assert.equal(stored.status, 200);
	assert.deepEqual(await stored.json(), { ...view, model: "next" });
	assert.deepEqual(seen, [{ model: "next" }]);

	const rejected = install(config, server, control({ save: async () => { throw new Error("配置项 model 不能为空"); } }));
	const refused = await post(rejected.at("/api/openai-gateway/config"), { model: "" });
	assert.equal(refused.status, 400);
	assert.deepEqual(await refused.json(), { error: "配置项 model 不能为空" });
});
