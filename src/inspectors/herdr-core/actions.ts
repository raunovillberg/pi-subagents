import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { writeAtomicJson } from "../../shared/atomic-json.ts";
import type { Details } from "../../shared/types.ts";
import type { InspectorContext, InspectorLaunch, InspectorTarget } from "../types.ts";
import type { HerdrCoreClient, HerdrCoreErrorCode, HerdrCoreResult, HerdrCoreTerminal } from "./client.ts";

export interface HerdrCoreInspectorBinding {
	schemaVersion: 1;
	kind: "herdr-core-inspector";
	runId: string;
	asyncDir: string;
	childIndex?: number;
	/** The Herdr Core terminal (`t7`) running the inspector; a child of the terminal this Pi runs in. */
	terminalId: string;
	parentTerminal: string;
	openedAt: string;
	hcVersion?: string;
	missionId?: string;
	missionPath?: string;
	command: string;
}

/** Label that marks a Herdr Core terminal as this run's inspector; status and close never act on a terminal without it. */
export const INSPECTOR_LABEL = "pi-subagents.inspector";
const RUN_LABEL = "pi-subagents.run";

export function bindingPath(asyncDir: string, index?: number): string {
	return path.join(asyncDir, "inspectors", `herdr-core${index === undefined ? "" : `-${index}`}.json`);
}

function parse(value: unknown): HerdrCoreInspectorBinding | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const binding = value as Partial<HerdrCoreInspectorBinding>;
	if (binding.schemaVersion !== 1
		|| binding.kind !== "herdr-core-inspector"
		|| (binding.childIndex !== undefined && (!Number.isInteger(binding.childIndex) || binding.childIndex < 0))
		|| typeof binding.runId !== "string"
		|| typeof binding.asyncDir !== "string"
		|| typeof binding.terminalId !== "string"
		|| typeof binding.parentTerminal !== "string"
		|| typeof binding.openedAt !== "string"
		|| typeof binding.command !== "string") return undefined;
	return binding as HerdrCoreInspectorBinding;
}

export function readHerdrCoreInspectorBinding(asyncDir: string, index?: number): HerdrCoreInspectorBinding | undefined {
	try {
		return parse(JSON.parse(fs.readFileSync(bindingPath(asyncDir, index), "utf8")));
	} catch {
		return undefined;
	}
}

export function readHerdrCoreInspectorBindingForTarget(target: InspectorTarget): HerdrCoreInspectorBinding | undefined {
	const binding = readHerdrCoreInspectorBinding(target.asyncDir, target.index);
	if (!binding || binding.runId !== target.runId || binding.childIndex !== target.index) return undefined;
	try {
		if (fs.realpathSync(binding.asyncDir) !== fs.realpathSync(target.asyncDir)) return undefined;
	} catch {
		return undefined;
	}
	return binding;
}

function result(text: string, isError = false): AgentToolResult<Details> {
	return {
		content: [{ type: "text", text }],
		...(isError ? { isError: true } : {}),
		details: { mode: "management", results: [] },
	};
}

function errorText(input: { code: HerdrCoreErrorCode; message: string }): string {
	return `Herdr Core inspector error (${input.code}): ${input.message}`;
}

/** Terminal names accept 1-32 of `a-z 0-9 - _` and must be unique among live terminals. */
export function inspectorName(runId: string, index?: number): string {
	const safe = runId.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 12) || "run";
	return `pi-sub-insp-${safe}${index === undefined ? "" : `-${index}`}`;
}

type TerminalProbe =
	| { state: "alive" }
	| { state: "gone" }
	| { state: "stale" }
	| { state: "error"; error: { code: HerdrCoreErrorCode; message: string } };

/** The terminal is ours only while it still carries this run's inspector label; addresses can be reused, labels cannot be forged by a stale binding. */
async function probeTerminal(client: HerdrCoreClient, binding: HerdrCoreInspectorBinding, signal?: AbortSignal): Promise<TerminalProbe> {
	const probe: HerdrCoreResult<HerdrCoreTerminal> = await client.run(["get", binding.terminalId], { timeoutMs: 5_000, signal });
	if (!probe.ok) return probe.error.code === "NOT_FOUND" ? { state: "gone" } : { state: "error", error: probe.error };
	if (probe.data.address !== binding.terminalId) return { state: "gone" };
	if (probe.data.state === "finished") return { state: "gone" };
	if (probe.data.labels?.[INSPECTOR_LABEL] !== binding.runId) return { state: "stale" };
	return { state: "alive" };
}

export async function openHerdrCoreInspector(
	context: InspectorContext,
	launch: InspectorLaunch,
	client: HerdrCoreClient,
): Promise<AgentToolResult<Details>> {
	const detected = await client.version({ timeoutMs: 3_000, signal: context.signal });
	if (!detected.ok) return result(errorText(detected.error), true);
	const existing = readHerdrCoreInspectorBindingForTarget(context.target);
	if (existing) {
		const probe = await probeTerminal(client, existing, context.signal);
		if (probe.state === "alive") {
			return result(`Herdr Core inspector terminal ${existing.terminalId} is already open for async run ${context.target.runId}. Select it in Herdr to view it.`);
		}
		// A gone or stale binding falls through to a fresh terminal; other failures must not open a duplicate.
		if (probe.state === "error") return result(errorText(probe.error), true);
	}
	const parentTerminal = context.env.HC_TERMINAL_ID?.trim();
	if (!parentTerminal) return result(errorText({ code: "HC_UNAVAILABLE", message: "HC_TERMINAL_ID is not set; Herdr Core did not identify this Pi's terminal." }), true);
	const started = await client.run<HerdrCoreTerminal>([
		"run", "--bg",
		"--name", inspectorName(context.target.runId, context.target.index),
		"--cwd", context.target.status.cwd ?? context.cwd,
		"--label", `${INSPECTOR_LABEL}=${context.target.runId}`,
		"--label", `${RUN_LABEL}=${context.target.runId}`,
		// The parent is this Pi's own terminal; a note typed into it would land in the Pi TUI.
		"--no-notify",
		"--", launch.executable, ...launch.argv,
	], { timeoutMs: 15_000, signal: context.signal });
	if (!started.ok) return result(errorText(started.error), true);
	const terminalId = started.data.address;
	if (typeof terminalId !== "string" || !terminalId) return result(errorText({ code: "HC_ERROR", message: "hc run returned no terminal address." }), true);
	if (context.signal?.aborted) {
		await client.run(["kill", terminalId], { timeoutMs: 5_000 });
		return result(errorText({ code: "TIMEOUT", message: "Herdr Core inspector open was aborted." }), true);
	}
	const binding: HerdrCoreInspectorBinding = {
		schemaVersion: 1,
		kind: "herdr-core-inspector",
		runId: context.target.runId,
		asyncDir: context.target.asyncDir,
		...(context.target.index === undefined ? {} : { childIndex: context.target.index }),
		terminalId,
		parentTerminal,
		openedAt: (context.now?.() ?? new Date()).toISOString(),
		hcVersion: detected.data || undefined,
		...(launch.mission ? { missionId: launch.mission.id, missionPath: launch.mission.path } : {}),
		command: launch.displayCommand,
	};
	try {
		writeAtomicJson(bindingPath(context.target.asyncDir, context.target.index), binding);
	} catch (error) {
		// Without a binding, status and close cannot find the terminal, so remove it before reporting the failure.
		await client.run(["kill", terminalId], { timeoutMs: 5_000 });
		throw error;
	}
	return result(`Opened read-only Herdr Core inspector terminal ${terminalId} for async run ${context.target.runId}, as a child of terminal ${parentTerminal}. Closing the terminal does not stop the run.\nControls inside the terminal: steer <message>, stop, status.`);
}

export async function statusHerdrCoreInspector(context: InspectorContext, client: HerdrCoreClient): Promise<AgentToolResult<Details>> {
	const binding = readHerdrCoreInspectorBindingForTarget(context.target);
	if (!binding) {
		return result(`No Herdr Core inspector binding exists for async run ${context.target.runId}${context.target.index === undefined ? "" : ` child ${context.target.index}`}.`);
	}
	const label = context.target.index === undefined ? "" : ` child ${context.target.index}`;
	const probe = await probeTerminal(client, binding, context.signal);
	if (probe.state === "error") return result(errorText(probe.error), true);
	if (probe.state === "stale") {
		return result(`Herdr Core terminal ${binding.terminalId} (run ${context.target.runId}${label}) is live but does not carry this run's inspector label; it may belong to other work.\nBinding: ${bindingPath(context.target.asyncDir, context.target.index)}\nRun state remains authoritative: ${context.target.status.state}.`);
	}
	if (probe.state === "gone") {
		return result(`Herdr Core inspector terminal ${binding.terminalId} (run ${context.target.runId}${label}) no longer exists.\nBinding: ${bindingPath(context.target.asyncDir, context.target.index)}\nRun state remains authoritative: ${context.target.status.state}.`);
	}
	return result(`Herdr Core inspector terminal ${binding.terminalId} is open for async run ${context.target.runId}${label}.\nRun state: ${context.target.status.state}\nBinding: ${bindingPath(context.target.asyncDir, context.target.index)}`);
}

export async function closeHerdrCoreInspector(context: InspectorContext, client: HerdrCoreClient): Promise<AgentToolResult<Details>> {
	const binding = readHerdrCoreInspectorBindingForTarget(context.target);
	if (!binding) return result(`No Herdr Core inspector binding exists for async run ${context.target.runId}.`);
	const probe = await probeTerminal(client, binding, context.signal);
	if (probe.state === "error") return result(errorText(probe.error), true);
	if (probe.state === "stale") {
		fs.rmSync(bindingPath(context.target.asyncDir, context.target.index), { force: true });
		return result(`Herdr Core terminal ${binding.terminalId} does not carry this run's inspector label; removed the stale binding without killing the terminal.`);
	}
	if (probe.state === "alive") {
		const closed = await client.run(["kill", binding.terminalId], { timeoutMs: 10_000, signal: context.signal });
		if (!closed.ok && closed.error.code !== "NOT_FOUND") return result(errorText(closed.error), true);
	}
	fs.rmSync(bindingPath(context.target.asyncDir, context.target.index), { force: true });
	return result(`Closed Herdr Core inspector terminal ${binding.terminalId} for async run ${context.target.runId}. The subagent run was not stopped.`);
}
