import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
// Keep standalone TerminalRuntime users from loading the Pi SDK for ordinary commands.
const registry = async () => join((await import("@earendil-works/pi-coding-agent")).getAgentDir(), "pi-prime-detached");
const forget = (path: string) => unlink(path).catch(() => {});
const validPid = (pid: number) => Number.isInteger(pid) && pid > 1 && pid <= 0x7fffffff;
const oneLine = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ");

interface Entry {
  host: string;
  pid: number;
  start: string;
  owner: number;
  ownerStart: string | null;
  cwd: string;
  log: string;
  launched: number;
}

type Stamps = Record<number, string | null | undefined>;
interface Launch {
  binary: string;
  owner: number;
  shell: string;
  cmd: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  log: number;
  path: string;
}

interface Receipt { pid: number; child?: ChildProcess; stamps?: Stamps }

async function spawnShell({ binary, owner, shell, cmd, cwd, env, log }: Launch): Promise<Receipt> {
  if (process.platform === "win32") {
    // pwsh itself can exit silently under DETACHED_PROCESS. Only the
    // launcher needs that flag to leave the Node host's process lifetime.
    const launcher = spawn(binary, ["--launch-detached", String(owner), shell, cmd], {
      cwd, env, detached: true, windowsHide: true, stdio: ["ignore", "pipe", log],
    });
    let receipt = "";
    launcher.stdout!.on("data", data => { receipt += data; });
    const [code] = await once(launcher, "close");
    if (code !== 0) throw new Error(`Detached PowerShell launch failed (exit ${code}).`);
    const result = JSON.parse(receipt);
    if (!validPid(result.pid)) throw new Error("Missing detached PowerShell PID.");
    return result;
  }
  delete env.BASH_ENV;
  const child = spawn(shell, ["--noprofile", "--norc", "-c", cmd], {
    cwd, env, detached: true, stdio: ["ignore", log, log],
  });
  await once(child, "spawn");
  child.unref();
  return { pid: child.pid!, child };
}

// A missing key means inspection failed. Never infer that a session closed
// from a permissions error, or discard a record we couldn't verify.
export async function stamps(binary: string, pids: number[]) {
  const result: Stamps = {};
  const ids = [...new Set(pids)];
  for (let i = 0; i < ids.length; i += 512) {
    const { stdout } = await run(binary, ["--process-stamps", ...ids.slice(i, i + 512).map(String)], { windowsHide: true, timeout: 5000 });
    Object.assign(result, JSON.parse(stdout));
  }
  return result;
}

// The bridge belongs to one terminal runtime. It survives /reload and exits
// on session replacement or quit, including when the Pi host disappears.
export async function startDetached(launch: Launch): Promise<number> {
  const receipt = await spawnShell(launch);
  // A tracking failure must never turn a successful launch into a retry.
  await track(launch, receipt).catch(error => {
    console.warn(`[pi-prime] Could not register detached PID ${receipt.pid} for startup reminders.`, error);
  });
  return receipt.pid;
}

async function track({ binary, owner, cwd, path: log }: Launch, { pid, child, stamps: captured }: Receipt) {
  const exited = () => child && (child.exitCode !== null || child.signalCode !== null);
  const launched = Date.now();
  const live = captured ?? await stamps(binary, [pid, owner]);
  const start = live[pid], ownerStart = live[owner];
  if (start === null || exited()) return;
  if (!start || ownerStart === undefined) throw new Error("Could not verify process identity.");
  // One private file per launch, with no command line or environment.
  const entry: Entry = { host: hostname(), pid, start, owner, ownerStart, cwd, log, launched };
  const directory = await registry();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, `${randomUUID()}.json`);
  await writeFile(path, JSON.stringify(entry), { flag: "wx", mode: 0o600 });
  if (exited()) await forget(path);
  else child?.once("exit", () => void forget(path));
}

async function orphans(binary: string) {
  const directory = await registry();
  const files = await readdir(directory, { withFileTypes: true }).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const entries: (Entry & { path: string })[] = [];
  for (const file of files) {
    if (!file.isFile() || !/^[\da-f-]{36}\.json$/.test(file.name)) continue;
    const path = join(directory, file.name);
    try {
      const entry: Entry = JSON.parse(await readFile(path, "utf8"));
      if (entry.host !== hostname() || !validPid(entry.pid) || !validPid(entry.owner)
        || typeof entry.start !== "string" || !(entry.ownerStart === null || typeof entry.ownerStart === "string")
        || typeof entry.cwd !== "string" || typeof entry.log !== "string" || !Number.isSafeInteger(entry.launched)) continue;
      entries.push({ ...entry, path });
    } catch {
      // A concurrent launch or exit can leave a partial or missing file.
    }
  }
  const live = await stamps(binary, entries.flatMap(entry => [entry.pid, entry.owner]));
  const found = [];
  for (const entry of entries) {
    const root = live[entry.pid], owner = live[entry.owner];
    if (root === undefined) continue;
    if (root !== entry.start) await forget(entry.path);
    else if (entry.ownerStart === null || (owner !== undefined && owner !== entry.ownerStart)) found.push(entry);
  }
  return found.sort((a, b) => b.launched - a.launched);
}

export async function remindDetached(binary: string, ctx: ExtensionContext) {
  const count = (await orphans(binary)).length;
  if (!count) return;
  const subject = count === 1 ? "1 detached process" : `${count} detached processes`;
  ctx.ui.notify(`${subject} still running after session exit. Stop ${count === 1 ? "it" : "any"}? /terminal detached`, "info");
}

export async function manageDetached(binary: string, ctx: ExtensionContext) {
  if (!ctx.hasUI) throw new Error("/terminal detached requires an interactive session.");
  const entries = await orphans(binary);
  if (!entries.length) return ctx.ui.notify("No detached processes from closed sessions.", "info");
  const labels = entries.map(entry => `PID ${entry.pid} · ${new Date(entry.launched).toLocaleString()} · ${oneLine(entry.cwd)}`);
  const choice = await ctx.ui.select("Detached processes from closed sessions", ["Keep running", ...labels]);
  if (!choice) return;
  const entry = entries[labels.indexOf(choice)];
  if (!entry) return;
  if (!await ctx.ui.confirm(`Force stop PID ${entry.pid} and its process tree?`, `${oneLine(entry.cwd)}\nLog: ${oneLine(entry.log)}`)) return;
  // The native helper checks the original creation stamp again after the dialog.
  const { stdout } = await run(binary, ["--stop-detached", String(entry.pid), entry.start], { windowsHide: true, timeout: 10_000 });
  const status = stdout.trim();
  if (status !== "stopped" && status !== "gone") throw new Error("Could not verify termination.");
  await forget(entry.path);
  ctx.ui.notify(status === "stopped" ? `Stopped detached PID ${entry.pid}.` : `The original process (PID ${entry.pid}) already exited.`, "info");
}
