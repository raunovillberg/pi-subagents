import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import net from "node:net";
import { describe, it } from "node:test";
import { ModelRegistry, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { HerdrPiFrameDecoder, encodeHerdrPiFrame, HERDR_PI_MODE_ENV, HERDR_PI_RUN_ENV, HERDR_PI_RUNTIME_DIR_ENV } from "../../src/runs/shared/herdr-pi-protocol.ts";
import registerHerdrPiBridge from "../../src/extension/herdr-pi-bridge.ts";
import { createNestedRoute } from "../../src/runs/shared/nested-events.ts";
import { openTreeConcurrencyPool, type TreeConcurrencyDescriptor } from "../../src/runs/background/tree-concurrency.ts";

// The real bridge, configured as a fan-out child over its real socket, with a scripted Pi standing in for the pane's.
// The first test is hermetic; the second goes on to make one real nested launch (PI_SUBAGENTS_HERDR_SMOKE=1, alone).
const live = process.env.PI_SUBAGENTS_HERDR_SMOKE === "1";
const ROOT = "bridgefanout", RUN = "run_fanout01";

/** A scripted Pi: registers tools and commands, runs every handler an event has (as Pi does), and only activates registered tools. */
function scriptedPi() {
	const tools = new Map<string, { name: string; execute?: (...args: unknown[]) => unknown }>();
	const commands = new Map<string, { handler: (...args: unknown[]) => unknown }>();
	const handlers = new Map<string, ((...args: unknown[]) => unknown)[]>();
	const fire = async (name: string, ...args: unknown[]) => { for (const handler of handlers.get(name) ?? []) await handler(...args); };
	const registered = new Set(["read", "bash", "edit", "write"]);
	let active: string[] = ["read", "bash", "edit", "write"];
	const pi = {
		registerTool(value: { name: string; execute?: (...args: unknown[]) => unknown }) { tools.set(value.name, value); registered.add(value.name); },
		registerCommand(name: string, value: { handler: (...args: unknown[]) => unknown }) { commands.set(name, value); },
		on(name: string, handler: (...args: unknown[]) => unknown) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
		events: { on: () => () => {}, emit: () => {} },
		getAllTools: () => [...registered].map((name) => ({ name })),
		getActiveTools: () => [...active],
		setActiveTools(value: string[]) { active = value.filter((name) => registered.has(name)); },
		sendMessage: () => {},
		getSessionName: () => "bridge-fanout",
		getCwd: () => process.cwd(),
	};
	return { pi, tools, commands, handlers, fire, activeTools: () => active };
}

interface Harness { dir: string; sockets: net.Socket[]; frames: () => unknown[]; configure(resources: Record<string, unknown>): Promise<void>; waitFor<T>(pick: (frames: any[]) => T | undefined, ms?: number): Promise<T>; close(): void }
async function harness(pi: unknown): Promise<Harness> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-herdr-fanout-"));
	const previous = { mode: process.env[HERDR_PI_MODE_ENV], run: process.env[HERDR_PI_RUN_ENV], dir: process.env[HERDR_PI_RUNTIME_DIR_ENV] };
	process.env[HERDR_PI_MODE_ENV] = "1"; process.env[HERDR_PI_RUN_ENV] = RUN; process.env[HERDR_PI_RUNTIME_DIR_ENV] = dir;
	registerHerdrPiBridge(pi as never);
	const sockets: net.Socket[] = []; let frames: any[] = [];
	const connect = async () => { const socket = net.createConnection(path.join(dir, "bridge.sock")); sockets.push(socket); socket.on("error", () => {}); socket.on("data", (chunk) => frames.push(...new HerdrPiFrameDecoder().push(chunk))); await new Promise<void>((resolve) => socket.once("connect", resolve)); return socket; };
	return {
		dir, sockets, frames: () => frames,
		async configure(resources) { const socket = await connect(); socket.write(encodeHerdrPiFrame({ protocol: 1, runId: RUN, type: "configure", requestId: "cfg", resources })); },
		async waitFor(pick, ms = 5_000) { const deadline = Date.now() + ms; while (Date.now() < deadline) { const found = pick(frames); if (found !== undefined) return found; await new Promise((resolve) => setTimeout(resolve, 25)); } throw new Error(`bridge frame did not arrive: have ${frames.map((frame) => frame.type).join(", ")}`); },
		close() { for (const socket of sockets) socket.destroy(); for (const key of Object.keys(previous) as ("mode" | "run" | "dir")[]) { const value = previous[key]; const name = key === "mode" ? HERDR_PI_MODE_ENV : key === "run" ? HERDR_PI_RUN_ENV : HERDR_PI_RUNTIME_DIR_ENV; if (value === undefined) delete process.env[name]; else process.env[name] = value; } fs.rmSync(dir, { recursive: true, force: true }); },
	};
}

/** A scratch project with a delegating lane and a nested worker; the bridge resolves agents from process.cwd(). */
function project(): string {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-herdr-fanout-project-")));
	fs.mkdirSync(path.join(dir, ".pi", "agents"), { recursive: true });
	fs.writeFileSync(path.join(dir, ".pi", "agents", "fanout-lane.md"), "---\nname: fanout-lane\ndescription: delegates\nallowNestedSubagents: true\nallowedAgents: nested-worker\n---\nYou delegate exactly what you are asked to delegate.\n");
	fs.writeFileSync(path.join(dir, ".pi", "agents", "nested-worker.md"), `---\nname: nested-worker\ndescription: nested worker\ntools: read\nmodel: ${process.env.PI_SUBAGENTS_HERDR_SMOKE_MODEL ?? "zai/glm-5.3-flash"}\n---\nYou answer in one short line.\n`);
	return dir;
}
const boundary = { depth: 1, maxDepth: 2, nestedParent: { parentRunId: ROOT, parentChildIndex: 0, depth: 1, path: [{ runId: ROOT, stepIndex: 0, agent: "fanout-lane" }] }, orchestratorSessionId: "session" };
const claims = (pool: TreeConcurrencyDescriptor) => fs.existsSync(path.join(pool.directory, "claims")) ? fs.readdirSync(path.join(pool.directory, "claims")).sort() : [];
const claimState = (pool: TreeConcurrencyDescriptor, runId: string) => { try { return (JSON.parse(fs.readFileSync(path.join(pool.directory, "claims", `${runId}.json`), "utf8")) as { state: string; holder?: { pid?: number } }); } catch { return undefined; } };

describe("the bridge configured as a fan-out child", { skip: process.platform === "win32" }, () => {
	it("registers the child-boundary subagent tool on the running session, attaches one tree slot under the given id, and owns it", { skip: process.platform === "win32" }, async () => {
		const cwd = process.cwd(); const dir = project(); process.chdir(dir);
		const scripted = scriptedPi(); const h = await harness(scripted.pi);
		try {
			const pool = await openTreeConcurrencyPool(`${ROOT}-${process.pid}`, 2);
			const route = createNestedRoute(`${ROOT}-${process.pid}`);
			// HerdrCorePlacedRunOwner / HerdrPlacedRunOwner start the Pi, which runs session_start before any configure.
			await scripted.fire("session_start", {}, { sessionManager: { getSessionId: () => "native", getSessionFile: () => "/remote/session" }, model: { provider: "p", id: "m" }, isIdle: () => true, hasPendingMessages: () => false, ui: { notify: (message: string) => { assert.fail(`unexpected notice: ${message}`); } } });
			await h.configure({ agent: "fanout-lane", treeConcurrency: pool, treeSlotRunId: RUN, boundary: { ...boundary, nestedRoute: route } });
			const configured = await h.waitFor((frames) => frames.find((frame) => frame.type === "configured"));
			assert.ok(configured.tools.includes("subagent"), `subagent active: ${configured.tools.join(", ")}`);
			assert.deepEqual(scripted.activeTools().filter((name) => name === "subagent"), ["subagent"]);
			assert.equal(typeof scripted.tools.get("subagent")?.execute, "function");
			// The system prompt carries the fan-out boundary, with the headless-launch rule.
			// before_agent_start returns a replacement prompt; with several handlers the last replacement wins, as in Pi.
			let started: { systemPrompt: string } | undefined;
			for (const handler of scripted.handlers.get("before_agent_start") ?? []) started = (await handler({ systemPrompt: "Pi base prompt", systemPromptOptions: {} })) as { systemPrompt: string } | undefined;
			assert.match(started?.systemPrompt ?? "", /You are a child subagent with explicit fanout responsibility/u);
			assert.match(started.systemPrompt, /never set `machine`/u);
			// One claim, under the given id, held by this process; the fan-out tool's own handlers own it from here.
			let claim: ReturnType<typeof claimState> | undefined;
			for (let attempt = 0; attempt < 100 && !claim; attempt++) { await new Promise((resolve) => setTimeout(resolve, 50)); claim = claimState(pool, RUN); }
			assert.deepEqual(claims(pool), [`${RUN}.json`], `one claim for the run: ${claims(pool).join(", ")}`);
			assert.equal(claim?.state, "active");
			assert.equal(claim?.holder?.pid, process.pid);
			await scripted.fire("agent_settled", {}, { isIdle: () => true, hasPendingMessages: () => false });
			assert.equal(claimState(pool, RUN)?.state, "yielded", "settled yields the slot");
			await scripted.fire("turn_start", {}, { signal: new AbortController().signal, ui: { notify: (message: string) => assert.fail(message) } });
			assert.equal(claimState(pool, RUN)?.state, "active", "turn_start takes it back");
			await scripted.fire("session_shutdown");
			assert.deepEqual(claims(pool), [], "shutdown releases it");
		} finally { await scripted.fire("session_shutdown").catch(() => {}); h.close(); process.chdir(cwd); fs.rmSync(dir, { recursive: true, force: true }); }
	});

	it("delegates from that tool: a real headless grandchild inside the same pool, its events on the root's route", { skip: !live ? "set PI_SUBAGENTS_HERDR_SMOKE=1" : false, timeout: 240_000 }, async () => {
		const cwd = process.cwd(); const dir = project(); process.chdir(dir);
		const scripted = scriptedPi(); const h = await harness(scripted.pi);
		try {
			const rootRoute = createNestedRoute(ROOT);
			const pool = await openTreeConcurrencyPool(`${ROOT}-${process.pid}`, 2);
			await scripted.fire("session_start", {}, { sessionManager: { getSessionId: () => "native", getSessionFile: () => "/remote/session" }, model: { provider: "p", id: "m" }, isIdle: () => true, hasPendingMessages: () => false, ui: { notify: (message: string) => process.stdout.write(`[bridge-fanout] notice: ${message}\n`) } });
			await h.configure({ agent: "fanout-lane", treeConcurrency: pool, treeSlotRunId: RUN, boundary: { ...boundary, nestedRoute: rootRoute } });
			await h.waitFor((frames) => frames.find((frame) => frame.type === "configured"));
			const tool = scripted.tools.get("subagent")!;
			// The real provider registry, as a Pi session's context carries it: the nested launch resolves models through it.
			const modelRegistry = new ModelRegistry(await ModelRuntime.create());
			const request = { agent: "nested-worker", task: "Reply with exactly the word nested-ok and nothing else.", async: false };
			const call = async () => tool.execute!("nested-1", request, new AbortController().signal, undefined, { cwd: dir, hasUI: false, signal: new AbortController().signal, sessionManager: SessionManager.inMemory(dir), modelRegistry, ui: { notify: () => {} } } as never) as Promise<{ content: { type: string; text?: string }[]; isError?: boolean; details?: unknown }>;
			const textOf = (result: { content: { type: string; text?: string }[] }) => result.content.flatMap((item) => item.type === "text" ? [item.text ?? ""] : []).join("");
			// A session's first subagent call may be taught the tool instead of launching, as for a model: call again.
			const taught = await call();
			if (!/Not launched yet/u.test(textOf(taught))) throw new Error(`expected the one-time guide on the first call, got: ${textOf(taught).slice(0, 200)}`);
			const launch = call();
			// While the grandchild runs, the lane has yielded and the child holds the pool's other slot.
			let midLaunch: string[] | undefined;
			for (let attempt = 0; attempt < 400 && midLaunch === undefined; attempt++) { await new Promise((resolve) => setTimeout(resolve, 50)); const names = claims(pool); if (names.length === 2) midLaunch = names; }
			const result = await launch;
			const text = textOf(result);
			process.stdout.write(`[bridge-fanout] nested launch: isError ${result.isError}; said ${JSON.stringify(text.slice(0, 300))}; mid-launch claims ${JSON.stringify(midLaunch)}\n`);
			assert.ok(!result.isError, text);
			assert.match(text, /nested-ok/u);
			assert.ok(midLaunch, `the grandchild held a slot of the same pool while the lane had yielded: ${JSON.stringify(claims(pool))}`);
			// By design a run stays yielded between tool calls and takes its slot back at its next turn, never inside the call.
			assert.deepEqual(claims(pool), [`${RUN}.json`], "the grandchild released its slot");
			assert.equal(claimState(pool, RUN)?.state, "yielded", "the lane is idle after the call until its next turn");
			await scripted.fire("turn_start", {}, { signal: new AbortController().signal, ui: { notify: (message: string) => assert.fail(message) } });
			assert.equal(claimState(pool, RUN)?.state, "active", "turn_start takes the lane's slot back");
			assert.ok(fs.readdirSync(rootRoute.eventSink).length > 0, "the nested run's events reached the root's route");
		} finally { await scripted.fire("session_shutdown").catch(() => {}); h.close(); process.chdir(cwd); fs.rmSync(dir, { recursive: true, force: true }); }
	});
});
