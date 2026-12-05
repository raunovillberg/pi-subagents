import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir, getProjectConfigDir } from "../../shared/utils.ts";
import { runBoundedCommand } from "./herdr-connection.ts";
import type { PlacementCommandResult } from "./placement-host.ts";

/**
 * Where the Herdr app shows a placed child: a split of the focused pane, a tab, a transient peek overlay,
 * or `stack`: the first child right of its orchestrator and every later one below the previous sibling,
 * so children of one orchestrator form a single column beside it; after each dock (and each close) the
 * app's own managed shape sizes that column evenly (`pane.size_managed`), the orchestrator keeping
 * `dockMainPercent` of the tab (default 50).
 */
export const HERDR_CORE_DOCK_PLACES = ["right", "down", "tab", "peek", "stack"] as const;
export type HerdrCoreDockPlace = typeof HERDR_CORE_DOCK_PLACES[number];

/** The share of its tab an orchestrator keeps when its `stack` column is sized evenly; a whole number from 10 to 90. */
export const DOCK_MAIN_PERCENT_RANGE = [10, 90] as const;

export interface HerdrCoreSettings {
	/** `off` (default) leaves the child as a headless terminal in the agent tree. */
	dock: HerdrCoreDockPlace | "off";
	/** `dockMainPercent`: the orchestrator's share of the tab when a `stack` column is sized evenly (default 50). */
	dockMainPercent: number;
}

const DEFAULTS: HerdrCoreSettings = { dock: "off", dockMainPercent: 50 };

export interface HerdrCoreSettingsDeps {
	readFile?: (file: string) => string;
	exists?: (file: string) => boolean;
}

function readJsonObject(filePath: string, readFile: (file: string) => string): Record<string, unknown> {
	let raw: string;
	try {
		raw = readFile(filePath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw new Error(`Failed to read settings file '${filePath}': ${error instanceof Error ? error.message : String(error)}`);
	}
	try {
		const parsed = JSON.parse(raw) as unknown;
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
	} catch (error) {
		throw new Error(`Failed to read settings file '${filePath}': ${error instanceof Error ? error.message : String(error)}`);
	}
}

function herdrCoreOf(filePath: string, readFile: (file: string) => string): unknown {
	const subagents = readJsonObject(filePath, readFile)["subagents"];
	return subagents && typeof subagents === "object" && !Array.isArray(subagents) ? (subagents as Record<string, unknown>).herdrCore : undefined;
}

function projectRootFor(cwd: string, exists: (file: string) => boolean): string {
	let current = path.resolve(cwd);
	for (;;) {
		if (exists(path.join(getProjectConfigDir(current), "settings.json"))) return current;
		const parent = path.dirname(current);
		if (parent === current) return current;
		current = parent;
	}
}

function parseSettings(value: unknown, source: string): Partial<HerdrCoreSettings> {
	if (value === undefined) return {};
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`'${source}' sets 'subagents.herdrCore' to something other than an object.`);
	const record = value as Record<string, unknown>;
	const unknown = Object.keys(record).filter((key) => key !== "dock" && key !== "dockMainPercent");
	if (unknown.length) throw new Error(`'${source}' sets unknown herdrCore option(s) ${unknown.map((key) => `'${key}'`).join(", ")}; only 'dock' and 'dockMainPercent' are supported.`);
	const { dock, dockMainPercent } = record;
	if (dockMainPercent !== undefined && (typeof dockMainPercent !== "number" || !Number.isInteger(dockMainPercent) || dockMainPercent < DOCK_MAIN_PERCENT_RANGE[0] || dockMainPercent > DOCK_MAIN_PERCENT_RANGE[1])) {
		throw new Error(`'${source}' sets 'subagents.herdrCore.dockMainPercent' to '${String(dockMainPercent)}'; use a whole number from ${DOCK_MAIN_PERCENT_RANGE[0]} to ${DOCK_MAIN_PERCENT_RANGE[1]}.`);
	}
	const percent = dockMainPercent === undefined ? {} : { dockMainPercent };
	if (dock === undefined) return percent;
	if (dock !== "off" && !(HERDR_CORE_DOCK_PLACES as readonly unknown[]).includes(dock)) {
		throw new Error(`'${source}' sets 'subagents.herdrCore.dock' to '${String(dock)}'; use ${[...HERDR_CORE_DOCK_PLACES, "off"].map((place) => `'${place}'`).join(", ")}.`);
	}
	return { dock: dock as HerdrCoreDockPlace | "off", ...percent };
}

/** User settings first, project settings on top, like machine settings. Invalid values fail the launch naming the file. */
export function readHerdrCoreSettings(cwd: string, deps: HerdrCoreSettingsDeps = {}): HerdrCoreSettings {
	const readFile = deps.readFile ?? ((file: string) => fs.readFileSync(file, "utf-8"));
	const exists = deps.exists ?? ((file: string) => fs.existsSync(file));
	const userPath = path.join(getAgentDir(), "settings.json");
	const projectPath = path.join(getProjectConfigDir(projectRootFor(cwd, exists)), "settings.json");
	const user = parseSettings(herdrCoreOf(userPath, readFile), userPath);
	const project = projectPath === userPath ? {} : parseSettings(herdrCoreOf(projectPath, readFile), projectPath);
	return { ...DEFAULTS, ...user, ...project };
}

export function dockCommand(place: Exclude<HerdrCoreDockPlace, "stack">, terminalId: string): { args: string[] } {
	const payload = place === "right" || place === "down" ? { terminal: terminalId, place } : { terminal: terminalId };
	const action = place === "peek" ? "terminal.peek" : "terminal.keep";
	return { args: ["do", action, JSON.stringify(payload)] };
}

/** The Herdr app's `do` replies are JSON; a reply with an `error` key is a refusal. */
function appReply(result: PlacementCommandResult): { ok: true; body: Record<string, unknown> } | { ok: false; error: string } {
	if (result.error) return { ok: false, error: `Could not run Herdr app: ${result.error.message}` };
	let body: Record<string, unknown> = {};
	try { body = JSON.parse(result.stdout) as Record<string, unknown>; } catch { /* non-JSON output below */ }
	if (result.status === 0 && !("error" in body)) return { ok: true, body };
	return { ok: false, error: (typeof body.error === "string" ? body.error : undefined) ?? (result.stderr || result.stdout).trim().slice(0, 500) ?? `exit ${result.status}` };
}

/**
 * Whether `herdr-app do terminal.keep` accepts `focus: false` (keeps the user's space, tab, pane and zoom). Herdr app
 * 0.1.18 does not; herdr-app#1444 proposes it. Probed once per process: an "unknown argument(s): ... focus" refusal means no.
 */
let keepFocusSupport: "unknown" | "yes" | "no" = "unknown";
const UNKNOWN_FOCUS_ARGUMENT = /unknown argument\(s\):[^"]*\bfocus\b/i;

/** True once the app has taken a `focus: false` keep: the focus never moved, so there is nothing to hand back. */
export function herdrAppKeepsFocus(): boolean { return keepFocusSupport === "yes"; }
/** Tests only: forget the probe results, so one scripted app does not speak for the next. */
export function resetHerdrAppFocusProbe(): void { keepFocusSupport = "unknown"; explicitPaneSupport = "unknown"; }

/**
 * Whether `herdr-app do terminal.keep` takes an explicit `pane` target (herdr-app#1444). A stack then asks the app
 * for "right of the orchestrator" or "down of the newest sibling" directly: the app moves a pane it already gave the
 * terminal on its labels, and no focus is touched. Probed once per process; "unknown argument(s): pane" means no, and
 * the focus sequence below places the child instead.
 */
let explicitPaneSupport: "unknown" | "yes" | "no" = "unknown";
const UNKNOWN_PANE_ARGUMENT = /unknown argument\(s\):[^"]*\bpane\b/i;
/** The app's refusals while it is still catching up with a new terminal: its view lags, its adoption of the labelled terminal is under way, or that adoption is changing its pane right now. */
const VIEW_LAGGING = /no running terminal|without herdr\.space or herdr\.tab labels|pane change in progress/iu;
/** The explicit keep gets longer than the dance did: the child already took seconds to start, and under load the app's adoption of it can take more. */
const EXPLICIT_RETRY = { attempts: 40, intervalMs: 250 } as const;

async function appDo(run: NonNullable<DockDeps["run"]>, env: NodeJS.ProcessEnv, command: string, payload: Record<string, unknown>): Promise<ReturnType<typeof appReply>> {
	const bin = env.HERDR_APP_BIN?.trim() || "herdr-app";
	const exec = async (body: Record<string, unknown>) => {
		const result = await run(bin, ["do", command, JSON.stringify(body)], { env, timeout: 10_000 });
		if (result.error) {
			const code = (result.error as NodeJS.ErrnoException).code;
			return { ok: false as const, error: code === "ENOENT" ? `The Herdr app CLI '${bin}' was not found. Set HERDR_APP_BIN or install Herdr.` : `Could not run '${bin}': ${result.error.message}` };
		}
		return appReply(result);
	};
	if (command === "terminal.keep" && keepFocusSupport !== "no") {
		const probed = await exec({ ...payload, focus: false });
		if (probed.ok) { keepFocusSupport = "yes"; return probed; }
		// Only this app's own "unknown argument" wording is remembered as "no focus support". Anything else (a lagging
		// terminal, a refusal we do not know) is left to the plain keep below, so a new wording never blocks the dock.
		if (UNKNOWN_FOCUS_ARGUMENT.test(probed.error)) keepFocusSupport = "no";
	}
	return exec(payload);
}

async function appDoEventually(run: NonNullable<DockDeps["run"]>, env: NodeJS.ProcessEnv, sleep: NonNullable<DockDeps["sleep"]>, command: string, payload: Record<string, unknown>, retry: { attempts: number; intervalMs: number }, retryOn: (error: string) => boolean = () => true): Promise<ReturnType<typeof appReply>> {
	let last: ReturnType<typeof appReply> = { ok: false, error: "" };
	for (let attempt = 1; attempt <= retry.attempts; attempt++) {
		last = await appDo(run, env, command, payload);
		if (last.ok || attempt === retry.attempts || !retryOn(last.error)) return last;
		await sleep(retry.intervalMs);
	}
	return last;
}

interface AppStatus { focused_pane?: unknown; tab?: unknown }

/** The last docked child of each orchestrator terminal, so the next one stacks below it. */
const stackTails = new Map<string, string>();
/** Dock sequences focus panes; they never interleave. */
let dockQueue: Promise<void> = Promise.resolve();

/**
 * `stack`: the first child goes right of the orchestrator's pane, each later one below the newest docked sibling, as the
 * app's listing shows it. With explicit pane targets the app does that in one keep, moving a pane it already gave the
 * terminal on its labels; otherwise a sequence of focuses places it and the user's focus is restored afterwards.
 */
async function dockStack(terminalId: string, anchor: { terminal: string }, run: NonNullable<DockDeps["run"]>, env: NodeJS.ProcessEnv, sleep: NonNullable<DockDeps["sleep"]>, retry: { attempts: number; intervalMs: number }, mainPercent: number): Promise<DockOutcome> {
	// The column is read from the app's listing, so it survives a reload of this process; the anchor's pane must be in it.
	let panes: ReturnType<typeof anchorPanes>;
	for (let attempt = 1; ; attempt++) {
		const listing = appReply(await run("herdr-app", ["ls"], { env, timeout: 10_000 }));
		panes = listing.ok ? anchorPanes(listing.body, anchor.terminal) : undefined;
		if (panes || attempt >= retry.attempts) break;
		await sleep(retry.intervalMs);
	}
	if (!panes) return { ok: false, path: "none", error: `the app's listing does not show the orchestrator pane for terminal '${anchor.terminal}'` };
	if (explicitPaneSupport !== "no") {
		const newest = panes.agents.at(-1);
		const placed = await appDoEventually(run, env, sleep, "terminal.keep", { terminal: terminalId, place: newest ? "down" : "right", pane: newest ?? panes.main }, { attempts: EXPLICIT_RETRY.attempts, intervalMs: retry.intervalMs }, (error) => VIEW_LAGGING.test(error));
		if (placed.ok) {
			explicitPaneSupport = "yes";
			await balanceStack(anchor, { run, env, sleep, mainPercent });
			return { ok: true, path: "explicit" };
		}
		// An app that cannot move an adopted pane (before herdr-app#1444's move) already shows the child beside its
		// orchestrator: the dock is done, only the even column is not its shape to fix.
		if (/already has a pane/iu.test(placed.error)) return { ok: true, path: "explicit" };
		// Only a stock app's "unknown argument" sends the child through the focus sequence; any other refusal is reported.
		if (!UNKNOWN_PANE_ARGUMENT.test(placed.error)) return { ok: false, path: "explicit", error: placed.error };
		explicitPaneSupport = "no";
	}
	const status = appReply(await run("herdr-app", ["status"], { env, timeout: 10_000 }));
	const focused = status.ok ? (status.body as AppStatus).focused_pane : undefined;
	const anchorPane = await appDoEventually(run, env, sleep, "pane.focus", { terminal: anchor.terminal }, retry);
	if (!anchorPane.ok) return { ok: false, path: "focus-sequence", error: anchorPane.error };
	const previous = stackTails.get(anchor.terminal);
	let placed: ReturnType<typeof appReply>;
	if (previous) {
		const below = await appDoEventually(run, env, sleep, "pane.focus", { terminal: previous }, retry);
		if (below.ok) {
			placed = await appDoEventually(run, env, sleep, "terminal.keep", { terminal: terminalId, place: "down" }, retry);
			if (placed.ok) {
				// The new pane must exist before the next sibling can focus it; wait for it here.
				await appDoEventually(run, env, sleep, "pane.focus", { terminal: terminalId }, retry);
				stackTails.set(anchor.terminal, terminalId);
				if (focused) await appDo(run, env, "pane.focus", { pane: focused });
				await balanceStack(anchor, { run, env, sleep, mainPercent });
				return { ok: true, path: "focus-sequence" };
			}
		}
		// The previous sibling is gone (closed, or its pane lagged too long): start a new column at the anchor,
		// which must be focused again because the sequence above focused the missing sibling's pane slot.
		if (!(await appDoEventually(run, env, sleep, "pane.focus", { terminal: anchor.terminal }, retry)).ok) {
			if (focused) await appDo(run, env, "pane.focus", { pane: focused });
			return { ok: false, path: "focus-sequence", error: `could not focus the orchestrator pane for terminal '${anchor.terminal}'` };
		}
	}
	placed = await appDoEventually(run, env, sleep, "terminal.keep", { terminal: terminalId, place: "right" }, retry);
	if (!placed.ok) {
		if (focused) await appDo(run, env, "pane.focus", { pane: focused });
		return { ok: false, path: "focus-sequence", error: placed.error };
	}
	await appDoEventually(run, env, sleep, "pane.focus", { terminal: terminalId }, retry);
	stackTails.set(anchor.terminal, terminalId);
	if (focused) await appDo(run, env, "pane.focus", { pane: focused });
	await balanceStack(anchor, { run, env, sleep, mainPercent });
	return { ok: true, path: "focus-sequence" };
}

/** What `herdr-app ls` shows of one terminal: its pane, and the sub-agents the app lists under it. */
interface ListedTerminal { terminal?: unknown; pane?: unknown; sub_agents?: unknown }

/** The orchestrator's pane and its docked children's panes, as the app lists them, oldest first; nothing when the anchor has no pane. */
function anchorPanes(listing: unknown, anchorTerminal: string): { main: string; agents: string[] } | undefined {
	if (!listing || typeof listing !== "object") return undefined;
	const spaces = (listing as { spaces?: unknown }).spaces;
	if (!Array.isArray(spaces)) return undefined;
	for (const space of spaces) {
		const tabs = (space as { tabs?: unknown })?.tabs;
		if (!Array.isArray(tabs)) continue;
		for (const tab of tabs) {
			const terminals = (tab as { terminals?: unknown })?.terminals;
			if (!Array.isArray(terminals)) continue;
			const listed = terminals.filter((term): term is ListedTerminal => Boolean(term) && typeof term === "object");
			const main = listed.find((term) => term.terminal === anchorTerminal);
			if (!main || typeof main.pane !== "string" || !Array.isArray(main.sub_agents)) continue;
			const byTerminal = new Map(listed.map((term) => [term.terminal, term]));
			const agents = main.sub_agents.flatMap((id) => { const pane = byTerminal.get(id)?.pane; return typeof pane === "string" ? [pane] : []; });
			return { main: main.pane, agents };
		}
	}
	return undefined;
}

/** The orchestrator's pane and its docked children's panes, as the app lists them; nothing when the anchor has no pane or no child. */
export function stackPanes(listing: unknown, anchorTerminal: string): { main: string; agents: string[] } | undefined {
	const panes = anchorPanes(listing, anchorTerminal);
	return panes?.agents.length ? panes : undefined;
}

/**
 * Best-effort, after a stack dock or a child's close: the app's "managed" shape — the orchestrator's pane at
 * `dockMainPercent` (default 50), its children's column split evenly. The app refuses a tab that holds any other pane, and its
 * view of a just-closed pane lags, so this is retried briefly and never reported as a failure of the dock.
 */
export async function balanceStack(anchor: { terminal: string }, deps: DockDeps = {}): Promise<boolean> {
	const env = deps.env ?? process.env;
	const run = deps.run ?? runBoundedCommand;
	const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	for (let attempt = 0; attempt < 4; attempt++) {
		if (attempt > 0) await sleep(250);
		const listing = appReply(await run("herdr-app", ["ls"], { env, timeout: 10_000 }));
		if (!listing.ok) return false;
		const panes = stackPanes(listing.body, anchor.terminal);
		if (!panes) return false;
		if ((await appDo(run, env, "pane.size_managed", { main: panes.main, agents: panes.agents, direction: "right", main_percent: deps.mainPercent ?? DEFAULTS.dockMainPercent })).ok) return true;
	}
	return false;
}

/** The app's view of the core's terminals lags a new terminal by a moment; `terminal.keep` is idempotent, so a refused "no running terminal" is retried briefly. */
export const DOCK_RETRY = { attempts: 20, intervalMs: 250 } as const;

/** How a dock went, for the run's event log: `explicit` asked the app for the column in one keep (herdr-app#1444), `focus-sequence` is the stock fallback. */
export type DockOutcome = { ok: true; path: DockPath } | { ok: false; path: DockPath; error: string };
type DockPath = "explicit" | "focus-sequence" | "none";

export interface DockDeps {
	env?: NodeJS.ProcessEnv;
	/** Told how each dock went, so a silent failure is never mistaken for a feature that does nothing. */
	onOutcome?: (outcome: DockOutcome) => void;
	run?: typeof runBoundedCommand;
	sleep?: (ms: number) => Promise<void>;
	retry?: Partial<typeof DOCK_RETRY>;
	/** The orchestrator's terminal; `stack` anchors its column to this pane. */
	anchor?: { terminal: string };
	/** The orchestrator's share of the tab once the column is sized evenly; the setting's value. */
	mainPercent?: number;
}

export function isStackDock(place: HerdrCoreDockPlace): place is "stack" {
	return place === "stack";
}

/** Best-effort: the Herdr app CLI is optional, so a missing binary or a refused action is reported, never thrown. */
export async function dockHerdrCoreTerminal(terminalId: string, place: HerdrCoreDockPlace, deps: DockDeps = {}): Promise<{ ok: true } | { ok: false; error: string }> {
	const env = deps.env ?? process.env;
	const attempts = deps.retry?.attempts ?? DOCK_RETRY.attempts;
	const intervalMs = deps.retry?.intervalMs ?? DOCK_RETRY.intervalMs;
	const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const run = deps.run ?? runBoundedCommand;
	if (isStackDock(place)) {
		if (!deps.anchor) return { ok: false, error: 'dock: "stack" needs the orchestrator terminal to anchor to.' };
		// Serialized: a sequence that focuses panes must not interleave with another.
		const settle = async (): Promise<{ ok: true } | { ok: false; error: string }> => {
			const result = await dockStack(terminalId, deps.anchor!, run, env, sleep, { attempts, intervalMs }, deps.mainPercent ?? DEFAULTS.dockMainPercent);
			deps.onOutcome?.(result);
			if (result.ok) return { ok: true };
			return { ok: false, error: result.error };
		};
		const outcome = dockQueue.then(settle, (error: unknown) => { const failed: DockOutcome = { ok: false, path: "none", error: String(error) }; deps.onOutcome?.(failed); return { ok: false as const, error: failed.error }; });
		dockQueue = outcome.then(() => undefined, () => undefined);
		return outcome;
	}
	// The app focuses a pane as soon as it gives the terminal one. A `focus: false` keep (herdr-app#1444) avoids that
	// entirely; on an app without it, "peek" is an explicit look at the child and keeps the focus, while every other
	// place hands the focus straight back to the pane the user was on once the child's pane exists. That hand-back
	// leaves roughly 200 ms in which the child has the focus.
	const keep = place === "peek" ? "terminal.peek" : "terminal.keep";
	const payload = place === "right" || place === "down" ? { terminal: terminalId, place } : { terminal: terminalId };
	const handBack = place !== "peek" && keepFocusSupport !== "yes";
	const status = handBack ? appReply(await run("herdr-app", ["status"], { env, timeout: 10_000 })) : undefined;
	const focused = status?.ok ? (status.body as AppStatus).focused_pane : undefined;
	const placed = await appDoEventually(run, env, sleep, keep, payload, { attempts, intervalMs }, (error) => /no running terminal/iu.test(error));
	if (!placed.ok) { deps.onOutcome?.({ ok: false, path: "none", error: placed.error }); return placed; }
	if (focused && !herdrAppKeepsFocus()) {
		// Wait for the pane to exist before restoring, or the app applies the new pane's focus after our restore.
		await appDoEventually(run, env, sleep, "pane.focus", { terminal: terminalId }, { attempts, intervalMs });
		await appDo(run, env, "pane.focus", { pane: focused });
	}
	deps.onOutcome?.({ ok: true, path: "none" });
	return { ok: true };
}
