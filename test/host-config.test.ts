import { describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BRIDGE_TOOLSET,
  COMPACTION_REFERENCE_WINDOW,
  CONTROL_SYSTEM_PROMPT,
  MUSE_REMINDERS,
  collectSkillsOff,
  collectSkillsOffReport,
  compactionThresholdsFromBuffer,
  deriveCompactionThresholds,
  userMuseConfigDir,
  writeMuseHostConfig,
  type HostConfigOptions,
} from "../src/host-config.js";

interface Settings {
  schema_version: number;
  provider: string;
  run: {
    toolset: string[];
    system_prompt: string;
    workflow_trigger_mode: string;
    context_usage_message_enabled: boolean;
    context_slimming: {
      meta_context_note_enabled: boolean;
      session_identity_enabled: boolean;
    };
  };
  runtime_capabilities: Record<string, { enabled: boolean }>;
  skills?: { activation: Record<string, Record<string, "off">> };
  context: { foreign_personal_rules: boolean; foreign_personal_skills: boolean };
  context_compaction: { soft_threshold: number; hard_threshold: number };
}

function home(): string {
  return mkdtempSync(join(tmpdir(), "muse-home-"));
}

/** Never let a test invoke the real `muse` binary. */
function write(options: HostConfigOptions = {}) {
  return writeMuseHostConfig({ listSkills: async () => ({}), ...options });
}

function settingsAt(path: string): Settings {
  return JSON.parse(readFileSync(path, "utf8")) as Settings;
}

describe("host config", () => {
  test("writes a private settings file that contains Muse to the bridge", async () => {
    const base = home();
    const config = await write({ baseDir: base, homeDirectory: base });
    try {
      const settings = settingsAt(config.settingsPath);
      expect(settings.schema_version).toBe(1);
      expect(settings.provider).toBe("meta");
      expect(settings.run.toolset).toEqual([...BRIDGE_TOOLSET]);
      expect(settings.run.system_prompt).toBe(CONTROL_SYSTEM_PROMPT);
      expect(settings.run.system_prompt).toContain("sessionID in execute");
      expect(settings.run.system_prompt).toContain("OPENCODE_SESSION_ID in shell");
      expect(settings.run.system_prompt).toContain("own direct children");
      expect(settings.run.system_prompt).toContain("ask before searching shared files");
      expect(settings.run.workflow_trigger_mode).toBe("off");
      expect(settings.run.context_usage_message_enabled).toBe(false);
      expect(settings.run.context_slimming).toEqual({
        meta_context_note_enabled: false,
        session_identity_enabled: false,
      });
      expect(settings.context_compaction).toEqual({ soft_threshold: 0.08, hard_threshold: 0.1 });
      expect(settings.context).toEqual({
        foreign_personal_rules: false,
        foreign_personal_skills: false,
      });
      expect(settings.skills).toBeUndefined();
      expect(config.diagnostics.skills).toBe("empty");
    } finally {
      config.remove();
    }
  });

  test("disables every observer reminder", async () => {
    const base = home();
    const config = await write({ baseDir: base, homeDirectory: base });
    try {
      const settings = settingsAt(config.settingsPath);
      expect(Object.keys(settings.runtime_capabilities)).toHaveLength(MUSE_REMINDERS.length);
      for (const name of MUSE_REMINDERS) {
        expect(settings.runtime_capabilities[`plugin:tbh-reminders:reminder:${name}`]).toEqual({
          enabled: false,
        });
      }
    } finally {
      config.remove();
    }
  });

  test("turns every enumerated skill off", async () => {
    const base = home();
    const config = await write({
      baseDir: base,
      homeDirectory: base,
      listSkills: async () => ({
        user: { "/home/u/.config/muse/skills/one": "off" },
        project: { "/work/.muse/skills/two": "off" },
      }),
    });
    try {
      const settings = settingsAt(config.settingsPath);
      expect(settings.skills).toEqual({
        activation: {
          user: { "/home/u/.config/muse/skills/one": "off" },
          project: { "/work/.muse/skills/two": "off" },
        },
      });
      expect(config.diagnostics.skills).toBe("enumerated");
    } finally {
      config.remove();
    }
  });

  // A Windows runner reports 0666 for both: `mkdir`'s mode is ignored and
  // `chmod` only changes the write bit, so the claim is unmeasurable there.
  // The ACL sentence is what the platform row asserts instead (platform.test).
  test.skipIf(process.platform === "win32")("keeps the directory and file private", async () => {
    const base = home();
    const config = await write({ baseDir: base, homeDirectory: base });
    try {
      expect(statSync(config.xdg).mode & 0o777).toBe(0o700);
      expect(statSync(config.settingsPath).mode & 0o777).toBe(0o600);
    } finally {
      config.remove();
    }
  });

  // Windows refuses a file symlink without SeCreateSymbolicLinkPrivilege, and
  // the product swallows that by design (the host then reports no login). E34
  // runs the test there: either the link exists and is a link, or the documented
  // fallback holds (no copy, the rest of the config still written).
  test("links the user's login instead of copying it", async () => {
    const base = home();
    const realDir = join(base, ".config", "muse");
    mkdirSync(realDir, { recursive: true });
    const authSource = join(realDir, "auth.json");
    writeFileSync(authSource, '{"token":"test"}\n');

    const config = await write({ baseDir: base, homeDirectory: base, env: {} });
    try {
      const link = join(config.xdg, "muse", "auth.json");
      if (process.platform === "win32" && !existsSync(link)) {
        // EPERM/EACCES: the product's documented fallback is no link, not a
        // copied token. The settings file proves the rest of the write ran.
        expect(existsSync(link)).toBe(false);
        expect(existsSync(config.settingsPath)).toBe(true);
      } else {
        expect(lstatSync(link).isSymbolicLink()).toBe(true);
        expect(readFileSync(link, "utf8")).toBe('{"token":"test"}\n');
      }
    } finally {
      config.remove();
    }
  });

  test("writes no login when the user has none", async () => {
    const base = home();
    const config = await write({ baseDir: base, homeDirectory: base, env: {} });
    try {
      expect(existsSync(join(config.xdg, "muse", "auth.json"))).toBe(false);
    } finally {
      config.remove();
    }
  });

  test("honours prompt, toolset, and threshold overrides", async () => {
    const base = home();
    const config = await write({
      baseDir: base,
      homeDirectory: base,
      systemPrompt: "custom",
      toolset: ["mcp__other__*"],
      softThreshold: 0.9,
      hardThreshold: 0.95,
    });
    try {
      const settings = settingsAt(config.settingsPath);
      expect(settings.run.system_prompt).toBe("custom");
      expect(settings.run.toolset).toEqual(["mcp__other__*"]);
      expect(settings.context_compaction).toEqual({ soft_threshold: 0.9, hard_threshold: 0.95 });
    } finally {
      config.remove();
    }
  });

  test("derives thresholds from a numeric compaction.buffer with comments", async () => {
    const base = home();
    const opencodeConfigPath = join(base, "opencode.jsonc");
    writeFileSync(
      opencodeConfigPath,
      [
        "{",
        "  // leave ~150K as the emergency fallback",
        '  "compaction": { "auto": true, "keep": { "tokens": 25000 }, "buffer": 850000 },',
        "}",
      ].join("\n"),
      "utf8",
    );
    const derived = deriveCompactionThresholds({ opencodeConfigPath });
    expect(derived).toEqual({ softThreshold: 0.1212, hardThreshold: 0.1515, triggerFraction: 0.1894 });
    const config = await write({ baseDir: base, homeDirectory: base, opencodeConfigPath });
    try {
      const settings = settingsAt(config.settingsPath);
      expect(settings.context_compaction).toEqual({ soft_threshold: 0.1212, hard_threshold: 0.1515 });
      // The treaty assert's shape: written hard sits below opencode's trigger.
      expect(settings.context_compaction.hard_threshold).toBeLessThan(derived?.triggerFraction as number);
    } finally {
      config.remove();
    }
  });

  test("derives capped thresholds from a percent compaction.buffer", () => {
    expect(compactionThresholdsFromBuffer("15%")).toEqual({
      softThreshold: 0.4,
      hardThreshold: 0.5,
      triggerFraction: 0.85,
    });
    expect(compactionThresholdsFromBuffer("850000")).toEqual({
      softThreshold: 0.1212,
      hardThreshold: 0.1515,
      triggerFraction: 0.1894,
    });
  });

  test("derives nothing from an oversized or empty buffer", () => {
    expect(compactionThresholdsFromBuffer(COMPACTION_REFERENCE_WINDOW)).toBeUndefined();
    expect(compactionThresholdsFromBuffer(COMPACTION_REFERENCE_WINDOW + 1)).toBeUndefined();
    expect(compactionThresholdsFromBuffer(0)).toBeUndefined();
    expect(compactionThresholdsFromBuffer("")).toBeUndefined();
    expect(compactionThresholdsFromBuffer(undefined)).toBeUndefined();
    expect(deriveCompactionThresholds({ opencodeConfigPath: join(home(), "missing.jsonc") })).toBeUndefined();
  });

  test("explicit threshold overrides beat a readable buffer", async () => {
    const base = home();
    const opencodeConfigPath = join(base, "opencode.jsonc");
    writeFileSync(opencodeConfigPath, '{ "compaction": { "buffer": 850000 } }', "utf8");
    const config = await write({
      baseDir: base,
      homeDirectory: base,
      opencodeConfigPath,
      softThreshold: 0.9,
      hardThreshold: 0.95,
    });
    try {
      const settings = settingsAt(config.settingsPath);
      expect(settings.context_compaction).toEqual({ soft_threshold: 0.9, hard_threshold: 0.95 });
    } finally {
      config.remove();
    }
  });

  test("remove() deletes the private directory", async () => {
    const base = home();
    const config = await write({ baseDir: base, homeDirectory: base });
    expect(existsSync(config.xdg)).toBe(true);
    config.remove();
    expect(existsSync(config.xdg)).toBe(false);
    rmSync(base, { recursive: true, force: true });
  });

  test("a missing muse binary fails open with no skill map", async () => {
    await expect(collectSkillsOff("definitely-not-a-muse-binary-xyz", {})).resolves.toEqual({});
  });

  test("a failed skill probe is reported instead of looking empty", async () => {
    const report = await collectSkillsOffReport("definitely-not-a-muse-binary-xyz", {});
    expect(report.off).toEqual({});
    expect(report.status).toBe("failed");
    expect(report.error).toBeTruthy();
  });

  // The platform is an argument, but the join is the host's, so a POSIX
  // expectation compared against it on Windows measures the separator. Build
  // the expected string instead (E22).
  test("resolves the real config dir per platform", () => {
    expect(
      userMuseConfigDir({ platform: "linux", homeDirectory: "/home/u", env: {} }),
    ).toBe(join("/home/u", ".config", "muse"));
    expect(
      userMuseConfigDir({
        platform: "linux",
        homeDirectory: "/home/u",
        env: { XDG_CONFIG_HOME: "/cfg" },
      }),
    ).toBe(join("/cfg", "muse"));
    expect(
      userMuseConfigDir({
        platform: "win32",
        homeDirectory: "C:\\Users\\u",
        env: { LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" },
      }),
    ).toBe("C:\\Users\\u\\AppData\\Local\\muse");
  });
});
