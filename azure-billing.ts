/** The live settings and outgoing HTTP checks shared by direct Azure refreshes and summaries. */
import type { Api, Model } from "@earendil-works/pi-ai";
import type { Payload } from "./cached-request.ts";
import { loadConfig } from "./config.ts";
import { REFUSED, type Quote, type DispatchInput } from "./dispatch.ts";
import { requestUrlOf } from "./keeper-pin-request.ts";
import { azureOrigin, resolveAzureRegion } from "./route-region.ts";
import type { Route } from "./shown-routes.ts";

/** Never use a last-known binding after a settings read fails. */
function liveBinding(agentDir: string, model: Model<Api>, payload?: Payload) {
	try {
		const result = resolveAzureRegion(model, payload, loadConfig(agentDir).azureRegions, process.env);
		if (result.kind === "bound") return { region: result.binding.region, azureBindingKey: result.binding.key };
		return { region: null, reason: result.kind === "conflict" ? result.reason : REFUSED.azureUnbound };
	} catch {
		return { region: null, reason: "cannot read cacheKeeper.azureRegions from settings.json" };
	}
}

export function azureBilling(
	agentDir: string,
	model: Model<Api>,
	route: Route,
	payload?: Payload,
	sent?: DispatchInput["expected"],
) {
	if (model.api !== "azure-openai-responses") return undefined;
	if (route.kind === "provimux") return { region: null, reason: REFUSED.azureUnbound };
	// Settlement belongs to the deployment checked at send, even if the user has since changed the settings.
	if (sent?.azureBindingKey && sent.region) return { region: sent.region, azureBindingKey: sent.azureBindingKey };
	return liveBinding(agentDir, model, payload);
}

/** Compare the actual URL and serialized body to the original quote on every fetch, including retries. */
export function azureSendRefusal(
	agentDir: string,
	model: Model<Api>,
	quote: Quote,
	input: Parameters<typeof fetch>[0],
	body?: Payload,
): string | undefined {
	const origin = azureOrigin(requestUrlOf(input));
	if (!origin || typeof body?.model !== "string" || `${origin}/${body.model}` !== quote.azureBindingKey)
		return REFUSED.regionChanged;
	const live = liveBinding(agentDir, model, body);
	return live.azureBindingKey === quote.azureBindingKey && live.region === quote.region
		? undefined
		: REFUSED.regionChanged;
}

/** A redirect would send outside the origin checked by the gate. */
export const fetchWithoutRedirect: typeof fetch = (input, init) =>
	globalThis.fetch(input, { ...init, redirect: "error" });
