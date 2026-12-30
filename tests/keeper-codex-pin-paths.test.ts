// pi-provimux's own stream (`provimux-codex-responses`) through the whole extension, keep-warm-harness.ts's gateway
// serving it: keep-warm, cached compaction (/compact) and compact before expiry each leave pinned, through pi-provimux's
// stream and the extension's fetch (pi-provimux sends a pinned permit's request over HTTP), from Codex's own path to the gateway's keeper route, on
// a codex/oauth account the gateway pins Responses on and whose plan includes them (nothing spent). Everywhere the send
// could not leave pinned (an account the gateway does not pin, a gateway that pins no Responses, a handler pi-provimux
// does not vouch for) the stream is never called, and the refusal is said by name. Offline: a stand-in for pi-provimux's stream, the fake bridge, no gateway.
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import type { KeeperPinFormat } from "../src/bridge-contract.ts";
import { unpinnedGateway } from "../src/compact-policy.ts";
import { REFUSED } from "../src/dispatch.ts";
import { EXPIRY_MISSED } from "../src/expiry-miss.ts";
import { PERMIT_NOT_TAKEN, PROVIMUX_STREAM_API } from "../src/keeper-pin.ts";
import { type EntryValues, OPENAI_RETENTION } from "./data-fixture.ts";
import * as h from "./keep-warm-harness.ts";

const MEASURED: EntryValues = {
	window: 1_000_000,
	maxOutput: 128_000,
	short: 1800,
	retention: null,
	cost: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 2 },
	source: { short: "measured" },
	piRef: null,
};
const CODEX = "a.cccccccccccccccccccc";
const DEVIN = "a.dddddddddddddddddddd";
const GEMINI = "s.gggggggggggggggggggg";
const CODEX_URL = `${h.GATEWAY_ORIGIN}/backend-api/codex/responses`;

/** One account the gateway serves the model through, as its model list gives it. */
interface Account {
	marker: string;
	provider: string;
	kind: "oauth" | "apikey";
	entry: string;
	billing: "included" | "per_use";
	/** Its keeper-pin list. */
	keeperPin: readonly KeeperPinFormat[];
}
const codexOauth = (keeperPin: readonly KeeperPinFormat[]): Account => ({
	marker: CODEX,
	provider: "codex",
	kind: "oauth",
	entry: "openai-codex/gpt-6.2-sol",
	billing: "included",
	keeperPin,
});
const DEVIN_OAUTH: Account = {
	marker: DEVIN,
	provider: "devin",
	kind: "oauth",
	entry: "devin/gpt-6.2-sol",
	billing: "per_use",
	keeperPin: [],
};
const GEMINI_KEY: Account = {
	marker: GEMINI,
	provider: "gemini",
	kind: "apikey",
	entry: "google/gpt-6.2-sol",
	billing: "per_use",
	keeperPin: [],
};

/** The gateway beside it: the formats it pins at send, and the APIs pi-provimux's own stream sends through a fetch. */
interface Bridge {
	formats: readonly KeeperPinFormat[];
	fetchApis: readonly string[];
}
const CURRENT: Bridge = { formats: ["messages", "responses"], fetchApis: [PROVIMUX_STREAM_API] };

const SOL = { provider: "provimux", id: "gpt-6.2-sol", api: PROVIMUX_STREAM_API };
/** The answer's request as pi-provimux's copy of Pi's Codex adapter built it (no lifetime of its own). */
const SENT = {
	model: SOL.id,
	store: false,
	stream: true,
	instructions: "s",
	input: [{ role: "user", content: "hi" }],
	text: { verbosity: "low" },
	include: ["reasoning.encrypted_content"],
	prompt_cache_key: "s1",
	tool_choice: "auto",
	parallel_tool_calls: true,
	max_output_tokens: 32_000,
};

/**
 * The gateway serving the model on `account`: its reading (a plan's login, priced at its own card) and its route;
 * `retention`, what the account's entry publishes of it, where not the fixture's.
 */
function codexGateway(
	t: { after: (fn: () => void) => void },
	account: Account,
	bridge: Bridge,
	retention?: EntryValues["retention"],
) {
	const plan = account.billing === "included";
	const apiRef = `openai/${SOL.id}`;
	h.useGateway(t, {
		readings: [
			h.summary(apiRef, MEASURED),
			...(account.entry === apiRef
				? []
				: [
						h.summary(account.entry, {
							...MEASURED,
							...(plan
								? { access: "subscription" as const, billing: "reference" as const, priceFrom: apiRef }
								: {}),
							...(retention !== undefined ? { retention } : {}),
						}),
					]),
		],
		keeperPinFormats: bridge.formats,
		keeperFetchSupportedApis: bridge.fetchApis,
		report: {
			provider: "provimux",
			model: SOL.id,
			upstreams: [{ account: account.marker, entry: account.entry, billingMode: account.billing }],
		},
		routes: {
			[SOL.id]: {
				modelId: SOL.id,
				ownedBy: "openai",
				registeredApi: PROVIMUX_STREAM_API,
				accounts: [
					{
						provider: account.provider,
						kind: account.kind,
						priority: -13,
						host: null,
						forecast: {
							gateway_protocol: 3 as const,
							account: account.marker,
							model: SOL.id,
							answered: [account.entry as never],
							expected: account.entry as never,
							adds: {},
							billing_mode: account.billing,
						},
						keeperPin: account.keeperPin,
					},
				],
			},
		},
	});
}

/** The gateway answers a pinned send on `account`, and pi-provimux reports the receipt; `cacheRead` 0: a miss. */
const answeredOn =
	(run: () => ReturnType<typeof h.harness>, account: Account, sent: h.WireRequest[], cacheRead = 600_000) =>
	(request: h.WireRequest) => {
		sent.push(request);
		run().gateway!.emitKeeperOutcome({
			modelId: SOL.id,
			account: account.marker,
			entry: account.entry as never,
			billingMode: account.billing,
			usage: { input: 2, output: 5, cacheRead },
		});
		return new Response("{}");
	};

interface Session {
	account: Account;
	bridge?: Bridge;
	/** What the account's entry publishes of its retention, where not the fixture's. */
	retention?: EntryValues["retention"];
	/** Pi started the session first: the turn goes through the runtime, which states its retention option. */
	started?: boolean;
	settings: Record<string, unknown>;
	/** `/compact` once the answer settled, rather than an idle hour. */
	manual?: boolean;
	/** What the cache reads on each send after the answer (0: a miss). */
	cacheRead?: number;
	/** Before the idle hour, once the answer settled. */
	after?: (run: ReturnType<typeof h.harness>) => void;
}

/**
 * One answer on pi-provimux's stream, then an idle hour (or a /compact): pi-provimux's stream stood in for as it sends
 * a request it is given a fetch for (Pi's Codex body over HTTP, to `/backend-api/codex/responses`).
 */
async function codexSession(t: { after: (fn: () => void) => void }, s: Session) {
	h.clock();
	h.fresh(s.settings);
	codexGateway(t, s.account, s.bridge ?? CURRENT, s.retention);
	const sent: h.WireRequest[] = [];
	const streamed: Record<string, unknown>[] = [];
	const summaries: number[] = [];
	let compaction: Promise<unknown> | undefined;
	const run = h.harness({
		model: SOL,
		sent: SENT,
		...(s.started ? { started: true } : {}),
		answer: { cacheRead: 600_000, cacheWrite: 0 },
		// pi-provimux registers the provider with its stream handler of its own.
		registered: { api: PROVIMUX_STREAM_API, streamSimple: () => undefined },
		stream: (o) => ({
			result: async () => {
				streamed.push(o);
				const summary = o.maxTokens !== 1;
				const input = summary ? [...SENT.input, { role: "user", content: "Summarize." }] : SENT.input;
				// As Pi's Codex adapter builds it: its output limit at least 16.
				const payload = await o.onPayload({ ...SENT, input, max_output_tokens: Math.max(Number(o.maxTokens), 16) });
				const response = await h.viaCaller(o.fetch as typeof fetch, async (url, init) =>
					answeredOn(
						() => run,
						s.account,
						sent,
						s.cacheRead,
					)({ url: String(url), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) }),
				)(CODEX_URL, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						accept: "text/event-stream",
						"x-provimux-protocol": "3",
						"session-id": String(o.sessionId),
						"x-client-request-id": String(o.sessionId),
					},
					body: JSON.stringify(payload),
				});
				if (!response.ok)
					return {
						stopReason: "error",
						errorMessage: `${response.status} ${await response.text()}`,
						content: [],
						usage: run.usage({ input: 0, output: 0, cacheRead: 0 }),
					};
				if (summary) summaries.push(Date.now());
				const cacheRead = s.cacheRead ?? 600_000;
				return {
					stopReason: "stop",
					content: [{ type: "text", text: summary ? "The summary." : "" }],
					usage: run.usage(cacheRead === 0 ? { input: 600_002, cacheRead: 0 } : {}),
				};
			},
		}),
	});
	const compact = () =>
		run.emit("session_before_compact", {
			reason: "manual",
			branchEntries: [...run.branch],
			signal: new AbortController().signal,
			preparation: {
				tokensBefore: 600_000,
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
	s.after?.(run);
	if (s.manual) compaction = compact();
	else await run.idle(h.HOUR);
	const result = await compaction;
	await h.flush();
	const status = await run.command("cache-keeper");
	const traces = h.allTraces();
	mock.timers.reset();
	return {
		run,
		sent,
		streamed,
		summaries,
		result,
		status,
		traces,
		warms: traces.filter((r) => r.action === "warm"),
		record: traces.find((r) => r.event === "compact"),
	};
}

const KEEP_WARM = { keepWarmMinutes: 120, compactBeforeExpiry: false, minContextTokens: 100_000 };
const BEFORE_EXPIRY = { keepWarmMinutes: 0, compactBeforeExpiry: true, minContextTokens: 140_000 };
const MANUAL = { keepWarmMinutes: 0, compactBeforeExpiry: false, minContextTokens: 100_000 };
// The trigger starts the summary 20 s before the measured 30 min (the answer at 1 s).
const STARTED = 1_000 + 1_780_000;

/** What reached the gateway: each send on the keeper route, pinned to the account and its entry, Codex's body kept. */
function assertPinned(sent: h.WireRequest[], account: Account, label: string) {
	for (const request of sent) {
		assert.equal(request.url, h.KEEPER_RESPONSES_URL, `${label}: from /backend-api/codex/responses`);
		assert.equal(request.headers.get("x-provimux-keeper-pin"), `${account.marker}; entry="${account.entry}"`, label);
		assert.equal(request.headers.get("x-client-request-id"), "s1", label);
		assert.equal(request.headers.get("content-encoding"), null, label);
		assert.equal(request.body.prompt_cache_key, "s1", label);
	}
}

test("keep-warm on pi-provimux's own stream, a codex/oauth plan the gateway pins: each refresh leaves pinned over HTTP, capped at 16 output tokens, reads the cache, and is counted on the plan, not in money", async (t) => {
	const account = codexOauth(["responses"]);
	const out = await codexSession(t, { account, settings: KEEP_WARM });
	assert.deepEqual(
		out.warms.map((r) => [r.verdict, r.refresh]),
		[
			["hit", 1],
			["hit", 2],
		],
		"two refreshes, each read from the cache",
	);
	assert.equal(out.sent.length, 2, "each sent once");
	assertPinned(out.sent, account, "refresh");
	for (const request of out.sent) {
		assert.equal(request.body.max_output_tokens, 16, "Pi's Codex floor, the row's refresh cap");
		assert.deepEqual(request.body.input, SENT.input, "the cached prefix as it was sent");
	}
	assert.deepEqual(
		out.run.gateway!.registeredFetches.map((r) => [r.mode, r.active]),
		[
			["guarded_responses", false],
			["guarded_responses", false],
		],
		"one pinned permit per refresh, each released",
	);
	for (const record of out.warms) {
		assert.equal(record.billing, "included", "on the plan");
		assert.equal(record.budget.billing, "included");
		assert.equal(record.budget.unit, "count", "counted in refreshes: the plan's quota, no money");
	}
	assert.doesNotMatch(out.status, /\bspent\b/, out.status);
});

test("keep-warm on pi-provimux's own stream: a refresh that reads nothing from the cache is a miss, and ends the period", async (t) => {
	const out = await codexSession(t, { account: codexOauth(["responses"]), settings: KEEP_WARM, cacheRead: 0 });
	assert.deepEqual(
		out.traces.filter((r) => r.event === "warm").map((r) => [r.action, r.verdict, r.stop]),
		[["missed", "miss", "missed"]],
		"one refresh, read nothing, never again",
	);
	assert.equal(out.sent.length, 1);
});

test("/compact on pi-provimux's own stream, a codex/oauth plan the gateway pins: the cached summary leaves pinned, from /backend-api/codex/responses to the keeper route", async (t) => {
	const account = codexOauth(["responses"]);
	const out = await codexSession(t, { account, settings: MANUAL, manual: true });
	assert.equal(out.record.trigger, "manual");
	assert.equal(out.record.outcome, "cached", JSON.stringify(out.record));
	assert.equal(out.sent.length, 1);
	assertPinned(out.sent, account, "/compact");
	assert.deepEqual(
		(out.sent[0]!.body.input as unknown[]).slice(0, SENT.input.length),
		SENT.input,
		"the cached prefix",
	);
	assert.deepEqual(
		out.run.gateway!.registeredFetches.map((r) => r.mode),
		["guarded_responses"],
	);
});

test("compact before expiry on pi-provimux's own stream, a codex/oauth plan the gateway pins: the summary leaves pinned 20 s before the measured 30 min, and a summary that reads nothing marks the lifetime missed", async (t) => {
	const account = codexOauth(["responses"]);
	const out = await codexSession(t, { account, settings: BEFORE_EXPIRY });
	assert.deepEqual(out.summaries, [STARTED], "left at once, while the cache was warm");
	assert.equal(out.record.outcome, "cached", JSON.stringify(out.record));
	assert.equal(out.sent.length, 1);
	assertPinned(out.sent, account, "before expiry");

	const missed = await codexSession(t, { account, settings: BEFORE_EXPIRY, cacheRead: 0 });
	assert.equal(missed.sent.length, 1, "sent once");
	assert.ok(missed.status.includes(EXPIRY_MISSED), missed.status);
});

test("pi-provimux's own stream on an account the gateway does not pin (Devin, Gemini, Codex over WebSockets), through a gateway that pins no Responses or a pi-provimux that does not vouch for its stream: nothing is sent, by keep-warm, /compact or before expiry, and the refusal is said", async (t) => {
	const unpinned = (account: Account, lists: string) =>
		`${REFUSED.accountUnpinned} (${account.marker}, ${account.provider} ${account.kind}: ${lists})`;
	// What each says; before expiry, a gateway that pins no Responses is refused as any gateway that pins no format at send.
	const cases: [string, Account, Bridge, string, string?][] = [
		["devin/oauth", DEVIN_OAUTH, CURRENT, unpinned(DEVIN_OAUTH, "its keeper-pin lists no format")],
		["gemini/apikey", GEMINI_KEY, CURRENT, unpinned(GEMINI_KEY, "its keeper-pin lists no format")],
		[
			"codex/oauth over WebSockets",
			codexOauth([]),
			CURRENT,
			unpinned(codexOauth([]), "its keeper-pin lists no format"),
		],
		[
			"a pi-provimux that does not vouch for its stream",
			codexOauth(["responses"]),
			{ ...CURRENT, fetchApis: [] },
			REFUSED.registeredHandler,
		],
		[
			"a gateway that pins no Responses",
			codexOauth(["responses"]),
			{ ...CURRENT, formats: ["messages"] },
			REFUSED.streamUnpinned,
			unpinnedGateway(PROVIMUX_STREAM_API),
		],
	];
	for (const [label, account, bridge, said, beforeExpiry = said] of cases) {
		for (const [mode, settings, manual] of [
			["keep-warm", KEEP_WARM, false],
			["/compact", MANUAL, true],
			["before expiry", BEFORE_EXPIRY, false],
		] as const) {
			const out = await codexSession(t, { account, bridge, settings, manual });
			const where = `${label}, ${mode}`;
			assert.equal(out.streamed.length, 0, `${where}: pi-provimux's stream never called`);
			assert.equal(out.sent.length, 0, `${where}: nothing sent`);
			assert.equal(out.run.gateway!.registeredFetches.length, 0, `${where}: no permit registered`);
			assert.deepEqual(out.summaries, [], where);
			if (mode === "/compact") assert.notEqual(out.record?.outcome, "cached", where);
			if (mode === "keep-warm") assert.equal(out.warms.length, 0, where);
			assert.ok(out.status.includes(mode === "before expiry" ? beforeExpiry : said), `${where}: ${out.status}`);
		}
	}
});

test("pi-provimux's own stream through a gateway that is rebinding or without protocol 3: nothing is sent by keep-warm, /compact or before expiry, the unconfirmed gateway is said, and nothing latches: confirmed again, both refreshes leave pinned", async (t) => {
	const states: [string, (run: ReturnType<typeof h.harness>, on: boolean) => void][] = [
		["rebinding", (run, on) => run.gateway!.setRebindPending(on)],
		[
			"without protocol 3",
			(run, on) =>
				run.gateway!.setProtocol(
					on ? { supported: false, reason: "unreachable" } : { supported: true, version: 3 },
				),
		],
	];
	const account = codexOauth(["responses"]);
	for (const [state, unconfirmed] of states) {
		for (const [mode, settings, manual] of [
			["keep-warm", KEEP_WARM, false],
			["/compact", MANUAL, true],
			["before expiry", BEFORE_EXPIRY, false],
		] as const) {
			const where = `${state}, ${mode}`;
			const out = await codexSession(t, { account, settings, manual, after: (run) => unconfirmed(run, true) });
			assert.equal(out.streamed.length, 0, `${where}: pi-provimux's stream never called`);
			assert.equal(out.sent.length, 0, `${where}: nothing sent`);
			assert.equal(out.run.gateway!.registeredFetches.length, 0, `${where}: no permit registered`);
			if (mode === "keep-warm")
				assert.deepEqual(
					out.traces.filter((r) => r.event === "warm").map((r) => [r.action, r.reason]),
					[["skip", REFUSED.gatewayUnconfirmed]],
					where,
				);
			else if (mode === "/compact") assert.equal(out.record?.reason, REFUSED.gatewayUnconfirmed, where);
			else assert.ok(out.status.includes(REFUSED.gatewayUnconfirmed), `${where}: ${out.status}`);
		}
		// Unconfirmed as Pi goes idle, confirmed again 10 minutes later: the hour's two refreshes, pinned.
		const again = await codexSession(t, {
			account,
			settings: KEEP_WARM,
			after: (run) => {
				unconfirmed(run, true);
				setTimeout(() => unconfirmed(run, false), 10 * 60_000);
			},
		});
		assert.deepEqual(
			again.warms.map((r) => [r.verdict, r.refresh]),
			[
				["hit", 1],
				["hit", 2],
			],
			`${state}, confirmed again`,
		);
		assertPinned(again.sent, account, `${state}, confirmed again`);
	}
});

// providers.dev publishes a Codex plan's retention as unsupported (the plan refused `prompt_cache_options` with HTTP
// 400), so the option each request states is none: the turn and its refreshes carry no lifetime, in either tier. Were an
// option published for it, the turn would carry it, and a refresh would be refused before it left.
test("pi-provimux's own stream states no retention option in either tier, as providers.dev publishes none for a Codex plan: the refreshes leave pinned without a lifetime; one the data would write is refused before it leaves", async (t) => {
	const account = codexOauth(["responses"]);
	const lifetimeOf = (body: Record<string, unknown>) => [body.prompt_cache_options, body.prompt_cache_retention];
	for (const cacheRetention of ["short", "long"] as const) {
		const out = await codexSession(t, {
			account,
			settings: { ...KEEP_WARM, cacheRetention },
			retention: null,
			started: true,
		});
		assert.deepEqual(
			out.warms.map((r) => [r.verdict, r.refresh]),
			[
				["hit", 1],
				["hit", 2],
			],
			cacheRetention,
		);
		assertPinned(out.sent, account, cacheRetention);
		for (const request of out.sent)
			assert.deepEqual(lifetimeOf(request.body), [undefined, undefined], cacheRetention);
	}
	const published = await codexSession(t, {
		account,
		settings: { ...KEEP_WARM, cacheRetention: "long" },
		retention: OPENAI_RETENTION,
		started: true,
	});
	assert.equal(published.sent.length, 0, "a refresh stating 12h never leaves on a Codex login");
	assert.deepEqual(
		published.traces.filter((r) => r.event === "warm").map((r) => [r.action, r.stop, r.reason]),
		[["skip", "unable", "a Codex login sends no prompt_cache_options upstream, so the gateway pins none"]],
		"refused at the extension's fetch, and warming ends",
	);
});

// The last line of defence: every check passed, but pi-provimux took no pinned permit for the send (its bridge refused
// the registration). The stream is never called, so nothing can leave unpinned, and the idle period's warming ends.
test("keep-warm on pi-provimux's own stream, where pi-provimux takes no pinned permit for the refresh: its stream is never called, nothing is sent, and warming ends", async (t) => {
	const out = await codexSession(t, {
		account: codexOauth(["responses"]),
		settings: KEEP_WARM,
		after: (run) => {
			run.gateway!.bridge.registerKeeperFetch = () => {
				throw new Error("the bridge refuses the permit");
			};
		},
	});
	assert.equal(out.streamed.length, 0, "pi-provimux's stream never called");
	assert.equal(out.sent.length, 0, "nothing sent");
	assert.deepEqual(
		out.traces.filter((r) => r.event === "warm").map((r) => [r.action, r.stop, r.reason]),
		[["skip", "unable", PERMIT_NOT_TAKEN]],
		"refused once, and warming ends",
	);
});

test("pi-provimux's own stream: the account's billing changes or another account answers before the refresh, nothing more is sent", async (t) => {
	// The plan's account moves to per-use billing after the answer: the next refresh is re-quoted and refused.
	const account = codexOauth(["responses"]);
	const flipped = await codexSession(t, {
		account,
		settings: KEEP_WARM,
		after: (run) => {
			const route = run.gateway!.bridge.getModelRoute(SOL.id)!;
			run.gateway!.setRoutes({
				[SOL.id]: {
					...route,
					accounts: route.accounts.map((one) => ({
						...one,
						forecast: { ...one.forecast!, billing_mode: "per_use" },
					})),
				},
			});
		},
	});
	assert.equal(flipped.sent.length, 0, `billing flip: nothing sent (${flipped.status})`);
	assert.deepEqual(
		flipped.traces.filter((r) => r.event === "warm").map((r) => [r.action, r.stop]),
		[["skip", "billing"]],
		"billing flip: keep-warm ended on the billing",
	);
	assert.match(
		flipped.traces.find((r) => r.event === "warm")?.reason ?? "",
		new RegExp(
			`the billing changed since the answer this rests on: the gateway now lists account ${CODEX} as billed on per_use`,
		),
	);
	assert.equal(flipped.streamed.length, 0, "billing flip: pi-provimux's stream never called");
	// The gateway now reaches the model through an account it does not pin: nothing is sent either.
	const moved = await codexSession(t, {
		account,
		settings: KEEP_WARM,
		after: (run) => {
			const route = run.gateway!.bridge.getModelRoute(SOL.id)!;
			run.gateway!.setRoutes({
				[SOL.id]: { ...route, accounts: route.accounts.map((one) => ({ ...one, keeperPin: [] })) },
			});
		},
	});
	assert.equal(moved.sent.length, 0, `unpinned since: nothing sent (${moved.status})`);
	assert.equal(moved.streamed.length, 0, "unpinned since: pi-provimux's stream never called");
	assert.ok(moved.status.includes(REFUSED.accountUnpinned), moved.status);
});
