import { getLatestCompactionEntry, type ExtensionAPI, type ExtensionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { branchReferences, PAGE_CHARS, sectionEnd } from "./compact-references.ts";
import { savedConstraints } from "./constraint-memory.ts";
import { contextEdits, historyRows, isRecallMessage } from "./history-text.ts";

function boundary(text: string, index: number): number {
	return (text.codePointAt(index - 1) ?? 0) > 0xffff ? index - 1 : index;
}

function pageEntry(text: string, offset: number, header: string, entryId?: string, until = text.length) {
	offset = boundary(text, offset);
	const end = boundary(text, Math.min(offset + PAGE_CHARS, until));
	const nextOffset = end < text.length ? end : undefined;
	const args = entryId ? `entryId=${entryId}` : "constraints=true";
	let body: string;
	if (offset >= text.length) {
		const label = entryId ? `entry ${entryId}` : header;
		body = `End of ${label} (${text.length} characters).`;
	} else {
		body = `${header} | chars ${offset}–${end} / ${text.length}\n${text.slice(offset, end)}`;
		if (nextOffset !== undefined) body += end === until
			? `\nNext section: ${args}, offset=${nextOffset}.`
			: `\nContinue with ${args}, offset=${nextOffset}.`;
	}
	return { content: [{ type: "text" as const, text: body }], details: { entryId, nextOffset } };
}

// Rank passages within each hit, so repeated words at the top of a long
// document cannot hide the section where the terms actually occur together.
function excerptStart(text: string, terms: string[], length: number, positions: number[]): number {
	if (text.length <= length) return 0;
	// A very long quoted phrase can straddle every window. Still show its start.
	let best = Math.min(text.length - length, ...positions.filter(at => at >= 0));
	let matches = 0, score = 0;
	// Adjacent terms can disambiguate a shared label such as "Phase 2".
	const clues = new Set([...terms, ...terms.slice(1).map((term, i) => terms[i] + " " + term)]);
	const stride = Math.floor(length / 3);
	for (let start = 0; ; start = Math.min(start + stride, text.length - length)) {
		const window = text.slice(start, start + length).toLocaleLowerCase();
		let hits = 0, density = 0, first = length;
		for (const term of clues) {
			let count = 0;
			const position = window.indexOf(term);
			if (position < 0) continue;
			first = Math.min(first, position);
			for (let at = position; at >= 0; at = window.indexOf(term, at + term.length)) count++;
			hits++;
			density += count / (count + 1.2);
		}
		if (hits > matches || (hits === matches && density > score)) {
			// Keep some context before the first hit and use the rest for what follows.
			best = Math.min(text.length - length, start + Math.max(0, first - stride));
			matches = hits;
			score = density;
		}
		if (start + length >= text.length) return best;
	}
}

// Pi assigns nested calls <parent>/<n>. The running script can include
// every search word. Old lookup receipts can even quote an obsolete cursor.
function searchHistory(branch: SessionEntry[], callId: string, toolName?: string, isError?: boolean) {
	const edits = contextEdits(branch);
	const filtered = toolName !== undefined || isError !== undefined;
	const nestedMatches = new Map<string, number>();
	const matches = (name: string, status: string) => (!toolName || name === toolName)
		&& (isError === undefined || status === (isError ? "error" : "ok"));
	const rows = historyRows(branch.filter(entry => {
		if (entry.type !== "message") return !filtered;
		const message = entry.message;
		if (message.role === "toolResult") {
			if (!toolName && isRecallMessage(message) && !(isError && message.isError)) return false;
			if (!filtered) return true;
			// A handled failure may be recorded inside a successful batch. A
			// context replacement hides nested provenance as well as its text.
			const nested = edits.has(entry.id) ? undefined : message.nestedCalls;
			const count = nested?.calls.filter(call => matches(call.name, call.status)).length ?? 0;
			if (count) nestedMatches.set(entry.id, count);
			return count > 0 || matches(message.toolName, message.isError ? "error" : "ok");
		}
		if (filtered) return false;
		return !(message.role === "assistant" && message.content?.some(block => block.type === "toolCall"
			&& (block.id === callId || callId.startsWith(`${block.id}/`))));
	}), edits);
	return { rows, nestedMatches };
}

export default function sessionRecall(pi: ExtensionAPI): void {
	const sync = (_event: unknown, ctx: ExtensionContext) => {
		const enabled = ctx.sessionManager.getBranch().some(entry => entry.type === "compaction");
		const active = pi.getActiveTools();
		if (enabled === active.includes("session_recall")) return;
		pi.setActiveTools(enabled ? [...active, "session_recall"] : active.filter(name => name !== "session_recall"));
	};
	pi.on("session_start", sync);
	pi.on("session_compact", sync);
	pi.on("session_tree", sync);
	pi.on("before_agent_start", sync);
	pi.registerTool({
		name: "session_recall",
		label: "Recall session history",
		exposure: "direct",
		defaultActive: false,
		promptGuidelines: ["Use session_recall to recover an earlier decision, correction, or exact wording omitted by compaction."],
		description: "Recall this branch's history before and after compaction. Use {ref} for a cited page, {entryId} for visible text, {query, role?} to search, {toolName, isError?} for tool receipts, or {constraints:true} for saved instructions. Later user corrections take precedence.",
		parameters: Type.Object({
			ref: Type.Optional(Type.Integer({ minimum: 1, description: "Number in a handoff citation [@n]. Opens the cited page of the original entry." })),
			query: Type.Optional(Type.String({ description: "Space-separated words or quoted phrases. Any match can return an entry." })),
			toolName: Type.Optional(Type.String({ description: "Exact tool name. Matches result entries including recorded nested calls. Query is optional." })),
			isError: Type.Optional(Type.Boolean({ description: "Filter tool receipts by failure (true) or success (false). With toolName, both must match the same call." })),
			entryId: Type.Optional(Type.String({ description: "Exact ID from a citation or search result." })),
			role: Type.Optional(Type.Enum(["user", "assistant", "toolResult", "custom", "compaction", "branch_summary"], { type: "string", description: "Filter query matches to one kind of entry." })),
			constraints: Type.Optional(Type.Boolean({ description: "Read the most recently saved user instructions on this branch." })),
			offset: Type.Optional(Type.Integer({ minimum: 0, description: "Use the next offset shown in the previous response. Search offsets count entries. Other offsets count characters." })),
		}, { additionalProperties: false }),
		async execute(callId, args, signal, _onUpdate, ctx) {
			const { query, role, toolName, isError, constraints, ref, offset = 0 } = args;
			const filtered = toolName !== undefined || isError !== undefined;
			const search = query !== undefined || role !== undefined || filtered;
			signal?.throwIfAborted();
			if (ref !== undefined && (args.entryId !== undefined || search || constraints)) {
				throw new Error("Use {ref, offset?} on its own.");
			}
			const branch = ctx.sessionManager.getBranch();
			const citation = ref === undefined ? undefined : branchReferences(branch).get(ref);
			if (ref !== undefined && !citation) throw new Error("Unknown citation on this branch. Search by topic instead.");
			const entryId = citation?.entryId ?? args.entryId;
			if ((entryId !== undefined && search) || (constraints && (entryId !== undefined || search))) {
				throw new Error("Use {entryId, offset?}, {query, role?, offset?}, {toolName, isError?, offset?}, or {constraints:true, offset?}.");
			}
			if (filtered && role && role !== "toolResult") throw new Error("Tool filters require role toolResult or no role.");
			if (toolName !== undefined && !toolName.trim()) throw new Error("Supply a non-empty toolName.");
			if (entryId !== undefined && !entryId.trim()) throw new Error("Supply a cited or returned entryId.");
			if (constraints) {
				const saved = savedConstraints(branch);
				const checkpoint = getLatestCompactionEntry(branch);
				const text = saved.length ? saved.map(item => `- ${item}`).join("\n\n")
					: `No separate user instructions were saved.${checkpoint ? ` Read the handoff with entryId=${checkpoint.id}.` : ""}`;
				return pageEntry(text, offset, "Saved user instructions");
			}
			// Direct reads render only their target while retaining the branch's visibility edits.
			if (entryId) {
				const row = historyRows(branch.filter(entry => entry.id === entryId), contextEdits(branch))[0];
				if (!row) throw new Error("Entry is not visible in the current branch. Search for its original topic instead.");
				if (citation && (row.derived || citation.editId !== row.editId || citation.offset >= row.text.length)) {
					throw new Error("Cited entry has changed. Search by topic for current evidence.");
				}
				const start = args.offset ?? citation?.offset ?? 0;
				const end = citation?.offset && args.offset === undefined && row.role === "user"
					? sectionEnd(row.text, start) : undefined;
				const label = row.role === "user" ? "earlier user message (current scope takes precedence)" : row.role;
				return pageEntry(row.text, start, `${row.id} | ${row.timestamp} | ${label}`, entryId, end);
			}
			const terms = [...new Set([...((query ?? "").toLocaleLowerCase().matchAll(/"([^"]+)"|(\S+)/g))]
				.map((match) => match[1] ?? match[2]))].slice(0, 12);
			if (!terms.length && !filtered) throw new Error("Provide query keywords, tool filters, or a cited or returned entryId.");
			const { rows, nestedMatches } = searchHistory(branch, callId, toolName?.trim(), isError);
			const searched = role ? rows.filter((row) => row.role === role) : rows;
			const candidates = searched.map((row, index) => {
				const lower = terms.length ? row.text.toLocaleLowerCase() : "";
				return { ...row, index, positions: terms.map((term) => lower.indexOf(term)) };
			});
			const weights = terms.map((_term, i) => Math.log(1 + searched.length / (1 + candidates.filter((row) => row.positions[i] >= 0).length)));
			const averageLength = searched.reduce((sum, row) => sum + row.text.length, 0) / Math.max(1, searched.length);
			// Rank primary sources before summaries. Within each group,
			// prefer keyword coverage, user wording and then binary-term BM25.
			const ranked = !terms.length ? candidates : candidates.map((row) => ({
				...row,
				termMatches: row.positions.filter((position) => position >= 0).length,
				score: row.positions.reduce((sum, position, i) => sum + (position >= 0 ? weights[i] : 0), 0)
					* 2.2 / (1 + 1.2 * (0.25 + 0.75 * row.text.length / Math.max(1, averageLength))),
			})).filter((row) => row.score > 0).sort((a, b) => Number(a.derived) - Number(b.derived)
				|| b.termMatches - a.termMatches
				|| Number(b.role === "user") - Number(a.role === "user")
				|| b.score - a.score || b.index - a.index);
			const heading = (row: typeof ranked[number]) => {
				const count = nestedMatches.get(row.id);
				return `${row.id} | ${row.timestamp} | ${row.role}` + (count ? ` | matching nested calls: ${count}` : "");
			};
			// Keep five ranked snippets. Include more short receipts when their
			// full text and headers fit the same budget.
			let remaining = 4500;
			let endIndex = offset;
			if (filtered) {
				let budget = remaining;
				while (endIndex < ranked.length) {
					const row = ranked[endIndex];
					budget -= heading(row).length + row.text.length + 3;
					if (budget < 0) break;
					endIndex++;
				}
			}
			const selected = ranked.slice(offset, Math.max(offset + 5, endIndex));
			if (!selected.length) return {
				content: [{ type: "text", text: ranked.length
					? `No more results at offset ${offset} (${ranked.length} matching entries).`
					: "No matching entries in the current branch. Try a distinctive phrase or widen the filters." }],
				details: { matches: ranked.length, entries: [], nextOffset: undefined },
			};
			let clipped = false;
			const excerpts = selected.map((row, i) => {
				// Reserve a snippet for each later hit. Short entries leave the
				// rest of their share for a more relevant passage on this page.
				const reserved = selected.slice(i + 1).reduce((sum, item) => sum + Math.min(375, item.text.length), 0);
				const length = remaining - reserved;
				remaining -= Math.min(length, row.text.length);
				const start = terms.length ? boundary(row.text, excerptStart(row.text, terms, length, row.positions)) : 0;
				const end = boundary(row.text, Math.min(row.text.length, start + length));
				// A correction may use different words from the request it supersedes.
				const later = row.role === "user"
					? rows.slice(rows.findIndex((item) => item.id === row.id) + 1).filter((item) => item.role === "user") : [];
				const nextUser = later[0];
				const following = nextUser ? `\nNext user turn ${nextUser.id}: ${nextUser.text.slice(0, boundary(nextUser.text, 250))}${nextUser.text.length > 250 ? "…" : ""}` : "";
				const latest = later.length > 1 ? `\n${later.length} later user turns. Latest: entryId=${later.at(-1)!.id}.` : "";
				// Mixed scripts can quote an earlier lookup alongside new work.
				// Never present that lookup's cursor as this page's continuation.
				const raw = row.text.slice(start, end);
				const excerpt = raw.replace(/^More results: repeat .* with offset=\d+\.$/gm, "[earlier pagination omitted]");
				const partial = start > 0 || end < row.text.length || raw !== excerpt;
				clipped ||= partial;
				const position = partial || !filtered ? ` | excerpt at char ${start}` : "";
				return `${heading(row)}${position}\n${start ? "…" : ""}${excerpt}${end < row.text.length ? "…" : ""}${following}${latest}`;
			});
			signal?.throwIfAborted();
			const nextOffset = offset + selected.length < ranked.length ? offset + selected.length : undefined;
			const hint = clipped ? "Read entryId for the full visible text." : "Full visible text shown for each entry on this page.";
			return {
				content: [{ type: "text", text: `Entries ${offset + 1}–${offset + selected.length} of ${ranked.length} matches in the current branch. ${hint}\n\n${excerpts.join("\n\n")}${nextOffset !== undefined ? `\nMore results: repeat the same search with offset=${nextOffset}.` : ""}` }],
				details: { matches: ranked.length, entries: selected.map((row) => row.id), nextOffset },
			};
		},
	});
}
