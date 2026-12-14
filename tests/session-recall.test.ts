import assert from "node:assert/strict";
import test from "node:test";
import { SessionManager, type ExtensionAPI, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import sessionRecall from "../src/session-recall.ts";

const textOf = (result: { content: { type: string; text?: string }[] }) =>
	result.content.filter(part => part.type === "text").map(part => part.text ?? "").join("\n");

function setupRecall() {
	let tool!: ToolDefinition;
	let active: string[] = ["read", "edit", "write"];
	const handlers = new Map<string, Function[]>();
	const pi = {
		on(name: string, fn: Function) {
			const list = handlers.get(name) ?? [];
			list.push(fn);
			handlers.set(name, list);
		},
		registerTool(def: ToolDefinition) { tool = def; },
		getActiveTools: () => active,
		setActiveTools(next: string[]) { active = next; },
	} as unknown as ExtensionAPI;
	sessionRecall(pi);
	return { tool, getActive: () => active, emit: (name: string, ctx: unknown) => handlers.get(name)?.forEach(fn => fn({}, ctx)) };
}

test("recall searches original pre-compaction text, respects branch edits, and pages exact output", async () => {
	const { tool: recall, getActive, emit } = setupRecall();
	const session = SessionManager.inMemory();
	const root = session.appendMessage({ role: "user", content: "最初允许部署 staging。", timestamp: 0 });
	const decision = session.appendMessage({ role: "user", content: "算了，保持 Pi extension 的形态。", timestamp: 0 });
	for (let i = 0; i < 7; i++) {
		session.appendMessage({
			role: "assistant",
			api: "openai-completions", provider: "offline", model: "test", stopReason: "stop",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			content: [{ type: "text", text: "Pi extension plugin MCP 的旧方案讨论。".repeat(200) }],
			timestamp: 0,
		});
	}
	const removed = session.appendMessage({ role: "user", content: "obsolete-sensitive-value", timestamp: 1 });
	const edited = session.appendMessage({ role: "user", content: "旧边界 production allowed", timestamp: 2 });
	const output = session.appendMessage({
		role: "toolResult", toolCallId: "run", toolName: "exec_command", isError: true,
		content: [{
			type: "text",
			text: "begin: RootCauseParserError imported\n" + "diagnostic line\n".repeat(600)
				+ "RootCauseParserError at parser.ts:42\n" + "tail\n".repeat(600),
		}],
		timestamp: 3,
	});
	const kept = session.appendMessage({ role: "user", content: "继续定位 parser.ts", timestamp: 4 });
	emit("session_start", { sessionManager: session });
	assert.ok(!getActive().includes("session_recall"));

	session.appendCompaction("A summary that forgot the error", kept, 20000, undefined, true);
	emit("session_compact", { sessionManager: session });
	assert.ok(getActive().includes("session_recall"));

	session.appendContextEdit(removed, null);
	session.appendContextEdit(edited, { content: "新边界 production needs approval" });
	const leaf = session.getLeafId()!;
	session.branch(root);
	const sibling = session.appendMessage({ role: "user", content: "sibling-branch-secret", timestamp: 5 });
	session.branch(leaf);

	const before = JSON.stringify(session.getEntries());
	const call = (args: Record<string, unknown>) =>
		recall.execute("test", args, new AbortController().signal, undefined, { sessionManager: session } as never);
	assert.equal(recall.exposure, "direct");
	assert.equal(recall.defaultActive, false);
	assert.equal(((await call({ query: "Pi extension" })).details as { entries: string[] }).entries[0], decision);
	assert.deepEqual(((await call({ query: "extension", role: "user" })).details as { entries: string[] }).entries, [decision]);
	assert.match(textOf(await call({ query: "staging", role: "user" })), /Next user turn .*保持 Pi extension/s);

	const search = await call({ query: "RootCauseParserError parser.ts" });
	assert.equal((search.details as { entries: string[] }).entries[0], output);
	assert.match(textOf(search), /RootCauseParserError at parser\.ts:42/);
	assert.ok(textOf(search).length < 6000);

	const page = await call({ entryId: output, offset: 6000 });
	assert.match(textOf(page), /RootCauseParserError/);
	assert.equal((page.details as { nextOffset?: number }).nextOffset, 12000);

	assert.equal(((await call({ query: '"production needs approval"' })).details as { entries: string[] }).entries[0], edited);
	assert.equal(((await call({ query: 'obsolete-sensitive-value "production allowed" sibling-branch-secret' })).details as { matches: number }).matches, 0);
	await assert.rejects(call({ entryId: sibling }), /current branch/);
	await assert.rejects(call({ entryId: removed }), /current branch/);
	await assert.rejects(call({ entryId: output, role: "user" }), /Use \{entryId/);
	assert.match(textOf(await call({ entryId: output, offset: 20000 })), /End of entry/);
	assert.match(textOf(await call({ query: "extension", role: "user", offset: 5 })), /No more results/);
	assert.equal(JSON.stringify(session.getEntries()), before);
});

test("recall recovers nested codemode calls and shell executions after compaction", async () => {
	const { tool: recall } = setupRecall();
	const session = SessionManager.inMemory();
	const nested = session.appendMessage({
		role: "toolResult", toolCallId: "script", toolName: "codemode", isError: false, timestamp: 1,
		content: [{ type: "text", text: "Done." }],
		nestedCalls: {
			complete: false,
			calls: [
				{ id: "script/1", name: "read", arguments: { path: "nested-only.ts" }, status: "ok" },
				{ id: "script/2", name: "exec_command", arguments: { cmd: "check_nested" }, status: "error", error: "NestedOnlyError" },
			],
		},
	} as never);
	const shell = session.appendMessage({
		role: "bashExecution", command: "shell_probe", timestamp: 2, exitCode: 7, cancelled: false, truncated: false,
		output: "OMITTED BASH MIDDLE\nError: shell middle failure",
	} as never);
	const kept = session.appendMessage({ role: "user", content: "Continue.", timestamp: 3 });
	session.appendCompaction("Compacted.", kept, 5000, undefined, true);

	const call = (args: Record<string, unknown>) =>
		recall.execute("test", args, new AbortController().signal, undefined, { sessionManager: session } as never);
	const nestedSearch = await call({ query: "NestedOnlyError nested-only.ts" });
	assert.equal((nestedSearch.details as { entries: string[] }).entries[0], nested);
	assert.match(textOf(nestedSearch), /nested-only\.ts/);
	const shellSearch = await call({ query: "shell middle failure", role: "toolResult" });
	assert.equal((shellSearch.details as { entries: string[] }).entries[0], shell);
	assert.match(textOf(shellSearch), /OMITTED BASH MIDDLE/);

	session.appendContextEdit(nested, { content: "Visible replacement." });
	const replaced = textOf(await call({ entryId: nested }));
	assert.match(replaced, /Visible replacement\./);
	assert.doesNotMatch(replaced, /nested calls|nested-only\.ts|check_nested|NestedOnlyError|Done\./);
	assert.deepEqual((await call({ query: "nested-only.ts NestedOnlyError check_nested" })).details, { matches: 0, entries: [], nextOffset: undefined });
});

test("entry pages keep surrogate pairs intact at both boundaries", async () => {
	const { tool } = setupRecall();
	const session = SessionManager.inMemory();
	const prefix = "a".repeat(5999 - "[user]\n".length);
	const entryId = session.appendMessage({ role: "user", content: prefix + "😀tail", timestamp: 0 });
	const page = (offset: number) => tool.execute("recall", { entryId, offset }, undefined, undefined, { sessionManager: session } as never);
	const first = await page(0);
	assert.deepEqual(first.details, { entryId, nextOffset: 5999 });
	assert.ok(textOf(first).includes("[user]\n" + prefix + "\nContinue"));
	const next = await page(5999);
	assert.match(textOf(next), /chars 5999–6005 \/ 6005\n😀tail$/);
	assert.deepEqual(next.details, { entryId, nextOffset: undefined });
	assert.deepEqual(await page(6000), next);
});

test("constraint pages use branch checkpoints, enforce exclusive modes and preserve surrogate pairs", async () => {
	const { tool } = setupRecall();
	const session = SessionManager.inMemory();
	const call = (args: Record<string, unknown>) => tool.execute("recall", args, undefined, undefined, { sessionManager: session } as never);
	assert.match(textOf(await call({ constraints: true })), /No separate user instructions were saved\.$/);
	for (const args of [{ entryId: "id" }, { query: "term" }, { role: "user" }]) {
		await assert.rejects(call({ ...args, constraints: true }), {
			message: "Use {entryId, offset?}, {query, role?, offset?}, {toolName, isError?, offset?}, or {constraints:true, offset?}.",
		});
	}
	const kept = session.appendMessage({ role: "user", content: "Continue", timestamp: 0 });
	const long = "a".repeat(5997) + "😀tail";
	session.appendCompaction("Saved instructions", kept, 100, { constraints: [long] }, true);
	session.appendCompaction("Unrelated extension metadata", kept, 100, { constraints: [42] }, true);
	const first = await call({ constraints: true });
	assert.match(textOf(first), /chars 0–5999 .*Continue with constraints=true, offset=5999\./s);
	const next = await call({ constraints: true, offset: 5999 });
	assert.match(textOf(next), /chars 5999–6005 \/ 6005\n😀tail$/);
	assert.deepEqual(await call({ constraints: true, offset: 6000 }), next);
	assert.match(textOf(await call({ constraints: true, offset: 6005 })), /End of Saved user instructions/);
	assert.equal((await call({ query: "Continue", constraints: false })).content[0].type, "text");
});

test("search finds co-located clues deep in an original ahead of summaries and recall receipts", async () => {
	const { tool } = setupRecall();
	const session = SessionManager.inMemory();
	const plan = "parser.ts ".repeat(320) + "directory\n" + " ".repeat(4800)
		+ "reserved " + "Z".repeat(4100) + "parser.ts:82 — reserved syntax must remain unchanged.";
	const original = session.appendMessage({ role: "user", content: plan, timestamp: 1 });
	const correction = session.appendMessage({ role: "user", content: "Only change docs.", timestamp: 2 });
	session.appendCompaction("Summary: parser.ts reserved", correction, 10000, undefined, true);
	session.appendMessage({ role: "toolResult", toolName: "session_recall", toolCallId: "lookup", isError: false,
		content: [{ type: "text", text: "parser.ts reserved" }], timestamp: 3 });
	const result = await tool.execute("recall", { query: "parser.ts reserved" }, undefined, undefined, { sessionManager: session } as never);
	assert.equal((result.details as { entries: string[] }).entries[0], original);
	assert.match(textOf(result), /parser\.ts:82 — reserved syntax must remain unchanged/);
	assert.match(textOf(result), /Next user turn .*Only change docs/s);
	assert.doesNotMatch(textOf(result), /directory/);
});

test("adjacent query words distinguish similar headings and short later hits release space", async () => {
	const { tool } = setupRecall();
	const session = SessionManager.inMemory();
	const call = (query: string) => tool.execute("recall", { query }, undefined, undefined, { sessionManager: session } as never);
	session.appendMessage({ role: "user", timestamp: 1,
		content: "Phase 1: verify 2 items. ".repeat(240) + "\n## Phase 2\nAudit the schema." });
	assert.match(textOf(await call("phase 2")), /Audit the schema/);

	const guide = session.appendMessage({ role: "user", timestamp: 2,
		content: "Migration checklist\n" + "x".repeat(4000) + "\nDo not publish.\n" + "y".repeat(1200) });
	for (let i = 0; i < 4; i++) {
		session.appendMessage({ role: "toolResult", toolName: "read", toolCallId: String(i), isError: false,
			content: [{ type: "text", text: "Migration " + i }], timestamp: 3 + i });
	}
	const result = await call("migration checklist");
	assert.equal((result.details as { entries: string[] }).entries[0], guide);
	assert.match(textOf(result), /Do not publish/);
	for (let i = 0; i < 4; i++) assert.ok(textOf(result).includes("Migration " + i));
});

test("search snippets preserve code points and show the beginning of oversized phrases", async () => {
	const { tool } = setupRecall();
	const session = SessionManager.inMemory();
	const call = (query: string) => tool.execute("recall", { query }, undefined, undefined, { sessionManager: session } as never);
	session.appendMessage({ role: "user", content: "match " + "😀".repeat(2500), timestamp: 1 });
	session.appendMessage({ role: "user", content: "🥳".repeat(300), timestamp: 2 });
	const text = textOf(await call("match"));
	assert.doesNotMatch(text, /[\uD800-\uDFFF]/u);
	const phrase = "DistinctiveBeginning" + "a".repeat(3500);
	session.appendMessage({ role: "user", content: "x".repeat(9000) + phrase + "z".repeat(5000), timestamp: 3 });
	assert.match(textOf(await call(phrase)), /DistinctiveBeginning/);
});

test("live keyword search ignores its own call and spends a short question's spare space on the original", async () => {
	const { tool } = setupRecall();
	const session = SessionManager.inMemory();
	const original = session.appendMessage({ role: "user", timestamp: 1,
		content: "Parser migration\n" + "x".repeat(1200) + "Use the existing token stream." + "y".repeat(4000) });
	const current = session.appendMessage({ role: "user", content: "Continue the parser migration.", timestamp: 2 });
	session.appendCompaction("What about the parser migration proposal?", current, 8000, {}, true);
	const query = "parser migration proposal";
	const inflight = session.appendMessage({
		role: "assistant", api: "openai-completions", provider: "offline", model: "test", stopReason: "toolUse",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		content: [{ type: "toolCall", name: "session_recall", arguments: { query }, id: "live" }], timestamp: 3,
	});
	const run = (args: Record<string, unknown>) => tool.execute("live", args, undefined, undefined, { sessionManager: session } as never);
	const result = await run({ query });
	const entries = (result.details as { entries: string[] }).entries;
	assert.deepEqual(entries.slice(0, 2), [current, original]);
	assert.ok(!entries.includes(inflight));
	assert.match(textOf(result), /Use the existing token stream/);
	assert.match(textOf(await run({ entryId: inflight })), /session_recall/);
	assert.match(textOf(await run({ query, role: "compaction" })), /proposal/);
});

test("a search inside codemode cannot find itself or follow an earlier search's pagination", async () => {
	const { tool } = setupRecall();
	const session = SessionManager.inMemory();
	const call = (args: Record<string, unknown>) => tool.execute("batch/2", args, undefined, undefined, { sessionManager: session } as never);
	const expected = [];
	for (let i = 0; i < 6; i++) {
		expected.push(session.appendMessage({ role: "toolResult", toolName: "edit", toolCallId: `edit-${i}`, isError: i === 5,
			content: [{ type: "text", text: i === 5 ? "No exact match." : "Applied." }], timestamp: i }));
	}
	const query = { role: "toolResult", query: "[edit]" };
	const first = textOf(await call(query));
	assert.match(first, /More results: .*offset=5/);
	const copy = session.appendMessage({ role: "toolResult", toolName: "codemode", toolCallId: "previous", isError: false,
		nestedCalls: { complete: true, calls: [{ id: "previous/1", name: "session_recall", arguments: query, status: "ok" }] },
		content: [{ type: "text", text: first }], timestamp: 7 });
	session.appendMessage({ role: "toolResult", toolName: "session_recall", toolCallId: "direct", isError: false,
		content: [{ type: "text", text: first }], timestamp: 8 });
	const live = session.appendMessage({
		role: "assistant", api: "openai-completions", provider: "offline", model: "test", stopReason: "toolUse",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		content: [{ type: "toolCall", id: "batch", name: "codemode", arguments: { code: 'text(await tools.session_recall({ query: "Applied" }))' } }],
		timestamp: 9,
	});
	assert.doesNotMatch(textOf(await call({ query: "Applied" })), /tools\.session_recall/);
	const page = await call({ ...query, offset: 5 });
	assert.deepEqual(page.details, { matches: 6, entries: [expected[5]], nextOffset: undefined });
	assert.match(textOf(page), /No exact match/);
	assert.doesNotMatch(textOf(page), /More results:/);
	assert.match(textOf(await call({ entryId: copy })), /More results:/);
	assert.match(textOf(await call({ entryId: live })), /tools\.session_recall/);
});

test("tool filters use the same call's recorded name and outcome, including visible nested calls", async () => {
	const { tool } = setupRecall();
	const session = SessionManager.inMemory();
	const call = (args: Record<string, unknown>) => tool.execute("now", args, undefined, undefined, { sessionManager: session } as never);
	session.appendMessage({ role: "user", content: "[edit] [error] copied into a question.", timestamp: 0 });
	const failure = session.appendMessage({ role: "toolResult", toolName: "edit", toolCallId: "edit-1", isError: true,
		content: [{ type: "text", text: "Ambiguous original." }], timestamp: 1 });
	const mixed = session.appendMessage({ role: "toolResult", toolName: "codemode", toolCallId: "batch", isError: true,
		content: [{ type: "text", text: "Includes [edit] [error] quoted by a lookup." }], timestamp: 2,
		nestedCalls: { complete: true, calls: [
			{ id: "batch/1", name: "session_recall", status: "ok" },
			{ id: "batch/2", name: "edit", status: "ok" },
			{ id: "batch/3", name: "read", status: "error", error: "Read failed" },
		] } });
	const nested = session.appendMessage({ role: "toolResult", toolName: "codemode", toolCallId: "other", isError: false,
		content: [{ type: "text", text: "Caught and handled." }], timestamp: 3,
		nestedCalls: { complete: false, calls: [
			{ id: "other/1", name: "edit", status: "error", error: "Unavailable" },
			{ id: "other/2", name: "edit", status: "unfinished" },
		] } });
	const entries = async (args: Record<string, unknown>) => (await call(args)).details as { entries: string[] };
	const failures = { toolName: "edit", isError: true };
	assert.deepEqual((await entries(failures)).entries, [failure, nested]);
	assert.deepEqual((await entries({ ...failures, isError: false })).entries, [mixed]);
	assert.deepEqual((await entries({ toolName: "read", isError: true })).entries, [mixed]);
	assert.deepEqual((await entries({ ...failures, role: "toolResult", query: "Ambiguous" })).entries, [failure]);
	assert.deepEqual((await entries({ isError: true })).entries, [failure, mixed, nested]);
	assert.deepEqual((await entries({ toolName: "edit" })).entries, [failure, mixed, nested]);
	await assert.rejects(call({ ...failures, role: "user" }), /toolResult/);
	await assert.rejects(call({ toolName: " " }), /toolName/);
	await assert.rejects(call({ ...failures, entryId: failure }), /entryId/);
	await assert.rejects(call({ ...failures, ref: 1 }), /ref/);
	await assert.rejects(call({ ...failures, constraints: true }), /constraints/);
	session.appendContextEdit(nested, { content: "Redacted" });
	session.appendContextEdit(failure, null);
	assert.deepEqual((await entries(failures)).entries, []);
	assert.doesNotMatch(textOf(await call({ isError: true })), /Unavailable|Ambiguous/);
});

test("filtered pages pack complete receipts, identify clipping and hide obsolete cursors only in search", async () => {
	const { tool } = setupRecall();
	const session = SessionManager.inMemory();
	const call = (args: Record<string, unknown>) => tool.execute("now", args, undefined, undefined, { sessionManager: session } as never);
	const ids: string[] = [];
	for (let i = 0; i < 9; i++) {
		ids.push(session.appendMessage({ role: "toolResult", toolName: "read", toolCallId: `read-${i}`, isError: true,
			content: [{ type: "text", text: `File ${i} not found.` }], timestamp: i }));
	}
	const filter = { toolName: "read", isError: true };
	const full = await call(filter);
	assert.deepEqual(full.details, { matches: 9, entries: ids, nextOffset: undefined });
	assert.match(textOf(full), /Full visible text shown/);
	assert.doesNotMatch(textOf(full), /More results:|Read entryId/);

	const long = session.appendMessage({ role: "toolResult", toolName: "read", toolCallId: "large", isError: true,
		content: [{ type: "text", text: "x".repeat(6000) }], timestamp: 10 });
	const page = await call(filter);
	assert.deepEqual(page.details, { matches: 10, entries: ids, nextOffset: 9 });
	assert.match(textOf(page), /More results: .*offset=9\.$/);
	const last = await call({ ...filter, offset: 9 });
	assert.deepEqual(last.details, { matches: 10, entries: [long], nextOffset: undefined });
	assert.match(textOf(last), /Read entryId for the full visible text/);
	assert.ok(textOf(last).length < 6000);

	const mixed = session.appendMessage({ role: "toolResult", toolName: "codemode", toolCallId: "multi", isError: false,
		content: [{ type: "text", text: "Original computation.\n" + textOf(page) }], timestamp: 11,
		nestedCalls: { complete: true, calls: [
			{ id: "multi/1", name: "session_recall", status: "ok" },
			{ id: "multi/2", name: "edit", status: "error", error: "No match." },
			{ id: "multi/3", name: "edit", status: "error", error: "Read again." },
		] } });
	const found = textOf(await call({ toolName: "edit", isError: true }));
	assert.match(found, /matching nested calls: 2/);
	assert.match(found, /Original computation/);
	assert.doesNotMatch(found, /More results:|offset=9/);
	assert.match(textOf(await call({ entryId: mixed })), /More results: .*offset=9\.$/);
});

test("malformed checkpoints cannot retarget a number, cite a retained turn or revive a lookup copy", async () => {
	const { tool } = setupRecall();
	const session = SessionManager.inMemory();
	const source = session.appendMessage({ role: "user", content: "Initial request.", timestamp: 1 });
	const copy = session.appendMessage({ role: "toolResult", toolName: "session_recall", toolCallId: "lookup", isError: false,
		content: [{ type: "text", text: "Old copy." }], timestamp: 2 });
	const kept = session.appendMessage({ role: "user", content: "Continue.", timestamp: 3 });
	session.appendCompaction("First [@1]", kept, 7500, { references: [
		{ ref: 1, entryId: source, offset: 0 }, { ref: 2, entryId: kept, offset: 0 },
		{ ref: 3, entryId: source, offset: -1 }, { ref: 4, entryId: copy, offset: 0 }, null,
	] }, true);
	const last = session.appendMessage({ role: "user", content: "Finish.", timestamp: 4 });
	session.appendCompaction("Second", last, 8000, { references: [{ ref: 1, entryId: kept, offset: 0 }] }, true);
	const open = (ref: number) => tool.execute("read", { ref }, undefined, undefined, { sessionManager: session } as never);
	assert.match(textOf(await open(1)), /Initial request/);
	await assert.rejects(open(2), /Unknown citation/);
	await assert.rejects(open(3), /Unknown citation/);
	await assert.rejects(open(4), /changed/);
});
