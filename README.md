# pi-prime (π′)

**English** · [简体中文](https://github.com/l1ngzi/pi-prime/blob/main/docs/README.zh-CN.md)

**A Rust + TypeScript upgrade for [Pi](https://pi.dev) with independent code review and zero runtime npm dependencies.**

**70.6% pass rate** vs. 61.3% stock Pi (`#1 of 22`, `-41%` cost/pass vs. Claude Code) · **29/29** vs. Claude Code & **20/21** vs. Codex CLI on 3-OS public CI.

```bash
pi install npm:pi-prime
```

<p align="left">
  <img alt="pi-prime (π′) letterpress cover" src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/pi-prime-masthead.jpg" width="680">
</p>

> **Design principle** — Keep everyday work in one session. When you or the agent asks for a [second opinion](#independent-review), a separate reviewer checks the code and brings its findings back to that session.

---

## Same-Model Benchmark (Frontier Harness v1.1)

Evaluated on **[Frontier Harness v1.1](https://frontierharness.org)** (`62` terminal tasks × `4` runs = `248` trials, `deepseek-flash`, `thinking: max`). With nothing bolted on, `pi-prime` reaches **70.6%** (`175/248`, **+9.3 pp** over stock Pi), the **lowest cost per solved task** (`$0.169`, **-41%** vs. Claude Code), **99.2%** prompt cache hit (`#1`), and **71% fewer timeouts** (`7` vs. `24`).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/frontier-harness-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/frontier-harness-light.png">
    <img alt="Frontier Harness v1.1 Pareto chart: pi-prime vs 21 official harnesses" src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/frontier-harness-light.png" width="100%">
  </picture>
</p>

<details>
<summary>Leaderboard table &amp; evaluation methodology</summary>

| Harness | Pass Rate (`n=248`) | Cost / Trial | Cost / Pass | Timeouts |
|---|---:|---:|---:|---:|
| **`pi-prime`** | **70.6%** (175/248)<sup>1</sup> | $0.119 | **$0.169** | **7** |
| ZCode *(#1 official)* | 69.0% (171/248) | $0.153 | $0.222 | 16 |
| Claude Code *(#2 official)* | 68.1% (169/248) | $0.194 | $0.285 | 23 |
| Codex CLI *(#3 official)* | 67.3% (167/248) | $0.160 | $0.237 | 14 |
| Pi *(stock, #14 official)* | 61.3% (152/248) | $0.129 | $0.210 | 24 |
| OpenCode *(#15, lowest $/trial)* | 61.3% (152/248) | **$0.108** | $0.177 | 17 |

- **Suite & model**: `frontier-harness-eval@v1.1.0` (45 TB-2.1 + 17 TB-4 tasks × 4 runs = 248 trials), `deepseek-flash` (`thinking: max`), `web_tools: false`, `computer_use: false`.
- **Subset & cache**: **87.2%** on TB-2.1 (`157/180` vs. stock Pi `77.2%`), **26.5%** on TB-4 (`18/68` vs. `19.1%`), **99.2%** prompt cache hit (`#1` of 22).
- **Pricing**: Repriced at Frontier Harness public rates (`$0.30/M` uncached input, `$0.007/M` cached input, `$1.20/M` output) against the Nov 2026 official 21-harness snapshot.
- **Conservative scoring (<sup>1</sup>)**: Includes 2 Modal sandbox OOMs scored as `0` (`71.1%`, `175/246` excluding OOMs). Evaluated pre-rename as `better-pi` on Pi 1.5.2 (stock Pi snapshot ran Pi 1.4.0).

</details>

---

## 3-OS Public CI Comparison (vs. Claude Code & Codex CLI)

Measured on public GitHub Actions runners (`windows-latest`, `ubuntu-latest`, `macos-latest`) over `microsoft/vscode` (`22401` tracked files), running unmodified published npm releases in a symmetric localhost mock-LLM loop (fastest zero-sandbox / zero-prompt modes, median of 5 warm turns, `0` errors).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/harness-compare-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/harness-compare-light.png">
    <img alt="pi-prime vs Claude Code and Codex CLI 3-OS public GitHub Actions benchmark" src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/harness-compare-light.png" width="100%">
  </picture>
</p>

| Baseline | 3-OS Public CI Result | Highlights | Proof |
|---|---|---|---|
| **Claude Code** `2.1.337` | **29/29 undefeated** | Up to **37.3×** vs. native `Grep`, **25.0×** vs. native `Glob`, **30×** less `\r` output noise | [Run 48348955690](https://github.com/l1ngzi/pi-prime/actions/runs/48348955690) |
| **Codex CLI** `0.175.0` | **20/21 faster** | Up to **91.5×** Win / **13.8×** macOS / **11.5×** Linux · **136×** less `\r` noise *(honest macOS `du` tie: `0.9×`, 139 vs 130 ms)* | [Run 48348955690](https://github.com/l1ngzi/pi-prime/actions/runs/48348955690) |
| **Native OS Shells** (`pwsh` / `bash`) | **26/26 faster** | Up to **219×** Win / **79.3×** Linux / **42.9×** macOS · 100% exit-code & line-count parity · `1.8 ms` TUI secret masking (`0` leaks) | [Run 48332582230](https://github.com/l1ngzi/pi-prime/actions/runs/48332582230) |

<details>
<summary>Measurement protocol &amp; workflow files</summary>

- **Head-to-head workflow** ([`.github/workflows/benchmark-harnesses.yml`](.github/workflows/benchmark-harnesses.yml)): Installs `pi-prime@0.1.20`, `@openai/codex@0.175.0` (`--dangerously-bypass-approvals-and-sandbox`), and `@anthropic-ai/claude-code@2.1.337` (`--dangerously-skip-permissions --tools Bash,Grep,Glob`) fresh from npm. Each workload runs in an isolated session (1 warmup + 5 timed turns) over a 0.2 ms localhost mock server.
- **Progress-bar `\r` noise (5000 redraws, 270 KB raw stdout)**: `pi-prime` returns **75 B** (`~19` tokens) cleanly vs. Claude Code **2235–2263 B** (spills 265 KB to disk) vs. Codex CLI **10213 B** (dumps raw `\r` redraws and triggers 67733-token truncation).
- **Shell fast-path workflow** ([`.github/workflows/benchmark.yml`](.github/workflows/benchmark.yml)): Compares identical shell commands against native `pwsh` / `bash` / `grep` / `find` / `du` / `rg`, verifying full exit-code and line-count parity (including spilled logs) plus live TUI secret redaction (`1.78–2.46 ms` for 49 KB / 200 API keys + 200 JWTs, `0` leaks).

</details>

---

## What pi-prime adds

| Layer | What changes in real tasks |
|---|---|
| **[Independent review](#independent-review)** | Run `/review` to check pending changes, or name a commit or range. A reviewer can test in a disposable Git copy and report findings with file and line references. |
| **Persistent Terminal** | Rust ConPTY / PTY sessions survive `/reload`. Searches, directory listings and simple commands use native fast paths, including Windows `$MFT` and USN indexing. The terminal folds repetitive output, keeps full logs and can show nearby source lines when checks fail. |
| **Lossless File I/O** | Exact edits preserve mixed line endings and UTF-8 BOMs. Use `atLine` to distinguish repeated text, `through` to replace a block you have read and `retry` to correct one failed item in a batch. |
| **Adaptive Code Mode & Tool Search** | Drop-in replacement for built-in `codemode` & `tool-search`: routes GPT models to `codemode: only`, keeps native tools for other models, bounds foreground waits (12 s default) with resumable background `job_id` handles, and adds QuickJS line-mapped errors and nested-call recovery logs. |
| **Lean Compaction & Session Recall** | Handoffs preserve the goal, decisions and next step. `session_recall` can recover saved instructions, find original passages and filter tool results by name or outcome on the current branch. |
| **Providers & Prompt Caching** | cgroup-aware CPU/memory hints, OpenRouter Claude inline-tool & transient `402` retry fixes, full coexistence with Pi's built-in `google-ai-ultra` sign-in, and API-key Gemini Interactions caching (`tools`/`system_instruction` frozen across `tool_search`, `system_input`, `/resume`, and dropped streams). |
| **TUI & Live Secret Redaction** | Upgraded `/model` (`Ctrl+L`) with global search, Pi `rank`/`label` support, favorites, reordering, and per-model thinking persistence, live `≈ tok/s` footer, and display-only secret redaction (keys, JWTs, PEMs, credentials) without mutating model inputs or logs. |

<details>
<summary>Edit long blocks and correct a failed batch</summary>

Once `read` has covered a block, `edit` can replace it from the exact opening `oldText` through the exact closing `through`, including both. The opening must be unique in the file and the closing unique after it. Omit `atLine`. For example, after reading the full section, remove it with a single replacement.

```js
await tools.edit({ path: "config.ini", edits: [{ oldText: "[legacy]\n", through: "# end legacy\n", newText: "" }] })
```

Pi-prime keeps a bounded set of fingerprints of recent reads in memory. A read counts only when Pi delivers the original text and structured value after the extension hooks run. If the reads have gaps, their bytes changed, or the session switched branches or compacted, read the indicated range again. Short literal edits need no previous read.

With `forEdit: true`, `read` returns `{ atLine, oldText }` without paging notices. This example changes only lines 80–199, even if the same text appears elsewhere.

```js
const path = "src/example.ts"
const block = await tools.read({ path, offset: 80, limit: 120, forEdit: true })
await tools.edit({ path, edits: [{ ...block, newText: block.oldText.replaceAll("legacyApi", "modernApi") }] })
```

`limit` is a maximum. The range can end at EOF. If the selection exceeds the read limits or cannot be decoded losslessly as UTF-8, the call fails. Use the same path for both calls. `forEdit` leaves the final line break on disk unless the selection ends in a blank line. Use an ordinary read without `limit` to verify the final newline. `edit` checks the original text at that position before writing.

If `oldText` matches multiple locations and you omit `atLine`, the whole batch fails. The error can include up to five reusable blocks, one JSON object per line. Here the section headings distinguish two identical timeout settings.

```jsonl
{"atLine":1,"oldText":"[download]\ntimeout = 30"}
{"atLine":3,"oldText":"[login]\ntimeout = 30"}
```

Choose the intended block and keep its heading in `newText`. If the sections swap before you retry, the heading check catches it. Each block uses the fewest extra lines needed within two lines on each side. If the target is missing or unclear, read the surrounding lines first.

When one match in a batch fails, the error may include a retry ID for that item. If the original `oldText` was the complete line `timeout = 30` and you verified the intended line is 4, pass the ID and just the correction.

```js
await tools.edit({ path: "config.ini", retry: { id, atLine: 4 } })
```

Set `atLine` or `through` to switch between those modes. Other omitted fields keep their original values. If a new `oldText` already includes the saved closing text, specify `atLine` for complete lines, repeat `through` to select a later closing match, or resend the complete batch. The whole batch goes through permission checks and exact matching again. A different file or changed contents invalidate the retry. IDs are single-use and local to the current session branch. Pi-prime keeps up to eight failed batches (256 KiB each) in memory and clears them on compaction. Without an ID, resubmit the complete batch.

File tools validate UTF-8, check for UTF-16, NUL bytes and reserved Windows names, and support image `autoResize`. Paged reads show where to continue. Failed edits can suggest duplicate or near matches.

</details>

<details>
<summary>Source excerpts for failed checks</summary>

On a failed build, type check or test, `exec_command` and the final `write_stdin` poll can attach up to three nearby source excerpts (4 KiB total). This covers plain TypeScript diagnostics, JS stack frames, Rust test panics and single-line Rust compiler diagnostics. Excerpts show the current files. When the compiler printed a line, the text must still match. Expand a terminal card to see the excerpts.

Package scripts can report paths relative to the nearest `package.json`. Cargo can use a crate or workspace root. When more than one file matches or the command selects an unknown directory, pi-prime skips that relative path. Absolute paths inside the project can still provide excerpts. Rust warnings do not use up the excerpt budget.

Pi handles each excerpt as a nested `read` with the usual permission checks. These automatic reads do not count toward `through` edits. Only local project source files are eligible. Interactive sessions, interrupted commands, truncated results and status-only requests skip this step. Code Mode exposes the excerpts separately in `source_context`. The command’s `output`, exit status and logs stay intact.

</details>

<details>
<summary>View 6-upgrade visual overview poster (shareable 4:5 print)</summary>

<p align="center">
  <img alt="pi-prime 70.6% pass rate and six core upgrades poster" src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/pi-prime-upgrades-poster.png" width="520">
</p>

</details>

---

## Independent review

Run `/review` to check staged, unstaged and untracked changes for regressions. On a clean tree, name a target, for example `/review Check the last commit for pagination regressions`. The main agent can also call `review({ intent })`.

<details>
<summary>Review scope, model selection and saved sessions</summary>

One independent reviewer gets your request and a repository overview, without the parent chat. It can inspect history, write probes and run tests in a disposable Git copy. The parent receives the report with file and line references, chooses what to verify and responds within your request. Review alone grants no permission to fix files. Press Esc or use `/review cancel` to stop an interactive review. If the original checkout changes during review, run the review again.

- The reviewer inherits the current model and thinking level. Set `PI_PRIME_REVIEW_MODEL` to `provider/model:level` for both entry points, or use `/review --model=provider/model:level <goal>` once. Pi handles virtual model routing, transport and retries.
- MCP is off by default. `PI_PRIME_REVIEW_MCP` takes a comma-separated list of servers or exact `server/tool` pairs from the global Pi `mcp.json`. A server name allows all its exposed tools. Hidden tools stay hidden, including those hidden by wildcard rules.
- If a named comparison branch or tag moves, run the review again. The report includes the old and new object IDs for other refs that moved during review.
- The reviewer can start reasoning from the repository overview while Pi prepares the copy. All tools wait for verification. If preparation fails, the first model request may still count toward usage. HTTP-only MCP selections connect in the background, so their tools may appear after the first request. If any selected server uses stdio, Pi verifies the copy before starting MCP and the review.
- Long reviews use Pi's automatic compaction with the reviewer model. Each saved review has its own JSONL transcript under `reviews/<parent-session-id>/` in the parent's session directory. It may include source and command output. Keep session files outside the repository or ignored by Git. Review stops before the first model call if Git can see either session file. `--no-session` keeps reviews in memory.
- Use trusted repositories and providers. The copy borrows existing Git objects from the checkout and keeps working files, the index and refs private. Keep the source repository available during review. **Shell commands still run with your OS permissions.** Git-ignored dependencies may be absent. Links, populated submodules and special Git configurations can prevent preparation.

</details>

## Install & Configuration

- **Pi support** — We test and support only the latest stable Pi. This release targets `@earendil-works/pi-coding-agent` `1.10.0`. Run `pi update --self` to update Pi.
- **Requirements** — Node.js `>=22.19.0` · PowerShell 7 (`pwsh`) on Windows or `bash` on Linux/macOS. Rust/Cargo is optional. Prebuilt binaries ship for all 6 platforms with `SHA256SUMS.txt` verification.
- **Try once without editing settings** — `pi -e npm:pi-prime` · **Pin a release tag** — `pi install git:github.com/l1ngzi/pi-prime@v0.1.32`.
- **Silence replaced built-in notice**: Disable `codemode` and `tool-search` under **Built-in** in `pi config` (or add `"-builtin:codemode", "-builtin:tool-search"` to `extensions` in `~/.pi/agent/settings.json`).

<details>
<summary>Lean compaction config (`~/.pi/agent/pi-prime-compact.json`)</summary>

Pi's usual thresholds decide when compaction runs. By default `pi-prime` uses the active session model at `medium` thinking. To configure a dedicated compactor:

```json
{
  "provider": "openai",
  "model": "gpt-6.2-sol",
  "thinking": "medium"
}
```

Set `provider` and `model` together (`thinking`: `off` | `minimal` | `low` | `medium` | `high` | `xhigh` | `max`). Optional fields: `serviceTier` (e.g. `"ultrafast"`, `"flex"`), `openRouterRouting` (e.g. `{"zdr":true}`), or `"enabled": false` to revert to Pi's native compactor.

After compaction, `session_recall({query: '"Phase 2" tests', role: "user"})` gives the quoted phrase priority when locating a passage. Other keywords can still match. If a requirement and its examples appear in separate sections, one result can show both and mark the omitted character range. Open the original with `entryId` and the start of that range as `offset` to read what was skipped.

`session_recall({toolName: "edit", isError: true})` finds failed edits without relying on log wording. You can also filter by tool or outcome alone. Results count visible receipts on this branch. A single receipt can contain multiple matching nested calls. Pi records their status but may omit arguments or output. Use the returned offset to continue and `entryId` to open a receipt.

Use `session_recall({constraints: true})` to read saved user instructions. Search and tool filters work with the default handoff.

**Optional citations.** Add `"experiment": "references"` to the compaction config to let the compactor cite original entries when `session_recall` is available. A citation like `[@3]` opens on demand with `session_recall({ref: 3})` and can point to a section of a long Markdown request. Citation numbers stay stable on the current branch. If the source changes, search for the updated text.

</details>

<details>
<summary>Windows NTFS `$MFT` service (`pi-prime-fs-svc`)</summary>

On interactive Windows TUI startups, `pi-prime` automatically installs or upgrades its read-only NTFS `$MFT` + USN service (requesting UAC when needed; skipped in headless/RPC modes, never downgrades newer services, never touches services owned by another account). If you cancel UAC, unprivileged parallel `NtQueryDirectoryFile` queries remain active.

Disable auto-install in `~/.pi/agent/pi-prime-terminal.json` (or `PI_PRIME_TERMINAL_CONFIG`):

```json
{
  "mftService": false
}
```

Run `/terminal fs uninstall` to remove an installed service. By default the named pipe is locked to the installing Windows user at Medium+ integrity; pass `--strict-acl` or set `PI_PRIME_MFT_STRICT_ACL=1` for per-subdirectory ACL enforcement.

</details>

<details>
<summary>Environment variables (all optional)</summary>

| Variable | Purpose |
|---|---|
| `PI_PRIME_COMPACT_CONFIG` | Path to an alternate lean compaction JSON config file. |
| `PI_PRIME_REVIEW_MODEL` | Reviewer model and thinking level (`provider/model:level`). Defaults to the current selection. |
| `PI_PRIME_REVIEW_MCP` | Comma-separated global MCP server names or `server/tool` pairs for the reviewer. Off by default. |
| `PI_PRIME_TERMINAL_CONFIG` | Path to an alternate terminal JSON config file (`pi-prime-terminal.json`). |
| `PI_PRIME_MFT_SERVICE` | Set to `0` to disable automatic Windows `$MFT` service installation on startup. |
| `PI_PRIME_REDACT_TUI` | Set to `0` to disable live visual secret redaction in TUI tool outputs. |
| `PI_PRIME_FAST_PATH` | Set to `0` to disable transparent native shell fast-path acceleration inside `exec_command`. |
| `PI_PRIME_ARTIFACTS_DIR` | Directory for terminal logs and codemode recovery reports (reaped after 14 inactive days). |
| `PI_PRIME_TERMINAL_BIN` | Path to an existing `pi-prime-terminal` executable (skips download; fails if missing). |
| `PI_PRIME_RELEASE_BASE_URL` | Custom HTTPS release mirror (or loopback HTTP for local tests) with binaries & `SHA256SUMS.txt`. |
| `PI_PRIME_BUILD_FROM_SOURCE` | Set to `1` during install to skip prebuilt downloads and compile locally with Cargo. |
| `PI_PRIME_FORCE_INSTALL` | Set to `1` to bypass the installed binary version cache. |
| `PI_PRIME_SKIP_NATIVE_INSTALL` | Set to `1` to skip `postinstall` and keep Pi's built-in shell tools. |

</details>

<details>
<summary>pnpm, Bun, offline installs, and local development</summary>

If `pnpm` or `bun` skips dependency `postinstall` scripts, run the installer manually once:

```bash
node <package-dir>/scripts/install-native.mjs
```

Local development & verification:

```bash
git clone https://github.com/l1ngzi/pi-prime.git
cd pi-prime && npm install && pi install .
npm run check                                                   # TypeScript type-checking
cargo test --locked --manifest-path src/terminal/native/Cargo.toml
npm test                                                        # Rebuilds bin/ and runs the test suite
npm run test:differential                                       # Requires rg and fd on PATH
```

[CI](.github/workflows/ci.yml) compares accelerated commands with installed tools on Windows, Linux, and macOS. Run CI manually for the larger set of flag combinations, or set `PI_PRIME_DIFFERENTIAL_FULL=1` locally before running `npm run test:differential`. Each test name is the command to reproduce.

Select `build_binaries` when running CI manually to build and verify all six release binaries without publishing. The same Mac runs the tests, packages the tested Apple Silicon binary, and cross-compiles the Intel binary.

</details>

---

[Changelog](CHANGELOG.md) · Licensed under [Apache-2.0](LICENSE) · Upstream attributions in [NOTICE](NOTICE) and [THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt) *(Windows terminal helper includes code derived from OpenAI Codex Apache-2.0 and WezTerm ConPTY MIT)*.
