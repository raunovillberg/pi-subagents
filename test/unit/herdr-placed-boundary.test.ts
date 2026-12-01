// A fan-out child placed on this machine: what its launcher serializes, what its pane accepts, and the rule that
// keeps a grandchild or a remote pane out. Pure contracts; the live check is herdr-local-smoke.test.ts.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ChildSessionLaunch } from "../../src/runs/shared/child-session.ts";
import { paneAgentName, serializeHerdrPiLaunch } from "../../src/runs/shared/herdr-placed-run.ts";
import { parsePlacedPiBoundary, parsePlacedTreeSlotRunId, placedFanoutChildRuntime, placedPiBoundaryOf } from "../../src/runs/shared/herdr-pi-boundary.ts";
import { resolveRemoteHerdrResources } from "../../src/extension/herdr-pi-bridge.ts";
import { CHILD_FANOUT_BOUNDARY_INSTRUCTIONS } from "../../src/runs/shared/subagent-prompt-runtime.ts";
import { createRunFanoutBudget } from "../../src/runs/shared/run-fanout-budget.ts";
import { openTreeConcurrencyPool } from "../../src/runs/background/tree-concurrency.ts";

const remote = { provider: "herdr" as const, id: "m1", label: "workmac", target: "remote.example", cwd: "/remote/repo" };
const local = { provider: "herdr" as const, id: "local", socket: "/tmp/herdr-local.sock", cwd: "/local/repo" };
const runtime = { runId: "0dc1e8c4-c2a3-4a4d-8a6e-6a2cb2fd8f10", agent: "milestone", childIndex: 2, fanoutChild: false, depth: 1, maxDepth: 2, inheritProjectContext: true, inheritGlobalContext: true, inheritSkills: false, fast: false };
function launch(machine: ChildSessionLaunch["machine"], overrides: Partial<ChildSessionLaunch["runtime"]> = {}, resources: Partial<NonNullable<ChildSessionLaunch["remoteResources"]>> = {}): ChildSessionLaunch {
	return { cwd: machine?.cwd ?? "/local/repo", ...(machine ? { machine } : {}), ...(machine ? { remoteResources: { agent: "milestone", ...resources } } : {}), storage: { kind: "memory" }, extensionPaths: [], ambientExtensions: true, hooks: [], noSkills: true, noContextFiles: true, tools: ["read"], runtime: { ...runtime, ...overrides } };
}
const route = { rootRunId: "root-run", eventSink: "/var/folders/x/events.jsonl", controlInbox: "/var/folders/x/control", capabilityToken: "SECRET-ROUTE-TOKEN" };
const fanout = (overrides: Partial<ChildSessionLaunch["runtime"]> = {}, resources: Partial<NonNullable<ChildSessionLaunch["remoteResources"]>> = {}) => launch(local, { fanoutChild: true, nestedRoute: route, nestedParent: { parentRunId: "parent-run", parentChildIndex: 1, depth: 1, path: [{ runId: "parent-run", stepIndex: 1, agent: "milestone" }] }, orchestratorSessionId: "orchestrator-session", supervisorChannelDir: "/var/folders/x/supervisor", capabilityCeiling: { version: 1, allowedAgents: ["efa-spar"], denyExtensions: true, sources: ["test"] }, thinkingCeiling: "low", maxDepth: 2, ...overrides }, resources);

describe("a fan-out child placed on this machine", { skip: process.platform === "win32" }, () => {
	it("carries its nesting contract to the pane, and the id of the tree slot its launcher holds", async () => {
		const descriptor = await openTreeConcurrencyPool(`placed-boundary-${process.pid}`, 3);
		const wire = serializeHerdrPiLaunch(fanout({}, { treeConcurrency: descriptor }));
		const boundary = wire.resources.boundary!;
		assert.equal(boundary.depth, 1);
		assert.equal(boundary.maxDepth, 2);
		assert.deepEqual(boundary.nestedRoute, route);
		assert.equal(boundary.nestedParent?.parentRunId, "parent-run");
		assert.equal(boundary.childIndex, 2);
		assert.equal(boundary.orchestratorSessionId, "orchestrator-session");
		assert.equal(boundary.supervisorChannelDir, "/var/folders/x/supervisor");
		assert.deepEqual(boundary.capabilityCeiling?.allowedAgents, ["efa-spar"]);
		assert.equal(boundary.thinkingCeiling, "low");
		// The tree pool travels as its own resource; the claim's id beside it.
		assert.deepEqual(wire.resources.treeConcurrency, descriptor);
		assert.equal(wire.resources.treeSlotRunId, runtime.runId);
		// Not a fan-out child: no boundary, and a slot id only where the launcher claimed one.
		assert.equal("boundary" in serializeHerdrPiLaunch(launch(local, {}, { treeConcurrency: descriptor })).resources, false);
		assert.equal(serializeHerdrPiLaunch(launch(local, {}, { treeConcurrency: descriptor })).resources.treeSlotRunId, runtime.runId);
		// A launch without a run id, or one that is not a safe claim file name, claims nothing the pane could attach to.
		assert.equal("treeSlotRunId" in serializeHerdrPiLaunch(launch(local, { runId: undefined }, { treeConcurrency: descriptor })).resources, false);
		assert.equal("treeSlotRunId" in serializeHerdrPiLaunch(launch(local, { runId: "not a/file name" }, { treeConcurrency: descriptor })).resources, false);
		assert.equal("treeSlotRunId" in serializeHerdrPiLaunch(launch(local, {})).resources, false);
		// Round-trips through the pane's parser unchanged.
		assert.deepEqual(parsePlacedPiBoundary(JSON.parse(JSON.stringify(boundary))), boundary);
	});

	it("is refused on a remote machine, and a grandchild anywhere, with the reason and the way out", () => {
		assert.throws(() => serializeHerdrPiLaunch(launch(remote, { fanoutChild: true, nestedRoute: route })), /only on this machine \(machine: "local"\)/u);
		assert.throws(() => serializeHerdrPiLaunch(launch(remote, { fanoutChild: true })), /only on this machine/u);
		assert.throws(() => serializeHerdrPiLaunch(launch(local, { depth: 2, fanoutChild: true, nestedRoute: route })), /deeper than a fan-out child.*remove machine placement from nested launches/u);
		assert.throws(() => serializeHerdrPiLaunch(launch(remote, { depth: 2 })), /deeper than a fan-out child/u);
		// A plain child of a top-level Pi still places anywhere, as before.
		assert.doesNotThrow(() => serializeHerdrPiLaunch(launch(remote)));
		assert.equal("boundary" in serializeHerdrPiLaunch(launch(remote)).resources, false);
	});

	it("never lets the nesting contract leak into a placed launch that has none", () => {
		const wire = JSON.stringify(serializeHerdrPiLaunch(launch(remote)));
		assert.doesNotMatch(wire, /SECRET-ROUTE-TOKEN|nestedRoute|boundary|treeSlotRunId/u);
	});
});

describe("the pane's side of a placed fan-out child", () => {
	it("becomes the fan-out child it is, running as the claimed run, with its launcher's session as parent", async () => {
		const budget = createRunFanoutBudget("root-run", 4);
		const boundary = placedPiBoundaryOf({ ...(fanout().runtime as NonNullable<ChildSessionLaunch["runtime"]>), runFanoutBudget: budget });
		const descriptor = await openTreeConcurrencyPool(`placed-boundary-${process.pid}`, 3);
		const config = placedFanoutChildRuntime({ boundary, runId: runtime.runId, agent: "milestone", cwd: "/local/repo", treeConcurrency: descriptor });
		assert.deepEqual(config.runFanoutBudget, budget);
		assert.deepEqual(config.treeConcurrency, descriptor);
		assert.equal(config.fanoutChild, true);
		assert.equal(config.fast, false);
		assert.equal(config.runId, runtime.runId);
		assert.equal(config.orchestratorSessionId, "orchestrator-session");
		assert.equal(config.parentSessionId, "orchestrator-session");
		assert.equal(config.supervisorChannelDir, "/var/folders/x/supervisor");
		assert.deepEqual(config.nestedRoute, route);
		assert.equal(config.depth, 1);
		assert.ok(config.treeConcurrency);
	});

	it("rejects a malformed contract field by field", () => {
		const good = placedPiBoundaryOf(fanout().runtime as NonNullable<ChildSessionLaunch["runtime"]>);
		assert.doesNotThrow(() => parsePlacedPiBoundary(good));
		assert.throws(() => parsePlacedPiBoundary({ ...good, depth: 0 }), /'depth' must be an integer from 1/u);
		assert.throws(() => parsePlacedPiBoundary({ ...good, maxDepth: 1, depth: 2 }), /'maxDepth'/u);
		assert.throws(() => parsePlacedPiBoundary({ ...good, extra: 1 }), /unknown field\(s\) 'extra'/u);
		assert.throws(() => parsePlacedPiBoundary({ ...good, nestedRoute: { ...route, eventSink: "relative/events" } }), /absolute local path/u);
		assert.throws(() => parsePlacedPiBoundary({ ...good, nestedRoute: { ...route, controlInbox: "/var/../etc" } }), /without '\.\.'/u);
		assert.throws(() => parsePlacedPiBoundary({ ...good, nestedRoute: { ...route, capabilityToken: "" } }), /non-empty string/u);
		assert.throws(() => parsePlacedPiBoundary({ ...good, nestedParent: { parentRunId: "p", depth: 1, path: [{ runId: "../escape" }] } }), /safe 'runId'/u);
		assert.throws(() => parsePlacedPiBoundary({ ...good, nestedParent: { parentRunId: "p", depth: 1, path: Array.from({ length: 5 }, () => ({ runId: "r" })) } }), /at most 4 entries/u);
		assert.throws(() => parsePlacedPiBoundary({ ...good, capabilityCeiling: { version: 2 } }), /placed child capability ceiling version/u);
		assert.throws(() => parsePlacedPiBoundary({ ...good, thinkingCeiling: "ultra" }), /placed child thinking ceiling/u);
		assert.throws(() => parsePlacedPiBoundary({ ...good, childIndex: -1 }), /'childIndex'/u);
		assert.throws(() => parsePlacedPiBoundary({ ...good, runFanoutBudget: { version: 1, rootRunId: "r", directory: "/nonexistent", limit: 2 } }), /fan-out budget|budget/iu);
		assert.throws(() => parsePlacedPiBoundary("boundary"), /expected an object/u);
		assert.equal(parsePlacedTreeSlotRunId(undefined), undefined);
		assert.equal(parsePlacedTreeSlotRunId("run-1"), "run-1");
		assert.throws(() => parsePlacedTreeSlotRunId("../x"), /tree slot run id is invalid/u);
		assert.throws(() => parsePlacedTreeSlotRunId(7), /tree slot run id is invalid/u);
	});

	it("activates the subagent tool only where the agent may delegate, under its ceiling", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-herdr-delegate-")); fs.mkdirSync(path.join(dir, ".git")); fs.mkdirSync(path.join(dir, ".pi", "agents"), { recursive: true });
		fs.writeFileSync(path.join(dir, ".pi", "agents", "delegator.md"), "---\nname: delegator\ndescription: delegates\nallowNestedSubagents: true\n---\nDelegator\n");
		fs.writeFileSync(path.join(dir, ".pi", "agents", "listed.md"), "---\nname: listed\ndescription: listed\ntools: read, subagent\n---\nListed\n");
		fs.writeFileSync(path.join(dir, ".pi", "agents", "no-subagent.md"), "---\nname: no-subagent\ndescription: no subagent\ntools: read\n---\nNo\n");
		fs.writeFileSync(path.join(dir, ".pi", "agents", "denied.md"), "---\nname: denied\ndescription: denied\nexcludeTools: subagent\n---\nDenied\n");
		try {
			// Default tools: the pane's own, which never include subagent in bridge mode; the boundary's tool is added.
			assert.deepEqual(resolveRemoteHerdrResources(dir, { agent: "delegator" }, ["read", "bash"], { delegate: true }).tools, ["read", "bash", "subagent"]);
			assert.deepEqual(resolveRemoteHerdrResources(dir, { agent: "delegator" }, ["read", "bash"]).tools, ["read", "bash"]);
			assert.deepEqual(resolveRemoteHerdrResources(dir, { agent: "delegator", toolCeiling: ["read", "subagent"] }, ["read", "bash"], { delegate: true }).tools, ["read", "subagent"]);
			// Declared: present once, never twice; absent means the agent does not delegate.
			assert.deepEqual(resolveRemoteHerdrResources(dir, { agent: "listed" }, [], { delegate: true }).tools, ["read", "subagent"]);
			assert.throws(() => resolveRemoteHerdrResources(dir, { agent: "no-subagent" }, [], { delegate: true }), /'no-subagent' excludes the subagent tool/u);
			assert.throws(() => resolveRemoteHerdrResources(dir, { agent: "denied" }, ["read", "subagent"], { delegate: true }), /'denied' excludes the subagent tool/u);
			assert.throws(() => resolveRemoteHerdrResources(dir, { agent: "delegator", toolCeiling: ["read"] }, ["read", "bash"], { delegate: true }), /tool ceiling without the subagent tool/u);
		} finally { fs.rmSync(dir, { recursive: true, force: true }); }
	});

	it("tells every fan-out child that its own launches are headless", () => {
		assert.match(CHILD_FANOUT_BOUNDARY_INSTRUCTIONS, /never set `machine`/u);
	});

	it("names the pane's agent in lower case, whatever the run id's case", () => {
		// The last 20 characters of the run id, lower-cased: a run id with capitals would name an agent Herdr refuses.
		assert.equal(paneAgentName("StackA_0123456789abcdef"), "pi-cka_0123456789abcdef");
		assert.equal(paneAgentName("Milestone-M60_impl"), "pi-milestone-m60_impl");
		assert.equal(paneAgentName("short"), "pi-short");
		assert.match(paneAgentName("run_Fanout01"), /^pi-[a-z0-9_.-]+$/u);
	});
});
