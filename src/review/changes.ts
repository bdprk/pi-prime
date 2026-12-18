import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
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
		if ((args.includes("--get-regexp") || args[0] === "check-ignore") && (error as { code?: number }).code === 1) return "";
		if ((error as { code?: number }).code === 128 && /^fatal: not a git repository\b/im.test((error as { stderr?: string }).stderr ?? "")) {
			throw new Error("Independent review requires a Git working tree. Start Pi inside the repository.", { cause: error });
		}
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

const changed = () => Error("The review target changed. The report no longer applies to the current snapshot.");

async function refs(cwd: string) {
	const list = await git(cwd, ["for-each-ref", "--format=%(refname) %(objectname)"]);
	return new Map(list.trimEnd().split("\n").filter(Boolean).map(line => {
		const [ref, oid] = line.split(" ");
		return [ref, oid] as const;
	}));
}

// A ref can touch Chinese prose or a Git range delimiter. Keep "origin/main"
// distinct from both "main" and "origin/main-next".
function mentionsRef(scope: string, ref: string) {
	const short = ref.replace(/^refs\/(heads|tags|remotes)\//, "");
	if (!scope.includes(short)) return false;
	return [short, ref.slice(5), ref].some(name => {
		const literal = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		return new RegExp("(?<![\\w./+-])" + literal + "(?![\\w/+-]|\\.\\w)").test(scope);
	});
}

// A tracked directory can become a plain file. Its old children are deletions,
// even on platforms where lstat reports ENOTDIR instead of ENOENT.
function entry(path: string) {
	try {
		return lstatSync(path, { throwIfNoEntry: false });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
		return undefined;
	}
}

function canonical(path: string): string {
	const absolute = resolve(path);
	if (entry(absolute)) return realpathSync.native(absolute);
	const parent = dirname(absolute);
	return parent === absolute ? absolute : join(canonical(parent), basename(absolute));
}

type Tree = Map<string, "file" | "gitlink" | "untracked">;

// Hash the exact bytes written to the copy, then repeat without a destination
// before handoff. An already-modified file can change without changing Git status.
async function snapshot(root: string, tree: Tree, signal: AbortSignal, dest?: string) {
	const hash = createHash("sha256");
	const dirs = new Set([dest]);
	const buffer = Buffer.allocUnsafe(64 * 1024);
	for (const [name, kind] of tree) {
		signal.throwIfAborted();
		const path = join(root, name);
		if (!inside(root, path)) throw Error("Invalid Git path: " + name);
		const stat = entry(path);
		hash.update(JSON.stringify([name, stat?.isDirectory() ? 0 : stat?.size, stat?.mode]));
		if (!stat) continue; // An unstaged deletion.
		const local = inside(root, realpathSync.native(path));
		if (local && stat.isDirectory()) {
			// Git lists the new contents separately when a tracked file becomes a directory.
			if (kind === "file" && !entry(join(path, ".git"))) continue;
			if (kind === "gitlink" && !readdirSync(path).length) {
				if (dest) mkdirSync(join(dest, name), { recursive: true });
				continue;
			}
		}
		if (!stat.isFile() || !local) {
			if (dest) throw Error("Cannot copy link or nested repository into the review playground: " + name);
			throw changed();
		}
		const input = openSync(path, "r");
		let output: number | undefined;
		try {
			if (dest) {
				const to = join(dest, name);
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

export async function workspace(cwd: string, transcripts: string[] = []) {
	// An inherited Git override could redirect writes in the copy to another index or worktree.
	const override = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY"]
		.find(key => process.env[key]);
	if (override) throw Error("Unset " + override + " before starting a review.");
	const [{ base, pending, staged }, top] = await together(inspect(cwd), git(cwd, ["rev-parse", "--show-toplevel"]));
	const root = realpathSync.native(top.slice(0, -1));
	// Reject visible session files before copying any history or spending a model turn.
	const files = transcripts.map(canonical).filter(path => inside(root, path));
	if (files.length) {
		const paths = files.map(file => relative(root, file).split(sep).join("/"));
		const ignored = await git(root, ["check-ignore", "-z", "--stdin"], paths.join("\0") + "\0");
		if (paths.some(file => !ignored.split("\0").includes(file))) {
			throw Error("Review session files would be visible in the repository. Move --session-dir outside the repository or gitignore the session files.");
		}
	}
	// Conflict stages can name the same working file more than once.
	const tree: Tree = new Map();
	const index = staged.split("\0").filter(Boolean);
	const nameOf = (line: string) => line.slice(line.indexOf("\t") + 1);
	for (const line of index) tree.set(nameOf(line), line.startsWith("160000 ") ? "gitlink" : "file");
	const intents = new Set<string>();
	const summary = pending.split("\0").map(line => {
		if (line.startsWith("? ")) {
			tree.set(line.slice(2), "untracked");
			return "?" + line;
		}
		// Fields before the path: 8 in an ordinary v2 record, 10 for unmerged files.
		if (!line) return "";
		const fields = line.split(" ");
		const path = fields.slice(fields[0] === "u" ? 10 : 8).join(" ");
		if (fields[1] === ".A") intents.add(path);
		return fields[1].replaceAll(".", " ") + " " + path;
	}).join("\n");
	const docs = [...tree.keys()].filter((p) => /(^|\/)(AGENTS(\.override)?|CLAUDE)\.md$/i.test(p));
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
			dest = join(realpathSync.native(dirname(dest)), basename(dest));
			if (inside(root, dest)) throw Error("Choose a temporary directory outside the reviewed repository.");
			if (lstatSync(dest, { throwIfNoEntry: false })) throw Error("Review destination must be new.");
			mkdirSync(dest);
			// --index-info cannot represent CE_INTENT_TO_ADD. Replay those paths
			// with Git itself after the working files exist, including literal pathspecs.
			const normal = intents.size ? index.filter(line => !intents.has(nameOf(line))).map(line => line + "\0").join("") : staged;
			const config = git(root, ["config", "-z", "--get-regexp", "^core\\.(autocrlf|eol|filemode|symlinks)$"]);
			const [digest] = await together(
				snapshot(root, tree, signal, dest),
				config.then(value => mirror(root, dest, normal, value, signal)),
			);
			signal.throwIfAborted();
			if (intents.size) await git(dest, ["--literal-pathspecs", "add", "-f", "-N",
				"--pathspec-from-file=-", "--pathspec-file-nul"], [...intents].join("\0") + "\0");
			const [copy, baseline] = await together(inspect(dest), refs(dest));
			if (!matches(copy))
				throw Error("Could not reproduce HEAD, index and status in the review playground.");
			return async (scope?: string) => {
				const [now, current, latest] = await together(inspect(root), snapshot(root, tree, signal), refs(root));
				if (!matches(now) || current !== digest) throw changed();
				const moved: { ref: string; reviewed: string | null; current: string | null }[] = [];
				const named = scope?.replace(/\.{2,}/g, " ");
				for (const ref of new Set([...baseline.keys(), ...latest.keys()])) {
					if (baseline.get(ref) === latest.get(ref)) continue;
					if (named === undefined || mentionsRef(named, ref)) throw changed();
					moved.push({ ref, reviewed: baseline.get(ref) ?? null, current: latest.get(ref) ?? null });
				}
				return moved;
			};
		},
	};
}
