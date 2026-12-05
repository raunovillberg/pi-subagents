import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, describe, it } from "node:test";
import { dockCommand, dockHerdrCoreTerminal, HERDR_CORE_DOCK_PLACES, readHerdrCoreSettings, resetHerdrAppFocusProbe, stackPanes, type DockOutcome } from "../../src/runs/shared/herdr-core-dock.ts";
import { HerdrCorePlacedRunOwner, type HerdrCoreConnection } from "../../src/runs/shared/herdr-core-host.ts";
import type { PlacementCommandResult } from "../../src/runs/shared/placement-host.ts";
import { ASYNC_DIR } from "../../src/shared/types.ts";
import { getAgentDir, getProjectConfigDir } from "../../src/shared/utils.ts";
import type { HerdrCoreLocalMachineReference } from "../../src/shared/types.ts";

// Each test scripts its own Herdr app; a probe result from one must not speak for the next.
beforeEach(() => resetHerdrAppFocusProbe());

const machine: HerdrCoreLocalMachineReference = { provider: "herdr-core", id: "local", socket: "/tmp/hc.sock", parentTerminal: "t1", cwd: "/repo" };

/** Settings files keyed by absolute path; reads of other paths fail with ENOENT like the real filesystem. */
function settingsFiles(files: Record<string, string>) {
	return {
		readFile: (file: string) => { if (file in files) return files[file]!; throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); },
		exists: (file: string) => file in files,
	};
}

const USER = path.join(getAgentDir(), "settings.json");
const PROJECT = path.join(getProjectConfigDir("/repo"), "settings.json");

describe("Herdr Core dock settings", () => {
	it("defaults to off when nothing is configured", () => {
		assert.deepEqual(readHerdrCoreSettings("/repo", { ...settingsFiles({}), exists: () => false }), { dock: "off", dockMainPercent: 50 });
	});

	it("reads user settings and lets project settings override them", () => {
		const deps = settingsFiles({ [USER]: JSON.stringify({ subagents: { herdrCore: { dock: "right" } } }), [PROJECT]: JSON.stringify({ subagents: { herdrCore: { dock: "tab" } } }) });
		assert.deepEqual(readHerdrCoreSettings("/repo", deps), { dock: "tab", dockMainPercent: 50 });
		assert.deepEqual(readHerdrCoreSettings("/elsewhere", { ...deps, exists: (file) => file === USER }), { dock: "right", dockMainPercent: 50 });
	});

	it("accepts every documented place and off", () => {
		for (const place of [...HERDR_CORE_DOCK_PLACES, "off"]) {
			assert.deepEqual(readHerdrCoreSettings("/repo", settingsFiles({ [USER]: JSON.stringify({ subagents: { herdrCore: { dock: place } } }) })), { dock: place, dockMainPercent: 50 });
		}
	});

	it("reads the orchestrator's share of the tab, project over user, and fails naming the file when it is not a whole number from 10 to 90", () => {
		const deps = settingsFiles({ [USER]: JSON.stringify({ subagents: { herdrCore: { dock: "stack", dockMainPercent: 60 } } }), [PROJECT]: JSON.stringify({ subagents: { herdrCore: { dockMainPercent: 55 } } }) });
		assert.deepEqual(readHerdrCoreSettings("/repo", deps), { dock: "stack", dockMainPercent: 55 });
		assert.deepEqual(readHerdrCoreSettings("/elsewhere", { ...deps, exists: (file) => file === USER }), { dock: "stack", dockMainPercent: 60 });
		// A project file that names only the dock keeps the user's share.
		assert.deepEqual(readHerdrCoreSettings("/repo", settingsFiles({ [USER]: JSON.stringify({ subagents: { herdrCore: { dockMainPercent: 60 } } }), [PROJECT]: JSON.stringify({ subagents: { herdrCore: { dock: "tab" } } }) })), { dock: "tab", dockMainPercent: 60 });
		for (const bad of [0, 95, 60.5, "60", null]) {
			assert.throws(() => readHerdrCoreSettings("/repo", settingsFiles({ [PROJECT]: JSON.stringify({ subagents: { herdrCore: { dockMainPercent: bad } } }) })), /settings\.json' sets 'subagents\.herdrCore\.dockMainPercent' to .*use a whole number from 10 to 90/);
		}
	});

	it("fails the launch naming the file for an invalid place or an unknown option", () => {
		assert.throws(() => readHerdrCoreSettings("/repo", settingsFiles({ [USER]: JSON.stringify({ subagents: { herdrCore: { dock: "sideways" } } }) })), /settings\.json' sets 'subagents\.herdrCore\.dock' to 'sideways'/);
		assert.throws(() => readHerdrCoreSettings("/repo", settingsFiles({ [PROJECT]: JSON.stringify({ subagents: { herdrCore: { keepOnFinish: true } } }) })), /unknown herdrCore option\(s\) 'keepOnFinish'/);
		assert.throws(() => readHerdrCoreSettings("/repo", settingsFiles({ [USER]: JSON.stringify({ subagents: { herdrCore: "right" } }) })), /something other than an object/);
	});

	it("reports a malformed settings file instead of ignoring it", () => {
		assert.throws(() => readHerdrCoreSettings("/repo", settingsFiles({ [USER]: "{not json" })), /Failed to read settings file/);
	});
});

/** Herdr app 0.1.18: a `focus` argument on terminal.keep is refused by name; everything else goes to `app`. */
function oldApp(app: (bin: string, args: string[]) => Promise<PlacementCommandResult>) {
	return async (bin: string, args: string[]): Promise<PlacementCommandResult> => {
		const payload = args[0] === "do" ? (JSON.parse(args[2] ?? "{}") as Record<string, unknown>) : {};
		if (args[1] === "terminal.keep" && "focus" in payload) return { status: 0, stdout: JSON.stringify({ error: "terminal.keep: unknown argument(s): focus; valid arguments: terminal, place" }), stderr: "" };
		return app(bin, args);
	};
}

describe("Herdr Core dock command", () => {
	it("keeps the terminal in a split or tab, or peeks at it", () => {
		assert.deepEqual(dockCommand("right", "t7"), { args: ["do", "terminal.keep", JSON.stringify({ terminal: "t7", place: "right" })] });
		assert.deepEqual(dockCommand("down", "t7"), { args: ["do", "terminal.keep", JSON.stringify({ terminal: "t7", place: "down" })] });
		assert.deepEqual(dockCommand("tab", "t7"), { args: ["do", "terminal.keep", JSON.stringify({ terminal: "t7" })] });
		assert.deepEqual(dockCommand("peek", "t7"), { args: ["do", "terminal.peek", JSON.stringify({ terminal: "t7" })] });
	});

	it("runs herdr-app do with the terminal and reports refusals, a missing CLI, and HERDR_APP_BIN", async () => {
		const seen: Array<{ bin: string; args: string[] }> = [];
		const run = oldApp(async (bin: string, args: string[]): Promise<PlacementCommandResult> => { seen.push({ bin, args }); return { status: 0, stdout: '{"pending":true,"terminal":"t7"}', stderr: "" }; });
		assert.deepEqual(await dockHerdrCoreTerminal("t7", "right", { run, env: {} }), { ok: true });
		assert.equal(seen[0]?.bin, "herdr-app");
		assert.deepEqual(await dockHerdrCoreTerminal("t7", "tab", { run, env: { HERDR_APP_BIN: "/opt/herdr/bin/herdr-app" } }), { ok: true });
		assert.equal(seen.at(-1)?.bin, "/opt/herdr/bin/herdr-app");

		const refused = await dockHerdrCoreTerminal("t7", "right", { run: oldApp(async () => ({ status: 0, stdout: '{"error":{"message":"terminal.keep needs terminal"}}', stderr: "" })), env: {} });
		assert.equal(refused.ok, false);
		if (!refused.ok) assert.match(refused.error, /needs terminal/);

		const missing = await dockHerdrCoreTerminal("t7", "right", { run: async () => ({ status: null, stdout: "", stderr: "", error: Object.assign(new Error("spawn herdr-app ENOENT"), { code: "ENOENT" }) }), env: {} });
		assert.equal(missing.ok, false);
		if (!missing.ok) assert.match(missing.error, /not found/);

		const failed = await dockHerdrCoreTerminal("t7", "right", { run: async () => ({ status: 1, stdout: "", stderr: "no window open" }), env: {} });
		assert.deepEqual(failed, { ok: false, error: "no window open" });
	});

	it("sends focus: false and touches nothing else when the app supports it (herdr-app#1444)", async () => {
		const seen: string[] = [];
		const run = async (_bin: string, args: string[]): Promise<PlacementCommandResult> => { seen.push(args.join(" ")); return { status: 0, stdout: '{"pending":true}', stderr: "" }; };
		assert.deepEqual(await dockHerdrCoreTerminal("t7", "right", { run, env: {}, sleep: async () => {} }), { ok: true });
		assert.deepEqual(seen, ['status', 'do terminal.keep {"terminal":"t7","place":"right","focus":false}'], "one status read while support is unknown, then the keep; no pane.focus: the focus never moved");
		seen.length = 0;
		await dockHerdrCoreTerminal("t7", "tab", { run, env: {}, sleep: async () => {} });
		assert.deepEqual(seen, ['do terminal.keep {"terminal":"t7","focus":false}'], "the probe result is remembered: no status read, no probe");
		resetHerdrAppFocusProbe();
	});

	it("still docks when the app refuses the focus argument in words it does not know", async () => {
		const seen: string[] = [];
		const run = async (_bin: string, args: string[]): Promise<PlacementCommandResult> => {
			seen.push(args.join(" "));
			const payload = args[0] === "do" ? (JSON.parse(args[2]!) as { focus?: boolean }) : {};
			return { status: 0, stdout: JSON.stringify("focus" in payload ? { error: "bad request" } : { pending: true }), stderr: "" };
		};
		assert.deepEqual(await dockHerdrCoreTerminal("t7", "right", { run, env: {}, sleep: async () => {} }), { ok: true });
		assert.deepEqual(seen, ["status", 'do terminal.keep {"terminal":"t7","place":"right","focus":false}', 'do terminal.keep {"terminal":"t7","place":"right"}']);
	});

	it("hands the focus back to the pane the user was on once the child's pane exists, except for peek", async () => {
		resetHerdrAppFocusProbe();
		const focusedCommand = (args: string[]) => (args[0] === "status" ? "status" : args[1] === "pane.focus" ? `pane.focus ${JSON.parse(args[2]).pane ? "back" : "child"}` : "focus" in JSON.parse(args[2]) ? "keep focus" : "keep");
		for (const [place, expected] of [
			["right", ["status", "keep", "pane.focus child", "pane.focus back"]],
			["tab", ["status", "keep", "pane.focus child", "pane.focus back"]],
			["peek", ["keep"]],
		] as const) {
			const seen: string[] = [];
			const run = oldApp(async (_bin: string, args: string[]): Promise<PlacementCommandResult> => {
				seen.push(focusedCommand(args));
				return { status: 0, stdout: args[0] === "status" ? '{"focused_pane":"pa-user"}' : '{"ok":true}', stderr: "" };
			});
			assert.deepEqual(await dockHerdrCoreTerminal("t7", place, { run, env: {}, sleep: async () => {} }), { ok: true }, place);
			assert.deepEqual(seen, expected, place);
		}
	});

	it("retries only a 'no running terminal' refusal, which is the app's view lagging a new terminal", async () => {
		const slept: number[] = [];
		let attempts = 0;
		const lagging = oldApp(async (_bin: string, args: string[]): Promise<PlacementCommandResult> => {
			if (args[0] !== "do" || args[1] !== "terminal.keep") return { status: 0, stdout: '{"focused_pane":"pa-user"}', stderr: "" };
			attempts++; return attempts < 3 ? { status: 0, stdout: JSON.stringify({ error: 'no running terminal "t7"' }), stderr: "" } : { status: 0, stdout: '{"pane":"p1"}', stderr: "" };
		});
		assert.deepEqual(await dockHerdrCoreTerminal("t7", "right", { run: lagging, env: {}, sleep: async (ms) => { slept.push(ms); }, retry: { intervalMs: 250 } }), { ok: true });
		assert.equal(attempts, 3);
		assert.deepEqual(slept, [250, 250]);

		attempts = 0;
		const refused = oldApp(async (_bin: string, args: string[]): Promise<PlacementCommandResult> => { if (args[1] !== "terminal.keep") return { status: 0, stdout: "{}", stderr: "" }; attempts++; return { status: 0, stdout: '{"error":{"message":"terminal.keep needs terminal"}}', stderr: "" }; });
		const outcome = await dockHerdrCoreTerminal("t7", "right", { run: refused, env: {}, sleep: async () => { assert.fail("a different refusal is not retried"); }, retry: { attempts: 5 } });
		assert.equal(outcome.ok, false);
		assert.equal(attempts, 1);

		attempts = 0;
		const never = oldApp(async (_bin: string, args: string[]): Promise<PlacementCommandResult> => { if (args[1] === "terminal.keep") attempts++; return { status: 0, stdout: JSON.stringify({ error: 'no running terminal "t7"' }), stderr: "" }; });
		const exhausted = await dockHerdrCoreTerminal("t7", "right", { run: never, env: {}, sleep: async () => {}, retry: { attempts: 4, intervalMs: 1 } });
		assert.equal(exhausted.ok, false);
		assert.equal(attempts, 4);
		if (!exhausted.ok) assert.match(exhausted.error, /no running terminal/);
	});
});

function connection(calls: Array<{ method: string; params: Record<string, unknown> }>, getOverride: Record<string, unknown> = {}): HerdrCoreConnection {
	const terminal = { address: "t2", parent: "t1", state: "live", labels: { "pi-subagents.run": "run", "pi-subagents.agent": "pi-run" } };
	return {
		parentTerminal: "t1",
		client: {
			async call(method, params = {}) { calls.push({ method, params }); if (method === "terminal.run" || method === "terminal.kill") return terminal as never;
			if (method === "terminal.get") return { ...terminal, ...getOverride } as never; return {} as never; },
			async subscribe() { return () => {}; },
			async subscribeParams(_params, _listener, _lost, accepts) { assert.equal(accepts?.({ terminals: [terminal] }), true); return () => {}; },
		},
		async forwardRemoteSocket(socketPath) { return { socketPath, async close() {} }; },
		async close() {},
	};
}

describe("Herdr Core placed-run owner docking", { skip: process.platform === "win32" }, () => {
	function ownerWith(calls: Array<{ method: string; params: Record<string, unknown> }>, settings: { dock: string }, dockRun: (bin: string, args: string[]) => Promise<PlacementCommandResult>, getOverride: Record<string, unknown> = {}) {
		const Owner = HerdrCorePlacedRunOwner as unknown as new (machine: HerdrCoreLocalMachineReference, runId: string, runtimeDir: string, connection: HerdrCoreConnection, access: unknown, settings: { dock: string }, dockDeps: { run: typeof dockRun; env: NodeJS.ProcessEnv }) => HerdrCorePlacedRunOwner;
		const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-core-dock-owner-"));
		return new Owner(machine, "run", runtimeDir, connection(calls, getOverride), { shellCommand() { return "remove"; }, run() { return { status: 0, stdout: "", stderr: "" }; } }, settings, { run: dockRun, env: {} });
	}

	it("docks the new terminal after launch and still ends it, pane included, when the run finishes", async () => {
		const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
		const docked: string[] = [];
		const owner = ownerWith(calls, { dock: "right" }, oldApp(async (_bin, args) => { if (args[0] === "do") docked.push(args.join(" ")); return { status: 0, stdout: "{\"pending\":true}", stderr: "" }; }));
		try {
			await owner.launch({ kind: "pi", name: "pi-run", args: [] }, () => owner.subscribe(() => {}, () => {}));
			assert.equal(owner.docked, true);
			assert.equal(owner.dockFailure, undefined);
			assert.deepEqual(docked, [`do terminal.keep ${JSON.stringify({ terminal: "t2", place: "right" })}`]);
			await owner.cleanup(false);
			const kill = calls.find((call) => call.method === "terminal.kill");
			assert.deepEqual(kill?.params, { terminal: "t2" }, "a finished docked child's Pi is quit and its pane closed");
		} finally { await owner.cleanup(true); }
	});

	it("refuses to close a docked pane whose terminal no longer belongs to the run", async () => {
		const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
		const owner = ownerWith(calls, { dock: "tab" }, async () => ({ status: 0, stdout: "{}", stderr: "" }), { labels: { "pi-subagents.run": "someone-elses", "pi-subagents.agent": "pi-run" } });
		await owner.launch({ kind: "pi", name: "pi-run", args: [] }, () => owner.subscribe(() => {}, () => {}));
		await assert.rejects(owner.cleanup(), /ownership changed/);
		assert.ok(calls.some((call) => call.method === "terminal.get"), "the terminal is re-read before anything is closed");
		assert.ok(!calls.some((call) => call.method === "terminal.kill"), "a pane that is not ours is left alone");
	});

	it("keeps ending an undocked or unsuccessfully docked child with the run", async () => {
		for (const [settings, run] of [
			[{ dock: "off" }, async (): Promise<PlacementCommandResult> => { throw new Error("herdr-app must not run when dock is off"); }],
			[{ dock: "right" }, async (): Promise<PlacementCommandResult> => ({ status: null, stdout: "", stderr: "", error: Object.assign(new Error("ENOENT"), { code: "ENOENT" }) })],
		] as const) {
			const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
			const owner = ownerWith(calls, settings, run);
			try {
				await owner.launch({ kind: "pi", name: "pi-run", args: [] }, () => owner.subscribe(() => {}, () => {}));
				assert.equal(owner.docked, false);
				assert.equal(owner.dockFailure !== undefined, settings.dock !== "off", "a failed dock is reported; an unconfigured one is not");
				await owner.cleanup(false);
				assert.ok(calls.some((call) => call.method === "terminal.kill"), `${settings.dock}: the Pi ends with the run when it has no pane`);
			} finally { await owner.cleanup(true); }
		}
	});

	it("tells the owner's event log how each dock went, success or not", async () => {
		const eventsPath = path.join(ASYNC_DIR, "run", "events.jsonl");
		fs.mkdirSync(path.dirname(eventsPath), { recursive: true });
		try {
			fs.writeFileSync(eventsPath, "");
			const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
			const okOwner = ownerWith(calls, { dock: "right" }, async (_bin, args) => ({ status: 0, stdout: args[0] === "do" ? JSON.stringify({ pending: true }) : "{}", stderr: "" }));
			await okOwner.launch({ kind: "pi", name: "pi-run", args: [] }, () => okOwner.subscribe(() => {}, () => {}));
			await okOwner.cleanup(true);
			const badOwner = ownerWith([], { dock: "right" }, async () => ({ status: 0, stdout: JSON.stringify({ error: "no running terminal" }), stderr: "" }));
			await badOwner.launch({ kind: "pi", name: "pi-run", args: [] }, () => badOwner.subscribe(() => {}, () => {}));
			await badOwner.cleanup(true);
			const dockEvents = fs.readFileSync(eventsPath, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((e) => e.type === "subagent.dock");
			assert.deepEqual(dockEvents.map((e) => [e.ok, e.place, e.terminal]), [[true, "right", "t2"], [false, "right", "t2"]]);
			assert.match(dockEvents[1].error, /no running terminal/);
		} finally { fs.rmSync(path.join(ASYNC_DIR, "run"), { recursive: true, force: true }); }
	});
});


/** Every terminal a fake app has given a pane so far, in order: the app's `ls` lists them as the anchor's sub-agents. */
const dockedTerminals: string[] = [];

/**
 * A scripted Herdr app: records every call; `status` reports the focused pane; pane.focus of a terminal that is not yet "ready" is refused once.
 * Stock by default: `terminal.keep` knows neither `focus` nor `pane`. `modern` takes both and moves an adopted pane
 * (herdr-app#1444); `adopting` refuses a terminal's first explicit keep as long as its adoption is under way; `stuck`
 * is an app that cannot move a pane the terminal already has.
 */
function fakeApp(options: { focusedPane?: string; notReady?: Set<string>; refuseSize?: boolean; extraPanes?: boolean; modern?: boolean; adopting?: Set<string>; stuck?: Set<string>; anchorAppearsAfter?: number; changing?: Set<string>; refuse?: (payload: { terminal?: string; pane?: string }) => string | undefined } = {}) {
	const calls: string[] = [];
	let listings = 0;
	const ready = new Set(options.notReady ?? []);
	const gone = new Set<string>();
	const run = async (bin: string, args: string[]): Promise<PlacementCommandResult> => {
		const call = args.join(" ");
		calls.push(call);
		const ok = (body: Record<string, unknown>) => ({ status: 0, stdout: JSON.stringify(body), stderr: "" });
		if (bin !== "herdr-app") return { status: null, stdout: "", stderr: "", error: Object.assign(new Error(`unexpected ${bin}`), { code: "ENOENT" }) };
		if (args[0] === "status") return ok({ focused_pane: options.focusedPane ?? "p-user", tab: "tb1" });
		if (args[0] === "ls") { listings++; const anchorKnown = listings > (options.anchorAppearsAfter ?? 0); return ok({ spaces: [{ tabs: [{ terminals: [...(anchorKnown ? [{ terminal: "t14", pane: "pane-of-t14", sub_agents: [...dockedTerminals] }] : []), ...dockedTerminals.map((terminal) => ({ terminal, pane: `pane-of-${terminal}` })), ...(options.extraPanes ? [{ terminal: "t99", pane: "pane-of-t99" }] : [])] }] }] }); }
		if (args[0] !== "do") throw new Error(`unexpected herdr-app ${call}`);
		const payload = JSON.parse(args[2]!) as { terminal?: string; pane?: string; place?: string };
		if (args[1] === "pane.focus") {
			const target = payload.terminal ?? payload.pane!;
			if (payload.terminal && (ready.has(target) || gone.has(target))) { ready.delete(target); return { status: 0, stdout: JSON.stringify({ error: "no such pane" }), stderr: "" }; }
			return ok({ ok: true, pane: `pane-of-${target}` });
		}
		if (args[1] === "terminal.keep" && "focus" in payload && !options.modern) return { status: 0, stdout: JSON.stringify({ error: "terminal.keep: unknown argument(s): focus; valid arguments: terminal, place" }), stderr: "" };
		if (args[1] === "terminal.keep" && "pane" in payload && !options.modern) return { status: 0, stdout: JSON.stringify({ error: "terminal.keep: unknown argument(s): pane; valid arguments: terminal, place, focus" }), stderr: "" };
		if (args[1] === "terminal.keep" && options.adopting?.has(payload.terminal!)) { options.adopting.delete(payload.terminal!); return { status: 0, stdout: JSON.stringify({ error: "terminal.keep with pane requires a terminal without herdr.space or herdr.tab labels" }), stderr: "" }; }
		if (args[1] === "terminal.keep" && options.stuck?.has(payload.terminal!)) return { status: 0, stdout: JSON.stringify({ error: "terminal.keep pane cannot target a terminal that already has a pane" }), stderr: "" };
		if (args[1] === "terminal.keep" && options.changing?.has(payload.terminal!)) { options.changing.delete(payload.terminal!); return { status: 0, stdout: JSON.stringify({ error: "This terminal already has a pane change in progress." }), stderr: "" }; }
		if (args[1] === "terminal.keep" && "pane" in payload && options.refuse) { const error = options.refuse(payload); if (error) return { status: 0, stdout: JSON.stringify({ error }), stderr: "" }; }
		if (args[1] === "terminal.keep") { if (!dockedTerminals.includes(payload.terminal!)) dockedTerminals.push(payload.terminal!); return ok({ pending: true, terminal: payload.terminal, pane: `pane-of-${payload.terminal}` }); }
		if (args[1] === "pane.size_managed") return options.refuseSize ? { status: 0, stdout: JSON.stringify({ error: "tab does not contain exactly the expected agent panes" }), stderr: "" } : ok({ changed: true });
		throw new Error(`unexpected command ${call}`);
	};
	return { calls, gone, deps: { run, env: {}, sleep: async () => {}, retry: { attempts: 3, intervalMs: 1 }, anchor: { terminal: "t14" } } };
}

describe("Herdr Core stack dock", () => {
	it("puts the first child right of the orchestrator and restores the user's focus", async () => {
		const app = fakeApp({ focusedPane: "p-user" });
		assert.deepEqual(await dockHerdrCoreTerminal("t20", "stack", app.deps), { ok: true });
		assert.deepEqual(app.calls, [
			// A stock app: the direct request is refused (focus, then pane), so the focus sequence places the child.
			"ls",
			"do terminal.keep {\"terminal\":\"t20\",\"place\":\"right\",\"pane\":\"pane-of-t14\",\"focus\":false}",
			"do terminal.keep {\"terminal\":\"t20\",\"place\":\"right\",\"pane\":\"pane-of-t14\"}",
			"status",
			"do pane.focus {\"terminal\":\"t14\"}",
			"do terminal.keep {\"terminal\":\"t20\",\"place\":\"right\"}",
			"do pane.focus {\"terminal\":\"t20\"}",
			"do pane.focus {\"pane\":\"p-user\"}",
			// The user's focus back first; then the column, sized evenly by the app.
			"ls",
			'do pane.size_managed {"main":"pane-of-t14","agents":["pane-of-t20"],"direction":"right","main_percent":50}',
		]);
	});

	it("puts the next child below the previous sibling", async () => {
		const app = fakeApp({ focusedPane: "p-user" });
		assert.deepEqual(await dockHerdrCoreTerminal("t21", "stack", app.deps), { ok: true });
		assert.deepEqual(app.calls, [
			"ls",
			"do terminal.keep {\"terminal\":\"t21\",\"place\":\"down\",\"pane\":\"pane-of-t20\",\"focus\":false}",
			"do terminal.keep {\"terminal\":\"t21\",\"place\":\"down\",\"pane\":\"pane-of-t20\"}",
			"status",
			"do pane.focus {\"terminal\":\"t14\"}",
			"do pane.focus {\"terminal\":\"t20\"}",
			"do terminal.keep {\"terminal\":\"t21\",\"place\":\"down\"}",
			"do pane.focus {\"terminal\":\"t21\"}",
			"do pane.focus {\"pane\":\"p-user\"}",
			"ls",
			'do pane.size_managed {"main":"pane-of-t14","agents":["pane-of-t20","pane-of-t21"],"direction":"right","main_percent":50}',
		]);
	});

	it("sizes the column with the orchestrator's configured share of the tab", async () => {
		const app = fakeApp({ focusedPane: "p-user" });
		assert.deepEqual(await dockHerdrCoreTerminal("t28", "stack", { ...app.deps, mainPercent: 60 }), { ok: true });
		const sized = app.calls.at(-1)!;
		assert.match(sized, /^do pane\.size_managed \{"main":"pane-of-t14","agents":\[.*"pane-of-t28"\],"direction":"right","main_percent":60\}$/u);
	});

	it("keeps the dock when the app refuses to size a tab that holds other panes, and tries a few times", async () => {
		const app = fakeApp({ refuseSize: true });
		assert.deepEqual(await dockHerdrCoreTerminal("t27", "stack", app.deps), { ok: true });
		assert.equal(app.calls.filter((c) => c.startsWith("do pane.size_managed")).length, 4);
		assert.ok(app.calls.includes("do terminal.keep {\"terminal\":\"t27\",\"place\":\"down\"}"));
	});

	it("reads the column from the app's listing, and nothing when the anchor has no child or pane", () => {
		const listing = { spaces: [{ tabs: [{ terminals: [{ terminal: "t14", pane: "p14", sub_agents: ["t20", "t21", "t404"] }, { terminal: "t20", pane: "p20" }, { terminal: "t21", pane: "p21" }] }] }] };
		assert.deepEqual(stackPanes(listing, "t14"), { main: "p14", agents: ["p20", "p21"] });
		assert.equal(stackPanes(listing, "t99"), undefined);
		assert.equal(stackPanes({ spaces: [{ tabs: [{ terminals: [{ terminal: "t14", sub_agents: [] }] }] }] }, "t14"), undefined);
		assert.equal(stackPanes("nope", "t14"), undefined);
	});

	it("retries a pane the app has not drawn yet instead of failing the stack", async () => {
		const app = fakeApp({ focusedPane: "p-user", notReady: new Set(["t22"]) });
		assert.deepEqual(await dockHerdrCoreTerminal("t22", "stack", app.deps), { ok: true });
		assert.equal(app.calls.filter((c) => c === "do pane.focus {\"terminal\":\"t22\"}").length, 2, "the new pane is focused again after the app's view lagged");
		assert.ok(app.calls.includes("do terminal.keep {\"terminal\":\"t22\",\"place\":\"down\"}"));
	});

	it("starts a new column at the orchestrator when the previous sibling is gone", async () => {
		const app2 = fakeApp({ focusedPane: "p-user" });
		app2.gone.add("t22");
		assert.deepEqual(await dockHerdrCoreTerminal("t23", "stack", app2.deps), { ok: true });
		const focusPrevious = app2.calls.filter((c) => c === "do pane.focus {\"terminal\":\"t22\"}").length;
		assert.equal(focusPrevious, 3, "the missing sibling is retried before giving up");
		assert.ok(app2.calls.includes("do terminal.keep {\"terminal\":\"t23\",\"place\":\"right\"}"), "falls back to a new column");
		const restore = app2.calls.indexOf("do pane.focus {\"pane\":\"p-user\"}");
		assert.ok(restore >= 0 && app2.calls.slice(restore + 1).every((c) => c === "ls" || c.startsWith("do pane.size_managed")), "the user's focus is back before the column is sized");
	});

	it("serializes concurrent stack docks so their focus sequences never interleave", async () => {
		const app = fakeApp({ focusedPane: "p-user" });
		await Promise.all([dockHerdrCoreTerminal("t24", "stack", app.deps), dockHerdrCoreTerminal("t25", "stack", app.deps)]);
		const statuses = app.calls.flatMap((c, i) => (c === "status" ? [i] : []));
		const restores = app.calls.flatMap((c, i) => (c === "do pane.focus {\"pane\":\"p-user\"}" ? [i] : []));
		assert.equal(statuses.length, 2);
		assert.equal(restores.length, 2);
		assert.ok(restores[0]! < statuses[1]!, "the second sequence starts only after the first restored focus");
		assert.ok(app.calls.includes("do terminal.keep {\"terminal\":\"t25\",\"place\":\"down\"}"), "the second child stacks below the first");
	});

	it("asks the app for the column directly when it takes explicit pane targets: the first child right of the orchestrator, no focus touched", async () => {
		dockedTerminals.length = 0;
		const app = fakeApp({ focusedPane: "p-user", modern: true });
		assert.deepEqual(await dockHerdrCoreTerminal("t30", "stack", app.deps), { ok: true });
		assert.deepEqual(app.calls, [
			"ls",
			'do terminal.keep {"terminal":"t30","place":"right","pane":"pane-of-t14","focus":false}',
			"ls",
			'do pane.size_managed {"main":"pane-of-t14","agents":["pane-of-t30"],"direction":"right","main_percent":50}',
		]);
		assert.ok(!app.calls.some((c) => c.startsWith("do pane.focus") || c === "status"), "no focus sequence");
	});

	it("puts the next child below the newest sibling as the app lists it, so a fresh process stacks too", async () => {
		const app = fakeApp({ focusedPane: "p-user", modern: true });
		assert.deepEqual(await dockHerdrCoreTerminal("t31", "stack", app.deps), { ok: true });
		assert.deepEqual(app.calls, [
			"ls",
			'do terminal.keep {"terminal":"t31","place":"down","pane":"pane-of-t30","focus":false}',
			"ls",
			'do pane.size_managed {"main":"pane-of-t14","agents":["pane-of-t30","pane-of-t31"],"direction":"right","main_percent":50}',
		]);
		const again = fakeApp({ focusedPane: "p-user", modern: true });
		assert.deepEqual(await dockHerdrCoreTerminal("t32", "stack", again.deps), { ok: true });
		assert.ok(again.calls.includes('do terminal.keep {"terminal":"t32","place":"down","pane":"pane-of-t31","focus":false}'), "anchored to the listing, not to memory of the last dock");
	});

	it("retries an explicit keep while the app is still adopting the labelled terminal", async () => {
		const app = fakeApp({ modern: true, adopting: new Set(["t33"]) });
		assert.deepEqual(await dockHerdrCoreTerminal("t33", "stack", app.deps), { ok: true });
		assert.equal(app.calls.filter((c) => c.startsWith('do terminal.keep {"terminal":"t33"')).length, 2, "refused once while adopting, then taken");
		assert.equal(app.calls.at(-1)?.startsWith("do pane.size_managed"), true);
	});

	it("reports the dock done, without a focus sequence, on an app that cannot move the pane it already adopted", async () => {
		const app = fakeApp({ modern: true, stuck: new Set(["t34"]) });
		assert.deepEqual(await dockHerdrCoreTerminal("t34", "stack", app.deps), { ok: true });
		assert.deepEqual(app.calls, ["ls", 'do terminal.keep {"terminal":"t34","place":"down","pane":"pane-of-t33","focus":false}', 'do terminal.keep {"terminal":"t34","place":"down","pane":"pane-of-t33"}']);
	});

	it("waits for the app's listing to show the orchestrator's pane before asking for anything", async () => {
		dockedTerminals.length = 0;
		const outcomes: DockOutcome[] = [];
		const app = fakeApp({ modern: true, anchorAppearsAfter: 2 });
		assert.deepEqual(await dockHerdrCoreTerminal("t36", "stack", { ...app.deps, onOutcome: (o) => outcomes.push(o) }), { ok: true });
		assert.deepEqual(app.calls.slice(0, 4), ["ls", "ls", "ls", 'do terminal.keep {"terminal":"t36","place":"right","pane":"pane-of-t14","focus":false}'], "two listings without the anchor, then one with it, then the request");
		assert.deepEqual(outcomes, [{ ok: true, path: "explicit" }]);
	});

	it("retries while the app is still changing the pane it adopted, then asks once more", async () => {
		const app = fakeApp({ modern: true, changing: new Set(["t37"]) });
		assert.deepEqual(await dockHerdrCoreTerminal("t37", "stack", app.deps), { ok: true });
		assert.equal(app.calls.filter((c) => c.startsWith('do terminal.keep {"terminal":"t37"')).length, 2);
		assert.ok(app.calls.at(-1)?.startsWith("do pane.size_managed"));
	});

	it("reports a refusal it cannot retry, with no focus sequence, on an app that takes explicit targets", async () => {
		const outcomes: DockOutcome[] = [];
		const app = fakeApp({ modern: true, refuse: (payload) => ("pane" in payload ? "terminal.keep pane cannot move a pane to another tab" : undefined) });
		assert.deepEqual(await dockHerdrCoreTerminal("t38", "stack", { ...app.deps, onOutcome: (o) => outcomes.push(o) }), { ok: false, error: "terminal.keep pane cannot move a pane to another tab" });
		assert.deepEqual(app.calls, ["ls", 'do terminal.keep {"terminal":"t38","place":"down","pane":"pane-of-t37","focus":false}', 'do terminal.keep {"terminal":"t38","place":"down","pane":"pane-of-t37"}'], "no status, no pane.focus");
		assert.deepEqual(outcomes, [{ ok: false, path: "explicit", error: "terminal.keep pane cannot move a pane to another tab" }]);
	});

	it("refuses without an orchestrator terminal to anchor to", async () => {
		const app = fakeApp();
		const outcome = await dockHerdrCoreTerminal("t26", "stack", { ...app.deps, anchor: undefined });
		assert.equal(outcome.ok, false);
		if (!outcome.ok) assert.match(outcome.error, /needs the orchestrator terminal/);
		assert.deepEqual(app.calls, []);
	});
});
