/** Resolve the listed account and billing mode without granting permission to send. */
import { accountsRoute, namesOf, type Route } from "./shown.ts";

export const ACCOUNT_REFUSED = {
	noAnswerEntry: "the latest answer named its account but no providers.dev entry, so its price is not known",
	noRows: "the gateway lists no accounts for the model, so which account serves a request is not known",
	priority:
		"the gateway gives no priority for an account of the model, so which account serves a request is not known",
	noMarker: "the latest answer named no account (no marker), so which account serves a request is not known",
	unlisted: "the account that answered is not among those the gateway lists for the model",
	pool: "more than one account shares the top priority (a pool), so which one serves a request, and its price, is not known before it leaves",
	fallback:
		"through a gateway with a fallback account, at most one refresh or summary can be served by the fallback (for example a paid API key while your subscription is exhausted). It costs about one write of the whole context at that key's price, then pi-cache-keeper stops until your next message",
} as const;

/** One account a gateway lists for the model (from `provimux:bridge:v5`). */
export interface ListedAccount {
	account?: string;
	/** The gateway's priority of the account: the highest free one is tried first; ties share a pool. */
	priority?: number;
	subscription?: boolean;
	answered: string[];
	expected: string | null;
	/** What the gateway adds there; `null` = unknown rewrite (refused unconditionally). */
	adds: Record<string, string> | null;
	/** Forecast billing mode (`"included"`, `"usage_credits"`, or null). */
	billingMode?: string | null;
}

/** A model behind a gateway: listed accounts and the latest confirmed ordinary answer's account & entry. */
export interface GatewayServing {
	model: string;
	rows: readonly ListedAccount[] | undefined;
	answer: { marker: string | null; entry: string | null; billingMode?: string | null } | undefined;
	/** True when a Provimux guarded send (`keeper-pin`) enforces single-account admission at the gateway. */
	pinned?: boolean;
}

function topAccount(serving: GatewayServing): { reason: string } | { row: ListedAccount } {
	const rows = serving.rows ?? [];
	if (rows.length === 0) return { reason: ACCOUNT_REFUSED.noRows };
	if (rows.some((row) => typeof row.priority !== "number" || !Number.isFinite(row.priority))) {
		return { reason: ACCOUNT_REFUSED.priority };
	}
	const marker = serving.answer?.marker;
	if (!marker) return { reason: ACCOUNT_REFUSED.noMarker };
	const own = answeringAccount(rows, marker);
	if ("reason" in own || serving.pinned) return own;
	const top = Math.max(...rows.map((row) => row.priority as number));
	const atTop = rows.filter((row) => row.priority === top);
	if (atTop.length > 1) return { reason: ACCOUNT_REFUSED.pool };
	if (atTop[0] !== own.row) {
		return {
			reason: `the latest answer came from a fallback account (${marker}), not the one at the top priority; ${ACCOUNT_REFUSED.fallback}`,
		};
	}
	return own;
}

function accountRoute(serving: GatewayServing, row: ListedAccount): Route {
	const entry = serving.answer?.entry;
	const billingMode = serving.answer?.billingMode !== undefined ? serving.answer.billingMode : row.billingMode;
	return accountsRoute({ id: serving.model }, [
		{ ...row, answered: entry ? [entry] : namesOf(row), ...(billingMode !== undefined ? { billingMode } : {}) },
	]);
}

/** The row of the account that answered, among all the listed ones, or why it is not listed exactly once. */
function answeringAccount(
	rows: readonly ListedAccount[],
	marker: string | null | undefined,
): { reason: string } | { row: ListedAccount } {
	const own = rows.filter((row) => row.account !== undefined && row.account === marker);
	return own.length === 1 ? { row: own[0] as ListedAccount } : { reason: ACCOUNT_REFUSED.unlisted };
}

export function servingOf(
	input: { gateway?: GatewayServing; route: Route; marker: string | null; billingMode?: string | null },
	anyAccount: boolean,
): { reason: string } | { route: Route; marker: string | null; billingMode: string | null } {
	if (input.gateway) {
		const rows = input.gateway.rows ?? [];
		const answer = input.gateway.answer;
		const found = anyAccount ? answeringAccount(rows, answer?.marker) : topAccount(input.gateway);
		if ("reason" in found) return found;
		if (!answer?.entry) return { reason: ACCOUNT_REFUSED.noAnswerEntry };
		const billingMode =
			answer.billingMode !== undefined ? answer.billingMode : (found.row.billingMode ?? input.billingMode ?? null);
		const route = accountRoute(input.gateway, found.row);
		if (route.kind === "provimux" && input.route.kind === "provimux" && input.route.operation)
			route.operation = input.route.operation;
		return { route, marker: found.row.account ?? null, billingMode };
	}
	if (input.route.kind === "provimux") return { reason: ACCOUNT_REFUSED.noRows };
	return { route: input.route, marker: input.marker, billingMode: input.billingMode ?? null };
}
