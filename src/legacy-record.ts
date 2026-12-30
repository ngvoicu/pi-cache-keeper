/**
 * One-time startup adoption of the legacy `written` map stored in `cache-keeper-models.json` by versions <= 0.12.4
 * (replaced by `cache-keeper-overrides.json` in 0.13.0 without carrying entries over).
 *
 * Planned removal: after 2027-06-30 (~6 months after v0.13.0). Removing this migration deletes this file and its
 * calls in `index.ts` and `catalog-sync.ts`.
 *
 * Keeps `version: 1` in `cache-keeper-overrides.json` so concurrent windows on 0.13-0.16 do not discard the record.
 */
import { existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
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

export type LegacyAdoptionStatus = "absent" | "adopted" | "failed";

export const legacyRecordPath = (agentDir: string) => join(agentDir, "cache-keeper-models.json");
export const hasLegacyRecord = (agentDir: string) => existsSync(legacyRecordPath(agentDir));
export const legacyRecordLabel = (agentDir: string) => {
	const path = legacyRecordPath(agentDir);
	return path.startsWith(homedir()) ? `~${path.slice(homedir().length)}` : path;
};

/**
 * Adopt legacy ownership records from `cache-keeper-models.json` into `cache-keeper-overrides.json`.
 *
 * **Precondition:** the caller ALREADY holds Pi's settings lock (`withSettingsLock(settingsPath(agentDir), ...)`).
 *
 * - Returns `"absent"` when `cache-keeper-models.json` does not exist (`ENOENT`).
 * - Returns `"adopted"` once matching entries have been saved (when any) and `cache-keeper-models.json` removed.
 * - Returns `"failed"` on any read, parse, shape, malformed `written` entry, version, or save error, leaving both
 *   `cache-keeper-overrides.json` and `cache-keeper-models.json` untouched on disk; if removing
 *   `cache-keeper-models.json` fails after the atomic save, the updated `cache-keeper-overrides.json` stays valid
 *   and a retry converges identically.
 * - Never modifies `models.json`; adopts only values still present verbatim in `models.json` (`ownedIn`).
 * - Current `cache-keeper-overrides.json` wins for any slot it already names.
 * - Writes `cache-keeper-overrides.json` atomically (`0600`, `version: 1`) strictly before removing
 *   `cache-keeper-models.json`, so interruption between write and unlink repeats idempotently.
 */
export function adoptLegacyRecordLocked(agentDir: string): LegacyAdoptionStatus {
	const path = legacyRecordPath(agentDir);
	const legacy = readRecord(path);
	if (legacy.status === "missing") return "absent";
	if (legacy.status === "error") return "failed";
	try {
		const { providers } = readModelsFile(agentDir);
		const current = readRecord(overridesStatePath(agentDir));
		if (current.status === "error") return "failed";
		const written: WrittenMap = current.status === "ok" ? current.written : {};
		let adopted = false;
		for (const [provider, models] of Object.entries(legacy.written)) {
			const node = isPlainObject(providers) && Object.hasOwn(providers, provider) ? providers[provider] : undefined;
			const overrides = isPlainObject(node) ? node.modelOverrides : undefined;
			if (!isPlainObject(overrides)) continue;
			const existingProvider = Object.hasOwn(written, provider) ? written[provider] : undefined;
			for (const [id, theirs] of Object.entries(models)) {
				if (!Object.hasOwn(overrides, id)) continue;
				const owned = ownedIn(overrides[id], theirs);
				const existingModel =
					existingProvider !== undefined && Object.hasOwn(existingProvider, id) ? existingProvider[id] : undefined;
				for (const slot of SLOTS) {
					const value = slot.get(owned);
					if (value === undefined || (existingModel !== undefined && slot.get(existingModel) !== undefined)) {
						continue;
					}
					if (!Object.hasOwn(written, provider)) written[provider] = {};
					const providerBucket = written[provider]!;
					if (!Object.hasOwn(providerBucket, id)) providerBucket[id] = {};
					const modelBucket = providerBucket[id]!;
					slot.set(modelBucket as Json, value);
					adopted = true;
				}
			}
		}
		if (adopted) saveWrittenOverrides(agentDir, written);
		rmSync(path, { force: true });
		return "adopted";
	} catch {
		return "failed";
	}
}

/**
 * Startup entry point: acquires Pi's settings lock once around `adoptLegacyRecordLocked(agentDir)`.
 * Fast-paths without locking when `cache-keeper-models.json` does not exist; never throws so Pi startup cannot fail.
 */
export function adoptLegacyRecord(agentDir: string): LegacyAdoptionStatus {
	if (!hasLegacyRecord(agentDir)) return "absent";
	try {
		return withSettingsLock(settingsPath(agentDir), () => adoptLegacyRecordLocked(agentDir));
	} catch {
		return "failed";
	}
}
