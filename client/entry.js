/**
 * Plugin body for the browser half.
 *
 * The build step concatenates `model.js`, `ui.js`, `settings.js`, and this file
 * into the factory of `lib/client.js`, so these module-scope bindings (`React`,
 * `model`) are already defined there; the import lines below only keep this
 * file valid standalone ESM.
 */
import React from "react";
import * as model from "./model.js";
import { createUi } from "./ui.js";
import { createSettingsSection } from "./settings.js";

/** Stable Cordis plugin name for the browser half. */
export const name = "openai-gateway-ui";

/** Only the slot registry is required; React comes from the shared seed table. */
export const inject = ["slots"];

/**
 * Register the surfaces this plugin owns.
 *
 * Everything lives on one settings page: the live connection card (address,
 * auth, model id, probe, examples) and the configuration editor. The sidebar
 * foot keeps no entry of its own — the address and the editable fields belong
 * together, and Settings is where the shell already owns navigation and close.
 *
 * @param ctx - Client root context.
 */
export function apply(ctx) {
	const ui = createUi(React, model);
	const { Section } = createSettingsSection(React, model, ui);

	// A fresh id gets a cell beside the shipped sections; `order` seats it after
	// Models and before Plugins. The label is a thunk so the shell re-reads it
	// without this plugin subscribing to locale state.
	ctx.slots.inject("settings.section", () => ctx.slots.register({
		name: "settings.section",
		id: "openai-gateway",
		order: 12,
		label: () => "API 接入",
	}, Section));

	// The icon is addressed by the same id; without it the shell draws its gear.
	ctx.slots.inject("settings.section.icon", () => ctx.slots.register({
		name: "settings.section.icon",
		id: "openai-gateway",
		order: 12,
	}, ui.ApiIcon));
}
