import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { manifest, pack, packPlatform, platformAliases, root } from "./npm-pack.mjs";
import { installPacked } from "./verify-packed.mjs";

const output = join(root, "dist");
const work = mkdtempSync(join(tmpdir(), "pi-prime-pack-"));
const stage = join(work, "package");
// Pi displays the package name alone for a root index entry.
const entry = "index.js";

try {
	// Keep the checkout on TypeScript, even during a concurrent pack or failed build.
	const { metafile } = await build({
		absWorkingDir: root,
		stdin: {
			contents: `export { default } from "./index.ts";
				export { TerminalRuntime } from "./src/terminal/runtime.ts";
				export { redactSecrets } from "./src/tui-redaction.ts";`,
			resolveDir: root,
		},
		outfile: join(stage, entry),
		bundle: true,
		platform: "node",
		format: "esm",
		target: "node22.19",
		packages: "external",
		metafile: true,
	});
	assert.equal(Object.keys(metafile.outputs).length, 1);
	for (const { path } of Object.values(metafile.outputs)[0].imports) {
		assert.ok(path.startsWith("node:") || Object.keys(manifest.peerDependencies).some(name =>
			path === name || path.startsWith(name + "/")), `Unexpected runtime import: ${path}`);
	}
	manifest.pi.extensions = ["./" + entry];
	manifest.optionalDependencies = platformAliases();
	delete manifest.scripts;
	delete manifest.files;
	delete manifest.devDependencies;
	// Keep the source installer for users who explicitly omit optional packages.
	for (const name of ["README.md", "CHANGELOG.md", "LICENSE", "NOTICE", "THIRD-PARTY-NOTICES.txt", "scripts/install-native.mjs",
		"src/terminal/native/Cargo.toml", "src/terminal/native/Cargo.lock", "src/terminal/native/src"]) {
		cpSync(join(root, name), join(stage, name), { recursive: true, filter: path => !name.endsWith("/src") || path.endsWith(".rs") || statSync(path).isDirectory() });
	}
	const pkg = pack(stage, output, manifest);
	const files = pkg.files.map(item => item.path);
	assert.deepEqual(files.filter(f => /\.[cm]?[jt]s$/.test(f)).sort(), [entry, "scripts/install-native.mjs"]);
	for (const path of ["README.md", "LICENSE", "NOTICE", "THIRD-PARTY-NOTICES.txt", "src/terminal/native/src/main.rs",
		"src/terminal/native/Cargo.toml", "src/terminal/native/Cargo.lock"]) {
		assert.ok(files.includes(path), `Missing ${path}`);
	}
	const binary = process.platform === "win32" ? "pi-prime-terminal.exe" : "pi-prime-terminal";
	const bytes = readFileSync(resolve(process.env.PI_PRIME_TERMINAL_BIN || join(root, "bin", binary)));
	const native = packPlatform(work, join(output, "host"), `${process.platform}-${process.arch}`, bytes);
	const installed = await installPacked(work, pkg, native, bytes);
	const env = { ...process.env, PI_PRIME_TEST_PACKAGE: installed, PI_OFFLINE: "1" };
	delete env.PI_PRIME_TERMINAL_BIN;
	const result = spawnSync(process.execPath, ["--test", "tests/pi-prime.test.mjs", "tests/codemode-recovery.test.mjs"], { cwd: root, env, stdio: "inherit" });
	if (result.error) throw result.error;
	if (result.status !== 0) process.exitCode = 1;
} finally {
	rmSync(work, { force: true, recursive: true, maxRetries: 5, retryDelay: 100 });
}
