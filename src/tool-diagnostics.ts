import { Script } from "node:vm";
import type { ToolInfo } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { isDeclarableInputSchema, isDiscoverable, signatureLookup } from "./tool-discovery.ts";

// QuickJS compile failures have a bare frame or none (e.g. an invalid regex).
// Runtime SyntaxErrors from JSON.parse or user code retain their call stack.
const compileError = /^Script error:\nSyntaxError: ([^\n]*)(?:\n    at codemode\.js:(\d+):(\d+))?(?=\n\n|$)/;

function v8SyntaxError(source: string) {
	try {
		// Compile only. Match the async function body and keep source line numbers.
		new Script(`(async () => {\n${source}\n})`, { filename: "codemode.js", lineOffset: -1 });
	} catch (cause) {
		if (!(cause instanceof SyntaxError) || typeof cause.stack !== "string") return;
		const [frame, , marker] = cause.stack.split("\n", 3);
		const line = Number(/^codemode\.js:(\d+)$/.exec(frame)?.[1]);
		const column = (marker?.indexOf("^") ?? -1) + 1;
		// An invalid regex or identifier can be echoed verbatim after Pi's output limit.
		const message = cause.message.length > 360 ? `${cause.message.slice(0, 179)}…${cause.message.slice(-180)}` : cause.message;
		if (line) return { message, line, column };
	}
}

type ScriptLocation = { line: number; column?: number };

function syntaxDiagnostic(source: string, lines: string[], failure: RegExpExecArray) {
	const syntax = v8SyntaxError(source);
	if (!syntax && !failure[2]) return;
	const quickLine = failure[2] ? Number(failure[2]) - 1 : 0;
	const atEnd = syntax && syntax.line > lines.length;
	// V8 may truncate the caret on long lines. Only reuse a column from the same line.
	if (syntax && !atEnd && (syntax.column || syntax.line !== quickLine)) return syntax;

	// The wrapper's closing tokens aren't in the script. An unfinished string
	// can still have an exact opening location from the QuickJS lexer.
	const message = atEnd ? "Unexpected end of input" : syntax?.message ?? failure[1];
	if (quickLine > 0 && quickLine <= lines.length) {
		// QuickJS reports UTF-8 bytes. V8 and String.slice use UTF-16 code units.
		const text = lines[quickLine - 1];
		const column = Buffer.from(text).subarray(0, Number(failure[3]) - 1).toString().length + 1;
		if (atEnd && failure[1] === "unexpected end of string" && text[column - 1] === "`") {
			return { message: "Unterminated template literal", line: quickLine, column };
		}
		return { message, line: quickLine, column };
	}
	let line = lines.length;
	while (line > 1 && !lines[line - 1].trim()) line--;
	return { message, line, column: lines[line - 1].length + 1 };
}

/** Map the wrapper's generated line back to the user's source. */
export function scriptDiagnostic(source: string, error: string): string {
	const lines = source.split(/\r\n|[\r\n\u2028\u2029]/);
	const header = lines[0].trimStart().startsWith("// @options:") ? 1 : 0;
	const failure = compileError.exec(error);
	const syntax = failure && syntaxDiagnostic(source, lines, failure);
	let location: ScriptLocation | undefined;
	let mapped: string;
	if (syntax) {
		location = syntax;
		mapped = `Script error:\nSyntaxError: ${syntax.message}\n    at codemode.js:${syntax.line}${syntax.column ? `:${syntax.column}` : ""}${error.slice(failure[0].length)}`;
	} else {
		mapped = error.replace(/codemode\.js:(\d+)(?::(\d+))?/g, (frame, row, col) => {
			const line = Number(row) - 1;
			if (line <= header || line > lines.length) return frame;
			location ??= { line, column: col ? Number(col) : undefined };
			return `codemode.js:${line}${col ? `:${col}` : ""}`;
		});
	}
	if (!location) return mapped;
	const { line, column } = location;
	const excerpt = lines.slice(Math.max(header, line - 2), Math.min(lines.length, line + 1)).map((text, i) => {
		const row = Math.max(header, line - 2) + i + 1;
		const focus = row === line ? (column ? column - 1 : syntax ? text.length : 0) : 0;
		const start = Math.max(0, Math.min(focus - 100, text.length - 220));
		const visible = text.slice(start, start + 220);
		const prefix = `${row === line ? ">" : " "} ${row} | ${start ? "…" : ""}`;
		const pointer = syntax && row === line && column
			? "\n" + " ".repeat(visibleWidth(prefix + visible.slice(0, focus - start))) + "^" : "";
		return `${prefix}${visible}${start + visible.length < text.length ? "…" : ""}${pointer}`;
	}).join("\n");
	return `${mapped}\n\nSource (${line}${column ? `:${column}` : ""}):\n${excerpt}`;
}

function distance(a: string, b: string): number {
	let row = Array.from({ length: b.length + 1 }, (_, i) => i);
	for (let i = 0; i < a.length; i++) {
		const next = [i + 1];
		for (let j = 0; j < b.length; j++) next.push(Math.min(next[j] + 1, row[j + 1] + 1, row[j] + Number(a[i] !== b[j])));
		row = next;
	}
	return row[b.length];
}

export function compactArgumentError(error: string, toolName: string): string {
	const validation = error.startsWith(`Validation failed for tool "${toolName}":`);
	const malformed = error.startsWith(`Invalid arguments for tool "${toolName}":`);
	if (!validation && !malformed) return error;
	const [issue] = error.split("\n\nReceived arguments:\n", 1);
	const lines = issue.split("\n");
	return [
		...lines.slice(0, 9).map(line => line.length > 360 ? `${line.slice(0, 357)}…` : line),
		...(lines.length > 9 ? [`  … ${lines.length - 9} more validation errors`] : []),
		...(malformed ? ["Send the arguments again as a valid object matching the tool schema."] : []),
	].join("\n");
}

export function closestToolNames(missing: string, names: readonly string[]): string[] {
	return names.filter(name => Math.abs(name.length - missing.length) <= 2)
		.map(name => ({ name, distance: distance(missing, name) }))
		.filter(match => match.distance <= 2)
		.sort((a, b) => a.distance - b.distance)
		.slice(0, 3).map(match => match.name);
}

/** Tell the model how to reach a matching tool from the call path that failed. */
export function toolErrorHint(error: string, tools: readonly (Pick<ToolInfo, "name" | "exposure"> & { parameters?: unknown })[], active: readonly string[], scriptOnly = false): string | undefined {
	const missing = /^Tool ([\p{L}\p{M}\p{N}_$.:/-]+) not found$/u.exec(error)?.[1];
	if (!missing) return;
	const routes = new Map<string, string>();
	for (const tool of tools) {
		const { name, exposure } = tool;
		if (exposure === "hidden") continue;
		const script = active.includes("codemode") && (isDiscoverable(tool) || (exposure === "direct" && active.includes(name)));
		if (active.includes(name) && !(scriptOnly && script)) {
			routes.set(name, `call ${name} directly`);
		} else if (!scriptOnly && isDiscoverable(tool) && isDeclarableInputSchema(tool.parameters) && active.includes("tool_search")) {
			routes.set(name, `load with tool_search({query:${JSON.stringify(name)}}), then call ${name} directly`);
		} else if (script) {
			routes.set(name, `use codemode to inspect the signature with ${signatureLookup(name)}`);
		}
	}
	const names = routes.has(missing) ? [missing] : closestToolNames(missing, [...routes.keys()]);
	if (names.length) return `Tool interface: ${names.map(name => routes.get(name)).join("; ")}.`;
}
