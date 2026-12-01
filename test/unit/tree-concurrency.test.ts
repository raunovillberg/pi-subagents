import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
	acquireTreeSlot,
	attachOwnTreeSlot,
	currentTreeProcessIdentity,
	formatTreeConcurrency,
	openTreeConcurrencyPool,
	ownTreeSlot,
	setOwnTreeSlot,
	resolveTreeConcurrencyLimit,
	TreeSlotAbortedError,
	treeConcurrencySnapshot,
	treeProcessLiveness,
	validateTreeConcurrencyDescriptor,
	yieldTreeSlotWhileBlocked,
	type TreeConcurrencyDescriptor,
	type TreeSlotHandle,
} from "../../src/runs/background/tree-concurrency.ts";
import { TREE_CONCURRENCY_ROOT } from "../../src/runs/background/tree-concurrency.ts";

const POLL = { pollMs: 10 };

/** A pid that has already exited. */
function deadPid(): number {
	const child = spawnSync(process.execPath, ["-e", ""], { stdio: "ignore" });
	assert.equal(child.status, 0);
	return child.pid!;
}

function pool(limit: number, root = `root-${Math.random().toString(16).slice(2)}`): TreeConcurrencyDescriptor {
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

describe("tree concurrency limit", () => {
	it("is off unless a positive integer", () => {
		assert.equal(resolveTreeConcurrencyLimit(undefined), undefined);
		assert.equal(resolveTreeConcurrencyLimit(0), undefined);
		assert.equal(resolveTreeConcurrencyLimit(3), 3);
		assert.throws(() => resolveTreeConcurrencyLimit(1.5), /positive integer/);
		assert.throws(() => resolveTreeConcurrencyLimit(-1), /positive integer/);
	});

	it("opens a pool per root run; the latest opener's limit is the pool's", () => {
		const first = pool(2, "root-open");
		assert.equal(first.limit, 2);
		assert.ok(first.directory.startsWith(fs.realpathSync(TREE_CONCURRENCY_ROOT)));
		const reopened = openTreeConcurrencyPool("root-open", 5);
		assert.equal(reopened.directory, first.directory);
		assert.equal(reopened.limit, 5);
		const validated = validateTreeConcurrencyDescriptor({ ...first, limit: 2 });
		assert.equal(validated.limit, 5, "a stale copy of the descriptor reads the pool's limit");
		assert.throws(() => validateTreeConcurrencyDescriptor({ ...first, rootRunId: "other" }), /does not match/);
		assert.throws(() => validateTreeConcurrencyDescriptor({ ...first, directory: "/tmp" }), /outside the managed root/);
	});
});

describe("tree concurrency admission", () => {
	it("caps active runs, queues the rest in FIFO order, and hands freed slots over", async () => {
		const descriptor = pool(2);
		const a = await acquireTreeSlot(descriptor, { runId: "a", kind: "runner" });
		const b = await acquireTreeSlot(descriptor, { runId: "b", kind: "placed" });
		const c = abortable(descriptor, "c");
		const d = abortable(descriptor, "d");
		try {
		await pending(c.promise);
		await pending(d.promise);
		let snapshot = treeConcurrencySnapshot(descriptor);
		assert.deepEqual([snapshot.active, snapshot.yielded, snapshot.queued], [2, 0, 2]);
		assert.deepEqual(snapshot.tickets.map((t) => t.runId), ["c", "d"]);
		assert.equal(formatTreeConcurrency(snapshot), "Tree: 2/2 active · 2 waiting");

		a.release();
		const cHandle = await c.promise;
		assert.equal(cHandle.state(), "active");
		await pending(d.promise);
		snapshot = treeConcurrencySnapshot(descriptor);
		assert.deepEqual([snapshot.active, snapshot.queued], [2, 1]);

		b.release();
		const dHandle = await d.promise;
		assert.equal(dHandle.state(), "active");
		assert.deepEqual(treeConcurrencySnapshot(descriptor).claims.map((c) => c.runId).sort(), ["c", "d"]);
		cHandle.release();
		dHandle.release();
		assert.equal(treeConcurrencySnapshot(descriptor).active, 0);
		} finally {
			c.abort();
			d.abort();
			await Promise.allSettled([c.promise, d.promise]);
		}
	});

	it("is idempotent per run: a second acquire of a held run adds nothing", async () => {
		const descriptor = pool(1);
		const first = await acquireTreeSlot(descriptor, { runId: "same", kind: "runner" });
		const again = await acquireTreeSlot(descriptor, { runId: "same", kind: "runner" });
		assert.equal(again.state(), "active");
		const snapshot = treeConcurrencySnapshot(descriptor);
		assert.deepEqual([snapshot.active, snapshot.queued], [1, 0]);
		first.release();
		assert.equal(again.state(), "none", "one claim, one release");
	});

	it("a waiting acquire can be aborted and leaves no ticket behind", async () => {
		const descriptor = pool(1);
		const held = await acquireTreeSlot(descriptor, { runId: "held", kind: "runner" });
		const waiting = abortable(descriptor, "waiting");
		try {
			await pending(waiting.promise);
			waiting.abort();
			await assert.rejects(waiting.promise, TreeSlotAbortedError);
		} finally {
			waiting.abort();
			await Promise.allSettled([waiting.promise]);
		}
		assert.equal(treeConcurrencySnapshot(descriptor).queued, 0);
		held.release();
	});
});

describe("tree concurrency yield", () => {
	it("a run blocked on its children frees its slot and resumes in FIFO order later", async () => {
		const descriptor = pool(2);
		const parent = await acquireTreeSlot(descriptor, { runId: "parent", kind: "runner" });
		const other = await acquireTreeSlot(descriptor, { runId: "other", kind: "runner" });
		const leaf = abortable(descriptor, "leaf");
		try {
		await pending(leaf.promise);

		assert.equal(parent.yield(), true);
		const leafHandle = await leaf.promise;
		assert.equal(parent.state(), "yielded");
		let snapshot = treeConcurrencySnapshot(descriptor);
		assert.deepEqual([snapshot.active, snapshot.yielded, snapshot.queued], [2, 1, 0]);
		assert.equal(formatTreeConcurrency(snapshot), "Tree: 2/2 active · 1 waiting on children");
		assert.equal(parent.yield(), false, "already yielded");

		const resumeController = new AbortController();
		const resumed = parent.resume({ signal: resumeController.signal, ...POLL });
		await pending(resumed);
		leafHandle.release();
		await resumed;
		assert.equal(parent.state(), "active");
		snapshot = treeConcurrencySnapshot(descriptor);
		assert.deepEqual([snapshot.active, snapshot.yielded], [2, 0]);
		other.release();
		parent.release();
		assert.equal(treeConcurrencySnapshot(descriptor).active, 0);
		} finally {
			leaf.abort();
			await Promise.allSettled([leaf.promise]);
		}
	});

	it("limit 1 with a parent and its child does not deadlock: the parent yields while the child runs", async () => {
		const descriptor = pool(1);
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
});

describe("tree concurrency blocked parent", () => {
	it("a run blocking on children yields once, stays yielded until its next turn takes the slot back", async () => {
		const descriptor = pool(1);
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
		const descriptor = pool(1);
		const gone = await acquireTreeSlot(descriptor, { runId: "gone", kind: "runner" });
		gone.markStarted(deadPid());
		const next = abortable(descriptor, "next");
		try {
			assert.equal((await next.promise).state(), "active");
			assert.deepEqual(treeConcurrencySnapshot(descriptor).claims.map((c) => c.runId), ["next"]);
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

	it("an unattached claim follows its launcher: dead launcher, reclaimed", async () => {
		const descriptor = pool(1);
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

	it("tickets of dead waiters are swept", () => {
		const descriptor = pool(1);
		fs.writeFileSync(path.join(descriptor.directory, "tickets", "dead.json"), JSON.stringify({ version: 1, ticketId: "dead", sequence: 1, runId: "ghost", purpose: "start", enqueuedAt: Date.now(), waiter: { pid: deadPid() } }));
		assert.equal(treeConcurrencySnapshot(descriptor).queued, 0);
	});
});

describe("tree concurrency self attach", () => {
	it("the run's process takes over its claim, or waits for a slot when it has none", async () => {
		const descriptor = pool(1);
		const launched = await acquireTreeSlot(descriptor, { runId: "launched", kind: "runner" });
		const own = await attachOwnTreeSlot(descriptor, "launched", "runner");
		assert.equal(own.state(), "active");
		assert.equal(treeConcurrencySnapshot(descriptor).claims[0]?.holderPid, process.pid);
		assert.equal(ownTreeSlot(), own);

		const lateController = new AbortController();
		const late = attachOwnTreeSlot(descriptor, "late", "runner", { signal: lateController.signal, ...POLL });
		try {
			await pending(late);
			own.release();
			const lateHandle = await late;
			assert.equal(lateHandle.state(), "active");
			assert.equal(treeConcurrencySnapshot(descriptor).claims[0]?.runId, "late");
			lateHandle.release();
		} finally {
			lateController.abort();
			await Promise.allSettled([late]);
			setOwnTreeSlot(undefined);
		}
	});

	it("attach without a claim is refused", async () => {
		const descriptor = pool(1);
		const handle: TreeSlotHandle = await acquireTreeSlot(descriptor, { runId: "x", kind: "runner" });
		handle.release();
		assert.throws(() => handle.attachSelf(), /holds no claim/);
	});
});
