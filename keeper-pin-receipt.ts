/**
 * How a guarded answer is confirmed. Claude Messages: the `provimux_account` its one terminal `message_stop` carries,
 * read through Pi's `onProviderStreamEvent`, with the `provimux_billing_mode` the gateway stamps beside it (the
 * answer's own billing, read by `billing-watch.ts`). A pinned Responses send: the attributed `keeper_paid` outcome
 * pi-provimux reports from its `provimux_answered_attempt` receipt, which must name the pinned account, entry and
 * billing mode.
 */
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { KeeperTurnOutcome } from "./bridge-client.ts";
import { isPlainObject } from "./cached-request.ts";
import { isValidKeeperMarker } from "./keeper-pin-request.ts";
import { KEEPER_BILLING_FIELD, KEEPER_RECEIPT_FIELD, type KeeperReceiptSnapshot } from "./keeper-pin-wire.ts";
import type { TranslatedOperation } from "./shown-routes.ts";

export type ReceiptVerdict = { ok: true; marker: string } | { ok: false; reason: string };
type Ended = Pick<AssistantMessage, "stopReason" | "errorMessage"> | undefined;

/** The pin a guarded send left with: the account, the entry and the billing mode it was quoted at. */
export interface SentPin {
	readonly marker: string;
	readonly operation?: TranslatedOperation;
	readonly entry: string;
	readonly billingMode: string | null;
}

/** Why a guarded stream did not end as an answer, or undefined where it did. */
function unended(response: Ended, aborted: boolean): string | undefined {
	if (aborted || !response || response.stopReason === "aborted")
		return "guarded keeper stream was aborted before terminal confirmation";
	if (response.stopReason === "error") return response.errorMessage ?? "guarded keeper stream ended with an error";
	return undefined;
}

/**
 * The terminal `message_stop` receipt of a guarded Claude Messages stream: its account marker, and the billing mode the
 * first `message_stop` stamped (null where none was stamped: a gateway that stamps none, or an answer whose billing is not known).
 */
export function messageStopReceipt() {
	const receipt = {
		marker: null as string | null,
		billingMode: null as string | null,
		stopCount: 0,
		invalidated: false,
		errorEvent: undefined as string | undefined,
	};
	const onEvent = (data: unknown): void => {
		if (!isPlainObject(data)) return;
		const type = typeof data.type === "string" ? data.type : undefined;
		if (type === "error" || (Object.hasOwn(data, "error") && data.error !== undefined && data.error !== null)) {
			receipt.invalidated = true;
			receipt.errorEvent =
				isPlainObject(data.error) && typeof data.error.message === "string"
					? data.error.message
					: "stream error event";
		} else if (type === "message_stop") {
			receipt.stopCount++;
			const rawMarker = Object.hasOwn(data, KEEPER_RECEIPT_FIELD) ? data[KEEPER_RECEIPT_FIELD] : undefined;
			if (receipt.stopCount > 1 || (rawMarker !== undefined && !isValidKeeperMarker(rawMarker)))
				receipt.invalidated = true;
			else if (rawMarker !== undefined) receipt.marker = rawMarker;
			const rawBilling = data[KEEPER_BILLING_FIELD];
			if (receipt.stopCount === 1) receipt.billingMode = typeof rawBilling === "string" ? rawBilling : null;
		} else if (receipt.stopCount > 0 && type !== "ping") {
			receipt.invalidated = true;
		}
	};
	const verify = (response: Ended, aborted: boolean, sentMarker: string | undefined): ReceiptVerdict => {
		const notEnded = unended(response, aborted);
		if (notEnded) return { ok: false, reason: notEnded };
		if (receipt.invalidated) {
			return {
				ok: false,
				reason: receipt.errorEvent
					? `guarded keeper stream error: ${receipt.errorEvent}`
					: "guarded keeper stream received duplicate, malformed, or post-stop terminal data",
			};
		}
		if (receipt.stopCount !== 1 || !sentMarker || receipt.marker !== sentMarker) {
			return {
				ok: false,
				reason:
					receipt.marker === null
						? "guarded keeper response lacked a terminal provimux_account receipt on message_stop"
						: `guarded keeper receipt account (${receipt.marker}) did not match pinned account (${sentMarker ?? "none"})`,
			};
		}
		return { ok: true, marker: receipt.marker };
	};
	return { onEvent, verify, snapshot: (): KeeperReceiptSnapshot => ({ ...receipt }) };
}

/** Confirm a pinned Responses send by the attributed outcome pi-provimux reported for it. */
export function verifyKeeperOutcome(
	response: Ended,
	aborted: boolean,
	outcome: KeeperTurnOutcome | undefined,
	pin: SentPin | undefined,
): ReceiptVerdict {
	const notEnded = unended(response, aborted);
	if (notEnded) return { ok: false, reason: notEnded };
	if (outcome?.kind !== "attributed" || !pin) {
		return {
			ok: false,
			reason: `guarded keeper response carried no attributed provimux_answered_attempt receipt (${outcome?.kind === "unattributed" ? outcome.reason : "no outcome"})`,
		};
	}
	const { account, entry, billing_mode: billingMode } = outcome.receipt;
	if (account !== pin.marker)
		return {
			ok: false,
			reason: `guarded keeper receipt account (${account}) did not match pinned account (${pin.marker})`,
		};
	if (entry !== pin.entry)
		return {
			ok: false,
			reason: `guarded keeper receipt entry (${entry ?? "none"}) did not match pinned entry (${pin.entry})`,
		};
	if (pin.operation && outcome.receipt.api !== pin.operation) {
		const name = pin.operation === "chat-completions" ? "Chat Completions" : "GenerateContent";
		return { ok: false, reason: `guarded keeper receipt did not confirm the quoted ${name} operation` };
	}
	if (billingMode !== pin.billingMode) {
		return {
			ok: false,
			reason: `guarded keeper receipt billing mode (${billingMode ?? "none"}) did not match the quoted billing mode (${pin.billingMode ?? "none"})`,
		};
	}
	return { ok: true, marker: account };
}
