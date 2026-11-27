/**
 * Pure, browser-safe helpers behind the sidebar API panel.
 *
 * No host secrets live here: every field arrives from the allowlisted
 * `/api/openai-gateway/status` descriptor, and nothing in this file reads a key.
 */

/** Route the host Connection service owns for the descriptor. */
export const STATUS_PATH = "/api/openai-gateway/status";

/** Route the host Connection service owns for the editable configuration. */
export const CONFIG_PATH = "/api/openai-gateway/config";

/** Resolve the configuration route against the page itself. */
export function configUrlFor(documentUrl) {
	return new URL(CONFIG_PATH, documentUrl).href;
}

/**
 * Resolve the descriptor route against the page itself.
 *
 * Root-absolute on purpose: the host registers `/api` at the server root, so a
 * page served under a mount path must not inherit that mount here. Resolving
 * against the document URL also keeps desktop (`dsh-app:`) pages on their own
 * carrier, where the shell forwarder attaches the private credential.
 */
export function statusUrlFor(documentUrl) {
	return new URL(STATUS_PATH, documentUrl).href;
}

/** Accept exactly the descriptor shape this client understands. */
export function parseStatus(value) {
	if (value === null || typeof value !== "object") throw new Error("invalid_status");
	if (value.schemaVersion !== 1) throw new Error("invalid_status");
	const pathPrefix = value.pathPrefix;
	if (typeof pathPrefix !== "string" || pathPrefix === "" || !pathPrefix.startsWith("/") || pathPrefix.startsWith("//")) throw new Error("invalid_status");
	if (/[?#\\\s]/.test(pathPrefix) || pathPrefix.split("/").some((part) => part === "." || part === "..")) throw new Error("invalid_status");
	if (typeof value.model !== "string" || value.model === "") throw new Error("invalid_status");
	if (typeof value.authRequired !== "boolean") throw new Error("invalid_status");
	let listenerOrigin = null;
	if (typeof value.listenerOrigin === "string" && value.listenerOrigin !== "") {
		const url = new URL(value.listenerOrigin);
		if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("invalid_status");
		if (url.pathname !== "/" || url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "") throw new Error("invalid_status");
		listenerOrigin = url.origin;
	}
	const port = value.listenPort;
	return {
		pathPrefix: pathPrefix.replace(/\/+$/, "") || "/",
		model: value.model,
		authRequired: value.authRequired,
		listenerOrigin,
		listenPort: Number.isInteger(port) && port > 0 && port <= 65535 ? port : null,
	};
}

/**
 * Derive the address a caller pastes into a client, the address this page
 * probes, and the loopback address to compare against.
 *
 * The plugin registers its routes on the host web server root, so the API
 * prefix is root-absolute and never inherits the page's mount path. Probes stay
 * on the page's own carrier: on desktop the `dsh-app` forwarder attaches the
 * shell's private credential, which a direct fetch of `listenerOrigin` lacks.
 */
export function resolveAddresses(status, documentUrl) {
	const page = new URL(documentUrl);
	const isWebPage = page.protocol === "http:" || page.protocol === "https:";
	const displayOrigin = isWebPage ? page.origin : status.listenerOrigin;
	const base = displayOrigin === null ? null : new URL(status.pathPrefix, displayOrigin);
	// Probing uses the document as its base rather than an origin string: a
	// `dsh-app:` page has an opaque origin, but its own URL still resolves a
	// root-absolute path onto the carrier that injects the shell credential.
	const probeUrl = new URL(`${status.pathPrefix}/models`, documentUrl).href;
	return {
		baseUrl: base === null ? null : base.href.replace(/\/+$/, ""),
		probeUrl,
		port: base === null ? status.listenPort : Number(base.port || (base.protocol === "https:" ? 443 : 80)),
		offCarrier: base !== null && !isWebPage,
		// Pass the descriptor facts the panel displays straight through: without
		// them the auth and model rows have nothing to show.
		model: status.model,
		authRequired: status.authRequired,
		listenerOrigin: status.listenerOrigin,
	};
}

/** GET one URL as JSON, honouring an outer abort signal and a hard timeout. */
export async function requestJson(fetcher, url, outerSignal, timeoutMs = 8000) {
	const controller = new AbortController();
	const abort = () => controller.abort();
	if (outerSignal?.aborted === true) abort();
	else outerSignal?.addEventListener("abort", abort, { once: true });
	const timer = setTimeout(abort, timeoutMs);
	try {
		const response = await fetcher(url, { method: "GET", credentials: "same-origin", cache: "no-store", redirect: "error", signal: controller.signal });
		let body = null;
		if (response.ok && (response.headers.get("content-type") ?? "").includes("application/json")) {
			try {
				body = await response.json();
			} catch {
				body = null;
			}
		}
		return { status: response.status, body };
	} finally {
		clearTimeout(timer);
		outerSignal?.removeEventListener("abort", abort);
	}
}

/**
 * Classify a `/models` probe. `auth` is a healthy surface: the route answered,
 * it just wants a key — never report that as a broken plugin.
 */
export function probeResult(result) {
	if (result === null || typeof result !== "object" || !Number.isInteger(result.status)) return "unexpected";
	if (result.status === 401) return "auth";
	if (result.status === 403) return "forbidden";
	if (result.status === 404) return "missing";
	if (result.status === 200) {
		const body = result.body;
		const ok = body !== null && typeof body === "object" && body.object === "list" && Array.isArray(body.data) && body.data.every((model) => typeof model?.id === "string");
		return ok ? "ok" : "unexpected";
	}
	return "unexpected";
}

/** The exact copy line shown in the example block. */
export function curlExample(baseUrl, authRequired) {
	const quote = (value) => `'${value.split("'").join(`'\\''`)}'`;
	const head = `curl ${quote(`${baseUrl}/models`)}`;
	return authRequired ? `${head} \\\n  -H 'Authorization: Bearer YOUR_API_KEY'` : head;
}

const MEBIBYTE = 1024 * 1024;

/** Accept exactly the editable view this panel writes back. */
export function parseConfig(value) {
	if (value === null || typeof value !== "object" || Array.isArray(value) || value.schemaVersion !== 1) throw new Error("invalid_config");
	const text = (input) => (typeof input === "string" ? input : "");
	const list = (input) => (Array.isArray(input) ? input.filter((entry) => typeof entry === "string") : []);
	const count = Number.isInteger(value.apiKeyCount) && value.apiKeyCount >= 0 ? value.apiKeyCount : 0;
	const bytes = Number.isSafeInteger(value.maxBodyBytes) && value.maxBodyBytes >= 1024 ? value.maxBodyBytes : null;
	const entries = Array.isArray(value.apiKeyEntries)
		? value.apiKeyEntries
			.filter((entry) => entry !== null && typeof entry === "object" && Number.isSafeInteger(entry.index) && entry.index >= 0 && typeof entry.hint === "string")
			.map((entry) => ({ index: entry.index, hint: entry.hint }))
		: [];
	const presets = Array.isArray(value.presets)
		? value.presets
			.filter((entry) => entry !== null && typeof entry === "object" && typeof entry.id === "string" && entry.id !== "")
			.map((entry) => ({ id: entry.id, name: typeof entry.name === "string" ? entry.name : "" }))
		: [];
	const models = Array.isArray(value.models)
		? value.models
			.filter((entry) => entry !== null && typeof entry === "object" && typeof entry.id === "string" && entry.id !== "")
			.map((entry) => ({
				id: entry.id,
				name: typeof entry.name === "string" ? entry.name : "",
				provider: typeof entry.provider === "string" ? entry.provider : "",
			}))
		: [];
	const modelMap = value.modelByPreset !== null && typeof value.modelByPreset === "object" && !Array.isArray(value.modelByPreset)
		? Object.entries(value.modelByPreset).filter(([preset, model]) => typeof preset === "string" && preset !== "" && typeof model === "string" && model !== "")
			.map(([preset, model]) => ({ preset, model }))
			.sort((a, b) => (a.preset < b.preset ? -1 : a.preset > b.preset ? 1 : 0))
		: [];
	return {
		pathPrefix: text(value.pathPrefix),
		model: text(value.model),
		presets,
		models,
		modelOverride: text(value.modelOverride),
		modelByPreset: modelMap,
		workspaceBase: text(value.workspaceBase),
		dataDir: text(value.dataDir),
		sessionMapMax: Number.isSafeInteger(value.sessionMapMax) && value.sessionMapMax >= 0 ? String(value.sessionMapMax) : "",
		sessionMapTtlDays: typeof value.sessionMapTtlDays === "number" && Number.isFinite(value.sessionMapTtlDays) && value.sessionMapTtlDays > 0 ? String(value.sessionMapTtlDays) : "",
		maxBodyMB: bytes === null ? "" : String(Math.max(0.01, Number((bytes / MEBIBYTE).toFixed(2)))),
		allowedOrigins: list(value.allowedOrigins),
		streamProgress: value.streamProgress === true,
		apiKeyCount: count,
		apiKeyEntries: entries,
		canSave: value.canSave === true,
	};
}

/**
 * Turn the page draft into the patch the host expects.
 *
 * The page never holds an existing key, so it can only ask for changes:
 * `apiKeysAdd` appends what was typed, `apiKeysRemove` drops the positions it
 * staged, and `clearApiKeys` empties the list. Empty text fields remove their
 * own key so the host falls back to the composition default.
 */
const parseCount = (input) => {
	const text = String(input ?? "").trim();
	if (text === "") return null;
	const parsed = Number(text);
	return Number.isFinite(parsed) ? parsed : text; // invalid text passes through; the host renders the rejection
};

export function configPatch(form) {
	const patch = {
		pathPrefix: form.pathPrefix,
		model: form.model,
		modelOverride: form.modelOverride,
		modelByPreset: Object.fromEntries((form.modelByPresetRows ?? [])
			.map((row) => [String(row?.preset ?? "").trim(), String(row?.model ?? "").trim()])
			.filter(([preset]) => preset !== "")),
		sessionMapMax: parseCount(form.sessionMapMax),
		sessionMapTtlDays: parseCount(form.sessionMapTtlDays),
		allowedOrigins: form.allowedOriginsText
			.split(/[,\n]/)
			.map((entry) => entry.trim())
			.filter((entry) => entry !== ""),
		streamProgress: form.streamProgress === true,
	};
	const megabytes = form.maxBodyMB.trim();
	patch.maxBodyBytes = megabytes === "" ? null : Math.round(Number(megabytes) * MEBIBYTE);
	if (form.clearApiKeys === true) {
		patch.clearApiKeys = true;
	} else {
		const removed = (form.removedKeyIndexes ?? []).filter((index) => Number.isSafeInteger(index) && index >= 0);
		if (removed.length > 0) patch.apiKeysRemove = removed;
	}
	const text = form.apiKeysText.trim();
	if (text !== "") {
		patch.apiKeysAdd = text.split(/\r?\n/).map((entry) => entry.trim()).filter((entry) => entry !== "");
	}
	return patch;
}

/** POST one JSON body and normalise the reply, including a host rejection. */
export async function postJson(fetcher, url, body, outerSignal, timeoutMs = 20000) {
	const controller = new AbortController();
	const abort = () => controller.abort();
	if (outerSignal?.aborted === true) abort();
	else outerSignal?.addEventListener("abort", abort, { once: true });
	const timer = setTimeout(abort, timeoutMs);
	try {
		const response = await fetcher(url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
			credentials: "same-origin",
			cache: "no-store",
			redirect: "error",
			signal: controller.signal,
		});
		let reply = null;
		try {
			reply = await response.json();
		} catch {
			reply = null;
		}
		return { status: response.status, body: reply };
	} finally {
		clearTimeout(timer);
		outerSignal?.removeEventListener("abort", abort);
	}
}

