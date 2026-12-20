import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { contextEdits, historyRows, isRecallMessage } from "./history-text.ts";
import { isRecord } from "./utils.ts";

export const PAGE_CHARS = 6000;

type Reference = { ref: number; entryId: string; offset: number; editId?: string };

// Each checkpoint adds only its new locations. An old number never changes
// meaning, even if the intervening handoffs no longer mention it.
export function branchReferences(branch: SessionEntry[]): Map<number, Reference> {
	const refs = new Map<number, Reference>();
	const positions = new Map<string, number>();
	for (const [i, entry] of branch.entries()) {
		positions.set(entry.id, i);
		if (entry.type !== "compaction" || !isRecord(entry.details) || !Array.isArray(entry.details.references)) continue;
		const cut = positions.get(entry.firstKeptEntryId);
		if (cut === undefined) continue;
		for (const item of entry.details.references) {
			if (!isRecord(item)) continue;
			const { ref, entryId, offset, editId } = item;
			if (typeof ref !== "number" || !Number.isSafeInteger(ref) || ref < 1 || refs.has(ref)
				|| typeof entryId !== "string" || (positions.get(entryId) ?? cut) >= cut
				|| typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0
				|| (editId !== undefined && typeof editId !== "string")) continue;
			refs.set(ref, { ref, entryId, offset, editId });
		}
	}
	return refs;
}

// A model can group tags as [@3, @7] or [@3–@7]. Retain just the explicit
// endpoints. Expanding a range would invent citations for unrelated entries.
const TAGS = /\[@(\d+(?:[ \t,@–—-]+\d+)*)\]/g;

function tagNumbers(group: string): number[] {
	return (group.match(/\d+/g) ?? []).map(Number);
}

export function withoutTags(text: string): string {
	return text.replace(TAGS, "").trim();
}

// The rewrite sees only the draft. Validate its labels before resolve()
// assigns branch-local numbers, while both texts still use the same IDs.
export function validCitationRewrite(draft: string, revised: string): boolean {
	const refs = (text: string) => [...text.matchAll(TAGS)].flatMap(([, group]) => tagNumbers(group));
	const allowed = new Set(refs(draft));
	return !!withoutTags(revised) && refs(revised).every(ref => allowed.has(ref));
}

// Offsets use the same visible text as session_recall, including its role label.
// A heading inside a pasted script is not a section of the user's brief.
export function* headings(text: string) {
	let fence = "";
	for (const match of text.matchAll(/^ {0,3}(`{3,}|~{3,}|#{1,6}(?=[ \t]))(.*)$/gm)) {
		const marker = match[1];
		if (fence) {
			if (marker.startsWith(fence) && !match[2].trim()) fence = "";
		} else if (marker.startsWith("#")) {
			if (match[2].trim()) yield { title: match[0], offset: match.index, level: marker.length };
		} else if (marker.startsWith("~") || !match[2].includes("`")) {
			fence = marker;
		}
	}
}

export function sectionEnd(text: string, offset: number): number | undefined {
	let level = 0;
	for (const heading of headings(text)) {
		if (heading.offset === offset) level = heading.level;
		else if (heading.level <= level) return heading.offset;
	}
	return undefined;
}

export function createCitations(branch: SessionEntry[], firstKeptEntryId: string) {
	const prior = branchReferences(branch);
	const edits = contextEdits(branch);
	const cut = branch.findIndex(entry => entry.id === firstKeptEntryId);
	const sources = new Map<string, SessionEntry>();
	for (let i = 0; i < cut; i++) {
		const entry = branch[i];
		if (edits.get(entry.id)?.replacement === null) continue;
		if (entry.type === "message") {
			const message = entry.message;
			if (message.role === "assistant" && !message.content?.some(block => block.type === "text" && block.text.trim())) continue;
			if (isRecallMessage(message)) continue;
		} else if (entry.type !== "custom_message") continue;
		sources.set(entry.id, entry);
	}

	const locations = new Map<string, Reference>();
	const offered = new Map<number, Reference>();
	const documents = new Set<SessionEntry>();
	let high = 0;
	for (const ref of prior.values()) {
		high = Math.max(high, ref.ref);
		if (sources.has(ref.entryId) && edits.get(ref.entryId)?.id === ref.editId) {
			locations.set(`${ref.entryId}:${ref.offset}`, ref);
		}
	}
	let next = high;
	function tag(entryId: string, offset = 0): string {
		const entry = sources.get(entryId);
		if (!entry) return "";
		if (entry.type === "message" && entry.message.role === "user") documents.add(entry);
		const key = `${entryId}:${offset}`;
		let target = locations.get(key);
		if (!target) {
			target = { ref: ++next, entryId, offset, editId: edits.get(entryId)?.id };
			locations.set(key, target);
		}
		offered.set(target.ref, target);
		return `[@${target.ref}]`;
	}

	function previous(text: string): string {
		return text.replace(TAGS, (_, group: string) => tagNumbers(group).map(n => {
			const ref = prior.get(n);
			return ref && ref.editId === edits.get(ref.entryId)?.id ? tag(ref.entryId, ref.offset) : "";
		}).join(""));
	}

	// Only reopen user documents in the new turns or the preceding handoff.
	// The outline goes to the compressor, never into the resumed context.
	function sections(): string {
		return historyRows([...documents], edits).flatMap(row => {
			if (row.text.length <= PAGE_CHARS) return [];
			const lines = [...headings(row.text)].map(({ title, offset }) => `${tag(row.id, offset)} ${title}`);
			return lines.length ? [`Original user sections, ${tag(row.id)}:\n` + lines.join("\n")] : [];
		}).join("\n\n");
	}

	function resolve(draft: string) {
		const added = new Map<number, Reference>();
		const summary = draft.replace(TAGS, (_marker, group: string) => {
			const labels = new Set<string>();
			for (const n of tagNumbers(group)) {
				const target = offered.get(n);
				if (!target) continue;
				if (target.ref > high && !added.has(target.ref)) {
					added.set(target.ref, { ...target, ref: high + added.size + 1 });
				}
				labels.add(`[@${added.get(target.ref)?.ref ?? target.ref}]`);
			}
			return [...labels].join("");
		}).trim();
		return { summary, references: [...added.values()] };
	}
	return { tag, previous, sections, resolve };
}
