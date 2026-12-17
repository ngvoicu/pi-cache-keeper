import assert from "node:assert/strict";
import test from "node:test";
import {
	BILLING_CHANGED,
	billingFlip,
	billingOfMode,
	isBillingChange,
	listedBillingOf,
	noteToldBilling,
	type PeriodBilling,
	quotedBillingChange,
	responseBilling,
	toldBilling,
} from "../billing-watch.ts";
import type { Quote } from "../dispatch.ts";
import type * as R from "../readings/index.ts";

const A = "a.aaaaaaaaaaaaaaaaaaaa";
const B = "a.bbbbbbbbbbbbbbbbbbbb";

test("the gateway's listing, as Pi went idle and now: a timed send is refused where it expects another billing for the answering account, both ways and to not known", () => {
	const atStart = listedBillingOf([
		{ account: A, billingMode: "usage_credits" },
		{ account: B, billingMode: "included" },
		{ billingMode: "included" },
	]);
	assert.deepEqual(atStart, { [A]: "usage_credits", [B]: "included" });
	const period: PeriodBilling = { atStart };
	assert.equal(billingFlip(period, A, { [A]: "usage_credits" }), undefined, "as when Pi went idle");
	assert.equal(billingFlip(period, A, { [A]: "usage_credits", [B]: "usage_credits" }), undefined, "another account's");
	assert.equal(
		billingFlip(period, A, { [A]: "included" }),
		`${BILLING_CHANGED}: the gateway now lists account ${A} as billed on plan allowance (usage credits when Pi went idle)`,
	);
	assert.equal(
		billingFlip(period, B, { [B]: "usage_credits" }),
		`${BILLING_CHANGED}: the gateway now lists account ${B} as billed on usage credits (plan allowance when Pi went idle)`,
	);
	assert.equal(
		billingFlip(period, A, { [A]: null }),
		`${BILLING_CHANGED}: the gateway now lists account ${A} with its billing not known (usage credits when Pi went idle)`,
	);
	assert.match(billingFlip(period, A, {}) ?? "", /with its billing not known \(usage credits/, "no longer listed");
	// Nothing to compare: no account, no billing known as Pi went idle, or no listing now.
	assert.equal(billingFlip(period, null, { [A]: "included" }), undefined);
	assert.equal(billingFlip({ atStart: { [A]: null } }, A, { [A]: "included" }), undefined);
	assert.equal(billingFlip(period, A, undefined), undefined);
	assert.equal(billingFlip(undefined, A, { [A]: "included" }), undefined);
	// A change a response showed refuses every timed send after it, whatever the listing says.
	assert.equal(billingFlip({ atStart, changed: "c" }, A, { [A]: "usage_credits" }), "c");
});

test("a direct route's quote: a refresh is refused where its billing is not the one the period's start quote had", () => {
	const quote = (billing?: R.Billing) => ({ billing }) as Quote;
	assert.equal(quotedBillingChange(quote("per_use"), quote("per_use")), undefined);
	assert.equal(quotedBillingChange(undefined, quote("included")), undefined, "no start quote");
	assert.equal(quotedBillingChange(quote(), quote("included")), undefined, "a start quote with no billing");
	assert.equal(
		quotedBillingChange(quote("per_use"), quote("included")),
		`${BILLING_CHANGED}: billed per use when Pi went idle, included in a plan now`,
	);
	assert.equal(
		quotedBillingChange(quote("included"), quote("per_use")),
		`${BILLING_CHANGED}: included in a plan when Pi went idle, billed per use now`,
	);
	assert.equal(
		quotedBillingChange(quote("included"), quote(null)),
		`${BILLING_CHANGED}: included in a plan when Pi went idle, billing not known now`,
	);
	assert.equal(isBillingChange(quotedBillingChange(quote("included"), quote(null))!), true);
	assert.equal(isBillingChange("the model changed since the last request"), false);
});

test("a response's billing, as it arrives: a change from the one before it is noted, and refuses the period's timed sends", () => {
	const period: { billing?: PeriodBilling } = {};
	noteToldBilling(period, "included", "included");
	assert.deepEqual({ ...period.billing }, { seen: "included" });
	noteToldBilling(period, "included", null);
	assert.equal(period.billing?.changed, undefined, "a response that tells no billing tells no change");
	noteToldBilling(period, "included", "usage_credits");
	assert.equal(
		period.billing?.changed,
		`${BILLING_CHANGED}: a pi-cache-keeper request was billed on usage credits, the one before on plan allowance`,
	);
	assert.equal(billingFlip(period.billing, A, undefined), period.billing?.changed);
	// With nothing seen before in the period, the answer's billing is the one before; unknown, no change can be told.
	const fresh: { billing?: PeriodBilling } = {};
	noteToldBilling(fresh, "usage_credits", "included");
	assert.match(fresh.billing?.changed ?? "", /billed on plan allowance, the one before on usage credits$/);
	const unknown: { billing?: PeriodBilling } = {};
	noteToldBilling(unknown, null, "included");
	assert.deepEqual(unknown.billing, { seen: "included" });
});

test("what billed a response: the account that answered where it is not the one quoted, or the billing mode its receipt reported; else as quoted", () => {
	const read = (served: { account?: string; billingMode?: string | null }[]) => ({
		values: { raw_billing: (served[0]?.billingMode === "included" ? "included" : "per_use") as R.Billing },
	});
	const upstream = (account: string, billingMode: string | null) => ({
		provider: "p",
		entry: null,
		account,
		billingMode,
	});
	const receipt = (billing_mode: string | null) => ({ billing_mode }) as R.AnsweredAttempt;
	assert.equal(toldBilling(read, undefined, undefined, A), undefined, "nothing reported");
	assert.equal(toldBilling(read, [upstream(A, null)], undefined, A), undefined, "the quoted account, no billing told");
	assert.equal(toldBilling(read, [upstream(A, "included")], receipt("included"), A), "included");
	assert.equal(toldBilling(read, [upstream(A, "usage_credits")], receipt("usage_credits"), A), "per_use");
	assert.equal(toldBilling(read, [upstream(B, null)], undefined, A), "per_use", "a fallback account");
	assert.equal(toldBilling(read, [upstream(A, null), upstream(B, null)], undefined, A), undefined, "a pool");
});

test("a guarded response's billing, as its message_stop stamped it: usage credits per use, the plan included, null or none not known; a change is noted", () => {
	assert.equal(billingOfMode("usage_credits"), "per_use");
	assert.equal(billingOfMode("included"), "included");
	for (const mode of [null, undefined, "something_else"]) assert.equal(billingOfMode(mode), null, String(mode));
	const read = () => ({ values: { raw_billing: "per_use" as R.Billing } });
	const quote = { marker: A, billing: "included" as R.Billing, billingMode: "included" };
	const responded = (stamped: { stopCount: number; billingMode: string | null } | undefined) => {
		const period: { billing?: PeriodBilling } = {};
		const billing = responseBilling({ stamped, read, served: undefined, receipt: undefined, quote, period });
		return { billing, changed: period.billing?.changed };
	};
	assert.deepEqual(responded({ stopCount: 1, billingMode: "included" }), { billing: "included", changed: undefined });
	const flipped = responded({ stopCount: 1, billingMode: "usage_credits" });
	assert.equal(flipped.billing, "per_use");
	assert.match(flipped.changed ?? "", /billed on usage credits, the one before on plan allowance$/);
	// Null or none stamped: not known, never the quote's billing, and no change claimed.
	assert.deepEqual(responded({ stopCount: 1, billingMode: null }), { billing: null, changed: undefined });
	// No message_stop (nothing answered, or not guarded): billed as quoted.
	assert.deepEqual(responded({ stopCount: 0, billingMode: null }), { billing: "included", changed: undefined });
	assert.deepEqual(responded(undefined), { billing: "included", changed: undefined });
});
