/**
 * The ledger: what a paid action cost, estimated at `providers.dev`'s published prices from the usage its answer
 * reported. Display only; the gate (`dispatch.ts`) decides what is sent.
 */
import { buildSituation, PER_MILLION, requestLifetime, servingOf, type DispatchInput } from "./dispatch.ts";
import * as R from "./readings/index.ts";
import {
	optionValue,
	piApiToReadingsApi,
	reached,
	resolveRegion,
	shownValues,
	withoutAdds,
	type Route,
} from "./shown.ts";

export interface ReportedUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cacheWrite1h?: number;
}

export interface Estimate {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	total: number;
}

/** What `tokens` cost at `price` per million: 0 for none, `null` when they are billed at an unpublished price. */
function costOf(tokens: number, price: number | null): number | null {
	if (!(tokens > 0)) return 0;
	if (price === null) return null;
	return (tokens * price) / PER_MILLION;
}

/**
 * Display-only cost ledger estimated at `providers.dev`'s published prices from reported usage
 * (supports exact Claude write settlement when a protocol-3 receipt or `cacheWrite1h` split is present).
 */
export function estimate(input: DispatchInput, usage: ReportedUsage): Estimate | null {
	if (!input.modelDataOn) return null;
	const serving = servingOf(input, true);
	if ("reason" in serving) return null;
	const size = usage.input + usage.cacheRead + usage.cacheWrite;
	const valuesAt = (route: Route, lifetime: string | null, claudeBlock?: R.ClaudeBlock) =>
		shownValues(input.data, route, {
			...buildSituation(input, size, lifetime, serving.billingMode, false),
			...(claudeBlock ? { claude_block: claudeBlock } : {}),
		});
	const { route, lifetime, unknown } = requestLifetime(input.data, serving.route, input.evidence, input.carried, {
		api: input.api,
		claudeBlock: input.claudeBlock,
	});
	if (unknown) return null;
	const blockActive = route === serving.route && lifetime === input.carried;
	const values = valuesAt(route, lifetime, blockActive ? input.claudeBlock : undefined);
	if (values.entries.length !== 1) return null;
	const entry = values.entries[0]!;

	let write: number | null;
	const generatedAt = input.data.snapshot?.generated_at;
	const reading = R.isRef(entry) ? input.data.lookup(entry) : undefined;
	if (
		input.receipt &&
		reading &&
		generatedAt &&
		input.receipt.entry === entry &&
		reading.pricing.rates.text.length > 0 &&
		(input.receipt.write_tokens !== null || input.receipt.block_ttls !== null)
	) {
		const region = resolveRegion(input.data, route, reached(input.data, route), input.region, input.payloadRegion);
		const settled = R.settleClaudeWrite(
			reading,
			{
				at: input.at,
				batch: false,
				input_tokens: size,
				service_tier: input.serviceTier ?? "standard",
				...(region ? { region } : {}),
			},
			generatedAt,
			{
				request_id: input.receipt.request_id,
				attempt_id: input.receipt.attempt_id,
				account: input.receipt.account,
				entry: input.receipt.entry,
			},
			input.receipt,
			usage.cacheWrite,
		);
		write = usage.cacheWrite === 0 ? 0 : settled.write_usd;
	} else {
		const bucketCost = (tokens: number, profile: "short" | "long"): number | null => {
			if (!(tokens > 0)) return 0;
			const value = optionValue(input.data, serving.route, profile, input.api);
			if (!value) return null;
			const block =
				piApiToReadingsApi(input.api) === "messages" && R.isClaudeTtl(value)
					? ({ ttl: value, preserved: true, eligible: true, client_default: null } satisfies R.ClaudeBlock)
					: undefined;
			const shown = valuesAt(withoutAdds(serving.route), value, block);
			return shown.entries.length === 1 && shown.entries[0] === entry
				? costOf(tokens, shown.price.cache_write)
				: null;
		};
		const hourTokens =
			usage.cacheWrite1h === undefined || !(usage.cacheWrite1h > 0)
				? undefined
				: Math.min(usage.cacheWrite, usage.cacheWrite1h);
		write =
			hourTokens === undefined
				? costOf(usage.cacheWrite, values.price.cache_write)
				: sum([bucketCost(usage.cacheWrite - hourTokens, "short"), bucketCost(hourTokens, "long")]);
	}
	const parts = [
		costOf(usage.input, values.price.input),
		costOf(usage.output, values.price.output),
		costOf(usage.cacheRead, values.price.cache_read),
		write,
	];
	const total = sum(parts);
	if (total === null) return null;
	const [inputCost, outputCost, readCost, writeCost] = parts as number[];
	return { input: inputCost!, output: outputCost!, cacheRead: readCost!, cacheWrite: writeCost!, total };
}

const sum = (parts: Array<number | null>): number | null =>
	parts.some((one) => one === null) ? null : (parts as number[]).reduce((total, one) => total + one, 0);
