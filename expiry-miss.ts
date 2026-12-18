/**
 * Compacting before expiry on a format whose answers show only that the cache was used ("use", compact-policy.ts) is
 * timed by the lifetime providers.dev publishes, whatever its source, and no answer confirms that lifetime. A summary
 * this extension timed by it whose answer read nothing from the cache shows the lifetime did not hold on that route:
 * none is timed there again for the rest of the session. That bounds what a lifetime that is too long can cost to one
 * full-price summary per session and route. Claude Messages ("tier": the answer confirms the lifetime written) is not
 * read here.
 */
import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import { adapterOf } from "./compact-policy.ts";

export const EXPIRY_MISSED =
	"the last timed summary read nothing from the cache: the published lifetime did not hold here";

/** The route a miss is held to: the model as `provider/id`. */
const routeOf = (model: Pick<Model<Api>, "provider" | "id">) => `${model.provider}/${model.id}`;

/**
 * Note a timed summary's answer: on a "use" format, one that reports its prompt with nothing read from the cache blocks
 * compacting before expiry on its route for the session. An answer that reports no usage tells nothing and notes nothing.
 */
export function noteExpiryAnswer(
	misses: Set<string>,
	model: Pick<Model<Api>, "provider" | "id" | "api">,
	usage: Pick<Usage, "input" | "cacheRead" | "cacheWrite"> | undefined,
): void {
	if (adapterOf(model.api)?.wire !== "use" || !usage) return;
	if (usage.cacheRead === 0 && usage.input + usage.cacheWrite > 0) misses.add(routeOf(model));
}

/** Why compacting before expiry is blocked on `model`'s route for the rest of the session, or undefined. */
export const expiryMissOf = (misses: ReadonlySet<string>, model: Pick<Model<Api>, "provider" | "id">) =>
	misses.has(routeOf(model)) ? EXPIRY_MISSED : undefined;
