/** A summary owns one transport permit until the stream settles, including failed or aborted attempts. */
import type { KeeperCodexHandle } from "./codex-sse.ts";
import {
	isGuarded,
	onlyPinned,
	PERMIT_NOT_TAKEN,
	summaryAttemptKey,
	type GuardedDispatchHandle,
	type GuardedDispatchOptions,
	type KeeperPinController,
	type SummaryAttemptInput,
} from "./keeper-pin.ts";

interface SummaryPermit {
	fetch: typeof fetch;
	guarded?: GuardedDispatchHandle;
	codexGuard?: KeeperCodexHandle;
	responsesGuard?: ReturnType<KeeperPinController["prepareResponses"]>;
	release(): void;
}

export function prepareSummaryPermit(
	controller: KeeperPinController | undefined,
	attempt: SummaryAttemptInput,
	options: Omit<GuardedDispatchOptions, "sessionId" | "reservation">,
	checkedFetch: typeof fetch,
	prepareCodex?: () => KeeperCodexHandle | { reason: string },
): SummaryPermit | { reason: string } {
	if (prepareCodex) {
		const codexGuard = prepareCodex();
		if ("reason" in codexGuard) return codexGuard;
		return { codexGuard, fetch: codexGuard.fetch, release: () => codexGuard.release() };
	}
	const eligibility = controller?.eligibility(options.model);
	if (controller && isGuarded(eligibility)) {
		if (!eligibility.ok) return { reason: eligibility.reason };
		const reserved = controller.acquireSummary(summaryAttemptKey(attempt));
		if (!reserved.ok) return { reason: "a guarded summary was already attempted for these messages in this session" };
		const guarded = controller.prepareGuarded({
			...options,
			sessionId: attempt.sessionId,
			reservation: reserved.reservation,
		});
		if (onlyPinned(options.model.api) && !guarded.outcome().registered) {
			guarded.release();
			return { reason: PERMIT_NOT_TAKEN };
		}
		return { guarded, fetch: guarded.fetch, release: () => guarded.release() };
	}
	if (onlyPinned(options.model.api)) return { reason: PERMIT_NOT_TAKEN };
	if (controller && eligibility?.mode === "unpinned_responses") {
		const responsesGuard = controller.prepareResponses(checkedFetch, options.onKeeperOutcome);
		return { responsesGuard, fetch: responsesGuard.fetch, release: () => responsesGuard.release() };
	}
	return { fetch: checkedFetch, release: () => {} };
}
