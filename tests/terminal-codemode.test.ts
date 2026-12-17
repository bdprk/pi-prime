import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { createAgentSession, createCodemodeExtension, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createTerminalWorkspace, node } from "./terminal-helpers.ts";

const { cwd } = await createTerminalWorkspace();

test("real agent loop yields long codemode polling scripts to background, collects 42 via handle, and honors explicit yield_time_ms", { timeout: 90_000 }, async t => {
  const agentDir = join(cwd, "agent-bg");
  const settingsManager = SettingsManager.inMemory({ defaultTools: ["read", "edit", "write", "bash", "powershell", "codemode"], extensions: ["-builtin:codemode"] });
  const loader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager,
    additionalExtensionPaths: [fileURLToPath(new URL("../", import.meta.url))],
    extensionFactories: [{ name: "codemode", factory: createCodemodeExtension(), builtin: true, replaceable: true }],
    noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
  });
  await loader.reload();
  const model = { provider: "test", api: "openai-completions" as const, id: "gpt-bg-loop-test", name: "BG loop test",
    baseUrl: "http://127.0.0.1", reasoning: false, input: ["text" as const], contextWindow: 8192, maxTokens: 1024,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const { session } = await createAgentSession({ cwd, agentDir, settingsManager, resourceLoader: loader, sessionManager: SessionManager.inMemory(cwd), model });
  const errors: unknown[] = [];
  const makeReply = (content: AssistantMessage["content"], stopReason: "toolUse" | "stop") => {
    const message: AssistantMessage = {
      role: "assistant", api: model.api, provider: model.provider, model: model.id,
      content, stopReason, timestamp: Date.now(),
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "done", reason: stopReason, message });
    return stream;
  };
  const pollingScript = [
    `let r = await tools.exec_command({ cmd: ${JSON.stringify(node("setTimeout(() => console.log(42), 14000)"))} });`,
    "while (r.session_id !== undefined) {",
    "  r = await tools.terminal_io({ session_id: r.session_id });",
    "}",
    "text(r.output);",
  ].join("\n");
  try {
    await session.bindExtensions({ onError: error => errors.push(error) });
    session.agent.getApiKey = () => "offline-test";

    // 1. Default foreground wait on a 14s polling loop: model regains control around ~12s with a handle,
    // does other work in between, then collects the final output "42".
    let turn = 0;
    let t0 = 0;
    let tYield = 0;
    let jobId = "";
    let collectedText = "";
    let sideWorkText = "";
    session.agent.streamFunction = (_m, context) => {
      turn++;
      if (turn === 1) {
        t0 = performance.now();
        return makeReply([{ type: "toolCall", id: "bg-start", name: "codemode", arguments: { code: pollingScript } }], "toolUse");
      }
      const lastTool = [...context.messages].reverse().find(m => m.role === "toolResult");
      const lastText = lastTool && lastTool.role === "toolResult"
        ? lastTool.content.filter(c => c.type === "text").map(c => c.text).join("\n")
        : "";
      if (turn === 2) {
        tYield = performance.now() - t0;
        assert.match(lastText, /Script running in background/);
        const match = /job_id=(cm_\d+)/.exec(lastText);
        assert.ok(match, lastText);
        jobId = match[1]!;
        assert.ok(lastText.includes(`// @options: {"job_id": "${jobId}"`), lastText);
        // Do unrelated work while the original script continues in the background.
        return makeReply([{ type: "toolCall", id: "side-work", name: "codemode", arguments: { code: 'return "SIDE_OK";' } }], "toolUse");
      }
      if (turn === 3) {
        sideWorkText = lastText;
        assert.match(sideWorkText, /SIDE_OK/);
        return makeReply([{
          type: "toolCall",
          id: "bg-collect",
          name: "codemode",
          arguments: { code: `// @options: {"job_id": ${JSON.stringify(jobId)}, "yield_time_ms": 12000}\n// wait` },
        }], "toolUse");
      }
      if (turn === 4) {
        collectedText = lastText;
        assert.match(collectedText, /^Script completed\n/);
        assert.match(collectedText, /\b42\b/);
        // Duplicate collect must return a clean tombstone without failing.
        return makeReply([{
          type: "toolCall",
          id: "bg-dup",
          name: "codemode",
          arguments: { code: `// @options: {"job_id": ${JSON.stringify(jobId)}}\n// wait` },
        }], "toolUse");
      }
      assert.match(lastText, /already completed/);
      return makeReply([{ type: "text", text: "collected 42" }], "stop");
    };
    await session.agent.prompt("Run 14s loop with default foreground wait.");
    assert.equal(turn, 5);
    assert.ok(tYield >= 11_000 && tYield < 13_800, `expected foreground yield near 12s before 14s completion, got ${(tYield / 1000).toFixed(2)}s`);
    t.diagnostic(`Default codemode foreground yield: ${(tYield / 1000).toFixed(2)}s (job_id=${jobId})`);

    // 2. Single exec_command without a polling loop still finishes its 10s wait cleanly without spuriously backgrounding.
    let singleTurn = 0;
    let singleText = "";
    let singleSessionId = 0;
    session.agent.streamFunction = (_m, context) => {
      singleTurn++;
      if (singleTurn === 1) {
        return makeReply([{
          type: "toolCall",
          id: "single-exec",
          name: "codemode",
          arguments: { code: `const r = await tools.exec_command({ cmd: ${JSON.stringify(node("setTimeout(() => console.log(42), 14000)"))} }); text(r);` },
        }], "toolUse");
      }
      const lastTool = [...context.messages].reverse().find(m => m.role === "toolResult");
      singleText = lastTool && lastTool.role === "toolResult"
        ? lastTool.content.filter(c => c.type === "text").map(c => c.text).join("\n")
        : "";
      if (singleTurn === 2) {
        assert.match(singleText, /^Script completed\n/, singleText);
        assert.doesNotMatch(singleText, /Script running in background/, singleText);
        const sid = /"session_id":(\d+)/.exec(singleText)?.[1];
        assert.ok(sid, singleText);
        singleSessionId = Number(sid);
        return makeReply([{
          type: "toolCall",
          id: "single-close",
          name: "codemode",
          arguments: { code: `await tools.terminal_sessions({ action: "close", session_id: ${singleSessionId} }); return "closed";` },
        }], "toolUse");
      }
      return makeReply([{ type: "text", text: "closed" }], "stop");
    };
    await session.agent.prompt("Run single exec_command in codemode.");
    assert.equal(singleTurn, 3);

    // 3. Explicit extended yield_time_ms returns the final output 42 directly in one turn.
    let extTurn = 0;
    let extStart = 0;
    let extElapsed = 0;
    session.agent.streamFunction = (_m, context) => {
      extTurn++;
      if (extTurn === 1) {
        extStart = performance.now();
        return makeReply([{
          type: "toolCall",
          id: "ext-wait",
          name: "codemode",
          arguments: { code: `// @options: {"yield_time_ms": 20000}\n${pollingScript}` },
        }], "toolUse");
      }
      extElapsed = performance.now() - extStart;
      const lastTool = [...context.messages].reverse().find(m => m.role === "toolResult");
      const text = lastTool && lastTool.role === "toolResult"
        ? lastTool.content.filter(c => c.type === "text").map(c => c.text).join("\n")
        : "";
      assert.match(text, /^Script completed\n/, text);
      assert.match(text, /\b42\b/, text);
      assert.doesNotMatch(text, /Script running in background/, text);
      return makeReply([{ type: "text", text: "direct 42" }], "stop");
    };
    await session.agent.prompt("Run 14s loop with explicit 20s foreground wait.");
    assert.equal(extTurn, 2);
    assert.ok(extElapsed >= 13_500 && extElapsed < 20_000, `expected direct completion around 14s, got ${(extElapsed / 1000).toFixed(2)}s`);
    t.diagnostic(`Explicit 20s foreground wait completed directly in ${(extElapsed / 1000).toFixed(2)}s`);
    assert.deepEqual(errors, []);
  } finally {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
  }
});
