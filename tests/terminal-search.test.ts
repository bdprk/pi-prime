import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, symlink, utimes, writeFile } from "node:fs/promises";
import { delimiter, dirname, join, resolve } from "node:path";
import test from "node:test";
import { tryExecuteFastPath } from "../src/terminal/fast-path.ts";
import { FsRuntime } from "../src/terminal/fs-runtime.ts";
import { TerminalRuntime } from "../src/terminal/runtime.ts";
import { win, fixture, toggle, hasBinary, compareWalk } from "./terminal-fast-path-helpers.ts";

test("du summaries pick up edits below the output depth without following links", { skip: win }, async t => {
  const cwd = await fixture(t);
  const nested = join(cwd, "src", "pkg", "inner");
  await mkdir(nested, { recursive: true });
  await symlink(join(cwd, "src"), join(nested, "loop"), "dir");
  const compare = compareWalk(t, cwd);
  for (const kib of [12, 1152]) {
    await writeFile(join(nested, ".payload"), Buffer.alloc(kib * 1024, 1));
    await compare("du -sh src/* | sort -hr | head -n 10");
  }
});

test("du -h matches macOS rounding and field width before sorting", { skip: process.platform !== "darwin" }, async t => {
  const cwd = await fixture(t);
  await writeFile(join(cwd, "src", "small"), Buffer.alloc(56 * 1024, 1));
  await writeFile(join(cwd, "src", "large"), Buffer.alloc(1776 * 1024, 1));
  await writeFile(join(cwd, "src", "empty"), "");
  const compare = compareWalk(t, cwd);
  await compare("du -sh src/* | sort -hr | head -n 10");
});

test("find pruning agrees with the shell for directories, files and anchored paths", { skip: win }, async t => {
  const cwd = await fixture(t);
  for (const dir of ["src/gen", "build", "sub/build"]) {
    await mkdir(join(cwd, dir), { recursive: true });
    await writeFile(join(cwd, dir, "child.ts"), "");
  }
  await writeFile(join(cwd, "sub/node_modules"), "");
  const compare = compareWalk(t, cwd);
  await compare("find . -name node_modules -prune -o -type f -print", true);
  await compare("find . -type d -name node_modules -prune -o -type f -print", true);
  await compare("find . -name node_modules -prune -o -type f", true, "shell");
  await compare("find src -path 'src/gen' -prune -o -type f -print", true, "shell");
  await compare("find . -path './build' -prune -o -type f -print", true, "shell");
});

test("rg overrides apply before hidden and Git filters, except on explicit files", async t => {
  if (!hasBinary("rg")) return t.skip("rg not installed");
  const cwd = await fixture(t);
  await mkdir(join(cwd, ".git"));
  await writeFile(join(cwd, ".gitignore"), "ignored.ts\nnode_modules/\n");
  await mkdir(join(cwd, ".nested"));
  for (const file of ["ignored.ts", "src/ignored.ts", ".nested/a.ts", "src/.dot.ts", ".hidden.ts"])
    await writeFile(join(cwd, file), "needle\n");
  if (win) execFileSync("attrib.exe", ["+H", join(cwd, "src/nested.ts")]);
  const compare = compareWalk(t, cwd);
  for (const cmd of [
    "rg -g '*.ts' needle",
    "rg --glob '*.ts' --no-ignore needle",
    "rg --iglob '*.TS' -l needle",
    "rg -c -g '*.ts' needle src",
    "rg -g 'src/*.ts' needle src",
    "rg -g '!*.ts' needle alpha.ts",
    "rg -g '*.txt' needle alpha.ts",
    "rg --files -g '*.txt' alpha.ts",
    "rg --files -g '*.ts' --sort path",
    "rg --files -g 'src/*.ts' src --sort path",
    "rg --files -g '!*.ts' -g 'alpha.ts'",
    "rg --files --iglob '!*.TS' --iglob 'ALPHA.ts'",
    "rg --files -g 'src/*.ts' -g '.nested/*.ts' --hidden",
    "rg --files -g '*.txt' -g 'src/*.ts'",
    "rg -g '*.ts' -g '!src/*.ts' -g 'src/nested.ts' -l needle",
    "rg -g 'src/*.ts' -g 'src/*.txt' -n needle src",
    "rg --files --iglob 'ALPHA.TS' -g '!*.ts'",
  ]) await compare(cmd, !cmd.includes("--sort"));
});

test("rg type selections honor the installed definitions, explicit files and ignore rules", async t => {
  if (!hasBinary("rg")) return t.skip("rg not installed");
  const cwd = await fixture(t);
  await mkdir(join(cwd, ".git"));
  await writeFile(join(cwd, ".gitignore"), "ignored.ts\nnode_modules/\n!.keep\n");
  await mkdir(join(cwd, ".nested"));
  for (const file of ["ignored.ts", ".keep", ".hidden.ts", "src/component.tsx", "src/code.mts",
    "src/code.cts", "src/test.js", "src/alpha.test.ts", ".nested/child.ts", "composer.lock"])
    await writeFile(join(cwd, file), "needle\n");
  if (win) execFileSync("attrib.exe", ["+H", join(cwd, "src/nested.ts")]);
  const compare = compareWalk(t, cwd);
  for (const cmd of [
    "rg --files -t ts",
    "rg --files -Tts",
    "rg --files -tjs --type=ts --type-not js",
    "rg --files --type-not=ts --type ts",
    "rg --files --type ts -T ts",
    "rg --files -t ts -g '!*.test.ts'",
    "rg --files -t js -g 'ignored.ts'",
    "rg --files -t ts --no-ignore --hidden",
    "rg --files -tjson",
    "rg --files -tjs alpha.ts",
    "rg -ntts needle",
    "rg -n -t ts -T js needle src",
    "rg -Tts -l needle",
    "rg -t js needle alpha.ts",
    "rg -t ts -g '!*.test.ts' -c needle",
    "rg -t js -g '*.ts' -l needle",
  ]) await compare(cmd, true);
  await compare("rg --files -t piPrimeNonexistentType", true, "shell");
  await compare("rg -t rust needle", true, "shell");
  await compare("rg -t rust needle .", true, "shell");
});

test("rg respects flag precedence, trailing matches, late NULs and explicit hidden searches", async t => {
  if (!hasBinary("rg")) return t.skip("rg not installed");
  const cwd = await fixture(t);
  const compare = compareWalk(t, cwd);
  await writeFile(join(cwd, "lines.txt"), "first\nhit here\nhit again\nlast\n");
  for (const flags of ["-x -w", "-w -x", "-A 1 -C 0", "-B 0 -C 2", "-C 2 -B 0", "-m 1 -A 1"])
    await compare("rg -n " + flags + " hit lines.txt");
  await mkdir(join(cwd, ".git"));
  await writeFile(join(cwd, ".git", "HEAD"), "ref: refs/heads/main\n");
  await compare("rg --files --hidden", true);
  await compare("rg --hidden -l refs", true);
  await writeFile(join(cwd, "late.bin"), "x".repeat(9000) + "\nhit\n\0");
  await compare("rg -l hit .", true, "shell");
});

test("fd distinguishes compound extensions, dotfiles and directory-relative exclusions", async t => {
  if (!hasBinary("fd")) return t.skip("fd not installed");
  const cwd = await fixture(t);
  const compare = compareWalk(t, cwd);
  for (const path of ["a.test.ts", ".ts", "UPPER.TS", ".git/HEAD", "vendor/a.ts", "pkg/vendor/b.ts"]) {
    await mkdir(dirname(join(cwd, path)), { recursive: true });
    await writeFile(join(cwd, path), "");
  }
  for (const cmd of ["fd -a -t d", "fd -e test.ts", "fd -e .test.ts", "fd -H -e ts", "fd -H", "fd -t f -E 'vendor/**'"])
    await compare(cmd, true);
  await compare("fd '\\D+\\.ts$'", true, "shell");
  await compare("fd -i '\\D+\\.ts$'", true);
  if (win) {
    await compare("fd -p -g '*.ts' pkg/vendor", true, "shell");
    await compare("fd -p -g '**/a*'", true, "shell");
  }
});

test("fd -a resolves Unix symlinks but preserves Windows junction paths", async t => {
  if (!hasBinary("fd")) return t.skip("fd not installed");
  const cwd = await fixture(t);
  await mkdir(join(cwd, "src", "nested"));
  await writeFile(join(cwd, "src", "nested", "item.ts"), "");
  // A tilde also exercises Windows short-path expansion on long-name hosts.
  await symlink(join(cwd, "src"), join(cwd, "alias~1"), win ? "junction" : "dir");
  const compare = compareWalk(t, cwd);
  await compare("fd -a -t f . alias~1/nested");
  if (!win) await compare("fd -a -t f . alias~1", true);
});

test("rg matches the installed binary for CRLF and explicit gitignored roots", async t => {
  if (!hasBinary("rg")) return t.skip("rg not installed");
  const cwd = await fixture(t);
  await mkdir(join(cwd, ".git"));
  await writeFile(join(cwd, "mixed.txt"), "needle\r\nother\r\nneedle\n");
  await writeFile(join(cwd, "binary.bin"), "head needle tail\0binary");
  await writeFile(join(cwd, "late.bin"), "x".repeat(9000) + "\0needle");
  await mkdir(join(cwd, "node_modules", "lib"));
  await writeFile(join(cwd, "node_modules", "lib", "sample.js"), "unique_marker\n");
  toggle(t, "RIPGREP_CONFIG_PATH", undefined);
  toggle(t, "PI_PRIME_FAST_PATH", undefined);
  const runtime = new TerminalRuntime();
  t.after(() => runtime.dispose());
  for (const cmd of [
    "rg needle binary.bin",
    "rg -c needle binary.bin",
    "rg --count needle binary.bin",
    "rg -l needle binary.bin",
    "rg needle late.bin",
    "rg -g '*.missing' needle",
    "rg -n unique_marker node_modules",
    "rg -n unique_marker node_modules/lib",
    "rg --files node_modules/lib",
    "rg -n unique_marker .",
    "rg -n --no-ignore unique_marker node_modules",
    "rg -n 'needle$' mixed.txt",
    "rg -n '\\r$' mixed.txt",
    "rg -n -x needle mixed.txt",
    "rg -n -F needle mixed.txt",
    "rg -c 'needle$' mixed.txt",
    // Repeat one file to exercise the context separator without relying on file order.
    "rg -n -C1 needle mixed.txt mixed.txt",
  ]) {
    await t.test(cmd, async () => {
      process.env.PI_PRIME_FAST_PATH = "0";
      const expected = await runtime.exec({ cmd, cwd });
      delete process.env.PI_PRIME_FAST_PATH;
      const actual = await runtime.exec({ cmd, cwd });
      assert.equal(expected.session_id, undefined);
      assert.deepEqual([actual.exit_code, actual.output], [expected.exit_code, expected.output]);
    });
  }
});

test("large grep line counts stay inside the bridge output budget", async (t) => {
  const cwd = await fixture(t);
  await writeFile(join(cwd, "many.log"), "hit\n".repeat(120_000));
  const fs = new FsRuntime();
  t.after(() => fs.dispose());
  let limit: number | undefined;
  const ctx = {
    fs: () => ({
      treeQuery: fs.treeQuery.bind(fs),
      du: fs.du.bind(fs),
      shellGrep: (...args: Parameters<FsRuntime["shellGrep"]>) => {
        limit = args[2]?.limit;
        return fs.shellGrep(...args);
      },
    }),
    outputDirectory: cwd,
    allocLogId: () => 1,
    retainLog: () => {},
  };
  const result = await tryExecuteFastPath("grep -rn hit many.log | wc -l", cwd, ctx);
  assert.equal(limit, 0);
  assert.equal(result?.output.trim(), "120000");
  assert.equal(result?.exit_code, 0);
});

test("live parity for extended fd, rg --files, find, du, and head/tail syntax", async (t) => {
  const cwd = await fixture(t);
  await mkdir(join(cwd, ".git"), { recursive: true });
  await mkdir(join(cwd, "empty-dir"), { recursive: true });
  await mkdir(join(cwd, "dirA"), { recursive: true });
  await mkdir(join(cwd, "dirB"), { recursive: true });
  await mkdir(join(cwd, ".hdir"), { recursive: true });
  await writeFile(join(cwd, ".hdir", "inside.ts"), "hidden-dir");
  await writeFile(join(cwd, ".dot.ts"), "dotfile-ts");
  await writeFile(join(cwd, "dirA", "sub.ts"), "sub-content");
  await writeFile(join(cwd, "dirA-file.ts"), "dash-content");
  await writeFile(join(cwd, "dirA0.ts"), "zero-content");
  await writeFile(join(cwd, "dirB", "Other.TXT"), "other-content");
  await writeFile(join(cwd, "a.b.txt"), "fixed-match");
  await writeFile(join(cwd, "axb.txt"), "regex-only");
  const oldTime = new Date(Date.now() - 20 * 60_000);
  await utimes(join(cwd, "beta.txt"), oldTime, oldTime);

  toggle(t, "PI_PRIME_FAST_PATH", undefined);
  let unix = !win;
  if (win) {
    const git = execFileSync("where.exe", ["git"], { encoding: "utf8" }).trim().split(/\r?\n/)[0];
    const utils = resolve(dirname(git), "../usr/bin");
    if (existsSync(join(utils, "find.exe"))) {
      toggle(t, "PATH", utils + delimiter + process.env.PATH);
      toggle(t, "MSYS", "noglob");
      unix = true;
    }
  }
  const r = new TerminalRuntime();
  t.after(() => r.dispose());

  const cmds: string[] = [];
  if (hasBinary("fd")) {
    cmds.push(
      "fd -S +5b -S -30b | sort",
      "fd --size=+10b | sort",
      "fd -S -0b | sort",
      "fd -t d --size +0b",
      "fd -t f -t e | sort",
      "fd -t d -t e | sort",
      "fd -t e | sort",
      "fd -tf -td | sort",
      "fd --changed-within=5m -t f | sort",
      "fd --changed-before=5m -t f | sort",
      "fd --newer 2020-01-01 -t f | sort",
      "fd --older 2020-01-01 -t f | sort",
      "fd --changed-within '@1700000000' -t f | sort",
      "fd --changed-within=@1700000000 -t f | sort",
      "fd --min-depth=2 | sort",
      "fd --exact-depth=1 | sort",
      "fd --exact-depth 2 | sort",
      "fd -F a.b | sort",
      "fd -F A.B",
      "fd --search-path dirA --search-path dirB | sort",
      "fd --strip-cwd-prefix=always | sort",
      "fd --strip-cwd-prefix=auto | sort",
      "fd --strip-cwd-prefix=never | sort",
      "fd --strip-cwd-prefix | sort",
      "fd --color never -tf | sort",
      "fd --color=auto -td | sort",
      "fd -d2 -ets | sort",
      "fd -HI1 | wc -l",
      "fd --max-results=2 | wc -l",
    );
  }
  if (hasBinary("rg")) {
    cmds.push(
      "rg --files -u | sort",
      "rg --files -uu | sort",
      "rg --files -uuu | sort",
      "rg --files --no-ignore-vcs | sort",
      "rg --files --max-depth 1 | sort",
      "rg --files --iglob '*.ts' | sort",
      "rg --files --sort path",
      "rg --files --sort=path",
    );
  }
  if (unix) {
    cmds.push(
      "find . -type f -mmin -5 | sort",
      "find . -type f -mmin +5 | sort",
      "find . -ipath '*dirb*' | sort",
      "find . -type f -maxdepth 1 | sort",
      "find . -empty | sort",
      "find . -not -name '*.ts' -type f | sort",
      "find . -type f -name '*.ts' -o -name '*.TXT' | sort",
      "find . -type f | sort | head -n2",
      "find . -type f | sort | tail -n2",
    );
    if (process.platform !== "darwin") {
      cmds.push(
        "du --apparent-size -B1 alpha.ts",
        "du --apparent-size --block-size=1 alpha.ts",
        "du -b -a --exclude=node_modules --max-depth=1 . | sort",
        "find . -type f | sort | head --lines=2",
        "find . -type f | sort | head --lines 2",
        "find . -type f | sort | tail --lines=2",
        "find . -type f | sort | tail --lines 2",
      );
    }
  }

  for (const cmd of cmds) {
    await t.test(cmd, async () => {
      process.env.PI_PRIME_FAST_PATH = "0";
      const baseline = await r.exec({ cmd, cwd });
      delete process.env.PI_PRIME_FAST_PATH;
      let shellOpened = false;
      const actual = await r.exec({
        cmd,
        cwd,
        update: () => {
          shellOpened = true;
        },
      });
      assert.equal(shellOpened, false, `expected native execution: ${cmd}`);
      assert.deepEqual([actual.output, actual.exit_code], [baseline.output, baseline.exit_code], cmd);
    });
  }
});
