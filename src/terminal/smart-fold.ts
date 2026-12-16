import { utf8FloorBoundary } from "./output.ts";
import { tokenizeForInspection, type Platform } from "./shell-lexer.ts";

type CommandIntent = "test" | "poll";

export interface FoldedDisplay {
  text: string;
  summary: string;
  truncated: boolean;
}

export const MAX_FOLD_LOG_BYTES = 2 * 1024 * 1024;
const MIN_SAVED_BYTES_POLL = 256;
const MIN_SAVED_BYTES_TEST = 384;
const MIN_TOTAL_PASS_ENTRIES = 8;
const MIN_PASS_RUN = 6;
const MAX_POLL_FRAME_LINES = 40;
const MAX_GROUP_DEPTH = 8;

const STATEMENT_SEPARATORS = new Set([";", "&&", "||", "\n"]);
const REDIRECT_DISCARD_RE = /^2>(?:&1|[ \t]*(?:\/dev\/null|\$null))$/i;

const READER_CMDS = new Set([
  "get-content",
  "gc",
  "cat",
  "type",
  "head",
  "tail",
  "more",
  "less",
  "rg",
  "grep",
  "egrep",
  "fgrep",
  "findstr",
  "select-string",
  "sls",
  "jq",
  "awk",
  "sed",
]);

const NAVIGATION_CMDS = new Set([
  "cd",
  "sl",
  "set-location",
  "push-location",
  "pop-location",
  "pushd",
  "popd",
  "export",
  "exit",
  "true",
  ":",
]);

const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const PACKAGE_RUNNERS = new Set(["npx", "pnpx", "bunx"]);
const JS_TEST_RUNNERS = new Set(["vitest", "jest", "mocha", "ava"]);
const PYTHON_BINS = new Set(["python", "python3", "py"]);
const POSIX_SHELLS = new Set(["sh", "bash", "dash", "zsh", "ksh"]);
const PS_SHELLS = new Set(["pwsh", "powershell"]);
const CMD_META_KEYWORDS = new Set([
  "if",
  "for",
  "call",
  "set",
  "setlocal",
  "endlocal",
  "goto",
  "start",
]);

interface InspectSummary {
  sawPoll: boolean;
  sawTest: boolean;
  hasLoop: boolean;
  hasSleep: boolean;
}

function isGroupToken(tok: string): boolean {
  return (
    tok.length >= 2 &&
    ((tok.startsWith("{") && tok.endsWith("}")) || (tok.startsWith("(") && tok.endsWith(")")))
  );
}

function decodeTokenText(raw: string, platform: Platform): string {
  const win = platform === "win32";
  let out = "";
  let quote = "";
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!;
    if (quote) {
      if (c === quote) {
        if (win && raw[i + 1] === c) {
          out += c;
          i++;
        } else {
          quote = "";
        }
      } else if (quote === '"' && !win && c === "\\" && raw[i + 1] === "\n") {
        i++;
      } else if (quote === '"' && (win ? c === "`" : c === "\\") && i + 1 < raw.length) {
        out += raw[++i]!;
      } else {
        out += c;
      }
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if (!win && c === "\\" && raw[i + 1] === "\n") {
      i++;
      continue;
    }
    if ((win ? c === "`" : c === "\\") && i + 1 < raw.length) {
      out += raw[++i]!;
      continue;
    }
    out += c;
  }
  return out;
}

function hasOuterShellExpansion(raw: string, platform: Platform): boolean {
  const win = platform === "win32";
  let quote = "";
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!;
    if (quote) {
      if (c === quote) {
        if (win && raw[i + 1] === c) i++;
        else quote = "";
      } else if (quote === '"') {
        if (win ? c === "`" : c === "\\") {
          i++;
        } else if (c === "$" || (!win && c === "`")) {
          return true;
        }
      }
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if (win ? c === "`" : c === "\\") {
      i++;
      continue;
    }
    if (c === "$" || (!win && c === "`")) {
      return true;
    }
  }
  return false;
}

function isPureScalarToken(tok: string, platform: Platform): boolean {
  if (/^[+-]?(?:\d+(?:\.\d+)?|0x[0-9a-f]+)$/i.test(tok)) return true;
  if (/^\$(?:(?:env|script|global|local|private):)?[A-Za-z_]\w*$/i.test(tok)) return true;
  const q = tok[0];
  if ((q !== "'" && q !== '"') || tok.length < 2) return false;
  const win = platform === "win32";
  for (let i = 1; i < tok.length; i++) {
    const c = tok[i]!;
    if (c === q) {
      if (win && tok[i + 1] === q) {
        i++;
        continue;
      }
      return i === tok.length - 1;
    }
    if (q === '"' && (win ? c === "`" : c === "\\")) i++;
  }
  return false;
}

function normalizeBaseCommand(word: string): string {
  const trimmed = word.replace(/^.*[\\/]/, "").toLowerCase();
  return trimmed.replace(/\.(?:exe|cmd|bat|ps1)$/, "");
}

function splitByToken(tokens: readonly string[], sep: string | ReadonlySet<string>): string[][] {
  const isSep = typeof sep === "string" ? (t: string) => t === sep : (t: string) => sep.has(t);
  const parts: string[][] = [];
  let cur: string[] = [];
  for (const tok of tokens) {
    if (isSep(tok)) {
      parts.push(cur);
      cur = [];
    } else {
      cur.push(tok);
    }
  }
  parts.push(cur);
  return parts;
}

const NODE_VALUE_FLAGS = new Set([
  "-r", "--require", "--import", "--loader", "--experimental-loader", "-C", "--conditions",
  "--env-file", "--env-file-if-exists", "--tsconfig", "--test-reporter", "--test-reporter-destination",
  "--test-name-pattern", "--test-skip-pattern", "--test-concurrency", "--test-timeout", "--test-shard",
  "--input-type", "--test-isolation", "--experimental-test-isolation", "--disable-warning",
  "--watch-path", "--inspect-port", "--redirect-warnings", "--diagnostic-dir", "--title",
]);

const NODE_INLINE_RE = /^(?:-[ep]|--(?:eval|print)(?:=|$))/;

// Node stops interpreting options at the entry point. An argument named
// --test after a script or consumed by a loader is not a test invocation.
function nodeIntent(args: readonly string[]): "test" | "reader" | null {
  let test = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") break;
    if (!arg.startsWith("-")) {
      // An unknown option may have consumed this word. Never infer --test
      // beyond it, but still reject a possible inline reader in a compound command.
      if (!test && args.slice(i + 1).some(a => NODE_INLINE_RE.test(a))) return "reader";
      break;
    }
    if (arg === "-" || NODE_INLINE_RE.test(arg)) return "reader";
    if (["--help", "--version", "-v", "--check", "-c"].includes(arg)) return null;
    if (NODE_VALUE_FLAGS.has(arg)) i++;
    else if (arg === "--test") test = true;
  }
  return test ? "test" : null;
}

const GIT_GLOBAL_VALUE_FLAGS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
  "--attr-source",
]);

const GH_VALUE_FLAGS = new Set(["-R", "--repo", "--hostname"]);

function isReaderInvocation(baseCmd: string, args: readonly string[]): boolean {
  if (READER_CMDS.has(baseCmd)) return true;
  if (baseCmd === "git") {
    let i = 0;
    while (i < args.length) {
      const a = args[i]!;
      if (a === "--") {
        i++;
        break;
      }
      if (GIT_GLOBAL_VALUE_FLAGS.has(a)) {
        if (a === "-c" && /^alias\./i.test(args[i + 1] ?? "")) return true;
        i += 2;
        continue;
      }
      if (/^-calias\./i.test(a)) return true;
      if (a.startsWith("-")) {
        i++;
        continue;
      }
      break;
    }
    const sub = args[i]?.toLowerCase();
    return sub === "show" || sub === "diff" || sub === "log";
  }
  if (baseCmd === "gh") {
    const subs: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (a === "--") {
        for (let k = i + 1; k < args.length; k++) subs.push(args[k]!.toLowerCase());
        break;
      }
      if (GH_VALUE_FLAGS.has(a)) {
        i++;
        continue;
      }
      if (a.startsWith("-")) continue;
      subs.push(a.toLowerCase());
    }
    return (subs[0] === "run" || subs[0] === "pr") && subs[1] === "view";
  }
  return false;
}

function matchPollCommand(
  baseCmd: string,
  rawArgs: readonly string[],
  args: readonly string[],
  platform: Platform,
  depth: number,
): "poll" | "reader" | null {
  const lower = args.map((a) => a.toLowerCase());
  if (baseCmd === "gh") {
    if (lower[0] === "pr" && lower[1] === "checks" && lower.includes("--watch")) return "poll";
    if (lower[0] === "run" && lower[1] === "watch") return "poll";
    return null;
  }
  if (baseCmd === "watch") {
    let execMode = false;
    let i = 0;
    while (i < args.length) {
      const a = args[i]!;
      if (a === "--") {
        i++;
        break;
      }
      if (a === "--help" || a === "--version") return null;
      if (!a.startsWith("-") || a === "-") break;
      if (a === "--exec") {
        execMode = true;
        i++;
        continue;
      }
      if (a === "--interval" || a === "--equexit" || a === "--shotsdir") {
        i += 2;
        continue;
      }
      if (
        a.startsWith("--interval=") ||
        a.startsWith("--equexit=") ||
        a.startsWith("--shotsdir=") ||
        a === "--differences" ||
        a.startsWith("--differences=") ||
        a === "--precise" ||
        a === "--color" ||
        a === "--no-color" ||
        a === "--beep" ||
        a === "--errexit" ||
        a === "--chgexit" ||
        a === "--no-title" ||
        a === "--no-wrap" ||
        a === "--no-rerun"
      ) {
        i++;
        continue;
      }
      if (a.startsWith("--")) return "reader";
      let consumedNext = false;
      for (let k = 1; k < a.length; k++) {
        const ch = a[k]!;
        if (ch === "v" || ch === "h") return null;
        if (ch === "x") {
          execMode = true;
          continue;
        }
        if (ch === "n" || ch === "q" || ch === "s") {
          if (k + 1 === a.length) consumedNext = true;
          break;
        }
        if (ch === "d") {
          if (a[k + 1] === "=") break;
          continue;
        }
        if (!"bcCegptw".includes(ch)) return "reader";
      }
      i += consumedNext ? 2 : 1;
    }
    if (i >= args.length) return null;
    if (execMode) {
      const subSummary: InspectSummary = { sawPoll: false, sawTest: false, hasLoop: false, hasSleep: false };
      return inspectCommandStage(rawArgs.slice(i), platform, depth + 1, false, subSummary) ? "poll" : "reader";
    }
    if (rawArgs.slice(i).some((tok) => hasOuterShellExpansion(tok, platform))) return "reader";
    const joined = args.slice(i).join(" ");
    if (!joined.trim()) return null;
    return inspectSource(joined, platform, depth + 1) ? "poll" : "reader";
  }
  if (baseCmd === "kubectl") {
    const hasWatch = lower.some(
      (a) =>
        a === "-w" ||
        a === "--watch" ||
        a.startsWith("--watch=") ||
        a === "--watch-only" ||
        a.startsWith("--watch-only="),
    );
    return hasWatch ? "poll" : null;
  }
  if (baseCmd === "docker") {
    if (lower[0] === "events") return "poll";
    if (lower[0] === "compose" && lower[1] === "ps" && lower.includes("--watch")) return "poll";
  }
  return null;
}

function isTestCommand(cmdLower: string, args: readonly string[]): boolean {
  if (args.some((a) => a === "-V" || /^--(?:help|version)$/i.test(a))) return false;
  const lower = args.map((a) => a.toLowerCase());

  if (PACKAGE_MANAGERS.has(cmdLower)) {
    const first = lower[0];
    if (first === "test" || (first && /^test:[\w-]+$/.test(first))) return true;
    if (first === "run" && (lower[1] === "test" || (lower[1] && /^test:[\w-]+$/.test(lower[1])))) {
      return true;
    }
    if ((cmdLower === "pnpm" || cmdLower === "yarn") && first && JS_TEST_RUNNERS.has(first)) {
      return true;
    }
    if (
      (cmdLower === "pnpm" || cmdLower === "yarn") &&
      (first === "exec" || first === "dlx") &&
      lower[1] &&
      JS_TEST_RUNNERS.has(lower[1])
    ) {
      return true;
    }
    return false;
  }

  if (cmdLower === "cargo") {
    const i = lower[0]?.startsWith("+") ? 1 : 0;
    return lower[i] === "test" || (lower[i] === "nextest" && lower[i + 1] === "run");
  }

  if (cmdLower === "pytest" || JS_TEST_RUNNERS.has(cmdLower) || cmdLower === "ctest") {
    return true;
  }

  if ((cmdLower === "uv" || cmdLower === "poetry") && lower[0] === "run" && lower[1] === "pytest") {
    return true;
  }

  if (PYTHON_BINS.has(cmdLower)) {
    return (
      lower[0] === "pytest" ||
      (lower[0] === "-m" && (lower[1] === "pytest" || lower[1] === "unittest"))
    );
  }

  if (cmdLower === "go" || cmdLower === "dotnet") {
    return lower[0] === "test";
  }

  return false;
}

function stripStagePrefixes(
  stage: readonly string[],
  platform: Platform,
  summary: InspectSummary,
): { argv: string[]; skipStage: boolean; failClosed?: boolean; capturedAssignment?: boolean; sawCallOperator?: boolean } {
  let tokens = stage.slice();
  let i = 0;
  let capturedAssignment = false;
  let sawCallOperator = false;
  while (i < tokens.length) {
    const raw = tokens[i]!;
    if (raw === "&") {
      sawCallOperator = true;
      i++;
      continue;
    }
    if (raw === "!") {
      i++;
      continue;
    }
    // Bash inline VAR=value prefix.
    if (/^[A-Za-z_]\w*=/.test(raw)) {
      i++;
      continue;
    }
    // PowerShell $var = ... / $var += ... / $env:VAR = ... assignment statement (including compound assignments).
    const psVarInline =
      /^(?:\[[A-Za-z0-9_.,[\]]+\])?\$(?:(?:env|script|global|local|private):)?[A-Za-z_]\w*(?:[+\-*/%]|\?\?)?=(.*)$/is.exec(
        raw,
      );
    if (psVarInline) {
      const rhs = psVarInline[1] ? [psVarInline[1], ...tokens.slice(i + 1)] : tokens.slice(i + 1);
      if (
        rhs.length === 0 ||
        rhs.every(isGroupToken) ||
        (rhs.length === 1 && isPureScalarToken(rhs[0]!, platform))
      ) {
        return { argv: [], skipStage: true };
      }
      capturedAssignment = true;
      tokens = rhs;
      i = 0;
      continue;
    }
    const psOpMatch =
      /^(?:\[[A-Za-z0-9_.,[\]]+\])?\$(?:(?:env|script|global|local|private):)?[A-Za-z_]\w*$/i.test(raw)
        ? /^(?:[+\-*/%]|\?\?)?=(.*)$/s.exec(tokens[i + 1] ?? "")
        : null;
    if (psOpMatch) {
      const eqRest = psOpMatch[1]!;
      const rhs = eqRest ? [eqRest, ...tokens.slice(i + 2)] : tokens.slice(i + 2);
      if (
        rhs.length === 0 ||
        rhs.every(isGroupToken) ||
        (rhs.length === 1 && isPureScalarToken(rhs[0]!, platform))
      ) {
        return { argv: [], skipStage: true };
      }
      capturedAssignment = true;
      tokens = rhs;
      i = 0;
      continue;
    }
    if (isGroupToken(raw)) break;

    const decodedHead = decodeTokenText(raw, platform);
    const head = decodedHead.toLowerCase();
    const baseHead = normalizeBaseCommand(decodedHead);

    if (head === "for" || head === "while" || head === "until") {
      summary.hasLoop = true;
      if (head === "for") return { argv: [], skipStage: true };
      i++;
      if (tokens[i] === "!") i++;
      continue;
    }
    if (head === "if" || head === "elif" || head === "elseif") {
      i++;
      if (tokens[i] === "!") i++;
      if (tokens[i] && isGroupToken(tokens[i]!)) return { argv: [], skipStage: true };
      continue;
    }
    if (head === "do" || head === "then" || head === "else") {
      i++;
      continue;
    }
    if (head === "done" || head === "fi") {
      i++;
      if (i >= tokens.length) return { argv: [], skipStage: true };
      continue;
    }
    if (baseHead === "command") {
      i++;
      while (i < tokens.length) {
        const opt = decodeTokenText(tokens[i]!, platform);
        if (opt === "--") {
          i++;
          break;
        }
        if (!opt.startsWith("-") || opt === "-") break;
        if (/^-[pvV]+$/.test(opt)) {
          if (/[vV]/.test(opt)) return { argv: [], skipStage: true };
          i++;
          continue;
        }
        return { argv: [], skipStage: false, failClosed: true };
      }
      continue;
    }
    if (head === "builtin") {
      i++;
      if (i < tokens.length && decodeTokenText(tokens[i]!, platform) === "--") i++;
      continue;
    }
    if (head === "exec") {
      i++;
      while (i < tokens.length) {
        const opt = decodeTokenText(tokens[i]!, platform);
        if (opt === "--") {
          i++;
          break;
        }
        if (!opt.startsWith("-") || opt === "-") break;
        let consumedNext = false;
        for (let k = 1; k < opt.length; k++) {
          const ch = opt[k]!;
          if (ch === "a") {
            if (k + 1 === opt.length) consumedNext = true;
            break;
          }
          if (ch !== "c" && ch !== "l") {
            return { argv: [], skipStage: false, failClosed: true };
          }
        }
        i += consumedNext ? 2 : 1;
      }
      continue;
    }
    if (baseHead === "nohup") {
      i++;
      if (i < tokens.length) {
        const opt = decodeTokenText(tokens[i]!, platform);
        if (opt === "--help" || opt === "--version") return { argv: [], skipStage: true };
        if (opt === "--") i++;
      }
      continue;
    }
    if (baseHead === "nice") {
      i++;
      while (i < tokens.length) {
        const opt = decodeTokenText(tokens[i]!, platform);
        if (opt === "--") {
          i++;
          break;
        }
        if (opt === "--help" || opt === "--version") return { argv: [], skipStage: true };
        if (!opt.startsWith("-") || opt === "-") break;
        if (opt === "-n" || opt === "--adjustment") {
          i += 2;
        } else if (opt.startsWith("-n") || opt.startsWith("--adjustment=") || /^-[+-]?\d+$/.test(opt)) {
          i++;
        } else {
          return { argv: [], skipStage: false, failClosed: true };
        }
      }
      continue;
    }
    if (baseHead === "stdbuf") {
      i++;
      while (i < tokens.length) {
        const opt = decodeTokenText(tokens[i]!, platform);
        if (opt === "--") {
          i++;
          break;
        }
        if (opt === "--help" || opt === "--version") return { argv: [], skipStage: true };
        if (!opt.startsWith("-") || opt === "-") break;
        if (
          opt === "-i" ||
          opt === "-o" ||
          opt === "-e" ||
          opt === "--input" ||
          opt === "--output" ||
          opt === "--error"
        ) {
          i += 2;
        } else if (/^-[ioe].+/.test(opt) || /^--(?:input|output|error)=/.test(opt)) {
          i++;
        } else {
          return { argv: [], skipStage: false, failClosed: true };
        }
      }
      continue;
    }
    if (baseHead === "time") {
      i++;
      while (i < tokens.length) {
        const opt = decodeTokenText(tokens[i]!, platform);
        if (opt === "--") {
          i++;
          break;
        }
        if (
          opt === "-p" ||
          opt === "-v" ||
          opt === "-a" ||
          opt === "-q" ||
          opt === "--portability" ||
          opt === "--verbose" ||
          opt === "--append" ||
          opt === "--quiet"
        ) {
          i++;
        } else if (opt === "-f" || opt === "-o" || opt === "--format" || opt === "--output") {
          i += 2;
        } else if (opt.startsWith("--format=") || opt.startsWith("--output=")) {
          i++;
        } else {
          break;
        }
      }
      continue;
    }
    if (baseHead === "env") {
      i++;
      while (i < tokens.length) {
        const opt = decodeTokenText(tokens[i]!, platform);
        if (opt === "--") {
          i++;
          break;
        }
        if (opt === "--help" || opt === "--version") return { argv: [], skipStage: true };
        if (/^[A-Za-z_]\w*=/.test(opt)) {
          i++;
          continue;
        }
        if (!opt.startsWith("-")) break;
        if (
          opt === "-" ||
          opt === "--ignore-environment" ||
          opt === "--null" ||
          opt === "--debug" ||
          opt === "--list-signal-handling"
        ) {
          i++;
          continue;
        }
        if (opt === "--split-string" || opt.startsWith("--split-string=")) {
          return { argv: [], skipStage: false, failClosed: true };
        }
        if (opt === "--unset" || opt === "--chdir" || opt === "--argv0") {
          i += 2;
          continue;
        }
        if (
          opt.startsWith("--unset=") ||
          opt.startsWith("--chdir=") ||
          opt.startsWith("--argv0=") ||
          /^--(?:block|default|ignore)-signal(?:=|$)/.test(opt)
        ) {
          i++;
          continue;
        }
        if (opt.startsWith("--")) {
          return { argv: [], skipStage: false, failClosed: true };
        }
        let consumedNext = false;
        for (let k = 1; k < opt.length; k++) {
          const ch = opt[k]!;
          if (ch === "S") return { argv: [], skipStage: false, failClosed: true };
          if (ch === "u" || ch === "C" || ch === "P" || ch === "a") {
            if (k + 1 === opt.length) consumedNext = true;
            break;
          }
          if (ch !== "i" && ch !== "0" && ch !== "v") {
            return { argv: [], skipStage: false, failClosed: true };
          }
        }
        i += consumedNext ? 2 : 1;
      }
      continue;
    }
    if (baseHead === "timeout") {
      i++;
      while (i < tokens.length) {
        const opt = decodeTokenText(tokens[i]!, platform);
        if (opt === "--") {
          i++;
          break;
        }
        if (opt === "--help" || opt === "--version") return { argv: [], skipStage: true };
        if (!opt.startsWith("-") || opt === "-") break;
        if (opt === "--foreground" || opt === "--preserve-status" || opt === "--verbose") {
          i++;
          continue;
        }
        if (opt === "--kill-after" || opt === "--signal") {
          i += 2;
          continue;
        }
        if (opt.startsWith("--kill-after=") || opt.startsWith("--signal=")) {
          i++;
          continue;
        }
        if (opt.startsWith("--")) {
          return { argv: [], skipStage: false, failClosed: true };
        }
        let consumedNext = false;
        for (let k = 1; k < opt.length; k++) {
          const ch = opt[k]!;
          if (ch === "k" || ch === "s") {
            if (k + 1 === opt.length) consumedNext = true;
            break;
          }
          if (ch !== "v" && ch !== "f" && ch !== "p") {
            return { argv: [], skipStage: false, failClosed: true };
          }
        }
        i += consumedNext ? 2 : 1;
      }
      if (i >= tokens.length) return { argv: [], skipStage: true };
      i++;
      continue;
    }
    if (baseHead === "sudo") {
      i++;
      while (i < tokens.length) {
        const opt = decodeTokenText(tokens[i]!, platform);
        if (opt === "--") {
          i++;
          break;
        }
        if (opt === "--help" || opt === "--version" || opt === "-V") return { argv: [], skipStage: true };
        if (!opt.startsWith("-") || opt === "-") break;
        if (
          opt === "-E" ||
          opt === "-n" ||
          opt === "-H" ||
          opt === "-S" ||
          opt === "-P" ||
          opt === "-k" ||
          opt === "-K" ||
          opt === "-A" ||
          opt === "-b" ||
          opt === "-i" ||
          opt === "-s" ||
          opt.startsWith("--preserve-env") ||
          opt === "--non-interactive" ||
          opt === "--set-home" ||
          opt === "--stdin" ||
          opt === "--login" ||
          opt === "--shell"
        ) {
          i++;
        } else if (
          opt === "-u" ||
          opt === "-g" ||
          opt === "-C" ||
          opt === "-D" ||
          opt === "-R" ||
          opt === "-T" ||
          opt === "-p" ||
          opt === "--user" ||
          opt === "--group" ||
          opt === "--chdir"
        ) {
          i += 2;
        } else if (opt.startsWith("--user=") || opt.startsWith("--group=") || opt.startsWith("--chdir=")) {
          i++;
        } else {
          return { argv: [], skipStage: false, failClosed: true };
        }
      }
      continue;
    }
    break;
  }
  return {
    argv: tokens.slice(i),
    skipStage: false,
    ...(capturedAssignment ? { capturedAssignment: true } : {}),
    ...(sawCallOperator ? { sawCallOperator: true } : {}),
  };
}

function hasUnquotedCaret(source: string): boolean {
  let inQuotes = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i]!;
    if (c === '"') {
      inQuotes = !inQuotes;
    } else if (!inQuotes && c === "^") {
      return true;
    }
  }
  return false;
}

function hasUnsupportedCmdSyntax(cmdStr: string, delayedExpansion: boolean, depth: number): boolean {
  if (depth > MAX_GROUP_DEPTH) return true;
  if (
    cmdStr.includes("%") ||
    cmdStr.includes("#") ||
    cmdStr.includes("'") ||
    cmdStr.includes("`") ||
    (delayedExpansion && cmdStr.includes("!")) ||
    hasUnquotedCaret(cmdStr)
  ) {
    return true;
  }
  const tokens = tokenizeForInspection(cmdStr, "win32");
  if (!tokens) return true;
  for (const stmt of splitByToken(tokens, STATEMENT_SEPARATORS)) {
    if (stmt.length === 0) continue;
    for (const rawStage of splitByToken(stmt, "|")) {
      const stage = rawStage.filter((tok) => !REDIRECT_DISCARD_RE.test(tok));
      if (stage.length === 0) continue;
      for (const tok of stage) {
        if (isGroupToken(tok) && hasUnsupportedCmdSyntax(tok.slice(1, -1), delayedExpansion, depth + 1)) {
          return true;
        }
      }
      const headRaw = stage[0]!;
      const headDecoded = decodeTokenText(headRaw, "win32");
      if (headRaw.startsWith("@") || headDecoded.startsWith("@")) return true;
      const headLower = headDecoded.toLowerCase();
      if (
        headLower.startsWith("echo.") ||
        headLower.startsWith("echo:") ||
        headLower.startsWith("echo/") ||
        headLower.startsWith("echo;")
      ) {
        return true;
      }
      const baseHead = normalizeBaseCommand(headDecoded);
      if (CMD_META_KEYWORDS.has(baseHead)) return true;
      if (headDecoded.includes("/")) {
        const slashPrefix = normalizeBaseCommand(headDecoded.split("/")[0]!);
        if (CMD_META_KEYWORDS.has(slashPrefix) || READER_CMDS.has(slashPrefix)) return true;
      }
    }
  }
  return false;
}

function inspectShellLauncher(
  baseCmd: string,
  args: readonly string[],
  rawArgs: readonly string[],
  platform: Platform,
  depth: number,
  isConsumerStage: boolean,
): "not-launcher" | "ok" | "reject" | { inner: InspectSummary } {
  if (POSIX_SHELLS.has(baseCmd) || PS_SHELLS.has(baseCmd) || baseCmd === "cmd") {
    if (isConsumerStage) return "reject";
  }

  if (POSIX_SHELLS.has(baseCmd)) {
    const targetPlatform: Platform = platform === "win32" ? "linux" : platform;
    let j = 0;
    while (j < args.length) {
      const a = args[j]!;
      if (a === "--") return "not-launcher";
      if (a === "--help" || a === "--version") {
        return j + 1 === args.length ? "ok" : "reject";
      }
      if (a === "-" || a === "-s") return "reject";
      if (a === "-o" || a === "+o" || a === "--rcfile" || a === "--init-file") {
        j += 2;
        continue;
      }
      if (
        a === "--login" ||
        a === "--norc" ||
        a === "--noprofile" ||
        a === "--posix" ||
        a === "--restricted" ||
        a === "--verbose" ||
        a.startsWith("--rcfile=") ||
        a.startsWith("--init-file=")
      ) {
        j++;
        continue;
      }
      if (a.startsWith("--")) return "reject";
      if (a.startsWith("+") && /^\+[A-Za-z]+$/.test(a)) {
        j += a.endsWith("o") ? 2 : 1;
        continue;
      }
      if (a.startsWith("-") && a.length > 1) {
        if (!/^-[A-Za-z]+$/.test(a)) return "reject";
        if (a.includes("s")) return "reject";
        if (a.includes("c")) {
          if (!a.endsWith("c") || a.includes("o") || j + 2 !== args.length) return "reject";
          if (hasOuterShellExpansion(rawArgs[j + 1]!, platform)) return "reject";
          const inner = inspectSource(args[j + 1]!, targetPlatform, depth + 1);
          return inner ? { inner } : "reject";
        }
        j += a.endsWith("o") ? 2 : 1;
        continue;
      }
      return "not-launcher";
    }
    return "not-launcher";
  }

  if (PS_SHELLS.has(baseCmd)) {
    let j = 0;
    while (j < args.length) {
      const a = args[j]!;
      const low = a.toLowerCase();
      if (low === "-?" || low === "/?" || low === "-h" || low === "/h" || low === "-help" || low === "/help" || low === "--help") {
        return j + 1 === args.length ? "ok" : "reject";
      }
      if (low === "--version") {
        return j + 1 === args.length ? "ok" : "reject";
      }
      if (/^[-/]v(?:e(?:r(?:s(?:i(?:o(?:n)?)?)?)?)?)?$/i.test(low)) {
        if (j + 1 === args.length) return "ok";
        if (/^\d+(?:\.\d+)*$/.test(args[j + 1]!)) {
          j += 2;
          continue;
        }
        return "reject";
      }
      if (
        /^[-/](?:e|ec|enc|encode|encoded|encodedc(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?|encodeda(?:r(?:g(?:u(?:m(?:e(?:n(?:t(?:s)?)?)?)?)?)?)?)?|cwa|commandwithargs)$/i.test(
          low,
        )
      ) {
        return "reject";
      }
      if (/^[-/](?:c|cm|cmd|co(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)$/i.test(low)) {
        if (j + 2 !== args.length) return "reject";
        if (hasOuterShellExpansion(rawArgs[j + 1]!, platform)) return "reject";
        const cmdStr = args[j + 1]!;
        if (!cmdStr.trim() || cmdStr.trim() === "-") return "reject";
        const inner = inspectSource(cmdStr, "win32", depth + 1);
        return inner ? { inner } : "reject";
      }
      if (/^[-/](?:f|fi|fil|file)$/i.test(low)) {
        return "not-launcher";
      }
      if (
        /^[-/](?:nol|nologo|nop|noprofile|noni|noninteractive|noprofileloadtime|l|login|sta|mta|noe|noexit)$/i.test(
          low,
        )
      ) {
        j++;
        continue;
      }
      if (
        /^[-/](?:ep|ex|executionpolicy|o|of|outputformat|inp|if|inputformat|w|windowstyle|config|configurationname|configurationfile|custompipename|settingsfile|wd|workdir|workingdirectory)$/i.test(
          low,
        )
      ) {
        j += 2;
        continue;
      }
      if (a.startsWith("-") || (platform === "win32" && a.startsWith("/"))) {
        return "reject";
      }
      if (/\.ps1$/i.test(a)) return "not-launcher";
      if (j + 1 !== args.length || hasOuterShellExpansion(rawArgs[j]!, platform)) return "reject";
      const inner = inspectSource(a, "win32", depth + 1);
      return inner ? { inner } : "reject";
    }
    return "not-launcher";
  }

  if (baseCmd === "cmd") {
    let delayedExpansion = false;
    let j = 0;
    while (j < args.length) {
      const a = args[j]!;
      if (/^\/\?$/i.test(a)) return j + 1 === args.length ? "ok" : "reject";
      if (/^\/(?:[auqds]|e:(?:on|off)|f:(?:on|off)|v:(?:on|off)|t:[0-9a-f]{1,2})$/i.test(a)) {
        if (/^\/v:on$/i.test(a)) delayedExpansion = true;
        j++;
        continue;
      }
      if (/^\/[ck]/i.test(a)) {
        if (rawArgs.slice(j).some((tok) => hasOuterShellExpansion(tok, platform))) {
          return "reject";
        }
        const inlineRest = a.slice(2).trim();
        const restDecoded = args.slice(j + 1);
        const restRaw = rawArgs.slice(j + 1);
        let cmdStr: string;
        if (inlineRest) {
          cmdStr = restRaw.length > 0 ? `${inlineRest} ${restRaw.join(" ")}` : inlineRest;
        } else if (restDecoded.length === 0) {
          return "reject";
        } else if (restDecoded.length === 1) {
          cmdStr = restDecoded[0]!;
        } else {
          cmdStr = restRaw.join(" ");
        }
        if (!cmdStr.trim() || hasUnsupportedCmdSyntax(cmdStr, delayedExpansion, depth + 1)) {
          return "reject";
        }
        const inner = inspectSource(cmdStr, "win32", depth + 1);
        return inner ? { inner } : "reject";
      }
      return "reject";
    }
    return "not-launcher";
  }

  return "not-launcher";
}

function inspectCommandStage(
  stage: readonly string[],
  platform: Platform,
  depth: number,
  isConsumerStage: boolean,
  summary: InspectSummary,
): boolean {
  if (depth > MAX_GROUP_DEPTH) return false;
  const { argv, skipStage, failClosed, capturedAssignment, sawCallOperator } = stripStagePrefixes(
    stage,
    platform,
    summary,
  );
  if (failClosed) return false;
  if (skipStage || argv.length === 0) return true;
  if (argv.every(isGroupToken)) return true;

  if ((platform !== "win32" || sawCallOperator) && hasOuterShellExpansion(argv[0]!, platform)) {
    return false;
  }

  const targetSummary: InspectSummary = capturedAssignment
    ? { sawPoll: false, sawTest: false, hasLoop: false, hasSleep: false }
    : summary;
  const commitSummary = (): true => {
    if (capturedAssignment && targetSummary.hasSleep) summary.hasSleep = true;
    return true;
  };

  const decoded = argv.map((tok) => decodeTokenText(tok, platform));
  const cmdLower = decoded[0]!.toLowerCase();
  const baseCmd = normalizeBaseCommand(decoded[0]!);
  const args = decoded.slice(1);
  const rawArgs = argv.slice(1);

  if (NAVIGATION_CMDS.has(cmdLower)) return true;
  if (PACKAGE_RUNNERS.has(baseCmd)) {
    let i = 0;
    while (i < args.length) {
      const flag = args[i]!;
      if (flag === "-p" || flag === "--package") i += 2;
      else if (["-y", "--yes", "--no-install"].includes(flag) || flag.startsWith("--package=")) i++;
      else break;
    }
    const tool = args[i]?.toLowerCase();
    if (tool === "node" || tool === "tsx" || tool === "bun" || JS_TEST_RUNNERS.has(tool)) {
      return inspectCommandStage(rawArgs.slice(i), platform, depth, isConsumerStage, targetSummary);
    }
  }
  if (baseCmd === "node" || baseCmd === "tsx") {
    const intent = nodeIntent(args);
    if (intent === "reader") return false;
    if (intent === "test") targetSummary.sawTest = true;
    return commitSummary();
  }
  if (baseCmd === "bun" && args[0]?.startsWith("-") && nodeIntent(args) === "reader") return false;
  if (PYTHON_BINS.has(baseCmd)) {
    for (const arg of args) {
      if (arg === "-m" || arg === "--" || !arg.startsWith("-")) break;
      if (arg === "-" || /^-[bBdEiIOPqRsSuvx]*c/.test(arg)) return false;
    }
  }
  if (isReaderInvocation(baseCmd, args)) return false;

  const shellLaunch = inspectShellLauncher(baseCmd, args, rawArgs, platform, depth, isConsumerStage);
  if (shellLaunch === "reject") return false;
  if (shellLaunch === "ok") return true;
  if (typeof shellLaunch === "object") {
    if (shellLaunch.inner.sawPoll) targetSummary.sawPoll = true;
    if (shellLaunch.inner.sawTest) targetSummary.sawTest = true;
    if (shellLaunch.inner.hasLoop) targetSummary.hasLoop = true;
    if (shellLaunch.inner.hasSleep) targetSummary.hasSleep = true;
    return commitSummary();
  }

  if (cmdLower === "sleep" || cmdLower === "start-sleep") {
    targetSummary.hasSleep = true;
    return commitSummary();
  }

  const pollMatch = matchPollCommand(baseCmd, rawArgs, args, platform, depth);
  if (pollMatch === "reader") return false;
  if (pollMatch === "poll") {
    targetSummary.sawPoll = true;
    return commitSummary();
  }

  if (isTestCommand(baseCmd, args)) {
    targetSummary.sawTest = true;
  }
  return commitSummary();
}

function inspectSource(
  source: string,
  platform: Platform,
  depth: number,
  pipedStdin = false,
): InspectSummary | null {
  if (depth > MAX_GROUP_DEPTH) return null;
  const tokens = tokenizeForInspection(source, platform);
  if (!tokens) return null;

  const summary: InspectSummary = {
    sawPoll: false,
    sawTest: false,
    hasLoop: false,
    hasSleep: false,
  };

  const statements = splitByToken(tokens, STATEMENT_SEPARATORS);
  for (const stmt of statements) {
    if (stmt.length === 0) continue;
    const pipeStages = splitByToken(stmt, "|");
    if (pipeStages.length > 1 && pipeStages.some((s) => s.length === 0)) return null;

    for (let stageIndex = 0; stageIndex < pipeStages.length; stageIndex++) {
      const stage = pipeStages[stageIndex]!.filter((tok) => !REDIRECT_DISCARD_RE.test(tok));
      if (stage.length === 0) continue;
      const isConsumerStage = stageIndex >= 1 || pipedStdin;

      // Recursively inspect every {...} and (...) group token in any position before skipping assignments/conditionals.
      let standaloneSubshellSummary: InspectSummary | null = null;
      for (const tok of stage) {
        if (!isGroupToken(tok)) continue;
        const inner = inspectSource(tok.slice(1, -1), platform, depth + 1, isConsumerStage);
        if (!inner) return null;
        if (inner.hasSleep) summary.hasSleep = true;
        if (stage.length === 1 && tok.startsWith("(")) standaloneSubshellSummary = inner;
      }
      if (standaloneSubshellSummary) {
        if (standaloneSubshellSummary.sawPoll) summary.sawPoll = true;
        if (standaloneSubshellSummary.sawTest) summary.sawTest = true;
        if (standaloneSubshellSummary.hasLoop) summary.hasLoop = true;
        continue;
      }

      if (!inspectCommandStage(stage, platform, depth, isConsumerStage, summary)) return null;
    }
  }

  return summary;
}

export function classifyCommandIntent(cmd: string, platform: Platform = process.platform): CommandIntent | null {
  const trimmed = cmd.trim();
  if (!trimmed) return null;
  const summary = inspectSource(trimmed, platform, 0);
  if (!summary) return null;
  if (summary.sawPoll || (!summary.sawTest && summary.hasLoop && summary.hasSleep)) {
    return "poll";
  }
  return summary.sawTest ? "test" : null;
}

function formatTokens(bytes: number): string {
  const tokens = Math.ceil(bytes / 4);
  return tokens >= 1000 ? `~${(tokens / 1000).toFixed(1)}k` : `~${tokens}`;
}

function splitLines(text: string): string[] {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
}

function sliceUtf8Head(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  const cut = utf8FloorBoundary(buf, maxBytes);
  return buf.subarray(0, cut).toString("utf8");
}

// ---------- Polling / Status-Refresh Folding ----------

const REFRESH_BANNER_RE = /^(?:Refreshing\b.+\bevery\s+\d+|Every\s+\d+(?:\.\d+)?s:|Checking\b.+\bevery\s+\d+)/i;

const GH_CHECKS_ROW_RE = /^([^\t]+\t(?:pending|in_progress|queued|running|pass|fail)\t)(?:0|(?:(?:(\d+)h)?(\d+)m)?(\d+)s)(\thttps?:\/\/\S+.*)$/i;
const POLL_TIME_RE = /(?<=^|\s)(?:(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})?|([01]\d|2[0-3]):([0-5]\d):([0-5]\d))(?=\s|$)/g;
const SECOND_NS = 1_000_000_000n;

interface PollKey {
  normKey: string;
  clocks: bigint[];
}

// A timestamp can be a replication watermark, an elapsed time can reset, and
// a bare HH:MM:SS can be a duration. Track each independently of the others.
function pollKey(input: string | string[]): PollKey {
  const clocks: bigint[] = [];
  function normalize(line: string): string {
    const text = line.trimEnd().replaceAll("<", "<<").replace(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/g, "<spin>");
    if (!text.includes(":")) return text;
    const normalized = text.replace(POLL_TIME_RE, (raw, date, time, fraction = "", zone = "Z", h, m, s) => {
      if (date) {
        const ms = Date.parse(`${date}T${time}${zone}`);
        if (!Number.isFinite(ms)) return raw;
        clocks.push(BigInt(ms) * 1_000_000n + BigInt(fraction.padEnd(9, "0")));
        return `<ts:${fraction.length}:${zone}>`;
      }
      clocks.push(BigInt(Number(h) * 3600 + Number(m) * 60 + Number(s)));
      return "<time>";
    });
    const gh = GH_CHECKS_ROW_RE.exec(normalized);
    if (!gh) return normalized;
    const seconds = Number(gh[2] ?? 0) * 3600 + Number(gh[3] ?? 0) * 60 + Number(gh[4] ?? 0);
    if (!Number.isSafeInteger(seconds)) return normalized;
    clocks.push(BigInt(seconds));
    return `${gh[1]}<dur>${gh[5]}`;
  }
  const normKey = typeof input === "string" ? normalize(input) : input.map(normalize).join("\n");
  return { normKey, clocks };
}

function continuesPollRun(before: PollKey | undefined, last: PollKey, next: PollKey): boolean {
  if (last.normKey !== next.normKey || last.clocks.length !== next.clocks.length) return false;
  // Only a single leading millisecond timestamp gets sampling tolerance:
  // one tick per endpoint of a whole-second interval. Durations, secondary
  // clocks and high-precision watermarks always require the exact step.
  const sampled = next.clocks.length === 1 && next.normKey.startsWith("<ts:3:");
  function cadence(step: bigint) {
    if (!sampled) return step;
    const rounded = (step + SECOND_NS / 2n) / SECOND_NS * SECOND_NS;
    return rounded > 0n && step >= rounded - 2_000_000n && step <= rounded + 2_000_000n ? rounded : step;
  }
  return next.clocks.every((now, i) => {
    const step = now - last.clocks[i]!;
    return step >= 0n && (!before || cadence(step) === cadence(last.clocks[i]! - before.clocks[i]!));
  });
}

interface PollBlock extends PollKey {
  kind: "blank" | "frame";
  lines: string[];
  exactKey: string;
}

function pollBlock(kind: PollBlock["kind"], lines: string[]): PollBlock {
  // Long streams are only compared line by line. Avoid normalizing them twice.
  if (kind === "blank" || lines.length > MAX_POLL_FRAME_LINES) {
    return { kind, lines, exactKey: "", normKey: "", clocks: [] };
  }
  const exactKey = lines.map(l => l.trimEnd()).join("\n");
  return { kind, lines, exactKey, ...pollKey(lines) };
}

function parsePollBlocks(lines: string[]): PollBlock[] {
  const blocks: PollBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    if (!lines[i]!.trim()) {
      const blanks: string[] = [];
      while (i < lines.length && !lines[i]!.trim()) blanks.push(lines[i++]!);
      blocks.push(pollBlock("blank", blanks));
      continue;
    }
    const frame: string[] = [];
    if (REFRESH_BANNER_RE.test(lines[i]!.trim())) {
      frame.push(lines[i++]!);
      // Attach optional separating blank line(s) + immediately following status table to the banner frame.
      let look = i;
      while (look < lines.length && !lines[look]!.trim()) look++;
      if (look - i <= 2 && look < lines.length && !REFRESH_BANNER_RE.test(lines[look]!.trim())) {
        const tableStart = look;
        while (look < lines.length && lines[look]!.trim() && !REFRESH_BANNER_RE.test(lines[look]!.trim())) look++;
        if (look - tableStart <= MAX_POLL_FRAME_LINES) {
          while (i < look) frame.push(lines[i++]!);
        }
      }
    } else {
      while (i < lines.length && lines[i]!.trim() && !REFRESH_BANNER_RE.test(lines[i]!.trim())) {
        frame.push(lines[i++]!);
      }
    }
    blocks.push(pollBlock("frame", frame));
  }
  return blocks;
}

function appendAll(target: string[], items: readonly string[]): void {
  for (let i = 0; i < items.length; i++) target.push(items[i]!);
}

function foldPollingLines(lines: string[]): { lines: string[]; foldedCount: number } | null {
  const blocks = parsePollBlocks(lines);
  const out: string[] = [];
  let foldedCount = 0;

  let i = 0;
  while (i < blocks.length) {
    const b = blocks[i]!;
    if (b.kind === "blank") {
      appendAll(out, b.lines);
      i++;
      continue;
    }

    // Collect a run of consecutive frames (separated only by blank blocks) with matching canonical key.
    const run: PollBlock[] = [b];
    let j = i + 1;
    let lastFrameEnd = i + 1;
    while (j < blocks.length) {
      let nextIdx = j;
      while (nextIdx < blocks.length && blocks[nextIdx]!.kind === "blank") nextIdx++;
      if (nextIdx >= blocks.length) break;
      const cand = blocks[nextIdx]!;
      if (cand.lines.length <= MAX_POLL_FRAME_LINES && cand.lines.length === b.lines.length &&
          continuesPollRun(run.at(-2), run.at(-1)!, cand)) {
        run.push(cand);
        lastFrameEnd = nextIdx + 1;
        j = nextIdx + 1;
      } else {
        break;
      }
    }

    if (run.length >= 3) {
      const allExact = run.every(item => item.exactKey === b.exactKey);
      appendAll(out, b.lines);
      if (allExact) {
        out.push(`[... same status repeated ${run.length - 1} more times ...]`);
        foldedCount += run.length - 1;
      } else {
        const last = run.at(-1)!;
        const skipped = run.length - 2;
        if (skipped > 0) {
          out.push(`[... ${skipped} similar status update${skipped === 1 ? "" : "s"} folded ...]`);
          foldedCount += skipped;
        }
        appendAll(out, last.lines);
      }
      i = lastFrameEnd;
      continue;
    }

    // Also fold runs of >= 4 consecutive identical/timer-only single lines inside a single non-blank block (e.g. while-loop prints).
    if (b.lines.length >= 4) {
      let k = 0;
      while (k < b.lines.length) {
        const startLine = b.lines[k]!;
        let before: PollKey | undefined;
        let last = pollKey(startLine);
        let end = k + 1;
        while (end < b.lines.length) {
          const next = pollKey(b.lines[end]!);
          if (!continuesPollRun(before, last, next)) break;
          before = last;
          last = next;
          end++;
        }
        const count = end - k;
        if (count >= 4) {
          const allExact = b.lines.slice(k, end).every(l => l.trimEnd() === startLine.trimEnd());
          out.push(startLine);
          if (allExact) {
            out.push(`[... repeated ${count - 1} more times ...]`);
            foldedCount += count - 1;
          } else {
            out.push(`[... ${count - 2} similar status updates folded ...]`);
            out.push(b.lines[end - 1]!);
            foldedCount += count - 2;
          }
          k = end;
        } else {
          out.push(startLine);
          k++;
        }
      }
      i++;
      continue;
    }

    appendAll(out, b.lines);
    i++;
  }

  return foldedCount >= 2 ? { lines: out, foldedCount } : null;
}

// ---------- Test-Runner Passing-Entry Folding ----------

const NODE_SPEC_PASS_RE = /^([ \t]*)[✔✓][ \t]+(.+) \(\d+(?:\.\d+)?m?s\)[ \t]*$/;
const RUST_PASS_RE = /^test[ \t]+\S+[ \t]+\.\.\.[ \t]+ok[ \t]*$/;
const NEXTEST_PASS_RE = /^[ \t]*PASS[ \t]+\[[^\]]+\][ \t]+\S+/;
const PYTEST_PASS_RE = /^\S+::\S+[ \t]+PASSED(?:[ \t]+\[[ \t]*\d+%\])?[ \t]*$/;
const TAP_SUBTEST_RE = /^[ \t]*# Subtest:/;
const TAP_OK_RE = /^[ \t]*ok[ \t]+\d+(?:[ \t]+-[ \t]+.*)?$/;
const TAP_SKIP_OR_TODO_RE = /#\s*(?:SKIP|TODO)\b/i;
const TAP_YAML_START_RE = /^([ \t]+)---[ \t]*$/;
const TAP_YAML_SAFE_KEY_RE = /^[ \t]+(?:duration_ms|type):[ \t]*(?:'(?:test|suite)'|"(?:test|suite)"|\d+(?:\.\d+)?)[ \t]*$/;
const TAP_SUITE_RE = /^[ \t]+type:[ \t]*['"]suite['"]/;
const GO_RUN_RE = /^=== RUN[ \t]+(\S+)[ \t]*$/;
const GO_PASS_RE = /^--- PASS:[ \t]+(\S+)[ \t]+\([^)]+\)[ \t]*$/;
const JEST_VITEST_PASS_FILE_RE = /^[ \t]*PASS[ \t]+\S+/;
const JEST_VITEST_TICK_RE = /^[ \t]*[✓✔][ \t]+\S+/;
const JEST_VITEST_SUMMARY_RE = /^(?:Test Suites:|Test Files|Tests[ \t]+(?:\d+|.*passed))/;

interface LineRange {
  start: number;
  end: number; // exclusive
}

interface TestSpan extends LineRange {
  kind: "pass" | "file" | "failure" | "other";
  count: number;
}

const TAP_NOT_OK_RE = /^[ \t]*not ok[ \t]+\d+/;
const RUST_FAILURES_START_RE = /^(?:failures:[ \t]*$|---- \S+ stdout ----[ \t]*$)/;
const RUST_FAILURES_END_RE = /^test result: FAILED\b/;
const PYTEST_FAILURES_RE = /^={3,} (?:FAILURES|ERRORS) ={3,}$/;
const PYTEST_SUMMARY_RE = /^(?:={3,} (?:short test summary info|\d+ (?:failed|passed|error))|\d+ (?:failed|passed|errors?)\b.* in \d+(?:\.\d+)?s\b)/;
const VITEST_FAILURE_RE = /^[ \t]*FAIL[ \t]{2,}\S+.* > /;
const VITEST_SUMMARY_RE = /^[ \t]*(?:Test Files\b|⎯+.*\[\d+\/\d+\]⎯+)/;
const FAILURE_ITEM_RE = /^([ \t]*)[✖×✕●][ \t]/;

// A command can run several reporters in succession. Check each completed
// report against its own totals, ignoring child output in a different syntax.
function checkNodeReport(
  lines: string[], spans: TestSpan[], start: number, footer: number, tapHeader: number,
  passed: number, failed: number,
) {
  const openings = new Map<number, string>();
  const parents: TestSpan[] = [];
  const spec = lines[footer]!.startsWith("ℹ");
  let count = 0;
  for (let i = start; i < spans.length; i++) {
    const span = spans[i]!;
    const line = lines[span.start]!;
    if (span.kind === "other" && spec) {
      const title = /^([ \t]*)▶ (.+)$/.exec(line);
      if (title) openings.set(title[1]!.length, title[2]!);
    }
    if (span.kind !== "pass" && span.kind !== "file") continue;
    const tick = spec && NODE_SPEC_PASS_RE.exec(line);
    // A failing test can print a different reporter's records to stderr.
    // With isolation disabled they can arrive before the TAP header itself.
    const foreign = spec ? !tick : tapHeader >= start &&
      (i < tapHeader || (!TAP_SUBTEST_RE.test(line) && !TAP_OK_RE.test(line)));
    if (foreign) {
      span.kind = failed ? "failure" : "other";
      continue;
    }
    if (tick && openings.get(tick[1]!.length) === tick[2]) {
      parents.push(span);
      openings.delete(tick[1]!.length);
    }
    count += span.count;
  }
  // Both describe() and test() with subtests print a closing tick. Only
  // discount matched parents when the runner confirms they were suites.
  const suites = Number(/^ℹ suites (\d+)$/.exec(lines[footer - 1] ?? "")?.[1] ?? 0);
  if (count > passed && count - parents.length === passed && parents.length <= suites) {
    for (const span of parents) span.kind = "other";
    count = passed;
  }
  if (count > passed) {
    // Ambiguous same-syntax stdout. Keep this report verbatim.
    for (let i = start; i < spans.length; i++) {
      const span = spans[i]!;
      if (span.kind === "pass" || span.kind === "file") span.kind = "other";
    }
  }
}

function parseTestSpans(lines: string[]) {
  let hasJestSummary = false, pytestEnd = -1;
  let tapVersion = false, tapSuites = false, tapFailed = false;
  for (const [i, line] of lines.entries()) {
    if (JEST_VITEST_SUMMARY_RE.test(line.trim())) hasJestSummary = true;
    if (PYTEST_SUMMARY_RE.test(line)) pytestEnd = i;
    if (/^TAP version \d+$/.test(line)) tapVersion = true;
    if (/^# suites \d+$/.test(line)) tapSuites = true;
    if (/^# fail [1-9]\d*$/.test(line)) tapFailed = true;
  }
  const spans: TestSpan[] = [];
  let reportStart = 0, tapHeader = -1;

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;

    // Captured stdout can include a failed child report too. Only the final
    // result before the next libtest run closes the outer failure section.
    if (RUST_FAILURES_START_RE.test(line)) {
      let end = lines.length;
      for (let j = i + 1; j < lines.length; j++) {
        if (RUST_FAILURES_END_RE.test(lines[j]!)) end = j;
        if (end < j && /^running \d+ tests?$/.test(lines[j]!)) break;
      }
      spans.push({ kind: "failure", start: i, end, count: 0 });
      i = end;
      continue;
    }
    const sectionEnd = i < pytestEnd && PYTEST_FAILURES_RE.test(line) ? PYTEST_SUMMARY_RE :
      VITEST_FAILURE_RE.test(line) ? VITEST_SUMMARY_RE : undefined;
    if (sectionEnd) {
      let end = i + 1;
      while (end < lines.length && !sectionEnd.test(lines[end]!)) end++;
      spans.push({ kind: "failure", start: i, end, count: 0 });
      i = end;
      continue;
    }

    // Skip TAP `not ok` diagnostic YAML blocks verbatim (`not ok ...` followed by indented `---` ... `...`)
    // without letting a stray indented `---` in ordinary logs swallow the rest of the file.
    if (TAP_NOT_OK_RE.test(line)) {
      let end = i + 1;
      if (end < lines.length) {
        const yamlStart = TAP_YAML_START_RE.exec(lines[end]!);
        if (yamlStart) {
          const indent = yamlStart[1]!;
          const endRe = new RegExp(`^${indent}\\.\\.\\.[ \\t]*$`);
          let y = end + 1;
          while (y < lines.length && !endRe.test(lines[y]!)) y++;
          end = y < lines.length ? y + 1 : lines.length;
        }
      }
      spans.push({ kind: "failure", start: i, end, count: 0 });
      i = end;
      continue;
    }

    // Reporters indent the body of a failed test. It can quote any other
    // reporter, including this one. Resume at the next sibling, even in a suite.
    const failure = FAILURE_ITEM_RE.exec(line);
    if (failure) {
      const indent = failure[1]!.length;
      let end = i + 1;
      while (end < lines.length) {
        const col = lines[end]!.search(/\S/);
        if (col >= 0 && col <= indent) break;
        end++;
      }
      spans.push({ kind: "failure", start: i, end, count: 0 });
      i = end;
      continue;
    }

    const passed = /^([ℹ#]) pass (\d+)$/.exec(line);
    const failed = passed && /^([ℹ#]) fail (\d+)$/.exec(lines[i + 1] ?? "");
    if (passed && failed && passed[1] === failed[1]) {
      checkNodeReport(lines, spans, reportStart, i, tapHeader, Number(passed[2]), Number(failed[2]));
      reportStart = spans.length;
    }
    if (/^TAP version \d+$/.test(line)) tapHeader = spans.length;
    if (NODE_SPEC_PASS_RE.test(line)) {
      spans.push({ kind: "pass", start: i, end: i + 1, count: 1 });
      i++;
      continue;
    }

    // A Jest file heading can fold with its cases but is not itself a test.
    const file = hasJestSummary && JEST_VITEST_PASS_FILE_RE.test(line) && !NEXTEST_PASS_RE.test(line);
    if (file || RUST_PASS_RE.test(line) || NEXTEST_PASS_RE.test(line) || PYTEST_PASS_RE.test(line)
      || (hasJestSummary && JEST_VITEST_TICK_RE.test(line))) {
      const heading = file && JEST_VITEST_TICK_RE.test(lines[i + 1] ?? "");
      spans.push({ kind: file && !heading ? "file" : "pass", start: i, end: i + 1, count: heading ? 0 : 1 });
      i++;
      continue;
    }

    // Go prints indented test logs between RUN and the result. Only an
    // immediate PASS is foldable. Protect logged rows even if they look like TAP.
    const goRun = GO_RUN_RE.exec(line);
    if (goRun && i + 1 < lines.length) {
      let end = i + 1;
      while (end < lines.length && /^[ \t]/.test(lines[end]!)) end++;
      const goPass = GO_PASS_RE.exec(lines[end] ?? "");
      if (goPass && goPass[1] === goRun[1]) {
        const pass = end === i + 1;
        spans.push({ kind: pass ? "pass" : "other", start: i, end: end + 1, count: Number(pass) });
        i = end + 1;
        continue;
      }
      if (lines[end]?.startsWith(`--- FAIL: ${goRun[1]} (`)) {
        spans.push({ kind: "failure", start: i, end: end + 1, count: 0 });
        i = end + 1;
        continue;
      }
    }

    // TAP passing block: optional `# Subtest:` + `ok N - ...` (no SKIP/TODO) + optional safe YAML block.
    const hasSubtestHeader = TAP_SUBTEST_RE.test(line);
    const okIdx = hasSubtestHeader ? i + 1 : i;
    if (okIdx < lines.length && TAP_OK_RE.test(lines[okIdx]!) && !TAP_SKIP_OR_TODO_RE.test(lines[okIdx]!)) {
      let next = okIdx + 1;
      let safeYaml = true;
      let suite = false;
      if (next < lines.length) {
        const yamlStart = TAP_YAML_START_RE.exec(lines[next]!);
        if (yamlStart) {
          const indent = yamlStart[1]!;
          const endRe = new RegExp(`^${indent}\\.\\.\\.[ \\t]*$`);
          let y = next + 1;
          while (y < lines.length && !endRe.test(lines[y]!)) {
            if (!TAP_YAML_SAFE_KEY_RE.test(lines[y]!)) {
              safeYaml = false;
              break;
            }
            if (TAP_SUITE_RE.test(lines[y]!)) suite = true;
            y++;
          }
          if (safeYaml && y < lines.length && endRe.test(lines[y]!)) {
            next = y + 1;
          } else {
            safeYaml = false;
          }
        }
      }
      if (safeYaml) {
        // Node attaches metadata to its own results. When stdout and stderr
        // share a terminal, a bare "ok" can arrive anywhere, even after the
        // totals. Never fold it into a Node run solely because of its position.
        if (tapVersion && tapSuites && next === okIdx + 1) {
          spans.push({ kind: tapFailed ? "failure" : "other", start: i, end: next, count: 0 });
          i = next;
          continue;
        }
        const count = suite ? 0 : 1;
        spans.push({ kind: "pass", start: i, end: next, count });
        i = next;
        continue;
      }
    }

    spans.push({ kind: "other", start: i, end: i + 1, count: 0 });
    i++;
  }

  return spans;
}

function foldTestLines(lines: string[]) {
  const spans = parseTestSpans(lines);

  const out: string[] = [];
  const failures: LineRange[] = [];
  let foldedPasses = 0, foldedFiles = 0;

  let i = 0;
  while (i < spans.length) {
    const s = spans[i]!;
    if (s.kind !== "pass" && s.kind !== "file") {
      const start = out.length;
      for (let r = s.start; r < s.end; r++) out.push(lines[r]!);
      if (s.kind === "failure") failures.push({ start, end: out.length });
      i++;
      continue;
    }
    let j = i;
    let count = 0;
    while (j < spans.length && spans[j]!.kind === s.kind) {
      count += spans[j]!.count;
      j++;
    }
    if (count >= MIN_PASS_RUN) {
      out.push(`[... ${count} passing ${s.kind === "file" ? "test files" : "tests"} folded ...]`);
      if (s.kind === "file") foldedFiles += count;
      else foldedPasses += count;
    } else {
      for (let k = i; k < j; k++) {
        for (let r = spans[k]!.start; r < spans[k]!.end; r++) out.push(lines[r]!);
      }
    }
    i = j;
  }

  if (foldedPasses + foldedFiles < MIN_TOTAL_PASS_ENTRIES) return null;
  const counts = [];
  if (foldedPasses) counts.push(`${foldedPasses} passing tests`);
  if (foldedFiles) counts.push(`${foldedFiles} passing test files`);
  return { lines: out, counts: counts.join(" and "), failures };
}

// ---------- Diagnostic-First UTF-8 Byte Budget ----------

const DIAGNOSTIC_LINE_RE = /(?:^[ \t]*(?:✖|×|✕|not ok\b|FAIL\b|FAILED\b|--- FAIL:|=== FAILURES ===|failing tests:|failures:|---- \S+ stdout ----$|thread '[^']*' (?:\(\d+\) )?panicked at\b|error(?:\[E\d+\]|\s+TS\d+)?:|panicked at|Traceback \(most recent call last\)|AssertionError|ERR_ASSERTION)|[ \t]+\.\.\.[ \t]+FAILED[ \t]*$|\bAssertionError\b|\bERR_ASSERTION\b|\bFAILURES\b)/;
const RUST_PANIC_HEADER_RE = /^(?:---- \S+ stdout ----$|thread '[^']*' (?:\(\d+\) )?panicked at\b)/;
const SUMMARY_LINE_RE = /^(?:ℹ |# (?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b|test result:|Test Suites:|Test Files|Tests[ \t]+|={3,} short test summary|Ran \d+ tests?|\d+ passed\b|\d+ failed\b|ok[ \t]+\S+[ \t]+\d|FAIL[ \t]+\S+[ \t]+\d)/;
const RESULT_COUNT_RE = /^(?:[ℹ#] (?:pass|fail) \d+$|test result:|Test Suites:|Test Files\b|Tests[ \t]+|\d+ (?:failed|passed|errors?)\b)/;
const CAUSE_RE = /^(?:\s*\[?(?:\w*Error\b|error:|message:|actual:|expected:)|[E>]\s+)/;
// Rust and JS source gutters, and pytest's section headers, source and error lines.
const DIAGNOSTIC_DETAIL_RE = /^(?:[ \t]|(?:>[ \t]+)?\d+[ \t]+\||[>E][ \t]{2,}|_{3,} .+ _{3,}$)/;

function isDiagnosticLine(line: string): boolean {
  return DIAGNOSTIC_LINE_RE.test(line);
}

function fitDiagnosticBudget(
  lines: string[], maxBytes: number, failures: readonly LineRange[],
): { text: string; truncated: boolean; diagnosticsTruncated: boolean } {
  const full = lines.join("\n");
  if (Buffer.byteLength(full, "utf8") <= maxBytes) return { text: full, truncated: false, diagnosticsTruncated: false };
  if (maxBytes <= 0) return { text: "", truncated: true, diagnosticsTruncated: lines.some(isDiagnosticLine) };

  const keep = new Uint8Array(lines.length); // 1=summary/status, 2=totals, 3=diagnostic
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (RESULT_COUNT_RE.test(line)) keep[i] = 2;
    else if (SUMMARY_LINE_RE.test(line.trim()) || GH_CHECKS_ROW_RE.test(line)) keep[i] = 1;
  }
  for (let i = 0; i < lines.length; i++) {
    if (!isDiagnosticLine(lines[i]!)) continue;
    const isRustPanic = RUST_PANIC_HEADER_RE.test(lines[i]!.trim());
    keep[i] = 3;
    // Include contiguous indented detail / stack trace / YAML failure block / unindented Rust panic body.
    let j = i + 1;
    let rustPanicBody = isRustPanic;
    while (j < lines.length) {
      const next = lines[j]!;
      const trimmed = next.trim();
      if (!trimmed) {
        if (j + 1 < lines.length && (DIAGNOSTIC_DETAIL_RE.test(lines[j + 1]!) || (rustPanicBody && !SUMMARY_LINE_RE.test(lines[j + 1]!.trim()) && !/^failures:$/.test(lines[j + 1]!.trim())))) {
          keep[j++] = 3;
          continue;
        }
        break;
      }
      if (SUMMARY_LINE_RE.test(trimmed)) break;
      if (RUST_PANIC_HEADER_RE.test(trimmed)) {
        rustPanicBody = true;
        keep[j++] = 3;
        continue;
      }
      if (DIAGNOSTIC_DETAIL_RE.test(next) || isDiagnosticLine(next) || rustPanicBody) {
        keep[j++] = 3;
        continue;
      }
      break;
    }
    i = j - 1;
  }
  // A quoted summary (e.g. "# tests 3") can fool the line heuristics. The
  // reporter's own failure boundaries take precedence, in folded coordinates.
  for (const { start, end } of failures) keep.fill(3, start, end);

  const lineBytes = lines.map(l => Buffer.byteLength(l, "utf8") + 1);
  const selected = new Uint8Array(lines.length);
  const overrides = new Map<number, string>();
  let diagnosticsTruncated = false;
  // Charge every selected line for its newline, then refund the final one.
  // Each gap starts with a compact "..." marker. Selecting a line can split a
  // gap (+4), shrink it (0), or close it (-4). No later head/tail cut should
  // destroy a diagnostic that was already selected.
  const gap = "...";
  const gapBytes = gap.length + 1;
  if (maxBytes < gap.length) {
    return { text: gap.slice(0, maxBytes), truncated: true, diagnosticsTruncated: keep.includes(3) };
  }
  const initial = maxBytes + 1 - gapBytes;
  let remaining = initial;
  function cost(i: number): number {
    const left = i > 0 && !selected[i - 1];
    const right = i + 1 < lines.length && !selected[i + 1];
    return lineBytes[i]! + (Number(left) + Number(right) - 1) * gapBytes;
  }
  function select(i: number, cap = remaining): boolean {
    const bytes = cost(i);
    if (bytes > cap || bytes > remaining) return false;
    selected[i] = 1;
    remaining -= bytes;
    return true;
  }

  // Price the whole layout before cutting a single row. Closing a gap (even
  // with a trailing empty line) can make an otherwise oversized block fit.
  for (let i = 0; i < lines.length; i++) {
    if (keep[i]! >= 2) {
      remaining -= cost(i);
      selected[i] = 1;
    }
  }
  // A one- or two-byte row can be cheaper than "...". Account for the
  // smallest representation of each gap before deciding a cut is needed.
  for (let i = 0; remaining < 0 && i < lines.length;) {
    if (selected[i]) {
      i++;
      continue;
    }
    const start = i;
    let bytes = 0;
    while (i < lines.length && !selected[i]) bytes += lineBytes[i++]!;
    if (bytes < gapBytes) {
      selected.fill(1, start, i);
      remaining += gapBytes - bytes;
    }
  }
  if (remaining < 0) {
    selected.fill(0);
    remaining = initial;
    const primary: number[] = [], details: number[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (keep[i] === 2) select(i);
      if (keep[i] !== 3) continue;
      const line = lines[i]!;
      const important = isDiagnosticLine(line) || FAILURE_ITEM_RE.test(line) || CAUSE_RE.test(line)
        || (i > 0 && /^\s*error: [|>]/.test(lines[i - 1]!));
      (important ? primary : details).push(i);
    }
    // Serve short errors before long diffs, then share the space for UTF-8
    // previews among the oversized rows. Emit everything in original order.
    for (const group of [primary, details]) {
      group.sort((a, b) => lineBytes[a]! - lineBytes[b]!);
      const pending = group.filter(i => !select(i));
      const suffix = " ... [diagnostic line truncated; see full log]";
      for (const [index, i] of pending.entries()) {
        if (select(i)) continue;
        const share = Math.floor(remaining / (pending.length - index));
        const take = share - (cost(i) - lineBytes[i]!) - suffix.length - 1;
        if (take <= 0) continue;
        const sliced = sliceUtf8Head(lines[i]!, take) + suffix;
        overrides.set(i, sliced);
        lineBytes[i] = Buffer.byteLength(sliced) + 1;
        select(i);
        diagnosticsTruncated = true;
      }
    }
  }
  for (let i = 0; i < lines.length; i++) if (keep[i] === 1) select(i);
  const tailReserve = Math.ceil(remaining / 2);
  for (let i = 0; i < lines.length; i++) {
    if (!selected[i] && !select(i, remaining - tailReserve)) break;
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!selected[i] && !select(i)) break;
  }

  // Expand the omission markers only when there is room.
  const parts: string[] = [];
  let i = 0;
  while (i < lines.length) {
    if (selected[i]) {
      parts.push(overrides.get(i) ?? lines[i]!);
      i++;
      continue;
    }
    let j = i;
    let skippedDiag = false;
    while (j < lines.length && !selected[j]) {
      if (keep[j] === 3) skippedDiag = true;
      j++;
    }
    if (skippedDiag) diagnosticsTruncated = true;
    const marker = skippedDiag
      ? `... [${j - i} lines omitted, including truncated failure diagnostics; see full log] ...`
      : `... [${j - i} lines omitted; see full log] ...`;
    if (marker.length - gap.length <= remaining) {
      parts.push(marker);
      remaining -= marker.length - gap.length;
    } else {
      parts.push(gap);
    }
    i = j;
  }

  const assembled = parts.join("\n");
  return { text: assembled, truncated: true, diagnosticsTruncated };
}

export function foldTerminalOutput(
  text: string,
  intent: CommandIntent,
  maxBytes: number,
  originalBytes = Buffer.byteLength(text, "utf8"),
): FoldedDisplay | null {
  if (maxBytes <= 0 || !text) return null;
  const lines = splitLines(text);
  if (lines.length < 6) return null;

  const sourceBytes = Buffer.byteLength(text, "utf8");
  let foldedLines: string[] | null = null;
  let summaryPrefix = "";
  let minSaved = 0;
  let failures: LineRange[] = [];

  if (intent === "poll") {
    const res = foldPollingLines(lines);
    if (!res) return null;
    foldedLines = res.lines;
    summaryPrefix = `Folded ${res.foldedCount} repeated status update${res.foldedCount === 1 ? "" : "s"}`;
    minSaved = MIN_SAVED_BYTES_POLL;
  } else {
    const res = foldTestLines(lines);
    if (!res) return null;
    foldedLines = res.lines;
    failures = res.failures;
    summaryPrefix = `Folded ${res.counts}`;
    minSaved = MIN_SAVED_BYTES_TEST;
  }

  const foldedRawBytes = Buffer.byteLength(foldedLines.join("\n"), "utf8");
  if (sourceBytes - foldedRawBytes < minSaved) return null;

  const fitted = fitDiagnosticBudget(foldedLines, maxBytes, failures);
  const shownBytes = Buffer.byteLength(fitted.text, "utf8");
  if (intent === "test" && (failures.length || foldedLines.some(isDiagnosticLine))) {
    summaryPrefix += fitted.diagnosticsTruncated
      ? "; some failure diagnostics truncated"
      : "; preserved failure diagnostics";
  }
  return {
    text: fitted.text,
    truncated: fitted.truncated,
    summary: `${summaryPrefix} (${formatTokens(originalBytes)} -> ${formatTokens(shownBytes)} tokens)`,
  };
}
