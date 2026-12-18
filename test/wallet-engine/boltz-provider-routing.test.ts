// A swap belongs to the backend that CREATED it (§5.3, frontend 6584dfa parity).
//
// Creation uses SATS Routing (the sole active Lightning provider, with NO
// fallback to retired Boltz/Coinos). Watching, claiming, and refunding follow
// the RECORD so legacy Boltz and Coinos swaps remain fully recoverable.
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
import {
  ensureBoltzConfig,
  resetBoltzConfigForTests
} from "../../src/wallet-engine/convert/boltz/client.js";
import {
  SWAP_PROVIDERS,
  forceSwapProvider,
  getProviderById,
  isStablecoinProviderLive,
  resetSwapProviderSelection,
  selectSwapProvider,
  type ProbeFetch,
  type SwapProvider
} from "../../src/wallet-engine/convert/boltz/providers.js";
import {
  BoltzSwapStore,
  type StoredReverseSwap,
  type StoredSubmarineSwap
} from "../../src/wallet-engine/convert/boltz/store.js";
import {
  refundSubmarineSwap,
  type RefundDeps,
  type RefundResult,
  type SubmarineRefundRecord
} from "../../src/wallet-engine/convert/boltz/refund.js";
import { receiveViaLightning, type ReverseDeps } from "../../src/wallet-engine/convert/boltz/reverse.js";
import { executeStablecoinRoute } from "../../src/wallet-engine/convert/boltz/stablecoin.js";
import type { Logger } from "../../src/wallet-engine/logger.js";
import { BoltzApiError, isDepixSdkError } from "../../src/wallet-engine/errors.js";
import { TEST_INVOICE_LIVE, TEST_PAYMENT_HASH } from "./support/boltz.js";

const SATS_ROUTING = getProviderById("satsrouting");
const BOLTZ = getProviderById("boltz");
const LOCKUP_ADDRESS =
  "lq1qqfk0uw9vlmqlggzs7cxmw49x8ks37l87udspmpt3ssgxjrkqqlww63xvus3c5gaz89r2kd393c4fvurwxf06qj87y2kd3vsln";
const SILENT_LOGGER: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const SALT_B64 = Buffer.from(new Uint8Array(16).fill(7)).toString("base64");
const PASSPHRASE = "correct-horse-battery-staple";

/** SATS Routing answering, Boltz disabled — the current production state. */
const satsRoutingLiveProbe: ProbeFetch = async (url) => ({
  status: 400,
  text: async () =>
    url.startsWith(SATS_ROUTING.apiUrl)
      ? '{"error":"1 is less than minimal of 100"}'
      : '{"error":"swap creation is disabled"}'
});

/** Both SATS Routing and Boltz answering — models Boltz stablecoin live concurrently. */
const allAliveProbe: ProbeFetch = async () => ({
  status: 400,
  text: async () => '{"error":"1 is less than minimal of 100"}'
});

let dataDir: string;
let store: BoltzSwapStore;
/** Every provider a client was built for, in order. */
let clientProviders: SwapProviderId[];
type SwapProviderId = SwapProvider["id"];

function fakeClient(provider: SwapProvider, over: Record<string, unknown> = {}): BoltzClient {
  clientProviders.push(provider.id);
  return {
    getSubmarinePairHash: async () => "pair-hash",
    createSubmarineSwap: async () => ({
      id: "sub-1",
      address: LOCKUP_ADDRESS,
      expectedAmount: 10_000,
      swapTree: { claimLeaf: {}, refundLeaf: {} },
      claimPublicKey: "03" + "cc".repeat(32),
      blindingKey: "dd".repeat(32),
      timeoutBlockHeight: 1_000_100
    }),
    getChainHeight: async () => 1_000_000,
    getSwapStatus: async () => ({ status: "swap.created" }),
    subscribeSwap: () => () => {},
    ...over
  } as unknown as BoltzClient;
}

function makeConvert(deps: BoltzConvertDeps = {}): { convert: BoltzConvert; ctx: BoltzWalletContext } {
  const ctx: BoltzWalletContext = {
    store,
    logger: SILENT_LOGGER,
    lockupLbtc: async () => ({ txid: "lockup_txid" }),
    getReceiveAddress: async () => LOCKUP_ADDRESS
  };
  return {
    convert: new BoltzConvert(ctx, {
      verifyLockup: vi.fn(async () => {}) as unknown as BoltzConvertDeps["verifyLockup"],
      ...deps
    }),
    ctx
  };
}

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "depix-boltz-provider-"));
  store = new BoltzSwapStore({ dataDir, passphrase: PASSPHRASE, saltB64: SALT_B64, logger: SILENT_LOGGER });
  clientProviders = [];
  resetSwapProviderSelection();
});

afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
  forceSwapProvider("boltz"); // restore the suite-wide pin from test/setup.ts
});

describe("creation follows SATS Routing (sole active Lightning provider)", () => {
  it("creates a Lightning send on SATS Routing and stamps providerId='satsrouting'", async () => {
    await selectSwapProvider({ fetchImpl: satsRoutingLiveProbe });
    const { convert } = makeConvert({ clientFactory: (p) => fakeClient(p) });

    const res = await convert.payLightningInvoice({ invoice: TEST_INVOICE_LIVE });

    expect(clientProviders).toEqual(["satsrouting"]);
    const stored = (await store.get(res.swapId)) as StoredSubmarineSwap;
    expect(stored.providerId).toBe("satsrouting");
    expect(stored.state).toBe("locked_up");
    convert.dispose();
  });

  it("stamps the record BEFORE the lockup, so a crash mid-funding still names the backend", async () => {
    await selectSwapProvider({ fetchImpl: satsRoutingLiveProbe });
    const ctxFailing = new BoltzConvert(
      {
        store,
        logger: SILENT_LOGGER,
        lockupLbtc: async () => {
          throw new Error("network reset after the node accepted the tx");
        },
        getReceiveAddress: async () => LOCKUP_ADDRESS
      },
      {
        clientFactory: (p) => fakeClient(p),
        verifyLockup: vi.fn(async () => {}) as unknown as BoltzConvertDeps["verifyLockup"]
      }
    );

    await expect(ctxFailing.payLightningInvoice({ invoice: TEST_INVOICE_LIVE })).rejects.toThrow(/network reset/);
    const { records } = await store.readAll();
    expect(records).toHaveLength(1);
    expect((records[0] as StoredSubmarineSwap).providerId).toBe("satsrouting");
    ctxFailing.dispose();
  });

  it("re-probes after a creation failure that blames the backend (and never falls back to retired providers)", async () => {
    const probe = vi.fn(satsRoutingLiveProbe);
    await selectSwapProvider({ fetchImpl: probe });
    const { convert } = makeConvert({
      clientFactory: (p) =>
        fakeClient(p, {
          createSubmarineSwap: async () => {
            throw new Error("swap creation is disabled");
          }
        })
    });

    await expect(convert.payLightningInvoice({ invoice: TEST_INVOICE_LIVE })).rejects.toSatisfy((e) =>
      isDepixSdkError(e, "SWAP_PROVIDER_UNAVAILABLE")
    );
    expect(clientProviders).toEqual(["satsrouting"]); // Boltz & Coinos were NEVER tried
    // The cached pick was dropped, so the next attempt probes SATS Routing again.
    await selectSwapProvider({ fetchImpl: probe });
    expect(probe.mock.calls).toHaveLength(2);
    convert.dispose();
  });
});

describe("recovery follows the RECORD, never the current selection (legacy Boltz & Coinos compatibility)", () => {
  async function seedSubmarine(providerId: SwapProviderId | undefined, state: StoredSubmarineSwap["state"]) {
    const record: StoredSubmarineSwap = {
      type: "submarine",
      ...(providerId ? { providerId } : {}),
      swapId: "sub-legacy",
      invoice: TEST_INVOICE_LIVE,
      lockupAddress: LOCKUP_ADDRESS,
      expectedAmountSats: 10_000,
      invoiceSats: 9_900,
      swapTree: { claimLeaf: {}, refundLeaf: {} },
      claimPublicKey: "03" + "cc".repeat(32),
      timeoutBlockHeight: 1_000_100,
      refundPrivateKeyHex: "11".repeat(32),
      refundPublicKeyHex: "02" + "22".repeat(32),
      lockupTxid: "lockup_txid",
      state,
      createdAt: Date.now()
    };
    await store.put(record);
    return record;
  }

  it("asks the CREATING backend for a retired Coinos swap's status, while the process is on SATS Routing", async () => {
    forceSwapProvider("satsrouting");
    await seedSubmarine("coinos", "locked_up");
    const { convert } = makeConvert({ clientFactory: (p) => fakeClient(p) });

    await convert.resume();

    expect(clientProviders).toEqual(["coinos"]);
    convert.dispose();
  });

  it("refunds a retired Coinos lockup through Coinos while the process is on SATS Routing", async () => {
    forceSwapProvider("satsrouting");
    await seedSubmarine("coinos", "refund_pending");
    const seen: Array<string | undefined> = [];
    const refundSubmarine = vi.fn(
      async (_record: SubmarineRefundRecord, deps: RefundDeps): Promise<RefundResult> => {
        seen.push(deps.provider?.id);
        return { refundTxId: "refund_txid", cooperative: true };
      }
    );
    const { convert } = makeConvert({ clientFactory: (p) => fakeClient(p), refundSubmarine });

    const summary = await convert.resume();

    expect(summary.submarineRefunded).toBe(1);
    expect(seen).toEqual(["coinos"]);
    convert.dispose();
  });

  it("MIGRATION: a record written before providers existed resumes on Boltz, never stalls", async () => {
    forceSwapProvider("satsrouting"); // the process has moved on to SATS Routing
    await seedSubmarine(undefined, "refund_pending");
    const seen: Array<string | undefined> = [];
    const refundSubmarine = vi.fn(
      async (_record: SubmarineRefundRecord, deps: RefundDeps): Promise<RefundResult> => {
        seen.push(deps.provider?.id);
        return { refundTxId: "refund_txid", cooperative: true };
      }
    );
    const { convert } = makeConvert({ clientFactory: (p) => fakeClient(p), refundSubmarine });

    const summary = await convert.resume();

    expect(summary).toMatchObject({ submarineRefunded: 1, discarded: 0, failed: 0 });
    expect(seen).toEqual(["boltz"]);
    convert.dispose();
  });

  it("MIGRATION: the store reads a pre-provider record back intact", async () => {
    const record = await seedSubmarine(undefined, "locked_up");
    const { records, tamperedIds } = await store.readAll();
    expect(tamperedIds).toEqual([]);
    expect(records[0]).toMatchObject({ swapId: record.swapId, state: "locked_up" });
    expect((records[0] as StoredSubmarineSwap).providerId).toBeUndefined();
  });

  it("re-watches a retired Boltz RECEIVE on Boltz while the process is on SATS Routing", async () => {
    forceSwapProvider("satsrouting");
    const reverse: StoredReverseSwap = {
      type: "reverse",
      providerId: "boltz",
      state: "awaiting_payment",
      createdAt: Date.now(),
      swapId: "rev-1",
      invoice: "lnbc1invoice",
      lockupAddress: LOCKUP_ADDRESS,
      onchainAmount: 9_000,
      swapTree: { claimLeaf: {}, refundLeaf: {} },
      refundPublicKey: "03" + "cc".repeat(32),
      timeoutBlockHeight: 1_000_100,
      claimAddress: LOCKUP_ADDRESS,
      preimageHex: "aa".repeat(32),
      claimPublicKeyHex: "02" + "bb".repeat(32),
      claimPrivateKeyHex: "cc".repeat(32)
    };
    await store.put(reverse);
    const { convert } = makeConvert({ clientFactory: (p) => fakeClient(p) });

    const summary = await convert.resume();

    expect(summary.reverseResumed).toBe(1);
    await vi.waitFor(() => expect(clientProviders).toEqual(["boltz"]));
    convert.dispose();
  });
});

describe("the stablecoin route stays on Boltz and refuses when Boltz is off", () => {
  it("throws SWAP_PROVIDER_UNAVAILABLE before creating anything, even while SATS Routing is live", async () => {
    await selectSwapProvider({ fetchImpl: satsRoutingLiveProbe }); // Lightning → SATS Routing
    expect(await isStablecoinProviderLive({ fetchImpl: satsRoutingLiveProbe })).toBe(false);
    const createRoute = vi.fn();
    const { convert } = makeConvert({
      clientFactory: (p) => fakeClient(p),
      stablecoin: { prepare: { createRoute: createRoute as never } }
    });

    const err = await convert
      .toStablecoin({
        asset: "USDT",
        networkId: "arbitrum",
        amountSats: 10_000,
        claimAddress: "0x1111111111111111111111111111111111111111"
      })
      .then(() => null)
      .catch((e: unknown) => e);

    expect(isDepixSdkError(err, "SWAP_PROVIDER_UNAVAILABLE")).toBe(true);
    expect((err as { details?: Record<string, unknown> }).details).toMatchObject({ provider: "boltz" });
    expect(createRoute).not.toHaveBeenCalled();
    expect(clientProviders).toEqual([]);
    convert.dispose();
  });
});

describe("refusals and stage boundaries on Lightning swaps", () => {
  const refuses = (name: string) => async (): Promise<never> => {
    throw new BoltzApiError(`${name}: swap creation is disabled`, { status: 400 });
  };

  it("NEVER retries once the lockup step is reached — a post-lock failure is final", async () => {
    forceSwapProvider("satsrouting");
    const lockupLbtc = vi.fn(async () => {
      throw new Error("swap creation is disabled — connection reset after the node accepted the tx");
    });
    const convert = new BoltzConvert(
      { store, logger: SILENT_LOGGER, lockupLbtc, getReceiveAddress: async () => LOCKUP_ADDRESS },
      {
        clientFactory: (p) => fakeClient(p),
        verifyLockup: vi.fn(async () => {}) as unknown as BoltzConvertDeps["verifyLockup"]
      }
    );

    await expect(convert.payLightningInvoice({ invoice: TEST_INVOICE_LIVE })).rejects.toThrow(/connection reset/);

    expect(clientProviders).toEqual(["satsrouting"]);
    expect(lockupLbtc).toHaveBeenCalledTimes(1);
    const { records } = await store.readAll();
    expect(records).toHaveLength(1);
    expect((records[0] as StoredSubmarineSwap).providerId).toBe("satsrouting");
    convert.dispose();
  });

  it("errors naming active providers when creation is refused and persists nothing", async () => {
    forceSwapProvider("satsrouting");
    const { convert } = makeConvert({
      clientFactory: (p) => fakeClient(p, { createSubmarineSwap: refuses(p.name) })
    });

    const err = await convert
      .payLightningInvoice({ invoice: TEST_INVOICE_LIVE })
      .then(() => null)
      .catch((e: unknown) => e);

    expect(isDepixSdkError(err, "SWAP_PROVIDER_UNAVAILABLE")).toBe(true);
    const message = (err as Error).message;
    for (const provider of SWAP_PROVIDERS) expect(message).toContain(provider.name);
    expect((err as { details?: { retryable?: boolean } }).details?.retryable).toBe(true);
    const { records } = await store.readAll();
    expect(records).toEqual([]);
    convert.dispose();
  });

  it("surfaces our own fail-closed guard errors directly without wrapping as SWAP_PROVIDER_UNAVAILABLE", async () => {
    forceSwapProvider("satsrouting");
    const { convert } = makeConvert({
      clientFactory: (p) =>
        fakeClient(p, {
          createSubmarineSwap: async () => ({
            id: "sub-1",
            address: LOCKUP_ADDRESS,
            expectedAmount: 10_000_000,
            swapTree: { claimLeaf: {}, refundLeaf: {} },
            claimPublicKey: "03" + "cc".repeat(32),
            blindingKey: "dd".repeat(32),
            timeoutBlockHeight: 1_000_100
          })
        })
    });

    await expect(convert.payLightningInvoice({ invoice: TEST_INVOICE_LIVE })).rejects.toSatisfy((e: unknown) =>
      isDepixSdkError(e, "LOCKUP_INFLATED")
    );
    expect(clientProviders).toEqual(["satsrouting"]);
    convert.dispose();
  });
});

describe("a Lightning flow on SATS Routing runs CONCURRENTLY with a stablecoin flow on Boltz", () => {
  beforeEach(() => {
    resetBoltzConfigForTests();
  });

  it("claims a SATS Routing receive on SATS Routing even when the socket fires from its own context", async () => {
    await ensureBoltzConfig();
    const { getBoltzApiUrl } = (await import("boltz-swaps/config")) as unknown as {
      getBoltzApiUrl: () => string;
    };
    forceSwapProvider("boltz"); // process pin differs from swap's provider
    const bus = new EventEmitter();
    const urls: Record<string, string> = {};

    const outcome = await receiveViaLightning(
      { amountSats: 50_000, pairHash: "reverse-pair-hash" },
      {
        provider: SATS_ROUTING,
        deriveSecrets: async () => ({
          preimage: new Uint8Array(32).fill(1),
          preimageHash: Uint8Array.from(Buffer.from(TEST_PAYMENT_HASH, "hex")),
          claimKeys: { privateKey: new Uint8Array(32).fill(3), publicKey: new Uint8Array(33).fill(4) }
        }),
        getClaimAddress: async () => LOCKUP_ADDRESS,
        createReverseSwap: async () => ({
          id: "rev-sr",
          invoice: TEST_INVOICE_LIVE,
          lockupAddress: LOCKUP_ADDRESS,
          onchainAmount: 49_000,
          swapTree: {},
          refundPublicKey: "03" + "cc".repeat(32),
          timeoutBlockHeight: 1_000_100
        }),
        getLockupTx: async () => {
          urls.getLockupTx = getBoltzApiUrl();
          return { hex: "deadbeef" };
        },
        claim: async () => {
          urls.claim = getBoltzApiUrl();
          return "cafe";
        },
        broadcast: async () => {
          urls.broadcast = getBoltzApiUrl();
          return { id: "claim_txid" };
        },
        subscribe: (_id, onRaw) => {
          bus.on("s", onRaw);
          setTimeout(() => bus.emit("s", "transaction.mempool"), 5);
          setTimeout(() => bus.emit("s", "invoice.settled"), 60);
          return () => bus.removeAllListeners("s");
        }
      } satisfies ReverseDeps
    );

    expect(outcome.phase).toBe("completed");
    expect(Object.values(urls)).toEqual([SATS_ROUTING.apiUrl, SATS_ROUTING.apiUrl, SATS_ROUTING.apiUrl]);
  });

  it("a SATS Routing refund co-signs against SATS Routing while a Boltz stablecoin execution runs", async () => {
    await ensureBoltzConfig();
    const { getBoltzApiUrl } = (await import("boltz-swaps/config")) as unknown as {
      getBoltzApiUrl: () => string;
    };
    const seen: Record<string, string[]> = { refund: [], stablecoin: [] };
    const step = async (flow: string, ms: number): Promise<void> => {
      await new Promise((r) => setTimeout(r, ms));
      seen[flow]!.push(getBoltzApiUrl());
    };

    const refund = refundSubmarineSwap(
      {
        swapId: "sub-sr",
        claimPublicKey: "03" + "cc".repeat(32),
        swapTree: {},
        timeoutBlockHeight: 1_000_100,
        refundPrivateKeyHex: "11".repeat(32),
        refundPublicKeyHex: "02" + "22".repeat(32)
      },
      {
        provider: SATS_ROUTING,
        getRefundAddress: async () => LOCKUP_ADDRESS,
        getLockupHex: async () => {
          await step("refund", 0);
          return "00";
        },
        refund: async () => {
          await step("refund", 6);
          return "deadbeef";
        },
        broadcast: async () => {
          await step("refund", 12);
          return { id: "refund_txid" };
        }
      }
    );

    const stablecoin = executeStablecoinRoute(
      {
        swapId: "chain-1",
        claimAddress: "0x" + "a".repeat(40),
        createdSwap: {},
        plan: {},
        preimageHex: "aa".repeat(32),
        evmPrivateKeyHex: "bb".repeat(32)
      },
      {
        ensureConfig: async () => {},
        waitForServerLockup: async () => {
          await step("stablecoin", 3);
          await step("stablecoin", 9);
        },
        buildSigner: (async () => ({}) as never) as never,
        executeRoute: async () => {
          await step("stablecoin", 15);
          return { claimTransactionId: "0xclaim" };
        }
      }
    );

    await Promise.all([refund, stablecoin]);

    expect(seen.refund).toEqual([SATS_ROUTING.apiUrl, SATS_ROUTING.apiUrl, SATS_ROUTING.apiUrl]);
    expect(seen.stablecoin).toEqual([BOLTZ.apiUrl, BOLTZ.apiUrl, BOLTZ.apiUrl]);
  });

  it("each provider request resolves its own base URL across concurrent Lightning & stablecoin flows", async () => {
    await ensureBoltzConfig();
    const { getBoltzApiUrl } = (await import("boltz-swaps/config")) as unknown as {
      getBoltzApiUrl: () => string;
    };
    await selectSwapProvider({ fetchImpl: allAliveProbe }); // Lightning → SATS Routing
    expect(await isStablecoinProviderLive({ fetchImpl: allAliveProbe })).toBe(true);

    const seen: Record<string, string[]> = { lightning: [], stablecoin: [] };
    const step = async (flow: string, ms: number): Promise<void> => {
      await new Promise((r) => setTimeout(r, ms));
      seen[flow]!.push(getBoltzApiUrl());
    };

    const { convert } = makeConvert({
      clientFactory: (p) => fakeClient(p),
      getReversePairHash: async () => "reverse-pair-hash",
      deriveSecrets: () => ({
        preimage: new Uint8Array(32).fill(1),
        preimageHash: new Uint8Array(32).fill(2),
        claimKeys: { privateKey: new Uint8Array(32).fill(3), publicKey: new Uint8Array(33).fill(4) }
      }),
      reverseCreate: async () => {
        await step("lightning", 0);
        await step("lightning", 6);
        await step("lightning", 12);
        throw new Error("stop here — the invoice binding is not what this test is about");
      },
      stablecoin: {
        prepare: {
          ensureConfig: async () => {},
          isKnownTokenAddress: () => false,
          estimate: async () => {
            await step("stablecoin", 3);
            await step("stablecoin", 9);
            await step("stablecoin", 15);
            throw new Error("stop here — the route execution is not what this test is about");
          }
        }
      }
    });

    await Promise.allSettled([
      convert.receiveLightning({ amountSats: 50_000 }),
      convert.toStablecoin({
        asset: "USDT",
        networkId: "arbitrum",
        amountSats: 10_000,
        claimAddress: "0x1111111111111111111111111111111111111111"
      })
    ]);

    expect(seen.lightning).toEqual([SATS_ROUTING.apiUrl, SATS_ROUTING.apiUrl, SATS_ROUTING.apiUrl]);
    expect(seen.stablecoin).toEqual([BOLTZ.apiUrl, BOLTZ.apiUrl, BOLTZ.apiUrl]);
    convert.dispose();
  });
});
