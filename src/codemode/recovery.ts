import { addAbortListener } from "node:events";
import { createHash, randomInt } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { getAgentDir, VERSION, type ExtensionContext, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { onFileWritten, openRegularForRead, validateDevicePath } from "../file-contract.ts";
import { stamps } from "../terminal/detached.ts";
import { resolveBinaryPath } from "../terminal/runtime.ts";
import { redactArgs } from "../tui-redaction/scanner.ts";
import { DEFAULT_CODEMODE_YIELD_MS } from "./options.ts";

// Only persisted file scripts need a checkpoint. The script itself always comes
// from Pi's current branch. Never execute source supplied by a recovery file.
type Execute = ExtensionToolContext["executeTool"];
type Outcome = Awaited<ReturnType<Execute>>;
type Step = {
	name: "read" | "edit" | "write";
	request: string;
	reply?: { order: number; value: Outcome["result"]["structuredContent"] };
	written?: { path: string; hash: string; bytes: number };
};
type Snapshot = {
	version: string;
	source: string;
	expires?: number;
	steps: Step[];
	blocked?: string;
};
const VERSION_KEY = "1/" + VERSION;
const MAX_BYTES = 512 * 1024;
const MAX_AGE = 48 * 60 * 60 * 1000;
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
function requestHash(args: unknown) {
	try { return hash(JSON.stringify(args)); } catch { return undefined; }
}
const directory = () => join(getAgentDir(), "pi-prime-recovery");

function scope(ctx: ExtensionContext) {
	const sm = ctx?.sessionManager;
	const file = sm?.getSessionFile?.();
	if (file) return hash(JSON.stringify([file, sm.getSessionId(), ctx.cwd])) + "-";
}

function findSource(ctx: ExtensionContext, match: (key: string, id: string, code: string) => boolean) {
	const branch = ctx.sessionManager.getBranch();
	const store = branch.filter(e => e.type === "custom" && e.customType === "codemode-store").at(-1)?.id;
	for (let i = branch.length - 1; i >= 0; i--) {
		const e = branch[i]!;
		if (e.type !== "message" || e.message.role !== "assistant") continue;
		for (const part of e.message.content) {
			if (part.type !== "toolCall" || part.name !== "codemode") continue;
			const code = part.arguments.code;
			if (typeof code !== "string") continue;
			const key = hash(JSON.stringify([store, e.id, part.id, code]));
			if (match(key, part.id, code)) return { key, code };
		}
	}
}

function remove(file: string) {
	try { unlinkSync(file); } catch { /* Best effort. Other sessions can claim stale jobs. */ }
}

// A PID may have been recycled before Pi restarts. Use the terminal's existing
// process identity probe, and retain the PID-only guard if the helper is absent.
async function processStamp(pid: number) {
	try {
		const start = (await stamps(resolveBinaryPath(), [pid]))[pid];
		return start ? hash(start).slice(0, 16) : start;
	} catch { return undefined; }
}

let owner: Promise<string> | undefined;
function currentOwner() {
	return owner ??= processStamp(process.pid).then(stamp => stamp ? process.pid + "-" + stamp : String(process.pid));
}

async function inactive(pid: number, recorded?: string) {
	if (pid === 0) return true;
	try { process.kill(pid, 0); }
	catch (err) { if ((err as NodeJS.ErrnoException).code === "ESRCH") return true; }
	if (!recorded) return false;
	const live = await processStamp(pid);
	return live !== undefined && live !== recorded;
}

export async function interruptedScripts(ctx: ExtensionContext) {
	const pending = new Map<string, Checkpoint>();
	const prefix = scope(ctx);
	if (!prefix) return pending;
	let files: string[];
	try { files = readdirSync(directory()); } catch { return pending; }
	for (const file of files) {
		const match = /^([a-f0-9]{64}-)(cm_\d{14})\.(\d+)(?:-([a-f0-9]{16}))?\.json(\.tmp)?$/.exec(file);
		if (!match) continue;
		const path = join(directory(), file);
		try {
			const stat = lstatSync(path);
			if (!stat.isFile()) continue;
			const stale = match[5] || Date.now() - stat.mtimeMs > MAX_AGE;
			if (!stale && (match[1] !== prefix || stat.size > MAX_BYTES)) continue;
			if (!(await inactive(Number(match[3]), match[4]))) continue;
			if (stale) { remove(path); continue; }
			const data: Snapshot = JSON.parse(readFileSync(path, "utf8"));
			if (data.version !== VERSION_KEY || !Array.isArray(data.steps) || !data.steps.length) continue;
			const call = findSource(ctx, key => key === data.source);
			if (call) pending.set(match[2]!, new Checkpoint(match[2]!, prefix, data, path));
		} catch { /* Race with another process or a corrupt checkpoint. */ }
	}
	return pending;
}

export function beginCheckpoint(ctx: ExtensionToolContext, id: string, code: string, timeoutMs?: number) {
	const prefix = scope(ctx);
	if (!prefix) return;
	const call = findSource(ctx, (_, name, source) => id === name && source === code);
	if (!call) return;
	return new Checkpoint("cm_" + randomInt(1e13, 1e14), prefix, {
		version: VERSION_KEY, source: call.key, steps: [], expires: timeoutMs ? Date.now() + timeoutMs : undefined,
	});
}

const uncertain = "A file operation has no confirmed result. Check the affected files before continuing.";

export class Checkpoint {
	private file?: string;
	private owned?: string;
	private stopped = false;
	private issued = 0;
	private delivered = 0;
	private readonly waiting = new Map<number, () => void>();
	private readonly unscanned: Step[] = [];
	private readonly replay: boolean;
	private bytes = 0;
	private lastWrite = 0;
	private failure?: string;

	constructor(readonly id: string, private prefix: string, private data: Snapshot, file?: string) {
		this.file = file;
		this.replay = !!file;
	}

	get recovering() { return this.replay; }

	private path(owner: string) { return join(directory(), this.prefix + this.id + "." + owner + ".json"); }

	// Write intent before dispatch and the receipt before replying to QuickJS.
	// A process death on either side of rename leaves one complete snapshot.
	private save() {
		if (this.stopped || !this.owned) return;
		const file = this.owned;
		const temp = file + ".tmp";
		try {
			// Redacted values would change the script's behavior. Skip recovery
			// entirely when a reply would need masking, including environment secrets.
			if (redactArgs(this.unscanned) !== this.unscanned) return this.discard();
			this.unscanned.length = 0;
			const body = JSON.stringify(this.data);
			if (Buffer.byteLength(body) > MAX_BYTES) return this.discard();
			mkdirSync(directory(), { recursive: true, mode: 0o700 });
			writeFileSync(temp, body, { flag: "wx", mode: 0o600, flush: true });
			renameSync(temp, file);
			this.file = file;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") remove(temp);
			this.discard();
		}
	}

	discard() {
		this.stopped = true;
		if (this.file) remove(this.file);
		this.file = undefined;
	}

	interrupt() {
		this.stopped = true;
		if (!this.file || this.file !== this.owned) return;
		try { renameSync(this.file, this.path("0")); } catch { /* A crash is detected by the owner PID. */ }
		this.file = undefined;
	}

	disable(reason: string) {
		if (this.stopped || this.replay) return;
		if (this.file) {
			this.data.blocked = reason;
			this.save();
		}
		this.stopped = true;
	}

	async claim(ctx: ExtensionToolContext, signal?: AbortSignal) {
		this.owned = this.path(await currentOwner());
		signal?.throwIfAborted();
		const source = this.prefix === scope(ctx) && findSource(ctx, key => key === this.data.source);
		if (!source || !this.file) throw new Error("The script is no longer on this branch or its store changed.");
		try { renameSync(this.file, this.owned); }
		catch { throw new Error("This recovery has already been claimed or discarded."); }
		this.file = this.owned;
		try {
			if (this.data.blocked) throw new Error(this.data.blocked);
			const files = new Map<string, NonNullable<Step["written"]>>();
			const order = new Set<number>();
			for (const step of this.data.steps) {
				if (!["read", "write", "edit"].includes(step.name) || !step.request ||
					!step.reply || !Number.isInteger(step.reply.order) || step.reply.order < 0 ||
					step.reply.order >= this.data.steps.length || order.has(step.reply.order)) throw new Error(uncertain);
				order.add(step.reply.order);
				if (step.name !== "read") {
					if (!step.written || !isAbsolute(step.written.path)) throw new Error(uncertain);
					files.set(step.written.path, step.written);
				}
				if (!ctx.tools.some(tool => tool.name === step.name)) throw new Error("A required file tool is unavailable.");
			}
			if (!files.size) throw new Error(uncertain);
			for (const [path, expected] of files) {
				signal?.throwIfAborted();
				validateDevicePath(path);
				const { handle, stats } = await openRegularForRead(path, "read");
				try {
					const changed = () => new Error(`File changed after the recorded write: ${path}`);
					if (!stats.isFile() || stats.size !== BigInt(expected.bytes)) throw changed();
					const digest = createHash("sha256");
					for await (const block of handle.createReadStream({ autoClose: false, signal, end: expected.bytes })) digest.update(block);
					if (digest.digest("hex") !== expected.hash) throw changed();
				} finally {
					await handle.close();
				}
			}
			const remaining = this.data.expires === undefined ? undefined : this.data.expires - Date.now();
			if (remaining !== undefined && remaining <= 0) throw new Error("The original script deadline expired.");
			return { code: source.code, remaining };
		} catch (error) {
			this.interrupt();
			throw error;
		}
	}

	private stop(message: string): never {
		this.failure ??= message;
		for (const wake of this.waiting.values()) wake();
		this.waiting.clear();
		throw new Error(this.failure);
	}

	// A Promise.all can issue A, B while B settles first. Register both
	// continuations before resolving them, including the newly arrived one.
	private async waitForReply(order: number, signal?: AbortSignal) {
		if (order === this.delivered && this.waiting.size === 0) {
			this.delivered++;
			return;
		}
		await new Promise<void>(resolve => {
			const wake = () => {
				clearTimeout(timer);
				abortListener?.[Symbol.dispose]();
				resolve();
			};
			const timer = setTimeout(wake, DEFAULT_CODEMODE_YIELD_MS);
			const abortListener = signal && addAbortListener(signal, wake);
			this.waiting.set(order, wake);
			queueMicrotask(() => {
				while (this.waiting.has(this.delivered)) {
					const next = this.waiting.get(this.delivered)!;
					this.waiting.delete(this.delivered++);
					next();
				}
			});
		});
		if (this.failure || this.stopped || this.waiting.has(order)) this.stop("Parallel calls diverged during recovery.");
	}

	get problem() {
		if (!this.replay) return;
		return this.failure ?? (this.delivered !== this.data.steps.length ? "Script diverged before the last confirmed write." : undefined);
	}

	// The host keeps Pi's normal sandbox, limits and permission hooks. Only
	// verified past calls are synthetic. A fresh action after replay must be a read.
	wrap(execute: Execute): Execute {
		return async (name, args, options) => {
			if (this.replay) {
				if (this.failure || this.stopped) this.stop("Recovery stopped.");
				const step = this.data.steps[this.issued++];
				if (!step) {
					if (this.problem || name !== "read") this.stop(`Stopped before a new ${name} call. Check the files and continue in a fresh call.`);
					return execute(name, args, options);
				}
				if (step.name !== name || step.request !== requestHash(args)) this.stop("Tool arguments changed during recovery.");
				const { order, value } = step.reply!;
				await this.waitForReply(order, options?.signal);
				return {
					toolCall: { type: "toolCall", id: this.id + "/replay/" + order, name, arguments: args as Outcome["toolCall"]["arguments"] },
					result: { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }], structuredContent: value, details: undefined },
					isError: false,
				};
			}
			if (this.stopped) return execute(name, args, options);
			if (name !== "read" && name !== "edit" && name !== "write") {
				this.disable("The interrupted script used a non-file tool. Check its effects before continuing.");
				return execute(name, args, options);
			}
			const request = requestHash(args);
			if (!request) {
				this.disable(uncertain);
				return execute(name, args, options);
			}
			const step: Step = { name, request };
			const position = this.data.steps.push(step);
			if (name !== "read") this.lastWrite = position;
			if (this.lastWrite && !this.owned) {
				// Keep calls issued together in order while the first write probes ownership.
				this.owned = this.path(await currentOwner());
				options?.signal?.throwIfAborted();
			}
			if (name !== "read") this.save();
			let result: Outcome;
			try {
				result = name === "read" ? await execute(name, args, options) :
					await onFileWritten.run((path, text) => {
						if (!this.stopped) step.written = { path, hash: hash(text), bytes: Buffer.byteLength(text) };
					}, () => execute(name, args, options));
			} catch (error) {
				this.disable(uncertain);
				throw error;
			}
			if (this.stopped) return result;
			if (result.isError || (name !== "read" && !step.written) || result.result.content.some(item => item.type !== "text")) {
				this.disable(uncertain);
				return result;
			}
			const value = result.result.structuredContent ?? result.result.content.filter(item => item.type === "text").map(item => item.text).join("\n");
			step.reply = { value, order: this.delivered++ };
			this.unscanned.push(step);
			try { this.bytes += Buffer.byteLength(JSON.stringify(step)); }
			catch { this.discard(); return result; }
			if (this.bytes > MAX_BYTES) this.discard();
			else if (position <= this.lastWrite) this.save();
			return result;
		};
	}
}
