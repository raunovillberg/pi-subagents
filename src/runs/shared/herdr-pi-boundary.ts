import type { ThinkingLevel } from "../../shared/thinking-ceiling.ts";
import { parseThinkingLevel } from "../../shared/thinking-ceiling.ts";
import { parseSubagentCapabilityCeiling, type ResolvedSubagentCapabilityCeiling } from "./capability-ceiling.ts";
import type { ChildNestedParent, ChildNestedRoute, ChildRuntimeConfig } from "./child-runtime-config.ts";
import { isSafeNestedPathId, MAX_NESTED_PATH_ENTRIES, type NestedPathEntry } from "./nested-path.ts";
import { validateRunFanoutBudgetDescriptor } from "./run-fanout-budget.ts";
import type { RunFanoutBudgetDescriptor } from "../../shared/types.ts";

/**
 * The nesting contract of a placed fan-out child: the parts of its launcher's child runtime that a headless child
 * inherits (see InheritedChildRuntime), minus the two that do not travel this way — the tree pool, which is its own
 * bridge resource, and required extensions, which a pane cannot receive. Only ever sent to a pane on this machine:
 * the nested route's sink, control inbox and fan-out budget are local paths, and the root's registry is local.
 */
export interface PlacedPiBoundary {
	depth: number;
	maxDepth?: number;
	nestedRoute?: ChildNestedRoute;
	nestedParent?: ChildNestedParent;
	capabilityCeiling?: ResolvedSubagentCapabilityCeiling;
	thinkingCeiling?: ThinkingLevel;
	runFanoutBudget?: RunFanoutBudgetDescriptor;
	/** This run's index among its launcher's children and the launcher's session: nested bookkeeping keys on them. */
	childIndex?: number;
	orchestratorSessionId?: string;
	/** The supervisor channel this run's own requests and its children's go through; a local directory. */
	supervisorChannelDir?: string;
}

const MAX_DEPTH = 64, MAX_ID_LENGTH = 256, MAX_PATH_LENGTH = 4096;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
function integerAtLeast(value: unknown, field: string, minimum: number, maximum = Number.MAX_SAFE_INTEGER): number {
	if (!Number.isInteger(value) || (value as number) < minimum || (value as number) > maximum) throw new Error(`Placed child boundary: '${field}' must be an integer from ${minimum} to ${maximum}.`);
	return value as number;
}
function text(value: unknown, field: string, maximum = MAX_ID_LENGTH): string {
	if (typeof value !== "string" || value.length === 0 || value.length > maximum || value.includes("\0")) throw new Error(`Placed child boundary: '${field}' must be a non-empty string of at most ${maximum} characters.`);
	return value;
}
function localPath(value: unknown, field: string): string {
	const path = text(value, field, MAX_PATH_LENGTH);
	if (!path.startsWith("/") || path.split("/").includes("..")) throw new Error(`Placed child boundary: '${field}' must be an absolute local path without '..'.`);
	return path;
}
function onlyKeys(record: Record<string, unknown>, allowed: readonly string[]): void {
	const unknown = Object.keys(record).filter((key) => !allowed.includes(key));
	if (unknown.length) throw new Error(`Placed child boundary: unknown field(s) ${unknown.map((key) => `'${key}'`).join(", ")}.`);
}

function parseNestedRoute(value: unknown): ChildNestedRoute {
	if (!isRecord(value)) throw new Error("Placed child boundary: 'nestedRoute' must be an object.");
	onlyKeys(value, ["rootRunId", "eventSink", "controlInbox", "capabilityToken"]);
	return { rootRunId: text(value.rootRunId, "nestedRoute.rootRunId"), eventSink: localPath(value.eventSink, "nestedRoute.eventSink"), controlInbox: localPath(value.controlInbox, "nestedRoute.controlInbox"), capabilityToken: text(value.capabilityToken, "nestedRoute.capabilityToken") };
}

function parseNestedPath(value: unknown): NestedPathEntry[] {
	if (!Array.isArray(value) || value.length > MAX_NESTED_PATH_ENTRIES) throw new Error(`Placed child boundary: 'nestedParent.path' must be an array of at most ${MAX_NESTED_PATH_ENTRIES} entries.`);
	return value.map((entry) => {
		if (!isRecord(entry) || !isSafeNestedPathId(entry.runId)) throw new Error("Placed child boundary: every 'nestedParent.path' entry needs a safe 'runId'.");
		if (entry.stepIndex !== undefined) integerAtLeast(entry.stepIndex, "nestedParent.path.stepIndex", 0);
		if (entry.agent !== undefined) text(entry.agent, "nestedParent.path.agent", 128);
		return { runId: entry.runId, ...(entry.stepIndex !== undefined ? { stepIndex: entry.stepIndex as number } : {}), ...(entry.agent !== undefined ? { agent: entry.agent as string } : {}) };
	});
}

function parseNestedParent(value: unknown): ChildNestedParent {
	if (!isRecord(value)) throw new Error("Placed child boundary: 'nestedParent' must be an object.");
	onlyKeys(value, ["parentRunId", "parentChildIndex", "depth", "path"]);
	if (value.parentChildIndex !== undefined) integerAtLeast(value.parentChildIndex, "nestedParent.parentChildIndex", 0);
	return { parentRunId: text(value.parentRunId, "nestedParent.parentRunId"), ...(value.parentChildIndex !== undefined ? { parentChildIndex: value.parentChildIndex as number } : {}), depth: integerAtLeast(value.depth, "nestedParent.depth", 1, MAX_DEPTH), path: parseNestedPath(value.path) };
}

/** The bridge side: a boundary as it arrived over the socket, checked field by field. Anything else ends the pane. */
export function parsePlacedPiBoundary(value: unknown): PlacedPiBoundary {
	if (!isRecord(value)) throw new Error("Placed child boundary: expected an object.");
	onlyKeys(value, ["depth", "maxDepth", "nestedRoute", "nestedParent", "capabilityCeiling", "thinkingCeiling", "runFanoutBudget", "childIndex", "orchestratorSessionId", "supervisorChannelDir"]);
	const depth = integerAtLeast(value.depth, "depth", 1, MAX_DEPTH);
	return {
		depth,
		...(value.maxDepth !== undefined ? { maxDepth: integerAtLeast(value.maxDepth, "maxDepth", depth, MAX_DEPTH) } : {}),
		...(value.nestedRoute !== undefined ? { nestedRoute: parseNestedRoute(value.nestedRoute) } : {}),
		...(value.nestedParent !== undefined ? { nestedParent: parseNestedParent(value.nestedParent) } : {}),
		...(value.capabilityCeiling !== undefined ? { capabilityCeiling: parseSubagentCapabilityCeiling(value.capabilityCeiling, "placed child capability ceiling") } : {}),
		...(value.thinkingCeiling !== undefined ? { thinkingCeiling: parseThinkingLevel(value.thinkingCeiling, "placed child thinking ceiling") } : {}),
		...(value.runFanoutBudget !== undefined ? { runFanoutBudget: validateRunFanoutBudgetDescriptor(value.runFanoutBudget) } : {}),
		...(value.childIndex !== undefined ? { childIndex: integerAtLeast(value.childIndex, "childIndex", 0) } : {}),
		...(value.orchestratorSessionId !== undefined ? { orchestratorSessionId: text(value.orchestratorSessionId, "orchestratorSessionId") } : {}),
		...(value.supervisorChannelDir !== undefined ? { supervisorChannelDir: localPath(value.supervisorChannelDir, "supervisorChannelDir") } : {}),
	};
}

/** The launcher side: a fan-out child's runtime as the boundary its pane receives. */
export function placedPiBoundaryOf(runtime: ChildRuntimeConfig): PlacedPiBoundary {
	return {
		depth: runtime.depth,
		...(runtime.maxDepth !== undefined ? { maxDepth: runtime.maxDepth } : {}),
		...(runtime.nestedRoute ? { nestedRoute: runtime.nestedRoute } : {}),
		...(runtime.nestedParent ? { nestedParent: runtime.nestedParent } : {}),
		...(runtime.capabilityCeiling ? { capabilityCeiling: runtime.capabilityCeiling } : {}),
		...(runtime.thinkingCeiling ? { thinkingCeiling: runtime.thinkingCeiling } : {}),
		...(runtime.runFanoutBudget ? { runFanoutBudget: runtime.runFanoutBudget } : {}),
		...(runtime.childIndex !== undefined ? { childIndex: runtime.childIndex } : {}),
		...(runtime.orchestratorSessionId ? { orchestratorSessionId: runtime.orchestratorSessionId } : {}),
		...(runtime.supervisorChannelDir ? { supervisorChannelDir: runtime.supervisorChannelDir } : {}),
	};
}

/**
 * The pane's child runtime: the fan-out child it is, running as the run its launcher claimed a tree slot for (the
 * claim is keyed by that id, so the pane attaches to it instead of taking a second slot).
 */
export function placedFanoutChildRuntime(input: { boundary: PlacedPiBoundary; runId: string; agent: string; cwd: string; treeConcurrency?: ChildRuntimeConfig["treeConcurrency"] }): ChildRuntimeConfig {
	const { orchestratorSessionId, supervisorChannelDir, ...inherited } = input.boundary;
	return {
		cwd: input.cwd, runId: input.runId, agent: input.agent, fanoutChild: true, fast: false, ...inherited,
		...(orchestratorSessionId ? { orchestratorSessionId, parentSessionId: orchestratorSessionId } : {}),
		...(supervisorChannelDir ? { supervisorChannelDir } : {}),
		...(input.treeConcurrency ? { treeConcurrency: input.treeConcurrency } : {}),
	};
}

/** The run id a launcher claims a tree slot under; a pane attaches to that claim. Only an id that is also a safe claim file name travels. */
export function parsePlacedTreeSlotRunId(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,128}$/u.test(value)) throw new Error("Placed child tree slot run id is invalid.");
	return value;
}
