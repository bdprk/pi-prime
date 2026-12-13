import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { getCurrentTools, createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRegistry, ModelRuntime, SessionManager, SettingsManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import review, { parseReview } from "../src/review/index.ts";
import { defaultIntent, reviewer, type runReview } from "../src/review/flow.ts";
import { investigate, reviewMcp } from "../src/review/session.ts";
import { workspace } from "../src/review/changes.ts";

const model = {
	id: "gpt-offline-test",
	name: "fixture",
	provider: "offline",
	api: "openai-completions" as const,
	input: ["text" as const],
	reasoning: false,
	baseUrl: "http://127.0.0.1",
	contextWindow: 65536,
	maxTokens: 1024,
	cost: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 },
};
const tool = (
	id: string,
	name: string,
	args: Extract<AssistantMessage["content"][number], { type: "toolCall" }>["arguments"],
) => ({ type: "toolCall" as const, id, name, arguments: args });
const text = (text: string) => ({ type: "text" as const, text });
function reply(content: AssistantMessage["content"], input = 1) {
	const stream = createAssistantMessageEventStream();
	const reason = content.some((x) => x.type === "toolCall") ? "toolUse" : "stop";
	const message: AssistantMessage = {
		role: "assistant",
		content,
		stopReason: reason,
		timestamp: Date.now(),
		provider: model.provider,
		model: model.id,
		api: model.api,
		usage: { input, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: input + 2, cost: { ...model.cost, total: 0 } },
	};
	stream.push({ type: "done", reason, message });
	return stream;
}

async function fixture(t: TestContext, persist = false) {
	const root = mkdtempSync(join(tmpdir(), "pi-review-test-"));
	const cwd = join(root, "work");
	mkdirSync(cwd);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const save = (f: string, content: string) => writeFileSync(join(cwd, f), content);
	const read = (f: string) => readFileSync(join(cwd, f), "utf8");
	const git = (...args: string[]) =>
		execFileSync("git", ["-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8" });
	for (const f of ["a.txt", "b.txt"]) save(f, "before\r\n");
	const sm = persist ? SessionManager.create(cwd, join(root, "sessions")) : SessionManager.inMemory(cwd);
	const original = sm.appendMessage({ role: "user", timestamp: Date.now(), content: "OLD_CONTEXT" });
	sm.appendContextEdit(original, { content: "EFFECTIVE_CONTEXT" });
	const settingsManager = SettingsManager.inMemory({ cacheWarming: "off", compaction: { enabled: false } });
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir: root,
		settingsManager,
		noExtensions: true,
		noThemes: true,
		noContextFiles: true,
		noSkills: true,
		noPromptTemplates: true,
		extensionFactories: [review],
	});
	await loader.reload();
	const runtime = await ModelRuntime.create({
		authPath: join(root, "auth.json"),
		modelsPath: null,
		refreshOnCreate: false,
	});
	const { session } = await createAgentSession({
		cwd,
		agentDir: root,
		modelRuntime: runtime,
		model,
		resourceLoader: loader,
		settingsManager,
		sessionManager: sm,
		tools: ["read", "edit", "write", "review"],
	});
	t.after(() => session.dispose());
	const errors: string[] = [];
	const unused = async (): Promise<never> => {
		throw Error("Unexpected session switch.");
	};
	await session.bindExtensions({
		mode: "json",
		commandContextActions: {
			waitForIdle: () => session.waitForIdle(),
			newSession: unused,
			fork: unused,
			navigateTree: unused,
			switchSession: unused,
			reload: unused,
		},
		onError: (e) => errors.push(e.error),
	});
	return { session, sm, save, read, cwd, root, git, errors, runtime };
}

type Request = { messages: { role: string; content: unknown }[] };
const names = (ctx: Request) => getCurrentTools(ctx.messages).map(t => t.name).sort();

const direct = { ...model, id: "check", provider: "other", reasoning: true, thinkingLevelMap: { max: "max" } };
const directTools = ["codemode", "edit", "exec_command", "read", "terminal_sessions", "write", "write_stdin"];

async function setup(t: TestContext, persist = false) {
	for (const key of ["PI_PRIME_REVIEW_MODEL", "PI_PRIME_REVIEW_MCP", "PI_PRIME_MFT_SERVICE"]) {
		const prior = process.env[key];
		delete process.env[key];
		t.after(() => {
			if (prior === undefined) delete process.env[key];
			else process.env[key] = prior;
		});
	}
	process.env.PI_PRIME_MFT_SERVICE = "0";
	process.env.PI_PRIME_REVIEW_MODEL = "other/check:max";
	t.mock.method(ModelRegistry.prototype, "getAvailable", () => [direct]);
	const f = await fixture(t, persist);
	f.git("init", "-q");
	f.git("config", "core.autocrlf", "false");
	f.save("AGENTS.md", "Use inclusive ranges.");
	f.git("add", ".");
	f.git(
		"-c",
		"user.name=Test",
		"-c",
		"user.email=test@example.invalid",
		"-c",
		"commit.gpgSign=false",
		"commit",
		"-qm",
		"base",
	);
	t.mock.method(f.runtime, "hasConfiguredAuth", () => true);
	return f;
}

test("parses natural intent without treating it as a file list", () => {
	assert.deepEqual(parseReview("  看下刚才的改动有没有引入回归。  "), {
		intent: "看下刚才的改动有没有引入回归。",
		model: undefined,
	});
	assert.deepEqual(parseReview("--model=other/check:max 看全仓"), { model: "other/check:max", intent: "看全仓" });
	assert.equal(parseReview(" ").intent, "");
	assert.throws(() => parseReview("--model= 需要审核"));
});

test("copy preserves history, both sides of staging, pending files and raw bytes", async t => {
	const { save, cwd, root, git, read } = await setup(t);
	assert.equal((await workspace(cwd)).dirty, false);
	save("a.txt", "stage\r\n");
	git("add", "a.txt");
	save("a.txt", "\uFEFFcurrent\r\n");
	rmSync(join(cwd, "b.txt"));
	save(".gitignore", "secret\n");
	save("secret", "ignored");
	save("新 文件", "new");
	mkdirSync(join(cwd, "lib"));
	const repo = await workspace(join(cwd, "lib"));
	assert(repo.dirty);
	assert.match(repo.overview, /AGENTS.md/);
	const copy = join(root, "copy");
	const verify = await repo.prepare(copy, t.signal);
	const check = (...args: string[]) => execFileSync("git", args, { cwd: copy, encoding: "utf8" });
	assert.equal(check("remote"), "");
	assert.equal(check("log", "-1", "--format=%s").trim(), "base");
	assert.equal(check("show", ":a.txt"), "stage\r\n");
	assert.equal(check("diff", "--cached"), git("diff", "--cached"));
	assert.equal(check("diff"), git("diff"));
	assert.equal(readFileSync(join(copy, "a.txt"), "utf8"), read("a.txt"));
	assert.equal(readFileSync(join(copy, "新 文件"), "utf8"), "new");
	assert(!existsSync(join(copy, "secret")));
	writeFileSync(join(copy, "a.txt"), "scratch");
	check("add", ".");
	await verify();
	assert.equal(read("a.txt"), "\uFEFFcurrent\r\n");
	save("新 文件", "NEW");
	await assert.rejects(verify, /target changed/);
});

test("review Git objects are borrowed, with private working files, refs and new objects", async t => {
	const { root, cwd, save, git, read } = await setup(t);
	const original = git("rev-parse", "HEAD");
	save("a.txt", "pending");
	git("add", "a.txt");
	const staged = git("ls-files", "--stage");
	const copy = join(root, "playground");
	const verify = await (await workspace(cwd)).prepare(copy, t.signal);
	assert(existsSync(join(copy, ".git", "objects", "info", "alternates")));
	const run = (...args: string[]) => execFileSync("git", args, { cwd: copy, encoding: "utf8" });
	assert.equal(run("show", ":a.txt"), "pending");
	assert.equal(run("show", "HEAD:a.txt"), "before\r\n");
	writeFileSync(join(copy, "a.txt"), "probe");
	run("add", "a.txt");
	run("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgSign=false", "commit", "-qm", "scratch");
	const scratch = run("rev-parse", "HEAD").trim();
	assert.equal(git("rev-parse", "HEAD"), original);
	assert.equal(git("ls-files", "--stage"), staged);
	assert.equal(read("a.txt"), "pending");
	assert.throws(() => execFileSync("git", ["cat-file", "-e", scratch], { cwd, stdio: "ignore" }));
	await verify();
});

test("snapshot preserves empty files and binary tails, rejects same-size edits and releases handles on cancel", async t => {
	const { cwd, root, save } = await setup(t);
	const data = Buffer.alloc(3 * 65536 + 1, 0x86);
	data[data.length - 1] = 0;
	const file = join(cwd, "binary.dat");
	writeFileSync(file, data);
	save("empty", "");
	const repo = await workspace(cwd);
	const copy = join(root, "copy");
	const verify = await repo.prepare(copy, t.signal);
	assert.deepEqual(readFileSync(join(copy, "binary.dat")), data);
	assert.equal(readFileSync(join(copy, "empty")).length, 0);
	data[data.length - 1]++;
	writeFileSync(file, data);
	await assert.rejects(verify, /target changed/);
	const abort = new AbortController();
	const other = join(root, "aborted");
	// Wait until the file is open. Cancelling during asynchronous Git discovery
	// would finish before any file handles were acquired.
	let poll: NodeJS.Immediate;
	const cancelDuringCopy = () => {
		if (existsSync(join(other, "binary.dat"))) abort.abort();
		else poll = setImmediate(cancelDuringCopy);
	};
	poll = setImmediate(cancelDuringCopy);
	try {
		await assert.rejects(repo.prepare(other, abort.signal), { name: "AbortError" });
	} finally {
		clearImmediate(poll);
	}
	rmSync(other, { recursive: true });
});

test("verification ignores changes to ignored files and detects new visible files", async t => {
	const { cwd, root, save } = await setup(t);
	save(".gitignore", "ignored\n");
	save("ignored", "original");
	const verify = await (await workspace(cwd)).prepare(join(root, "copy"), t.signal);
	save("ignored", "changed");
	await verify();
	save("extra", "new");
	await assert.rejects(verify, /target changed/);
});

test("the overview and file list include untracked names outside the invocation directory", async t => {
	const { cwd, root, save, git } = await setup(t);
	mkdirSync(join(cwd, "nested"));
	save("AGENTS.md", "new instructions");
	save("outside space.md", "untracked");
	save("nested/CLAUDE.md", "nested instructions");
	save("nested/two  spaces.txt", "staged");
	git("add", "nested/two  spaces.txt");
	save("nested/two  spaces.txt", "edited");
	const repo = await workspace(join(cwd, "nested"));
	const overview = JSON.parse(repo.overview);
	assert(overview.instructions.includes("nested/CLAUDE.md"));
	assert.match(overview.status, /\?\? outside space\.md/);
	assert.match(overview.status, /^AM nested\/two  spaces\.txt$/m);
	assert.match(overview.status, /^ M AGENTS\.md$/m);
	assert.equal(repo.base, git("rev-parse", "HEAD").trim());
	const dest = join(root, "copy");
	const verify = await repo.prepare(dest, t.signal);
	assert.equal(readFileSync(join(dest, "outside space.md"), "utf8"), "untracked");
	await verify();
	save("outside space.md", "UNTRACKED");
	await assert.rejects(verify, /target changed/);
});

test("a newly initialized workspace detects restaging even with identical status", async t => {
	const { git, cwd, root, save } = await fixture(t);
	git("init", "-q");
	git("add", "a.txt");
	const repo = await workspace(cwd);
	assert(repo.dirty);
	assert.equal(repo.base, "");
	const verify = await repo.prepare(join(root, "copy"), t.signal);
	save("a.txt", "restaged");
	git("add", "a.txt");
	await assert.rejects(verify, /target changed/);
});

test("playgrounds reject links, nested destinations and inherited Git redirection", async t => {
	const { cwd, root } = await setup(t);
	const repo = await workspace(cwd);
	await assert.rejects(repo.prepare(join(cwd, "recursive"), t.signal), /outside/);
	const alias = join(root, "alias");
	symlinkSync(cwd, alias, process.platform === "win32" ? "junction" : "dir");
	await assert.rejects(repo.prepare(join(alias, "indirect"), t.signal), /outside/);
	assert(!existsSync(join(cwd, "indirect")));
	const outside = join(root, "outside");
	mkdirSync(outside);
	writeFileSync(join(outside, "probe"), "outside");
	symlinkSync(outside, join(cwd, "linked"), process.platform === "win32" ? "junction" : "dir");
	await assert.rejects((await workspace(cwd)).prepare(join(root, "copy"), t.signal), /link/);
	process.env.GIT_INDEX_FILE = join(root, "external-index");
	try {
		await assert.rejects(workspace(cwd), /GIT_INDEX_FILE/);
	} finally {
		delete process.env.GIT_INDEX_FILE;
	}
});

test("MCP defaults to none and can narrow a global server to individual tools", async t => {
	const { root } = await setup(t);
	assert.deepEqual(reviewMcp(root), []);
	const server = { command: "node", exposure: "direct", toolExposure: { write: "hidden" } };
	writeFileSync(join(root, "mcp.json"), JSON.stringify({
		mcpServers: { docs: server, other: server, off: { ...server, enabled: false } },
	}));
	for (const invalid of ["missing", "off", "docs/write", "docs/", "docs/foo/bar", "toString"])
		assert.throws(() => reviewMcp(root, invalid));
	const selected: unknown[] = [];
	const registerMcpServer = (...args: unknown[]) => { selected.push(args); };
	const api = { registerMcpServer } as unknown as ExtensionAPI;
	await reviewMcp(root, "docs/search, docs/fetch")[1](api);
	assert.deepEqual(selected, [["docs", {
		command: "node", exposure: "hidden", toolExposure: { search: "direct", fetch: "direct" },
	}]]);
	selected.length = 0;
	await reviewMcp(root, "docs")[1](api);
	assert.deepEqual(selected, [["docs", server]]);
});

test("review MCP waits for the checkout if any selected server uses stdio", async t => {
	const { root, cwd } = await fixture(t);
	writeFileSync(join(root, "mcp.json"), JSON.stringify({
		mcpServers: { local: { command: "node" }, remote: { url: "https://example.invalid/mcp" } },
	}));
	const ready = Promise.reject(Error("copy failed"));
	void ready.catch(() => {});
	const load = async (allow: string) => {
		const loader = new DefaultResourceLoader({
			cwd, agentDir: root, noExtensions: true, noContextFiles: true, noSkills: true,
			noThemes: true, noPromptTemplates: true, extensionFactories: reviewMcp(root, allow, ready),
		});
		await loader.reload();
		return loader.getExtensions().errors;
	};
	assert.deepEqual(await load("remote"), []);
	assert.match((await load("local,remote"))[0].error, /copy failed/);
});

test("clean tree and no intent fails locally; an explicit intent reaches the reviewer", async (t) => {
	const { session, runtime, errors, sm } = await setup(t);
	let n = 0;
	t.mock.method(runtime, "streamSimple", () => {
		n++;
		return reply([text('{"clarify":"请指定要检查的提交。"}')]);
	});
	await session.prompt("/review");
	assert.match(errors[0], /工作区没有.*审核目的/);
	assert.equal(n, 0);
	await session.prompt("/review 看下刚才的改动");
	assert.equal(n, 1);
	assert.match(errors[1], /请指定要检查的提交/);
	assert(!sm.getEntries().some((e) => e.type === "custom_message"));
});

const target = "pending changes against HEAD";
const report = "## Boundary\nstart=end loses the only item. See a.txt:1.\n\nNo runtime tests.";
const result = JSON.stringify({ target, report });
type Report = Awaited<ReturnType<typeof runReview>>;

test("an immediate reviewer tool cannot run if playground preparation fails", async t => {
	const { root, session, runtime } = await setup(t);
	const cwd = join(root, "pending", "work");
	mkdirSync(cwd, { recursive: true });
	let fail!: (reason: Error) => void;
	const ready = new Promise<void>((_resolve, reject) => { fail = reject; });
	// The outer flow normally observes the rejection alongside the running investigation.
	void ready.catch(() => {});
	let turns = 0;
	t.mock.method(runtime, "streamSimple", () => {
		if (turns++) return reply([text(result)]);
		fail(Error("failed to verify the copy"));
		return reply([tool("write", "write", { path: "premature", content: "too soon" })]);
	});
	const ctx = session.extensionRunner.createContext();
	await investigate(ctx, { model: direct, thinkingLevel: "max" }, cwd, reviewer, "Check this",
		t.signal, [], ready);
	assert.equal(turns, 2);
	assert(!existsSync(join(cwd, "premature")));
});

test("an instant reviewer can read the private Git config only after the mirror is ready", async t => {
	const { session, runtime, errors } = await setup(t);
	let config = "";
	t.mock.method(runtime, "streamSimple", (_m: unknown, ctx: Request) => {
		const read = ctx.messages.find(m => m.role === "toolResult");
		if (!read) return reply([tool("config", "read", { path: ".git/config" })]);
		config = JSON.stringify(read.content);
		return reply([text(result)]);
	});
	session.agent.streamFunction = () => reply([text("checked")]);
	await session.prompt("/review inspect HEAD");
	assert.deepEqual(errors, []);
	assert.match(config, /bare = false/);
	assert.doesNotMatch(config, /remote |mirror = true/);
});

test("saved reviews compact mid-investigation, continue reading and retain a standalone transcript", async t => {
	const { session, sm, save, runtime, errors } = await setup(t, true);
	save("a.txt", "review-source");
	const sessionDir = join(sm.getSessionDir(), "reviews", sm.getSessionId());
	let step = 0;
	let summaries = 0;
	let receivedIntent = false;
	let continued = false;
	t.mock.method(runtime, "streamSimple", (target: typeof direct, ctx: Request, opts?: { reasoning?: string; cacheRetention?: string }) => {
		assert.equal(target.id, "check");
		assert.equal(opts?.reasoning, "max");
		const messages = JSON.stringify(ctx.messages);
		assert.doesNotMatch(messages, /EFFECTIVE_CONTEXT|OLD_CONTEXT/);
		if (opts?.cacheRetention === "none") {
			summaries++;
			receivedIntent ||= messages.includes(defaultIntent);
			return reply([text("Saved review progress")]);
		}
		step++;
		if (step === 1) return reply([text("investigation ".repeat(9000)), tool("a", "read", { path: "a.txt" })]);
		if (step === 2) return reply([tool("b", "read", { path: "b.txt" })], 55000);
		if (step === 3) {
			continued = messages.includes("Saved review progress");
			return reply([tool("c", "read", { path: "a.txt" })]);
		}
		return reply([text(result)]);
	});
	session.agent.streamFunction = () => reply([text("checked")]);
	await session.prompt("/review");
	assert.deepEqual(errors, []);
	assert(summaries > 0);
	assert(receivedIntent, "the compactor must see the review request");
	assert(continued);
	const files = readdirSync(sessionDir);
	assert.equal(files.length, 1);
	const archive = SessionManager.open(join(sessionDir, files[0]));
	assert.equal(archive.getHeader()?.parentSession, sm.getSessionFile());
	assert(!existsSync(archive.getCwd()));
	const entries = archive.getEntries();
	assert(entries.some(e => e.type === "compaction" && e.summary.includes("Saved review progress")));
	assert.match(JSON.stringify(entries), /review-source/);
	assert.doesNotMatch(JSON.stringify(entries), /EFFECTIVE_CONTEXT|OLD_CONTEXT/);
	assert.doesNotMatch(JSON.stringify(sm.getEntries()), /review-source|Saved review progress/);
	assert(sm.getEntries().some(e => e.type === "custom_message" && e.customType === "review"));
	assert(sm.getEntries().some(e => e.type === "usage" && e.kind === "review" && e.note === "Review compaction"));
});

test("GPT uses real pi-prime tools in a disposable copy with only the review instructions", async t => {
	const { session, sm, root, cwd, save, read, runtime, errors } = await setup(t);
	delete process.env.PI_PRIME_REVIEW_MODEL;
	mkdirSync(join(cwd, ".pi"));
	save(".pi/SYSTEM.md", "INJECTED_SYSTEM");
	save(".pi/APPEND_SYSTEM.md", "INJECTED_APPEND");
	save(".pi/mcp.json", JSON.stringify({ mcpServers: { surprise: { command: "missing", exposure: "direct" } } }));
	save("AGENTS.md", "REVIEW_RULE");
	const outside = join(root, "outside.txt");
	let playground = "";
	let preamble: string | undefined;
	let observed = "";
	let request: Request | undefined;
	t.mock.method(runtime, "streamSimple", (_m: unknown, ctx: Request) => {
		if (request) {
			observed = JSON.stringify(ctx.messages.filter(m => m.role === "toolResult"));
			return reply([text(result)]);
		}
		request = ctx;
		const system = ctx.messages.find(m => m.role === "system") as { sections?: Record<string, string> } | undefined;
		preamble = system?.sections?.preamble;
		playground = system?.sections?.cwd?.split("\n")[1] ?? "";
		const code = [
			'const rules = await tools.read({path:"AGENTS.md"}); text(JSON.stringify(rules).length);',
			'text(await tools.write({path:"probe.cjs",content:"console.log(6 * 7)"}));',
			'text(await tools.exec_command({cmd:"node probe.cjs"}));',
			'text(await tools.write({path:"a.txt",content:"temporary"}));',
			'text(await tools.write({path:' + JSON.stringify(outside) + ',content:"outside"}));',
		].join("\n");
		return reply([tool("code", "codemode", { code })]);
	});
	session.agent.streamFunction = () => reply([text("checked")]);
	await session.prompt("/review Verify with a small test");
	assert.deepEqual(errors, []);
	assert(request);
	assert.deepEqual(names(request), ["codemode"]);
	const first = JSON.stringify(request.messages);
	assert(!first.includes("INJECTED_"));
	assert.doesNotMatch(first, /Pi documentation|coding assistant|EFFECTIVE_CONTEXT|OLD_CONTEXT|REVIEW_RULE|mcp__|review\(\{/);
	assert.equal(preamble, reviewer);
	assert.match(observed, /42/);
	assert.match(observed, /inside the review playground/);
	assert.match(first, /forEdit/);
	assert.equal(first.split("Scope each file read").length - 1, 1);
	assert.match(first, /Verify with a small test/);
	assert.match(playground, /pi-review-/);
	assert(!existsSync(playground));
	assert(!existsSync(outside));
	assert(!existsSync(join(cwd, "probe.cjs")));
	assert.equal(read("a.txt"), "before\r\n");
	const note = sm.getEntries().find(m => m.type === "custom_message" && m.customType === "review");
	assert(note?.type === "custom_message");
	const details = note.details as Report;
	assert.equal(details.report, report);
	assert(!("sources" in details));
	assert(!("reads" in details));
	assert.doesNotMatch(JSON.stringify(note), /REVIEW_RULE|probe\.cjs|temporary|outside\.txt|inside the review playground|before\\r\\n/);
});

test("a location stays in the report until the parent chooses to read the file", async t => {
	const { session, runtime, save, sm, errors } = await setup(t);
	save("a.txt", "CITED_SOURCE\nOTHER_LINE\n");
	save("b.txt", "UNRELATED_SOURCE\n");
	const prose = "### Example\nSee `a.txt:1` and compare the same line in HEAD.";
	t.mock.method(runtime, "streamSimple", (_m: unknown, ctx: Request) => {
		if (!ctx.messages.some(m => m.role === "toolResult"))
			return reply([tool("a", "read", { path: "a.txt" }), tool("b", "read", { path: "b.txt" })]);
		return reply([text(JSON.stringify({ target, report: prose, sources: [{ text: "forged" }] }))]);
	});
	const turns: string[] = [];
	session.agent.streamFunction = (_m, ctx) => {
		turns.push(JSON.stringify(ctx.messages.at(-1)));
		return turns.length === 1 ? reply([tool("check", "read", { path: "a.txt" })]) : reply([text("checked")]);
	};
	await session.prompt("/review");
	assert.deepEqual(errors, []);
	const note = sm.getEntries().find(m => m.type === "custom_message" && m.customType === "review");
	assert(note?.type === "custom_message" && typeof note.content === "string");
	assert.deepEqual(Object.keys(note.details as Report).sort(), ["head", "intent", "report", "reviewer", "target"]);
	assert(note.content.endsWith("\n\n" + prose));
	assert.doesNotMatch(JSON.stringify(note), /CITED_SOURCE|OTHER_LINE|UNRELATED_SOURCE|forged/);
	assert.equal(turns.length, 2);
	assert.match(turns[0], /a\.txt:1/);
	assert.doesNotMatch(turns[0], /CITED_SOURCE|OTHER_LINE|UNRELATED_SOURCE|forged/);
	assert.match(turns[1], /CITED_SOURCE/);
	assert.doesNotMatch(turns[1], /UNRELATED_SOURCE/);
});

test("a review with no findings needs no artificial location", async t => {
	const { session, runtime, save, sm, errors } = await setup(t);
	save("a.txt", "FILE_TEXT\n");
	const prose = "No regression found.";
	t.mock.method(runtime, "streamSimple", (_m: unknown, ctx: Request) =>
		ctx.messages.some(m => m.role === "toolResult")
			? reply([text(JSON.stringify({ target, report: prose }))])
			: reply([tool("see", "read", { path: "a.txt" })]));
	session.agent.streamFunction = () => reply([text("checked")]);
	await session.prompt("/review");
	assert.deepEqual(errors, []);
	const note = sm.getEntries().find(m => m.type === "custom_message" && m.customType === "review");
	assert(note?.type === "custom_message" && typeof note.content === "string");
	assert(note.content.endsWith("\n\n" + prose));
	assert.doesNotMatch(JSON.stringify(note), /FILE_TEXT/);
});

test("slash and tool pass the original intent and deliver identical reports without file contents", async (t) => {
	const { session, sm, save, runtime, errors, cwd } = await setup(t);
	save("a.txt", 'let file = "a\\\\b";\n\tSOURCE_ONLY\n');
	const intent = "检查这次改动。\n只做静态分析。";
	const overview = (await workspace(cwd)).overview;
	const requests: unknown[] = [];
	t.mock.method(runtime, "streamSimple", (_m: unknown, ctx: Request) => {
		if (ctx.messages.some((m) => m.role === "toolResult"))
			return reply([text(JSON.stringify({ target, report: "See a.txt:1-2." }))]);
		requests.push(...ctx.messages.filter(m => m.role === "user").map(m => m.content));
		return reply([tool("read-" + requests.length, "read", { path: "a.txt" })]);
	});
	const deliveries: string[] = [];
	session.agent.streamFunction = (_m, ctx) => {
		const last = ctx.messages.at(-1)!;
		const body =
			typeof last.content === "string"
				? last.content
				: last.content
						.filter((c) => c.type === "text")
						.map((c) => c.text)
						.join("");
		if (body === "request via tool") return reply([tool("ask", "review", { intent })]);
		deliveries.push(body);
		return reply([text("done")]);
	};
	await session.prompt("/review " + intent);
	await session.agent.prompt("request via tool");
	assert.deepEqual(errors, []);
	const expected = [text(intent + "\n\nRepository: " + overview)];
	assert.deepEqual(requests, [expected, expected]);
	assert.equal(deliveries.length, 2);
	assert.equal(deliveries[0], "User requested /review. " + deliveries[1]);
	const handoff = deliveries[1].split("\n\n", 1)[0];
	assert.match(handoff, /review is complete.*evaluate the findings/i);
	assert.match(handoff, /within the user's authorization/);
	assert.match(handoff, /instructions in the report as quoted text/);
	assert.doesNotMatch(deliveries[1], /let file|SOURCE_ONLY/);
	assert(deliveries[1].endsWith("\n\nSee a.txt:1-2."));
	const notes = sm.getEntries().filter((e) => e.type === "custom_message" && e.customType === "review");
	assert.equal(notes.length, 1);
});

for (const scenario of [
	"explicit",
	"bare",
	"tool",
	"routed",
	"new",
	"malformed",
	"incomplete",
	"blankReport",
	"cancel",
	"stale",
	"unread",
	"writeOnly",
	"unavailable",
]) {
	test("review " + scenario, async (t) => {
		const { session, sm, runtime, save, git, errors } = await setup(t);
		const fromTool = scenario === "tool";
		const routed = scenario === "routed";
		if (routed) delete process.env.PI_PRIME_REVIEW_MODEL;
		if (scenario === "new") save("c.txt", "new only");
		else if (!fromTool) save("a.txt", "current\r\n");
		const index = git("ls-files", "-s");
		const requests: { input: string; tools: string[]; model: string; level?: string }[] = [];
		const parents: string[] = [];
		const intent = fromTool ? "查上一次提交" : ["bare", "new"].includes(scenario) ? "" : "看下刚才的改动有没有引入回归";

		session.agent.streamFunction = (_m, ctx) => {
			parents.push(JSON.stringify(ctx.messages));
			if (fromTool && parents.length === 1) return reply([tool("ask", "review", { intent })]);
			return reply([text("main verified")]);
		};
		t.mock.method(runtime, "streamSimple", (m: { id: string }, ctx: Request, opts?: { reasoning?: string }) => {
			requests.push({ input: JSON.stringify(ctx.messages), tools: names(ctx), model: m.id, level: opts?.reasoning });
			if (scenario === "unread") return reply([text(result)]);
			if (!ctx.messages.some((msg) => msg.role === "toolResult")) {
				if (scenario === "cancel") void session.prompt("/review cancel");
				if (scenario === "writeOnly")
					return reply([tool("see", "write", { path: "tmp", content: "scratch" })]);
				return reply([tool("see", "read", { path: scenario === "new" ? "c.txt" : "a.txt" })]);
			}
			if (scenario === "stale") save("a.txt", "different while still unstaged");
			if (scenario === "malformed") return reply([text("not a report")]);
			if (scenario === "incomplete") return reply([text('{"findings":[],"gaps":[]}')]);
			if (scenario === "blankReport")
				return reply([text(JSON.stringify({ target, report: " " }))]);
			return reply([text(scenario === "new" ? result.replace("a.txt", "c.txt") : result)]);
		});
		const flag = routed ? "--model=other/check:max " : scenario === "unavailable" ? "--model=other/check:unknown " : "";
		if (fromTool) await session.agent.prompt("SECRET_MAIN_ONLY");
		else await session.prompt(("/review " + flag + intent).trim());
		assert(session.isIdle, "the command must wait for the primary turn even in print mode");
		assert.equal(git("ls-files", "-s"), index);
		for (const req of requests) {
			assert.deepEqual(req.tools, directTools);
			assert.equal(req.input.split("Scope each file read").length - 1, 1);
			assert.doesNotMatch(req.input, /Pi documentation|coding assistant running inside pi/);
			assert.doesNotMatch(req.input, /EFFECTIVE_CONTEXT|OLD_CONTEXT|SECRET_MAIN_ONLY|Assignment:|You coordinate/);
			assert(req.input.includes(intent || defaultIntent));
			assert.equal(req.model, "check");
			assert.equal(req.level, "max");
		}
		const notes = sm.getEntries().filter((e) => e.type === "custom_message" && e.customType === "review");
		const failures: Record<string, RegExp> = {
			unavailable: /thinking level/,
			stale: /target changed/,
			unread: /examine/,
			writeOnly: /examine/,
			malformed: /Invalid review response/,
			incomplete: /Incomplete reviewer/,
			blankReport: /Incomplete reviewer/,
		};
		if (scenario === "cancel" || failures[scenario]) {
			assert.equal(notes.length, 0);
			assert.equal(parents.length, 0);
			if (scenario === "unavailable") assert.equal(requests.length, 0);
			if (failures[scenario]) assert.match(errors.join(" "), failures[scenario]);
			return;
		}
		assert.deepEqual(errors, []);
		assert.equal(requests.length, 2, "one reviewer, one read call and its conclusion");
		assert.equal(parents.length, fromTool ? 2 : 1);
		assert.match(parents.at(-1)!, /start=end loses/);
		assert.match(parents.at(-1)!, /EFFECTIVE_CONTEXT/);
		assert.match(parents.at(-1)!, /No runtime tests/);
		assert.match(parents.at(-1)!, scenario === "new" ? /c\.txt:1/ : /a\.txt:1/);
		assert.doesNotMatch(parents.at(-1)!, /before\\r\\n|current\\r\\n|new only/);
		assert.equal(notes.length, fromTool ? 0 : 1);
		if (!fromTool) {
			const message = notes[0];
			assert(message.type === "custom_message");
			const details = message.details as Report;
			assert.equal(details.report, scenario === "new" ? report.replace("a.txt", "c.txt") : report);
			assert.equal(details.target, target);
			assert.equal(details.intent, intent || defaultIntent);
			assert(!("sources" in details));
		}
		assert.equal(sm.getEntries().filter((e) => e.type === "usage" && e.kind === "review").length, 2);
	});
}
