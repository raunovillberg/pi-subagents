/**
 * Tree-wide concurrency: one hard cap on the delegation tree's runs that are actively
 * spending quota — children, grandchildren, headless runners and placed panes alike, across
 * every Pi process on the machine — with blocking FIFO admission and a yield while blocked.
 *
 * A pool belongs to a root run (the orchestrator's session): `TEMP_ROOT_DIR/tree-concurrency/
 * <root>/` holds a pool file (the limit), one claim per run that holds a slot and one ticket per
 * waiting run. Admission runs under a mkdir lock (see run-fanout-budget.ts): dead claims and
 * tickets are reclaimed first, then the oldest ticket takes a slot while any is free. Liveness
 * is a recorded pid (pid + namespace + boot id, see stale-run-reconciler.ts) plus the process
 * start time from `ps -o lstart=` when the platform has it, so a killed runner or a closed pane
 * never leaks a slot and a reused pid never inherits one.
 *
 * A run that is blocked on its own children yields its slot (state "yielded": held, not counted)
 * and resumes — waiting its FIFO turn — when it is about to run again. Leaf runs always finish,
 * so a slot always frees: no deadlock for any limit >= 1. Claim identity is the run id, so a
 * parent's acquire and the child's own attach meet on the same claim.
 */

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { DEFAULT_FILE_SYSTEM_RETRY_DELAYS_MS, waitForFileSystemRetry } from "../../shared/file-system-retry.ts";
import { getAgentDir, getProjectConfigDir } from "../../shared/utils.ts";
import { TEMP_ROOT_DIR } from "../../shared/types.ts";
import { currentRecordedPid } from "./boot-id.ts";
import { checkRecordedPidLiveness, type PidLiveness, type RecordedPid } from "./stale-run-reconciler.ts";

export const TREE_CONCURRENCY_ROOT = path.join(TEMP_ROOT_DIR, "tree-concurrency");
export const DEFAULT_TREE_SLOT_POLL_MS = 200;

export interface TreeConcurrencyDescriptor {
	version: 1;
	rootRunId: string;
	directory: string;
	limit: number;
}

export type TreeSlotKind = "runner" | "placed" | "foreground";

/** A recorded pid with the process start time, when `ps` reports one. */
export interface TreeProcessIdentity extends RecordedPid {
	startedAt?: string;
}

export interface TreeSlotClaim {
	version: 1;
	rootRunId: string;
	runId: string;
	kind: TreeSlotKind;
	state: "active" | "yielded";
	/** The process that acquired the slot on the run's behalf. */
	launcher: RecordedPid;
	/** The run's own process once known; its liveness is the claim's. */
	holder?: TreeProcessIdentity;
	acquiredAt: number;
	updatedAt: number;
	generation: number;
	/** How long the last admission waited in the queue, when it did. */
	queuedMs?: number;
}

interface Ticket {
	version: 1;
	ticketId: string;
	sequence: number;
	runId: string;
	purpose: "start" | "resume";
	enqueuedAt: number;
	waiter: RecordedPid;
}

interface PoolFile {
	version: 1;
	rootRunId: string;
	limit: number;
	createdAt: number;
}

export interface TreeConcurrencySnapshot {
	rootRunId: string;
	limit: number;
	active: number;
	yielded: number;
	queued: number;
	claims: Array<{ runId: string; kind: TreeSlotKind; state: "active" | "yielded"; holderPid?: number; launcherPid: number; ageMs: number }>;
	tickets: Array<{ runId: string; purpose: "start" | "resume"; enqueuedAt: number; waiterPid: number }>;
}

export interface TreeSlotHandle {
	readonly descriptor: TreeConcurrencyDescriptor;
	readonly runId: string;
	/** Records the run's process as the holder, so the claim outlives the launcher and dies with the run. */
	markStarted(pid: number): void;
	/** From inside the run's process: become the holder (claiming first if the run has no claim). */
	attachSelf(kind?: TreeSlotKind): void;
	release(): boolean;
	/** Active -> yielded: the run waits on its children and stops counting against the limit. */
	yield(): boolean;
	/** The last admission's queue wait, when the run did wait for a slot. */
	queuedMs(): number | undefined;
	/** Yielded -> active, waiting for a free slot in FIFO order; a run without a claim acquires one. */
	resume(options?: { kind?: TreeSlotKind; signal?: AbortSignal; pollMs?: number }): Promise<void>;
	state(): "active" | "yielded" | "none";
}

export class TreeSlotAbortedError extends Error {
	constructor() {
		super("Tree concurrency admission aborted.");
		this.name = "TreeSlotAbortedError";
	}
}

export function resolveTreeConcurrencyLimit(value: unknown): number | undefined {
	if (value === undefined || value === null || value === 0) return undefined;
	if (typeof value !== "number" || !Number.isInteger(value) || value < 1) throw new Error("treeConcurrencyLimit must be a positive integer, 0 to disable");
	return value;
}

/**
 * `subagents.treeConcurrencyLimit` from Pi's settings: a project's `.pi/settings.json` beats the user's
 * `~/.pi/agent/settings.json`. (`config.json` is consulted by the callers after this.) An invalid value is an error.
 */
export function readSettingsTreeConcurrencyLimit(cwd: string | undefined): number | undefined {
	if (typeof cwd !== "string" || !cwd) return undefined;
	const userDir = getAgentDir();
	const projectRoot = findProjectRootForSettings(cwd, (dir) => fs.existsSync(path.join(getProjectConfigDir(dir), "settings.json")));
	const paths = [...new Set([path.join(getProjectConfigDir(projectRoot), "settings.json"), path.join(userDir, "settings.json")])];
	for (const file of paths) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
		} catch {
			continue;
		}
		const subagents = isRecord(parsed) ? parsed.subagents : undefined;
		if (!isRecord(subagents) || subagents.treeConcurrencyLimit === undefined) continue;
		return resolveTreeConcurrencyLimit(subagents.treeConcurrencyLimit);
	}
	return undefined;
}

function findProjectRootForSettings(cwd: string, has: (dir: string) => boolean): string {
	let current = path.resolve(cwd);
	for (;;) {
		if (has(current)) return current;
		const parent = path.dirname(current);
		if (parent === current) return path.resolve(cwd);
		current = parent;
	}
}

function safeRootRunId(rootRunId: string): string {
	return rootRunId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) || randomUUID();
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function parseRecordedPid(value: unknown): RecordedPid | undefined {
	if (!isRecord(value) || !Number.isSafeInteger(value.pid) || (value.pid as number) <= 0) return undefined;
	const recorded: RecordedPid = { pid: value.pid as number };
	if (typeof value.pidNamespaceScope === "string" && value.pidNamespaceScope) recorded.pidNamespaceScope = value.pidNamespaceScope;
	if (typeof value.bootId === "string" && value.bootId) recorded.bootId = value.bootId;
	return recorded;
}

function parseProcessIdentity(value: unknown): TreeProcessIdentity | undefined {
	if (!isRecord(value)) return undefined;
	const recorded = parseRecordedPid(value);
	if (!recorded) return undefined;
	return typeof value.startedAt === "string" && value.startedAt ? { ...recorded, startedAt: value.startedAt } : recorded;
}

function readJson(file: string): unknown {
	try {
		return JSON.parse(fs.readFileSync(file, "utf-8"));
	} catch {
		return undefined;
	}
}

function writeJson(file: string, value: unknown): void {
	fs.writeFileSync(file, `${JSON.stringify(value)}\n`, { mode: 0o600 });
}

function removeQuietly(target: string): void {
	try {
		fs.rmSync(target, { force: true, recursive: true });
	} catch {
		// already gone
	}
}

// ---------------------------------------------------------------------------------------
// Admission lock
// ---------------------------------------------------------------------------------------

const ADMISSION_LOCK_STALE_MS = 60_000;

function admissionLockOwner(lockPath: string): RecordedPid | undefined {
	const parsed = readJson(path.join(lockPath, "owner.json"));
	return parseRecordedPid(parsed);
}

function admissionLockIsStale(lockPath: string): boolean {
	const owner = admissionLockOwner(lockPath);
	if (owner) {
		const liveness = checkRecordedPidLiveness(owner);
		if (liveness === "alive") return false;
		if (liveness === "dead") return true;
	}
	try {
		return Date.now() - fs.statSync(lockPath).mtimeMs > ADMISSION_LOCK_STALE_MS;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

function withAdmissionLock<T>(directory: string, operation: () => T): T {
	const lockPath = path.join(directory, "admission.lock");
	const token = randomUUID();
	for (let attempt = 0; ; attempt++) {
		try {
			fs.mkdirSync(lockPath, { mode: 0o700 });
			try {
				writeJson(path.join(lockPath, "owner.json"), { ...currentRecordedPid(), token });
			} catch (error) {
				removeQuietly(lockPath);
				throw error;
			}
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			if (admissionLockIsStale(lockPath)) {
				const stalePath = path.join(directory, `admission.stale-${randomUUID()}`);
				try {
					fs.renameSync(lockPath, stalePath);
					removeQuietly(stalePath);
					continue;
				} catch (reclaimError) {
					if ((reclaimError as NodeJS.ErrnoException).code !== "ENOENT") throw reclaimError;
				}
			}
			const delay = DEFAULT_FILE_SYSTEM_RETRY_DELAYS_MS[attempt];
			if (delay === undefined) throw new Error(`Timed out acquiring tree concurrency admission lock at '${directory}'.`);
			waitForFileSystemRetry(delay);
		}
	}
	try {
		return operation();
	} finally {
		const owner = readJson(path.join(lockPath, "owner.json"));
		if (isRecord(owner) && owner.token === token) removeQuietly(lockPath);
	}
}

// ---------------------------------------------------------------------------------------
// Pool
// ---------------------------------------------------------------------------------------

function poolPath(directory: string): string {
	return path.join(directory, "pool.json");
}

function readPoolFile(directory: string): PoolFile {
	const parsed = readJson(poolPath(directory));
	if (!isRecord(parsed) || parsed.version !== 1 || typeof parsed.rootRunId !== "string" || !Number.isInteger(parsed.limit) || (parsed.limit as number) <= 0) {
		throw new Error(`Tree concurrency pool file is unreadable at '${poolPath(directory)}'.`);
	}
	return parsed as unknown as PoolFile;
}

function ensurePoolDirectories(directory: string): void {
	fs.mkdirSync(path.join(directory, "claims"), { recursive: true, mode: 0o700 });
	fs.mkdirSync(path.join(directory, "tickets"), { recursive: true, mode: 0o700 });
}

function validateDirectory(directory: string): string {
	const realDirectory = fs.realpathSync(path.resolve(directory));
	const realRoot = fs.realpathSync(path.resolve(TREE_CONCURRENCY_ROOT));
	if (realDirectory !== realRoot && !realDirectory.startsWith(`${realRoot}${path.sep}`)) {
		throw new Error("Tree concurrency directory resolves outside the managed root.");
	}
	return realDirectory;
}

/** Opens (creating if needed) the pool of a root run; the latest opener's limit is the pool's. */
export function openTreeConcurrencyPool(rootRunId: string, limit: number): TreeConcurrencyDescriptor {
	if (!Number.isInteger(limit) || limit <= 0) throw new Error("Tree concurrency limit must be a positive integer.");
	fs.mkdirSync(TREE_CONCURRENCY_ROOT, { recursive: true, mode: 0o700 });
	const directory = path.join(TREE_CONCURRENCY_ROOT, safeRootRunId(rootRunId));
	ensurePoolDirectories(directory);
	return withAdmissionLock(directory, () => {
		const existing = readJson(poolPath(directory));
		const createdAt = isRecord(existing) && typeof existing.createdAt === "number" ? existing.createdAt : Date.now();
		if (!isRecord(existing) || existing.rootRunId !== rootRunId || existing.limit !== limit) {
			writeJson(poolPath(directory), { version: 1, rootRunId, limit, createdAt } satisfies PoolFile);
		}
		return { version: 1, rootRunId, directory: validateDirectory(directory), limit };
	});
}

/** A descriptor as it travels into children; the pool's limit wins over the copy's. */
export function validateTreeConcurrencyDescriptor(value: unknown): TreeConcurrencyDescriptor {
	if (!isRecord(value) || value.version !== 1 || typeof value.rootRunId !== "string" || !value.rootRunId || typeof value.directory !== "string" || !value.directory) {
		throw new Error("Tree concurrency descriptor is missing or invalid.");
	}
	const directory = validateDirectory(value.directory);
	const pool = readPoolFile(directory);
	if (pool.rootRunId !== value.rootRunId) throw new Error("Tree concurrency descriptor does not match its pool.");
	return { version: 1, rootRunId: value.rootRunId, directory, limit: pool.limit };
}

// ---------------------------------------------------------------------------------------
// Claims and tickets
// ---------------------------------------------------------------------------------------

function claimPath(directory: string, runId: string): string {
	return path.join(directory, "claims", `${encodeURIComponent(runId)}.json`);
}

function ticketsDir(directory: string): string {
	return path.join(directory, "tickets");
}

function listTickets(directory: string): Ticket[] {
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(ticketsDir(directory), { withFileTypes: true });
	} catch {
		return [];
	}
	const tickets: Ticket[] = [];
	for (const entry of entries) {
		if (!entry.isFile()) continue;
		const parsed = readJson(path.join(ticketsDir(directory), entry.name));
		if (isRecord(parsed) && parsed.version === 1 && typeof parsed.ticketId === "string" && typeof parsed.runId === "string"
			&& (parsed.purpose === "start" || parsed.purpose === "resume") && Number.isFinite(parsed.sequence) && Number.isFinite(parsed.enqueuedAt)) {
			tickets.push(parsed as unknown as Ticket);
		}
	}
	return tickets.sort((a, b) => a.sequence - b.sequence || a.ticketId.localeCompare(b.ticketId));
}

function listClaims(directory: string): TreeSlotClaim[] {
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(path.join(directory, "claims"), { withFileTypes: true });
	} catch {
		return [];
	}
	const claims: TreeSlotClaim[] = [];
	for (const entry of entries) {
		if (!entry.isFile()) continue;
		const parsed = readJson(path.join(directory, "claims", entry.name));
		if (isRecord(parsed) && parsed.version === 1 && typeof parsed.runId === "string" && (parsed.state === "active" || parsed.state === "yielded") && parseRecordedPid(parsed.launcher) && (parsed.queuedMs === undefined || Number.isFinite(parsed.queuedMs))) {
			claims.push(parsed as unknown as TreeSlotClaim);
		}
	}
	return claims;
}

export function readTreeSlotClaim(directory: string, runId: string): TreeSlotClaim | undefined {
	const parsed = readJson(claimPath(directory, runId));
	return isRecord(parsed) && parsed.version === 1 && parsed.runId === runId && parseRecordedPid(parsed.launcher) ? (parsed as unknown as TreeSlotClaim) : undefined;
}

function processStartKey(pid: number): string | undefined {
	if (process.platform === "win32") return undefined;
	try {
		const raw = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], timeout: 1_000 }).trim();
		return raw ? raw : undefined;
	} catch {
		return undefined;
	}
}

/** The current process as a holder identity. */
export function currentTreeProcessIdentity(): TreeProcessIdentity {
	const startedAt = processStartKey(process.pid);
	return { ...currentRecordedPid(), ...(startedAt ? { startedAt } : {}) };
}

/** Dead, or alive with the same start time; "unknown" keeps the claim (conservative). */
export function treeProcessLiveness(identity: TreeProcessIdentity): PidLiveness {
	const liveness = checkRecordedPidLiveness(identity);
	if (liveness !== "alive" || !identity.startedAt) return liveness;
	return processStartKey(identity.pid) === identity.startedAt ? "alive" : "dead";
}

function claimLiveness(claim: TreeSlotClaim): PidLiveness {
	if (claim.holder) return treeProcessLiveness(claim.holder);
	// Not yet attached: the launcher keeps the claim only while it lives; a child that did start attaches itself.
	return checkRecordedPidLiveness(claim.launcher);
}

/** Under the lock: drops dead claims and tickets. Returns the run ids whose claims died. */
function reclaim(directory: string): void {
	for (const claim of listClaims(directory)) {
		if (claimLiveness(claim) === "dead") {
			removeQuietly(claimPath(directory, claim.runId));
		}
	}
	for (const ticket of listTickets(directory)) {
		if (checkRecordedPidLiveness(ticket.waiter) === "dead") {
			removeQuietly(path.join(ticketsDir(directory), `${ticket.ticketId}.json`));
		}
	}
}

function nextSequence(directory: string): number {
	const file = path.join(directory, "sequence.json");
	const parsed = readJson(file);
	const next = (isRecord(parsed) && typeof parsed.sequence === "number" && Number.isFinite(parsed.sequence) ? parsed.sequence : 0) + 1;
	writeJson(file, { sequence: next });
	return next;
}

function enqueueTicket(directory: string, input: { runId: string; purpose: Ticket["purpose"] }): Ticket {
	const ticket: Ticket = { version: 1, ticketId: randomUUID(), sequence: nextSequence(directory), runId: input.runId, purpose: input.purpose, enqueuedAt: Date.now(), waiter: currentRecordedPid() };
	writeJson(path.join(ticketsDir(directory), `${ticket.ticketId}.json`), ticket);
	return ticket;
}

function removeTicket(directory: string, ticketId: string): void {
	removeQuietly(path.join(ticketsDir(directory), `${ticketId}.json`));
}

function removeTicketsOfRun(directory: string, runId: string): void {
	for (const ticket of listTickets(directory)) if (ticket.runId === runId) removeTicket(directory, ticket.ticketId);
}

function activeCount(directory: string): number {
	return listClaims(directory).filter((claim) => claim.state === "active").length;
}

// ---------------------------------------------------------------------------------------
// Handle
// ---------------------------------------------------------------------------------------

function writeClaim(directory: string, claim: TreeSlotClaim): void {
	writeJson(claimPath(directory, claim.runId), claim);
}

/** A handle on a run's claim: yields and resumes it from inside the run's own process. */
export function treeSlotHandle(descriptor: TreeConcurrencyDescriptor, runId: string): TreeSlotHandle {
	return createHandle(descriptor, runId);
}

function createHandle(descriptor: TreeConcurrencyDescriptor, runId: string): TreeSlotHandle {
	const directory = descriptor.directory;
	const self = () => readTreeSlotClaim(directory, runId);
	return {
		descriptor,
		runId,
		markStarted(pid: number) {
			withAdmissionLock(directory, () => {
				const claim = self();
				if (!claim || claim.holder) return;
				const startedAt = processStartKey(pid);
				writeClaim(directory, { ...claim, holder: { pid, ...identityScope(), ...(startedAt ? { startedAt } : {}) }, updatedAt: Date.now() });
			});
		},
		attachSelf(kind: TreeSlotKind = "runner") {
			withAdmissionLock(directory, () => {
				const claim = self();
				if (!claim) throw new Error(`Tree concurrency: run '${runId}' holds no claim to attach to; call attachOwnTreeSlot.`);
				writeClaim(directory, { ...claim, kind, holder: currentTreeProcessIdentity(), state: "active", updatedAt: Date.now(), generation: claim.generation + 1 });
				removeTicketsOfRun(directory, runId);
			});
		},
		release() {
			return withAdmissionLock(directory, () => {
				const existed = !!self();
				removeQuietly(claimPath(directory, runId));
				removeTicketsOfRun(directory, runId);
				return existed;
			});
		},
		yield() {
			return withAdmissionLock(directory, () => {
				const claim = self();
				if (!claim || claim.state !== "active") return false;
				writeClaim(directory, { ...claim, state: "yielded", updatedAt: Date.now() });
				return true;
			});
		},
		async resume(options = {}) {
			await resumeHandle(createHandle(descriptor, runId), options);
		},
		state() {
			return self()?.state ?? "none";
		},
		queuedMs() {
			return self()?.queuedMs;
		},
	};
}

function identityScope(): Pick<RecordedPid, "pidNamespaceScope" | "bootId"> {
	const recorded = currentRecordedPid();
	return { ...(recorded.pidNamespaceScope ? { pidNamespaceScope: recorded.pidNamespaceScope } : {}), ...(recorded.bootId ? { bootId: recorded.bootId } : {}) };
}

async function resumeHandle(handle: TreeSlotHandle, options: { kind?: TreeSlotKind; signal?: AbortSignal; pollMs?: number }): Promise<void> {
	const directory = handle.descriptor.directory;
	const runId = handle.runId;
	let ticket: Ticket | undefined;
	for (;;) {
		const outcome = withAdmissionLock(directory, () => {
			reclaim(directory);
			const claim = readTreeSlotClaim(directory, runId);
			if (claim?.state === "active") return "active";
			if (!ticket) ticket = enqueueTicket(directory, { runId, purpose: claim ? "resume" : "start" });
			const head = listTickets(directory)[0];
			if (head?.ticketId !== ticket.ticketId) return "waiting";
			if (activeCount(directory) >= readPoolFile(directory).limit) return "waiting";
			const now = Date.now();
			const queuedMs = Math.max(0, now - ticket.enqueuedAt);
			if (claim) writeClaim(directory, { ...claim, state: "active", updatedAt: now, generation: claim.generation + 1, queuedMs });
			else writeClaim(directory, { version: 1, rootRunId: handle.descriptor.rootRunId, runId, kind: options.kind ?? "runner", state: "active", launcher: currentRecordedPid(), acquiredAt: now, updatedAt: now, generation: 1, queuedMs });
			removeTicket(directory, ticket.ticketId);
			return "active";
		});
		if (outcome === "active") return;
		if (options.signal?.aborted) {
			if (ticket) withAdmissionLock(directory, () => removeTicket(directory, ticket!.ticketId));
			throw new TreeSlotAbortedError();
		}
		await sleep(options.pollMs ?? DEFAULT_TREE_SLOT_POLL_MS, undefined, { signal: options.signal }).catch(() => undefined);
	}
}

/** Claims a slot for a run about to start, waiting its FIFO turn; abortable, never rejects for capacity. */
export async function acquireTreeSlot(descriptor: TreeConcurrencyDescriptor, input: { runId: string; kind: TreeSlotKind; signal?: AbortSignal; pollMs?: number }): Promise<TreeSlotHandle> {
	const directory = descriptor.directory;
	ensurePoolDirectories(directory);
	const runId = input.runId;
	const alreadyHeld = withAdmissionLock(directory, () => {
		reclaim(directory);
		return !!readTreeSlotClaim(directory, runId);
	});
	if (alreadyHeld) return createHandle(descriptor, runId);
	await resumeHandle(createHandle(descriptor, runId), { kind: input.kind, signal: input.signal, pollMs: input.pollMs });
	return createHandle(descriptor, runId);
}

const blockedParents = new Map<string, number>();

/**
 * A run about to block on a child (a nested launch, a foreground child) yields its own slot meanwhile;
 * several blocked on at once share one yield. The claim stays yielded when the last call returns: the run
 * takes its slot back, waiting its turn, at the `turn_start` before its next model request — never inside
 * the tool call, which must not be held open for a child's whole run.
 */
export function yieldTreeSlotWhileBlocked(handle: TreeSlotHandle): () => void {
	const key = `${handle.descriptor.directory}\n${handle.runId}`;
	const depth = (blockedParents.get(key) ?? 0) + 1;
	blockedParents.set(key, depth);
	if (depth === 1) handle.yield();
	let released = false;
	return () => {
		if (released) return;
		released = true;
		const left = (blockedParents.get(key) ?? 1) - 1;
		if (left > 0) blockedParents.set(key, left);
		else blockedParents.delete(key);
	};
}

/** The run this process is: its own claim, for yield on settle and resume before the next turn. */
let ownSlot: TreeSlotHandle | undefined;

export function setOwnTreeSlot(handle: TreeSlotHandle | undefined): void {
	ownSlot = handle;
}

export function ownTreeSlot(): TreeSlotHandle | undefined {
	return ownSlot;
}

/**
 * From inside a run's process: takes over the claim the launcher acquired, or waits for a slot
 * in FIFO order when there is none (a run that outlived its launcher), and makes this process the holder.
 */
export async function attachOwnTreeSlot(descriptor: TreeConcurrencyDescriptor, runId: string, kind: TreeSlotKind, options: { signal?: AbortSignal; pollMs?: number } = {}): Promise<TreeSlotHandle> {
	const handle = createHandle(descriptor, runId);
	if (handle.state() === "none") await handle.resume({ kind, signal: options.signal, pollMs: options.pollMs });
	handle.attachSelf(kind);
	setOwnTreeSlot(handle);
	return handle;
}

export function treeConcurrencySnapshot(descriptor: TreeConcurrencyDescriptor): TreeConcurrencySnapshot {
	const directory = descriptor.directory;
	return withAdmissionLock(directory, () => {
		reclaim(directory);
		const claims = listClaims(directory);
		const tickets = listTickets(directory);
		const now = Date.now();
		return {
			rootRunId: descriptor.rootRunId,
			limit: readPoolFile(directory).limit,
			active: claims.filter((claim) => claim.state === "active").length,
			yielded: claims.filter((claim) => claim.state === "yielded").length,
			queued: tickets.length,
			claims: claims.map((claim) => ({ runId: claim.runId, kind: claim.kind, state: claim.state, ...(claim.holder ? { holderPid: claim.holder.pid } : {}), launcherPid: claim.launcher.pid, ageMs: now - claim.acquiredAt })),
			tickets: tickets.map((ticket) => ({ runId: ticket.runId, purpose: ticket.purpose, enqueuedAt: ticket.enqueuedAt, waiterPid: ticket.waiter.pid })),
		};
	});
}

export function formatTreeConcurrency(snapshot: TreeConcurrencySnapshot): string {
	const waiting = snapshot.queued ? ` · ${snapshot.queued} waiting` : "";
	const yielded = snapshot.yielded ? ` · ${snapshot.yielded} waiting on children` : "";
	return `Tree: ${snapshot.active}/${snapshot.limit} active${yielded}${waiting}`;
}
