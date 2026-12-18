# High-Speed Filesystem · pi-prime 0.1.37

[Back to README](https://github.com/l1ngzi/pi-prime/blob/main/README.md) · [简体中文](https://github.com/l1ngzi/pi-prime/blob/main/docs/filesystem-benchmark.zh-CN.md)

On Windows, listing all files under `src` took **49.48 ms** with pi-prime and **4767.05 ms** with Codex CLI (96.3×). The smallest speedup came from measuring disk usage on macOS at **98.57 ms** versus **128.80 ms** (1.3×).

The [three-CLI comparison](https://github.com/l1ngzi/pi-prime/actions/runs/50299895906) used [VS Code `6672969d`](https://github.com/microsoft/vscode/tree/6672969d0c63382d3836e96a165f0bda18ae7175) with 21724 tracked files. pi-prime had the lowest median in **21/21** comparisons with Codex CLI and **20/20** with Claude Code, taking Claude’s faster tool on each row. A [separate shell comparison](https://github.com/l1ngzi/pi-prime/actions/runs/50299901275) measured **26/26** faster commands.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/fast-filesystem-full-en-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/fast-filesystem-full-en-light.png">
    <img alt="pi-prime 0.1.37 warm tool latency for 21 workloads on Windows, Linux and macOS. The table below lists each median." src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/fast-filesystem-full-en-light.png">
  </picture>
</p>

<details>
<summary>All 21 tool round trips in milliseconds</summary>

| OS | Workload | pi-prime | Codex CLI | Claude Bash | Claude Grep/Glob | vs Codex |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Windows | List all files in src | 49.48 | 4767.05 | 312.39 | — | 96.3× |
| Windows | Targeted search | 10.64 | 560.44 | 465.57 | 273.82 | 52.7× |
| Windows | GCI, first 20 | 37.94 | 342.01 | 140.47 | — | 9.0× |
| Windows | PowerShell table | 10.27 | 381.15 | — | — | 37.1× |
| Windows | rg, first 20 files | 7.64 | 335.63 | 399.52 | 277.47 | 43.9× |
| Windows | Git short hash | 48.11 | 297.81 | 86.64 | — | 6.2× |
| Windows | Common pattern | 100.63 | 604.97 | 456.38 | 282.56 | 6.0× |
| Linux | Targeted search | 10.32 | 117.08 | 139.49 | 96.80 | 11.3× |
| Linux | find, first 20 TypeScript files | 10.24 | 31.00 | 53.37 | 91.77 | 3.0× |
| Linux | rg, first 20 files | 12.83 | 33.95 | 123.16 | — | 2.6× |
| Linux | Git short hash | 13.48 | 28.40 | 49.49 | — | 2.1× |
| Linux | Top 10 by disk usage | 50.49 | 130.98 | 136.43 | — | 2.6× |
| Linux | Common pattern | 54.56 | 136.41 | 146.05 | 101.08 | 2.5× |
| Linux | Recursive grep | 96.52 | 251.92 | 254.58 | — | 2.6× |
| macOS | Targeted search | 14.39 | 282.96 | 231.26 | 217.84 | 19.7× |
| macOS | find, first 20 TypeScript files | 7.38 | 40.02 | 32.64 | 147.93 | 5.4× |
| macOS | rg, first 20 files | 10.83 | 30.12 | 180.16 | — | 2.8× |
| macOS | Git short hash | 22.21 | 34.80 | 61.25 | — | 1.6× |
| macOS | Top 10 by disk usage | 98.57 | 128.80 | 147.04 | — | 1.3× |
| macOS | Common pattern | 93.13 | 310.41 | 283.01 | 229.06 | 3.3× |
| macOS | Recursive grep | 261.25 | 3899.68 | 3861.36 | — | 14.9× |

A dash means that tool was not tested on the row. Each bar uses a linear scale within its row. The last column divides the Codex CLI median by the pi-prime median.

</details>

## What the clocks measure

A local mock model issued tool calls to real CLIs on GitHub Actions. Timing starts when the model sends a call and stops when the next request brings back its result. This measures the tool round trip, including the CLI’s handling of large output. It excludes model inference and CLI startup. Each group had one warm-up and five timed calls. Repeated searches used a warm index.

Claude Code ran Bash on 20 rows and native Grep or Glob on 9 of those rows. Counting both tools separately gives **29/29** comparisons. The PowerShell table has no Claude entry. Windows directory listings use `Get-ChildItem` (GCI) or Bash `find`. Glob searches for TypeScript files with its own result limit, while the shell pipelines stop at 20. These differences matter when comparing output.

All **71 groups** passed validation, covering **355 timed calls**. The [validator](https://github.com/l1ngzi/pi-prime/blob/333b88be0a6ad707b7558dfb7f8ea6b5f1e58d3a/.github/benchmark-results.mjs) matches each call ID, checks for completion and tests workload-specific evidence such as file paths, totals or the Git hash. A missing, failed or invalid sample excludes the group. Each platform’s JSON artifact retains the samples and warm-ups.

For a separate stream of 5000 progress updates, pi-prime sent **75 B** of tool output back to the model on each platform. Claude Code sent 2235–2263 B and Codex CLI sent 10213 B.

## The same commands in a fresh shell

The [shell benchmark](https://github.com/l1ngzi/pi-prime/actions/runs/50299901275) compares a new `pwsh` or `bash` process with the persistent Rust helper. Each side timed the same command five times. The largest difference was Linux `find` stopping after 20 TypeScript files, **0.77 ms** versus **176.87 ms** (228.5×). That includes shell startup. On Windows the helper queries directories in parallel under the current account, without a service or elevation.

Exit codes and line counts matched on all 26 rows. Of the captured outputs, **10** matched byte for byte. One differed in line endings, 3 in ANSI styling and 10 in line order after normalization. On Linux and macOS, `rg --files src | head -n 20` returned different sets of 20 files. The pipeline does not sort the paths before taking the first 20.

<details>
<summary>All 26 shell medians in milliseconds and output comparisons</summary>

| OS | Workload | Shell | pi-prime | Speedup | Output comparison |
| --- | --- | ---: | ---: | ---: | --- |
| Windows | GCI, first 20 | 449.49 | 51.99 | 8.6× | Line endings |
| Windows | GCI, all files in src | 4903.66 | 60.71 | 80.8× | Identical |
| Windows | Group by extension | 1911.77 | 552.78 | 3.5× | ANSI styling |
| Windows | Select-String in TypeScript | 5518.97 | 362.04 | 15.2× | ANSI styling |
| Windows | PowerShell table | 419.11 | 4.88 | 85.8× | ANSI styling |
| Windows | dir /s /b, TypeScript | 743.98 | 57.12 | 13.0× | Identical |
| Windows | rg --files src | 431.81 | 62.60 | 6.9× | Line order |
| Windows | rg, first 20 files | 439.49 | 3.09 | 142.0× | Line order |
| Windows | Targeted search | 656.50 | 6.82 | 96.3× | Line order |
| Windows | Common pattern | 727.19 | 110.91 | 6.6× | Line order |
| Linux | Recursive grep | 364.14 | 75.37 | 4.8× | Line order |
| Linux | Count grep matches | 443.30 | 79.24 | 5.6× | Identical |
| Linux | find, first 20 TypeScript files | 176.87 | 0.77 | 228.5× | Identical |
| Linux | rg, first 20 files | 182.29 | 1.37 | 133.5× | Different lines |
| Linux | find, first 20 after sorting | 231.87 | 16.04 | 14.5× | Identical |
| Linux | Top 10 by disk usage | 260.66 | 27.72 | 9.4× | Identical |
| Linux | Targeted search | 264.18 | 3.30 | 80.0× | Line order |
| Linux | Common pattern | 274.18 | 39.85 | 6.9× | Line order |
| macOS | Recursive grep | 3788.59 | 174.01 | 21.8× | Line order |
| macOS | Count grep matches | 1986.66 | 156.34 | 12.7× | Identical |
| macOS | find, first 20 TypeScript files | 32.52 | 0.84 | 38.7× | Identical |
| macOS | rg, first 20 files | 34.79 | 1.25 | 27.8× | Different lines |
| macOS | find, first 20 after sorting | 170.87 | 107.89 | 1.6× | Identical |
| macOS | Top 10 by disk usage | 100.91 | 61.24 | 1.6× | Identical |
| macOS | Targeted search | 212.83 | 6.51 | 32.7× | Line order |
| macOS | Common pattern | 179.84 | 47.12 | 3.8× | Line order |

Speedups use the unrounded medians. Each displayed time is rounded to two decimals.

</details>

## Reproduce the runs

The two workflows built [pi-prime 0.1.37 (`333b88b`)](https://github.com/l1ngzi/pi-prime/tree/333b88be0a6ad707b7558dfb7f8ea6b5f1e58d3a) from source. Both used Node 26.15.1 and the same VS Code checkout. The CLI comparison used Pi 1.10.0, Codex CLI 0.179.0 and Claude Code 2.1.352. Timings vary across hosted runners.

1. In a fork, run [the CLI workflow](https://github.com/l1ngzi/pi-prime/blob/333b88be0a6ad707b7558dfb7f8ea6b5f1e58d3a/.github/workflows/benchmark-harnesses.yml) with `pi_prime_version=checkout`, `codex_version=0.179.0` and `claude_code_version=2.1.352`. Run [the shell workflow](https://github.com/l1ngzi/pi-prime/blob/333b88be0a6ad707b7558dfb7f8ea6b5f1e58d3a/.github/workflows/benchmark.yml) with `version=checkout`.
2. Select a branch pointing to `333b88b` for both runs and set `vscode_commit=6672969d0c63382d3836e96a165f0bda18ae7175`. No model API key is required. Download each run’s three JSON artifacts to inspect the timings and installed versions.

To compare the helper with local tools, install Node.js, Rust, `rg` and `fd`. Set `PI_PRIME_DIFFERENTIAL_FULL=1` for the full flag matrix.

```bash
git clone --branch v0.1.37 --depth 1 https://github.com/l1ngzi/pi-prime.git
cd pi-prime
npm ci --legacy-peer-deps
npm run build
npm run test:differential
```
