import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Edit } from "./edit.ts";
import { lruSet } from "./utils.ts";

function digest(bytes: Uint8Array) {
	return createHash("sha256").update(bytes).digest("hex");
}

// A diagnostic probe can be redacted or dropped for size. Only explicit reads
// count toward a span. Keep concurrent model-initiated reads independent.
const preview = new AsyncLocalStorage<true>();
export function readForDisplay<T>(read: () => T): T {
	return preview.run(true, read);
}

// Record only the bytes actually shown by read. A matching pair of delimiters
// says nothing about whether the intervening text was read or has since changed.
export class EditHistory {
	private readonly windows = new Map<string, { path: string; start: number; end: number; hash: string }>();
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

	remember(path: string, start: number, bytes: Uint8Array): void {
		if (!bytes.length || preview.getStore()) return;
		const end = start + bytes.length;
		lruSet(this.windows, JSON.stringify([path, start, end]), { path, start, end, hash: digest(bytes) }, 512);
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
	// In-flight reads retain their own instance across a branch switch.
	const reset = () => { history = new EditHistory(); };
	pi.on("session_start", reset);
	pi.on("session_tree", reset);
	pi.on("session_compact", reset);
	pi.on("session_shutdown", reset);
	return () => history;
}
