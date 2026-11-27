/** Rex helpers shared by the extensions: find the `rex` binary, run it, open a pane next to this one. */

import * as fs from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Fallbacks when `rex` isn't on PATH in the shell pi spawns: the app bundles, first one that exists.
const REX_APP_BINS = ["Rex", "Rex Beta"].map((app) => `/Applications/${app}.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex`);

let rexBinCache: string | null = null;

async function rexBin(pi: ExtensionAPI): Promise<string> {
	if (rexBinCache) return rexBinCache;
	try {
		const r = await pi.exec("rex", ["--version"], { timeout: 4000 });
		if (r.code === 0) {
			rexBinCache = "rex";
			return rexBinCache;
		}
	} catch {
		// not on PATH; fall back to an app binary
	}
	const found = REX_APP_BINS.find((bin) => fs.existsSync(bin));
	if (!found) throw new Error(`rex not found: put it on PATH, or install Rex in /Applications (looked in ${REX_APP_BINS.join(", ")})`);
	rexBinCache = found;
	return rexBinCache;
}

export async function rex(pi: ExtensionAPI, args: string[], timeout = 10000) {
	const bin = await rexBin(pi);
	return pi.exec(bin, args, { timeout });
}

export function rexContext(): { session: string; block: string } | null {
	const session = process.env.REX_SESSION;
	const block = process.env.REX_BLOCK;
	if (!session || !block) return null;
	return { session, block };
}

/** Run `command` in a new Rex pane beside this one. Returns its block id; throws when `rex split` fails. */
export async function openPane(
	pi: ExtensionAPI,
	opts: { label: string; command: string[]; cwd?: string; split?: string; ratio?: number },
): Promise<string | undefined> {
	const rc = rexContext();
	if (!rc) throw new Error("Not inside a Rex session (REX_SESSION unset). Run pi inside Rex.");
	const args = ["split", "-s", rc.session, "-b", rc.block, "--split", opts.split ?? "right", "--ratio", String(opts.ratio ?? 45), "--label", opts.label];
	if (opts.cwd) args.push("-c", opts.cwd);
	args.push("--focus=false", "--keep-open", "--json", "--", ...opts.command);

	const res = await rex(pi, args, 15000);
	if (res.code !== 0) throw new Error(`rex split failed: ${(res.stderr || res.stdout || "").trim().slice(0, 200)}`);
	try {
		const j = JSON.parse(res.stdout) as { block_ids?: string[]; blockIds?: string[] };
		return j.block_ids?.[0] ?? j.blockIds?.[0];
	} catch {
		return undefined; // the pane still launched; it just cannot be tracked or focused
	}
}
