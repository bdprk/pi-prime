import type { DuOptions, ShellGrepOptions, TreeQueryOptions } from "./fs-types.ts";
import { numberArg, paths, type Platform, supported, wildcard, word } from "./shell-lexer.ts";
import { target, type RgType, type Source, type Target } from "./shell-plan.ts";
import { and, basicRegex, combine, escaped, findExpression, fnmatchGlob, glob } from "./shell-predicates.ts";

export function parseFind(
  a: string[],
  p: Platform,
  cwd: string,
): { source: Source; targets: Target[] } {
  let i = 0;
  const targets: Target[] = [];
  while (i < a.length && !/^[-!(]|^\\\(|^['"][-!(]/.test(a[i]!)) {
    const s = word(a[i++]!, p, true);
    supported(!wildcard(s));
    targets.push(target(s, cwd, p));
  }
  const e = findExpression(a.slice(i), p);
  if (!targets.length) targets.push(target(".", cwd, p));
  // Directory exclusions run on children only. A matching start point must prune the entire walk.
  if (e.prune.length && !e.min) {
    for (const t of targets) {
      const base = paths(p).basename(t.display);
      supported(!e.prune.some(g => g.case_sensitive ? g.pattern === base : g.pattern.toLowerCase() === base.toLowerCase()));
    }
  }
  const opts: TreeQueryOptions = {
    sort_by: "traversal",
    min_depth: e.min ?? 0,
    max_depth: e.max,
    predicate: e.predicate,
    exclude_dir_globs: e.prune,
  };
  const source: Source = { op: "tree", style: "find", options: opts, listing: e.listing };
  return { source, targets };
}

export function parseDu(
  a: string[],
  p: Platform,
  cwd: string,
): { source: Source; targets: Target[] } {
  const opts: DuOptions = { include_files: false, shell_order: true, max_depth: 2147483647, limit: 100001 };
  let unit: number | "human" = p === "darwin" ? 512 : 1024;
  let total = false;
  let summary = false;
  const targets: Target[] = [];
  let positional = false;
  let depth = false;
  for (let i = 0; i < a.length; i++) {
    const v = word(a[i]!, p, true);
    if (!positional && v === "--") {
      positional = true;
    } else if (!positional && v.startsWith("--exclude=")) {
      supported(p !== "darwin");
      (opts.exclude_globs ??= []).push(v.slice(10));
    } else if (!positional && v === "--exclude") {
      supported(p !== "darwin");
      (opts.exclude_globs ??= []).push(word(a[++i]!, p));
    } else if (
      !positional &&
      (v.startsWith("--max-depth=") || v === "--max-depth" || v === "-d" || /^-d\d+$/.test(v))
    ) {
      if (v.startsWith("--max-depth")) supported(p !== "darwin");
      depth = true;
      opts.max_depth = numberArg(
        v === "-d" || v === "--max-depth" ? word(a[++i]!, p) : v.replace(/^(--max-depth=|-d)/, ""),
      );
    } else if (
      !positional &&
      (v === "-B1" || v === "-B" || v.startsWith("--block-size=") || v === "--block-size")
    ) {
      supported(p !== "darwin");
      let bs: string;
      if (v === "-B1") {
        bs = "1";
      } else if (v === "-B" || v === "--block-size") {
        i++;
        bs = word(a[i]!, p);
      } else {
        bs = v.slice(13);
      }
      supported(numberArg(bs) === 1);
      unit = 1;
    } else if (!positional && v.startsWith("-")) {
      const long: Record<string, string> = {
        "--summarize": "s",
        "--human-readable": "h",
        "--bytes": "b",
        "--all": "a",
        "--total": "c",
        "--apparent-size": "B",
      };
      if (long[v] !== undefined) supported(p !== "darwin");
      const flags = long[v] ?? v.slice(1);
      supported(long[v] !== undefined || /^[shkmbac]+$/.test(flags));
      for (const f of flags) {
        switch (f) {
          case "s":
            summary = true;
            break;
          case "h":
            unit = "human";
            break;
          case "k":
            unit = 1024;
            break;
          case "m":
            unit = 1024 ** 2;
            break;
          case "b":
            supported(p !== "darwin");
            unit = 1;
            opts.apparent_size = true;
            break;
          case "B":
            supported(p !== "darwin");
            opts.apparent_size = true;
            break;
          case "a":
            opts.include_files = true;
            break;
          case "c":
            total = true;
            break;
        }
      }
    } else {
      targets.push(target(v, cwd, p, !/^['"]/.test(a[i]!)));
    }
  }
  supported(!summary || (!opts.include_files && (!depth || opts.max_depth === 0)));
  if (summary) opts.max_depth = 0;
  if (opts.apparent_size) opts.files_only_size = true;
  const source: Source = { op: "du", style: "du", options: opts, unit, total, summary };
  return { source, targets: targets.length ? targets : [target(".", cwd, p)] };
}

function externalIgnore(o: TreeQueryOptions | ShellGrepOptions, flag: string): void {
  if ("include_hidden" in o) {
    if (flag !== "--no-ignore") o.include_hidden = true;
  } else if (flag !== "--no-ignore") {
    (o as TreeQueryOptions).skip_dotfiles = false;
    (o as TreeQueryOptions).skip_win_hidden = false;
  }
  if (flag !== "--hidden") o.respect_gitignore = false;
}

export function parseGrep(
  cmd: string,
  a: string[],
  p: Platform,
  cwd: string,
): { source: Source; targets: Target[]; binary?: string; rgTypes?: RgType[] } {
  const rg = cmd === "rg";
  const files = rg && a.includes("--files");
  const q: TreeQueryOptions = {
    respect_gitignore: true,
    require_git: true,
    skip_dotfiles: true,
    skip_win_hidden: true,
    entry_kind: "files",
  };
  const o: ShellGrepOptions = {
    include_hidden: !rg,
    respect_gitignore: rg,
    require_git: rg,
    literal: cmd === "fgrep",
    require_utf8: true,
    binary_fallback: !rg,
    decode_bom: rg,
    // POSIX grep and rg both treat CR as data, even before LF.
    lf_only: rg || p !== "win32",
  };
  let recurse = rg;
  let pattern: string | undefined;
  let numbers = false;
  // We only accelerate recursive grep. macOS grep prefixes even a single
  // explicit file in this mode, unless the user requests -h.
  let filename = !rg && p === "darwin" ? true : undefined;
  let context: number | undefined;
  let positional = false;
  let basic = cmd === "grep";
  let unrestricted = 0;
  let sortPath = false;
  const types: RgType[] = [];
  const addType = (name: string, negate: boolean) => {
    // "all" expands to the complete catalog. Let the CLI handle it and custom definitions.
    supported(/^[a-zA-Z0-9]+$/.test(name) && name !== "all");
    types.push({ name, negate });
  };
  const addRgGlob = (pat: string, cs: boolean) => {
    const options = files ? q : o;
    (options.rg_globs ??= []).push({ pattern: pat, case_sensitive: cs });
  };
  const targets: Target[] = [];
  for (let i = 0; i < a.length; i++) {
    const v = word(a[i]!, p, files || pattern !== undefined);
    const next = () => word(a[++i]!, p);
    if (!positional && v === "--") {
      positional = true;
      continue;
    }
    if (!positional && v.startsWith("-")) {
      if (rg && v === "--files") continue;
      if (v === "--recursive" && !rg) {
        recurse = true;
        continue;
      }
      if (/^--color=(never|auto)$/.test(v) || (rg && v === "--no-heading")) continue;
      if (rg && v === "--color") {
        supported(/^(never|auto)$/.test(next()));
        continue;
      }
      if (rg && ["--no-ignore", "--hidden"].includes(v)) {
        externalIgnore(files ? q : o, v);
        continue;
      }
      if (rg && v === "--no-ignore-vcs") {
        (files ? q : o).respect_gitignore = false;
        continue;
      }
      if (rg && /^--max-depth(=|$)/.test(v)) {
        (files ? q : o).max_depth = numberArg(v.includes("=") ? v.slice(12) : next());
        continue;
      }
      if (rg && /^--glob(=|$)/.test(v)) {
        addRgGlob(v.includes("=") ? v.slice(7) : next(), true);
        continue;
      }
      if (rg && /^--iglob(=|$)/.test(v)) {
        addRgGlob(v.includes("=") ? v.slice(8) : next(), false);
        continue;
      }
      if (rg && /^--type(-not)?(=|$)/.test(v)) {
        addType(v.includes("=") ? v.slice(v.indexOf("=") + 1) : next(), v.startsWith("--type-not"));
        continue;
      }
      if (rg && files && (v === "--sort" || v.startsWith("--sort="))) {
        const sortKey = v.includes("=") ? v.slice(7) : next();
        supported(sortKey === "path");
        sortPath = true;
        continue;
      }
      const filter = /^--(include|exclude|exclude-dir)(?:=(.*))?$/.exec(v);
      if (!rg && filter) {
        const key = (
          { include: "include_globs", exclude: "exclude_globs", "exclude-dir": "exclude_dirs" } as const
        )[filter[1] as "include"];
        (o[key] ??= []).push(fnmatchGlob(filter[2] ?? next()));
        continue;
      }
      const flags = v.slice(1);
      supported(flags.length && !v.startsWith("--"));
      for (let j = 0; j < flags.length; j++) {
        const f = flags[j]!;
        supported((rg ? (files ? "ugtT" : "iSsFwxvnNlcmeABCgutT") : "rRnHhlLcivwxFEIsmABCe").includes(f));
        const value = () => {
          const rest = flags.slice(j + 1);
          j = flags.length;
          return rest || next();
        };
        switch (f) {
          case "r":
          case "R":
            recurse = true;
            if (f === "R") o.reject_links = true;
            break;
          case "n":
            numbers = true;
            break;
          case "N":
            numbers = false;
            break;
          case "H":
            filename = true;
            break;
          case "h":
            filename = false;
            break;
          case "i":
            o.ignore_case = true;
            o.smart_case = false;
            break;
          case "s":
            if (rg) {
              o.ignore_case = false;
              o.smart_case = false;
            } else {
              o.ignore_errors = true;
            }
            break;
          case "S":
            o.ignore_case = false;
            o.smart_case = true;
            break;
          case "w":
            o.word_regexp = true;
            if (rg) o.line_regexp = false;
            break;
          case "x":
            o.line_regexp = true;
            if (rg) o.word_regexp = false;
            break;
          case "v":
            o.invert_match = true;
            break;
          case "F":
            o.literal = true;
            break;
          case "E":
            basic = false;
            break;
          case "I":
            o.binary_fallback = false;
            break;
          case "l":
            supported(rg || p === "linux" || o.mode !== "count");
            o.mode = "files_with_matches";
            break;
          case "L":
            supported(p === "linux" || o.mode !== "count");
            o.mode = "files_without_match";
            break;
          case "c":
            // GNU grep gives listing precedence. Defer conflicting flags
            // to the local implementation elsewhere. rg uses the last mode.
            supported(rg || p === "linux" || !o.mode || o.mode === "count");
            if (rg || !o.mode) o.mode = "count";
            break;
          case "e":
            supported(pattern === undefined);
            pattern = value();
            break;
          case "m":
            o.max_per_file = numberArg(value());
            break;
          case "A":
            o.after_context = numberArg(value());
            break;
          case "B":
            o.before_context = numberArg(value());
            break;
          case "C":
            context = numberArg(value());
            if (!rg) o.before_context = o.after_context = context;
            break;
          case "g":
            addRgGlob(value(), true);
            break;
          case "t":
          case "T":
            addType(value(), f === "T");
            break;
          case "u":
            unrestricted++;
            externalIgnore(files ? q : o, "--no-ignore");
            if (unrestricted >= 2) externalIgnore(files ? q : o, "--hidden");
            supported(files || unrestricted <= 2);
            break;
        }
      }
    } else if (!files && pattern === undefined) {
      pattern = v;
    } else {
      targets.push(target(v, cwd, p));
    }
  }
  supported(recurse && (files || pattern !== undefined));
  // rg registers --iglob after --glob, preserving order within each group.
  (files ? q : o).rg_globs?.sort((a, b) => Number(b.case_sensitive) - Number(a.case_sensitive));
  // An extended-mode comment can swallow rg's enclosing regex group and
  // produce a syntax error even though the standalone pattern would compile.
  if (rg && !o.literal && pattern?.includes("#")) supported(!/\(\?[imsRUu-]*x/.test(pattern));
  // In rg, -A and -B override their side of -C regardless of argument order.
  if (rg && context !== undefined) {
    o.before_context ??= context;
    o.after_context ??= context;
  }
  if (basic && !o.literal && pattern !== undefined) pattern = basicRegex(pattern);
  const source: Source = files
    ? { op: "tree", style: "rg-files", options: q, ...(sortPath ? { sortPath: true } : {}) }
    : { op: "grep", style: rg ? "rg" : "grep", options: o, pattern: pattern!, numbers, filename };
  return {
    source,
    targets: targets.length ? targets : [{ ...target(".", cwd, p), implicit: true }],
    binary: rg ? "rg" : undefined,
    ...(types.length ? { rgTypes: types } : {}),
  };
}

const FD_SIZE_MULT: Record<string, number> = {
  b: 1,
  k: 1_000,
  m: 1_000_000,
  g: 1_000_000_000,
  t: 1_000_000_000_000,
  ki: 1024,
  mi: 1024 ** 2,
  gi: 1024 ** 3,
  ti: 1024 ** 4,
};

const FD_DURATION_MULT: Record<string, number> = {
  s: 1_000,
  sec: 1_000,
  second: 1_000,
  seconds: 1_000,
  m: 60_000,
  min: 60_000,
  minute: 60_000,
  minutes: 60_000,
  h: 3_600_000,
  hour: 3_600_000,
  hours: 3_600_000,
  d: 86_400_000,
  day: 86_400_000,
  days: 86_400_000,
  w: 604_800_000,
  week: 604_800_000,
  weeks: 604_800_000,
};

function parseFdTime(raw: string, now: number): number {
  const unix = /^@(-?\d+)$/.exec(raw);
  if (unix) {
    const ms = Number(unix[1]) * 1000;
    supported(Number.isSafeInteger(ms));
    return ms;
  }
  const dur = /^(\d+)(s|sec|second|seconds|m|min|minute|minutes|h|hour|hours|d|day|days|w|week|weeks)$/.exec(
    raw,
  );
  if (dur) {
    const delta = Number(dur[1]) * FD_DURATION_MULT[dur[2]!];
    supported(Number.isSafeInteger(delta));
    return now - delta;
  }
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}):(\d{2}))?$/.exec(raw);
  if (iso) {
    const y = Number(iso[1]);
    const mo = Number(iso[2]);
    const day = Number(iso[3]);
    const hh = iso[4] ? Number(iso[4]) : 0;
    const mm = iso[5] ? Number(iso[5]) : 0;
    const ss = iso[6] ? Number(iso[6]) : 0;
    supported(mo >= 1 && mo <= 12 && day >= 1 && day <= 31 && hh <= 23 && mm <= 59 && ss <= 59);
    const d = new Date(0);
    d.setFullYear(y, mo - 1, day);
    d.setHours(hh, mm, ss, 0);
    supported(d.getFullYear() === y && d.getMonth() === mo - 1 && d.getDate() === day);
    return d.getTime();
  }
  supported(false);
}

export function parseFd(
  cmd: string,
  args: string[],
  p: Platform,
  cwd: string,
  now = Date.now(),
): { source: Source; targets: Target[]; binary: string } {
  const opts: TreeQueryOptions = {
    respect_gitignore: true,
    require_git: true,
    skip_dotfiles: true,
    skip_win_hidden: true,
  };
  const rawTerms: string[] = [];
  const excludes: string[] = [];
  const searchPaths: string[] = [];
  const kinds = new Set<string>();
  let cs: boolean | undefined;
  let globMode = false;
  let fixed = false;
  let absolute = false;
  let full = false;
  let emptyOnly = false;
  let hasSize = false;
  let impossible = false;
  let positional = false;
  let minDepth: number | undefined;
  let maxDepth: number | undefined;
  let exactDepth: number | undefined;
  let maxResults: number | undefined;
  let strictAfterMs: number | undefined;
  let stripCwd: "always" | "auto" | "never" | undefined;

  const applyType = (rawVal: string) => {
    if (rawVal === "e" || rawVal === "empty") {
      emptyOnly = true;
      return;
    }
    const k = (
      {
        f: "files",
        file: "files",
        d: "dirs",
        dir: "dirs",
        directory: "dirs",
        l: "symlinks",
        symlink: "symlinks",
      } as Record<string, string>
    )[rawVal];
    supported(k);
    kinds.add(k);
  };
  const applySize = (rawVal: string) => {
    const m = /^([+-]?)(\d+)(ki|mi|gi|ti|b|k|m|g|t)$/i.exec(rawVal);
    supported(m);
    const bytes = Number(m[2]) * FD_SIZE_MULT[m[3]!.toLowerCase()]!;
    supported(Number.isSafeInteger(bytes));
    hasSize = true;
    if (m[1] === "+") opts.min_size = Math.max(opts.min_size ?? 0, bytes);
    else if (m[1] === "-") opts.max_size = Math.min(opts.max_size ?? Number.MAX_SAFE_INTEGER, bytes);
    else {
      opts.min_size = Math.max(opts.min_size ?? 0, bytes);
      opts.max_size = Math.min(opts.max_size ?? Number.MAX_SAFE_INTEGER, bytes);
    }
  };
  const applyColor = (rawVal: string) => {
    supported(rawVal === "never" || rawVal === "auto");
  };
  const applyMaxResults = (rawVal: string) => {
    const n = numberArg(rawVal);
    maxResults = n === 0 ? undefined : n;
  };

  for (let i = 0; i < args.length; i++) {
    const raw = args[i]!;
    const v = positional ? "" : word(raw, p, false);
    if (!positional && v === "--") {
      positional = true;
      continue;
    }
    if (!positional && v.startsWith("--")) {
      const eq = v.indexOf("=");
      const flag = eq >= 0 ? v.slice(0, eq) : v;
      const eqVal = eq >= 0 ? v.slice(eq + 1) : undefined;
      if (flag === "--strip-cwd-prefix") {
        const mode = eqVal ?? "always";
        supported(mode === "always" || mode === "auto" || mode === "never");
        stripCwd = mode;
        continue;
      }
      const val = (isPath = false) => {
        if (eqVal === undefined) {
          i++;
          return word(args[i]!, p, isPath);
        }
        return eqVal;
      };
      const noVal = () => supported(eqVal === undefined);
      switch (flag) {
        case "--extension":
          (opts.extensions ??= []).push(val());
          break;
        case "--exclude":
          excludes.push(val());
          break;
        case "--max-depth":
          maxDepth = numberArg(val());
          break;
        case "--min-depth":
          minDepth = numberArg(val());
          break;
        case "--exact-depth":
          exactDepth = numberArg(val());
          break;
        case "--type":
          applyType(val());
          break;
        case "--size":
          applySize(val());
          break;
        case "--changed-within":
        case "--newer":
        case "--changed-after":
        case "--change-newer-than": {
          const t = parseFdTime(val(), now);
          opts.min_mtime_ms = opts.min_mtime_ms !== undefined ? Math.max(opts.min_mtime_ms, t) : t;
          strictAfterMs = strictAfterMs !== undefined ? Math.max(strictAfterMs, t) : t;
          break;
        }
        case "--changed-before":
        case "--older":
        case "--change-older-than": {
          const t = parseFdTime(val(), now) - 1;
          opts.max_mtime_ms = opts.max_mtime_ms !== undefined ? Math.min(opts.max_mtime_ms, t) : t;
          break;
        }
        case "--max-results":
          applyMaxResults(val());
          break;
        case "--search-path":
          searchPaths.push(val(true));
          break;
        case "--color":
          applyColor(val());
          break;
        case "--hidden":
          noVal();
          externalIgnore(opts, "--hidden");
          break;
        case "--no-ignore":
          noVal();
          externalIgnore(opts, "--no-ignore");
          break;
        case "--unrestricted":
          noVal();
          externalIgnore(opts, "-u");
          break;
        case "--ignore-case":
          noVal();
          cs = false;
          break;
        case "--case-sensitive":
          noVal();
          cs = true;
          break;
        case "--glob":
          noVal();
          globMode = true;
          break;
        case "--fixed-strings":
          noVal();
          fixed = true;
          break;
        case "--absolute-path":
          noVal();
          absolute = true;
          break;
        case "--full-path":
          noVal();
          full = true;
          break;
        default:
          supported(false);
      }
      continue;
    }
    if (!positional && v.startsWith("-") && v.length > 1) {
      const flags = v.slice(1);
      for (let j = 0; j < flags.length; j++) {
        const f = flags[j]!;
        const value = () => {
          const rest = flags.slice(j + 1);
          j = flags.length;
          return rest || word(args[++i]!, p, false);
        };
        switch (f) {
          case "H":
            externalIgnore(opts, "--hidden");
            break;
          case "I":
            externalIgnore(opts, "--no-ignore");
            break;
          case "u":
            externalIgnore(opts, "-u");
            break;
          case "i":
            cs = false;
            break;
          case "s":
            cs = true;
            break;
          case "g":
            globMode = true;
            break;
          case "F":
            fixed = true;
            break;
          case "a":
            absolute = true;
            break;
          case "p":
            full = true;
            break;
          case "1":
            maxResults = 1;
            break;
          case "t":
            applyType(value());
            break;
          case "e":
            (opts.extensions ??= []).push(value());
            break;
          case "d":
            maxDepth = numberArg(value());
            break;
          case "E":
            excludes.push(value());
            break;
          case "S":
            applySize(value());
            break;
          case "c":
            applyColor(value());
            break;
          default:
            supported(false);
        }
      }
      continue;
    }
    rawTerms.push(raw);
  }

  const pattern = rawTerms.length ? word(rawTerms[0]!, p, false) : undefined;
  const pathArgs = rawTerms.slice(1).map((r) => word(r, p, true));
  supported(!(fixed && globMode));
  supported(exactDepth === undefined || (minDepth === undefined && maxDepth === undefined));
  supported(!(searchPaths.length > 0 && pathArgs.length > 0));
  supported(!(stripCwd !== undefined && (searchPaths.length > 0 || pathArgs.length > 0)));
  if (exactDepth !== undefined) {
    opts.min_depth = Math.max(1, exactDepth);
    opts.max_depth = exactDepth;
  } else {
    if (minDepth !== undefined) opts.min_depth = Math.max(1, minDepth);
    if (maxDepth !== undefined) opts.max_depth = maxDepth;
  }
  if (hasSize) {
    if (kinds.size === 0) kinds.add("files");
    else if (kinds.has("files")) {
      kinds.clear();
      kinds.add("files");
    } else {
      impossible = true;
    }
  }
  if (opts.min_size !== undefined && opts.max_size !== undefined && opts.min_size > opts.max_size) {
    impossible = true;
  }
  if (
    opts.min_mtime_ms !== undefined &&
    opts.max_mtime_ms !== undefined &&
    opts.min_mtime_ms > opts.max_mtime_ms
  ) {
    impossible = true;
  }
  if (emptyOnly) opts.empty_only = true;
  if (kinds.size === 1) opts.entry_kind = [...kinds][0];
  else if (kinds.size > 1) {
    opts.entry_kind = "all";
    opts.predicate = and(
      opts.predicate,
      combine(
        "any",
        [...kinds].map((value) => ({ op: "kind", value })),
      ),
    );
  }
  if (pattern) {
    // fd bases smart case on the parsed regex, including expanded character classes.
    if (!fixed && !globMode && cs === undefined) supported(!/\\[A-Za-z]|\[/.test(pattern));
    const pat = fixed ? escaped(pattern) : pattern;
    const f = glob(pat, cs ?? pattern !== pattern.toLowerCase());
    if (full) {
      opts.predicate = and(opts.predicate, { op: "text", field: "fullname", filter: f, regex: !globMode });
    } else if (globMode) {
      opts.name_globs = [f];
    } else {
      opts.name_regex = f;
    }
  }
  // fd uses ignore-style overrides. In particular, /name is rooted at the
  // search directory and name/ should prune directories but keep regular files.
  const explicitPaths = searchPaths.length ? searchPaths : pathArgs;
  // fd anchors path overrides to the first root, while the native walker
  // currently applies them independently to each target.
  supported(explicitPaths.length < 2 || !excludes.some(v => v.includes("/")));
  if (excludes.length) opts.rg_globs = excludes.map((v) => glob("!" + v));
  // fd's full-path glob uses the spelling of the search root and native separators.
  if (full && globMode && p === "win32")
    supported(!pattern?.includes("/") && !explicitPaths.some((path) => path.includes("/")));
  const source: Source = {
    op: "tree",
    style: "fd",
    options: opts,
    absolute,
    ...(impossible ? { impossible: true } : {}),
    ...(maxResults !== undefined ? { maxResults } : {}),
    ...(strictAfterMs !== undefined ? { strictAfterMs } : {}),
  };
  return {
    source,
    targets: explicitPaths.length
      ? explicitPaths.map((v) => target(v, cwd, p))
      : [{ ...target(".", cwd, p), implicit: stripCwd !== "never" }],
    binary: cmd,
  };
}
