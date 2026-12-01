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
 * start time, so a killed runner or a closed pane never leaks a slot and a reused pid never
 * inherits one. The start time comes from ONE `LC_ALL=C ps -axo pid=,lstart=` per reclaim
 * (never a locale-dependent or per-claim spawn), and a `ps` that fails reads "unknown", not dead.
 *
 * Admission never rejects: the lock is awaited with backoff for as long as its owner lives, a
 * ticket waits for capacity until it is promoted or aborted, and a waiter that throws or aborts
 * takes its ticket with it — a ghost at the FIFO head would hold the whole tree. A run that is
 * blocked on its own children yields its slot (state "yielded": held, not counted) and resumes —
 * waiting its FIFO turn — at the `turn_start` before its next model request, never inside a tool
 * call. Leaf runs always finish, so a slot always frees: no deadlock for any limit >= 1. Claim
 * identity is the run id, so a parent's acquire and the child's own attach meet on one claim.
 *
 * Lock discipline: admission, attach and snapshots take the lock (async, unbounded); a run's
 * own release, yield and markStarted are lock-free atomic rewrites of its claim file, so the
 * paths that must never block — process exit, agent_settled, the spawn result — never do.
 */

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { getAgentDir, getProjectConfigDir } from "../../shared/utils.ts";
import { TEMP_ROOT_DIR } from "../../shared/types.ts";
import { currentRecordedPid } from "./boot-id.ts";
import { checkRecordedPidLiveness, type PidLiveness, type RecordedPid } from "./stale-run-reconciler.ts";

export const TREE_CONCURRENCY_ROOT = path.join(TEMP_ROOT_DIR, "tree-concurrency");
export const DEFAULT_TREE_SLOT_POLL_MS = 200;
/** A claim whose holder's liveness stays unknown (no `ps`, a pid in another namespace) this long is reclaimed. */
export const UNKNOWN_LIVENESS_MAX_AGE_MS = 24 * 60 * 60_000;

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
	/** When the holder's liveness was first observed unknown; reclaimed if it stays so for a day. */
	unknownSince?: number;
}

interface Ticket {
	version: 1;
	ticketId: string;
	sequence: number;
	runId: string;
	purpose: "start" | "resume";
	enqueuedAt: number;
	waiter: TreeProcessIdentity;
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
	/** Records the run's process as the holder (lock-free), so the claim outlives the launcher and dies with the run. */
	markStarted(pid: number): void;
	/**
	 * From inside the run's process, under the lock: becomes the holder of the run's claim, keeping its
	 * state — a yielded claim stays yielded and takes its turn at the next turn_start. Needs a claim.
	 */
	attachSelf(kind?: TreeSlotKind, options?: { signal?: AbortSignal }): Promise<void>;
	/** Lock-free: removes the claim and any tickets of the run, and aborts an admission still waiting. */
	release(): boolean;
	/** Active -> yielded, lock-free: the run waits on its children and stops counting against the limit. */
	yield(): boolean;
	/** Yielded -> active, waiting for a free slot in FIFO order; a run without a claim acquires one. Never rejects for capacity. */
	resume(options?: { kind?: TreeSlotKind; signal?: AbortSignal; pollMs?: number }): Promise<void>;
	state(): "active" | "yielded" | "none";
	/** The last admission's queue wait, when the run did wait for a slot. */
	queuedMs(): number | undefined;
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

// ---------------------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------------------

/**
 * `subagents.treeConcurrencyLimit` from Pi's settings: a project's `.pi/settings.json` beats the user's
 * `~/.pi/agent/settings.json`. An explicit `0` is "found and off": callers must not fall through to config.json.
 */
export function readSettingsTreeConcurrencyLimit(cwd: string | undefined): { found: boolean; limit: number | undefined } {
	if (typeof cwd !== "string" || !cwd) return { found: false, limit: undefined };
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
		return { found: true, limit: resolveTreeConcurrencyLimit(subagents.treeConcurrencyLimit) };
	}
	return { found: false, limit: undefined };
}

/** The effective limit for a launcher: settings (project, then user; an explicit 0 is off), else config.json. */
export function resolveTreeConcurrencyLimitFor(cwd: string | undefined, configLimit: unknown): number | undefined {
	const settings = readSettingsTreeConcurrencyLimit(cwd);
	return settings.found ? settings.limit : resolveTreeConcurrencyLimit(configLimit);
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

// ---------------------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------------------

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

function readJson(file: string): unknown {
	try {
		return JSON.parse(fs.readFileSync(file, "utf-8"));
	} catch {
		return undefined;
	}
}

/** Write-then-rename: a reader sees the old or the new file, never a half-written one. */
function writeFileAtomic(file: string, value: unknown): void {
	const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
	try {
		fs.writeFileSync(tmp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
		fs.renameSync(tmp, file);
	} catch (error) {
		removeQuietly(tmp);
		throw error;
	}
}

function removeQuietly(target: string): void {
	try {
		fs.rmSync(target, { force: true, recursive: true });
	} catch {
		// already gone
	}
}

function safeRootRunId(rootRunId: string): string {
	return rootRunId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) || randomUUID();
}

function poolPath(directory: string): string {
	return path.join(directory, "pool.json");
}

function claimPath(directory: string, runId: string): string {
	return path.join(directory, "claims", `${encodeURIComponent(runId)}.json`);
}

function ticketsDir(directory: string): string {
	return path.join(directory, "tickets");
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

function readTreeSlotClaim(directory: string, runId: string): TreeSlotClaim | undefined {
	const parsed = readJson(claimPath(directory, runId));
	return isRecord(parsed) && parsed.version === 1 && parsed.runId === runId && parseRecordedPid(parsed.launcher) && (parsed.state === "active" || parsed.state === "yielded")
		&& (parsed.holder === undefined || parseRecordedPid(parsed.holder) !== undefined)
		&& (!isRecord(parsed.holder) || parsed.holder.startedAt === undefined || typeof parsed.holder.startedAt === "string")
		&& (parsed.unknownSince === undefined || Number.isFinite(parsed.unknownSince))
		? (parsed as unknown as TreeSlotClaim) : undefined;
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
		if (!entry.isFile() || entry.name.endsWith(".tmp")) continue;
		const claim = readTreeSlotClaim(directory, decodeURIComponent(entry.name.slice(0, -".json".length)));
		if (claim) claims.push(claim);
	}
	return claims;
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
			&& (parsed.purpose === "start" || parsed.purpose === "resume") && Number.isFinite(parsed.sequence) && Number.isFinite(parsed.enqueuedAt) && parseRecordedPid(parsed.waiter)
			&& (!isRecord(parsed.waiter) || parsed.waiter.startedAt === undefined || typeof parsed.waiter.startedAt === "string")) {
			tickets.push(parsed as unknown as Ticket);
		}
	}
	return tickets.sort((a, b) => a.sequence - b.sequence || a.ticketId.localeCompare(b.ticketId));
}

function enqueueTicket(directory: string, input: { runId: string; purpose: Ticket["purpose"] }, startKeys: Map<number, string> | undefined): Ticket {
	const sequenceFile = path.join(directory, "sequence.json");
	const parsed = readJson(sequenceFile);
	const sequence = (isRecord(parsed) && typeof parsed.sequence === "number" && Number.isFinite(parsed.sequence) ? parsed.sequence : 0) + 1;
	writeFileAtomic(sequenceFile, { sequence });
	const startedAt = startKeys?.get(process.pid);
	const ticket: Ticket = { version: 1, ticketId: randomUUID(), sequence, runId: input.runId, purpose: input.purpose, enqueuedAt: Date.now(), waiter: { ...currentRecordedPid(), ...(startedAt ? { startedAt } : {}) } };
	writeFileAtomic(path.join(ticketsDir(directory), `${ticket.ticketId}.json`), ticket);
	return ticket;
}

/** Lock-free: removal by exact file name needs no lock; a concurrent promoter of the same ticket cannot exist. */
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
// Admission lock: awaited with backoff for as long as its owner lives; dead owners are reclaimed
// ---------------------------------------------------------------------------------------

const ADMISSION_LOCK_STALE_MS = 60_000;

function admissionLockOwner(lockPath: string): (RecordedPid & { token?: string }) | undefined {
	const parsed = readJson(path.join(lockPath, "owner.json"));
	const recorded = parseRecordedPid(parsed);
	return recorded ? { ...recorded, ...(isRecord(parsed) && typeof parsed.token === "string" ? { token: parsed.token } : {}) } : undefined;
}

function admissionLockIsStale(lockPath: string): boolean {
	const owner = admissionLockOwner(lockPath);
	if (owner) {
		const liveness = checkRecordedPidLiveness(owner);
		if (liveness === "alive") return false;
		// Dead: stale at once. Unknown (a pid in another namespace): an operation never takes a minute.
		return liveness === "dead" || lockAgeMs(lockPath) > ADMISSION_LOCK_STALE_MS;
	}
	try {
		return lockAgeMs(lockPath) > ADMISSION_LOCK_STALE_MS;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

function lockAgeMs(lockPath: string): number {
	return Date.now() - fs.statSync(lockPath).mtimeMs;
}

function tryTakeLock(lockPath: string, token: string): boolean {
	try {
		fs.mkdirSync(lockPath, { mode: 0o700 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw error;
	}
	try {
		writeFileAtomic(path.join(lockPath, "owner.json"), { ...currentRecordedPid(), token });
	} catch (error) {
		removeQuietly(lockPath);
		throw error;
	}
	return true;
}

function backoffMs(attempt: number): number {
	return Math.min(25 * 2 ** Math.min(attempt, 6), 1_000);
}

/**
 * Runs `operation` under the pool's admission lock, waiting as long as the lock's owner lives (dead owners are
 * reclaimed, a lock without a live owner is stale after a minute). Waiting is asynchronous: the event loop
 * never blocks. Aborts with `signal`.
 */
async function withLock<T>(directory: string, operation: () => T, signal?: AbortSignal): Promise<T> {
	const lockPath = path.join(directory, "admission.lock");
	const token = randomUUID();
	for (let attempt = 0; ; attempt++) {
		if (signal?.aborted) throw new TreeSlotAbortedError();
		if (tryTakeLock(lockPath, token)) {
			try {
				return operation();
			} finally {
				if (admissionLockOwner(lockPath)?.token === token) removeQuietly(lockPath);
			}
		}
		if (admissionLockIsStale(lockPath)) {
			// Takeover is check-then-rename: another waiter may have reclaimed the dead lock and re-taken it in
			// between. Only the lock that was evaluated stale is removed; a live one is put back.
			const stalePath = path.join(directory, `admission.stale-${randomUUID()}`);
			try {
				fs.renameSync(lockPath, stalePath);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				continue;
			}
			const moved = admissionLockOwner(stalePath);
			if (moved && checkRecordedPidLiveness(moved) === "alive") {
				try {
					fs.renameSync(stalePath, lockPath);
					await sleep(backoffMs(attempt), undefined, { signal }).catch(() => undefined);
					continue;
				} catch {
					// someone else holds the lock now: the moved one is the stale one after all
				}
			}
			removeQuietly(stalePath);
			continue;
		}
		await sleep(backoffMs(attempt), undefined, { signal }).catch(() => undefined);
	}
}

// ---------------------------------------------------------------------------------------
// Liveness
// ---------------------------------------------------------------------------------------

/**
 * Start times of the given pids in one `ps` run, under the C locale so the format never drifts; undefined when
 * `ps` is unavailable. Only the pool's pids are asked for: listing every process costs ten times more.
 */
function processStartKeys(pids: Iterable<number>): Map<number, string> | undefined {
	const wanted = [...new Set(pids)].filter((pid) => Number.isSafeInteger(pid) && pid > 0);
	if (process.platform === "win32" || !wanted.length) return new Map();
	try {
		const output = execFileSync("ps", ["-o", "pid=,lstart=", "-p", wanted.join(",")], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], timeout: 2_000, killSignal: "SIGKILL", env: { ...process.env, LC_ALL: "C", LANG: "C" } });
		const keys = new Map<number, string>();
		for (const line of output.split("\n")) {
			const match = /^\s*(\d+)\s+(.+?)\s*$/u.exec(line);
			if (match) keys.set(Number(match[1]), match[2]!);
		}
		return keys;
	} catch {
		return undefined;
	}
}

/** Whether a start time recorded by `identity` can be compared here at all: only within one pid namespace. */
function samePidNamespace(identity: RecordedPid): boolean {
	const here = currentRecordedPid().pidNamespaceScope;
	return identity.pidNamespaceScope === here;
}

/** The current process as a holder identity; `startKeys`, when given, is a `ps` answer that already includes this pid. */
export function currentTreeProcessIdentity(startKeys: Map<number, string> | undefined = processStartKeys([process.pid])): TreeProcessIdentity {
	const startedAt = startKeys?.get(process.pid);
	return { ...currentRecordedPid(), ...(startedAt ? { startedAt } : {}) };
}

/**
 * Dead, or alive with the same start time. A `ps` that cannot answer makes the start-time check "unknown", and a
 * start time recorded in another pid namespace (a container sharing the temp root) is never compared with this
 * one's: the same pid number there is another process.
 */
export function treeProcessLiveness(identity: TreeProcessIdentity, startKeys: Map<number, string> | undefined = processStartKeys([identity.pid])): PidLiveness {
	return judgeTreeProcessLiveness(identity, startKeys);
}

/** The verdict from start times already asked for; `undefined` (no `ps`) never spawns another. */
function judgeTreeProcessLiveness(identity: TreeProcessIdentity, startKeys: Map<number, string> | undefined): PidLiveness {
	const liveness = checkRecordedPidLiveness(identity);
	if (liveness !== "alive" || !identity.startedAt) return liveness;
	if (!samePidNamespace(identity)) return "unknown";
	if (!startKeys) return "unknown";
	return startKeys.get(identity.pid) === identity.startedAt ? "alive" : "dead";
}

function claimLiveness(claim: TreeSlotClaim, startKeys: Map<number, string> | undefined): PidLiveness {
	if (claim.holder) return judgeTreeProcessLiveness(claim.holder, startKeys);
	// Not yet attached: the launcher keeps the claim only while it lives; a child that did start attaches itself.
	return checkRecordedPidLiveness(claim.launcher);
}

/**
 * Under the lock: drops dead claims and tickets, and claims whose liveness stayed unknown for a day. "Stays
 * unknown" is timed from the first observation, recorded on the claim — one failed `ps` reclaims nothing.
 */
function reclaim(directory: string): Map<number, string> | undefined {
	const claims = listClaims(directory);
	const tickets = listTickets(directory);
	if (!claims.length && !tickets.length) return undefined;
	// This process' own pid rides along: the ticket or attach written under the same hold needs no second `ps`.
	const asked = [process.pid, ...claims.map((claim) => claim.holder), ...tickets.map((ticket) => ticket.waiter)].filter((identity): identity is number | TreeProcessIdentity => typeof identity === "number" || !!identity?.startedAt);
	const startKeys = asked.length ? processStartKeys(asked.map((identity) => (typeof identity === "number" ? identity : identity.pid))) : undefined;
	const now = Date.now();
	for (const claim of claims) {
		const liveness = claimLiveness(claim, startKeys);
		if (liveness === "dead") {
			removeQuietly(claimPath(directory, claim.runId));
			continue;
		}
		// The holder rewrites its claim without the lock (yield, release): re-read right before writing, and never
		// resurrect a released claim or revert a yield.
		const writeUnknownSince = (unknownSince: number | undefined) => {
			const fresh = readTreeSlotClaim(directory, claim.runId);
			if (fresh && fresh.unknownSince !== unknownSince) writeFileAtomic(claimPath(directory, claim.runId), { ...fresh, unknownSince });
		};
		if (liveness === "unknown") {
			const unknownSince = claim.unknownSince ?? now;
			if (unknownSince !== claim.unknownSince) writeUnknownSince(unknownSince);
			if (now - unknownSince > UNKNOWN_LIVENESS_MAX_AGE_MS) removeQuietly(claimPath(directory, claim.runId));
		} else if (claim.unknownSince !== undefined) {
			writeUnknownSince(undefined);
		}
	}
	for (const ticket of tickets) {
		// A waiter that died in another pid namespace is unknowable here: its ticket must not hold the FIFO head forever.
		const liveness = judgeTreeProcessLiveness(ticket.waiter, startKeys);
		if (liveness === "dead" || (liveness === "unknown" && now - ticket.enqueuedAt > UNKNOWN_LIVENESS_MAX_AGE_MS)) removeTicket(directory, ticket.ticketId);
	}
	return startKeys;
}

// ---------------------------------------------------------------------------------------
// Pool
// ---------------------------------------------------------------------------------------

const openPools = new Map<string, TreeConcurrencyDescriptor>();

/** Opens (creating if needed) the pool of a root run; the latest opener's limit is the pool's. Cached per process. */
export async function openTreeConcurrencyPool(rootRunId: string, limit: number): Promise<TreeConcurrencyDescriptor> {
	if (!Number.isInteger(limit) || limit <= 0) throw new Error("Tree concurrency limit must be a positive integer.");
	const key = `${rootRunId}\n${limit}`;
	const cached = openPools.get(key);
	if (cached) return validateTreeConcurrencyDescriptor(cached);
	fs.mkdirSync(TREE_CONCURRENCY_ROOT, { recursive: true, mode: 0o700 });
	const rawDirectory = path.join(TREE_CONCURRENCY_ROOT, safeRootRunId(rootRunId));
	ensurePoolDirectories(rawDirectory);
	const descriptor = await withLock(rawDirectory, () => {
		const existing = readJson(poolPath(rawDirectory));
		const createdAt = isRecord(existing) && typeof existing.createdAt === "number" ? existing.createdAt : Date.now();
		if (!isRecord(existing) || existing.rootRunId !== rootRunId || existing.limit !== limit) {
			writeFileAtomic(poolPath(rawDirectory), { version: 1, rootRunId, limit, createdAt } satisfies PoolFile);
		}
		return { version: 1, rootRunId, directory: validateDirectory(rawDirectory), limit } satisfies TreeConcurrencyDescriptor;
	});
	openPools.set(key, descriptor);
	return descriptor;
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
// Handle
// ---------------------------------------------------------------------------------------

/** A handle on a run's claim: yields, resumes and releases it from inside the run's own process. */
export function treeSlotHandle(descriptor: TreeConcurrencyDescriptor, runId: string): TreeSlotHandle {
	return createHandle(descriptor, runId);
}

function createHandle(descriptor: TreeConcurrencyDescriptor, runId: string): TreeSlotHandle {
	const directory = descriptor.directory;
	const self = () => readTreeSlotClaim(directory, runId);
	/** Aborted by release(), so an admission still waiting stops instead of leaving a ghost. */
	const lifetime = new AbortController();
	return {
		descriptor,
		runId,
		markStarted(pid: number) {
			const claim = self();
			if (!claim || claim.holder) return;
			const startedAt = processStartKeys([pid])?.get(pid);
			writeFileAtomic(claimPath(directory, runId), { ...claim, holder: { pid, ...identityScope(), ...(startedAt ? { startedAt } : {}) }, updatedAt: Date.now() });
		},
		async attachSelf(kind: TreeSlotKind = "runner", options: { signal?: AbortSignal } = {}) {
			const attachSignal = options.signal;
			// The claim may have been reclaimed between a caller's unlocked read and the lock: then this acquires one,
			// waiting its turn, and attaches on a later pass — never a run left uncounted for life.
			for (;;) {
				const attached = await withLock(directory, () => {
					const startKeys = reclaim(directory);
					const claim = self();
					if (!claim) return false;
					// The state is kept: a revived run that was yielded stays yielded and takes its turn at turn_start.
					writeFileAtomic(claimPath(directory, runId), { ...claim, kind, holder: currentTreeProcessIdentity(startKeys), updatedAt: Date.now(), generation: claim.generation + 1 });
					removeTicketsOfRun(directory, runId);
					return true;
				}, lifetime.signal);
				if (attached) return;
				await resumeHandle({ descriptor, runId, signal: lifetime.signal }, { kind, signal: attachSignal });
			}
		},
		release() {
			lifetime.abort(new TreeSlotAbortedError());
			const existed = fs.existsSync(claimPath(directory, runId));
			removeQuietly(claimPath(directory, runId));
			removeTicketsOfRun(directory, runId);
			return existed;
		},
		yield() {
			const claim = self();
			if (!claim || claim.state !== "active") return false;
			writeFileAtomic(claimPath(directory, runId), { ...claim, state: "yielded", updatedAt: Date.now() });
			return true;
		},
		async resume(options = {}) {
			await resumeHandle({ descriptor, runId, signal: lifetime.signal }, options);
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

interface ResumeTarget {
	descriptor: TreeConcurrencyDescriptor;
	runId: string;
	/** The handle's own lifetime: release() aborts it. */
	signal: AbortSignal;
}

async function resumeHandle(target: ResumeTarget, options: { kind?: TreeSlotKind; signal?: AbortSignal; pollMs?: number }): Promise<void> {
	const { descriptor, runId } = target;
	const directory = descriptor.directory;
	const controller = new AbortController();
	const onAbort = () => controller.abort(target.signal.reason);
	if (target.signal.aborted) controller.abort(target.signal.reason);
	else target.signal.addEventListener("abort", onAbort, { once: true });
	const outer = options.signal;
	const onOuterAbort = () => controller.abort(outer!.reason);
	if (outer) {
		if (outer.aborted) controller.abort(outer.reason);
		else outer.addEventListener("abort", onOuterAbort, { once: true });
	}
	const signal = controller.signal;
	let ticket: Ticket | undefined;
	try {
		for (;;) {
			const outcome = await withLock(directory, () => {
				const startKeys = reclaim(directory);
				const claim = readTreeSlotClaim(directory, runId);
				if (claim?.state === "active") return "active";
				// A ticket of this run removed by another handle, or swept, is re-enqueued: a waiter never polls a ghost.
				if (ticket && !fs.existsSync(path.join(ticketsDir(directory), `${ticket.ticketId}.json`))) ticket = undefined;
				if (!ticket) ticket = enqueueTicket(directory, { runId, purpose: claim ? "resume" : "start" }, startKeys);
				const head = listTickets(directory)[0];
				if (head?.ticketId !== ticket.ticketId) return "waiting";
				if (activeCount(directory) >= readPoolFile(directory).limit) return "waiting";
				const now = Date.now();
				const queuedMs = Math.max(0, now - ticket.enqueuedAt);
				if (claim) writeFileAtomic(claimPath(directory, runId), { ...claim, state: "active", updatedAt: now, generation: claim.generation + 1, queuedMs });
				else writeFileAtomic(claimPath(directory, runId), { version: 1, rootRunId: descriptor.rootRunId, runId, kind: options.kind ?? "runner", state: "active", launcher: currentRecordedPid(), acquiredAt: now, updatedAt: now, generation: 1, queuedMs } satisfies TreeSlotClaim);
				removeTicket(directory, ticket.ticketId);
				return "active";
			}, signal);
			if (outcome === "active") {
				if (signal.aborted) {
					// Released or aborted while the promotion was in flight: leave nothing behind.
					removeQuietly(claimPath(directory, runId));
					removeTicketsOfRun(directory, runId);
					throw new TreeSlotAbortedError();
				}
				return;
			}
			await sleep(options.pollMs ?? DEFAULT_TREE_SLOT_POLL_MS, undefined, { signal }).catch(() => undefined);
		}
	} finally {
		target.signal.removeEventListener("abort", onAbort);
		outer?.removeEventListener("abort", onOuterAbort);
		// A waiter that throws or aborts takes its ticket with it: a ghost at the FIFO head would hold the whole tree.
		if (ticket) removeTicket(directory, ticket.ticketId);
	}
}

/** Claims a slot for a run about to start, waiting its FIFO turn; never rejects for capacity, only for `signal`. */
export async function acquireTreeSlot(descriptor: TreeConcurrencyDescriptor, input: { runId: string; kind: TreeSlotKind; signal?: AbortSignal; pollMs?: number }): Promise<TreeSlotHandle> {
	const directory = descriptor.directory;
	ensurePoolDirectories(directory);
	const handle = createHandle(descriptor, input.runId);
	await handle.resume({ kind: input.kind, signal: input.signal, pollMs: input.pollMs });
	return handle;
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
 * From inside a run's process: takes over the claim the launcher acquired, or waits for a slot in FIFO order when
 * there is none (a run that outlived its launcher), and makes this process the holder.
 */
export async function attachOwnTreeSlot(descriptor: TreeConcurrencyDescriptor, runId: string, kind: TreeSlotKind, options: { signal?: AbortSignal } = {}): Promise<TreeSlotHandle> {
	const handle = createHandle(descriptor, runId);
	await handle.attachSelf(kind, options);
	setOwnTreeSlot(handle);
	return handle;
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

export async function treeConcurrencySnapshot(descriptor: TreeConcurrencyDescriptor, options: { maxWaitMs?: number } = {}): Promise<TreeConcurrencySnapshot> {
	const directory = descriptor.directory;
	return withLock(directory, () => {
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
	}, options.maxWaitMs === undefined ? undefined : AbortSignal.timeout(options.maxWaitMs));
}

export function formatTreeConcurrency(snapshot: TreeConcurrencySnapshot): string {
	const waiting = snapshot.queued ? ` · ${snapshot.queued} waiting` : "";
	const yielded = snapshot.yielded ? ` · ${snapshot.yielded} waiting on children` : "";
	return `Tree: ${snapshot.active}/${snapshot.limit} active${yielded}${waiting}`;
}
