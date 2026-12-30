// What a proxy reports is cleaned once at the boundary (models-overrides.ts + bridge-client.ts): no later use
// (footer, /cache-keeper) can print a raw unsafe id, and a reported id is never looked up as a model name.
import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { toGatewayRouteSnapshot, upstreamFromReceipt, type ModelRouteView } from "../src/bridge-client.ts";
import { formatFooter } from "../src/footer.ts";
import { servedText, servedView, type FooterView } from "../src/footer-view.ts";
import {
	cleanReportedId,
	parseStoredUpstreams,
	REPORTED_ID_CLUSTERS,
	REPORTED_ID_CODE_UNITS,
} from "../src/models-overrides.ts";
import type * as R from "../readings/index.ts";
import { describeValues, gatewayRoute, shownValues } from "../src/shown.ts";
import { catalogOf, summary } from "./data-fixture.ts";

const DATA = catalogOf([summary("anthropic/claude-opus-5-5", { window: 1_000_000, short: 300, long: 3600 })]);

const COMBINING = "\u0301".repeat(10_000);
const UNSAFE = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}]/u;
const clusters = (text: string) => [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)].length;

const CASES: Array<{ name: string; provider: unknown; model?: unknown; cleaned?: string }> = [
	{ name: "an escape character, at the start", provider: "\u001banthropic", cleaned: "anthropic" },
	{ name: "an escape sequence inside", provider: "anth\u001b[31mropic", cleaned: "anth [31mropic" },
	{ name: "a newline, at the end", provider: "anthropic\n", cleaned: "anthropic" },
	{ name: "a newline inside", provider: "anthr\nopic", cleaned: "anthr opic" },
	{ name: "a bidi override, at the start", provider: "\u202eanthropic", cleaned: "anthropic" },
	{ name: "a bidi override inside", provider: "anth\u202eropic", cleaned: "anth ropic" },
	{ name: "10,000 combining characters after the id", provider: `anthropic${COMBINING}` },
	{ name: "10,000 combining characters alone", provider: COMBINING },
	{ name: "a model id with a newline", provider: "anthropic", model: "claude-opus-5-5\n", cleaned: "anthropic" },
	{
		name: "a model id of 10,000 combining characters",
		provider: "anthropic",
		model: `claude${COMBINING}`,
		cleaned: "anthropic",
	},
];

test("an id is cleaned and bounded: control and format characters stripped, bounded by clusters and code units", () => {
	for (const { name, provider } of CASES) {
		const out = cleanReportedId(provider);
		assert.ok(out, name);
		assert.doesNotMatch(out, UNSAFE, name);
		assert.ok(clusters(out) <= REPORTED_ID_CLUSTERS, `${name}: ${clusters(out)} clusters`);
		assert.ok(out.length <= REPORTED_ID_CODE_UNITS, `${name}: ${out.length} code units`);
	}
	for (const { name, provider, model, cleaned } of CASES) {
		if (cleaned && model === undefined) assert.equal(cleanReportedId(provider), cleaned, name);
	}
	assert.equal(cleanReportedId("x".repeat(10_000)), `${"x".repeat(REPORTED_ID_CLUSTERS - 1)}…`);
	assert.equal(cleanReportedId("模".repeat(1000))!.length, REPORTED_ID_CLUSTERS);
	assert.equal(cleanReportedId("devin"), "devin");
	for (const bad of [{ id: "anthropic" }, ["anthropic"], 7, null, "", " \n\u202e\u0000 "]) {
		assert.equal(cleanReportedId(bad), undefined, JSON.stringify(bad));
	}
});

test("stored upstreams and protocol-3 bridge snapshots sanitize hostile ids and reject unreadable entries", () => {
	assert.deepEqual(parseStoredUpstreams([{ provider: { name: "anthropic" }, subscription: true }]), []);
	assert.deepEqual(parseStoredUpstreams([{ provider: "anthropic", model: { id: "x" } }]), []);
	assert.deepEqual(parseStoredUpstreams([{ provider: "\u0000\u001b" }]), []);
	assert.deepEqual(
		parseStoredUpstreams([{ provider: "\u202eanthropic\n", model: "claude-opus-5-5\r\n", subscription: false }]),
		[{ provider: "anthropic", model: "claude-opus-5-5", subscription: false }],
	);
	assert.deepEqual(parseStoredUpstreams([{ provider: "devin", model: "", subscription: true }]), []);
	assert.deepEqual(parseStoredUpstreams([{ provider: "devin", model: " \n\u202e ", subscription: true }]), []);
	assert.deepEqual(parseStoredUpstreams("not-an-array"), undefined);
	assert.deepEqual(parseStoredUpstreams([{ provider: "devin", subscription: true }]), [
		{ provider: "devin", subscription: true },
	]);

	const view: ModelRouteView = {
		modelId: "claude-opus-5-5",
		ownedBy: null,
		registeredApi: "anthropic-messages",
		accounts: [
			{ provider: "anthropic\u001b[2J", kind: "oauth", priority: 10, host: null, forecast: null, keeperPin: [] },
			{ provider: `devin${COMBINING}`, kind: "apikey", priority: 1, host: null, forecast: null, keeperPin: [] },
		],
	};
	const snap = toGatewayRouteSnapshot(view);
	assert.equal(snap.upstreams[0]?.provider, "anthropic [2J");
	assert.ok(snap.fallbacks?.[0]?.provider.startsWith("devin"));
	assert.ok((snap.fallbacks?.[0]?.provider.length ?? 0) <= REPORTED_ID_CODE_UNITS);

	const receipt: R.AnsweredAttempt = {
		gateway_protocol: 3,
		request_id: "r1",
		attempt_id: "a1",
		account: "a.hostile\u001b[31m\n",
		entry: null,
		api: "messages",
		billing_mode: null,
		block_ttls: null,
		write_tokens: null,
	};
	const ups = upstreamFromReceipt(receipt, view);
	assert.equal(ups.length, 1);
	assert.doesNotMatch(ups[0]!.account ?? "", UNSAFE);
	assert.doesNotMatch(ups[0]!.provider, UNSAFE);
});

test("a cleaned id is never looked up by name: without an entry named, zero values; /cache-keeper and footer output stay safe", () => {
	const model = { provider: "provimux", id: "claude-opus-5-5" };
	const situation = { input_tokens: 0, lifetime: null, service_tier: null, at: "2026-12-01T00:00:00.000Z" };
	const view = (served: ReturnType<typeof servedView>): FooterView => ({
		countdown: { state: "warm", ms: 59 * 60_000 },
		lifetimes: { inUse: "long", short: { seconds: 300 }, long: { seconds: 3600 } },
		price: { via: "api", rates: { input: 5, output: 25 } },
		data: { served },
	});
	const shortest = visibleWidth(formatFooter({ countdown: { state: "warm", ms: 59 * 60_000 } }, 1)!);

	for (const { name, provider, model: reportedModel } of CASES) {
		const upstreams = parseStoredUpstreams([
			{ provider, ...(reportedModel === undefined ? {} : { model: reportedModel }), subscription: false },
		]);
		assert.ok(upstreams && upstreams.length === 1, name);
		const values = shownValues(DATA, gatewayRoute(model, upstreams), situation);
		assert.deepEqual(values.entries, [], `${name}: no entry named`);
		const named = shownValues(
			DATA,
			gatewayRoute(model, [{ ...upstreams[0]!, entry: "anthropic/claude-opus-5-5" }]),
			situation,
		);
		assert.deepEqual(named.entries, ["anthropic/claude-opus-5-5"], name);
		const line = `${describeValues(values)}; the last answer came from ${servedText(servedView(upstreams, 64))}`;
		assert.doesNotMatch(line, UNSAFE, name);
		assert.ok(line.length < 1_000, `${name}: ${line.length} code units`);

		for (let width = 1; width <= 200; width++) {
			const footer = formatFooter(view(servedView(upstreams)), width)!;
			assert.doesNotMatch(footer, UNSAFE, `${name} at ${width}`);
			assert.ok(visibleWidth(footer) <= Math.max(width, shortest), `${name} at ${width}`);
			assert.ok(footer.length <= 4 * Math.max(width, shortest) + 8, `${name} at ${width}`);
		}
	}
});
