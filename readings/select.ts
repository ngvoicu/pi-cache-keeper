import * as T from "./types.ts";
import * as V from "./validate.ts";

type Fact = (typeof T.FACT_KEYS)[number];
type Raw = Readonly<Record<string, unknown>>;
type AttemptKey = Pick<T.AnsweredAttempt, "request_id" | "attempt_id" | "account" | "entry">;
type Cand = { ref: T.Ref | null; ev: T.EvalResult | null; rd: T.Reading | null; tiers: string[] | null; i: number };
export type CombineRouteOptions = { facts: Raw; client?: string | null; claudeBlock?: T.ClaudeBlock };

const DAY_MS = 86_400_000,
	FIRST_DAY = Date.parse("0000-01-01"),
	LAST_DAY = Date.parse("9999-12-31");
const KIND_HEADS = new Set(["text", "image", "audio", "video"]);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

export function normalizeFacts(input: Raw): T.RequestFacts {
	const out: Record<string, unknown> = {};
	for (const k of T.FACT_KEYS) {
		const v = input[k];
		const ok =
			v != null &&
			(k === "batch"
				? typeof v === "boolean"
				: k === "input_tokens"
					? V.isNonNegInt(v)
					: k === "request_option"
						? V.isRequestOption(v)
						: k === "at"
							? V.isInstant(v)
							: V.isStr(v));
		if (ok) out[k] = v;
	}
	return out as T.RequestFacts;
}

const tests = (w: T.When, k: Fact) =>
	k === "input_tokens"
		? w.context_tokens_gt !== undefined
		: k === "at"
			? w.date_range !== undefined || w.utc_window !== undefined
			: w[k] !== undefined;

function matchesFact(w: T.When, f: T.RequestFacts, k: Fact): boolean {
	if (k === "input_tokens") return f.input_tokens! > w.context_tokens_gt!;
	if (k !== "at") return f[k] === w[k];
	const day = f.at!.slice(0, 10),
		r = w.date_range;
	if (r && ((r.from !== null && day < r.from) || (r.until !== null && day >= r.until))) return false;
	const u = w.utc_window;
	if (!u) return true;
	const d = new Date(f.at!),
		min = d.getUTCHours() * 60 + d.getUTCMinutes();
	return u.days.includes(d.getUTCDay() || 7) && min >= u.start && min < u.end;
}

export function match(when: T.When, facts: T.RequestFacts): boolean | null {
	let missing = false;
	for (const k of T.FACT_KEYS) {
		if (!tests(when, k)) continue;
		if (facts[k] === undefined) missing = true;
		else if (!matchesFact(when, facts, k)) return false;
	}
	return missing ? null : true;
}

function* instants(rows: readonly T.When[]): Generator<string> {
	const bounds = new Set([FIRST_DAY, LAST_DAY + DAY_MS]),
		mins = new Set([0]);
	for (const { date_range: dr, utc_window: uw } of rows) {
		if (dr?.from) bounds.add(Date.parse(dr.from));
		if (dr?.until) bounds.add(Date.parse(dr.until));
		if (uw) {
			mins.add(uw.start);
			if (uw.end < 1440) mins.add(uw.end);
		}
	}
	const days = [...bounds].sort((a, b) => a - b);
	for (let i = 0; i + 1 < days.length; i++) {
		for (let day = days[i]!; day < Math.min(days[i + 1]!, days[i]! + 7 * DAY_MS); day += DAY_MS) {
			for (const min of mins) yield new Date(day + min * 60_000).toISOString();
		}
	}
}

function reps(key: Fact, rows: readonly T.When[]): Iterable<string | boolean | number> {
	if (key === "at") return instants(rows);
	if (key === "batch") return [false, true];
	if (key === "input_tokens") {
		const ns = rows.flatMap(({ context_tokens_gt: n }) =>
			n === undefined || n >= Number.MAX_SAFE_INTEGER ? [] : [n + 1],
		);
		return new Set([0, ...ns]);
	}
	const lits = new Set(rows.flatMap((w) => (w[key] === undefined ? [] : [w[key]])));
	if (key === "request_option") {
		const o = T.REQUEST_OPTIONS.find((v) => !lits.has(v));
		return o === undefined ? lits : [...lits, o];
	}
	let o = "_";
	while (lits.has(o)) o += "_";
	return [...lits, o];
}

function selectFrom<X, U>(table: T.Table<X>, start: number, facts: T.RequestFacts, project: (v: X) => U): U | null {
	for (let i = start; i < table.length; i++) {
		const { when, value } = table[i]!,
			res = match(when, facts);
		if (res === false) continue;
		if (res === true) return project(value);
		const key = T.FACT_KEYS.find((name) => facts[name] === undefined && tests(when, name))!;
		let out: U | null = null,
			sig: string | undefined;
		const tail = table.slice(i).map((r) => r.when);
		for (const rep of reps(key, tail)) {
			const cand = selectFrom(table, i, { ...facts, [key]: rep }, project),
				next = V.structuralKey(cand);
			if (sig !== undefined && next !== sig) return null;
			out = cand;
			sig = next;
		}
		return out;
	}
	return null;
}

export function select<X>(table: T.Table<X>, facts: Raw): X | null;
export function select<X, U>(table: T.Table<X>, facts: Raw, project: (v: X) => U): U | null;
export function select<X, U>(table: T.Table<X>, facts: Raw, project?: (v: X) => U): X | U | null {
	return selectFrom<X, X | U>(table, 0, normalizeFacts(facts), project ?? ((v) => v));
}

export function price<X, U>(table: T.Table<X>, input: Raw, generatedAt: string, meter: (v: X) => U): U | null {
	const f = normalizeFacts(input);
	return f.at === undefined || V.instantKey(f.at) < V.instantKey(generatedAt) ? null : selectFrom(table, 0, f, meter);
}

export function writePrice(c: T.Card | null, prof: string | null): number | null {
	if (!c || prof === null) return null;
	return Object.hasOwn(c.cache_write, prof) ? c.cache_write[prof]! : (c.cache_write["*"] ?? null);
}

export function kinds(mods: readonly string[]): string[] {
	return [
		...new Set(
			mods.map((v) => {
				const l = v.toLowerCase(),
					h = l.split("/")[0]!;
				return l === "application/pdf" ? "pdf" : KIND_HEADS.has(h) ? h : v;
			}),
		),
	];
}

export function piInput(input: readonly string[] | null): ("text" | "image")[] {
	const ok = input === null ? [] : kinds(input).filter((k): k is "text" | "image" => k === "text" || k === "image");
	return ok.length > 0 ? ok : ["text"];
}

export function registration(
	rd: Pick<T.Reading, "provider" | "model" | "apis" | "modalities">,
	offers: readonly T.Offer[],
	api: string | null,
): T.Registration {
	const s = [...offers].sort((a, b) => a.position - b.position);
	const o =
		s.find((x) => x.entry?.provider === rd.provider && x.entry.model === rd.model) ??
		s.find((x) => x.id === rd.model) ??
		null;
	const spec = api === null ? undefined : rd.apis[api],
		r = o?.reasoning;
	return {
		input_kinds: o?.input_modalities ?? rd.modalities.input,
		effort_levels: spec?.effort_levels ?? (r?.supported === false ? [] : (r?.levels ?? null)),
		effort_default: spec?.effort_default ?? null,
		effort_updates: spec?.effort_updates ?? null,
	};
}

export function evaluateReading(
	rd: T.Reading,
	facts: Raw,
	genAt: string,
	client: string | null = null,
	unk = false,
): T.EvalResult {
	const pid = unk ? null : select(rd.cache.regimes, facts),
		prof = pid === null ? undefined : rd.cache.profiles[pid];
	const rates = rd.pricing.rates.text,
		api = typeof facts.api === "string" && Object.hasOwn(rd.apis, facts.api) ? facts.api : null;
	const pAt = (fn: (c: T.Card | null) => number | null) => price(rates, facts, genAt, fn);
	return {
		access: rd.access,
		billing: select(rd.pricing.billing, facts),
		reference: rd.pricing.reference,
		reference_ref: rd.pricing.reference?.ref ?? null,
		price: [
			pAt((c) => c?.input ?? null),
			pAt((c) => c?.output ?? null),
			pAt((c) => c?.cache_read ?? null),
			unk ? null : pAt((c) => (pid === null ? (c?.cache_write["*"] ?? null) : writePrice(c, pid))),
		],
		retention_s: prof?.retention_s ?? null,
		rely_on_s:
			client !== null && prof && Object.hasOwn(prof.through, client)
				? prof.through[client]!
				: (prof?.rely_on_s ?? null),
		recommended_api: rd.recommended_api,
		registration: registration(rd, rd.offers, api),
		limits: rd.limits,
		output_kinds: rd.modalities.output,
		withheld: rd.pricing.rates.withheld,
		conditions: rd.pricing.conditions,
	};
}

function atPointer(val: unknown, path: string): unknown {
	for (const p of path.split("/").slice(1)) {
		const k = p.replaceAll("~1", "/").replaceAll("~0", "~");
		val = V.isObj(val) && Object.hasOwn(val, k) ? val[k] : undefined;
	}
	return val;
}

export function observeCacheBody(rd: T.Reading, facts: Raw, body: unknown, block?: unknown): Partial<T.RequestFacts> {
	if (!V.isObj(body)) return {};
	const norm = normalizeFacts(facts);
	if (rd.provider === "vercel")
		return {
			request_option: body.caching === "auto" ? "caching:auto" : "caching:other",
			cache_hint: V.isStr(body.cache_ttl) ? body.cache_ttl : "none",
		};
	if (rd.provider === "openai" && norm.api === "responses") {
		const ttl = atPointer(block, "/prompt_cache_breakpoint/ttl") ?? atPointer(body, "/prompt_cache_options/ttl");
		return { cache_hint: V.isStr(ttl) ? ttl : "none" };
	}
	const opts = [...(rd.controls["cache.retention"].options ?? [])].sort(
		(a, b) => b.settings.length - a.settings.length,
	);
	const hit = opts.find(
		({ when, settings }) =>
			settings.length > 0 &&
			match(when, norm) === true &&
			settings.every(
				(s) => s.location === "body" && atPointer(s.scope === "request" ? body : block, s.path) === s.value,
			),
	);
	return { cache_hint: hit?.value ?? "none" };
}

export function captureBlockTtls(body: unknown): T.AnsweredAttempt["block_ttls"] {
	if (!V.isObj(body)) return null;
	const slots = [
		body,
		...arr(body.tools),
		...arr(body.system),
		...arr(body.messages).flatMap((m) => (V.isObj(m) ? arr(m.content) : [])),
	];
	return slots.flatMap((slot) => {
		if (!V.isObj(slot) || !Object.hasOwn(slot, "cache_control")) return [];
		const m = slot.cache_control;
		if (!V.isObj(m) || m.type !== "ephemeral") return [null];
		return [Object.hasOwn(m, "ttl") ? (V.isClaudeTtl(m.ttl) ? m.ttl : null) : "5m"];
	});
}

export function forecastClaudeBlock(
	fc: T.AccountForecast,
	blk: T.ClaudeBlock,
): { cache_hint?: string; unknown_rewrite: boolean } {
	if (blk.ttl && blk.preserved) return { cache_hint: blk.ttl, unknown_rewrite: false };
	if (!blk.preserved || fc.adds === null) return { unknown_rewrite: true };
	const add = fc.adds["cache.retention"];
	if (add && blk.eligible === null) return { unknown_rewrite: true };
	return { cache_hint: add && blk.eligible ? add : (blk.client_default ?? "none"), unknown_rewrite: false };
}

export function observeClaudeAnswer(
	att: AttemptKey & Pick<T.AnsweredAttempt, "api" | "write_tokens">,
	obs: T.ClaudeObservation,
): T.AnsweredAttempt {
	const ok = (v: string | null) =>
		v?.trim().toLowerCase() === "allowed" || v?.trim().toLowerCase() === "allowed_warning";
	const billing_mode = !obs.credential_attributed
		? null
		: ok(obs.status)
			? "included"
			: obs.status?.trim().toLowerCase() === "rejected" && ok(obs.overage)
				? "usage_credits"
				: null;
	return V.parseAnsweredAttempt({ ...att, gateway_protocol: 3, billing_mode, block_ttls: captureBlockTtls(obs.body) });
}

export function settleClaudeWrite(
	rd: T.Reading,
	facts: Raw,
	genAt: string,
	ans: AttemptKey,
	rec: T.AnsweredAttempt,
	total: number | null,
): T.ClaudeSettled {
	const same =
		ans.request_id === rec.request_id &&
		ans.attempt_id === rec.attempt_id &&
		ans.account === rec.account &&
		ans.entry === rec.entry &&
		rec.entry === `${rd.provider}/${rd.model}`;
	if (!same) return { settled_mode: null, billing: null, block_ttls: null, write_tokens: null, write_usd: null };
	const { block_ttls, billing_mode } = rec,
		actual = { ...facts, api: rec.api, billing_mode };
	const billing = evaluateReading(rd, actual, genAt).billing;
	let write_tokens = rec.write_tokens;
	if (total !== null && block_ttls?.length && block_ttls[0] !== null && block_ttls.every((t) => t === block_ttls[0])) {
		const ttl = block_ttls[0]!,
			other = ttl === "5m" ? "1h" : "5m";
		if ((write_tokens?.[ttl] ?? total) === total && (write_tokens?.[other] ?? 0) === 0)
			write_tokens = { "5m": 0, "1h": 0, [ttl]: total };
	}
	let write_usd: number | null = write_tokens === null ? null : 0;
	for (const ttl of T.CLAUDE_TTLS) {
		if (write_usd === null) break;
		const count = write_tokens?.[ttl];
		if (count === 0) continue;
		const rate = evaluateReading(rd, { ...actual, cache_hint: ttl }, genAt).price[3] ?? null;
		write_usd = count == null || rate === null ? null : write_usd + (count * rate) / 1_000_000;
	}
	return { settled_mode: billing_mode, billing, block_ttls, write_tokens, write_usd };
}

export function compareCodePoints(a: string, b: string): number {
	for (let i = 0, j = 0; ; ) {
		if (i >= a.length || j >= b.length) return a.length - i - (b.length - j);
		const ca = a.codePointAt(i)!,
			cb = b.codePointAt(j)!;
		if (ca !== cb) return ca - cb;
		i += ca > 0xffff ? 2 : 1;
		j += cb > 0xffff ? 2 : 1;
	}
}

const smallest = (xs: readonly (number | null)[]) =>
	xs.length === 0 || xs.some((v) => v === null) ? null : Math.min(...(xs as number[]));
const agreed = <X>(xs: readonly (X | null)[]): X | null => {
	const f = xs[0];
	return f == null ? null : xs.every((v) => v !== null && V.structuralKey(v) === V.structuralKey(f)) ? f : null;
};
const intersect = (ls: readonly (readonly string[] | null)[]): string[] | null => {
	const [f, ...rest] = ls;
	if (!f || rest.some((l) => l === null)) return null;
	const os = rest as (readonly string[])[];
	if (f.length === 0 && os.every((l) => l.length === 0)) return [];
	const out = [...new Set(f)].filter((x) => os.every((l) => l.includes(x)));
	return out.length > 0 ? out : null;
};
const tiersOf = (rd: T.Reading, f: T.RequestFacts): string[] | null => {
	const c = rd.controls.service_tier;
	return c.support === "unsupported"
		? []
		: c.support !== "supported" || c.options === null
			? null
			: [...new Set(c.options.filter((o) => match(o.when, f) === true).map((o) => o.value))].sort();
};

export function combineRoute(
	cat: T.ReadingsCatalog,
	accounts: readonly T.RouteAccount[],
	opts: CombineRouteOptions,
): T.RouteEstimate {
	const genAt = cat.snapshot?.generated_at ?? null,
		client = opts.client ?? null,
		cs: Cand[] = [];
	const addUnk = () => cs.push({ ref: null, ev: null, rd: null, tiers: null, i: cs.length });
	for (const { forecast: f } of accounts) {
		const refs = !f ? [] : f.answered.length > 0 ? [...new Set(f.answered)] : f.expected !== null ? [f.expected] : [];
		if (!f || refs.length === 0) {
			addUnk();
			continue;
		}
		for (const ref of refs) {
			const rd = genAt ? cat.lookup(ref) : undefined;
			if (!rd || !genAt) {
				addUnk();
				continue;
			}
			const cf: Record<string, unknown> = { ...opts.facts, billing_mode: f.billing_mode ?? undefined };
			let unk = false;
			if (cf.api === "messages" && opts.claudeBlock) {
				const cb = forecastClaudeBlock(f, opts.claudeBlock);
				unk = cb.unknown_rewrite;
				if (!unk && cb.cache_hint !== undefined) cf.cache_hint = cb.cache_hint;
			} else if (f.adds === null) unk = true;
			else if (f.adds["cache.retention"] && (cf.cache_hint == null || cf.cache_hint === "none"))
				cf.cache_hint = f.adds["cache.retention"];
			cs.push({
				ref,
				ev: evaluateReading(rd, cf, genAt, client, unk),
				rd,
				tiers: tiersOf(rd, normalizeFacts(cf)),
				i: cs.length,
			});
		}
	}
	const cmpOptDesc = (a: number | null, b: number | null, nullFirst: boolean) =>
		a === b ? 0 : a === null ? (nullFirst ? -1 : 1) : b === null ? (nullFirst ? 1 : -1) : b - a;
	const win =
		cs.length > 0 && cs.every((c) => c.ev !== null && c.ev.price[0] !== null)
			? [...cs].sort(
					(a, b) =>
						b.ev!.price[0]! - a.ev!.price[0]! ||
						cmpOptDesc(a.ev!.price[1], b.ev!.price[1], false) ||
						compareCodePoints(a.ref!, b.ref!) ||
						cmpOptDesc(a.ev!.price[3], b.ev!.price[3], true) ||
						a.i - b.i,
				)[0]!
			: null;
	const iw = smallest(cs.map((c) => c.ev?.limits.input_window ?? null)),
		mo = smallest(cs.map((c) => c.ev?.limits.max_output ?? null));
	const from_listing: ("input_window" | "max_output")[] = [];
	if (iw !== null && cs.some((c) => c.rd?.limit_notes.input_window.source === "listing"))
		from_listing.push("input_window");
	if (mo !== null && cs.some((c) => c.rd?.limit_notes.max_output.source === "listing"))
		from_listing.push("max_output");
	return {
		entries: [...new Set(cs.flatMap((c) => (c.ref ? [c.ref] : [])))],
		access: agreed(cs.map((c) => c.ev?.access ?? null)),
		billing: agreed(cs.map((c) => c.ev?.billing ?? null)),
		reference: win ? win.ev!.reference : null,
		price: win ? win.ev!.price : [null, null, null, null],
		input_window: iw,
		max_output: mo,
		retention_s: smallest(cs.map((c) => c.ev?.retention_s ?? null)),
		rely_on_s: smallest(cs.map((c) => c.ev?.rely_on_s ?? null)),
		effort_levels: intersect(cs.map((c) => c.ev?.registration.effort_levels ?? null)),
		effort_default: agreed(cs.map((c) => c.ev?.registration.effort_default ?? null)),
		effort_updates: agreed(cs.map((c) => c.ev?.registration.effort_updates ?? null)),
		input_kinds: intersect(cs.map((c) => c.ev?.registration.input_kinds ?? null)),
		service_tiers: agreed(cs.map((c) => c.tiers)),
		from_listing,
		ambiguous: cs.length > 1 || cs.some((c) => c.ref === null),
	};
}

export function priceSizeThresholds(readings: Iterable<T.Reading>): number[] {
	const out = new Set<number>();
	for (const r of readings)
		for (const row of r.pricing.rates.text)
			if (row.when.context_tokens_gt !== undefined) out.add(row.when.context_tokens_gt);
	return [...out].sort((a, b) => a - b);
}
