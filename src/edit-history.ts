import { createHash, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ExtensionAPI, ToolExecutionEndEvent } from "@earendil-works/pi-coding-agent";
import type { Edit } from "./edit.ts";
import { lruSet } from "./utils.ts";

function digest(bytes: Uint8Array) {
	return createHash("sha256").update(bytes).digest("hex");
}

type Page = { path: string; start: number; end: number; hash: string };
type ReadValue = string | { atLine: number; oldText: string };

export class EditHistory {
	private readonly pending = new Map<string, { page: Page; text: string; value: ReadValue }>();
	private readonly windows = new Map<string, Page>();
	private readonly drafts = new Map<string, { path: string; hash: string; index: number; batch: string }>();

	saveDraft(path: string, bytes: Buffer, edits: Edit[], index: number): string | undefined {
		if (edits.length < 2) return;
		// Keep only replacement fields. The frozen snapshot also bounds retained memory
		// independently of the size of the file and any caller-owned argument objects.
		const batch = JSON.stringify(edits, ["oldText", "through", "newText", "atLine"]);
		if (Buffer.byteLength(batch) > 256 * 1024) return;
		const id = randomBytes(6).toString("hex");
		lruSet(this.drafts, id, { path, hash: digest(bytes), index, batch }, 8);
		return id;
	}

	private draft(id: string) {
		const saved = this.drafts.get(id);
		if (!saved) throw new Error("Unknown, expired or already used retry id. Resend the full edits array. This call made no changes.");
		return saved;
	}

	revise({ id, ...changes }: Partial<Edit> & { id: string }, target?: string): Edit[] {
		const { path, index, batch } = this.draft(id);
		if (target !== undefined && path !== target) throw new Error("Retry belongs to a different path. This call made no changes.");
		const edits: Edit[] = JSON.parse(batch);
		edits[index] = { ...edits[index], ...changes };
		return edits;
	}

	// Consume inside the existing file mutation queue so concurrent retries cannot
	// both commit, even if the first turns out to be a no-op.
	consume(id: string, bytes: Buffer): void {
		const saved = this.draft(id);
		this.drafts.delete(id);
		if (saved.hash !== digest(bytes)) {
			throw new Error("The file changed since the failed batch. Read it again and resend the full edits array. This call made no changes.");
		}
	}

	// Result hooks may still reject or redact a read. Hold the original return
	// values only until Pi delivers the final result, then retain just the page.
	stage(id: string, path: string, start: number, bytes: Uint8Array, text: string, value: ReadValue): void {
		if (!bytes.length) return;
		const page = { path, start, end: start + bytes.length, hash: digest(bytes) };
		lruSet(this.pending, id, { page, text, value: typeof value === "string" ? value : { ...value } }, 512);
	}

	deliver({ toolCallId, parentToolCallId, result, isError }: ToolExecutionEndEvent): void {
		const pending = this.pending.get(toolCallId);
		this.pending.delete(toolCallId);
		if (!pending || isError) return;
		const { page, text, value } = pending;
		const block = result.content?.[0];
		if (block?.type !== "text" || block.text !== text) return;
		// Nested callers such as Code Mode receive the structured value.
		if (parentToolCallId !== undefined && !isDeepStrictEqual(result.structuredContent, value)) return;
		lruSet(this.windows, JSON.stringify([page.path, page.start, page.end]), page, 512);
	}

	// A span may cross several reads, including overlapping windows. A gap
	// or a stale page cannot be filled by reading the current file on demand.
	coverage(path: string, bytes: Buffer) {
		const pages = [...this.windows.values()].filter(page => page.path === path)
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
	let history = new EditHistory();
	pi.on("tool_execution_end", event => {
		if (event.toolName === "read") history.deliver(event);
	});
	// In-flight reads retain their own instance across a branch switch.
	const reset = () => { history = new EditHistory(); };
	pi.on("session_start", reset);
	pi.on("session_tree", reset);
	pi.on("session_compact", reset);
	pi.on("session_shutdown", reset);
	return () => history;
}
