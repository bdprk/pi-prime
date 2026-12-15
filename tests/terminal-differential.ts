import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { shellPath, TerminalRuntime } from "../src/terminal/runtime.ts";
import { createTerminalWorkspace, quote, windows } from "./terminal-helpers.ts";

const full = process.env.PI_PRIME_DIFFERENTIAL_FULL === "1";

// Commands are built only from fixed arguments. The reference runs the installed tool
// directly so a shared parsing bug cannot make both sides agree.
test("generated terminal differential", async t => {
  const { cwd } = await createTerminalWorkspace();
  const runtime = new TerminalRuntime();
  t.after(() => runtime.dispose());
  delete process.env.RIPGREP_CONFIG_PATH;
  delete process.env.PI_PRIME_FAST_PATH;

  const files: Record<string, string> = {
    "sample.txt": "one\nhit here\nhit again\nthree\nfour\nfive\nHIT\nsix\nseven\nhit_tail\nlast",
    "empty.ts": "",
    ".git/HEAD": "ref: refs/heads/main\n",
    ".gitignore": "ignored.ts\n",
    ".ts": "dotfile",
    ".hidden.ts": "x",
    "ignored.ts": "ignored",
    "src/alpha.test.ts": "a",
    "src/nested/alpha.test.ts": "b".repeat(1023),
    "src/nested/UPPER.TS": "c".repeat(1024),
    "src/vendor/with space.ts": "d".repeat(1025),
    "vendor/skip.ts": "e",
    "edit.test.ts": await readFile(new URL("./edit.test.ts", import.meta.url), "utf8"),
    "main.rs": await readFile(new URL("../src/terminal/native/src/main.rs", import.meta.url), "utf8"),
  };
  for (const [name, content] of Object.entries(files)) {
    const file = join(cwd, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content.replaceAll("\r\n", "\n"));
  }

  async function check(command: string[] | string, unordered = false) {
    const cmd = typeof command === "string" ? command :
      command.map(arg => /[*?]/.test(arg) ? quote(arg) : arg).join(" ");
    // A redirected pwsh on Windows can otherwise replace non-ASCII paths with question marks.
    const [bin, ...args] = typeof command !== "string" ? command : windows
      ? [shellPath(), "-NoProfile", "-NonInteractive", "-Command",
        "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)\n" + command]
      : [shellPath(), "-c", command];
    await t.test(cmd, async () => {
      const ref = spawnSync(bin, args, { cwd, encoding: "utf8", windowsHide: true, timeout: 10_000 });
      if (ref.error) throw ref.error;
      assert.equal(ref.stderr, "");
      assert.ok(ref.status === 0 || (bin === "rg" && ref.status === 1), "invalid reference exit " + ref.status);

      let opened = false;
      const fast = await runtime.exec({ cmd, cwd, max_output_tokens: 256_000, update: () => { opened = true; } });
      assert.equal(opened, false, "unexpected shell fallback");
      assert.ok(!fast.truncated);
      assert.equal(fast.exit_code, ref.status);
      // Directory enumeration can run in parallel. Retain duplicate rows and compare
      // match context, sorted output and pipeline selections in their original order.
      const lines = (s: string) => {
        const rows = s.split(/\r?\n/);
        return unordered ? rows.sort() : rows;
      };
      assert.deepEqual(lines(fast.output), lines(ref.stdout));
    });
  }

  // Exercise both orders of every flag pair, including conflicting and overlapping flags.
  const flags = ["-x", "-w", "-A 0", "-A 1", "-B 0", "-B 1", "-C 0", "-C 2", "-m 1"];
  if (full) flags.push("-n", "-N", "-F", "-i", "-S", "-s", "-l", "-c", "-v", "-m 2");
  for (const [pattern, file] of [["hit", "sample.txt"], ["assert", "edit.test.ts"], ["fn", "main.rs"]]) {
    for (const a of flags) for (const b of flags) {
      if (a !== b) await check(["rg", ...a.split(" "), ...b.split(" "), pattern, file]);
    }
  }

  const fdFilters = [["-e", "test.ts"], ["-e", "ts"], ["-E", "vendor/**"], ["-g", "*.ts"]];
  if (full) fdFilters.push(["-e", ".test.ts"], ["-S", "+1b"], ["--min-depth", "2"], ["-E", "vendor"]);
  for (const visibility of [[], ["--hidden"], ["--no-ignore"], ["--hidden", "--no-ignore"]]) {
    for (const filter of [[], ["-g", "*.ts"], ["--max-depth", "2"]]) {
      await check(["rg", "--files", ...visibility, ...filter], true);
    }
    for (const filter of fdFilters) {
      await check(["fd", "-t", "f", ...visibility, ...filter], true);
    }
  }

  if (windows) {
    const scopes = ["-File", "-File -Recurse"];
    if (full) scopes.push("-File -Recurse -Filter *.ts", "-File -Recurse -Include *.ts");
    for (const scope of scopes) {
      const source = "gci " + scope;
      for (const op of ["-lt 1", "-gt 0", "-ge 1", "-le 1"]) {
        await check(source + " | select Name,@{N='Length';E={$_.Length/1KB}} | where Length " + op +
          " | sort Name | select -ExpandProperty Name");
      }
      for (const sort of ["sort -Unique", "sort FullName -Descending", "sort FullName | select -Skip 1 -First 3"]) {
        await check(source + " | " + sort + " | select -ExpandProperty FullName");
      }
    }
  } else {
    for (const flag of ["-i", "-w", "-c", "-m 1", "-h", "-H"]) {
      for (const [term, file] of [["hit", "sample.txt"], ["assert", "edit.test.ts"]]) {
        await check(["grep", "-rn", ...flag.split(" "), term, file]);
      }
    }
    for (const root of [".", "src"]) {
      for (const filter of ["-name '*.ts'", "-size +0c", "-name '*.test.ts'"]) {
        await check("find " + root + " -type d -name vendor -prune -o -type f " + filter + " -print", true);
      }
      for (const tail of ["head -n 2", "tail -n 2", "wc -l"]) {
        await check("find " + root + " -type f | sort | " + tail);
      }
    }
  }
});
