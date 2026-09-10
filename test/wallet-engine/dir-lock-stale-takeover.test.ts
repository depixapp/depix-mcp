// Breaking a stale lock must be ATOMIC: of several processes that judged the
// same dead lock, exactly one may end up holding the dataDir.
//
// The window is real (measured on a busy machine: 2 of 30 aligned two-process
// boots). read → decide → delete → create is not atomic, so a contender whose
// delete lags in the libuv threadpool erases the winner's brand-new lock and
// then creates its own. Both processes then hold the same dataDir, both replay
// the boot resume over the same conversion plan (the cross-process double-spend
// convert/plan-store.ts names this lock as the only barrier against), and the
// guardrail window is rewritten last-writer-wins.
//
// The lag is scheduled deterministically below: the FIRST removal waits until
// the second contender has also decided to remove, and the SECOND is held until
// the first has finished taking the lock over.
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface RaceGate {
  seen: number;
  bothDecided: Promise<void>;
  markDecided: () => void;
  takeoverDone: Promise<void>;
  release: () => void;
}

let gate: RaceGate | null = null;
/** When set, the next read of the lock file reports a foreign holder. */
let foreignHolderOnNextRead = false;

function newGate(): RaceGate {
  let markDecided!: () => void;
  let release!: () => void;
  const bothDecided = new Promise<void>((resolve) => {
    markDecided = resolve;
    // A future implementation that removes nothing must fail an assertion, not
    // hang the suite for the whole test timeout.
    setTimeout(resolve, 2000).unref();
  });
  const takeoverDone = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { seen: 0, bothDecided, markDecided, takeoverDone, release };
}

/** Order the two contenders' removals (rename or unlink — either mechanism). */
async function passGate(): Promise<void> {
  const active = gate;
  if (!active) return;
  active.seen += 1;
  if (active.seen === 1) await active.bothDecided;
  else if (active.seen === 2) {
    active.markDecided();
    await active.takeoverDone;
  }
}

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    unlink: (async (path: string) => {
      await passGate();
      return actual.unlink(path);
    }) as typeof actual.unlink,
    rename: (async (from: string, to: string) => {
      await passGate();
      return actual.rename(from, to);
    }) as typeof actual.rename,
    readFile: (async (path: string, encoding: BufferEncoding) => {
      if (foreignHolderOnNextRead && String(path).endsWith(".lock")) {
        foreignHolderOnNextRead = false;
        return "4242\n0\ntime:another-host:1751000000\n";
      }
      return actual.readFile(path, encoding);
    }) as typeof actual.readFile,
  };
});

// Import AFTER the mock so dir-lock binds the scheduled fs functions.
const { acquireDirLock } = await import("../../src/wallet-engine/store/dir-lock.js");
type DirLock = Awaited<ReturnType<typeof acquireDirLock>>;

// PID far above any live range on the host: kill(pid, 0) fails ⇒ stale.
const STALE_LOCK = `999999999\n${Date.now()}\ntime:some-host:1751000000\n`;

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "depix-dirlock-race-"));
  gate = null;
  foreignHolderOnNextRead = false;
});
afterEach(async () => {
  gate = null;
  foreignHolderOnNextRead = false;
  await rm(dir, { recursive: true, force: true });
});

describe("acquireDirLock — two contenders breaking the SAME stale lock", () => {
  it("REGRESSION: exactly one acquires; the other gets WALLET_DIR_LOCKED", async () => {
    await writeFile(join(dir, ".lock"), STALE_LOCK, { mode: 0o600 });

    gate = newGate();
    const first = acquireDirLock(dir);
    const second = acquireDirLock(dir);
    // The held removal lands only after the other contender has fully taken
    // the lock over — the threadpool lag that makes the window observable.
    const releaseOnSettle = (p: Promise<DirLock>) =>
      p.then(
        () => gate?.release(),
        () => gate?.release()
      );
    releaseOnSettle(first);
    releaseOnSettle(second);
    const settled = await Promise.allSettled([first, second]);
    gate = null;

    const held = settled.filter((r) => r.status === "fulfilled");
    expect(held).toHaveLength(1);
    const refused = settled.find((r) => r.status === "rejected");
    expect(refused?.reason).toMatchObject({ code: "WALLET_DIR_LOCKED" });

    // The surviving lock file names the holder — not a file the loser wrote
    // over it, and not a deleted one.
    const [pid] = (await readFile(join(dir, ".lock"), "utf8")).split("\n");
    expect(Number.parseInt(pid ?? "", 10)).toBe(process.pid);

    await (held[0] as PromiseFulfilledResult<DirLock>).value.release();
  });

  it("takes a stale lock over and leaves no tombstone behind", async () => {
    await writeFile(join(dir, ".lock"), STALE_LOCK, { mode: 0o600 });
    const lock = await acquireDirLock(dir);
    const [pid] = (await readFile(join(dir, ".lock"), "utf8")).split("\n");
    expect(Number.parseInt(pid ?? "", 10)).toBe(process.pid);
    expect((await readdir(dir)).filter((name) => name.startsWith(".lock.stale."))).toEqual([]);
    await lock.release();
  });

  it("sweeps a tombstone orphaned by a process that died mid-takeover", async () => {
    const orphan = join(dir, ".lock.stale.4242.deadbeef");
    await writeFile(orphan, STALE_LOCK, { mode: 0o600 });
    const hoursAgo = new Date(Date.now() - 3600_000);
    await utimes(orphan, hoursAgo, hoursAgo);
    await writeFile(join(dir, ".lock"), STALE_LOCK, { mode: 0o600 });

    const lock = await acquireDirLock(dir);
    expect(existsSync(orphan)).toBe(false);
    await lock.release();
  });

  it("refuses the lock when the file created is replaced by another process's", async () => {
    // The create is exclusive, but a contender still deciding on an older lock
    // can remove it right after — returning here would hand out a lock the
    // dataDir does not record.
    foreignHolderOnNextRead = true;
    await expect(acquireDirLock(dir)).rejects.toMatchObject({
      code: "WALLET_DIR_LOCKED",
      details: { pid: 4242 },
    });
  });
});
