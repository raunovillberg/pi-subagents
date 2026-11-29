import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir, getProjectConfigDir } from "../../shared/utils.ts";
import { runBoundedCommand } from "./herdr-connection.ts";

/** Where the Herdr app shows a placed child: a split of the focused pane, a tab, or a transient peek overlay. */
export const HERDR_CORE_DOCK_PLACES = ["right", "down", "tab", "peek"] as const;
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

export function dockCommand(place: HerdrCoreDockPlace, terminalId: string): { args: string[] } {
	const payload = place === "right" || place === "down" ? { terminal: terminalId, place } : { terminal: terminalId };
	const action = place === "peek" ? "terminal.peek" : "terminal.keep";
	return { args: ["do", action, JSON.stringify(payload)] };
}

/** The app's view of the core's terminals lags a new terminal by a moment; `terminal.keep` is idempotent, so a refused "no running terminal" is retried briefly. */
export const DOCK_RETRY = { attempts: 20, intervalMs: 250 } as const;

export interface DockDeps {
	env?: NodeJS.ProcessEnv;
	run?: typeof runBoundedCommand;
	sleep?: (ms: number) => Promise<void>;
	retry?: Partial<typeof DOCK_RETRY>;
}

/** Best-effort: the Herdr app CLI is optional, so a missing binary or a refused action is reported, never thrown. */
export async function dockHerdrCoreTerminal(terminalId: string, place: HerdrCoreDockPlace, deps: DockDeps = {}): Promise<{ ok: true } | { ok: false; error: string }> {
	const env = deps.env ?? process.env;
	const bin = env.HERDR_APP_BIN?.trim() || "herdr-app";
	const { args } = dockCommand(place, terminalId);
	const run = deps.run ?? runBoundedCommand;
	const attempts = deps.retry?.attempts ?? DOCK_RETRY.attempts;
	const intervalMs = deps.retry?.intervalMs ?? DOCK_RETRY.intervalMs;
	const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	let last: { ok: false; error: string } = { ok: false, error: "" };
	for (let attempt = 1; attempt <= attempts; attempt++) {
		const result = await run(bin, args, { env, timeout: 10_000 });
		if (result.error) {
			return { ok: false, error: (result.error as NodeJS.ErrnoException).code === "ENOENT"
				? `The Herdr app CLI '${bin}' was not found. Set HERDR_APP_BIN or install Herdr.`
				: `Could not run '${bin}': ${result.error.message}` };
		}
		if (result.status === 0 && !/"error"/.test(result.stdout)) return { ok: true };
		last = { ok: false, error: (result.stderr || result.stdout).trim().slice(0, 500) || `herdr-app exited with code ${result.status}.` };
		if (!/no running terminal/iu.test(last.error) || attempt === attempts) return last;
		await sleep(intervalMs);
	}
	return last;
}
