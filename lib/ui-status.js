/**
 * Owner-only browser bridge: the read-only descriptor plus the configuration
 * editor endpoints. Host Connection owns authentication, origin checks,
 * owner-only access and route disposal. Never expose raw configuration through
 * public plugin assets or register this directly on webServer.
 */

const JSON_HEADERS = Object.freeze({ "cache-control": "no-store", "x-content-type-options": "nosniff" });

function json(value, status = 200) {
	return Response.json(value, { status, headers: JSON_HEADERS });
}

function messageOf(error) {
	return error instanceof Error ? error.message : String(error);
}

/**
 * @param ctx - Host context of the plugin.
 * @param config - Resolved configuration of this mount.
 * @param webServer - The listener that answers the public API.
 * @param control - `read()` returns the editable view, `save(patch)` persists it.
 */
export function mountUiStatus(ctx, config, webServer, control) {
	if (typeof ctx?.inject !== "function") return;
	return ctx.inject(["connection"], (scoped) => {
		const routes = scoped.connection?.fetch;
		if (typeof routes?.register !== "function") return;
		routes.register({
			path: "/api/openai-gateway/status",
			methods: ["GET"],
			requestBody: "buffered",
			fetch: async () => {
				let listenerOrigin = null;
				try {
					const origin = webServer?.getOrigin?.();
					if (typeof origin === "string") listenerOrigin = origin;
				} catch {
					// The listener can exist before its port or URL is available.
				}
				return json({
					schemaVersion: 1,
					pathPrefix: config.pathPrefix,
					model: config.model,
					authRequired: Object.keys(config.apiKeyMap ?? {}).length > 0,
					listenerOrigin,
					listenPort: webServer?.port ?? null,
				});
			},
		});
		routes.register({
			path: "/api/openai-gateway/config",
			methods: ["GET", "POST"],
			requestBody: "buffered",
			fetch: async (request) => {
				if (request.method === "GET") {
					try {
						return json(await control.read());
					} catch (error) {
						return json({ error: messageOf(error) }, 500);
					}
				}
				let patch;
				try {
					patch = await request.json();
				} catch {
					return json({ error: "请求体必须是 JSON 对象" }, 400);
				}
				if (patch === null || typeof patch !== "object" || Array.isArray(patch)) {
					return json({ error: "请求体必须是 JSON 对象" }, 400);
				}
				try {
					return json(await control.save(patch));
				} catch (error) {
					return json({ error: messageOf(error) }, 400);
				}
			},
		});
	});
}
