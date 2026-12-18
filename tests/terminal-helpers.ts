import assert from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, type TestContext } from "node:test";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import betterTerminal from "../src/terminal/index.ts";
import type { TerminalOutput, TerminalRuntime } from "../src/terminal/runtime.ts";

export const windows = process.platform === "win32";
export const shell = (powershell: string, bash: string) => windows ? powershell : bash;
export const quote = (text: string) => `'${text.replaceAll("'", windows ? "''" : "'\"'\"'")}'`;
export const node = (script: string) => `${windows ? "& " : ""}${quote(process.execPath)} -e ${quote(script)}`;
export const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    // A Linux PID may still be visible as a zombie (Z) or dead (X) during reaping.
    return process.platform !== "linux" || !/^\d+ \(.*\) [ZX] /s.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch { return false; }
};
export const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

// A yield can contain just the input echo, or no output while the process
// starts. Drain the same session without resending input or losing early bytes.
export async function collectSuccessfulOutput(runtime: TerminalRuntime, result: TerminalOutput) {
  let text = result.output;
  while (result.session_id !== undefined) {
    result = await runtime.write({ session_id: result.session_id });
    text += result.output;
  }
  assert.equal(result.exit_code, 0, text);
  return text;
}

export async function createTerminalWorkspace() {
  const cwd = realpathSync.native(await mkdtemp(join(tmpdir(), "pi-prime-terminal-中文 O'Brien-")));
  // Windows can report process exit before the shell's cwd lock is released.
  after(() => rm(cwd, { recursive: true, force: true, maxRetries: windows ? 3 : 0 }));

  async function start(runtime: TerminalRuntime, cmd: string, tty: boolean, marker = "READY"): Promise<TerminalOutput & { session_id: number }> {
    const controller = new AbortController();
    const output = await runtime.exec({ cmd, cwd, tty, yield_time_ms: 5000, signal: controller.signal, update: output => {
      if (output.output.includes(marker)) controller.abort();
    } });
    assert.equal(output.cancelled, true, JSON.stringify(output));
    assert.equal(output.termination_reason, undefined);
    assert.equal(output.interrupt_sent, undefined);
    assert.ok(output.session_id);
    return output as TerminalOutput & { session_id: number };
  }

  function terminalTools(t: TestContext) {
    const tools = new Map<string, ToolDefinition>();
    let shutdown!: Function;
    betterTerminal({ registerTool(tool: ToolDefinition) { tools.set(tool.name, tool); }, registerCommand() {},
      on(name: string, handler: Function) { if (name === "session_shutdown") shutdown = handler; },
    } as unknown as ExtensionAPI);
    t.after(() => shutdown({ reason: "quit" }, {}));
    return (name: string, args: Record<string, unknown>, update?: Parameters<ToolDefinition["execute"]>[3]) =>
      tools.get(name)!.execute(name, args, undefined, update, { cwd } as never);
  }

  return { cwd, start, terminalTools };
}
