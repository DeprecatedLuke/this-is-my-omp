/**
 * Knowledge passes send session text and repository files to a model outside the
 * host's own request path, so they must redact configured secrets themselves.
 */
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { buildPassObfuscator } from "../src/tools";

const PROJECT_WORD = "project-word-81923";
const GLOBAL_WORD = "global-word-55170";
const MODEL_WORD = "model-word-20418";
const previousAgentDir = getAgentDir();
const previousAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
const tempDirs: string[] = [];

async function setup(): Promise<{ cwd: string; agentDir: string }> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-knowledge-redaction-"));
	tempDirs.push(root);
	const cwd = path.join(root, "project");
	const agentDir = path.join(root, "agent");
	await Bun.write(path.join(cwd, ".omp", "secrets.yml"), `- { type: plain, content: "${PROJECT_WORD}" }\n`);
	await Bun.write(path.join(agentDir, "secrets.yml"), `- { type: plain, content: "${GLOBAL_WORD}" }\n`);
	await Bun.write(path.join(agentDir, "model.yml"), `- { type: plain, content: "${MODEL_WORD}" }\n`);
	setAgentDir(agentDir);
	return { cwd, agentDir };
}

afterEach(async () => {
	setAgentDir(previousAgentDirEnv ?? previousAgentDir);
	if (previousAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
	await Promise.all(tempDirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

describe("knowledge pass redaction", () => {
	test("redacts with the secrets files of the model the pass runs on", async () => {
		const { cwd } = await setup();
		const settings = Settings.isolated({
			"secrets.enabled": "on",
			"secrets.modelFiles": { "special-*": "model.yml" },
		});
		const text = `${PROJECT_WORD} ${GLOBAL_WORD} ${MODEL_WORD}`;

		const usual = await buildPassObfuscator(cwd, settings, { provider: "p", id: "usual" });
		const special = await buildPassObfuscator(cwd, settings, { provider: "p", id: "special-1" });

		const usualText = usual!.obfuscate(text);
		expect(usualText).not.toContain(PROJECT_WORD);
		expect(usualText).not.toContain(GLOBAL_WORD);
		const specialText = special!.obfuscate(text);
		expect(specialText).not.toContain(PROJECT_WORD);
		expect(specialText).not.toContain(MODEL_WORD);
	});

	test("does not redact when Hide Secrets is off", async () => {
		const { cwd } = await setup();

		const settings = Settings.isolated({ "secrets.enabled": "off" });

		expect(await buildPassObfuscator(cwd, settings, { provider: "p", id: "usual" })).toBeUndefined();
	});
});
