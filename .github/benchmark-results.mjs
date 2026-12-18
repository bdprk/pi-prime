import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import { stripVTControlCharacters } from "node:util";

// Only the result for the outstanding call is evidence. Clients replay earlier
// turns and may append system reminders after the user tool_result.
function anthropicResult(body, id) {
  const matches = (body.messages ?? [])
    .filter(m => m.role === "user" && Array.isArray(m.content))
    .flatMap(m => m.content.filter(b => b.type === "tool_result" && b.tool_use_id === id));
  if (matches.length !== 1) throw Error(`Expected one tool_result for ${id}, got ${matches.length}`);
  const [{ content, is_error }] = matches;
  const text = Array.isArray(content) ? content.map(b => b.text ?? JSON.stringify(b)).join("\n") : content;
  if (is_error) throw Error("Tool error: " + String(text).slice(0, 140));
  if (typeof text !== "string") throw Error("Missing tool output");
  return text;
}

function codexResult(body, id) {
  const matches = (body.input ?? []).filter(i => i.type === "function_call_output" && i.call_id === id);
  if (matches.length !== 1) throw Error(`Expected one function_call_output for ${id}, got ${matches.length}`);
  if (typeof matches[0].output !== "string") throw Error("Missing command output");
  return matches[0].output;
}

// A client may send only a preview and remove the full output on shutdown.
// Inspect the file while handling the reply, never count it as wire bytes.
function persistedOutput(file, configDir) {
  if (!file || !isAbsolute(file) || !configDir) throw Error("Missing persisted output path");
  const path = realpathSync(file);
  const local = relative(realpathSync(configDir), path);
  const parts = local.split(sep);
  const claude = parts[0] === "projects" && parts.at(-2) === "tool-results";
  const pi = parts.length === 2 && /^terminal-\d+-[a-zA-Z0-9]{6}$/.test(parts[0]) && path.endsWith(".log");
  if (isAbsolute(local) || !(claude || pi)) {
    throw Error("Unexpected persisted output location");
  }
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw Error("Invalid persisted output");
  return readFileSync(path, "utf8");
}

function checkOutput({ tag, tool }, output, { commit, files, matches, probe }) {
  const clean = stripVTControlCharacters(output).trim();
  const lines = clean.replaceAll("\\", "/").split(/\r?\n/);
  const hasMatch = (needle, tsOnly = false) => lines.some(line => {
    const match = line.match(/^(src\/[^:]+):\d+:(.*)$/);
    return match && files.has(match[1]) && (!tsOnly || match[1].endsWith(".ts")) && match[2].includes(needle);
  });
  const paths = new Set(lines.map(line => line.startsWith("src/") ? line : "src/" + line).filter(p => files.has(p)));
  switch (tag) {
    case "warm_probe":
      return paths.size === probe.size && [...paths].every(p => probe.has(p));
    case "targeted_grep":
      return hasMatch("workbench.action.toggleDevTools");
    case "grep_rn_ts":
      return hasMatch("registerAction2", true);
    case "ubiquitous_grep":
      if (!paths.size || ![...paths].every(p => matches.has(p))) return false;
      if (tool === "Grep") return Number(clean.match(/^Found (\d+) files?/)?.[1]) === paths.size;
      if (clean.startsWith("Warning: truncated output")) return Number(clean.match(/^Total output lines: (\d+)$/m)?.[1]) === matches.size;
      return paths.size === matches.size;
    case "gci_early":
    case "rg_files_early":
    case "find_head20":
    case "rg_files_head20":
      if (tool === "Glob") return paths.size >= 20 && [...paths].every(p => p.endsWith(".ts"));
      return paths.size === 20 && (tag !== "find_head20" || [...paths].every(p => p.endsWith(".ts")));
    case "gci_full":
      // Codex clips the middle and supplies a total. Check both the total
      // and the surviving file names, without requiring identical ordering.
      if (clean.startsWith("Warning: truncated output")) {
        const total = clean.match(/^Total output lines: (\d+)$/m);
        return paths.size >= 20 && Number(total?.[1]) === files.size;
      }
      return paths.size === files.size;
    case "gci_format_table":
      return /^Parent\s+Name\s+LastWriteTime/m.test(clean) && lines.filter(l => /\S+\s+\d+[/.-]\d+[/.-]\d+/.test(l)).length === 40;
    case "du_top10":
      return lines.length === 10 && lines.every(line => /^\s*[\d.,]+[KMGTPE]?i?B?\s+src\/[^/]+$/i.test(line));
    case "cli_git_rev":
      return clean === commit;
    case "prog":
      return clean.endsWith("Finished release build in 12.4s");
    default:
      throw Error("No success check for " + tag);
  }
}

export function sample(harness, step, idx, body, elapsed, corpus, configDir) {
  const codex = harness === "codex";
  const id = (codex ? "call_" : "toolu_") + idx;
  const record = { tag: step.tag, phase: step.phase, call_id: id, ms: Number(elapsed.toFixed(2)) };
  try {
    const text = codex ? codexResult(body, id) : anthropicResult(body, id);
    record.out_bytes = Buffer.byteLength(text, "utf8");
    record.preview = text.slice(0, 140);
    let output = text;
    if (codex) {
      const split = text.match(/^Output:\r?\n/m);
      const header = split && text.slice(0, split.index);
      if (!header || !/^Process exited with code 0\r?$/m.test(header) || /^Process running/m.test(header)) {
        throw Error("Missing successful Codex exit");
      }
      const seconds = header.match(/^Wall time:\s*([\d.]+)\s*seconds/m);
      if (seconds) record.internal_ms = Number((Number(seconds[1]) * 1000).toFixed(2));
      output = text.slice(split.index + split[0].length);
    } else if (harness === "pi-prime") {
      if (!/^Exit 0\r?\n/.test(text)) throw Error("Missing successful pi-prime exit");
      output = text.slice(text.indexOf("\n") + 1);
    }
    const file = harness === "pi-prime" && output.startsWith("Output truncated (")
      ? output.match(/^Full output: (.+)$/m)?.[1]
      : text.startsWith("<persisted-output>") ? text.match(/Full output saved to: (.+)/)?.[1] : null;
    if (file !== null) {
      output = persistedOutput(file?.trim(), configDir);
      record.persisted = true;
    }
    if (!checkOutput(step, output, corpus)) throw Error("Unexpected output for " + step.tag);
  } catch (e) {
    record.error = e.message;
  }
  return record;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// One failed sample invalidates its whole group. Preserve all timings for
// diagnosis, but never compute a median or a speedup for a partial group.
export function summarize(session, tag) {
  const { code, steps, records, stderr, turn0Tools } = session;
  const samples = records.filter(r => r.tag === tag);
  const timed = samples.filter(r => r.phase === "timed");
  const expected = steps.filter(s => s.tag === tag);
  const failures = samples.filter(r => r.error).map(r => r.call_id + ": " + r.error);
  if (code !== 0) failures.push(`CLI exited ${code}. ${stderr?.slice(-400) ?? ""}`);
  if (!turn0Tools.includes(expected[0]?.tool)) failures.push("Undeclared tool: " + expected[0]?.tool);
  if (!timed.length || timed.length !== expected.filter(s => s.phase === "timed").length || samples.length !== expected.length) {
    failures.push(`Received ${samples.length}/${expected.length} results (${timed.length} timed)`);
  }
  if (records.some(r => r.phase === "trigram_probe" && r.error)) failures.push("Invalid shared warmup probe");
  if (failures.length) return { status: "INVALID", failures, samples };
  const internals = timed.map(r => r.internal_ms).filter(Number.isFinite);
  return {
    status: "ok",
    median_ms: Number(median(timed.map(r => r.ms)).toFixed(2)),
    internal_median_ms: internals.length === timed.length ? Number(median(internals).toFixed(2)) : null,
    out_bytes: timed.at(-1).out_bytes,
    preview: timed.at(-1).preview.slice(0, 100),
    samples,
  };
}
