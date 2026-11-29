import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { createHerdrCoreProjectPaneHost, herdrCoreAgentStatus, herdrCoreProjectPaneRuntime, PROJECT_LABEL, projectName } from "../../src/inspectors/herdr-core/project-pane-host.ts";
import type { HerdrCoreClient, HerdrCoreResult, HerdrCoreTerminal } from "../../src/inspectors/herdr-core/client.ts";
import { createProjectPaneManager, projectPaneBindingPath, readProjectPaneBinding, resolveProjectPaneHost } from "../../src/inspectors/herdr/project-panes.ts";

const ENV = { HC_TERMINAL_ID: "t14", HC_TERMINAL_SOCKET: "/Users/me/.local/state/herdr-core/default/default.sock" };

function tempRoot(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "herdr-core-project-pane-"));
}

function terminal(address: string, extra: Record<string, unknown> = {}): HerdrCoreTerminal {
	return { address, parent: null, state: "live", cwd: "/repo", title: "π - repo", status: { app: "pi", state: "idle" }, labels: { [PROJECT_LABEL]: "/repo" }, ...extra } as HerdrCoreTerminal;
}

/** Scripted hc client: `run` and `get` replies come from queues; "!KIND|message" entries resolve to error results. */
function fakeClient(options: { runs?: string[]; gets?: string[]; version?: string } = {}): { client: HerdrCoreClient; commands: string[] } {
	const commands: string[] = [];
	const runs = [...(options.runs ?? [])];
	const gets = [...(options.gets ?? [])];
	const reply = (queued: string | undefined, fallback: HerdrCoreTerminal): HerdrCoreResult<HerdrCoreTerminal> => {
		if (queued === undefined) return { ok: true, data: fallback };
		if (queued.startsWith("!")) {
			const [kind, ...rest] = queued.slice(1).split("|");
			return { ok: false, error: { code: kind === "not_found" ? "NOT_FOUND" : "HC_ERROR", message: rest.join("|") || kind, details: { kind } } };
		}
		return { ok: true, data: JSON.parse(queued) as HerdrCoreTerminal };
	};
	return {
		commands,
		client: {
			version: async () => (options.version === undefined ? { ok: true, data: "hc 0.1.22" } : { ok: true, data: options.version }),
			run: async <T>(args: string[]) => {
				commands.push(args.join(" "));
				if (args[0] === "run") return reply(runs.shift(), terminal("t30")) as HerdrCoreResult<T>;
				if (args[0] === "get") {
					const next = gets.shift();
					if (next === undefined) throw new Error(`unexpected get: ${args.join(" ")}`);
					return reply(next, terminal(args[1]!)) as HerdrCoreResult<T>;
				}
				if (args[0] === "kill") return { ok: true, data: {} } as HerdrCoreResult<T>;
				throw new Error(`unexpected hc command: ${args.join(" ")}`);
			},
		},
	};
}

/** A project root whose terminal reports the Pi pane for it. */
function project(extra: Record<string, unknown> = {}): { root: string; runtime: HerdrCoreTerminal } {
	const root = fs.realpathSync(tempRoot());
	return { root, runtime: terminal("t30", { cwd: root, labels: { [PROJECT_LABEL]: root }, ...extra }) };
}

describe("Herdr Core project pane host helpers", () => {
	it("maps Pi status to safe-to-close idle only at rest or after a turn", () => {
		assert.equal(herdrCoreAgentStatus("idle"), "idle");
		assert.equal(herdrCoreAgentStatus("done"), "idle");
		assert.equal(herdrCoreAgentStatus("working"), "working");
		assert.equal(herdrCoreAgentStatus("blocked"), "blocked");
		assert.equal(herdrCoreAgentStatus(undefined), "unknown");
	});

	it("projects a terminal record into a runtime", () => {
		assert.deepEqual(herdrCoreProjectPaneRuntime(terminal("t7", { foreground: { cwd: "/repo/src" } })), {
			paneId: "t7", agent: "pi", agentStatus: "idle", cwd: "/repo", foregroundCwd: "/repo/src", terminalTitle: "π - repo",
		});
		assert.equal(herdrCoreProjectPaneRuntime({}), undefined);
	});

	it("names the terminal from the project directory within hc name rules", () => {
		assert.equal(projectName("/Users/me/Documents/Repositories/Gamedev/dungeon-crawler-maker"), "pi-sub-project-dungeon-crawler-maker");
		assert.equal(projectName("/tmp/Odd Name"), "pi-sub-project-odd-name");
		assert.match(projectName("/"), /^pi-sub-project-[a-z0-9-]{1,24}$/);
	});
});

describe("Herdr Core project pane host selection", () => {
	it("selects herdr-core inside a Herdr Core terminal and the herdr CLI otherwise", () => {
		assert.equal(resolveProjectPaneHost(ENV).name, "herdr-core");
		assert.equal(resolveProjectPaneHost({ HERDR_ENV: "1", HERDR_PANE_ID: "p1" }).name, "herdr");
		assert.equal(resolveProjectPaneHost({}).name, "herdr");
	});
});

describe("Herdr Core project panes", () => {
	it("opens a labelled, outliving Pi terminal with raw argv, binds it, and reports verified ownership", async () => {
		const { root, runtime } = project();
		const previousPiBinary = process.env.PI_SUBAGENT_PI_BINARY;
		process.env.PI_SUBAGENT_PI_BINARY = path.join(root, "pi-bin");
		try {
			const { client, commands } = fakeClient({ gets: [JSON.stringify(runtime)] });
			const manager = createProjectPaneManager({ host: createHerdrCoreProjectPaneHost(client), now: () => new Date("2026-01-01T00:00:00.000Z") });
			const opened = await manager.open({ cwd: root, message: "Own the auth refresh mission." });
			assert.ok(opened.ok, opened.ok ? "" : opened.error.message);
			assert.equal(opened.data.disposition, "opened");
			assert.equal(opened.data.trust, "human-verification-required");
			const run = commands.find((command) => command.startsWith("run --bg"));
			const name = `pi-sub-project-${path.basename(root).toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 24)}`;
			assert.equal(run, `run --bg --name ${name} --cwd ${root} --label ${PROJECT_LABEL}=${root} --outlive-parent --no-notify -- ${root}/pi-bin Own the auth refresh mission.`);
			const binding = readProjectPaneBinding(root);
			assert.equal(binding.data?.host, "herdr-core");
			assert.equal(binding.data?.paneId, "t30");
			assert.equal(binding.data?.herdrVersion, "hc 0.1.22");
			assert.equal(binding.data?.openedAt, "2026-01-01T00:00:00.000Z");
			assert.equal(binding.data?.lastFocusedAt, undefined);
			const status = await manager.status({ cwd: root });
			assert.ok(status.ok);
			assert.equal(status.data.state, "open");
			assert.equal(status.data.ownership, "verified");
			assert.equal(status.data.safeToClose, true);
			assert.equal(status.data.runtime?.terminalTitle, "π - repo");
		} finally {
			if (previousPiBinary === undefined) delete process.env.PI_SUBAGENT_PI_BINARY;
			else process.env.PI_SUBAGENT_PI_BINARY = previousPiBinary;
		}
	});

	it("reports an already-open pane instead of starting a second one", async () => {
		const { root, runtime } = project();
		const { client, commands } = fakeClient({ gets: [JSON.stringify(runtime)] });
		const manager = createProjectPaneManager({ host: createHerdrCoreProjectPaneHost(client) });
		const first = await manager.open({ cwd: root });
		assert.ok(first.ok);
		const second = await manager.open({ cwd: root });
		assert.ok(second.ok);
		assert.equal(second.data.disposition, "already-open");
		assert.equal(commands.filter((command) => command.startsWith("run ")).length, 1);
	});

	it("adopts a live terminal that kept the project label when the name is taken", async () => {
		const { root, runtime } = project();
		const { client, commands } = fakeClient({ runs: ["!name_taken|a live terminal is already named"], gets: [JSON.stringify(runtime)] });
		const manager = createProjectPaneManager({ host: createHerdrCoreProjectPaneHost(client) });
		const opened = await manager.open({ cwd: root });
		assert.ok(opened.ok, opened.ok ? "" : opened.error.message);
		assert.equal(opened.data.binding.paneId, "t30");
		assert.ok(commands.some((command) => command.startsWith("get pi-sub-project-")));
	});

	it("refuses to adopt a name_taken terminal without the project label", async () => {
		const { root, runtime } = project();
		const { client } = fakeClient({ runs: ["!name_taken|taken"], gets: [JSON.stringify({ ...runtime, labels: {} })] });
		const opened = await createProjectPaneManager({ host: createHerdrCoreProjectPaneHost(client) }).open({ cwd: root });
		assert.equal(opened.ok, false);
		if (!opened.ok) {
			assert.equal(opened.error.code, "VALIDATION_ERROR");
			assert.match(opened.error.message, /taken/);
		}
		assert.equal(readProjectPaneBinding(root).data, undefined);
	});

	it("treats a finished or missing terminal as stale and closes only an idle one", async () => {
		const { root, runtime } = project();
		const working = JSON.stringify({ ...runtime, status: { app: "pi", state: "working" } });
		fs.mkdirSync(path.dirname(projectPaneBindingPath(root)), { recursive: true });
		fs.writeFileSync(projectPaneBindingPath(root), JSON.stringify({ schemaVersion: 1, kind: "herdr-project-pane", host: "herdr-core", projectRoot: root, paneId: "t30", openedAt: "x", command: "pi" }));
		const { client, commands } = fakeClient({ gets: [working, working] });
		const manager = createProjectPaneManager({ host: createHerdrCoreProjectPaneHost(client) });
		const busy = await manager.status({ cwd: root });
		assert.ok(busy.ok);
		assert.equal(busy.data.state, "open");
		assert.equal(busy.data.runtime?.agentStatus, "working");
		assert.equal(busy.data.safeToClose, false);
		const refused = await manager.close({ cwd: root });
		assert.equal(refused.ok, false);
		if (!refused.ok) assert.equal(refused.error.code, "PANE_NOT_IDLE");
		assert.ok(!commands.some((command) => command.startsWith("kill ")));

		const { client: goneClient } = fakeClient({ gets: ["!not_found|t30 was removed"] });
		const stale = await createProjectPaneManager({ host: createHerdrCoreProjectPaneHost(goneClient) }).close({ cwd: root });
		assert.ok(stale.ok);
		assert.equal(stale.data.disposition, "stale-binding-removed");
		assert.equal(fs.existsSync(projectPaneBindingPath(root)), false);
	});

	it("kills an idle pane and removes the binding", async () => {
		const { root, runtime } = project();
		const { client, commands } = fakeClient({ gets: [JSON.stringify(runtime)] });
		const manager = createProjectPaneManager({ host: createHerdrCoreProjectPaneHost(client) });
		assert.ok((await manager.open({ cwd: root })).ok);
		const closed = await manager.close({ cwd: root, requireIdle: true });
		assert.ok(closed.ok, closed.ok ? "" : closed.error.message);
		assert.equal(closed.data.disposition, "closed");
		assert.ok(commands.includes("kill t30"));
		assert.equal(fs.existsSync(projectPaneBindingPath(root)), false);
	});

	it("reports focus as unsupported in Herdr Core", async () => {
		const { root, runtime } = project();
		const { client } = fakeClient({ gets: [JSON.stringify(runtime), JSON.stringify(runtime)] });
		const manager = createProjectPaneManager({ host: createHerdrCoreProjectPaneHost(client) });
		assert.ok((await manager.open({ cwd: root })).ok);
		const focused = await manager.focus({ cwd: root });
		assert.equal(focused.ok, false);
		if (!focused.ok) assert.equal(focused.error.code, "PANE_FOCUS_UNSUPPORTED");
	});
});
