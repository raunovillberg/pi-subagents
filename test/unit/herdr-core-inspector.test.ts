import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { INSPECTOR_LABEL, bindingPath, inspectorName, readHerdrCoreInspectorBinding, readHerdrCoreInspectorBindingForTarget } from "../../src/inspectors/herdr-core/actions.ts";
import { createHerdrCoreClient, herdrCoreEnv, normalizeHerdrCoreKind } from "../../src/inspectors/herdr-core/client.ts";
import { createHerdrCoreInspectorPlugin } from "../../src/inspectors/herdr-core/plugin.ts";
import type { HerdrCoreClient, HerdrCoreResult } from "../../src/inspectors/herdr-core/client.ts";
import type { InspectorContext, InspectorLaunch } from "../../src/inspectors/types.ts";

const ENV = { HC_TERMINAL_ID: "t14", HC_TERMINAL_SOCKET: "/Users/me/.local/state/herdr-core/default/default.sock" };

function tempRoot(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "herdr-core-inspector-test-"));
}

/** A temp async dir already holding a Herdr Core binding for run-1 and terminal t15. */
function boundRoot(extra: Record<string, unknown> = {}, index?: number): string {
	const root = tempRoot();
	fs.mkdirSync(path.join(root, "inspectors"), { recursive: true });
	fs.writeFileSync(bindingPath(root, index), JSON.stringify({
		schemaVersion: 1,
		kind: "herdr-core-inspector",
		runId: "run-1",
		asyncDir: root,
		terminalId: "t15",
		parentTerminal: "t14",
		openedAt: new Date().toISOString(),
		command: "node x",
		...extra,
	}));
	return root;
}

function ctx(asyncDir: string, env: NodeJS.ProcessEnv = ENV, index?: number): InspectorContext {
	return {
		cwd: "/tmp",
		env,
		target: {
			runId: "run-1",
			asyncDir,
			...(index === undefined ? {} : { index }),
			status: { cwd: "/tmp", state: "running", steps: [] },
		},
	};
}

function launch(mission?: { id: string; path: string }): InspectorLaunch {
	return { executable: "/opt/node/bin/node", argv: ["/x/inspector-runner.mjs", "--async-dir", "/tmp run"], displayCommand: "node x", allowSteer: true, allowStop: true, sessionRoots: [], ...(mission ? { mission } : {}) };
}

function terminal(extra: Record<string, unknown> = {}): Record<string, unknown> {
	return { address: "t15", parent: "t14", state: "live", labels: { [INSPECTOR_LABEL]: "run-1", "pi-subagents.run": "run-1" }, ...extra };
}

/** Scripted client: `get` replies come from a queue of terminal records or "!CODE|message" errors; `run` and `kill` are recorded. */
function fakeClient(options: { gets?: string[]; run?: Record<string, unknown> | string; version?: string; kills?: string[] } = {}): { client: HerdrCoreClient; commands: string[] } {
	const commands: string[] = [];
	const gets = [...(options.gets ?? [])];
	const kills = [...(options.kills ?? [])];
	const reply = (queued: string | undefined, fallback: () => HerdrCoreResult<never>): HerdrCoreResult<Record<string, unknown>> => {
		if (queued === undefined) return fallback();
		if (queued.startsWith("!")) {
			const [code, ...rest] = queued.slice(1).split("|");
			return { ok: false, error: { code: code as never, message: rest.join("|") || code } };
		}
		return { ok: true, data: JSON.parse(queued) as Record<string, unknown> };
	};
	return {
		commands,
		client: {
			version: async () => (options.version === undefined ? { ok: false, error: { code: "HC_UNAVAILABLE", message: "no hc" } } : { ok: true, data: options.version }),
			run: async <T>(args: string[]) => {
				commands.push(args.join(" "));
				if (args[0] === "get") return reply(gets.shift(), () => { throw new Error(`unexpected get: ${args.join(" ")}`); }) as HerdrCoreResult<T>;
				if (args[0] === "run") {
					const run = options.run ?? terminal();
					return (typeof run === "string" ? reply(run, () => ({ ok: true, data: {} })) : { ok: true, data: run }) as HerdrCoreResult<T>;
				}
				if (args[0] === "kill") {
					const kill = kills.shift();
					return (kill === undefined ? { ok: true, data: {} } : reply(kill, () => ({ ok: true, data: {} }))) as HerdrCoreResult<T>;
				}
				throw new Error(`unexpected hc command: ${args.join(" ")}`);
			},
		},
	};
}

describe("Herdr Core client", () => {
	it("normalizes hc error kinds", () => {
		assert.equal(normalizeHerdrCoreKind("not_found"), "NOT_FOUND");
		assert.equal(normalizeHerdrCoreKind("TIMEOUT"), "TIMEOUT");
		assert.equal(normalizeHerdrCoreKind("usage"), "HC_ERROR");
		assert.equal(normalizeHerdrCoreKind(undefined), "HC_ERROR");
	});

	it("requires an absolute socket and a terminal id", () => {
		assert.deepEqual(herdrCoreEnv(ENV), { terminalId: "t14", socket: ENV.HC_TERMINAL_SOCKET });
		assert.equal(herdrCoreEnv({ HC_TERMINAL_ID: "t14", HC_TERMINAL_SOCKET: "relative.sock" }), undefined);
		assert.equal(herdrCoreEnv({ HC_TERMINAL_SOCKET: ENV.HC_TERMINAL_SOCKET }), undefined);
		assert.equal(herdrCoreEnv({ HC_TERMINAL_ID: "t14" }), undefined);
	});

	it("prefers HC_BIN over the default hc path", async () => {
		const seen: string[][] = [];
		const client = createHerdrCoreClient({
			bin: undefined,
			env: { HC_BIN: "/custom/hc" },
			exec: ((file: string, args: readonly string[], _options: unknown, callback: (error: Error | null, stdout: string) => void) => {
				seen.push([file, ...args]);
				callback(null, "{}");
			}) as never,
		});
		const result = await client.run(["get", "t14"]);
		assert.ok(result.ok);
		assert.deepEqual(seen[0], ["/custom/hc", "--json", "get", "t14"]);
	});
});

describe("Herdr Core inspector availability", () => {
	it("does not take over on win32", async () => {
		const plugin = createHerdrCoreInspectorPlugin({ platform: "win32" });
		assert.equal(await plugin.available(ctx(tempRoot())), false);
	});

	it("does not take over outside Herdr Core", async () => {
		const plugin = createHerdrCoreInspectorPlugin({ platform: "darwin" });
		assert.equal(await plugin.available(ctx(tempRoot(), { HERDR_ENV: "1", HERDR_PANE_ID: "p1" })), false);
		assert.equal(await plugin.available(ctx(tempRoot(), { TMUX: "/tmp/tmux-0/default,%0,0" })), false);
		assert.equal(await plugin.available(ctx(tempRoot(), {})), false);
	});

	it("takes over inside a Herdr Core terminal", async () => {
		const plugin = createHerdrCoreInspectorPlugin({ platform: "darwin" });
		assert.equal(await plugin.available(ctx(tempRoot())), true);
	});

	it("names terminals from the run id within hc's name rules", () => {
		assert.equal(inspectorName("28120F9F-181B-4255-A03D-083890367D95"), "pi-sub-insp-28120f9f181b");
		assert.equal(inspectorName("abc", 2), "pi-sub-insp-abc-2");
		assert.match(inspectorName("run-1"), /^[a-z0-9_-]{1,32}$/);
	});
});

describe("Herdr Core inspector open", () => {
	it("starts a labelled child terminal with the raw argv, without a shell string, and writes a binding", async () => {
		const root = tempRoot();
		const { client, commands } = fakeClient({ version: "hc 0.1.22", run: terminal() });
		const plugin = createHerdrCoreInspectorPlugin({ platform: "darwin", client });
		const response = await plugin.open(ctx(root), launch({ id: "m-1", path: "/tmp/m-1.json" }), {});
		assert.ok(!response.isError, String(response.content[0].text));
		assert.match(String(response.content[0].text), /t15/);
		assert.match(String(response.content[0].text), /child of terminal t14/);
		const run = commands.find((command) => command.startsWith("run --bg"));
		assert.equal(run, [
			"run", "--bg",
			"--name", "pi-sub-insp-run1",
			"--cwd", "/tmp",
			"--label", `${INSPECTOR_LABEL}=run-1`,
			"--label", "pi-subagents.run=run-1",
			"--no-notify",
			"--", "/opt/node/bin/node", "/x/inspector-runner.mjs", "--async-dir", "/tmp run",
		].join(" "));
		const binding = readHerdrCoreInspectorBinding(root);
		assert.equal(binding?.terminalId, "t15");
		assert.equal(binding?.parentTerminal, "t14");
		assert.equal(binding?.runId, "run-1");
		assert.equal(binding?.command, "node x");
		assert.equal(binding?.hcVersion, "hc 0.1.22");
		assert.equal(binding?.missionId, "m-1");
		assert.equal(binding?.missionPath, "/tmp/m-1.json");
	});

	it("keeps the child index in the binding and the name", async () => {
		const root = tempRoot();
		const { client, commands } = fakeClient({ version: "hc 0.1.22", run: terminal({ address: "t16" }) });
		const plugin = createHerdrCoreInspectorPlugin({ platform: "darwin", client });
		await plugin.open(ctx(root, ENV, 1), launch(), {});
		assert.ok(commands.some((command) => command.startsWith("run --bg --name pi-sub-insp-run1-1 ")));
		assert.equal(readHerdrCoreInspectorBinding(root, 1)?.childIndex, 1);
	});

	it("reuses a live terminal instead of starting another", async () => {
		const root = boundRoot();
		const { client, commands } = fakeClient({ version: "hc 0.1.22", gets: [JSON.stringify(terminal())] });
		const plugin = createHerdrCoreInspectorPlugin({ platform: "darwin", client });
		const response = await plugin.open(ctx(root), launch(), {});
		assert.ok(!response.isError);
		assert.match(String(response.content[0].text), /already open/);
		assert.ok(!commands.some((command) => command.startsWith("run ")));
	});

	it("replaces a gone binding, but not on an unreadable core", async () => {
		const gone = boundRoot();
		const g = fakeClient({ version: "hc 0.1.22", gets: ["!NOT_FOUND|t15 was removed"], run: terminal({ address: "t17" }) });
		assert.ok(!(await createHerdrCoreInspectorPlugin({ platform: "darwin", client: g.client }).open(ctx(gone), launch(), {})).isError);
		assert.ok(g.commands.some((command) => command.startsWith("run ")));
		const errored = boundRoot();
		const e = fakeClient({ version: "hc 0.1.22", gets: ["!HC_ERROR|core is stopping"] });
		const response = await createHerdrCoreInspectorPlugin({ platform: "darwin", client: e.client }).open(ctx(errored), launch(), {});
		assert.ok(response.isError);
		assert.ok(!e.commands.some((command) => command.startsWith("run ")));
	});

	it("refuses without HC_TERMINAL_ID even when a client exists", async () => {
		const { client, commands } = fakeClient({ version: "hc 0.1.22" });
		const response = await createHerdrCoreInspectorPlugin({ platform: "darwin", client }).open(ctx(tempRoot(), { HC_TERMINAL_SOCKET: ENV.HC_TERMINAL_SOCKET }), launch(), {});
		assert.ok(response.isError);
		assert.match(String(response.content[0].text), /HC_TERMINAL_ID/);
		assert.ok(!commands.some((command) => command.startsWith("run ")));
	});

	it("reports an hc failure without writing a binding", async () => {
		const root = tempRoot();
		const { client } = fakeClient({ version: "hc 0.1.22", run: "!usage|name is taken" });
		const response = await createHerdrCoreInspectorPlugin({ platform: "darwin", client }).open(ctx(root), launch(), {});
		assert.ok(response.isError);
		assert.match(String(response.content[0].text), /name is taken/);
		assert.equal(readHerdrCoreInspectorBinding(root), undefined);
	});

	it("kills the new terminal when the binding cannot be written", async () => {
		const root = boundRoot();
		fs.rmSync(path.join(root, "inspectors"), { recursive: true });
		fs.writeFileSync(path.join(root, "inspectors"), "not a directory");
		const { client, commands } = fakeClient({ version: "hc 0.1.22", gets: ["!NOT_FOUND|gone"], run: terminal({ address: "t18" }) });
		await assert.rejects(createHerdrCoreInspectorPlugin({ platform: "darwin", client }).open(ctx(root), launch(), {}));
		assert.ok(commands.includes("kill t18"));
	});
});

describe("Herdr Core inspector status and close", () => {
	it("owns only its own binding", () => {
		const root = boundRoot();
		assert.ok(readHerdrCoreInspectorBindingForTarget(ctx(root).target));
		assert.equal(readHerdrCoreInspectorBindingForTarget(ctx(root, ENV, 3).target), undefined);
		assert.equal(readHerdrCoreInspectorBindingForTarget(ctx(tempRoot()).target), undefined);
	});

	it("reports a live terminal", async () => {
		const { client } = fakeClient({ gets: [JSON.stringify(terminal({ status: { state: "working" } }))] });
		const response = await createHerdrCoreInspectorPlugin({ client }).status!(ctx(boundRoot()));
		assert.ok(!response.isError);
		assert.match(String(response.content[0].text), /t15 is open/);
	});

	it("reports a gone terminal without touching it", async () => {
		const root = boundRoot();
		const { client, commands } = fakeClient({ gets: ["!NOT_FOUND|t15 was removed", "!NOT_FOUND|t15 was removed"] });
		const plugin = createHerdrCoreInspectorPlugin({ client });
		const status = await plugin.status!(ctx(root));
		assert.ok(!status.isError);
		assert.match(String(status.content[0].text), /no longer exists/);
		const closed = await plugin.close!(ctx(root));
		assert.ok(!closed.isError);
		assert.ok(!commands.some((command) => command.startsWith("kill ")));
		assert.equal(fs.existsSync(bindingPath(root)), false);
	});

	it("never kills a terminal that lost the inspector label", async () => {
		const unlabelled = JSON.stringify(terminal({ labels: {} }));
		const { client, commands } = fakeClient({ gets: [unlabelled, unlabelled] });
		const plugin = createHerdrCoreInspectorPlugin({ client });
		const status = await plugin.status!(ctx(boundRoot()));
		assert.match(String(status.content[0].text), /does not carry this run's inspector label/);
		const closed = await plugin.close!(ctx(boundRoot()));
		assert.match(String(closed.content[0].text), /without killing the terminal/);
		assert.ok(!commands.some((command) => command.startsWith("kill ")));
	});

	it("kills a live terminal and removes the binding", async () => {
		const root = boundRoot();
		const { client, commands } = fakeClient({ gets: [JSON.stringify(terminal())] });
		const response = await createHerdrCoreInspectorPlugin({ client }).close!(ctx(root));
		assert.ok(!response.isError);
		assert.deepEqual(commands, ["get t15", "kill t15"]);
		assert.equal(fs.existsSync(bindingPath(root)), false);
	});

	it("answers without a binding", async () => {
		const plugin = createHerdrCoreInspectorPlugin({ client: fakeClient().client });
		assert.match(String((await plugin.status!(ctx(tempRoot()))).content[0].text), /No Herdr Core inspector binding/);
		assert.match(String((await plugin.close!(ctx(tempRoot()))).content[0].text), /No Herdr Core inspector binding/);
	});
});
