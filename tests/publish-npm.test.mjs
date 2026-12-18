import assert from "node:assert/strict";
import test from "node:test";
import { publishSet } from "../.github/publish-npm.mjs";
import { manifest, platformAliases } from "../scripts/npm-pack.mjs";

const main = { version: manifest.version, tag: "latest", integrity: "main" };
const platforms = Object.entries(platformAliases()).map(([alias, spec]) => {
	const target = alias.slice("@l1ngzi/pi-prime-".length);
	return { version: spec.slice("npm:pi-prime@".length), tag: target, integrity: target };
});
const entry = file => ({ gitHead: manifest.gitHead, dist: { integrity: file.integrity } });
const registry = files => Object.fromEntries(files.map(file => [file.version, entry(file)]));

test("npm variants use the same package name and pin each supported architecture", () => {
	const targets = ["darwin", "linux", "win32"].flatMap(os => ["arm64", "x64"].map(cpu => os + "-" + cpu));
	assert.deepEqual(platformAliases(), Object.fromEntries(targets.map(target =>
		["@l1ngzi/pi-prime-" + target, "npm:pi-prime@" + main.version + "-" + target])));
});

test("publish latest only after all six versions and their actual downloads are ready", async () => {
	const sent = [];
	const fetched = new Set();
	let waits = 0;
	await publishSet(platforms, main, {
		read: async () => registry(waits ? platforms : platforms.slice(0, 1)),
		publish(file) { sent.push(file.tag); },
		available: async file => {
			if (waits === 1 && file === platforms[1]) return false;
			fetched.add(file.tag);
			return true;
		},
		wait: async () => {
			assert(!sent.includes("latest"));
			assert(++waits <= 2);
		},
	});
	assert.equal(waits, 2);
	assert.equal(fetched.size, 6);
	assert.deepEqual(sent, [...platforms.slice(1).map(file => file.tag), "latest"]);
});

test("a matching release is idempotent and an existing mismatched tarball stops publication", async () => {
	const seen = registry([...platforms, main]);
	const io = {
		read: async () => seen, publish: () => assert.fail("unexpected publish"),
		available: async () => true, wait: () => assert.fail("unexpected retry"),
	};
	await publishSet(platforms, main, io);
	seen[main.version].dist.integrity = "wrong";
	await assert.rejects(publishSet(platforms, main, io), /Unexpected tarball/);
	seen[main.version] = entry(main);
	seen[platforms[1].version].gitHead = "different";
	await assert.rejects(publishSet(platforms, main, io), /Unexpected source/);
});

test("abort on a corrupt download or failed npm publish, without repeating a write", async () => {
	const seen = registry(platforms);
	const sent = [];
	const io = {
		read: async () => seen,
		publish(file) { sent.push(file.tag); throw Error("publish failed"); },
		available: async () => true, wait: () => assert.fail("unexpected retry"),
	};
	await assert.rejects(publishSet(platforms, main, {
		...io, available: async () => assert.fail("corrupt download"),
	}), /corrupt download/);
	assert.deepEqual(sent, []);
	await assert.rejects(publishSet(platforms, main, io), /publish failed/);
	assert.deepEqual(sent, ["latest"]);
});
