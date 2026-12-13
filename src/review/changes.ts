import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, copyFileSync, createReadStream, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";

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

// Fingerprint the bytes the reviewer actually starts with. A status line can stay
// identical across edits, and the reviewer's own experiments may change its copy.
async function fingerprint(root: string, names: string[], signal: AbortSignal) {
	const hash = createHash("sha256");
	for (const name of names) {
		signal.throwIfAborted();
		const path = join(root, name);
		const stat = lstatSync(path, { throwIfNoEntry: false });
		hash.update(JSON.stringify([name, stat?.size, stat?.mode]));
		if (!stat) continue;
		if (!stat.isFile() || !inside(root, realpathSync.native(path))) throw changed();
		for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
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
			if (inside(root, dest)) throw Error("Choose a temporary directory outside the reviewed repository.");
			const staged = index(root);
			// Local cloning includes staged blobs and local refs without sharing a worktree or hardlinks.
			git(root, ["clone", "--quiet", "--mirror", "--local", "--no-hardlinks", "--", root, join(dest, ".git")]);
			git(dest, ["config", "--local", "core.bare", "false"]);
			git(dest, ["config", "--local", "--remove-section", "remote.origin"]);
			const config = git(root, ["config", "-z", "--get-regexp", "^core\\.(autocrlf|eol|filemode|symlinks)$"]);
			for (const pair of config.split("\0").filter(Boolean)) {
				const [key, value] = pair.split("\n");
				git(dest, ["config", "--local", key, value ?? "true"]);
			}
			git(dest, ["update-index", "-z", "--index-info"], staged);
			for (const name of names) {
				signal.throwIfAborted();
				const from = join(root, name), to = join(dest, name);
				const stat = lstatSync(from, { throwIfNoEntry: false });
				if (!stat) continue; // An unstaged deletion.
				if (!stat.isFile() || !inside(root, realpathSync.native(from)) || !inside(dest, to))
					throw Error("Cannot copy link or nested repository into the review playground: " + name);
				mkdirSync(dirname(to), { recursive: true });
				copyFileSync(from, to, constants.COPYFILE_FICLONE);
			}
			if (head(dest) !== base || index(dest) !== staged || status(dest) !== pending)
				throw Error("Could not reproduce HEAD, index and status in the review playground.");
			const digest = await fingerprint(dest, names, signal);
			return async () => {
				if (head(root) !== base || status(root) !== pending || index(root) !== staged ||
					await fingerprint(root, names, signal) !== digest) throw changed();
			};
		},
	};
}
