import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionContext, ProviderStreamEvent } from "@earendil-works/pi-coding-agent";
import { isPlainObject } from "./cached-request.ts";
import { correctWriteCost, directWriteRequest, isDirectOpenAI, writeEvidence } from "./direct-write-cost.ts";
import type { KeeperState } from "./profile-state.ts";
import type { RouteReader } from "./route-reader.ts";
import type { CapturedRequest } from "./state-types.ts";

/** One session's ordinary request and its terminal responses, consumed at assistant message_end. */
export function directWriteTracker(state: KeeperState, routes: RouteReader) {
	// Only the transcript-backed request can own a correction. The warmer shares raw stream hooks.
	let direct: ReturnType<typeof directWriteRequest>;
	const responses = new Map<string, ReturnType<typeof writeEvidence>>();
	const clear = () => {
		direct = undefined;
		responses.clear();
	};
	const nativeKey = (ctx: ExtensionContext) => {
		const { model, modelRegistry } = ctx;
		if (!state.config.modelData || !model || !isDirectOpenAI(model) || routes.isGatewayProvider(model.provider))
			return false;
		try {
			return (
				modelRegistry.isUsingOAuth(model) === false &&
				!modelRegistry.getRegisteredProviderConfig?.(model.provider) &&
				!modelRegistry.getRegisteredNativeProvider?.(model.provider)
			);
		} catch {
			return false;
		}
	};

	function capture(ctx: ExtensionContext, request: CapturedRequest) {
		if (!nativeKey(ctx)) return;
		const { model } = request;
		direct = directWriteRequest(
			routes.catalog(model.provider),
			routes.routeOf(model, undefined, () => false),
			request,
		);
	}
	function observe(event: ProviderStreamEvent) {
		if (
			!direct ||
			event.provider !== "openai" ||
			event.api !== "openai-responses" ||
			event.model !== direct.route.pi_model
		)
			return;
		const data = event.data;
		if (
			!isPlainObject(data) ||
			(data.type !== "response.completed" &&
				data.type !== "response.incomplete" &&
				data.type !== "response.failed") ||
			!isPlainObject(data.response)
		)
			return;
		const id = data.response.id;
		// A second terminal for the same ID makes its evidence ambiguous.
		if (typeof id === "string" && id.trim())
			responses.set(id, responses.has(id) ? undefined : writeEvidence(event, direct));
	}

	function take(ctx: ExtensionContext, message: AssistantMessage) {
		const request = direct;
		const evidence = message.responseId ? responses.get(message.responseId) : undefined;
		clear();
		if (
			!request ||
			!evidence ||
			request.sentSeq !== state.captured?.sentSeq ||
			state.captured.answeredAt !== undefined ||
			ctx.model?.id !== request.route.pi_model ||
			!nativeKey(ctx)
		)
			return;
		return correctWriteCost(request, evidence, message);
	}
	return { capture, observe, take, clear };
}
