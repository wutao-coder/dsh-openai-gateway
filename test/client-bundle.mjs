/**
 * Contract tests for the generated browser bundle.
 *
 * The harness loads `lib/client.js` as a classic script that only registers a
 * lazy-CJS factory, so these tests run the artifact against a stub loader, a
 * stub document, and a small stateful React stand-in. They prove the
 * registration shape and the states the settings page actually reaches — not
 * layout or paint, which need a real browser.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const SOURCE = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");

const DESCRIPTOR = { schemaVersion: 1, pathPrefix: "/v1", model: "default", authRequired: false, listenerOrigin: "http://127.0.0.1:57781", listenPort: 57781 };

const CONFIG = {
	schemaVersion: 1,
	pathPrefix: "/v1",
	model: "default",
	modelOverride: "",
	workspaceBase: "C:\\work",
	dataDir: "C:\\Users\\me\\.dsh\\openai-gateway",
	streamProgress: true,
	maxBodyBytes: 32 * 1024 * 1024,
	allowedOrigins: [],
	apiKeyCount: 1,
	apiKeyEntries: [{ hash: "hash-0230", hint: "…0230" }],
	presets: [{ id: "standard", name: "" }, { id: "code", name: "Code" }],
	canSave: true,
};

/** Resolve function and class components the way React would. */
function renderTree(node) {
	if (node === null || typeof node !== "object") return node;
	if (typeof node.type === "function") {
		const isClass = typeof node.type.prototype?.render === "function";
		return renderTree(isClass ? new node.type(node.props).render() : node.type(node.props));
	}
	return { ...node, children: (node.children ?? []).map(renderTree) };
}

function findNode(node, matches) {
	if (node === null || typeof node !== "object") return null;
	if (matches(node)) return node;
	for (const child of node.children ?? []) {
		const found = findNode(child, matches);
		if (found) return found;
	}
	return null;
}
const findByClass = (node, name) => findNode(node, (item) => item.props?.className?.split(/\s+/).includes(name));
const findTag = (node, tag) => findNode(node, (item) => item.type === tag);
const findById = (node, id) => findNode(node, (item) => item.props?.id === id);

/** Collect every string in a rendered tree. */
function textOf(node) {
	if (typeof node === "string") return [node];
	if (node === null || typeof node !== "object") return [];
	return (node.children ?? []).flatMap(textOf);
}

/** A button whose visible text equals `label`. */
function findButton(node, label) {
	return findNode(node, (item) => item.type === "button" && textOf(item).join("") === label);
}

/** Every node matching `matches`, in document order. */
function findAllBy(node, matches) {
	const found = [];
	const walk = (item) => {
		if (item === null || typeof item !== "object") return;
		if (matches(item)) found.push(item);
		for (const child of item.children ?? []) walk(child);
	};
	walk(node);
	return found;
}

const byPlaceholder = (node, text) => findAllBy(node, (item) => item.props?.placeholder === text);

/**
 * A stateful, effect-running React stand-in.
 *
 * Hooks keep their slots across renders and `settle()` runs each effect once, so
 * a test can observe what the page becomes after its reads resolve — the
 * behaviour that regressed twice during development.
 *
 * @param options - `status`/`body` shape the status route, `config` shapes the
 *   configuration read, `save` shapes the write answer, `modelsStatus` shapes
 *   the `/models` probe.
 */
function createHarness(options = {}) {
	const hooks = [];
	const effects = [];
	const ranEffects = new Set();
	const cleanups = [];
	let cursor = 0;
	let component = null;
	const registrations = [];
	const injected = [];

	class Component {
		constructor(props) {
			this.props = props ?? {};
			this.state = {};
		}
	}

	const React = {
		Component,
		Fragment: Symbol("Fragment"),
		createElement: (type, props, ...children) => {
			// React flattens nested child arrays; the traversal below assumes it.
			const flat = children.flat(1);
			return {
				type,
				props: { ...(props ?? {}), children: flat.length === 0 ? undefined : (flat.length === 1 ? flat[0] : flat) },
				children: flat,
			};
		},
		useState(initial) {
			const slot = cursor++;
			if (hooks[slot] === undefined) {
				hooks[slot] = {
					value: typeof initial === "function" ? initial() : initial,
					set: () => {},
				};
				hooks[slot].set = (next) => {
					hooks[slot].value = typeof next === "function" ? next(hooks[slot].value) : next;
				};
			}
			return [hooks[slot].value, hooks[slot].set];
		},
		useRef(initial) {
			const slot = cursor++;
			hooks[slot] ??= { value: { current: initial } };
			return hooks[slot].value;
		},
		useEffect(effect) {
			effects[cursor++] = effect;
		},
	};

	const styles = [];
	const document = {
		getElementById: () => null,
		createElement: () => ({ id: "", textContent: "" }),
		head: { appendChild: (element) => styles.push(element) },
		addEventListener: () => {},
		removeEventListener: () => {},
		execCommand: () => false,
	};
	const calls = [];
	const response = (status, body) => ({ ok: status === 200, status, headers: { get: () => "application/json" }, json: async () => body });
	const window = {
		__ModuleLoader__: { load: (value) => { component = value; } },
		location: { href: "http://127.0.0.1:57781/", origin: "http://127.0.0.1:57781" },
		fetch: async (url, init = {}) => {
			const href = String(url);
			calls.push({ url: href, method: init.method ?? "GET", body: init.body });
			if (href.endsWith("/api/openai-gateway/status")) return response(options.status ?? 200, options.body ?? DESCRIPTOR);
			if (href.endsWith("/api/openai-gateway/config")) {
				if ((init.method ?? "GET") === "POST") {
					const save = options.save ?? { status: 200, body: CONFIG };
					return response(save.status, save.body);
				}
				const read = options.config ?? { status: 200, body: CONFIG };
				return response(read.status, read.body);
			}
			if (href.endsWith("/v1/models")) return response(options.modelsStatus ?? 200, { object: "list", data: [{ id: "default" }] });
			return response(404, null);
		},
	};

	// eslint-disable-next-line no-new-func -- the artifact is a classic script, by contract.
	new Function("window", "document", SOURCE)(window, document);

	const harness = {
		registration: component,
		styles,
		window,
		calls,
		injected,
		registrations,
		section: (name) => registrations.find((entry) => entry.name === name),
		render() {
			cursor = 0;
			return renderTree(harness.component()({}));
		},
		component() {
			return registrations.find((entry) => entry.name === "settings.section")?.value;
		},
		/** Run each effect once, let its async work land, then re-render. */
		async settle() {
			this.render();
			for (let slot = 0; slot < effects.length; slot++) {
				if (ranEffects.has(slot) || typeof effects[slot] !== "function") continue;
				ranEffects.add(slot);
				cleanups.push(effects[slot]());
			}
			await new Promise((resolve) => setTimeout(resolve, 40));
			return this.render();
		},
	};

	const mod = harness.registration.factory((id) => {
		assert.equal(id, "react", "React is the only shared module the bundle needs");
		return React;
	});
	mod.apply({
		slots: {
			inject: (name, callback) => { injected.push(name); return callback(); },
			register: (slotOptions, value) => {
				registrations.push({ name: slotOptions.name, slotOptions, value });
				return () => {};
			},
		},
	});
	return harness;
}

test("the artifact is a classic script that only registers a factory", () => {
	assert.equal(/^import\b/m.test(SOURCE), false);
	assert.equal(/^export\b/m.test(SOURCE), false);
	const styles = [];
	let registration = null;
	const document = { getElementById: () => null, createElement: () => ({ id: "", textContent: "" }), head: { appendChild: (element) => styles.push(element) } };
	const window = { __ModuleLoader__: { load: (value) => { registration = value; } } };
	// eslint-disable-next-line no-new-func -- the artifact is a classic script, by contract.
	new Function("window", "document", SOURCE)(window, document);
	assert.notEqual(registration, null);
	assert.equal(registration.id, "dsh-openai-gateway");
	assert.equal(typeof registration.factory, "function");
	assert.equal(styles.length, 0, "styles must be injected at materialization, not at registration");
});

test("the factory injects the stylesheet once and returns the plugin body", () => {
	const harness = createHarness();
	assert.equal(harness.styles.length, 1);
	assert.equal(harness.styles[0].id, "dsh-openai-gateway-styles");
	assert.match(harness.styles[0].textContent, /\.dsh-openai-settings\s*\{/);
	assert.match(harness.styles[0].textContent, /\.dsh-openai-card\s*\{/);
	assert.match(harness.styles[0].textContent, /prefers-reduced-motion/);
});

test("apply registers one settings page and its navigation icon", () => {
	const harness = createHarness();
	assert.deepEqual(harness.injected, ["settings.section", "settings.section.icon"]);
	const section = harness.section("settings.section");
	assert.equal(section.slotOptions.id, "openai-gateway");
	assert.equal(section.slotOptions.order, 12);
	assert.equal(typeof section.slotOptions.label, "function", "the shell re-reads a thunk label");
	assert.equal(section.slotOptions.label(), "API 接入");
	assert.equal(harness.section("settings.section.icon").slotOptions.id, "openai-gateway");
	assert.equal(harness.registrations.some((entry) => entry.name === "sidebar.footer.action"), false, "the sidebar row moved into Settings");
	assert.equal(typeof harness.component(), "function");
});

test("the page opens with both blocks and their loading copy", () => {
	const page = createHarness().render();
	assert.equal(page.type, "section");
	assert.equal(page.props.className, "dsh-openai-settings");
	const text = textOf(page).join("\n");
	assert.match(text, /API 接入/);
	assert.match(text, /接入信息/);
	assert.match(text, /配置/);
	assert.equal(findById(page, "dsh-openai-base").props.placeholder, "读取中…");
	assert.equal(text.includes("正在检测…"), true);
	assert.equal(text.includes("读取配置中…"), true);
});

test("a settled page shows the address, the probe and the editable fields", async () => {
	const harness = createHarness();
	const settled = await harness.settle();
	const text = textOf(settled).join("\n");

	assert.equal(text.includes("无法读取接入信息"), false, "a 200 answer must not be reported as a failure");
	assert.match(text, /http:\/\/127\.0\.0\.1:57781\/v1/, "the base URL is the whole point of the page");
	assert.equal(findById(settled, "dsh-openai-base").props.value, "http://127.0.0.1:57781/v1");
	assert.match(text, /免鉴权 · 未设置 Key/);
	assert.match(text, /接口可用/);
	assert.equal(text.includes("未找到接口路径"), false);
	assert.equal(findButton(settled, "检测"), null, "a working surface needs no re-check button");

	// The examples block names each endpoint the caller can use.
	assert.match(text, /POST http:\/\/127\.0\.0\.1:57781\/v1\/chat\/completions/);
	assert.match(text, /POST http:\/\/127\.0\.0\.1:57781\/v1\/responses/);

	// And the configuration half is populated from the host view.
	assert.equal(findById(settled, "dsh-openai-cfg-prefix").props.value, "/v1");
	assert.deepEqual(findAllBy(settled, (item) => item.props?.className === "dsh-openai-preset").map((chip) => chip.children[0]), ["standard", "code"]);
	assert.equal(findById(settled, "dsh-openai-cfg-ws-root"), null, "workspaces are not configurable");
	assert.match(text, /…0230/);
	assert.equal(findByClass(settled, "dsh-openai-keyitem").children.length, 2, "hint + delete control");
	assert.equal(text.includes("已配置 1 个"), false, "the count line is gone; the list speaks for itself");
	assert.notEqual(findButton(settled, "保存"), null);
	assert.equal(findButton(settled, "保存").props.disabled, false);
});

test("a refused descriptor read is explained with a retry", async () => {
	const harness = createHarness({ status: 401 });
	const settled = await harness.settle();
	const text = textOf(settled).join("\n");
	assert.match(text, /无法读取接入信息：宿主要求已认证的页面（401）/);
	assert.match(text, /\/api\/openai-gateway\/status/);
	assert.notEqual(findButton(settled, "重试"), null);
});

test("a refused configuration read does not take the connection card down with it", async () => {
	const harness = createHarness({ config: { status: 401, body: null } });
	const settled = await harness.settle();
	const text = textOf(settled).join("\n");
	assert.match(text, /无法读取配置：宿主要求已认证的页面（401）/);
	assert.match(text, /接口可用/, "the connection card still works");
	assert.notEqual(findButton(settled, "重试"), null);
});

test("an unanswered surface keeps a re-check button", async () => {
	const harness = createHarness({ modelsStatus: 404 });
	const settled = await harness.settle();
	assert.match(textOf(settled).join("\n"), /未找到接口路径/);
	assert.notEqual(findButton(settled, "检测"), null);
});

test("a key-protected surface counts as healthy", async () => {
	const harness = createHarness({ modelsStatus: 401 });
	const settled = await harness.settle();
	assert.match(textOf(settled).join("\n"), /接口可达 · 需要 API Key/);
	assert.equal(findButton(settled, "检测"), null);
});

test("a malformed descriptor is reported rather than rendered", async () => {
	const harness = createHarness({ body: { schemaVersion: 9 } });
	const settled = await harness.settle();
	assert.match(textOf(settled).join("\n"), /无法读取接入信息：宿主返回的状态格式无法识别/);
});

test("saving posts the draft patch and reports the reload", async () => {
	const harness = createHarness();
	const settled = await harness.settle();
	const save = findButton(settled, "保存");
	save.props.onClick();
	await new Promise((resolve) => setTimeout(resolve, 20));
	const after = harness.render();
	const post = harness.calls.find((call) => call.method === "POST");
	assert.notEqual(post, undefined, "the save button must reach the host");
	assert.equal(post.url, "http://127.0.0.1:57781/api/openai-gateway/config");
	const patch = JSON.parse(post.body);
	assert.equal(patch.pathPrefix, "/v1");
	assert.equal(patch.model, "default");
	assert.equal(patch.maxBodyBytes, 32 * 1024 * 1024);
	assert.equal(Object.hasOwn(patch, "apiKeys"), false, "an untouched key field sends nothing");
	assert.match(textOf(after).join("\n"), /已保存，插件重载中…/);
});

test("a rejected save shows the host message instead of claiming success", async () => {
	const harness = createHarness({ save: { status: 400, body: { error: "路由前缀不能为空" } } });
	const settled = await harness.settle();
	findButton(settled, "保存").props.onClick();
	await new Promise((resolve) => setTimeout(resolve, 20));
	const after = harness.render();
	assert.match(textOf(after).join("\n"), /路由前缀不能为空/);
	assert.equal(textOf(after).join("\n").includes("已保存"), false);
});

test("the key field is one row with reveal and generate", async () => {
	const harness = createHarness();
	const settled = await harness.settle();
	const field = findById(settled, "dsh-openai-cfg-keys");
	assert.equal(field.type, "input", "one line, not a textarea");
	assert.equal(field.props.type, "password");
	assert.equal(findTag(settled, "textarea"), null);
	assert.notEqual(findButton(settled, "+ 添加覆盖"), null, "per-preset providers are rows, added on demand");
	assert.notEqual(findButton(settled, "生成"), null);
	assert.notEqual(findButton(settled, "显示"), null);

	findButton(settled, "生成").props.onClick();
	const after = harness.render();
	const generated = findById(after, "dsh-openai-cfg-keys");
	assert.match(generated.props.value, /^sk-dsh-[0-9a-f]{32}$/);
	assert.equal(generated.props.type, "text", "generating reveals the value so it can be copied");
	assert.notEqual(findButton(after, "隐藏"), null);
});

test("clearing every key is staged and saved as a clear", async () => {
	const harness = createHarness();
	const settled = await harness.settle();
	findButton(settled, "清空所有 Key").props.onClick();
	const staged = harness.render();
	assert.match(textOf(staged).join("\n"), /保存后所有 Key 被移除/);

	findButton(staged, "保存").props.onClick();
	await new Promise((resolve) => setTimeout(resolve, 20));
	const post = harness.calls.find((call) => call.method === "POST");
	const patch = JSON.parse(post.body);
	assert.equal(patch.clearApiKeys, true);
	assert.equal(Object.hasOwn(patch, "apiKeys"), false);
});

test("typing a new key stages an append, not a replacement", async () => {
	const harness = createHarness();
	const settled = await harness.settle();
	findById(settled, "dsh-openai-cfg-keys").props.onChange({ target: { value: "sk-new" } });
	const typed = harness.render();
	findButton(typed, "保存").props.onClick();
	await new Promise((resolve) => setTimeout(resolve, 20));
	const patch = JSON.parse(harness.calls.find((call) => call.method === "POST").body);
	assert.deepEqual(patch.apiKeysAdd, ["sk-new"]);
	assert.equal(Object.hasOwn(patch, "apiKeys"), false);
	assert.equal(Object.hasOwn(patch, "apiKeysRemove"), false);
});

test("deleting a configured key stages its hash", async () => {
	const harness = createHarness();
	const settled = await harness.settle();
	findButton(settled, "删除").props.onClick();
	const staged = harness.render();
	assert.match(findByClass(staged, "dsh-openai-keyitem").props.className, /is-removed/);
	assert.notEqual(findButton(staged, "撤销"), null);

	findButton(staged, "保存").props.onClick();
	await new Promise((resolve) => setTimeout(resolve, 20));
	const patch = JSON.parse(harness.calls.find((call) => call.method === "POST").body);
	assert.deepEqual(patch.apiKeysRemove, ["hash-0230"], "removal is keyed by hash, not list position");
	assert.equal(Object.hasOwn(patch, "apiKeys"), false);
});

test("the committed artifact matches its sources", () => {
	execFileSync(process.execPath, ["client/build.mjs", "--check"], { cwd: ROOT, stdio: "pipe" });
});
