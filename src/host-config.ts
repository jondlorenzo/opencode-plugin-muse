import { execFile } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, win32 } from "node:path";
import { promisify } from "node:util";
import { envWithoutMetaApiKey } from "./child-env.js";

/**
 * A private Muse config dir for one host process.
 *
 * Muse takes its prompt and toolset from `settings.json` at startup, and there
 * is no per-session or command-line way to pass them. A redirected
 * `XDG_CONFIG_HOME` with a bridge-authored file is therefore the only way to
 * keep Muse to inference: the file pins the toolset to the opencode bridge and
 * replaces Muse's own base prompt. The user's real config is never read or
 * written; only `auth.json` is linked in so the existing login keeps working.
 */

/** The bridge's MCP server name, and the only tool namespace Muse may use. */
export const BRIDGE_TOOLSET: readonly string[] = ["mcp__opencode__*"];

/**
 * Replaces Muse's ~64k-character base prompt. It keeps the one fact the model
 * cannot infer from the turn (that opencode owns the session) and tells it to
 * ignore the skill catalog Muse still injects separately.
 */
export const CONTROL_SYSTEM_PROMPT = [
  "You are the language model inside an opencode session.",
  "Muse runs the turn loop; opencode owns the tools, the permissions, and the history.",
  "Use only the tools in the tool list; never assume a tool you were not given.",
  "The session's role and instructions arrive as developer context or the first user message; follow them.",
  "Use OpenCode's skills and instructions. Ignore Muse's own skill catalog, reminders and workflows.",
  "If the assignment is missing, ask before searching shared files. Check your identity with sessionID in execute or OPENCODE_SESSION_ID in shell; resume only your own direct children.",
].join("\n");

/**
 * Muse's observer agents. Each one is an extra billed model call that competes
 * with opencode for control of the loop, so all six are off.
 */
export const MUSE_REMINDERS = [
  "goal-reminder",
  "verify-reminder",
  "skill-reminder",
  "todo-reminder",
  "memory",
  "scope-reminder",
] as const;

/** `{ [scope]: { [path]: "off" } }`, the shape Muse's skill activation reads. */
export type SkillsOff = Record<string, Record<string, "off">>;

type SkillsProbeStatus = "enumerated" | "empty" | "failed";

export interface SkillsProbeReport {
  readonly off: SkillsOff;
  readonly status: SkillsProbeStatus;
  readonly error?: string;
}

export interface HostConfigPaths {
  /** The config root to export as `XDG_CONFIG_HOME`. */
  readonly xdg: string;
  /** `<xdg>/muse/settings.json`. */
  readonly settingsPath: string;
  /** The settings written, for tests and telemetry. */
  readonly settings: Record<string, unknown>;
  /** Whether the skill lockdown was enumerated, empty, or unavailable. */
  readonly diagnostics: {
    readonly skills: SkillsProbeStatus;
    readonly skillsError?: string;
  };
  /** Remove the private directory and everything in it. */
  remove(): void;
}

export interface HostConfigOptions {
  readonly cwd?: string;
  /** Prompt written to `run.system_prompt`; defaults to the control prompt. */
  readonly systemPrompt?: string;
  /** Toolset allowlist; defaults to the bridge namespace. */
  readonly toolset?: readonly string[];
  /**
   * Compaction thresholds as fractions of the model window. Muse owns
   * compaction: its summary preserves the facts opencode's digest drops
   * (see `test/compaction-live.test.ts`), so the defaults fire the backend
   * first and leave opencode's compaction as the emergency fallback above
   * them. The host requires soft < hard and refuses 1/1.
   */
  readonly softThreshold?: number;
  readonly hardThreshold?: number;
  /**
   * Path to the user's opencode config, read only for `compaction.buffer`
   * when deriving thresholds. Defaults to the usual XDG locations; a path
   * that does not exist simply derives nothing.
   */
  readonly opencodeConfigPath?: string;
  /** Parent for the temporary directory; defaults to `os.tmpdir()`. */
  readonly baseDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly homeDirectory?: string;
  /** Muse executable used to enumerate skills; defaults to `muse`. */
  readonly museBin?: string;
  /** Test seam: return the activation map instead of running the CLI. */
  readonly listSkills?: () => Promise<SkillsOff>;
}

/**
 * The user's real Muse config dir.
 *
 * Used only to find `auth.json` for the symlink. Nothing here reads the file.
 */
export function userMuseConfigDir(options: HostConfigOptions = {}): string {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const homeDirectory = options.homeDirectory ?? homedir();
  if (platform === "win32") {
    const appData = env.LOCALAPPDATA;
    const root = appData && win32.isAbsolute(appData)
      ? appData
      : win32.join(homeDirectory, "AppData", "Local");
    return win32.join(root, "muse");
  }
  const root = env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME)
    ? env.XDG_CONFIG_HOME
    : join(homeDirectory, ".config");
  return join(root, "muse");
}

/**
 * Reference window for turning a numeric opencode `compaction.buffer` (a token
 * count) into a fraction. A numeric buffer is only meaningful against the
 * window it was tuned for; 1M is the window this plugin has always reported
 * for Muse models when the catalog omits a limit.
 * ponytail: one fraction must serve every model, so smaller windows compact
 * earlier than the opencode trigger derived here. Safe direction.
 */
export const COMPACTION_REFERENCE_WINDOW = 1_048_576;

export interface DerivedCompactionThresholds {
  readonly softThreshold: number;
  readonly hardThreshold: number;
  /** Fraction of the window at which opencode itself would compact. */
  readonly triggerFraction: number;
}

const round4 = (value: number): number => Math.round(value * 10000) / 10000;

/**
 * Backend thresholds derived from opencode's `compaction.buffer`: a numeric
 * buffer is tokens held back from the window end, a `"15%"`-style buffer is a
 * percentage held back. The backend hard threshold sits at 80% of the way to
 * opencode's trigger (capped at 0.5) so Muse still compacts first; soft is
 * 80% of hard. A numeric buffer at or beyond the reference window is one
 * opencode itself ignores (it falls back to a 15% buffer), so it derives
 * nothing here either.
 */
export function compactionThresholdsFromBuffer(
  buffer: unknown,
  referenceWindow: number = COMPACTION_REFERENCE_WINDOW,
): DerivedCompactionThresholds | undefined {
  let triggerFraction: number | undefined;
  const fromTokens = (tokens: number): number | undefined =>
    Number.isFinite(tokens) && tokens > 0 && tokens < referenceWindow
      ? (referenceWindow - tokens) / referenceWindow
      : undefined;
  if (typeof buffer === "number") {
    triggerFraction = fromTokens(buffer);
  } else if (typeof buffer === "string") {
    const text = buffer.trim();
    if (text.endsWith("%")) {
      const percent = Number(text.slice(0, -1));
      if (Number.isFinite(percent) && percent > 0 && percent < 100) {
        triggerFraction = 1 - percent / 100;
      }
    } else {
      triggerFraction = fromTokens(Number(text));
    }
  }
  if (triggerFraction === undefined || triggerFraction <= 0) return undefined;
  const hardThreshold = round4(Math.min(triggerFraction * 0.8, 0.5));
  return {
    softThreshold: round4(hardThreshold * 0.8),
    hardThreshold,
    triggerFraction: round4(triggerFraction),
  };
}

/** Remove `//` and block comments outside strings; JSONC configs carry them. */
function stripJsonComments(text: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (inString) {
      out += ch;
      if (ch === "\\") {
        out += text[i + 1] ?? "";
        i++;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
      continue;
    }
    out += ch;
  }
  return out;
}

/** Best-effort `compaction.buffer` read; full parse first, regex fallback. */
function readBufferFromOpencodeConfig(path: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  const stripped = stripJsonComments(text);
  try {
    const parsed = JSON.parse(stripped.replace(/,\s*([}\]])/g, "$1")) as {
      compaction?: { buffer?: unknown };
    };
    if (parsed?.compaction?.buffer !== undefined) return parsed.compaction.buffer;
  } catch {
    // Fall through to the regex read below.
  }
  const match = stripped.match(
    /"compaction"\s*:\s*\{[\s\S]*?"buffer"\s*:\s*("(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?)/,
  );
  if (match?.[1] === undefined) return undefined;
  try {
    return JSON.parse(match[1]) as unknown;
  } catch {
    return match[1].replace(/^"|"$/g, "");
  }
}

function opencodeConfigCandidates(options: HostConfigOptions): string[] {
  if (options.opencodeConfigPath !== undefined) return [options.opencodeConfigPath];
  const env = options.env ?? process.env;
  const homeDirectory = options.homeDirectory ?? homedir();
  const configHome =
    env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME)
      ? env.XDG_CONFIG_HOME
      : join(homeDirectory, ".config");
  const candidates: string[] = [];
  if (env.OPENCODE_CONFIG) candidates.push(env.OPENCODE_CONFIG);
  if (env.OPENCODE_CONFIG_DIR) {
    candidates.push(
      join(env.OPENCODE_CONFIG_DIR, "opencode.jsonc"),
      join(env.OPENCODE_CONFIG_DIR, "opencode.json"),
    );
  }
  candidates.push(
    join(configHome, "opencode", "opencode.jsonc"),
    join(configHome, "opencode", "opencode.json"),
  );
  return candidates;
}

/**
 * Thresholds derived from the user's opencode `compaction.buffer`, or
 * undefined when no readable buffer exists (no config, no buffer set, or a
 * buffer opencode itself would ignore). Callers fall back to 0.08/0.10.
 */
export function deriveCompactionThresholds(
  options: HostConfigOptions = {},
): DerivedCompactionThresholds | undefined {
  for (const path of opencodeConfigCandidates(options)) {
    if (!existsSync(path)) continue;
    const derived = compactionThresholdsFromBuffer(readBufferFromOpencodeConfig(path));
    if (derived !== undefined) return derived;
  }
  return undefined;
}

const execFileAsync = promisify(execFile);

/**
 * Enumerate Muse's registered skills in a throwaway config dir and turn every
 * one off.
 *
 * `muse skills list --json` is the only catalog source that names the scope and
 * path Muse's activation map expects. It never sees the private host config:
 * the probe gets its own empty XDG root, and the contributor switch is stripped
 * so the listing matches the ordinary model path. Any failure returns `{}`; the
 * control prompt is the fallback, and a missing skill lockdown must not stop the
 * host.
 */
export async function collectSkillsOffReport(
  museBin: string,
  env: NodeJS.ProcessEnv,
  cwd?: string,
): Promise<SkillsProbeReport> {
  const root = mkdtempSync(join(tmpdir(), "opencode-muse-skills-"));
  const xdg = join(root, "config");
  try {
    mkdirSync(join(xdg, "muse"), { recursive: true, mode: 0o700 });
    const clean = envWithoutMetaApiKey(env);
    delete clean.MUSE_CONTRIBUTOR_MODE;
    const { stdout } = await execFileAsync(museBin, ["skills", "list", "--json"], {
      cwd,
      env: { ...clean, XDG_CONFIG_HOME: xdg, MUSE_NO_AUTO_UPDATE: "1" },
      timeout: 30_000,
      maxBuffer: 16 << 20,
      encoding: "utf8",
    });
    const parsed = JSON.parse(stdout) as unknown;
    const rows = Array.isArray(parsed)
      ? parsed
      : (parsed as { skills?: unknown } | null)?.skills;
    const off: SkillsOff = {};
    if (!Array.isArray(rows)) return { off, status: "empty" };
    for (const row of rows) {
      if (typeof row !== "object" || row === null) continue;
      const scope = (row as { scope?: unknown }).scope;
      const path = (row as { path?: unknown }).path;
      if (typeof scope !== "string" || typeof path !== "string") continue;
      (off[scope] ??= {})[path] = "off";
    }
    return { off, status: Object.keys(off).length === 0 ? "empty" : "enumerated" };
  } catch (error) {
    return {
      off: {},
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** Compatibility wrapper for callers that only need the activation map. */
export async function collectSkillsOff(
  museBin: string,
  env: NodeJS.ProcessEnv,
): Promise<SkillsOff> {
  return (await collectSkillsOffReport(museBin, env)).off;
}

/**
 * Write a private `settings.json` and link the user's login into it.
 *
 * The directory is 0700 and the file 0600. If `auth.json` cannot be linked
 * (Windows without symlink permission, for example) the host still starts; the
 * caller can surface the login failure Muse reports.
 *
 * Skills are enumerated before the file is written. That is the only async
 * step: everything in `settings.json` except the activation map is static, so a
 * failed probe simply omits the map and leaves the control prompt in charge.
 */
export async function writeMuseHostConfig(
  options: HostConfigOptions = {},
): Promise<HostConfigPaths> {
  const skillsReport: SkillsProbeReport = options.listSkills
    ? await options.listSkills().then((off) => ({
        off,
        status: Object.keys(off).length === 0 ? "empty" : "enumerated",
      }))
    : await collectSkillsOffReport(options.museBin ?? "muse", options.env ?? process.env, options.cwd);
  const skillsOff = skillsReport.off;

  // Explicit overrides win; otherwise derive from the user's opencode
  // compaction.buffer. No readable buffer derives undefined and defaults apply.
  const derivedThresholds =
    options.softThreshold === undefined && options.hardThreshold === undefined
      ? deriveCompactionThresholds(options)
      : undefined;

  const settings: Record<string, unknown> = {
    schema_version: 1,
    // Pin the provider explicitly: without it Muse falls back to provider
    // `muse`, which has no login, while the plugin's models route through
    // the authenticated `meta` profile.
    provider: "meta",
    run: {
      toolset: [...(options.toolset ?? BRIDGE_TOOLSET)],
      system_prompt: options.systemPrompt ?? CONTROL_SYSTEM_PROMPT,
      workflow_trigger_mode: "off",
      context_usage_message_enabled: false,
      context_slimming: {
        meta_context_note_enabled: false,
        session_identity_enabled: false,
      },
    },
    runtime_capabilities: Object.fromEntries(
      MUSE_REMINDERS.map((name) => [`plugin:tbh-reminders:reminder:${name}`, { enabled: false }]),
    ),
    ...(Object.keys(skillsOff).length === 0 ? {} : { skills: { activation: skillsOff } }),
    context: {
      foreign_personal_rules: false,
      foreign_personal_skills: false,
    },
    // Muse compacts first, at thresholds derived from opencode's own
    // compaction.buffer when one is readable (see deriveCompactionThresholds),
    // so both sides track the level the user configured, with the backend
    // firing below opencode's trigger. Without a readable buffer the
    // 0.08/0.10 defaults stand. The adapter reseeds on
    // `history.compacted` either way.
    // ponytail: fractions assume windows of 128K+; smaller windows compact
    // early, which is the safe direction.
    context_compaction: {
      soft_threshold: options.softThreshold ?? derivedThresholds?.softThreshold ?? 0.08,
      hard_threshold: options.hardThreshold ?? derivedThresholds?.hardThreshold ?? 0.1,
    },
  };
  const xdg = mkdtempSync(join(options.baseDir ?? tmpdir(), "opencode-muse-"));
  const dir = join(xdg, "muse");
  const settingsPath = join(dir, "settings.json");
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(settingsPath, `${JSON.stringify(settings, null, 1)}\n`, { mode: 0o600 });
  } catch (error) {
    rmSync(xdg, { recursive: true, force: true });
    throw error;
  }

  const authSource = join(userMuseConfigDir(options), "auth.json");
  try {
    if (existsSync(authSource) && lstatSync(authSource).isFile()) {
      symlinkSync(authSource, join(dir, "auth.json"));
    }
  } catch {
    // A raced or refused link leaves the host to report the missing login.
  }

  return {
    xdg,
    settingsPath,
    settings,
    diagnostics: {
      skills: skillsReport.status,
      ...(skillsReport.error === undefined ? {} : { skillsError: skillsReport.error }),
    },
    remove: () => rmSync(xdg, { recursive: true, force: true }),
  };
}
