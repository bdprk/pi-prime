import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { planFastPath, tryExecuteFastPath } from "../src/terminal/fast-path.ts";
import { FsRuntime } from "../src/terminal/fs-runtime.ts";
import { TerminalRuntime } from "../src/terminal/runtime.ts";
import { win, fixture, toggle, hasBinary, compareWalk } from "./terminal-fast-path-helpers.ts";

test("Select-String counts a bare CR separately from an adjacent CRLF", { skip: !win }, async t => {
  const cwd = await fixture(t);
  await writeFile(join(cwd, "mixed.ts"), "first\r\r\nneedle\rneedle\r\nlast\n");
  const compare = compareWalk(t, cwd);
  await compare("Select-String -Path mixed.ts -Pattern '^needle$' | Select-Object -ExpandProperty LineNumber");
  await compare("Get-ChildItem -File -Filter mixed.ts | Select-String -Pattern needle -SimpleMatch -Context 1");
});

test("PowerShell pipelines keep full item identities, fractional bounds and group order", { skip: !win }, async t => {
  const cwd = await fixture(t);
  await writeFile(join(cwd, "src", "alpha.ts"), "x");
  await writeFile(join(cwd, "z.Ts"), "hit\nhit\ntail\n");
  const compare = compareWalk(t, cwd);
  for (const cmd of [
    "gci -Recurse -File | sort -Unique | select -ExpandProperty FullName",
    "gci -File | select Name,@{N='Length';E={$_.Length/1KB}} | where Length -gt 0 | select -ExpandProperty Name",
    "gci -File | select Name,@{N='Length';E={$_.Length/1KB}} | where { $_.Length -lt 1 } | select -ExpandProperty Name",
    "gci -File | sort Name -Descending | group Extension -NoElement | select -ExpandProperty Name",
    "gci | group Length -NoElement | select -ExpandProperty Name",
    "gci -File | select -ExpandProperty Extension | sort -Unique -Top 2",
    "sls -Path z.Ts -Pattern hit -List -Context 0,1",
  ]) await compare(cmd);

  const tied = join(cwd, "tied");
  await mkdir(tied);
  const unique = "gci tied -File | sort Extension -Unique | measure Length -Sum | select -ExpandProperty Sum";
  for (let i = 1; i <= 20; i++) {
    await writeFile(join(tied, String(i).padStart(2, "0") + (i % 3 ? ".ts" : ".js")), "x".repeat(i));
    if (i === 3 || i === 10 || i === 20) await compare(unique);
  }
});

test("PowerShell path expansion, pattern arrays and two-ended selection agree with the shell", { skip: !win }, async t => {
  const cwd = await fixture(t);
  const compare = compareWalk(t, cwd);
  await writeFile(join(cwd, "colors.txt"), "red\nblue\ngreen\nred,blue\nredblue\n");
  await writeFile(join(cwd, "src", "README"), "plain");
  await writeFile(join(cwd, "src", "README.md"), "markdown");
  await compare("gci src -Include '*.ts' -Name -File");
  await compare("sls -Path colors.txt -Pattern 'red,blue' | select -ExpandProperty Line");
  await compare("sls red colors.txt,alpha.ts | select -ExpandProperty Line");
  if (hasBinary("rg")) {
    await compare("rg . colors.txt | select -First 1 -Last 1");
    await compare("rg . colors.txt | select -Last 2 -Skip 1 -First 1");
  }
  // A multi-root lookup and a PS pattern array require the provider's own semantics.
  const runtime = new TerminalRuntime();
  t.after(() => runtime.dispose());
  for (const cmd of [
    "gci src/*.ts -Recurse -Name -File",
    "gci s* -Recurse -Name",
    "gci src -Filter 'README.*' -File | select -ExpandProperty Name",
    "gci -LiteralPath src -Include *.ts -Name",
    "gci src -File -Exclude *.ts | select -ExpandProperty Name",
    "sls -Path colors.txt -Pattern 'red','blue' | select -ExpandProperty Line",
    "sls red,blue colors.txt -SimpleMatch",
    "gci colors.txt | sls 'blue', 'red' | select -ExpandProperty Line",
  ]) {
    process.env.PI_PRIME_FAST_PATH = "0";
    const expected = await runtime.exec({ cmd, cwd });
    delete process.env.PI_PRIME_FAST_PATH;
    const actual = await runtime.exec({ cmd, cwd });
    assert.deepEqual([actual.exit_code, actual.output], [expected.exit_code, expected.output], cmd);
  }
});

test(
  "one native census handles a folder rollup, and reductions stay inside tree_query",
  { skip: !win },
  async (t) => {
    const cwd = await fixture(t);
    const fs = new FsRuntime();
    t.after(() => fs.dispose());
    const ops: string[] = [],
      trees: object[] = [];
    const ctx = {
      fs: () => ({
        treeQuery: (...args: Parameters<FsRuntime["treeQuery"]>) => {
          ops.push("tree");
          trees.push(args[1] ?? {});
          return fs.treeQuery(...args);
        },
        shellGrep: fs.shellGrep.bind(fs),
        du: (...args: Parameters<FsRuntime["du"]>) => {
          ops.push("du");
          return fs.du(...args);
        },
      }),
      outputDirectory: cwd,
      allocLogId: () => 1,
      retainLog: () => {},
    };
    const roll = await tryExecuteFastPath(
      "gci -Directory | % { [PSCustomObject]@{ Name=$_.Name; Size=(gci $_.FullName -r -File | measure Length -Sum).Sum } } | sort Size -desc | select -ExpandProperty Name",
      cwd,
      ctx,
    );
    assert.ok(roll);
    assert.deepEqual(ops, ["du"]);
    assert.equal(roll.output, "src\nnode_modules\n");
    for (const [cmd, mode] of [
      ["(gci -r).Count", "count"],
      ["(gci -r -File | measure Length -Sum).Sum", "measure"],
      [
        "gci -r -File | group Extension -NoElement | sort Count -desc | select -First 2 -ExpandProperty Name",
        "group_ext",
      ],
    ]) {
      assert.ok(await tryExecuteFastPath(cmd, cwd, ctx));
      assert.equal((trees.at(-1) as { mode: string }).mode, mode);
    }
    assert.ok(
      await tryExecuteFastPath(
        "gci -r | sort Length -desc | select -Skip 1 -First 2 -ExpandProperty Name",
        cwd,
        ctx,
      ),
    );
    assert.equal((trees.at(-1) as { limit: number }).limit, 2);
    assert.equal((trees.at(-1) as { skip: number }).skip, 1);
    for (const [first, cap] of [[150_000, 150_003], [2_000_000, 2_000_000]]) {
      const cmd = `gci -r -File | select -Skip 3 -First ${first} -ExpandProperty FullName`;
      assert.ok(await tryExecuteFastPath(cmd, cwd, ctx));
      assert.equal((trees.at(-1) as { max_collect: number }).max_collect, cap);
    }
  },
);

test("pushdown never pushes -First/-Last past -Unique or Sort-Object, nor pushes -Top/-Bottom as walker limit", { skip: !win }, async (t) => {
  const cwd = await fixture(t);
  const fs = new FsRuntime();
  t.after(() => fs.dispose());
  const queries: Array<{ limit?: number; tail?: number; skip?: number; sort_by?: string }> = [];
  const ctx = {
    fs: () => ({
      treeQuery: (...args: Parameters<FsRuntime["treeQuery"]>) => {
        queries.push((args[1] ?? {}) as { limit?: number; tail?: number; skip?: number; sort_by?: string });
        return fs.treeQuery(...args);
      },
      shellGrep: fs.shellGrep.bind(fs),
      du: fs.du.bind(fs),
      shellCulture: fs.shellCulture,
    }),
    outputDirectory: cwd,
    allocLogId: () => 1,
    retainLog: () => {},
  };
  for (const cmd of [
    "gci -r -File | select -Unique | select -First 2 -ExpandProperty Name",
    "gci -r -File | select -Unique -First 2 -ExpandProperty Extension",
    "gci -r -File | sort Extension, Name -Descending | select -First 2 -ExpandProperty Name",
    "gci -r -File | sort Length -Top 2 | select -ExpandProperty Name",
    "gci -r -File | sort Length -Bottom 2 | select -ExpandProperty Name",
  ]) {
    queries.length = 0;
    const res = await tryExecuteFastPath(cmd, cwd, ctx);
    assert.ok(res, cmd);
    assert.equal(queries.length, 1, cmd);
    assert.equal(queries[0].limit, undefined, cmd);
    assert.equal(queries[0].tail, undefined, cmd);
  }
});

test("PowerShell multiline continuations, parameter prefixes, FilterScript, Value, Out-String -Width, BaseName pushdown, and multi-target First budget", async (t) => {
  const plan = (cmd: string) => planFastPath(cmd, "D:\\", "win32");

  // Multiline pipeline, multiline scriptblock, and PowerShell backtick continuation.
  for (const okCmd of [
    'Get-ChildItem D:\\ -Recurse -Depth 3 -Directory -ErrorAction SilentlyContinue |\n  Where-Object { $_.Name -match\n "sovits|SoVITS|cosyvoice" } |\n  Select-Object -First 10 FullName',
    'Get-ChildItem D:\\ -Recurse -Depth 3 -Directory `\r\n  | Where-Object {\r\n    $_.Name -match "sovits" -or\r\n    $_.BaseName -match "cosyvoice"\r\n  } | Select-Object -First 10 FullName',
    'Get-ChildItem D:\\ -Rec -Dep 3 -Dir -EA SilentlyContinue | Where-Object -FilterScript { $_.Name -match "sovits" } | Select-Object -First 10 -Expand FullName',
    'Get-ChildItem D:\\ -Rec -Dep 3 -Dir | Where-Object -Filter:{ $_.Name -match "sovits" } | Select-Object -First 10 -Prop FullName | Format-Table -Auto | Out-String -Width 300',
    'Get-ChildItem D:\\ -Dep 2 -Dir | Where-Object -Prop Name -Match -Val "sovits" | Select-Object -First 5 FullName | Out-String -Wi 200',
    'Get-ChildItem D:\\ -Dep 2 -Dir | Where-Object Name -Match -Value "sovits" | Select-Object -First 5 FullName',
    'Get-ChildItem D:\\ -Dep 2 -File | Group-Object -NoEl -Prop Extension | Sort-Object -Desc Count | Select-Object -First 5 Name, Count | Format-Table -Hide',
  ]) {
    assert.ok(plan(okCmd), `expected plan for: ${okCmd}`);
  }

  // Fail-closed ambiguous/duplicate/unsupported parameters and non-continuation newlines.
  for (const badCmd of [
    "Get-ChildItem D:\\ -Fil '*.ts'", // ambiguous -File / -Filter
    "Get-ChildItem D:\\ -Re", // ambiguous -ReadOnly / -Recurse
    "Get-ChildItem D:\\ -Dir -Directory", // duplicate canonical parameter
    "Get-ChildItem D:\\ -Rec -Recurse", // duplicate canonical parameter
    "Get-ChildItem D:\\ -Follow", // unsupported -FollowSymlink
    "Get-ChildItem D:\\ | Select-Object -Ex FullName", // ambiguous -ExcludeProperty / -ExpandProperty
    "Get-ChildItem D:\\ | Select-Object -Excl FullName", // unsupported -ExcludeProperty
    "Get-ChildItem D:\\ | Select-Object -Sk 1", // ambiguous -Skip / -SkipIndex / -SkipLast
    'Get-ChildItem D:\\ | Where-Object -Property -Property Name -Match "a"', // duplicate -Property
    "Get-ChildItem D:\\ | Out-String -W 200", // ambiguous -WarningAction / -Width
    "Get-ChildItem D:\\ | Out-String -Width 1", // below minimum width 2
    'Get-ChildItem D:\\ -Dir ` \n  | Select-Object -First 5 FullName', // trailing space after backtick
    'Get-ChildItem -Path src`\n  -File | Select-Object -First 1 -ExpandProperty Name', // attached backtick-LF inside token
    'Get-ChildItem -Path src`\r\n  -File | Select-Object -First 1 -ExpandProperty Name', // attached backtick-CRLF inside token
    "Get-ChildItem src -a Directory -Name", // ambiguous -a (-Attributes vs -ad/-af/-ah/-ar/-as)
    "Get-ChildItem D:\\ -File | Where-Object Name -eq -Value -Verbose | Measure-Object", // unquoted switch after -Value
    "Get-ChildItem D:\\ -File | Where-Object Name -eq -Value \u2013Verbose | Measure-Object", // Unicode en-dash switch after -Value (R2-024)
    "Get-ChildItem D:\\ -File | Where-Object Name -like -Value -? | Measure-Object", // bare -? triggers help (R2-025)
    "Get-ChildItem D:\\ -File | Where-Object Name -eq -Value 001 | Measure-Object", // unquoted numeric literal (R2-023)
    "Get-ChildItem D:\\ -File | Where-Object Name -eq -Value 0x10 | Measure-Object", // unquoted hex literal (R2-023)
    "Get-ChildItem D:\\ -File | Where-Object Name -in 'a',001 | Measure-Object", // unquoted numeric in comma list (R2-023)
    "Get-ChildItem D:\\ -Filt '*.*'", // Win32 DOS *.* matches extensionless files (R2-003)
    "Get-ChildItem D:\\ -Filt -Force", // unquoted switch after -Filt (R2-017)
    "Get-ChildItem D:\\ -File | Where-Object Name -eq -Verbose", // unquoted switch as positional -Value
    'Get-ChildItem D:\\ | Where-Object { $_.Name -match "a"\n $_.Name -match "b" }', // two expressions
    "Get-ChildItem D:\\\nGet-ChildItem C:\\", // two statements
  ]) {
    assert.equal(plan(badCmd), null, `expected fail-closed null for: ${badCmd}`);
  }

  // Predicate pushdown allowlist: BaseName & pure ASCII literal alternation push; .NET escapes, class subtraction, Rust set ops & non-ASCII stay deferred.
  const { canPushPredicate } = await import("../src/terminal/shell-predicates.ts");
  const { wherePredicate } = await import("../src/terminal/shell-predicates.ts");
  assert.equal(canPushPredicate(wherePredicate(['{ $_.BaseName -match "sovits|cosyvoice" }'], "win32"), "ps_dirs"), true);
  assert.equal(canPushPredicate(wherePredicate(['{ $_.Name -match "^a.*z$" }'], "win32"), "ps_dirs"), true);
  assert.equal(canPushPredicate(wherePredicate(['{ $_.Name -match "^\\w+$" }'], "win32"), "ps_dirs"), false);
  assert.equal(canPushPredicate(wherePredicate(['{ $_.Name -match "(?i)sovits" }'], "win32"), "ps_dirs"), false);
  assert.equal(canPushPredicate(wherePredicate(['{ $_.Name -match "中文" }'], "win32"), "ps_dirs"), false);
  assert.equal(canPushPredicate(wherePredicate(['{ $_.Name -eq "café" }'], "win32"), "ps_files"), false);
  assert.equal(canPushPredicate(wherePredicate(['{ $_.BaseName -cmatch "^[a-z-[aeiou]]+$" }'], "win32"), "ps_files"), false);
  assert.equal(canPushPredicate(wherePredicate(['{ $_.BaseName -cmatch "[a&&b]" }'], "win32"), "ps_files"), false);
  assert.equal(canPushPredicate(wherePredicate(['{ $_.BaseName -cmatch "[a--b]" }'], "win32"), "ps_files"), false);
  assert.equal(canPushPredicate(wherePredicate(['{ $_.BaseName -cmatch "[a~~b]" }'], "win32"), "ps_files"), false);
  assert.equal(canPushPredicate(wherePredicate(['{ $_.BaseName -cmatch "^a++$" }'], "win32"), "ps_files"), false);
  assert.equal(canPushPredicate(wherePredicate(['{ $_.BaseName -cmatch "^s++r" }'], "win32"), "ps_files"), false);
  assert.equal(canPushPredicate(wherePredicate(['{ $_.BaseName -cmatch "a{1,2}+" }'], "win32"), "ps_files"), false);
  assert.equal(canPushPredicate(wherePredicate(['{ $_.BaseName -cmatch "a???" }'], "win32"), "ps_files"), false);
  assert.equal(canPushPredicate(wherePredicate(['{ $_.BaseName -cmatch "^a+?z$" }'], "win32"), "ps_files"), true);
  assert.equal(canPushPredicate(wherePredicate(['{ $_.BaseName -like "**/tree.rs" }'], "win32"), "ps_files"), false);
  assert.equal(canPushPredicate(wherePredicate(['{ $_.BaseName -like "[!a]*" }'], "win32"), "ps_files"), false);
  assert.equal(canPushPredicate(wherePredicate(['{ $_.BaseName -like "{a,b}" }'], "win32"), "ps_files"), false);
  // Non-standard ASCII case-folding locales (tr-TR, az-Latn-AZ, cu-RU, en-US-POSIX) must not push case-insensitive predicates (R2-001/R2-002/R2-022).
  assert.equal(canPushPredicate(wherePredicate(['{ $_.Name -match "^image$" }'], "win32"), "ps_files", "tr-TR"), false);
  assert.equal(canPushPredicate(wherePredicate(['{ $_.Name -like "*ile*" }'], "win32"), "ps_files", "tr-TR"), false);
  assert.equal(canPushPredicate(wherePredicate(['{ $_.Name -cmatch "^image$" }'], "win32"), "ps_files", "tr-TR"), true);

  if (!win) return;

  // Live parity against real pwsh for multiline, prefixes, BaseName pushdown, multi-target lazy First,
  // Out-String -Width, and Unicode/regex/wildcard/exact parity.
  const cwd = await fixture(t);
  await mkdir(join(cwd, "dirA", "sub_sovits"), { recursive: true });
  await mkdir(join(cwd, "dirA", "nested", "hit_cosyvoice"), { recursive: true });
  await mkdir(join(cwd, "dirB", "hit_indextts"), { recursive: true });
  await mkdir(join(cwd, "dirB", "dir.v1"), { recursive: true });
  await mkdir(join(cwd, "dirB", "深度伪造音频"), { recursive: true });
  await mkdir(join(cwd, "dirU"), { recursive: true });
  await writeFile(join(cwd, "dirA", ".env"), "env");
  await writeFile(join(cwd, "dirA", "a.b.txt"), "ab");
  await writeFile(join(cwd, "dirA", "a.txt"), "vowel");
  await writeFile(join(cwd, "dirA", "b.txt"), "consonant");
  await writeFile(join(cwd, "dirB", "\u{1F600}"), "emoji");
  await writeFile(join(cwd, "dirU", "\u017F_longs.txt"), "longs");
  await writeFile(join(cwd, "dirU", "caf\u00E9"), "cafe");
  await writeFile(join(cwd, "dirU", "\u7532"), "hanzi");
  await writeFile(join(cwd, "dirU", "x"), "ascii1");
  await writeFile(join(cwd, "dirU", "a\u00ADb.txt"), "shy");
  await writeFile(join(cwd, "dirU", "X\u2028Y"), "lsep");
  await writeFile(join(cwd, "dirU", "1"), "one");
  await writeFile(join(cwd, "dirU", "001"), "z001");

  toggle(t, "PI_PRIME_FAST_PATH", undefined);
  const r = new TerminalRuntime();
  t.after(() => r.dispose());

  const nativeCases = [
    'Get-ChildItem . -Recurse -Depth 3 -Directory -ErrorAction SilentlyContinue |\n  Where-Object { $_.Name -match\n "sovits|SoVITS|cosyvoice|indextts" } |\n  Select-Object -First 2 FullName',
    'Get-ChildItem . -Rec -Dep 3 -Dir `\r\n  | Where-Object -FilterScript { $_.Name -match "sovits|cosyvoice|indextts" } | Select-Object -First 2 -Expand FullName',
    'Get-ChildItem . -Rec -Dep 3 -Dir | Where-Object -Prop Name -Match -Val "sovits|cosyvoice" | Select-Object -First 2 -Prop FullName | Format-Table -Auto | Out-String -Width 300',
    'Get-ChildItem dirA, dirB -Rec | Where-Object { $_.BaseName -match "^(a\\.b|dir\\.v1)$" } | Select-Object -First 5 FullName',
    'Get-ChildItem dirA, dirB -Rec -Dir | Where-Object { $_.Name -match "sovits|cosyvoice|indextts" } | Select-Object -Skip 1 -First 2 FullName',
    // Lazy multi-target -First: dirA satisfies -First 1, so missing_nope is never touched and exit code stays 0.
    'Get-ChildItem dirA, missing_nope -Rec -Dir -EA SilentlyContinue | Where-Object { $_.Name -match "sovits|cosyvoice" } | Select-Object -First 1 FullName',
    // Pure ASCII dot, .* and negated classes stay on native fast path (R1-008/R1-009).
    'Get-ChildItem dirA -File | Where-Object { $_.BaseName -cmatch "^.$" } | Select-Object -Expand FullName',
    'Get-ChildItem dirA -File | Where-Object { $_.Name -match "^a.*t$" } | Select-Object -Expand FullName',
    'Get-ChildItem dirA -File | Where-Object { $_.BaseName -cmatch "^[^a]$" } | Select-Object -Expand FullName',
    'Get-ChildItem dirA -File | Where-Object BaseName -like "a?b" | Select-Object -Expand FullName',
    "Get-ChildItem dirA -File | Where-Object Name -eq -Value '-Verbose' | Measure-Object",
    // CJK directories and emoji present in directory do not break literal alternation native execution.
    'Get-ChildItem dirB | Where-Object { $_.Name -match "indextts" } | Select-Object -Expand FullName',
  ];
  for (const cmd of nativeCases) {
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
  }

  // Fail-closed parity cases: Unicode wildcards/exact/case-fold/surrogates, .NET class subtraction,
  // Rust set operators, Out-String narrow heading wrap, attached backtick-newline, alias ambiguity, and -Value -Verbose.
  for (const cmd of [
    'Get-ChildItem dirU -File | Where-Object { $_.Name -match "^s" } | Select-Object -Expand FullName',
    'Get-ChildItem dirB -File | Where-Object { $_.Name -cmatch "^.$" } | Select-Object -Expand FullName',
    "Get-ChildItem dirU -File | Where-Object BaseName -CLike 'caf?' | Select-Object -Expand FullName",
    "Get-ChildItem dirU -File | Where-Object BaseName -like '?' | Select-Object -Expand FullName",
    "Get-ChildItem dirU -File | Where-Object BaseName -ceq 'ab' | Select-Object -Expand FullName",
    "Get-ChildItem dirU -File | Where-Object BaseName -eq 'ab' | Select-Object -Expand FullName",
    "Get-ChildItem dirA -File | Where-Object BaseName -cmatch '^[a-z-[aeiou]]+$' | Select-Object -Expand FullName",
    "Get-ChildItem dirA -File | Select-Object -First 5 | Where-Object -FilterScript { $_.BaseName -cmatch '^[a-z-[aeiou]]+$' } | Select-Object -Expand FullName",
    "Get-ChildItem dirA -File | Where-Object BaseName -cmatch '[a&&b]' | Select-Object -Expand FullName",
    "Get-ChildItem dirA -File | Where-Object BaseName -cmatch '^a++$' | Select-Object -Expand FullName",
    "Get-ChildItem dirU -File | Select-Object -First 10 | Where-Object -FilterScript { $_.Name -cmatch '^X.Y$' } | Select-Object -Expand FullName",
    "Get-ChildItem dirU -File -Filt '*.*' | Select-Object -Expand FullName",
    "Get-ChildItem dirU -File | Where-Object Name -eq -Value 001 | Select-Object -Expand FullName",
    "Get-ChildItem dirU -File | Where-Object Name -eq -Value '001' | Select-Object -Expand FullName",
    "Get-ChildItem dirU -File | Where-Object Name -like -Value -? | Select-Object -Expand FullName",
    "Get-ChildItem dirA -Filt -Force",
    "Get-ChildItem -LiteralPath dirA/a.txt | Out-String -Width 55",
    'Get-ChildItem -Path dirA`\n  -File | Select-Object -First 1 -ExpandProperty Name',
    "Get-ChildItem dirA -a Directory -Name",
    "Get-ChildItem dirA -File | Where-Object Name -eq -Value -Verbose | Measure-Object",
    'Get-ChildItem dirA, missing_nope -Rec -Dir -EA SilentlyContinue | Where-Object { $_.Name -match "sovits|cosyvoice" } | Select-Object -First 100 FullName',
  ]) {
    process.env.PI_PRIME_FAST_PATH = "0";
    const baseline = await r.exec({ cmd, cwd });
    delete process.env.PI_PRIME_FAST_PATH;
    const actual = await r.exec({ cmd, cwd });
    assert.deepEqual([actual.output, actual.exit_code], [baseline.output, baseline.exit_code], cmd);
  }
});
