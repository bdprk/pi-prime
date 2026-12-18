import { stripVTControlCharacters } from "node:util";
import {
	getMarkdownTheme, ToolExecutionComponent, type AgentSession, type AgentSessionEvent, type AgentToolResult,
	type AgentToolUpdateCallback, type CodemodeToolDetails, type ExtensionUIContext, type KeybindingHints, type Theme, type ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { Container, Key, Markdown, matchesKey, Text, truncateToWidth, visibleWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import { parseArgs as parseCallPreview } from "../codemode/render.ts";

type Stats = { calls: number; errors: number; compactions: number };
type Live = { stats: Stats; phase: string };
type Details = Live | { stats: Stats; reviewer: string; report: string } | { stats: Stats; interrupted: boolean };
type Row = {
	id: string;
	create: () => ToolExecutionComponent;
	apply?: (view: ToolExecutionComponent) => void;
	view?: ToolExecutionComponent;
	lines?: string[];
};

const actions: Record<string, string> = {
	read: "Reading", write: "Writing", edit: "Editing", grep: "Searching", find: "Searching", ls: "Listing",
	tool_search: "Searching", session_recall: "Recalling", terminal_sessions: "Checking",
};

const windowLines = 12;
const historyCards = 12;

// Only fixed labels belong in the one-line trail. Never echo command text,
// paths, MCP arguments or the Code Mode script.
function action(name: string, args: Record<string, unknown>) {
	if (name === "exec_command") {
		const cmd = typeof args?.cmd === "string" ? args.cmd.trimStart() : "";
		const search = /^(rg|grep|select-string)(?:\.exe)?(?:\s|$)/i.exec(cmd);
		if (search) return ["Searching", search[1].toLowerCase()];
		if (/^git\s+diff(?:\s|$)/i.test(cmd)) return ["Comparing", "git diff"];
		if (/^(?:(?:npm|pnpm|yarn|cargo|go)\s+test|node\s+--test|pytest)(?:\s|$)/i.test(cmd)) return ["Testing", "test"];
		return ["Executing", /^(?:node|node\.exe)(?:\s|$)/i.test(cmd) ? "node" : "shell"];
	}
	if (name === "codemode") return ["Executing", ""];
	if (name === "terminal_io") return ["Waiting", "terminal"];
	return Object.hasOwn(actions, name) ? [actions[name], name] : ["Executing", "tool"];
}

// A clipped Code Mode preview isn't valid JSON. Restore a command for the
// normal redactor or show just the file, never an escaped partial payload.
function previewCall(call: CodemodeToolDetails["calls"][number]) {
	if (!call.args.endsWith("...")) return call;
	const fields = parseCallPreview(call.args);
	if (call.name === "exec_command") return { ...call, args: JSON.stringify(fields) };
	const path = typeof fields.path === "string" ? clean(fields.path).replace(/\s+/g, " ") : "";
	return { ...call, args: path ? path + " …" : "…" };
}

export class ReviewActivity {
	readonly stats: Stats = { calls: 0, errors: 0, compactions: 0 };
	readonly started = performance.now();
	private running = new Map<string, string>();
	private rows: Row[] = [];
	private steps: { label: string; count: number }[] = [];
	private width = 0;
	private top?: number;
	private bottom = 0;
	private paging = false;
	private ui?: ExtensionUIContext;
	private stopPaging?: () => void;
	private phase = "Preparing";
	private lastAction?: { label: string; at: number };
	private update?: AgentToolUpdateCallback<Details>;

	constructor(update?: AgentToolUpdateCallback<Details>, ui?: ExtensionUIContext) {
		this.update = update;
		this.ui = ui;
	}

	show(phase = [...this.running.values()].at(-1) ?? "Thinking") {
		this.phase = phase;
		this.update?.({
			content: [{ type: "text", text: phase }],
			details: { phase, stats: { ...this.stats } },
		});
	}

	status(now: number) {
		// A local read can finish between two TUI frames.
		if (this.phase === "Thinking" && this.lastAction && now - this.lastAction.at < 600) return this.lastAction.label;
		return this.phase;
	}

	trail() {
		if (this.phase === "Verifying") return "";
		return this.steps.map(({ label, count }) => count === 1 ? label : label + " ×" + count).join(" → ");
	}

	observe(event: AgentSessionEvent, session?: AgentSession) {
		switch (event.type) {
			case "message_update": {
				if (!this.update || this.running.size) return;
				const e = event.assistantMessageEvent;
				// A model can spend seconds streaming a script before the first tool
				// starts. Never forward text, reasoning or argument deltas.
				if (e.type === "toolcall_start") {
					const block = e.partial.content[e.contentIndex];
					this.show(block?.type === "toolCall" && block.name === "codemode" ? "Scripting" : "Preparing");
				} else if (e.type === "text_start") this.show("Drafting");
				else if (e.type === "thinking_start") this.show("Thinking");
				break;
			}
			case "tool_execution_start": {
				if (!this.update) return;
				const { toolCallId: id, toolName: name, args } = event;
				const [phase, label] = action(name, args);
				this.running.set(id, phase);
				if (label) {
					const last = this.steps.at(-1);
					if (last?.label === label) last.count++;
					else this.steps.push({ label, count: 1 });
					if (this.steps.length > 3) this.steps.shift();
				}
				// Code Mode renders its nested calls. Only the local trail sees all
				// the individual starts, including reads that finish between frames.
				if (!event.parentToolCallId && session) {
					const renderers = session.extensionRunner.resolveToolRenderers(name, () => session.getToolDefinition(name));
					const cwd = session.sessionManager.getCwd();
					// Code Mode already renders the operations. Its raw JavaScript can
					// repeat a redacted argument as an escaped string literal.
					const preview = name === "codemode" ? {} : args;
					this.rows.push({ id, create: () => new ToolExecutionComponent(name, id, preview,
						{ showImages: false }, renderers, { requestRender() {} } as TUI, cwd) });
					if (this.rows.length > historyCards) {
						const removed = this.rows.shift()!;
						if (this.top !== undefined) this.top = Math.max(0, this.top - (removed.lines?.length ?? 0));
					}
				}
				this.show();
				break;
			}
			case "tool_execution_update":
			case "tool_execution_end": {
				const partial = event.type === "tool_execution_update";
				if (!partial && !event.parentToolCallId) {
					this.stats.calls++;
					if (event.isError) this.stats.errors++;
				}
				if (!this.update || (partial && event.parentToolCallId)) return;
				if (!event.parentToolCallId) {
					const row = this.rows.find(r => r.id === event.toolCallId);
					if (row) {
						const result = partial ? { ...event.partialResult, isError: false }
							: { ...event.result, isError: event.isError, durationMs: event.durationMs };
						row.apply = view => {
							if (event.toolName === "codemode" && result.details?.calls) {
								result.details = { ...result.details, calls: result.details.calls.map(previewCall) };
							}
							view.updateResult(result, partial);
						};
					}
				}
				if (!partial) {
					const label = this.running.get(event.toolCallId);
					if (label && event.toolName !== "codemode") this.lastAction = { label, at: performance.now() };
					this.running.delete(event.toolCallId);
				}
				this.show();
				break;
			}
			case "compaction_start": this.show("Compacting"); break;
			case "compaction_end":
				if (event.result) this.stats.compactions++;
				this.show();
				break;
			case "auto_retry_start": this.show("Retrying"); break;
			case "auto_retry_end": this.show(); break;
		}
	}

	// An unset top follows the tail. A reader looking back stays at the same
	// line when the next result grows or another tool starts.
	private scroll(delta: number) {
		const from = this.top ?? this.bottom;
		const to = Math.max(0, Math.min(this.bottom, from + delta));
		if (to === from) return false;
		this.top = to === this.bottom ? undefined : to;
		return true;
	}

	closeWindow() {
		this.stopPaging?.();
		this.stopPaging = undefined;
		this.top = undefined;
	}

	window(expanded: boolean, theme: Theme, invalidate: () => void): Component {
		if (!expanded) {
			this.closeWindow();
			return new Container();
		}
		// Regular mode leaves the wheel to the terminal. Scope the keyboard
		// alternative to the expanded card, without taking editor focus.
		this.stopPaging ??= this.ui?.onTerminalInput(data => {
			const delta = matchesKey(data, Key.alt("pageUp")) ? -windowLines :
				matchesKey(data, Key.alt("pageDown")) ? windowLines : 0;
			if (!delta || !this.scroll(delta)) return;
			// ToolRenderContext.invalidate also invalidates descendants. Moving
			// the viewport doesn't change the native rows underneath it.
			this.paging = true;
			try { invalidate(); } finally { this.paging = false; }
			return { consume: true };
		});
		return {
			invalidate: () => {
				if (this.paging) return;
				for (const row of this.rows) {
					row.view?.invalidate();
					row.lines = undefined;
				}
			},
			handleMouse: event => {
				if (event.type === "wheel" && event.wheelDelta && this.scroll(event.wheelDelta))
					return { handled: true };
			},
			render: width => this.render(width, theme),
		};
	}

	// Mount Pi's own tool cards only on expansion. Cache their visual lines:
	// a tick of the header animation must not lay out source code again.
	private render(width: number, theme: Theme) {
		const inner = Math.max(1, width - 2);
		let total = 0;
		for (const row of this.rows) {
			if (!row.view) {
				row.view = row.create();
				row.view.setExpanded(true);
			}
			if (row.apply || !row.lines || inner !== this.width) {
				row.apply?.(row.view);
				row.apply = undefined;
				row.lines = row.view.render(inner).filter(line => stripVTControlCharacters(line).trim());
			}
			total += row.lines.length;
		}
		this.width = inner;
		this.bottom = Math.max(0, total - windowLines);
		if (this.top !== undefined && this.top >= this.bottom) this.top = undefined;
		const start = this.top ?? this.bottom;
		const visible: string[] = [];
		let skip = start;
		for (const row of this.rows) {
			const block = row.lines!;
			if (skip >= block.length) { skip -= block.length; continue; }
			visible.push(...block.slice(skip, skip + windowLines - visible.length));
			if (visible.length === windowLines) break;
			skip = 0;
		}
		const size = Math.max(1, Math.round(windowLines * windowLines / Math.max(total, windowLines)));
		const thumb = this.bottom ? Math.round((windowLines - size) * start / this.bottom) : -windowLines;
		const rail = theme.fg("borderMuted", " │");
		const marker = theme.fg(this.top === undefined ? "muted" : "accent", " ┃");
		return Array.from({ length: windowLines }, (_, i) => {
			const prefix = i >= thumb && i < thumb + size ? marker : rail;
			return truncateToWidth(prefix + (visible[i] ?? ""), width, "…");
		});
	}
}

function clean(text: string) {
	return stripVTControlCharacters(text).replace(/\r\n/g, "\n")
		.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "");
}

function duration(ms: number) {
	const seconds = Math.floor(ms / 1000);
	return String(Math.floor(seconds / 60)).padStart(2, "0") + ":" + String(seconds % 60).padStart(2, "0");
}

type Context = Pick<KeybindingHints, "keyHint" | "keyText"> & {
	toolCallId: string; expanded: boolean; isPartial: boolean; isError: boolean; durationMs?: number; outputPad: number;
	invalidate: () => void;
};

const wave = "▁▂▄▆▇▆▄▂";
function icon(phase: string, now: number) {
	const tick = Math.floor(now / 110);
	if (phase !== "Thinking") return (wave + wave).slice(tick % wave.length, tick % wave.length + 5);
	const frame = tick % 38;
	if (frame === 0 || frame === 22) return "[─ ─]";
	if (frame >= 9 && frame < 15) return "[ ••]";
	if (frame >= 25 && frame < 30) return "[•• ]";
	return "[• •]";
}
const title = (theme: Theme) => theme.fg("toolTitle", theme.bold("Reviewer"));

export function reviewRenderers(active: ReadonlyMap<string, ReviewActivity>) {
	return {
		renderShell: "self" as const,
		renderCall(_args: unknown, theme: Theme, ctx: Context): Component {
			if (!ctx.isPartial) return new Container();
			return {
				invalidate() {},
				render(width) {
					const now = performance.now();
					const activity = active.get(ctx.toolCallId);
					const action = activity?.status(now) ?? "Preparing";
					const phase = theme.fg("muted", action);
					const elapsed = ctx.expanded && activity ? theme.fg("dim", "  " + duration(now - activity.started)) : "";
					const left = " ".repeat(ctx.outputPad) + theme.fg("accent", icon(action, now)) + "  ";
					const label = left + title(theme) + "  " + phase;
					if (visibleWidth(label) > width) return [truncateToWidth(left + phase, width, "…")];
					const trail = activity?.trail();
					const detail = trail ? theme.fg("dim", "  ·  " + trail) : "";
					return [visibleWidth(label + detail + elapsed) <= width ? label + detail + elapsed :
						visibleWidth(label + elapsed) <= width ? label + elapsed : label];
				},
			};
		},
		renderResult(result: AgentToolResult<Details>, options: ToolRenderResultOptions, theme: Theme, ctx: Context): Component {
			const body = new Container();
			if (options.isPartial) {
				return active.get(ctx.toolCallId)?.window(options.expanded, theme, ctx.invalidate) ?? body;
			}
			const data = result.details;
			const stopped = data && "interrupted" in data && data.interrupted;
			const status = ctx.isError ? theme.fg("error", stopped ? "审核已中断" : "审核未完成")
				: theme.fg("success", "审核完成");
			const elapsed = ctx.durationMs !== undefined ? theme.fg("dim", "  " + duration(ctx.durationMs)) : "";
			const hint = !options.expanded && !ctx.isError && ctx.keyText("app.tools.expand")
				? "  " + ctx.keyHint("app.tools.expand", "查看报告") : "";
			const header = " ".repeat(ctx.outputPad) + theme.fg(ctx.isError ? "error" : "success", ctx.isError ? "✗ " : "✓ ")
				+ title(theme) + "  " + status + elapsed;
			body.addChild({ invalidate() {}, render: width =>
				[truncateToWidth(visibleWidth(header + hint) <= width ? header + hint : header, width, "…")] });
			if (ctx.isError && !stopped) {
				body.addChild(new Text(theme.fg("error", result.content.map(c => c.type === "text" ? clean(c.text) : "").join("\n")), ctx.outputPad, 0));
			}
			if (!ctx.isError && options.expanded && data && "report" in data) {
				body.addChild(new Text(theme.fg("dim", data.reviewer), ctx.outputPad, 0));
				body.addChild(new Markdown(clean(data.report), ctx.outputPad, 0, getMarkdownTheme()));
			}
			return body;
		},
	};
}
