// Compacting before expiry on the whole path, Pi's compaction stood in for as keep-warm-compaction.test.ts does: the
// timer's trigger, the summary request through the payload hook and the checked fetch, and what the log records.
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { LIFETIME_CHANGED, NO_CACHED_ANSWER, unpinnedGateway } from "../src/compact-policy.ts";
import { REFUSED } from "../src/dispatch.ts";
import { comparison, describeTrace } from "../src/trace-log.ts";
import type { EntryValues, FixtureReading } from "./data-fixture.ts";
import * as h from "./keep-warm-harness.ts";
import { adapterPayload, MODELS } from "./keep-warm-cases.ts";

const MEASURED: EntryValues = {
	window: 1_000_000,
	maxOutput: 128_000,
	short: 1800,
	long: 43_200,
	cost: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 2 },
	source: { short: "measured", long: "measured" },
	rate: { short: 0.83, long: 0.9 },
};

/** An implicit cache: no card of the entry publishes a write price. */
const noWritePrice = (reading: FixtureReading): FixtureReading => {
	const one = structuredClone(reading) as any;
	for (const row of one.price.text)
		if (row.value)
			row.value.cache_write = Object.fromEntries(Object.keys(row.value.cache_write).map((k) => [k, null]));
	return one;
};

const SETTINGS = {
	keepWarmMinutes: 0,
	compactBeforeExpiry: true,
	minContextTokens: 140_000,
};
const SYSTEM_AND_USER = [
	{ role: "system", content: "s" },
	{ role: "user", content: "hi" },
];
const effort = (level: unknown) => ({ type: "configuration_update", reasoning: { effort: level } });
const GPT = { provider: "openai", id: "gpt-6.1-sol", api: "openai-responses" };
const responsesSent = (trailingEffort = false) => ({
	model: GPT.id,
	input: trailingEffort ? [...SYSTEM_AND_USER, effort("high")] : SYSTEM_AND_USER,
	prompt_cache_key: "s1",
});
// The trigger starts the summary 20 s before the measured 30 min (the answer at 1 s), and it leaves at once.
const STARTED = 1_000 + 1_780_000;

interface PathCase {
	model: { provider: string; id: string; api: string; baseUrl?: string };
	reading: FixtureReading;
	/** Other models' readings on disk beside the model's own. */
	others?: FixtureReading[];
	/** The answer's request, as Pi's adapter built it. */
	sent: Record<string, unknown>;
	config?: Record<string, unknown>;
	/** A subscription login. */
	login?: boolean;
	/** Settings changed in the stand-in stream: before the payload hook, or after it and before the fetch. */
	drift?: { at: "payload" | "fetch"; settings: Record<string, unknown> };
	/** `/compact` once the answer settled, rather than the timer's trigger. */
	manual?: boolean;
	tokensBefore?: number;
	/** Override the limit after onPayload. Null simulates serialization without an output field. */
	serializedLimit?: number | null;
	abort?: "before" | "after";
	/** Sets up the Provimux gateway the model is served through (keep-warm-harness.ts's `useGateway`). */
	gateway?: () => void;
	/** What happens once the answer settled, before the idle hour. */
	after?: (run: ReturnType<typeof h.harness>) => Promise<void>;
	/** How the summary request ends, where not with its text. */
	stopReason?: string;
	/**
	 * The summary sent as Pi's Responses adapter sends it through Provimux (to `/v1/responses`, its session id as
	 * `x-client-request-id`, pi-provimux's protocol header), and the gateway's answer to it.
	 */
	wire?: (run: ReturnType<typeof h.harness>) => (request: h.WireRequest) => Response;
}

/** One answer, then the session idles for an hour (or is compacted by hand): what left, and what the log says. */
async function compactPath(c: PathCase) {
	h.clock();
	const config = { ...SETTINGS, ...c.config };
	h.fresh(config);
	h.writeStore(h.dir, h.store([c.reading, ...(c.others ?? [])]));
	c.gateway?.();
	const key = Array.isArray(c.sent.input) ? "input" : "messages";
	const prefix = c.sent[key] as unknown[];
	const trailing = prefix.at(-1) as { type?: string } | undefined;
	const refreshes: number[] = [];
	const summaries: { at: number; options: Record<string, unknown> }[] = [];
	let wire = 0;
	let approved: unknown;
	const tokensBefore = c.tokensBefore ?? 600_000;
	const limitKey =
		key === "input"
			? "max_output_tokens"
			: "max_completion_tokens" in c.sent
				? "max_completion_tokens"
				: "max_tokens";
	let compaction: Promise<unknown> | undefined;
	const controller = new AbortController();
	if (c.abort === "before") controller.abort();
	const run = h.harness({
		model: c.model,
		sent: c.sent,
		cached: tokensBefore,
		answer: { cacheRead: tokensBefore, cacheWrite: 0 },
		stream: (o) => ({
			result: async () => {
				if (o.maxTokens === 1) {
					const payload = await o.onPayload({ ...c.sent, [limitKey]: 1 });
					await h.sendThrough({ fetch: o.fetch as typeof fetch }, payload);
					refreshes.push(Date.now());
					return { stopReason: "stop", content: [], usage: run.usage() };
				}
				if (c.abort === "after") controller.abort();
				o.signal.throwIfAborted();
				if (c.drift?.at === "payload") h.settings({ ...config, ...c.drift.settings });
				// As Pi's adapter builds it: the summary instruction after the prefix, an effort item last.
				const head = trailing?.type === "configuration_update" ? prefix.slice(0, -1) : prefix;
				const messages = [...head, { role: "user", content: "Summarize." }];
				try {
					approved = o.maxTokens;
					const built = await o.onPayload({
						...c.sent,
						[limitKey]: o.maxTokens,
						// The model in use, which may have changed since the first answer.
						model: (run.ctx.model as { id: string }).id,
						[key]: trailing?.type === "configuration_update" ? [...messages, effort(o.reasoning)] : messages,
					});
					const payload =
						c.serializedLimit === undefined
							? built
							: { ...(built as object), [limitKey]: c.serializedLimit ?? undefined };
					if (c.drift?.at === "fetch") h.settings({ ...config, ...c.drift.settings });
					assert.equal(typeof o.fetch, "function", "the summary leaves through the checked fetch");
					const caller = o.fetch as typeof fetch;
					const answer = c.wire?.(run);
					const response = answer
						? await h.sendResponses(caller, payload, String(o.sessionId), (request) => {
								wire++;
								return answer(request);
							})
						: await h.viaCaller(caller, async () => {
								wire++;
								return new Response("{}");
							})("https://fixture.invalid/v1", { method: "POST", body: JSON.stringify(payload) });
					// As Pi's adapter ends a request the gateway refused: an error, nothing used.
					if (!response.ok) throw new Error(`${response.status} ${await response.text()}`);
				} catch (error) {
					return {
						stopReason: "error",
						errorMessage: (error as Error).message,
						content: [],
						usage: run.usage({ input: 0, output: 0, cacheRead: 0 }),
					};
				}
				summaries.push({ at: Date.now(), options: o });
				const stopReason = c.stopReason ?? "stop";
				return { stopReason, content: [{ type: "text", text: "The summary." }], usage: run.usage() };
			},
		}),
	});
	if (c.login)
		Object.assign(run.ctx.modelRegistry, {
			isUsingOAuth: () => true,
			getProvider: () => ({ auth: { oauth: { isSubscription: true } } }),
		});
	const compact = () =>
		run.emit("session_before_compact", {
			reason: "manual",
			branchEntries: [...run.branch],
			signal: controller.signal,
			preparation: {
				tokensBefore,
				firstKeptEntryId: "u",
				messagesToSummarize: [],
				turnPrefixMessages: [],
				isSplitTurn: false,
				fileOps: { read: new Set(), written: new Set(), edited: new Set() },
				settings: { reserveTokens: 16_384, keepRecentTokens: 20_000 },
			},
		}) as Promise<unknown>;
	run.ctx.compact = () => {
		compaction = compact();
	};
	run.emit("agent_settled");
	await c.after?.(run);
	if (c.manual) compaction = compact();
	else await run.idle(h.HOUR);
	const result = await compaction;
	const status = await run.command("cache-keeper");
	const traces = h.allTraces();
	const started = traces.find((r) => r.event === "expiry" && r.action === "compact");
	const record = traces.find((r) => r.event === "compact");
	mock.timers.reset();
	return {
		run,
		result,
		approved,
		started: started && Date.parse(started.at),
		record,
		refreshes,
		summaries,
		wire,
		traces,
		status,
	};
}

test("on OpenAI Responses: the summary leaves 20 s before the measured 30 min, its effort capped only after the prefix and only before expiry", async () => {
	for (const trailingEffort of [false, true]) {
		const label = trailingEffort ? "the effort after the prefix" : "the effort in the prefix";
		const out = await compactPath({
			model: GPT,
			reading: h.summary(`openai/${GPT.id}`, MEASURED),
			sent: responsesSent(trailingEffort),
		});
		assert.equal(out.started, STARTED, `${label}: started 20 s before the measured 30 min`);
		assert.deepEqual(
			out.summaries.map((s) => s.at),
			[STARTED],
			`${label}: it left at once, while the cache was warm`,
		);
		assert.equal(out.wire, 1, `${label}: through the checked fetch`);
		assert.equal(out.summaries[0]!.options.toolChoice, "none", `${label}: tools off keeps the Responses prefix`);
		assert.equal(
			out.summaries[0]!.options.reasoning,
			trailingEffort ? "low" : "high",
			`${label}: the summary's effort`,
		);
		assert.equal(out.record.outcome, "cached", label);
		assert.equal(out.record.request.thinking, trailingEffort ? "low" : "high", `${label}: the effort logged`);
	}
	// A /compact keeps the session's effort, the effort item after the prefix or not: the cap is the trigger's.
	const manual = await compactPath({
		model: GPT,
		reading: h.summary(`openai/${GPT.id}`, MEASURED),
		sent: responsesSent(true),
		manual: true,
	});
	assert.equal(manual.record.trigger, "manual");
	assert.equal(manual.record.outcome, "cached");
	assert.equal(manual.summaries[0]!.options.reasoning, "high", "/compact: the session's effort");
});

test("the rule is read again up to the moment the summary leaves: compactBeforeExpiry turned off before the payload hook, or after it and before the fetch, sends nothing", async () => {
	for (const at of ["payload", "fetch"] as const) {
		const out = await compactPath({
			model: GPT,
			reading: h.summary(`openai/${GPT.id}`, MEASURED),
			sent: responsesSent(),
			drift: { at, settings: { compactBeforeExpiry: false } },
		});
		assert.equal(out.started, STARTED, `${at}: the trigger started it`);
		assert.deepEqual(out.summaries, [], `${at}: no summary`);
		assert.equal(out.wire, 0, `${at}: not one byte on the wire`);
		assert.deepEqual(out.result, { cancel: true }, at);
		assert.deepEqual(
			[out.record.outcome, out.record.reason],
			[
				"cancelled",
				"compactBeforeExpiry is off, read again before the summary request left: compacting is left to Pi",
			],
			at,
		);
	}
});

test("implicit writes per use and on a plan: a successful refresh moves the summary to the new expiry", async () => {
	const perUse = {
		model: { provider: "openai", id: "chat-latest", api: "openai-completions" },
		reading: noWritePrice(h.summary("openai/chat-latest", MEASURED)),
		billing: "per_use",
	};
	const META = { provider: "meta", id: "muse-ember-1.0", api: "openai-completions" };
	const plan = {
		model: META,
		reading: noWritePrice(
			h.summary("meta/muse-ember-1.0", {
				...MEASURED,
				access: "subscription",
				billingRules: [{ when: {}, value: "included" }],
				pi: [{ provider: "meta", sign_in: "login", model: META.id }],
			}),
		),
		billing: "included",
		login: true,
	};
	for (const route of [perUse, plan]) {
		for (const keepWarmMinutes of [0, 35]) {
			const label = `${route.billing}, keep-warm ${keepWarmMinutes}`;
			const out = await compactPath({
				...route,
				// An output limit, so the idle period quotes a refresh of this request.
				sent: { model: route.model.id, messages: SYSTEM_AND_USER, max_completion_tokens: 64_000, stream: true },
				config: { keepWarmMinutes },
			});
			const expectedStart = keepWarmMinutes ? STARTED + 1_710_000 : STARTED;
			assert.deepEqual(out.refreshes, keepWarmMinutes ? [1_711_000] : [], label);
			assert.equal(out.started, expectedStart, label);
			assert.deepEqual(
				out.summaries.map((s) => s.at),
				[expectedStart],
				label,
			);
			assert.equal(out.wire, 1, label);
			assert.equal(out.record.outcome, "cached", label);
			// The receipt: money only where the route bills per use.
			assert.equal(out.record.billing, route.billing, label);
			const versus = comparison(out.record)?.text ?? "";
			if (route.billing === "per_use") assert.match(versus, /\$/, label);
			else
				assert.match(
					versus,
					/^vs Pi's compaction: .* tokens not from cache .*; on a plan, quota rather than money$/,
					label,
				);
		}
	}
});

test("a lifetime that grows after the answer (30 min to 12 h on disk) leaves the cache it wrote to Pi: the status says so, and nothing is sent", async () => {
	const out = await compactPath({
		model: GPT,
		reading: h.summary(`openai/${GPT.id}`, MEASURED),
		sent: responsesSent(),
		manual: true,
	});
	assert.equal(out.record.outcome, "cached", "the control: a /compact right after the answer");
	h.clock();
	h.fresh(SETTINGS);
	h.writeStore(h.dir, h.store([h.summary(`openai/${GPT.id}`, MEASURED)]));
	const run = h.harness({ model: GPT, sent: responsesSent(), answer: { cacheRead: 600_000, cacheWrite: 0 } });
	let compacted = 0;
	run.ctx.compact = () => {
		compacted++;
	};
	run.emit("agent_settled");
	h.writeStore(h.dir, h.store([h.summary(`openai/${GPT.id}`, { ...MEASURED, short: 43_200 })]));
	const status = await run.command("cache-keeper");
	assert.match(status, new RegExp(`compact before expiry: [^\\n]*${LIFETIME_CHANGED}`));
	await run.idle(h.HOUR);
	assert.equal(compacted, 0, "no summary in the hour the cache was written for");
	mock.timers.reset();
});

// Through Provimux (keep-warm-harness.ts's GPT gateway), on the measured 30 min.
const PMX = h.PMX_GPT;
const PMX_READING = h.summary(h.PMX_GPT_REF, MEASURED);
const pmxGateway =
	(
		t: { after: (fn: () => void) => void },
		pins?: readonly ("messages" | "responses")[],
		pool = false,
		billingMode: string | null = "per_use",
	) =>
	() =>
		h.responsesGateway(t, PMX_READING, pins, pool, billingMode);
const answered =
	(sent: h.WireRequest[], receipt?: { account?: string; entry?: string; billingMode?: string | null }) =>
	(run: ReturnType<typeof h.harness>) =>
		h.pinnedAnswer(() => run.gateway, sent, receipt);
const refusedPin = (sent: h.WireRequest[]) => () => h.pinRefused(sent);

test("through a Provimux gateway that does not pin OpenAI Responses at send (it pins no format, or lists Claude Messages alone): never compacted before expiry, while /compact still sends its cached summary unpinned", async (t) => {
	for (const pins of [[] as const, ["messages"] as const]) {
		const gateway = pmxGateway(t, pins);
		{
			const label = pins.length > 0 ? "lists Claude Messages" : "pins no format";
			const out = await compactPath({
				model: PMX,
				reading: PMX_READING,
				sent: responsesSent(),
				gateway,
			});
			assert.equal(out.started, undefined, `${label}: no compaction started`);
			assert.deepEqual(out.summaries, [], `${label}: no summary`);
			assert.equal(out.wire, 0, `${label}: nothing on the wire in the hour`);
			assert.ok(
				out.status.includes(
					`compact before expiry: on, but not on provimux/${GPT.id}: ${unpinnedGateway("openai-responses")}`,
				),
				`${label}: ${out.status}`,
			);
		}
		const manual = await compactPath({
			model: PMX,
			reading: PMX_READING,
			sent: responsesSent(),
			manual: true,
			gateway,
		});
		assert.equal(manual.record.trigger, "manual");
		assert.equal(manual.record.outcome, "cached", "/compact: the cached summary");
		assert.equal(manual.wire, 1, "/compact: through the checked fetch");
		assert.deepEqual(
			manual.run.gateway!.registeredFetches.map((r) => r.mode),
			["unpinned_responses"],
			"/compact: unpinned",
		);
	}
});

test("through a Provimux gateway that pins OpenAI Responses at send: the summary leaves pinned 20 s before the measured 30 min, on one account and on a pool, and settles on the account's receipt", async (t) => {
	for (const pool of [false, true]) {
		const label = pool ? "a pool of two" : "one account";
		const sent: h.WireRequest[] = [];
		const out = await compactPath({
			model: PMX,
			reading: PMX_READING,
			sent: { ...responsesSent(), prompt_cache_options: { ttl: "30m" } },
			gateway: pmxGateway(t, ["messages", "responses"], pool),
			wire: answered(sent),
		});
		assert.equal(out.started, STARTED, `${label}: started 20 s before the measured 30 min`);
		assert.deepEqual(
			out.summaries.map((s) => s.at),
			[STARTED],
			`${label}: it left at once`,
		);
		assert.equal(out.wire, 1, `${label}: one request, never sent again`);
		const [request] = sent;
		assert.equal(request!.url, h.KEEPER_RESPONSES_URL, `${label}: to the gateway's keeper Responses route`);
		assert.equal(request!.headers.get("x-provimux-protocol"), "3", label);
		assert.equal(request!.headers.get("x-client-request-id"), out.summaries[0]!.options.sessionId, label);
		assert.equal(
			request!.headers.get("x-provimux-keeper-pin"),
			`${h.PMX_ACCOUNT}; entry="${h.PMX_GPT_REF}"; cache="30m"`,
			`${label}: pinned to the account that answered, its entry and the request's own lifetime`,
		);
		assert.deepEqual(request!.body.prompt_cache_options, { ttl: "30m" }, label);
		const registered = out.run.gateway!.registeredFetches;
		assert.deepEqual(
			registered.map((r) => [r.mode, r.active]),
			[["guarded_responses", false]],
			`${label}: one pinned permit, released`,
		);
		assert.equal(out.record.outcome, "cached", label);
		assert.equal(out.run.state.compacts, 0, `${label}: Pi was not asked to compact again`);
		assert.ok(!out.status.includes(unpinnedGateway("openai-responses")), `${label}: ${out.status}`);
	}
});

test("on the receipt Provimux sends for Responses (billing mode null on the forecast and on both receipts): the timed summary and /compact each leave once, pinned, and settle cached, billed as quoted", async (t) => {
	for (const manual of [false, true]) {
		const label = manual ? "/compact" : "timed";
		const sent: h.WireRequest[] = [];
		const out = await compactPath({
			model: PMX,
			reading: PMX_READING,
			sent: { ...responsesSent(), prompt_cache_options: { ttl: "30m" } },
			gateway: pmxGateway(t, ["messages", "responses"], false, null),
			wire: answered(sent, { billingMode: null }),
			...(manual ? { manual: true } : {}),
		});
		if (!manual) assert.equal(out.started, STARTED, `${label}: started 20 s before the measured 30 min`);
		assert.equal(out.wire, 1, `${label}: one request`);
		assert.equal(
			sent[0]!.headers.get("x-provimux-keeper-pin"),
			`${h.PMX_ACCOUNT}; entry="${h.PMX_GPT_REF}"; cache="30m"`,
			`${label}: pinned`,
		);
		assert.deepEqual(
			out.run.gateway!.registeredFetches.map((r) => r.mode),
			["guarded_responses"],
			label,
		);
		assert.deepEqual(
			[out.record.trigger, out.record.outcome, out.record.billing],
			[manual ? "manual" : "expiry", "cached", "per_use"],
			`${label}: the receipt's null is the quote's null, billed as the reading states`,
		);
		assert.equal(out.run.state.compacts, 0, `${label}: Pi was not asked to compact`);
	}
});

test("a pinned Responses summary carries the request's literal lifetime: 12h and none alike, never held to a Claude lifetime", async (t) => {
	for (const ttl of ["12h", undefined]) {
		const label = ttl ? `prompt_cache_options.ttl ${ttl}` : "no prompt_cache_options";
		const sent: h.WireRequest[] = [];
		const out = await compactPath({
			model: PMX,
			reading: PMX_READING,
			sent: ttl ? { ...responsesSent(), prompt_cache_options: { ttl } } : responsesSent(),
			gateway: pmxGateway(t, ["messages", "responses"]),
			wire: answered(sent),
			manual: true,
		});
		assert.equal(out.record.outcome, "cached", `${label}: ${JSON.stringify(out.record)}`);
		assert.equal(out.wire, 1, label);
		assert.equal(
			sent[0]!.headers.get("x-provimux-keeper-pin"),
			ttl
				? `${h.PMX_ACCOUNT}; entry="${h.PMX_GPT_REF}"; cache="${ttl}"`
				: `${h.PMX_ACCOUNT}; entry="${h.PMX_GPT_REF}"`,
			`${label}: cache is the body's ttl, omitted where it carries none`,
		);
	}
});

test("a pinned Responses summary before expiry is refused before it leaves where the gateway lists another billing for the answering account since Pi went idle", async (t) => {
	const sent: h.WireRequest[] = [];
	const out = await compactPath({
		model: PMX,
		reading: PMX_READING,
		sent: { ...responsesSent(), prompt_cache_options: { ttl: "30m" } },
		gateway: pmxGateway(t, ["messages", "responses"]),
		wire: answered(sent),
		after: async (run) => h.listGptBilling(run.gateway!, "included"),
	});
	assert.equal(out.wire, 0, "nothing sent");
	assert.deepEqual(out.summaries, [], "no summary");
	assert.deepEqual(out.run.gateway!.registeredFetches, [], "no permit registered");
	assert.match(
		out.status,
		new RegExp(
			`compact before expiry: [^\\n]*the billing changed since the answer this rests on: the gateway now lists account ${h.PMX_ACCOUNT}`,
		),
	);
});

test("a pinned Responses summary the gateway refuses (412) costs nothing and is sent once: the idle compaction is cancelled, /compact falls back to Pi", async (t) => {
	const sent: h.WireRequest[] = [];
	const idle = await compactPath({
		model: PMX,
		reading: PMX_READING,
		sent: { ...responsesSent(), prompt_cache_options: { ttl: "30m" } },
		gateway: pmxGateway(t, ["messages", "responses"], true),
		wire: refusedPin(sent),
	});
	assert.equal(idle.started, STARTED);
	assert.equal(idle.wire, 1, "one request, no retry");
	assert.equal(sent[0]!.url, h.KEEPER_RESPONSES_URL);
	assert.deepEqual(idle.result, { cancel: true }, "the idle compaction is cancelled");
	assert.equal(idle.record.outcome, "cancelled", JSON.stringify(idle.record));
	assert.equal(idle.record.reason, "The requested account cannot serve this conversation.");
	const ruleLine = idle.status.split("\n").find((line) => line.startsWith("compact before expiry: "));
	assert.doesNotMatch(ruleLine!, /cannot serve this conversation/, "a refusal before any send halts nothing");
	assert.equal(idle.run.state.compacts, 0, "and is not handed to Pi");

	const manualSent: h.WireRequest[] = [];
	const manual = await compactPath({
		model: PMX,
		reading: PMX_READING,
		sent: responsesSent(),
		gateway: pmxGateway(t, ["messages", "responses"]),
		wire: refusedPin(manualSent),
		manual: true,
	});
	assert.equal(manual.wire, 1, "/compact: one request, no retry");
	assert.equal(manual.result, undefined, "/compact: Pi compacts as it would have");
	assert.equal(manual.record.trigger, "manual");
	assert.equal(
		manual.record.reason,
		"The requested account cannot serve this conversation.",
		JSON.stringify(manual.record),
	);
});

test("a pinned Responses summary whose receipt names another account, entry or billing mode is not taken: Pi compacts, and paid sends halt", async (t) => {
	for (const receipt of [{ account: h.PMX_OTHER }, { entry: "openai/gpt-6.1-luna" }, { billingMode: "included" }]) {
		const label = JSON.stringify(receipt);
		const sent: h.WireRequest[] = [];
		const out = await compactPath({
			model: PMX,
			reading: PMX_READING,
			sent: responsesSent(),
			gateway: pmxGateway(t, ["messages", "responses"], true),
			wire: answered(sent, receipt),
			manual: true,
		});
		assert.equal(out.wire, 1, label);
		assert.equal(out.result, undefined, `${label}: left to Pi`);
		assert.equal(out.record.outcome, "fallback", `${label}: ${JSON.stringify(out.record)}`);
		assert.match(out.status, /guarded keeper receipt [^\n]* did not match/, `${label}: paid sends halt`);
	}
});

test("a request that fails before using the cache leaves the answer's cache as it was: a lifetime that grows after it still leaves compacting to Pi", async () => {
	for (const failure of ["error", "aborted"] as const) {
		const out = await compactPath({
			model: GPT,
			reading: h.summary(`openai/${GPT.id}`, MEASURED),
			sent: responsesSent(),
			after: async (run) => {
				await run.idle(60_000);
				// The next request fails, or is aborted, before its answer uses the cache: it is the latest request now.
				run.run("error");
				if (failure === "aborted") (run.branch.at(-1)!.message as { stopReason: string }).stopReason = "aborted";
				h.writeStore(h.dir, h.store([h.summary(`openai/${GPT.id}`, { ...MEASURED, short: 43_200 })]));
				assert.match(
					await run.command("cache-keeper"),
					new RegExp(`compact before expiry: [^\\n]*${LIFETIME_CHANGED}`),
				);
				// Past the edge of the 12 hours too: the cache A wrote lasted 30 min.
				await run.idle(12 * h.HOUR);
			},
		});
		assert.equal(out.started, undefined, `${failure}: no compaction started`);
		assert.deepEqual(out.summaries, [], `${failure}: no summary`);
		assert.equal(out.wire, 0, `${failure}: nothing on the wire`);
	}
});

test("a model switch leaves no lifetime behind: the new model's answer is held to its own, and compacts at its own edge", async () => {
	const MINI = { provider: "openai", id: "gpt-6.1-mini", api: "openai-responses" };
	const miniHour = (short: number) => h.summary(`openai/${MINI.id}`, { ...MEASURED, short });
	// The new model answers 60 s after the first; its measured hour is its own.
	const ANSWERED = 1_000 + 60_000;
	const out = await compactPath({
		model: GPT,
		reading: h.summary(`openai/${GPT.id}`, MEASURED),
		others: [miniHour(3600)],
		sent: responsesSent(),
		after: async (run) => {
			await run.idle(60_000);
			run.ctx.model = { ...run.ctx.model, ...MINI } as never;
			run.emit("model_select");
			const user = { role: "user", content: [{ type: "text", text: "on mini" }], timestamp: Date.now() };
			const answer = {
				role: "assistant",
				content: [{ type: "text", text: "ok" }],
				timestamp: Date.now(),
				stopReason: "stop",
				provider: MINI.provider,
				model: MINI.id,
				usage: { input: 2, output: 5, cacheRead: 600_000, cacheWrite: 0 },
			};
			run.emit("agent_start");
			run.emit("context_with_system", { messages: [user] });
			run.emit("before_provider_request", { payload: { ...responsesSent(), model: MINI.id } });
			run.branch.push(
				{ type: "message", id: "um", parentId: "a", timestamp: new Date().toISOString(), message: user } as never,
				{
					type: "message",
					id: "am",
					parentId: "um",
					timestamp: new Date().toISOString(),
					message: answer,
				} as never,
			);
			run.emit("message_end", { message: answer });
			run.emit("agent_settled");
			// The first model's lifetime grows on disk: not the cache the new model wrote.
			h.writeStore(h.dir, h.store([h.summary(`openai/${GPT.id}`, { ...MEASURED, short: 43_200 }), miniHour(3600)]));
		},
	});
	assert.equal(out.started, ANSWERED + 3_580_000, "20 s before the new model's hour");
	assert.deepEqual(
		out.summaries.map((s) => s.at),
		[ANSWERED + 3_580_000],
	);
	assert.equal(out.wire, 1);
	assert.equal(out.record.outcome, "cached");
});

test("after a model round trip or /tree, a request that fails before using the cache arms nothing: compacting waits for an answer that used it", async () => {
	for (const change of ["model round trip", "/tree"] as const) {
		const out = await compactPath({
			model: GPT,
			reading: h.summary(`openai/${GPT.id}`, MEASURED),
			sent: responsesSent(),
			after: async (run) => {
				await run.idle(60_000);
				if (change === "/tree") run.emit("session_tree");
				else {
					const first = run.ctx.model;
					run.ctx.model = { ...first, id: "gpt-6.1-mini" } as never;
					run.emit("model_select");
					run.ctx.model = first;
					run.emit("model_select");
				}
				run.run("error");
				h.writeStore(h.dir, h.store([h.summary(`openai/${GPT.id}`, { ...MEASURED, short: 43_200 })]));
				assert.match(
					await run.command("cache-keeper"),
					new RegExp(`compact before expiry: [^\\n]*waiting on openai/${GPT.id}: ${NO_CACHED_ANSWER}`),
					change,
				);
				await run.idle(13 * h.HOUR);
			},
		});
		assert.equal(out.started, undefined, `${change}: no compaction started in 13 h`);
		assert.deepEqual(out.summaries, [], `${change}: no summary`);
		assert.equal(out.wire, 0, `${change}: nothing on the wire`);
	}
});

test("a retention flipped after the answer, then a request that fails before using the cache: the 30-min cache is not timed on the 12 h", async () => {
	const out = await compactPath({
		model: GPT,
		reading: h.summary(`openai/${GPT.id}`, MEASURED),
		sent: responsesSent(),
		after: async (run) => {
			await run.idle(10_000);
			// The next request asks for the long retention (12 h, as a flip to "long" sends it) and fails before its answer
			// uses the cache.
			const user = { role: "user", content: [{ type: "text", text: "more" }], timestamp: Date.now() };
			const failed = {
				role: "assistant",
				content: [],
				timestamp: Date.now(),
				stopReason: "error",
				provider: GPT.provider,
				model: GPT.id,
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			};
			run.emit("agent_start");
			run.emit("context_with_system", { messages: [user] });
			run.emit("before_provider_request", {
				payload: { ...responsesSent(), prompt_cache_options: { mode: "implicit", ttl: "12h" } },
			});
			run.branch.push(
				{ type: "message", id: "uf", parentId: "a", timestamp: new Date().toISOString(), message: user } as never,
				{
					type: "message",
					id: "af",
					parentId: "uf",
					timestamp: new Date().toISOString(),
					message: failed,
				} as never,
			);
			run.emit("message_end", { message: failed });
			run.emit("agent_settled", { aborted: true });
			assert.match(
				await run.command("cache-keeper"),
				new RegExp(`compact before expiry: [^\\n]*waiting on openai/${GPT.id}: ${LIFETIME_CHANGED}`),
			);
			await run.idle(13 * h.HOUR);
		},
	});
	assert.equal(out.started, undefined, "no compaction started in 13 h");
	assert.deepEqual(out.summaries, [], "no summary");
	assert.equal(out.wire, 0, "nothing on the wire");
});

const META = { provider: "meta", id: "muse-ember-1.0", api: "openai-completions" };
/** Meta's implicit cache per use, and on a plan: the summary's write is quoted at the input price. */
const metaRoutes = [
	{ billing: "per_use", reading: noWritePrice(h.summary(`meta/${META.id}`, MEASURED)) },
	{
		billing: "included",
		login: true,
		reading: noWritePrice(
			h.summary(`meta/${META.id}`, {
				...MEASURED,
				access: "subscription",
				billingRules: [{ when: {}, value: "included" }],
				pi: [{ provider: "meta", sign_in: "login", model: META.id }],
			}),
		),
	},
];
const completionsSent = (model: string) => ({
	model,
	messages: SYSTEM_AND_USER,
	max_completion_tokens: 64_000,
	stream: true,
});

test("a /compact whose summary hit the output limit: its line claims money only where the route bills per use", async () => {
	for (const { billing, login, reading } of metaRoutes) {
		const out = await compactPath({
			model: META,
			reading,
			login,
			sent: completionsSent(META.id),
			manual: true,
			stopReason: "length",
		});
		assert.equal(out.wire, 1, `${billing}: the summary request left`);
		assert.deepEqual(
			[out.record.outcome, out.record.reason, out.record.billing],
			["fallback", "the summary hit the output limit", billing],
			billing,
		);
		const line = describeTrace(out.record).replace(/^\S+ /, "");
		const spent = billing === "per_use" ? "\\$[0-9.]+" : "on a plan, quota rather than money";
		assert.match(
			line,
			new RegExp(
				`^/compact: Pi's compaction, the summary hit the output limit \\(the summary request used [^)]*, ${spent}\\)$`,
			),
			billing,
		);
		if (billing === "included") assert.doesNotMatch(line, /\$/, "no money on a plan");
	}
});

test("an explicit cache priced by lifetime on a format with no lifetime control, per use and on a token plan: /cache-keeper names Pi's compaction for the price, as /compact then falls back", async () => {
	const QWEN = { provider: "alibaba", id: "qwen3.7-max", api: "openai-completions" };
	const ref = `alibaba/${QWEN.id}`;
	const byLifetime = {
		...MEASURED,
		retention: null,
		textRates: [{ when: {}, value: { input: 2, output: 8, cache_read: 0.2, cache_write: { "5m": 2.5, "1h": 4 } } }],
	};
	const routes = [
		{ billing: "per_use", reading: h.summary(ref, byLifetime) },
		{
			billing: "included",
			login: true,
			reading: h.summary(ref, {
				...byLifetime,
				access: "subscription",
				billingRules: [{ when: {}, value: "included" }],
				pi: [{ provider: "alibaba", sign_in: "login", model: QWEN.id }],
			}),
		},
	];
	for (const { billing, login, reading } of routes) {
		let before = "";
		const out = await compactPath({
			model: QWEN,
			reading,
			login,
			sent: completionsSent(QWEN.id),
			manual: true,
			after: async (run) => {
				before = await run.command("cache-keeper");
			},
		});
		const next = (status: string) => status.split("\n").find((line) => line.startsWith("next compaction:"));
		assert.equal(next(before), `next compaction: Pi's own compaction, because ${REFUSED.price}`, billing);
		assert.deepEqual([out.record.outcome, out.record.reason], ["fallback", REFUSED.price], `${billing}: /compact`);
		assert.deepEqual(out.summaries, [], `${billing}: no summary`);
		assert.equal(out.wire, 0, `${billing}: nothing on the wire`);
	}
	// The control: Meta's implicit cache is quoted, and the line still reads the cache.
	for (const { billing, login, reading } of metaRoutes) {
		let before = "";
		const out = await compactPath({
			model: META,
			reading,
			login,
			sent: completionsSent(META.id),
			manual: true,
			after: async (run) => {
				before = await run.command("cache-keeper");
			},
		});
		assert.match(before, /\nnext compaction: from the cache, as far as can be told now;/, billing);
		assert.equal(out.record.outcome, "cached", billing);
	}
});

test("manual and expiry summaries enforce Pi's final limit after context clamping", async () => {
	for (const [id, size, window, budget, expected] of [
		["minimax/minimax-m2.5", 45_490, 65_536, 16_046, 15_943],
		["minimax/minimax-m2.5", 50_000, 131_072, 32_768, 11_433],
		["minimax/minimax-m2.5", 65_536, 131_072, 32_768, 1],
		["minimax/minimax-m2.5", 45_433, 65_536, 16_103, 16_000],
		["minimax/minimax-m2.5", 45_387, 65_536, 16_149, 16_046],
	] as const) {
		const model = MODELS.openrouter[id];
		const clamped = await adapterPayload(model, { maxTokens: budget }, [
			{ role: "user", content: "Explain the data", timestamp: 1 },
			{
				role: "assistant",
				content: [{ type: "text", text: "Overview." }],
				stopReason: "stop",
				timestamp: 2,
				api: model.api,
				provider: model.provider,
				model: id,
				usage: { cacheRead: size - 5, input: 5, cacheWrite: 0, output: 4, totalTokens: size + 4, cost: {} },
			},
			{ role: "user", content: [{ type: "text", text: "Summarize." }], timestamp: 3 },
		]);
		const limit = clamped.max_tokens ?? clamped.max_completion_tokens;
		assert.equal(limit, expected, id);
		for (const manual of [true, false]) {
			const out = await compactPath({
				model,
				manual,
				tokensBefore: size,
				config: { minContextTokens: 40_000 },
				reading: h.summary(`openrouter/${id}`, {
					...MEASURED,
					window,
					maxOutput: 32_768,
					apis: ["chat-completions"],
				}),
				sent: { model: id, messages: SYSTEM_AND_USER, max_tokens: 8192 },
				serializedLimit: limit,
			});
			assert.equal(out.approved, budget, JSON.stringify(out.record));
			assert.equal(out.record.trigger, manual ? "manual" : "expiry");
			assert.equal(out.wire, expected >= 16_000 ? 1 : 0);
			if (expected >= 16_000) assert.equal(out.record.outcome, "cached");
			else {
				assert.match(out.record.reason, /output limit/);
				assert.equal(out.record.response, undefined);
				assert.deepEqual(out.result, manual ? undefined : { cancel: true });
			}
		}
	}
});

test("a missing OpenAI login limit or invalid pinned limit leaves both manual and expiry summaries unsent", async (t) => {
	for (const manual of [true, false]) {
		for (const limit of [null, 15_999, 128_001, 16_000.5]) {
			const pinned = limit !== null;
			const out = await compactPath({
				manual,
				serializedLimit: limit,
				model: pinned ? PMX : { ...GPT, baseUrl: "https://api.openai.com/v1" },
				reading: pinned ? PMX_READING : h.summary(`openai/${GPT.id}`, MEASURED),
				login: !pinned,
				sent: responsesSent(),
				...(pinned ? { gateway: pmxGateway(t, ["responses"]), wire: answered([]) } : {}),
			});
			assert.equal(out.approved, 128_000, JSON.stringify(out.record));
			assert.equal(out.wire, 0);
			assert.deepEqual(out.summaries, []);
			assert.match(out.record.reason, /output limit/);
			assert.equal(out.record.response, undefined);
			assert.deepEqual(out.result, manual ? undefined : { cancel: true });
			if (pinned)
				assert.deepEqual(
					out.run.gateway!.registeredFetches.map((r) => [r.mode, r.active]),
					[["guarded_responses", false]],
				);
		}
	}
});

test("an aborted summary or a redirect releases its one Responses registration exactly once", async (t) => {
	for (const mode of ["before", "after", "redirect"] as const) {
		let releases = 0;
		const out = await compactPath({
			model: PMX,
			reading: PMX_READING,
			sent: responsesSent(),
			manual: true,
			gateway: pmxGateway(t, ["responses"]),
			after: async (run) => {
				const bridge = run.gateway!.bridge;
				const register = bridge.registerKeeperFetch;
				bridge.registerKeeperFetch = (...args) => {
					const unregister = register(...args);
					return () => {
						releases++;
						unregister();
					};
				};
			},
			abort: mode === "redirect" ? undefined : mode,
			wire: () => () => new Response(null, { status: 307 }),
		});
		assert.equal(out.wire, mode === "redirect" ? 1 : 0, mode);
		assert.equal(out.run.gateway!.registeredFetches.length, 1, mode);
		assert.equal(releases, 1, mode);
		assert.equal(out.run.gateway!.registeredFetches[0]?.active, false);
		assert.equal(out.result, undefined);
		if (mode === "redirect") assert.match(out.record.reason, /redirect/);
	}
});

test("Azure cached summaries require a binding and stop at fetch when the region changes or disappears", async (t) => {
	const old = process.env;
	process.env = {
		...old,
		AZURE_OPENAI_BASE_URL: "https://fixture.invalid/openai/v1",
		AZURE_OPENAI_DEPLOYMENT_NAME_MAP: "",
	};
	t.after(() => {
		process.env = old;
		mock.timers.reset();
	});
	const model = { ...GPT, provider: "azure", api: "azure-openai-responses" };
	const key = `https://fixture.invalid/${model.id}`;
	const setup = {
		model,
		reading: h.summary(`azure/${model.id}`, { ...MEASURED, apis: ["responses"] }),
		sent: responsesSent(),
		manual: true,
	};
	const unbound = await compactPath(setup);
	assert.equal(unbound.wire, 0);
	assert.equal(unbound.record.reason, REFUSED.azureUnbound);
	const config = { azureRegions: { [key]: "global" } };
	assert.equal((await compactPath({ ...setup, config })).wire, 1);
	for (const azureRegions of [{ [key]: "eu" }, {}, { [key]: "global", [key.replace("fixture", "Fixture")]: "us" }]) {
		const changed = await compactPath({ ...setup, config, drift: { at: "fetch", settings: { azureRegions } } });
		assert.ok(changed.approved);
		assert.equal(changed.wire, 0);
		assert.equal(changed.record.reason, REFUSED.regionChanged);
	}
});
