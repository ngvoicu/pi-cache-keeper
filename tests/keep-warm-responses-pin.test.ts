// Keep-warm through a Provimux gateway that pins OpenAI Responses at send (keep-warm-harness.ts's GPT gateway): each
// refresh leaves pinned and settles on the account's receipt; a refusal (412) is sent once, costs nothing and is taken
// back.
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { REFUSED } from "../src/dispatch.ts";
import type { EntryValues } from "./data-fixture.ts";
import { WARM_LIMIT_RULE } from "../src/keep-warm.ts";
import * as h from "./keep-warm-harness.ts";

const MEASURED: EntryValues = {
	window: 1_000_000,
	maxOutput: 128_000,
	short: 1800,
	long: 43_200,
	cost: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 2 },
	source: { short: "measured", long: "measured" },
	rate: { short: 0.83, long: 0.9 },
};
const READING = h.summary(h.PMX_GPT_REF, MEASURED);
const SENT = {
	model: h.PMX_GPT.id,
	input: [
		{ role: "system", content: "s" },
		{ role: "user", content: "hi" },
	],
	prompt_cache_key: "s1",
	prompt_cache_options: { ttl: "30m" },
	max_output_tokens: 32_000,
};

/** One answer, then an idle hour with keep-warm on: what reached the gateway, and what the log says. */
async function idleHour(
	t: { after: (fn: () => void) => void },
	pins: readonly ("messages" | "responses")[] | undefined,
	pool: boolean,
	answer: (run: ReturnType<typeof h.harness>) => (request: h.WireRequest) => Response,
	more: {
		/** Settings over keep-warm for two hours; the gateway's reading, where not the measured one. */
		settings?: Record<string, unknown>;
		reading?: ReturnType<typeof h.summary>;
		/** Before Pi goes idle: the answer is in, the idle period not yet started. */
		beforeIdle?: (run: ReturnType<typeof h.harness>) => void;
		asPiGoesIdle?: (run: ReturnType<typeof h.harness>) => void;
		/** The billing mode the gateway states for its accounts (null: none, as on Responses). */
		billingMode?: string | null;
		/** How Pi's adapter reads the answer's end (`length`: it stopped on the refresh's output limit). */
		stopReason?: "stop" | "length";
	} = {},
) {
	const { beforeIdle, asPiGoesIdle, billingMode = "per_use", stopReason = "stop" } = more;
	h.clock();
	h.fresh({ keepWarmMinutes: 120, compactBeforeExpiry: false, minContextTokens: 100_000, ...more.settings });
	h.responsesGateway(t, more.reading ?? READING, pins, pool, billingMode);
	let wire = 0;
	const run = h.harness({
		model: h.PMX_GPT,
		sent: SENT,
		answer: { cacheRead: 600_000, cacheWrite: 0 },
		stream: (o) => ({
			result: async () => {
				// As Pi's adapter builds it: the request, with the refresh's own output limit.
				const payload = await o.onPayload({ ...SENT, max_output_tokens: o.maxTokens });
				const response = await h.sendResponses(o.fetch as typeof fetch, payload, String(o.sessionId), (request) => {
					wire++;
					return answer(run)(request);
				});
				if (!response.ok)
					return {
						stopReason: "error",
						errorMessage: `${response.status} ${await response.text()}`,
						content: [],
						usage: run.usage({ input: 0, output: 0, cacheRead: 0 }),
					};
				return { stopReason, content: [{ type: "text", text: "" }], usage: run.usage() };
			},
		}),
	});
	beforeIdle?.(run);
	run.emit("agent_settled");
	asPiGoesIdle?.(run);
	await run.idle(h.HOUR);
	await h.flush();
	const status = await run.command("cache-keeper");
	mock.timers.reset();
	return { run, wire, status, traces: h.traces() };
}

test("keep-warm through a gateway that pins OpenAI Responses: each refresh leaves pinned, on one account and on a pool, and settles on the account's receipt", async (t) => {
	for (const pool of [false, true]) {
		const label = pool ? "a pool of two" : "one account";
		const sent: h.WireRequest[] = [];
		const out = await idleHour(t, ["messages", "responses"], pool, (run) => h.pinnedAnswer(() => run.gateway, sent));
		assert.deepEqual(
			out.traces.map((r) => [r.action, r.verdict, r.refresh]),
			[
				["warm", "hit", 1],
				["warm", "hit", 2],
			],
			`${label}: two refreshes, each read from the cache`,
		);
		assert.equal(out.wire, 2, `${label}: each sent once`);
		for (const request of sent) {
			assert.equal(request.url, h.KEEPER_RESPONSES_URL, label);
			assert.equal(request.headers.get("x-provimux-protocol"), "3", label);
			assert.equal(request.headers.get("x-client-request-id"), "s1", label);
			assert.equal(
				request.headers.get("x-provimux-keeper-pin"),
				`${h.PMX_ACCOUNT}; entry="${h.PMX_GPT_REF}"; cache="30m"`,
				label,
			);
			assert.deepEqual(request.body.prompt_cache_options, { ttl: "30m" }, label);
		}
		assert.deepEqual(
			out.run.gateway!.registeredFetches.map((r) => [r.mode, r.active]),
			[
				["guarded_responses", false],
				["guarded_responses", false],
			],
			`${label}: one pinned permit per refresh, each released`,
		);
	}
});

test("keep-warm through a gateway that pins OpenAI Responses: a refusal (412) is sent once, costs nothing, and ends the period", async (t) => {
	const sent: h.WireRequest[] = [];
	const out = await idleHour(t, ["messages", "responses"], true, () => h.pinRefused(sent));
	assert.equal(out.wire, 1, "sent once, never again");
	assert.equal(sent[0]!.url, h.KEEPER_RESPONSES_URL);
	const [record] = out.traces;
	assert.deepEqual(
		[out.traces.length, record.action, record.stop, record.reason],
		[1, "skip", "unable", "The requested account cannot serve this conversation."],
	);
	assert.deepEqual([record.budget.refreshes, record.budget.spent], [0, 0], "taken back: nothing counted or booked");
});

test("keep-warm through a gateway that does not pin OpenAI Responses at send: refreshes leave unpinned", async (t) => {
	for (const pins of [["messages"] as const, [] as const]) {
		const label = pins.length > 0 ? "lists Claude Messages" : "lists nothing";
		const sent: h.WireRequest[] = [];
		const out = await idleHour(t, pins, false, (run) => h.pinnedAnswer(() => run.gateway, sent));
		assert.equal(out.wire, 2, label);
		assert.deepEqual(
			sent.map((request) => [request.url, request.headers.get("x-provimux-keeper-pin")]),
			[
				[`${h.GATEWAY_ORIGIN}/v1/responses`, null],
				[`${h.GATEWAY_ORIGIN}/v1/responses`, null],
			],
			label,
		);
		assert.deepEqual(
			out.run.gateway!.registeredFetches.map((r) => r.mode),
			["unpinned_responses", "unpinned_responses"],
			label,
		);
	}
});

test("keep-warm through a gateway that pins OpenAI Responses: a change of billing ends warming, as the receipt shows it after one refresh, and before any where the gateway lists it as Pi goes idle", async (t) => {
	const sent: h.WireRequest[] = [];
	const shown = await idleHour(t, ["messages", "responses"], false, (run) =>
		h.pinnedAnswer(() => run.gateway, sent, { billingMode: "included" }),
	);
	assert.equal(shown.wire, 1, "the refresh whose receipt shows it, and none after");
	assert.deepEqual(
		shown.traces.map((r) => [r.action, r.stop, r.reason]),
		[
			[
				"failed",
				"billing",
				"guarded keeper receipt billing mode (included) did not match the quoted billing mode (per_use)",
			],
		],
	);
	const listed = await idleHour(t, ["messages", "responses"], false, (run) => h.pinnedAnswer(() => run.gateway, []), {
		asPiGoesIdle: (run) => h.listGptBilling(run.gateway!, "included"),
	});
	assert.equal(listed.wire, 0, "nothing sent");
	assert.deepEqual(
		listed.traces.map((r) => [r.action, r.stop, r.reason]),
		[
			[
				"skip",
				"billing",
				`the billing changed since the answer this rests on: the gateway now lists account ${h.PMX_ACCOUNT} as billed on plan allowance (per_use when Pi went idle)`,
			],
		],
	);
	assert.deepEqual(listed.run.gateway!.registeredFetches, [], "no permit registered");
});

test("keep-warm through a gateway that pins OpenAI Responses, on the receipt Provimux sends there (billing mode null on the forecast and on both receipts): each refresh leaves pinned, hits, is booked at the reading's per-use price, and warming goes on", async (t) => {
	const sent: h.WireRequest[] = [];
	const out = await idleHour(
		t,
		["messages", "responses"],
		false,
		(run) => h.pinnedAnswer(() => run.gateway, sent, { billingMode: null }),
		{ billingMode: null },
	);
	assert.deepEqual(
		out.traces.map((r) => [r.action, r.verdict, r.refresh, r.stop]),
		[
			["warm", "hit", 1, undefined],
			["warm", "hit", 2, undefined],
		],
		"two refreshes, each read from the cache; no billing change, no stop",
	);
	assert.equal(out.wire, 2, "each sent once");
	for (const request of sent)
		assert.equal(
			request.headers.get("x-provimux-keeper-pin"),
			`${h.PMX_ACCOUNT}; entry="${h.PMX_GPT_REF}"; cache="30m"`,
		);
	assert.deepEqual(
		out.traces.map((r) => [r.billing, r.budget?.spent]),
		[
			["per_use", 0.120012],
			["per_use", 0.240024],
		],
		"billed as quoted: the reading's per use, the spend booked, never unknown",
	);
	assert.match(out.status, /so far 2 of 8 refreshes, \$0\.24 spent/);
	assert.doesNotMatch(out.status, /receipt|did not match|billing changed/, "nothing halted paid sends");
});

test("a refresh that stops on its output limit with no receipt, on a one-account route: unpinned, the answer is booked; pinned, it fails closed with its spend unknown", async (t) => {
	for (const pinned of [false, true]) {
		const pins: ("messages" | "responses")[] = pinned ? ["messages", "responses"] : ["messages"];
		const label = pinned ? "pinned" : "unpinned";
		const out = await idleHour(
			t,
			pins,
			false,
			(run) => () => {
				// pi-provimux found no provimux_answered_attempt in the answer.
				run.gateway!.emitKeeperOutcome({ kind: "unattributed", modelId: h.PMX_GPT.id, reason: "no_receipt" });
				return new Response("{}");
			},
			{ stopReason: "length" },
		);
		const [first] = out.traces;
		assert.equal(
			out.run.gateway!.registeredFetches[0]?.mode,
			pinned ? "guarded_responses" : "unpinned_responses",
			label,
		);
		if (pinned) {
			assert.equal(out.wire, 1, `${label}: one refresh, none after`);
			assert.equal(first?.action, "failed", label);
			assert.match(String(first?.reason), /no_receipt/, label);
			assert.equal(first?.budget?.spent, null, `${label}: what it cost is not known, nothing booked`);
		} else {
			assert.deepEqual(
				out.traces.map((r) => [r.action, r.verdict, r.budget?.spent]),
				[
					["warm", "hit", 0.120012],
					["warm", "hit", 0.240024],
				],
				`${label}: allowed on a one-account route, each booked`,
			);
		}
	}
});

test("keep-warm through a gateway that is rebinding or without protocol 3: no refresh leaves, pinned or not, and nothing latches: confirmed again before the first refresh, both leave", async (t) => {
	const states: [string, (gateway: NonNullable<ReturnType<typeof h.harness>["gateway"]>, on: boolean) => void][] = [
		["rebinding", (gateway, on) => gateway.setRebindPending(on)],
		[
			"without protocol 3",
			(gateway, on) =>
				gateway.setProtocol(on ? { supported: false, reason: "unreachable" } : { supported: true, version: 3 }),
		],
	];
	const formats: (readonly ("messages" | "responses")[])[] = [["messages", "responses"], ["messages"]];
	for (const pins of formats) {
		for (const [state, unconfirmed] of states) {
			const label = `${pins.includes("responses") ? "pinned" : "unpinned"}, ${state}`;
			const through = await idleHour(t, pins, false, (run) => h.pinnedAnswer(() => run.gateway, []), {
				asPiGoesIdle: (run) => unconfirmed(run.gateway!, true),
			});
			assert.equal(through.wire, 0, `${label}: nothing sent`);
			assert.deepEqual(
				through.traces.map((r) => [r.action, r.reason]),
				[["skip", REFUSED.gatewayUnconfirmed]],
				label,
			);
			assert.deepEqual(through.run.gateway!.registeredFetches, [], `${label}: no permit registered`);
			// Unconfirmed as Pi goes idle, confirmed again 10 minutes later: the two refreshes of the hour, as always.
			const again = await idleHour(t, pins, false, (run) => h.pinnedAnswer(() => run.gateway, []), {
				asPiGoesIdle: (run) => {
					unconfirmed(run.gateway!, true);
					setTimeout(() => unconfirmed(run.gateway!, false), 10 * 60_000);
				},
			});
			assert.equal(again.wire, 2, `${label}, confirmed again`);
			assert.deepEqual(
				again.traces.map((r) => [r.action, r.verdict, r.refresh]),
				[
					["warm", "hit", 1],
					["warm", "hit", 2],
				],
				`${label}, confirmed again`,
			);
		}
	}
});

test("keep-warm through a gateway still unconfirmed when the first refresh falls due: that refresh is skipped and the idle period's warming ends, Pi's own warming is told to stop, and the next turn after the gateway is confirmed warms again", async (t) => {
	const decisions: unknown[] = [];
	const out = await idleHour(t, ["messages", "responses"], false, (run) => h.pinnedAnswer(() => run.gateway, []), {
		asPiGoesIdle: (run) => {
			run.gateway!.setRebindPending(true);
			// The first refresh falls due at 28.5 minutes; Pi's warmer asks at 29; confirmed at 29.5; a turn at 30.
			setTimeout(() => decisions.push(run.decide()), 29 * 60_000);
			setTimeout(() => run.gateway!.setRebindPending(false), 29.5 * 60_000);
			setTimeout(() => run.run(true), 30 * 60_000);
		},
	});
	const [skipped, warmed, ...rest] = out.traces.filter((r) => r.action !== "pi-stopped");
	assert.deepEqual([skipped?.action, skipped?.stop, skipped?.reason], ["skip", "unable", REFUSED.gatewayUnconfirmed]);
	// The turn's own refresh, read from the cache (this harness's turns after the first carry no gateway report, so what
	// the period does after it is not this test's).
	assert.deepEqual([warmed?.action, warmed?.verdict, warmed?.refresh, rest.length], ["warm", "hit", 1, 0]);
	assert.deepEqual(decisions, [{ action: "stop" }], "nothing paid from Pi's own warmer either");
	assert.equal(out.wire, 1, "the refresh of the turn after, alone");
});

test("keep-warm through a gateway already rebinding or without protocol 3 as Pi goes idle: nothing is sent, Pi's own warming is told to stop for the whole idle period, confirmed again or not, and the status says why", async (t) => {
	const states: [string, (gateway: NonNullable<ReturnType<typeof h.harness>["gateway"]>, on: boolean) => void][] = [
		["rebinding", (gateway, on) => gateway.setRebindPending(on)],
		[
			"without protocol 3",
			(gateway, on) =>
				gateway.setProtocol(on ? { supported: false, reason: "unreachable" } : { supported: true, version: 3 }),
		],
	];
	const formats: (readonly ("messages" | "responses")[])[] = [["messages", "responses"], ["messages"]];
	for (const pins of formats) {
		for (const [state, unconfirmed] of states) {
			for (const confirmedAt of [undefined, 10]) {
				const label = `${pins.includes("responses") ? "pinned" : "unpinned"}, ${state}${confirmedAt ? `, confirmed at ${confirmedAt} minutes` : ""}`;
				const decisions: unknown[] = [];
				const out = await idleHour(t, pins, false, (run) => h.pinnedAnswer(() => run.gateway, []), {
					beforeIdle: (run) => unconfirmed(run.gateway!, true),
					asPiGoesIdle: (run) => {
						for (const minutes of [1, 10, 27, 29, 45])
							setTimeout(() => decisions.push(run.decide()), minutes * 60_000);
						if (confirmedAt) setTimeout(() => unconfirmed(run.gateway!, false), (confirmedAt - 0.5) * 60_000);
					},
				});
				assert.equal(out.wire, 0, `${label}: nothing sent`);
				assert.deepEqual(out.run.gateway!.registeredFetches, [], `${label}: no permit registered`);
				assert.deepEqual(decisions, Array(5).fill({ action: "stop" }), `${label}: Pi's warmer told to stop`);
				assert.deepEqual(
					out.traces.filter((r) => r.action !== "pi-stopped").map((r) => [r.action, r.reason]),
					[["declined", REFUSED.gatewayUnconfirmed]],
					label,
				);
				// The gateway named once: by the rule while it lasts, by the idle period's stop once confirmed again.
				const stop = "warming is stopped for this idle period (Pi's own warming is told to stop)";
				const line = out.status.split("\n").find((l) => l.startsWith("keep warm while you are away: "));
				assert.ok(
					line?.endsWith(
						confirmedAt
							? `${WARM_LIMIT_RULE}; ${stop}: ${REFUSED.gatewayUnconfirmed}`
							: `sends none for this model and stops idle warming (${REFUSED.gatewayUnconfirmed}); ${stop}`,
					),
					`${label}: ${line}`,
				);
			}
		}
	}
});

// While the gateway is not confirmed, /cache-keeper names it for keep-warm and for compacting before expiry, not what
// an unconfirmed gateway leaves unread (a price, a send-time pin); confirmed, the same reading gives those reasons.
test("/cache-keeper through a gateway not confirmed names it for keep-warm and compacting before expiry, where the reading publishes no price", async (t) => {
	const { cost: _, ...unpriced } = MEASURED;
	for (const unconfirmed of [true, false]) {
		const out = await idleHour(t, ["messages"], false, (run) => h.pinnedAnswer(() => run.gateway, []), {
			settings: { compactBeforeExpiry: true },
			reading: h.summary(h.PMX_GPT_REF, unpriced),
			beforeIdle: (run) => run.gateway!.setRebindPending(unconfirmed),
		});
		const line = (name: string) => out.status.split("\n").find((l) => l.startsWith(`${name}: `)) ?? "";
		const warm = line("keep warm while you are away");
		const expiry = line("compact before expiry");
		if (unconfirmed) {
			assert.match(
				warm,
				/sends none for this model and stops idle warming \(the Provimux gateway is rebinding/,
				warm,
			);
			assert.ok(expiry.includes(`: ${REFUSED.gatewayUnconfirmed}; this extension does not compact`), expiry);
			for (const text of [warm, expiry]) assert.doesNotMatch(text, /publishes no price|no send-time pin/, text);
		} else {
			assert.match(warm, /providers\.dev publishes no price for this model/, warm);
			assert.match(expiry, /Provimux has no send-time pin for openai-responses requests/, expiry);
		}
	}
});

// A delayed startup: the gateway never confirmed before the session's first turn, and Pi goes idle still unconfirmed,
// whether the gateway named the account that answered or reported none.
test("keep-warm through a gateway unconfirmed from before the first turn: nothing is sent, and Pi's own warming is told to stop, the answering account named or not", async (t) => {
	t.after(() => mock.timers.reset());
	for (const named of [true, false]) {
		const label = named ? "the account named" : "no account reported";
		h.clock();
		h.fresh({ keepWarmMinutes: 120, compactBeforeExpiry: false, minContextTokens: 100_000 });
		h.useGateway(t, {
			readings: [READING],
			keeperPinFormats: ["messages", "responses"],
			rebindPending: true,
			report: {
				provider: "provimux",
				model: h.PMX_GPT.id,
				upstreams: named ? [{ account: h.PMX_ACCOUNT, entry: h.PMX_GPT_REF, billingMode: "per_use" }] : [],
			},
			routes: {},
		});
		let wire = 0;
		const run = h.harness({
			model: h.PMX_GPT,
			sent: SENT,
			started: true,
			answer: { cacheRead: 600_000, cacheWrite: 0 },
			stream: () => ({
				result: async () => {
					wire++;
					return { stopReason: "stop", content: [{ type: "text", text: "" }], usage: run.usage() };
				},
			}),
		});
		run.emit("agent_settled");
		const decisions = [run.decide()];
		await run.idle(h.HOUR);
		decisions.push(run.decide());
		assert.equal(wire, 0, `${label}: nothing sent`);
		assert.deepEqual(decisions, [{ action: "stop" }, { action: "stop" }], label);
		assert.deepEqual(
			h
				.traces()
				.filter((r) => r.action === "declined")
				.map((r) => [r.action, r.reason]),
			[["declined", REFUSED.gatewayUnconfirmed]],
			label,
		);
	}
});

// Where Pi's own warmer still runs through a gateway that is not confirmed: what this extension leaves to Pi as Pi goes
// idle stays Pi's for that idle period (keep-warm off, model data off, a period left to Pi for a reason of its own),
// while nothing of this extension's is sent.
test("Pi's own warming through a gateway that is not confirmed: told to stop with keep-warm on; left to Pi with keep-warm off, with model data off, or where the idle period was already left to Pi before the gateway went unconfirmed", async (t) => {
	const unconfirmed = (run: ReturnType<typeof h.harness>) => run.gateway!.setRebindPending(true);
	const cases: [string, Parameters<typeof idleHour>[4], "stop" | undefined][] = [
		["keep-warm on, unconfirmed as Pi goes idle", { beforeIdle: unconfirmed }, "stop"],
		["keep-warm off", { settings: { keepWarmMinutes: 0 }, beforeIdle: unconfirmed }, undefined],
		["model data off", { settings: { modelData: false }, beforeIdle: unconfirmed }, undefined],
		[
			"left to Pi as Pi goes idle (no published price), unconfirmed 5 minutes later",
			{
				reading: h.summary(h.PMX_GPT_REF, { ...MEASURED, cost: null }),
				asPiGoesIdle: (run) => setTimeout(() => unconfirmed(run), 5 * 60_000),
			},
			undefined,
		],
	];
	for (const [label, more, told] of cases) {
		const decisions: unknown[] = [];
		const out = await idleHour(t, ["messages", "responses"], false, (run) => h.pinnedAnswer(() => run.gateway, []), {
			...more,
			asPiGoesIdle: (run) => {
				more!.asPiGoesIdle?.(run);
				for (const minutes of [10, 27]) setTimeout(() => decisions.push(run.decide()), minutes * 60_000);
			},
		});
		assert.equal(out.wire, 0, `${label}: nothing of this extension's sent`);
		assert.deepEqual(decisions, Array(2).fill(told === "stop" ? { action: "stop" } : undefined), label);
	}
});
