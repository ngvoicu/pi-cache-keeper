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
} from "../src/billing-watch.ts";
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

test("the route's quote: a timed send is refused where it bills otherwise than the route was quoted as Pi went idle", () => {
	assert.equal(quotedBillingChange("per_use", "per_use"), undefined);
	assert.equal(quotedBillingChange(undefined, "included"), undefined, "nothing quoted as Pi went idle");
	assert.equal(quotedBillingChange(null, undefined), undefined, "not known then and now");
	assert.equal(
		quotedBillingChange("per_use", "included"),
		`${BILLING_CHANGED}: billed per use when Pi went idle, included in a plan now`,
	);
	assert.equal(
		quotedBillingChange("included", "per_use"),
		`${BILLING_CHANGED}: included in a plan when Pi went idle, billed per use now`,
	);
	assert.equal(
		quotedBillingChange("included", null),
		`${BILLING_CHANGED}: included in a plan when Pi went idle, billing not known now`,
	);
	assert.equal(isBillingChange(quotedBillingChange("included", null)!), true);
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

test("a guarded response's billing, as its message_stop stamped it: usage credits per use, the plan included; none stamped is not known where the quote stated a billing mode, as quoted (an API key) where it stated none", () => {
	assert.equal(billingOfMode("usage_credits"), "per_use");
	assert.equal(billingOfMode("included"), "included");
	for (const mode of [null, undefined, "something_else"]) assert.equal(billingOfMode(mode), null, String(mode));
	const read = () => ({ values: { raw_billing: "per_use" as R.Billing } });
	type Quoted = { marker: string; billing: R.Billing; billingMode: string | null };
	const plan: Quoted = { marker: A, billing: "included", billingMode: "included" };
	const key: Quoted = { marker: B, billing: "per_use", billingMode: null };
	const responded = (stamped: { stopCount: number; billingMode: string | null } | undefined, quote = plan) => {
		const period: { billing?: PeriodBilling; budget: { billing?: R.Billing } } = {
			budget: { billing: quote.billing },
		};
		const billing = responseBilling({ stamped, read, served: undefined, receipt: undefined, quote, period });
		return { billing, changed: period.billing?.changed, amounts: period.budget.billing };
	};
	assert.deepEqual(responded({ stopCount: 1, billingMode: "included" }), {
		billing: "included",
		changed: undefined,
		amounts: "included",
	});
	const flipped = responded({ stopCount: 1, billingMode: "usage_credits" });
	assert.equal(flipped.billing, "per_use");
	assert.match(flipped.changed ?? "", /billed on usage credits, the one before on plan allowance$/);
	// None stamped on an account whose quote stated a billing mode: not known, never the quote's billing, no change
	// claimed, and the period's amounts no longer rest on the start quote's billing.
	assert.deepEqual(responded({ stopCount: 1, billingMode: null }), {
		billing: null,
		changed: undefined,
		amounts: null,
	});
	// None stamped on an API key (its quote states no billing mode): billed as quoted, per use, amounts kept.
	assert.deepEqual(responded({ stopCount: 1, billingMode: null }, key), {
		billing: "per_use",
		changed: undefined,
		amounts: "per_use",
	});
	// No message_stop (nothing answered, or not guarded): billed as quoted.
	assert.deepEqual(responded({ stopCount: 0, billingMode: null }), {
		billing: "included",
		changed: undefined,
		amounts: "included",
	});
	assert.deepEqual(responded(undefined), { billing: "included", changed: undefined, amounts: "included" });
});
