// Exclusive dataDir lock (spec §2.4 — mandatory).
//
// Rationale: two MCP hosts (Claude Desktop + Cursor) spawning depix-wallet-mcp
// against the same default ~/.depix-wallet would race the guardrail
// accounting (both read the window, both sign inside the individual cap, the
// sum exceeds the daily cap, last-writer-wins erases the other's entries) and
// clobber pending-withdrawals.json / updates/*.bin. The guardrail is the ONLY
// layer for sends/swaps/gift cards (§4.6), so this lock is not optional.
//
// Mechanics: `<dataDir>/.lock` created with O_EXCL containing PID + timestamp.
// A second process gets a typed WALLET_DIR_LOCKED immediately — no silent
// read-only fallback. Stale detection: if the recorded PID is dead (ESRCH),
// the lock is broken and taken over — by renaming it aside, so that of several
// processes judging the same dead lock exactly one captures it.

import { readFileSync } from "node:fs";
import { link, open, readdir, readFile, rename, stat, unlink } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { hostname, uptime } from "node:os";
import { join } from "node:path";
import { WalletError } from "../errors.js";
import { FILE_MODE } from "./fs-util.js";

export interface DirLock {
  readonly path: string;
  release(): Promise<void>;
}

function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means "alive but not ours" — still alive. Only ESRCH is dead.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * A per-boot identifier. On PID reuse, `process.kill(pid, 0)` alone cannot tell
 * a still-live original holder from an unrelated process that inherited the PID
 * after a reboot — pairing liveness with the boot id closes that hole (the
 * recorded holder is from a different boot ⇒ definitely stale). Linux exposes a
 * stable UUID; elsewhere we approximate from the boot time.
 */
/**
 * Boot id when the runtime cannot determine the boot (sandboxes deny the
 * uv_uptime / uv_os_gethostname syscalls with EPERM — e.g. macOS seatbelt,
 * hardened containers; mainnet e2e P1, 2026-07-11). sameBoot() treats this
 * value as SAME-boot against anything: we can never prove a different boot, so
 * stale-lock detection degrades to PID-liveness only — conservative (a live
 * holder's lock is never stolen), and create()/open() no longer crash.
 */
const BOOT_ID_UNKNOWN = "unknown";

function bootId(): string {
  try {
    return `linux:${readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()}`;
  } catch {
    /* no /proc (macOS) — fall through to the time-based derivation */
  }
  try {
    // Derive the boot epoch (seconds). uptime()/Date.now() jitter is
    // sub-second, far below any real reboot gap (compared with a tolerance in
    // sameBoot()), so this is a stable per-boot value.
    return `time:${hostname()}:${Math.round(Date.now() / 1000 - uptime())}`;
  } catch {
    // Sandboxed runtime denied the syscall(s) — see BOOT_ID_UNKNOWN.
    return BOOT_ID_UNKNOWN;
  }
}

/**
 * Whether two boot ids denote the same boot. A DIFFERENT boot is only ever
 * concluded from a decisive same-scheme comparison: two linux UUIDs that
 * differ, or two time-derived epochs more than 60s apart (the tolerance
 * absorbs uptime()/Date.now() jitter while staying far under any reboot gap).
 * Everything else — an UNKNOWN id (sandboxed runtime), mixed forms (one
 * process read /proc, the other fell back to the time derivation), or
 * unparseable values — proves nothing about the boot, so it compares as SAME
 * boot: the caller then relies on PID liveness alone rather than stealing a
 * possibly-live lock.
 */
function sameBoot(a: string, b: string): boolean {
  if (a === b) return true;
  if (a === BOOT_ID_UNKNOWN || b === BOOT_ID_UNKNOWN) return true;
  if (a.startsWith("linux:") && b.startsWith("linux:")) return false; // UUIDs differ — decisive
  if (a.startsWith("time:") && b.startsWith("time:")) {
    const sa = Number.parseInt(a.slice(a.lastIndexOf(":") + 1), 10);
    const sb = Number.parseInt(b.slice(b.lastIndexOf(":") + 1), 10);
    if (Number.isFinite(sa) && Number.isFinite(sb)) return Math.abs(sa - sb) <= 60;
  }
  // Mixed or unparseable forms — no boot evidence either way; stay conservative.
  return true;
}

// A captured stale lock is parked under this prefix for the moment between the
// rename that takes it and the unlink that drops it. Anything older than the
// max age was orphaned by a process that died in between.
const TOMBSTONE_PREFIX = ".lock.stale.";
const TOMBSTONE_MAX_AGE_MS = 5 * 60_000;

/** Raw content of a lock file, or null when it cannot be read. */
async function readLock(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

/** The pid a lock file records, or null when it is missing or unparseable. */
async function lockHolderPid(lockPath: string): Promise<number | null> {
  const content = await readLock(lockPath);
  if (content === null) return null;
  const parsed = Number.parseInt(content, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

// The pid also travels as a DETAIL: the `backup` ceremony rewrites this message
// for a human ("quit the app holding it"), and reading the holder back out of
// prose would break the first time the prose changes.
function lockedError(pid: number | null): WalletError {
  return new WalletError(
    "WALLET_DIR_LOCKED",
    `Data dir is locked by another process (pid ${pid}). ` +
      "Two processes must not share a wallet dataDir — use distinct DEPIX_WALLET_DIR " +
      "values (distinct wallets) or a single shared process.",
    { details: { pid } }
  );
}

/**
 * Drop tombstones left by a process that died between capturing a stale lock
 * and dropping it. Best-effort: leftovers are clutter, never a reason to refuse
 * the lock.
 */
async function sweepTombstones(dataDir: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(dataDir);
  } catch {
    return;
  }
  const cutoff = Date.now() - TOMBSTONE_MAX_AGE_MS;
  await Promise.all(
    names
      .filter((name) => name.startsWith(TOMBSTONE_PREFIX))
      .map(async (name) => {
        const path = join(dataDir, name);
        try {
          if ((await stat(path)).mtimeMs < cutoff) await unlink(path);
        } catch {
          // Already gone, or another contender is sweeping the same file.
        }
      })
  );
}

async function tryCreate(lockPath: string): Promise<boolean> {
  try {
    const fh = await open(lockPath, "wx", FILE_MODE);
    try {
      await fh.writeFile(`${process.pid}\n${Date.now()}\n${bootId()}\n`);
      await fh.sync();
    } finally {
      await fh.close();
    }
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
}

/**
 * Acquire the exclusive lock for a dataDir. Throws WALLET_DIR_LOCKED when
 * another live process holds it.
 */
export async function acquireDirLock(dataDir: string): Promise<DirLock> {
  const lockPath = join(dataDir, ".lock");

  // Two passes: initial attempt, then one retry after breaking a stale lock.
  for (let attempt = 0; attempt < 2; attempt++) {
    if (await tryCreate(lockPath)) {
      // The create is exclusive, but a contender still acting on an older lock
      // can remove this one right after it: a holder whose pid is not the one
      // on disk owns nothing, and returning it would put two processes in the
      // same dataDir. An unreadable file proves nothing and must not refuse a
      // legitimate boot.
      const holder = await lockHolderPid(lockPath);
      if (holder !== null && holder !== process.pid) throw lockedError(holder);
      return {
        path: lockPath,
        async release() {
          try {
            const content = await readFile(lockPath, "utf8");
            const ownerPid = Number.parseInt(content, 10);
            if (ownerPid === process.pid) {
              await unlink(lockPath);
            }
          } catch {
            // Already gone — nothing to release.
          }
        }
      };
    }

    // Lock exists. Stale (dead PID / unparseable / different boot) → break it
    // and retry once.
    let ownerPid: number | null;
    let ownerBootId: string | null = null;
    const staleContent = await readLock(lockPath);
    if (staleContent === null) {
      ownerPid = null; // unreadable → treat as stale
    } else {
      const lines = staleContent.split("\n");
      const parsed = Number.parseInt(lines[0] ?? "", 10);
      ownerPid = Number.isInteger(parsed) && parsed > 0 ? parsed : null;
      // Line 3 (boot id) is absent in pre-existing 2-line lock files — null then.
      ownerBootId = lines[2]?.trim() ? lines[2].trim() : null;
    }

    // Held only when the PID is alive AND (the recorded boot matches OR no boot
    // id was recorded — stay conservative for legacy lock files). A live PID
    // recorded under a DIFFERENT boot is a reused PID from a prior boot: stale.
    const heldByLiveProcess =
      ownerPid !== null &&
      pidIsAlive(ownerPid) &&
      (ownerBootId === null || sameBoot(ownerBootId, bootId()));

    if (heldByLiveProcess) {
      throw lockedError(ownerPid);
    }

    // Capture the stale lock with rename(2): it moves a given file exactly
    // once, so of several contenders that judged it stale only one takes it —
    // the others see ENOENT and settle against the winner's fresh lock on the
    // retry. Deleting in place instead leaves a window in which a contender
    // whose unlink lags erases a lock created AFTER its own decision, and both
    // processes end up holding the dataDir.
    await sweepTombstones(dataDir);
    const tomb = join(dataDir, `${TOMBSTONE_PREFIX}${process.pid}.${randomBytes(4).toString("hex")}`);
    try {
      await rename(lockPath, tomb);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue; // captured by a contender first
      // rename refused (an fs that does not offer it): fail closed rather than
      // fall back to the delete-then-create race this replaces.
      throw new WalletError(
        "WALLET_DIR_LOCKED",
        `Could not break the stale lock at ${lockPath}: ${String((err as Error)?.message ?? err)}`,
        { cause: err }
      );
    }

    if ((await readLock(tomb)) === staleContent) {
      await unlink(tomb).catch(() => {});
    } else {
      // Not the file that was judged: a contender wrote a fresh lock between
      // the read and the rename. Put it back — with link(2), which refuses to
      // overwrite, so a third lock created meanwhile survives — and let the
      // retry report the dataDir as held.
      await link(tomb, lockPath).catch(() => {});
      await unlink(tomb).catch(() => {});
    }
  }

  throw new WalletError(
    "WALLET_DIR_LOCKED",
    "Data dir lock could not be acquired (lost the race twice)"
  );
}
