/**
 * open-links — open the ticket and the pull requests of the current session in the browser.
 *
 * - `/open`    Linear ticket, then the PRs.
 * - `/linear`  Linear ticket only.
 * - `/pr`      PRs only.
 *
 * Each command takes an optional ticket id (`/linear PROD-123`). Without one, the ticket
 * comes from the session name (`PROD-123 · title`), the git branch (`prod-123-...`,
 * `feat/prod-123-...`) or the worktree directory (`tato-PROD-123`). PRs are the ones of the
 * repo in the session directory whose branch or title names the ticket, or whose branch is
 * the current branch. Set LINEAR_WORKSPACE to change the Linear workspace (default `tatoco`).
 */

import type { AutocompleteItem } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { isTicketKey, linearUrl, type Pr, prLabel, prsFor, ticketFrom } from "./links.ts";

type Target = "all" | "linear" | "pr";

const WORKSPACE = process.env.LINEAR_WORKSPACE ?? "tatoco";
const ALL_OPEN = "Open all open PRs";

export default function (pi: ExtensionAPI) {
	const open = async (url: string) => {
		const bin = process.platform === "darwin" ? "open" : "xdg-open";
		const result = await pi.exec(bin, [url], { timeout: 5000 });
		return result.code === 0;
	};

	const currentBranch = async (cwd: string) => {
		const result = await pi.exec("git", ["-C", cwd, "branch", "--show-current"], { timeout: 5000 }).catch(() => undefined);
		return result?.code === 0 ? result.stdout.trim() : "";
	};

	const listPrs = async (cwd: string): Promise<Pr[] | string> => {
		const fields = "number,title,url,headRefName,state,isDraft";
		const result = await pi
			.exec("gh", ["pr", "list", "--state", "all", "--limit", "200", "--json", fields], { cwd, timeout: 30000 })
			.catch((error: Error) => ({ code: 1, stdout: "", stderr: error.message }));
		if (result.code !== 0) return result.stderr.trim().split("\n")[0] || "gh pr list failed";
		return JSON.parse(result.stdout) as Pr[];
	};

	const openLinear = async (ticket: string | undefined, ctx: ExtensionCommandContext): Promise<boolean> => {
		if (!ticket) {
			ctx.ui.notify("No ticket found in the session name, branch or directory. Pass one: /linear PROD-123", "warning");
			return false;
		}
		if (await open(linearUrl(ticket, WORKSPACE))) return true;
		ctx.ui.notify(`Could not open ${ticket} in the browser`, "error");
		return false;
	};

	const choosePrs = async (prs: Pr[], ctx: ExtensionCommandContext): Promise<Pr[]> => {
		if (prs.length === 1) return prs;
		const openPrs = prs.filter((pr) => pr.state === "OPEN");
		if (!ctx.hasUI) return openPrs.length > 0 ? openPrs : prs.slice(0, 1);
		const labels = new Map(prs.map((pr) => [prLabel(pr), pr]));
		const choices = openPrs.length > 1 ? [ALL_OPEN, ...labels.keys()] : [...labels.keys()];
		const choice = await ctx.ui.select("Open which pull request?", choices);
		if (choice === undefined) return [];
		if (choice === ALL_OPEN) return openPrs;
		const picked = labels.get(choice);
		return picked ? [picked] : [];
	};

	const openPrs = async (ticket: string | undefined, branch: string, ctx: ExtensionCommandContext): Promise<boolean> => {
		const listed = await listPrs(ctx.cwd);
		if (typeof listed === "string") {
			ctx.ui.notify(`Could not list pull requests: ${listed}`, "error");
			return false;
		}
		const prs = prsFor(listed, ticket, branch);
		if (prs.length === 0) {
			ctx.ui.notify(`No pull request for ${ticket || branch || "this session"}`, "warning");
			return false;
		}
		const chosen = await choosePrs(prs, ctx);
		const results = await Promise.all(chosen.map((pr) => open(pr.url)));
		return results.some(Boolean);
	};

	const run = async (target: Target, args: string, ctx: ExtensionCommandContext) => {
		const arg = args.split(/\s+/).find(isTicketKey);
		const branch = await currentBranch(ctx.cwd);
		const ticket = ticketFrom({ arg, sessionName: pi.getSessionName(), branch, cwd: ctx.cwd });
		if (target === "linear") {
			await openLinear(ticket, ctx);
			return;
		}
		if (target === "pr") {
			await openPrs(ticket, branch, ctx);
			return;
		}
		const linear = ticket ? await openLinear(ticket, ctx) : false;
		const prs = await openPrs(ticket, branch, ctx);
		if (!linear && !prs && !ticket) ctx.ui.notify("Nothing to open: no ticket and no pull request", "warning");
	};

	const completions = (prefix: string): AutocompleteItem[] | null => {
		const items = ["linear", "pr"].filter((name) => name.startsWith(prefix)).map((name) => ({ value: name, label: name }));
		return items.length > 0 ? items : null;
	};

	pi.registerCommand("open", {
		description: "Open the ticket in Linear and the PRs in GitHub: /open [linear|pr] [TICKET]",
		getArgumentCompletions: completions,
		handler: async (args, ctx) => {
			const [head = "", ...rest] = args.trim().split(/\s+/);
			if (head === "linear" || head === "pr") return run(head, rest.join(" "), ctx);
			return run("all", args, ctx);
		},
	});
	pi.registerCommand("linear", {
		description: "Open the ticket of this session in Linear: /linear [TICKET]",
		handler: (args, ctx) => run("linear", args, ctx),
	});
	pi.registerCommand("pr", {
		description: "Open the PRs of this session in GitHub: /pr [TICKET]",
		handler: (args, ctx) => run("pr", args, ctx),
	});
}
