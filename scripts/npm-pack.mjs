import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { NATIVE_TARGETS } from "./install-native.mjs";

export const root = fileURLToPath(new URL("../", import.meta.url));
export const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
if (process.env.GITHUB_SHA) {
	assert.match(process.env.GITHUB_SHA, /^[a-f0-9]{40}$/);
	manifest.gitHead = process.env.GITHUB_SHA;
}

export function platformAliases() {
	return Object.fromEntries(NATIVE_TARGETS.map(target => [
		`@l1ngzi/pi-prime-${target}`, `npm:${manifest.name}@${manifest.version}-${target}`,
	]));
}

export function pack(stage, output, pkg) {
	mkdirSync(output, { recursive: true });
	writeFileSync(join(stage, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
	const stdout = execFileSync(process.execPath, [process.env.npm_execpath, "pack", stage, "--ignore-scripts",
		"--offline", "--json", "--pack-destination", output], { cwd: stage, encoding: "utf8" });
	// npm 11 returns an array, npm 12 keys the results by package name.
	const packed = Object.values(JSON.parse(stdout));
	assert.equal(packed.length, 1);
	const [info] = packed;
	assert.equal(info.id, `${pkg.name}@${pkg.version}`);
	console.log(`Packed ${info.filename} (${info.size} bytes)`);
	return { ...info, manifest: pkg, path: join(output, info.filename) };
}

export function packPlatform(work, output, target, bytes) {
	assert(NATIVE_TARGETS.includes(target), `Unsupported native target: ${target}`);
	assert(bytes.length > 0, `Empty native helper for ${target}`);
	const [os, cpu] = target.split("-");
	const stage = join(work, target);
	mkdirSync(stage);
	const binary = os === "win32" ? "pi-prime-terminal.exe" : "pi-prime-terminal";
	const file = join(stage, binary);
	writeFileSync(file, bytes);
	if (os !== "win32") chmodSync(file, 0o755);
	const legal = ["LICENSE", "NOTICE", "THIRD-PARTY-NOTICES.txt"];
	for (const name of legal) copyFileSync(join(root, name), join(stage, name));
	const { name, version, license, repository, gitHead } = manifest;
	const packed = pack(stage, output, {
		name, version: `${version}-${target}`, license, repository, gitHead,
		description: `Native terminal for pi-prime on ${target}. Install pi-prime to select the correct platform automatically.`,
		os: [os], cpu: [cpu],
	});
	assert.deepEqual(packed.files.map(f => f.path).sort(), ["package.json", binary, ...legal].sort());
	if (os !== "win32") assert(packed.files.find(f => f.path === binary).mode & 0o111, "Lost executable mode");
	return packed;
}
