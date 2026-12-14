import { contentText, type ToolResultMessage } from "@earendil-works/pi-ai";
import { convertToLlm, sessionEntryToContextMessages, type ContextEditEntry, type SessionEntry } from "@earendil-works/pi-coding-agent";

// Nested records contain call provenance, not the nested tools' full results.
// Share this representation between compaction and exact history retrieval.
export function toolResultText(message: ToolResultMessage): string {
	const nested = message.nestedCalls;
	const lines = [`[${message.toolName}]${message.isError ? " [error]" : ""}`];
	if (nested) {
		lines.push(nested.complete ? "[nested calls]" : "[nested calls; partial record]");
		nested.calls.forEach(call => {
			const args = call.arguments === undefined ? "arguments omitted" : JSON.stringify(call.arguments);
			const error = call.error ? ` ${call.error}` : "";
			lines.push(`${call.name}(${args}) [${call.status}]${error}`);
		});
	}
	lines.push(contentText(message.content, "\n"));
	return lines.filter(Boolean).join("\n");
}

// Session entry IDs already provide durable provenance. Reuse the branch log instead
// of creating another archive or rewriting old model context on every turn.
export type HistoryRow = { id: string; editId?: string; derived: boolean; timestamp: string; role: string; text: string };

export function isRecallMessage(message: ReturnType<typeof sessionEntryToContextMessages>[number]): boolean {
	if (message.role === "toolResult") {
		const nested = message.nestedCalls;
		// A batch that also did independent work can contain original evidence.
		return message.toolName === "session_recall" || !!nested?.complete && nested.calls.length > 0
			&& nested.calls.every(call => call.name === "session_recall");
	}
	return message.role === "assistant" && message.content.some(block => block.type === "toolCall" && block.name === "session_recall");
}

export function contextEdits(entries: SessionEntry[]) {
	const edits = new Map<string, ContextEditEntry>();
	for (const entry of entries) {
		if (entry.type === "context_edit") edits.set(entry.targetId, entry);
	}
	return edits;
}

export function historyRows(entries: SessionEntry[], edits = contextEdits(entries)): HistoryRow[] {
	return entries.flatMap<HistoryRow>((entry) => {
		const edit = edits.get(entry.id);
		if (edit?.replacement === null) return [];
		if (entry.type === "compaction" || entry.type === "branch_summary") {
			if (!entry.summary) return [];
			return [{ id: entry.id, timestamp: entry.timestamp, role: entry.type, derived: true,
				text: `[Historical ${entry.type === "compaction" ? "compaction" : "branch"} summary; check later user corrections]\n${entry.summary}` }];
		}
		const [original] = sessionEntryToContextMessages(entry);
		if (!original) return [];
		const replacement = edit?.replacement?.content;
		const message = replacement === undefined || !("content" in original) ? original : { ...original,
			content: typeof replacement === "string" ? [{ type: "text", text: replacement }] : replacement,
		} as typeof original;
		if (message !== original && message.role === "toolResult") delete message.nestedCalls;
		const parts = convertToLlm([message]).map((item) => {
			if (item.role === "assistant") {
				return `[assistant]\n${item.content.flatMap((block) => {
					if (block.type === "text") return [block.text];
					if (block.type === "toolCall") return [`${block.name}(${JSON.stringify(block.arguments)})`];
					return [];
				}).join("\n")}`;
			}
			if (item.role === "toolResult") return toolResultText(item);
			if (item.role === "user") {
				const label = message.role === "bashExecution" ? "bash execution" : message.role;
				return `[${label}]\n${contentText(item.content, "")}`;
			}
			return "";
		}).filter(Boolean);
		return parts.length ? [{ id: entry.id, editId: edit?.id, timestamp: entry.timestamp, derived: isRecallMessage(message),
			role: message.role === "bashExecution" ? "toolResult" : message.role, text: parts.join("\n\n") }] : [];
	});
}
