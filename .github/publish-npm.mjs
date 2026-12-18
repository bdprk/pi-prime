import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { NATIVE_TARGETS } from "../scripts/install-native.mjs";
import { manifest, platformAliases, root } from "../scripts/npm-pack.mjs";

const registry = "https://registry.npmjs.org";
const { name, version, gitHead } = manifest;
const integrity = bytes => "sha512-" + createHash("sha512").update(bytes).digest("base64");

function releaseFile(target) {
	const v = target ? `${version}-${target}` : version;
	const path = join(root, "dist", target ? "platforms" : "", `${name}-${v}.tgz`);
	const pkg = JSON.parse(execFileSync("tar", ["-xOf", path, "package/package.json"]));
	assert.equal(pkg.name, name);
	assert.equal(pkg.version, v);
	assert.equal(pkg.gitHead, gitHead);
	assert.equal(pkg.scripts, undefined);
	assert.equal(pkg.dependencies, undefined);
	if (target) {
		const [os, cpu] = target.split("-");
		assert.deepEqual(pkg.os, [os]);
		assert.deepEqual(pkg.cpu, [cpu]);
	} else {
		assert.deepEqual(pkg.optionalDependencies, platformAliases());
	}
	return { version: v, tag: target ?? "latest", path, integrity: integrity(readFileSync(path)) };
}

// A retry can resume a partial publication, but it must never trust a different
// tarball under the same immutable version.
export function matchesRelease(file, versions) {
	const published = versions[file.version];
	if (!published) return false;
	assert.equal(published.gitHead, gitHead, `Unexpected source for ${file.version}`);
	assert.equal(published.dist.integrity, file.integrity, `Unexpected tarball for ${file.version}`);
	return true;
}

async function metadata() {
	// Avoid reusing a pre-publication CDN response during registry propagation.
	const res = await fetch(`${registry}/${name}?check=${Date.now()}`, { signal: AbortSignal.timeout(30_000) });
	if (!res.ok) throw Error(`Registry returned HTTP ${res.status}`);
	return (await res.json()).versions;
}

async function downloadable(file, versions) {
	const url = versions[file.version].dist.tarball;
	assert.equal(url, `${registry}/${name}/-/${name}-${file.version}.tgz`);
	const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
	if (!res.ok) return false;
	assert.equal(integrity(Buffer.from(await res.arrayBuffer())), file.integrity, `Corrupt download for ${file.version}`);
	return true;
}

export async function publishSet(platforms, main, { read, available, publish, wait }) {
	const initial = await read();
	const pending = platforms.filter(file => !matchesRelease(file, initial));
	const mainPublished = matchesRelease(main, initial);
	for (const file of pending) await publish(file);
	// npm can acknowledge a publish minutes before the tarball is available.
	// Resolving a missing optional dependency would silently drop the terminal.
	for (let attempt = 0; attempt < 60; attempt++) {
		let ready = false;
		try {
			const versions = await read();
			ready = platforms.every(file => matchesRelease(file, versions)) &&
				(await Promise.all(platforms.map(file => available(file, versions)))).every(Boolean);
		} catch (error) {
			if (error instanceof assert.AssertionError) throw error;
			console.warn("Registry check failed", error.message);
		}
		if (ready) {
			if (!mainPublished) await publish(main);
			return;
		}
		console.log(`Waiting for all native downloads (${attempt + 1}/60)`);
		await wait();
	}
	throw Error("Native tarballs not available. The main package was not published.");
}

async function run() {
	const dry = process.argv[2] === "--dry-run";
	if (!dry) {
		assert.equal(process.argv[2], "--publish");
		assert.equal(process.env.GITHUB_REF, "refs/tags/v" + version);
		assert.match(gitHead, /^[0-9a-f]{40}$/);
	}
	const platforms = NATIVE_TARGETS.map(releaseFile);
	const main = releaseFile();
	const publish = file => execFileSync("npm", ["publish", file.path, "--tag", file.tag, "--access", "public",
		"--registry", registry, ...(dry ? ["--dry-run", "--offline", "--ignore-scripts"] : ["--provenance"])], { stdio: "inherit" });
	if (dry) {
		for (const file of [...platforms, main]) publish(file);
		return;
	}
	await publishSet(platforms, main, { read: metadata, available: downloadable, publish, wait: () => delay(20_000) });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await run();
