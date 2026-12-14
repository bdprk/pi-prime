import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { lstat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { readForDisplay } from "../edit-history.ts";
import { MAX_OUTPUT_BYTES } from "./output.ts";
import { DEFAULT_OUTPUT_TOKENS, getModelDisplay, type TerminalOutput } from "./runtime.ts";
import { tokenizeForInspection, word } from "./shell-lexer.ts";
import { classifyCommandIntent } from "./smart-fold.ts";

export type DiagnosticCommand = { cmd: string; cwd: string; tty?: boolean };
const radius = 4;

// Don't interpret search results, echoed logs, or pipelines as diagnostic requests.
function checkDirectory({ cmd, cwd }: DiagnosticCommand) {
  const single = cmd.trim().replace(/;\s*exit\s+\$LASTEXITCODE\s*$/i, "");
  if (/[;&|<>\n\r]/.test(single)) return;
  if (/^cargo\s+(?:\+\S+\s+)?(?:build|check|clippy|test)\b/i.test(single)) {
    // rustc reports paths relative to the crate, including from a nested manifest.
    const tokens = tokenizeForInspection(single, process.platform);
    if (!tokens) return;
    const index = tokens.findIndex(t => /^--manifest-path(?:=|$)/.test(t));
    if (index < 0) return cwd;
    const raw = tokens[index] === "--manifest-path" ? tokens[index + 1] : tokens[index].slice("--manifest-path=".length);
    if (!raw) return;
    try { return dirname(resolve(cwd, word(raw, process.platform, true))); } catch { return; }
  }
  if (/^(?:(?:npm|yarn|pnpm|bun)\s+(?:run\s+)?(?:build|check|typecheck)(?=[:\s]|$)|(?:npx\s+)?tsc(?:\s|$))/i.test(single)
      || classifyCommandIntent(single) === "test") return cwd;
}

function* locations(text: string) {
  const lines = text.split("\n");
  for (const [i, line] of lines.entries()) {
    if (line.length > 1024) continue;
    const rust = /^\s*-->\s+(.+\.rs):(\d+):\d+\s*$/.exec(line);
    if (rust) {
      // Only supplement a single isolated line. Leave multiline compiler frames alone.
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

// Only ordinary project sources. Check each component before following it, including
// junctions. A process printing a path must not select a different file via a link.
async function localFile(root: string, cwd: string, path: string) {
  if (path.startsWith("file:")) path = fileURLToPath(path);
  if (!/\.(?:[cm]?[jt]sx?|rs)$/i.test(path) || /^(?:[\\/]{2}|[a-z]:(?![\\/]))/i.test(path)) return;
  const name = relative(root, resolve(cwd, path));
  if (isAbsolute(name) || /^[@~]|[:\x00-\x1f]/.test(name)) return;
  let current = root;
  const parts = name.split(sep);
  for (const [i, part] of parts.entries()) {
    if (part.startsWith(".") || part.toLowerCase() === "node_modules") return;
    current = join(current, part);
    const info = await lstat(current);
    if (i < parts.length - 1) {
      if (!info.isDirectory()) return;
    } else if (!info.isFile() || info.nlink !== 1 || info.size > 2 * 1024 * 1024) return;
  }
  return name;
}

export async function addSourceContext(
  output: TerminalOutput, command: DiagnosticCommand | undefined, ctx: ExtensionToolContext,
  maxTokens = DEFAULT_OUTPUT_TOKENS, signal?: AbortSignal,
) {
  if (!command || command.tty || !output.exit_code || output.interrupt_sent || output.termination_reason ||
      output.cancelled || output.truncated || !output.output ||
      !ctx.tools?.some(tool => tool.name === "read")) return;
  const cwd = checkDirectory(command);
  if (!cwd) return;
  const display = getModelDisplay(output);
  if (display?.truncated) return;
  const text = display?.text ?? output.output;
  // Code Mode receives the raw text even when the direct tool shows folded output.
  const used = Math.max(Buffer.byteLength(text), display ? Buffer.byteLength(output.output) : 0);
  const budget = Math.min(4096, Math.min(MAX_OUTPUT_BYTES, maxTokens * 4) - used - 1);
  if (budget < 128) return;
  const covered = new Map<string, number[]>();
  const blocks: string[] = [];
  let attempts = 0;
  let reads = 0;
  let remaining = budget;
  for (const { path, line, expected } of locations(text)) {
    if (signal?.aborted || ++attempts > 12 || reads >= 3 || remaining < 128) break;
    try {
      const name = await localFile(ctx.cwd, cwd, path);
      if (!name || covered.get(name)?.some(n => Math.abs(n - line) <= radius)) continue;
      covered.set(name, [...(covered.get(name) ?? []), line]);
      reads++;
      const offset = Math.max(1, line - radius);
      // Going through Pi keeps read hooks, permissions and lossless text checks in effect.
      const args = { path: name, offset, limit: line + radius - offset + 1, forEdit: true };
      const { isError, result } = await readForDisplay(() => ctx.executeTool("read", args, { signal }));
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
