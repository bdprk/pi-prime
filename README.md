<div align="center">
  <img alt="pi-prime" src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/icon.png" width="96">
  <h1>pi-prime</h1>
  <p><strong>THE BEST YOU CAN GET.</strong> <em>Until you build your own.</em></p>
  <p>A one-command <a href="https://pi.dev">Pi</a> extension that delivers zero-dependency, low-intrusion core upgrades to your coding agent foundation, while letting you personalize your own agent on top of it.<br>All source code and tests are fully open source—issue reports, reproductions, and feedback are always welcome.</p>
  <p>
    <a href="https://arena.frontierharness.org/review/#run-70"><img alt="FrontierHarness Arena Lite 92% #1" src="https://img.shields.io/badge/FrontierHarness_Arena_Lite-92%25_%231-C4321D?style=flat&labelColor=101419"></a>
    <a href="https://www.npmjs.com/package/pi-prime"><img alt="npm version" src="https://img.shields.io/npm/v/pi-prime?style=flat&label=npm&color=1D3557&labelColor=101419"></a>
    <a href="https://pi.dev"><img alt="Pi Extension" src="https://img.shields.io/badge/Pi-extension-1D3557?style=flat&labelColor=101419"></a>
    <a href="https://github.com/l1ngzi/pi-prime/blob/main/LICENSE"><img alt="Apache-2.0 License" src="https://img.shields.io/badge/license-Apache--2.0-565B61?style=flat&labelColor=101419"></a>
  </p>
  <p><a href="https://github.com/l1ngzi/pi-prime/blob/main/docs/README.zh-CN.md">简体中文</a> · <a href="https://github.com/l1ngzi/pi-prime/blob/main/docs/filesystem-benchmark.md">Filesystem Benchmarks</a></p>
</div>

```bash
pi install npm:pi-prime
```

<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/introduce-yourself-still.png">
    <img alt="Introduction" src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/introduce-yourself.webp">
  </picture>
</p>

## FrontierHarness Arena Lite

We compared pi-prime with [22 official baselines](https://arena.frontierharness.org/), including Claude Code, Codex CLI, Antigravity CLI, OpenCode, stock Pi, and ZCode. With the **lowest cost** and **fastest time** per pass, pi-prime achieved the **highest pass rate—[92%](https://arena.frontierharness.org/review/#run-70)**. OpenCode v2 led the baselines with a pass rate of **89%**.

### 59% less time per pass than the next best (ZCode)

<p align="center">
  <picture>
    <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/score-portrait-en-dark.png">
    <source media="(max-width: 600px) and (prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/score-portrait-en-light.png">
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/score-en-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/score-en-light.png">
    <img alt="FrontierHarness Arena Lite. pi-prime passed 92% at 6m 50s per pass. The fastest baseline was ZCode at 16m 45s. OpenCode v2 had the highest baseline pass rate at 89%." src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/score-en-light.png">
  </picture>
</p>

### 12% lower cost per pass than the next best (OpenCode v1)

<p align="center">
  <picture>
    <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/cost-portrait-en-dark.png">
    <source media="(max-width: 600px) and (prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/cost-portrait-en-light.png">
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/cost-en-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/cost-en-light.png">
    <img alt="Pass rate against cost per pass. pi-prime reached 92% at 4.02¢. The three baselines on the Pareto frontier were OpenCode v1 at 80% and 4.56¢, ZCode at 88% and 4.95¢, and OpenCode v2 at 89% and 5.63¢." src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/cost-en-light.png">
  </picture>
</p>

> \* DeepSeek-V4.1-Flash-1017

## Core Features

<details>
<summary><strong>Persistent Rust Terminal &amp; High-Speed Filesystem</strong> — survives <code>/reload</code>, search &amp; listing up to 91.5× faster</summary>

**Persistent Rust Terminal**: A persistent Rust daemon holds cross-platform PTY / ConPTY sessions so dev servers, interactive sessions, and full logs stay intact across `/reload`, ready to reattach with `/terminal`.

To keep a service running after you quit Pi, run its normal foreground command with `detach=true` in `exec_command`. If it outlives its session, Pi shows one reminder on the next interactive startup. Use `/terminal detached` to review the process and its log path. Pi stops the process tree only after you confirm.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/persistent-terminal-en-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/persistent-terminal-en-light.png">
    <img alt="Persistent Rust Terminal diagram: when Pi runs /reload, the underlying Rust daemon and PTY / ConPTY session stay alive without interruption and reattach via /terminal." src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/persistent-terminal-en-light.png">
  </picture>
</p>

**High-Speed Filesystem**: Common searches, directory listings, and simple commands transparently take native Rust fast paths (including NTFS MFT / USN and unprivileged parallel queries on Windows) instead of spawning a shell every time.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/fast-filesystem-en-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/fast-filesystem-en-light.png">
    <img alt="High-Speed Filesystem benchmark chart comparing median latency across 5 warm runs on microsoft/vscode (22401 files): Windows list all files 66.98 ms vs Codex CLI 6126.02 ms (91.5x); Windows exact search 17.47 ms vs Codex CLI 759.09 ms (43.5x); macOS recursive grep 267.30 ms vs Codex CLI 3572.14 ms (13.4x); Linux exact search 7.68 ms vs Claude Code 102.33 ms (13.3x)." src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/fast-filesystem-en-light.png">
  </picture>
</p>

[See full high-speed filesystem benchmark breakdown →](https://github.com/l1ngzi/pi-prime/blob/main/docs/filesystem-benchmark.md)

</details>

<details>
<summary><strong>Smart Fold</strong> — folds passing tests &amp; spam logs, cutting 1000 tests from ~10700 tokens to under 300</summary>

Automatically folds passing test runs, repeated polling frames, and progress-bar redraws before output reaches the model, keeping failures front and center while preserving full raw logs on disk (expandable anytime in the TUI with `Ctrl+O`).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/smart-fold-en-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/smart-fold-en-light.png">
    <img alt="Smart Fold diagram: when 1 test fails out of 1000, roughly 10700 tokens of raw log collapse into 3 lines (~266 tokens, -97%) sent to the model." src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/smart-fold-en-light.png">
  </picture>
</p>

- **Tests, polls & progress bars**: Collapses repetitive passing entries and poll-loop updates; a 5000-redraw progress bar sends just **75 B** to the model (vs 2235–2263 B in Claude Code and 10213 B in Codex CLI).
- **Source on failure**: Build, typecheck, and test failures automatically attach nearby source lines, saving a follow-up read turn.

</details>

<details>
<summary><strong>Smart Edit</strong> — paired with Smart Read for line anchors, range edits, and single-step retries</summary>

`read` and `edit` share read-range fingerprints and line anchors within the active session branch: read a clean slice first, then rewrite long blocks accurately without echoing full spans or resending failed batches.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/smart-edit-en-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/smart-edit-en-light.png">
    <img alt="Smart Edit diagram showing Smart Read returning a clean atLine/oldText slice via forEdit and tracking read fingerprints, feeding into Smart Edit with atLine pinning, through start/end range replacement, and retry ID batch recovery." src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/smart-edit-en-light.png">
  </picture>
</p>

- **Smart Read anchors**: `forEdit: true` returns a clean `{ atLine, oldText }` slice with zero pagination noise while tracking verified read ranges and UTF-8 safety.
- **Smart Edit precision**: Disambiguate duplicate matches with `atLine`, replace long read spans via `oldText` + `through` without echoing the body, receive minimal distinguishing candidates on ambiguity, and patch single failed batch items with a `retry` ID and corrected line number.

</details>

<details>
<summary><strong>Compact &amp; Recall</strong> — structured handoffs, persistent user constraints, and on-demand verbatim recall</summary>

Ordinary compaction is a one-way lossy summary that drops hard constraints and exact details after a few rounds. `pi-prime` pairs structured working-state handoffs with numbered constraint memory and on-demand branch recall so long sessions stay sharp.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/compact-recall-en-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/compact-recall-en-light.png">
    <img alt="Compact & Recall diagram showing a long session branch compacting into a structured summary plus numbered remember/forget constraints, while session_recall auto-enables after compaction to recover exact quotes on demand." src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/compact-recall-en-light.png">
  </picture>
</p>

- **Constraints survive repeated compactions**: Structured `summary` + `remember / forget` tracks numbered user rules across compactions, retiring them only when you supersede them.
- **Zero overhead until needed**: `session_recall` stays hidden before compaction and activates automatically once a branch compacts—searching by keyword, role, failed tool receipt, or citation (`[@n]`); optionally configurable with a dedicated compaction model.

</details>

<details>
<summary><strong>Isolated Code Review (<code>/review</code>)</strong> — no main chat history, verified in a temporary Git copy</summary>

```text
/review                                                 # Review staged, unstaged, and untracked changes
/review Check whether the last commit broke pagination  # Target a specific goal (works on a clean tree too)
/review --model=provider/model:high Check edge cases    # Override reviewer model & reasoning level once
/review cancel                                          # Stop an active review (or press Esc)
```

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/isolated-review-en-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/isolated-review-en-light.png">
    <img alt="Isolated Code Review diagram: /review forks a clean reviewer session with no shared chat history, tests changes inside a temporary Git copy, and merges back a file-and-line report to the main session." src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/isolated-review-en-light.png">
  </picture>
</p>

- **Context & workspace isolation**: The reviewer never sees the main chat log and runs tests inside a disposable Git copy without touching your working tree; if your workspace changes mid-review, the host flags a re-review.
- **Flexible entry & safe scope**: Invoke manually via `/review` or let the main agent call `review`; pin a dedicated model with `PI_PRIME_REVIEW_MODEL`. Requesting a review never authorizes silent code edits.

</details>

<details>
<summary><strong>TUI &amp; Runtime Polish</strong> — upgraded <code>/model</code> picker, live TPS, TUI secret redaction, and prompt caching</summary>

Everyday TUI ergonomics and provider-level runtime details sharpened out of the box without getting in the way of your workflow.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/model-picker-dark.gif">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/model-picker-light.gif">
    <img alt="Searching and favoriting models in Pi, setting reasoning level to high, and reordering favorites to the top." src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/model-picker-light.gif">
  </picture>
</p>

Run `/model` and start typing to fuzzy-search across all providers:

| Key | Action |
|---|---|
| `Enter` | Switch to the selected model |
| `Ctrl+S` | Save as default model (default keybinding) |
| `Ctrl+D` | Toggle favorite on the current model |
| `→` / `↑↓` / `←` | On a favorite, press `→` for reasoning level, `↑↓` to adjust, `←` to return |
| `Alt+↑` / `Alt+↓` | Reorder favorites (drag reordering also supported) |
| `Esc` | Go back or close the picker |

- **Live TPS footer**: Native footer estimates streamed tokens per second across text, thinking, and tool calls with separate CJK and ASCII heuristics.
- **Display-layer TUI redaction**: Automatically masks API keys, JWTs, private keys, and sensitive environment values on screen during screen sharing or recording—without altering model inputs or on-disk logs.
- **Code Mode & provider hardening**: Scripts running past 12 seconds auto-background with `job_id` retrieval/cancel, dynamic tool discovery, and QuickJS line-accurate errors; includes OpenRouter transient `402` retries, Gemini prompt-prefix cache reuse (98.44% cache hit rate on Arena Lite), and Linux cgroup limit awareness.

</details>

<details>
<summary><strong>Harness Instructions &amp; Prompt Engineering</strong> — lean, high-signal guidelines specifically tuned for GPT-6.2 Sol, GPT-6.2 Astra, and Gemini 4 Neon</summary>

`pi-prime`'s harness instructions and prompt engineering are specifically tuned for **GPT-6.2 Sol**, **GPT-6.2 Astra**, and **Gemini 4 Neon** (as well as newer GPT-6 and Gemini 4 generation models), trading bloated multi-thousand-token checklists for a few high-signal engineering principles:

- **Three core guidelines**: Injects only three compact rules—deliver the intended result within authorized scope, reason from evidence and test competing explanations when stuck, and verify end-to-end at the real entry point—leaving context space for your codebase.
- **Model-aware tool routing**: Automatically enables Code Mode `only` for GPT models to cut round trips, while keeping both direct tool calls and Code Mode available for other providers (Gemini, Claude, DeepSeek, etc.), which also performs strongly across other modern reasoning models as shown on Arena Lite.
- **Low-intrusion &amp; extensible**: Never locks down your prompts—layer your own project instructions or custom extensions on top anytime; for older models with weaker instruction following, consider adding more explicit step-by-step guardrails.

> \* Note: These instructions optimize for real-world engineering rather than benchmark shortcuts—passing checks is only the floor, alongside sound architecture, maintainability, and human-friendly code quality. Daily tasks may occasionally take more time or tokens (even though pi-prime still led Arena Lite on both cost and speed).

</details>

## Installation & Updates

<details>
<summary><strong>Requirements, try once, and updates</strong> — Node.js 22.19+, PowerShell 7 on Windows, optional NTFS indexing service</summary>

Requires the latest stable [Pi](https://pi.dev) and Node.js 22.19.0 or newer. Windows requires PowerShell 7 (`pwsh`); Linux and macOS use `bash`.

```bash
pi install npm:pi-prime                # Install the extension
pi -e npm:pi-prime                     # Try once without installing
pi update --extension npm:pi-prime     # Update the extension
```

On Windows, the first interactive start may prompt UAC approval for the optional read-only NTFS indexing service; declining keeps unprivileged parallel directory queries working normally.

</details>

---

[Changelog](https://github.com/l1ngzi/pi-prime/blob/main/CHANGELOG.md) · [Apache-2.0](https://github.com/l1ngzi/pi-prime/blob/main/LICENSE) · [Notices](https://github.com/l1ngzi/pi-prime/blob/main/NOTICE) · [Third-party licenses](https://github.com/l1ngzi/pi-prime/blob/main/THIRD-PARTY-NOTICES.txt)
