/**
 * One-time startup adoption of the legacy `written` map stored in `cache-keeper-models.json` by versions <= 0.12.4
 * (replaced by `cache-keeper-overrides.json` in 0.13.0 without carrying entries over).
 *
 * Planned removal: after 2027-06-30 (~6 months after v0.13.0). Removing this migration deletes this file and its
 * single call in `index.ts`.
 *
 * Keeps `version: 1` in `cache-keeper-overrides.json` so concurrent windows on 0.13-0.16 do not discard the record.
 */
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { isPlainObject } from "./cached-request.ts";
import { settingsPath, withSettingsLock } from "./config.ts";
import {
	overridesStatePath,
	ownedIn,
	readModelsFile,
	readRecord,
	saveWrittenOverrides,
	SLOTS,
	type Json,
	type WrittenMap,
} from "./models-overrides.ts";

export const legacyRecordPath = (agentDir: string) => join(agentDir, "cache-keeper-models.json");

/**
 * Adopt legacy ownership records from `cache-keeper-models.json` into `cache-keeper-overrides.json`.
 *
 * - Fast path: returns without taking a lock when `cache-keeper-models.json` does not exist.
 * - Takes Pi's settings lock before reading or writing.
 * - Never modifies `models.json`; adopts only values still present verbatim in `models.json` (`ownedIn`).
 * - Current `cache-keeper-overrides.json` wins for any slot it already names.
 * - Starts with an empty current record ONLY when `cache-keeper-overrides.json` does not exist (`ENOENT`);
 *   on any other I/O, parse, shape, or version error, aborts cleanly and leaves both files untouched.
 * - Writes `cache-keeper-overrides.json` atomically (`0600`, `version: 1`) before removing `cache-keeper-models.json`,
 *   so interruption between write and unlink repeats idempotently on the next start.
 */
export function adoptLegacyRecord(agentDir: string): void {
	const path = legacyRecordPath(agentDir);
	if (!existsSync(path)) return;
	try {
		withSettingsLock(settingsPath(agentDir), () => {
			const legacy = readRecord(path);
			if (legacy.status !== "ok") return;
			const { providers } = readModelsFile(agentDir);
			const current = readRecord(overridesStatePath(agentDir));
			if (current.status === "error") return;
			const written: WrittenMap = current.status === "ok" ? current.written : {};
			let adopted = false;
			for (const [provider, models] of Object.entries(legacy.written)) {
				const node =
					isPlainObject(providers) && Object.hasOwn(providers, provider) ? providers[provider] : undefined;
				const overrides = isPlainObject(node) ? node.modelOverrides : undefined;
				if (!isPlainObject(overrides) || !isPlainObject(models)) continue;
				const hasProvider = Object.hasOwn(written, provider);
				const existingProvider = hasProvider ? written[provider] : undefined;
				if (hasProvider && !isPlainObject(existingProvider)) continue;
				for (const [id, theirs] of Object.entries(models)) {
					if (!Object.hasOwn(overrides, id)) continue;
					const owned = ownedIn(overrides[id], theirs);
					const hasModel = existingProvider !== undefined && Object.hasOwn(existingProvider, id);
					const existingModel = hasModel ? existingProvider[id] : undefined;
					if (hasModel && !isPlainObject(existingModel)) continue;
					for (const slot of SLOTS) {
						const value = slot.get(owned);
						if (value === undefined || (existingModel !== undefined && slot.get(existingModel) !== undefined)) {
							continue;
						}
						slot.set(((written[provider] ??= {})[id] ??= {}) as Json, value);
						adopted = true;
					}
				}
			}
			if (adopted) saveWrittenOverrides(agentDir, written);
			rmSync(path, { force: true });
		});
	} catch {
		// models.json is not plain JSON, I/O failed, or another window holds the lock: leave both files for the next start.
	}
}
