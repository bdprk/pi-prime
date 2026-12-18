// Exercise Pi's real session file, nested tool hooks, QuickJS worker and extension loader.
// Only the model response is scripted. The first process exits inside a tool hook.
import assert from "node:assert/strict";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createAssistantMessageEventStream, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";

const [cwd, scenario, action] = process.argv.slice(2);
const agentDir = process.env.PI_CODING_AGENT_DIR;
let begin = action === "begin";
const suffixRead = Promise.withResolvers();
const verifyReached = Promise.withResolvers();
const release = Promise.withResolvers();
const sessions = join(cwd, "sessions");
const pointer = join(cwd, "session");
const sessionManager = begin ? SessionManager.create(cwd, sessions) : SessionManager.open(readFileSync(pointer, "utf8"), sessions);
if (begin) writeFileSync(pointer, sessionManager.getSessionFile());
if (action === "branch") sessionManager.branch(sessionManager.getBranch().find(e => e.type === "message" && e.message.role === "user").id);
if (action === "store") sessionManager.appendCustomEntry("codemode-store", { set: { changed: true }, delete: [] });
const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
const model = modelRuntime.getModel("openai", "gpt-4.1");
await modelRuntime.setRuntimeApiKey(model.provider, "offline");
const settingsManager = SettingsManager.inMemory({ cacheWarming: "off", compaction: { enabled: false } });
let hint;
const loader = new DefaultResourceLoader({
	cwd, agentDir, settingsManager, additionalExtensionPaths: [process.env.PI_PRIME_TEST_PACKAGE || resolve(".")],
	noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
	extensionFactories: [pi => {
		pi.on("before_agent_start", ({ systemPromptOptions }) => {
			hint = systemPromptOptions.sections.codemode;
		});
		pi.on("tool_call", async event => {
			if (!event.parentToolCallId) return;
			appendFileSync(join(cwd, "calls"), event.toolName + " " + event.input.path + "\n");
			if (begin && scenario === "reverse" && event.toolName === "read" && event.input.path === "file.txt") {
				await suffixRead.promise;
			}
			if (event.toolName === "read" && event.input.path === "./file.txt") {
				if (begin && scenario === "reload") {
					verifyReached.resolve();
					await release.promise;
					return;
				}
				if (begin) process.exit(37);
				if (scenario === "denied") return { block: true, reason: "read forbidden after restart" };
			}
		});
		pi.on("tool_result", event => {
			if (event.toolName === "read" && event.input.path === "suffix.txt") setImmediate(suffixRead.resolve);
			if (begin && event.toolName === "edit" && scenario === "uncertain") process.exit(37);
		});
	}],
});
await loader.reload();
const { session } = await createAgentSession({
	cwd, agentDir, model, modelRuntime, tools: ["read", "edit", "write", "codemode"],
	resourceLoader: loader, settingsManager, sessionManager,
});
await session.bindExtensions({});
const code = [
	["background", "reload"].includes(scenario) ? '// @options: {"yield_time_ms":0}' : '',
	'const order = [];',
	'const [a, b] = await Promise.all([tools.read({path: "file.txt", forEdit: true}).then(v => (order.push(1), v)), tools.read({path: "suffix.txt"}).then(v => (order.push(2), v))]);',
	scenario === "reverse" ? 'if (order.join("") !== "21") throw Error("reply order changed");' : '',
	scenario === "background" ? 'await tools.write({path: "file.txt", content:a.oldText + b});' :
		'await tools.edit({path: "file.txt", edits: [{oldText: a.oldText, newText: a.oldText + b}]});',
	'const final = await tools.read({path: "./file.txt"});',
	scenario === "extra" ? 'try { await tools.write({path:"again.txt", content:"bad"}) } catch {}' : '',
	'return "verified " + final;',
].join("\n");
let count = 0;
let id = "script-" + action + "-" + process.pid;
session.agent.streamFunction = (_model, context) => {
	const stream = createAssistantMessageEventStream();
	const use = ++count === 1;
	const sections = context.messages.filter(m => m.role === "system").map(m => m.sections?.codemode ?? "").join("\n");
	const match = /Interrupted file script job_id\(s\): (cm_[a-f0-9]+)/.exec(sections || hint || "");
	const inspect = ["inspect", "branch", "store"].includes(action);
	if (!begin && use && !inspect) assert.ok(match, "no interrupted job on the resumed branch");
	const source = inspect ? `return "${match ? "visible" : "hidden"}"` : begin ? code : "// @options: " + JSON.stringify({
		job_id: match?.[1], ...(action === "cancel" && { cancel: true }), ...(action === "poll" && { yield_time_ms: 0 }),
	}) + "\n// wait";
	stream.push({ type: "done", reason: use ? "toolUse" : "stop", message: {
		role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: use ? "toolUse" : "stop",
		content: use ? [{ type: "toolCall", id, name: "codemode", arguments: { code: source } }] : [{ type: "text", text: "done" }],
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	} });
	return stream;
};
try {
	await session.prompt(begin ? "Edit the file and verify it." : "Continue the interrupted file script.");
	if (scenario === "reload") {
		await verifyReached.promise;
		await session.reload();
		release.resolve();
		begin = false;
		count = 0;
		id = "after-reload";
		await session.prompt("Continue the interrupted file script.");
	}
	const res = session.messages.findLast(m => m.role === "toolResult" && m.toolCallId === id);
	if (!res) throw new Error("Missing result: " + JSON.stringify(session.messages.at(-1)).slice(0, 350));
	if (begin && scenario === "background" && !res.isError) {
		await new Promise((_, reject) => setTimeout(() => reject(Error("Background job did not reach verification")), 15000));
	}
	console.log(JSON.stringify({ isError: !!res.isError, content: res.content }));
} finally {
	try { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); }
	finally { session.dispose(); }
}
