import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
	acquireTreeSlot,
	attachOwnTreeSlot,
	currentTreeProcessIdentity,
	formatTreeConcurrency,
	openTreeConcurrencyPool,
	ownTreeSlot,
	resolveTreeConcurrencyLimit,
	resolveTreeConcurrencyLimitFor,
	setOwnTreeSlot,
	treeSlotHandle,
	TreeSlotAbortedError,
	treeConcurrencySnapshot,
	treeProcessLiveness,
	validateTreeConcurrencyDescriptor,
	yieldTreeSlotWhileBlocked,
	type TreeConcurrencyDescriptor,
	type TreeSlotHandle,
} from "../../src/runs/background/tree-concurrency.ts";
import { TREE_CONCURRENCY_ROOT } from "../../src/runs/background/tree-concurrency.ts";
import { withTreeSlot } from "../../src/runs/background/async-execution.ts";

const POLL = { pollMs: 10 };
const MODULE = new URL("../../src/runs/background/tree-concurrency.ts", import.meta.url).href;

/** A pid that has already exited. */
function deadPid(): number {
	const child = spawnSync(process.execPath, ["-e", ""], { stdio: "ignore" });
	assert.equal(child.status, 0);
	return child.pid!;
}

async function pool(limit: number, root = `root-${Math.random().toString(16).slice(2)}`): Promise<TreeConcurrencyDescriptor> {
	return openTreeConcurrencyPool(root, limit);
}

function settled<T>(promise: Promise<T>): Promise<{ status: "pending" } | { status: "resolved"; value: T } | { status: "rejected"; error: unknown }> {
	return promise.then(
		(value) => ({ status: "resolved" as const, value }),
		(error: unknown) => ({ status: "rejected" as const, error }),
		() => ({ status: "pending" as const }),
	);
}

/** Asserts an admission is still waiting after a grace period (the waiter is left polling). */
async function pending(promise: Promise<unknown>): Promise<void> {
	const outcome = await Promise.race([settled(promise), new Promise<"untimed">((resolve) => setTimeout(() => resolve("untimed"), 60))]);
	assert.equal(outcome, "untimed", "expected the admission to still be waiting");
}

/** Waiters poll on a timer; a failed assertion must not leave them keeping the process alive. */
function abortable(descriptor: TreeConcurrencyDescriptor, runId: string, kind: "runner" | "placed" | "foreground" = "runner"): { promise: Promise<TreeSlotHandle>; abort(): void } {
	const controller = new AbortController();
	return { promise: acquireTreeSlot(descriptor, { runId, kind, signal: controller.signal, ...POLL }), abort: () => controller.abort() };
}

/** Runs `body` (source of an async function) in a fresh node process, with the given env, and returns its JSON stdout. */
function inChildProcess(env: NodeJS.ProcessEnv, body: string): unknown {
	const source = `const m = await import(${JSON.stringify(MODULE)});\n${body}`;
	const child = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", source], { encoding: "utf-8", env: { ...process.env, ...env }, timeout: 20_000 });
	assert.equal(child.status, 0, child.stderr);
	return JSON.parse(child.stdout.trim().split("\n").at(-1)!);
}

describe("tree concurrency limit", () => {
	it("is off unless a positive integer", () => {
		assert.equal(resolveTreeConcurrencyLimit(undefined), undefined);
		assert.equal(resolveTreeConcurrencyLimit(0), undefined);
		assert.equal(resolveTreeConcurrencyLimit(3), 3);
		assert.throws(() => resolveTreeConcurrencyLimit(1.5), /positive integer/);
		assert.throws(() => resolveTreeConcurrencyLimit(-1), /positive integer/);
	});

	it("opens a pool per root run; the latest opener's limit is the pool's", async () => {
		const first = await pool(2, "root-open");
		assert.equal(first.limit, 2);
		assert.ok(first.directory.startsWith(fs.realpathSync(TREE_CONCURRENCY_ROOT)));
		const reopened = await openTreeConcurrencyPool("root-open", 5);
		assert.equal(reopened.directory, first.directory);
		assert.equal(reopened.limit, 5);
		const validated = validateTreeConcurrencyDescriptor({ ...first, limit: 2 });
		assert.equal(validated.limit, 5, "a stale copy of the descriptor reads the pool's limit");
		assert.throws(() => validateTreeConcurrencyDescriptor({ ...first, rootRunId: "other" }), /does not match/);
		assert.throws(() => validateTreeConcurrencyDescriptor({ ...first, directory: "/tmp" }), /outside the managed root/);
	});

	it("settings: a project's explicit 0 is off and does not fall through; project beats user, user beats config", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zq-settings-"));
		assert.equal(resolveTreeConcurrencyLimitFor(dir, 3), 3, "no settings: config.json applies");
		// The isolated loader's HOME: the user settings live under it.
		const userDir = path.join(os.homedir(), ".pi", "agent");
		fs.mkdirSync(userDir, { recursive: true });
		fs.writeFileSync(path.join(userDir, "settings.json"), JSON.stringify({ subagents: { treeConcurrencyLimit: 7 } }));
		try {
			assert.equal(resolveTreeConcurrencyLimitFor(dir, 3), 7, "user settings beat config.json");
			fs.mkdirSync(path.join(dir, ".pi"));
			fs.writeFileSync(path.join(dir, ".pi", "settings.json"), JSON.stringify({ subagents: { treeConcurrencyLimit: 0 } }));
			assert.equal(resolveTreeConcurrencyLimitFor(dir, 3), undefined, "an explicit 0 in the project is off, whatever the user or config say");
			fs.writeFileSync(path.join(dir, ".pi", "settings.json"), JSON.stringify({ subagents: { treeConcurrencyLimit: 2 } }));
			assert.equal(resolveTreeConcurrencyLimitFor(dir, 3), 2, "project beats user");
			assert.equal(resolveTreeConcurrencyLimitFor(path.join(dir, "nested", "deeper"), 3), 2, "the nearest project root's settings apply");
			assert.equal(resolveTreeConcurrencyLimitFor(undefined, 3), 3);
		} finally {
			fs.rmSync(path.join(userDir, "settings.json"), { force: true });
		}
	});
});

describe("tree concurrency admission", () => {
	it("caps active runs, queues the rest in FIFO order, and hands freed slots over", async () => {
		const descriptor = await pool(2);
		const a = await acquireTreeSlot(descriptor, { runId: "a", kind: "runner" });
		const b = await acquireTreeSlot(descriptor, { runId: "b", kind: "placed" });
		const c = abortable(descriptor, "c");
		const d = abortable(descriptor, "d");
		try {
			await pending(c.promise);
			await pending(d.promise);
			let snapshot = await treeConcurrencySnapshot(descriptor);
			assert.deepEqual([snapshot.active, snapshot.yielded, snapshot.queued], [2, 0, 2]);
			assert.deepEqual(snapshot.tickets.map((t) => t.runId), ["c", "d"]);
			assert.equal(formatTreeConcurrency(snapshot), "Tree: 2/2 active · 2 waiting");

			a.release();
			const cHandle = await c.promise;
			assert.equal(cHandle.state(), "active");
			await pending(d.promise);
			snapshot = await treeConcurrencySnapshot(descriptor);
			assert.deepEqual([snapshot.active, snapshot.queued], [2, 1]);

			b.release();
			const dHandle = await d.promise;
			assert.equal(dHandle.state(), "active");
			assert.deepEqual((await treeConcurrencySnapshot(descriptor)).claims.map((c) => c.runId).sort(), ["c", "d"]);
			cHandle.release();
			dHandle.release();
			assert.equal((await treeConcurrencySnapshot(descriptor)).active, 0);
		} finally {
			c.abort();
			d.abort();
			await Promise.allSettled([c.promise, d.promise]);
		}
	});

	it("is idempotent per run while active, and re-queues a run whose own claim is yielded", async () => {
		const descriptor = await pool(1);
		const first = await acquireTreeSlot(descriptor, { runId: "same", kind: "runner" });
		const again = await acquireTreeSlot(descriptor, { runId: "same", kind: "runner" });
		assert.equal(again.state(), "active");
		let snapshot = await treeConcurrencySnapshot(descriptor);
		assert.deepEqual([snapshot.active, snapshot.queued], [1, 0]);
		first.release();
		assert.equal(again.state(), "none", "one claim, one release");

		const x = await acquireTreeSlot(descriptor, { runId: "x", kind: "runner" });
		const y = abortable(descriptor, "y");
		try {
			await pending(y.promise);
			x.yield();
			const yHandle = await y.promise;
			const back = abortable(descriptor, "x");
			await pending(back.promise, );
			yHandle.release();
			assert.equal((await back.promise).state(), "active", "a yielded claim waits its turn like any other");
		} finally {
			y.abort();
			await Promise.allSettled([y.promise]);
		}
	});

	it("a waiting acquire can be aborted and leaves no ticket behind", async () => {
		const descriptor = await pool(1);
		const held = await acquireTreeSlot(descriptor, { runId: "held", kind: "runner" });
		const waiting = abortable(descriptor, "waiting");
		try {
			await pending(waiting.promise);
			waiting.abort();
			await assert.rejects(waiting.promise, TreeSlotAbortedError);
			assert.equal((await treeConcurrencySnapshot(descriptor)).queued, 0);
		} finally {
			waiting.abort();
			await Promise.allSettled([waiting.promise]);
		}
		held.release();
	});

	it("a live lock owner makes waiters wait, never rejects, and the event loop keeps ticking", async () => {
		const descriptor = await pool(1);
		// Another process holds the admission lock for 1.5 s, as a slow (or stopped) live owner would.
		const holder = spawn(process.execPath, ["--input-type=module", "-e", `
			import * as fs from "node:fs";
			const lock = ${JSON.stringify(path.join(descriptor.directory, "admission.lock"))};
			fs.mkdirSync(lock, { mode: 0o700 });
			fs.writeFileSync(lock + "/owner.json", JSON.stringify({ pid: process.pid, token: "slow" }));
			setTimeout(() => process.exit(0), 1500);
		`], { stdio: "ignore" });
		await new Promise((resolve) => setTimeout(resolve, 200));
		const started = Date.now();
		let ticks = 0;
		const timer = setInterval(() => ticks++, 10);
		const admitted = await acquireTreeSlot(descriptor, { runId: "patient", kind: "runner", pollMs: 20 });
		clearInterval(timer);
		assert.equal(admitted.state(), "active");
		assert.ok(Date.now() - started >= 1000, `admitted after the owner left (${Date.now() - started} ms)`);
		assert.ok(ticks >= 50, `the loop stayed responsive while waiting (${ticks} ticks)`);
		holder.kill();
		admitted.release();
		assert.equal((await treeConcurrencySnapshot(descriptor)).queued, 0);
	});

	it("withTreeSlot reports a throwing start as an error result and releases the slot", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zq-withslot-"));
		fs.mkdirSync(path.join(dir, ".pi"));
		fs.writeFileSync(path.join(dir, ".pi", "settings.json"), JSON.stringify({ subagents: { treeConcurrencyLimit: 1 } }));
		const ctx = { pi: { events: { emit() {} } }, cwd: dir, currentSessionId: "withslot" };
		const result = await withTreeSlot("boom", { ctx }, "single", () => { throw new Error("boom"); });
		assert.equal(result.isError, true);
		assert.match(result.content[0]!.text, /boom/);
		const ok = await withTreeSlot("fine", { ctx }, "single", () => ({ content: [{ type: "text", text: "started" }], details: {} }));
		assert.equal(ok.isError, undefined);
		assert.match(ok.content[0]!.text, /Tree: 1\/1 active\nstarted/);
		const descriptor = validateTreeConcurrencyDescriptor({ version: 1, rootRunId: "withslot", directory: path.join(TREE_CONCURRENCY_ROOT, "withslot"), limit: 1 });
		assert.equal((await treeConcurrencySnapshot(descriptor)).active, 1, "a started run keeps its slot until it ends");
		treeSlotHandle(descriptor, "fine").release();
		const failed = await withTreeSlot("fails", { ctx }, "single", () => ({ content: [{ type: "text", text: "no" }], details: {}, isError: true }));
		assert.equal(failed.isError, true);
		assert.equal((await treeConcurrencySnapshot(descriptor)).active, 0, "an erroring start frees its slot");
	});
});

describe("tree concurrency yield", () => {
	it("a run blocked on its children frees its slot and resumes in FIFO order later", async () => {
		const descriptor = await pool(2);
		const parent = await acquireTreeSlot(descriptor, { runId: "parent", kind: "runner" });
		const other = await acquireTreeSlot(descriptor, { runId: "other", kind: "runner" });
		const leaf = abortable(descriptor, "leaf");
		try {
			await pending(leaf.promise);

			assert.equal(parent.yield(), true);
			const leafHandle = await leaf.promise;
			assert.equal(parent.state(), "yielded");
			let snapshot = await treeConcurrencySnapshot(descriptor);
			assert.deepEqual([snapshot.active, snapshot.yielded, snapshot.queued], [2, 1, 0]);
			assert.equal(formatTreeConcurrency(snapshot), "Tree: 2/2 active · 1 waiting on children");
			assert.equal(parent.yield(), false, "already yielded");

			const resumeController = new AbortController();
			const resumed = parent.resume({ signal: resumeController.signal, ...POLL });
			await pending(resumed);
			leafHandle.release();
			await resumed;
			assert.equal(parent.state(), "active");
			snapshot = await treeConcurrencySnapshot(descriptor);
			assert.deepEqual([snapshot.active, snapshot.yielded], [2, 0]);
			other.release();
			parent.release();
			assert.equal((await treeConcurrencySnapshot(descriptor)).active, 0);
		} finally {
			leaf.abort();
			await Promise.allSettled([leaf.promise]);
		}
	});

	it("limit 1 with a parent and its child does not deadlock: the parent yields while the child runs", async () => {
		const descriptor = await pool(1);
		const parent = await acquireTreeSlot(descriptor, { runId: "p", kind: "runner" });
		const child = abortable(descriptor, "c", "foreground");
		const backController = new AbortController();
		try {
			await pending(child.promise);
			parent.yield();
			const childHandle = await child.promise;
			const back = parent.resume({ signal: backController.signal, ...POLL });
			await pending(back);
			childHandle.release();
			await back;
			assert.equal(parent.state(), "active");
			parent.release();
		} finally {
			child.abort();
			backController.abort();
			await Promise.allSettled([child.promise]);
		}
	});

	it("a run blocking on children yields once and stays yielded until its next turn takes the slot back", async () => {
		const descriptor = await pool(1);
		const parent = await acquireTreeSlot(descriptor, { runId: "parent", kind: "runner" });
		const releaseA = yieldTreeSlotWhileBlocked(parent);
		const releaseB = yieldTreeSlotWhileBlocked(parent);
		assert.equal(parent.state(), "yielded", "one yield for two blocked calls");
		const child = await acquireTreeSlot(descriptor, { runId: "child", kind: "foreground", ...POLL });
		assert.equal(child.state(), "active", "the child got the limit's only slot");

		releaseA();
		assert.equal(parent.state(), "yielded", "still blocked on the second call");
		releaseB();
		assert.equal(parent.state(), "yielded", "released, but not resumed inside the call");

		const back = parent.resume({ ...POLL });
		await pending(back);
		child.release();
		await back;
		assert.equal(parent.state(), "active");
		parent.release();
	});
});

describe("tree concurrency liveness", () => {
	it("a claim whose holder died is reclaimed, and a waiting run takes the slot", async () => {
		const descriptor = await pool(1);
		const gone = await acquireTreeSlot(descriptor, { runId: "gone", kind: "runner" });
		gone.markStarted(deadPid());
		const next = abortable(descriptor, "next");
		try {
			assert.equal((await next.promise).state(), "active");
			assert.deepEqual((await treeConcurrencySnapshot(descriptor)).claims.map((c) => c.runId), ["next"]);
		} finally {
			next.abort();
			await Promise.allSettled([next.promise]);
		}
	});

	it("a reused pid does not inherit a claim: the start time must match", () => {
		const me = currentTreeProcessIdentity();
		if (!me.startedAt) return; // no ps: the check degrades to pid liveness
		assert.equal(treeProcessLiveness(me), "alive");
		assert.equal(treeProcessLiveness({ ...me, startedAt: "Thu Jan  1 00:00:00 1970" }), "dead");
	});

	it("the start time is locale-independent: a live process under another locale is still alive here", async () => {
		// A pane spawned by a GUI app (no LANG) and a runner under a Finnish terminal must agree on a live pid:
		// the foreign process records its own identity and stays alive while this process judges it.
		const outFile = path.join(os.tmpdir(), `zq-foreign-${process.pid}.json`);
		const foreign = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
			import * as fs from "node:fs";
			const m = await import(${JSON.stringify(MODULE)});
			const me = m.currentTreeProcessIdentity();
			fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify(me));
			setTimeout(() => {}, 8000);
		`], { stdio: "ignore", env: { ...process.env, LC_ALL: "fi_FI.UTF-8", LANG: "fi_FI.UTF-8" } });
		try {
			for (let i = 0; i < 100 && !fs.existsSync(outFile); i++) await new Promise((resolve) => setTimeout(resolve, 50));
			const identity = JSON.parse(fs.readFileSync(outFile, "utf-8")) as { pid: number; startedAt?: string };
			assert.equal(identity.pid, foreign.pid);
			assert.match(identity.startedAt ?? "", /^[A-Z][a-z]{2} [A-Z][a-z]{2} {1,2}\d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/, "recorded in the C-locale format under a Finnish LANG");
			assert.equal(treeProcessLiveness(identity as never), "alive", "alive when judged from this process' locale");
			assert.equal(treeProcessLiveness({ ...identity, startedAt: "Thu Jan  1 00:00:00 1970" } as never), "dead");
			const mine = currentTreeProcessIdentity();
			assert.equal(treeProcessLiveness(mine), "alive");
		} finally {
			foreign.kill();
			fs.rmSync(outFile, { force: true });
		}
	});

	it("a start time recorded in another pid namespace is never compared here: unknown, not dead", () => {
		const me = currentTreeProcessIdentity();
		if (!me.startedAt) return;
		assert.equal(treeProcessLiveness({ ...me, pidNamespaceScope: "container:other", startedAt: "Thu Jan  1 00:00:00 1970" }), "unknown");
	});

	it("a ps that cannot answer makes the start-time check unknown, not dead", () => {
		const verdict = inChildProcess({ PATH: "/nonexistent" }, `const me = { ...process.env, pid: process.pid }; const recorded = m.currentTreeProcessIdentity(); const liveness = m.treeProcessLiveness({ pid: process.pid, startedAt: "never recorded" }); console.log(JSON.stringify({ hasStartedAt: recorded.startedAt !== undefined, liveness }));`) as { hasStartedAt: boolean; liveness: string };
		assert.equal(verdict.hasStartedAt, false, "no ps: identities carry no start time");
		assert.equal(verdict.liveness, "unknown", "a start time that cannot be checked keeps the claim");
	});

	it("an unattached claim follows its launcher: dead launcher, reclaimed", async () => {
		const descriptor = await pool(1);
		const claimPath = path.join(descriptor.directory, "claims", `${encodeURIComponent("orphan")}.json`);
		fs.writeFileSync(claimPath, JSON.stringify({ version: 1, rootRunId: descriptor.rootRunId, runId: "orphan", kind: "runner", state: "active", launcher: { pid: deadPid() }, acquiredAt: Date.now(), updatedAt: Date.now(), generation: 1 }));
		const next = abortable(descriptor, "next");
		try {
			assert.equal((await next.promise).state(), "active");
		} finally {
			next.abort();
			await Promise.allSettled([next.promise]);
		}
	});

	it("tickets of dead waiters are swept", async () => {
		const descriptor = await pool(1);
		fs.writeFileSync(path.join(descriptor.directory, "tickets", "dead.json"), JSON.stringify({ version: 1, ticketId: "dead", sequence: 1, runId: "ghost", purpose: "start", enqueuedAt: Date.now(), waiter: { pid: deadPid() } }));
		assert.equal((await treeConcurrencySnapshot(descriptor)).queued, 0);
	});
});

describe("tree concurrency self attach", () => {
	it("the run's process takes over its claim, or waits for a slot when it has none", async () => {
		const descriptor = await pool(1);
		await acquireTreeSlot(descriptor, { runId: "launched", kind: "runner" });
		const own = await attachOwnTreeSlot(descriptor, "launched", "runner");
		assert.equal(own.state(), "active");
		assert.equal((await treeConcurrencySnapshot(descriptor)).claims[0]?.holderPid, process.pid);
		assert.equal(ownTreeSlot(), own);

		const lateController = new AbortController();
		const late = attachOwnTreeSlot(descriptor, "late", "runner", { signal: lateController.signal, ...POLL });
		try {
			await pending(late);
			own.release();
			const lateHandle = await late;
			assert.equal(lateHandle.state(), "active");
			assert.equal((await treeConcurrencySnapshot(descriptor)).claims[0]?.runId, "late");
			lateHandle.release();
		} finally {
			lateController.abort();
			await Promise.allSettled([late]);
			setOwnTreeSlot(undefined);
		}
	});

	it("attaching keeps a yielded claim yielded (a revived run takes its turn at its next turn_start)", async () => {
		const descriptor = await pool(1);
		const claim = await acquireTreeSlot(descriptor, { runId: "revived", kind: "runner" });
		claim.release();
		const fresh = await acquireTreeSlot(descriptor, { runId: "revived", kind: "runner" });
		fresh.yield();
		await fresh.attachSelf("placed");
		assert.equal(fresh.state(), "yielded");
		fresh.release();
	});

	it("attach without a claim acquires one, and a released handle is dead", async () => {
		const descriptor = await pool(1);
		const fresh = treeSlotHandle(descriptor, "never");
		await fresh.attachSelf();
		assert.equal(fresh.state(), "active");
		fresh.release();
		const handle = await acquireTreeSlot(descriptor, { runId: "x", kind: "runner" });
		handle.release();
		await assert.rejects(handle.attachSelf(), TreeSlotAbortedError);
		await assert.rejects(handle.resume(), TreeSlotAbortedError);
	});
});

describe("tree concurrency round-2 fixes", () => {
	it("a launch queued by the cap is aborted by the tool call's signal and launches nothing", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zq-abort-"));
		fs.mkdirSync(path.join(dir, ".pi"));
		fs.writeFileSync(path.join(dir, ".pi", "settings.json"), JSON.stringify({ subagents: { treeConcurrencyLimit: 1 } }));
		const ctx = { pi: { events: { emit() {} } }, cwd: dir, currentSessionId: "abort" };
		let launched = 0;
		const held = await withTreeSlot("held", { ctx }, "single", () => { launched++; return { content: [{ type: "text", text: "ok" }], details: {} }; });
		assert.equal(held.isError, undefined);
		const controller = new AbortController();
		const queued = withTreeSlot("queued", { ctx: { ...ctx, signal: controller.signal } }, "single", () => { launched++; return { content: [{ type: "text", text: "never" }], details: {} }; });
		await pending(queued);
		controller.abort();
		const result = await queued;
		assert.equal(result.isError, true);
		assert.match(result.content[0]!.text, /aborted while waiting for a slot; nothing was launched/);
		assert.equal(launched, 1, "the aborted launch never started");
		const descriptor = validateTreeConcurrencyDescriptor({ version: 1, rootRunId: "abort", directory: path.join(TREE_CONCURRENCY_ROOT, "abort"), limit: 1 });
		assert.equal((await treeConcurrencySnapshot(descriptor)).queued, 0, "no ticket left behind");
		treeSlotHandle(descriptor, "held").release();
	});

	it("an invalid limit is reported by the launch, not thrown synchronously", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zq-invalid-"));
		fs.mkdirSync(path.join(dir, ".pi"));
		fs.writeFileSync(path.join(dir, ".pi", "settings.json"), JSON.stringify({ subagents: { treeConcurrencyLimit: "3" } }));
		const result = await withTreeSlot("x", { ctx: { pi: { events: { emit() {} } }, cwd: dir, currentSessionId: "invalid" } }, "single", () => ({ content: [{ type: "text", text: "never" }], details: {} }));
		assert.equal(result.isError, true);
		assert.match(result.content[0]!.text, /positive integer/);
	});

	it("a live claim whose liveness is unknown is kept until it has been unknown for a day", async () => {
		const descriptor = await pool(1);
		const claim = await acquireTreeSlot(descriptor, { runId: "old", kind: "runner" });
		claim.markStarted(process.pid);
		const file = path.join(descriptor.directory, "claims", `${encodeURIComponent("old")}.json`);
		// Acquired a day ago, alive holder: kept (liveness is alive, so the age rule does not apply at all).
		fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf-8")), acquiredAt: Date.now() - 25 * 60 * 60_000 }));
		assert.equal((await treeConcurrencySnapshot(descriptor)).active, 1);
		// A holder in another namespace, never checkable: unknown, kept, and the first observation is stamped on the claim.
		const { unknownSince: _dropped, ...withoutStamp } = JSON.parse(fs.readFileSync(file, "utf-8")) as { unknownSince?: number };
		fs.writeFileSync(file, JSON.stringify({ ...withoutStamp, holder: { pid: process.pid, pidNamespaceScope: "container:other", startedAt: "x" } }));
		assert.equal((await treeConcurrencySnapshot(descriptor)).active, 1, "kept while unknown");
		const stamped = JSON.parse(fs.readFileSync(file, "utf-8")) as { unknownSince?: number };
		assert.equal(typeof stamped.unknownSince, "number", "the day window starts at the first unknown observation, not at acquisition");
		// Unknown since a day ago: reclaimed.
		fs.writeFileSync(file, JSON.stringify({ ...stamped, unknownSince: Date.now() - 25 * 60 * 60_000 }));
		assert.equal((await treeConcurrencySnapshot(descriptor)).active, 0);
		claim.release();
	});

	it("a ticket whose waiter died in another pid namespace holds the FIFO head for at most a day", async () => {
		const descriptor = await pool(1);
		const tickets = path.join(descriptor.directory, "tickets");
		const ghost = (enqueuedAt: number) => fs.writeFileSync(path.join(tickets, "ghost.json"), JSON.stringify({ version: 1, ticketId: "ghost", sequence: 1, runId: "ghost", purpose: "start", enqueuedAt, waiter: { pid: deadPid(), pidNamespaceScope: "container:other", startedAt: "x" } }));
		ghost(Date.now() - 60_000);
		assert.equal((await treeConcurrencySnapshot(descriptor)).queued, 1, "an unknowable waiter an hour old is given the benefit of the doubt");
		ghost(Date.now() - 25 * 60 * 60_000);
		assert.equal((await treeConcurrencySnapshot(descriptor)).queued, 0, "a day old, it is swept");
	});

	it("a lock left by a dead owner of unknown liveness (another pid namespace) goes stale after a minute", async () => {
		const descriptor = await pool(1);
		const lockPath = path.join(descriptor.directory, "admission.lock");
		const takeStaleLock = (ageMs: number) => {
			if (!fs.existsSync(lockPath)) fs.mkdirSync(lockPath, { mode: 0o700 });
			// Dead in its own namespace, a pid number that may or may not exist here: liveness is unknown, not dead.
			fs.writeFileSync(path.join(lockPath, "owner.json"), JSON.stringify({ pid: deadPid(), pidNamespaceScope: "container:other", token: "far" }));
			const at = new Date(Date.now() - ageMs);
			fs.utimesSync(lockPath, at, at);
		};
		takeStaleLock(5_000);
		const impatient = abortable(descriptor, "too-soon");
		try {
			await pending(impatient.promise, );
			assert.equal((await treeConcurrencySnapshot(descriptor, { maxWaitMs: 200 })).queued, undefined, "the snapshot itself respects its wait bound");
		} catch (error) {
			assert.match(String(error), /aborted/i, "a bounded snapshot gives up on a lock that is not yet stale");
		} finally {
			impatient.abort();
			await Promise.allSettled([impatient.promise]);
		}
		takeStaleLock(70_000);
		const admitted = await acquireTreeSlot(descriptor, { runId: "after-stale", kind: "runner", pollMs: 20 });
		assert.equal(admitted.state(), "active");
		admitted.release();
	});

	it("attach acquires a fresh claim when the launcher's was reclaimed meanwhile", async () => {
		const descriptor = await pool(1);
		const handle = await acquireTreeSlot(descriptor, { runId: "vanishing", kind: "runner" });
		handle.release();
		const own = await attachOwnTreeSlot(descriptor, "vanishing", "runner");
		assert.equal(own.state(), "active");
		assert.equal((await treeConcurrencySnapshot(descriptor)).claims[0]?.holderPid, process.pid);
		own.release();
		setOwnTreeSlot(undefined);
	});

	it("a waiter whose ticket was removed by another handle re-enqueues instead of waiting forever", async () => {
		const descriptor = await pool(1);
		const holder = await acquireTreeSlot(descriptor, { runId: "holder", kind: "runner" });
		const waiter = treeSlotHandle(descriptor, "waiter");
		const waiting = waiter.resume({ ...POLL });
		await pending(waiting);
		assert.equal((await treeConcurrencySnapshot(descriptor)).queued, 1);
		// Another handle of the same run removes its tickets (a release that lost the race with this resume).
		for (const file of fs.readdirSync(path.join(descriptor.directory, "tickets"))) fs.rmSync(path.join(descriptor.directory, "tickets", file));
		holder.release();
		await waiting;
		assert.equal(waiter.state(), "active");
		waiter.release();
	});
});
