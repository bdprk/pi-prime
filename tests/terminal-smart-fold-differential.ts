import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { OutputBuffer, plainText } from "../src/terminal/output.ts";
import { DEFAULT_OUTPUT_TOKENS, getModelDisplay, TerminalRuntime, type TerminalOutput } from "../src/terminal/runtime.ts";
import { classifyCommandIntent, foldTerminalOutput } from "../src/terminal/smart-fold.ts";
import { createTerminalWorkspace, quote, shell } from "./terminal-helpers.ts";

const full = process.env.PI_PRIME_DIFFERENTIAL_FULL === "1";
const budget = DEFAULT_OUTPUT_TOKENS * 4;
const isolation = process.allowedNodeEnvironmentFlags.has("--test-isolation") ? "--test-isolation" : "--experimental-test-isolation";

function allowNestedNodeTests(t: TestContext) {
  const context = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  t.after(() => { if (context !== undefined) process.env.NODE_TEST_CONTEXT = context; });
}

// The test program knows how many cases actually ran. Change only the outer reporter.
// Compare the direct tool's model view with the independently retained machine output.
test("Smart Fold on live Node reporters with a failing parser", async t => {
  const { cwd, terminalTools } = await createTerminalWorkspace();
  const run = terminalTools(t);
  allowNestedNodeTests(t);

  const records = Array.from({ length: 12 }, (_, i) => `ok ${i + 1} - unexpected child result for cache lookup ${i}`);
  for (const passed of [0, 12]) {
    for (const [reporter, channel] of [["spec", "throw"], ["spec", "stderr"], ["tap", "throw"]]) {
      const file = `parser-${passed}-${channel}.test.mjs`;
      await writeFile(join(cwd, file), `
        import test from "node:test";
        for (let i = 0; i < ${passed}; i++) test("successful round trip of a cache entry " + i, () => {});
        test("reject malformed input", () => {
          const rows = ${JSON.stringify(records.join("\n"))};
          if ("${channel}" === "stderr") console.error(rows);
          throw new Error("Unexpected input" + ("${channel}" === "throw" ? ":\\n" + rows : ""));
        });
      `);
      const cmd = `node --test --test-reporter=${reporter} ${file}`;
      await t.test(cmd, async () => {
        const result = await run("exec_command", { cmd, yield_time_ms: 30_000 });
        const raw = result.structuredContent as TerminalOutput;
        const model = (result.content[0] as { text: string }).text;
        assert.equal(raw.exit_code, 1);
        assert.ok(!raw.truncated);
        assert.match(raw.output, new RegExp(`^[ℹ#] pass ${passed}$`, "m"));
        assert.match(raw.output, /^[ℹ#] fail 1$/m);
        assert.doesNotMatch(raw.output, /passing tests folded/);
        if (passed) {
          assert.match(model, new RegExp(`Folded ${passed} passing tests; preserved failure diagnostics`));
          assert.ok(raw.full_output_path);
          assert.equal(plainText(await readFile(raw.full_output_path, "utf8")), raw.output);

          // Exactly the same bytes read as a file must remain visible verbatim.
          const path = quote(raw.full_output_path);
          const replay = await run("exec_command", { cmd: shell(`Get-Content -Raw -LiteralPath ${path}`, `cat ${path}`) });
          const shown = (replay.content[0] as { text: string }).text;
          assert.ok(shown.includes(raw.output.trimEnd()), shown);
          assert.doesNotMatch(shown, /passing tests folded/);
        } else {
          assert.doesNotMatch(model, /passing tests folded/);
        }
        for (const text of [raw.output, model]) {
          assert.deepEqual(text.split("\n").map(s => s.trim()).filter(s => s.includes("unexpected child result")), records);
        }
      });
    }
  }
});

test("live Node reports keep independent totals, causes and suite counts", async t => {
  allowNestedNodeTests(t);
  const { cwd } = await createTerminalWorkspace();
  const runtime = new TerminalRuntime();
  t.after(() => runtime.dispose());
  const run = async (cmd: string, tokens: number, exit: number) => {
    const result = await runtime.exec({ cmd, cwd, max_output_tokens: tokens, yield_time_ms: 30_000 });
    assert.equal(result.exit_code, exit, result.output);
    const view = getModelDisplay(result);
    assert.ok(view && result.full_output_path && !result.log_truncated, cmd);
    const raw = plainText(await readFile(result.full_output_path, "utf8"));
    return { raw, view };
  };
  const script = (count: number) => `
    import test from "node:test";
    Error.stackTraceLimit = 0;
    for (let i = 0; i < ${count}; i++) test("round trip through independently framed data " + i, () => {});
  `;
  const large = 'test("large diff", () => { throw new Error("BULKY_" + "🦉".repeat(3000)); });';
  const small = 'test("secondary failure", () => { throw new Error("BRIEF_CAUSE"); });';
  await writeFile(join(cwd, "alpha.test.mjs"), script(100) + small);
  await writeFile(join(cwd, "beta.test.mjs"), script(100));
  const captured = Array.from({ length: 12 }, (_, i) => `ok ${i + 1} - captured by failing parser, row ${i}`);
  await writeFile(join(cwd, "captured.test.mjs"), script(14) + `
    test("unexpected child output", () => {
      const noise = "noise".repeat(700);
      console.error([noise, ${JSON.stringify(captured.join("\n"))}, noise].join("\\n"));
      throw new Error("invalid record");
    });
  `);
  const checkCaptured = (raw: string, view: { summary: string; text: string }) => {
    // A stderr write can split a run, leaving real passes below the minimum
    // run length. Account for every such row before any budget truncation.
    const wide = foldTerminalOutput(raw, "test", budget);
    assert.ok(wide && !wide.truncated);
    const count = (summary: string) => Number(/^Folded (\d+) passing tests;/.exec(summary)?.[1]);
    const remaining = wide.text.split("\n").filter(line => /^(?:✔|ok \d+ -) round trip through/.test(line));
    assert.equal(count(wide.summary) + remaining.length, 14);
    assert.equal(count(view.summary), count(wide.summary));
    for (const text of [raw, wide.text, view.text]) {
      assert.deepEqual(text.split("\n").filter(s => s.includes("captured by failing parser")), captured);
      assert.match(text, /^[ℹ#] fail 1$/m);
      assert.match(text, /invalid record/);
    }
  };
  await t.test("replay real stderr at every TAP line boundary", () => {
    const ref = spawnSync(process.execPath, ["--test", "--test-reporter=tap", `${isolation}=none`, "captured.test.mjs"],
      { cwd, encoding: "utf8", windowsHide: true, timeout: 10_000 });
    assert.equal(ref.status, 1, ref.stderr);
    assert.match(ref.stdout, /^# pass 14$/m);
    assert.ok(plainText(ref.stderr).includes(captured.join("\n")));
    const lines = plainText(ref.stdout).trimEnd().split("\n");
    for (let i = 0; i <= lines.length; i++) {
      const raw = [...lines.slice(0, i), plainText(ref.stderr).trimEnd(), ...lines.slice(i)].join("\n");
      const view = foldTerminalOutput(raw, "test", 2048);
      assert.ok(view && Buffer.byteLength(view.text) <= 2048, `stderr after line ${i}`);
      checkCaptured(raw, view);
      if (i === 0 || i === 1 || i === lines.length) assert.match(view.summary, /^Folded 14 passing tests;/);
    }
  });
  for (const format of ["spec", "tap"]) {
    const prefix = `node --test --test-reporter=${format} `;
    await t.test(`${format} retains captured records between noisy stderr lines`, async () => {
      const { raw, view } = await run(`${prefix}${format === "tap" ? isolation + "=none " : ""}captured.test.mjs`, 512, 1);
      checkCaptured(raw, view);
    });
    await t.test(`${format} followed by a second, successful run`, async () => {
      const { raw, view } = await run(`${prefix}alpha.test.mjs; ${prefix}beta.test.mjs`, 1024, 0);
      for (const text of [raw, view.text]) {
        assert.deepEqual(Array.from(text.matchAll(/^[ℹ#] fail (\d+)$/gm), m => Number(m[1])), [1, 0]);
        assert.match(text, /BRIEF_CAUSE/);
      }
      assert.match(view.summary, /^Folded 200 passing tests/);
    });
    for (const first of [true, false]) {
      await t.test(`${format} with large failure ${first ? "first" : "last"}`, async () => {
        await writeFile(join(cwd, "pair.test.mjs"), script(14) + (first ? large + small : small + large));
        const { raw, view } = await run(`${prefix}pair.test.mjs`, 512, 1);
        assert.ok(view.truncated && Buffer.byteLength(view.text) <= 2048);
        assert.match(view.summary, /some failure diagnostics truncated/);
        for (const text of [raw, view.text]) {
          assert.match(text, /^[ℹ#] fail 2$/m);
          assert.match(text, /BULKY_/);
          assert.match(text, /BRIEF_CAUSE/);
        }
      });
    }
    await t.test(`${format} distinguishes describe from its children`, async () => {
      await writeFile(join(cwd, "suite.test.mjs"), `
        import { describe, it } from "node:test";
        describe("cache", () => {
          for (let i = 0; i < 12; i++) it("independent cache transaction number " + i, () => {});
        });
      `);
      const { raw, view } = await run(`${prefix}suite.test.mjs`, 8000, 0);
      assert.match(raw, /^[ℹ#] suites 1$/m);
      assert.match(raw, /^[ℹ#] pass 12$/m);
      assert.match(view.summary, /^Folded 12 passing tests/);
    });
  }
});

test("saved results, child stderr and unfinished reports cannot supply passing tests", async t => {
  allowNestedNodeTests(t);
  const { cwd } = await createTerminalWorkspace();
  const runtime = new TerminalRuntime();
  t.after(() => runtime.dispose());
  const rows = Array.from({ length: 12 }, (_, i) => `ok ${i + 1} - SAVED_LINE from previous run ${i}`);
  await writeFile(join(cwd, "saved.tap"), rows.join("\n"));
  await writeFile(join(cwd, "one.test.mjs"), "import test from 'node:test'; test('actual test', () => {});");
  const run = (cmd: string, yield_time_ms = 30_000) => runtime.exec({ cmd, cwd, yield_time_ms });
  const check = (result: TerminalOutput) => {
    for (const text of [result.output, getModelDisplay(result)?.text ?? result.output]) {
      assert.deepEqual(text.split("\n").filter(s => s.includes("SAVED_LINE")), rows);
    }
  };
  for (const flag of ["--input-type=module", "--input-type module"]) {
    const code = 'import {readFileSync} from "node:fs";console.log(readFileSync("saved.tap","utf8"))';
    const result = await run(`node ${flag} -e ${quote(code)}; node --test --test-reporter=tap one.test.mjs`);
    assert.equal(result.exit_code, 0);
    assert.match(result.output, /^# pass 1$/m);
    check(result);
  }
  await writeFile(join(cwd, "blocked.test.mjs"), `
    import test from "node:test";
    import { existsSync, readFileSync } from "node:fs";
    test("fails after printing saved output", async () => {
      console.error(readFileSync("saved.tap", "utf8"));
      while (!existsSync("resume")) await new Promise(resolve => setTimeout(resolve, 25));
      throw new Error("parse failed");
    });
  `);
  let batch = await run("node --test --test-reporter=spec blocked.test.mjs", 1000);
  try {
    if (!batch.output && batch.session_id) {
      batch = await runtime.write({ session_id: batch.session_id, chars: "", yield_time_ms: 5000 });
    }
    assert.ok(batch.session_id);
    check(batch);
  } finally {
    await writeFile(join(cwd, "resume"), "");
  }
  const last = await runtime.write({ session_id: batch.session_id, chars: "", yield_time_ms: 30_000 });
  assert.equal(last.exit_code, 1);
  assert.match(last.output, /^ℹ pass 0$/m);
  const done = await run(`node --test ${isolation}=none --test-reporter=tap blocked.test.mjs`);
  assert.equal(done.exit_code, 1, done.output);
  assert.match(done.output, /^# pass 0$/m);
  check(done);
});

test("adding a reader to a wrapped producer disables folding", () => {
  for (const platform of ["linux", "darwin", "win32"] as const) {
    const windows = platform === "win32";
    const reader = windows ? "Get-Content saved.log" : "cat saved.log";
    const pipe = windows ? "Select-String error" : "grep error";
    const wrapper = windows ? "pwsh -NoProfile -Command" : "sh -c";
    for (const [producer, intent] of [["node --test", "test"], ["gh pr checks --watch", "poll"]]) {
      for (const wrap of [(s: string) => s, (s: string) => `${wrapper} "${s}"`]) {
        const cmd = wrap(`${producer} 2>&1`);
        assert.equal(classifyCommandIntent(cmd, platform), intent, cmd);
        for (const mixed of [`${reader}; ${producer}`, `${producer} && ${reader}`, `${producer} | ${pipe}`]) {
          const combined = wrap(mixed);
          assert.equal(classifyCommandIntent(combined, platform), null, combined);
        }
      }
    }
  }
});

test("only an interpreter option can select Node's test runner", () => {
  for (const platform of ["linux", "darwin", "win32"] as const) {
    for (const launch of ["node", "tsx", "npx --yes node", "npx tsx"]) {
      for (const options of ["", "--import tsx ", "-r ./setup.cjs ", "--enable-source-maps "]) {
        const cmd = `${launch} ${options}--test parser.test.mjs`;
        assert.equal(classifyCommandIntent(cmd, platform), "test", cmd);
      }
      for (const args of ["reader.mjs --test", "-- --test", "-e '0' --test", "--eval=0 --test", "--import --test",
        "--check --test", "--test -c", "--input-type --test"]) {
        const cmd = `${launch} ${args}`;
        assert.equal(classifyCommandIntent(cmd, platform), null, cmd);
      }
    }
    assert.equal(classifyCommandIntent("python -m pytest -c setup.cfg", platform), "test");
    for (const reader of ["sed -n 1p saved.tap", "awk 1 saved.tap", "jq . saved.json", "python3 -c 'pass'",
      "python3 -u -c 'pass'", "bun -e '0'", "npx --package=tsx tsx -e '0'", "node --input-type module -p '0'",
      "node --unknown-option value -e '0'"]) {
      for (const cmd of [`${reader}; npm test`, `watch ${reader}`]) {
        assert.equal(classifyCommandIntent(cmd, platform), null, cmd);
      }
    }
  }
});

// Generate events first. A change in one metric must survive every rendering, including
// when the very next observation recovers. Endpoints alone cannot catch this regression.
test("Smart Fold preserves transient events across polling formats", async t => {
  const formats = {
    duration: ["0m05s", "9m50s"],
    clock: ["00:00:05", "00:09:50"],
    watermark: ["2026-12-17T11:59:59.123Z", "2026-12-17T11:29:59.123Z"],
    milliseconds: ["5000ms", "590000ms"],
    state: ["running", "failed"],
  };
  const count = 15;
  const layouts = full ? ["watch", "stream", "blank", "reordered", "no clock"] : ["watch", "stream"];
  for (const [format, [normal, spike]] of Object.entries(formats)) {
    for (const layout of layouts) {
      const render = (value: string, i: number) => {
        const time = `12:00:${10 + 2 * i}`;
        const name = "production/api-gateway-west/replication-worker";
        const row = layout === "reordered" ? [time, name, value] :
          layout === "no clock" ? [name, value] : [name, value, time];
        return row.join("\t");
      };
      const display = (at: number) => {
        const rows = Array.from({ length: count }, (_, i) => render(i === at ? spike : normal, i));
        const text = layout === "watch" ? rows.map(row =>
          `Every 2.0s: probe\nSERVICE\t${format === "state" ? "STATUS" : "LAG"}\tOBSERVED_AT\n${row}`,
        ).join("\n\n") : rows.join(layout === "blank" ? "\n\n" : "\n");
        const folded = foldTerminalOutput(text, "poll", budget);
        assert.ok(folded && !folded.truncated, "expected actual folding with ample budget");
        const shown = folded.text.split("\n").filter(line => line.includes("api-gateway-west"));
        const hidden = Number(/^Folded (\d+) repeated status/.exec(folded.summary)?.[1]);
        assert.equal(shown.length + hidden, count);
        return shown;
      };
      const healthy = display(-1);
      assert.equal(healthy.length, layout === "no clock" ? 1 : 2, "fold stable refreshes");
      for (let at = 0; at < count; at++) {
        await t.test(`${layout}, ${format}, event ${at + 1}/${count}`, () => {
          const shown = display(at);
          assert.notDeepEqual(shown, healthy);
          assert.deepEqual(shown.filter(row => row.split("\t").includes(spike)), [render(spike, at)]);
          assert.equal(shown[0], render(at === 0 ? spike : normal, 0));
          assert.equal(shown.at(-1), render(at === count - 1 ? spike : normal, count - 1));
        });
      }
    }
  }
});

test("a restarted check stays visible across a minute boundary", () => {
  for (const separator of ["\n", "\n\n"]) {
    const rows = Array.from({ length: 15 }, (_, i) =>
      `integration (ubuntu-latest)\trunning\t${Math.floor((55 + i) / 60)}m${(55 + i) % 60}s\thttps://example.test/run/1`);
    const normal = foldTerminalOutput(rows.join(separator), "poll", budget);
    assert.ok(normal && !normal.truncated);
    assert.match(normal.summary, /^Folded 13 repeated status/);
    rows[7] = rows[7].replace("1m2s", "0");
    const restarted = foldTerminalOutput(rows.join(separator), "poll", budget);
    assert.ok(restarted && !restarted.truncated);
    const shown = restarted.text.split("\n").filter(l => l.startsWith("integration"));
    assert.deepEqual(shown, [rows[0], rows[6], rows[7], rows[8], rows[14]]);
  }
});

test("a transient failure survives timestamp precision changes at the default terminal budget", async t => {
  const { cwd } = await createTerminalWorkspace();
  const runtime = new TerminalRuntime();
  t.after(() => runtime.dispose());
  const cmd = shell(
    "for ($i = 0; $i -lt 1; $i++) { node emit.mjs; Start-Sleep -Milliseconds 1 }",
    "for i in 1; do node emit.mjs; sleep 0.01; done",
  );
  await writeFile(join(cwd, "emit.mjs"), 'import { readFileSync } from "node:fs"; process.stdout.write(readFileSync("events"));');
  for (const digits of [0, 3, 6, 9]) {
    await t.test(`${digits} fractional digits`, async () => {
      const rows = Array.from({ length: 1001 }, (_, i) => {
        const suffix = digits ? "." + "123456789".slice(0, digits) : "";
        const time = new Date(Date.UTC(2026, 11, 17, 8, 0, i)).toISOString().replace(".000Z", suffix + "Z");
        return `${time}\tworker/deploy/production/request-queue\t${i === 500 ? "FAILED_RETRY" : "running"}`;
      });
      await writeFile(join(cwd, "events"), rows.join("\n") + "\n");
      const result = await runtime.exec({ cmd, cwd, yield_time_ms: 30_000 });
      assert.equal(result.exit_code, 0);
      assert.ok(result.truncated && result.full_output_path && !result.log_truncated);
      const view = getModelDisplay(result);
      assert.ok(view && !view.truncated);
      for (const text of [plainText(await readFile(result.full_output_path, "utf8")), view.text]) {
        assert.deepEqual(text.split("\n").filter(s => s.endsWith("FAILED_RETRY")), [rows[500]]);
      }
    });
  }
});

test("sampling jitter can fold without masking clock reversals, pauses or a single nanosecond", () => {
  const rows = Array.from({ length: 20 }, (_, i) =>
    `2026-12-17T12:00:${10 + i * 2}.${100 + i % 3}Z\tworker-1\trunning`);
  assert.match(foldTerminalOutput(rows.join("\n"), "poll", budget)!.summary, /^Folded 18 repeated/);
  for (const time of ["12:00:28.100", "12:00:28.099", "12:00:30.500"]) {
    const changed = [...rows];
    changed[10] = `2026-12-17T${time}Z\tworker-1\trunning`;
    const text = foldTerminalOutput(changed.join("\n"), "poll", budget)!.text;
    assert.ok(text.includes(changed[9]) && text.includes(changed[10]), text);
  }
  for (const zone of ["Z", "+08:00"]) {
    const clocks = rows.map((_, i) => `replica lag\t2026-12-17T12:00:${10 + i}.12345678${i === 10 ? 8 : 9}${zone}`);
    const folded = foldTerminalOutput(clocks.join("\n"), "poll", budget);
    assert.ok(folded && folded.text.includes(clocks[10]));
  }
});

test("a noisy tail cannot displace check transitions", () => {
  const states = ["fail", ...Array(15).fill("running"), "pass"];
  const rows = states.map(s => `build\t${s}\t0\thttps://example.test/1`);
  const view = foldTerminalOutput([...rows, "x".repeat(1000)].join("\n"), "poll", 1024);
  assert.ok(view?.truncated && Buffer.byteLength(view.text) <= 1024);
  assert.deepEqual(view.text.split("\n").filter(s => s.startsWith("build\t")).map(s => s.split("\t")[1]),
    ["fail", "running", "pass"]);
});

test("a change of pace in a steadily rising duration remains visible in long streams", () => {
  const clock = (seconds: number) => new Date(seconds * 1000).toISOString().slice(11, 19);
  const samples = Array.from({ length: 1000 }, (_, i) => {
    const lag = i < 500 ? i : 500 + 2 * (i - 500);
    return `${clock(i)} replica lag ${clock(lag)}`;
  });
  const folded = foldTerminalOutput(samples.join("\n"), "poll", budget);
  assert.ok(folded && !folded.truncated);
  const rows = folded.text.split("\n").filter(row => row.includes("replica lag"));
  assert.ok(rows.includes(samples[500]), "keep the observation where the rate changes");
  assert.ok(rows.length < 10, "steady stretches should still fold");
});

// An error can quote another program's output. Its contents must never contribute
// to the outer runner's pass count, even if there are enough rows to form a run.
test("Smart Fold separates reporter records from quoted results", async t => {
  const reporters = {
    spec: (i: number) => `✔ confirms independent round trip number ${i} (1.2ms)`,
    tap: (i: number) => `ok ${i} - confirms independent round trip number ${i}`,
    cargo: (i: number) => `test cache::independent_round_trip_${i} ... ok`,
    jest: (i: number) => `  ✓ confirms independent round trip number ${i} (1 ms)`,
  };
  const failures = {
    spec: ["✖ parser (1ms)\n  Error: unexpected results", "  ", "ℹ pass 12\nℹ fail 1"],
    tap: ["not ok 13 - parser\n  ---\n  error: |", "    ", "  ...\n# pass 12\n# fail 1"],
    cargo: ["test parser ... FAILED\nfailures:\n---- parser stdout ----\ntest result: ok. 1 passed; 0 failed", "",
      "test result: FAILED. 12 passed; 1 failed"],
    jest: ["FAIL parse.test.js\n  ● parser\n\n    Error: unexpected results", "    ",
      "Test Suites: 1 failed, 1 total\nTests: 1 failed, 12 passed, 13 total"],
  };
  const names = Object.keys(reporters) as (keyof typeof reporters)[];
  for (const outer of names) {
    for (const inner of names) {
      await t.test(`${outer} failure quoting ${inner}`, () => {
        const [header, indent, footer] = failures[outer];
        const passes = Array.from({ length: 12 }, (_, i) => reporters[outer](i + 1));
        const quoted = Array.from({ length: 12 }, (_, i) => indent + reporters[inner](i + 101));
        const details = [header, ...quoted, `${indent}# tests 12`, `${indent}bad input at byte 42`].join("\n");
        const noise = "compiling dependency\n".repeat(200);
        const text = [noise, ...passes, details, footer, noise].join("\n");
        for (const maxBytes of [budget, 2048]) {
          const folded = foldTerminalOutput(text, "test", maxBytes);
          assert.ok(folded);
          assert.equal(folded.truncated, maxBytes === 2048);
          assert.match(folded.summary, /^Folded 12 passing tests; preserved failure diagnostics/);
          assert.ok(folded.text.includes(details), folded.text);
        }
      });
    }
  }
});

test("captured output alone never creates passing tests", async t => {
  const failures = {
    rust: ["failures:\n---- parse stdout ----\ntest result: FAILED. 0 passed; 1 failed", "",
      "thread 'parse' panicked at src/lib.rs:42:5:\ninvalid data\nfailures:\n    parse\ntest result: FAILED. 0 passed; 1 failed"],
    quietPytest: ["================ FAILURES ================\n_______ test_parse _______\nE   AssertionError: mismatch\n" +
      "---------- Captured stdout call ----------", "", "1 failed in 0.03s"],
    pytest: ["================ FAILURES ================\n_______ test_parse _______\nE   AssertionError: mismatch\n" +
      "---------- Captured stdout call ----------", "", "================ short test summary info ================\n1 failed"],
    vitest: [" FAIL  tests/parser.test.ts > rejects bad rows\nTypeError: mismatch\n ❯ tests/parser.test.ts:42:18", "  ",
      " Test Files  1 failed (1)\n      Tests  1 failed (1)"],
    go: ["=== RUN   TestParse\n    parser_test.go:42: mismatch", "        ", "--- FAIL: TestParse (0.01s)\nFAIL"],
  };
  for (const [name, [start, indent, end]] of Object.entries(failures)) {
    await t.test(name, () => {
      const quoted = Array.from({ length: 12 }, (_, i) =>
        `${indent}ok ${i + 1} - unexpected child output for round trip ${i}`);
      const failure = [start, ...quoted, end].join("\n");
      assert.equal(foldTerminalOutput(failure, "test", budget), null);
      const passes = Array.from({ length: 12 }, (_, i) => `ok ${i + 1} - independent round trip for record ${i}`);
      const folded = foldTerminalOutput([...passes, failure].join("\n"), "test", budget);
      assert.ok(folded && !folded.truncated);
      assert.match(folded.summary, /^Folded 12 passing tests;/);
      assert.ok(folded.text.includes(failure));
      const noise = "building dependency\n".repeat(200);
      const tight = foldTerminalOutput([noise, ...passes, failure, noise].join("\n"), "test", 2048);
      assert.ok(tight?.truncated);
      assert.match(tight.summary, /preserved failure diagnostics/);
      assert.ok(tight.text.includes([start, ...quoted].join("\n")), tight.text);
    });
  }
});

test("test counts exclude suite and file headings", () => {
  const passes = Array.from({ length: 12 }, (_, i) => `round trip through cache number ${i} with no errors`);
  const jest = passes.flatMap((name, i) => [`PASS tests/cache-${i}.test.js`, `  ✓ ${name} (1 ms)`]);
  const tap = passes.flatMap((name, i) => [
    `    ok ${i + 1} - ${name}`, `ok ${i + 1} - suite ${i}`, "  ---", "  type: 'suite'", "  ...",
  ]);
  for (const output of [
    [...jest, "Test Suites: 12 passed, 12 total", "Tests: 12 passed, 12 total"],
    [...tap, "# tests 12", "# suites 12", "# pass 12"],
  ]) {
    const folded = foldTerminalOutput(output.join("\n"), "test", budget);
    assert.ok(folded && !folded.truncated);
    assert.match(folded.summary, /^Folded 12 passing tests /);
  }
  const fileOnly = passes.map((_, i) => `PASS tests/serialization/independent-round-trip-${i}.test.js`);
  const folded = foldTerminalOutput([...fileOnly, "Test Suites: 12 passed, 12 total", "Tests: 60 passed, 60 total"]
    .join("\n"), "test", budget);
  assert.ok(folded && !folded.truncated);
  assert.match(folded.summary, /^Folded 12 passing test files /);
  assert.match(folded.text, /Tests: 60 passed, 60 total/);
  const mixed = foldTerminalOutput([...fileOnly, "FAIL tests/parser.test.js", "  ✓ parses a header (2 ms)",
    "  ✕ rejects malformed data (4 ms)", "  ● rejects malformed data", "    Error: missing trailer",
    "Test Suites: 1 failed, 12 passed, 13 total", "Tests: 1 failed, 61 passed, 62 total"].join("\n"), "test", budget);
  assert.match(mixed!.summary, /^Folded 12 passing test files;/);
  assert.match(mixed!.text, /✓ parses a header/);
  assert.match(mixed!.text, /missing trailer/);
});

test("ambiguous spec output cannot claim more passes than the runner recorded", () => {
  const rows = Array.from({ length: 24 }, (_, i) => `✔ parser round trip for record ${i} in cache (1ms)`);
  const input = [...rows, "✖ parser (1ms)", "ℹ tests 13", "ℹ pass 12", "ℹ fail 1"].join("\n");
  assert.equal(foldTerminalOutput(input, "test", budget), null);
  const valid = [...rows.slice(0, 12), "ℹ pass 12", "ℹ fail 0"].join("\n");
  for (const pair of [[input, valid], [valid, input]]) {
    const view = foldTerminalOutput(pair.join("\n"), "test", budget);
    assert.match(view!.summary, /^Folded 12 passing tests;/);
    assert.ok(view!.text.includes(input));
  }
});

test("a complete diagnostic fits exactly, including a final newline", () => {
  const passes = Array.from({ length: 12 }, (_, i) => `✔ independent cache transaction completed ${i} (5ms)`);
  for (const body of ["x".repeat(218), "缓存🦉".repeat(22)]) {
    for (const end of ["", "\n", "\n\n"]) {
      const frame = `✖ case (5ms)\n  AssertionError: ${body}${end}`;
      const input = [...passes, frame].join("\n");
      const needed = Buffer.byteLength("...\n" + frame);
      for (const delta of [-4, -1, 0, 1, 4]) {
        const limit = needed + delta;
        const view = foldTerminalOutput(input, "test", limit);
        assert.ok(view?.truncated && Buffer.byteLength(view.text) <= limit);
        assert.ok(!view.text.includes("�"));
        if (delta >= 0) assert.ok(view.text.includes(frame), view.text);
        else assert.match(view.summary, /some failure diagnostics truncated/);
      }
    }
  }
});

test("short gaps may cost less than an omission marker", () => {
  const passes = Array.from({ length: 12 }, (_, i) => `✔ independent cache transaction completed ${i} (5ms)`);
  const frame = "✖ decode (1ms)\n  Error: " + "🦉".repeat(40);
  for (const gap of ["x", "ab", "日志", "x\ny", "compiling inputs"]) {
    const input = [...passes, frame, gap, "ℹ fail 1"].join("\n");
    const bytes = Math.min(...[gap, "..."].map(g => Buffer.byteLength(`...\n${frame}\n${g}\nℹ fail 1`)));
    const view = foldTerminalOutput(input, "test", bytes);
    assert.ok(view && Buffer.byteLength(view.text) <= bytes);
    assert.ok(view.text.includes(frame) && view.text.includes("ℹ fail 1"), view.text);
    assert.match(view.summary, /preserved failure diagnostics/);
  }
});

test("diagnostics that fit together take precedence over ordinary logs and omission markers", () => {
  const passes = Array.from({ length: 12 }, (_, i) => `✔ round trip through cache number ${i} with no errors (1ms)`);
  const noise = "building dependency\n".repeat(40);
  for (const count of [1, 8]) {
    const errors = Array.from({ length: count }, (_, i) =>
      `✖ case ${i} (1ms)\n  Error: ${"🧪".repeat(count === 1 ? 380 : 28)} at app.ts:${i + 1}:7`);
    // A feasible reference layout, including a marker for every gap.
    const compact = ["...", ...errors.flatMap(error => [error, "..."]), "ℹ fail " + count].join("\n");
    assert.ok(Buffer.byteLength(compact) <= 2048);
    const raw = [...passes, noise, ...errors.flatMap(error => [error, noise]), "ℹ fail " + count].join("\n");
    const folded = foldTerminalOutput(raw, "test", 2048);
    assert.ok(folded?.truncated && Buffer.byteLength(folded.text) <= 2048);
    for (const error of errors) assert.ok(folded.text.includes(error), folded.text);
    assert.match(folded.summary, /preserved failure diagnostics/);
  }
});

test("indented failures protect their contents but allow folding subsequent siblings", () => {
  const passes = Array.from({ length: 12 }, (_, i) => `  ✔ sibling cache lookup ${i} returned the expected result (2ms)`);
  const failure = ["  ✖ parser (1ms)", "    Error: invalid rows", ...passes.map(s => `  ${s}`)].join("\n");
  const folded = foldTerminalOutput([failure, ...passes].join("\n"), "test", budget);
  assert.ok(folded);
  assert.match(folded.summary, /^Folded 12 passing tests;/);
  assert.ok(folded.text.includes(failure));
});

test("Smart Fold recovers diagnostics lost by head/tail at the same byte budget", async t => {
  const passes = Array.from({ length: 1000 }, (_, i) => `✔ independent cache lookup ${i} across multiple workers (1ms)`);
  const noise = Array.from({ length: 40 }, (_, i) => `compiling package ${i} ${"x".repeat(100)}`);
  const bytes = full ? [0, 1, 64, 256, 512, 1024, 2048, 4096, 8192, budget] : [0, 256, 1024, budget];
  const positions = full ? [1, 10, 100, 300, 500, 700, 900, 990, 999] : [100, 500, 900];
  let compared = 0, rawHits = 0, foldedHits = 0;
  for (const pos of positions) {
    const frame = `✖ case ${pos} (5ms)\n  AssertionError: 缓存🧪 expected 42, got 43\n    at cache.test.js:${pos}:7`;
    const source = [...noise, ...passes.slice(0, pos), frame, ...passes.slice(pos), ...noise,
      "ℹ tests 1001", "ℹ pass 1000", "ℹ fail 1"].join("\n");
    for (const maxBytes of bytes) {
      await t.test(`failure after ${pos} passes, ${maxBytes} bytes`, () => {
        const folded = foldTerminalOutput(source, "test", maxBytes);
        if (!maxBytes) {
          assert.equal(folded, null);
          return;
        }
        assert.ok(folded);
        assert.ok(Buffer.byteLength(folded.text) <= maxBytes);
        assert.ok(!folded.text.includes("�"));
        const intact = folded.text.includes(frame);
        assert.match(folded.summary, intact ? /preserved failure diagnostics/ : /some failure diagnostics truncated/);
        if (maxBytes < Buffer.byteLength(`...\n${frame}\n...\nℹ pass 1000\nℹ fail 1`)) {
          assert.ok(folded.truncated);
          return;
        }
        const raw = new OutputBuffer(maxBytes);
        raw.append(Buffer.from(source));
        const baseline = raw.text;
        compared++;
        if (baseline.includes(frame)) rawHits++;
        if (intact) foldedHits++;
        assert.ok(intact, folded.text);
        if (maxBytes === budget) assert.ok(!folded.truncated && Buffer.byteLength(folded.text) < Buffer.byteLength(baseline));
      });
    }
  }
  assert.ok(foldedHits > rawHits, "exercise at least one recovery");
  t.diagnostic(`Complete failure blocks where a compact layout fits: head/tail ${rawHits}/${compared}, Smart Fold ${foldedHits}/${compared}`);
});
