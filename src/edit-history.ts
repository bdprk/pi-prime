import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Edit } from "./edit.ts";
import { lruSet } from "./utils.ts";

function digest(bytes: Uint8Array) {
	return createHash("sha256").update(bytes).digest("hex");
}

type Page = { file: string; start: number; end: number; hash: string };
type ReadValue = string | { atLine: number; oldText: string };

type PendingRead = { page: Page; text: string; value: ReadValue };
type FileCall = { owner: EditHistory; retry?: unknown; read?: PendingRead; active: number; ambiguous?: boolean };
export const retryFields = (input: object) => Object.fromEntries(Object.entries(input).filter(([, value]) => value != null));
export const toLF = (text: string) => text.replace(/\r\n?/g, "\n");

// Pi restarts nested call numbering when Code Mode returns a background
// handle. Scope every script call, including plugins that invoke file tools.
const scriptCalls = new AsyncLocalStorage<Map<string, FileCall>>();
export function runScriptCall<T>(run: () => T): T {
	return scriptCalls.run(new Map(), run);
}

export class EditHistory {
	private readonly windows = new Map<string, Page>();
	private readonly drafts = new Map<string, { file: string; hash: string; index: number; batch: string }>();

	constructor(private readonly calls: () => Map<string, FileCall>) {}

	approval(id: string) {
		const request = this.calls().get(id);
		// A bare definition can do a plain exact edit without Pi's events.
		if (request?.ambiguous || (!request && scriptCalls.getStore())) {
			throw new Error("Cannot identify the approved edit. Submit it again. This call made no changes.");
		}
		return request?.retry;
	}

	saveDraft(file: string, bytes: Buffer, edits: Edit[], index: number): string | undefined {
		if (edits.length < 2) return;
		// Keep only replacement fields. The frozen snapshot also bounds retained memory
		// independently of the size of the file and any caller-owned argument objects.
		const batch = JSON.stringify(edits, ["oldText", "through", "newText", "atLine"]);
		if (Buffer.byteLength(batch) > 256 * 1024) return;
		const id = randomBytes(6).toString("hex");
		lruSet(this.drafts, id, { file, hash: digest(bytes), index, batch }, 8);
		return id;
	}

	private draft(id: string) {
		const saved = this.drafts.get(id);
		if (!saved) throw new Error("Unknown, expired or already used retry id. Resend the full edits array. This call made no changes.");
		return saved;
	}

	revise({ id, ...changes }: Partial<Edit> & { id: string }): Edit[] {
		const { index, batch } = this.draft(id);
		const edits: Edit[] = JSON.parse(batch);
		const item = edits[index];
		if (changes.atLine !== undefined) {
			if (changes.through !== undefined) throw new Error("Use either atLine or through in retry, not both.");
			delete item.through;
		} else if (changes.through !== undefined) {
			delete item.atLine;
		} else if (item.through && changes.oldText && toLF(changes.oldText).includes(toLF(item.through))) {
			throw new Error("The new oldText already includes the saved through. Supply atLine for complete lines, repeat through explicitly or resend the full edits array.");
		}
		Object.assign(item, changes);
		return edits;
	}

	// Consume inside the existing file mutation queue so concurrent retries cannot
	// both commit, even if the first turns out to be a no-op.
	consume(id: string, file: string, bytes: Buffer): void {
		const saved = this.draft(id);
		if (saved.file !== file) throw new Error("Retry belongs to a different path. This call made no changes.");
		this.drafts.delete(id);
		if (saved.hash !== digest(bytes)) {
			throw new Error("The file changed since the failed batch. Read it again and resend the full edits array. This call made no changes.");
		}
	}

	stage(id: string, file: string, start: number, bytes: Uint8Array, text: string, value: ReadValue): void {
		const request = this.calls().get(id);
		if (!bytes.length || request?.owner !== this || request.ambiguous) return;
		const page = { file, start, end: start + bytes.length, hash: digest(bytes) };
		request.read = { page, text, value: typeof value === "string" ? value : { ...value } };
	}

	remember(page: Page): void {
		lruSet(this.windows, JSON.stringify([page.file, page.start, page.end]), page, 512);
	}

	// A span may cross several reads, including overlapping windows. A gap
	// or a stale page cannot be filled by reading the current file on demand.
	coverage(file: string, bytes: Buffer) {
		const pages = [...this.windows.values()].filter(page => page.file === file)
			.sort((a, b) => a.start - b.start || b.end - a.end);
		const checked = new Map<(typeof pages)[number], boolean>();
		return (start: number, end: number) => {
			for (const page of pages) {
				if (page.start > start) break;
				if (page.end <= start || page.end > bytes.length) continue;
				const current = checked.get(page) ?? digest(bytes.subarray(page.start, page.end)) === page.hash;
				checked.set(page, current);
				if (current) start = page.end;
				if (start >= end) return true;
			}
			return false;
		};
	}
}

export function editSession(pi: ExtensionAPI) {
	const shared = new Map<string, FileCall>();
	const calls = () => scriptCalls.getStore() ?? shared;
	const direct = new Map<string, Pick<PendingRead, "page" | "text">>();
	let history = new EditHistory(calls);
	// Capture retry intent before tool_call hooks can modify Pi's validated copy.
	pi.on("tool_execution_start", ({ toolName, toolCallId, args, parentToolCallId }) => {
		if (toolName !== "read" && toolName !== "edit") return;
		const pending = calls().get(toolCallId);
		if (pending) {
			pending.ambiguous = true;
			pending.active++;
			return;
		}
		const retry = toolName === "edit" && args?.retry != null ? retryFields(args.retry) : undefined;
		const ambiguous = parentToolCallId === undefined && direct.delete(toolCallId);
		calls().set(toolCallId, { owner: history, retry, active: 1, ambiguous });
	});
	pi.on("tool_execution_end", ({ toolName, toolCallId, result, isError, parentToolCallId }) => {
		if (toolName !== "read" && toolName !== "edit") return;
		const pending = calls().get(toolCallId);
		if (!pending) return;
		if (--pending.active === 0) calls().delete(toolCallId);
		if (pending.ambiguous || pending.owner !== history || !pending.read || isError) return;
		const { page, text, value } = pending.read;
		const block = result.content?.[0];
		if (block?.type !== "text" || block.text !== text || !isDeepStrictEqual(result.structuredContent, value)) return;
		// Nested calls return here. Direct messages can still be replaced by message_end.
		if (parentToolCallId !== undefined) history.remember(page);
		else direct.set(toolCallId, { page, text });
	});
	pi.on("turn_end", ({ toolResults }) => {
		for (const result of toolResults) {
			if (result.toolName !== "read" || result.isError) continue;
			const read = direct.get(result.toolCallId);
			const block = result.content[0];
			if (read && block?.type === "text" && block.text === read.text) history.remember(read.page);
		}
		direct.clear();
	});
	const reset = () => { direct.clear(); history = new EditHistory(calls); };
	pi.on("session_start", reset);
	pi.on("session_tree", reset);
	pi.on("session_compact", reset);
	pi.on("session_shutdown", reset);
	return () => history;
}
