// Fitting the footer's line to the terminal's width: which rendering of each part is shown, and which is dropped.
import { visibleWidth } from "@earendil-works/pi-tui";

/** Pi's theme colours, by what a piece says. A piece without one keeps the footer's own colour. */
export type Tone = "dim" | "muted" | "warning";
export interface Segment {
	text: string;
	tone?: Tone;
}
export type Form = Segment[];
/**
 * One piece of the line, in its renderings from the widest to the narrowest. `keep`: never dropped. `lastResort`: the
 * narrowest rendering (an error's bare mark) is used only where the part would otherwise be dropped.
 */
export interface Part {
	forms: Form[];
	priority: number;
	keep?: boolean;
	lastResort?: boolean;
}

export const SEPARATOR = " · ";

const formWidth = (form: Form) => form.reduce((sum, piece) => sum + visibleWidth(piece.text), 0);

/**
 * Which rendering of each part fits `width` columns (undefined: dropped). The least important parts are narrowed first,
 * all the way, then the least important are dropped (an error is cut to its bare mark instead, once everything less
 * important has gone; one bare mark stands for all the errors cut to it). Then, from the most important down, a dropped
 * part that fits again comes back, narrowest; and then each part takes back the widest rendering that fits, until one
 * cannot, so a less important part is never worded more fully than a more important one could be. A line that does not
 * fit even so keeps the countdown's narrowest, and Pi cuts it.
 */
export function fitParts(parts: Part[], width: number): Array<number | undefined> {
	const chosen: Array<number | undefined> = parts.map(() => 0);
	const lineWidth = () => {
		let sum = 0;
		let shown = 0;
		parts.forEach((part, index) => {
			const form = chosen[index];
			if (form === undefined) return;
			sum += formWidth(part.forms[form]);
			shown++;
		});
		return sum + Math.max(0, shown - 1) * SEPARATOR.length;
	};
	const narrowest = (index: number) => parts[index].forms.length - (parts[index].lastResort ? 2 : 1);
	const bareMark = (index: number) => parts[index].forms.length - 1;
	const isBare = (index: number) => parts[index].lastResort === true && chosen[index] === bareMark(index);
	// Lowest priority first; of two alike, the later one.
	const byPriority = parts
		.map((_, index) => index)
		.sort((first, second) => parts[first].priority - parts[second].priority || second - first);
	// Narrow, least important first.
	for (const index of byPriority) {
		while (lineWidth() > width && (chosen[index] as number) < narrowest(index)) {
			chosen[index] = (chosen[index] as number) + 1;
		}
	}
	// Drop, least important first; an error is cut to its bare mark instead.
	for (const index of byPriority) {
		if (lineWidth() <= width) break;
		if (parts[index].lastResort) {
			// One bare mark stands for every error cut to it: the most important one's.
			parts.forEach((_, other) => {
				if (isBare(other)) chosen[other] = undefined;
			});
			chosen[index] = bareMark(index);
		}
		if (lineWidth() > width && !parts[index].keep) chosen[index] = undefined;
	}
	const mostImportantFirst = [...byPriority].reverse();
	// More of the line beats longer wording: what fits again comes back first.
	for (const index of mostImportantFirst) {
		if (chosen[index] !== undefined) continue;
		chosen[index] = narrowest(index);
		if (lineWidth() > width) chosen[index] = undefined;
	}
	// Then each part takes back the widest rendering that fits, until one cannot.
	for (const index of mostImportantFirst) {
		const current = chosen[index];
		if (current === undefined) continue;
		for (let form = 0; form < current; form++) {
			chosen[index] = form;
			if (lineWidth() <= width) break;
			chosen[index] = current;
		}
		if (chosen[index] !== 0) break;
	}
	return chosen;
}
