import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { brotliCompressSync, brotliDecompressSync, constants } from "node:zlib";
import { resolveAssetName } from "../scripts/install-native.mjs";

const [binary, arch = process.arch] = process.argv.slice(2);
const asset = resolveAssetName(process.platform, arch);
assert.ok(asset, `Unsupported target: ${process.platform}-${arch}`);

// The Intel Mac helper is cross-compiled on the Apple Silicon runner.
if (arch === process.arch) {
  const shell = process.platform === "win32"
    ? execFileSync("where.exe", ["pwsh.exe"], { encoding: "utf8" }).split(/\r?\n/)[0]
    : "/bin/bash";
  const child = spawn(resolve(binary), [shell, process.env.RUNNER_TEMP], {
    stdio: ["pipe", "pipe", "inherit"],
    timeout: 10_000,
  });
  let ready = false;
  createInterface({ input: child.stdout }).on("line", line => {
    assert.deepEqual(JSON.parse(line), { event: "ready" });
    assert.equal(ready, false, "unexpected second handshake");
    ready = true;
    child.stdin.end();
  });
  const [code, signal] = await once(child, "close");
  assert.equal(code, 0, String(signal ?? ""));
  assert.ok(ready, "helper exited before its ready handshake");
}

const raw = readFileSync(binary);
assert.ok(raw.length > 0, `empty source binary: ${binary}`);
const compressed = brotliCompressSync(raw, {
  params: {
    [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_GENERIC,
    [constants.BROTLI_PARAM_QUALITY]: 11,
    [constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
  },
});
assert.ok(brotliDecompressSync(compressed, { maxOutputLength: 32 * 1024 * 1024 }).equals(raw),
  "Brotli round-trip verification failed");
mkdirSync("dist", { recursive: true });
writeFileSync(`dist/${asset}.br`, compressed);
console.log(`${asset}.br: ${raw.length} -> ${compressed.length} bytes`);
