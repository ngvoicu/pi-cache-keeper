/** User-facing results of a model data refresh, including partially successful mixed sessions. */
import { DATA_SOURCE, modelsPathLabel } from "./models-overrides.ts";
import { DataNotApplied, type DataSummary } from "./state-types.ts";

export class GatewayReadingsUnread extends Error {
	constructor(reason = "pi-provimux holds none of its gateway's readings (/v1/provimux/readings/v3/) yet") {
		super(reason);
	}
}

export function successNotice(summary: DataSummary, agentDir: string): string {
	const models =
		summary.models > 0
			? `${summary.models} model${summary.models === 1 ? "" : "s"} updated in ${modelsPathLabel(agentDir)}`
			: `no model's values changed in ${modelsPathLabel(agentDir)}`;
	const providers =
		summary.providers.length > 0
			? `Provider data changed for ${summary.providers.join(", ")}.`
			: "Provider data is unchanged.";
	const matches = summary.matchChanged ? "\nThe Pi provider match changed." : "";
	const current = summary.current ? `\nThis model:\n${summary.current}` : "";
	return `Model data from ${DATA_SOURCE}: ${models}\n${providers}${matches}${current}\nRestart Pi to use them`;
}

export function failureNotice(error: unknown, agentDir: string): string {
	if (error instanceof AggregateError) return error.errors.map((e) => failureNotice(e, agentDir)).join("\n");
	const message = error instanceof Error ? error.message : String(error);
	if (error instanceof DataNotApplied) {
		return error.stage === "not saved"
			? `pi-cache-keeper fetched the model data from providers.dev but could not save it: ${message}. /cache-keeper-refresh tries again.`
			: `pi-cache-keeper fetched and saved the model data from providers.dev but could not update ${modelsPathLabel(agentDir)}: ${message}. /cache-keeper-refresh tries again.\nRestart Pi to use them`;
	}
	const source = error instanceof GatewayReadingsUnread ? "the Provimux gateway" : "providers.dev";
	return `pi-cache-keeper could not fetch the model data from ${source}: ${message}. The data fetched before stays in use; /cache-keeper-refresh tries again.`;
}
