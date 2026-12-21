/** Status and duration formatting for a LiveAgent. Tested offline with an identity style. */

import type { LiveAgent } from "./live-agent.ts";

export interface Style {
	dim(s: string): string;
	accent(s: string): string;
	warn(s: string): string;
	error(s: string): string;
	ok(s: string): string;
	bold(s: string): string;
}

export const plainStyle: Style = { dim: (s) => s, accent: (s) => s, warn: (s) => s, error: (s) => s, ok: (s) => s, bold: (s) => s };

export function formatDuration(ms: number): string {
	const s = Math.round(ms / 1000);
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	return m < 60 ? `${m}m${String(s % 60).padStart(2, "0")}s` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}

export function stateLabel(live: LiveAgent, s: Style): string {
	switch (live.status) {
		case "starting":
			return s.dim("◌ queued");
		case "running":
			return s.accent("● running");
		case "settled":
			return s.dim("◌ finishing");
		case "done":
			return s.ok("✓ done");
		case "cancelled":
			return s.warn("■ cancelled");
		case "failed":
			return s.error("✗ failed");
		case "popped":
			return s.accent("↗ popped out");
	}
}

/** `● running 3m12s · 12 turns · ↓4.1k tok · $0.42 · model` */
export function liveSummary(live: LiveAgent, s: Style, now = Date.now()): string {
	const tok = live.usage.output >= 1000 ? `${(live.usage.output / 1000).toFixed(1)}k` : String(live.usage.output);
	const parts = [`${stateLabel(live, s)} ${formatDuration((live.endedAt ?? now) - live.startedAt)}`, `${live.usage.turns} turns`, `↓${tok} tok`, `$${live.usage.cost.toFixed(2)}`];
	if (live.model) parts.push(live.model);
	return parts.join(" · ");
}
