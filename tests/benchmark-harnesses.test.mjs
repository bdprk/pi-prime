import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { sample, summarize } from "../.github/benchmark-results.mjs";

const corpus = {
  commit: "abc1234",
  files: new Set(Array.from({ length: 60 }, (_, i) => "src/file" + i + ".ts")),
  matches: new Set(["src/file2.ts"]),
  probe: new Set(["src/file1.ts"]),
};
const git = { tag: "cli_git_rev", phase: "timed", tool: "exec_command" };
const user = (...content) => ({ role: "user", content });
const result = (id, content) => ({ type: "tool_result", tool_use_id: "toolu_" + id, content });
const output = (id, output) => ({ type: "function_call_output", call_id: "call_" + id, output });
const success = "Exit 0\nabc1234\n";
const completed = "Wall time: 0.042 seconds\nProcess exited with code 0\nOutput:\nabc1234\n";

test("Anthropic replies match exactly one user result despite history and trailing system reminders", () => {
  const valid = result(2, [{ type: "text", text: success }]);
  const run = messages => sample("pi-prime", git, 2, { messages }, 7, corpus);
  const actual = run([user(result(1, "old")), user(valid), { role: "system", content: "reminder" }]);
  assert.equal(actual.error, undefined);
  assert.equal(actual.out_bytes, Buffer.byteLength(success));
  for (const messages of [
    [], [user({ type: "text", text: success })], [user(result(1, success))],
    [user(valid, valid)], [{ role: "assistant", content: [valid] }],
    [user({ ...valid, is_error: true })], [user(result(2, "Tool not found"))],
    [user(result(2, "Running · session_id=42"))], [user(result(2, "Exit 1\nabc1234"))],
    [user(result(2, "Exit 0\nwrong"))],
  ]) assert.ok(run(messages).error, JSON.stringify(messages));
});

test("Codex requires the matching function result and a successful process exit in the header", () => {
  const run = (...input) => sample("codex", git, 2, { input }, 18, corpus);
  const valid = output(2, completed);
  const actual = run(output(1, "old"), valid, { type: "message" });
  assert.equal(actual.error, undefined);
  assert.equal(actual.internal_ms, 42);
  for (const input of [
    [], [output(1, completed)], [valid, valid], [{ ...valid, type: "custom_tool_call_output" }],
    [output(2, "Process running with session ID 123")], [output(2, "tool not found")],
    [output(2, completed.replace("code 0", "code 1"))], [output(2, "Output:\n" + completed)],
    [output(2, completed.replace("abc1234", "wrong"))],
  ]) assert.ok(run(...input).error, JSON.stringify(input));
});

test("Claude persisted output is checked within its config directory and only the preview counts toward bytes", t => {
  const dir = mkdtempSync(join(tmpdir(), "pi-prime-claude-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const folder = join(dir, "projects", "corpus", "tool-results");
  mkdirSync(folder, { recursive: true });
  const file = join(folder, "example.txt");
  const preview = file => "<persisted-output>\nFull output saved to: " + file + "\nPreview: 进度\n</persisted-output>";
  const run = path => sample("claude-code", { tag: "prog", phase: "timed", tool: "Bash" },
    1, { messages: [user(result(1, preview(path)))] }, 8, corpus, dir);
  const full = "Compiling\r".repeat(5000) + "\nFinished release build in 12.4s\n";
  writeFileSync(file, full);
  assert.equal(run(file).error, undefined);
  assert.equal(run(file).out_bytes, Buffer.byteLength(preview(file)));
  writeFileSync(file, "incomplete");
  assert.ok(run(file).error);
  const outside = join(dir, "outside.txt");
  writeFileSync(outside, full);
  assert.match(run(outside).error, /Unexpected persisted output/);
});

test("workloads require the expected measurements, allowing clipping and native file order", () => {
  const paths = [...corpus.files];
  const first20 = paths.slice(0, 20).reverse().join("\n");
  const run = (tag, text, tool = "Bash") => sample("claude-code", { tag, phase: "timed", tool },
    1, { messages: [user(result(1, text))] }, 1, corpus);
  for (const [tag, text] of [
    ["warm_probe", "src\\file1.ts"],
    ["targeted_grep", "src/file1.ts:123: workbench.action.toggleDevTools"],
    ["ubiquitous_grep", "Found 1 file\nsrc/file2.ts"],
    ["rg_files_early", first20], ["find_head20", first20], ["rg_files_head20", first20],
    ["gci_early", first20.replaceAll("src/", "")], ["gci_full", paths.join("\n")],
    ["gci_format_table", "Parent Name LastWriteTime\n" + paths.slice(0, 40).map(p => p + " 12/18/2026 1:02").join("\n")],
    ["grep_rn_ts", "src/file1.ts:12:registerAction2("],
    ["du_top10", paths.slice(0, 10).map(p => "1.5M\t" + p).join("\n")],
    ["prog", "Finished release build in 12.4s"],
  ]) {
    assert.equal(run(tag, text).error, undefined, tag);
    assert.ok(run(tag, "Tool not found").error, tag);
  }
  assert.equal(run("find_head20", paths.join("\n"), "Glob").error, undefined);
  assert.equal(run("ubiquitous_grep", "Found 1 file\nsrc/file2.ts", "Grep").error, undefined);
  assert.ok(run("ubiquitous_grep", "Found 2 files\nsrc/file2.ts", "Grep").error);
  assert.ok(run("find_head20", paths.join("\n")).error);
  assert.ok(run("gci_early", "src/file1.ts\n".repeat(20)).error);
  assert.ok(run("ubiquitous_grep", "src/file3.ts").error);
  assert.ok(run("gci_full", first20).error);
  assert.ok(run("gci_full", "Warning: truncated output\nTotal output lines: 23\n" + first20).error);
  assert.equal(run("gci_full", "Warning: truncated output\nTotal output lines: 60\n" + first20).error, undefined);
  assert.ok(run("unknown", "anything").error);
});

test("a truncated pi-prime listing must retain the complete corpus in the actual spill file", t => {
  const root = mkdtempSync(join(tmpdir(), "pi-prime-spill-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "terminal-123-a1b2c3");
  mkdirSync(dir);
  const file = join(dir, "spill-123.log");
  const listing = [...corpus.files].join("\n");
  const text = "Exit 0\nOutput truncated (~90000 tokens).\nFull output: " + file + "\n" + listing.slice(0, 90);
  const run = () => sample("pi-prime", { ...git, tag: "gci_full" }, 1,
    { messages: [user(result(1, text))] }, 5, corpus, root);
  writeFileSync(file, listing);
  assert.equal(run().out_bytes, Buffer.byteLength(text));
  assert.equal(run().error, undefined);
  writeFileSync(file, listing.split("\n").slice(1).join("\n"));
  assert.ok(run().error);
});

test("a single bad call invalidates its group without hiding the samples or penalizing unrelated groups", () => {
  const steps = [{ ...git, phase: "warmup" }, ...Array(5).fill(git)];
  const records = [999, 3, 1, 5, 2, 4].map((ms, i) =>
    sample("pi-prime", steps[i], i + 1, { messages: [user(result(i + 1, success))] }, ms, corpus));
  const session = { code: 0, steps, records, turn0Tools: ["exec_command"] };
  const stats = overrides => summarize({ ...session, ...overrides }, git.tag);
  assert.equal(stats().median_ms, 3);
  const fail = i => ({ ...records[i], error: "bad output" });
  for (const overrides of [
    { code: 1 }, { code: null }, { turn0Tools: [] }, { records: records.slice(1) }, { records: records.slice(0, 5) },
    { records: records.with(0, fail(0)) }, { records: records.with(2, fail(2)) },
    { records: [...records, { tag: "warm_probe", phase: "trigram_probe", error: "bad" }] },
  ]) {
    const result = stats(overrides);
    assert.equal(result.status, "INVALID");
    assert.ok(result.failures.length);
    assert.equal(result.median_ms, undefined);
    assert.equal(result.out_bytes, undefined);
    assert.equal(result.samples.length, (overrides.records ?? records).filter(r => r.tag === git.tag).length);
  }
  assert.equal(stats({ records: [...records, { ...fail(2), tag: "different" }] }).median_ms, 3);
});
