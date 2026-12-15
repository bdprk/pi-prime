import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { tryExecuteFastPath } from "../src/terminal/fast-path.ts";
import { FsRuntime } from "../src/terminal/fs-runtime.ts";
import { TerminalRuntime } from "../src/terminal/runtime.ts";

export const win = process.platform === "win32";

export async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "pi-shell-中文-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [name, content] of [
    ["alpha.ts", "needle first\nnext\nneedle last\n"],
    ["beta.txt", "quiet\n"],
    ["src/nested.ts", "needle inside\n"],
    ["node_modules/pkg.ts", "ignore me\n"],
    [".dot", "dot\n"],
    [".gitignore", "node_modules/\n"],
    ["empty", ""],
  ]) {
    await mkdir(dirname(join(dir, name)), { recursive: true });
    await writeFile(join(dir, name), content);
  }
  return dir;
}

export function toggle(t: TestContext, key: string, value: string | undefined) {
  const original = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  t.after(() => {
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  });
}

export function hasBinary(name: string) {
  try {
    execFileSync(name, ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

// Verify routing as well as output: two shell runs cannot prove a fast path correct.
export function compareWalk(t: TestContext, cwd: string) {
  toggle(t, "RIPGREP_CONFIG_PATH", undefined);
  toggle(t, "PI_PRIME_FAST_PATH", "0");
  const runtime = new TerminalRuntime();
  const fs = new FsRuntime();
  t.after(() => runtime.dispose());
  t.after(() => fs.dispose());
  const ctx = { fs: () => fs, outputDirectory: cwd, allocLogId: () => 1, retainLog: () => {} };
  return async (cmd: string, unordered = false, route: "fast" | "shell" = "fast") => {
    let actual = await tryExecuteFastPath(cmd, cwd, ctx);
    assert.equal(actual ? "fast" : "shell", route, cmd);
    const shell = await runtime.exec({ cmd, cwd });
    if (!actual) {
      delete process.env.PI_PRIME_FAST_PATH;
      try { actual = await runtime.exec({ cmd, cwd }); }
      finally { process.env.PI_PRIME_FAST_PATH = "0"; }
    }
    const normalize = (s: string) => unordered ? s.split("\n").sort() : s;
    assert.deepEqual([actual.exit_code, normalize(actual.output)], [shell.exit_code, normalize(shell.output)], cmd);
  };
}
