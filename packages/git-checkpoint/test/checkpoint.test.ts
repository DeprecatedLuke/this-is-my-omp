/**
 * Checkpoint core contract: repo enumeration across a monorepo (root + unlinked
 * nested repos), name matching, selective committing, and secret redaction around
 * the commit-message model call.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as commitMessageGenerator from "@oh-my-pi/pi-coding-agent/utils/commit-message-generator";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { commitCheckpointRepos, dirtyRepos, selectDirtyRepos } from "../src/checkpoint";

const tempDirs: string[] = [];

async function runGit(repo: string, args: string[]): Promise<string> {
	const proc = Bun.spawn(["git", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	if (exitCode !== 0) {
		throw new Error(stderr.trim() || stdout.trim() || `git ${args.join(" ")} failed with exit code ${exitCode}`);
	}
	return stdout.trim();
}

async function initGitRepo(repo: string): Promise<void> {
	await fs.mkdir(repo, { recursive: true });
	await runGit(repo, ["init", "-b", "main"]);
	await runGit(repo, ["config", "user.email", "test@example.com"]);
	await runGit(repo, ["config", "user.name", "Test User"]);
	await runGit(repo, ["config", "commit.gpgsign", "false"]);
	await fs.writeFile(path.join(repo, "tracked.txt"), "base\n");
	await runGit(repo, ["add", "."]);
	await runGit(repo, ["commit", "-m", "initial"]);
}

/** Root repo with an unlinked nested repo at packages/lib, both dirty. */
async function createDirtyMonorepo(): Promise<{ root: string; nested: string }> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-git-checkpoint-"));
	tempDirs.push(root);
	await initGitRepo(root);
	const nested = path.join(root, "packages", "lib");
	await initGitRepo(nested);
	await fs.writeFile(path.join(root, "tracked.txt"), "root edit\n");
	await fs.writeFile(path.join(nested, "tracked.txt"), "nested edit\n");
	return { root, nested };
}

function createAssistantMessage(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function commitOptions(cwd: string) {
	vi.spyOn(commitMessageGenerator, "generateCommitMessage").mockResolvedValue("test: checkpoint changes");
	// Message generation is mocked, so the registry is never consulted.
	return { cwd, modelRegistry: {} as ModelRegistry, settings: Settings.isolated() };
}

afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(tempDirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

describe("git checkpoint", () => {
	it("lists root and unlinked nested repos separately, without counting the child in the parent", async () => {
		const { root, nested } = await createDirtyMonorepo();

		const dirty = await dirtyRepos(root);

		expect(dirty.map(repo => [repo.label, repo.repoPath, repo.changedFiles])).toEqual([
			[".", root, 1],
			["packages/lib", nested, 1],
		]);
		// Rendered rows need the changed file names, not just their count.
		expect(dirty.map(repo => repo.files)).toEqual([["tracked.txt"], ["tracked.txt"]]);
	});

	it("matches repos by listed label or by path and reports names that match no dirty repo", async () => {
		const { root, nested } = await createDirtyMonorepo();
		const dirty = await dirtyRepos(root);

		const byLabel = selectDirtyRepos(root, dirty, ["packages/lib", "missing"]);
		expect(byLabel.selected.map(repo => repo.repoPath)).toEqual([nested]);
		expect(byLabel.unmatched).toEqual(["missing"]);

		const byPath = selectDirtyRepos(path.join(root, "packages"), dirty, ["lib/", ".."]);
		expect(byPath.selected.map(repo => repo.repoPath)).toEqual([nested, root]);
		expect(byPath.unmatched).toEqual([]);
	});

	it("commits only the selected repo and leaves other dirty repos untouched", async () => {
		const { root, nested } = await createDirtyMonorepo();
		const dirty = await dirtyRepos(root);
		const { selected } = selectDirtyRepos(root, dirty, ["packages/lib"]);

		const entries = await commitCheckpointRepos(selected, commitOptions(root));

		expect(entries.map(entry => [entry.label, entry.status])).toEqual([["packages/lib", "committed"]]);
		expect(await runGit(nested, ["log", "-1", "--format=%s"])).toBe("test: checkpoint changes");
		expect(await runGit(root, ["log", "-1", "--format=%s"])).toBe("initial");
		expect((await dirtyRepos(root)).map(repo => repo.label)).toEqual(["."]);
	});

	it("runs the repo's message hooks on a cleaned message that ends its last line", async () => {
		const { root, nested } = await createDirtyMonorepo();
		await runGit(nested, ["config", "core.hooksPath", ".git/hooks"]);
		for (const [name, line] of [
			["prepare-commit-msg", "Ticket: T-1"],
			["commit-msg", "Change-Id: I1"],
		]) {
			await fs.writeFile(
				path.join(nested, ".git", "hooks", name!),
				`#!/bin/sh\nprintf '%s\\n' '${line}' >> "$1"\n`,
				{ mode: 0o755 },
			);
		}
		const { selected } = selectDirtyRepos(root, await dirtyRepos(root), ["packages/lib"]);
		const options = commitOptions(root);
		vi.spyOn(commitMessageGenerator, "generateCommitMessage").mockResolvedValue("test: subject  \n\n\n\nbody");

		const entries = await commitCheckpointRepos(selected, options);

		expect(entries.map(entry => entry.status)).toEqual(["committed"]);
		expect(await runGit(nested, ["log", "-1", "--format=%B"])).toBe(
			"test: subject\n\nbody\nTicket: T-1\nChange-Id: I1",
		);
	});

	it("commits a root repo whose unlinked nested repo is gitignored", async () => {
		// Regression: naming a gitignored nested repo in a `:(exclude)` pathspec makes
		// `git add` die ("The following paths are ignored by one of your .gitignore files").
		const { root, nested } = await createDirtyMonorepo();
		await fs.writeFile(path.join(root, ".gitignore"), "packages/lib\n");
		await runGit(root, ["add", ".gitignore"]);
		await runGit(root, ["commit", "-m", "ignore nested repo"]);
		await fs.writeFile(path.join(root, "tracked.txt"), "root edit again\n");

		const entries = await commitCheckpointRepos(await dirtyRepos(root), commitOptions(root));

		expect(entries.map(entry => [entry.label, entry.status])).toEqual([
			[".", "committed"],
			["packages/lib", "committed"],
		]);
		expect(await runGit(root, ["status", "--porcelain=v1"])).toBe("");
		expect(await runGit(nested, ["log", "-1", "--format=%s"])).toBe("test: checkpoint changes");
		// The gitignored nested repo is never staged into the parent as an embedded gitlink.
		expect((await runGit(root, ["ls-files"])).split("\n")).not.toContain("packages/lib");
	});

	it("stages deletions, renames and submodule moves but not an unlinked nested repo or ignored files", async () => {
		const { root, nested } = await createDirtyMonorepo();
		const submodule = path.join(root, "vendor", "dep");
		await initGitRepo(submodule);
		await fs.writeFile(path.join(root, "old name.txt"), "one line\nanother line\nthird line\n");
		await fs.writeFile(path.join(root, ".gitignore"), "ignored/\n");
		await fs.writeFile(
			path.join(root, ".gitmodules"),
			'[submodule "vendor/dep"]\n\tpath = vendor/dep\n\turl = ../dep\n',
		);
		await runGit(root, ["add", "old name.txt", ".gitignore", ".gitmodules", "vendor/dep"]);
		await runGit(root, ["commit", "-m", "add submodule"]);
		await fs.writeFile(path.join(submodule, "tracked.txt"), "moved\n");
		await runGit(submodule, ["commit", "-am", "move"]);
		await runGit(root, ["mv", "old name.txt", "new name.txt"]);
		await fs.rm(path.join(root, "tracked.txt"));
		await fs.mkdir(path.join(root, "ignored"));
		await fs.writeFile(path.join(root, "ignored", "local.txt"), "local\n");
		const { selected } = selectDirtyRepos(root, await dirtyRepos(root), ["."]);

		const entries = await commitCheckpointRepos(selected, commitOptions(root));

		expect(entries.map(entry => [entry.label, entry.status])).toEqual([[".", "committed"]]);
		const committed = await runGit(root, ["show", "--no-renames", "--name-status", "--format=", "HEAD"]);
		expect(committed.split("\n").sort()).toEqual([
			"A\tnew name.txt",
			"D\told name.txt",
			"D\ttracked.txt",
			"M\tvendor/dep",
		]);
		expect(await runGit(nested, ["log", "-1", "--format=%s"])).toBe("initial");
		expect((await dirtyRepos(root)).map(repo => repo.label)).toEqual(["packages/lib"]);
	});

	it("redacts project secrets from the diff sent for the message and commits the real value", async () => {
		const secret = "checkpoint-fixture-not-a-real-credential";
		const { root } = await createDirtyMonorepo();
		const nested = path.join(root, "packages", "lib");
		await fs.mkdir(path.join(root, ".omp"), { recursive: true });
		await fs.writeFile(path.join(root, ".omp", "secrets.yml"), `- { type: plain, content: "${secret}" }\n`);
		await fs.appendFile(path.join(root, ".git", "info", "exclude"), ".omp/\n");
		await fs.writeFile(path.join(root, "tracked.txt"), `TOKEN=${secret}\n`);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
		const modelRegistry = {
			getAvailable: () => [model],
			getApiKey: async () => "test-key",
			resolver: () => async () => "test-key",
		} as unknown as ModelRegistry;
		// The model names the change after the line it was shown, echoing any placeholder.
		const completeSimple = vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context) => {
			const shown = JSON.stringify(context.messages).match(/TOKEN=([^\s"\\]+)/)?.[1];
			return createAssistantMessage(`chore: set TOKEN=${shown}`);
		});
		// The checkpoint path builds its own obfuscator; keep its placeholder key out of the real agent dir.
		const previousAgentDir = getAgentDir();
		const previousAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
		const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-git-checkpoint-agent-"));
		tempDirs.push(agentDir);
		setAgentDir(agentDir);
		try {
			const settings = Settings.isolated({
				"secrets.enabled": "on",
				modelRoles: { smol: `${model.provider}/${model.id}` },
			});
			const { selected } = selectDirtyRepos(root, await dirtyRepos(root), ["."]);

			const entries = await commitCheckpointRepos(selected, { cwd: root, modelRegistry, settings });

			expect(entries.map(entry => [entry.label, entry.status])).toEqual([[".", "committed"]]);
		} finally {
			setAgentDir(previousAgentDirEnv ?? previousAgentDir);
			if (previousAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
		}
		const request = JSON.stringify(completeSimple.mock.calls[0]?.[1]);
		expect(request).toContain("TOKEN=");
		expect(request).not.toContain(secret);
		expect(await runGit(root, ["log", "-1", "--format=%s"])).toBe(`chore: set TOKEN=${secret}`);
		expect(await runGit(nested, ["log", "-1", "--format=%s"])).toBe("initial");
	});
});
