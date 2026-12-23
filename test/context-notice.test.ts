import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contextNoticePath, readContextNotice, writeContextNotice, type ContextNotice } from "../src/context-notice.js";

/**
 * L4c: the out-of-band notice.
 *
 * The in-band marker is the model's channel. This file is the human's, and it
 * exists because a cap can be too small to hold a marker at all, and because
 * the ledger is append-only — no single row says what the session's context
 * looks like *now*. It records counts and turn signatures only (P-6, P-22).
 */

const notice = (overrides: Partial<ContextNotice> = {}): ContextNotice => ({
  atMs: Date.parse("2026-11-27T10:00:00.000Z"),
  sessionID: "oc-session",
  level: 4,
  markers: 2,
  turnsOmitted: 1,
  omittedBodyChars: 900,
  charsOmitted: 640,
  blocksDropped: 0,
  budgetUnachievable: false,
  auditOk: true,
  actions: [
    { turn: "120:ab12cd", action: "clipped", chars: 400 },
    { turn: "44:99f0aa", action: "dropped", chars: 500 },
  ],
  ...overrides,
});

async function withStateDirectory(body: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "muse-notice-"));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = directory;
  try {
    await body(directory);
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
}

describe("L4c: context notice", () => {
  test("a notice survives a write and a read unchanged", async () => {
    await withStateDirectory(async () => {
      const written = notice();
      writeContextNotice(written);
      expect(readContextNotice()).toEqual(written);
    });
  });

  test("the file sits beside the ledger and is not world-readable", async () => {
    await withStateDirectory(async (directory) => {
      writeContextNotice(notice());
      const path = contextNoticePath();
      expect(path).toBe(join(directory, "opencode-muse", "context-notice.json"));
      // POSIX mode bits are not modelled by Windows ACLs (ledger row U23);
      // the beside-the-ledger path above is the part Windows can check.
      if (process.platform !== "win32") {
        const info = await stat(path);
        expect(info.mode & 0o077).toBe(0);
      }
    });
  });

  test("the newest loss replaces the previous notice, not append", async () => {
    await withStateDirectory(async () => {
      writeContextNotice(notice({ atMs: 1, markers: 9 }));
      writeContextNotice(notice({ atMs: 2, markers: 1 }));
      const read = readContextNotice();
      expect(read?.atMs).toBe(2);
      expect(read?.markers).toBe(1);
    });
  });

  test("no notice reads as null, not as a zeroed notice", async () => {
    await withStateDirectory(async () => {
      // A zeroed notice would be indistinguishable from "nothing was lost",
      // which is the exact confusion this file exists to prevent.
      expect(readContextNotice()).toBeNull();
    });
  });

  test("a corrupt or partial file reads as null rather than as a guess", async () => {
    await withStateDirectory(async (directory) => {
      const path = contextNoticePath();
      await writeContextNotice(notice());
      const raw = await readFile(path, "utf8");
      for (const bad of [
        "{",
        "[]",
        JSON.stringify({ version: 1 }),
        raw.replace('"auditOk": true', '"auditOk": "yes"'),
        raw.replace('"level": 4', '"level": 7'),
        raw.replace('"action": "clipped"', '"action": "trimmed"'),
      ]) {
        await writeFile(path, bad, "utf8");
        expect(readContextNotice()).toBeNull();
      }
    });
  });

  test("a read-only state directory is not an error", async () => {
    await withStateDirectory(async (directory) => {
      const previous = process.env.XDG_STATE_HOME;
      // A path whose parent cannot be created: the write is best-effort, so the
      // turn it describes must not fail because the notice could not be stored.
      // Under a regular file, not `/dev/null/...`: that is a creatable
      // relative path on Windows, where the write would succeed.
      const blocker = join(directory, "blocker");
      await writeFile(blocker, "not a directory");
      process.env.XDG_STATE_HOME = join(blocker, "nope");
      try {
        expect(() => writeContextNotice(notice())).not.toThrow();
        expect(readContextNotice()).toBeNull();
      } finally {
        if (previous === undefined) delete process.env.XDG_STATE_HOME;
        else process.env.XDG_STATE_HOME = previous;
      }
    });
  });
});
