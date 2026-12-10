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
 * important has gone; one bare mark stands for all the errors cut to it). Then, from the most important down, a dropped part that fits again comes back, narrowest; and
 * then each part takes back the widest rendering that fits, until one cannot, so a less important part is never worded
 * more fully than a more important one could be. A line that does not fit even so keeps the countdown's narrowest, and
 * Pi cuts it.
 */
export function fitParts(parts: Part[], width: number): Array<number | undefined> {
	const chosen: Array<number | undefined> = parts.map(() => 0);
	const total = () => {
		let sum = 0;
		let count = 0;
		parts.forEach((part, i) => {
			const form = chosen[i];
			if (form === undefined) return;
			sum += formWidth(part.forms[form]);
			count++;
		});
		return sum + Math.max(0, count - 1) * SEPARATOR.length;
	};
	const narrowest = (i: number) => parts[i].forms.length - (parts[i].lastResort ? 2 : 1);
	// Lowest priority first; of two alike, the later one.
	const order = parts.map((_, i) => i).sort((a, b) => parts[a].priority - parts[b].priority || b - a);
	for (const i of order) {
		while (total() > width && (chosen[i] as number) < narrowest(i)) chosen[i] = (chosen[i] as number) + 1;
	}
	const bare = (i: number) => parts[i].lastResort === true && chosen[i] === parts[i].forms.length - 1;
	for (const i of order) {
		if (total() <= width) break;
		if (parts[i].lastResort) {
			// One bare mark stands for every error cut to it: the most important one's.
			parts.forEach((_, j) => {
				if (bare(j)) chosen[j] = undefined;
			});
			chosen[i] = parts[i].forms.length - 1;
		}
		if (total() > width && !parts[i].keep) chosen[i] = undefined;
	}
	const top = [...order].reverse();
	// More of the line beats longer wording: what fits again comes back first.
	for (const i of top) {
		if (chosen[i] !== undefined) continue;
		chosen[i] = narrowest(i);
		if (total() > width) chosen[i] = undefined;
	}
	for (const i of top) {
		const current = chosen[i];
		if (current === undefined) continue;
		for (let form = 0; form < current; form++) {
			chosen[i] = form;
			if (total() <= width) break;
			chosen[i] = current;
		}
		if (chosen[i] !== 0) break;
	}
	return chosen;
}
