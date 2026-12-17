import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import betterTerminal from "../src/terminal/index.ts";
import { resolveBinaryPath, type TerminalOutput } from "../src/terminal/runtime.ts";
import { alive, createTerminalWorkspace, delay } from "./terminal-helpers.ts";

const { cwd } = await createTerminalWorkspace();
const agentDir = join(cwd, "agent");
process.env.PI_CODING_AGENT_DIR = agentDir;

async function openPi(t: TestContext, mode: "tui" | "rpc" = "tui") {
  const settingsManager = SettingsManager.inMemory();
  const loader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    noContextFiles: true, extensionFactories: [betterTerminal],
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd, agentDir, settingsManager, resourceLoader: loader, sessionManager: SessionManager.inMemory(cwd), tools: ["exec_command"],
  });
  const messages: string[] = [], errors: string[] = [], confirmations: string[] = [];
  const dialog = { options: [] as string[], index: 0, stop: false, beforeConfirm: async () => {} };
  await session.bindExtensions({
    mode, onError: error => errors.push(error.error),
    uiContext: {
      ...session.extensionRunner.createContext().ui,
      notify(message, level) { messages.push(`${level} ${message}`); },
      async select(_title, options) { dialog.options = options; return options[dialog.index]; },
      async confirm(title, details) {
        confirmations.push(`${title}\n${details}`);
        await dialog.beforeConfirm();
        return dialog.stop;
      },
    },
  });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
    assert.deepEqual(errors, []);
  };
  t.after(close);
  const launch = async (name: string) => {
    const exec = session.agent.state.tools.find(tool => tool.name === "exec_command")!;
    const result = await exec.execute(name, { cmd: `node server.cjs ${name}`, detach: true });
    const { detached_pid, full_output_path } = result.structuredContent as TerminalOutput;
    assert.ok(detached_pid && full_output_path);
    return { pid: detached_pid, log: full_output_path };
  };
  return { session, messages, errors, dialog, confirmations, close, launch };
}

async function until(check: () => boolean) {
  const end = performance.now() + 10_000;
  while (!check() && performance.now() < end) await delay(25);
  assert.ok(check());
}

test("detach startup notice only covers closed Pi sessions, and confirmed stop reaches descendants", async t => {
  await writeFile(join(cwd, "server.cjs"), `
    const child = require("node:child_process").spawn(process.execPath, ["-e", \`
      const fs = require("node:fs");
      const timer = setInterval(() => { if (fs.existsSync("done")) clearInterval(timer); }, 25);
      setTimeout(() => clearInterval(timer), 30000).unref();
      fs.writeFileSync(process.argv[1] + ".tmp", String(process.pid));
      fs.renameSync(process.argv[1] + ".tmp", process.argv[1]);
    \`, process.argv[2]], {stdio: "inherit"});
  `);
  const owner = await openPi(t);
  const name = randomUUID();
  const first = await owner.launch(name);
  await until(() => existsSync(join(cwd, name)));
  const descendant = Number(await readFile(join(cwd, name), "utf8"));
  const other = await openPi(t);
  const second = await other.launch(randomUUID());
  t.after(async () => {
    await writeFile(join(cwd, "done"), "");
    await until(() => !alive(first.pid) && !alive(second.pid) && !alive(descendant));
  });
  assert.ok(descendant !== first.pid && alive(descendant));
  assert.deepEqual(other.messages, []);
  await owner.session.reload();
  await other.session.prompt("/terminal detached");
  assert.deepEqual(other.messages, ["info No detached processes from closed sessions."]);
  assert.deepEqual(other.dialog.options, []);
  await owner.close();

  const directory = join(agentDir, "pi-prime-detached");
  const files = await readdir(directory);
  const records = await Promise.all(files.map(file => readFile(join(directory, file), "utf8")));
  assert.equal(records.length, 2);
  assert.ok(!records.join("").includes(name), "command arguments must stay out of the registry");
  const original = records.map(text => JSON.parse(text)).find(record => record.pid === first.pid);
  assert.ok(original);
  // Simulate a PID reused before startup and one reused during confirmation.
  const stale = join(directory, `${randomUUID()}.json`);
  await writeFile(stale, JSON.stringify({ ...original, start: "old" }));
  assert.equal(execFileSync(resolveBinaryPath(), ["--stop-detached", String(first.pid), "old"], { windowsHide: true, encoding: "utf8" }).trim(), "gone");
  assert.ok(alive(first.pid));
  const rpc = await openPi(t, "rpc");
  assert.deepEqual(rpc.messages, []);
  assert.ok(existsSync(stale));
  const next = await openPi(t);
  assert.equal(existsSync(stale), false);
  assert.equal(next.messages.length, 1);
  assert.match(next.messages[0], /^info 1 detached process .*\/terminal detached/);
  assert.equal(next.dialog.options.length, 0, "startup cannot open a modal");
  await next.session.reload();
  assert.equal(next.messages.length, 1);
  const manage = async () => {
    await next.session.prompt("/terminal detached");
    assert.deepEqual(next.errors, []);
  };
  await manage();
  assert.equal(next.dialog.options.length, 2);
  assert.equal(next.dialog.options[0], "Keep running");
  assert.ok(next.dialog.options[1].includes(`PID ${first.pid}`));
  assert.equal(next.confirmations.length, 0);
  next.dialog.index = 1;
  await manage();
  assert.ok(next.confirmations[0].includes(first.log));
  assert.ok(alive(first.pid) && alive(descendant));
  next.dialog.stop = true;
  await manage();
  assert.match(next.messages.at(-1)!, /Stopped detached PID/);
  await until(() => !alive(first.pid) && !alive(descendant));
  assert.ok(alive(second.pid), "another open session keeps its process");
  await manage();
  assert.match(next.messages.at(-1)!, /No detached/);
});

test("detach combines reminders and handles natural exit during confirmation", async t => {
  await writeFile(join(cwd, "server.cjs"), `
    const fs = require("node:fs");
    const timer = setInterval(() => { if (fs.existsSync("finish")) clearInterval(timer); }, 25);
    setTimeout(() => clearInterval(timer), 30000).unref();
  `);
  const owner = await openPi(t);
  const launches = await Promise.all([owner.launch("one"), owner.launch("two")]);
  await owner.close();
  const finish = async () => {
    await writeFile(join(cwd, "finish"), "");
    await until(() => launches.every(({ pid }) => !alive(pid)));
  };
  t.after(finish);
  const next = await openPi(t);
  assert.equal(next.messages.length, 1);
  assert.match(next.messages[0], /^info 2 detached processes /);
  next.dialog.index = 1;
  next.dialog.stop = true;
  next.dialog.beforeConfirm = finish;
  await next.session.prompt("/terminal detached");
  assert.match(next.messages.at(-1)!, /already exited/);
  assert.deepEqual((await openPi(t)).messages, []);
});

test("detach survives the original Node host exiting and can be stopped from a fresh Pi", async t => {
  // Closing only TerminalRuntime misses Windows jobs that die with the Node host.
  const marker = join(cwd, "survivor.pid");
  await writeFile(join(cwd, "survivor.cjs"), `
    const fs = require("node:fs");
    const timer = setInterval(() => { if (fs.existsSync("stop")) clearInterval(timer); }, 25);
    setTimeout(() => clearInterval(timer), 30000).unref();
    fs.writeFileSync("survivor.tmp", String(process.pid));
    fs.renameSync("survivor.tmp", "survivor.pid");
  `);
  const code = `
    import "@earendil-works/pi-coding-agent";
    import { TerminalRuntime } from ${JSON.stringify(new URL("../src/terminal/runtime.ts", import.meta.url).href)};
    const runtime = new TerminalRuntime();
    const receipt = await runtime.exec({ cwd: ${JSON.stringify(cwd)}, cmd: "node survivor.cjs", detach: true });
    await runtime.dispose();
    console.log(receipt.detached_pid);
  `;
  const pid = Number(execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], {
    // Scanning the user's retained logs can keep the host alive past the worker's safety timer.
    env: { ...process.env, PI_PRIME_ARTIFACTS_DIR: join(cwd, "artifacts") },
    windowsHide: true, encoding: "utf8", timeout: 90_000,
  }).trim());
  assert.ok(pid > 1);
  t.after(async () => {
    await writeFile(join(cwd, "stop"), "");
    await until(() => !alive(pid));
  });
  await until(() => existsSync(marker));
  const worker = Number(await readFile(marker, "utf8"));
  assert.ok(alive(pid) && alive(worker));
  const next = await openPi(t);
  assert.match(next.messages[0], /^info 1 detached process /);
  next.dialog.index = 1;
  next.dialog.stop = true;
  await next.session.prompt("/terminal detached");
  assert.ok(next.confirmations[0].includes(`PID ${pid} `));
  await until(() => !alive(pid) && !alive(worker));
});
