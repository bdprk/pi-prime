import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { tryExecuteFastPath } from "../src/terminal/fast-path.ts";
import { FsRuntime } from "../src/terminal/fs-runtime.ts";
import { shellPath } from "../src/terminal/runtime.ts";
import { win, fixture, hasBinary, compareWalk } from "./terminal-fast-path-helpers.ts";

test("Windows where preserves the shell diagnostic for missing files", { skip: !win }, async (t) => {
  const compare = compareWalk(t, await fixture(t));
  await compare("cmd /c where /r . missing.txt");
});

test("Windows listings match the real tools for SYSTEM-only files", { skip: !win }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-system-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  for (const [name, flags] of [
    ["system.txt", ["+S", "-A"]],
    ["system-archive.txt", ["+S", "+A"]],
    ["hidden.txt", ["+S", "+H"]],
    ["visible.txt", []],
  ] as const) {
    await writeFile(join(cwd, name), name);
    if (flags.length) execFileSync("attrib.exe", [...flags, join(cwd, name)]);
  }
  await mkdir(join(cwd, "system-dir"));
  execFileSync("attrib.exe", ["+S", join(cwd, "system-dir")]);
  const fs = new FsRuntime();
  t.after(() => fs.dispose());
  const ctx = { fs: () => fs, outputDirectory: cwd, allocLogId: () => 1, retainLog: () => {} };
  const lines = (s: string) => s.trimEnd().split(/\r?\n/).sort();
  for (const [cmd, system, hidden, directory, binary] of [
    ["gci -r -File | select -ExpandProperty FullName", true, false, false],
    ["rg --files", true, false, false, "rg"],
    ["fd -t f", true, false, false, "fd"],
    ["cmd /c dir /s /b", false, false, false],
    ["cmd /c dir /s /b /a-d", true, true, false],
    ["cmd /c dir /s /b /ad", false, false, true],
  ] as const) {
    await t.test(cmd, { skip: binary && !hasBinary(binary) }, async () => {
      const expected = execFileSync(shellPath(), ["-NoProfile", "-NonInteractive", "-Command", cmd], {
        cwd, encoding: "utf8",
      });
      const actual = await tryExecuteFastPath(cmd, cwd, ctx);
      assert.equal(actual?.exit_code, 0);
      assert.deepEqual(lines(actual.output), lines(expected));
      const names = lines(actual.output).map((path) => basename(path));
      assert.equal(names.includes("system.txt"), system);
      assert.equal(names.includes("system-archive.txt"), system);
      assert.equal(names.includes("hidden.txt"), hidden);
      assert.equal(names.includes("system-dir"), directory);
    });
  }
});

test("recursive PowerShell path globs distinguish no roots, only directories and mixed roots", { skip: !win }, async t => {
  const cwd = await fixture(t);
  const compare = compareWalk(t, cwd);
  for (const [pattern, folder] of [["s*", "src"], ["*.ts", "dist.ts"]]) {
    const root = join(cwd, folder);
    await mkdir(join(root, "other"), { recursive: true });
    await writeFile(join(root, "other/sample.ts"), "");
    const cmd = `gci ${folder}/${pattern} -Recurse -File | select -ExpandProperty FullName`;
    await compare(cmd);
    await mkdir(join(root, folder));
    await compare(cmd, false, "shell");
    await writeFile(join(root, "start.ts"), "");
    await compare(cmd);
    execFileSync("attrib.exe", ["+H", join(root, "start.ts")]);
    await compare(cmd, false, "shell");
  }
});

test("PowerShell resolves provider filters and recursive file paths before enumeration", { skip: !win }, async t => {
  const cwd = await fixture(t);
  await writeFile(join(cwd, "src", "alpha.ts"), "");
  await writeFile(join(cwd, "hidden.txt"), "");
  execFileSync("attrib.exe", ["+H", join(cwd, "hidden.txt")]);
  const compare = compareWalk(t, cwd);
  for (const spec of [
    "-Recurse alpha.ts", "-Directory alpha.ts", "-LiteralPath alpha.ts -Filter '*.md'",
    "-Hidden alpha.ts", "-Include '*' -Filter '*' 'RE*'",
  ]) await compare("gci " + spec + " | select -ExpandProperty FullName", false, "shell");
  await compare("gci -File -Include '*' | select -ExpandProperty FullName");
  await compare("gci -File -Include '*' -LiteralPath . | select -ExpandProperty FullName");
  await compare("gci hidden.txt -Name", false, "shell");
  await compare("gci hidden.txt -Force -Name");
  await compare("gci -Recurse -LiteralPath alpha.ts | select -ExpandProperty FullName");
});

test("PowerShell expands Hidden attributes only on explicit paths or forced input", { skip: !win }, async t => {
  const cwd = await fixture(t);
  await writeFile(join(cwd, "hidden.txt"), "needle\n");
  await writeFile(join(cwd, ".visible.txt"), "needle\n");
  execFileSync("attrib.exe", ["+H", join(cwd, "hidden.txt")]);
  const compare = compareWalk(t, cwd);
  for (const cmd of [
    "Select-String -Path *.txt -Pattern needle",
    "sls -Path 'h*.txt' -Pattern needle -List",
    "sls -Path hidden.txt -Pattern needle",
    "gci -Force -File *.txt | sls -Pattern needle",
    "gci alpha.ts,BETA.txt -Name",
    "gci -LiteralPath BETA.txt | select -ExpandProperty FullName",
  ]) await compare(cmd);
});

test("PowerShell expands the short cwd without changing explicit item spelling", { skip: !win }, async t => {
  const cwd = await fixture(t);
  const short = execFileSync("cmd.exe", ["/d", "/u", "/c", "for %I in (.) do @echo %~fsI"], {
    cwd, encoding: "utf16le",
  }).trim();
  if (!short.includes("~")) return t.skip("8.3 names unavailable on this volume");
  const compare = compareWalk(t, short);
  // A literal tilde survives expansion. PowerShell can then give Name and
  // FullName different casing, so the provider must handle those queries.
  const route = (await realpath(short)).includes("~") ? "shell" : "fast";
  await compare("gci alpha.ts,BETA.txt -Name", false, route);
  await compare("gci -LiteralPath BETA.txt | select -ExpandProperty FullName", false, route);
});

test("PowerShell item and name recursion preserve order, aliases and pipeline selection", { skip: !win }, async t => {
  const cwd = await fixture(t);
  await mkdir(join(cwd, "src", "deep"));
  await writeFile(join(cwd, "src", "deep", "last.txt"), "needle\n");
  for (const name of ["sub.a", "sub_a"]) await symlink(join(cwd, "src"), join(cwd, name), "junction");
  const compare = compareWalk(t, cwd);
  for (const cmd of [
    "gci -Recurse -File | select -ExpandProperty FullName",
    "gci -Recurse -File -Name",
    "gci -Recurse -Filter *.txt -Name",
    "gci -Recurse -Include *.txt -Name",
    "gci -Recurse -Include *.txt | select -ExpandProperty FullName",
    "gci -Recurse -Exclude *.ts | select -ExpandProperty Name",
    "gci -Recurse -Include *.txt | select -First 1 -ExpandProperty FullName",
    "gci -Recurse -Include *.txt | select -Last 1 -ExpandProperty FullName",
    "gci -Recurse -Include *.txt | measure",
  ]) await compare(cmd);

  // Do not run the native shell on a cycle. List the link but not another
  // copy of its ancestors, even if the branch reached it through an alias.
  await symlink(cwd, join(cwd, "src", "back"), "junction");
  const fs = new FsRuntime();
  t.after(() => fs.dispose());
  const ctx = { fs: () => fs, outputDirectory: cwd, allocLogId: () => 1, retainLog: () => {} };
  for (const cmd of ["gci -Recurse -Name", "gci -Recurse -Include * | select -ExpandProperty FullName"]) {
    const out = await tryExecuteFastPath(cmd, cwd, ctx);
    assert.ok(out, cmd);
    assert.equal(out.output.match(/\\back\n/g)?.length, 3);
    assert.doesNotMatch(out.output, /\\back\\/);
  }
});
