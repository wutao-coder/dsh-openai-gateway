/**
 * The Settings page: one `settings.section` entry that hosts everything the
 * plugin shows — the live connection card and the configuration editor.
 *
 * The shell owns the panel, navigation and close affordance, so nothing here
 * talks to the host beyond the shared components from `ui.js`.
 */

/**
 * @param React - shared React instance from the loader seed table.
 * @param model - browser helpers from `./model.js`.
 * @param ui - the components `createUi` built.
 * @returns the slot components registered for the settings page.
 */
export function createSettingsSection(React, model, ui) {
	const h = React.createElement;
	const { ConfigEditor, ConnectionInfo, Guard } = ui;

	/** Page body: title, purpose, connection card, configuration. */
	function Page() {
		return h("section", { className: "dsh-openai-settings", "aria-labelledby": "dsh-openai-settings-title" },
			h("h2", { id: "dsh-openai-settings-title", className: "dsh-openai-settings-title" }, "API 接入"),
			h("p", { className: "dsh-openai-settings-lead" },
				"把 DSH 的 agent 会话暴露成 OpenAI 兼容接口。接入地址与连通性在下方，配置修改会写回 profile 并自动重载插件；密钥只写入、不回显。未设置 API Key 时不校验鉴权。",
			),
			h("h3", { className: "dsh-openai-settings-heading" }, "接入信息"),
			h(ConnectionInfo),
			h("h3", { className: "dsh-openai-settings-heading" }, "配置"),
			h(ConfigEditor),
		);
	}

	/** The section occupant, kept behind the error guard. */
	function Section() {
		return h(Guard, null, h(Page));
	}

	return { Section };
}
