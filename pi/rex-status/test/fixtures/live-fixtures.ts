/**
 * Fixtures for the live check of rex-status. Load with `pi -e <this file>`.
 * They are not an extension of the user: auto-discovery does not load this path.
 *
 * - Provider `rex-status-bad`: points at a closed port, so every run fails.
 * - Tool `ask_confirm`: calls `ctx.ui.confirm`, so the run waits on a confirm dialog.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function (pi: ExtensionAPI) {
	pi.registerProvider("rex-status-bad", {
		baseUrl: "http://127.0.0.1:9/v1",
		apiKey: "unused",
		api: "openai-completions",
		models: [
			{
				id: "bad-model",
				name: "bad-model",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 8000,
				maxTokens: 1000,
			},
		],
	});

	pi.registerTool({
		name: "ask_confirm",
		label: "Ask confirm",
		description: "Ask the user to confirm an action with a yes or no dialog. Returns the answer.",
		parameters: Type.Object({ action: Type.String({ description: "The action to confirm" }) }),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const ok = await ctx.ui.confirm("Confirm action", params.action);
			return { content: [{ type: "text", text: ok ? "yes" : "no" }], details: {} };
		},
	});
}
