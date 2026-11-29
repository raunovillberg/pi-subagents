import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir, getProjectConfigDir } from "../../shared/utils.ts";
import { runBoundedCommand } from "./herdr-connection.ts";
import type { PlacementCommandResult } from "./placement-host.ts";

/**
 * Where the Herdr app shows a placed child: a split of the focused pane, a tab, a transient peek overlay,
 * or `stack`: the first child right of its orchestrator and every later one below the previous sibling,
 * so children of one orchestrator form a single column beside it.
 */
export const HERDR_CORE_DOCK_PLACES = ["right", "down", "tab", "peek", "stack"] as const;
export type HerdrCoreDockPlace = typeof HERDR_CORE_DOCK_PLACES[number];

export interface HerdrCoreSettings {
	/** `off` (default) leaves the child as a headless terminal in the agent tree. */
	dock: HerdrCoreDockPlace | "off";
}

const DEFAULTS: HerdrCoreSettings = { dock: "off" };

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
	const unknown = Object.keys(record).filter((key) => key !== "dock");
	if (unknown.length) throw new Error(`'${source}' sets unknown herdrCore option(s) ${unknown.map((key) => `'${key}'`).join(", ")}; only 'dock' is supported.`);
	const { dock } = record;
	if (dock === undefined) return {};
	if (dock !== "off" && !(HERDR_CORE_DOCK_PLACES as readonly unknown[]).includes(dock)) {
		throw new Error(`'${source}' sets 'subagents.herdrCore.dock' to '${String(dock)}'; use ${[...HERDR_CORE_DOCK_PLACES, "off"].map((place) => `'${place}'`).join(", ")}.`);
	}
	return { dock: dock as HerdrCoreDockPlace | "off" };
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

async function appDo(run: NonNullable<DockDeps["run"]>, env: NodeJS.ProcessEnv, command: string, payload: Record<string, unknown>): Promise<ReturnType<typeof appReply>> {
	return appReply(await run("herdr-app", ["do", command, JSON.stringify(payload)], { env, timeout: 10_000 }));
}

/** Retries an app action while the app's view lags the core; resolves with the last reply. */
async function appDoEventually(run: NonNullable<DockDeps["run"]>, env: NodeJS.ProcessEnv, sleep: NonNullable<DockDeps["sleep"]>, command: string, payload: Record<string, unknown>, retry: { attempts: number; intervalMs: number }): Promise<ReturnType<typeof appReply>> {
	let last: ReturnType<typeof appReply> = { ok: false, error: "" };
	for (let attempt = 1; attempt <= retry.attempts; attempt++) {
		last = await appDo(run, env, command, payload);
		if (last.ok || attempt === retry.attempts) return last;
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
 * `stack`: the first child goes right of the orchestrator's pane, each later one below the previous
 * docked sibling. The sequence focuses panes, so it saves the focused pane first and restores it after.
 */
async function dockStack(terminalId: string, anchor: { terminal: string }, run: NonNullable<DockDeps["run"]>, env: NodeJS.ProcessEnv, sleep: NonNullable<DockDeps["sleep"]>, retry: { attempts: number; intervalMs: number }): Promise<{ ok: true } | { ok: false; error: string }> {
	const status = appReply(await run("herdr-app", ["status"], { env, timeout: 10_000 }));
	const focused = status.ok ? (status.body as AppStatus).focused_pane : undefined;
	const anchorPane = await appDoEventually(run, env, sleep, "pane.focus", { terminal: anchor.terminal }, retry);
	if (!anchorPane.ok) return anchorPane;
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
				return { ok: true };
			}
		}
		// The previous sibling is gone (closed, or its pane lagged too long): start a new column at the anchor,
		// which must be focused again because the sequence above focused the missing sibling's pane slot.
		if (!(await appDoEventually(run, env, sleep, "pane.focus", { terminal: anchor.terminal }, retry)).ok) {
			if (focused) await appDo(run, env, "pane.focus", { pane: focused });
			return { ok: false, error: `could not focus the orchestrator pane for terminal '${anchor.terminal}'` };
		}
	}
	placed = await appDoEventually(run, env, sleep, "terminal.keep", { terminal: terminalId, place: "right" }, retry);
	if (!placed.ok) {
		if (focused) await appDo(run, env, "pane.focus", { pane: focused });
		return placed;
	}
	await appDoEventually(run, env, sleep, "pane.focus", { terminal: terminalId }, retry);
	stackTails.set(anchor.terminal, terminalId);
	if (focused) await appDo(run, env, "pane.focus", { pane: focused });
	return { ok: true };
}

/** The app's view of the core's terminals lags a new terminal by a moment; `terminal.keep` is idempotent, so a refused "no running terminal" is retried briefly. */
export const DOCK_RETRY = { attempts: 20, intervalMs: 250 } as const;

export interface DockDeps {
	env?: NodeJS.ProcessEnv;
	run?: typeof runBoundedCommand;
	sleep?: (ms: number) => Promise<void>;
	retry?: Partial<typeof DOCK_RETRY>;
	/** The orchestrator's terminal; `stack` anchors its column to this pane. */
	anchor?: { terminal: string };
}

export function isStackDock(place: HerdrCoreDockPlace): place is "stack" {
	return place === "stack";
}

/** Best-effort: the Herdr app CLI is optional, so a missing binary or a refused action is reported, never thrown. */
export async function dockHerdrCoreTerminal(terminalId: string, place: HerdrCoreDockPlace, deps: DockDeps = {}): Promise<{ ok: true } | { ok: false; error: string }> {
	const env = deps.env ?? process.env;
	const bin = env.HERDR_APP_BIN?.trim() || "herdr-app";
	const attempts = deps.retry?.attempts ?? DOCK_RETRY.attempts;
	const intervalMs = deps.retry?.intervalMs ?? DOCK_RETRY.intervalMs;
	const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const run = deps.run ?? runBoundedCommand;
	if (isStackDock(place)) {
		if (!deps.anchor) return { ok: false, error: 'dock: "stack" needs the orchestrator terminal to anchor to.' };
		// Serialized: a sequence that focuses panes must not interleave with another.
		const outcome = dockQueue.then(() => dockStack(terminalId, deps.anchor!, run, env, sleep, { attempts, intervalMs }));
		dockQueue = outcome.then(() => undefined, () => undefined);
		return outcome;
	}
	const { args } = dockCommand(place, terminalId);
	// The app focuses a pane as soon as it gives the terminal one. "peek" is an explicit look at the child, so it keeps
	// the focus; every other place hands the focus straight back to the pane the user was on, so keystrokes typed while
	// a child lands stay in the orchestrator. The hand-back happens once the pane exists, which leaves a window of
	// roughly 200 ms in which the child has the focus.
	const restoreFocus = place !== "peek" ? appReply(await run("herdr-app", ["status"], { env, timeout: 10_000 })) : undefined;
	const focused = restoreFocus?.ok ? (restoreFocus.body as AppStatus).focused_pane : undefined;
	const retry = { attempts, intervalMs };
	let last: { ok: false; error: string } = { ok: false, error: "" };
	for (let attempt = 1; attempt <= attempts; attempt++) {
		const result = await run(bin, args, { env, timeout: 10_000 });
		if (result.error) {
			return { ok: false, error: (result.error as NodeJS.ErrnoException).code === "ENOENT"
				? `The Herdr app CLI '${bin}' was not found. Set HERDR_APP_BIN or install Herdr.`
				: `Could not run '${bin}': ${result.error.message}` };
		}
		if (result.status === 0 && !/"error"/.test(result.stdout)) {
			// Wait for the pane to exist before restoring, or the app applies the new pane's focus after our restore.
			if (focused) await appDoEventually(run, env, sleep, "pane.focus", { terminal: terminalId }, retry);
			if (focused) await appDo(run, env, "pane.focus", { pane: focused });
			return { ok: true };
		}
		last = { ok: false, error: (result.stderr || result.stdout).trim().slice(0, 500) || `herdr-app exited with code ${result.status}.` };
		if (!/no running terminal/iu.test(last.error) || attempt === attempts) return last;
		await sleep(intervalMs);
	}
	return last;
}
