import { MAX_WAIT_MS } from "../terminal/runtime.ts";
import { isRecord } from "../utils.ts";

const DEFAULT_SCRIPT_OUTPUT_TOKENS = 10000;
export const DEFAULT_CODEMODE_YIELD_MS = 12_000;
export const MAX_RETAINED_JOBS = 32;
export const CANCEL_SETTLE_GRACE_MS = 1500;
export const CODEMODE_OPTIONS_PREFIX = "// @options:";
const SUPPORTED_PRIME_OPTIONS = new Set(["max_output_tokens", "timeout_ms", "yield_time_ms", "job_id", "cancel"]);
const SUPPORTED_PRIME_OPTIONS_TEXT = "`max_output_tokens`, `timeout_ms`, `yield_time_ms`, `job_id`, and `cancel`";

export function alignTruncation(text: string): string {
	if (!text.startsWith("Warning: truncated output (original token count:")) return text;
	return text.replace(/([^]*?)…\d+ tokens truncated…([^]*)/, (_match, head: string, tail: string) => {
		const header = /Total output lines: \d+\r?\n\r?\n/.exec(head);
		const bodyStart = header ? header.index + header[0].length : 0;
		const footerAt = tail.indexOf("\n\n[Full output:");
		const footer = footerAt < 0 ? "" : tail.slice(footerAt);
		if (footerAt >= 0) tail = tail.slice(0, footerAt);
		const end = head.lastIndexOf("\n"), start = tail.indexOf("\n");
		if (end >= bodyStart && head.slice(bodyStart, end + 1).trim()) head = head.slice(0, end + 1);
		if (start >= 0 && tail.slice(start + 1).trim()) tail = tail.slice(start + 1);
		return `${head.trimEnd()}\n... output truncated ...\n${tail}${footer}`;
	});
}

export function scriptDescription(description: string): string {
	const docsPath = /When a script does not work as described: (.+codemode\.md)\./.exec(description)?.[1];
	const lines = [
		"Filter, join or compare results in codemode. Chain calls when earlier results determine whether and how to proceed. Return the evidence needed to interpret the outcome, including any counterexamples.",
		"",
		"QuickJS runs the body of an async function with top-level `await` and `return`. Use tools for files, shell and network access. For Node APIs such as `Buffer` and `process`, run Node in the terminal.",
		"- `await tools.<name>(args)` yields text or the declared result. Calls can reject or report failure in the result itself. Check fields such as `isError` and `exit_code` before relying on success.",
		"- Use `Promise.allSettled` when the other results still matter after a rejection. Exiting the script ends pending waits. Completed actions persist and processes may keep running.",
		"- `return`, `text(value)` and `console.log(...)` show results. Pass errors and settled results directly to preserve error details. `image(value)` displays an image block, data URL or base64 image. `exit()` ends the script successfully.",
		"- `store(key, value)` and `load(key)` share JSON across scripts on this branch. Store updates persist only on success. For a background script, that happens when you collect its result.",
		"",
		`Optional first line (defaults shown)\n\`${CODEMODE_OPTIONS_PREFIX} {"max_output_tokens": ${DEFAULT_SCRIPT_OUTPUT_TOKENS}, "yield_time_ms": ${DEFAULT_CODEMODE_YIELD_MS}}\``,
		`- \`yield_time_ms\` limits this wait (max ${MAX_WAIT_MS} ms, 0 for immediate return). Set \`timeout_ms\` for a script-wide deadline including the wait for a worker.`,
		"- If the wait expires mid-script, execution continues in the background. To wait, collect once or cancel, send the `job_id` in a new codemode call with no executable code. A terminal `session_id` tracks the command separately.",
		"",
		"Discover tools callable from this script with `await api(...)`. A tool name gives its full signature, a namespace lists its tools and `{query, namespace?, limit?}` searches by capability. One call can combine lookups.",
		"- `ALL_TOOLS`, `await searchTools(query, {limit?, namespace?})` and `await describeNamespace(name)` expose the catalog as data. `await describeTool(name)` throws if the tool is unavailable.",
		`- \`models\` supports classification and image generation.${docsPath ? ` See ${docsPath} for the Models API reference.` : ""}`,
	];
	return lines.join("\n");
}

const MAX_TIMEOUT_MS = 2_147_483_647;

export type ParsedCode =
	| { kind: "passthrough" }
	| { kind: "script"; yieldTimeMs: number; timeoutMs?: number; maxOutputTokens?: number; eol?: string; body: string }
	| { kind: "job"; jobId: string; cancel: boolean; yieldTimeMs: number };

function isNonNegSafeInt(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** True when text contains only whitespace and JS line/block comments (for grammar-valid control stubs). */
function isCommentsAndWhitespaceOnly(text: string): boolean {
	let i = 0;
	while (i < text.length) {
		const ch = text[i];
		if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f" || ch === "\v" || ch === "\u00a0" || ch === "\ufeff" || ch === "\u2028" || ch === "\u2029") {
			i++;
			continue;
		}
		if (ch === "/" && text[i + 1] === "/") {
			i += 2;
			while (i < text.length && text[i] !== "\n" && text[i] !== "\r" && text[i] !== "\u2028" && text[i] !== "\u2029") {
				i++;
			}
			continue;
		}
		if (ch === "/" && text[i + 1] === "*") {
			const end = text.indexOf("*/", i + 2);
			if (end < 0) return false;
			i = end + 2;
			continue;
		}
		return false;
	}
	return true;
}

export function parsePrimeOptions(code: string): ParsedCode {
	if (!code.trim()) return { kind: "passthrough" };
	const lines = code.split("\n");
	if (lines.some((line, index) => index > 0 && line.trimStart().startsWith(CODEMODE_OPTIONS_PREFIX))) {
		return { kind: "passthrough" };
	}
	const firstLine = lines[0]!.replace(/\r$/, "");
	const trimmed = firstLine.trimStart();
	if (!trimmed.startsWith(CODEMODE_OPTIONS_PREFIX)) {
		return { kind: "script", yieldTimeMs: DEFAULT_CODEMODE_YIELD_MS, body: code };
	}
	const directive = trimmed.slice(CODEMODE_OPTIONS_PREFIX.length).trim();
	if (!directive) return { kind: "passthrough" };
	let raw: unknown;
	try {
		raw = JSON.parse(directive);
	} catch {
		return { kind: "passthrough" };
	}
	if (!isRecord(raw)) {
		return { kind: "passthrough" };
	}
	for (const key of Object.keys(raw)) {
		if (!SUPPORTED_PRIME_OPTIONS.has(key)) {
			throw new Error(`@options only supports ${SUPPORTED_PRIME_OPTIONS_TEXT}; got \`${key}\``);
		}
	}
	const { max_output_tokens, timeout_ms, yield_time_ms, job_id, cancel } = raw;
	if (max_output_tokens !== undefined && !isNonNegSafeInt(max_output_tokens)) {
		throw new Error("@options field `max_output_tokens` must be a non-negative safe integer");
	}
	if (timeout_ms !== undefined && (!isNonNegSafeInt(timeout_ms) || timeout_ms === 0 || timeout_ms > MAX_TIMEOUT_MS)) {
		throw new Error(`@options field \`timeout_ms\` must be a positive integer up to ${MAX_TIMEOUT_MS}`);
	}
	if (yield_time_ms !== undefined && !isNonNegSafeInt(yield_time_ms)) {
		throw new Error("@options field `yield_time_ms` must be a non-negative safe integer");
	}
	if (cancel !== undefined && typeof cancel !== "boolean") {
		throw new Error("@options field `cancel` must be a boolean");
	}
	if (job_id !== undefined && (typeof job_id !== "string" || !job_id.trim())) {
		throw new Error("@options field `job_id` must be a non-empty string");
	}
	if (cancel !== undefined && job_id === undefined) {
		throw new Error("@options field `cancel` requires `job_id`.");
	}
	const yieldTimeMs = Math.min(MAX_WAIT_MS, yield_time_ms ?? DEFAULT_CODEMODE_YIELD_MS);
	const newline = code.indexOf("\n");
	const body = newline === -1 ? "" : code.slice(newline + 1);
	if (job_id !== undefined) {
		if (max_output_tokens !== undefined || timeout_ms !== undefined) {
			throw new Error("@options field `job_id` cannot be combined with `max_output_tokens` or `timeout_ms`.");
		}
		if (body && !isCommentsAndWhitespaceOnly(body)) {
			throw new Error("Do not include executable JavaScript when passing `job_id`; run a separate codemode call for new code.");
		}
		return { kind: "job", jobId: job_id.trim(), cancel: cancel === true, yieldTimeMs };
	}
	if (newline === -1 || !body.trim()) {
		return { kind: "passthrough" };
	}
	const eol = newline > 0 && code[newline - 1] === "\r" ? "\r\n" : "\n";
	return { kind: "script", yieldTimeMs, timeoutMs: timeout_ms, maxOutputTokens: max_output_tokens, eol, body };
}

export function buildForwardCode(parsed: Extract<ParsedCode, { kind: "script" }>, body: string, remainingMs?: number): string {
	if (!parsed.eol) return body;
	// Keep the options line for source locations, forwarding only Pi's fields.
	const timeout_ms = remainingMs === undefined ? undefined : Math.max(1, Math.round(remainingMs));
	return `${CODEMODE_OPTIONS_PREFIX} ${JSON.stringify({ max_output_tokens: parsed.maxOutputTokens, timeout_ms })}${parsed.eol}${body}`;
}
