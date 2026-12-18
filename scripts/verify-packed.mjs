import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { promisify } from "node:util";
import { NATIVE_TARGETS } from "./install-native.mjs";
import { root } from "./npm-pack.mjs";

// Exercise Pi's actual npm install path before any of these versions are public.
// Serve metadata for every target. Fetching even one foreign binary fails the check.
export async function installPacked(work, main, native, binary) {
	const { name, version } = main.manifest;
	const target = `${process.platform}-${process.arch}`;
	const files = new Map([main, native].map(pkg => [`/${name}/-/${pkg.filename}`, readFileSync(pkg.path)]));
	const downloads = [];
	const versions = {};
	const server = createServer((req, res) => {
		const path = req.url.split("?")[0];
		if (path === `/${name}`) {
			res.setHeader("Content-Type", "application/json");
			res.end(JSON.stringify({ name, "dist-tags": { latest: version }, versions }));
			return;
		}
		if (path.endsWith(".tgz")) downloads.push(path);
		if (!files.has(path)) return res.writeHead(404).end("{}");
		res.end(files.get(path));
	});
	server.listen(0, "127.0.0.1");
	try {
		await once(server, "listening");
		const registry = `http://127.0.0.1:${server.address().port}`;
		for (const platform of NATIVE_TARGETS) {
			const [os, cpu] = platform.split("-");
			const v = `${version}-${platform}`;
			versions[v] = { name, version: v, os: [os], cpu: [cpu], dist: { tarball: `${registry}/${name}/-/${name}-${v}.tgz` } };
		}
		for (const pkg of [main, native]) {
			const path = `/${name}/-/${pkg.filename}`;
			const integrity = "sha512-" + createHash("sha512").update(files.get(path)).digest("base64");
			versions[pkg.manifest.version] = { ...pkg.manifest, dist: { tarball: registry + path, integrity } };
		}
		const cli = join(root, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
		await promisify(execFile)(process.execPath, [cli, "--agent-dir", work, "install", `npm:${name}`], {
			cwd: work, timeout: 60_000, windowsHide: true,
			env: {
				...process.env, PI_SKIP_VERSION_CHECK: "1", npm_config_registry: registry + "/",
				npm_config_cache: join(work, "cache"), npm_config_ignore_scripts: "true",
				npm_config_audit: "false", npm_config_fetch_retries: "0", npm_config_update_notifier: "false",
			},
		});
		assert.deepEqual(downloads.sort(), [...files.keys()].sort());
		const installed = join(work, "npm/node_modules", name);
		const req = createRequire(join(installed, "package.json"));
		assert.deepEqual(req("./package.json"), main.manifest);
		const helper = req.resolve(`@l1ngzi/pi-prime-${target}/${process.platform === "win32" ? "pi-prime-terminal.exe" : "pi-prime-terminal"}`);
		assert(readFileSync(helper).equals(binary), "Installed native executable differs from the build");
		console.log("Verified script-free Pi install:", downloads.join(" "));
		return installed;
	} finally {
		server.close();
		server.closeAllConnections();
	}
}
