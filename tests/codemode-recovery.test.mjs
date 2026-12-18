import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const child = fileURLToPath(new URL("fixtures/codemode-restart.mjs", import.meta.url));
function interrupt(t, scenario) {
	const dir = mkdtempSync(join(tmpdir(), "pi-prime-recovery-"));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
	const env = { ...process.env, PI_CODING_AGENT_DIR: join(dir, "agent"), PI_OFFLINE: "1" };
	if (scenario === "unavailable") env.PI_PRIME_TERMINAL_BIN = join(dir, "missing-program");
	delete env.NODE_TEST_CONTEXT;
	const folder = join(env.PI_CODING_AGENT_DIR, "pi-prime-recovery");
	const path = join(dir, "file.txt");
	if (scenario === "secret") env.TEST_API_KEY = "private-test-value-for-checkpoint";
	if (scenario === "storage") {
		mkdirSync(env.PI_CODING_AGENT_DIR);
		writeFileSync(folder, "unavailable");
	}
	writeFileSync(path, "A");
	writeFileSync(join(dir, "suffix.txt"), scenario === "secret" ? env.TEST_API_KEY : "B");
	const run = action => {
		const result = spawnSync(process.execPath, [child, dir, scenario, action], { env, encoding: "utf8", timeout: 45000, windowsHide: true });
		const crash = action === "begin" && scenario !== "reload";
		assert.equal(result.status, crash ? 37 : 0, result.error?.message || result.stderr || result.stdout);
		if (crash) return;
		const { isError, content } = JSON.parse(result.stdout.trim().split("\n").at(-1));
		return { isError, text: content.map(c => c.text).join("\n") };
	};
	const first = run("begin");
	const calls = () => readFileSync(join(dir, "calls"), "utf8").trim().split(/\r?\n/);
	if (scenario === "reload") {
		assert.equal(first.isError, false, first.text);
		assert.match(first.text, /verified AB/);
		assert.equal(calls().filter(s => s.startsWith("edit ")).length, 1);
		assert.deepEqual(readdirSync(folder), []);
		return;
	}
	if (scenario === "secret") {
		assert.equal(readFileSync(path, "utf8"), "A" + env.TEST_API_KEY);
		assert.deepEqual(existsSync(folder) ? readdirSync(folder) : [], []);
		return;
	}
	assert.equal(readFileSync(path, "utf8"), "AB");
	if (scenario === "storage") {
		assert.equal(readFileSync(folder, "utf8"), "unavailable");
		return;
	}
	const files = readdirSync(folder);
	assert.equal(files.length, 1);
	const checkpoint = join(folder, files[0]);
	if (process.platform !== "win32") assert.equal(statSync(checkpoint).mode & 0o077, 0);
	assert.doesNotMatch(readFileSync(checkpoint, "utf8"), /await tools|edits":/);
	return { dir, path, folder, run, calls, checkpoint };
}

test("a restarted Pi session resumes after a confirmed edit without repeating writes", t => {
	const f = interrupt(t, "normal");
	const result = f.run("resume");
	assert.equal(result.isError, false, result.text);
	assert.match(result.text, /verified AB/);
	assert.equal(readFileSync(f.path, "utf8"), "AB");
	assert.equal(f.calls().filter(s => s.startsWith("edit ")).length, 1);
	assert.equal(f.calls().filter(s => s === "read ./file.txt").length, 2);
	assert.deepEqual(readdirSync(f.folder), []);
});

test("parallel replies keep their completion order when the second read finished first", t => {
	const f = interrupt(t, "reverse");
	const saved = JSON.parse(readFileSync(f.checkpoint, "utf8"));
	assert.deepEqual(saved.steps.map(step => step.reply.order), [1, 0, 2]);
	const result = f.run("resume");
	assert.equal(result.isError, false, result.text);
	assert.match(result.text, /verified AB/);
});

test("a detached write is never repeated and polling does not start recovery", t => {
	const f = interrupt(t, "background");
	const before = f.calls();
	assert.match(f.run("poll").text, /interrupted/);
	assert.deepEqual(f.calls(), before);
	const result = f.run("resume");
	assert.equal(result.isError, false, result.text);
	assert.match(result.text, /verified AB/);
	assert.equal(f.calls().filter(s => s.startsWith("write ")).length, 1);
	assert.deepEqual(readdirSync(f.folder), []);
});

test("Pi reload in the same process keeps an interrupted background edit recoverable", t => {
	interrupt(t, "reload");
});

test("only a stopped owner on the original branch can offer recovery, and stale records expire", t => {
	const f = interrupt(t, "normal");
	const owner = /\.\d+-[a-f0-9]{16}\.json$/;
	assert.match(f.checkpoint, owner);
	const busy = f.checkpoint.replace(owner, "." + process.pid + ".json");
	renameSync(f.checkpoint, busy);
	assert.match(f.run("inspect").text, /hidden/);
	// The same live PID with a different creation stamp belongs to a new process.
	const reused = f.checkpoint.replace(owner, "." + process.pid + "-0000000000000000.json");
	renameSync(busy, reused);
	assert.match(f.run("inspect").text, /visible/);
	renameSync(reused, f.checkpoint);
	assert.match(f.run("branch").text, /hidden/);
	assert.ok(existsSync(f.checkpoint));
	const expired = new Date(Date.now() - 49 * 60 * 60 * 1000);
	utimesSync(f.checkpoint, expired, expired);
	assert.match(f.run("inspect").text, /hidden/);
	assert.deepEqual(readdirSync(f.folder), []);
});

test("a change to the branch's Code Mode store invalidates the original script", t => {
	const f = interrupt(t, "normal");
	assert.match(f.run("store").text, /hidden/);
	assert.equal(f.calls().filter(s => s.startsWith("edit ")).length, 1);
});

test("a reply containing an environment secret skips persistence without blocking the edit", t => {
	interrupt(t, "secret");
});

test("an unavailable checkpoint directory does not break the original file operation", t => {
	interrupt(t, "storage");
});

test("file scripts can recover without the optional native process identity probe", t => {
	const f = interrupt(t, "unavailable");
	assert.match(f.checkpoint, /\.\d+\.json$/);
	assert.match(f.run("resume").text, /verified AB/);
	assert.equal(f.calls().filter(s => s.startsWith("edit ")).length, 1);
});

for (const scenario of ["uncertain", "changed"]) {
	test(`recovery pauses for ${scenario} file state and cancel only discards the checkpoint`, t => {
		const f = interrupt(t, scenario);
		// Same size, different bytes. Metadata alone must not authorize recovery.
		if (scenario === "changed") writeFileSync(f.path, "AC");
		const calls = f.calls();
		const result = f.run("resume");
		assert.equal(result.isError, true, result.text);
		assert.match(result.text, scenario === "changed" ? /File changed/ : /no confirmed result/);
		assert.deepEqual(f.calls(), calls);
		assert.match(f.run("cancel").text, /Discarded/);
		assert.deepEqual(readdirSync(f.folder), []);
		assert.equal(readFileSync(f.path, "utf8"), scenario === "changed" ? "AC" : "AB");
	});
}

test("reads after recovery still pass through current Pi permission hooks", t => {
	const f = interrupt(t, "denied");
	const result = f.run("resume");
	assert.equal(result.isError, true, result.text);
	assert.match(result.text, /read forbidden after restart/);
	assert.equal(f.calls().filter(s => s.startsWith("edit ")).length, 1);
});

test("a script cannot catch a blocked fresh mutation and claim recovery succeeded", t => {
	const f = interrupt(t, "extra");
	const result = f.run("resume");
	assert.equal(result.isError, true, result.text);
	assert.match(result.text, /before a new write/);
	assert.equal(existsSync(join(f.dir, "again.txt")), false);
	assert.equal(f.calls().filter(s => s.startsWith("write ")).length, 0);
});
