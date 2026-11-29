import { execFile } from "node:child_process";
import * as path from "node:path";

export type HerdrCoreErrorCode =
	| "HC_UNAVAILABLE"
	| "HC_ERROR"
	| "NOT_FOUND"
	| "TIMEOUT";

export type HerdrCoreResult<T> =
	| { ok: true; data: T }
	| { ok: false; error: { code: HerdrCoreErrorCode; message: string; details?: unknown } };

/** Every `hc --json` reply is one JSON document; failures use `{"error":{"kind","message","hint"}}`. */
export interface HerdrCoreClient {
	run<T = Record<string, unknown>>(args: string[], options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<HerdrCoreResult<T>>;
	/** `hc --version` prints plain text and ignores `--json`. */
	version(options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<HerdrCoreResult<string>>;
}

type ExecHc = (
	file: string,
	args: readonly string[],
	options: { timeout: number; signal?: AbortSignal },
	callback: (error: Error | null, stdout: string, stderr?: string) => void,
) => unknown;

function error(code: HerdrCoreErrorCode, message: string, details?: unknown): HerdrCoreResult<never> {
	return { ok: false, error: { code, message, ...(details !== undefined ? { details } : {}) } };
}

export function normalizeHerdrCoreKind(kind: unknown, fallback: HerdrCoreErrorCode = "HC_ERROR"): HerdrCoreErrorCode {
	const value = String(kind ?? "").toLowerCase();
	if (value.includes("not_found") || value.includes("not-found") || value.includes("no_such")) return "NOT_FOUND";
	if (value.includes("timeout") || value.includes("timed_out")) return "TIMEOUT";
	return fallback;
}

export function createHerdrCoreClient(options: { bin?: string; env?: NodeJS.ProcessEnv; exec?: ExecHc } = {}): HerdrCoreClient {
	const bin = options.bin ?? options.env?.HC_BIN ?? "hc";
	const execImpl = options.exec ?? execFile;
	return {
		version(runOptions: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<HerdrCoreResult<string>> {
			return new Promise((resolve) => {
				let settled = false;
				const finish = (value: HerdrCoreResult<string>) => {
					if (settled) return;
					settled = true;
					resolve(value);
				};
				if (runOptions.signal?.aborted) {
					finish(error("TIMEOUT", "hc --version was aborted."));
					return;
				}
				execImpl(bin, ["--version"], { timeout: runOptions.timeoutMs ?? 3_000 }, (execError, stdout) => {
					if (execError) {
						finish(error((execError as NodeJS.ErrnoException).code === "ENOENT" ? "HC_UNAVAILABLE" : "HC_ERROR", `Herdr Core CLI '${bin}' could not report its version.`));
						return;
					}
					finish({ ok: true, data: stdout.trim() });
				});
			});
		},
		run<T>(args: string[], runOptions: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<HerdrCoreResult<T>> {
			return new Promise((resolve) => {
				let settled = false;
				const abort = () => finish(error("TIMEOUT", `hc command '${args.join(" ")}' was aborted.`));
				const finish = (result: HerdrCoreResult<T>) => {
					if (settled) return;
					settled = true;
					runOptions.signal?.removeEventListener("abort", abort);
					resolve(result);
				};
				if (runOptions.signal?.aborted) {
					abort();
					return;
				}
				runOptions.signal?.addEventListener("abort", abort, { once: true });
				execImpl(bin, ["--json", ...args], { timeout: runOptions.timeoutMs ?? 10_000, signal: runOptions.signal }, (execError, stdout, stderr) => {
					if (execError) {
						const failure = execError as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
						if (failure.code === "ENOENT") {
							finish(error("HC_UNAVAILABLE", `Herdr Core CLI '${bin}' is not on PATH. Install herdr-core or set HC_BIN.`));
							return;
						}
						if (failure.killed === true || failure.signal) {
							finish(error("TIMEOUT", `hc command '${args.join(" ")}' timed out.`));
							return;
						}
						const parsed = parseJson(stdout) ?? parseJson(stderr);
						const envelope = parsed?.error as { kind?: unknown; message?: unknown } | undefined;
						if (envelope && typeof envelope === "object") {
							finish(error(normalizeHerdrCoreKind(envelope.kind), String(envelope.message ?? "hc command failed."), envelope));
							return;
						}
						const text = [stderr, stdout, execError.message].flatMap((value) => (value ?? "").split(/\r?\n/)).map((line) => line.trim()).find((line) => line && !line.startsWith("Command failed:"));
						finish(error("HC_ERROR", text ?? `hc exited with code ${failure.code ?? "unknown"}.`));
						return;
					}
					const parsed = parseJson(stdout);
					if (parsed === undefined) {
						finish(error("HC_ERROR", `hc command '${args.join(" ")}' returned no JSON.`));
						return;
					}
					const envelope = parsed.error as { kind?: unknown; message?: unknown } | undefined;
					if (envelope && typeof envelope === "object") {
						finish(error(normalizeHerdrCoreKind(envelope.kind), String(envelope.message ?? "hc command failed."), envelope));
						return;
					}
					finish({ ok: true, data: parsed as T });
				});
			});
		},
	};
}

function parseJson(value: string | undefined): Record<string, unknown> | undefined {
	const trimmed = (value ?? "").trim();
	if (!trimmed) return undefined;
	try {
		const parsed = JSON.parse(trimmed) as unknown;
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
	} catch {
		return undefined;
	}
}

/** `hc` writes to the core socket named by HC_TERMINAL_SOCKET; the id names the terminal this Pi runs in. */
export function herdrCoreEnv(env: NodeJS.ProcessEnv): { terminalId: string; socket: string } | undefined {
	const terminalId = env.HC_TERMINAL_ID?.trim();
	const socket = env.HC_TERMINAL_SOCKET?.trim();
	if (!terminalId || !socket || !path.isAbsolute(socket)) return undefined;
	return { terminalId, socket };
}

export interface HerdrCoreTerminal {
	address?: unknown;
	name?: unknown;
	parent?: unknown;
	state?: unknown;
	status?: { app?: unknown; state?: unknown } | null;
	cwd?: unknown;
	title?: unknown;
	foreground?: { cwd?: unknown } | null;
	labels?: Record<string, unknown>;
}
