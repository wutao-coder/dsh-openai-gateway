/**
 * dsh-openai-gateway — OpenAI-compatible HTTP surface for dsh,
 * backed by real DSH agent sessions.
 *
 * Host plugin. Registers routes on the `webServer` service:
 *
 *   GET  <prefix>/models             advertised model id
 *   POST <prefix>/chat/completions   Chat Completions, stream + non-stream
 *   POST <prefix>/responses          Responses API subset, stream + non-stream
 *
 * Generation is served by a live DSH agent session (the harness `agents`
 * registry + the agent loop), so every request gets the agent's full world:
 * its configured tools, skills, prompt sections, and preset persona. This is
 * the "agent gateway" architecture — the direct opposite of a thin LLM
 * proxy, and it is what makes tool use, multi-step reasoning, and preset
 * personalities available over an OpenAI-shaped wire.
 *
 * Session identity is (API key tenant, preset, `X-Session-Id`):
 *   - the accepted API key namespaces the caller — one session per key, so
 *     different keys never share a session even for the same preset;
 *   - the preset is chosen by the request's `model` field (absent → the
 *     profile default). Resolved only at session creation.
 * A request is only ever admitted into an existing conversation when the client
 * supplies a session key: the explicit `X-Session-Id` header (a private
 * extension) wins, and when it is absent the standard top-level `user` field is
 * honored — the same `user` across requests continues one conversation (also
 * resumed across restarts), different users stay isolated. When neither the
 * header nor a `user` field is present, every request is an independent
 * ONE-SHOT session, so unrelated tasks (say, separate code-review submissions)
 * can never pile up in the same dsh conversation — the session is created,
 * run, answered, and released without ever being persisted. The first request
 * for a (key, preset, session) tuple seeds the session by rendering the
 * client's full message array into a labeled transcript prompt; later requests
 * continue the same session admit only the latest user turn (the session
 * already holds the history). Committed assistant text leaves the wire;
 * reasoning, tool calls, and token-level chunk streams stay off it. Streaming
 * deltas arrive once per committed assistant message, not per token.
 *
 * Zero package dependencies: services are reached through ctx.get()/inject,
 * messages are built as plain objects matching the harness Message
 * vocabulary, and only node builtins are imported.
 */
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { mountUiStatus } from "./ui-status.js";
// Windows 本地补丁（2026-08-31）：cwd 校验支持 Windows 盘符绝对路径
// （D:/temp、D:\temp）。原实现只认 "/" 开头（POSIX），Windows 下
// 只能写成 /D:/temp 会被 Node 解析成错误的 D:\D:\temp。
import { dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { cpSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";

//#region plugin metadata
/** Stable Cordis plugin name. */
const name = "openai-gateway";
/**
 * Both are hard dependencies: agent sessions come from `agents`, and the
 * routes need `webServer`. Declaring them as inject keeps this fiber after
 * both services are available (a plain ctx.get during apply can race a fresh
 * boot and see undefined).
 */
const inject = ["agents", "webServer"];
//#endregion

//#region configuration (dependency-free validation, schema-style defaults)
const DEFAULTS = Object.freeze({
	/** Fallback model id, advertised only when the host reports no agent presets. */
	model: "default",
	/** Global LLM model override for created sessions (AgentOptions.model). */
	modelOverride: undefined,
	/** Per-preset model override: preset id -> LLM model id (AgentOptions.model). */
	modelByPreset: {},
	/** Per-client keys: each distinct key is a separate tenant. Empty means one keyless tenant. */
	/** Per-client key map: SHA-256 hex of the key -> display hint ("前四…后四"). No plaintext, no index coupling. */
	apiKeyMap: {},
	/** Route prefix. */
	pathPrefix: "/v1",
	/** Where the role-session map is kept: (tenant, preset, session) -> dsh session id. */
	/**
	 * 数据目录（2026-11-27）：工作区与会话映射库都固定在 DSH_HOME/openai-gateway 下，
	 * 不可配置。sessionMapPath 键保留兼容但被忽略。
	 */
	// （无配置键；见 sessionDirFor 与 SESSION_MAP_DB）
	/** Entry cap of the session map; 0 disables size-based eviction. */
	sessionMapMax: 5000,
	/** Days before an unused mapping expires; 0 disables expiry. */
	sessionMapTtlDays: 0,
	/** Maximum accepted JSON body size in bytes. */
	maxBodyBytes: 32 * 1024 * 1024,
	/** Extra browser origins allowed to call cross-origin (exact origin strings). */
	allowedOrigins: [],
	/** Stream tool/thinking progress as reasoning_content deltas (streaming only). */
	streamProgress: true,
});

function resolveConfig(raw) {
	if (raw !== undefined && raw !== null && (typeof raw !== "object" || Array.isArray(raw))) {
		throw new Error("openai-gateway config must be an object");
	}
	const record = raw ?? {};
	const out = { ...DEFAULTS };
	const known = new Set(Object.keys(DEFAULTS));
	// 旧键保留兼容但被忽略：cwd（工作区）、sessionMapPath（数据目录）均不可配置。
	known.add("cwd");
	known.add("sessionMapPath");
	// 旧键保留兼容但被忽略：cwd（工作区）、sessionMapPath（数据目录）均不可配置。
	known.add("cwd");
	known.add("sessionMapPath");
	// apiKeys / apiKeyHashes / apiKeyHints 为历史键：加载时统一迁移到 apiKeyMap。
	known.add("apiKeys");
	known.add("apiKeyHashes");
	known.add("apiKeyHints");
	known.add("apiKeyMap");
	for (const key of Object.keys(record)) {
		if (!known.has(key)) throw new Error(`openai-gateway config: unknown key ${JSON.stringify(key)}`);
	}
	for (const key of ["model", "modelOverride", "pathPrefix"]) {
		if (record[key] === undefined) continue;
		if (typeof record[key] !== "string" || record[key].trim() === "") throw new Error(`openai-gateway config.${key} must be a non-empty string`);
		out[key] = record[key];
	}
	if (record.modelByPreset !== undefined) {
		if (record.modelByPreset === null || typeof record.modelByPreset !== "object" || Array.isArray(record.modelByPreset)) {
			throw new Error("openai-gateway config.modelByPreset must be an object mapping preset ids to model ids");
		}
		out.modelByPreset = {};
		for (const [preset, model] of Object.entries(record.modelByPreset)) {
			if (typeof preset !== "string" || preset.trim() === "") throw new Error("openai-gateway config.modelByPreset keys must be non-empty preset ids");
			if (typeof model !== "string" || model.trim() === "") throw new Error(`openai-gateway config.modelByPreset[${JSON.stringify(preset)}] must be a non-empty model id`);
			out.modelByPreset[preset.trim()] = model.trim();
		}
	}
	// 迁移链（2026-11-28）：明文 apiKeys / 旧 apiKeyHashes+Hints / 现行 apiKeyMap。
	// apiKeyMap 必须换成独立副本——DEFAULTS 里的空对象是共享引用，直接写入会跨调用累积。
	out.apiKeyMap = { ...out.apiKeyMap };
	if (record.apiKeys !== undefined) {
		if (!Array.isArray(record.apiKeys) || record.apiKeys.some((entry) => typeof entry !== "string" || entry.trim() === "")) {
			throw new Error("openai-gateway config.apiKeys must be an array of non-empty strings (omit it to disable authentication)");
		}
		for (const key of record.apiKeys) {
			const text = String(key).trim();
			out.apiKeyMap[hashApiKey(text)] = apiKeyHintOf(text);
		}
	}
	if (record.apiKeyHashes !== undefined || record.apiKeyHints !== undefined) {
		const hashes = Array.isArray(record.apiKeyHashes) ? record.apiKeyHashes : [];
		const hints = Array.isArray(record.apiKeyHints) ? record.apiKeyHints : [];
		hashes.forEach((hash, index) => {
			if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) throw new Error("openai-gateway config.apiKeyHashes must be an array of SHA-256 hex strings");
			out.apiKeyMap[hash] = typeof hints[index] === "string" ? hints[index] : "••••";
		});
	}
	if (record.apiKeyMap !== undefined) {
		if (record.apiKeyMap === null || typeof record.apiKeyMap !== "object" || Array.isArray(record.apiKeyMap)) {
			throw new Error("openai-gateway config.apiKeyMap must be an object mapping key hashes to display hints");
		}
		for (const [hash, hint] of Object.entries(record.apiKeyMap)) {
			if (!/^[a-f0-9]{64}$/.test(hash) || typeof hint !== "string") throw new Error("openai-gateway config.apiKeyMap keys must be SHA-256 hex strings and values display-hint strings");
			out.apiKeyMap[hash] = hint;
		}
	}
	// 迁移（2026-11-27）：cwd 键已废弃。工作区固定为每个预设独立目录、
	// 自动创建，不再可配置；这里仅保留键名兼容（值被忽略）。
	if (record.cwd !== undefined && (typeof record.cwd !== "string" || record.cwd.trim() === "")) {
		throw new Error("openai-gateway config.cwd is deprecated and ignored; remove it from the configuration");
	}
	if (record.sessionMapMax !== undefined) {
		if (!Number.isSafeInteger(record.sessionMapMax) || record.sessionMapMax < 0) throw new Error("openai-gateway config.sessionMapMax must be an integer >= 0 (0 disables size-based eviction)");
		out.sessionMapMax = record.sessionMapMax;
	}
	if (record.sessionMapTtlDays !== undefined) {
		if (typeof record.sessionMapTtlDays !== "number" || !Number.isFinite(record.sessionMapTtlDays) || record.sessionMapTtlDays < 0) throw new Error("openai-gateway config.sessionMapTtlDays must be a number >= 0 (0 disables expiry)");
		out.sessionMapTtlDays = record.sessionMapTtlDays;
	}
	if (record.streamProgress !== undefined) {
		if (typeof record.streamProgress !== "boolean") throw new Error("openai-gateway config.streamProgress must be a boolean");
		out.streamProgress = record.streamProgress;
	}
	if (record.maxBodyBytes !== undefined) {
		if (!Number.isSafeInteger(record.maxBodyBytes) || record.maxBodyBytes < 1024) throw new Error("openai-gateway config.maxBodyBytes must be an integer >= 1024");
		out.maxBodyBytes = record.maxBodyBytes;
	}
	if (record.allowedOrigins !== undefined) {
		if (!Array.isArray(record.allowedOrigins) || record.allowedOrigins.some((entry) => typeof entry !== "string" || entry.trim() === "")) {
			throw new Error("openai-gateway config.allowedOrigins must be an array of origin strings");
		}
		out.allowedOrigins = record.allowedOrigins.map(String);
	}
	let prefix = out.pathPrefix;
	if (!prefix.startsWith("/")) prefix = `/${prefix}`;
	out.pathPrefix = prefix.replace(/\/+$/, "");
	return out;
}

/** Normalize a route prefix the same way `resolveConfig` does. */
function normalizePrefix(value) {
	let prefix = value.trim();
	if (!prefix.startsWith("/")) prefix = `/${prefix}`;
	return prefix.replace(/\/+$/, "");
}

/**
 * The editable view of a resolved configuration. API keys never leave the
 * host: only their count and a suffix hint are published, because the panel
 * cannot round-trip a secret it is not allowed to read.
 */
function configView(config, canSave) {
	return {
		schemaVersion: 1,
		pathPrefix: config.pathPrefix,
		model: config.model,
		modelOverride: config.modelOverride ?? "",
		modelByPreset: { ...config.modelByPreset },
		workspaceBase: join(process.env.DSH_HOME ?? join(homedir(), ".dsh"), "openai-gateway", "workspaces"),
		dataDir: join(process.env.DSH_HOME ?? join(homedir(), ".dsh"), "openai-gateway"),
		sessionMapMax: config.sessionMapMax,
		sessionMapTtlDays: config.sessionMapTtlDays,
		maxBodyBytes: config.maxBodyBytes,
		allowedOrigins: [...config.allowedOrigins],
		streamProgress: config.streamProgress === true,
		apiKeyCount: Object.keys(config.apiKeyMap).length,
		apiKeyEntries: Object.entries(config.apiKeyMap).map(([hash, hint]) => ({ hash, hint })),
		canSave,
	};
}

/**
 * Merge one panel patch into the entry's raw configuration.
 *
 * An empty string (and an explicit null) removes a key instead of writing a
 * blank value, so clearing a field returns it to the composition default and
 * the profile patch never accumulates empty rows.
 */
function mergeOpenAiApiConfig(current, patch) {
	const next = { ...(current ?? {}) };
	const takeText = (field) => {
		if (!Object.hasOwn(patch, field)) return;
		const value = patch[field];
		if (value === null || value === undefined) return Reflect.deleteProperty(next, field);
		if (typeof value !== "string") throw new Error(`配置项 ${field} 必须是字符串`);
		const text = value.trim();
		if (text === "") Reflect.deleteProperty(next, field);
		else next[field] = text;
	};
	takeText("model");
	takeText("modelOverride");
	if (Object.hasOwn(patch, "modelByPreset")) {
		const value = patch.modelByPreset;
		if (value === null || value === undefined) return Reflect.deleteProperty(next, "modelByPreset");
		if (typeof value !== "object" || Array.isArray(value)) throw new Error("配置项 modelByPreset 必须是对象");
		const map = {};
		for (const [preset, model] of Object.entries(value)) {
			if (typeof model !== "string") throw new Error("配置项 modelByPreset 的值必须是字符串");
			const presetId = preset.trim();
			const modelId = model.trim();
			if (presetId !== "" && modelId !== "") map[presetId] = modelId;
		}
		if (Object.keys(map).length === 0) Reflect.deleteProperty(next, "modelByPreset");
		else next.modelByPreset = map;
	}
	// 迁移：面板旧字段 cwd / sessionMapPath 已废弃（数据目录不可配置），直接忽略。
	if (Object.hasOwn(patch, "sessionMapMax")) {
		const value = patch.sessionMapMax;
		if (value === null || value === undefined || value === "") Reflect.deleteProperty(next, "sessionMapMax");
		else {
			const parsed = typeof value === "number" ? value : Number(String(value).trim());
			if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error("会话映射容量必须是不小于 0 的整数（0 表示不按条目淘汰）");
			next.sessionMapMax = parsed;
		}
	}
	if (Object.hasOwn(patch, "sessionMapTtlDays")) {
		const value = patch.sessionMapTtlDays;
		if (value === null || value === undefined || value === "") Reflect.deleteProperty(next, "sessionMapTtlDays");
		else {
			const parsed = typeof value === "number" ? value : Number(String(value).trim());
			if (!Number.isFinite(parsed) || parsed < 0) throw new Error("会话映射过期天数必须是不小于 0 的数字（0 表示永不过期）");
			next.sessionMapTtlDays = parsed;
		}
	}
	if (Object.hasOwn(patch, "pathPrefix")) {
		if (typeof patch.pathPrefix !== "string") throw new Error("配置项 pathPrefix 必须是字符串");
		const prefix = normalizePrefix(patch.pathPrefix);
		if (prefix === "") throw new Error("路由前缀不能为空");
		next.pathPrefix = prefix;
	}
	if (Object.hasOwn(patch, "maxBodyBytes")) {
		const value = patch.maxBodyBytes;
		if (value === null || value === undefined || value === "") {
			Reflect.deleteProperty(next, "maxBodyBytes");
		} else {
			const bytes = typeof value === "number" ? value : Number(String(value));
			if (!Number.isSafeInteger(bytes) || bytes < 1024) throw new Error("请求体上限必须是不小于 1 KB 的整数（按字节）");
			next.maxBodyBytes = bytes;
		}
	}
	if (Object.hasOwn(patch, "streamProgress")) {
		const value = patch.streamProgress;
		if (value === null || value === undefined) Reflect.deleteProperty(next, "streamProgress");
		else if (typeof value !== "boolean") throw new Error("配置项 streamProgress 必须是布尔值");
		else next.streamProgress = value;
	}
	if (Object.hasOwn(patch, "allowedOrigins")) {
		const value = patch.allowedOrigins;
		if (value === null || value === undefined) {
			Reflect.deleteProperty(next, "allowedOrigins");
		} else {
			if (!Array.isArray(value)) throw new Error("配置项 allowedOrigins 必须是字符串数组");
			const list = value.map((entry) => (typeof entry === "string" ? entry.trim() : "")).filter((entry) => entry !== "");
			if (list.length === 0) Reflect.deleteProperty(next, "allowedOrigins");
			else next.allowedOrigins = list;
		}
	}
	if (Object.hasOwn(patch, "apiKeys")) {
		// Whole-array replacement with PLAINTEXT keys. Keys are hashed here and
		// only the map {hash: hint} persists — no key material, no index coupling.
		const value = patch.apiKeys;
		if (value === null || value === undefined) {
			Reflect.deleteProperty(next, "apiKeyMap");
		} else {
			if (!Array.isArray(value)) throw new Error("配置项 apiKeys 必须是字符串数组");
			const map = {};
			for (const entry of value) {
				const key = typeof entry === "string" ? entry.trim() : "";
				if (key !== "") map[hashApiKey(key)] = apiKeyHintOf(key);
			}
			if (Object.keys(map).length === 0) Reflect.deleteProperty(next, "apiKeyMap");
			else next.apiKeyMap = map;
		}
	} else if (Object.hasOwn(patch, "apiKeysAdd") || Object.hasOwn(patch, "apiKeysRemove") || patch.clearApiKeys === true) {
		// Append and remove-by-hash keep the masked page usable without ever
		// handing the existing secrets to the browser: the host owns the map,
		// the page only says "add this" and "drop hash H".
		const map = typeof next.apiKeyMap === "object" && next.apiKeyMap !== null ? { ...next.apiKeyMap } : {};
		if (patch.clearApiKeys === true) {
			for (const hash of Object.keys(map)) delete map[hash];
		}
		if (patch.clearApiKeys !== true && Object.hasOwn(patch, "apiKeysRemove")) {
			const drop = patch.apiKeysRemove;
			if (!Array.isArray(drop) || drop.some((hash) => typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash))) {
				throw new Error("apiKeysRemove 必须是 SHA-256 哈希字符串数组");
			}
			for (const hash of drop) delete map[hash];
		}
		if (Object.hasOwn(patch, "apiKeysAdd")) {
			const additions = patch.apiKeysAdd;
			if (!Array.isArray(additions)) throw new Error("apiKeysAdd 只能包含字符串");
			for (const entry of additions) {
				if (typeof entry !== "string") throw new Error("apiKeysAdd 只能包含字符串");
				const key = entry.trim();
				if (key === "") continue;
				map[hashApiKey(key)] = apiKeyHintOf(key);
			}
		}
		if (Object.keys(map).length === 0) Reflect.deleteProperty(next, "apiKeyMap");
		else next.apiKeyMap = map;
	}
	// 明文键永不持久化：遗留 apiKeys / 旧数组键一律剥离（已在加载时迁移为哈希）。
	Reflect.deleteProperty(next, "apiKeys");
	Reflect.deleteProperty(next, "apiKeyHashes");
	Reflect.deleteProperty(next, "apiKeyHints");
	return next;
}
//#endregion

//#region shared HTTP plumbing
function hashApiKey(key) {
	return createHash("sha256").update(key).digest("hex");
}

function apiKeyHintOf(key) {
	// 前四后四；过短的 Key 只显示尾四，避免暴露过多样本。
	return key.length > 8 ? `${key.slice(0, 4)}…${key.slice(-4)}` : `…${key.slice(-4)}`;
}

function constantTimeEquals(left, right) {
	const a = Buffer.from(String(left));
	const b = Buffer.from(String(right));
	if (a.length !== b.length) {
		timingSafeEqual(b, b);
		return false;
	}
	return timingSafeEqual(a, b);
}

function securityHeaders() {
	return { "x-content-type-options": "nosniff", "cache-control": "no-store" };
}

function corsDecision(req, config) {
	const origin = req.headers.origin;
	const host = req.headers.host ?? "";
	if (typeof origin !== "string" || origin.length === 0) return { allowed: true, echo: undefined };
	try {
		if (new URL(origin).host === host) return { allowed: true, echo: origin };
	} catch {
		return { allowed: false, echo: undefined };
	}
	if (config.allowedOrigins.includes(origin)) return { allowed: true, echo: origin };
	return { allowed: false, echo: undefined };
}

function applyCorsHeaders(res, decision) {
	res.setHeader("vary", "Origin");
	if (decision.echo !== undefined) {
		res.setHeader("access-control-allow-origin", decision.echo);
		res.setHeader("access-control-expose-headers", "x-request-id");
	}
}

function wireError(status, type, message) {
	return { status, type, message };
}

function errorBody(error) {
	return { error: { message: error.message, type: error.type || "invalid_request_error", param: null, code: error.code ?? null } };
}

function sendJson(res, status, body) {
	if (responseEnded(res)) return;
	if (res.headersSent) {
		res.end();
		return;
	}
	res.writeHead(status, { ...securityHeaders(), "content-type": "application/json" });
	res.end(JSON.stringify(body));
}

/** Answer with an OpenAI-shaped error body. */
function sendError(res, status, type, message) {
	sendJson(res, status, errorBody(wireError(status, type, message)));
}

function responseEnded(res) {
	return res.writableEnded || res.destroyed;
}

function authorizeOptions(req, res, config) {
	// CORS origin fence + preflight. Returns true when allowed to proceed.
	const decision = corsDecision(req, config);
	if (!decision.allowed) {
		sendError(res, 403, "invalid_request_error", "openai-gateway: this origin may not call the OpenAI-compatible surface.");
		return false;
	}
	applyCorsHeaders(res, decision);
	if (req.method === "OPTIONS") {
		res.statusCode = 204;
		res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
		res.setHeader("access-control-allow-headers", "authorization, content-type, x-session-id");
		res.setHeader("access-control-max-age", "600");
		res.end();
		return false;
	}
	return true;
}

async function readJsonBody(req, res, maxBodyBytes) {
	const declared = Number(req.headers["content-length"]);
	if (Number.isFinite(declared) && declared > maxBodyBytes) {
		sendError(res, 413, "invalid_request_error", `openai-gateway: body exceeds maxBodyBytes (${maxBodyBytes}).`);
		return undefined;
	}
	const chunks = [];
	let total = 0;
	let aborted = false;
	req.on("aborted", () => {
		aborted = true;
	});
	try {
		for await (const chunk of req) {
			total += chunk.length;
			if (total > maxBodyBytes) {
				sendError(res, 413, "invalid_request_error", `openai-gateway: body exceeds maxBodyBytes (${maxBodyBytes}).`);
				return undefined;
			}
			chunks.push(chunk);
			if (aborted) return undefined;
		}
	} catch {
		return undefined;
	}
	const text = Buffer.concat(chunks).toString("utf8");
	if (text.trim().length === 0) {
		sendError(res, 400, "invalid_request_error", "openai-gateway: expected a JSON body.");
		return undefined;
	}
	try {
		const parsed = JSON.parse(text);
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
			sendError(res, 400, "invalid_request_error", "openai-gateway: body must be a JSON object.");
			return undefined;
		}
		return parsed;
	} catch {
		sendError(res, 400, "invalid_request_error", "openai-gateway: body is not valid JSON.");
		return undefined;
	}
}
//#endregion

//#region wire validation + framing (mirrors the reference implementation)
/** Request keys that change agent behavior in ways this endpoint cannot honor. */
const REJECTED_KEYS = {
	tools: "function calling (tools) is not supported by this endpoint",
	tool_choice: "function calling (tool_choice) is not supported by this endpoint",
	functions: "function calling (functions) is not supported by this endpoint",
	function_call: "function calling (function_call) is not supported by this endpoint",
};

function contentText(content, index) {
	if (typeof content === "string") return { text: content };
	if (content === undefined || content === null) return { error: wireError(400, "invalid_request_error", `messages[${index}].content is required`) };
	if (!Array.isArray(content)) return { error: wireError(400, "invalid_request_error", `messages[${index}].content must be a string or an array of text parts`) };
	let out = "";
	for (let i = 0; i < content.length; i++) {
		const part = content[i];
		if (part !== null && typeof part === "object" && part.type === "text" && typeof part.text === "string") {
			out += part.text;
			continue;
		}
		return { error: wireError(400, "invalid_request_error", `messages[${index}].content[${i}] must be a text part (image and other parts are not supported)`) };
	}
	return { text: out };
}

/**
 * Normalize an OpenAI `response_format` (Chat Completions) / Responses `text.format`
 * block into an agent-instruction string.
 *
 * This gateway cannot force a single-sampling JSON output the way a plain LLM
 * endpoint can, because the answer is produced by an autonomous agent. So
 * `json_object` / `json_schema` are honored by instructing the agent to return
 * JSON in its final answer — the structured constraint becomes part of the
 * prompt. `text` (and an absent block) carry no instruction.
 *
 * Returns `{ instruction }` ('' when nothing to enforce) or `{ error }`.
 */
function parseResponseFormat(rawFormat) {
	if (rawFormat === undefined || rawFormat === null) return { instruction: "" };
	if (typeof rawFormat !== "object" || Array.isArray(rawFormat)) {
		return { error: wireError(400, "invalid_request_error", "response_format must be an object") };
	}
	const type = rawFormat.type;
	if (type === "text") return { instruction: "" };
	if (type === "json_object") {
		return { instruction: "Your final answer MUST be a single valid JSON object (no markdown code fences, no extra prose)." };
	}
	if (type === "json_schema") {
		const schema = rawFormat.json_schema;
		if (schema === undefined || schema === null || typeof schema !== "object") {
			return { error: wireError(400, "invalid_request_error", "response_format.type=json_schema requires a json_schema object") };
		}
		const schemaText = JSON.stringify(schema.schema ?? schema);
		if (schemaText.length > 8000) {
			return { error: wireError(400, "invalid_request_error", "response_format.json_schema is too large (max 8000 chars)") };
		}
		return { instruction: `Your final answer MUST be a single valid JSON object conforming to this JSON schema (no markdown code fences, no extra prose): ${schemaText}` };
	}
	return { error: wireError(400, "invalid_request_error", `response_format.type '${String(type)}' is not supported (use text, json_object, or json_schema)`) };
}

/**
 * Validate one chat-completions body.
 * @param body - parsed JSON request body.
 * @param isFirstRequest - true when the session does not exist yet: the full
 *   message array is rendered into a transcript prompt. False: only the
 *   latest user turn is admitted (the session already holds the history).
 */
function parseChatRequest(body, isFirstRequest) {
	if (body === null || typeof body !== "object" || Array.isArray(body)) return { error: wireError(400, "invalid_request_error", "request body must be a JSON object") };
	const record = body;
	for (const [key, why] of Object.entries(REJECTED_KEYS)) {
		if (key in record) return { error: wireError(400, "invalid_request_error", why) };
	}
	if ("n" in record && record.n !== undefined && record.n !== 1) return { error: wireError(400, "invalid_request_error", "only n=1 is supported") };
	if ("stream" in record && record.stream !== undefined && typeof record.stream !== "boolean") return { error: wireError(400, "invalid_request_error", "stream must be a boolean") };
	if ("model" in record && record.model !== undefined && (typeof record.model !== "string" || record.model === "")) return { error: wireError(400, "invalid_request_error", "model must be a non-empty string") };
	const maxTokensRaw = record.max_tokens !== undefined ? record.max_tokens : record.max_completion_tokens;
	if (maxTokensRaw !== undefined && (typeof maxTokensRaw !== "number" || !Number.isInteger(maxTokensRaw) || maxTokensRaw <= 0)) return { error: wireError(400, "invalid_request_error", "max_tokens must be a positive integer") };
	let includeUsage = false;
	if ("stream_options" in record && record.stream_options !== undefined) {
		const options = record.stream_options;
		if (options === null || typeof options !== "object" || Array.isArray(options) || Object.keys(options).length === 0) return { error: wireError(400, "invalid_request_error", "stream_options must be a non-empty object (only include_usage is supported)") };
		for (const key of Object.keys(options)) {
			if (key !== "include_usage") return { error: wireError(400, "invalid_request_error", `stream_options.${key} is not supported (only include_usage)`) };
		}
		if (typeof options.include_usage !== "boolean") return { error: wireError(400, "invalid_request_error", "stream_options.include_usage must be a boolean") };
		includeUsage = options.include_usage;
	}
	const messagesRaw = record.messages;
	if (!Array.isArray(messagesRaw) || messagesRaw.length === 0) return { error: wireError(400, "invalid_request_error", "messages must be a non-empty array") };
	const messages = [];
	for (let i = 0; i < messagesRaw.length; i++) {
		const entry = messagesRaw[i];
		if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return { error: wireError(400, "invalid_request_error", `messages[${i}] must be an object`) };
		let role;
		if (entry.role === "user" || entry.role === "system" || entry.role === "assistant") role = entry.role;
		else if (entry.role === "developer") role = "system";
		else if (entry.role === "tool") return { error: wireError(400, "invalid_request_error", "tool-role messages are not supported (no function calling)") };
		else return { error: wireError(400, "invalid_request_error", `messages[${i}].role must be user, assistant, system, or developer`) };
		const content = contentText(entry.content, i);
		if (content.error !== undefined) return { error: content.error };
		messages.push({ role, text: content.text });
	}
	let promptText;
	if (isFirstRequest) {
		promptText = renderTranscript(messages);
	} else {
		for (let i = messages.length - 1; i >= 0; i--) {
			const message = messages[i];
			if (message.role === "user" && message.text !== "") {
				promptText = message.text;
				break;
			}
		}
	}
	if (promptText === undefined) return { error: wireError(400, "invalid_request_error", "no user message to admit: the session already holds this conversation, send a new user turn") };
	// response_format → structured-output instruction folded into the agent prompt.
	const format = parseResponseFormat(record.response_format);
	if (format.error !== undefined) return { error: format.error };
	const promptWithFormat = format.instruction === "" ? promptText : `${promptText}\n\n${format.instruction}`;
	return {
		value: {
			stream: record.stream === true,
			model: record.model,
			maxTokens: maxTokensRaw,
			includeUsage,
			promptText: promptWithFormat,
		},
	};
}

/** Render the client's full message array as one labeled transcript for the first request. */
function renderTranscript(messages) {
	const lines = [
		"An OpenAI-compatible client provided this conversation history on the first request of this session.",
		"The entries below are earlier turns of this conversation, in order. Continue the conversation from the final entry.",
		"",
	];
	for (const message of messages) {
		lines.push(`[${message.role}] ${message.text}`);
		lines.push("");
	}
	return lines.join("\n").trimEnd();
}

/** Map a turn end reason to the OpenAI finish_reason (error endings are 5xx, never a finish). */
function finishReason(reason) {
	const kind = reason?.kind;
	if (kind === "max-tokens" || kind === "length") return "length";
	return "stop";
}

/** Accumulate one committed message's usage into a running total (disjoint fields sum exactly). */
function addUsage(total, usage) {
	if (usage === undefined) return total;
	if (total === undefined) return { ...usage };
	const next = { inputTokens: (total.inputTokens ?? 0) + (usage.inputTokens ?? 0), outputTokens: (total.outputTokens ?? 0) + (usage.outputTokens ?? 0) };
	if (total.cacheReadTokens !== undefined || usage.cacheReadTokens !== undefined) next.cacheReadTokens = (total.cacheReadTokens ?? 0) + (usage.cacheReadTokens ?? 0);
	if (total.cacheWriteTokens !== undefined || usage.cacheWriteTokens !== undefined) next.cacheWriteTokens = (total.cacheWriteTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
	if (total.reasoningTokens !== undefined || usage.reasoningTokens !== undefined) next.reasoningTokens = (total.reasoningTokens ?? 0) + (usage.reasoningTokens ?? 0);
	return next;
}

/** The OpenAI usage object from a DSH TokenUsage (disjoint counts -> billed totals). */
function usageBody(usage) {
	if (usage === undefined) return undefined;
	const prompt = (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
	const completion = (usage.outputTokens ?? 0) + (usage.reasoningTokens ?? 0);
	return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };
}

const newCompletionId = () => `chatcmpl-${randomUUID().replace(/-/g, "")}`;
const newResponseId = () => `resp_${randomUUID().replace(/-/g, "")}`;

function completionBody({ id, created, model, outcome }) {
	const body = {
		id,
		object: "chat.completion",
		created,
		model,
		choices: [{ index: 0, message: { role: "assistant", content: outcome.text }, finish_reason: outcome.finish, logprobs: null }],
	};
	const usage = usageBody(outcome.usage);
	if (usage !== undefined) body.usage = usage;
	return body;
}

function chunkBody({ id, created, model, delta, finish }) {
	return {
		id,
		object: "chat.completion.chunk",
		created,
		model,
		choices: [{ index: 0, delta, finish_reason: finish ?? null }],
	};
}

function sseFrame(payload) {
	return `data: ${JSON.stringify(payload)}\n\n`;
}

const SSE_DONE = "data: [DONE]\n\n";

/**
 * The advertised catalog: one model per DSH agent preset. The id is the preset
 * id verbatim, so a client's `model` names the agent it wants. The configured
 * fallback id is advertised only when the host cannot report a roster.
 */
function modelsBody(presets, config) {
	const rows = presets.length > 0 ? presets : [{ id: config.model, name: "" }];
	return {
		object: "list",
		data: rows.map((row) => ({
			id: row.id,
			object: "model",
			created: 0,
			owned_by: "deepseek-harness",
			...(row.name === "" ? {} : { display_name: row.name }),
		})),
	};
}

/** Ask the host which agents exist; an absent or failing registry is not fatal. */
async function presetCatalog(agentPresets) {
	if (typeof agentPresets?.list !== "function") return [];
	try {
		const roster = await agentPresets.list();
		return (Array.isArray(roster) ? roster : [])
			.filter((preset) => typeof preset?.id === "string" && preset.id !== "")
			.map((preset) => ({
				id: preset.id,
				name: typeof preset.name === "string" ? preset.name : typeof preset.title === "string" ? preset.title : "",
			}));
	} catch {
		return [];
	}
}

/**
 * Aggregate the model catalogs of every registered provider — the default
 * selection's provider alone hides the built-in DeepSeek providers (account
 * login or API key), so their models would never be selectable. Each entry
 * carries the provider that serves it. Not fatal per provider.
 */
async function modelCatalog(llm) {
	if (typeof llm?.listProviders !== "function" || typeof llm?.listModels !== "function") return [];
	let providers;
	try {
		providers = await llm.listProviders();
	} catch {
		return [];
	}
	const rows = await Promise.all((Array.isArray(providers) ? providers : [])
		.filter((provider) => typeof provider?.id === "string" && provider.id !== "")
		.map(async (provider) => {
			try {
				const roster = await llm.listModels(provider.id);
				return (Array.isArray(roster) ? roster : [])
					.filter((model) => typeof model?.id === "string" && model.id !== "")
					.map((model) => ({
						id: model.id,
						name: typeof model.label === "string" ? model.label : typeof model.name === "string" ? model.name : "",
						provider: provider.id,
					}));
			} catch {
				return [];
			}
		}));
	const seen = new Set();
	const catalog = [];
	for (const row of rows.flat()) {
		const key = `${row.provider}/${row.id}`;
		if (seen.has(key)) continue;
		seen.add(key);
		catalog.push(row);
	}
	return catalog;
}

/**
 * Resolve the catalog row (provider + display name) that serves a configured
 * model id. Undefined when the id is not in any provider's catalog.
 */
async function resolveModelRow(llm, model) {
	if (typeof model !== "string" || model === "") return undefined;
	const catalog = await modelCatalog(llm);
	return catalog.find((row) => row.id === model);
}

//#endregion

//#region Responses API helpers (agent-backed, one message per turn)
function responsesInputToChat(input) {
	if (typeof input === "string") {
		return input.trim().length === 0 ? { error: wireError(400, "invalid_request_error", "'input' must not be empty") } : { messages: [{ role: "user", content: input }] };
	}
	if (input === null || input === undefined) return { error: wireError(400, "invalid_request_error", "'input' is required") };
	if (!Array.isArray(input)) return { error: wireError(400, "invalid_request_error", "'input' must be a string or an array of items") };
	const messages = [];
	for (const item of input) {
		if (typeof item === "string") {
			messages.push({ role: "user", content: item });
			continue;
		}
		if (item === null || typeof item !== "object" || Array.isArray(item)) return { error: wireError(400, "invalid_request_error", "input items must be objects or strings") };
		const kind = item.type;
		if (kind === "message" || (kind === undefined && typeof item.role === "string")) {
			const text = respContentText(item.content);
			if (text.error !== undefined) return { error: text.error };
			const role = item.role === "developer" ? "system" : item.role;
			if (role === "system" || role === "user" || role === "assistant") messages.push({ role, content: text.text });
			else return { error: wireError(400, "invalid_request_error", `input.role '${String(item.role)}' is not supported`) };
			continue;
		}
		if (kind === "reasoning") {
			continue; // chain-of-thought replay carries no prompt text
		}
		if (kind === "function_call" || kind === "function_call_output") {
			return { error: wireError(400, "invalid_request_error", `function calling (${kind}) is not supported by this agent-backed endpoint`) };
		}
		if (kind === undefined || kind === null) return { error: wireError(400, "invalid_request_error", "input item has no recognizable type") };
		return { error: wireError(400, "invalid_request_error", `input item type '${String(kind)}' is not supported by this agent-backed endpoint`) };
	}
	if (messages.length === 0) return { error: wireError(400, "invalid_request_error", "'input' must contain at least one message") };
	return { messages };
}

function respContentText(content) {
	if (typeof content === "string") return { text: content };
	if (content === undefined || content === null) return { text: "" };
	if (!Array.isArray(content)) return { error: wireError(400, "invalid_request_error", "content must be a string or an array of parts") };
	let out = "";
	for (const part of content) {
		if (part !== null && typeof part === "object" && typeof part.text === "string") {
			out += part.text;
			continue;
		}
		return { error: wireError(400, "invalid_request_error", "content parts must carry a text string (images are not supported)") };
	}
	return { text: out };
}

/** Normalize a Responses request into the chat validation used above. */
function orchestrateResponses(body, isFirst) {
	if (body === null || typeof body !== "object" || Array.isArray(body)) return { error: wireError(400, "invalid_request_error", "request body must be a JSON object") };
	const conv = responsesInputToChat(body.input);
	if ("error" in conv) return { error: conv.error };
	// Reuse the chat validator with the Responses-appropriate field mapping.
	// stream/model/max_output_tokens/stream_options are honored. Function calling
	// belongs to the agent, so the rejected keys are copied across rather than
	// filtered out: the client gets the same 400 the chat endpoint gives instead
	// of having its tools silently ignored. previous_response_id is accepted and
	// ignored — the sticky (tenant, preset, session) session is the store.
	const instructions = typeof body.instructions === "string" ? body.instructions : undefined;
	const parsed = parseChatRequest(
		{
			// `instructions` is the Responses spelling of a system message.
			messages: instructions === undefined || instructions === "" ? conv.messages : [{ role: "system", content: instructions }, ...conv.messages],
			...(body.stream !== undefined ? { stream: body.stream } : {}),
			...(body.model !== undefined ? { model: body.model } : {}),
			...(body.max_output_tokens !== undefined ? { max_completion_tokens: body.max_output_tokens } : {}),
			...(body.stream_options !== undefined ? { stream_options: body.stream_options } : {}),
			// Responses `text.format` (and the compat top-level `response_format`) map to
			// the chat `response_format`, so structured output is honored the same way.
			...(body.text !== null && typeof body.text === "object" && body.text.format !== undefined ? { response_format: body.text.format } : {}),
			...(body.response_format !== undefined ? { response_format: body.response_format } : {}),
			...Object.fromEntries(Object.keys(REJECTED_KEYS).filter((key) => key in body).map((key) => [key, body[key]])),
		},
		isFirst,
	);
	if ("error" in parsed) return { error: parsed.error };
	return {
		value: {
			...parsed.value,
			instructions,
			previousResponseId: body.previous_response_id ?? null,
		},
	};
}

function responseBody(responseId, created, model, outcome, request, itemId = `msg_${randomUUID().replace(/-/g, "")}`) {
	const usage = usageBody(outcome.usage);
	return {
		id: responseId,
		object: "response",
		created_at: created,
		// A max-token ending is a truncation, not a completed answer.
		status: outcome.finish === "length" ? "incomplete" : "completed",
		error: null,
		incomplete_details: outcome.finish === "length" ? { reason: "max_output_tokens" } : null,
		instructions: request.instructions ?? null,
		metadata: {},
		model,
		output: [responseItem(itemId, "completed", outcome.text)],
		parallel_tool_calls: true,
		previous_response_id: request.previousResponseId ?? null,
		reasoning: { effort: null, summary: null },
		store: false,
		temperature: null,
		text: { format: { type: "text" } },
		tool_choice: "auto",
		tools: [],
		top_p: null,
		truncation: "disabled",
		usage: {
			input_tokens: usage?.prompt_tokens ?? 0,
			output_tokens: usage?.completion_tokens ?? 0,
			total_tokens: usage?.total_tokens ?? 0,
			input_tokens_details: { cached_tokens: outcome.usage?.cacheReadTokens ?? 0 },
			output_tokens_details: { reasoning_tokens: outcome.usage?.reasoningTokens ?? 0 },
		},
		user: null,
	};
}

/** One `output_text` content part, as it appears in every Responses item. */
function responsePart(text) {
	return { type: "output_text", text, annotations: [] };
}

/** One assistant message item, in the state the event names. */
function responseItem(id, status, text) {
	return { id, type: "message", status, role: "assistant", content: [responsePart(text)] };
}

/**
 * Open a Responses stream.
 *
 * The lifecycle events a client waits on are written before the turn runs: a
 * long answer must not look hung, and a proxy with an idle timeout must not cut
 * it. The item id is chosen here so the closing events name the same message.
 */
function openResponsesStream(inflight, res, request) {
	let sequence = 0;
	const send = (event, payload) => {
		if (res.writableEnded) return;
		res.write(`event: ${event}\n`);
		res.write(`data: ${JSON.stringify({ type: event, sequence_number: ++sequence, ...(payload === undefined ? {} : payload) })}\n\n`);
	};
	const itemId = `msg_${randomUUID().replace(/-/g, "")}`;
	// Everything before `response.completed` describes a response that has not
	// finished, so the settled body would be wrong here.
	const opening = {
		...responseBody(inflight.completionId, inflight.created, inflight.model, { text: "", finish: "stop" }, request, itemId),
		status: "in_progress",
		usage: null,
		output: [],
	};
	send("response.created", { response: opening });
	send("response.in_progress", { response: opening });
	send("response.output_item.added", { output_index: 0, item: responseItem(itemId, "in_progress", "") });
	send("response.content_part.added", { item_id: itemId, output_index: 0, content_index: 0, part: responsePart("") });
	inflight.responsesStream = { send, itemId };
}

/** Close a Responses stream with the settled text. */
function closeResponsesStream(inflight, res, outcome, request) {
	const { send, itemId } = inflight.responsesStream;
	const text = outcome.text;
	const part = responsePart(text);
	if (text.length > 0) send("response.output_text.delta", { item_id: itemId, output_index: 0, content_index: 0, delta: text });
	send("response.output_text.done", { item_id: itemId, output_index: 0, content_index: 0, text });
	send("response.content_part.done", { item_id: itemId, output_index: 0, content_index: 0, part });
	send("response.output_item.done", { output_index: 0, item: responseItem(itemId, "completed", text) });
	const response = responseBody(inflight.completionId, inflight.created, inflight.model, outcome, request, itemId);
	send("response.completed", { response });
	res.end();
}

//#endregion

//#region plugin (agent gateway)
function apply(ctx, rawConfig) {
	const config = resolveConfig(rawConfig);
	const logger = typeof ctx.logger === "function" ? ctx.logger("openai-gateway") : { info() {}, warn() {}, error() {}, debug() {} };
	const agents = ctx.agents;
	const webServer = ctx.get("webServer");
	if (webServer === undefined) {
		logger.warn("openai-gateway: no webServer in context; endpoint not mounted");
		return;
	}
	const agentPresets = ctx.get("agentPresets");
	const agentDefaultModel = ctx.get("agentDefaultModel");
	if (agentPresets === undefined) logger.warn("openai-gateway: no agentPresets service; preset header values are opaque session keys");
	if (agentDefaultModel === undefined) logger.warn("openai-gateway: no agentDefaultModel service; requests without a real model id create sessions without a model");

	// Optional browser half: a sidebar entry showing the live base URL and an
	// editor for this row's configuration. Changes are persisted through
	// `configEditor`, so the profile patch stays the single source of truth and
	// the Loader decides when to reload this plugin.
	const configEditor = ctx.get("configEditor");
	const findEntry = () => {
		if (configEditor === undefined) return undefined;
		const own = ctx.fiber?.entry;
		if (own !== undefined) return own;
		try {
			return configEditor.entries().find((row) => row.options?.name === "dsh-openai-gateway");
		} catch {
			return undefined;
		}
	};
	const llm = ctx.get("llm");
	// 升级（2026-11-28）：profile 配置里仍是明文 apiKeys 时，自动改写为
	// apiKeyMap 哈希存储，明文从此不出现在配置文件中。
	if (rawConfig !== null && typeof rawConfig === "object" && Array.isArray(rawConfig.apiKeys) && rawConfig.apiKeys.length > 0
		&& configEditor !== undefined && typeof configEditor.edit === "function") {
		void (async () => {
			try {
				const map = {};
				for (const key of rawConfig.apiKeys) {
					const text = String(key).trim();
					if (text === "") continue;
					map[hashApiKey(text)] = apiKeyHintOf(text);
				}
				const entry = findEntry();
				if (entry === undefined || Object.keys(map).length === 0) return;
				await configEditor.edit(entry, (current) => {
					const { apiKeys: legacy, ...rest } = current;
					rest.apiKeyMap = { ...(typeof current.apiKeyMap === "object" && current.apiKeyMap !== null ? current.apiKeyMap : {}), ...map };
					return rest;
				});
				logger.info("openai-gateway: plaintext apiKeys migrated to hashed storage");
			} catch (error) {
				logger.warn(`openai-gateway: apiKeys hash migration failed: ${error instanceof Error ? error.message : String(error)}`);
			}
		})();
	}
	const view = async (cfg, canSave) => ({
		...configView(cfg, canSave),
		presets: await presetCatalog(agentPresets),
		models: await modelCatalog(llm),
	});
	mountUiStatus(ctx, config, webServer, {
		read: () => view(config, configEditor !== undefined && findEntry() !== undefined),
		save: async (patch) => {
			if (configEditor === undefined) throw new Error("当前 profile 没有 configEditor 服务，配置只能在 profile 文件里修改");
			const entry = findEntry();
			if (entry === undefined) throw new Error("找不到 dsh-openai-gateway 的 Loader 条目，无法保存配置");
			let saved;
			await configEditor.edit(entry, (current) => {
				const candidate = mergeOpenAiApiConfig(current, patch);
				// Validate before the editor persists: an invalid row would fail the
				// next apply, and the panel would have nothing to report it against.
				saved = resolveConfig(candidate);
				return candidate;
			});
			return view(saved ?? config, true);
		},
	});
	logger.info(
		"openai-gateway: panel config editor %s (loader entry %s)",
		configEditor === undefined ? "unavailable" : "ready",
		findEntry() === undefined ? "not found" : "found",
	);

	const wireModel = config.model;
	/**
	 * Workspace layout (2026-11-27): every agent preset gets its own directory,
	 * created on demand under a fixed root. Not configurable — separate roots
	 * per preset avoid workspace migration when settings change.
	 */
	// 数据目录固定：工作区（workspaces/<预设id>）与会话映射库（session-map.db）
	// 都在 DSH_HOME/openai-gateway 下，随用随建。
	// 数据目录：openai-gateway。改名迁移（2026-11-28）：旧 openai-api 目录
	// （工作区 + 会话映射库）存在且新目录尚未建立时，整体拷贝过来，数据无缝延续。
	const dataDir = join(process.env.DSH_HOME ?? join(homedir(), ".dsh"), "openai-gateway");
	const legacyDir = join(process.env.DSH_HOME ?? join(homedir(), ".dsh"), "openai-api");
	try {
		if (!existsSync(dataDir) && existsSync(legacyDir)) {
			cpSync(legacyDir, dataDir, { recursive: true });
			logger.info("openai-gateway: migrated data directory from openai-api");
		}
	} catch (error) {
		logger.warn(`openai-gateway: data migration skipped: ${error instanceof Error ? error.message : String(error)}`);
	}
	const workspaceBase = join(dataDir, "workspaces");
	const WORKSPACE_DIR_RE = /[^A-Za-z0-9._-]/g;
	const sessionDirFor = (modelId) => join(workspaceBase, (modelId ?? "default").replace(WORKSPACE_DIR_RE, "-"));
	// 角色会话持久化补丁（2026-09-05）：跨 dsh web 重启复用一个角色最后的
	// 未归档 dsh 会话，避免同名会话堆积。键做哈希——它含 API key，磁盘上不该
	// 留下原文；写入走临时文件 + fsync + rename，半截文件会让整份映射失效。
	// 角色会话持久化补丁（2026-09-05）：跨 dsh web 重启复用一个角色最后的
	// 未归档 dsh 会话，避免同名会话堆积。键做哈希——它含 API key，磁盘上不该
	// 留下原文。
	/**
	 * 嵌入式 SQLite 存储（2026-11-27）：node:sqlite 是 Node 24 内置模块，零依赖。
	 * 数据库固定在数据目录下（session-map.db），不可配置；容量与 TTL 可配置，
	 * 淘汰与过期各是一条 DELETE。旧 JSON 映射存在时导入一次。
	 */
	const SESSION_MAP_DB = join(dataDir, "session-map.db");
	// 两种淘汰策略可共存：TTL 过滤过期条目，容量按最后使用时间淘汰最旧。
	// 任一为 0 即关闭该策略；两者都为 0 = 永久保留。
	const SESSION_MAP_MAX = config.sessionMapMax;
	const SESSION_MAP_TTL_MS = config.sessionMapTtlDays > 0 ? config.sessionMapTtlDays * 24 * 60 * 60 * 1000 : 0;
	const mapKey = (key) => createHash("sha256").update(key).digest("hex").slice(0, 32);
	let mapDb;
	let mapStmtGet;
	let mapStmtUpsert;
	let mapStmtTtlDelete;
	let mapStmtMaxDelete;
	try {
		mkdirSync(dirname(SESSION_MAP_DB), { recursive: true, mode: 0o700 });
		mapDb = new DatabaseSync(SESSION_MAP_DB);
		mapDb.exec("CREATE TABLE IF NOT EXISTS session_map (key TEXT PRIMARY KEY, id TEXT NOT NULL, ts INTEGER NOT NULL)");
		// 语句启动时准备一次并常驻（close 会自动 finalization），避免每次调用
		// 新建语句对象导致 GC 时序不确定、句柄滞留。
		mapStmtGet = mapDb.prepare("SELECT id, ts FROM session_map WHERE key = ?");
		mapStmtUpsert = mapDb.prepare("INSERT INTO session_map(key, id, ts) VALUES(?, ?, ?) ON CONFLICT(key) DO UPDATE SET id = excluded.id, ts = excluded.ts");
		mapStmtTtlDelete = mapDb.prepare("DELETE FROM session_map WHERE ts <= ?");
		mapStmtMaxDelete = mapDb.prepare("DELETE FROM session_map WHERE key NOT IN (SELECT key FROM session_map ORDER BY ts DESC LIMIT ?)");
		// 一次性迁移：旧 openai-api 时代的 JSON / SQLite 映射（若存在）合并导入；
		// INSERT OR IGNORE 保证重复启动幂等，新库已有的行不会被覆盖。
		try {
			const insert = mapDb.prepare("INSERT OR IGNORE INTO session_map(key, id, ts) VALUES(?, ?, ?)");
			try {
				const legacyJson = JSON.parse(readFileSync(join(dataDir, "session-map.json"), "utf8"));
				for (const [hashedKey, entry] of Object.entries(typeof legacyJson === "object" && legacyJson !== null ? legacyJson : {})) {
					if (typeof entry?.id === "string" && typeof entry?.ts === "number") insert.run(hashedKey, entry.id, entry.ts);
				}
			} catch { /* 没有旧 JSON */ }
			try {
				const legacyDb = new DatabaseSync(join(process.env.DSH_HOME ?? join(homedir(), ".dsh"), "openai-api", "session-map.db"), { readOnly: true });
				try {
					for (const row of legacyDb.prepare("SELECT key, id, ts FROM session_map").all()) insert.run(row.key, row.id, row.ts);
				} finally {
					legacyDb.close();
				}
			} catch { /* 没有旧 SQLite 库 */ }
		} catch (error) {
			logger.warn(`openai-gateway: legacy session map import skipped: ${error instanceof Error ? error.message : String(error)}`);
		}
	} catch (error) {
		// SQLite 不可用时降级为无持久化：会话仍在内存中复用，只是跨重启不恢复。
		mapDb = undefined;
		logger.warn(`openai-gateway: session map database unavailable (${error instanceof Error ? error.message : String(error)}); resume across restarts disabled`);
	}
	const sessionMapExpired = (ts) => SESSION_MAP_TTL_MS > 0 && typeof ts === "number" && Date.now() - ts > SESSION_MAP_TTL_MS;
	function sessionMapLookup(key) {
		if (mapStmtGet === undefined) return undefined;
		try {
			const row = mapStmtGet.get(mapKey(key));
			if (row === undefined || sessionMapExpired(row.ts)) return undefined;
			return typeof row.id === "string" ? row.id : undefined;
		} catch (error) {
			logger.warn(`openai-gateway: session map read failed: ${error instanceof Error ? error.message : String(error)}`);
			return undefined;
		}
	}
	// 复用即续期：每次实际复用映射（含内存复用的节流续写）都刷新 ts。
	const sessionMapTouched = new Map();
	const SESSION_MAP_TOUCH_INTERVAL = 60 * 60 * 1000;
	function sessionMapTouch(key, id, force = false) {
		const last = sessionMapTouched.get(key) ?? 0;
		if (!force && Date.now() - last < SESSION_MAP_TOUCH_INTERVAL) return;
		sessionMapTouched.set(key, Date.now());
		sessionMapSet(key, id);
	}
	function sessionMapSet(key, id) {
		if (mapStmtUpsert === undefined) return;
		try {
			const now = Date.now();
			mapStmtUpsert.run(mapKey(key), id, now);
			// 容量与 TTL 各自一条 DELETE；任一策略为 0 即跳过。
			if (SESSION_MAP_TTL_MS > 0) mapStmtTtlDelete.run(now - SESSION_MAP_TTL_MS);
			if (SESSION_MAP_MAX > 0) mapStmtMaxDelete.run(SESSION_MAP_MAX);
		} catch (error) {
			logger.warn(`openai-gateway: session map save skipped: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	// 归档列表随会话增长，而每个复用会话的请求都要查一次；宿主每次归档会替换
	// 整个数组（不可变更新），因此按数组引用缓存成 Set 即可，命中为 O(1)。
	let archivedSource;
	let archivedIds = new Set();
	const isArchived = (sessionId) => {
		const list = ctx.get("workspaceRegistry")?.archivedSessionIds;
		if (list !== archivedSource) {
			archivedSource = list;
			archivedIds = new Set(list ?? []);
		}
		return archivedIds.has(sessionId);
	};
	const records = new Map(); // sessionKey -> SessionRecord
	const bySession = new Map(); // session.id -> SessionRecord
	const creating = new Set();
	let closed = false;
	// 原生排队并发（2026-12-05）：同一会话允许多个请求并存——DSH agent 的 inbox
	// 本身就是队列，忙碌时 followup 的消息会在当前回合结束后依次处理。并发请求
	// 只挂各自的 SSE 连接，事件按 turn 路由。上限仅防重试风暴堆积。
	const MAX_INFLIGHT_PER_SESSION = 8;

	/** Settle once, after ordered output and agent activity have both stopped. */
	const settleAfterQuiescence = async (record, inflight) => {
		if (inflight.settlementStarted) return;
		inflight.settlementStarted = true;
		try {
			if (inflight.messageQueued) {
				// The agent may close its own turn after starting teammates.
				// The caller asked for the completed task, so follow the whole
				// subagent tree the way the ACP and headless hosts do: wait for
				// idle, join progressing children, and re-check that a notice
				// did not start another turn behind the wait.
				const subagents = ctx.get("subagents");
				const idleAt = (seq) => record.agent.status === "idle" && record.agent.session.seq === seq;
				while (true) {
					await record.agent.whenIdle();
					await record.outputTail;
					if (!record.inflights.has(inflight)) return;
					if (inflight.cancelRequested) break;
					const idleSeq = record.agent.session.seq;
					const children = (await subagents?.waitForTreeWork?.(record.agent)) ?? false;
					if (!record.inflights.has(inflight)) return;
					if (inflight.cancelRequested) break;
					if (children || !idleAt(idleSeq)) continue;
					break;
				}
			}
			if (!record.inflights.has(inflight)) return;
			const reason = inflight.endReason;
			if (!inflight.cancelRequested) {
				if (inflight.agentError) throw inflight.agentError;
				if (inflight.outputError) throw inflight.outputError;
				if (reason === undefined) throw new Error("turn ended without a turn/end event");
				if (reason?.kind === "error") throw new Error(reason.error?.message ?? "unknown");
			}
			inflight.resolve({ text: inflight.text, usage: inflight.usage, finish: inflight.cancelRequested ? "stop" : finishReason(reason) });
		} catch (error) {
			inflight.reject(error instanceof Error ? error : new Error(String(error)));
		} finally {
			record.inflights.delete(inflight);
			if (record.activeInflight === inflight) record.activeInflight = undefined;
		}
	};

	// ── session/event: committed assistant text + turn end ─────────
	const onSessionEvent = (session, event) => {
		const record = bySession.get(session.header.id);
		if (!record || record.agent.session !== session) return;
		if (event.type === "turn/start") {
			// 已有 inflight 认领了这个 turn（inbox claimed 正常投递）。
			if ([...record.inflights].some((entry) => entry.turn === event.data.turn)) return;
			// 认领兜底 1：唯一一个尚未认领回合的在途请求（claimed 事件缺失/迟到时，
			// 这个新回合必然属于它）。
			const unclaimed = [...record.inflights].filter((entry) => entry.turn === -1);
			if (unclaimed.length === 1) {
				unclaimed[0].turn = event.data.turn;
				return;
			}
			// A teammate's completion notice starts a fresh lead turn: attribute it
			// to the single inflight whose own turn already ended, so its final
			// summary still belongs to that request.
			const candidates = [...record.inflights].filter((entry) => entry.endReason !== undefined);
			if (candidates.length === 1) {
				candidates[0].turn = event.data.turn;
				candidates[0].endReason = undefined;
			}
			return;
		}
		if (event.type !== "assistant/message" && event.type !== "turn/end" && event.type !== "tool/call" && event.type !== "tool/result") return;
		// 原生排队并发：按 turn 把事件路由到所属请求；不属于任何在途请求的 turn
		// （例如废弃的排队消息）直接忽略。
		const inflight = [...record.inflights].find((entry) => entry.turn === event.data.turn);
		if (!inflight) return;
		if (event.type === "turn/end") {
			if (inflight.turn !== event.data.turn) return;
			if (inflight.endReason === undefined) inflight.endReason = event.data.reason;
			void settleAfterQuiescence(record, inflight);
		} else if (event.type === "assistant/message") {
			if (inflight.turn !== event.data.turn) return;
			record.outputTail = record.outputTail.then(() => {
				let streamed = "";
				for (const block of event.data.message.content) {
					if (block.type === "thinking" && typeof block.text === "string" && block.text !== "" && config.streamProgress) {
						// 思考块映射为 reasoning_content（DeepSeek 兼容字段），仅流式推进时可见。
						streamed += block.text;
						inflight.emit?.(sseFrame(chunkBody({ id: inflight.completionId, created: inflight.created, model: inflight.model, delta: { reasoning_content: block.text } })));
					}
				}
				const text = event.data.message.content.filter((block) => block.type === "text" && block.text !== "").map((block) => block.text).join("\n");
				if (text === "") {
					if (streamed !== "") inflight.lastEmitAt = Date.now();
					return;
				}
				inflight.text += inflight.text === "" ? text : `\n\n${text}`;
				inflight.usage = addUsage(inflight.usage, event.data.usage);
				inflight.lastEmitAt = Date.now();
				inflight.emit?.(sseFrame(chunkBody({ id: inflight.completionId, created: inflight.created, model: inflight.model, delta: { content: text } })));
			}).catch((error) => {
				inflight.outputError ??= error instanceof Error ? error : new Error(String(error));
				logger.warn(`openai-gateway: output delivery failed: ${String(error)}`);
			});
		} else if (config.streamProgress && typeof inflight.emit === "function") {
			// 工具执行进度（streamProgress 开启且正在流式响应时）映射为 reasoning_content，
			// 让长任务客户端能看到 "⏺ 工具名 参数" 的实时步骤流。
			const step = event.type === "tool/call"
				? `⏺ ${event.data.name} ${String(event.data.arguments ?? "").slice(0, 200)}`
				: `⏺ ${event.data.name ?? "tool"} ✓`;
			inflight.emit?.(sseFrame(chunkBody({ id: inflight.completionId, created: inflight.created, model: inflight.model, delta: { reasoning_content: `${step}\n` } })));
			inflight.lastEmitAt = Date.now();
		}
	};

	const onInboxClaimed = ({ agent, message, turn }) => {
		const record = bySession.get(agent.session.id);
		if (record === undefined || record.agent !== agent) return;
		const inflight = [...record.inflights].find((entry) => entry.messageId === message.id);
		if (inflight === undefined) return;
		inflight.turn = turn;
		record.activeInflight = inflight;
		// 客户端在其回合开始前已断开：立即取消这个回合，不浪费执行。
		if (inflight.cancelRequested) cancel(record);
	};

	const onAgentError = ({ agent, turn, error }) => {
		const record = bySession.get(agent.session.id);
		if (record === undefined || record.agent !== agent) return;
		const inflight = [...record.inflights].find((entry) => entry.turn === turn);
		if (inflight === undefined) return;
		inflight.agentError = error instanceof Error ? error : new Error(String(error));
		settleAfterQuiescence(record, inflight);
	};

	const disposeListeners = [
		ctx.on("session/event", onSessionEvent),
		ctx.on("agent/inbox/claimed", onInboxClaimed),
		ctx.on("agent/error", onAgentError),
	];

	// ── auth (apiKeyHashes tenant model) ─────────────────────────
	// No key hashes => no authentication at all: every peer that can reach the
	// listener is served as the keyless tenant (''). The listener is loopback
	// unless the deployment proxies it, so this is the "local tool" posture.
	// With keys set, the presented `Bearer <key>` is SHA-256 hashed and matched
	// against the stored hashes (constant time); the hash prefix is the tenant.
	// Plaintext keys never persist anywhere.
	const acceptedHashes = Object.keys(config.apiKeyMap);
	const requireAuth = (req) => {
		if (acceptedHashes.length === 0) return "";
		const header = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
		if (!header.startsWith("Bearer ")) return undefined;
		const presented = hashApiKey(header.slice(7).trim());
		for (const hash of acceptedHashes) {
			if (constantTimeEquals(presented, hash)) return hash.slice(0, 16);
		}
		return undefined;
	};

	const forget = (key, record) => {
		if (records.get(key) === record) records.delete(key);
		if (bySession.get(record.agent.session.id) === record) bySession.delete(record.agent.session.id);
	};

	const cancelInflight = (record, inflight) => {
		if (!record || !inflight) return;
		inflight.cancelRequested = true;
		// 只有该请求拥有 agent 当前回合时才中止执行；仍在 inbox 排队的消息由
		// onInboxClaimed 在其回合开始时再取消，避免误伤其它并发请求的回合。
		if (record.activeInflight === inflight) {
			try {
				record.agent.cancel({ kind: "user" });
			} catch {
				// The agent may already be disposed.
			}
		}
	};

	const cancel = (record) => {
		if (!record) return;
		for (const inflight of [...record.inflights]) cancelInflight(record, inflight);
	};

	// Shared per-endpoint session acquisition + prompt admission. Returns a
	// bound run that the caller awaits for the outcome.
	const acquireAndRun = async (req, res, request, isChat) => {
		const model = request.model ?? wireModel;
		const inflight = {
			completion: undefined,
			resolve: undefined,
			reject: undefined,
			messageId: "",
			messageQueued: false,
			turn: -1,
			endReason: undefined,
			text: "",
			usage: undefined,
			cancelRequested: false,
			settlementStarted: false,
			outputError: undefined,
			agentError: undefined,
			completionId: isChat ? newCompletionId() : newResponseId(),
			created: Math.floor(Date.now() / 1000),
			model,
			emit: undefined,
		};
		inflight.completion = new Promise((resolve, reject) => {
			inflight.resolve = resolve;
			inflight.reject = reject;
		});
		// Some paths answer the request and return without awaiting this promise
		// (a refused admission). An unconsumed rejection terminates a Node host by
		// default, so give it a handler that keeps the await semantics below.
		inflight.completion.catch(() => undefined);

		const sessionKey = req.openaiSessionKey;
		let existing = records.get(sessionKey);
		// 角色会话补丁（2026-09-02）：会话已被 dsh-web 归档 → 废弃并重建（新 dsh 会话）。
		// 归档只是 workspace 集合标记，agent 仍存活；不检查会导致后续请求 500/卡死 in flight。
		if (existing !== undefined && isArchived(existing.agent.session.id)) {
			logger.warn(`openai-gateway: session ${existing.agent.session.id} archived; recreating`);
			forget(sessionKey, existing);
			await existing.dispose().catch(() => undefined);
			existing = undefined;
		}
		let record;
		if (existing !== undefined) {
			record = existing;
			// 复用即续期：内存复用也刷新映射时间戳（节流，避免每请求写盘）。
			// 一次性会话（无 X-Session-Id）从不持久化、也不存在复用。
			if (!req.openaiSessionEphemeral) sessionMapTouch(sessionKey, existing.agent.session.id);
		} else {
			creating.add(sessionKey);
			try {
				const selection = agentDefaultModel?.currentSelection?.();
				const agentOptions = {};
				// The model id names an agent, not an LLM route: the preset owns the
				// model, so the request never overrides it.
				if (request.maxTokens !== undefined) agentOptions.maxTokens = request.maxTokens;

				let presetId;
				let presetName;
				let setup;
				if (agentPresets !== undefined) {
					let row;
					try {
						row = await agentPresets.resolve(request.presetKey === "" ? undefined : request.presetKey);
					} catch (error) {
						const roster = await agentPresets.list().catch(() => undefined);
						const ids = roster !== undefined && roster.length > 0 ? roster.map((preset) => preset.id).join(", ") : "(none discovered)";
						logger.warn(`openai-gateway: unknown agent preset ${JSON.stringify(request.presetKey)}: ${error instanceof Error ? error.message : String(error)}`);
						sendError(res, 400, "invalid_request_error", `unknown agent preset ${JSON.stringify(request.presetKey)}; available presets: ${ids}`);
						return undefined;
					}
					if (row.broken !== undefined) {
						const reason = row.broken === null || typeof row.broken !== "object" ? String(row.broken) : JSON.stringify(row.broken);
						sendError(res, 400, "invalid_request_error", `agent preset ${JSON.stringify(row.id)} is unusable: ${reason}`);
						return undefined;
					}
					presetId = row.id;
					presetName = typeof row.name === "string" && row.name !== "" ? row.name : typeof row.title === "string" && row.title !== "" ? row.title : presetId;
					setup = async (agentCtx) => {
						await agentPresets.mount(agentCtx, presetId);
					};
				}
				// Per-preset model first, then the global override, then the host default.
				// The chosen model may belong to a provider other than the default
				// selection (e.g. the built-in DeepSeek account), so resolve its provider.
				const chosenModel = (presetId !== undefined && config.modelByPreset[presetId]) ?? config.modelOverride ?? selection?.model;
				agentOptions.model = chosenModel;
				let modelRow;
				if (chosenModel === selection?.model) {
					agentOptions.provider = selection?.provider;
				} else {
					modelRow = await resolveModelRow(llm, chosenModel);
					agentOptions.provider = modelRow?.provider ?? selection?.provider;
				}
				// The session workspace is keyed by the agent preset id and created
				// on demand — no pre-setup. Its display name is the agent's name.
				const sessionCwd = sessionDirFor(presetId);
				mkdirSync(sessionCwd, { recursive: true });
				const meta = { cwd: sessionCwd };
				if (presetId !== undefined) meta.agentPreset = presetId;
				let handle;
				// 角色会话持久化补丁（2026-09-05）：先尝试恢复该角色上次使用的
				// dsh 会话（跨宿主重启后 records 为空，旧实现直接新建会话导致
				// 同名会话堆积）；resume 失败（会话已销毁/不可恢复）或目标会话
				// 已归档时回退 create 新会话。
				const persistedId = req.openaiSessionEphemeral ? undefined : sessionMapLookup(sessionKey);
				if (persistedId !== undefined) {
					try {
						const resumed = await agents.resume({
							resumeSessionId: persistedId,
							agentOptions,
							setup,
						});
						// 归档只是 workspace 集合标记：恢复到的会话若已归档，同样要重建。
						if (isArchived(resumed.agent.session.id)) {
							logger.warn(`openai-gateway: resumed session ${persistedId} archived; recreating`);
							await resumed.dispose().catch(() => undefined);
						} else {
							handle = resumed;
							// 从映射恢复成功 = 该角色再次使用，强制续期时间戳。
							sessionMapTouch(sessionKey, persistedId, true);
							logger.info(`openai-gateway: resumed dsh session ${persistedId} (role=${req.openaiSessionId ?? ""})`);
						}
					} catch (error) {
						logger.warn(`openai-gateway: session resume failed (${error instanceof Error ? error.message : String(error)}); creating new`);
					}
				}
				if (handle === undefined) {
					try {
						handle = await agents.create({ sessionId: `openai-gateway-${randomUUID()}`, meta, agentOptions, setup });
					} catch (error) {
						logger.error(`openai-gateway: session creation failed for preset ${JSON.stringify(request.presetKey)}: ${error instanceof Error ? error.message : String(error)}`);
						sendError(res, 500, "api_error", `session creation failed: ${error instanceof Error ? error.message : String(error)}`);
						return undefined;
					}
				}
				if (closed || req.openaiClientGone) {
					await handle.dispose().catch(() => undefined);
					if (!res.writableEnded) sendError(res, 503, "api_error", "the openai-gateway plugin is shutting down");
					return undefined;
				}
				// Windows 本地补丁（2026-08-31）：会话创建后挂到对应 cwd 的工作区，
				// 否则会话在 web 端显示"未分组"。工作区目录由会话创建时按需生成；
				// 这里同样按需注册（create），实现"自动创建、无需提前映射"。
				try {
					const workspaceRegistry = ctx.get("workspaceRegistry");
					if (workspaceRegistry !== undefined) {
						let workspace = await workspaceRegistry.resolveByPath(sessionCwd);
						if (workspace === undefined && typeof workspaceRegistry.create === "function") {
							// 工作区目录用预设 id；web 端显示名用 Agent 名字。
							workspace = await workspaceRegistry.create(sessionCwd, presetName ?? presetId ?? "openai-gateway");
						}
						if (workspace !== undefined) await workspace.attachSession(handle.agent.session.id);
					}
				} catch (error) {
					logger.warn(`openai-gateway: workspace attach skipped: ${error instanceof Error ? error.message : String(error)}`);
				}
				// 角色会话补丁（2026-09-02）：X-Session-Id 非空 → 会话标题 = 角色名
				// （dsh-web 按角色名显示会话）。客户端对中文角色名 URL 编码，这里还原；
				// 标题为 user source（固定，不再自动生成）。
				if (req.openaiSessionId !== undefined && req.openaiSessionId !== "") {
					try {
						const titleSvc = ctx.get("sessionTitle");
						if (titleSvc !== undefined) {
							let title = req.openaiSessionId;
							try { title = decodeURIComponent(title); } catch (error) { /* 非编码值原样使用 */ }
							titleSvc.rename(handle.agent.session, title);
							logger.info(`openai-gateway: session titled ${JSON.stringify(title)}`);
						}
					} catch (error) {
						logger.warn(`openai-gateway: session title rename skipped: ${error instanceof Error ? error.message : String(error)}`);
					}
				}
				record = { agent: handle.agent, dispose: () => handle.dispose(), outputTail: Promise.resolve(), inflights: new Set(), activeInflight: undefined };
				records.set(sessionKey, record);
				bySession.set(record.agent.session.id, record);
				// 一次性会话（无 X-Session-Id）同样只走内存，不落盘。
				if (!req.openaiSessionEphemeral) sessionMapSet(sessionKey, record.agent.session.id);
			} finally {
				creating.delete(sessionKey);
			}
		}

		// Reserve the prompt slot, then queue. While busy, the DSH inbox holds the
		// message and the agent processes it after the current turn — native
		// queueing, no plugin-side rejection.
		const message = { id: randomUUID(), role: "user", content: [{ type: "text", text: request.promptText }], source: { kind: "user" } };
		inflight.messageId = message.id;
		record.inflights.add(inflight);
		try {
			record.agent.followup(message);
		} catch (error) {
			record.inflights.delete(inflight);
			// 角色会话补丁（2026-09-02）：无论新建还是复用，admission 失败都清理
			// （会话已失效/被归档），下次请求自动创建新会话，不再卡死 in flight。
			forget(sessionKey, record);
			await record.dispose().catch(() => undefined);
			inflight.reject(error instanceof Error ? error : new Error(String(error)));
			sendError(res, 500, "api_error", `prompt admission failed: ${error instanceof Error ? error.message : String(error)}`);
			return undefined;
		}
		inflight.messageQueued = true;
		return { record, inflight };
	};

	// ── routes ──────────────────────────────────────────────────
	const disposeRoutes = [
		webServer.register({
			kind: "exact",
			path: `${config.pathPrefix}/models`,
			// DSH 0.2.2+ WebServer requires an explicit route admission policy.
			// The gateway authenticates API clients itself (apiKeyMap / Bearer),
			// so these public OpenAI-compatible endpoints cannot require a DSH
			// browser Peer / Cookie.
			auth: "anonymous",
			handler: (req, res) => {
				if (!authorizeOptions(req, res, config)) return;
				if (req.method !== "GET") return sendError(res, 405, "invalid_request_error", "method not allowed: use GET");
				if (requireAuth(req) === undefined) return sendError(res, 401, "invalid_request_error", "invalid API key");
				// The catalog is the host's agent roster, so it is read per request:
				// a preset added in Settings appears without restarting anything.
				void (async () => {
					const presets = await presetCatalog(agentPresets);
					if (responseEnded(res)) return;
					sendJson(res, 200, modelsBody(presets, config));
				})();
			},
		}),
		webServer.register({
			kind: "exact",
			path: `${config.pathPrefix}/chat/completions`,
			auth: "anonymous",
			handler: (req, res) => void serve(req, res, true),
		}),
		webServer.register({
			kind: "exact",
			path: `${config.pathPrefix}/responses`,
			auth: "anonymous",
			handler: (req, res) => void serve(req, res, false),
		}),
	];

	// Auth, identity, admission and cancellation share one path; only wire
	// framing differs. There are two protocols, so no callback registry is needed.
	async function serve(req, res, isChat) {
		try {
			// Order matters: origin fence, then method, then the key.
			if (!authorizeOptions(req, res, config)) return;
			if (req.method !== "POST") return sendError(res, 405, "invalid_request_error", "method not allowed: use POST");
			const tenantKey = requireAuth(req);
			if (tenantKey === undefined) return sendError(res, 401, "invalid_request_error", "invalid API key");
			const sessionIdRaw = req.headers["x-session-id"];
			if (Array.isArray(sessionIdRaw) || (typeof sessionIdRaw === "string" && sessionIdRaw.includes(","))) {
				return sendError(res, 400, "invalid_request_error", "x-session-id must be sent once, with a single value");
			}
			// 角色会话补丁（2026-09-02）：X-Session-Id 把会话身份扩展为
			// (tenant, preset, sessionId) —— 每个角色独立 dsh 会话；值由客户端
			// URL 编码（中文角色名安全传输），创建时还原为会话标题。
			const sessionIdKey = typeof sessionIdRaw === "string" ? sessionIdRaw.trim() : "";
			req.openaiSessionId = sessionIdKey;

			const body = await readJsonBody(req, res, config.maxBodyBytes);
			if (body === undefined) return;

			// The model id names the agent: anything except the configured fallback
			// id is used verbatim as a DSH agent preset.
			const requestedModel = typeof body.model === "string" ? body.model.trim() : "";
			const presetKey = requestedModel === "" || requestedModel === config.model ? "" : requestedModel;
			// 一次性会话修复（2026-12-07）：X-Session-Id 是唯一的多轮续接开关。
			// 客户端不指定时，每次请求都是相互独立的一次性会话（OpenAI 无状态
			// 契约）——否则 code-review 这类工具的多次独立评审会在同一个 dsh
			// 会话里互相污染。显式 X-Session-Id 仍走持久会话：续接 + 跨重启恢复，
			// 行为不变。一次性会话用各自的随机键，绝不与空 role 名共享。
			// user 字段兼容（2026-12-07）：顶层 `user` 是 OpenAI 标准中标识最终
			// 用户的字段（影响计费归属，不改变内容）。当客户端未提供 X-Session-Id
			// 但带了顶层 user 时，把它当作会话语义来源——同一 user 的请求共享
			// 一个续接会话、不同 user 互相隔离，也走持久化；两个都没有才退化为
			// 一次性会话。优先级：X-Session-Id > user > 一次性。
			const roleKey = sessionIdKey !== ""
				? sessionIdKey
				: typeof body.user === "string" ? body.user.trim() : "";
			const ephemeral = roleKey === "";
			const sessionKey = ephemeral
				? `${tenantKey}\0${presetKey}\0$${randomUUID()}`
				: `${tenantKey}\0${presetKey}\0${roleKey}`;
			req.openaiSessionEphemeral = ephemeral;

			const existing = records.get(sessionKey);
			if (existing === undefined && creating.has(sessionKey)) {
				return sendError(res, 409, "invalid_request_error", "this session is still being initialized; retry in a moment");
			}
			const parsed = (isChat ? parseChatRequest : orchestrateResponses)(body, existing === undefined);
			if ("error" in parsed) return sendError(res, parsed.error.status, parsed.error.type ?? "invalid_request_error", parsed.error.message);
			const request = { ...parsed.value, presetKey };
			// 原生排队并发：在途请求不再拒绝，排队交给 DSH inbox。仅当并发超过
			// 上限（防重试风暴无限堆积）时返回 429。
			if (existing !== undefined && existing.inflights.size >= MAX_INFLIGHT_PER_SESSION) {
				res.setHeader("retry-after", "5");
				return sendError(res, 429, "rate_limit_error", `too many in-flight prompts for this session (${MAX_INFLIGHT_PER_SESSION}); retry when earlier ones complete`);
			}
			if (closed) return sendError(res, 503, "api_error", "the openai-gateway plugin is shutting down");

			let rec;
			req.openaiSessionKey = sessionKey;
			req.openaiClientGone = false;
			res.on("close", () => {
				if (res.writableEnded) return;
				req.openaiClientGone = true;
				// 原生排队并发：只取消断连请求自己的回合（若它正在执行）；
				// 排队中的其它请求不受影响。
				if (rec !== undefined) cancelInflight(rec, acquired.inflight);
			});

			const acquired = await acquireAndRun(req, res, request, isChat);
			if (!acquired) return;
			rec = acquired.record;
			const inflight = acquired.inflight;
			// A disconnect during creation arrived before rec was assigned.
			if (req.openaiClientGone) cancelInflight(rec, inflight);

			const emit = (frame) => {
				if (res.writableEnded) return;
				inflight.lastEmitAt = Date.now();
				try {
					res.write(frame);
				} catch {
					// client disconnected mid-stream; the close listener cancels
				}
			};
			if (request.stream) {
				res.writeHead(200, { ...securityHeaders(), "content-type": "text/event-stream", connection: "keep-alive", "x-accel-buffering": "no" });
				res.flushHeaders();
				inflight.res = res;
				inflight.lastEmitAt = Date.now();
				if (isChat) {
					inflight.emit = emit;
					emit(sseFrame(chunkBody({ id: inflight.completionId, created: inflight.created, model: inflight.model, delta: { role: "assistant", content: "" } })));
				} else openResponsesStream(inflight, res, request);
			}

			try {
				const outcome = await inflight.completion;
				if (res.writableEnded) return;
				if (!request.stream) {
					const body = isChat
						? completionBody({ id: inflight.completionId, created: inflight.created, model: inflight.model, outcome })
						: responseBody(inflight.completionId, inflight.created, inflight.model, outcome, request);
					sendJson(res, 200, body);
				} else if (isChat) {
					emit(sseFrame(chunkBody({ id: inflight.completionId, created: inflight.created, model: inflight.model, delta: {}, finish: outcome.finish })));
					const usage = usageBody(outcome.usage);
					if (request.includeUsage && usage) emit(sseFrame({ id: inflight.completionId, object: "chat.completion.chunk", created: inflight.created, model: inflight.model, choices: [], usage }));
					res.end(SSE_DONE);
				} else closeResponsesStream(inflight, res, outcome, request);
			} catch (error) {
				const text = error instanceof Error ? error.message : String(error);
				logger.warn(`openai-gateway: ${isChat ? "chat" : "responses"} turn failed for preset ${JSON.stringify(presetKey)}: ${text}`);
				if (responseEnded(res)) return;
				if (!request.stream || !res.headersSent) sendError(res, 500, "api_error", `turn failed: ${text}`);
				else if (isChat) {
					emit(sseFrame(errorBody(wireError(500, "api_error", `turn failed: ${text}`))));
					res.end(SSE_DONE);
				} else {
					inflight.responsesStream.send("error", { code: "server_error", message: `turn failed: ${text}`, param: null });
					res.end();
				}
			} finally {
				// 一次性会话边界：请求（无论成败、是否断连）一结束就释放底层 dsh
				// 会话并退出映射，避免无状态调用在网关里累积残留会话。每条一次性
				// 会话只有这一个在途请求（键唯一），不存在并发共用，可安全 dispose。
				if (req.openaiSessionEphemeral && rec !== undefined) {
					forget(sessionKey, rec);
					await rec.dispose().catch(() => undefined);
				}
			}
		} catch (error) {
			logger.warn(`openai-gateway: unhandled ${isChat ? "chat" : "responses"} error: ${error instanceof Error ? error.stack : String(error)}`);
			sendError(res, 500, "api_error", error instanceof Error ? error.message : String(error));
		}
	}

	// ── streaming heartbeat ─────────────────────────────────────
	// 空闲超过 15s 的流式连接发一条 SSE 注释帧：合法且被所有客户端忽略，
	// 但能防止代理/网关的空闲读超时把长任务连接掐断。
	const STREAM_HEARTBEAT_MS = 15 * 1000;
	const heartbeat = setInterval(() => {
		for (const record of records.values()) {
			for (const inflight of record.inflights) {
				const res = inflight.res;
				if (res === undefined || res.writableEnded || inflight.lastEmitAt === undefined) continue;
				if (Date.now() - inflight.lastEmitAt < STREAM_HEARTBEAT_MS) continue;
				try {
					res.write(": keep-alive\n\n");
				} catch { /* the close listener cancels */ }
			}
		}
	}, 5000);
	heartbeat.unref?.();

	// ── teardown ────────────────────────────────────────────────
	ctx.effect(() => {
		return async () => {
			clearInterval(heartbeat);
			closed = true;
			const all = [...records.values()];
			for (const record of all) cancel(record);
			// Waiting is best effort: a rejected whenIdle must not skip the cleanup
			// below, which is what actually releases routes, listeners and sessions.
			await Promise.allSettled(
				all.map(async (record) => {
					if (record.inflights.size > 0) await record.agent.whenIdle();
					await record.outputTail;
				}),
			);
			for (const record of all) {
				for (const inflight of record.inflights) {
					if (!inflight.settlementStarted) {
						inflight.settlementStarted = true;
						inflight.reject(new Error("the openai-gateway plugin is shutting down"));
					}
				}
			}
			await Promise.allSettled(all.map((record) => record.dispose()));
			records.clear();
			bySession.clear();
			for (const dispose of disposeRoutes) dispose();
			for (const dispose of disposeListeners) dispose();
			// 释放 SQLite 文件句柄，否则 Windows 上临时目录删除会失败。
			try {
				mapDb?.close();
			} catch (error) {
				logger.warn(`openai-gateway: session map close skipped: ${error instanceof Error ? error.message : String(error)}`);
			}
			logger.info("openai-gateway: disposed");
		};
	}, "openai-gateway teardown");

	logger.info("openai-gateway: agent-backed at %s (models / chat.completions / responses)", config.pathPrefix);
}

export { apply, configView, inject, mergeOpenAiApiConfig, name, resolveConfig };
//#endregion
