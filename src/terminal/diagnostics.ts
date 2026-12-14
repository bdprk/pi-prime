import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { lstat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { readForDisplay } from "../read.ts";
import { MAX_OUTPUT_BYTES } from "./output.ts";
import { DEFAULT_OUTPUT_TOKENS, getModelDisplay, type TerminalOutput } from "./runtime.ts";
import { tokenizeForInspection, word } from "./shell-lexer.ts";
import { classifyCommandIntent } from "./smart-fold.ts";

export type DiagnosticCommand = { cmd: string; cwd: string; tty?: boolean };
const radius = 4;

// Check every project directory before following it, including junctions.
async function projectDirectories(root: string, cwd: string) {
  const name = relative(root, cwd);
  if (!name) return [root];
  if (isAbsolute(name)) return [];
  const dirs = [root];
  for (const part of name.split(sep)) {
    if (part.startsWith(".") || part.toLowerCase() === "node_modules") return [];
    const dir = join(dirs.at(-1)!, part);
    if (!(await lstat(dir)).isDirectory()) return [];
    dirs.push(dir);
  }
  return dirs;
}

// Package scripts use the nearest package. Cargo can report paths relative
// to either the selected crate or a containing workspace.
async function manifestDirectories(root: string, cwd: string, manifest: string) {
  const bases: string[] = [];
  for (const dir of (await projectDirectories(root, cwd)).reverse()) {
    try {
      if (!(await lstat(join(dir, manifest))).isFile()) return [];
      bases.push(dir);
      if (manifest === "package.json") break;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  return bases;
}

// Decode the whole argument before interpreting options: the shell can quote
// the switch, its value, or both. An expansion has no reliable literal value.
function literalArgs(command: string) {
  try {
    return tokenizeForInspection(command, process.platform)?.map(token => word(token, process.platform));
  } catch { return; }
}

function changesPackageRoot(args: string[]) {
  // npm accepts abbreviations and clusters with either dash style (-sw,
  // --sC). Don't try to reproduce npm's parser. Only known local options
  // before the script separator can establish a relative location.
  const npm = /^npm$/i.test(args[0]);
  let forwarded = false;
  for (const token of args) {
    if (token === "--") { forwarded = true; continue; }
    if (npm && !forwarded && token.startsWith("-") &&
        !/^(?:-s|--(?:silent|if-present|ignore-scripts|no-audit|no-fund|verbose))$/.test(token)) return true;
    if (/^(?:-[wCF]|-r$|--(?:workspaces?|prefix|filter(?:-prod)?|dir|cwd|root|rootDir|chdir|recursive)(?:=|$))/.test(token)) return true;
  }
  return false;
}

// Don't interpret search results, echoed logs, or pipelines as diagnostic requests.
// An empty list still permits absolute paths from a supported check.
async function checkDirectories({ cmd, cwd }: DiagnosticCommand, root: string) {
  const single = cmd.trim().replace(/;\s*exit\s+\$LASTEXITCODE\s*$/i, "");
  if (/[;&|<>\n\r]/.test(single)) return;
  if (/^cargo\s+(?:\+\S+\s+)?(?:build|check|clippy|test|nextest\s+run)\b/i.test(single)) {
    const args = literalArgs(single);
    if (!args) return [];
    const tokens = args.includes("--") ? args.slice(0, args.indexOf("--")) : args;
    if (tokens.some(token => /^(?:-C|--(?:config|workspace-root)(?:=|$))/.test(token))) return [];
    const index = tokens.findIndex(t => /^--manifest-path(?:=|$)/.test(t));
    if (index >= 0) {
      const manifest = tokens[index] === "--manifest-path" ? tokens[index + 1] : tokens[index].slice("--manifest-path=".length);
      if (!manifest || manifest.startsWith("~") || tokens.slice(index + 1).some(t => /^--manifest-path(?:=|$)/.test(t))) return [];
      cwd = dirname(resolve(cwd, manifest));
    }
    return manifestDirectories(root, cwd, "Cargo.toml");
  }
  if (/^(?:npm|yarn|pnpm|bun)\s+(?:run\s+)?(?:build|check|typecheck|test)(?=[:\s]|$)/i.test(single)
      && !/^bun\s+test\b/i.test(single)) {
    const tokens = literalArgs(single);
    if (!tokens || changesPackageRoot(tokens)) return [];
    return manifestDirectories(root, cwd, "package.json");
  }
  if (/^(?:npx\s+)?tsc(?:\s|$)/i.test(single)) return [cwd];
  if (classifyCommandIntent(single) === "test") {
    // A wrapper or runner can change directories before invoking the test.
    const tokens = literalArgs(single);
    return tokens && /^(?:node|tsx|jest|vitest|mocha|ava|bun)$/i.test(tokens[0]) &&
      !tokens.some(t => /^(?:-C|--(?:cwd|dir|root|rootDir|chdir)(?:=|$))/.test(t)) ? [cwd] : [];
  }
}

function* locations(text: string) {
  const lines = text.split("\n");
  for (const [i, line] of lines.entries()) {
    if (line.length > 1024) continue;
    const rust = /^\s*-->\s+(.+\.rs):(\d+):\d+\s*$/.exec(line);
    if (rust) {
      // Warnings often precede the actual failure. Reserve the reads for errors.
      if (!/^\s*error(?:\[[^\]]+\])?:/.test(lines[i - 1] ?? "")) continue;
      const row = /^\s*(\d+) \| (.+)$/.exec(lines[i + 2] ?? "");
      if (row && row[1] === rust[2] && Number.isSafeInteger(+rust[2]) && +rust[2] > 0 && !/^\s*\d+ \|/.test(lines[i + 3] ?? "")) {
        yield { path: rust[1], line: +rust[2], expected: row[2] };
      }
      continue;
    }
    // Plain tsc diagnostics, JS stack frames and Rust test panics lack a code frame.
    const match = /^(.+?)\((\d+),\d+\): error TS\d+:/.exec(line)
      ?? /^\s+at (?:.+? \()?(.+?):(\d+):\d+\)?$/.exec(line)
      ?? /panicked at (.+?):(\d+):\d+:/.exec(line);
    if (match && Number.isSafeInteger(+match[2]) && +match[2] > 0) yield { path: match[1], line: +match[2] };
  }
}

// Only ordinary project sources. A process printing a path must not select a different file via a link.
async function localFile(root: string, file: string) {
  const name = relative(root, file);
  if (!name || isAbsolute(name) || /^[@~]|[:\x00-\x1f]/.test(name) || basename(file).startsWith(".")) return;
  if (!(await projectDirectories(root, dirname(file))).length) return;
  const info = await lstat(file, { bigint: true });
  if (!info.isFile() || !info.ino || info.nlink !== 1n || info.size > 2n * 1024n * 1024n) return;
  return { name, file, info };
}

async function sourceFile(root: string, bases: string[], path: string) {
  if (path.startsWith("file:")) path = fileURLToPath(path);
  if (!/\.(?:[cm]?[jt]sx?|rs)$/i.test(path) || /^(?:[\\/]{2}|[a-z]:(?![\\/]))/i.test(path)) return;
  if (isAbsolute(path)) return localFile(root, resolve(root, path));
  let found;
  for (const base of bases) {
    try {
      const candidate = await localFile(root, resolve(base, path));
      if (!candidate || found) return; // Unsafe or ambiguous relative location.
      found = candidate;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  return found;
}

export async function addSourceContext(
  output: TerminalOutput, command: DiagnosticCommand | undefined, ctx: ExtensionToolContext,
  maxTokens = DEFAULT_OUTPUT_TOKENS, signal?: AbortSignal,
) {
  if (!command || command.tty || !output.exit_code || output.interrupt_sent || output.termination_reason ||
      output.cancelled || output.truncated || !output.output ||
      !ctx.tools?.some(tool => tool.name === "read")) return;
  const display = getModelDisplay(output);
  if (display?.truncated) return;
  const text = display?.text ?? output.output;
  // Code Mode receives the raw text even when the direct tool shows folded output.
  const used = Math.max(Buffer.byteLength(text), display ? Buffer.byteLength(output.output) : 0);
  const budget = Math.min(4096, Math.min(MAX_OUTPUT_BYTES, maxTokens * 4) - used - 1);
  if (budget < 128) return;
  const bases = await checkDirectories(command, ctx.cwd).catch(() => undefined);
  if (!bases) return;
  const covered = new Map<string, number[]>();
  const blocks: string[] = [];
  let attempts = 0;
  let reads = 0;
  let remaining = budget;
  for (const { path, line, expected } of locations(text)) {
    if (signal?.aborted || ++attempts > 12 || reads >= 3 || remaining < 128) break;
    try {
      const source = await sourceFile(ctx.cwd, bases, path);
      if (!source || covered.get(source.name)?.some(n => Math.abs(n - line) <= radius)) continue;
      const { name, file, info } = source;
      covered.set(name, [...(covered.get(name) ?? []), line]);
      reads++;
      const offset = Math.max(1, line - radius);
      // Going through Pi keeps read hooks, permissions and lossless text checks in effect.
      const args = { path: name, offset, limit: line + radius - offset + 1, forEdit: true };
      // A hook can wait for approval or rewrite the input. Check the actual
      // handle before even sniffing its bytes, then recheck every path component.
      const matches = (s: typeof info) => s.isFile() && s.dev === info.dev && s.ino === info.ino &&
        s.nlink === 1n && s.size === info.size && s.mtimeNs === info.mtimeNs && s.ctimeNs === info.ctimeNs;
      const { isError, result } = await readForDisplay(async (opened, handle) => {
        if (opened !== file || !matches(await handle.stat({ bigint: true }))) return false;
        const current = await sourceFile(ctx.cwd, bases, path);
        return !!current && matches(current.info);
      }, () => ctx.executeTool("read", args, { signal }));
      const part = result.content[0];
      if (isError || signal?.aborted || part?.type !== "text") continue;
      const block = JSON.parse(part.text);
      if (block.atLine !== offset || typeof block.oldText !== "string" || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(block.oldText)) continue;
      const lines: string[] = block.oldText.replace(/\r?\n$/, "").split(/\r?\n/);
      if (lines.length <= line - offset || (expected !== undefined && lines[line - offset].trim() !== expected.trim())) continue;
      const frame = [`Source (${name}:${line})`, ...lines.map((body, i) =>
        `${offset + i === line ? ">" : " "} ${offset + i} | ${body}`)].join("\n");
      if (Buffer.byteLength(frame) > remaining) continue;
      remaining -= Buffer.byteLength(frame) + 1;
      blocks.push(frame);
    } catch {
      // Missing, inaccessible or non-text sources never change the command's result.
    }
  }
  if (blocks.length) output.source_context = blocks.join("\n");
}
