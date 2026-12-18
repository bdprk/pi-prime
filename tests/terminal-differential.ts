import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { FsRuntime } from "../src/terminal/fs-runtime.ts";
import { shellPath, TerminalRuntime } from "../src/terminal/runtime.ts";
import { planFastPath } from "../src/terminal/shell-plan.ts";
import { createTerminalWorkspace, delay, quote, windows } from "./terminal-helpers.ts";

const full = process.env.PI_PRIME_DIFFERENTIAL_FULL === "1";

// Commands are built only from fixed arguments. The reference runs the installed tool
// directly so a shared parsing bug cannot make both sides agree.
test("generated terminal differential", async t => {
  const { cwd } = await createTerminalWorkspace();
  const runtime = new TerminalRuntime();
  t.after(() => runtime.dispose());
  delete process.env.RIPGREP_CONFIG_PATH;
  delete process.env.PI_PRIME_FAST_PATH;
  // Spy on the actual source operation, leaving the native implementation
  // intact. A pipeline may still delegate formatting or sorting to the host.
  const grep = t.mock.method(FsRuntime.prototype, "shellGrep");
  const tree = t.mock.method(FsRuntime.prototype, "treeQuery");
  const nativeCalls = () => grep.mock.callCount() + tree.mock.callCount();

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
    "src/nested/vendor": "standalone file, not a directory",
    "vendor/skip.ts": "e",
    "edit.test.ts": await readFile(new URL("./edit.test.ts", import.meta.url), "utf8"),
    "main.rs": await readFile(new URL("../src/terminal/native/src/main.rs", import.meta.url), "utf8"),
  };
  for (const [name, content] of Object.entries(files)) {
    const file = join(cwd, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content.replaceAll("\r\n", "\n"));
  }

  async function accelerated(cmd: string, max_output_tokens: number) {
    let opened = false;
    const before = nativeCalls();
    const result = await runtime.exec({ cmd, cwd, max_output_tokens, update: () => { opened = true; } });
    assert.equal(opened, false, `unexpected shell fallback: ${cmd}`);
    assert.ok(nativeCalls() > before, `native source did not run: ${cmd}`);
    return result;
  }

  const commandLine = (args: string[]) => args.map(arg => /^[\w./-]+$/.test(arg) ? arg : quote(arg)).join(" ");
  async function check(command: string[] | string, unordered = false, expectedStatus?: number) {
    const cmd = typeof command === "string" ? command : commandLine(command);
    // A redirected pwsh on Windows can otherwise replace non-ASCII paths with question marks.
    const [bin, ...args] = typeof command !== "string" ? command : windows
      ? [shellPath(), "-NoProfile", "-NonInteractive", "-Command",
        "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)\n" + command]
      : [shellPath(), "-c", command];
    await t.test(cmd, async () => {
      // An empty stdin pipe makes rg read it instead of walking the implicit search root.
      const ref = spawnSync(bin, args, {
        cwd, encoding: "utf8", windowsHide: true, timeout: 10_000, stdio: ["ignore", "pipe", "pipe"],
      });
      if (ref.error) throw ref.error;
      assert.equal(ref.stderr, "");
      if (expectedStatus !== undefined) assert.equal(ref.status, expectedStatus);
      else assert.ok(ref.status === 0 || (["rg", "grep"].includes(bin) && ref.status === 1), "invalid reference exit " + ref.status);

      const fast = await accelerated(cmd, 256_000);
      assert.ok(!fast.truncated);
      assert.equal(fast.exit_code, ref.status);
      if (typeof command !== "string") assert.equal(fast.original_token_count, Math.ceil(Buffer.byteLength(ref.stdout) / 4));
      // Directory enumeration can run in parallel. Retain duplicate rows and compare
      // match context, sorted output and pipeline selections in their original order.
      const expected = ref.stdout.replaceAll("\r\n", "\n");
      if (unordered) {
        assert.equal(fast.output.endsWith("\n"), expected.endsWith("\n"));
        assert.deepEqual(fast.output.split("\n").sort(), expected.split("\n").sort());
      } else {
        assert.equal(fast.output, expected);
      }
    });
  }

  // Negative controls must really delegate. On Windows compare both the
  // script's default status and the native code requested with LASTEXITCODE.
  async function delegated(command: string[], syntax = false) {
    const [bin, ...args] = command;
    const cmd = commandLine(command);
    await t.test(`delegate ${cmd}`, async () => {
      const ref = spawnSync(bin, args, { cwd, encoding: "utf8", windowsHide: true, timeout: 10_000 });
      if (ref.error) throw ref.error;
      if (syntax) assert.ok(ref.status === 2 || ref.status === 0 || ref.status === 1);
      else assert.equal(ref.status, 0, ref.stderr);
      for (const suffix of windows && syntax ? ["", "; exit $LASTEXITCODE"] : [""]) {
        let opened = false;
        const before = nativeCalls();
        const actual = await runtime.exec({ cmd: cmd + suffix, cwd, update: () => { opened = true; } });
        assert.ok(opened);
        assert.equal(nativeCalls(), before);
        assert.equal(actual.exit_code, windows && !suffix && ref.status ? 1 : ref.status);
        const expected = (ref.stdout + ref.stderr).replaceAll("\r\n", "\n");
        assert.deepEqual(actual.output.split("\n").sort(), expected.split("\n").sort());
      }
    });
  }

  // Normalizing line endings for display can conceal a different truncation
  // boundary. Use the installed binary's bytes for both the budget and the log.
  const mixed = Array.from({ length: 41 }, (_, i) => `hit ${i} 缓存 🦉${i % 3 ? "\n" : "\r\n"}`).join("");
  await writeFile(join(cwd, "mixed.txt"), mixed);
  for (const cmd of ["rg -n hit mixed.txt", "rg -n -C 1 2 mixed.txt", "rg --files -g mixed.txt", "fd -t f -g mixed.txt"]) {
    await t.test(`${cmd} at the byte limit`, async () => {
      const [bin, ...args] = cmd.split(" ");
      const ref = spawnSync(bin, args, { cwd, windowsHide: true, timeout: 10_000 });
      if (ref.error) throw ref.error;
      assert.equal(ref.status, 0, ref.stderr.toString());
      assert.ok(ref.stdout.length);
      const limit = Math.ceil(ref.stdout.length / 4);
      const exact = await accelerated(cmd, limit);
      assert.ok(!exact.truncated);
      assert.equal(exact.output, ref.stdout.toString().replaceAll("\r\n", "\n"));
      const short = await accelerated(cmd, limit - 1);
      assert.ok(short.truncated && short.full_output_path && !short.log_truncated);
      assert.deepEqual(await readFile(short.full_output_path), ref.stdout);
    });
  }

  await t.test("native bytes and terminal rendering have separate references", async () => {
    // A bare CR can redraw a line. Replacing CRLF alone is not a display oracle.
    const rows = ["hit old\rhit new", "hit \x1b[32mgreen\x1b[0m", "hit 🦉\r", "hit 尾部"];
    await writeFile(join(cwd, "redraw.txt"), rows.join("\n") + "\n");
    const cmd = "rg -n hit redraw.txt";
    const ref = spawnSync("rg", ["-n", "hit", "redraw.txt"], { cwd, windowsHide: true, timeout: 10_000 });
    assert.equal(ref.status, 0, ref.stderr.toString());
    const tokens = Math.ceil(ref.stdout.length / 4);
    const tight = Math.floor(tokens / 2);
    for (const limit of [tokens, tokens - 1, tight]) {
      const fast = await accelerated(cmd, limit);
      process.env.PI_PRIME_FAST_PATH = "0";
      try {
        const before = nativeCalls();
        const plain = await runtime.exec({ cmd, cwd, max_output_tokens: limit });
        assert.equal(nativeCalls(), before);
        assert.equal(fast.output, plain.output);
        assert.equal(fast.exit_code, plain.exit_code);
        assert.equal(fast.truncated, plain.truncated);
        assert.equal(fast.original_token_count, tokens);
        // The line overwritten by CR counts towards original tokens but no
        // longer consumes display space. Crossing the raw size need not truncate.
        if (limit === tight) assert.ok(plain.truncated);
        if (plain.truncated) {
          assert.ok(fast.full_output_path && !fast.log_truncated);
          assert.deepEqual(await readFile(fast.full_output_path), ref.stdout);
        }
      } finally {
        delete process.env.PI_PRIME_FAST_PATH;
      }
    }
  });

  // Exercise both orders of every flag pair, including conflicting and overlapping flags.
  const flags = ["-x", "-w", "-A 0", "-A 1", "-B 0", "-B 1", "-C 0", "-C 2", "-m 1"];
  if (full) flags.push("-n", "-N", "-F", "-i", "-S", "-s", "-l", "-c", "-v", "-m 2");
  for (const [pattern, file] of [["hit", "sample.txt"], ["assert", "edit.test.ts"], ["fn", "main.rs"]]) {
    for (const a of flags) for (const b of flags) {
      if (a !== b) await check(["rg", ...a.split(" "), ...b.split(" "), pattern, file]);
    }
  }

  for (const pattern of ["^hit\\W*$", "hit\\S*", "^hit\\D*$", "^hit\\p{Lu}*$", "^hit[A-Z]*$", "^hit\\x41*$", "^hit[\\x41]*$"]) {
    await check(["rg", "-S", pattern, "sample.txt"]);
  }
  for (const flags of [["-i", "-S"], ["-S", "-i"], ["-S", "-F"]]) {
    await check(["rg", ...flags, "HIT", "sample.txt"]);
  }
  await check(["rg", "-n", "ddd", "src/vendor/with space.ts"]);
  await check(["rg", "--files", "--sort", "path"]);
  for (const root of [cwd, join(cwd, "src")]) {
    const filters = ["-g", "src/*.ts", "-g", "src/nested/*.ts", "-g", "!**/vendor/**"];
    await check(["rg", "--files", ...filters, root], true);
    await check(["rg", "-l", ...filters, ".", root], true);
  }
  for (const filter of [
    ["-t", "ts"], ["-Tts"], ["--type=ts", "--type-not=rust"],
    ["-g", "*.ts", "-g", "!*.test.ts"], ["-g", "!*.ts", "-g", "ignored.ts"],
    ["-g", "src/*.ts", "-g", "src/nested/*.ts"], ["-g", "src/*.ts", "-g", "*.rs"],
    ["-tts", "-g", "!src/vendor/**"], ["--iglob", "*.TS", "-g", "!*.ts"],
  ]) {
    await check(["rg", "--files", ...filter], true);
    await check(["rg", "-l", ...filter, "."], true);
  }

  await delegated(["rg", "-n", "--only-matching", "hit", "sample.txt"]);
  await delegated(["rg", "--files", "--type=piPrimeNonexistentType"], true);
  await delegated(["rg", "-S", "(?x)hit #HELLO", "sample.txt"], true);
  await check(["rg", "-FS", "(?x)hit #HELLO", "sample.txt"]);

  await t.test("smart case and large-file literals match installed rg before and after indexing", async () => {
    await mkdir(join(cwd, "index", ".git"), { recursive: true });
    await writeFile(join(cwd, "index", ".git", "HEAD"), "ref: refs/heads/main\n");
    const file = join(cwd, "index", "note.txt");
    await writeFile(file, "INDEXED-NEEDLE\n");
    // Unique hits across the binary probe, a later mask chunk and the end of a >2 MiB file.
    const large = "a".repeat(8188) + "\nprobeBoundary\n";
    const middle = large + "a".repeat(8192 + 65536 - 4 - large.length) + "\nchunkBoundary\n";
    await writeFile(join(cwd, "index", "large.txt"), middle + "padding\n".repeat(262144) + "lastMarker\n");
    const query = async (cold: boolean, exact?: string, exit = 0) => {
      const args = [exact ? "-F" : "-S", ...(cold ? ["--max-depth", "1"] : []), exact ?? "indexed-needle", "index"];
      const ref = spawnSync("rg", args, { cwd, encoding: "utf8", windowsHide: true, timeout: 10_000 });
      assert.equal(ref.status, exit, ref.stderr);
      const deadline = performance.now() + 8000;
      for (;;) {
        const result = await accelerated(commandLine(["rg", ...args]), 8000);
        const native = await grep.mock.calls.at(-1)!.result;
        assert.ok(native);
        assert.equal(result.exit_code, ref.status);
        assert.equal(result.output, ref.stdout.replaceAll("\r\n", "\n"));
        if (cold || native.indexed) {
          assert.equal(native.indexed, !cold);
          break;
        }
        assert.ok(performance.now() < deadline, "trigram index never became ready");
        await delay(25);
      }
    };
    await query(true);
    await query(false);
    for (const literal of ["probeBoundary", "chunkBoundary", "lastMarker"]) await query(false, literal);
    await query(false, "lastMARKER", 1);
    await writeFile(file, "new version with INDEXED-NEEDLE\n");
    await query(false);
  });

  await mkdir(join(cwd, "a"));
  await mkdir(join(cwd, "b", "vendor"), { recursive: true });
  await writeFile(join(cwd, "b", "vendor", "hit.txt"), "hit\n");
  for (const roots of [["a", "b"], ["b", "a"]]) {
    for (const pattern of ["/vendor", "/vendor/", "b/vendor"]) {
      await delegated(["fd", "-t", "f", "-E", pattern, ".", ...roots]);
    }
    await delegated(["fd", "-t", "f", "-E", "/vendor", "--search-path", roots[0], "--search-path", roots[1]]);
    await check(["fd", "-t", "f", "-E", "vendor", ".", ...roots], true);
  }

  const fdFilters = [["-e", "test.ts"], ["-e", "ts"], ["-E", "vendor/**"], ["-g", "*.ts"]];
  for (const pattern of ["vendor/", "/vendor", "/vendor/", "src/vendor/"]) {
    await check(["fd", "-t", "f", "-E", pattern], true);
    await check(["fd", "-t", "f", "-E", pattern, ".", "src"], true);
  }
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
    // Git for Windows ships GNU grep but does not always put it on PATH.
    for (const flags of ["-rlc", "-rcl", "-rLc", "-rcL"]) {
      assert.equal(planFastPath(`grep ${flags} hit sample.txt`, cwd), null);
    }
    assert.ok(planFastPath("grep -rc hit sample.txt", cwd));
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
    await writeFile(join(cwd, "crlf.txt"), "hit\r\n");
    await writeFile(join(cwd, "duplicate.txt"), "hit\r\nhit\n");
    await check("rg hit crlf.txt | grep 'hit$'", false, 1);
    await check("rg hit duplicate.txt | sort -u");
    await check(["grep", "-rn", "-x", "hit", "crlf.txt"], false, 1);
    await check(["grep", "-rn", "hit", "mixed.txt"]);
    await mkdir(join(cwd, "classes"));
    for (const name of ["]", "{", "}", "[}]", "[a{b"]) await writeFile(join(cwd, "classes", name), "hit\n");
    await check(["find", "classes", "-type", "f", "-name", "[]{}]"], true);
    await delegated(["find", "classes", "-type", "f", "-name", "[a{b"]);
    await check(["find", "src", "-type", "f", "-name", "*.{ts,txt}"], true);
    await writeFile(join(cwd, "literal.{ts,txt}"), "hit\n");
    await check(["find", ".", "-type", "f", "-name", "*.{ts,txt}"], true);
    if (process.platform === "linux") {
      await check(["grep", "-rn", "--include=[]{}]", "hit", "classes"], true);
      await check(["grep", "-rn", "--include=*.{ts,txt}", "hit", "."], true);
      for (const flags of ["-lc", "-cl", "-Lc", "-cL", "-lL", "-Ll"]) {
        for (const pattern of ["hit", "absent"]) await check(["grep", "-rn", flags, pattern, "sample.txt"]);
      }
    }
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
