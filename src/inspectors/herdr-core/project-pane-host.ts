import * as path from "node:path";
import type { ProjectPaneErrorCode, ProjectPaneHost, ProjectPaneResult, ProjectPaneRuntime } from "../herdr/project-panes.ts";
import { formatShellCommand, shellFlavorFor } from "../shell-command.ts";
import { createHerdrCoreClient, type HerdrCoreClient, type HerdrCoreTerminal } from "./client.ts";

/** Label tying a Herdr Core terminal to the project it was opened for; a relabelled terminal is never adopted or closed. */
export const PROJECT_LABEL = "pi-subagents.project";

export function projectName(projectRoot: string): string {
	const base = path.basename(projectRoot).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24);
	return `pi-sub-project-${base || "root"}`;
}

const CODES: Record<string, ProjectPaneErrorCode> = {
	HC_UNAVAILABLE: "HERDR_UNAVAILABLE",
	NOT_FOUND: "NOT_FOUND",
	TIMEOUT: "TIMEOUT",
	HC_ERROR: "VALIDATION_ERROR",
};

function fail<T>(error: { code: string; message: string; details?: unknown }): ProjectPaneResult<T> {
	return { ok: false, error: { code: CODES[error.code] ?? "VALIDATION_ERROR", message: `Herdr Core: ${error.message}`, ...(error.details !== undefined ? { details: error.details } : {}) } };
}

function text(value: unknown): string | undefined {
	return typeof value === "string" && value ? value : undefined;
}

/** Pi reports `done` after a turn and `idle` at rest; both mean it is waiting for input, which is the only safe moment to close. */
export function herdrCoreAgentStatus(state: unknown): string {
	const value = text(state)?.toLowerCase();
	if (value === undefined) return "unknown";
	return value === "idle" || value === "done" ? "idle" : value;
}

export function herdrCoreProjectPaneRuntime(terminal: HerdrCoreTerminal): ProjectPaneRuntime | undefined {
	const paneId = text(terminal.address);
	if (!paneId) return undefined;
	const foreground = terminal.foreground as { cwd?: unknown } | undefined;
	const status = terminal.status;
	return {
		paneId,
		...(text(status?.app) ? { agent: text(status?.app) } : {}),
		agentStatus: herdrCoreAgentStatus(status?.state),
		...(text(terminal.cwd) ? { cwd: text(terminal.cwd) } : {}),
		...(text(foreground?.cwd) ? { foregroundCwd: text(foreground?.cwd) } : {}),
		...(text(terminal.title) ? { terminalTitle: text(terminal.title) } : {}),
	};
}

/** The Herdr Core host (the Herdr app 0.1.x and `hc`): project panes are terminals labelled for their project that outlive the Pi that opened them. */
export function createHerdrCoreProjectPaneHost(client: HerdrCoreClient = createHerdrCoreClient()): ProjectPaneHost {
	const inspect = async (paneId: string, signal?: AbortSignal): Promise<ProjectPaneResult<ProjectPaneRuntime>> => {
		const live = await client.run<HerdrCoreTerminal>(["get", paneId], { timeoutMs: 5_000, signal });
		if (!live.ok) return fail<ProjectPaneRuntime>(live.error);
		if (live.data.state === "finished") return { ok: false, error: { code: "PANE_GONE", message: `Herdr Core terminal '${paneId}' has finished.`, details: live.data } };
		const runtime = herdrCoreProjectPaneRuntime(live.data);
		if (!runtime || runtime.paneId !== paneId) return { ok: false, error: { code: "INVALID_PANE_RESPONSE", message: `Herdr Core terminal get returned no terminal runtime for '${paneId}'.`, details: live.data } };
		return { ok: true, data: runtime };
	};
	const close = async (paneId: string, signal?: AbortSignal): Promise<ProjectPaneResult<void>> => {
		const closed = await client.run(["kill", paneId], { timeoutMs: 10_000, signal });
		return closed.ok || closed.error.code === "NOT_FOUND" ? { ok: true, data: undefined } : fail<void>(closed.error);
	};
	return {
		name: "herdr-core",
		async detect(signal) {
			const version = await client.version({ timeoutMs: 3_000, signal });
			return version.ok ? { ok: true, data: version.data } : fail<string>(version.error);
		},
		inspect,
		close,
		async open(input) {
			const name = projectName(input.projectRoot);
			const command = displayCommand(input.command);
			const started = await client.run<HerdrCoreTerminal>([
				"run", "--bg",
				"--name", name,
				"--cwd", input.projectRoot,
				"--label", `${PROJECT_LABEL}=${input.projectRoot}`,
				// A project pane is a peer session, not a child of this Pi's turn; a note typed into the parent would land in the Pi TUI.
				"--outlive-parent", "--no-notify",
				"--", input.command.command, ...input.command.args,
			], { timeoutMs: 15_000, signal: input.signal });
			if (!started.ok) {
				// The name is taken when an earlier pane for this project is still live but its binding was lost. Adopt it only if it carries the project label.
				const kind = (started.error.details as { kind?: unknown } | undefined)?.kind;
				if (kind === "name_taken") {
					const existing = await client.run<HerdrCoreTerminal>(["get", name], { timeoutMs: 5_000, signal: input.signal });
					if (existing.ok && existing.data.labels?.[PROJECT_LABEL] === input.projectRoot && existing.data.state !== "finished") {
						return { ok: true, data: { paneId: String(existing.data.address), focused: false, command } };
					}
				}
				return fail(started.error);
			}
			const paneId = text(started.data.address);
			if (!paneId) {
				await close(String(started.data.name ?? name));
				return { ok: false, error: { code: "INVALID_PANE_RESPONSE", message: "Herdr Core run returned no terminal address.", details: started.data } };
			}
			return { ok: true, data: { paneId, focused: false, command } };
		},
		async focus(paneId) {
			return { ok: false, error: { code: "PANE_FOCUS_UNSUPPORTED", message: `Herdr Core has no focus command for terminal '${paneId}'. Select it in Herdr.` } };
		},
	};
}

function displayCommand(command: { command: string; args: string[] }): string {
	return formatShellCommand(command.command, command.args, process.platform, shellFlavorFor(process.platform, process.env.SHELL));
}
