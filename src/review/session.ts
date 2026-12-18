import type { AssistantMessage } from "@earendil-works/pi-ai";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
	createAgentSession, createMcpExtension, DefaultResourceLoader, getAgentDir,
	SessionManager, SettingsManager, type ExtensionAPI, type ExtensionContext, type ExtensionFactory, type McpServerConfig, type UsageRecord,
} from "@earendil-works/pi-coding-agent";
import { resolveFilePath } from "../file-contract.ts";
import primeTools from "../tools.ts";
import tuiRedaction from "../tui-redaction.ts";
import { inside } from "./changes.ts";
import type { ReviewActivity } from "./card.ts";

// Pi's internal getMcpToolExposure is not exported. Exact names take precedence,
// then the first matching pattern. Only '*' is a wildcard.
function exposureFor(server: McpServerConfig, tool: string) {
	const overrides = server.toolExposure ?? {};
	if (Object.hasOwn(overrides, tool)) return overrides[tool];
	for (const [pattern, exposure] of Object.entries(overrides)) {
		if (!pattern.includes("*")) continue;
		const source = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*");
		if (new RegExp("^" + source + "$").test(tool)) return exposure;
	}
	return server.exposure ?? "codemode";
}

// Never start a project server or copy credentials into the playground. Let Pi
// validate registrations and manage the selected connections and tool schemas.
export function reviewMcp(agentDir: string, allow = process.env.PI_PRIME_REVIEW_MCP, ready?: Promise<unknown>): ExtensionFactory[] {
	const entries = allow?.split(",").map(s => s.trim()).filter(Boolean);
	if (!entries?.length) return [];
	const source = join(agentDir, "mcp.json");
	const { mcpServers = {} }: { mcpServers?: Record<string, McpServerConfig> } =
		JSON.parse(readFileSync(source, "utf8").replace(/^\uFEFF/, ""));
	const selected = new Map<string, McpServerConfig>();
	for (const entry of entries) {
		const [name, tool, extra] = entry.split("/");
		const server = Object.hasOwn(mcpServers, name) && mcpServers[name];
		if (!server || server.enabled === false || tool === "" || extra !== undefined ||
			tool?.includes("*") || (tool && Object.hasOwn(Object.prototype, tool)))
			throw Error("Unknown or disabled review MCP selection: " + entry);
		if (!tool || entries.includes(name)) {
			selected.set(name, server);
			continue;
		}
		const exposure = exposureFor(server, tool);
		if (exposure === "hidden") throw Error("Hidden review MCP tool: " + entry);
		selected.set(name, {
			...server, exposure: "hidden",
			toolExposure: { ...selected.get(name)?.toolExposure, [tool]: exposure },
		});
	}
	const local = [...selected.values()].some(server => "command" in server);
	const mcp = createMcpExtension({
		loadConfig: () => ({ servers: [], errors: [] }),
		startupWaitMs: local ? undefined : 0,
	});
	return [
		async pi => {
			// A stdio server can inspect the working directory at startup. HTTP servers
			// can connect in the background while Pi prepares the copy and the first turn.
			if (local) await ready;
			await mcp(pi);
		},
		pi => { for (const [name, server] of selected) pi.registerMcpServer(name, server); },
	];
}

// Catch mistaken absolute paths and links, including calls from codemode.
// A local shell still runs with the user's privileges. This is not an OS sandbox.
function inPlayground(cwd: string, input: string) {
	let path = resolveFilePath(input, cwd);
	if (!inside(cwd, path)) return false;
	while (!lstatSync(path, { throwIfNoEntry: false })) {
		const parent = dirname(path);
		if (parent === path || !inside(cwd, parent)) return false;
		path = parent;
	}
	try {
		return inside(cwd, realpathSync.native(path));
	} catch {
		return false;
	}
}

// Keep review transcripts out of the main session list. Respect --no-session.
export function reviewSession(ctx: ExtensionContext, cwd: string) {
	const parentSession = ctx.sessionManager.getSessionFile();
	return parentSession
		? SessionManager.create(cwd, join(ctx.sessionManager.getSessionDir(), "reviews", ctx.sessionManager.getSessionId()), { parentSession })
		: SessionManager.inMemory(cwd);
}

export async function investigate(
	ctx: ExtensionContext,
	route: Pick<ExtensionContext, "model" | "thinkingLevel">,
	cwd: string,
	systemPrompt: string,
	intent: string,
	signal: AbortSignal,
	usage: UsageRecord[],
	ready: Promise<unknown>,
	settings: ReturnType<ExtensionAPI["getSettings"]> = {},
	sessionManager = reviewSession(ctx, cwd),
	activity?: ReviewActivity,
) {
	const { model, thinkingLevel } = route;
	if (!model) throw Error("No model selected.");
	const agentDir = join(dirname(cwd), "agent");
	const artifacts = join(dirname(cwd), "artifacts");
	const outputs = new Map<string, string>();
	let investigated = false;
	let last: AssistantMessage | undefined;
	const record = (pi: ExtensionAPI) => {
		// A custom preamble suppresses Pi's whole rules section. Keep each direct
		// tool's own hints. Codemode already describes the tools it wraps.
		pi.on("before_agent_start", ({ systemPromptOptions: options }) => {
			const hints = options.selectedTools.filter(name => !options.hiddenTools.includes(name))
				.flatMap(name => options.toolGuidelines[name] ?? []);
			if (hints.length) options.sections.tool_guidelines = [...new Set(hints)].join("\n");
		});
		pi.on("tool_call", async ({ toolName, input }) => {
			await ready;
			signal.throwIfAborted();
			const path = toolName === "exec_command" ? input.workdir :
				["read", "write", "edit"].includes(toolName) && "path" in input ? input.path : undefined;
			if (typeof path !== "string" || inPlayground(cwd, path)) return;
			if (toolName === "read") {
				const file = resolveFilePath(path, cwd);
				if (inPlayground(artifacts, file)) return;
				if (outputs.has(file) && realpathSync.native(file) === outputs.get(file)) return;
			}
			return { block: true, reason: "Use a path inside the review playground." };
		});
		pi.on("tool_result", event => {
			const tool = event.toolName;
			// Pi spills truncated output to OS temp. Trust only paths issued by Pi
			// in this session's tool metadata, never paths embedded in model text.
			if (["codemode", "bash", "powershell", "read_mcp_resource"].includes(tool) || tool.startsWith("mcp__")) {
				const file = (event.details as { fullOutputPath?: unknown } | undefined)?.fullOutputPath;
				if (typeof file === "string" && lstatSync(file, { throwIfNoEntry: false })?.isFile())
					outputs.set(resolve(file), realpathSync.native(file));
			}
			if (event.isError) return;
			if (["read", "exec_command", "terminal_io", "bash", "powershell", "grep"].includes(tool) ||
				tool.startsWith("mcp__")) investigated = true;
		});
		pi.on("message_end", ({ message }) => {
			if (message.role !== "assistant") return;
			last = message;
			usage.push({ kind: "review", provider: message.provider, model: message.model, usage: message.usage });
		});
		pi.on("session_compact", ({ compactionEntry }) => {
			if (compactionEntry.usage) usage.push({
				kind: "review", provider: model.provider, model: model.id, usage: compactionEntry.usage, note: "Review compaction",
			});
		});
	};

	const { retry, transport, httpIdleTimeoutMs, websocketConnectTimeoutMs, thinkingBudgets } = settings;
	const settingsManager = SettingsManager.inMemory({
		cacheWarming: "off", compaction: { enabled: true },
		retry, transport, httpIdleTimeoutMs, websocketConnectTimeoutMs, thinkingBudgets,
	});
	const mcp = reviewMcp(getAgentDir(), process.env.PI_PRIME_REVIEW_MCP, ready);
	const loader = new DefaultResourceLoader({
		cwd, agentDir, settingsManager, systemPrompt, appendSystemPrompt: [],
		noExtensions: true, noContextFiles: true, noSkills: true, noThemes: true, noPromptTemplates: true,
		extensionFactories: [tuiRedaction, primeTools, ...mcp, record],
	});
	await loader.reload();
	const error = loader.getExtensions().errors[0];
	if (error) throw Error("Cannot load review tools: " + error.error);
	signal.throwIfAborted();
	// Pi exposes the parent's ModelRuntime through its ModelRegistry facade.
	// Reuse provider auth and virtual routes, keeping transcript and tools private.
	const modelRuntime = ctx.modelRegistry["runtime"];
	const { session } = await createAgentSession({
		cwd, agentDir, modelRuntime, model, thinkingLevel, settingsManager,
		sessionManager, resourceLoader: loader,
	});
	const unsubscribe = activity && session.subscribe(event => activity.observe(event, session));
	const abort = () => { void session.abort(); };
	const errors: string[] = [];
	try {
		await session.bindExtensions({ mode: "json", onError: e => errors.push(e.error) });
		signal.addEventListener("abort", abort, { once: true });
		signal.throwIfAborted();
		// Keep the assignment searchable as a user message after compaction.
		await session.sendUserMessage(intent);
		signal.throwIfAborted();
		if (errors.length) throw Error(errors[0]);
		if (last?.stopReason !== "stop") throw Error(last?.errorMessage || last?.stopReason || "Incomplete review");
		const raw = last.content.filter(p => p.type === "text").map(p => p.text).join("\n");
		return { raw, investigated };
	} finally {
		signal.removeEventListener("abort", abort);
		unsubscribe?.();
		try {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		} finally {
			session.dispose();
		}
	}
}
