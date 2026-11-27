/**
 * Browser-side surfaces of the plugin.
 *
 * Everything the user sees now lives in one settings page (see `settings.js`):
 * a live connection card — address, auth, model id, probe, copy-ready examples —
 * and the configuration editor that writes the profile patch through the host.
 *
 * Pure presentation over `client/model.js`. No key material ever reaches this
 * file: the host publishes a masked descriptor and a masked configuration view.
 */

/** Probe status text and its visual tone. */
const PROBE_TEXT = {
	checking: ["正在检测…", "neutral"],
	ok: ["接口可用", "ok"],
	auth: ["接口可达 · 需要 API Key", "auth"],
	forbidden: ["来源被拒绝", "error"],
	missing: ["未找到接口路径", "error"],
	unexpected: ["响应不符合预期", "error"],
	error: ["无法连接", "error"],
};

/** Turn a transport failure into something a reader can act on. */
function reasonText(message) {
	const text = typeof message === "string" && message !== "" ? message : "未知错误";
	if (text.includes("401")) return "宿主要求已认证的页面（401）";
	if (text.includes("403")) return "宿主拒绝了该来源（403）";
	if (text.includes("404")) return "宿主未提供该接口（404）";
	if (/abort|timeout/i.test(text)) return "请求超时";
	if (text === "invalid_status") return "宿主返回的状态格式无法识别";
	if (text === "invalid_config") return "宿主返回的配置格式无法识别";
	return text;
}

/**
 * Build the shared components.
 * @param React - shared React instance from the loader seed table.
 * @param model - helpers from `./model.js`.
 * @returns the components the settings page composes.
 */
export function createUi(React, model) {
	const h = React.createElement;
	const { useEffect, useRef, useState } = React;
	const { Fragment } = React;

	function ApiIcon({ size }) {
		return h("svg", { className: "dsh-openai-icon", width: size, height: size, viewBox: "0 0 16 16", fill: "none", "aria-hidden": true },
			h("path", { d: "M6 1.9v3.3M10 1.9v3.3", stroke: "currentColor", strokeWidth: 1.4, strokeLinecap: "round" }),
			h("path", { d: "M4.35 5.2h7.3v2.45a3.65 3.65 0 0 1-7.3 0V5.2Z", stroke: "currentColor", strokeWidth: 1.4, strokeLinejoin: "round" }),
			h("path", { d: "M8 11.3v2.8", stroke: "currentColor", strokeWidth: 1.4, strokeLinecap: "round" }),
		);
	}

	function Row({ term, children }) {
		return h("div", null, h("dt", null, term), h("dd", null, children));
	}

	/** Turn a parsed host view into the editable draft. */
	function formFromConfig(config) {
		return {
			pathPrefix: config.pathPrefix,
			model: config.model,
			modelOverride: config.modelOverride,
			modelByPresetRows: config.modelByPreset.map((row) => ({ preset: row.preset, model: row.model })),
			workspaceBase: config.workspaceBase,
			dataDir: config.dataDir,
			sessionMapMax: config.sessionMapMax,
			sessionMapTtlDays: config.sessionMapTtlDays,
			sessionMapPath: config.sessionMapPath,
			maxBodyMB: config.maxBodyMB,
			allowedOriginsText: config.allowedOrigins.join(", "),
			streamProgress: config.streamProgress === true,
			apiKeysText: "",
			clearApiKeys: false,
			removedKeyIndexes: [],
		};
	}

	/** One labelled text field of the configuration form. */
	function Field({ id, label, value, placeholder, mono, hint, list, onInput }) {
		return h("div", { className: "dsh-openai-field" },
			h("label", { className: "dsh-openai-label", htmlFor: id }, label),
			h("input", {
				id,
				className: mono === true ? "dsh-openai-input is-mono" : "dsh-openai-input",
				value,
				placeholder: placeholder ?? "",
				list,
				spellCheck: false,
				onChange: (event) => onInput(event.target.value),
			}),
			hint === undefined ? null : h("p", { className: "dsh-openai-hint" }, hint),
		);
	}

	/**
	 * An editable input with its own dropdown. Unlike a native datalist, the
	 * menu always lists every option — picking a value never filters the list
	 * down to that value, so re-opening still shows the other choices.
	 */
	/** "?" trigger with an instant hover/click tooltip (the native title is slow to appear). */
	function HintDot({ text }) {
		const [open, setOpen] = useState(false);
		return h("span", { className: "dsh-openai-help-wrap" },
			h("span", {
				className: "dsh-openai-help",
				role: "button",
				tabIndex: 0,
				"aria-label": text,
				onClick: (event) => {
					event.preventDefault();
					event.stopPropagation();
					setOpen((shown) => !shown);
				},
				onKeyDown: (event) => {
					if (event.key === "Enter" || event.key === "Escape") setOpen(false);
				},
				onMouseEnter: () => setOpen(true),
				onMouseLeave: () => setOpen(false),
			}, "?"),
			open && h("span", { className: "dsh-openai-tip", role: "tooltip" }, text),
		);
	}

	/** One labelled row of the settings table; the hint becomes a "?" tooltip on the label. */
	function SettingRow({ label, htmlFor, hint, children }) {
		return h("tr", null,
			h("th", { scope: "row" },
				h("span", { className: "dsh-openai-label-wrap" },
					h(htmlFor !== undefined ? "label" : "span", { className: "dsh-openai-label", htmlFor }, label),
					hint === undefined || hint === "" ? null : h(HintDot, { text: hint }),
				),
			),
			h("td", null, children),
		);
	}

	/** A sectioned settings table: one row per setting, label column fixed. */
	function SettingsTable({ heading, children }) {
		return h(Fragment, null,
			heading === undefined ? null : h("h3", { className: "dsh-openai-settings-heading" }, heading),
			h("table", { className: "dsh-openai-table" }, h("tbody", null, children)),
		);
	}

	function Combo({ value, options, placeholder, label, onChange }) {
		const [open, setOpen] = useState(false);
		return h("div", {
			className: "dsh-openai-combo",
			onBlur: (event) => {
				if (event.currentTarget.contains(event.relatedTarget) === false) setOpen(false);
			},
			onKeyDown: (event) => {
				if (event.key === "Escape") setOpen(false);
			},
		},
			h("input", {
				className: "dsh-openai-input is-mono",
				value,
				placeholder: placeholder ?? "",
				"aria-label": label,
				spellCheck: false,
				onChange: (event) => onChange(event.target.value),
				onFocus: () => setOpen(true),
			}),
			h("button", {
				type: "button",
				className: "dsh-openai-combo-toggle",
				"aria-label": `选择${label ?? ""}`,
				"aria-expanded": open,
				onClick: () => setOpen((shown) => !shown),
			}, open ? "▲" : "▼"),
			open && options.length > 0 && h("ul", { className: "dsh-openai-menu", role: "listbox" },
				options.map((option) => h("li", { key: option.id },
					h("button", {
						type: "button",
						role: "option",
						"aria-selected": option.id === value,
						onMouseDown: (event) => {
							// Mousedown keeps the input's focus; click would blur first.
							event.preventDefault();
							onChange(option.id);
							setOpen(false);
						},
					},
						h("span", { className: "dsh-openai-menu-id" }, option.id),
						option.name === "" ? null : h("span", { className: "dsh-openai-menu-name" }, option.name),
					)),
				)),
			);
	}

	/**
	 * Keep one bad render from retiring the whole section.
	 *
	 * A slot occupant that throws is abdicated by the host's own boundary, which
	 * removes the page until it reloads. Catching here leaves the page alive and
	 * puts the reason on screen, where it can be reported.
	 */
	class Guard extends React.Component {
		state = { error: null };

		static getDerivedStateFromError(error) {
			return { error };
		}

		componentDidCatch(error) {
			console.error("openai-gateway: settings render failed:", error);
		}

		render() {
			if (this.state.error === null) return this.props.children;
			const message = this.state.error instanceof Error ? this.state.error.message : String(this.state.error);
			return h("p", { className: "dsh-openai-error", role: "alert" }, `接入页面出错：${message}`);
		}
	}

	/**
	 * The live connection card: the address a caller pastes, what the surface
	 * expects, and one self-check that never triggers a model call.
	 */
	function ConnectionInfo() {
		const [load, setLoad] = useState({ phase: "idle" });
		const [probe, setProbe] = useState("idle");
		const [copied, setCopied] = useState("");
		const [attempt, setAttempt] = useState(0);
		const inputRef = useRef(null);
		const copyTimer = useRef(0);

		// A refresh replaces the values once the answer lands; a failed refresh
		// keeps the last ones, so a host that moved ports does not blank the page.
		useEffect(() => {
			const controller = new AbortController();
			const hasValues = load.phase === "ready";
			if (!hasValues) setLoad({ phase: "loading" });
			setProbe("checking");
			const statusUrl = model.statusUrlFor(window.location.href);
			void (async () => {
				try {
					const response = await model.requestJson(window.fetch.bind(window), statusUrl, controller.signal);
					if (controller.signal.aborted) return;
					if (response.status !== 200) throw new Error(`status ${response.status}`);
					const descriptor = model.parseStatus(response.body);
					const addresses = model.resolveAddresses(descriptor, window.location.href);
					setLoad({ phase: "ready", ...addresses });
					await runProbe(addresses.probeUrl, controller.signal);
				} catch (error) {
					if (controller.signal.aborted) return;
					setProbe("error");
					if (!hasValues) setLoad({ phase: "error", message: error instanceof Error ? error.message : String(error), statusUrl });
				}
			})();
			return () => controller.abort();
		}, [attempt]);

		useEffect(() => () => clearTimeout(copyTimer.current), []);

		/** Run one `/models` probe; shared by the automatic check and the button. */
		const runProbe = async (url, signal) => {
			setProbe("checking");
			try {
				const result = await model.requestJson(window.fetch.bind(window), url, signal);
				if (!signal?.aborted) setProbe(model.probeResult(result));
			} catch {
				if (!signal?.aborted) setProbe("error");
			}
		};

		const copy = async () => {
			const text = load.baseUrl;
			if (typeof text !== "string") return;
			let done = false;
			try {
				if (navigator.clipboard?.writeText !== undefined) {
					await navigator.clipboard.writeText(text);
					done = true;
				}
			} catch {
				done = false;
			}
			if (!done) {
				inputRef.current?.select();
				done = document.execCommand?.("copy") === true;
			}
			setCopied(done ? "done" : "manual");
			clearTimeout(copyTimer.current);
			copyTimer.current = setTimeout(() => setCopied(""), 1600);
		};

		const ready = load.phase === "ready";
		const shownProbe = probe === "idle" ? "checking" : probe;
		const [probeText, probeTone] = PROBE_TEXT[shownProbe] ?? ["", "neutral"];
		const showRetry = probeTone === "error";

		return h("div", { className: "dsh-openai-card" },
			load.phase === "error"
				? h(Fragment, null,
					h("p", { className: "dsh-openai-error", role: "alert" }, `无法读取接入信息：${reasonText(load.message)}`),
					h("p", { className: "dsh-openai-note" }, load.statusUrl ?? ""),
					h("button", { type: "button", className: "dsh-openai-button", onClick: () => setAttempt((value) => value + 1) }, "重试"),
				)
				: h(Fragment, null,
					h("label", { className: "dsh-openai-label", htmlFor: "dsh-openai-base" }, "接入地址 · Base URL"),
					h("div", { className: "dsh-openai-address-row" },
						h("input", {
							id: "dsh-openai-base",
							ref: inputRef,
							className: "dsh-openai-address",
							readOnly: true,
							value: load.baseUrl ?? "",
							placeholder: ready ? "" : "读取中…",
							spellCheck: false,
							onFocus: (event) => event.target.select(),
						}),
						h("button", { type: "button", className: "dsh-openai-button", disabled: !ready, onClick: () => void copy() }, copied === "done" ? "已复制" : copied === "manual" ? "请手动复制" : "复制"),
					),

					h("dl", { className: "dsh-openai-meta" },
						h(Row, { term: "鉴权" }, ready ? (load.authRequired ? "需要 API Key" : "免鉴权 · 未设置 Key") : "—"),
						h(Row, { term: "模型 id" }, ready ? (load.model ?? "—") : "—"),
					),

					ready && load.offCarrier && h("p", { className: "dsh-openai-note" }, "这是本机监听地址；桌面端页面经由应用通道访问，检测仍走当前页面。"),

					h("div", { className: "dsh-openai-checkrow" },
						h("div", { className: "dsh-openai-status", "data-tone": probeTone, role: "status", "aria-live": "polite" },
							h("span", { className: "dsh-openai-dot", "aria-hidden": true }),
							h("span", null, probeText),
						),
						showRetry && h("button", { type: "button", className: "dsh-openai-button", onClick: () => void runProbe(load.probeUrl) }, "检测"),
					),

					h("details", { className: "dsh-openai-details" },
						h("summary", null, "接入示例"),
						ready && h("div", null,
							h("pre", { className: "dsh-openai-code" }, model.curlExample(load.baseUrl ?? "", load.authRequired === true)),
							h("dl", { className: "dsh-openai-endpoints" },
								h(Row, { term: "Chat Completions" }, `POST ${load.baseUrl}/chat/completions`),
								h(Row, { term: "Responses" }, `POST ${load.baseUrl}/responses`),
								h(Row, { term: "模型列表" }, `GET ${load.baseUrl}/models`),
							),
						),
					),
				),
		);
	}

	/**
	 * The configuration editor.
	 *
	 * It owns its own draft: the host view is read on mount and after every
	 * save, so a stale draft never survives a plugin reload. API keys only ever
	 * travel one way (the page writes, the host masks).
	 */
	function ConfigEditor() {
		const [config, setConfig] = useState({ phase: "idle" });
		const [form, setForm] = useState(null);
		const [attempt, setAttempt] = useState(0);
		const [saving, setSaving] = useState(false);
		const [saveError, setSaveError] = useState("");
		const [saveNote, setSaveNote] = useState("");
		const [reveal, setReveal] = useState(false);
		const keyRef = useRef(null);

		// `attempt` is the only dependency on purpose. Keying this effect on the
		// phase it sets would abort every request the moment it starts: the
		// "loading" write re-runs the effect, whose cleanup aborts the one still
		// in flight, and the page stays on 读取配置中… forever.
		useEffect(() => {
			const controller = new AbortController();
			setConfig({ phase: "loading" });
			void (async () => {
				try {
					const reply = await model.requestJson(window.fetch.bind(window), model.configUrlFor(window.location.href), controller.signal);
					if (controller.signal.aborted) return;
					if (reply.status !== 200) throw new Error(`status ${reply.status}`);
					const parsed = model.parseConfig(reply.body);
					setConfig({ phase: "ready", ...parsed });
					setForm(formFromConfig(parsed));
				} catch (error) {
					if (!controller.signal.aborted) setConfig({ phase: "error", message: error instanceof Error ? error.message : String(error) });
				}
			})();
			return () => controller.abort();
		}, [attempt]);

		const reload = () => {
			setConfig({ phase: "loading" });
			setForm(null);
			setAttempt((value) => value + 1);
		};

		/** Fill the field with a fresh key the caller can hand out. */
		const generateKey = () => {
			const bytes = new Uint8Array(16);
			const cryptoApi = window.crypto ?? globalThis.crypto;
			if (typeof cryptoApi?.getRandomValues !== "function") {
				setSaveError("当前页面没有可用的随机源，无法生成 Key");
				return;
			}
			cryptoApi.getRandomValues(bytes);
			const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
			setReveal(true);
			setForm({ ...form, apiKeysText: `sk-dsh-${hex}`, clearApiKeys: false });
			// Selecting the value is the copy affordance: Ctrl/Cmd+C right away.
			setTimeout(() => {
				keyRef.current?.focus();
				keyRef.current?.select();
			}, 0);
		};

		/** Stage a position for removal, or take the mark back. */
		const toggleRemove = (index) => {
			const removed = form.removedKeyIndexes ?? [];
			setForm({
				...form,
				removedKeyIndexes: removed.includes(index) ? removed.filter((value) => value !== index) : [...removed, index],
			});
		};

		const save = async () => {
			if (form === null || saving) return;
			setSaving(true);
			setSaveError("");
			setSaveNote("");
			try {
				const reply = await model.postJson(window.fetch.bind(window), model.configUrlFor(window.location.href), model.configPatch(form));
				if (reply.status !== 200 || (reply.body !== null && typeof reply.body?.error === "string")) {
					setSaveError(typeof reply.body?.error === "string" ? reply.body.error : `保存失败（HTTP ${reply.status}）`);
					return;
				}
				// The host rewrote the profile patch and reloaded this plugin;
				// re-reading is what proves the saved values are the live ones.
				setSaveNote("已保存，插件重载中…");
				reload();
			} catch (error) {
				// The reload can close the request after the write landed, so a
				// transport failure is not proof the host rejected anything.
				setSaveError(`保存请求中断：${error instanceof Error ? error.message : String(error)}；请稍后重开确认`);
			} finally {
				setSaving(false);
			}
		};

		if (config.phase === "error") {
			return h(Fragment, null,
				h("p", { className: "dsh-openai-error", role: "alert" }, `无法读取配置：${reasonText(config.message)}`),
				h("button", { type: "button", className: "dsh-openai-button", onClick: () => reload() }, "重试"),
			);
		}
		if (config.phase !== "ready" || form === null) {
			return h(Fragment, null,
				saveNote === "" ? null : h("p", { className: "dsh-openai-note" }, saveNote),
				h("p", { className: "dsh-openai-note" }, "读取配置中…"),
			);
		}

		return h(Fragment, null,
			h(SettingsTable, { heading: "接入" },
				h(SettingRow, { label: "路由前缀", htmlFor: "dsh-openai-cfg-prefix" },
					h("input", { id: "dsh-openai-cfg-prefix", className: "dsh-openai-input is-mono", value: form.pathPrefix, spellCheck: false, onChange: (event) => setForm({ ...form, pathPrefix: event.target.value }) }),
				),
				h(SettingRow, { label: "可用 Agent", hint: "客户端请求哪个 model，就由同名 Agent 预设处理。" },
					config.presets.length > 0
						? h("div", { className: "dsh-openai-presets" },
							config.presets.map((preset) => h("span", { key: preset.id, className: "dsh-openai-preset", title: preset.name === "" ? preset.id : preset.name }, preset.id)))
						: h("p", { className: "dsh-openai-hint" }, "宿主没有报告可用的 Agent 预设；请求里的 model 填预设 id 即可。"),
				),
			),
			h(SettingsTable, { heading: "模型路由" },
				h(SettingRow, { label: "全局模型覆盖", hint: "路由优先级：预设覆盖 → 全局模型覆盖 → 宿主默认模型。" },
				h(Combo, {
					value: form.modelOverride,
					options: config.models.map((model) => ({ id: model.id, name: [model.provider, model.name].filter((part) => part !== "").join(" · ") })),
					placeholder: "留空 = 宿主默认模型",
					label: "全局模型",
					onChange: (next) => setForm({ ...form, modelOverride: next }),
				}),
			),
		),
		h("h3", { className: "dsh-openai-settings-heading" }, "各预设模型覆盖"),
		h("table", { className: "dsh-openai-table is-overrides" },
			form.modelByPresetRows.length > 0 ? h("thead", null,
				h("tr", null, h("th", { scope: "col" }, "Agent 预设"), h("th", { scope: "col" }, "LLM 模型"), h("th", { scope: "col" }, "")),
			) : null,
			h("tbody", null,
				form.modelByPresetRows.map((row, index) => h("tr", { key: index },
					h("td", null,
						h(Combo, {
							value: row.preset,
							options: config.presets,
							placeholder: "预设 id",
							label: "预设 id",
							onChange: (next) => {
								const rows = [...form.modelByPresetRows];
								rows[index] = { ...rows[index], preset: next };
								setForm({ ...form, modelByPresetRows: rows });
							},
						}),
					),
					h("td", null,
						h(Combo, {
							value: row.model,
							options: config.models.map((model) => ({ id: model.id, name: [model.provider, model.name].filter((part) => part !== "").join(" · ") })),
							placeholder: "模型 id",
							label: "模型 id",
							onChange: (next) => {
								const rows = [...form.modelByPresetRows];
								rows[index] = { ...rows[index], model: next };
								setForm({ ...form, modelByPresetRows: rows });
							},
						}),
					),
					h("td", { className: "is-action" },
						h("button", { type: "button", className: "dsh-openai-linkbutton", onClick: () => setForm({ ...form, modelByPresetRows: form.modelByPresetRows.filter((_, at) => at !== index) }) }, "删除"),
					),
				)),
				h("tr", null,
					h("td", { colSpan: 3 },
						h("button", { type: "button", className: "dsh-openai-linkbutton", onClick: () => setForm({ ...form, modelByPresetRows: [...form.modelByPresetRows, { preset: "", model: "" }] }) }, "+ 添加覆盖"),
					),
				),
			),
		),
		h(SettingsTable, { heading: "会话与安全" },
			h(SettingRow, { label: "允许的浏览器来源", htmlFor: "dsh-openai-cfg-origins", hint: "只影响从浏览器页面发起的跨域调用。" },
				h("input", { id: "dsh-openai-cfg-origins", className: "dsh-openai-input", value: form.allowedOriginsText, placeholder: "逗号分隔；留空 = 不允许跨域", spellCheck: false, onChange: (event) => setForm({ ...form, allowedOriginsText: event.target.value }) }),
			),
			h(SettingRow, { label: "流式执行进度", htmlFor: "dsh-openai-cfg-progress", hint: "开启后，长任务的工具执行与思考过程会以「思考内容」流式展示，客户端不再长时间无响应。" },
				h("label", { className: "dsh-openai-check", htmlFor: "dsh-openai-cfg-progress" },
					h("input", {
						id: "dsh-openai-cfg-progress",
						type: "checkbox",
						checked: form.streamProgress === true,
						onChange: (event) => setForm({ ...form, streamProgress: event.target.checked }),
					}),
					"将工具执行与思考过程作为思考内容流式返回",
				),
			),
			h(SettingRow, { label: "请求体上限（MB）", htmlFor: "dsh-openai-cfg-body" },
				h("input", { id: "dsh-openai-cfg-body", className: "dsh-openai-input", value: form.maxBodyMB, placeholder: "32", spellCheck: false, onChange: (event) => setForm({ ...form, maxBodyMB: event.target.value }) }),
			),
			h(SettingRow, { label: "API Key" },
				config.apiKeyEntries.length > 0 && h("ul", { className: "dsh-openai-keylist" },
					config.apiKeyEntries.map((entry) => {
						const removed = (form.removedKeyIndexes ?? []).includes(entry.index);
						return h("li", { key: entry.index, className: removed ? "dsh-openai-keyitem is-removed" : "dsh-openai-keyitem" },
							h("span", { className: "dsh-openai-keyhint" }, entry.hint),
							h("button", { type: "button", className: "dsh-openai-linkbutton", onClick: () => toggleRemove(entry.index) }, removed ? "撤销" : "删除"),
						);
					}),
				),
				h("div", { className: "dsh-openai-keyrow" },
					h("input", {
						id: "dsh-openai-cfg-keys",
						ref: keyRef,
						className: "dsh-openai-input is-mono",
						type: reveal ? "text" : "password",
						value: form.apiKeysText,
						placeholder: "输入新 Key（留空 = 不修改）",
						spellCheck: false,
						autoComplete: "off",
						onChange: (event) => setForm({ ...form, apiKeysText: event.target.value, clearApiKeys: false }),
					}),
					h("button", { type: "button", className: "dsh-openai-button", "aria-pressed": reveal, onClick: () => setReveal((value) => !value) }, reveal ? "隐藏" : "显示"),
					h("button", { type: "button", className: "dsh-openai-button", onClick: () => generateKey() }, "生成"),
				),
				form.clearApiKeys ? h("p", { className: "dsh-openai-hint" }, "保存后所有 Key 被移除（改为不鉴权）") : null,
				h("div", { className: "dsh-openai-keyactions" },
					h("button", { type: "button", className: "dsh-openai-linkbutton", onClick: () => setForm({ ...form, apiKeysText: "", clearApiKeys: true, removedKeyIndexes: [] }) }, "清空所有 Key"),
					form.clearApiKeys ? h("button", { type: "button", className: "dsh-openai-linkbutton", onClick: () => setForm({ ...form, clearApiKeys: false }) }, "取消清空") : null,
				),
			),
		),
		h("details", { className: "dsh-openai-details" },
				h("summary", null, "高级"),
				h("table", { className: "dsh-openai-table" }, h("tbody", null,
					h(SettingRow, { label: "会话映射容量（条）", htmlFor: "dsh-openai-cfg-map-max", hint: "超出后按最后使用时间淘汰最旧条目；0 = 不按条目淘汰。" },
						h("input", { id: "dsh-openai-cfg-map-max", className: "dsh-openai-input", value: form.sessionMapMax, placeholder: "5000", spellCheck: false, onChange: (event) => setForm({ ...form, sessionMapMax: event.target.value }) }),
					),
					h(SettingRow, { label: "会话映射过期（天）", htmlFor: "dsh-openai-cfg-map-ttl", hint: "按最后使用时间计算；会话每次被复用都会自动续期。" },
						h("input", { id: "dsh-openai-cfg-map-ttl", className: "dsh-openai-input", value: form.sessionMapTtlDays, placeholder: "0 = 永不过期", spellCheck: false, onChange: (event) => setForm({ ...form, sessionMapTtlDays: event.target.value }) }),
					),
					h("tr", null,
						h("th", { scope: "row" }, h("span", { className: "dsh-openai-label" }, "数据目录")),
						h("td", null, h("span", { className: "dsh-openai-menu-id" }, form.dataDir)),
					),
				)),
			),
			h("div", { className: "dsh-openai-actions" },
				h("button", { type: "button", className: "dsh-openai-button", disabled: saving || config.canSave !== true, onClick: () => void save() }, saving ? "保存中…" : "保存"),
				config.canSave === true ? null : h("span", { className: "dsh-openai-note" }, "当前 profile 无法从界面保存"),
				saveNote === "" ? null : h("span", { className: "dsh-openai-note" }, saveNote),
			),
			saveError === "" ? null : h("p", { className: "dsh-openai-error", role: "alert" }, saveError),
		);
	}

	return { ApiIcon, ConfigEditor, ConnectionInfo, Guard };
}
