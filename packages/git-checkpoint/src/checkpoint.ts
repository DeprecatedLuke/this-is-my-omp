/**
 * Two-stage local WIP checkpoint commits across the workspace's git repos.
 *
 * Without names, list the dirty repos and commit nothing, so the caller must name
 * exactly the repos it is responsible for. With names, every name must match a dirty
 * repo before anything is committed. The `git_checkpoint` tool and the
 * `/git-checkpoint` command share this module so they can never drift on matching
 * rules, ordering, or failure isolation.
 */
import * as path from "node:path";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { detectGitRepos, discoverNestedGitRepos, formatRepoLabel } from "@oh-my-pi/pi-coding-agent/patches";
import { buildSecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets";
import { cfgSecretsEnabled, isSecretsScannerEnabled } from "@oh-my-pi/pi-coding-agent/secrets/settings";
import {
	type CommitMessageRedactionOptions,
	generateCommitMessage,
} from "@oh-my-pi/pi-coding-agent/utils/commit-message-generator";
import { commitLikeGit } from "@oh-my-pi/pi-coding-agent/utils/git-commit";
import * as vcs from "@oh-my-pi/pi-natives/vcs";

/** A repository with uncommitted changes, as reported by {@link dirtyRepos}. */
export interface DirtyRepo {
	repoPath: string;
	/** Display/selection label relative to the cwd checkpoint ran from (see `formatRepoLabel`). */
	label: string;
	changedFiles: number;
	/** Porcelain-v1 status paths of the changed files, in `git status` order. */
	files: string[];
}

export interface CheckpointRepoEntry {
	repoPath: string;
	label: string;
	status: "committed" | "skipped" | "failed";
	sha?: string;
	filesChanged: number;
	message?: string;
	reason?: "no-changes";
	error?: string;
}

/** Model access for the commit stage. */
export interface CheckpointCommitDeps {
	modelRegistry: ModelRegistry;
	settings: Settings;
	sessionId?: string;
	/** Masks and restores configured secrets around the commit-message model call. */
	redaction?: CommitMessageRedactionOptions;
}

export interface CheckpointCommitOptions extends CheckpointCommitDeps {
	cwd: string;
}

/** Outcome of one {@link runCheckpointStage} call. */
export type CheckpointStageResult =
	| { stage: "clean" }
	| { stage: "listed"; dirty: DirtyRepo[] }
	| { stage: "unmatched"; unmatched: string[]; dirty: DirtyRepo[] }
	| { stage: "committed"; dirty: DirtyRepo[]; entries: CheckpointRepoEntry[] };

/** One changed file of a repo; a renamed file also names where it came from. */
interface ChangedPath {
	path: string;
	from?: string;
}

/**
 * Changed and untracked files of `repoPath`, leaving out the nested repositories inside
 * it: each is checkpointed on its own and must never be staged into its parent as a
 * gitlink. Gitignored files are not listed.
 */
async function changedPaths(repoPath: string, nestedRepoPaths: readonly string[]): Promise<ChangedPath[]> {
	const nested = nestedRepoPaths.map(nestedPath => path.relative(repoPath, nestedPath).replaceAll("\\", "/"));
	const status = await vcs.requireGit(repoPath).statusPorcelain({ untracked: "all", nulTerminated: true });
	const fields = status.split("\0");
	const changes: ChangedPath[] = [];
	for (let index = 0; index < fields.length; index++) {
		// `XY path`; a rename or copy is followed by a field holding its old path.
		const field = fields[index]!;
		if (field.length < 4) continue;
		const from = /[RC]/.test(field.slice(0, 2)) ? fields[++index] : undefined;
		const file = field.slice(3);
		if (nested.some(dir => file === dir || file.startsWith(`${dir}/`))) continue;
		changes.push({ path: file, from });
	}
	return changes;
}

/**
 * Enumerate every dirty git repository under the git repo that contains `cwd`
 * (the nearest enclosing repo, not an outer parent repo it may be nested in), plus
 * the unlinked nested repos discovered beneath it. Nested repos are excluded from the
 * root's status so a dirty child does not also mark the parent dirty.
 */
export async function dirtyRepos(cwd: string): Promise<DirtyRepo[]> {
	const detected = await detectGitRepos(cwd);
	if (!detected) return [];
	const { repos: allRepos } = detected;
	const dirty: DirtyRepo[] = [];
	const changes = await Promise.all(
		allRepos.map(repoPath =>
			changedPaths(
				repoPath,
				allRepos.filter(other => other !== repoPath),
			),
		),
	);
	for (const [index, repoPath] of allRepos.entries()) {
		const files = changes[index]!.map(change => change.path);
		if (files.length === 0) continue;
		dirty.push({ repoPath, label: formatRepoLabel(cwd, repoPath), changedFiles: files.length, files });
	}
	return dirty;
}

/**
 * Map user/agent-supplied repo names onto dirty repos. A name matches a repo by its
 * label (as printed by the listing stage) or by a path that resolves to the repo root
 * relative to `cwd`. Names that match no dirty repo are returned in `unmatched` so the
 * caller can refuse the whole request instead of committing a partial selection.
 */
export function selectDirtyRepos(
	cwd: string,
	dirty: readonly DirtyRepo[],
	names: readonly string[],
): { selected: DirtyRepo[]; unmatched: string[] } {
	const selected: DirtyRepo[] = [];
	const unmatched: string[] = [];
	for (const name of names) {
		const resolved = path.resolve(cwd, name);
		const match = dirty.find(repo => repo.label === name || path.resolve(repo.repoPath) === resolved);
		if (!match) {
			unmatched.push(name);
			continue;
		}
		if (!selected.includes(match)) selected.push(match);
	}
	return { selected, unmatched };
}

/**
 * Commit each given repo with a model-generated message. Nested repos are excluded from
 * a parent's staging so they are never embedded as gitlinks. A repo whose staging comes
 * up empty is `skipped`; per-repo failures are reported in the entry so one failure does
 * not block its siblings.
 */
export async function commitCheckpointRepos(
	repos: readonly DirtyRepo[],
	options: CheckpointCommitOptions,
): Promise<CheckpointRepoEntry[]> {
	// Callers may pass a live session redactor; otherwise build one here so no caller
	// ever ships a diff with configured secrets to the message model.
	const obfuscator =
		options.redaction || !isSecretsScannerEnabled(cfgSecretsEnabled.get(options.settings))
			? undefined
			: await buildSecretObfuscator({
					cwd: options.cwd,
					agentDir: options.settings.getAgentDir(),
					includeScanner: true,
				});
	const redaction =
		options.redaction ??
		(obfuscator
			? {
					obfuscate: (text: string) => obfuscator.obfuscate(text),
					deobfuscate: (text: string) => obfuscator.deobfuscate(text),
				}
			: undefined);
	const entries: CheckpointRepoEntry[] = [];
	for (const repo of repos) {
		try {
			entries.push(await commitSingleRepo(repo, { ...options, redaction }));
		} catch (error) {
			entries.push({
				repoPath: repo.repoPath,
				label: repo.label,
				status: "failed",
				filesChanged: 0,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	return entries;
}

/**
 * Two-stage checkpoint: list the dirty repos when `names` is empty, otherwise commit
 * exactly the named ones once every name matched a dirty repo.
 */
export async function runCheckpointStage(
	cwd: string,
	names: readonly string[],
	deps: CheckpointCommitDeps,
): Promise<CheckpointStageResult> {
	const dirty = await dirtyRepos(cwd);
	if (dirty.length === 0) return { stage: "clean" };
	if (names.length === 0) return { stage: "listed", dirty };
	const { selected, unmatched } = selectDirtyRepos(cwd, dirty, names);
	if (unmatched.length > 0) return { stage: "unmatched", unmatched, dirty };
	return { stage: "committed", dirty, entries: await commitCheckpointRepos(selected, { cwd, ...deps }) };
}

async function commitSingleRepo(repo: DirtyRepo, options: CheckpointCommitOptions): Promise<CheckpointRepoEntry> {
	const { repoPath, label } = repo;
	const repository = vcs.requireGit(repoPath);
	const changes = await changedPaths(repoPath, await discoverNestedGitRepos(repoPath));
	// `stageFiles` takes an empty list to mean every change, nested repos included.
	if (changes.length > 0) {
		await repository.stageFiles(changes.flatMap(({ path: file, from }) => (from ? [file, from] : [file])));
	}
	const stagedFiles = await repository.changedFiles({ cached: true });
	if (stagedFiles.length === 0) {
		return { repoPath, label, status: "skipped", filesChanged: 0, reason: "no-changes" };
	}
	const diff = await repository.diffText({ cached: true });
	const message = await generateCommitMessage(
		diff,
		options.modelRegistry,
		options.settings,
		options.sessionId,
		undefined,
		undefined,
		options.redaction,
	);
	if (!message) {
		throw new Error("Could not generate a commit message.");
	}
	const commit = await commitLikeGit(repository, message, {
		hookSession: { PI_SESSION_ID: options.sessionId ?? "" },
	});
	const sha = commit.slice(0, 7);
	return { repoPath, label, status: "committed", sha, filesChanged: stagedFiles.length, message };
}

export function pluralFiles(count: number): string {
	return `${count} ${count === 1 ? "file" : "files"}`;
}

/** First line of a commit message, trimmed. */
export function commitSubject(message: string | undefined): string | undefined {
	const subject = message?.trim().split("\n")[0]?.trim();
	return subject ? subject : undefined;
}

/** Stage-one output: the dirty repos an agent may choose to checkpoint. */
export function formatDirtyRepoList(dirty: readonly DirtyRepo[]): string {
	return dirty.map(repo => `  ${repo.label} (${pluralFiles(repo.changedFiles)})`).join("\n");
}

export function formatCheckpointResult(entries: readonly CheckpointRepoEntry[]): string {
	const lines: string[] = [];
	for (const entry of entries) {
		if (entry.status === "committed") {
			const subject = commitSubject(entry.message);
			const suffix = subject ? ` — ${subject}` : "";
			lines.push(`${entry.label}: ${entry.sha ?? "unknown"} (${pluralFiles(entry.filesChanged)})${suffix}`);
		} else if (entry.status === "skipped") {
			lines.push(`${entry.label}: skipped (${entry.reason ?? "no-changes"})`);
		} else {
			lines.push(`${entry.label}: failed — ${entry.error ?? "unknown error"}`);
		}
	}
	return lines.join("\n");
}
