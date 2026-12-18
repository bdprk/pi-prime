import http from "node:http";
import { spawn, execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { arch, cpus, homedir, platform } from "node:os";
import { join, relative } from "node:path";
import { performance } from "node:perf_hooks";
import { sample, summarize } from "./benchmark-results.mjs";

const tempDir = process.env.RUNNER_TEMP;
const benchPkg = join(tempDir, "bench-pkg");
const repoDir = join(tempDir, "vscode");
const isWin = process.platform === "win32";

const installedVersion = dir => JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version;
const piHost = join(benchPkg, "node_modules/@earendil-works/pi-coding-agent");
const piCli = join(piHost, "dist/bundle/cli.js");
const piPrimeEntry = join(benchPkg, "pi-prime-pkg");
const codexRoot = join(benchPkg, "node_modules/@openai/codex");
const claudeRoot = join(benchPkg, "node_modules/@anthropic-ai/claude-code");
const codexCli = join(codexRoot, "bin/codex.js");
const claudeExe = join(claudeRoot, "bin/claude.exe");

function safeRm(dir, parent = tempDir) {
  const local = relative(realpathSync(parent), realpathSync(dir));
  if (!/^(?:pi-agent-|claude-cfg-|run-)[a-zA-Z0-9]{6}$/.test(local)) throw Error("Unexpected benchmark directory");
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {}
}

function runRawShell(cmd, cwd = repoDir) {
  return new Promise((resolve, reject) => {
    const exe = isWin ? "pwsh" : "bash";
    const args = isWin ? ["-NoLogo", "-NoProfile", "-Command", cmd] : ["-lc", cmd];
    const child = spawn(exe, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    const chunks = [];
    child.stdout.on("data", c => chunks.push(c));
    child.stderr.on("data", c => chunks.push(c));
    child.on("error", reject);
    child.on("close", code => resolve({ code: code ?? -1, out: Buffer.concat(chunks).toString("utf8") }));
  });
}

// Warm OS page cache fairly for all harnesses
const revision = (...args) => execFileSync("git", ["rev-parse", ...args, "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();
const commit = revision("--short");
const corpusSha = revision();
await runRawShell(isWin ? "Get-ChildItem src -Recurse -File -Name | Out-Null" : "find src -type f >/dev/null 2>&1");
await runRawShell("rg -l 'registerAction2' src");

// Use the checked-out corpus as ground truth, outside every timing window.
const paths = (cmd, args) => new Set(execFileSync(cmd, args, { cwd: repoDir, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 })
  .split("\0").filter(Boolean).map(p => p.replaceAll("\\", "/")));
const tracked = paths("git", ["ls-files", "-z"]).size;
const corpus = {
  commit,
  files: paths("git", ["ls-files", "-z", "--", "src"]),
  matches: paths("rg", ["-l", "-0", "DisposableStore", "src"]),
  probe: paths("rg", ["-l", "-0", "workbench.action.toggleDevTools", "src"]),
};

// Both exec_command tools can yield a running session. Wait for completion
// with the same budget, measuring the actual response, including failures.
function inputFor(step) {
  return step.tool === "exec_command" ? { ...step.input, yield_time_ms: 30_000 } : step.input;
}

// Generic Anthropic-Messages mock server runner (used symmetrically for BOTH pi+pi-prime AND Claude Code)
async function runAnthropicHarness({ harnessName, spawnCmd, spawnArgs, envBuilder, steps, timeoutMs = 180_000 }) {
  let idx = 0;
  let tSent = 0;
  let turn0Bytes = 0;
  let turn0Tools = [];
  const records = [];
  let pendingWarmupDelay = 0;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.on("end", async () => {
      const tArrived = performance.now();
      const raw = Buffer.concat(chunks).toString("utf8");
      let body = {};
      try { body = JSON.parse(raw); } catch {}
      if (!req.url.includes("/messages")) {
        res.writeHead(200, { "Content-Type": "application/json", "Connection": "close" });
        res.end("{}");
        return;
      }
      const sendSSE = (blocks, stopReason) => {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "Connection": "close" });
        const sse = (ev, data) => res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
        sse("message_start", {
          type: "message_start",
          message: {
            id: `m_${idx}_${Math.random().toString(36).slice(2, 7)}`,
            type: "message",
            role: "assistant",
            model: body.model || "bench-model",
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 100, output_tokens: 1 },
          },
        });
        blocks.forEach((b, bi) => {
          if (b.type === "tool_use") {
            sse("content_block_start", { type: "content_block_start", index: bi, content_block: { type: "tool_use", id: b.id, name: b.name, input: {} } });
            sse("content_block_delta", { type: "content_block_delta", index: bi, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input) } });
            sse("content_block_stop", { type: "content_block_stop", index: bi });
          } else {
            sse("content_block_start", { type: "content_block_start", index: bi, content_block: { type: "text", text: "" } });
            sse("content_block_delta", { type: "content_block_delta", index: bi, delta: { type: "text_delta", text: b.text } });
            sse("content_block_stop", { type: "content_block_stop", index: bi });
          }
        });
        sse("message_delta", { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 10 } });
        sse("message_stop", { type: "message_stop" });
        res.end();
      };

      // Ignore non-tool side calls (e.g. Claude title/classifier calls)
      if (!Array.isArray(body.tools) || body.tools.length === 0) {
        sendSSE([{ type: "text", text: "ok" }], "end_turn");
        return;
      }

      if (idx === 0) {
        turn0Bytes = Buffer.byteLength(raw, "utf8");
        turn0Tools = body.tools.map(t => t.name);
      } else {
        const elapsed = tArrived - tSent;
        const prevStep = steps[idx - 1];
        const artifactRoot = harnessName === "pi-prime" ? env.PI_PRIME_ARTIFACTS_DIR : env.CLAUDE_CONFIG_DIR;
        const record = sample(harnessName, prevStep, idx, body, elapsed, corpus, artifactRoot);
        records.push(record);

        // Dynamic early-exit for pi-prime warm trigram polling probes
        if (prevStep.phase === "trigram_probe") {
          if (!record.error && elapsed < 40) {
            while (idx < steps.length && steps[idx].phase === "trigram_probe") idx++;
          } else {
            pendingWarmupDelay = 500;
          }
        }
      }

      if (pendingWarmupDelay > 0) {
        const d = pendingWarmupDelay;
        pendingWarmupDelay = 0;
        await new Promise(r => setTimeout(r, d));
      }

      if (idx < steps.length) {
        const step = steps[idx++];
        sendSSE([{ type: "tool_use", id: `toolu_${idx}`, name: step.tool, input: inputFor(step) }], "tool_use");
        tSent = performance.now();
      } else {
        sendSSE([{ type: "text", text: "done" }], "end_turn");
      }
    });
  });

  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const { env, cleanup } = envBuilder(port);

  const child = spawn(spawnCmd, spawnArgs(port), {
    cwd: repoDir,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.resume();
  let stderr = "";
  child.stderr.on("data", d => { stderr += d.toString("utf8"); });

  const timer = setTimeout(() => {
    console.error(`[TIMEOUT] ${harnessName} after ${timeoutMs}ms. stderr=${stderr.slice(-500)}`);
    child.kill("SIGKILL");
  }, timeoutMs);

  const code = await new Promise(r => child.once("error", e => { stderr += e.message; }).on("close", r));
  clearTimeout(timer);
  server.closeAllConnections();
  server.close();
  if (cleanup) cleanup();
  return { code, turn0Bytes, turn0Tools, steps, records, stderr };
}

// OpenAI Responses-API mock server runner (for real published @openai/codex)
async function runCodexSession({ steps, timeoutMs = 180_000 }) {
  let idx = 0;
  let tSent = 0;
  let turn0Bytes = 0;
  let turn0Tools = [];
  const records = [];

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => {
      const tArrived = performance.now();
      const raw = Buffer.concat(chunks).toString("utf8");
      let body = {};
      try { body = JSON.parse(raw); } catch {}
      if (idx === 0) {
        turn0Bytes = Buffer.byteLength(raw, "utf8");
        turn0Tools = (body.tools || []).map(t => t.name || t.type);
      } else {
        const elapsed = tArrived - tSent;
        records.push(sample("codex", steps[idx - 1], idx, body, elapsed, corpus));
      }

      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "Connection": "close" });
      const sse = (ev, data) => res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
      const respId = `resp_${idx}`;

      if (idx < steps.length) {
        const step = steps[idx++];
        const args = JSON.stringify(inputFor(step));
        const callId = `call_${idx}`;
        const itemId = `fc_${idx}`;
        sse("response.created", { type: "response.created", response: { id: respId, status: "in_progress" } });
        sse("response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { id: itemId, type: "function_call", call_id: callId, name: step.tool, arguments: "", status: "in_progress" } });
        sse("response.function_call_arguments.delta", { type: "response.function_call_arguments.delta", item_id: itemId, output_index: 0, delta: args });
        sse("response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { id: itemId, type: "function_call", call_id: callId, name: step.tool, arguments: args, status: "completed" } });
        sse("response.completed", {
          type: "response.completed",
          response: {
            id: respId,
            status: "completed",
            usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
            output: [{ id: itemId, type: "function_call", call_id: callId, name: step.tool, arguments: args, status: "completed" }],
          },
        });
        tSent = performance.now();
      } else {
        const msgItem = { id: "msg_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "done" }] };
        sse("response.created", { type: "response.created", response: { id: respId, status: "in_progress" } });
        sse("response.output_item.added", { type: "response.output_item.added", output_index: 0, item: msgItem });
        sse("response.output_text.delta", { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "done" });
        sse("response.output_item.done", { type: "response.output_item.done", output_index: 0, item: msgItem });
        sse("response.completed", {
          type: "response.completed",
          response: { id: respId, status: "completed", usage: { input_tokens: 100, output_tokens: 5, total_tokens: 105 }, output: [msgItem] },
        });
      }
      res.end();
    });
  });

  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  // Place CODEX_HOME under $HOME (not tempDir) so Codex helper aliases initialize cleanly
  const codexBase = join(homedir(), ".bench-codex-homes");
  mkdirSync(codexBase, { recursive: true });
  const codexHome = mkdtempSync(join(codexBase, "run-"));
  writeFileSync(join(codexHome, "config.toml"), [
    `model = "gpt-5.4"`,
    `model_provider = "bench"`,
    ``,
    `[model_providers.bench]`,
    `name = "Bench"`,
    `base_url = "http://127.0.0.1:${port}/v1"`,
    `env_key = "BENCH_API_KEY"`,
    `wire_api = "responses"`,
  ].join("\n"));

  const child = spawn(process.execPath, [
    codexCli,
    "--no-daemon",
    "exec",
    "--dangerously-bypass-approvals-and-sandbox",
    "--skip-git-repo-check",
    "--ephemeral",
    "bench",
  ], {
    cwd: repoDir,
    env: { ...process.env, CODEX_HOME: codexHome, BENCH_API_KEY: "bench-dummy-key" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.resume();
  let stderr = "";
  child.stderr.on("data", d => { stderr += d.toString("utf8"); });

  const timer = setTimeout(() => {
    console.error(`[TIMEOUT] codex after ${timeoutMs}ms. stderr=${stderr.slice(-500)}`);
    child.kill("SIGKILL");
  }, timeoutMs);

  const code = await new Promise(r => child.once("error", e => { stderr += e.message; }).on("close", r));
  clearTimeout(timer);
  server.closeAllConnections();
  server.close();
  safeRm(codexHome, codexBase);
  return { code, turn0Bytes, turn0Tools, steps, records, stderr };
}

function runPiPrimeSession(steps) {
  const agentDir = mkdtempSync(join(tempDir, "pi-agent-"));
  return runAnthropicHarness({
    harnessName: "pi-prime",
    spawnCmd: process.execPath,
    spawnArgs: () => [
      piCli,
      "-p",
      "--no-session",
      "--offline",
      "--no-extensions",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--no-context-files",
      "--no-mcp",
      "--agent-dir", agentDir,
      "-e", piPrimeEntry,
      "--provider", "bench",
      "--model", "bench-model",
      "bench",
    ],
    envBuilder: (port) => {
      writeFileSync(join(agentDir, "models.json"), JSON.stringify({
        providers: {
          bench: {
            baseUrl: `http://127.0.0.1:${port}`,
            api: "anthropic-messages",
            apiKey: "BENCH_API_KEY",
            models: [{ id: "bench-model", name: "Bench Model", reasoning: false, input: ["text"], contextWindow: 200000, maxTokens: 8192 }],
          },
        },
      }, null, 2));
      return {
        env: { ...process.env, BENCH_API_KEY: "bench-dummy-key", PI_PRIME_FAST_PATH: "1", PI_PRIME_ARTIFACTS_DIR: join(agentDir, "artifacts") },
        cleanup: () => safeRm(agentDir),
      };
    },
    steps,
  });
}

function runClaudeSession(steps) {
  const claudeCfg = mkdtempSync(join(tempDir, "claude-cfg-"));
  const gitBash = "C:\\Program Files\\Git\\bin\\bash.exe";
  return runAnthropicHarness({
    harnessName: "claude-code",
    spawnCmd: claudeExe,
    spawnArgs: () => [
      "-p", "bench",
      "--tools", "Bash,Grep,Glob",
      "--dangerously-skip-permissions",
      "--no-session-persistence",
      "--output-format", "text",
    ],
    envBuilder: (port) => ({
      env: {
        ...process.env,
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
        ANTHROPIC_API_KEY: "bench-dummy-key",
        CLAUDE_CONFIG_DIR: claudeCfg,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        DISABLE_TELEMETRY: "1",
        DISABLE_ERROR_REPORTING: "1",
        DISABLE_AUTOUPDATER: "1",
        ...(isWin && existsSync(gitBash) ? { CLAUDE_CODE_GIT_BASH_PATH: gitBash } : {}),
      },
      cleanup: () => safeRm(claudeCfg),
    }),
    steps,
  });
}

const ITERS = 5;
function makeSteps(tag, tool, input, iters = ITERS) {
  const arr = [{ tag, phase: "warmup", tool, input }];
  for (let i = 0; i < iters; i++) arr.push({ tag, phase: "timed", tool, input });
  return arr;
}

const pwshProgress = `node -e "for(let i=1;i<=5000;i++){process.stdout.write(String.fromCharCode(13)+'Compiling crate '+i+'/5000 ['+'#'.repeat(i%40)+'] '+(i/50).toFixed(1)+'%');} process.stdout.write(String.fromCharCode(10)+'Finished release build in 12.4s'+String.fromCharCode(10));"`;
const bashProgress = `node -e 'for(let i=1;i<=5000;i++){process.stdout.write("\\rCompiling crate "+i+"/5000 ["+"#".repeat(i%40)+"] "+(i/50).toFixed(1)+"%");} process.stdout.write("\\nFinished release build in 12.4s\\n");'`;

// Keep Claude's native search/list tools separate from shell commands.
const workloads = isWin
  ? [
      {
        id: "targeted_grep",
        label: "Targeted code search (rg -n / Claude Grep)",
        pi: { tool: "exec_command", input: { cmd: "rg -n 'workbench.action.toggleDevTools' src" }, warmTrigram: true },
        codex: { tool: "exec_command", input: { cmd: "rg -n 'workbench.action.toggleDevTools' src" } },
        claudeBash: { tool: "Bash", input: { command: "rg -n 'workbench.action.toggleDevTools' src" } },
        claudeNative: { tool: "Grep", input: { pattern: "workbench.action.toggleDevTools", path: "src", output_mode: "content", "-n": true } },
      },
      {
        id: "ubiquitous_grep",
        label: "Ubiquitous code search (rg -l / Claude Grep)",
        pi: { tool: "exec_command", input: { cmd: "rg -l 'DisposableStore' src" }, warmTrigram: true },
        codex: { tool: "exec_command", input: { cmd: "rg -l 'DisposableStore' src" } },
        claudeBash: { tool: "Bash", input: { command: "rg -l 'DisposableStore' src" } },
        claudeNative: { tool: "Grep", input: { pattern: "DisposableStore", path: "src", output_mode: "files_with_matches" } },
      },
      {
        id: "rg_files_early",
        label: "Early-stop file discovery (rg --files | head/Select -First 20 / Claude Glob)",
        pi: { tool: "exec_command", input: { cmd: "rg --files src | Select-Object -First 20" } },
        codex: { tool: "exec_command", input: { cmd: "rg --files src | Select-Object -First 20" } },
        claudeBash: { tool: "Bash", input: { command: "rg --files src | head -n 20" } },
        claudeNative: { tool: "Glob", input: { pattern: "**/*.ts", path: "src" } },
      },
      {
        id: "gci_early",
        label: "Early-stop tree list (GCI -Recurse | Select -First 20 / Bash find | head)",
        pi: { tool: "exec_command", input: { cmd: "Get-ChildItem src -Recurse -File -Name | Select-Object -First 20" } },
        codex: { tool: "exec_command", input: { cmd: "Get-ChildItem src -Recurse -File -Name | Select-Object -First 20" } },
        claudeBash: { tool: "Bash", input: { command: "find src -type f | head -n 20" } },
      },
      {
        id: "gci_full",
        label: "Full source listing (Get-ChildItem -Recurse -File -Name)",
        pi: { tool: "exec_command", input: { cmd: "Get-ChildItem src -Recurse -File -Name" } },
        codex: { tool: "exec_command", input: { cmd: "Get-ChildItem src -Recurse -File -Name" } },
        claudeBash: { tool: "Bash", input: { command: "find src -type f" } },
      },
      {
        id: "gci_format_table",
        label: "Typed PowerShell table (GCI | Select -First 40 | Format-Table)",
        pi: { tool: "exec_command", input: { cmd: "Get-ChildItem src -Recurse -File | Select-Object Parent, Name, LastWriteTime -First 40 | Format-Table -AutoSize" } },
        codex: { tool: "exec_command", input: { cmd: "Get-ChildItem src -Recurse -File | Select-Object Parent, Name, LastWriteTime -First 40 | Format-Table -AutoSize" } },
      },
      {
        id: "cli_git_rev",
        label: "Fast CLI round-trip (git rev-parse --short HEAD)",
        pi: { tool: "exec_command", input: { cmd: "git rev-parse --short HEAD" } },
        codex: { tool: "exec_command", input: { cmd: "git rev-parse --short HEAD" } },
        claudeBash: { tool: "Bash", input: { command: "git rev-parse --short HEAD" } },
      },
    ]
  : [
      {
        id: "targeted_grep",
        label: "Targeted code search (rg -n / Claude Grep)",
        pi: { tool: "exec_command", input: { cmd: "rg -n 'workbench.action.toggleDevTools' src" }, warmTrigram: true },
        codex: { tool: "exec_command", input: { cmd: "rg -n 'workbench.action.toggleDevTools' src" } },
        claudeBash: { tool: "Bash", input: { command: "rg -n 'workbench.action.toggleDevTools' src" } },
        claudeNative: { tool: "Grep", input: { pattern: "workbench.action.toggleDevTools", path: "src", output_mode: "content", "-n": true } },
      },
      {
        id: "ubiquitous_grep",
        label: "Ubiquitous code search (rg -l / Claude Grep)",
        pi: { tool: "exec_command", input: { cmd: "rg -l 'DisposableStore' src" }, warmTrigram: true },
        codex: { tool: "exec_command", input: { cmd: "rg -l 'DisposableStore' src" } },
        claudeBash: { tool: "Bash", input: { command: "rg -l 'DisposableStore' src" } },
        claudeNative: { tool: "Grep", input: { pattern: "DisposableStore", path: "src", output_mode: "files_with_matches" } },
      },
      {
        id: "find_head20",
        label: "Early-stop file discovery (find *.ts | head -n 20 / Claude Glob)",
        pi: { tool: "exec_command", input: { cmd: "find src -type f -name '*.ts' | head -n 20" } },
        codex: { tool: "exec_command", input: { cmd: "find src -type f -name '*.ts' | head -n 20" } },
        claudeBash: { tool: "Bash", input: { command: "find src -type f -name '*.ts' | head -n 20" } },
        claudeNative: { tool: "Glob", input: { pattern: "**/*.ts", path: "src" } },
      },
      {
        id: "rg_files_head20",
        label: "Early-stop ripgrep files (rg --files src | head -n 20)",
        pi: { tool: "exec_command", input: { cmd: "rg --files src | head -n 20" } },
        codex: { tool: "exec_command", input: { cmd: "rg --files src | head -n 20" } },
        claudeBash: { tool: "Bash", input: { command: "rg --files src | head -n 20" } },
      },
      {
        id: "grep_rn_ts",
        label: "Recursive grep (grep -rn 'registerAction2' src --include='*.ts')",
        pi: { tool: "exec_command", input: { cmd: "grep -rn 'registerAction2' src --include='*.ts'" } },
        codex: { tool: "exec_command", input: { cmd: "grep -rn 'registerAction2' src --include='*.ts'" } },
        claudeBash: { tool: "Bash", input: { command: "grep -rn 'registerAction2' src --include='*.ts'" } },
      },
      {
        id: "du_top10",
        label: "Subsystem disk usage (du -sh src/* | sort -hr | head -n 10)",
        pi: { tool: "exec_command", input: { cmd: "du -sh src/* | sort -hr | head -n 10" } },
        codex: { tool: "exec_command", input: { cmd: "du -sh src/* | sort -hr | head -n 10" } },
        claudeBash: { tool: "Bash", input: { command: "du -sh src/* | sort -hr | head -n 10" } },
      },
      {
        id: "cli_git_rev",
        label: "Fast CLI round-trip (git rev-parse --short HEAD)",
        pi: { tool: "exec_command", input: { cmd: "git rev-parse --short HEAD" } },
        codex: { tool: "exec_command", input: { cmd: "git rev-parse --short HEAD" } },
        claudeBash: { tool: "Bash", input: { command: "git rev-parse --short HEAD" } },
      },
    ];

// 1. Run pi-prime warm trigram workloads together in ONE warm session (targeted first, ubiquitous second)
const trigramSteps = [];
for (let i = 0; i < 40; i++) {
  trigramSteps.push({ tag: "warm_probe", phase: "trigram_probe", tool: "exec_command", input: { cmd: "rg -l 'workbench.action.toggleDevTools' src" } });
}
for (const w of workloads.filter(x => x.pi.warmTrigram)) {
  trigramSteps.push(...makeSteps(w.id, w.pi.tool, w.pi.input));
}
console.error("[RUN] pi-prime warm-trigram session...");
const piTrigramRes = await runPiPrimeSession(trigramSteps);
const warmProbes = piTrigramRes.records.filter(r => r.phase === "trigram_probe");
const trigramWarmMs = warmProbes.length && !warmProbes.some(r => r.error) ? warmProbes.at(-1).ms : null;

const piResults = {};
const codexResults = {};
const claudeBashResults = {};
const claudeNativeResults = {};

const payloadMeta = {
  pi_prime: { turn0_bytes: piTrigramRes.turn0Bytes, tool_count: piTrigramRes.turn0Tools.length, tools: piTrigramRes.turn0Tools },
  codex: null,
  claude_code: null,
};

for (const w of workloads) {
  console.error(`[RUN] workload=${w.id}`);
  if (w.pi.warmTrigram) {
    piResults[w.id] = summarize(piTrigramRes, w.id);
  } else {
    const r = await runPiPrimeSession(makeSteps(w.id, w.pi.tool, w.pi.input));
    piResults[w.id] = summarize(r, w.id);
  }

  if (w.codex) {
    const r = await runCodexSession({ steps: makeSteps(w.id, w.codex.tool, w.codex.input) });
    if (!payloadMeta.codex) payloadMeta.codex = { turn0_bytes: r.turn0Bytes, tool_count: r.turn0Tools.length, tools: r.turn0Tools };
    codexResults[w.id] = summarize(r, w.id);
  }

  if (w.claudeBash) {
    const r = await runClaudeSession(makeSteps(w.id, w.claudeBash.tool, w.claudeBash.input));
    if (!payloadMeta.claude_code) payloadMeta.claude_code = { turn0_bytes: r.turn0Bytes, tool_count: r.turn0Tools.length, tools: r.turn0Tools };
    claudeBashResults[w.id] = summarize(r, w.id);
  }

  if (w.claudeNative) {
    const r = await runClaudeSession(makeSteps(w.id, w.claudeNative.tool, w.claudeNative.input));
    claudeNativeResults[w.id] = summarize(r, w.id);
  }
}

// 2. Progress-bar \r noise comparison (exact tool_result bytes returned to LLM!)
console.error("[RUN] progress-bar noise comparison...");
const piProgRes = await runPiPrimeSession([{ tag: "prog", phase: "timed", tool: "exec_command", input: { cmd: isWin ? pwshProgress : bashProgress } }]);
const codexProgRes = await runCodexSession({ steps: [{ tag: "prog", phase: "timed", tool: "exec_command", input: { cmd: isWin ? pwshProgress : bashProgress } }] });
const claudeProgRes = await runClaudeSession([{ tag: "prog", phase: "timed", tool: "Bash", input: { command: bashProgress } }]);

const progressNoise = {
  pi_prime: summarize(piProgRes, "prog"),
  codex: summarize(codexProgRes, "prog"),
  claude_code: summarize(claudeProgRes, "prog"),
};

const rows = workloads.map(w => {
  const pi = piResults[w.id];
  const cx = codexResults[w.id] || null;
  const cb = claudeBashResults[w.id] || null;
  const cn = claudeNativeResults[w.id] || null;
  const ratio = other => other?.median_ms != null && pi?.median_ms > 0 ? Number((other.median_ms / pi.median_ms).toFixed(1)) : null;
  const groups = { pi, codex: cx, claude_bash: cb, claude_native: cn };
  return {
    id: w.id,
    label: w.label,
    pi_prime_ms: pi?.median_ms ?? null,
    codex_ms: cx?.median_ms ?? null,
    codex_internal_ms: cx?.internal_median_ms ?? null,
    claude_bash_ms: cb?.median_ms ?? null,
    claude_native_ms: cn?.median_ms ?? null,
    vs_codex: ratio(cx),
    vs_claude_bash: ratio(cb),
    vs_claude_native: ratio(cn),
    invalid: Object.fromEntries(Object.entries(groups).filter(([, g]) => g?.failures).map(([k, g]) => [k, g.failures])),
    out_bytes: {
      pi: pi?.out_bytes ?? null,
      codex: cx?.out_bytes ?? null,
      claude_bash: cb?.out_bytes ?? null,
      claude_native: cn?.out_bytes ?? null,
    },
    previews: {
      pi: pi?.preview ?? null,
      codex: cx?.preview ?? null,
      claude_bash: cb?.preview ?? null,
      claude_native: cn?.preview ?? null,
    },
  };
});

const report = {
  env: {
    runner: process.env.RUNNER_OS_NAME,
    platform: `${platform()}-${arch()}`,
    cpus: cpus().length,
    node: process.version,
    corpus: `microsoft/vscode@${commit} (${tracked} tracked files)`,
    corpus_sha: corpusSha,
    git_head: JSON.parse(readFileSync(join(piPrimeEntry, "package.json"), "utf8")).gitHead,
    versions: {
      pi: installedVersion(piHost),
      pi_prime: installedVersion(piPrimeEntry),
      codex: installedVersion(codexRoot),
      claude_code: installedVersion(claudeRoot),
    },
    trigram_warm_probe_ms: trigramWarmMs,
  },
  turn0_payload: payloadMeta,
  workloads: rows,
  progress_noise: progressNoise,
  warm_probes: warmProbes,
  samples: { pi: piResults, codex: codexResults, claude_bash: claudeBashResults, claude_native: claudeNativeResults },
};

writeFileSync(join(tempDir, "benchmark-harnesses.json"), JSON.stringify(report, null, 2) + "\n");
const { samples, warm_probes, ...summary } = report;
console.log(JSON.stringify(summary, null, 2));
for (const row of rows) {
  for (const key of Object.keys(row.invalid)) console.warn(`::warning::INVALID ${row.id} / ${key}. See sample artifact.`);
}
for (const [name, group] of Object.entries(progressNoise)) {
  if (group.failures) console.warn(`::warning::INVALID progress output / ${name}. See sample artifact.`);
}

if (process.env.GITHUB_STEP_SUMMARY) {
  const fmt = (r, key, ms, ratio) => {
    if (r.invalid[key]) return "**INVALID**";
    if (ms == null) return "—";
    return ms + " ms" + (ratio == null ? "" : " (**" + ratio + "×**)");
  };
  const mdRows = rows.map(r => [
    "", r.label.replaceAll("|", "\\|"), fmt(r, "pi", r.pi_prime_ms), fmt(r, "codex", r.codex_ms, r.vs_codex),
    fmt(r, "claude_bash", r.claude_bash_ms, r.vs_claude_bash), fmt(r, "claude_native", r.claude_native_ms, r.vs_claude_native), "",
  ].join(" | ")).join("\n");
  const noise = Object.entries(progressNoise).map(([name, g]) =>
    "- **" + name + "** " + (g.failures ? "**INVALID**" : `**${g.out_bytes} B** in ${g.median_ms} ms`)).join("\n");
  const md = [
    `## Head-to-Head Harness Comparison — ${report.env.runner} (\`${report.env.platform}\`, ${report.env.cpus} vCPU)`,
    `Node \`${report.env.node}\` · Pi \`${report.env.versions.pi}\``,
    `Corpus: \`${report.env.corpus}\` · \`pi-prime@${report.env.versions.pi_prime}\` vs \`@openai/codex@${report.env.versions.codex}\` vs \`@anthropic-ai/claude-code@${report.env.versions.claude_code}\``,
    `Local mock LLM · Matching tool ID, completed execution and checked output · Median of ${ITERS} warm runs`,
    "",
    `| Workload | pi-prime | Codex CLI (speedup) | Claude Code Bash (speedup) | Claude Code Native Tool (speedup) |`,
    `|---|---:|---:|---:|---:|`,
    mdRows,
    "",
    `### Progress-Bar \`\\r\` Noise (5000 redraws → actual \`tool_result\` sent to LLM)`,
    noise,
    "",
    `### Turn-0 Request Payload (System Prompt + Tool Schemas)`,
    `- **pi-prime**: **${payloadMeta.pi_prime?.turn0_bytes} B** (${payloadMeta.pi_prime?.tool_count} tools)`,
    `- **Codex CLI**: **${payloadMeta.codex?.turn0_bytes} B** (${payloadMeta.codex?.tool_count} tools)`,
    `- **Claude Code**: **${payloadMeta.claude_code?.turn0_bytes} B** (${payloadMeta.claude_code?.tool_count} tools)`,
    "",
    "INVALID excludes the whole group from comparisons. The JSON artifact includes samples and failure details.",
    "",
  ].join("\n");
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
}
