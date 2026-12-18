# High-Speed Filesystem · pi-prime 0.1.38

[Back to README](https://github.com/l1ngzi/pi-prime/blob/main/README.md) · [简体中文](https://github.com/l1ngzi/pi-prime/blob/main/docs/filesystem-benchmark.zh-CN.md)

On Windows, listing all files under `src` took **43.60 ms** with pi-prime and **3156.47 ms** with Codex CLI (72.4×).

The [three-CLI comparison](https://github.com/l1ngzi/pi-prime/actions/runs/50308084690) used [VS Code `6672969d`](https://github.com/microsoft/vscode/tree/6672969d0c63382d3836e96a165f0bda18ae7175) with 21724 tracked files. pi-prime had a lower median in **20/21** comparisons with Codex CLI and **18/20** with Claude Code, taking Claude’s faster tool on each row. In a [separate shell comparison](https://github.com/l1ngzi/pi-prime/actions/runs/50308090260), pi-prime was faster on **26/26** commands.

Two macOS workloads account for the slower results. For disk usage, pi-prime took **296.48 ms**, Codex CLI **158.58 ms** and Claude Code **133.73 ms**. For a common search pattern, Claude Code’s Bash tool took **183.60 ms** and pi-prime took **188.38 ms**.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/fast-filesystem-full-en-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/fast-filesystem-full-en-light.png">
    <img alt="pi-prime 0.1.38 warm tool latency for 21 workloads on Windows, Linux and macOS. The table below lists each median." src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/fast-filesystem-full-en-light.png">
  </picture>
</p>

<details>
<summary>All 21 tool round trips in milliseconds</summary>

| OS | Workload | pi-prime | Codex CLI | Claude Bash | Claude Grep/Glob | vs Codex |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Windows | List all files in src | 43.60 | 3156.47 | 271.42 | — | 72.4× |
| Windows | Targeted search | 9.96 | 407.47 | 467.71 | 296.86 | 40.9× |
| Windows | GCI, first 20 | 31.04 | 274.77 | 125.74 | — | 8.9× |
| Windows | PowerShell table | 9.40 | 328.30 | — | — | 34.9× |
| Windows | rg, first 20 files | 8.41 | 284.53 | 350.07 | 216.09 | 33.8× |
| Windows | Git short hash | 48.39 | 295.36 | 94.43 | — | 6.1× |
| Windows | Common pattern | 80.80 | 523.51 | 370.85 | 203.89 | 6.5× |
| Linux | Targeted search | 7.51 | 72.13 | 85.67 | 60.45 | 9.6× |
| Linux | find, first 20 TypeScript files | 6.22 | 21.09 | 33.82 | 50.87 | 3.4× |
| Linux | rg, first 20 files | 7.89 | 23.20 | 87.99 | — | 2.9× |
| Linux | Git short hash | 7.77 | 19.19 | 33.58 | — | 2.5× |
| Linux | Top 10 by disk usage | 22.08 | 66.94 | 80.05 | — | 3.0× |
| Linux | Common pattern | 42.67 | 75.02 | 84.94 | 61.15 | 1.8× |
| Linux | Recursive grep | 63.97 | 156.61 | 169.09 | — | 2.4× |
| macOS | Targeted search | 19.67 | 247.81 | 208.77 | 187.66 | 12.6× |
| macOS | find, first 20 TypeScript files | 12.59 | 25.53 | 28.50 | 137.27 | 2.0× |
| macOS | rg, first 20 files | 10.97 | 27.14 | 123.40 | — | 2.5× |
| macOS | Git short hash | 23.75 | 42.33 | 38.50 | — | 1.8× |
| macOS | Top 10 by disk usage | 296.48 | 158.58 | 133.73 | — | 0.53× |
| macOS | Common pattern | 188.38 | 268.23 | 183.60 | 232.87 | 1.4× |
| macOS | Recursive grep | 176.91 | 3297.15 | 4071.28 | — | 18.6× |

A dash means that tool was not tested on the row. Each bar uses a linear scale within its row. The last column divides the Codex CLI median by the pi-prime median.

</details>

## What the clocks measure

A local mock model issued tool calls to real CLIs on GitHub Actions. Timing starts when the model sends a call and stops when the next request brings back its result. This measures the tool round trip, including the CLI’s handling of large output. It excludes model inference and CLI startup. Each group had one warm-up and five timed calls. Repeated searches used a warm index.

Claude Code ran Bash on 20 rows and native Grep or Glob on 9 of those rows. Counting both tools separately, pi-prime was faster in **27/29** comparisons. The PowerShell table has no Claude entry. Windows directory listings use `Get-ChildItem` (GCI) or Bash `find`. Glob searches for TypeScript files with its own result limit, while the shell pipelines stop at 20. These differences matter when comparing output.

All **71 groups** passed validation, covering **355 timed calls**. The [validator](https://github.com/l1ngzi/pi-prime/blob/1eadc89d8976e5151807e30b11df93eb1bb38e5d/.github/benchmark-results.mjs) matches each call ID, checks for completion and tests workload-specific evidence such as file paths, totals or the Git hash. A missing, failed or invalid sample excludes the group. Each platform’s JSON artifact retains the samples and warm-ups.

For a separate stream of 5000 progress updates, pi-prime sent **75 B** of tool output back to the model on each platform. Claude Code sent 2235–2263 B and Codex CLI sent 10213 B.

## The same commands in a fresh shell

The [shell benchmark](https://github.com/l1ngzi/pi-prime/actions/runs/50308090260) compares a new `pwsh` or `bash` process with the persistent Rust helper. Each side timed the same command five times. The largest difference was Linux `find` stopping after 20 TypeScript files, **0.77 ms** versus **179.43 ms** (233.2×). That includes shell startup. On Windows the helper queries directories in parallel under the current account, without a service or elevation.

Exit codes and line counts matched on all 26 rows. Of the captured outputs, **11** matched byte for byte. One differed in line endings, 3 in ANSI styling and 9 in line order after normalization. The shell and pi-prime runs of `rg --files src | Select-Object -First 20` on Windows returned different sets of files. The same happened with `rg --files src | head -n 20` on macOS. With no sort before the cutoff, the first 20 paths can vary.

<details>
<summary>All 26 shell medians in milliseconds and output comparisons</summary>

| OS | Workload | Shell | pi-prime | Speedup | Output comparison |
| --- | --- | ---: | ---: | ---: | --- |
| Windows | GCI, first 20 | 350.80 | 38.68 | 9.1× | Line endings |
| Windows | GCI, all files in src | 3808.06 | 50.84 | 74.9× | Identical |
| Windows | Group by extension | 1243.86 | 480.42 | 2.6× | ANSI styling |
| Windows | Select-String in TypeScript | 4796.04 | 325.22 | 14.7× | ANSI styling |
| Windows | PowerShell table | 371.43 | 4.34 | 85.6× | ANSI styling |
| Windows | dir /s /b, TypeScript | 652.57 | 47.14 | 13.8× | Identical |
| Windows | rg --files src | 393.44 | 54.18 | 7.3× | Line order |
| Windows | rg, first 20 files | 400.80 | 2.98 | 134.7× | Different lines |
| Windows | Targeted search | 542.05 | 6.93 | 78.2× | Line order |
| Windows | Common pattern | 545.60 | 101.96 | 5.4× | Line order |
| Linux | Recursive grep | 369.99 | 75.57 | 4.9× | Line order |
| Linux | Count grep matches | 442.25 | 78.85 | 5.6× | Identical |
| Linux | find, first 20 TypeScript files | 179.43 | 0.77 | 233.2× | Identical |
| Linux | rg, first 20 files | 181.58 | 1.23 | 147.5× | Line order |
| Linux | find, first 20 after sorting | 230.59 | 16.23 | 14.2× | Identical |
| Linux | Top 10 by disk usage | 264.21 | 29.10 | 9.1× | Identical |
| Linux | Targeted search | 267.98 | 3.90 | 68.7× | Identical |
| Linux | Common pattern | 288.49 | 42.43 | 6.8× | Line order |
| macOS | Recursive grep | 3791.17 | 180.01 | 21.1× | Line order |
| macOS | Count grep matches | 1771.84 | 253.17 | 7.0× | Identical |
| macOS | find, first 20 TypeScript files | 56.57 | 3.88 | 14.6× | Identical |
| macOS | rg, first 20 files | 53.73 | 2.86 | 18.8× | Different lines |
| macOS | find, first 20 after sorting | 227.05 | 158.03 | 1.4× | Identical |
| macOS | Top 10 by disk usage | 120.69 | 62.62 | 1.9× | Identical |
| macOS | Targeted search | 240.74 | 13.78 | 17.5× | Line order |
| macOS | Common pattern | 304.54 | 119.10 | 2.6× | Line order |

Speedups use the unrounded medians. Each displayed time is rounded to two decimals.

</details>

## Reproduce the runs

The two workflows built [pi-prime 0.1.38 (`1eadc89`)](https://github.com/l1ngzi/pi-prime/tree/1eadc89d8976e5151807e30b11df93eb1bb38e5d) from source. Both used Node 26.15.1 and the same VS Code checkout. The CLI comparison used Pi 1.10.0, Codex CLI 0.179.0 and Claude Code 2.1.352. Timings vary across hosted runners.

1. In a fork, run [the CLI workflow](https://github.com/l1ngzi/pi-prime/blob/1eadc89d8976e5151807e30b11df93eb1bb38e5d/.github/workflows/benchmark-harnesses.yml) with `pi_prime_version=checkout`, `codex_version=0.179.0` and `claude_code_version=2.1.352`. Run [the shell workflow](https://github.com/l1ngzi/pi-prime/blob/1eadc89d8976e5151807e30b11df93eb1bb38e5d/.github/workflows/benchmark.yml) with `version=checkout`.
2. Select a branch pointing to `1eadc89` for both runs and set `vscode_commit=6672969d0c63382d3836e96a165f0bda18ae7175`. No model API key is required. Download each run’s three JSON artifacts to inspect the timings and installed versions.

To compare the helper with local tools, install Node.js, Rust, `rg` and `fd`. Set `PI_PRIME_DIFFERENTIAL_FULL=1` for the full flag matrix.

```bash
git clone --branch v0.1.38 --depth 1 https://github.com/l1ngzi/pi-prime.git
cd pi-prime
npm ci --legacy-peer-deps
npm run build
npm run test:differential
```
