// Trustless Esplora recovery, UTXO candidate merge, deferred watch cleanup,
// broadcast error classification, and consecutive-send UTXO freshness
// (frontend commits 6584dfa, 7edc86c, 7369b40, ae73452 parity).
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BoltzConvert,
  type BoltzConvertDeps,
  type BoltzWalletContext
} from "../../src/wallet-engine/convert/boltz/convert.js";
import type { BoltzClient } from "../../src/wallet-engine/convert/boltz/client.js";
import { assertTimeoutInBounds } from "../../src/wallet-engine/convert/boltz/lightning.js";
import {
  forceSwapProvider,
  getProviderById,
  resetSwapProviderSelection
} from "../../src/wallet-engine/convert/boltz/providers.js";
import {
  refundChainSwap,
  refundSubmarineSwap,
  type ChainRefundRecord,
  type SubmarineRefundRecord
} from "../../src/wallet-engine/convert/boltz/refund.js";
import {
  REVERSE_PHASE,
  resumeReverseSwap,
  type ReverseSwapRecord
} from "../../src/wallet-engine/convert/boltz/reverse.js";
import {
  BoltzSwapStore,
  type StoredReverseSwap,
  type StoredStablecoinSwap,
  type StoredSubmarineSwap
} from "../../src/wallet-engine/convert/boltz/store.js";
import { assertLockupAddressBindsToUser } from "../../src/wallet-engine/convert/boltz/verify-lockup.js";
import { ASSETS } from "../../src/wallet-engine/assets.js";
import { SwapQuoteStream } from "../../src/wallet-engine/convert/sideswap.js";
import type { SideSwapClient } from "../../src/wallet-engine/convert/sideswap-client.js";
import type { ConvertWalletHooks } from "../../src/wallet-engine/convert/hooks.js";
import { descriptorFromMnemonic } from "../../src/wallet-engine/engine/lwk.js";
import { isDepixSdkError, WalletError } from "../../src/wallet-engine/errors.js";
import type { Logger } from "../../src/wallet-engine/logger.js";
import { UpdateStore } from "../../src/wallet-engine/store/update-store.js";
import {
  BROADCAST_FAILURE_KINDS,
  SyncEngine,
  classifyBroadcastError,
  type EsploraClientLike,
  type EsploraProvider
} from "../../src/wallet-engine/sync/sync.js";
import { DepixWallet } from "../../src/wallet-engine/wallet.js";
import { buildHonestSubmarineLockup, TEST_INVOICE_LIVE } from "./support/boltz.js";

const KNOWN_MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const LOCKUP_ADDRESS =
  "lq1qqfk0uw9vlmqlggzs7cxmw49x8ks37l87udspmpt3ssgxjrkqqlww63xvus3c5gaz89r2kd393c4fvurwxf06qj87y2kd3vsln";
const SILENT_LOGGER: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const SALT_B64 = Buffer.from(new Uint8Array(16).fill(7)).toString("base64");
const PASSPHRASE = "correct-horse-battery-staple";
const TXID_A = "a".repeat(64);
const TXID_B = "b".repeat(64);

let dataDir: string;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "depix-esplora-recovery-"));
});
afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
  resetSwapProviderSelection();
  forceSwapProvider("boltz");
});

// ─── 1. SyncEngine trustless Esplora REST helpers (6584dfa) ─────────────────

describe("SyncEngine Esplora recovery helpers (getChainTipHeight, fetchRawTxHex, fetchAddressUtxos, broadcastRawTxHex)", () => {
  function makeSyncEngine(providers: EsploraProvider[], fetchImpl: typeof fetch): SyncEngine {
    return new SyncEngine({
      descriptor: descriptorFromMnemonic(KNOWN_MNEMONIC),
      dataDir,
      updateStore: new UpdateStore(dataDir),
      providers,
      worker: false,
      fetchImpl,
      logger: SILENT_LOGGER
    });
  }

  const TWO_PROVIDERS: EsploraProvider[] = [
    { name: "p0", url: "https://primary.example/api", waterfalls: true },
    { name: "p1", url: "https://secondary.example/api", waterfalls: false }
  ];

  it("getChainTipHeight reads plain-text height and rotates on upstream error", async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request) =>
      String(url).startsWith("https://primary.example/")
        ? ({ ok: false, status: 502, text: async () => "" } as Response)
        : ({ ok: true, status: 200, text: async () => "3210456\n" } as Response)
    );
    const engine = makeSyncEngine(TWO_PROVIDERS, fetchMock as unknown as typeof fetch);
    expect(await engine.getChainTipHeight()).toBe(3_210_456);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("fetchRawTxHex validates txid format, fetches valid hex, and rotates on error", async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request) =>
      String(url).startsWith("https://primary.example/")
        ? ({ ok: false, status: 502, text: async () => "" } as Response)
        : ({ ok: true, status: 200, text: async () => "deadbeef\n" } as Response)
    );
    const engine = makeSyncEngine(TWO_PROVIDERS, fetchMock as unknown as typeof fetch);
    expect(await engine.fetchRawTxHex(TXID_A)).toBe("deadbeef");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await engine.fetchRawTxHex("not-a-txid")).toBeNull();
    expect(await engine.fetchRawTxHex("../etc/passwd")).toBeNull();
  });

  it("fetchAddressUtxos fetches UTXO array and rejects path-traversal addresses", async () => {
    const utxos = [{ txid: TXID_A, vout: 0, value: 10_000 }];
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => utxos }) as Response);
    const engine = makeSyncEngine(TWO_PROVIDERS, fetchMock as unknown as typeof fetch);
    expect(await engine.fetchAddressUtxos(LOCKUP_ADDRESS)).toEqual(utxos);
    expect(await engine.fetchAddressUtxos("../bad")).toBeNull();
    expect(await engine.fetchAddressUtxos("short")).toBeNull();
  });

  it("broadcastRawTxHex posts text/plain hex, stops on 4xx node rejection, and deduplicates identical proxy URLs", async () => {
    const okFetch = vi.fn(async () => ({ ok: true, status: 200, text: async () => `${TXID_A}\n` }) as Response);
    const okEngine = makeSyncEngine(TWO_PROVIDERS, okFetch as unknown as typeof fetch);
    expect(await okEngine.broadcastRawTxHex("deadbeef")).toEqual({ id: TXID_A });
    expect(okFetch).toHaveBeenCalledWith(
      "https://primary.example/api/tx",
      expect.objectContaining({
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: "deadbeef",
        credentials: "omit"
      })
    );

    // 400 node rejection stops immediately (never double-broadcasts to sibling).
    const rejectFetch = vi.fn(
      async () => ({ ok: false, status: 400, text: async () => "non-final" }) as Response
    );
    const rejectEngine = makeSyncEngine(TWO_PROVIDERS, rejectFetch as unknown as typeof fetch);
    await expect(rejectEngine.broadcastRawTxHex("deadbeef")).rejects.toThrow(/non-final/);
    expect(rejectFetch).toHaveBeenCalledTimes(1);

    // Deduplicates waterfalls + vanilla sharing the same proxy base URL.
    const dupProviders: EsploraProvider[] = [
      { name: "depix-proxy-waterfalls", url: "https://proxy.example/api/esplora", waterfalls: true },
      { name: "depix-proxy-esplora", url: "https://proxy.example/api/esplora", waterfalls: false }
    ];
    const failFetch = vi.fn(
      async () => ({ ok: false, status: 502, text: async () => "Bad Gateway" }) as Response
    );
    const dupEngine = makeSyncEngine(dupProviders, failFetch as unknown as typeof fetch);
    await expect(dupEngine.broadcastRawTxHex("deadbeef")).rejects.toThrow(/Bad Gateway/);
    expect(failFetch).toHaveBeenCalledTimes(1);
  });
});

// ─── 2. Broadcast error classification & stop-on-node-verdict (ae73452) ─────

describe("classifyBroadcastError & SyncEngine.broadcast verdicts (ae73452 parity)", () => {
  it("classifies Elements RPC rejections cleanly and sanitizes hex strings", () => {
    expect(
      classifyBroadcastError(
        new Error(
          "Failed to parse response to txid. Response: sendrawtransaction RPC error -25: bad-txns-inputs-missingorspent, Error: failed to parse hex digit"
        )
      )
    ).toEqual({
      kind: BROADCAST_FAILURE_KINDS.INPUTS_SPENT,
      detail: "bad-txns-inputs-missingorspent"
    });

    expect(
      classifyBroadcastError(
        new Error("sendrawtransaction RPC error -27: Transaction already in block chain, Error: parse")
      )
    ).toEqual({
      kind: BROADCAST_FAILURE_KINDS.ALREADY_IN_CHAIN,
      detail: "Transaction already in block chain"
    });

    expect(
      classifyBroadcastError(new Error("RPC error -26: min relay fee not met, Error: parse"))
    ).toEqual({
      kind: BROADCAST_FAILURE_KINDS.FEE_TOO_LOW,
      detail: "min relay fee not met"
    });

    expect(
      classifyBroadcastError(
        new Error(`RPC error -26: dust output ${TXID_A}, Error: parse`)
      )
    ).toEqual({
      kind: BROADCAST_FAILURE_KINDS.REJECTED,
      detail: "dust output …"
    });

    expect(classifyBroadcastError(new Error("error sending request"))).toEqual({
      kind: BROADCAST_FAILURE_KINDS.NETWORK,
      detail: "unreachable"
    });
  });

  it("stops provider rotation immediately on a definitive node verdict (inputs_spent)", async () => {
    const attempts: string[] = [];
    const engine = new SyncEngine({
      descriptor: descriptorFromMnemonic(KNOWN_MNEMONIC),
      dataDir,
      updateStore: new UpdateStore(dataDir),
      providers: [
        { name: "p0", url: "https://p0.example", waterfalls: true },
        { name: "p1", url: "https://p1.example", waterfalls: false }
      ],
      worker: false,
      logger: SILENT_LOGGER,
      clientFactory: (provider): EsploraClientLike => ({
        fullScan: async () => undefined,
        broadcast: async () => {
          attempts.push(provider.name);
          throw new Error("sendrawtransaction RPC error -25: bad-txns-inputs-missingorspent");
        },
        free: () => {}
      })
    });

    const err = await engine.broadcast({} as never).catch((e: unknown) => e);
    expect(isDepixSdkError(err, "BROADCAST_FAILED")).toBe(true);
    expect((err as WalletError).details).toMatchObject({
      reason: "inputs_spent",
      detail: "bad-txns-inputs-missingorspent",
      retryable: true,
      unanswered: false
    });
    expect(attempts).toEqual(["p0"]); // stopped on node verdict — never retried p1
  });

  it("treats already_in_chain on broadcast(pset) as success when localTxid is extractable", async () => {
    const fakePset = {
      extractTx: () => ({
        txid: () => ({ toString: () => TXID_A }),
        free: () => {}
      })
    };
    const engine = new SyncEngine({
      descriptor: descriptorFromMnemonic(KNOWN_MNEMONIC),
      dataDir,
      updateStore: new UpdateStore(dataDir),
      providers: [{ name: "p0", url: "https://p0.example", waterfalls: true }],
      worker: false,
      logger: SILENT_LOGGER,
      clientFactory: (): EsploraClientLike => ({
        fullScan: async () => undefined,
        broadcast: async () => {
          throw new Error("RPC error -27: Transaction already in block chain");
        },
        free: () => {}
      })
    });

    expect(await engine.broadcast(fakePset as never)).toBe(TXID_A);
  });
});

// ─── 3. Trustless refund UTXO candidate merge + decoy guard + fallback (7369b40) ─

describe("refundSubmarineSwap / refundChainSwap — Esplora candidate merge, decoy defense & trustless fallback", () => {
  const SUB_RECORD: SubmarineRefundRecord = {
    swapId: "sub-esplora",
    claimPublicKey: "03" + "cc".repeat(32),
    swapTree: { claimLeaf: {}, refundLeaf: {} },
    blindingKey: "dd".repeat(32),
    timeoutBlockHeight: 1_000_000,
    refundPrivateKeyHex: "aa".repeat(32),
    refundPublicKeyHex: "02" + "bb".repeat(32),
    lockupAddress: LOCKUP_ADDRESS,
    expectedAmountSats: 50_000
  };

  it("ALWAYS merges Esplora UTXO candidates even when provider returns a dust decoy, enforces minInputSum first, and sets hasRemainingUtxos", async () => {
    const seenArgs: Array<{ lockupTxHex: string; minInputSum?: number }> = [];
    const refund = vi.fn(
      async (a: { lockupTxHex: string; minInputSum?: number; cooperative?: boolean }) => {
        seenArgs.push({ lockupTxHex: a.lockupTxHex, minInputSum: a.minInputSum });
        // Simulate dust decoy failing minInputSum = 50_000, while real lockup passes!
        if (a.lockupTxHex === "decoy-hex" && (a.minInputSum ?? 0) >= 50_000) {
          throw new Error("refund: lockup output pays 546 sats, below expected 50000");
        }
        return `refund-for-${a.lockupTxHex}`;
      }
    );
    const broadcast = vi.fn(async () => ({ id: TXID_B }));

    const res = await refundSubmarineSwap(SUB_RECORD, {
      provider: getProviderById("boltz"),
      getRefundAddress: async () => LOCKUP_ADDRESS,
      // Online provider returns ONLY the dust decoy; Esplora has both UTXOs.
      getLockupHex: async () => "decoy-hex",
      getLockupTxHexes: async () => ({ hexes: ["decoy-hex", "real-lockup-hex"], utxoCount: 2 }),
      refund: refund as never,
      broadcast
    });

    expect(res).toEqual({
      refundTxId: TXID_B,
      cooperative: true,
      hasRemainingUtxos: true
    });
    expect(seenArgs).toEqual([
      { lockupTxHex: "decoy-hex", minInputSum: 50_000 },
      { lockupTxHex: "real-lockup-hex", minInputSum: 50_000 }
    ]);
    expect(broadcast).toHaveBeenCalledWith("L-BTC", "refund-for-real-lockup-hex");
  });

  it("uses trustless Esplora broadcastFallback first on timeout refund when retired provider is offline", async () => {
    const broadcastFallback = vi.fn(async () => ({ id: TXID_B }));
    const res = await refundSubmarineSwap(SUB_RECORD, {
      provider: getProviderById("boltz"), // retired Boltz
      getRefundAddress: async () => LOCKUP_ADDRESS,
      getLockupHex: async () => {
        throw new Error("401 Unauthorized");
      },
      getLockupTxHexes: async () => ({ hexes: ["esplora-lockup-hex"], utxoCount: 1 }),
      getBlockHeight: async () => 1_000_050, // >= timeoutBlockHeight
      refund: (async (a: { cooperative?: boolean }) => {
        if (a.cooperative) throw new Error("401 Unauthorized");
        return "uncoop-refund-hex";
      }) as never,
      broadcastFallback
    });

    expect(res).toEqual({ refundTxId: TXID_B, cooperative: false });
    expect(broadcastFallback).toHaveBeenCalledWith("uncoop-refund-hex");
  });

  it("refundChainSwap merges Esplora candidates and supports trustless timeout broadcastFallback", async () => {
    const chainRecord: ChainRefundRecord = {
      swapId: "chain-esplora",
      serverPublicKey: "03" + "cc".repeat(32),
      swapTree: { claimLeaf: {}, refundLeaf: {} },
      timeoutBlockHeight: 1_000_000,
      refundPrivateKeyHex: "aa".repeat(32),
      refundPublicKeyHex: "02" + "bb".repeat(32),
      lockupAddress: LOCKUP_ADDRESS,
      lockAmountSats: 25_000
    };
    const broadcastFallback = vi.fn(async () => ({ id: TXID_A }));
    const res = await refundChainSwap(chainRecord, {
      provider: getProviderById("boltz"),
      getRefundAddress: async () => LOCKUP_ADDRESS,
      getLockupHex: async () => {
        throw new Error("provider down");
      },
      getLockupTxHexes: async () => ({ hexes: ["chain-lockup-hex"], utxoCount: 1 }),
      getBlockHeight: async () => 1_000_010,
      refund: (async (a: { cooperative?: boolean }) => {
        if (a.cooperative) throw new Error("provider down");
        return "chain-uncoop-hex";
      }) as never,
      broadcastFallback
    });
    expect(res).toEqual({ refundTxId: TXID_A, cooperative: false });
    expect(broadcastFallback).toHaveBeenCalledWith("chain-uncoop-hex");
  });
});

// ─── 4. Trustless reverse swap recovery via Esplora (6584dfa / 7edc86c) ─────

describe("resumeReverseSwap — proactive Esplora on-chain lockup claim & broadcastFallback", () => {
  const REV_RECORD: ReverseSwapRecord = {
    swapId: "rev-esplora",
    invoice: TEST_INVOICE_LIVE,
    lockupAddress: LOCKUP_ADDRESS,
    onchainAmount: 40_000,
    swapTree: {},
    refundPublicKey: "03" + "cc".repeat(32),
    timeoutBlockHeight: 1_000_100,
    claimAddress: LOCKUP_ADDRESS,
    preimageHex: "11".repeat(32),
    claimPublicKeyHex: "02" + "22".repeat(32),
    claimPrivateKeyHex: "33".repeat(32)
  };

  it("claims an unspent on-chain lockup via Esplora and finishes COMPLETED when provider WS is silent", async () => {
    const tried: string[] = [];
    const broadcastFallback = vi.fn(async () => ({ id: TXID_A }));
    const outcome = await resumeReverseSwap(REV_RECORD, {
      provider: getProviderById("boltz"),
      deriveSecrets: async () => {
        throw new Error("unused");
      },
      getClaimAddress: async () => LOCKUP_ADDRESS,
      // Silent WS (provider offline)
      subscribe: () => () => {},
      // Dust decoy at index 0, real lockup at index 1
      getLockupTxHexes: async () => ({ hexes: ["dust-hex", "real-rev-hex"], utxoCount: 2 }),
      claim: async ({ lockupTxHex }) => {
        tried.push(lockupTxHex);
        if (lockupTxHex === "dust-hex") throw new Error("short lockup");
        return "signed-script-path-claim-hex";
      },
      // Simulate default broadcastApiTransaction failing -> falls back to Esplora!
      broadcastFallback
    });

    expect(tried).toEqual(["dust-hex", "real-rev-hex"]);
    expect(broadcastFallback).toHaveBeenCalledWith("signed-script-path-claim-hex");
    expect(outcome.phase).toBe(REVERSE_PHASE.COMPLETED);
    expect(outcome.record.claimTxId).toBe(TXID_A);
  });
});

// ─── 5. Deferred watch cleanup & offline timeout recovery in BoltzConvert (7369b40) ─

async function makeStore(): Promise<BoltzSwapStore> {
  return new BoltzSwapStore({
    dataDir,
    passphrase: PASSPHRASE,
    saltB64: SALT_B64,
    logger: SILENT_LOGGER
  });
}

describe("BoltzConvert — deferred watch cleanup & offline retired-provider recovery", () => {

  it("DEFERS watch cleanup and preserves refundPrivateKeyHex if provider spoofs 'transaction.claimed' while L-BTC is still unspent on Esplora", async () => {
    const store = await makeStore();
    const bus = new EventEmitter();
    let utxosOnChain: Array<{ txid: string; vout: number }> = [{ txid: TXID_A, vout: 0 }];
    const record: StoredSubmarineSwap = {
      type: "submarine",
      providerId: "satsrouting",
      swapId: "sub-spoof",
      invoice: TEST_INVOICE_LIVE,
      lockupAddress: LOCKUP_ADDRESS,
      expectedAmountSats: 10_000,
      invoiceSats: 9_900,
      swapTree: { claimLeaf: {}, refundLeaf: {} },
      claimPublicKey: "03" + "cc".repeat(32),
      timeoutBlockHeight: 1_000_100,
      refundPrivateKeyHex: "11".repeat(32),
      refundPublicKeyHex: "02" + "22".repeat(32),
      lockupTxid: TXID_A,
      state: "locked_up",
      createdAt: Date.now()
    };
    await store.put(record);

    const ctx: BoltzWalletContext = {
      store,
      logger: SILENT_LOGGER,
      lockupLbtc: async () => ({ txid: TXID_A }),
      getReceiveAddress: async () => LOCKUP_ADDRESS,
      getChainTipHeight: async () => 1_000_050, // not expired yet
      fetchAddressUtxos: async () => utxosOnChain,
      fetchRawTxHex: async () => "deadbeef",
      broadcastRawTxHex: async () => ({ id: TXID_B })
    };
    const fakeClient = {
      getSwapStatus: async () => ({ status: "transaction.claimed" }), // spoofed!
      subscribeSwap: (_id: string, onRaw: (raw: string) => void) => {
        bus.on("s", onRaw);
        return () => bus.removeAllListeners("s");
      },
      getChainHeight: async () => 1_000_050
    } as unknown as BoltzClient;

    const convert = new BoltzConvert(ctx, { client: fakeClient });
    const summary = await convert.resume();

    // Must NOT delete the record while Esplora still sees unspent L-BTC!
    expect(summary.removed).toBe(0);
    expect(summary.submarineResumed).toBe(1);
    expect(await store.get("sub-spoof")).not.toBeNull();

    // Spoofing on the live WS also must NOT delete the record while unspent!
    bus.emit("s", "transaction.claimed");
    await new Promise((r) => setTimeout(r, 20));
    expect(await store.get("sub-spoof")).not.toBeNull();

    // Once Esplora confirms 0 unspent UTXOs, a completion update cleans up!
    utxosOnChain = [];
    bus.emit("s", "transaction.claimed");
    await vi.waitFor(async () => expect(await store.get("sub-spoof")).toBeNull());
    convert.dispose();
  });

  it("recovers a legacy Boltz submarine swap via Esplora timeout refund when Boltz is offline (401) and keeps record when hasRemainingUtxos", async () => {
    const store = await makeStore();
    const record: StoredSubmarineSwap = {
      type: "submarine",
      providerId: "boltz",
      swapId: "sub-legacy-offline",
      invoice: TEST_INVOICE_LIVE,
      lockupAddress: LOCKUP_ADDRESS,
      expectedAmountSats: 20_000,
      invoiceSats: 19_500,
      swapTree: { claimLeaf: {}, refundLeaf: {} },
      claimPublicKey: "03" + "cc".repeat(32),
      timeoutBlockHeight: 1_000_000,
      refundPrivateKeyHex: "11".repeat(32),
      refundPublicKeyHex: "02" + "22".repeat(32),
      lockupTxid: TXID_A,
      state: "locked_up",
      createdAt: Date.now()
    };
    await store.put(record);

    const ctx: BoltzWalletContext = {
      store,
      logger: SILENT_LOGGER,
      lockupLbtc: async () => ({ txid: TXID_A }),
      getReceiveAddress: async () => LOCKUP_ADDRESS,
      getChainTipHeight: async () => 1_000_050, // past timeout!
      fetchAddressUtxos: async () => [
        { txid: TXID_A, vout: 0 },
        { txid: TXID_B, vout: 0 }
      ],
      fetchRawTxHex: async (id) => `hex-${id}`,
      broadcastRawTxHex: async () => ({ id: TXID_B })
    };
    const offlineBoltzClient = {
      getSwapStatus: async () => {
        throw new Error("Boltz API 401");
      },
      subscribeSwap: () => () => {},
      getChainHeight: async () => {
        throw new Error("Boltz API 401");
      }
    } as unknown as BoltzClient;

    const refundSubmarine: BoltzConvertDeps["refundSubmarine"] = vi.fn(async (_rec, deps) => {
      // Verify Esplora tip height and candidate fetcher were wired!
      expect(await deps.getBlockHeight?.()).toBe(1_000_050);
      const candidates = await deps.getLockupTxHexes?.(_rec);
      expect(candidates).toEqual({
        hexes: [`hex-${TXID_A}`, `hex-${TXID_B}`],
        utxoCount: 2,
        unknownUtxoCount: false
      });
      return { refundTxId: TXID_B, cooperative: false, hasRemainingUtxos: true };
    });

    const convert = new BoltzConvert(ctx, { client: offlineBoltzClient, refundSubmarine });
    const summary = await convert.resume();

    // Because hasRemainingUtxos was true, the swap is NOT marked fully refunded:
    // it stays in refund_pending (counted as resumed) so refundPrivateKeyHex
    // survives until Esplora confirms 0 UTXOs remain.
    expect(summary.submarineRefunded).toBe(0);
    expect(summary.submarineResumed).toBe(1);
    expect(refundSubmarine).toHaveBeenCalledTimes(1);
    const remaining = await store.get("sub-legacy-offline");
    expect(remaining).not.toBeNull();
    expect(remaining?.state).toBe("refund_pending");
    convert.dispose();
  });

  it("recovers an expired stablecoin swap via Esplora when Boltz is offline", async () => {
    const store = await makeStore();
    const stable: StoredStablecoinSwap = {
      type: "stablecoin",
      providerId: "boltz",
      swapId: "chain-offline",
      asset: "USDT",
      networkId: "arbitrum",
      claimAddress: "0x" + "a".repeat(40),
      lockupAddress: LOCKUP_ADDRESS,
      lockAmountSats: 30_000,
      serverPublicKey: "03" + "cc".repeat(32),
      swapTree: { claimLeaf: {}, refundLeaf: {} },
      timeoutBlockHeight: 1_000_000,
      refundPrivateKeyHex: "11".repeat(32),
      refundPublicKeyHex: "02" + "22".repeat(32),
      preimageHex: "22".repeat(32),
      evmPrivateKeyHex: "33".repeat(32),
      createdSwap: {},
      plan: {},
      lockupTxid: TXID_A,
      state: "locked_up",
      createdAt: Date.now()
    };
    await store.put(stable);

    const ctx: BoltzWalletContext = {
      store,
      logger: SILENT_LOGGER,
      lockupLbtc: async () => ({ txid: TXID_A }),
      getReceiveAddress: async () => LOCKUP_ADDRESS,
      getChainTipHeight: async () => 1_000_050,
      fetchAddressUtxos: async () => [{ txid: TXID_A, vout: 0 }],
      fetchRawTxHex: async () => "hex-chain",
      broadcastRawTxHex: async () => ({ id: TXID_B })
    };
    const offlineClient = {
      getSwapStatus: async () => {
        throw new Error("Boltz API 401");
      },
      subscribeSwap: () => () => {},
      getChainHeight: async () => {
        throw new Error("Boltz API 401");
      }
    } as unknown as BoltzClient;

    const refundChain = vi.fn(async () => ({ refundTxId: TXID_B, cooperative: false }));
    const convert = new BoltzConvert(ctx, {
      client: offlineClient,
      stablecoin: {
        getChainSwapTransactions: async () => {
          throw new Error("Boltz API 401");
        },
        refundChain
      }
    });

    const summary = await convert.resume();
    expect(summary.stablecoinRefunded).toBe(1);
    expect(refundChain).toHaveBeenCalledTimes(1);
    expect(await store.get("chain-offline")).toBeNull();
    convert.dispose();
  });
});

// ─── 6. Strict timeoutBlockHeight guards (7edc86c) ──────────────────────────

describe("invalid timeoutBlockHeight rejected fail-closed (7edc86c parity)", () => {
  it("assertTimeoutInBounds rejects NaN / non-integer / >= 500_000_000 timeout unconditionally", () => {
    for (const bad of [
      Number.NaN,
      undefined,
      "not-a-number",
      Number.POSITIVE_INFINITY,
      0,
      -1,
      500_000_000,
      1_700_000_000
    ]) {
      expect(() => assertTimeoutInBounds(bad, 1_000_000)).toThrow(/not a valid block height/i);
      expect(() => assertTimeoutInBounds(bad, null)).toThrow(/not a valid block height/i);
    }
  });

  it("assertLockupAddressBindsToUser rejects 0, negative, NaN, and >= 500_000_000 timeoutBlockHeight", async () => {
    const lk = await buildHonestSubmarineLockup();
    for (const bad of [0, -5, Number.NaN, 1.5, 500_000_000, 1_700_000_000]) {
      await expect(
        assertLockupAddressBindsToUser({
          swapType: "submarine",
          lockupAddress: lk.lockupAddress,
          swapTree: lk.swapTree,
          serverPublicKey: lk.claimPublicKey,
          refundPublicKey: lk.refundPublicKey,
          refundPrivateKey: lk.refundPrivateKey,
          expectedHash: lk.paymentHash,
          timeoutBlockHeight: bad
        })
      ).rejects.toSatisfy((e) => isDepixSdkError(e, "LOCKUP_TREE_MISMATCH"));
    }
  });
});

// ─── 7. Consecutive-send UTXO freshness guard in DepixWallet (ae73452) ──────

describe("DepixWallet consecutive-send UTXO freshness (ae73452 parity)", () => {
  it("refreshes the view until a previously spent outpoint disappears, or fails cleanly after budget", async () => {
    let utxoPresent = true;
    let syncCalls = 0;
    const wallet = await DepixWallet.restore({
      dataDir,
      passphrase: PASSPHRASE,
      mnemonic: KNOWN_MNEMONIC,
      sync: {
        worker: false,
        freshViewMaxWaitMs: 60,
        freshViewRetryMs: 15,
        clientFactory: (): EsploraClientLike => ({
          fullScan: async () => {
            syncCalls++;
            if (syncCalls >= 2) utxoPresent = false;
            return undefined;
          },
          broadcast: async () => TXID_A,
          free: () => {}
        })
      }
    });
    try {
      const internal = wallet as unknown as {
        noteSpentOutpoints: (ops: string[]) => void;
        ensureFreshViewForBuild: (w: unknown) => Promise<void>;
      };
      const fakeWollet = {
        neverScanned: () => false,
        utxos: () =>
          utxoPresent
            ? [{ outpoint: () => ({ txid: () => ({ toString: () => TXID_A }), vout: () => 0 }) }]
            : []
      };

      // Mark outpoint spent -> ensureFreshViewForBuild syncs until utxoPresent flips false.
      internal.noteSpentOutpoints([`${TXID_A}:0`]);
      await internal.ensureFreshViewForBuild(fakeWollet);
      expect(syncCalls).toBe(2);

      // Now simulate an indexer that NEVER reflects the spend within the budget -> refuses stale build!
      utxoPresent = true;
      syncCalls = 0;
      const stuckWollet = {
        neverScanned: () => false,
        utxos: () => [{ outpoint: () => ({ txid: () => ({ toString: () => TXID_B }), vout: () => 1 }) }]
      };
      internal.noteSpentOutpoints([`${TXID_B}:1`]);
      await expect(internal.ensureFreshViewForBuild(stuckWollet)).rejects.toSatisfy(
        (e: unknown) =>
          isDepixSdkError(e, "BROADCAST_FAILED") &&
          (e as WalletError).details?.reason === "inputs_spent"
      );
    } finally {
      await wallet.close();
    }
  });

  it("bounds a slow syncEngine.sync() to freshViewMaxWaitMs", async () => {
    const wallet = await DepixWallet.restore({
      dataDir,
      passphrase: PASSPHRASE,
      mnemonic: KNOWN_MNEMONIC,
      sync: {
        worker: false,
        freshViewMaxWaitMs: 60,
        freshViewRetryMs: 15,
        clientFactory: (): EsploraClientLike => ({
          fullScan: () => new Promise(() => {}), // hangs forever
          broadcast: async () => TXID_A,
          free: () => {}
        })
      }
    });
    try {
      const internal = wallet as unknown as {
        noteSpentOutpoints: (ops: string[]) => void;
        ensureFreshViewForBuild: (w: unknown) => Promise<void>;
      };
      const stuckWollet = {
        neverScanned: () => false,
        utxos: () => [{ outpoint: () => ({ txid: () => ({ toString: () => TXID_A }), vout: () => 0 }) }]
      };
      internal.noteSpentOutpoints([`${TXID_A}:0`]);
      const started = Date.now();
      await expect(internal.ensureFreshViewForBuild(stuckWollet)).rejects.toSatisfy((e: unknown) =>
        isDepixSdkError(e, "BROADCAST_FAILED")
      );
      expect(Date.now() - started).toBeLessThan(500);
    } finally {
      await wallet.close();
    }
  });
});

// ─── 8. Round-2 3-Layer Review Regression Tests ─────────────────────────────

describe("Round-2 3-Layer Review security & adversarial regressions", () => {
  it("[L1/L2/L3 HIGH] refundStablecoin never drops refundPrivateKeyHex on chainSwapNeverLocked while Esplora sees UTXOs or is unreachable", async () => {
    const store = await makeStore();
    const makeRec = (swapId: string): StoredStablecoinSwap => ({
      type: "stablecoin",
      providerId: "boltz",
      swapId,
      asset: "USDC",
      networkId: "arbitrum",
      claimAddress: "0x" + "a".repeat(40),
      lockupAddress: LOCKUP_ADDRESS,
      lockAmountSats: 25_000,
      serverPublicKey: "03" + "cc".repeat(32),
      swapTree: { claimLeaf: {}, refundLeaf: {} },
      timeoutBlockHeight: 1_000_000,
      refundPrivateKeyHex: "11".repeat(32),
      refundPublicKeyHex: "02" + "22".repeat(32),
      preimageHex: "22".repeat(32),
      evmPrivateKeyHex: "33".repeat(32),
      createdSwap: {},
      plan: {},
      lockupTxid: TXID_A,
      state: "refund_pending",
      outcome: "refund",
      createdAt: Date.now()
    });
    await store.put(makeRec("chain-unspent"));
    await store.put(makeRec("chain-esplora-down"));

    let utxoResponse: Array<{ txid: string; vout: number }> | null = [{ txid: TXID_A, vout: 0 }];
    const refundChain = vi.fn(async () => ({ refundTxId: TXID_B, cooperative: false, hasRemainingUtxos: true }));
    const ctx: BoltzWalletContext = {
      store,
      logger: SILENT_LOGGER,
      lockupLbtc: async () => ({ txid: TXID_A }),
      getReceiveAddress: async () => LOCKUP_ADDRESS,
      getChainTipHeight: async () => 1_000_100,
      fetchAddressUtxos: async () => utxoResponse,
      fetchRawTxHex: async () => "hex-real",
      broadcastRawTxHex: async () => ({ id: TXID_B })
    };
    const fakeBoltzClient = {
      getSwapStatus: async () => ({ status: "swap.expired" }),
      subscribeSwap: () => () => {},
      getChainHeight: async () => 1_000_100
    } as unknown as BoltzClient;

    const convert = new BoltzConvert(ctx, {
      client: fakeBoltzClient,
      stablecoin: {
        // Hostile/buggy Boltz claims no user lockup ever existed (404 / empty)
        getChainSwapTransactions: async () => ({}),
        refundChain
      }
    });

    // Case 1: Esplora proves UTXO is unspent -> record NOT dropped; refundChain runs instead!
    await convert.resume();
    expect(await store.get("chain-unspent")).not.toBeNull();
    expect(refundChain).toHaveBeenCalled();

    // Case 2: Esplora unreachable (null) -> record STILL NOT dropped!
    utxoResponse = null;
    await convert.resume();
    expect(await store.get("chain-esplora-down")).not.toBeNull();
    convert.dispose();
  });

  it("[L2 HIGH] dust decoy + Esplora outage: coop never drops minInputSum to 0; timeout partial sweep sets hasRemainingUtxos=true", async () => {
    const record: SubmarineRefundRecord = {
      swapId: "sub-dust-decoy",
      claimPublicKey: "02" + "11".repeat(32),
      swapTree: {},
      timeoutBlockHeight: 1_000_000,
      refundPrivateKeyHex: "aa".repeat(32),
      refundPublicKeyHex: "02" + "bb".repeat(32),
      lockupAddress: LOCKUP_ADDRESS,
      expectedAmountSats: 50_000
    };

    const calls: Array<{ cooperative?: boolean; minInputSum?: number }> = [];
    const res = await refundSubmarineSwap(record, {
      provider: getProviderById("satsrouting"),
      getRefundAddress: async () => LOCKUP_ADDRESS,
      // Single dust decoy returned by provider while Esplora /utxo is down (null)
      getLockupHex: async () => "dust-decoy-hex",
      getLockupTxHexes: async () => ({ hexes: [], utxoCount: null, unknownUtxoCount: true }),
      getBlockHeight: async () => 1_000_050,
      refund: async (args) => {
        calls.push({ cooperative: args.cooperative, minInputSum: args.minInputSum });
        if ((args.minInputSum ?? 0) >= 50_000) {
          throw new Error("refund: lockup output pays 1000 sats, below expected 50000");
        }
        return "signed-timeout-dust-sweep";
      },
      broadcastFallback: async () => ({ id: TXID_A })
    });

    // Cooperative pass ONLY tried minInputSum=50_000 (NEVER dropped to 0!).
    const coopCalls = calls.filter((c) => c.cooperative === true);
    expect(coopCalls).toEqual([{ cooperative: true, minInputSum: 50_000 }]);
    // Timeout script-path tried 50_000 first, then fell back to 0 (undefined)
    // and flagged hasRemainingUtxos: true so refundPrivateKeyHex is preserved!
    expect(res.cooperative).toBe(false);
    expect(res.hasRemainingUtxos).toBe(true);
  });

  it("[L1 HIGH + L3 MEDIUM-2] resumeStablecoin: bucket=done unspent returns without executeStablecoin; stuck pending/resume past timeout refunds immediately", async () => {
    const store = await makeStore();
    const mk = (swapId: string, timeoutBlockHeight: number): StoredStablecoinSwap => ({
      type: "stablecoin",
      providerId: "boltz",
      swapId,
      asset: "USDC",
      networkId: "arbitrum",
      claimAddress: "0x" + "a".repeat(40),
      lockupAddress: LOCKUP_ADDRESS,
      lockAmountSats: 20_000,
      serverPublicKey: "03" + "cc".repeat(32),
      swapTree: { claimLeaf: {}, refundLeaf: {} },
      timeoutBlockHeight,
      refundPrivateKeyHex: "11".repeat(32),
      refundPublicKeyHex: "02" + "22".repeat(32),
      preimageHex: "22".repeat(32),
      evmPrivateKeyHex: "33".repeat(32),
      createdSwap: {},
      plan: {},
      lockupTxid: TXID_A,
      state: "locked_up",
      createdAt: Date.now()
    });
    await store.put(mk("chain-spoof-done", 1_005_000)); // not expired yet
    await store.put(mk("chain-stuck-pending", 1_000_000)); // expired while Boltz says pending!

    const executeClaim = vi.fn(async () => ({ claimTransactionId: "0xclaim" }));
    const refundChain = vi.fn(async () => ({ refundTxId: TXID_B, cooperative: false }));
    const ctx: BoltzWalletContext = {
      store,
      logger: SILENT_LOGGER,
      lockupLbtc: async () => ({ txid: TXID_A }),
      getReceiveAddress: async () => LOCKUP_ADDRESS,
      getChainTipHeight: async () => 1_000_100,
      fetchAddressUtxos: async () => [{ txid: TXID_A, vout: 0 }],
      fetchRawTxHex: async () => "hex-chain",
      broadcastRawTxHex: async () => ({ id: TXID_B })
    };
    const fakeBoltzClient = {
      getSwapStatus: async (id: string) =>
        id === "chain-spoof-done" ? { status: "transaction.claimed" } : { status: "transaction.mempool" },
      subscribeSwap: () => () => {},
      getChainHeight: async () => 1_000_100
    } as unknown as BoltzClient;

    const convert = new BoltzConvert(ctx, {
      client: fakeBoltzClient,
      stablecoin: {
        execute: { executeRoute: executeClaim },
        getChainSwapTransactions: async () => ({ userLock: { hex: "hex-chain" } }),
        refundChain
      }
    });

    const summary = await convert.resume();
    expect(executeClaim).not.toHaveBeenCalled();
    expect(summary.stablecoinResumed).toBe(1);
    expect(summary.stablecoinRefunded).toBe(1);
    expect(refundChain).toHaveBeenCalledTimes(1);
    expect(await store.get("chain-spoof-done")).not.toBeNull();
    expect(await store.get("chain-stuck-pending")).toBeNull();
    convert.dispose();
  });

  it("[L1 HIGH] classifyBroadcastError treats bad-txns-inputs-duplicate as REJECTED, never ALREADY_IN_CHAIN", () => {
    const res = classifyBroadcastError(
      new Error("RPC error -26: bad-txns-inputs-duplicate")
    );
    expect(res.kind).toBe(BROADCAST_FAILURE_KINDS.REJECTED);
    expect(res.detail).toBe("bad-txns-inputs-duplicate");
  });

  it("[L3 HIGH] SwapQuoteStream.execute() notes ONLY the actual wallet outpoints spent by the PSET", async () => {
    const noted: string[][] = [];
    const hooks = {
      assertOpen: () => {},
      runExclusive: async <T>(fn: () => Promise<T>) => fn(),
      valuate: async () => 1_000,
      enforceGuardrails: async () => {},
      recordSpend: async () => {},
      noteSpentOutpoints: (ops: readonly string[]) => noted.push([...ops])
    } as unknown as ConvertWalletHooks;

    const fakeClient = {
      getQuote: async () => ({ pset: "cHNldA==", quoteId: 1, ttlMs: 30_000 }),
      takerSign: async () => ({ txid: TXID_B }),
      disconnect: () => {}
    } as unknown as SideSwapClient;

    // 2 UTXOs offered, but the signed PSET only spends the first one!
    const offeredUtxos = [
      { txid: TXID_A, vout: 0 },
      { txid: TXID_B, vout: 1 }
    ];
    const stream = new SwapQuoteStream({
      hooks,
      client: fakeClient,
      sub: { unsubscribe: () => {} },
      from: "DEPIX",
      to: "LBTC",
      requestedAmountSats: 10_000n,
      receiveAddress: LOCKUP_ADDRESS,
      expectedScriptHex: "0014" + "aa".repeat(20),
      offeredUtxos,
      signForeignPset: async (_pset, validate, _offered, onWalletInputsSpent) => {
        validate({
          outputScriptsHex: ["0014" + "aa".repeat(20)],
          netBalances: new Map([
            [ASSETS.DEPIX.id, -10_000n],
            [ASSETS.LBTC.id, 9_500n]
          ])
        });
        onWalletInputsSpent?.([`${TXID_A}:0`]);
        return "signed-pset";
      },
      now: () => 1_000
    });

    stream.push({
      quoteId: 1,
      sendAmount: 10_000n,
      recvAmount: 9_500n,
      serverFee: 0n,
      fixedFee: 0n,
      feeAsset: null,
      feeAssetId: null,
      ttlMs: 30_000,
      sendAsset: ASSETS.DEPIX.id,
      recvAsset: ASSETS.LBTC.id
    });
    const quote = await stream.next();
    await stream.execute(quote);

    expect(noted).toEqual([[`${TXID_A}:0`]]);
    stream.close();
  });

  it("[L2 MEDIUM] Esplora HTTP helpers enforce URL scheme, redirect=error, byte caps, and error sanitization", async () => {
    const seenInits: RequestInit[] = [];
    const providers: EsploraProvider[] = [
      { name: "insecure-remote", url: "http://evil.example.com/esplora", waterfalls: false },
      { name: "loopback-ok", url: "http://127.0.0.1:3002", waterfalls: false },
      { name: "https-ok", url: "https://esplora.example.com", waterfalls: false }
    ];
    const engine = new SyncEngine({
      descriptor: descriptorFromMnemonic(KNOWN_MNEMONIC),
      dataDir,
      updateStore: new UpdateStore(dataDir),
      providers,
      worker: false,
      logger: SILENT_LOGGER,
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        if (init) seenInits.push(init);
        const u = String(url);
        if (u.endsWith("/blocks/tip/height")) {
          // Oversized tip height (> 64 KiB) from loopback -> rejected, falls back to https!
          if (u.startsWith("http://127.0.0.1:3002")) {
            return { ok: true, status: 200, text: async () => "9".repeat(70_000) } as unknown as Response;
          }
          return { ok: true, status: 200, text: async () => "4194200" } as unknown as Response;
        }
        if (u.endsWith("/tx")) {
          return {
            ok: false,
            status: 400,
            text: async () => `sendrawtransaction error with secret ${"ab".repeat(32)} and ${"x".repeat(200)}`
          } as unknown as Response;
        }
        return { ok: false, status: 404, text: async () => "" } as unknown as Response;
      }) as typeof fetch
    });

    // Non-loopback HTTP URL is filtered out; loopback HTTP & HTTPS are allowed.
    expect(engine.resolveDistinctEsploraUrls()).toEqual([
      "http://127.0.0.1:3002",
      "https://esplora.example.com"
    ]);
    // Oversized body on provider 1 falls back to provider 2.
    expect(await engine.getChainTipHeight()).toBe(4_194_200);
    expect(seenInits.every((i) => i.redirect === "error" && i.credentials === "omit")).toBe(true);

    // broadcastRawTxHex sanitizes & truncates long error messages with hex strings.
    await expect(engine.broadcastRawTxHex("0200")).rejects.toSatisfy((e: unknown) => {
      const msg = (e as Error)?.message ?? "";
      return isDepixSdkError(e, "BROADCAST_FAILED") && msg.length <= 80 && !msg.includes("ab".repeat(32));
    });
  });

  it("[L3 MEDIUM-1 + L2 LOW-1] reverse swap: keeps secrets when lockup still unspent on failed/no-claim; failed proactive check keeps WS alive", async () => {
    // 1. Failed proactive on-chain check (e.g. dust UTXO) must NOT kill the WS watch.
    const emitter = new EventEmitter();
    const unsubscribe = vi.fn(() => emitter.removeAllListeners());
    const claimFn = vi.fn(async ({ lockupTxHex }: { lockupTxHex: string }) => {
      if (lockupTxHex === "dust-utxo-hex") throw new Error("dust below onchainAmount");
      return "signed-real-claim";
    });
    const record: ReverseSwapRecord = {
      swapId: "rev-proactive-dust",
      invoice: "lnbc100n1...",
      lockupAddress: LOCKUP_ADDRESS,
      onchainAmount: 20_000,
      swapTree: {},
      refundPublicKey: "02" + "11".repeat(32),
      timeoutBlockHeight: 1_000_100,
      claimAddress: LOCKUP_ADDRESS,
      preimageHex: "aa".repeat(32),
      claimPublicKeyHex: "02" + "bb".repeat(32),
      claimPrivateKeyHex: "cc".repeat(32)
    };
    const promise = resumeReverseSwap(record, {
      provider: getProviderById("satsrouting"),
      deriveSecrets: async () => {
        throw new Error("unused");
      },
      getClaimAddress: async () => LOCKUP_ADDRESS,
      subscribe: (_id, onRaw) => {
        emitter.on("s", onRaw);
        return unsubscribe;
      },
      getLockupTxHexes: async () => ({ hexes: ["dust-utxo-hex"], utxoCount: 1 }),
      getLockupTx: async () => ({ hex: "real-lockup-hex" }),
      claim: claimFn,
      broadcast: async () => ({ id: TXID_A })
    });

    // Wait for proactive check to run and fail on dust-utxo-hex
    await new Promise((r) => setTimeout(r, 25));
    expect(unsubscribe).not.toHaveBeenCalled();

    // Live WS later pushes transaction.mempool -> claims real-lockup-hex and settles!
    emitter.emit("s", "transaction.mempool");
    await new Promise((r) => setTimeout(r, 25));
    emitter.emit("s", "invoice.settled");
    const outcome = await promise;
    expect(outcome.phase).toBe(REVERSE_PHASE.COMPLETED);
    expect(outcome.record.claimTxId).toBe(TXID_A);

    // 2. Reverse swap FAILED while Esplora still sees unspent UTXO -> store record kept!
    const store = await makeStore();
    const storedRev: StoredReverseSwap = {
      ...record,
      swapId: "rev-spoof-failed",
      type: "reverse",
      providerId: "satsrouting",
      state: "awaiting_payment",
      createdAt: Date.now()
    };
    await store.put(storedRev);
    const revEmitter = new EventEmitter();
    const ctx: BoltzWalletContext = {
      store,
      logger: SILENT_LOGGER,
      lockupLbtc: async () => ({ txid: TXID_A }),
      getReceiveAddress: async () => LOCKUP_ADDRESS,
      fetchAddressUtxos: async () => [{ txid: TXID_A, vout: 0 }],
      fetchRawTxHex: async () => null
    };
    const fakeClient = {
      subscribeSwap: (_id: string, onRaw: (raw: string) => void) => {
        revEmitter.on("s", onRaw);
        return () => revEmitter.removeAllListeners();
      }
    } as unknown as BoltzClient;

    const convert = new BoltzConvert(ctx, { client: fakeClient });
    await convert.resume();
    revEmitter.emit("s", "swap.expired");
    await new Promise((r) => setTimeout(r, 25));
    // Record with preimageHex + claimPrivateKeyHex MUST NOT be deleted while UTXO sits on-chain!
    expect(await store.get("rev-spoof-failed")).not.toBeNull();
    convert.dispose();
  });
});
