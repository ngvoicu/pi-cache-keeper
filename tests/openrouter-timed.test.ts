// Which OpenRouter caches time a paid request (shown-price.ts's `mayTime`): only of an entry that publishes a cache-write
// price, and never of Google's. The gate holds refreshes and compactions before expiry to it, on Pi's direct route (through
// Provimux: keeper-openrouter-pin.test.ts), and `models.json` gets no other lifetime there, so that Pi's own warmer does
// not refresh what the gate refuses. `/compact` and every other provider are as without the rule.
import assert from "node:assert/strict";
import test from "node:test";
import { mayDispatch, REFUSED, type DispatchInput } from "../src/dispatch.ts";
import { planOverrides } from "../src/models-overrides.ts";
import { publishedOverride } from "../src/published-override.ts";
import { piRoute } from "../src/shown.ts";
import { ANTHROPIC_RETENTION, catalogOf, summary } from "./data-fixture.ts";

const AT = "2026-12-23T12:00:00.000Z";
const rates = { input: 3, output: 15, cache_read: 0.3 };
const IMPLICIT = [{ when: {}, value: { ...rates, cache_write: {} } }];
const EXPLICIT = [{ when: {}, value: { ...rates, cache_write: { "*": 3.75 } } }];

/** The same models as OpenRouter serves them and as another router does, by whether OpenRouter's cache may time a request. */
const MODELS = [
	{ id: "anthropic/claude-sonnet-5.5", price: EXPLICIT, timed: true },
	{ id: "~anthropic/claude-sonnet-latest", price: EXPLICIT, timed: true },
	{ id: "openai/gpt-6.2-sol", price: EXPLICIT, timed: true },
	{ id: "qwen/qwen3.8-flash", price: EXPLICIT, timed: true },
	{ id: "new-lab/unheard-of", price: EXPLICIT, timed: true },
	{ id: "upstage/solar-mini-4-5", price: IMPLICIT, timed: false },
	{ id: "openai/gpt-chat-latest", price: IMPLICIT, timed: false },
	{ id: "google/gemini-4-argon", price: IMPLICIT, timed: false },
	{ id: "google/gemini-3.1-pro-preview", price: EXPLICIT, timed: false },
	{ id: "~google/gemini-pro-latest", price: EXPLICIT, timed: false },
];
const PROVIDERS = ["openrouter", "acme"] as const;
const data = catalogOf(
	PROVIDERS.flatMap((provider) =>
		MODELS.map(({ id, price }) =>
			summary(`${provider}/${id}`, {
				window: 1_000_000,
				maxOutput: 64_000,
				short: 300,
				long: 3600,
				textRates: price,
				source: { short: "measured", long: "measured" },
				retention: ANTHROPIC_RETENTION,
			}),
		),
	),
	{ piProviders: Object.fromEntries(PROVIDERS.map((one) => [one, { apiKey: [one], login: null }])) },
);
const routeOf = (provider: string, id: string) => piRoute({ provider, id }, false);
const ask = (provider: string, id: string, change: Pick<DispatchInput, "kind" | "timed">) =>
	mayDispatch({
		modelDataOn: true,
		data,
		route: routeOf(provider, id),
		marker: null,
		size: 150_000,
		carried: null,
		evidence: undefined,
		serviceTier: null,
		at: AT,
		api: "openai-completions",
		...change,
	});

test("the gate: a refresh and a compaction before expiry only where the cache may time them, /compact everywhere", () => {
	for (const { id, timed } of MODELS) {
		for (const change of [{ kind: "refresh" }, { kind: "summary", timed: true }] as const) {
			const verdict = ask("openrouter", id, change);
			if (timed) assert.ok(verdict.ok, `${change.kind} ${id}: ${verdict.ok ? "" : verdict.reason}`);
			else assert.deepEqual(verdict, { ok: false, reason: REFUSED.openRouterTimed, halt: false }, id);
			assert.ok(ask("acme", id, change).ok, `${change.kind} ${id}: another provider's is as before`);
		}
		for (const provider of PROVIDERS)
			assert.ok(ask(provider, id, { kind: "summary" }).ok, `/compact ${provider}/${id}`);
	}
});

test("models.json: OpenRouter gets a lifetime only where the gate would time a request, everything else as before", () => {
	for (const { id, timed } of MODELS) {
		const { promptCache, ...rest } = publishedOverride(data, routeOf("openrouter", id), AT, "anthropic-messages");
		const { promptCache: elsewhere, ...same } = publishedOverride(
			data,
			routeOf("acme", id),
			AT,
			"anthropic-messages",
		);
		assert.deepEqual(elsewhere, { short: 300, long: 3600 }, id);
		assert.deepEqual(promptCache, timed ? elsewhere : undefined, id);
		assert.deepEqual(rest, same, `${id}: window, output, prices and cache switches`);
		assert.ok(rest.compat?.supportsLongCacheRetention, id);
	}
});

test("models.json: the next data refresh takes out the OpenRouter lifetimes an earlier version wrote, never the user's", () => {
	const id = "upstage/solar-mini-4-5";
	const file = {
		providers: {
			openrouter: { modelOverrides: { [id]: { name: "Mine", promptCache: { short: 300, long: 7200 } } } },
		},
	};
	const written = { openrouter: { [id]: { promptCache: { short: 300, long: 3600 } } } };
	const plan = planOverrides(file, written, [{ provider: "openrouter", id }], () =>
		publishedOverride(data, routeOf("openrouter", id), AT),
	);
	const model = (plan.file.providers as typeof file.providers).openrouter.modelOverrides[id] as Record<
		string,
		unknown
	>;
	assert.deepEqual([model.name, model.promptCache], ["Mine", { long: 7200 }]);
	assert.equal(model.contextWindow, 1_000_000);
	assert.equal(plan.written.openrouter?.[id]?.promptCache, undefined, "no lifetime owned any more");
});
