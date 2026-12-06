import {
	type AccountForecast,
	type AnsweredAttempt,
	type ClaudeTtl,
	type ControlOption,
	type DateRange,
	type Instant,
	type Meta,
	type One,
	PROVIDER_RE,
	type ProviderReadings,
	REQUEST_OPTIONS,
	type Reading,
	type Ref,
	type RequestOption,
	type Rule,
	type Snapshot,
	type UtcWindow,
	type When,
	type WriteTokens,
} from "./types.ts";

type S = string;
type V = (v: unknown) => boolean;

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const INST_RE = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?Z$/;

export const isObj = (v: unknown): v is Record<S, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export const isStr = (v: unknown): v is S => typeof v === "string" && v.length > 0;
export const isNonNegInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
export const isProviderId = (v: unknown): v is S => typeof v === "string" && PROVIDER_RE.test(v);
export const isClaudeTtl = (v: unknown): v is ClaudeTtl => v === "5m" || v === "1h";
export const isRequestOption = (v: unknown): v is RequestOption =>
	typeof v === "string" && (REQUEST_OPTIONS as readonly S[]).includes(v);

export function splitRef(ref: S): { provider: S; model: S } | null {
	const i = ref.indexOf("/");
	return i > 0 && i < ref.length - 1 && PROVIDER_RE.test(ref.slice(0, i))
		? { provider: ref.slice(0, i), model: ref.slice(i + 1) }
		: null;
}
export const isRef = (v: unknown): v is Ref => typeof v === "string" && splitRef(v) !== null;

export function isDay(v: unknown): v is S {
	const m = typeof v === "string" ? DAY_RE.exec(v) : null;
	if (!m) return false;
	const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
	if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
	const dt = new Date(0);
	dt.setUTCFullYear(y, mo - 1, d);
	return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

export const isInstant = (v: unknown): v is Instant => {
	const m = typeof v === "string" ? INST_RE.exec(v) : null;
	return !!m && isDay(m[1]) && Number(m[2]) <= 23 && Number(m[3]) <= 59 && Number(m[4]) <= 59;
};

export function instantKey(at: S): S {
	const [w, f = ""] = at.slice(0, -1).split(".");
	return `${w!.length === 16 ? `${w}:00` : w}.${f.replace(/0+$/, "")}`;
}

export function structuralKey(v: unknown): S {
	if (Array.isArray(v)) return `[${v.map(structuralKey).join(",")}]`;
	if (isObj(v))
		return `{${Object.entries(v)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
			.map(([k, x]) => `${JSON.stringify(k)}:${structuralKey(x)}`)
			.join(",")}}`;
	return JSON.stringify(v);
}

const pos = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const bool = (v: unknown): v is boolean => typeof v === "boolean";
const mon: V = (v) => v === null || (typeof v === "number" && Number.isFinite(v) && v >= 0);
const pnum: V = (v) => v === null || (typeof v === "number" && Number.isFinite(v) && v > 0);
const q =
	(f: V): V =>
	(v) =>
		v === null || f(v);
const a =
	(f: V, min = 0): V =>
	(v) =>
		Array.isArray(v) && v.length >= min && v.every(f);
const r =
	(f: V): V =>
	(v) =>
		isObj(v) && Object.entries(v).every(([k, x]) => isStr(k) && f(x));
const e =
	(...xs: readonly unknown[]): V =>
	(v) =>
		xs.includes(v);
const o = (spec: Record<S, V>, closed = true): V => {
	const es = Object.entries(spec);
	return (v) =>
		isObj(v) &&
		(!closed || Object.keys(v).length === es.length) &&
		es.every(([k, f]) => Object.hasOwn(v, k) && f(v[k]));
};
const p = (spec: Record<S, V>): V => o(spec, false);
const json: V = (v) =>
	v === null ||
	bool(v) ||
	typeof v === "string" ||
	(typeof v === "number" && Number.isFinite(v)) ||
	(Array.isArray(v) && v.every(json)) ||
	(isObj(v) && Object.values(v).every(json));
const qStr = q(isStr),
	qNn = q(isNonNegInt),
	qPos = q(pos),
	qBool = q(bool),
	strs = a(isStr),
	qStrs = q(strs),
	qDay = q(isDay),
	qRef = q(isRef);

const srcV = e("measured", "providers.dev", "provider-docs", "models.dev", "pi.dev", "listing");
const drV: V = (v) =>
	o({ from: qDay, until: qDay })(v) &&
	((v as DateRange).from !== null || (v as DateRange).until !== null) &&
	((v as DateRange).from === null ||
		(v as DateRange).until === null ||
		(v as DateRange).from! < (v as DateRange).until!);
const uwV: V = (v) =>
	o({
		days: a((d) => pos(d) && d <= 7, 1),
		start: (n) => isNonNegInt(n) && n <= 1439,
		end: (n) => pos(n) && n <= 1440,
	})(v) &&
	(v as UtcWindow).start < (v as UtcWindow).end &&
	new Set((v as UtcWindow).days).size === (v as UtcWindow).days.length;
const WSPEC: Record<S, V> = {
	billing_mode: isStr,
	api: isStr,
	service_tier: isStr,
	batch: bool,
	context_tokens_gt: isNonNegInt,
	region: isStr,
	cache_hint: isStr,
	request_option: isRequestOption,
	utc_window: uwV,
	date_range: drV,
};
const whenV: V = (v) =>
	isObj(v) && Object.entries(v).every(([k, x]) => Object.hasOwn(WSPEC, k) && (x === undefined || WSPEC[k]!(x)));

const predKey = (w: When): S => {
	const c: Record<S, unknown> = {};
	for (const [k, v] of Object.entries(w)) if (v !== undefined) c[k] = v;
	if (w.utc_window) c.utc_window = { ...w.utc_window, days: [...w.utc_window.days].sort((x, y) => x - y) };
	return structuralKey(c);
};

const tbl =
	(val: V): V =>
	(v) => {
		if (!Array.isArray(v)) return false;
		const seen = new Set<S>(),
			batches = new Map<S, boolean>();
		for (let i = 0; i < v.length; i++) {
			if (!o({ when: whenV, value: val })(v[i])) return false;
			const w = (v[i] as Rule<unknown>).when,
				k = predKey(w);
			if (seen.has(k) || (k === "{}" && i !== v.length - 1)) return false;
			seen.add(k);
			if (w.batch !== undefined) {
				const { batch, ...sc } = w,
					pk = predKey(sc);
				if (batches.has(pk) && batches.get(pk) !== batch) return false;
				batches.set(pk, batch);
			}
		}
		return true;
	};

const cardV = o({ input: mon, output: mon, cache_read: mon, cache_write: r(mon) });
const ratesV: V = (v) =>
	o({
		text: tbl(q(cardV)),
		other: a(o({ meter: isStr, currency: qStr, unit: qStr, per: pnum, rates: tbl(mon) })),
		withheld: a(o({ meter: isStr, when: whenV, reason: e("unsupported_condition"), fields: a(isStr, 1) })),
	})(v);
const refV: V = (v) =>
	(isObj(v) &&
		v.status === "known" &&
		Object.hasOwn(v, "ref") &&
		isRef(v.ref) &&
		Object.keys(v).every((k) => k === "status" || k === "ref" || k === "rates") &&
		(v.rates === undefined || ratesV(v.rates))) ||
	o({ status: e("unknown"), ref: e(null), reason: e("not_listed", "no_api_model", "not_established", "unpriced") })(v);
const modeV = o({ supported: qBool, min_tokens: qNn, max_breakpoints: qNn, targets: qStrs });
const apiV = o({
	effort_default: qStr,
	effort_updates: qBool,
	effort_levels: qStrs,
	cache: o({ implicit: modeV, explicit: modeV }),
});
const setV = o({
	location: e("header", "body", "query"),
	path: isStr,
	scope: e("request", "content_block"),
	value: json,
});
const ctrlV = (profs?: Record<S, unknown>): V =>
	o({
		support: e("supported", "unsupported", "unknown"),
		default: tbl(qStr),
		options: q(
			a(
				(x) =>
					o({ value: isStr, when: whenV, settings: a(setV), profile: qStr })(x) &&
					(!profs || (x as ControlOption).profile === null || Object.hasOwn(profs, (x as ControlOption).profile!)),
			),
		),
	});
const noteV = o({ source: q(srcV), date: qDay, at_least: bool, reason: qStr });
const limV = o({ context: qPos, input_cap: qPos, input_window: qPos, max_output: qPos });
const profV = p({ retention_s: qNn, rely_on_s: qNn, through: r(isNonNegInt) });
const cacheV = o({
	support: e("yes", "no", "unknown"),
	short_profile: qStr,
	long_profile: qStr,
	profiles: r(profV),
	regimes: tbl(qStr),
});
const pricingV = o({
	rates: ratesV,
	billing: tbl(q(e("per_use", "included"))),
	reference: q(refV),
	stamp: o({ source: q(srcV), date: qDay }),
	conditions: strs,
});
const offV = p({
	id: isStr,
	entry: q(o({ provider: isProviderId, model: isStr })),
	position: isNonNegInt,
	name: qStr,
	aliases: strs,
	variants: strs,
	input_modalities: qStrs,
	output_modalities: qStrs,
	reasoning: q(p({ supported: qBool, levels: qStrs })),
});
const readBase = p({
	provider: isProviderId,
	model: isStr,
	name: isStr,
	access: q(e("api", "subscription")),
	canonical_id: qStr,
	entry: bool,
	offers: a(offV),
	pi: a(o({ provider: isStr, sign_in: e("api_key", "login"), model: isStr })),
	limits: limV,
	limit_notes: o({ input_window: noteV, max_output: noteV }),
	modalities: o({ input: qStrs, output: qStrs }),
	recommended_api: qStr,
	apis: r(apiV),
	controls: o({ "cache.retention": isObj, service_tier: isObj }),
	cache: cacheV,
	pricing: pricingV,
});

function isValidReading(v: unknown, prov: S): boolean {
	if (!readBase(v)) return false;
	const rd = v as Reading,
		profs = rd.cache.profiles;
	if (rd.provider !== prov || (rd.recommended_api !== null && !Object.hasOwn(rd.apis, rd.recommended_api)))
		return false;
	if (
		[rd.cache.short_profile, rd.cache.long_profile, ...rd.cache.regimes.map((x) => x.value)].some(
			(id) => id !== null && !Object.hasOwn(profs, id),
		)
	)
		return false;
	return ctrlV(profs)(rd.controls["cache.retention"]) && ctrlV()(rd.controls.service_tier);
}

const snapV = o({ contract_version: e(2), dataset_version: isStr, generated_at: isInstant });
const metaV = p({
	contract_version: e(2),
	dataset_version: isStr,
	generated_at: isInstant,
	directory: o({
		providers: a(isProviderId),
		pi_routes: a(o({ pi_provider: isStr, api_key: q(a(isProviderId)), login: q(a(isProviderId)) })),
	}),
});
const wtV = o({ "5m": qNn, "1h": qNn });
const addsV: V = (v) =>
	v === null ||
	(isObj(v) &&
		Object.keys(v).every((k) => k === "cache.retention") &&
		(v["cache.retention"] === undefined || isClaudeTtl(v["cache.retention"])));
const fcV = o({
	gateway_protocol: e(3),
	account: isStr,
	model: isStr,
	answered: a(isRef),
	expected: qRef,
	adds: addsV,
	billing_mode: qStr,
});
const attV = o({
	gateway_protocol: e(3),
	request_id: isStr,
	attempt_id: isStr,
	account: isStr,
	entry: qRef,
	api: qStr,
	billing_mode: qStr,
	block_ttls: q(a(q(isClaudeTtl))),
	write_tokens: q(wtV),
});

const check = <T>(v: unknown, fn: V, label: S): T => {
	if (!fn(v)) throw new Error(`Invalid v2 ${label}`);
	return v as T;
};
export const parseWhen = (v: unknown): When => check(v, whenV, "When");
export const parseSnapshot = (v: unknown): Snapshot => check(v, snapV, "Snapshot");
export const parseMeta = (v: unknown): Meta => check(v, metaV, "Meta");
export const parseWriteTokens = (v: unknown): WriteTokens => check(v, wtV, "WriteTokens");
export const parseAccountForecast = (v: unknown): AccountForecast => check(v, fcV, "AccountForecast");
export const parseAnsweredAttempt = (v: unknown): AnsweredAttempt => check(v, attV, "AnsweredAttempt");

export function parseProviderReadings(v: unknown, expectedProvider?: S): ProviderReadings {
	const d = check<ProviderReadings>(
		v,
		o({ provider: isProviderId, listing: q(o({ basis: isStr, listed_at: qDay })), readings: Array.isArray }),
		"ProviderReadings",
	);
	if (
		(expectedProvider !== undefined && d.provider !== expectedProvider) ||
		!d.readings.every((x) => isValidReading(x, d.provider))
	)
		throw new Error("Invalid v2 ProviderReadings");
	const models = new Set<S>(),
		posSet = new Set<number>();
	let n = 0;
	for (const rd of d.readings) {
		if (models.has(rd.model)) throw new Error("Duplicate model");
		models.add(rd.model);
		for (const ofr of rd.offers) {
			if (posSet.has(ofr.position)) throw new Error("Duplicate offer position");
			posSet.add(ofr.position);
			n++;
		}
	}
	if (d.listing === null && n > 0) throw new Error("Offers without listing");
	for (let i = 0; i < n; i++) if (!posSet.has(i)) throw new Error("Non-contiguous offer positions");
	return d;
}

export function parseProviderReadingEnvelope(v: unknown, expectedProvider?: S): One<ProviderReadings> {
	const env = check<One<ProviderReadings>>(v, o({ meta: snapV, data: isObj }), "ProviderReadingEnvelope");
	parseProviderReadings(env.data, expectedProvider);
	return env;
}
