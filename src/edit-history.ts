import { createHash } from "node:crypto";
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { lruSet } from "./utils.ts";

function digest(bytes: Uint8Array) {
	return createHash("sha256").update(bytes).digest("hex");
}

// Record only the bytes actually shown by read. A matching pair of delimiters
// says nothing about whether the intervening text was read or has since changed.
export class EditHistory {
	private readonly windows = new Map<string, { path: string; start: number; end: number; hash: string }>();

	remember(path: string, start: number, bytes: Uint8Array): void {
		if (!bytes.length) return;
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
