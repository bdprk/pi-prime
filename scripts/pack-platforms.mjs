import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { NATIVE_TARGETS, resolveAssetName } from "./install-native.mjs";
import { manifest, packPlatform, root } from "./npm-pack.mjs";

// Build all six npm variants from the exact GitHub Release artifacts on Linux.
const dist = join(root, "dist");
const work = mkdtempSync(join(tmpdir(), "pi-prime-platforms-"));
try {
	for (const target of NATIVE_TARGETS) {
		const [os, cpu] = target.split("-");
		const compressed = readFileSync(join(dist, resolveAssetName(os, cpu) + ".br"));
		const bytes = brotliDecompressSync(compressed, { maxOutputLength: 32 * 1024 * 1024 });
		const pkg = packPlatform(work, join(dist, "platforms"), target, bytes);
		const entry = file => execFileSync("tar", ["-xOf", pkg.path, "package/" + file], { maxBuffer: 32 * 1024 * 1024 });
		const meta = JSON.parse(entry("package.json"));
		assert.equal(meta.name, manifest.name);
		assert.equal(meta.version, manifest.version + "-" + target);
		assert.equal(meta.gitHead, manifest.gitHead);
		assert.deepEqual(meta.os, [os]);
		assert.deepEqual(meta.cpu, [cpu]);
		assert.equal(meta.scripts, undefined);
		assert(bytes.equals(entry(os === "win32" ? "pi-prime-terminal.exe" : "pi-prime-terminal")));
	}
} finally {
	rmSync(work, { recursive: true, force: true, maxRetries: 5 });
}
