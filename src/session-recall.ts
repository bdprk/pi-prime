import { getLatestCompactionEntry, type ExtensionAPI, type ExtensionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { branchReferences, PAGE_CHARS, sectionEnd } from "./compact-references.ts";
import { savedConstraints } from "./constraint-memory.ts";
import { contextEdits, historyRows, isRecallMessage, type HistoryRow } from "./history-text.ts";
import { boundary, searchPage } from "./recall-search.ts";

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
		promptGuidelines: ["Use session_recall when a missing detail could change the work. For questions of scope or permission, trace the user's wording through later corrections."],
		description: "Search this branch's history across compactions by text, tool or outcome. Open a cited passage with {ref}, a visible entry with {entryId} or saved user instructions with {constraints:true}.",
		parameters: Type.Object({
			ref: Type.Optional(Type.Integer({ minimum: 1, description: "For [@n], pass n. Omit offset to start at the cited passage." })),
			query: Type.Optional(Type.String({ description: "Case-insensitive words or double-quoted phrases. Any of the first 12 distinct terms can match." })),
			toolName: Type.Optional(Type.String({ description: "Exact name of a tool, including a recorded nested call. Combine with query to search within matching entries." })),
			isError: Type.Optional(Type.Boolean({ description: "Filter by tool failure (true) or success (false). With toolName, both filters apply to the same call." })),
			entryId: Type.Optional(Type.String({ description: "Exact entry ID from a handoff or search result. Returns visible text, one page at a time." })),
			role: Type.Optional(Type.Enum(["user", "assistant", "toolResult", "custom", "compaction", "branch_summary"], { type: "string", description: "Restrict a search to one role. Tool filters imply toolResult." })),
			constraints: Type.Optional(Type.Boolean({ description: "Read the last saved set of user instructions. Later user corrections take precedence." })),
			offset: Type.Optional(Type.Integer({ minimum: 0, description: "Reuse the offset shown. Searches count matches. Text offsets count characters from the start, even with ref." })),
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
				throw new Error("Choose one of {ref}, {entryId}, {constraints:true} or a search by query, toolName or isError. Only searches take role. Any mode accepts offset.");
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
			const { rows, nestedMatches } = searchHistory(branch, callId, toolName?.trim(), isError);
			const heading = (row: HistoryRow) => {
				const count = nestedMatches.get(row.id);
				return `${row.id} | ${row.timestamp} | ${row.role}` + (count ? ` | matching nested calls: ${count}` : "");
			};
			const { matches, selected } = searchPage(rows, { query, role, filtered, offset }, heading);
			if (!selected.length) return {
				content: [{ type: "text", text: matches
					? `No more results at offset ${offset} (${matches} matching entries).`
					: "No matching entries on this branch. Try a different term or relax the filters." }],
				details: { matches, entries: [], nextOffset: undefined },
			};
			let clipped = false;
			const excerpts = selected.map(({ row, excerpt }) => {
				// A correction may use different words from the request it supersedes.
				const later = row.role === "user"
					? rows.slice(rows.findIndex((item) => item.id === row.id) + 1).filter((item) => item.role === "user") : [];
				const nextUser = later[0];
				const following = nextUser ? `\nNext user turn ${nextUser.id}: ${nextUser.text.slice(0, boundary(nextUser.text, 250))}${nextUser.text.length > 250 ? "…" : ""}` : "";
				const latest = later.length > 1 ? `\n${later.length} later user turns. Latest: entryId=${later.at(-1)!.id}.` : "";
				// Mixed scripts can quote an earlier lookup alongside new work.
				// Never present that lookup's cursor as this page's continuation.
				const { start, end, text, split } = excerpt;
				const body = text.replace(/^More results: repeat .* with offset=\d+\.$/gm, "[earlier pagination omitted]");
				const partial = !!split || start > 0 || end < row.text.length || text !== body;
				clipped ||= partial;
				let position = partial || !filtered ? ` | excerpt at char ${start}` : "";
				if (partial && row.role === "user") {
					position = ` | ${split ? "excerpts within" : "excerpt at"} chars ${start}–${end} / ${row.text.length}`;
				}
				return `${heading(row)}${position}\n${start ? "…" : ""}${body}${end < row.text.length ? "…" : ""}${following}${latest}`;
			});
			signal?.throwIfAborted();
			const nextOffset = offset + selected.length < matches ? offset + selected.length : undefined;
			const hint = clipped ? "Read entryId for the full visible text." : "Full visible text shown for each entry on this page.";
			return {
				content: [{ type: "text", text: `Entries ${offset + 1}–${offset + selected.length} of ${matches} matches in the current branch. ${hint}\n\n${excerpts.join("\n\n")}${nextOffset !== undefined ? `\nMore results: repeat the same search with offset=${nextOffset}.` : ""}` }],
				details: { matches, entries: selected.map(({ row }) => row.id), nextOffset },
			};
		},
	});
}
