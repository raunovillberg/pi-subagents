import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import type { AssistantMessage } from "@earendil-ai/pi-ai";
import type { ChildSessionLaunch } from "../../src/runs/shared/child-session.ts";
import { resolveMachinePlacement } from "../../src/runs/shared/herdr-machine.ts";
import { createPlacementAwareChildSessionFactory, HerdrPiSession } from "../../src/runs/shared/herdr-placed-run.ts";
import { createNestedRoute } from "../../src/runs/shared/nested-events.ts";
import { openTreeConcurrencyPool, treeConcurrencySnapshot } from "../../src/runs/background/tree-concurrency.ts";
import { TEMP_ROOT_DIR } from "../../src/shared/types.ts";
import { smokeLog, smokeModel, smokeSkip, startPrivateHerdr } from "../support/private-herdr.ts";

// Live check (PI_SUBAGENTS_HERDR_SMOKE=1, run this file alone): a fan-out child placed on this machine delegates from
// its pane. The pane attaches to the tree slot keyed by the launcher's run id (one claim, never a second), gets the
// child-boundary subagent tool, launches a headless grandchild inside the same pool, and reports its result.
const ROOT = "herdrsmokeroot", RUN = "herdrfanout";

function textOf(message: AssistantMessage | undefined): string { return message?.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("") ?? ""; }

describe("A fan-out child placed on this machine delegates from its pane", { skip: smokeSkip }, () => {
	it("holds one tree slot, launches a headless grandchild, and reports its reply", { timeout: 300_000 }, async () => {
		const server = await startPrivateHerdr("fanout");
		try {
			const dir = server.project.dir;
			fs.writeFileSync(path.join(dir, ".pi", "agents", "herdr-fanout-lane.md"), "---\nname: herdr-fanout-lane\ndescription: Herdr fan-out placement smoke lane\nallowNestedSubagents: true\nallowedAgents: herdr-nested-worker\n---\nYou delegate exactly what you are asked to delegate, wait for it, and report its reply verbatim.\n");
			fs.writeFileSync(path.join(dir, ".pi", "agents", "herdr-nested-worker.md"), "---\nname: herdr-nested-worker\ndescription: Herdr placement smoke grandchild\ntools: read\n---\nYou answer in one short line.\n");

			// The parent's view: this Pi runs in a pane of the private session. The pane's Pi shares this process's subagent
			// temp root, so the root's nested route and the tree pool are the same files for both.
			const paneEnv = { ...server.env, PI_SUBAGENTS_TEMP_ROOT: TEMP_ROOT_DIR, HERDR_ENV: "1", HERDR_PANE_ID: server.project.parentPane };
			const machine = resolveMachinePlacement({ machine: "local", cwd: dir, env: paneEnv, settings: {} }).machine;
			assert.ok(machine, "machine 'local' resolved inside the private Herdr session");
			const route = createNestedRoute(ROOT);
			const pool = await openTreeConcurrencyPool(ROOT, 2);
			const launch: ChildSessionLaunch = { cwd: dir, machine, remoteResources: { agent: "herdr-fanout-lane", treeConcurrency: pool, treeSlotRunId: RUN }, storage: { kind: "memory" }, extensionPaths: [], ambientExtensions: true, hooks: [], noSkills: true, noContextFiles: true, tools: ["read"], model: smokeModel, runtime: { runId: RUN, agent: "herdr-fanout-lane", childIndex: 0, fanoutChild: true, depth: 1, maxDepth: 2, nestedRoute: route, nestedParent: { parentRunId: ROOT, parentChildIndex: 0, depth: 1, path: [{ runId: ROOT, stepIndex: 0, agent: "herdr-fanout-lane" }] }, orchestratorSessionId: "herdr-smoke-session", inheritProjectContext: true, inheritGlobalContext: true, inheritSkills: false, fast: false } };
			// As a launcher does: the slot is claimed here, under the async run id, before the pane exists.
			const { acquireTreeSlot } = await import("../../src/runs/background/tree-concurrency.ts");
			const launchersSlot = await acquireTreeSlot(pool, { runId: RUN, kind: "placed" });
			const factory = createPlacementAwareChildSessionFactory({ create: async () => { throw new Error("local factory must not run for machine 'local'"); }, dispose: async () => {} });
			const started = Date.now();
			const child = await factory.create(launch);
			assert.ok(child instanceof HerdrPiSession);
			smokeLog(`bridge ready+configured in ${Date.now() - started}ms: pane ${child.identity.paneId}, model ${child.model}`);

			// One claim for this run — the launcher's — and the pane attached to it: its Pi is the holder.
			const claimsDir = path.join(pool.directory, "claims");
			let holder: { pid?: number } | undefined;
			for (let attempt = 0; attempt < 200 && !holder; attempt++) {
				await new Promise((resolve) => setTimeout(resolve, 100));
				try { holder = JSON.parse(fs.readFileSync(path.join(claimsDir, `${RUN}.json`), "utf8")).holder; } catch {}
			}
			const names = fs.readdirSync(claimsDir);
			assert.deepEqual(names, [`${RUN}.json`], `one claim for the run, not a second one under a re-suffixed id: ${names.join(", ")}`);
			assert.ok(holder?.pid, "the pane attached to the launcher's claim");
			const panePid = (JSON.parse(fs.readFileSync(path.join(child.identity.runtimeDir, "manifest.json"), "utf8")) as { pid: number }).pid;
			assert.equal(holder.pid, panePid, "the claim's holder is the pane's Pi");
			assert.equal(launchersSlot.state(), "active");

			const promptStarted = Date.now();
			await child.prompt(`Call the subagent tool once with agent "herdr-nested-worker" and the task "Reply with exactly the word nested-ok and nothing else." (async: false). Wait for it if needed. Then reply with exactly the worker's reply and nothing else.`);
			const assistant = child.messages.findLast((message): message is AssistantMessage => message.role === "assistant");
			const text = textOf(assistant);
			const delegated = child.messages.some((message) => message.role === "assistant" && message.content.some((part) => part.type === "toolCall" && part.name === "subagent"));
			smokeLog(`prompt round trip in ${Date.now() - promptStarted}ms; delegated ${delegated}; assistant said ${JSON.stringify(text)} (stop ${assistant?.stopReason}${assistant?.errorMessage ? `, error ${assistant.errorMessage}` : ""})`);
			assert.equal(delegated, true, "the pane had the child-boundary subagent tool and used it");
			assert.match(text, /nested-ok/u);
			const settled = await treeConcurrencySnapshot(pool);
			smokeLog(`tree after the prompt: ${JSON.stringify(settled)}`);
			assert.equal(fs.readdirSync(claimsDir).filter((name) => name.startsWith(RUN)).length, 1, "still one claim for the run");

			await child.dispose();
			launchersSlot.release();
			assert.equal(fs.existsSync(path.join(claimsDir, `${RUN}.json`)), false, "the claim is gone once the run is");
			assert.notEqual(server.herdr(["pane", "get", child.identity.paneId]).status, 0, "the pane is gone");
			assert.equal(fs.existsSync(child.identity.runtimeDir), false);
			assert.equal(fs.existsSync(path.join(server.scratch, "ssh-called")), false, "no ssh was started");
			await factory.dispose();
		} finally { await server.stop(); }
	});
});
