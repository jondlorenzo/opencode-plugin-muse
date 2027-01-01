import { readdirSync, readFileSync, statSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, win32 } from "node:path";
import * as sdk from "@muse-code/sdk";
import {
  MspError,
  spawnMspConnection,
  type Connection,
  type FingerprintWarning,
  type MuseServeChild,
  type ProcessExit,
  type SpawnedMspConnection,
} from "@muse-code/sdk";
import { envWithoutMetaApiKey } from "./child-env.js";
import { HostAdmission } from "./admission.js";
import { packageVersion } from "./version.js";

export { MspError };

/** Match local admission refusals by both code and kind. */
export function admissionRefusal(error: unknown): error is MspError {
  return error instanceof MspError && (
    (error.code === -32031 && error.kind === "backpressured") ||
    (error.code === -32001 && error.kind === "overloaded")
  );
}

/** The SDK chooses eligible refusals, attempt count and command identity.
 * Its public delay hook lets cancellation stop retries during backoff.
 * It cannot withdraw a frame already queued inside the SDK. */
export function commandOptions(
  commandId: string, signal: AbortSignal, admission?: HostAdmission, onRefusal?: () => void,
) {
  return {
    commandId,
    async retryDelay(attempt: number, error: MspError) {
      onRefusal?.();
      if (error.code === -32031 && error.kind === "backpressured") admission?.observe(error.data.capacity);
      if (signal.aborted) throw error;
      const ceiling = Math.min(2000, 50 * 2 ** (attempt - 1));
      await new Promise(resolve => setTimeout(resolve, Math.floor(Math.random() * (ceiling + 1))));
      if (signal.aborted) throw error;
    },
  };
}

/** SDK 1.5.5 also exports a write-time check for its approval client. This
 * extra protection is optional: a future SDK may remove both symbols.
 * Keep the public cancellation, backoff and late-receipt paths independent. */
export async function sendTurn(
  connection: Pick<Connection, "command">,
  method: "turn/start" | "turn/steer",
  params: Record<string, unknown>,
  commandId: string,
  signal: AbortSignal,
  admission?: HostAdmission,
  onSubmission?: (possible: boolean) => void,
): Promise<Record<string, unknown>> {
  signal.throwIfAborted();
  if (connection instanceof sdk.Connection &&
      typeof sdk.commandWhileCurrent === "symbol" && typeof sdk.commandDropped === "symbol" &&
      typeof connection[sdk.commandWhileCurrent] === "function") {
    const options = commandOptions(commandId, signal, admission, () => onSubmission?.(false));
    const result = await connection[sdk.commandWhileCurrent](method, params, () => {
      if (signal.aborted) return false;
      onSubmission?.(true);
      return true;
    }, options);
    if (result === sdk.commandDropped) throw signal.reason ?? new Error("Muse command withdrawn");
    return result;
  }
  // With public command() the write boundary is opaque, including retries.
  onSubmission?.(true);
  return connection.command(method, params, commandOptions(commandId, signal, admission));
}

/** Suffix Muse appends to a model id to select its contributor variant. */
export const CONTRIBUTOR_SUFFIX = "-contributor";

/** One row of Muse's on-disk model catalog, which keeps hidden rows. */
export interface CatalogRow {
  readonly model_id: string;
  readonly display_label: string | null;
  readonly description?: string | null;
}

/**
 * Append the hidden contributor variants to the visible catalog rows.
 *
 * `model/list` serves visible rows only, so contributor variants have to be
 * recovered from the on-disk catalog. A contributor row with no visible base
 * row contributes nothing: the base supplies the context/output limits and the
 * reasoning-effort variants.
 */
export function contributorModelEntries(
  visible: ReadonlyArray<Record<string, unknown>>,
  contributors: ReadonlyArray<CatalogRow>,
): Array<Record<string, unknown>> {
  const byId = new Map(visible.map((model) => [String(model.modelId), model]));
  const entries: Array<Record<string, unknown>> = [];
  for (const row of contributors) {
    if (!row.model_id.endsWith(CONTRIBUTOR_SUFFIX)) continue;
    const base = byId.get(row.model_id.slice(0, -CONTRIBUTOR_SUFFIX.length));
    if (base === undefined) continue;
    entries.push({
      ...base,
      modelId: row.model_id,
      displayLabel: row.display_label ?? row.model_id,
      ...(row.description == null ? {} : { description: row.description }),
    });
  }
  return entries;
}

/**
 * Read the plugin's Contributor mode switch.
 *
 * Muse documents its own override as `MUSE_CONTRIBUTOR_MODE=1|0`; the plugin
 * reuses the name, so a user following Meta's docs must not silently get the
 * opposite of what they asked for. `1`, `true`, and `on` are on; anything else,
 * including absent and unparseable values, stays off (the privacy-safe default).
 */
export function contributorModeFromEnv(value: string | undefined): "on" | "off" {
  switch (value?.trim().toLowerCase()) {
    case "1":
    case "true":
    case "on":
      return "on";
    default:
      return "off";
  }
}

/**
 * Read `MUSE_HOST_SESSION_LOG`. Returns `undefined` for absent or unparseable
 * values, so the caller can fall through instead of guessing.
 */
export function sessionLogFromEnv(value: string | undefined): boolean | undefined {
  switch (value?.trim().toLowerCase()) {
    case "1":
    case "true":
    case "on":
    case "yes":
      return true;
    case "0":
    case "false":
    case "off":
    case "no":
      return false;
    default:
      return undefined;
  }
}

export interface SessionLogResolution {
  readonly enabled: boolean;
  /** Which input decided it, for the startup line. */
  readonly source: "env" | "option" | "default";
  /** Inputs that were present but unusable; each is ignored, not obeyed. */
  readonly warnings: readonly string[];
}

/**
 * Resolve the session-log switch.
 *
 * `MUSE_HOST_SESSION_LOG` wins, then `plugins[].options.sessionLog`, then on
 * (Muse's default, so unset changes nothing). The environment wins because a
 * project config entry naming this package replaces plugin options wholesale:
 * with the option alone, a repo file carrying `{}` would silently turn the
 * durable transcript back on. An unusable value is ignored and reported, never
 * coerced.
 */
export function resolveSessionLog(
  options: { readonly sessionLog?: unknown },
  env: string | undefined,
): SessionLogResolution {
  const warnings: string[] = [];
  const fromEnv = sessionLogFromEnv(env);
  if (fromEnv !== undefined) return { enabled: fromEnv, source: "env", warnings };
  if (env !== undefined && env.trim() !== "") {
    warnings.push(`MUSE_HOST_SESSION_LOG=${env} is not a boolean; ignoring it`);
  }
  const option = options.sessionLog;
  if (typeof option === "boolean") return { enabled: option, source: "option", warnings };
  if (option !== undefined) {
    warnings.push(`sessionLog must be a boolean; ignoring ${JSON.stringify(option)}`);
  }
  return { enabled: true, source: "default", warnings };
}

/** Build the `muse serve` argument list. */
export function serveArgs(options: MuseHostOptions): string[] {
  const args = ["serve", ...(options.args ?? [])];
  if (options.preset !== undefined) args.push("--preset", options.preset);
  if (options.contributorMode !== undefined) args.push("--contributor-mode", options.contributorMode);
  if (options.trustWorkspace === true) args.push("--trust-workspace");
  // No `--disable-write` and no `--disable-shell`: both flags are more than a
  // fence on Muse's own tools. Muse reports the posture to the model, which
  // then declines the same operation through the *bridge* tool opencode
  // actually runs (measured on 1.4.25: `--disable-write` made Ember answer
  // "filesystem writes are disabled in this session" and skip opencode's
  // write). The fence for Muse's own tools is the `run.toolset` allowlist in
  // the private config (`mcp__opencode__*`), so the posture flags buy no
  // containment and cost parity with every other opencode model.
  if (options.sessionLog === false) args.push("--no-session-log");
  // opencode owns questions; the host's reviewer would be a second, invisible
  // one with no surface in opencode.
  args.push("--disable-request-user-input");
  return args;
}

/** A raw MSP notification, as it arrives on the connection. */
export interface MuseNotification {
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

/** A session that wants to receive the notifications routed to its id. */
export interface NotificationSink {
  /** The native Muse session id notifications are addressed to. */
  readonly sessionId: string;
  handleNotification(notification: MuseNotification): void;
  /** The host is gone; this session can never serve another turn. */
  handleHostExit?(reason: HostDeathReason): void;
}

/**
 * How a host stopped serving.
 *
 * `exited` is the process ending. `transportEof` is the connection ending
 * while the process may still be alive — the SDK's own `TransportEof` arm,
 * which the facade maps to `hostExited({ kind: "transportEof" })`. The
 * distinction is only in the words: both retire the turn and reopen elsewhere.
 */
export type HostDeathReason = "exited" | "transportEof";

/**
 * Answer one MSP server request.
 *
 * Only the two presentation-request methods get the `{}` receipt, and only
 * when the session they name is registered. Every other method keeps the
 * `-32601` a bare Connection answers: the receipt is a claim that a surface
 * presented the request, and a false claim suppresses the re-issue that would
 * otherwise recover it (`msp.d.ts:2249`).
 */
export function answerServerRequest(
  request: { readonly method?: unknown; readonly params?: unknown },
  sinkFor: (sessionId: string) => NotificationSink | undefined,
): Record<string, unknown> {
  const method = typeof request.method === "string" ? request.method : "";
  const params =
    request.params !== null && typeof request.params === "object" && !Array.isArray(request.params)
      ? (request.params as Record<string, unknown>)
      : {};
  const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
  // `approval/request` and `userInput/request` share params with their
  // notification twins (`msp.d.ts:4667`, `:4669`).
  const twin =
    method === "userInput/request"
      ? "userInput/requested"
      : method === "approval/request"
        ? "approval/requested"
        : undefined;
  if (twin !== undefined && sessionId !== undefined) {
    const sink = sinkFor(sessionId);
    if (sink !== undefined) {
      sink.handleNotification({ method: twin, params });
      return {};
    }
  }
  throw new MspError({
    code: -32601,
    message: `method not found: ${method}`,
    data: { kind: "methodNotFound", retryable: false },
  });
}

export interface MuseHostOptions {
  /** Muse binary path. Defaults to `muse` on PATH. */
  readonly museBin?: string;
  /** Extra arguments for `muse serve`. */
  readonly args?: readonly string[];
  /** Working directory for the host process. */
  readonly cwd?: string;
  /** Environment for the host process. */
  readonly env?: NodeJS.ProcessEnv;
  /** Host preset, for example `empty` (no built-in tools). */
  readonly preset?: string;
  /**
   * Per-process contributor mode override. The `empty` preset turns it on,
   * which routes every model to its `-contributor` variant; a model without
   * one fails. Omit to keep the host's own default.
   */
  readonly contributorMode?: "on" | "off";
  /** Start the host with `--trust-workspace`; required for per-session MCP. */
  readonly trustWorkspace?: boolean;
  /**
   * Keep Muse's native transcript. Omit or `true` changes nothing; `false`
   * passes `--no-session-log`, which also removes warm resume and makes every
   * turn reseed from the full prompt (measured ~7x input on a short
   * conversation). Resolve it with `resolveSessionLog`.
   */
  readonly sessionLog?: boolean;
  readonly clientName?: string;
  readonly clientVersion?: string;
  readonly onStderr?: (chunk: string) => void;
  /**
   * How long the shutdown ladder drains stdin before SIGTERM. Tests set it to
   * `0`: a fixture is not going to drain anything, and the default 30 s budget
   * would outlast the test.
   */
  readonly shutdownTimeoutMs?: number;
  /** Only the adapter that owns the shared spawn may abort initialization. */
  readonly startupSignal?: AbortSignal;
}

/**
 * The shutdown rungs this platform actually has.
 *
 * The SDK owns the ladder — stdin EOF, a drain window, then SIGTERM and
 * SIGKILL — so this plugin cannot skip a rung. What it can do is say which
 * rungs are real. Node documents `SIGTERM`, `SIGKILL` and `SIGINT` on Windows as
 * terminating the process "forcefully and abruptly", and `SIGTERM` as not
 * supported there, so the last two rungs collapse into one hard kill: the host
 * is ended, not drained gracefully, after the drain window.
 */
export function shutdownLadder(platform: NodeJS.Platform = process.platform): readonly string[] {
  return platform === "win32"
    ? ["stdin-eof", "drain", "hard-kill"]
    : ["stdin-eof", "drain", "sigterm", "sigkill"];
}

/** Shims the Windows installer leaves on PATH; none of them is spawnable. */
const SHIM_NAMES = ["muse.cmd", "muse.bat", "muse.ps1"] as const;
const NATIVE_NAME = "muse.exe";
const BIN_PREFIX = "muse-bin-";
const VERSION_FILE = ".muse-version";
const BIN_PATTERN = /^muse-bin-.+\.exe$/i;
/** The launcher names the binary after this pointer; reject anything path-like. */
const VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z._+-]*$/;

/** The filesystem facts the resolver needs, injected so a test can hold them. */
export interface MuseBinInput {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly pathEntries: readonly string[];
  /** Contents of `.muse-version`, or undefined when it cannot be read. */
  readonly readFile: (path: string) => string | undefined;
  readonly readdir: (path: string) => readonly string[] | undefined;
  readonly statMtime: (path: string) => number | undefined;
}

/** Which rule produced the command, so a bug report can say so. */
export type MuseBinSource = "env" | "path-exe" | "version-file" | "newest" | "fallback";

export interface MuseBin {
  readonly command: string;
  readonly source: MuseBinSource;
  /** The PATH entry that held the shim, when the resolver looked at one. */
  readonly shimDir?: string;
  /** The version `.muse-version` named, when it was readable. */
  readonly version?: string;
}

function lower(value: string): string {
  return value.toLowerCase();
}

/** Windows environment variables are case-insensitive; a test's are not. */
function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (env[name] !== undefined) return env[name];
  const key = Object.keys(env).find((candidate) => lower(candidate) === lower(name));
  return key === undefined ? undefined : env[key];
}

function listingHas(entries: readonly string[], name: string): boolean {
  const wanted = lower(name);
  return entries.some((entry) => lower(entry) === wanted);
}

/** Split PATH the way the platform does, dropping empty entries. */
export function pathEntriesFrom(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): readonly string[] {
  const raw = envValue(env, "PATH") ?? "";
  return raw.split(platform === "win32" ? ";" : ":").filter((entry) => entry.length > 0);
}

/**
 * Find a spawnable `muse` on Windows.
 *
 * Node refuses to spawn a `.cmd` or `.bat` without a shell — the fix for
 * CVE-2024-27980 — so the `muse` a normal Windows install puts on PATH, the
 * vendor's `muse.cmd` shim, cannot be spawned. The installer writes a native
 * `muse-bin-<version>.exe` beside the shim and points `.muse-version` at the
 * active one, so this reads that pointer rather than guessing, and only falls
 * back to the newest binary when the pointer is missing or stale.
 *
 * On POSIX the answer is `muse`, as it always was: a launcher script there is
 * executable, so there is nothing to resolve.
 */
export function resolveMuseBin(input: MuseBinInput): MuseBin {
  const configured = envValue(input.env, "MUSE_BIN");
  if (configured !== undefined && configured.trim().length > 0) {
    return { command: configured, source: "env" };
  }
  if (input.platform !== "win32") {
    return { command: "muse", source: "fallback" };
  }

  const listing = (dir: string): readonly string[] => input.readdir(dir) ?? [];
  // A native `muse.exe` on PATH needs no resolution and wins over any shim.
  for (const dir of input.pathEntries) {
    if (listingHas(listing(dir), NATIVE_NAME)) {
      return { command: win32.join(dir, NATIVE_NAME), source: "path-exe" };
    }
  }

  const shimDir = input.pathEntries.find((dir) =>
    SHIM_NAMES.some((name) => listingHas(listing(dir), name)),
  );
  if (shimDir === undefined) {
    return { command: "muse", source: "fallback" };
  }

  const version = (input.readFile(win32.join(shimDir, VERSION_FILE)) ?? "").trim();
  const named = VERSION_PATTERN.test(version) ? `${BIN_PREFIX}${version}.exe` : undefined;
  if (named !== undefined && listingHas(listing(shimDir), named)) {
    return { command: win32.join(shimDir, named), source: "version-file", shimDir, version };
  }

  let newest: { name: string; mtime: number } | undefined;
  for (const name of listing(shimDir)) {
    if (!BIN_PATTERN.test(name)) continue;
    const mtime = input.statMtime(win32.join(shimDir, name));
    if (mtime === undefined) continue;
    // Ties go to the lower name so the choice is stable across listings.
    if (newest === undefined || mtime > newest.mtime || (mtime === newest.mtime && name < newest.name)) {
      newest = { name, mtime };
    }
  }
  if (newest !== undefined) {
    return {
      command: win32.join(shimDir, newest.name),
      source: "newest",
      shimDir,
      ...(version.length === 0 ? {} : { version }),
    };
  }
  return {
    command: "muse",
    source: "fallback",
    shimDir,
    ...(version.length === 0 ? {} : { version }),
  };
}

/**
 * The failure a Windows fallback should produce instead of Node's bare `EINVAL`.
 *
 * A bare `EINVAL` from `spawn` names nothing: not the setting that would fix
 * it, not the file that should have been there, not the directory that was
 * searched. This returns the message for that case and undefined otherwise.
 */
export function museBinFailure(
  bin: MuseBin,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform !== "win32" || bin.source !== "fallback") return undefined;
  const expected = bin.version === undefined ? "muse-bin-<version>.exe" : `muse-bin-${bin.version}.exe`;
  const searched = bin.shimDir ?? "no directory on PATH (no muse.cmd, muse.bat or muse.ps1 was found)";
  return (
    "Windows cannot spawn the muse.cmd shim without a shell (EINVAL). " +
    `Set MUSE_BIN to a Muse executable, or install Muse so that ${expected} sits in ${searched}.`
  );
}

/** The resolver's inputs from this process, for the one call at host start. */
export function resolveMuseBinFromProcess(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): MuseBin {
  return resolveMuseBin({
    platform,
    env,
    pathEntries: pathEntriesFrom(env, platform),
    readFile: (path) => {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return undefined;
      }
    },
    readdir: (path) => {
      try {
        return readdirSync(path);
      } catch {
        return undefined;
      }
    },
    statMtime: (path) => {
      try {
        return statSync(path).mtimeMs;
      } catch {
        return undefined;
      }
    },
  });
}

/**
 * One `muse serve` process and its raw MSP connection.
 *
 * The host owns the connection and routes notifications to registered sinks by
 * `sessionId`. Server-initiated requests (`approval/request`,
 * `userInput/request`) only need the presentation receipt; the decision or
 * answer travels later as a command.
 */
export class MuseHost {
  readonly admission: HostAdmission;
  readonly connection: Connection;
  /** The SDK's full initialize result; narrowing it hides schema drift. */
  readonly initializeResult: SpawnedMspConnection["initializeResult"];
  /** The SDK's advisory schema-fingerprint warning, when it served one. */
  readonly fingerprintWarning: FingerprintWarning | undefined;
  readonly exited: Promise<ProcessExit>;
  /**
   * Resolves once, with the reason, when this host stops serving. Unlike
   * `exited`, it also settles for a transport EOF that leaves the process
   * alive, so callers that cache the host (the adapter) can drop it.
   */
  readonly gone: Promise<HostDeathReason>;
  readonly stopped: AbortSignal;
  private readonly child: MuseServeChild;
  private readonly sinks = new Map<string, NotificationSink>();
  private readonly stopController: AbortController;
  private closed = false;
  private exitAnnounced = false;
  private resolveGone: (reason: HostDeathReason) => void = () => {};

  private constructor(
    connection: Connection,
    initializeResult: SpawnedMspConnection["initializeResult"],
    fingerprintWarning: FingerprintWarning | undefined,
    child: MuseServeChild,
    exited: Promise<ProcessExit>,
    env: NodeJS.ProcessEnv = process.env,
  ) {
    const key = "MUSE_SERVE_COMMAND_ADMISSION_CAPACITY";
    this.admission = new HostAdmission(process.platform === "win32" ? envValue(env, key) : env[key]);
    this.connection = connection;
    this.initializeResult = initializeResult;
    this.fingerprintWarning = fingerprintWarning;
    this.child = child;
    this.exited = exited;
    this.gone = new Promise<HostDeathReason>((resolve) => {
      this.resolveGone = resolve;
    });
    // Stop accepting work synchronously, before the transport drains.
    this.stopController = new AbortController();
    this.stopped = this.stopController.signal;
  }

  static async spawn(options: MuseHostOptions = {}): Promise<MuseHost> {
    // `muse serve` is the MSP host; extra args follow the subcommand.
    const args = serveArgs(options);

    const timeout = AbortSignal.timeout(30_000);
    const handshake = spawnMspConnection({
      signal: options.startupSignal ? AbortSignal.any([options.startupSignal, timeout]) : timeout,
      command: options.museBin ?? "muse",
      args,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      // Omitting env would let the SDK inherit the parent's API key.
      env: envWithoutMetaApiKey(options.env),
      ...(options.onStderr === undefined ? {} : { onStderr: options.onStderr }),
      ...(options.shutdownTimeoutMs === undefined
        ? {}
        : { shutdownTimeoutMs: options.shutdownTimeoutMs }),
    });

    let spawned;
    try {
      spawned = await handshake.initialize({
        clientInfo: {
          name: options.clientName ?? "opencode_muse",
          version: options.clientVersion ?? packageVersion(),
        },
        capabilities: {
          // Per-session MCP servers (the tool bridge) need this grant.
          requestedCapabilities: ["sessionMcp"],
        },
      });
    } catch (error) {
      await handshake.close().catch(() => undefined);
      throw error;
    }

    const host = new MuseHost(
      spawned.connection,
      spawned.initializeResult,
      spawned.fingerprintWarning,
      spawned.child,
      spawned.exited,
      options.env,
    );
    host.startRouting();
    return host;
  }

  get museHome(): string {
    return this.initializeResult.museHome;
  }

  /** Capabilities the handshake actually granted, for seam checks. */
  grantedCapabilities(): readonly string[] {
    return this.initializeResult.grantedCapabilities;
  }

  /** Read the visible model catalog (`model/list`). */
  async listModels(): Promise<Array<Record<string, unknown>>> {
    const result = await this.connection.request("model/list", {});
    // SDK 1.4.24 types the rows as `ModelCatalogEntry`. The wire shape is the
    // same camelCase records this file already reads field-by-field; the cast
    // only restores the loose row type the callers share.
    if (!Array.isArray(result?.models)) throw new Error("Muse model/list returned no catalog");
    return result.models as unknown as Array<Record<string, unknown>>;
  }

  /** Read the hidden rows Muse keeps in its on-disk catalog. */
  private async readContributorRows(): Promise<CatalogRow[]> {
    const directory = join(this.museHome, "model-catalog");
    let files: string[];
    try {
      files = await readdir(directory);
    } catch {
      return [];
    }
    const rows: CatalogRow[] = [];
    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      try {
        const parsed: unknown = JSON.parse(await readFile(join(directory, file), "utf8"));
        const catalogRows = (parsed as { rows?: unknown })?.rows;
        if (!Array.isArray(catalogRows)) continue;
        for (const row of catalogRows) {
          const record = row as Partial<CatalogRow> | null;
          if (typeof record?.model_id !== "string") continue;
          rows.push({
            model_id: record.model_id,
            display_label: typeof record.display_label === "string" ? record.display_label : null,
            description: typeof record.description === "string" ? record.description : null,
          });
        }
      } catch {
        // A missing, stale, or partially written catalog file is skipped.
      }
    }
    return rows;
  }

  /**
   * Models OpenCode may select: the visible `model/list` rows plus the hidden
   * contributor variants. Falls back to the visible rows alone when the
   * on-disk catalog is unavailable.
   */
  async listSelectableModels(): Promise<Array<Record<string, unknown>>> {
    const visible = await this.listModels();
    const contributors = await this.readContributorRows();
    return [...visible, ...contributorModelEntries(visible, contributors)];
  }

  private startRouting(): void {
    this.connection.onNotification((notification) => {
      if (this.closed) return;
      const params = notification.params as Record<string, unknown> | undefined;
      const sessionId = typeof params?.sessionId === "string" ? params.sessionId : undefined;
      if (sessionId === undefined) return;
      this.sinks.get(sessionId)?.handleNotification({ method: notification.method, params });
    });

    // The receipt says a surface showed the request; the decision or answer
    // travels later as a command. It is only true for the two presentation
    // methods on a session this host routes, so every other request is
    // refused rather than acknowledged.
    this.connection.onServerRequest(async (request) =>
      answerServerRequest(request, (sessionId) => this.sinks.get(sessionId)),
    );

    // Without this, a crash is invisible: sessions wait on notifications that
    // will never arrive. `exited` never rejects in practice, but a second arm
    // keeps an unhandled rejection from taking the process with it.
    void this.exited.then(
      () => this.announceExit("exited"),
      () => this.announceExit("exited"),
    );

    // A host that closes stdout while still running emits no exit at all, so
    // watching the process alone leaves every pending wait hanging. The SDK
    // resolves `closed` on that EOF; `exited` stays the authoritative arm for
    // how the process ended, and `announceExit` latches so only the first one
    // reports.
    void this.connection.closed.then(() => this.announceExit("transportEof"));
  }

  /**
   * Tell every registered session the host is gone.
   *
   * `closed` is set before the connection is closed on purpose: an intentional
   * shutdown must not look like a crash. The registry owns the remaining
   * sessions and settles them on disposal.
   */
  private announceExit(reason: HostDeathReason): void {
    if (this.closed || this.exitAnnounced) return;
    this.exitAnnounced = true;
    this.stopController.abort(new Error(`Muse host stopped: ${reason}`));
    this.resolveGone(reason);
    // Copy: a sink may unregister itself while this loop runs.
    for (const sink of [...this.sinks.values()]) sink.handleHostExit?.(reason);
    // A transport EOF can leave the process running with no reader left to hear
    // it. The SDK owns that process, so give it the shutdown it will never get;
    // the `exited` arm needs nothing, because the child is already gone. Not
    // `kill()`: `close()` is stdin EOF, the drain window, then SIGTERM→SIGKILL,
    // and it is idempotent with the intentional-shutdown path, which sets
    // `closed` first and never reaches this line.
    if (reason === "transportEof") void this.child.close().catch(() => undefined);
  }

  registerSink(sink: NotificationSink): void {
    this.sinks.set(sink.sessionId, sink);
  }

  unregisterSink(sessionId: string): void {
    this.sinks.delete(sessionId);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    // Intentional shutdown drops the cache without reporting a crash.
    this.stopController.abort(new Error("Muse host stopped: exited"));
    this.resolveGone("exited");
    await this.connection.close();
  }

  /** A watchdog ends every session sharing the process, even if drain fails. */
  async forceClose(): Promise<void> {
    this.announceExit("exited");
    await this.close();
  }
}
