/**
 * Billing between an idle period's last answer and this extension's own sends. A provider can move one account
 * between plan allowance and usage credits while Pi is idle, and only an answer shows which of them billed it: the
 * billing a period rests on is its last answer's, as of that answer, and no send of this extension is guaranteed to be
 * billed the same way. What can be seen is checked:
 * - before a timed send (a refresh, a compaction before expiry), it is refused when a pi-cache-keeper request of the
 *   period was billed otherwise, or when the gateway now expects another billing for the answering account than it did
 *   when Pi went idle (`billingFlip`), or when its quote bills otherwise than the one quoted then (`quotedBillingChange`);
 * - after a send, the billing its response reported, where it reported one (a Provimux receipt), is the billing its
 *   record shows; a change from the billing the period rests on is noted as the receipt arrives (`noteToldBilling`),
 *   and ends the period's warming with it (stop "billing"), however the change is noticed first.
 * A Claude Messages request pinned through Provimux reports its billing beside its account on `message_stop`
 * (`provimux_billing_mode`, `billingOfMode`). None stamped (`null`, or no field) is not known where the quote
 * stated a billing mode (an account that can move between them); an API key states none and is billed as quoted.
 */
import type { Quote } from "./dispatch.ts";
import type { Upstream } from "./models-overrides.ts";
import type * as R from "../readings/index.ts";

export const BILLING_CHANGED = "the billing changed since the answer this rests on";

/** What keep-warm's settings and status say of a refresh's billing: the last answer's, not a guarantee. */
export const REFRESH_BILLING_CAVEAT =
	"a refresh's billing is the last answer's, as of that answer, and not guaranteed: the provider can move the account between plan allowance and usage credits while Pi is idle, and only an answer shows how a request was billed";

/** The billing mode a gateway expects for each listed account of a model: account marker → mode (null: not known). */
export type ListedBilling = Readonly<Record<string, string | null>>;

/** What an idle period knows of its billing: the gateway's listing as Pi went idle, and what its own requests showed. */
export interface PeriodBilling {
	readonly atStart?: ListedBilling;
	/** The billing the answer's route was quoted as Pi went idle (null: not known); undefined where nothing was quoted. */
	readonly quoted?: R.Billing;
	/** The billing mode the latest pi-cache-keeper response of the period reported. */
	seen?: string;
	/** Why the billing changed during the period, once a response showed it: every timed send after it is refused. */
	changed?: string;
}

export function listedBillingOf(
	rows: readonly { account?: string; billingMode?: string | null }[] | undefined,
): ListedBilling | undefined {
	if (!rows) return undefined;
	return Object.fromEntries(rows.flatMap((row) => (row.account ? [[row.account, row.billingMode ?? null]] : [])));
}

const MODE_WORDS: Readonly<Record<string, string>> = { included: "plan allowance", usage_credits: "usage credits" };

/** A billing mode in words: "plan allowance", "usage credits", or "billing not known". */
export const modeWords = (mode: string | null | undefined): string =>
	mode ? (MODE_WORDS[mode] ?? mode) : "billing not known";

/**
 * Why a timed send of the period must not leave, or undefined: a response of the period showed another billing, or the
 * gateway's listing expects another billing for the answering account than when Pi went idle (also none any more).
 */
export function billingFlip(
	period: PeriodBilling | undefined,
	account: string | null | undefined,
	now: ListedBilling | undefined,
): string | undefined {
	if (period?.changed) return period.changed;
	const was = account && period?.atStart ? period.atStart[account] : undefined;
	if (!account || !was || !now) return undefined;
	const is = now[account] ?? null;
	if (is === was) return undefined;
	const listed = is ? `as billed on ${modeWords(is)}` : "with its billing not known";
	return `${BILLING_CHANGED}: the gateway now lists account ${account} ${listed} (${modeWords(was)} when Pi went idle)`;
}

const BILLING_WORDS: Readonly<Record<string, string>> = { per_use: "billed per use", included: "included in a plan" };
const billingWords = (billing: R.Billing | undefined): string =>
	(billing && BILLING_WORDS[billing]) ?? "billing not known";

/** Why a timed send must not leave on a quote billed `now`: not as the route was quoted as Pi went idle (`start`). */
export function quotedBillingChange(start: R.Billing | undefined, now: R.Billing | undefined): string | undefined {
	if (start === undefined || start === (now ?? null)) return undefined;
	return `${BILLING_CHANGED}: ${billingWords(start)} when Pi went idle, ${billingWords(now)} now`;
}

/** Whether a refusal is a change of billing (its stop is "billing"). */
export const isBillingChange = (reason: string): boolean => reason.startsWith(BILLING_CHANGED);

/**
 * Takes the billing mode a pi-cache-keeper response reported (`told`), and notes why the billing changed when it
 * differs from the one before it: the period's latest seen, else the answer's (`answered`).
 */
export function noteToldBilling(
	period: { billing?: PeriodBilling },
	answered: string | null | undefined,
	told: string | null | undefined,
): void {
	if (!told) return;
	if (!period.billing) period.billing = {};
	const billing = period.billing;
	const before = billing.seen ?? answered;
	billing.seen = told;
	if (!before || before === told) return;
	billing.changed = `${BILLING_CHANGED}: a pi-cache-keeper request was billed on ${modeWords(told)}, the one before on ${modeWords(before)}`;
}

/**
 * A billing mode as the billing it is: plan allowance is included in a plan, usage credits are per use; none (null,
 * or not stamped) or another is not known. Never the billing of an earlier answer.
 */
export const billingOfMode = (mode: string | null | undefined): R.Billing =>
	mode === "included" ? "included" : mode === "usage_credits" ? "per_use" : null;

/**
 * How a pi-cache-keeper response was billed (per use, included or not known), as what answered it tells: the account
 * reported to have answered (`served`) where it is not the one quoted, or the billing mode its receipt reported;
 * undefined where neither tells anything new: the send then counts as billed as quoted.
 */
export function toldBilling(
	read: (served: Upstream[]) => { values: { raw_billing: R.Billing } },
	served: Upstream[] | undefined,
	receipt: R.AnsweredAttempt | undefined,
	quotedAccount: string | null,
): R.Billing | undefined {
	const one = served?.length === 1 ? served[0] : undefined;
	if (!one || ((one.account ?? null) === quotedAccount && !receipt?.billing_mode)) return undefined;
	return read([one]).values.raw_billing;
}

/**
 * How a pi-cache-keeper response was billed. A guarded Claude Messages response is read by the billing mode its
 * `message_stop` stamped, and a change of billing it shows is noted on the idle period (`period`). None stamped is not
 * known where the quote stated a billing mode, and the period's amounts no longer rest on its start quote's billing
 * (warming goes on); where the quote stated none (an API key), it is billed as quoted. Any other response is read by
 * what answered it (`toldBilling`; a Provimux Responses receipt was noted as it arrived, answer-ledger.ts), else as
 * quoted.
 */
export function responseBilling(o: {
	/** The guarded receipt (`KeeperReceiptSnapshot`): `message_stop`s seen, and the billing mode the first stamped. */
	stamped: { stopCount: number; billingMode: string | null } | undefined;
	read: Parameters<typeof toldBilling>[0];
	served: Upstream[] | undefined;
	receipt: R.AnsweredAttempt | undefined;
	quote: Pick<Quote, "marker" | "billing" | "billingMode">;
	period: { billing?: PeriodBilling; budget?: { billing?: R.Billing } } | undefined;
}): R.Billing {
	if (o.stamped?.stopCount) {
		const stamp = o.stamped.billingMode;
		if (stamp) {
			if (o.period) noteToldBilling(o.period, o.quote.billingMode, stamp);
			return billingOfMode(stamp);
		}
		if (!o.quote.billingMode) return o.quote.billing ?? null;
		if (o.period?.budget) o.period.budget.billing = null;
		return null;
	}
	const told = toldBilling(o.read, o.served, o.receipt, o.quote.marker);
	return told === undefined ? (o.quote.billing ?? null) : told;
}
