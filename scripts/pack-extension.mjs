import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, statSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = join(root, "dist");
const work = mkdtempSync(join(tmpdir(), "pi-prime-pack-"));
const stage = join(work, "package");
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
// Pi displays the package name alone for a root index entry.
const entry = "index.js";
const npm = (...args) => execFileSync(process.execPath, [process.env.npm_execpath, ...args], { cwd: work, encoding: "utf8" });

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
	manifest.scripts = { postinstall: manifest.scripts.postinstall };
	// npm cannot discover the checkout when publishing an already packed tarball.
	if (process.env.GITHUB_SHA) {
		assert.match(process.env.GITHUB_SHA, /^[a-f0-9]{40}$/);
		manifest.gitHead = process.env.GITHUB_SHA;
	}
	delete manifest.files;
	delete manifest.devDependencies;
	writeFileSync(join(stage, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
	for (const name of ["README.md", "CHANGELOG.md", "LICENSE", "NOTICE", "THIRD-PARTY-NOTICES.txt", "scripts/install-native.mjs",
		"src/terminal/native/Cargo.toml", "src/terminal/native/Cargo.lock", "src/terminal/native/src"]) {
		cpSync(join(root, name), join(stage, name), { recursive: true, filter: path => !name.endsWith("/src") || path.endsWith(".rs") || statSync(path).isDirectory() });
	}
	mkdirSync(output, { recursive: true });
	// npm 11 returns an array, npm 12 keys the results by package name.
	const packed = Object.values(JSON.parse(npm("pack", stage, "--ignore-scripts", "--json", "--pack-destination", output)));
	assert.equal(packed.length, 1);
	const [pkg] = packed;
	assert.equal(pkg.id, `${manifest.name}@${manifest.version}`);
	const files = pkg.files.map(item => item.path);
	assert.deepEqual(files.filter(f => /\.[cm]?[jt]s$/.test(f)).sort(), [entry, "scripts/install-native.mjs"]);
	for (const path of ["README.md", "LICENSE", "NOTICE", "THIRD-PARTY-NOTICES.txt", "src/terminal/native/src/main.rs",
		"src/terminal/native/Cargo.toml", "src/terminal/native/Cargo.lock"]) {
		assert.ok(files.includes(path), `Missing ${path}`);
	}
	const tarball = join(output, pkg.filename);
	console.log(`Packed ${pkg.filename} (${pkg.size} bytes)`);
	// Load the real tarball outside the project, with no local dependencies to mask bad imports.
	npm("install", "--prefix", work, "--offline", "--ignore-scripts", "--legacy-peer-deps", "--no-fund", "--no-audit", tarball);
	const installed = join(work, "node_modules", manifest.name);
	assert.deepEqual(JSON.parse(readFileSync(join(installed, "package.json"), "utf8")), manifest);
	const binary = process.platform === "win32" ? "pi-prime-terminal.exe" : "pi-prime-terminal";
	cpSync(resolve(process.env.PI_PRIME_TERMINAL_BIN || join(root, "bin", binary)), join(installed, "bin", binary));
	const env = { ...process.env, PI_PRIME_TEST_PACKAGE: installed, PI_OFFLINE: "1" };
	delete env.PI_PRIME_TERMINAL_BIN;
	const result = spawnSync(process.execPath, ["--test", "tests/pi-prime.test.mjs", "tests/codemode-recovery.test.mjs"], { cwd: root, env, stdio: "inherit" });
	if (result.error) throw result.error;
	if (result.status !== 0) process.exitCode = 1;
} finally {
	rmSync(work, { force: true, recursive: true, maxRetries: 5, retryDelay: 100 });
}
