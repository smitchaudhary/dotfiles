import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import type { ActorWorkspace, VcsPreference } from "./types.ts";

const execFileAsync = promisify(execFile);

export interface DetectedVcs {
	vcs: "jj" | "git";
	repoRoot: string;
}

function findAncestorWithDir(startDir: string, marker: string): string | null {
	let current = path.resolve(startDir);
	while (true) {
		const candidate = path.join(current, marker);
		if (fs.existsSync(candidate)) {
			return current;
		}
		const parent = path.dirname(current);
		if (parent === current) return null;
		current = parent;
	}
}

export async function detectVcs(cwd: string, preference: VcsPreference): Promise<DetectedVcs | null> {
	const tryJj = async (): Promise<DetectedVcs | null> => {
		const markerRoot = findAncestorWithDir(cwd, ".jj");
		if (!markerRoot) return null;
		try {
			const { stdout } = await execFileAsync("jj", ["root"], { cwd: markerRoot, timeout: 10_000 });
			const root = stdout.trim();
			return root ? { vcs: "jj", repoRoot: root } : { vcs: "jj", repoRoot: markerRoot };
		} catch {
			return null;
		}
	};

	const tryGit = async (): Promise<DetectedVcs | null> => {
		const markerRoot = findAncestorWithDir(cwd, ".git");
		if (!markerRoot) return null;
		try {
			const { stdout } = await execFileAsync("git", ["rev-parse", "--show-toplevel"], {
				cwd: markerRoot,
				timeout: 10_000,
			});
			const root = stdout.trim();
			return root ? { vcs: "git", repoRoot: root } : { vcs: "git", repoRoot: markerRoot };
		} catch {
			return null;
		}
	};

	if (preference === "jj") return tryJj();
	if (preference === "git") return tryGit();

	// "auto": prefer jj over git (colocated jj+git repos use jj cleanly without branch clutter)
	return (await tryJj()) ?? (await tryGit());
}

export async function createIsolatedWorkspace(options: {
	cwd: string;
	vcsPreference: VcsPreference;
	workspaceDir: string;
	workspaceName: string;
}): Promise<ActorWorkspace> {
	const detected = await detectVcs(options.cwd, options.vcsPreference);
	if (!detected) {
		throw new Error(
			`Workspace isolation is enabled (vcs=${options.vcsPreference}), but no ${
				options.vcsPreference === "auto" ? "jj or git" : options.vcsPreference
			} repository was found for "${options.cwd}".`,
		);
	}

	const workspaceDir = path.resolve(options.workspaceDir);
	fs.mkdirSync(path.dirname(workspaceDir), { recursive: true });
	if (fs.existsSync(workspaceDir)) {
		fs.rmSync(workspaceDir, { recursive: true, force: true });
	}

	const safeName = options.workspaceName.replace(/[^a-zA-Z0-9._-]+/g, "-");

	if (detected.vcs === "jj") {
		await execFileAsync(
			"jj",
			["workspace", "add", workspaceDir, "--name", safeName, "-r", "@"],
			{ cwd: detected.repoRoot, timeout: 30_000 },
		);
		return {
			vcs: "jj",
			name: safeName,
			path: workspaceDir,
			repoRoot: detected.repoRoot,
		};
	}

	await execFileAsync(
		"git",
		["worktree", "add", "--detach", workspaceDir, "HEAD"],
		{ cwd: detected.repoRoot, timeout: 30_000 },
	);
	return {
		vcs: "git",
		name: safeName,
		path: workspaceDir,
		repoRoot: detected.repoRoot,
	};
}

export async function getWorkspaceDiff(workspace: ActorWorkspace): Promise<string> {
	if (!fs.existsSync(workspace.path)) {
		return `(workspace directory missing: ${workspace.path})`;
	}

	try {
		if (workspace.vcs === "jj") {
			const [statusRes, diffRes] = await Promise.all([
				execFileAsync("jj", ["status", "--no-pager"], { cwd: workspace.path, timeout: 15_000 }),
				execFileAsync("jj", ["diff", "--no-pager"], {
					cwd: workspace.path,
					timeout: 15_000,
					maxBuffer: 4 * 1024 * 1024,
				}),
			]);
			const parts = [statusRes.stdout.trim(), diffRes.stdout.trim()].filter(Boolean);
			return parts.join("\n\n") || "(no changes in jj workspace)";
		}

		const [statusRes, diffRes] = await Promise.all([
			execFileAsync("git", ["status", "--short"], { cwd: workspace.path, timeout: 15_000 }),
			execFileAsync("git", ["diff", "HEAD"], {
				cwd: workspace.path,
				timeout: 15_000,
				maxBuffer: 4 * 1024 * 1024,
			}),
		]);
		const parts = [statusRes.stdout.trim(), diffRes.stdout.trim()].filter(Boolean);
		return parts.join("\n\n") || "(no changes in git worktree)";
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return `(failed to inspect ${workspace.vcs} diff: ${msg})`;
	}
}

export async function removeIsolatedWorkspace(workspace: ActorWorkspace): Promise<void> {
	if (workspace.vcs === "jj") {
		try {
			await execFileAsync("jj", ["workspace", "forget", workspace.name], {
				cwd: workspace.repoRoot,
				timeout: 15_000,
			});
		} catch {
			// Workspace may already be forgotten; still clean directory
		}
		fs.rmSync(workspace.path, { recursive: true, force: true });
		return;
	}

	try {
		await execFileAsync("git", ["worktree", "remove", "--force", workspace.path], {
			cwd: workspace.repoRoot,
			timeout: 15_000,
		});
	} catch {
		fs.rmSync(workspace.path, { recursive: true, force: true });
		try {
			await execFileAsync("git", ["worktree", "prune"], { cwd: workspace.repoRoot, timeout: 10_000 });
		} catch {
			// Best-effort prune
		}
	}
}
