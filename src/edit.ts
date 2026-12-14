import { isAbsolute, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createEditToolDefinition, generateDiffString, generateUnifiedPatch, type EditToolDetails, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { scriptEdits, type EditHistory, type EditRequest } from "./edit-history.ts";
import { decodeUtf8Text, mutateFile, openRegularForRead, resolveFilePath, validateWritePath, validateWriteText, writeTextFile, type FileIdentity, type FileMutationOutcome } from "./file-contract.ts";

const replacement = Type.Object({
	oldText: Type.String({ description: "Exact original text, including whitespace." }),
	through: Type.Optional(Type.String({ minLength: 1, description: "For a long span already read, use oldText for the exact opening and through for the exact closing. Both are replaced. The closing must be unique after the opening." })),
	newText: Type.String({ description: "Replacement text." }),
	atLine: Type.Optional(Type.Integer({
		minimum: 1, maximum: Number.MAX_SAFE_INTEGER,
		description: "First line of oldText in the original file (1-based). Match complete lines here only. The final newline may be omitted.",
	})),
});
export type Edit = Static<typeof replacement>;
const retrySchema = Type.Object({
	id: Type.String(),
	oldText: Type.Optional(Type.String()),
	newText: Type.Optional(Type.String()),
	atLine: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
	through: Type.Optional(Type.String({ minLength: 1 })),
}, { additionalProperties: false, description: "Instead of edits, use the id from a failed batch and only the changed fields of the failed item. All replacements are checked again." });

class MatchError extends Error {
	readonly index: number;
	constructor(index: number, message: string) {
		super(message);
		this.index = index;
	}
}

const toLF = (text: string) => text.replace(/\r\n?/g, "\n");

const MAX_LOCATE_BYTES = 2_000_000;
const MAX_LOCATE_FILE_LINES = 25_000;
const MAX_LOCATE_NEEDLE_LINES = 500;
const MAX_TIER1_COMPARISONS = 50_000;
const MAX_TIER2_CANDIDATES = 64;
const MAX_TIER2_COMPARISONS = 5_000;
const MAX_DUPLICATE_LINES = 5;
const MAX_DUPLICATE_COUNT = 1_000;
const MAX_DUPLICATE_BLOCK_BYTES = 384;
const MAX_TIER2_LINE_CHARS = 4_000;
const MAX_TIER2_SCAN_CHARS = 1_000_000;
const MAX_LINE_PREVIEW = 240;

const normWS = (line: string) => line.trim().replace(/\s+/g, " ");
const extractTokens = (line: string): string[] => line.match(/[A-Za-z0-9_$]{2,}|[\u4e00-\u9fff]+/g) ?? [];
const isNonTrivialLine = (norm: string) => norm.length >= 4 && /[A-Za-z0-9_$\u4e00-\u9fff]/.test(norm);

function formatLineRange(start: number, end: number): string {
	return start === end ? `line ${start}` : `lines ${start}-${end}`;
}

function readWindowHint(start: number, end: number, totalLines: number): string {
	const offset = Math.max(1, start - 3);
	const limit = Math.min(totalLines - offset + 1, (end - start + 1) + 6);
	return `use read with offset=${offset}, limit=${limit}`;
}

// Try the fewest extra lines first. At equal cost prefer a preceding label or declaration.
const CONTEXT_WINDOWS = [[0, 0], [1, 0], [0, 1], [1, 1], [2, 0], [0, 2], [2, 1], [1, 2], [2, 2]] as const;

function duplicateBlocks(original: string, needle: string, hits: number[], hasBom: boolean): string[] {
	// Allow a trailing LF and one overflow row so a truncated split never looks complete.
	const raw = original.split("\n", MAX_LOCATE_FILE_LINES + 2);
	if (raw.at(-1) === "") raw.pop();
	if (raw.length > MAX_LOCATE_FILE_LINES) return [];
	const rows = raw.map(row => row.endsWith("\r") ? row.slice(0, -1) : row);
	const height = needle.replace(/\n$/, "").split("\n").length;
	const blocks: string[] = [];
	for (const hit of new Set(hits.slice(0, MAX_DUPLICATE_LINES))) {
		for (const [above, below] of CONTEXT_WINDOWS) {
			const start = hit - above, end = hit + height + below;
			if (start < 0 || end > rows.length) continue;
			const block = rows.slice(start, end);
			if (block.reduce((size, row) => size + row.length, 0) > MAX_DUPLICATE_BLOCK_BYTES) continue;
			// Every copy of the block has a hit at the same relative line. Check even
			// undisplayed hits, and don't extend a retry over a second matching line.
			const ambiguous = hits.some(other => {
				if (other === hit) return false;
				if (other >= start && other + height <= end) return true;
				return block.every((row, i) => row === rows[other - above + i]);
			});
			if (ambiguous) continue;
			// Keep original CRLFs, including the final break if it belongs to the
			// match or represents a blank last line. Never suggest a clipped edit.
			const keepBreak = !rows[end - 1] || (!below && needle.endsWith("\n"));
			const body = raw.slice(start, end).join("\n");
			const oldText = (hasBom && start === 0 ? "\uFEFF" : "") + (keepBreak ? body + "\n" : body.replace(/\r$/, ""));
			const json = JSON.stringify({ atLine: start + 1, oldText }).replaceAll("\uFEFF", "\\uFEFF");
			if (Buffer.byteLength(json) > MAX_DUPLICATE_BLOCK_BYTES) continue;
			blocks.push(json);
			break;
		}
	}
	return blocks;
}

function duplicateLineHint(original: string, normalized: string, needle: string, firstStart: number, hasBom: boolean): string {
	const hits: number[] = [];
	let line = 0, nextNl = normalized.indexOf("\n");
	let pos = firstStart, total = 0;
	// Bound work even for a long needle with many overlapping occurrences.
	const cap = Math.min(MAX_DUPLICATE_COUNT, Math.max(MAX_DUPLICATE_LINES, Math.floor(MAX_LOCATE_BYTES / needle.length)));
	const canSuggest = original.length <= MAX_LOCATE_BYTES && needle.length <= MAX_DUPLICATE_BLOCK_BYTES;
	while (pos >= 0 && total < cap) {
		if (canSuggest || total < MAX_DUPLICATE_LINES) {
			while (nextNl >= 0 && nextNl < pos) {
				line++;
				nextNl = normalized.indexOf("\n", nextNl + 1);
			}
			hits.push(line);
		}
		total++;
		pos = normalized.indexOf(needle, pos + 1);
	}
	const shown = hits.slice(0, MAX_DUPLICATE_LINES).map(hit => hit + 1);
	const overflow = total > shown.length || pos >= 0 ? `, ...; ${total}${pos >= 0 ? "+" : ""} total` : "";
	const summary = ` (matches at lines ${shown.join(", ")}${overflow}).`;
	const blocks = canSuggest && pos < 0 ? duplicateBlocks(original, needle, hits, hasBom) : [];
	if (!blocks.length) return summary + " Use atLine with complete lines or include more surrounding context.";
	const missing = blocks.length < new Set(hits).size ? " If the target is missing, read it first." : "";
	return `${summary}\n${blocks.join("\n")}\nRetry with the intended block. Keep all other text in newText.${missing}`;
}

function lineSimilarity(aNorm: string, aSet: ReadonlySet<string>, bNorm: string, bSet: ReadonlySet<string>): number {
	if (aNorm === bNorm) return 1;
	if (!aNorm || !bNorm) return 0;
	if (aSet.size && bSet.size) {
		let overlap = 0;
		for (const tok of aSet) if (bSet.has(tok)) overlap++;
		return (2 * overlap) / (aSet.size + bSet.size);
	}
	const shorter = aNorm.length <= bNorm.length ? aNorm : bNorm;
	const longer = aNorm.length <= bNorm.length ? bNorm : aNorm;
	return longer.includes(shorter) ? shorter.length / longer.length : 0;
}

function locateClosestMatch(normalized: string, needle: string, anchored = false): string {
	if (normalized.length > MAX_LOCATE_BYTES) return "";
	const fileLines = normalized.split("\n");
	const totalFileLines = normalized.endsWith("\n") ? fileLines.length - 1 : fileLines.length;
	const trimmedNeedle = needle.endsWith("\n") ? needle.slice(0, -1) : needle;
	const needleLines = trimmedNeedle.split("\n");
	if (!totalFileLines || totalFileLines > MAX_LOCATE_FILE_LINES || !needleLines.length || needleLines.length > MAX_LOCATE_NEEDLE_LINES) return "";

	const needleNorm = needleLines.map(normWS);
	const firstNonEmpty = needleNorm.findIndex(line => line.length > 0);
	if (firstNonEmpty < 0) return "";
	const fileNorm = fileLines.slice(0, totalFileLines).map(normWS);

	// Tier 1: exact whitespace-normalized line sequence (strictly bounded comparisons).
	if (needleLines.length <= totalFileLines) {
		const exactRanges: [number, number][] = [];
		const anchor = needleNorm[firstNonEmpty]!;
		let comparisons = 0;
		for (let r = 0; r <= totalFileLines - needleLines.length && comparisons < MAX_TIER1_COMPARISONS; r++) {
			comparisons++;
			if (fileNorm[r + firstNonEmpty] !== anchor) continue;
			let ok = true;
			for (let j = 0; j < needleLines.length; j++) {
				comparisons++;
				if (fileNorm[r + j] !== needleNorm[j]) { ok = false; break; }
			}
			if (ok) {
				exactRanges.push([r + 1, r + needleLines.length]);
				if (exactRanges.length >= 3) break;
			}
		}
		if (exactRanges.length === 1) {
			const [s, e] = exactRanges[0]!;
			const exactAtRange = fileLines.slice(s - 1, e).join("\n") === trimmedNeedle;
			const reason = anchored && exactAtRange ? "BOM anchors match to line 1" : "whitespace differs";
			return ` Closest match at ${formatLineRange(s, e)} (${reason}; ${readWindowHint(s, e, totalFileLines)}).`;
		}
		if (exactRanges.length > 1) {
			const reason = anchored ? "BOM anchors match to line 1" : "whitespace differs";
			return ` Closest matches at ${exactRanges.map(([s, e]) => formatLineRange(s, e)).join(", ")} (${reason}).`;
		}
	}

	// Tier 2: bounded distinctive-anchor alignment (tolerant of small line insertions/deletions).
	const nonEmptyIndices: number[] = [];
	const nonTrivialIndices: number[] = [];
	for (let i = 0; i < needleNorm.length; i++) {
		if (!needleNorm[i]) continue;
		nonEmptyIndices.push(i);
		if (isNonTrivialLine(needleNorm[i]!)) nonTrivialIndices.push(i);
	}
	if (!nonTrivialIndices.length) return "";

	const anchorSet = new Set<number>([nonTrivialIndices[0]!, nonTrivialIndices.at(-1)!]);
	for (const idx of [...nonTrivialIndices].sort((a, b) => needleNorm[b]!.length - needleNorm[a]!.length)) {
		anchorSet.add(idx);
		if (anchorSet.size >= 4) break;
	}
	const needleTokenSets = needleNorm.map(line => new Set(extractTokens(line)));
	const anchors = [...anchorSet].map(idx => {
		const text = needleNorm[idx]!;
		const tokSet = needleTokenSets[idx]!;
		const longestTok = [...tokSet].sort((a, b) => b.length - a.length)[0] ?? "";
		return { idx, text, tokSet, longestTok };
	});

	const strongCandidates = new Set<number>();
	const weakCandidates = new Set<number>();
	const maxStart = Math.max(0, totalFileLines - 1);
	let scannedChars = 0;
	for (let r = 0; r < totalFileLines && strongCandidates.size < MAX_TIER2_CANDIDATES; r++) {
		const line = fileNorm[r]!;
		if (!line || line.length > MAX_TIER2_LINE_CHARS) continue;
		scannedChars += line.length;
		if (scannedChars > MAX_TIER2_SCAN_CHARS) break;
		let lineTokSet: Set<string> | undefined;
		for (const anchor of anchors) {
			let strong = line === anchor.text;
			if (!strong && anchor.longestTok.length >= 6 && line.includes(anchor.longestTok)) {
				lineTokSet ??= new Set(extractTokens(line));
				strong = lineSimilarity(anchor.text, anchor.tokSet, line, lineTokSet) >= 0.35;
			}
			if (strong) {
				strongCandidates.add(Math.max(0, Math.min(maxStart, r - anchor.idx)));
				if (strongCandidates.size >= MAX_TIER2_CANDIDATES) break;
				continue;
			}
			if (weakCandidates.size < MAX_TIER2_CANDIDATES && anchor.tokSet.size >= 2) {
				lineTokSet ??= new Set(extractTokens(line));
				if (lineSimilarity(anchor.text, anchor.tokSet, line, lineTokSet) >= 0.5) {
					weakCandidates.add(Math.max(0, Math.min(maxStart, r - anchor.idx)));
				}
			}
		}
	}
	const candidateStarts = new Set<number>(strongCandidates);
	for (const c of weakCandidates) {
		if (candidateStarts.size >= MAX_TIER2_CANDIDATES) break;
		candidateStarts.add(c);
	}
	if (!candidateStarts.size) return "";

	const fileTokCache = new Map<number, Set<string>>();
	const tokSetAt = (idx: number) => {
		let cached = fileTokCache.get(idx);
		if (!cached) {
			const line = fileNorm[idx]!;
			cached = line.length <= MAX_TIER2_LINE_CHARS ? new Set(extractTokens(line)) : new Set();
			fileTokCache.set(idx, cached);
		}
		return cached;
	};

	const scored: { start: number; end: number; score: number }[] = [];
	let comparisons = 0;
	const slack = Math.min(2, Math.max(1, Math.floor(needleLines.length / 2)));
	for (const candStart of candidateStarts) {
		if (comparisons >= MAX_TIER2_COMPARISONS) break;
		let sum = 0;
		let bestNonTrivial = 0;
		let minMatched = Infinity;
		let maxMatched = -1;
		for (const j of nonEmptyIndices) {
			if (comparisons >= MAX_TIER2_COMPARISONS) break;
			const target = candStart + j;
			const lo = Math.max(0, target - slack);
			const hi = Math.min(totalFileLines - 1, target + slack);
			let best = 0;
			let bestRow = target;
			for (let d = 0; d <= slack; d++) {
				for (const r of d === 0 ? [target] : [target - d, target + d]) {
					if (r < lo || r > hi) continue;
					comparisons++;
					const sim = lineSimilarity(needleNorm[j]!, needleTokenSets[j]!, fileNorm[r]!, tokSetAt(r));
					if (sim > best) { best = sim; bestRow = r; }
					if (best === 1) break;
				}
				if (best === 1) break;
			}
			sum += best;
			if (best >= 0.45) {
				if (bestRow < minMatched) minMatched = bestRow;
				if (bestRow > maxMatched) maxMatched = bestRow;
			}
			if (isNonTrivialLine(needleNorm[j]!) && best > bestNonTrivial) bestNonTrivial = best;
		}
		const score = sum / nonEmptyIndices.length;
		if (score >= 0.45 && bestNonTrivial >= 0.55 && maxMatched >= minMatched) {
			scored.push({ start: minMatched + 1, end: maxMatched + 1, score });
		}
	}
	if (!scored.length) return "";
	scored.sort((a, b) => b.score - a.score || a.start - b.start);
	const topScore = scored[0]!.score;
	const winners: { start: number; end: number }[] = [];
	for (const item of scored) {
		if (item.score < topScore - 0.05) break;
		if (winners.some(w => Math.abs(w.start - item.start) <= Math.max(2, needleLines.length))) continue;
		winners.push({ start: item.start, end: item.end });
		if (winners.length >= 3) break;
	}
	if (winners.length === 1) {
		const { start, end } = winners[0]!;
		return ` Closest match around ${formatLineRange(start, end)} (${readWindowHint(start, end, totalFileLines)}).`;
	}
	return ` Closest matches around ${winners.map(w => formatLineRange(w.start, w.end)).join(", ")}.`;
}

// Resolve only the requested lines, in one forward pass over the original file.
function lineOffsets(text: string, edits: Edit[], path: string): number[] {
	const targets: { index: number; line: number }[] = [];
	for (const [index, { atLine }] of edits.entries()) {
		if (atLine === undefined) continue;
		if (!Number.isSafeInteger(atLine) || atLine < 1) throw new Error(`edits[${index}].atLine must be an integer >= 1.`);
		targets.push({ index, line: atLine });
	}
	const offsets: number[] = [];
	let current = 1, start = 0;
	for (const { index, line } of targets.sort((a, b) => a.line - b.line)) {
		while (current < line) {
			const lf = text.indexOf("\n", start);
			if (lf < 0 || lf + 1 === text.length) break;
			start = lf + 1;
			current++;
		}
		if (!text || current !== line) {
			throw new MatchError(index, `edits[${index}].atLine requests line ${line} beyond the end of ${path} (${text ? current : 0} lines total).`);
		}
		offsets[index] = start;
	}
	return offsets;
}

function lineMismatch(text: string, start: number, line: number, needle: string): string {
	// For a block, show the first differing line, even if the opening lines still match.
	let from = start;
	for (let i = 0; i < needle.length && text[start + i] === needle[i]; i++) {
		if (needle[i] !== "\n") continue;
		from = start + i + 1;
		line++;
	}
	if (from === text.length) return `File ends before line ${line}.`;
	const current = text.slice(from, from + MAX_LINE_PREVIEW + 1).split("\n", 1)[0]!;
	const preview = current.length > MAX_LINE_PREVIEW ? current.slice(0, MAX_LINE_PREVIEW) + "…" : current;
	return `Current line ${line} reads ${JSON.stringify(preview)}.`;
}

function countBreaks(text: string, start: number, end: number): number {
	let count = 0;
	for (let i = start; i < end; i++) if (text.charCodeAt(i) === 10) count++;
	return count;
}

function replaceExact(original: string, edits: Edit[], path: string, hasBom: boolean, covered?: (start: number, end: number) => boolean): string {
	const hasBareCR = /\r(?!\n)/.test(original);
	const normalized = toLF(original);
	if (!edits.length) throw new Error("Supply at least one replacement.");
	// read counts LF only. Keep bare CR in the line map without shifting normalized offsets.
	const byLine = edits.some(edit => edit.atLine !== undefined);
	const lines = byLine && hasBareCR ? original.replace(/\r\n/g, "\n") : normalized;
	const offsets = byLine ? lineOffsets(lines, edits, path) : [];
	const matches = edits.map(({ oldText, newText, atLine, through }, i) => {
		// A U+FEFF read from an explicit interior line is literal, even in a BOM file.
		const includesBom = hasBom && oldText.startsWith("\uFEFF");
		const anchored = includesBom && (atLine === undefined || atLine === 1);
		if (anchored) {
			oldText = oldText.slice(1);
			newText = newText.replace(/^\uFEFF/, "");
		}
		if (!oldText) throw new Error(`edits[${i}].oldText is empty.`);
		if (through !== undefined) {
			if (!through) throw new Error(`edits[${i}].through is empty. Supply the exact closing text.`);
			if (atLine !== undefined) throw new Error(`Use edits[${i}].through with a unique opening, without atLine.`);
		}
		if (atLine !== undefined) {
			const needle = oldText.replace(/\r\n/g, "\n");
			const start = offsets[i]!;
			const end = start + needle.length;
			// Reject stale prefixes too: "timeout = 30" must not rewrite "timeout = 300".
			const complete = end === lines.length || lines[end] === "\n" || needle.endsWith("\n");
			if (!complete || !lines.startsWith(needle, start)) {
				const hint = lineMismatch(lines, start, atLine, needle);
				const bomHint = includesBom && atLine > 1 && lines[start] !== "\uFEFF" ? " Only line 1 strips a BOM." : "";
				throw new MatchError(i, `No exact match for edits[${i}].oldText in ${path}. ${hint}${bomHint} Use read with offset=${atLine} to check the block.`);
			}
			return { start, end, newText: toLF(newText), atLine, index: i };
		}
		const needle = toLF(oldText);
		const start = anchored ? 0 : normalized.indexOf(needle);
		if (start < 0 || (anchored && !normalized.startsWith(needle))) {
			const hint = hasBareCR ? "" : locateClosestMatch(normalized, needle, anchored);
			throw new MatchError(i, `No exact match for edits[${i}].oldText in ${path}.${hint} Read the file again and copy the current text including whitespace.`);
		}
		if (!anchored && normalized.indexOf(needle, start + 1) >= 0) {
			const hint = through !== undefined ? ". Extend the opening excerpt until it is unique."
				: hasBareCR ? ". Include more surrounding context." : duplicateLineHint(original, normalized, needle, start, hasBom);
			throw new MatchError(i, `edits[${i}].oldText is not unique in ${path}${hint}`);
		}
		let end = start + needle.length;
		if (through !== undefined) {
			const closing = toLF(through);
			const last = normalized.indexOf(closing, end);
			if (last < 0) throw new MatchError(i, `No exact match for edits[${i}].through after oldText in ${path}. Use two non-overlapping excerpts.`);
			if (normalized.indexOf(closing, last + 1) >= 0) {
				throw new MatchError(i, `edits[${i}].through is not unique after oldText in ${path}. Include more text before the closing boundary.`);
			}
			end = last + closing.length;
		}
		return { start, end, newText: toLF(newText), atLine, through, index: i };
	}).sort((a, b) => a.start - b.start);

	// Only CRLF changes offsets. Follow the sorted edits once, preserving the original bytes between them.
	let extra = 0, nextCRLF = original.indexOf("\r\n");
	const rawOffset = (offset: number) => {
		while (nextCRLF >= 0 && nextCRLF - extra < offset) {
			extra++;
			nextCRLF = original.indexOf("\r\n", nextCRLF + 2);
		}
		return offset + extra;
	};
	const parts: string[] = [];
	const append = (part: string) => {
		if (!part) return;
		if (parts.at(-1)?.endsWith("\r") && part.startsWith("\n")) parts.push("\n");
		parts.push(part);
	};
	let cursor = 0, previousEnd = 0;
	let checkedChars = 0, checkedBytes = hasBom ? 3 : 0;
	for (const { start, end, newText, atLine, through, index } of matches) {
		if (start < previousEnd) throw new Error(`The replacements overlap in ${path}. Merge them into one edit.`);
		const from = rawOffset(start);
		append(original.slice(cursor, from));
		cursor = rawOffset(end);
		previousEnd = end;
		if (through !== undefined) {
			const first = checkedBytes + Buffer.byteLength(original.slice(checkedChars, from));
			checkedBytes = first + Buffer.byteLength(original.slice(from, cursor));
			checkedChars = cursor;
			if (!covered?.(first, checkedBytes)) {
				const line = 1 + countBreaks(original, 0, from);
				const count = 1 + countBreaks(original, from, cursor - 1);
				throw new MatchError(index, `The span in ${path} was not fully read or has changed. Use read with offset=${line}, limit=${count} and follow any truncation notice before retrying.`);
			}
		}
		if (normalized.slice(start, end) === newText) {
			append(original.slice(from, cursor));
			continue;
		}
		// A line-based transform with the same number of breaks can keep each original EOL.
		if ((atLine !== undefined || through !== undefined) && newText.includes("\n")) {
			const endings = original.slice(from, cursor).match(/\r\n?|\n/g);
			if (endings && endings.length === newText.match(/\n/g)?.length) {
				let i = 0;
				append(newText.replace(/\n/g, () => endings[i++]!));
				continue;
			}
		}
		let lf = original.indexOf("\n", from);
		if (lf < 0) lf = original.lastIndexOf("\n", from);
		let ending = "\n";
		if (lf < 0 && original.includes("\r")) {
			ending = "\r";
		} else if (original[lf - 1] === "\r") {
			ending = "\r\n";
		}
		append(newText.replaceAll("\n", ending));
	}
	append(original.slice(cursor));
	return parts.join("");
}

const retryFields = (input: object) => Object.fromEntries(Object.entries(input).filter(([, value]) => value != null));

export default function edit(pi: ExtensionAPI, history?: () => EditHistory): void {
	const builtin = createEditToolDefinition(process.cwd());
	// Pi validates a copy, then lets tool_call hooks modify it. Capture the
	// original retry before a hook can turn it into an ordinary edit.
	const direct = new Map<string, EditRequest>();
	const requests = () => scriptEdits.getStore() ?? direct;
	if (history) {
		pi.on("tool_execution_start", ({ toolName, toolCallId, args }) => {
			if (toolName !== "edit") return;
			const pending = requests().get(toolCallId);
			if (pending) {
				// An unscoped caller reused an outstanding id. Neither approval
				// can be associated reliably until both calls have ended.
				pending.ambiguous = true;
				pending.active++;
			} else {
				requests().set(toolCallId, { retry: args?.retry == null ? undefined : retryFields(args.retry), active: 1 });
			}
		});
		pi.on("tool_execution_end", ({ toolName, toolCallId }) => {
			if (toolName !== "edit") return;
			const pending = requests().get(toolCallId);
			if (pending && --pending.active === 0) requests().delete(toolCallId);
		});
	}
	const parameters = Type.Object({
		path: builtin.parameters.properties.path,
		edits: Type.Optional(Type.Array(replacement, { description: "Non-overlapping replacements, all matched against the original file." })),
		retry: Type.Optional(retrySchema),
	});
	pi.registerTool<typeof parameters, EditToolDetails & FileMutationOutcome>({
		...builtin,
		parameters,
		// Expand before Pi validates the call and shows it to permission hooks. Never
		// reuse the model's object, which is also part of the session transcript.
		prepareArguments(input) {
			if (!input || typeof input !== "object" || !("retry" in input) || input.retry == null) return builtin.prepareArguments!(input);
			const args = input as Record<string, unknown>;
			if (Object.keys(args).some(key => key !== "path" && key !== "retry" && args[key] != null)) {
				throw new Error("Pass only path and retry. Put changed fields inside retry. This call made no changes.");
			}
			const retry = retryFields(input.retry);
			if (typeof args.path !== "string" || !Check(retrySchema, retry) || !history) {
				throw new Error("Invalid retry. Supply the same path, the returned id and only changed replacement fields. This call made no changes.");
			}
			return { ...args, path: args.path, retry, edits: history().revise(retry) };
		},
		description: "Edit a file by exact text replacement. Each oldText must be unique unless atLine pins complete lines. To replace a long block already read, supply its exact opening as oldText and its exact ending as through (inclusive), without atLine.",
		promptGuidelines: [
			"Batch non-overlapping edits to one file. Keep oldText short and exact. When reusing a whole read(forEdit) block, keep its atLine. Otherwise omit atLine for unique oldText, including excerpts (use null if required). For repeated text, pin complete lines to their verified 1-based start in the original file. Never guess line numbers.",
		],
		// Pi's speculative preview accepts fuzzy matches. Show the diff of the actual edit on completion.
		renderCall(args, theme, ctx) {
			const display = { ...args, edits: args.edits ?? [] };
			return builtin.renderCall!(display, theme, { ...ctx, args: display, argsComplete: false });
		},
		renderResult(result, options, theme, ctx) {
			const args = { ...ctx.args, edits: ctx.args.edits ?? [] };
			return builtin.renderResult!(result, options, theme, { ...ctx, args });
		},
		async execute(id, args, signal, _onUpdate, ctx) {
			for (const key of ["atLine", "through"]) {
				if (key in args) throw new Error(`Put ${key} inside the corresponding edits[] item. This call made no changes.`);
			}
			let { path, edits } = args;
			const seen = history?.();
			const retryId = args.retry?.id;
			const absolute = resolveFilePath(path, ctx.cwd);
			validateWritePath(absolute);
			const request = requests().get(id);
			// A bare definition can do a plain exact edit without Pi's events.
			// Code Mode always goes through Pi and must have an approval record.
			if (request?.ambiguous || (!request && scriptEdits.getStore())) {
				throw new Error("Cannot identify the approved edit. Submit it again. This call made no changes.");
			}
			if (!isDeepStrictEqual(request?.retry, args.retry)) {
				throw new Error("Invalid retry. The request changed during approval. This call made no changes.");
			}
			if (args.retry) {
				const revised = Check(retrySchema, args.retry) && seen?.revise(args.retry, absolute);
				if (!revised || !isDeepStrictEqual(edits, revised)) throw new Error("Invalid retry batch. This call made no changes.");
				edits = revised;
			}
			if (!edits?.length) throw new Error("Supply edits or retry. This call made no changes.");
			for (const item of edits) {
				if ("retry" in item) throw new Error("Pass retry alongside path and omit edits. This call made no changes.");
				const { oldText, newText, through } = item;
				validateWriteText(oldText);
				validateWriteText(newText);
				if (through !== undefined) validateWriteText(through);
			}
			const local = relative(ctx.cwd, absolute);
			if (isAbsolute(local) || local === ".." || local.startsWith("../") || local.startsWith("..\\")) path = absolute;
			else path = path.replace(/^@/, "");
			return mutateFile(absolute, async () => {
				signal?.throwIfAborted();
				const { handle } = await openRegularForRead(absolute, "edit");
				let readStats!: FileIdentity;
				let bytes!: Buffer;
				try {
					const st = await handle.stat({ bigint: true });
					readStats = { dev: st.dev, ino: st.ino, size: st.size, mtimeNs: st.mtimeNs };
					bytes = await handle.readFile();
				} finally {
					await handle.close();
				}
				// A queued edit may outlive its session branch or a compaction.
				const active = history?.() === seen ? seen : undefined;
				const hasSpan = edits.some(e => e.through !== undefined);
				if (hasSpan && !active) {
					throw new Error("The read history expired. Read the span again. This call made no changes.");
				}
				if (retryId !== undefined) {
					if (!active) throw new Error("The retry expired. This call made no changes.");
					active.consume(retryId, bytes);
				}
				let before: string, after: string;
				const bom = bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? "\uFEFF" : "";
				try {
					before = decodeUtf8Text(bytes, path).slice(bom.length);
					const covered = hasSpan ? active?.coverage(absolute, bytes) : undefined;
					after = replaceExact(before, edits, path, !!bom, covered);
				} catch (error) {
					let hint = "";
					if (error instanceof MatchError) {
						const id = active?.saveDraft(absolute, bytes, edits, error.index);
						if (id) hint = `Retry edits[${error.index}] with the same path and retry:{"id":"${id}"} plus changed fields inside retry. Omit edits. All ${edits.length} replacements will be rechecked.\n`;
					}
					throw new Error(`${hint}${(error as Error).message} This call made no changes.`, { cause: error });
				}
				if (after === before) return { content: [{ type: "text", text: `No write needed for ${path}.` }], details: { path, changed: false, diff: "", patch: "" } };
				const oldLF = toLF(before), newLF = toLF(after);
				const details = { ...generateDiffString(oldLF, newLF), patch: generateUnifiedPatch(path, oldLF, newLF), path, changed: true };
				signal?.throwIfAborted();
				await writeTextFile(absolute, bom + after, { signal, expectedIdentity: readStats });
				return { content: [{ type: "text", text: `Successfully replaced ${edits.length} block(s) in ${path}.` }], details };
			});
		},
	});
}
