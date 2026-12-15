import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { EOL, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { tryExecuteFastPath } from "../src/terminal/fast-path.ts";
import { FsRuntime, powerShellUiLocale } from "../src/terminal/fs-runtime.ts";
import { field, formatDateTimePattern, project, renderFastObjects, type Row } from "../src/terminal/shell-render.ts";
import { shellPath } from "../src/terminal/runtime.ts";
import { win, fixture, toggle } from "./terminal-fast-path-helpers.ts";

test("PowerShell table, list and Math.Round retain distinct double rounding rules", () => {
  const culture = {
    uiLocale: "en-US",
    decimalDigits: 2,
    decimalSeparator: ".",
    shortDate: "M/d/yyyy",
    shortTime: "h:mm tt",
    am: "AM",
    pm: "PM",
  };
  const rows = [2.675, 1.125, 1.375, -1.125, 57 / 1048576].map(
    (length) =>
      project({ kind: "object", props: { Length: length } }, [
        { name: "Raw", field: "Length", divisor: 1 },
        { name: "Rounded", field: "Length", divisor: 1, digits: 2 },
      ])!,
  );
  assert.equal(
    renderFastObjects(rows, [], ".", culture),
    [
      "",
      "  Raw Rounded",
      "  --- -------",
      " 2.67    2.68",
      " 1.12    1.12",
      " 1.38    1.38",
      "-1.12   -1.12",
      " 0.00    0.00",
      "",
      "",
    ].join(EOL),
  );
  assert.equal(
    renderFastObjects(
      rows.slice(-1),
      [
        { op: "format", list: true, hide: false, auto: false, columns: [] },
        { op: "out", string: true },
      ],
      ".",
      culture,
    ),
    ["", "Raw     : 5.43594360351562E-05", "Rounded : 0", "", "", ""].join(EOL),
  );
});

test("PowerShell directory headings follow the selected installation's language resources", async t => {
  const home = await fixture(t);
  const shell = join(home, "pwsh.exe");
  await writeFile(shell, "");
  await mkdir(join(home, "zh-Hans"));
  assert.equal(powerShellUiLocale("zh-CN", shell), "en-US");
  for (const language of ["zh-Hans", "fr", "pt-BR"]) {
    await mkdir(join(home, language), { recursive: true });
    await writeFile(join(home, language, "System.Management.Automation.resources.dll"), "");
  }
  assert.equal(powerShellUiLocale("zh-CN", shell), "zh-Hans");
  assert.equal(powerShellUiLocale("zh-TW", shell), "en-US");
  assert.equal(powerShellUiLocale("fr-CA", shell), "fr");
  assert.equal(powerShellUiLocale("pt-BR", shell), "pt-BR");
});

test(
  "hot PowerShell object pipelines match the real stdout bytes without spawning a formatter",
  { skip: !win },
  async (t) => {
    const cwd = await fixture(t);
    await writeFile(join(cwd, "中文.ts"), "before\nneedle one\nneedle two\nafter\n");
    // GCI displays these siblings in culture order but descends in filesystem order.
    for (const name of ["sub_a", "sub.a"]) {
      await mkdir(join(cwd, "src", name));
      await writeFile(join(cwd, "src", name, "child.txt"), name);
    }
    await writeFile(join(cwd, "src", "长".repeat(61) + ".ts"), "needle " + "中文 ".repeat(48) + "\n");
    await writeFile(join(cwd, "nine.bin"), "x".repeat(9));
    await writeFile(join(cwd, "eleven.bin"), "x".repeat(11));
    await writeFile(join(cwd, "fifty-seven.bin"), "x".repeat(57));
    await mkdir(join(cwd, "empty-dir"));
    await symlink(join(cwd, "node_modules"), join(cwd, "src", "pkg-link"), "junction");
    execFileSync("attrib", ["+H", "+R", join(cwd, "beta.txt")]);
    const logs = await mkdtemp(join(tmpdir(), "pi-render-logs-"));
    t.after(() => rm(logs, { recursive: true, force: true }));
    const fs = new FsRuntime();
    t.after(() => fs.dispose());
    await fs.treeQuery(cwd, { mode: "count", max_depth: 0 });
    let logId = 0;
    const ctx = {
      fs: () => fs,
      maxTokens: 1,
      outputDirectory: logs,
      allocLogId: () => ++logId,
      retainLog: () => {},
    };
    const commands = [
      "gci -r -File | select -ExpandProperty FullName",
      "gci -r -File | select -Skip 2 -First 150000 -ExpandProperty FullName",
      "gci -LiteralPath alpha.ts | select -ExpandProperty FullName",
      "gci -LiteralPath alpha.ts,src | select -ExpandProperty FullName",
      "gci -Recurse -File | select FullName,Length",
      "gci -File | select FullName,Length",
      "gci -Force -File | select -Skip 1 -First 2 -Last 1 Name,Length",
      "gci -File | select Name,@{N='MB';E={$_.Length/1MB}} | sort MB -desc | select -Last 2 MB,Name | ft -HideTableHeaders",
      "gci -File -Filter '*.bin' | select @{N='SizeMB';E={[math]::Round($_.Length/8,2)}},Name | ft -AutoSize",
      "gci -File -Filter '*.bin' | select @{N='MB';E={$_.Length/1MB}},Name | fl | Out-String",
      "gci -File -Filter '*.bin' | select @{N='Ratio';E={$_.Length/1MB}} | select -ExpandProperty Ratio | Sort-Object",
      "gci -File -Filter '*.bin' | select @{N='Ratio';E={$_.Length/8}},Name | sort Ratio | measure Ratio -Sum -Average",
      "gci -File | select -First 1 | fl Name,Length | Out-String",
      "gci | fl Name,Length",
      "gci -File | select Name,Length,FullName,DirectoryName,Extension",
      "gci -File | measure Length -Sum -Average -Minimum -Maximum",
      "gci -File | select Name,Length | sort Length | select -First 3 | measure Length -Average -Sum | ft",
      "gci -Name | measure -Line",
      "gci -File -Force | group Extension -NoElement",
      "gci -Force -File | group Extension -NoElement | sort Count -desc | select -First 2 Count,Name",
      "gci -Directory | % { $n=(gci $_.FullName -r -File | measure Length -Sum).Sum; [pscustomobject]@{Name=$_.Name;Size=$n;MB=[math]::Round($n/1MB,2)} } | sort Size -desc",
      "sls -Path '*.ts' -Pattern needle",
      "sls -Path '*.ts' -Pattern needle -Context 1,1",
      "sls -Path '*.ts' -Pattern needle -Context 1,1 | measure -Line",
      "Set-Location src; sls -LiteralPath '../alpha.ts' -Pattern needle",
      "sls -Path 'src/*.ts' -Pattern needle",
      "sls -Path '*.ts' -Pattern missing",
      "sls -Path '*.ts' -Pattern missing | measure",
      "gci -Recurse -Force",
      "gci -Recurse -File",
      "gci -Recurse -File | ft -AutoSize",
    ];
    const pwsh = shellPath();
    const shellEnv = { ...process.env, NO_COLOR: "1", TERM: "dumb" };
    toggle(t, "PATH", logs);
    const processes = channel("child_process");
    for (const cmd of commands) {
      const expected = execFileSync(
        pwsh,
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", cmd],
        {
          cwd,
          env: shellEnv,
        },
      );
      // Observe child creation itself. A private pwsh renderer never appears as a terminal session.
      let spawns = 0;
      const onChild = () => {
        spawns++;
      };
      processes.subscribe(onChild);
      try {
        const actual = await tryExecuteFastPath(cmd, cwd, ctx);
        assert.equal(spawns, 0, cmd);
        assert.equal(actual?.exit_code, 0, cmd);
        if (expected.length > 4) {
          assert.ok(actual.full_output_path, cmd);
          assert.deepEqual(await readFile(actual.full_output_path), expected, cmd);
        } else assert.equal(actual.output, expected.toString("utf8").replaceAll("\r\n", "\n"), cmd);
      } finally {
        processes.unsubscribe(onChild);
      }
    }
  },
);

test("PowerShell format locale controls case-insensitive Where pushdown", { skip: !win }, async (t) => {
  const cwd = await fixture(t);
  const fs = new FsRuntime();
  t.after(() => fs.dispose());
  await fs.treeQuery(cwd, { mode: "count", max_depth: 0 });
  assert.ok(fs.shellCulture);
  fs.shellCulture = { ...fs.shellCulture, uiLocale: "en-US", formatLocale: "tr-TR" };
  const pushed: boolean[] = [];
  fs.treeQuery = async (_, options) => {
    pushed.push(Boolean(options?.predicate));
    throw new Error("stop after planning");
  };
  const ctx = { fs: () => fs, outputDirectory: cwd, allocLogId: () => 1, retainLog: () => {} };
  await tryExecuteFastPath("gci -File | where { $_.Name -like '*ile*' }", cwd, ctx);
  await tryExecuteFastPath("gci -File | where { $_.Name -clike '*ile*' }", cwd, ctx);
  assert.deepEqual(pushed, [false, true]);
});

test("typed PowerShell properties, DateTime formatting, right-aligned booleans, and fail-closed unknown tokens", () => {
  const mtime = new Date(2026, 2, 5, 9, 7, 4, 321).getTime();
  const dirRow: Row = {
    kind: "entry",
    path: "C:\\work\\sub.a",
    name: "sub.a",
    parent: "C:\\work",
    dir: true,
    length: 0,
    mtime,
    extension: ".a",
    attributes: 16,
  };
  const rootRow: Row = {
    kind: "entry",
    path: "C:\\",
    name: "C:\\",
    parent: "C:\\",
    dir: true,
    length: 0,
    mtime,
    extension: "",
    attributes: 22,
  };
  const fileRow: Row = {
    kind: "entry",
    path: "C:\\work\\index.ts",
    name: "index.ts",
    parent: "C:\\work",
    dir: false,
    length: 42,
    mtime,
    extension: ".ts",
    attributes: 32,
  };
  const dotfileRow: Row = {
    kind: "entry",
    path: "C:\\work\\.gitignore",
    name: ".gitignore",
    parent: "C:\\work",
    dir: false,
    length: 12,
    mtime,
    extension: ".gitignore",
    attributes: 35,
  };
  const noExtRow: Row = {
    kind: "entry",
    path: "C:\\work\\LICENSE",
    name: "LICENSE",
    parent: "C:\\work",
    dir: false,
    length: 100,
    mtime,
    extension: "",
    attributes: 38,
  };
  const linkRow: Row = {
    kind: "entry",
    path: "C:\\work\\junc",
    name: "junc",
    parent: "C:\\work",
    dir: true,
    link: true,
    length: 0,
    mtime,
    extension: "",
    attributes: 1040,
  };
  const unixRow: Row = {
    kind: "entry",
    path: "/work/index.ts",
    name: "index.ts",
    parent: "/work",
    dir: false,
    length: 42,
    mtime,
    extension: ".ts",
  };

  assert.equal(field(dirRow, "PSIsContainer"), true);
  assert.equal(field(fileRow, "PSIsContainer"), false);
  assert.ok(field(fileRow, "LastWriteTime") instanceof Date);
  assert.equal((field(fileRow, "LastWriteTime") as Date).getTime(), mtime);
  assert.deepEqual(field(dirRow, "Parent"), { kind: "dirinfo", path: "C:\\work" });
  assert.equal(field(rootRow, "Parent"), null);
  assert.equal(field(fileRow, "Parent"), null);
  assert.equal(field(dirRow, "Directory"), null);
  assert.equal(field(dirRow, "DirectoryName"), null);
  assert.deepEqual(field(fileRow, "Directory"), { kind: "dirinfo", path: "C:\\work" });
  assert.equal(field(fileRow, "DirectoryName"), "C:\\work");
  assert.equal(field(dirRow, "BaseName"), "sub.a");
  assert.equal(field(fileRow, "BaseName"), "index");
  assert.equal(field(dotfileRow, "BaseName"), "");
  assert.equal(field(noExtRow, "BaseName"), "LICENSE");
  // Mode defers to pwsh so NTFS hardlinks preserve exact `la---` Mode parity.
  assert.equal(field(dirRow, "Mode"), undefined);
  assert.equal(field(fileRow, "Mode"), undefined);
  assert.equal(field(linkRow, "Mode"), undefined);
  assert.equal(field(unixRow, "Mode"), undefined);

  const enCulture = {
    uiLocale: "en-US",
    shortDate: "M/d/yyyy",
    shortTime: "h:mm tt",
    longTime: "h:mm:ss tt",
    am: "AM",
    pm: "PM",
    decimalSeparator: ".",
    decimalDigits: 2,
  };
  const customCulture = {
    uiLocale: "fr-CA",
    shortDate: "yy-MM-dd",
    shortTime: "HH:mm",
    longTime: "HH 'h' mm 'min' ss 's' 'o''clock' \\' t",
    am: "AM",
    pm: "PM",
    decimalSeparator: ",",
    decimalDigits: 2,
  };
  const midnight = new Date(2026, 0, 2, 0, 5, 9);
  assert.equal(formatDateTimePattern(midnight, "M/d/yyyy h:mm:ss tt", enCulture), "1/2/2026 12:05:09 AM");
  // In .NET custom DateTime formats, adjacent single quotes ('o''clock') close/reopen literals (producing oclock), while \' emits a literal apostrophe.
  assert.equal(
    formatDateTimePattern(new Date(mtime), customCulture.shortDate + " " + customCulture.longTime, customCulture),
    "26-03-05 09 h 07 min 04 s oclock ' A",
  );
  // Unknown .NET format tokens must fail closed (return undefined).
  for (const bad of ["MMM d, yyyy", "dddd", "HH:mm:ss.fff", "yyyy gg", "HH:mm zzz", "%d", "HH 'unclosed"]) {
    assert.equal(formatDateTimePattern(midnight, bad, enCulture), undefined, bad);
  }

  const projected = [dirRow, fileRow].map(
    (r) =>
      project(r, [
        { name: "Name", field: "Name" },
        { name: "LastWriteTime", field: "LastWriteTime" },
        { name: "PSIsContainer", field: "PSIsContainer" },
      ])!,
  );
  // Missing longTime, unknown tokens, or non-Gregorian locales (e.g. th-TH Buddhist calendar) fail closed.
  const noLongTime = { ...enCulture, longTime: undefined };
  assert.equal(renderFastObjects(projected, [], ".", noLongTime), undefined);
  assert.equal(renderFastObjects(projected, [], ".", { ...enCulture, longTime: "HH:mm:ss.fff" }), undefined);
  assert.equal(
    renderFastObjects(projected, [], ".", {
      ...enCulture,
      uiLocale: "th-TH",
      shortDate: "d/M/yyyy",
      longTime: "HH:mm:ss",
    }),
    undefined,
  );
  // English UI with non-Gregorian user regional format (e.g. Thai Buddhist calendar) must also fail closed.
  assert.equal(
    renderFastObjects(projected, [], ".", {
      ...enCulture,
      uiLocale: "en-US",
      formatLocale: "th-TH",
      gregorian: false,
      shortDate: "d/M/yyyy",
      longTime: "HH:mm:ss",
    }),
    undefined,
  );

  // Present longTime renders purely in TS with LastWriteTime left-aligned and PSIsContainer right-aligned.
  const rendered = renderFastObjects(projected, [], ".", enCulture);
  assert.equal(
    rendered,
    [
      "",
      "Name     LastWriteTime       PSIsContainer",
      "----     -------------       -------------",
      "sub.a    3/5/2026 9:07:04 AM          True",
      "index.ts 3/5/2026 9:07:04 AM         False",
      "",
      "",
    ].join(EOL),
  );
});

test("live PowerShell parity for typed properties, zero-spawn LastWriteTime rendering, and extended pipeline syntax", { skip: !win }, async (t) => {
  const cwd = await fixture(t);
  await mkdir(join(cwd, "dirA"), { recursive: true });
  await mkdir(join(cwd, "dirB"), { recursive: true });
  await mkdir(join(cwd, "dir, C"), { recursive: true });
  await writeFile(join(cwd, "dirA", "one.ts"), "1");
  await writeFile(join(cwd, "dirB", "two.TS"), "22");
  await writeFile(join(cwd, "dir, C", "three.txt"), "333");
  await writeFile(join(cwd, "UPPER.TS"), "upper");
  await writeFile(join(cwd, "readonly.txt"), "ro");
  await writeFile(join(cwd, "sysonly.txt"), "sys");
  await writeFile(join(cwd, "hid.txt"), "hid");
  await writeFile(join(cwd, "hidsys.txt"), "hs");
  await writeFile(join(cwd, "long_" + "x".repeat(75) + ".txt"), "long");
  execFileSync("attrib", ["+R", join(cwd, "readonly.txt")]);
  execFileSync("attrib", ["+S", join(cwd, "sysonly.txt")]);
  execFileSync("attrib", ["+H", join(cwd, "hid.txt")]);
  execFileSync("attrib", ["+H", "+S", join(cwd, "hidsys.txt")]);

  const pwsh = shellPath();
  const shellEnv = { ...process.env, NO_COLOR: "1", TERM: "dumb" };
  const liveLongTime = execFileSync(
    pwsh,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "(Get-Culture).DateTimeFormat.LongTimePattern"],
    { cwd, env: shellEnv, encoding: "utf8" },
  ).trim();

  const fs = new FsRuntime();
  t.after(() => fs.dispose());
  await fs.treeQuery(cwd, { mode: "count", max_depth: 0 });
  assert.ok(fs.shellCulture);
  assert.equal(fs.shellCulture.longTime, liveLongTime);
  const cultureWithLongTime = fs.shellCulture;
  const logs = await mkdtemp(join(tmpdir(), "pi-partb-logs-"));
  t.after(() => rm(logs, { recursive: true, force: true }));
  let logId = 0;
  const makeCtx = (culture: typeof fs.shellCulture) => ({
    fs: () => ({
      treeQuery: fs.treeQuery.bind(fs),
      shellGrep: fs.shellGrep.bind(fs),
      du: fs.du.bind(fs),
      shellCulture: culture,
    }),
    maxTokens: 1,
    outputDirectory: logs,
    allocLogId: () => ++logId,
    retainLog: () => {},
  });

  const zeroSpawnCmds = [
    "gci | Select-Object Name, LastWriteTime | Format-Table -AutoSize",
    "gci | Select-Object Parent, Name, LastWriteTime -First 40 | Format-Table -AutoSize",
    "gci | Select-Object Name, PSIsContainer, Length, LastWriteTime | Format-Table -AutoSize",
    "gci | Select-Object -First 3 Name, BaseName, Directory, DirectoryName, Parent, PSIsContainer, LastWriteTime | Format-List",
    "gci -Filter 'long_*.txt' | Select-Object FullName, Name | Format-Table -Wrap",
    "gci -File | Select-Object -First 2 Name, Length | Format-Table -Force -AutoSize:$true -HideTableHeaders:$false",
    "gci -r -File | Where-Object { $_.BaseName -like 'a*' -or $_.Extension -eq '.txt' } | Sort-Object Extension, Name -Descending | Select-Object Name, BaseName",
    "gci | Where-Object { $_.Length -le 0 } | Select-Object -ExpandProperty Name",
    "gci | Where-Object Length -le 0 | Select-Object -ExpandProperty Name",
    "gci | Where-Object { $_.Length -eq 1 } | Select-Object -ExpandProperty Name",
    "gci -File | Where-Object { $_.Name -eq 'alpha.ts' -or $_.Name -eq 'beta.txt' -and $_.Extension -eq '.txt' } | Select-Object -ExpandProperty Name",
    "gci | Where-Object { $_.PSIsContainer } | Select-Object Parent, Name | Format-Table -AutoSize",
    "gci | Where-Object { -not $_.PSIsContainer } | Select-Object Name, Directory | Format-Table -AutoSize",
    "gci | Where-Object { $_.PSIsContainer -eq $false } | Select-Object -ExpandProperty BaseName",
    "gci | Where-Object PSIsContainer | Select-Object -ExpandProperty Name",
    "gci | Where-Object -Not PSIsContainer | Select-Object -ExpandProperty Name",
    "gci -File -Force | Where-Object { $_.Extension -cin '.ts', '.txt' } | Sort-Object Name | Select-Object -ExpandProperty Name",
    "gci -File -Force | Where-Object { $_.Extension -cnotin @('.ts', '.txt') } | Sort-Object Name | Select-Object -ExpandProperty Name",
    "gci -File | Where-Object { $_.LastWriteTime -gt (Get-Date).AddMinutes(-60) } | Sort-Object Name | Select-Object -ExpandProperty Name",
    "gci -File | Where-Object { $_.LastWriteTime -gt (Get-Date).AddMonths(-1) } | Sort-Object Name | Select-Object -ExpandProperty Name",
    "gci -File | Select-Object -ExpandProperty Extension -Unique",
    "gci -File | Select-Object Extension -Unique",
    "gci -File | Select-Object -SkipLast 2 -ExpandProperty Name",
    "gci -File | Select-Object -Skip:1 -SkipLast:2 -Property:Name,BaseName",
    "gci -File | Sort-Object Extension, Name -Descending | Select-Object -ExpandProperty Name",
    "gci -File | Sort-Object Extension -Unique | Select-Object -ExpandProperty Name",
    "gci -File | Sort-Object Extension -Unique -CaseSensitive | Select-Object -ExpandProperty Name",
    "gci -File | Sort-Object Length -Top:2 | Select-Object -ExpandProperty Name",
    "gci -File | Sort-Object Length -Bottom:2 | Select-Object -ExpandProperty Name",
    "gci -File | Sort-Object Length -Descending:$true -Top:2 | Select-Object -ExpandProperty Name",
    "gci -File | Sort-Object Length -Descending:$false -Bottom:2 | Select-Object -ExpandProperty Name",
    "gci -File | Measure-Object -Property:Length -Max -Min -Ave",
    "gci -Recurse:$false -File:$false -Force:$false -Name",
    "gci -Recurse:$true -Depth:1 -File:$true -ErrorAction:SilentlyContinue -Name",
    "gci -ad -Name",
    "gci -af -Name",
    "gci -ah -Name",
    "gci -as -Name",
    "gci -Attributes Hidden -Name",
    "gci -Attributes !Directory+Hidden -Name",
    "gci -Attributes Hidden,System -Name",
    "gci -Attributes ReadOnly -Name",
    "gci -Attributes Directory -Name",
    "gci dirA, dirB | Select-Object -ExpandProperty Name",
    "gci 'dir, C' | Select-Object -ExpandProperty Name",
  ];

  const processes = channel("child_process");
  const ctxZero = makeCtx(cultureWithLongTime);
  for (const cmd of zeroSpawnCmds) {
    const expected = execFileSync(pwsh, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", cmd], {
      cwd,
      env: shellEnv,
    });
    let spawns = 0;
    const onChild = () => {
      spawns++;
    };
    processes.subscribe(onChild);
    try {
      const actual = await tryExecuteFastPath(cmd, cwd, ctxZero);
      if (!cmd.includes("LastWriteTime") || fs.shellCulture.gregorian !== false) {
        assert.equal(spawns, 0, `expected zero pwsh spawns for: ${cmd}`);
      }
      assert.equal(actual?.exit_code, 0, cmd);
      if (expected.length > 4) {
        assert.ok(actual.full_output_path, cmd);
        assert.deepEqual(await readFile(actual.full_output_path), expected, cmd);
      } else {
        assert.equal(actual.output, expected.toString("utf8").replaceAll("\r\n", "\n"), cmd);
      }
    } finally {
      processes.unsubscribe(onChild);
    }
  }

  // When culture.longTime is absent, Date display cleanly falls back to pwsh with 100% live parity.
  const fallbackCmd = "gci | Select-Object Name, LastWriteTime | Format-Table -AutoSize";
  const expectedFallback = execFileSync(
    pwsh,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", fallbackCmd],
    { cwd, env: shellEnv },
  );
  const actualFallback = await tryExecuteFastPath(
    fallbackCmd,
    cwd,
    makeCtx({ ...fs.shellCulture, longTime: undefined }),
  );
  assert.equal(actualFallback?.exit_code, 0);
  assert.ok(actualFallback?.full_output_path);
  assert.deepEqual(await readFile(actualFallback.full_output_path), expectedFallback);

  // Live parity for R1/R2 edge cases that cleanly defer to pwsh: Unicode \w & \a regex, NTFS hardlink Mode,
  // DirectoryInfo -eq string, Unicode NFC/NFD -ceq, Select-Object Directory | ExpandProperty,
  // projected + unprojected sub-ms LastWriteTime ties, and -Attributes !Hidden,Archive.
  await writeFile(join(cwd, "中文测试.txt"), "cn");
  await writeFile(join(cwd, "caf\u00e9.txt"), "cafe");
  await writeFile(join(cwd, "a.txt"), "a");
  execFileSync(pwsh, [
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    `New-Item -ItemType HardLink -Path '${join(cwd, "hardlink.txt")}' -Target '${join(cwd, "readonly.txt")}' | Out-Null; ` +
      `$t0 = [datetime]::new(2025, 1, 15, 0, 0, 0, [DateTimeKind]::Local); ` +
      `Set-Content '${join(cwd, "tie_a.txt")}' 'a'; Set-Content '${join(cwd, "tie_b.txt")}' 'b'; ` +
      `(Get-Item '${join(cwd, "tie_a.txt")}').LastWriteTime = $t0.AddTicks(1000); ` +
      `(Get-Item '${join(cwd, "tie_b.txt")}').LastWriteTime = $t0.AddTicks(5000)`,
  ]);
  for (const edgeCmd of [
    "gci -File | Where-Object { $_.BaseName -match '^\\w+$' } | Sort-Object Name | Select-Object -ExpandProperty Name",
    "gci -File | Where-Object { $_.BaseName -match '^\\a$' } | Select-Object -ExpandProperty Name",
    `gci -File | Where-Object { $_.Directory -eq '${cwd}' } | Select-Object -ExpandProperty Name`,
    "gci -File | Where-Object { $_.BaseName -ceq 'cafe\u0301' } | Select-Object -ExpandProperty Name",
    "gci -Attributes '!Hidden,Archive' -Name",
    "gci -Filter 'hardlink.txt' | Select-Object Name, Mode",
    "gci -File | Select-Object -First 1 Directory | Select-Object -ExpandProperty Directory",
    "gci -Filter 'tie_*.txt' | Sort-Object LastWriteTime -Descending -Top 1 | Select-Object -ExpandProperty Name",
    "gci -Filter 'tie_*.txt' | Select-Object Name, LastWriteTime | Sort-Object LastWriteTime -Descending -Top 1 | Select-Object -ExpandProperty Name",
    "gci -Filter 'tie_*.txt' | Select-Object LastWriteTime -Unique | Measure-Object",
    "gci -Filter 'tie_*.txt' | Select-Object Name, LastWriteTime | Select-Object LastWriteTime -Unique | Measure-Object",
  ]) {
    const exp = execFileSync(pwsh, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", edgeCmd], {
      cwd,
      env: shellEnv,
    });
    const act = await tryExecuteFastPath(edgeCmd, cwd, ctxZero);
    assert.equal(act?.exit_code, 0, edgeCmd);
    if (exp.length > 4) {
      assert.ok(act.full_output_path, edgeCmd);
      assert.deepEqual(await readFile(act.full_output_path), exp, edgeCmd);
    } else {
      assert.equal(act.output, exp.toString("utf8").replaceAll("\r\n", "\n"), edgeCmd);
    }
  }
});
