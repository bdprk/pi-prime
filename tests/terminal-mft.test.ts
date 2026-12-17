import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  compareSemver,
  ensureMftService,
  isInteractiveTui,
  isServiceActive,
  readTerminalConfig,
  terminalConfigPath,
  type ServiceStatus,
} from "../src/terminal/mft-service.ts";
import betterTerminal from "../src/terminal/index.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

test("terminal registers only its existing tools and exposes user-only filesystem status", async () => {
  const tools: string[] = [],
    commands: string[] = [];
  let handler!: Function;
  betterTerminal({
    registerTool(t: { name: string }) {
      tools.push(t.name);
    },
    registerCommand(n: string, c: { handler: Function }) {
      commands.push(n);
      handler = c.handler;
    },
    on() {},
  } as unknown as ExtensionAPI);
  assert.deepEqual(tools, ["bash", "powershell", "exec_command", "terminal_io", "terminal_sessions"]);
  assert.deepEqual(commands, ["terminal"]);
  for (const args of ["fs", "fs status"]) {
    let message = "";
    await handler(args, {
      ui: {
        notify: (s: string) => {
          message = s;
        },
      },
    });
    assert.match(message, /parallel/i);
  }
});

test("readTerminalConfig defaults to mftService=true and validates config files", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-prime-term-cfg-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "pi-prime-terminal.json");
  assert.deepEqual(await readTerminalConfig(path), { mftService: true });
  assert.equal(terminalConfigPath({ PI_PRIME_TERMINAL_CONFIG: ` ${path} ` }), path);

  await writeFile(path, JSON.stringify({}));
  assert.deepEqual(await readTerminalConfig(path), { mftService: true });

  await writeFile(path, JSON.stringify({ mftService: false }));
  assert.deepEqual(await readTerminalConfig(path), { mftService: false });

  // Windows PowerShell 5.1 Set-Content -Encoding UTF8 writes a leading UTF-8 BOM.
  await writeFile(path, "\uFEFF" + JSON.stringify({ mftService: false }));
  assert.deepEqual(await readTerminalConfig(path), { mftService: false });

  await writeFile(path, "{bad json");
  await assert.rejects(readTerminalConfig(path), /valid JSON/i);

  await writeFile(path, "[]");
  await assert.rejects(readTerminalConfig(path), /JSON object/i);

  await writeFile(path, JSON.stringify({ mftService: "no" }));
  await assert.rejects(readTerminalConfig(path), /boolean/i);
});

test("compareSemver and isInteractiveTui enforce strict SemVer 2.0 and real-TTY TUI boundaries", () => {
  assert.equal(compareSemver("0.1.8", "0.1.8"), 0);
  assert.equal(compareSemver("v0.1.8", "0.1.8"), 0);
  assert.equal(compareSemver("0.1.8", "0.1.9"), -1);
  assert.equal(compareSemver("0.1.10", "0.1.9"), 1);
  assert.equal(compareSemver("0.1.9-rc.1", "0.1.9"), -1);
  assert.equal(compareSemver("0.1.9-alpha.2", "0.1.9-alpha.10"), -1);
  // Arbitrary-precision numeric prerelease comparison (above Number.MAX_SAFE_INTEGER).
  assert.equal(compareSemver("0.1.9-9007199254740992", "0.1.9-9007199254740993"), -1);
  // Invalid empty identifiers and leading zeros must be rejected (null), never misclassified as older.
  assert.equal(compareSemver("0.1.8-rc..1", "0.1.8"), null);
  assert.equal(compareSemver("0.01.8", "0.1.8"), null);
  assert.equal(compareSemver("0.1.8-01", "0.1.8"), null);
  assert.equal(compareSemver("custom-dev", "0.1.9"), null);

  assert.equal(isInteractiveTui({ hasUI: true, mode: "tui" }, true), true);
  assert.equal(isInteractiveTui({ hasUI: true, mode: "tui" }, false), false);
  assert.equal(isInteractiveTui({ hasUI: true, mode: "rpc" }, true), false);
  assert.equal(isInteractiveTui({ hasUI: false, mode: "tui" }, true), false);
  assert.equal(isInteractiveTui({ hasUI: true, mode: "print" }, true), false);
  assert.equal(isInteractiveTui({ hasUI: true }, true), false);
});

test("ensureMftService auto-installs or updates by default, handles UAC cancel, and guards RPC/multi-user/downgrades", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-prime-mft-auto-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cfgPath = join(dir, "pi-prime-terminal.json");
  const status = (overrides: Partial<ServiceStatus> = {}): ServiceStatus => ({
    supported: true,
    installed: false,
    running: false,
    reachable: false,
    service_state: "absent",
    pipe_error: null,
    supports_ensure: true,
    version: null,
    binary_version: "0.1.9",
    elevated: false,
    pipe: "\\\\.\\pipe\\pi-prime-fs-svc",
    ...overrides,
  });
  const makeCtx = (hasUI: boolean, mode: string | undefined) => {
    const notices: { message: string; level?: string }[] = [];
    return {
      notices,
      ctx: {
        hasUI,
        mode,
        ui: {
          notify(message: string, level?: "info" | "warning" | "error") {
            notices.push({ message, level });
          },
        },
      },
    };
  };

  // Non-Windows, non-UI, RPC mode, non-TTY host, and missing mode skip silently.
  {
    const { ctx, notices } = makeCtx(true, "tui");
    let probed = false;
    assert.equal(
      await ensureMftService(ctx, {
        platform: "linux",
        env: {},
        isTty: true,
        configPath: () => cfgPath,
        probe: async () => {
          probed = true;
          return status();
        },
      }),
      "skipped",
    );
    assert.equal(probed, false);
    assert.deepEqual(notices, []);
  }
  for (const [hasUI, mode, isTty] of [
    [false, "tui", true],
    [true, "tui", false],
    [true, "rpc", true],
    [true, "json", true],
    [true, undefined, true],
  ] as const) {
    const { ctx, notices } = makeCtx(hasUI, mode);
    assert.equal(
      await ensureMftService(ctx, {
        platform: "win32",
        env: {},
        isTty,
        configPath: () => cfgPath,
        probe: async () => assert.fail("unexpected probe"),
      }),
      "skipped",
    );
    assert.deepEqual(notices, []);
  }

  // Env opt-outs disable silently.
  for (const env of [{ PI_PRIME_FAST_PATH: "0" }, { PI_PRIME_MFT_SERVICE: "0" }]) {
    const { ctx, notices } = makeCtx(true, "tui");
    assert.equal(
      await ensureMftService(ctx, {
        platform: "win32",
        env,
        isTty: true,
        configPath: () => cfgPath,
        probe: async () => assert.fail("unexpected probe"),
      }),
      "disabled",
    );
    assert.deepEqual(notices, []);
  }

  // Config opt-out disables silently.
  await writeFile(cfgPath, JSON.stringify({ mftService: false }));
  {
    const { ctx, notices } = makeCtx(true, "tui");
    assert.equal(
      await ensureMftService(ctx, {
        platform: "win32",
        env: {},
        isTty: true,
        configPath: () => cfgPath,
        probe: async () => assert.fail("unexpected probe"),
      }),
      "disabled",
    );
    assert.deepEqual(notices, []);
  }

  // Malformed config warns and does not trigger UAC.
  await writeFile(cfgPath, JSON.stringify({ mftService: 123 }));
  {
    const { ctx, notices } = makeCtx(true, "tui");
    assert.equal(
      await ensureMftService(ctx, {
        platform: "win32",
        env: {},
        isTty: true,
        configPath: () => cfgPath,
        probe: async () => assert.fail("unexpected probe"),
      }),
      "config_error",
    );
    assert.equal(notices.length, 1);
    assert.equal(notices[0]?.level, "warning");
    assert.ok(notices[0]?.message.includes(cfgPath));
  }

  // Remove config -> default enabled. Current OR newer running service stays silent (never downgrades).
  await rm(cfgPath);
  for (const runningVersion of ["0.1.9", "0.1.10", "0.2.0"]) {
    const { ctx, notices } = makeCtx(true, "tui");
    assert.equal(
      await ensureMftService(ctx, {
        platform: "win32",
        env: {},
        isTty: true,
        configPath: () => cfgPath,
        probe: async () =>
          status({
            installed: true,
            running: true,
            reachable: true,
            service_state: "running",
            version: runningVersion,
          }),
        install: async () => assert.fail("must not install or downgrade active/newer service"),
      }),
      "active",
    );
    assert.deepEqual(notices, []);
  }

  // Pending / unknown / disabled / other_account / custom / managed=false SCM states must NEVER pop UAC.
  for (const overrides of [
    { installed: true, running: false, reachable: false, service_state: "pending" as const },
    { installed: true, running: false, reachable: false, service_state: "unknown" as const },
    { installed: true, running: false, reachable: false, service_state: "disabled" as const, managed: false },
    { installed: true, running: false, reachable: false, service_state: "other_account" as const, managed: false },
    { installed: true, running: false, reachable: false, service_state: "custom" as const, managed: false },
    { installed: true, running: true, reachable: true, service_state: "running" as const, version: "0.1.8", managed: false },
  ]) {
    const { ctx, notices } = makeCtx(true, "tui");
    assert.equal(
      await ensureMftService(ctx, {
        platform: "win32",
        env: {},
        isTty: true,
        configPath: () => cfgPath,
        probe: async () => status(overrides),
        install: async () => assert.fail(`must not hijack ${JSON.stringify(overrides)}`),
      }),
      "unreachable",
    );
    assert.equal(notices.length, 1);
    assert.equal(notices[0]?.level, "warning");
  }

  // Multi-user ACL vs transient busy/timeout must NEVER hijack running service and report distinct causes.
  {
    const { ctx, notices } = makeCtx(true, "tui");
    assert.equal(
      await ensureMftService(ctx, {
        platform: "win32",
        env: {},
        isTty: true,
        configPath: () => cfgPath,
        probe: async () =>
          status({
            installed: true,
            running: true,
            reachable: false,
            service_state: "running",
            pipe_error: "access_denied",
          }),
        install: async () => assert.fail("must not hijack running service owned by another account"),
      }),
      "unreachable",
    );
    assert.match(notices[0]!.message, /another Windows account/i);
    assert.match(notices[0]!.message, /\/terminal fs install/);
  }
  {
    const { ctx, notices } = makeCtx(true, "tui");
    assert.equal(
      await ensureMftService(ctx, {
        platform: "win32",
        env: {},
        isTty: true,
        configPath: () => cfgPath,
        probe: async () =>
          status({
            installed: true,
            running: true,
            reachable: false,
            service_state: "running",
            pipe_error: "busy",
          }),
        install: async () => assert.fail("must not hijack busy service"),
      }),
      "unreachable",
    );
    assert.match(notices[0]!.message, /temporarily busy/i);
    assert.doesNotMatch(notices[0]!.message, /another Windows account/i);
  }

  // Non-semver custom service version is not auto-clobbered.
  {
    const { ctx, notices } = makeCtx(true, "tui");
    assert.equal(
      await ensureMftService(ctx, {
        platform: "win32",
        env: {},
        isTty: true,
        configPath: () => cfgPath,
        probe: async () =>
          status({
            installed: true,
            running: true,
            reachable: true,
            service_state: "running",
            version: "0.1.8-rc..1",
          }),
        install: async () => assert.fail("must not overwrite custom/invalid version"),
      }),
      "unreachable",
    );
    assert.equal(notices.length, 1);
    assert.equal(notices[0]?.level, "warning");
  }

  // Not installed -> installs automatically and confirms active.
  {
    const { ctx, notices } = makeCtx(true, "tui");
    let installs = 0;
    let probes = 0;
    assert.equal(
      await ensureMftService(ctx, {
        platform: "win32",
        env: {},
        isTty: true,
        configPath: () => cfgPath,
        probe: async () => {
          probes++;
          return probes === 1
            ? status()
            : status({
                installed: true,
                running: true,
                reachable: true,
                service_state: "running",
                version: "0.1.9",
              });
        },
        install: async () => {
          installs++;
        },
      }),
      "installed",
    );
    assert.equal(installs, 1);
    assert.equal(probes, 2);
    assert.equal(notices.length, 2);
    assert.match(notices[0]!.message, /Installing Windows NTFS \$MFT service/);
    assert.equal(notices[0]!.level, "info");
    assert.match(notices[1]!.message, /active \(\$MFT \+ USN, v0\.1\.9\)/);
  }

  // Installed but stopped -> starts via ensure binary and confirms active.
  {
    const { ctx, notices } = makeCtx(true, "tui");
    let probes = 0;
    assert.equal(
      await ensureMftService(ctx, {
        platform: "win32",
        env: {},
        isTty: true,
        configPath: () => cfgPath,
        probe: async () => {
          probes++;
          return probes === 1
            ? status({ installed: true, running: false, reachable: false, service_state: "stopped" })
            : status({
                installed: true,
                running: true,
                reachable: true,
                service_state: "running",
                version: "0.1.9",
              });
        },
        install: async () => {},
      }),
      "installed",
    );
    assert.match(notices[0]!.message, /Starting Windows NTFS \$MFT service/);
  }

  // Outdated running version -> auto-updates.
  {
    const { ctx, notices } = makeCtx(true, "tui");
    let probes = 0;
    assert.equal(
      await ensureMftService(ctx, {
        platform: "win32",
        env: {},
        isTty: true,
        configPath: () => cfgPath,
        probe: async () => {
          probes++;
          return probes === 1
            ? status({
                installed: true,
                running: true,
                reachable: true,
                service_state: "running",
                version: "0.1.8",
              })
            : status({
                installed: true,
                running: true,
                reachable: true,
                service_state: "running",
                version: "0.1.9",
              });
        },
        install: async () => {},
      }),
      "installed",
    );
    assert.match(notices[0]!.message, /Updating.*0\.1\.8 -> 0\.1\.9/);
    assert.match(notices[1]!.message, /v0\.1\.9/);
  }

  // User clicks Cancel on UAC -> warns clearly with manual config disable instructions.
  {
    const { ctx, notices } = makeCtx(true, "tui");
    assert.equal(
      await ensureMftService(ctx, {
        platform: "win32",
        env: {},
        isTty: true,
        configPath: () => cfgPath,
        probe: async () => status(),
        install: async () => {
          throw new Error("Error: UAC elevation was cancelled by the user");
        },
      }),
      "cancelled",
    );
    assert.equal(notices.length, 2);
    assert.equal(notices[1]!.level, "warning");
    assert.match(notices[1]!.message, /cancelled/i);
    assert.ok(notices[1]!.message.includes('{"mftService": false}'));
    assert.ok(notices[1]!.message.includes(cfgPath));
  }

  // AbortSignal fired while probing -> skips without triggering UAC or notifying.
  {
    const { ctx, notices } = makeCtx(true, "tui");
    const controller = new AbortController();
    assert.equal(
      await ensureMftService(ctx, {
        platform: "win32",
        env: {},
        isTty: true,
        configPath: () => cfgPath,
        signal: controller.signal,
        probe: async () => {
          controller.abort();
          return status();
        },
        install: async () => assert.fail("must not pop UAC after abort"),
      }),
      "skipped",
    );
    assert.deepEqual(notices, []);
  }

  // Older native helper binary lacking `--ensure-service` (supports_ensure !== true) warns clearly without spawning it.
  {
    const { ctx, notices } = makeCtx(true, "tui");
    assert.equal(
      await ensureMftService(ctx, {
        platform: "win32",
        env: {},
        isTty: true,
        configPath: () => cfgPath,
        probe: async () => status({ binary_version: "0.1.8", supports_ensure: false }),
      }),
      "unsupported",
    );
    assert.equal(notices.length, 1);
    assert.equal(notices[0]?.level, "warning");
    assert.match(notices[0]!.message, /does not support automatic Windows \$MFT service setup/i);
  }
});

test("betterTerminal guards RPC/multi-session quit, buffers reload notices, and serializes manual fs commands", async (t) => {
  const mftKey = Symbol.for("pi-prime.terminal.mftAutoInstall");
  const prevState = (globalThis as Record<symbol, unknown>)[mftKey];
  t.after(() => {
    if (prevState === undefined) delete (globalThis as Record<symbol, unknown>)[mftKey];
    else (globalThis as Record<symbol, unknown>)[mftKey] = prevState;
  });

  // Safety net: fail immediately if any real service subprocess escapes the Jiti mock.
  const childProcess = (await import("node:child_process")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const realExecFile = childProcess.execFile;
  const execGuard = t.mock.method(
    childProcess,
    "execFile",
    (...args: Parameters<typeof realExecFile>) => {
      const cliArgs = Array.isArray(args[1]) ? args[1] : [];
      if (cliArgs.some((a) => /^--(?:install|ensure|uninstall|service-status)/.test(String(a)))) {
        throw new Error(`Unexpected real service command in test: ${cliArgs.join(" ")}`);
      }
      return realExecFile(...args);
    },
  );
  syncBuiltinESMExports();
  t.after(() => {
    execGuard.mock.restore();
    syncBuiltinESMExports();
  });

  const { createJiti } = await import("jiti");
  const realMftService = await import("../src/terminal/mft-service.ts");
  const events: string[] = [];
  let releaseProbe!: () => void;
  let probePending = new Promise<void>((resolve) => {
    releaseProbe = resolve;
  });
  let releaseInstall!: () => void;
  let installPending = new Promise<void>((resolve) => {
    releaseInstall = resolve;
  });
  let blockProbe = true;
  let blockInstall = false;
  let installed = false;
  let probeCalls = 0;

  const mockProbe = async (): Promise<ServiceStatus> => {
    probeCalls++;
    events.push(`probe:${probeCalls}`);
    if (blockProbe) {
      blockProbe = false;
      await probePending;
    }
    return {
      supported: true,
      installed,
      running: installed,
      reachable: installed,
      service_state: installed ? "running" : "absent",
      pipe_error: null,
      supports_ensure: true,
      version: installed ? "0.1.9" : null,
      binary_version: "0.1.9",
      elevated: false,
      pipe: "\\\\.\\pipe\\pi-prime-fs-svc",
    };
  };
  const mockInstall = async () => {
    events.push("install:start");
    if (blockInstall) await installPending;
    installed = true;
    events.push("install:end");
  };
  const mockUninstall = async () => {
    events.push("uninstall");
    installed = false;
  };
  const mockMftService = {
    ...realMftService,
    createMftServiceController: () =>
      realMftService.createMftServiceController({
        env: {},
        isInteractiveTui: (ctx) => realMftService.isInteractiveTui(ctx, true),
        probeServiceStatus: mockProbe,
        installMftService: mockInstall,
        uninstallMftService: mockUninstall,
        ensureMftService: (ctx, deps) =>
          realMftService.ensureMftService(ctx, {
            ...deps,
            env: {},
            isTty: true,
            configPath: () => join(tmpdir(), `pi-prime-nonexistent-${process.pid}.json`),
            probe: mockProbe,
            install: mockInstall,
          }),
      }),
  };
  const jiti = createJiti(import.meta.url, {
    tryNative: false,
    moduleCache: false,
    virtualModules: {
      "./mft-service.ts": mockMftService,
      [fileURLToPath(new URL("../src/terminal/mft-service.ts", import.meta.url))]: mockMftService,
    },
  });
  const register = await jiti.import<typeof betterTerminal>(
    new URL("../src/terminal/index.ts", import.meta.url).href,
    { default: true },
  );

  const handlers = new Map<string, Function>();
  const commands = new Map<string, Function>();
  register({
    registerTool() {},
    registerCommand(name: string, cmd: { handler: Function }) {
      commands.set(name, cmd.handler);
    },
    on(name: string, handler: Function) {
      handlers.set(name, handler);
    },
  } as unknown as ExtensionAPI);

  const makeSessionCtx = (mode: "tui" | "rpc", sessionManager: object = {}) => {
    const notices: { message: string; level?: string }[] = [];
    return {
      notices,
      ctx: {
        hasUI: true,
        mode,
        sessionManager,
        ui: {
          notify(message: string, level?: "info" | "warning" | "error") {
            notices.push({ message, level });
          },
        },
      },
    };
  };

  // 1. RPC mode must never start auto-install even when hasUI is true.
  delete (globalThis as Record<symbol, unknown>)[mftKey];
  await handlers.get("session_start")!({ reason: "startup" }, makeSessionCtx("rpc").ctx);
  assert.equal(probeCalls, 0);
  assert.equal((globalThis as Record<symbol, unknown>)[mftKey], undefined);

  if (process.platform !== "win32") return;

  // 2a. Manual /terminal fs uninstall while startup probe is still in flight cancels auto-install before install runs.
  delete (globalThis as Record<symbol, unknown>)[mftKey];
  const tuiA = makeSessionCtx("tui", { id: "A" });
  const rpcB = makeSessionCtx("rpc", { id: "B" });
  await handlers.get("session_start")!({ reason: "startup" }, tuiA.ctx);
  // An unrelated RPC session quitting in the same process must NOT abort TUI A's check.
  await handlers.get("session_shutdown")!({ reason: "quit" }, rpcB.ctx);
  assert.ok((globalThis as Record<symbol, unknown>)[mftKey], "RPC quit must not clear TUI A state");

  const uninstallPromise = commands.get("terminal")!("fs uninstall", tuiA.ctx);
  releaseProbe();
  await uninstallPromise;
  assert.ok(!events.includes("install:start"), `startup auto-install raced past manual uninstall: ${events.join(", ")}`);
  assert.ok(events.includes("uninstall"), events.join(", "));
  assert.equal(installed, false);

  // 2b. Manual /terminal fs uninstall while startup install is already running waits for install to finish before uninstalling.
  events.length = 0;
  blockProbe = false;
  blockInstall = true;
  delete (globalThis as Record<symbol, unknown>)[mftKey];
  await handlers.get("session_start")!({ reason: "startup" }, tuiA.ctx);
  for (let i = 0; i < 50 && !events.includes("install:start"); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(events.includes("install:start"), `expected install to start: ${events.join(", ")}`);
  const uninstallAfterInstall = commands.get("terminal")!("fs uninstall", tuiA.ctx);
  await new Promise((r) => setTimeout(r, 25));
  assert.ok(!events.includes("uninstall"), "uninstall must wait for in-flight install to finish");
  releaseInstall();
  await uninstallAfterInstall;
  assert.equal(installed, false);
  assert.ok(events.indexOf("install:end") < events.indexOf("uninstall"), events.join(", "));

  // 2c. Manual /terminal fs install while startup install is in flight reuses the completed install (no double UAC).
  events.length = 0;
  blockInstall = true;
  installPending = new Promise<void>((resolve) => {
    releaseInstall = resolve;
  });
  delete (globalThis as Record<symbol, unknown>)[mftKey];
  await handlers.get("session_start")!({ reason: "startup" }, tuiA.ctx);
  for (let i = 0; i < 50 && !events.includes("install:start"); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const manualInstall = commands.get("terminal")!("fs install", tuiA.ctx);
  releaseInstall();
  await manualInstall;
  assert.equal(events.filter((e) => e === "install:start").length, 1, `duplicate install: ${events.join(", ")}`);
  assert.equal(installed, true);

  // 2d. /reload while startup install is in flight buffers completion notice and flushes it on rebind.
  events.length = 0;
  installed = false;
  blockProbe = false;
  blockInstall = true;
  installPending = new Promise<void>((resolve) => {
    releaseInstall = resolve;
  });
  delete (globalThis as Record<symbol, unknown>)[mftKey];
  const tuiPreReload = makeSessionCtx("tui", { id: "reload" });
  const tuiPostReload = makeSessionCtx("tui", tuiPreReload.ctx.sessionManager);
  await handlers.get("session_start")!({ reason: "startup" }, tuiPreReload.ctx);
  for (let i = 0; i < 50 && !events.includes("install:start"); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  await handlers.get("session_shutdown")!({ reason: "reload" }, tuiPreReload.ctx);
  releaseInstall();
  await (globalThis as Record<symbol, { promise: Promise<unknown> }>)[mftKey]!.promise;
  await handlers.get("session_start")!({ reason: "reload" }, tuiPostReload.ctx);
  assert.ok(
    tuiPostReload.notices.some((n) => /active \(\$MFT \+ USN/.test(n.message)),
    JSON.stringify(tuiPostReload.notices),
  );

  // 2e. /new detaching mid-probe defers auto-install via retryOnBind instead of popping UAC unattached, then completes on rebind.
  events.length = 0;
  installed = false;
  blockProbe = true;
  blockInstall = false;
  probePending = new Promise<void>((resolve) => {
    releaseProbe = resolve;
  });
  delete (globalThis as Record<symbol, unknown>)[mftKey];
  const tuiBeforeNew = makeSessionCtx("tui", { id: "before-new" });
  const tuiAfterNew = makeSessionCtx("tui", { id: "after-new" });
  await handlers.get("session_start")!({ reason: "startup" }, tuiBeforeNew.ctx);
  await handlers.get("session_shutdown")!({ reason: "new" }, tuiBeforeNew.ctx);
  releaseProbe();
  await (globalThis as Record<symbol, { promise: Promise<unknown> }>)[mftKey]!.promise;
  assert.equal(events.includes("install:start"), false, "must not install while detached");
  await handlers.get("session_start")!({ reason: "new" }, tuiAfterNew.ctx);
  await (globalThis as Record<symbol, { promise: Promise<unknown> }>)[mftKey]!.promise;
  assert.equal(events.filter((e) => e === "install:start").length, 1, events.join(", "));
  assert.equal(installed, true);

  // 2f. Concurrent manual `/terminal fs install` calls deduplicate into a single elevation.
  events.length = 0;
  installed = false;
  blockProbe = false;
  blockInstall = true;
  installPending = new Promise<void>((resolve) => {
    releaseInstall = resolve;
  });
  delete (globalThis as Record<symbol, unknown>)[mftKey];
  const m1 = commands.get("terminal")!("fs install", tuiA.ctx);
  const m2 = commands.get("terminal")!("fs install", tuiA.ctx);
  for (let i = 0; i < 50 && !events.includes("install:start"); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  releaseInstall();
  await Promise.all([m1, m2]);
  assert.equal(events.filter((e) => e === "install:start").length, 1, `duplicate manual install: ${events.join(", ")}`);
  assert.equal(installed, true);

  // 2g. Concurrent manual `/terminal fs uninstall` followed by `/terminal fs install` preserves strict FIFO order.
  events.length = 0;
  installed = true;
  blockProbe = true;
  blockInstall = false;
  probePending = new Promise<void>((resolve) => {
    releaseProbe = resolve;
  });
  delete (globalThis as Record<symbol, unknown>)[mftKey];
  await handlers.get("session_start")!({ reason: "startup" }, tuiA.ctx);
  const firstUninstall = commands.get("terminal")!("fs uninstall", tuiA.ctx);
  const thenInstall = commands.get("terminal")!("fs install", tuiA.ctx);
  releaseProbe();
  await Promise.all([firstUninstall, thenInstall]);
  assert.ok(events.includes("uninstall") && events.includes("install:start"), events.join(", "));
  assert.ok(events.indexOf("uninstall") < events.indexOf("install:start"), events.join(", "));
  assert.equal(installed, true);

  // 2h. Fresh TUI startup after previous TUI quit mid-probe runs its own check (never inherits aborted state).
  events.length = 0;
  installed = false;
  blockProbe = true;
  blockInstall = false;
  probePending = new Promise<void>((resolve) => {
    releaseProbe = resolve;
  });
  delete (globalThis as Record<symbol, unknown>)[mftKey];
  const dyingTui = makeSessionCtx("tui", { id: "dying" });
  const freshTui = makeSessionCtx("tui", { id: "fresh" });
  await handlers.get("session_start")!({ reason: "startup" }, dyingTui.ctx);
  await handlers.get("session_shutdown")!({ reason: "quit" }, dyingTui.ctx);
  await handlers.get("session_start")!({ reason: "startup" }, freshTui.ctx);
  releaseProbe();
  await (globalThis as Record<symbol, { promise: Promise<unknown> }>)[mftKey]!.promise;
  assert.equal(events.filter((e) => e === "install:start").length, 1, events.join(", "));
  assert.equal(installed, true);

  // 2i. Once startup auto-install has settled, a later explicit `/terminal fs install` still performs a reinstall.
  await commands.get("terminal")!("fs install", freshTui.ctx);
  assert.equal(events.filter((e) => e === "install:start").length, 2, events.join(", "));
});

test("ensureMftService restarts same-version service when configured_strict_acl is pending live restart", async () => {
  const pending: ServiceStatus = {
    supported: true,
    installed: true,
    running: true,
    reachable: true,
    service_state: "running",
    supports_ensure: true,
    managed: true,
    strict_acl: false,
    configured_strict_acl: true,
    live_strict_acl: false,
    version: "0.1.11",
    binary_version: "0.1.11",
    elevated: false,
    pipe: "\\\\.\\pipe\\pi-prime-fs-mft-v1",
  };
  assert.equal(isServiceActive(pending), false);
  let installs = 0;
  const notices: string[] = [];
  const outcome = await ensureMftService(
    { hasUI: true, mode: "tui", ui: { notify: (m) => notices.push(m) } },
    {
      env: {},
      platform: "win32",
      isTty: true,
      readConfig: async () => ({ mftService: true }),
      probe: async () =>
        installs === 0 ? pending : { ...pending, strict_acl: true, live_strict_acl: true },
      install: async () => {
        installs++;
      },
    },
  );
  assert.equal(installs, 1);
  assert.equal(outcome, "installed");
  assert.ok(notices.some((n) => n.includes("active")));
});
