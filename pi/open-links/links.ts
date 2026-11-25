/** Pure helpers for open-links: find the ticket of a session, build the Linear URL, pick its PRs. */

export interface Pr {
	number: number;
	title: string;
	url: string;
	headRefName: string;
	state: "OPEN" | "CLOSED" | "MERGED";
	isDraft: boolean;
}

export interface TicketSources {
	arg?: string;
	sessionName?: string;
	branch?: string;
	cwd?: string;
}

const KEY = "[A-Za-z][A-Za-z0-9]*-\\d+";
const ARG = new RegExp(`^(${KEY})$`);
const SESSION_NAME = new RegExp(`^(${KEY})\\b`);
const BRANCH = new RegExp(`^(?:[A-Za-z]+/)?(${KEY})(?:-|$)`);
const WORKTREE_DIR = /(?:^|-)([A-Z][A-Z0-9]*-\d+)$/;

export const isTicketKey = (text: string): boolean => ARG.test(text);

const first = (re: RegExp, text: string | undefined): string | undefined => (text ? re.exec(text)?.[1]?.toUpperCase() : undefined);

/** Order of trust: explicit argument, session name, branch, worktree directory name. */
export function ticketFrom({ arg, sessionName, branch, cwd }: TicketSources): string | undefined {
	const dir = cwd?.replace(/\/+$/, "").split("/").pop();
	return first(ARG, arg) ?? first(SESSION_NAME, sessionName) ?? first(BRANCH, branch) ?? first(WORKTREE_DIR, dir);
}

export function linearUrl(ticket: string, workspace: string): string {
	return `https://linear.app/${workspace}/issue/${ticket}`;
}

const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** PRs of a ticket: its key in the head branch or title, or the head is the current branch. Open first, then newest. */
export function prsFor(prs: Pr[], ticket?: string, branch?: string): Pr[] {
	const mention = ticket ? new RegExp(`(^|[^a-z0-9])${escapeRe(ticket)}([^a-z0-9]|$)`, "i") : undefined;
	const rank = (pr: Pr) => (pr.state === "OPEN" ? 0 : 1);
	return prs
		.filter((pr) => (branch && pr.headRefName === branch) || mention?.test(pr.headRefName) || mention?.test(pr.title))
		.sort((a, b) => rank(a) - rank(b) || b.number - a.number);
}

export function prStatus(pr: Pr): string {
	if (pr.state === "OPEN") return pr.isDraft ? "draft" : "open";
	return pr.state.toLowerCase();
}

export const prLabel = (pr: Pr): string => `#${pr.number} [${prStatus(pr)}] ${pr.title}`;
