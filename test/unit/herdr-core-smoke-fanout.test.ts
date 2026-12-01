import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import type { AssistantMessage } from "@earendil-ai/pi-ai";
import type { ChildSessionLaunch } from "../../src/runs/shared/child-session.ts";
import { resolveMachinePlacement } from "../../src/runs/shared/herdr-machine.ts";
import { createPlacementAwareChildSessionFactory, HerdrPiSession } from "../../src/runs/shared/herdr-placed-run.ts";
import { createNestedRoute } from "../../src/runs/shared/nested-events.ts";
import { acquireTreeSlot, openTreeConcurrencyPool } from "../../src/runs/background/tree-concurrency.ts";

// Live check in the operator's own Herdr Core session (PI_SUBAGENTS_HERDR_CORE_SMOKE=1, run this file alone, from a Pi
// running in a Herdr Core terminal): a fan-out child opens a real pane docked beside this one, attaches to the tree slot
// its launcher claimed, and — driven by a real model — delegates a headless grandchild from inside that pane. The pane
// is closed on dispose. It uses this machine's real subagent temp root, as the orchestrator's panes do.
const enabled = process.env.PI_SUBAGENTS_HERDR_CORE_SMOKE === "1";
const skip = !enabled ? "set PI_SUBAGENTS_HERDR_CORE_SMOKE=1" : !process.env.HC_TERMINAL_ID || !process.env.HC_TERMINAL_SOCKET ? "not running inside a Herdr Core terminal" : false;
const ROOT = "coresmoke", RUN = "corefanout01";
const laneModel = process.env.PI_SUBAGENTS_HERDR_CORE_SMOKE_MODEL ?? "zai/glm-5.4";
const log = (line: string) => process.stdout.write(`[core-smoke] ${line}\n`);

function textOf(message: AssistantMessage | undefined): string { return message?.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("") ?? ""; }
function claim(pool: { directory: string }, runId: string): { state: string; holder?: { pid?: number } } | undefined { try { return JSON.parse(fs.readFileSync(path.join(pool.directory, "claims", `${runId}.json`), "utf8")); } catch { return undefined; } }
/** Claim files only, as the pool's own listing sees them: a `.tmp` is another process mid-write. */
function claims(pool: { directory: string }): string[] { const dir = path.join(pool.directory, "claims"); return fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith(".json")).sort() : []; }

describe("A fan-out child in a real Herdr Core pane", { skip }, () => {
	it("opens a pane, holds the launcher's slot, and delegates a headless grandchild from inside it", { timeout: 300_000 }, async () => {
		const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-core-fanout-")));
		fs.mkdirSync(path.join(project, ".pi", "agents"), { recursive: true });
		fs.writeFileSync(path.join(project, ".pi", "agents", "fanout-lane.md"), "---\nname: fanout-lane\ndescription: delegates\nallowNestedSubagents: true\nallowedAgents: nested-worker\n---\nYou delegate exactly what you are asked to delegate, wait for it, and report its reply verbatim.\n");
		fs.writeFileSync(path.join(project, ".pi", "agents", "nested-worker.md"), `---\nname: nested-worker\ndescription: nested worker\ntools: read\nmodel: ${process.env.PI_SUBAGENTS_HERDR_SMOKE_MODEL ?? "zai/glm-5.3-flash"}\n---\nYou answer in one short line.\n`);
		const resolved = resolveMachinePlacement({ machine: "local", cwd: project, env: process.env, settings: {} });
		assert.ok(resolved.machine, `machine 'local' did not resolve inside this Herdr Core terminal: ${JSON.stringify(resolved)}`);
		const machine = resolved.machine;
		assert.equal(machine.provider, "herdr-core");
		const route = createNestedRoute(ROOT);
		const pool = await openTreeConcurrencyPool(ROOT, 2);
		const launch: ChildSessionLaunch = { cwd: project, machine, remoteResources: { agent: "fanout-lane", treeConcurrency: pool, treeSlotRunId: RUN }, storage: { kind: "memory" }, extensionPaths: [], ambientExtensions: true, hooks: [], noSkills: true, noContextFiles: true, tools: ["read"], model: laneModel, runtime: { runId: RUN, agent: "fanout-lane", childIndex: 0, fanoutChild: true, depth: 1, maxDepth: 2, nestedRoute: route, nestedParent: { parentRunId: ROOT, parentChildIndex: 0, depth: 1, path: [{ runId: ROOT, stepIndex: 0, agent: "fanout-lane" }] }, orchestratorSessionId: "core-smoke", inheritProjectContext: true, inheritGlobalContext: true, inheritSkills: false, fast: false } };
		// As a launcher does: the slot is claimed here, under the async run id, before the pane exists.
		const launchersSlot = await acquireTreeSlot(pool, { runId: RUN, kind: "placed" });
		const factory = createPlacementAwareChildSessionFactory({ create: async () => { throw new Error("local factory must not run for machine 'local'"); }, dispose: async () => {} });
		let child: HerdrPiSession | undefined;
		try {
			const started = Date.now();
			child = await factory.create(launch) as HerdrPiSession;
			assert.ok(child instanceof HerdrPiSession);
			log(`pane ready+configured in ${Date.now() - started}ms: terminal ${child.identity.terminalId}, target ${child.identity.target}, model ${child.model}`);
			// A Herdr Core child is addressed by the terminal it was opened from.
			assert.equal(child.identity.target, process.env.HC_TERMINAL_ID);
			assert.equal(child.identity.cwd, project);

			// One claim for this run — the launcher's — and the pane attached to it: its Pi is the holder.
			let holder: { pid?: number } | undefined;
			for (let attempt = 0; attempt < 200 && !holder; attempt++) { await new Promise((resolve) => setTimeout(resolve, 100)); holder = claim(pool, RUN)?.holder; }
			assert.deepEqual(claims(pool), [`${RUN}.json`], `one claim for the run, not a second one under a re-suffixed id: ${claims(pool).join(", ")}`);
			const panePid = (JSON.parse(fs.readFileSync(path.join(child.identity.runtimeDir, "manifest.json"), "utf8")) as { pid: number }).pid;
			assert.equal(holder?.pid, panePid, "the claim's holder is the pane's Pi");
			assert.equal(launchersSlot.state(), "active");

			const promptStarted = Date.now();
			await child.prompt(`Call the subagent tool once with agent "nested-worker" and the task "Reply with exactly the word nested-ok and nothing else." (async: false). If the first call only returns a guide, call again to launch. Then reply with exactly the worker's reply and nothing else.`);
			const assistant = child.messages.findLast((message): message is AssistantMessage => message.role === "assistant");
			const text = textOf(assistant);
			const delegated = child.messages.some((message) => message.role === "assistant" && message.content.some((part) => part.type === "toolCall" && part.name === "subagent"));
			log(`prompt round trip in ${Date.now() - promptStarted}ms; delegated ${delegated}; assistant said ${JSON.stringify(text.slice(0, 200))} (stop ${assistant?.stopReason}${assistant?.errorMessage ? `, error ${assistant.errorMessage}` : ""})`);
			assert.equal(delegated, true, "the pane had the child-boundary subagent tool and used it");
			assert.match(text, /nested-ok/u);
			assert.deepEqual(claims(pool), [`${RUN}.json`], "still one claim for the run; the grandchild released its own");
			assert.ok(fs.readdirSync(route.eventSink).length > 0, "the nested run's events reached the root's route (the pane shares this temp root)");
		} finally {
			await child?.dispose();
			launchersSlot.release();
			await factory.dispose();
			assert.deepEqual(claims(pool), [], "the claim is gone once the run is");
			if (child) { assert.notEqual(fs.existsSync(child.identity.runtimeDir), true, "the runtime dir is gone"); log(`disposed: pane closed for terminal ${child.identity.terminalId}`); }
			fs.rmSync(project, { recursive: true, force: true });
		}
	});
});
