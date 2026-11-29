import { closeHerdrCoreInspector, openHerdrCoreInspector, readHerdrCoreInspectorBindingForTarget, statusHerdrCoreInspector } from "./actions.ts";
import { createHerdrCoreClient, herdrCoreEnv, type HerdrCoreClient } from "./client.ts";
import type { InspectorPlugin } from "../types.ts";

export interface HerdrCorePluginDeps {
	platform?: NodeJS.Platform;
	client?: HerdrCoreClient;
}

/** Herdr Core (`hc`) and the Herdr app built on it: HC_TERMINAL_ID and HC_TERMINAL_SOCKET are set in every terminal it runs. */
export function createHerdrCoreInspectorPlugin(deps: HerdrCorePluginDeps = {}): InspectorPlugin {
	const platform = deps.platform ?? process.platform;
	const client = deps.client ?? createHerdrCoreClient();
	return {
		name: "herdr-core",
		available: (context) => platform !== "win32" && herdrCoreEnv(context.env) !== undefined,
		owns: (context) => readHerdrCoreInspectorBindingForTarget(context.target) !== undefined,
		open: (context, launch) => openHerdrCoreInspector(context, launch, client),
		status: (context) => statusHerdrCoreInspector(context, client),
		close: (context) => closeHerdrCoreInspector(context, client),
	};
}
