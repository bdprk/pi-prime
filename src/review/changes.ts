import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { setImmediate } from "node:timers/promises";

export function inside(root: string, path: string) {
	const rel = relative(root, path);
	return !isAbsolute(rel) && !/^\.\.(?:[\\/]|$)/.test(rel);
}

function git(cwd: string, args: string[], input = "") {
	const r = spawnSync("git", ["--no-optional-locks", ...args], {
		cwd, windowsHide: true, input, encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
	});
	if (r.error) throw r.error;
	if (r.status !== 0 && !(r.status === 1 && args.includes("--get-regexp"))) throw Error("Git " + args[0] + " failed. " + r.stderr.trim().slice(0, 300));
	return r.stdout;
}

const status = (cwd: string) =>
	git(cwd, ["-c", "core.quotePath=false", "status", "--porcelain=v1", "--no-renames", "-uall"]);
const head = (cwd: string) => git(cwd, ["rev-parse", "--revs-only", "HEAD"]).trim();
const index = (cwd: string) => git(cwd, ["ls-files", "--stage", "-z"]);
const files = (cwd: string) =>
	git(cwd, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]).split("\0").filter(Boolean);

const changed = () => Error("The review target changed. Run /review again.");

// Hash the exact bytes written to the copy, then repeat without a destination
// before handoff. An already-modified file can change without changing Git status.
async function snapshot(root: string, names: string[], signal: AbortSignal, dest?: string) {
	const hash = createHash("sha256");
	const dirs = new Set([dest]);
	const buffer = Buffer.allocUnsafe(64 * 1024);
	for (const name of names) {
		signal.throwIfAborted();
		const path = join(root, name);
		const stat = lstatSync(path, { throwIfNoEntry: false });
		hash.update(JSON.stringify([name, stat?.size, stat?.mode]));
		if (!stat) continue; // An unstaged deletion.
		if (!stat.isFile() || !inside(root, realpathSync.native(path))) {
			if (dest) throw Error("Cannot copy link or nested repository into the review playground: " + name);
			throw changed();
		}
		const input = openSync(path, "r");
		let output: number | undefined;
		try {
			if (dest) {
				const to = join(dest, name);
				if (!inside(dest, to)) throw Error("Invalid Git path: " + name);
				const dir = dirname(to);
				if (!dirs.has(dir)) {
					mkdirSync(dir, { recursive: true });
					dirs.add(dir);
				}
				output = openSync(to, "wx", stat.mode & 0o777);
			}
			for (;;) {
				const n = readSync(input, buffer);
				if (!n) break;
				const bytes = buffer.subarray(0, n);
				hash.update(bytes);
				if (output !== undefined) writeFileSync(output, bytes);
				// Yield even while copying a single large file so Esc can cancel it.
				await setImmediate(undefined, { signal });
			}
		} finally {
			closeSync(input);
			if (output !== undefined) closeSync(output);
		}
	}
	return hash.digest("hex");
}

export function workspace(cwd: string) {
	// An inherited Git override could redirect writes in the copy to another index or worktree.
	const override = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY"]
		.find(key => process.env[key]);
	if (override) throw Error("Unset " + override + " before starting a review.");
	const root = realpathSync.native(git(cwd, ["rev-parse", "--show-toplevel"]).trimEnd());
	const base = head(root);
	const pending = status(root);
	const names = files(root);
	const docs = names.filter((p) => /(^|\/)(AGENTS(\.override)?|CLAUDE)\.md$/i.test(p));

	return {
		base,
		dirty: !!pending,
		overview: JSON.stringify({
			head: base || null, status: pending.slice(0, 6000) || "clean",
			instructions: docs.slice(0, 60), truncated: pending.length > 6000 || docs.length > 60,
		}),
		async prepare(dest: string, signal: AbortSignal) {
			signal.throwIfAborted();
			// A temporary directory may be reached through an alias (e.g. /var on macOS).
			dest = join(realpathSync.native(dirname(dest)), basename(dest));
			if (inside(root, dest)) throw Error("Choose a temporary directory outside the reviewed repository.");
			if (lstatSync(dest, { throwIfNoEntry: false })) throw Error("Review destination must be new.");
			const staged = index(root);
			// Borrow Git objects through alternates. Refs, index and working files remain private.
			const config = git(root, ["config", "-z", "--get-regexp", "^core\\.(autocrlf|eol|filemode|symlinks)$"]);
			const options = config.split("\0").filter(Boolean).flatMap(pair => ["-c", pair.includes("\n") ? pair.replace("\n", "=") : pair + "=true"]);
			git(root, ["clone", "--quiet", "--mirror", "--local", "--shared", ...options, "--", root, join(dest, ".git")]);
			git(dest, ["config", "--local", "core.bare", "false"]);
			git(dest, ["config", "--local", "--remove-section", "remote.origin"]);
			git(dest, ["update-index", "-z", "--index-info"], staged);
			const digest = await snapshot(root, names, signal, dest);
			if (head(dest) !== base || index(dest) !== staged || status(dest) !== pending)
				throw Error("Could not reproduce HEAD, index and status in the review playground.");
			return async () => {
				if (head(root) !== base || status(root) !== pending || index(root) !== staged ||
					await snapshot(root, names, signal) !== digest) throw changed();
			};
		},
	};
}
