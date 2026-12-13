import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { setImmediate } from "node:timers/promises";
import { promisify } from "node:util";

export function inside(root: string, path: string) {
	const rel = relative(root, path);
	return !isAbsolute(rel) && !/^\.\.(?:[\\/]|$)/.test(rel);
}

const exec = promisify(execFile);

async function git(cwd: string, args: string[], input?: string) {
	const task = exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args], {
		cwd, windowsHide: true, encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
	});
	// update-index can exit before consuming a large index. Report its Git error first.
	let pipeError: Error | undefined;
	if (input !== undefined) task.child.stdin?.on("error", error => { pipeError = error; }).end(input);
	try {
		const { stdout } = await task;
		if (pipeError) throw pipeError;
		return stdout;
	} catch (error) {
		if (args.includes("--get-regexp") && (error as { code?: number }).code === 1) return "";
		throw error;
	}
}

// Don't let cleanup race a sibling that's still writing to the playground.
async function together<T extends unknown[]>(...jobs: { [K in keyof T]: Promise<T[K]> }): Promise<T> {
	try {
		return await Promise.all(jobs);
	} catch (error) {
		await Promise.allSettled(jobs);
		throw error;
	}
}

async function inspect(cwd: string) {
	// Porcelain v2 includes HEAD. Keep the raw NUL-delimited records for comparison,
	// excluding branch/upstream labels that can differ in a local mirror.
	const [status, staged] = await together(
		git(cwd, ["status", "--porcelain=v2", "--branch", "--no-ahead-behind", "--no-renames", "-uall", "-z"]),
		git(cwd, ["ls-files", "--full-name", "--stage", "-z", "--", ":/"]),
	);
	const entries = status.split("\0");
	const oid = entries.find(s => s.startsWith("# branch.oid "))?.split(" ")[2];
	if (!oid) throw Error("Could not identify the review baseline.");
	const base = oid === "(initial)" ? "" : oid;
	const pending = entries.filter(s => s && !s.startsWith("# ")).join("\0");
	return { base, pending, staged };
}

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

async function mirror(root: string, dest: string, staged: string, config: string, signal: AbortSignal) {
	// Ask Git for a template-free mirror. No sample hooks, remotes or background
	// filesystem monitor should outlive the short-lived checkout.
	const options = config.split("\0").filter(Boolean).flatMap(pair => ["-c", pair.includes("\n") ? pair.replace("\n", "=") : pair + "=true"]);
	signal.throwIfAborted();
	await git(root, [
		"clone", "--quiet", "--template=", "--mirror", "--local", "--shared",
		"-c", "core.fsmonitor=false", ...options, "--", root, join(dest, ".git"),
	]);
	signal.throwIfAborted();
	await git(dest, ["config", "--local", "core.bare", "false"]);
	signal.throwIfAborted();
	await git(dest, ["config", "--local", "--remove-section", "remote.origin"]);
	signal.throwIfAborted();
	await git(dest, ["update-index", "-z", "--index-info"], staged);
}

export async function workspace(cwd: string) {
	// An inherited Git override could redirect writes in the copy to another index or worktree.
	const override = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY"]
		.find(key => process.env[key]);
	if (override) throw Error("Unset " + override + " before starting a review.");
	const { base, pending, staged } = await inspect(cwd);
	// Conflict stages can name the same working file more than once.
	const tracked = new Set<string>();
	for (const line of staged.split("\0")) if (line) tracked.add(line.slice(line.indexOf("\t") + 1));
	const names = [...tracked];
	const summary = pending.split("\0").map(line => {
		if (line.startsWith("? ")) {
			names.push(line.slice(2));
			return "?" + line;
		}
		// Fields before the path: 8 in an ordinary v2 record, 10 for unmerged files.
		if (!line) return "";
		const fields = line.split(" ");
		return fields[1].replaceAll(".", " ") + " " + fields.slice(fields[0] === "u" ? 10 : 8).join(" ");
	}).join("\n");
	const docs = names.filter((p) => /(^|\/)(AGENTS(\.override)?|CLAUDE)\.md$/i.test(p));
	const matches = (view: Awaited<ReturnType<typeof inspect>>) =>
		view.base === base && view.staged === staged && view.pending === pending;
	return {
		base,
		dirty: !!pending,
		overview: JSON.stringify({
			head: base || null, status: summary.slice(0, 6000) || "clean",
			instructions: docs.slice(0, 60), truncated: summary.length > 6000 || docs.length > 60,
		}),
		async prepare(dest: string, signal: AbortSignal) {
			signal.throwIfAborted();
			// Neither root discovery nor checkout configuration is needed for the first model request.
			const [top, config] = await together(
				git(cwd, ["rev-parse", "--show-toplevel"]),
				git(cwd, ["config", "-z", "--get-regexp", "^core\\.(autocrlf|eol|filemode|symlinks)$"]),
			);
			signal.throwIfAborted();
			const root = realpathSync.native(top.slice(0, -1));
			dest = join(realpathSync.native(dirname(dest)), basename(dest));
			if (inside(root, dest)) throw Error("Choose a temporary directory outside the reviewed repository.");
			if (lstatSync(dest, { throwIfNoEntry: false })) throw Error("Review destination must be new.");
			mkdirSync(dest);
			const [digest] = await together(
				snapshot(root, names, signal, dest),
				mirror(root, dest, staged, config, signal),
			);
			signal.throwIfAborted();
			if (!matches(await inspect(dest)))
				throw Error("Could not reproduce HEAD, index and status in the review playground.");
			return async () => {
				const [now, current] = await together(inspect(root), snapshot(root, names, signal));
				if (!matches(now) || current !== digest) throw changed();
			};
		},
	};
}
