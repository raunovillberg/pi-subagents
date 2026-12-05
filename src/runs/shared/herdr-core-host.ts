import * as fs from "node:fs";
import * as path from "node:path";
import { appendJsonl } from "../../shared/artifacts.ts";
import { ASYNC_DIR, SUBAGENT_LIFECYCLE_ARTIFACT_VERSION, type HerdrCoreLocalMachineReference, type PlacementMachineReference } from "../../shared/types.ts";
import { SocketRpcClient, type HerdrRpcClient } from "./herdr-connection.ts";
import type { HerdrRunIdentity } from "./herdr-placed-run.ts";
import { localMachineAccess } from "./local-machine-access.ts";
import { getPiSpawnCommand } from "./pi-spawn.ts";
import { balanceStack, dockHerdrCoreTerminal, readHerdrCoreSettings, type DockDeps, type DockOutcome, type HerdrCoreSettings } from "./herdr-core-dock.ts";
import { createPlacedRuntimeDir, hashedRuntimeDirName, PlacedRunOwner } from "./placed-run-owner.ts";
import type { PlacementEvidenceProof, PlacementLaunchRequest, PlacementMachineAccess, PlacementOwnedPane, PlacementOwnedRun, PlacementPaneHost, PlacementPromptOptions, PlacementReconnectCheck, PlacementRunState, PlacementSockets, PlacementStartOptions } from "./placement-host.ts";

interface HcTerminal {
	address?: string;
	parent?: string | null;
	state?: string;
	status?: { state?: string } | null;
	labels?: Record<string, string>;
}

export interface HerdrCoreConnection extends PlacementSockets {
	client: HerdrRpcClient;
	parentTerminal: string;
	close(): Promise<void>;
}

interface HerdrCoreCandidate {
	terminals: HcTerminal[];
}

function asCoreMachine(machine: PlacementMachineReference): HerdrCoreLocalMachineReference {
	if (machine.provider !== "herdr-core") throw new Error("The Herdr Core host only places runs in Herdr Core terminals.");
	return machine;
}

function coreRunState(terminal: HcTerminal): PlacementRunState {
	if (terminal.state === "finished") return "settled";
	const status = terminal.status?.state;
	return status === "working" ? "working" : status === "blocked" ? "blocked" : status === "idle" || status === "done" ? "settled" : "unknown";
}

function ownedBy(terminal: HcTerminal, parent: string, runId: string, agentName: string): boolean {
	return terminal.parent === parent && terminal.labels?.["pi-subagents.run"] === runId && terminal.labels?.["pi-subagents.agent"] === agentName;
}

export function reconcileHerdrCoreRun(identity: HerdrRunIdentity, candidate: HerdrCoreCandidate, proveEvidence: () => PlacementEvidenceProof): PlacementReconnectCheck {
	const matches = candidate.terminals.filter((terminal) => terminal.address === identity.terminalId);
	if (matches.length !== 1) return { ok: false, reason: matches.length ? "Terminal identity is ambiguous." : "Owned terminal is missing." };
	const terminal = matches[0]!;
	if (!ownedBy(terminal, identity.target, identity.runId, identity.agentName)) return { ok: false, reason: "Herdr Core terminal ownership changed." };
	const proof = proveEvidence();
	if (!proof.ok) return proof;
	return { ok: true, state: coreRunState(terminal), paneId: identity.terminalId, cursor: proof.cursor };
}

function connectHerdrCore(machine: HerdrCoreLocalMachineReference): HerdrCoreConnection {
	const sockets = localMachineAccess().openSockets();
	return { client: new SocketRpcClient(machine.socket), parentTerminal: machine.parentTerminal, ...sockets };
}

const EVENT_STATES = new Map<unknown, PlacementRunState>([["finished", "settled"], ["lost", "unknown"], ["removed", "unknown"], ["restarted", "ready"], ["created", "ready"]]);

function eventTerminal(event: unknown): { terminalId: unknown; paneId: unknown; state: PlacementRunState } | undefined {
	const { method, params: value } = (event ?? {}) as { method?: unknown; params?: { type?: unknown; terminal?: unknown; data?: { status?: HcTerminal["status"] } | null } | null };
	if (method !== "event" || !value || typeof value !== "object") return undefined;
	const state = value.type === "status" ? coreRunState({ state: "live", status: value.data?.status }) : EVENT_STATES.get(value.type);
	return state ? { terminalId: value.terminal, paneId: value.terminal, state } : undefined;
}

async function closeOwnedCoreTerminal(connection: HerdrCoreConnection, owned: PlacementOwnedPane, run: PlacementOwnedRun): Promise<void> {
	const terminal = owned.paneId;
	if (!run.agentName || (run.terminalId !== undefined && run.terminalId !== terminal)) throw new Error("Refusing Herdr Core cleanup because terminal ownership is incomplete.");
	const current = await connection.client.call<HcTerminal>("terminal.get", { terminal });
	if (current.address !== terminal || !ownedBy(current, connection.parentTerminal, run.runId, run.agentName)) throw new Error("Refusing Herdr Core cleanup because terminal ownership changed.");
	if (current.state === "live") await connection.client.call("terminal.kill", { terminal });
}

export const herdrCoreHost = {
	connect(machine) { return Promise.resolve(connectHerdrCore(asCoreMachine(machine))); },
	sessionOf() { return null; },
	async launch(connection, machine, runId, _runtimeDir, request, onTerminal) {
		const core = asCoreMachine(machine);
		if (request.kind !== "pi") throw new Error("Herdr Core local placement supports native Pi children only.");
		const pi = getPiSpawnCommand(request.args);
		const terminal = await connection.client.call<HcTerminal>("terminal.run", {
			argv: [pi.command, ...pi.args],
			cwd: core.cwd,
			env: request.environment ?? {},
			name: request.name,
			parent: core.parentTerminal,
			caller: core.parentTerminal,
			no_notify: true,
			labels: { "pi-subagents.run": runId, "pi-subagents.agent": request.name },
		});
		if (typeof terminal.address !== "string" || terminal.parent !== core.parentTerminal || terminal.state !== "live") throw new Error("Herdr Core returned an invalid child terminal identity.");
		const owned = { workspaceId: terminal.address, tabId: terminal.address, paneId: terminal.address };
		await onTerminal(owned);
		return { owned, terminalId: terminal.address };
	},
	async prompt(connection, identity, text, options: PlacementPromptOptions = {}) {
		if (options.stopped?.()) throw new Error("Herdr Core prompt was not sent because the run was stopped.");
		await connection.client.call("terminal.send", { terminal: identity.terminalId, text, force: true }, options.timeoutMs ?? 20_000);
	},
	subscribe(connection, terminalId, listener, onDisconnect) {
		if (!connection.client.subscribeParams) throw new Error("Herdr Core event subscriptions are unavailable.");
		return connection.client.subscribeParams({ terminal: terminalId }, listener, onDisconnect, (result) => Boolean(result && typeof result === "object" && Array.isArray((result as { terminals?: unknown }).terminals)));
	},
	paneEvent: eventTerminal,
	async panes(connection, identity) { return { terminals: [await connection.client.call<HcTerminal>("terminal.get", { terminal: identity.terminalId })] }; },
	reconcile: reconcileHerdrCoreRun,
	closeOwnedPane: closeOwnedCoreTerminal,
} satisfies PlacementPaneHost<HerdrCoreConnection, HerdrCoreCandidate>;

/** The dock's outcome in the run's own event log, so a column that did not form can be read about afterwards. Best-effort: the log is never worth a launch. */
function recordDockOutcome(runId: string, terminalId: string, place: HerdrCoreSettings["dock"], outcome: DockOutcome): void {
	try {
		const eventsPath = path.join(ASYNC_DIR, runId, "events.jsonl");
		if (!fs.existsSync(eventsPath)) return;
		appendJsonl(eventsPath, JSON.stringify({ type: "subagent.dock", lifecycleArtifactVersion: SUBAGENT_LIFECYCLE_ARTIFACT_VERSION, ts: Date.now(), runId, terminal: terminalId, place, ...outcome }));
	} catch { /* best-effort */ }
}

export class HerdrCorePlacedRunOwner extends PlacedRunOwner<HerdrCoreConnection, HerdrCoreLocalMachineReference> {
	#settings: HerdrCoreSettings;
	#dockDeps: DockDeps;
	#docked = false;
	/** Why the configured dock did not happen, so a caller can report it; undefined when docked or not configured. */
	dockFailure?: string;
	private constructor(machine: HerdrCoreLocalMachineReference, runId: string, runtimeDir: string, connection: HerdrCoreConnection, access: PlacementMachineAccess, settings: HerdrCoreSettings, dockDeps: DockDeps = {}) {
		super(machine, runId, runtimeDir, connection, herdrCoreHost, access);
		this.#settings = settings;
		this.#dockDeps = dockDeps;
	}
	get docked(): boolean { return this.#docked; }
	/** Docks the new terminal when `subagents.herdrCore.dock` asks for it; the launch itself never depends on the Herdr app CLI. */
	override async launch(request: PlacementLaunchRequest, onPane: (owned: PlacementOwnedPane) => Promise<void>, options: PlacementStartOptions = {}): Promise<{ owned: PlacementOwnedPane; terminalId: string; argv: string[] }> {
		const launched = await super.launch(request, onPane, options);
		if (this.#settings.dock !== "off" && this.terminalId) {
			const docked = await dockHerdrCoreTerminal(this.terminalId, this.#settings.dock, { ...this.#dockDeps, onOutcome: (outcome) => recordDockOutcome(this.runId, this.terminalId!, this.#settings.dock, outcome), anchor: { terminal: this.machine.parentTerminal }, mainPercent: this.#settings.dockMainPercent });
			this.#docked = docked.ok;
			if (!docked.ok) this.dockFailure = docked.error;
		}
		return launched;
	}
	/**
	 * A Herdr Core child always ends with its run, finished or not, docked or not: its Pi is quit and its pane closed.
	 * The close goes through `closeOwnedPane`, which re-reads the terminal and refuses unless it is still labelled
	 * as this run's child of this Pi's terminal, so a pane the user took over is never closed by mistake.
	 */
	override async cleanup(): Promise<void> {
		await super.cleanup(true);
		// A closed child leaves a gap in the column; the app's managed shape evens it out again. Never in the run's way.
		if (this.#docked && this.#settings.dock === "stack") void balanceStack({ terminal: this.machine.parentTerminal }, { ...this.#dockDeps, mainPercent: this.#settings.dockMainPercent });
	}
	static async create(machine: HerdrCoreLocalMachineReference, runId: string, settings?: HerdrCoreSettings): Promise<HerdrCorePlacedRunOwner> {
		const access = localMachineAccess({ env: { ...process.env, TMPDIR: "/tmp" } });
		const runtimeDir = await createPlacedRuntimeDir(access, hashedRuntimeDirName(runId));
		return new HerdrCorePlacedRunOwner(machine, runId, runtimeDir, connectHerdrCore(machine), access, settings ?? readHerdrCoreSettings(machine.cwd));
	}
}
