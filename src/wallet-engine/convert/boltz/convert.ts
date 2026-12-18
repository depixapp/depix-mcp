// wallet.convert.boltz — the Boltz Lightning namespace (spec §5.3 / §2.3).
//
// Ties the pure modules to the wallet: LN SEND (payLightningInvoice) runs the
// submarine guard cadence, then the guardrail choke point + L-BTC lockup signing
// via the injected ctx.lockupLbtc; LN RECEIVE (receiveLightning) drives a reverse
// swap and claims the L-BTC into the wallet (an INFLOW — no guardrail). resume()
// recovers claim/refund of in-flight swaps from boltz-swaps.json after a crash.
//
// The wallet supplies only a MINIMAL context (guardrail-wrapped L-BTC lockup, a
// backup-gated receive address, the durable store, a logger) so the money-signing
// path stays in wallet.ts (reusing send()'s proven per-op-auth + opMutex +
// record-before-broadcast). Heavy crypto/network is injectable (deps) so tests
// never touch real Boltz or WASM.

import type { GuardrailDestination } from "../../guardrails/allowlist.js";
import type { Logger } from "../../logger.js";
import type { EsploraAddressUtxo } from "../../sync/sync.js";
import { hex } from "@scure/base";
import { BoltzClient } from "./client.js";
import { deriveReverseSecrets } from "./keys.js";
import {
  allProvidersRefusedError,
  assertStablecoinProviderLive,
  getProviderById,
  invalidateSelectionOnCreationFailure,
  providersFrom,
  selectSwapProvider,
  STABLECOIN_PROVIDER,
  type SwapProvider
} from "./providers.js";
import { mapSubmarineStatus } from "./lightning.js";
import {
  refundChainSwap,
  refundSubmarineSwap,
  type ChainRefundDeps,
  type ChainRefundRecord,
  type RefundDeps,
  type RefundResult,
  type SubmarineRefundRecord
} from "./refund.js";
import {
  REVERSE_PHASE,
  receiveViaLightning,
  resumeReverseSwap,
  getReverseLimits,
  type ReverseDeps,
  type ReverseOutcome,
  type ReverseSwapRecord
} from "./reverse.js";
import {
  CHAIN_SWAP_FAILURE_STATUSES,
  chainSwapNeverLocked,
  executeStablecoinRoute,
  getStablecoinNetwork,
  isPermanentRouteError,
  mapChainSwapStatus,
  prepareStablecoinRoute,
  type ExecuteStablecoinDeps,
  type GetChainSwapTransactions,
  type PrepareStablecoinDeps,
  type StablecoinAsset,
  type StablecoinParams
} from "./stablecoin.js";
import { prepareSubmarineSwap } from "./submarine.js";
import type { assertLockupAddressBindsToUser } from "./verify-lockup.js";
import {
  BoltzSwapStore,
  type StoredReverseSwap,
  type StoredStablecoinSwap,
  type StoredSubmarineSwap
} from "./store.js";

/** Minimal wallet seam the Boltz namespace needs (kept small — §2.3 surgical wiring). */
export interface BoltzWalletContext {
  store: BoltzSwapStore;
  logger: Logger;
  /**
   * Guardrail choke point + L-BTC lockup signing (§4.3): values `amountSats`
   * L-BTC in BRL, enforces the caps with the given FINAL destinations, signs the
   * lockup with an ephemeral signer, records the spend and broadcasts — all under
   * the wallet's opMutex. Returns the broadcast txid.
   *
   * `feeSplit` (gift cards, §5.5): an OPTIONAL second L-BTC output in the SAME
   * transaction paying the DePix service fee to the config `splitAddress`. It is
   * NOT counted by the guardrail (the value counted is `amountSats` — the lockup
   * — per §4.3 "idem") and NOT an allowlist destination (it pays DePix's own
   * address from the authenticated config). `kind` labels the spend for the
   * rolling-24h accountant / telemetry (default "boltz-submarine").
   */
  lockupLbtc: (params: {
    address: string;
    amountSats: bigint;
    destinations: readonly GuardrailDestination[];
    feeSplit?: { address: string; amountSats: bigint };
    kind?: string;
  }) => Promise<{ txid: string }>;
  /** Backup-gated receive address (refund on send / claim on receive). */
  getReceiveAddress: () => Promise<string>;
  /**
   * Optional trustless Esplora recovery hooks (frontend 6584dfa / 7edc86c /
   * 7369b40 parity). Wired by DepixWallet from SyncEngine so swap claims,
   * timeout refunds, and watch-cleanup verification work even when the
   * originating swap provider (e.g. retired Boltz/Coinos) is offline or hostile.
   */
  getChainTipHeight?: () => Promise<number | null>;
  fetchRawTxHex?: (txid: string) => Promise<string | null>;
  fetchAddressUtxos?: (address: string) => Promise<EsploraAddressUtxo[] | null>;
  broadcastRawTxHex?: (txHex: string) => Promise<{ id: string }>;
}

/** Test/advanced overrides so the flows never touch real Boltz crypto/network. */
export interface BoltzConvertDeps {
  /**
   * Pin the REST/WS client for EVERY provider (tests/advanced). Without it each
   * backend gets its own client bound to its own base URL.
   */
  client?: BoltzClient;
  /** Build the client for one backend (tests). Default: bound to its own URLs. */
  clientFactory?: (provider: SwapProvider) => BoltzClient;
  /**
   * Resolve the backend a NEW Lightning swap is created on. Default: the
   * liveness probe over the provider list (providers.ts).
   */
  selectProvider?: () => Promise<SwapProvider>;
  verifyLockup?: typeof assertLockupAddressBindsToUser;
  genRefundKeypair?: () => { privHex: string; pubHex: string };
  deriveSecrets?: () => {
    preimage: Uint8Array;
    preimageHash: Uint8Array;
    claimKeys: { privateKey: Uint8Array; publicKey: Uint8Array };
  };
  /** Injected refund driver (default refundSubmarineSwap). */
  refundSubmarine?: (record: SubmarineRefundRecord, deps: RefundDeps) => Promise<RefundResult>;
  /** Passed to the reverse flow as its claim/broadcast/lockup overrides (tests). */
  reverseClaim?: ReverseDeps["claim"];
  reverseBroadcast?: ReverseDeps["broadcast"];
  reverseGetLockupTx?: ReverseDeps["getLockupTx"];
  reverseCreate?: ReverseDeps["createReverseSwap"];
  getReversePairHash?: () => Promise<string>;
  maxTimeoutBlocks?: number;
  /**
   * Stablecoin (L-BTC → USDC/USDT EVM) overrides (§5.3, PR5b) so the flow never
   * touches real viem/Boltz route execution in tests.
   */
  stablecoin?: {
    /** createRoute / verifyLockup / deriveKeys / isKnownTokenAddress / viemImporter / getChainHeight / buildSigner overrides. */
    prepare?: PrepareStablecoinDeps;
    /** executeRoute / buildSigner / viemImporter / ensureConfig overrides. */
    execute?: Omit<ExecuteStablecoinDeps, "waitForServerLockup">;
    /** Injected chain refund driver (default refundChainSwap). */
    refundChain?: (record: ChainRefundRecord, deps: ChainRefundDeps) => Promise<RefundResult>;
    /**
     * Probe for the DEFINITIVE never-locked orphan check (tests) — default:
     * boltz-swaps/client getChainSwapTransactions (via chainSwapNeverLocked). Lets
     * refundStablecoin drop a chain record that locked no L-BTC instead of
     * re-erroring on it every resume.
     */
    getChainSwapTransactions?: GetChainSwapTransactions;
    /** How long to wait for Boltz's destination lockup before giving up (ms). */
    serverLockupTimeoutMs?: number;
  };
}

export interface SubmarineOutcome {
  swapId: string;
  status: "paid" | "refunded" | "refund_pending" | "failed";
  refundTxId?: string | null;
  /**
   * The record carries no refund key, so no sweep of this lockup is possible and
   * recovery will not attempt one. Set with status "failed" — distinct from a
   * refund still waiting on its timeout, which resume DOES retry.
   */
  unrecoverable?: true;
}

export interface PayLightningResult {
  swapId: string;
  lockupTxid: string;
  expectedAmountSats: number;
  invoiceSats: number;
  invoice: string;
  /** Resolves when Boltz pays (paid) or the lockup is refunded/failed. */
  completion: Promise<SubmarineOutcome>;
}

export interface ReceiveLightningResult {
  swapId: string;
  invoice: string;
  lockupAddress: string;
  amountSats: number;
  /** Resolves when the swap settles (claimed into the wallet) or fails. */
  completion: Promise<ReverseOutcome>;
}

export interface StablecoinOutcome {
  swapId: string;
  /** settled = delivered; pending = post-lockup failure left for resume/refund. */
  status: "settled" | "refunded" | "refund_pending" | "pending" | "failed";
  claimTransactionId?: string;
  refundTxId?: string | null;
}

export interface ToStablecoinResult {
  swapId: string;
  lockupTxid: string;
  lockAmountSats: number;
  asset: StablecoinAsset;
  networkId: string;
  claimAddress: string;
  /** Resolves when the swap settles (delivered) or is left pending for recovery. */
  completion: Promise<StablecoinOutcome>;
}

/**
 * Reports whether a persisted record still carries everything a refund needs to
 * sweep its lockup: the two keys of the aggregate, the swap tree the refund leaf
 * lives in, and the id the backend knows it by.
 */
function hasRefundMaterial(record: StoredSubmarineSwap | StoredStablecoinSwap): boolean {
  const backendKey = record.type === "submarine" ? record.claimPublicKey : record.serverPublicKey;
  return Boolean(
    record.swapId &&
      backendKey &&
      record.swapTree &&
      record.refundPrivateKeyHex &&
      record.refundPublicKeyHex
  );
}

export interface BoltzResumeSummary {
  submarineResumed: number;
  submarineRefunded: number;
  reverseResumed: number;
  stablecoinResumed: number;
  stablecoinRefunded: number;
  discarded: number;
  removed: number;
  failed: number;
}

export class BoltzConvert {
  private readonly ctx: BoltzWalletContext;
  /** One REST/WS client per backend — a swap only ever talks to its own. */
  private readonly clients = new Map<string, BoltzClient>();
  private readonly deps: BoltzConvertDeps;
  private readonly logger: Logger;
  /** Teardown handles for every in-flight watch (status socket + reconnect timer). */
  private readonly activeUnsubs = new Set<() => void>();
  /**
   * Live watch handle PER swapId — dedups repeated recover()/auto-resume. A swap
   * is watched by AT MOST one status subscription at a time; a second attach for
   * the same swapId (a `wallet_recover` poll on a still-in-flight swap) is a no-op
   * so watches (and their refund/claim triggers) never stack (§5.3).
   */
  private readonly watchesBySwap = new Map<string, () => void>();
  private disposed = false;

  constructor(ctx: BoltzWalletContext, deps: BoltzConvertDeps = {}) {
    this.ctx = ctx;
    this.deps = deps;
    this.logger = ctx.logger;
  }

  /**
   * Maximum unspent UTXO candidates fetched from Esplora per lockup address
   * (bounds RPC work against dust-spamming an HTLC address, 7edc86c parity).
   */
  private static readonly MAX_LOCKUP_UTXO_CANDIDATES = 10;

  /**
   * Read the L-BTC chain tip preferring the wallet's own Esplora chain over
   * the swap backend — an offline/retired provider cannot tell us whether a
   * swap's timelock has passed.
   */
  private async getChainHeightWithFallback(provider: SwapProvider): Promise<number | null> {
    if (typeof this.ctx.getChainTipHeight === "function") {
      try {
        const tip = await this.ctx.getChainTipHeight();
        if (tip !== null && Number.isFinite(tip) && tip > 0) return tip;
      } catch {
        // fall back to swap provider
      }
    }
    return this.clientFor(provider).getChainHeight("L-BTC");
  }

  /**
   * Fetch candidate unspent lockup tx hexes directly from the wallet's Esplora
   * chain (frontend 7edc86c parity). Queries live `/address/:addr/utxo` FIRST
   * so a spent `lockupTxid` is never reused and a dust decoy at `utxos[0]`
   * cannot mask the real lockup.
   */
  private async fetchLockupCandidatesFromEsplora(record: {
    lockupAddress?: string;
    lockupTxid?: string;
  }): Promise<{ hexes: string[]; utxoCount: number | null; unknownUtxoCount: boolean }> {
    if (typeof this.ctx.fetchRawTxHex !== "function") {
      return { hexes: [], utxoCount: 0, unknownUtxoCount: false };
    }
    const addr = record.lockupAddress;
    const hasUtxoHook = Boolean(addr && typeof this.ctx.fetchAddressUtxos === "function");
    let utxos: EsploraAddressUtxo[] | null = null;
    if (hasUtxoHook) {
      try {
        utxos = await this.ctx.fetchAddressUtxos!(addr!);
      } catch {
        utxos = null;
      }
    }
    const txids: string[] = [];
    const seen = new Set<string>();
    const pushTxid = (id: unknown): void => {
      if (
        typeof id === "string" &&
        id.length > 0 &&
        !seen.has(id) &&
        txids.length < BoltzConvert.MAX_LOCKUP_UTXO_CANDIDATES
      ) {
        seen.add(id);
        txids.push(id);
      }
    };
    if (Array.isArray(utxos)) {
      // Only prefer record.lockupTxid if it is STILL unspent in the live UTXO set.
      if (record.lockupTxid && utxos.some((u) => u?.txid === record.lockupTxid)) {
        pushTxid(record.lockupTxid);
      }
      for (const u of utxos) pushTxid(u?.txid);
    } else if (record.lockupTxid) {
      // Esplora /utxo unavailable — fall back to the saved broadcast txid.
      pushTxid(record.lockupTxid);
    }
    const hexes: string[] = [];
    for (const txid of txids) {
      const hexStr = await this.ctx.fetchRawTxHex(txid);
      if (hexStr) hexes.push(hexStr);
    }
    // If Esplora /utxo was wired and returned null (outage), propagate
    // unknownUtxoCount: true / utxoCount: null so runRefund forces
    // hasRemainingUtxos = true and NEVER deletes refundPrivateKeyHex on an
    // unverified UTXO set.
    if (hasUtxoHook && !Array.isArray(utxos)) {
      return { hexes, utxoCount: null, unknownUtxoCount: true };
    }
    const utxoCount = Array.isArray(utxos) ? utxos.length : hexes.length;
    return { hexes, utxoCount, unknownUtxoCount: false };
  }

  /**
   * Verify on-chain (via Esplora) that a lockup address holds NO unspent UTXOs
   * before deleting a persisted swap record holding `refundPrivateKeyHex`
   * (frontend 7369b40 parity). A hostile or buggy provider spoofing
   * "completed"/"refunded" while L-BTC is still locked must NEVER cause us to
   * delete the sole refund key. Returns true when Esplora is not wired (unit
   * tests without Esplora hooks) or when Esplora confirms 0 UTXOs.
   */
  private async canSafelyDeleteLockupRecord(lockupAddress?: string): Promise<boolean> {
    if (!lockupAddress || typeof this.ctx.fetchAddressUtxos !== "function") return true;
    try {
      const utxos = await this.ctx.fetchAddressUtxos(lockupAddress);
      return Array.isArray(utxos) && utxos.length === 0;
    } catch {
      return false;
    }
  }

  /**
   * True when the wallet's Esplora chain proves the timelock has passed AND
   * unspent L-BTC still sits at `lockupAddress` (offline-provider safety net).
   */
  private async hasExpiredUnspentLockup(
    timeoutBlockHeight: number,
    lockupAddress?: string
  ): Promise<boolean> {
    if (
      !lockupAddress ||
      !Number.isFinite(timeoutBlockHeight) ||
      timeoutBlockHeight <= 0 ||
      typeof this.ctx.getChainTipHeight !== "function" ||
      typeof this.ctx.fetchAddressUtxos !== "function"
    ) {
      return false;
    }
    try {
      const tip = await this.ctx.getChainTipHeight();
      if (tip === null || !Number.isFinite(tip) || tip < timeoutBlockHeight) return false;
      const utxos = await this.ctx.fetchAddressUtxos(lockupAddress);
      return Array.isArray(utxos) && utxos.length > 0;
    } catch {
      return false;
    }
  }

  /** The REST/WS client bound to `provider` (an injected client overrides all). */
  private clientFor(provider: SwapProvider): BoltzClient {
    if (this.deps.client) return this.deps.client;
    let client = this.clients.get(provider.id);
    if (!client) {
      client = this.deps.clientFactory
        ? this.deps.clientFactory(provider)
        : new BoltzClient({ apiBase: provider.apiUrl, wsUrl: provider.wsUrl });
      this.clients.set(provider.id, client);
    }
    return client;
  }

  /** The backend a NEW Lightning swap is created on. */
  private lightningProvider(): Promise<SwapProvider> {
    return (this.deps.selectProvider ?? selectSwapProvider)();
  }

  /**
   * Offer a swap CREATION to the selected backend, then to the rest of the list,
   * stopping at the first that accepts. Throws the aggregate refusal if none do.
   *
   * The retry is safe here and ONLY here: `create` runs before anything is
   * persisted, funded or signed, so a refused attempt leaves no record, no
   * lockup and no guardrail spend behind — a second attempt on another backend
   * cannot double anything. A failure at any later stage (the lockup, the claim)
   * is final by construction, because this function has already returned. That
   * is the boundary, and it is a boundary of STAGE, not of wording: a
   * broadcast-stage error can carry a backend's own phrasing while the L-BTC is
   * already locked.
   *
   * A refusal also drops the cached selection, so the NEXT call re-probes the
   * list from the top instead of starting at whoever happened to answer here.
   */
  private async createOnFirstWillingProvider<T>(
    what: string,
    create: (provider: SwapProvider) => Promise<T>
  ): Promise<{ provider: SwapProvider; created: T }> {
    const attempts: Array<{ provider: SwapProvider; error: unknown }> = [];
    for (const provider of providersFrom(await this.lightningProvider())) {
      try {
        return { provider, created: await create(provider) };
      } catch (err) {
        // Our own fail-closed guards are not a refusal to serve — moving to
        // another backend would just re-run the same guard against the same
        // input, so they surface as-is.
        if (!invalidateSelectionOnCreationFailure(err)) throw err;
        this.logger.warn("swap provider refused to create the swap — offering it to the next one", {
          provider: provider.id,
          error: String((err as Error)?.message ?? err)
        });
        attempts.push({ provider, error: err });
      }
    }
    throw allProvidersRefusedError(attempts, what);
  }

  /**
   * Subscribe to a swap's status through a tracked handle so every in-flight
   * watch can be torn down on dispose(). Without this a reverse/submarine watch
   * keeps its WebSocket + reconnect backoff timer alive after wallet.close()
   * (§5.3 resource hygiene). Deregisters itself when the watch unsubscribes.
   *
   * DEDUPED per swapId: recover()/auto-resume is advertised "safe to call
   * repeatedly", so an agent polling `wallet_recover` on a still-in-flight swap
   * would otherwise re-attach a FRESH watch every call — unbounded WS listeners
   * plus a second, concurrent refund/claim trigger for the SAME swap. If a live
   * watch already exists for this swapId we skip re-subscribing and hand back an
   * inert teardown; the existing watch owns the single real subscription (and the
   * single refund/claim path). The handle is freed when that watch unsubscribes,
   * so a later attach for the same id (after it settled) works normally.
   */
  private trackedSubscribe(swapId: string, provider: SwapProvider, onRaw: (raw: string) => void): () => void {
    if (this.disposed) return () => {};
    if (this.watchesBySwap.has(swapId)) return () => {};
    const raw = this.clientFor(provider).subscribeSwap(swapId, onRaw);
    let cleared = false;
    const wrapped = (): void => {
      if (cleared) return;
      cleared = true;
      this.activeUnsubs.delete(wrapped);
      this.watchesBySwap.delete(swapId);
      try {
        raw();
      } catch {
        // noop
      }
    };
    this.activeUnsubs.add(wrapped);
    this.watchesBySwap.set(swapId, wrapped);
    return wrapped;
  }

  /**
   * Cancel every in-flight watch — closes each status WebSocket and clears its
   * reconnect timer. Called by wallet.close() so a closed wallet leaves no live
   * socket/timer behind (an agent that opens a receive then closes must not keep
   * reconnecting to Boltz forever). Idempotent; blocks new watches afterward.
   */
  dispose(): void {
    this.disposed = true;
    for (const unsub of [...this.activeUnsubs]) {
      try {
        unsub();
      } catch {
        // noop
      }
    }
    this.activeUnsubs.clear();
    this.watchesBySwap.clear();
  }

  // ─── LN SEND (submarine) ─────────────────────────────────────────────────

  /**
   * Pay a BOLT11 invoice by locking L-BTC (§5.3). Runs the full fail-closed guard
   * cadence + verify-lockup, persists the refund material BEFORE funding, then
   * signs the L-BTC lockup through the guardrail choke point (the expectedAmount
   * is valued in BRL; the FINAL Lightning payee is checked against the allowlist
   * `allowLightning` class — verify-lockup binding does NOT exempt it, §4.3).
   *
   * REUSED by the gift-card flow (§5.5): `extraDestinations` adds the
   * `giftcardBeneficiary` class so the allowlist gates BOTH the Lightning payee
   * AND the CryptoRefills beneficiary (§4.3 requires both for a gift card);
   * `feeSplit` adds the 1% DePix service-fee output to the same lockup tx;
   * `spendKind` labels the spend. All optional — a plain LN send passes none.
   */
  async payLightningInvoice(params: {
    invoice: string;
    /** Extra FINAL destination classes to enforce (gift-card beneficiary, §5.5). */
    extraDestinations?: readonly GuardrailDestination[];
    /** Optional service-fee output paid to DePix's config splitAddress (§5.5). */
    feeSplit?: { address: string; amountSats: bigint };
    /** Rolling-24h accountant label (default "boltz-submarine"). */
    spendKind?: string;
  }): Promise<PayLightningResult> {
    const { provider, created: prepared } = await this.createOnFirstWillingProvider(
      "Lightning sends",
      (p) => {
        const client = this.clientFor(p);
        return prepareSubmarineSwap(
          { invoice: params.invoice },
          {
            getSubmarinePairHash: () => client.getSubmarinePairHash(),
            createSubmarineSwap: (sp) => client.createSubmarineSwap(sp),
            getChainHeight: () => this.getChainHeightWithFallback(p),
            ...(this.deps.genRefundKeypair ? { genRefundKeypair: this.deps.genRefundKeypair } : {}),
            ...(this.deps.verifyLockup ? { verifyLockup: this.deps.verifyLockup } : {}),
            ...(this.deps.maxTimeoutBlocks !== undefined
              ? { maxTimeoutBlocks: this.deps.maxTimeoutBlocks }
              : {})
          }
        );
      }
    );

    // Persist the (crash-safe) refund material BEFORE anything is funded — a
    // crash after the lockup broadcasts must still be refundable (§5.3).
    const record: StoredSubmarineSwap = {
      type: "submarine",
      providerId: provider.id,
      swapId: prepared.swapId,
      invoice: prepared.invoice,
      lockupAddress: prepared.lockupAddress,
      expectedAmountSats: prepared.expectedAmountSats,
      invoiceSats: prepared.invoiceSats,
      swapTree: prepared.swapTree,
      claimPublicKey: prepared.claimPublicKey,
      ...(prepared.blindingKey !== undefined ? { blindingKey: prepared.blindingKey } : {}),
      timeoutBlockHeight: prepared.timeoutBlockHeight,
      refundPrivateKeyHex: prepared.refundPrivateKeyHex,
      refundPublicKeyHex: prepared.refundPublicKeyHex,
      state: "prepared",
      createdAt: Date.now()
    };
    await this.ctx.store.put(record);

    // Guardrail choke point + L-BTC lockup signing (in the wallet). The FINAL
    // destination is the Lightning payee → the `lightning` allowlist class, plus
    // any caller-supplied classes (gift card = beneficiary, §5.5 — BOTH must be
    // opted in with the allowlist ON).
    let lockupTxid: string;
    try {
      const res = await this.ctx.lockupLbtc({
        address: prepared.lockupAddress,
        amountSats: BigInt(prepared.expectedAmountSats),
        destinations: [{ kind: "lightning" }, ...(params.extraDestinations ?? [])],
        ...(params.feeSplit ? { feeSplit: params.feeSplit } : {}),
        ...(params.spendKind ? { kind: params.spendKind } : {})
      });
      lockupTxid = res.txid;
    } catch (err) {
      // Roll back the record ONLY when the wallet PROVES nothing was locked
      // (pre-broadcast failure: guardrail/allowlist rejection, quotes-unavailable,
      // build/sign failure — tagged `nothingLocked`). A broadcast-stage error can
      // arrive AFTER the lockup tx propagated, so the L-BTC may be locked to the
      // Boltz Taproot address while this record is its SOLE holder of
      // `refundPrivateKeyHex`. In that case KEEP the record: resume() is a harmless
      // no-op if nothing actually funded, but recovers the funds (refund) if it
      // did — dropping the key would make a locked lockup irrecoverable (§5.3).
      const nothingLocked =
        err !== null && typeof err === "object" && (err as { nothingLocked?: boolean }).nothingLocked === true;
      if (nothingLocked) {
        await this.ctx.store.remove(prepared.swapId).catch(() => {});
      }
      throw err;
    }

    await this.ctx.store.patch(prepared.swapId, (r) => {
      (r as StoredSubmarineSwap).lockupTxid = lockupTxid;
      (r as StoredSubmarineSwap).state = "locked_up";
    });

    const completion = this.watchSubmarine(
      record.swapId,
      prepared.timeoutBlockHeight,
      provider,
      prepared.lockupAddress
    );
    // Never surface an unhandled rejection if the caller ignores `completion`.
    completion.catch(() => {});

    return {
      swapId: prepared.swapId,
      lockupTxid,
      expectedAmountSats: prepared.expectedAmountSats,
      invoiceSats: prepared.invoiceSats,
      invoice: prepared.invoice,
      completion
    };
  }

  /** Watch a funded submarine lockup: on refund/expiry, refund the L-BTC. */
  private watchSubmarine(
    swapId: string,
    timeoutBlockHeight: number,
    provider: SwapProvider,
    lockupAddress?: string
  ): Promise<SubmarineOutcome> {
    return new Promise<SubmarineOutcome>((resolve) => {
      let settled = false;
      let unsubscribe: () => void = () => {};
      let refunding = false;
      const finish = (outcome: SubmarineOutcome): void => {
        if (settled) return;
        settled = true;
        try {
          unsubscribe();
        } catch {
          // noop
        }
        resolve(outcome);
      };

      const triggerRefund = (): void => {
        if (refunding || settled) return;
        refunding = true;
        void this.refundOne(swapId, timeoutBlockHeight)
          .then((r) => {
            if (r.refunded) finish({ swapId, status: "refunded", refundTxId: r.refundTxId });
            else if (r.parked) finish({ swapId, status: "failed", unrecoverable: true });
            else finish({ swapId, status: "refund_pending" });
          })
          .catch(() => {
            refunding = false; // allow a later status to retry
          });
      };

      const onRaw = (raw: string): void => {
        if (settled) return;
        const bucket = mapSubmarineStatus(raw);
        if (bucket === "completed" || bucket === "refunded") {
          // Defer watch cleanup & key deletion until Esplora confirms the
          // lockup UTXO is actually spent (frontend 7369b40 parity). A hostile
          // provider spoofing completed/refunded while L-BTC is still unspent
          // must never delete refundPrivateKeyHex or suppress timeout recovery.
          void this.canSafelyDeleteLockupRecord(lockupAddress)
            .then((safe) => {
              if (!safe || settled) return;
              void this.ctx.store.remove(swapId).catch(() => {});
              finish({ swapId, status: bucket === "completed" ? "paid" : "refunded" });
            })
            .catch(() => {
              // keep watch active so timeout recovery can still fire
            });
        } else if (bucket === "refund") {
          triggerRefund();
        }
      };

      try {
        unsubscribe = this.trackedSubscribe(swapId, provider, onRaw);
      } catch (err) {
        this.logger.error("boltz submarine watch could not subscribe", {
          swapId,
          error: String((err as Error)?.message ?? err)
        });
        finish({ swapId, status: "failed" });
        return;
      }

      // Offline-provider safety net: if the timelock already expired with
      // unspent L-BTC still sitting at lockupAddress, drive the trustless
      // refund even if the provider WS is silent or permanently offline.
      if (!settled) {
        void this.hasExpiredUnspentLockup(timeoutBlockHeight, lockupAddress).then((expired) => {
          if (expired && !settled && !refunding) triggerRefund();
        });
      }
    });
  }

  /**
   * Refund one submarine lockup. On success marks the record refunded (removed
   * only when no remaining UTXOs sit at the lockup address); on
   * RefundPendingError (timeout not reached) marks refund_pending so resume
   * retries. Returns whether the on-chain refund actually broadcast.
   */
  private async refundOne(
    swapId: string,
    timeoutBlockHeight: number
  ): Promise<{ refunded: boolean; refundTxId?: string | null; parked?: boolean }> {
    const stored = await this.ctx.store.get(swapId).catch(() => null);
    if (!stored || stored.type !== "submarine") return { refunded: false };
    if (!hasRefundMaterial(stored)) {
      await this.parkUnrecoverable(swapId);
      return { refunded: false, parked: true };
    }
    // The lockup is held by whoever created the swap, and only that backend can
    // co-sign its refund — never the backend this process happens to be on now.
    const provider = getProviderById(stored.providerId);
    const refundFn = this.deps.refundSubmarine ?? refundSubmarineSwap;
    const refundDeps: RefundDeps = {
      provider,
      getRefundAddress: () => this.ctx.getReceiveAddress(),
      getBlockHeight: () => this.getChainHeightWithFallback(provider),
      ...(typeof this.ctx.fetchRawTxHex === "function"
        ? { getLockupTxHexes: (rec) => this.fetchLockupCandidatesFromEsplora(rec) }
        : {}),
      ...(typeof this.ctx.broadcastRawTxHex === "function"
        ? { broadcastFallback: (txHex) => this.ctx.broadcastRawTxHex!(txHex) }
        : {})
    };
    try {
      const res = await refundFn(
        {
          swapId: stored.swapId,
          claimPublicKey: stored.claimPublicKey,
          swapTree: stored.swapTree,
          ...(stored.blindingKey !== undefined ? { blindingKey: stored.blindingKey } : {}),
          timeoutBlockHeight: stored.timeoutBlockHeight,
          refundPrivateKeyHex: stored.refundPrivateKeyHex,
          refundPublicKeyHex: stored.refundPublicKeyHex,
          lockupAddress: stored.lockupAddress,
          ...(stored.lockupTxid !== undefined ? { lockupTxid: stored.lockupTxid } : {}),
          expectedAmountSats: stored.expectedAmountSats
        },
        refundDeps
      );
      if (!res.hasRemainingUtxos) {
        await this.ctx.store.remove(swapId).catch(() => {});
        return { refunded: true, refundTxId: res.refundTxId };
      }
      // Partial sweep (dust decoy) or unverified/remaining UTXOs at
      // lockupAddress: NEVER mark fully refunded or delete refundPrivateKeyHex.
      await this.ctx.store
        .patch(swapId, (r) => {
          (r as StoredSubmarineSwap).state = "refund_pending";
        })
        .catch(() => {});
      return { refunded: false, refundTxId: res.refundTxId };
    } catch (err) {
      if ((err as { refundPending?: boolean }).refundPending) {
        await this.ctx.store
          .patch(swapId, (r) => {
            (r as StoredSubmarineSwap).state = "refund_pending";
          })
          .catch(() => {});
        this.logger.warn("boltz submarine refund pending (timeout not reached) — will retry on resume", {
          swapId,
          timeoutBlockHeight
        });
        return { refunded: false };
      }
      throw err;
    }
  }

  // ─── STABLECOIN (L-BTC → USDC/USDT EVM, chain swap) ──────────────────────

  /**
   * Convert L-BTC to USDC/USDT delivered to an external EVM/Tron address (§5.3,
   * G5). Creates + verifies the Boltz chain-swap route (fail-closed cadence),
   * persists the crash-safe refund/resume material BEFORE funding, then signs the
   * L-BTC lockup through the guardrail choke point (the lockup amount is valued in
   * BRL; the FINAL EVM settle address is checked against allowlist.evmAddresses —
   * a protocol-bound lockup does NOT exempt it, §4.3). Once funded, the EVM legs
   * (claim → DEX → bridge → deliver) run in the background signed by an EPHEMERAL
   * viem account, gas paid by the hosted sponsor (sponsor.ccxp.space).
   */
  async toStablecoin(params: StablecoinParams): Promise<ToStablecoinResult> {
    // This route rides the provider's own hosted engine, so it cannot move to a
    // fallback operator: refuse up front with the typed, retryable error instead
    // of creating a swap the backend will not honour.
    await assertStablecoinProviderLive();
    const prepared = await prepareStablecoinRoute(params, {
      getChainHeight: () => this.getChainHeightWithFallback(STABLECOIN_PROVIDER),
      ...(this.deps.stablecoin?.prepare ?? {})
    });

    // Persist the crash-safe resume/refund material BEFORE anything is funded — a
    // crash after the lockup broadcasts must still be recoverable (refund the
    // L-BTC or finish the swap). The ephemeral EVM key rides in the ENCRYPTED
    // record; the in-memory copy is zeroed right after (below).
    const record: StoredStablecoinSwap = {
      type: "stablecoin",
      providerId: STABLECOIN_PROVIDER.id,
      swapId: prepared.swapId,
      asset: prepared.asset,
      networkId: prepared.networkId,
      claimAddress: prepared.claimAddress,
      lockupAddress: prepared.lockupAddress,
      lockAmountSats: prepared.lockAmountSats,
      serverPublicKey: prepared.serverPublicKey,
      swapTree: prepared.swapTree,
      ...(prepared.blindingKey !== undefined ? { blindingKey: prepared.blindingKey } : {}),
      timeoutBlockHeight: prepared.timeoutBlockHeight,
      refundPrivateKeyHex: prepared.refundPrivateKeyHex,
      refundPublicKeyHex: prepared.refundPublicKeyHex,
      preimageHex: prepared.preimageHex,
      evmPrivateKeyHex: hex.encode(prepared.evmPrivateKey),
      createdSwap: prepared.createdSwap,
      plan: prepared.plan,
      state: "prepared",
      createdAt: Date.now()
    };
    await this.ctx.store.put(record);
    // The encrypted store copy is now the source of truth — zero the in-memory
    // ephemeral EVM key immediately (frontend zeroInMemory parity). Every later
    // use (execute/resume) decodes a fresh copy from the record and zeroes it too.
    prepared.evmPrivateKey.fill(0);
    // Also DROP the plaintext hex STRING from the long-lived in-memory record: the
    // store already encrypted a shallow copy at rest, so this reference is the only
    // remaining cleartext key that would otherwise linger through the (potentially
    // slow) lockup + guardrail step below. JS strings are immutable and can't be
    // wiped in place; the best we can do is release the reference so it is
    // GC-eligible immediately. (The transient 0x-hex string viem materializes per
    // signing session inside withEphemeralEvmSigner is inherent to viem and cannot
    // be avoided.) `record` is not read again after this point.
    record.evmPrivateKeyHex = "";

    // Guardrail choke point + L-BTC lockup signing (in the wallet). The FINAL
    // destination is the agent-chosen settle address. Dispatch by address family:
    // EVM targets use the case-INsensitive `evmAddress` class; Tron (TRC-20) is
    // base58check — case-SENSITIVE — so it must use the exact-match `tronAddress`
    // class, never `evmAddress` (lowercasing a base58 identifier is semantically
    // wrong and could, in principle, fail OPEN on a lowercased collision).
    const settleDestination: GuardrailDestination =
      getStablecoinNetwork(prepared.networkId)?.family === "tron"
        ? { kind: "tronAddress", address: prepared.claimAddress }
        : { kind: "evmAddress", address: prepared.claimAddress };
    let lockupTxid: string;
    try {
      const res = await this.ctx.lockupLbtc({
        address: prepared.lockupAddress,
        amountSats: BigInt(prepared.lockAmountSats),
        destinations: [settleDestination]
      });
      lockupTxid = res.txid;
    } catch (err) {
      // Same rollback rule as the submarine path: drop the record ONLY when the
      // wallet PROVES nothing was locked (`nothingLocked`). A broadcast-stage error
      // may arrive AFTER the L-BTC lockup propagated, and this record is the SOLE
      // holder of `refundPrivateKeyHex` — keep it so resume() can refund.
      const nothingLocked =
        err !== null && typeof err === "object" && (err as { nothingLocked?: boolean }).nothingLocked === true;
      if (nothingLocked) {
        await this.ctx.store.remove(prepared.swapId).catch(() => {});
      }
      throw err;
    }

    await this.ctx.store.patch(prepared.swapId, (r) => {
      (r as StoredStablecoinSwap).lockupTxid = lockupTxid;
      (r as StoredStablecoinSwap).state = "locked_up";
    });

    const completion = this.executeStablecoin(prepared.swapId);
    completion.catch(() => {});

    return {
      swapId: prepared.swapId,
      lockupTxid,
      lockAmountSats: prepared.lockAmountSats,
      asset: prepared.asset,
      networkId: prepared.networkId,
      claimAddress: prepared.claimAddress,
      completion
    };
  }

  /**
   * Finish a funded stablecoin swap: wait for Boltz's confirmed destination
   * lockup, then run the claim → DEX → bridge with the ephemeral viem signer
   * (zeroed after). On success the record is dropped; on a post-lockup failure the
   * record is LEFT for resume()/refund — the L-BTC is safe either way.
   */
  private async executeStablecoin(swapId: string): Promise<StablecoinOutcome> {
    let stored: StoredStablecoinSwap | null;
    try {
      const rec = await this.ctx.store.get(swapId);
      stored = rec && rec.type === "stablecoin" ? rec : null;
    } catch (err) {
      this.logger.error("boltz stablecoin execute: could not read the swap record", {
        swapId,
        error: String((err as Error)?.message ?? err)
      });
      return { swapId, status: "pending" };
    }
    if (!stored) return { swapId, status: "failed" };

    const executeDeps: ExecuteStablecoinDeps = {
      waitForServerLockup: (id) => this.waitForServerLockup(id),
      ...(this.deps.stablecoin?.execute ?? {})
    };
    try {
      const { claimTransactionId } = await executeStablecoinRoute(
        {
          swapId: stored.swapId,
          claimAddress: stored.claimAddress,
          createdSwap: stored.createdSwap,
          plan: stored.plan,
          preimageHex: stored.preimageHex,
          evmPrivateKeyHex: stored.evmPrivateKeyHex
        },
        executeDeps
      );
      await this.ctx.store.remove(swapId).catch(() => {});
      return { swapId, status: "settled", claimTransactionId };
    } catch (err) {
      // Post-lockup failure — the L-BTC lockup is safe (refundable) and the
      // persisted record lets resume() finish or refund. This is "pending", not a
      // lost-funds error.
      this.logger.error("boltz stablecoin execution failed — recovery will resume/refund on next open()", {
        swapId,
        error: String((err as Error)?.message ?? err)
      });
      // A PERMANENT route failure ("amount too small to cover bridge messaging
      // fee", RouteUnavailable, "no route", "unsupported") will NEVER succeed on
      // retry — re-running executeStablecoin on every resume just strands the
      // L-BTC until the swap expires (weeks later, at the timeout). Steer the
      // record to the refund path NOW by marking outcome:"refund", so
      // resumeStablecoin's existing `record.outcome === "refund"` branch drives
      // refundStablecoin instead of re-executing. TRANSIENT errors (network blip,
      // dynamic-import chunk 404) keep the retry-on-next-resume behavior — the
      // record is left untouched. NEVER drop the record here: the refund key must
      // survive. Port of depix-frontend/wallet/swap-ui.js:2339-2345.
      if (isPermanentRouteError(err)) {
        await this.ctx.store
          .patch(swapId, (r) => {
            (r as StoredStablecoinSwap).outcome = "refund";
          })
          .catch(() => {});
      }
      return { swapId, status: "pending" };
    }
  }

  // How long to wait for Boltz to lock the destination after our L-BTC lockup
  // broadcasts (zero-conf is seconds; a rejected zeroconf needs ~1 L-BTC block).
  private static readonly SERVER_LOCKUP_TIMEOUT_MS = 20 * 60_000;

  /**
   * Resolve once Boltz CONFIRMS its destination lockup ("transaction.server.
   * confirmed"), reject on a chain-swap failure status or timeout. executeRoute
   * does NOT poll, so calling it before the server lockup exists reverts — this
   * mirrors the frontend's waitForServerLockup. Uses the tracked subscription so
   * close() tears the socket + reconnect timer down.
   */
  private waitForServerLockup(swapId: string): Promise<void> {
    const timeoutMs = this.deps.stablecoin?.serverLockupTimeoutMs ?? BoltzConvert.SERVER_LOCKUP_TIMEOUT_MS;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let unsubscribe: () => void = () => {};
      function finish(fn: () => void): void {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          unsubscribe();
        } catch {
          // noop
        }
        fn();
      }
      const timer = setTimeout(
        () => finish(() => reject(new Error("timed out waiting for the Boltz destination lockup"))),
        timeoutMs
      );
      try {
        unsubscribe = this.trackedSubscribe(swapId, STABLECOIN_PROVIDER, (raw) => {
          if (raw === "transaction.server.confirmed") {
            finish(resolve);
          } else if (CHAIN_SWAP_FAILURE_STATUSES.has(raw)) {
            finish(() => reject(new Error(`chain swap failed before execution: ${raw}`)));
          }
        });
      } catch (err) {
        finish(() => reject(err as Error));
      }
    });
  }

  /**
   * Refund one stablecoin (chain) L-BTC lockup. On success the record is dropped;
   * on RefundPendingError (timeout not reached) it is marked refund_pending +
   * outcome:refund so resume() retries and never re-attempts execution.
   */
  private async refundStablecoin(
    record: StoredStablecoinSwap
  ): Promise<{ refunded: boolean; refundTxId?: string | null; dropped?: boolean; parked?: boolean }> {
    // A chain swap that NEVER locked any L-BTC on-chain (created then abandoned,
    // or Boltz-expired before the user funded it) has nothing to sweep — the
    // refund would throw "lockup transaction unavailable" (refund.ts), which
    // resume() counts as a failure and KEEPS the record, so it re-errors on this
    // orphan on EVERY open() forever. Drop it instead. FAIL-SAFE: only a
    // DEFINITIVE "no coins were locked up yet" from Boltz clears it
    // (chainSwapNeverLocked); on ANY ambiguity/transient error the record is kept
    // and the refund proceeds below — never drop a record that might still guard
    // locked funds. Port of depix-frontend/wallet/swap-ui.js:2272-2273.
    if (
      (await chainSwapNeverLocked(record.swapId, this.deps.stablecoin?.getChainSwapTransactions)) &&
      (await this.canSafelyDeleteLockupRecord(record.lockupAddress))
    ) {
      await this.ctx.store.remove(record.swapId).catch(() => {});
      this.logger.info("boltz stablecoin swap never locked any L-BTC — dropping orphan record", {
        swapId: record.swapId
      });
      return { refunded: false, dropped: true };
    }
    if (!hasRefundMaterial(record)) {
      await this.parkUnrecoverable(record.swapId);
      return { refunded: false, parked: true };
    }

    const provider = getProviderById(record.providerId);
    const refundFn = this.deps.stablecoin?.refundChain ?? refundChainSwap;
    const refundDeps: ChainRefundDeps = {
      provider,
      getRefundAddress: () => this.ctx.getReceiveAddress(),
      getBlockHeight: () => this.getChainHeightWithFallback(provider),
      ...(typeof this.ctx.fetchRawTxHex === "function"
        ? { getLockupTxHexes: (rec) => this.fetchLockupCandidatesFromEsplora(rec) }
        : {}),
      ...(typeof this.ctx.broadcastRawTxHex === "function"
        ? { broadcastFallback: (txHex) => this.ctx.broadcastRawTxHex!(txHex) }
        : {})
    };
    try {
      const res = await refundFn(
        {
          swapId: record.swapId,
          serverPublicKey: record.serverPublicKey,
          swapTree: record.swapTree,
          ...(record.blindingKey !== undefined ? { blindingKey: record.blindingKey } : {}),
          timeoutBlockHeight: record.timeoutBlockHeight,
          refundPrivateKeyHex: record.refundPrivateKeyHex,
          refundPublicKeyHex: record.refundPublicKeyHex,
          lockupAddress: record.lockupAddress,
          ...(record.lockupTxid !== undefined ? { lockupTxid: record.lockupTxid } : {}),
          lockAmountSats: record.lockAmountSats
        },
        refundDeps
      );
      if (!res.hasRemainingUtxos) {
        await this.ctx.store.remove(record.swapId).catch(() => {});
        return { refunded: true, refundTxId: res.refundTxId };
      }
      // Partial sweep or unverified/remaining UTXOs at lockupAddress: keep the
      // record (and refundPrivateKeyHex) in refund_pending for the next pass.
      await this.ctx.store
        .patch(record.swapId, (r) => {
          (r as StoredStablecoinSwap).state = "refund_pending";
          (r as StoredStablecoinSwap).outcome = "refund";
        })
        .catch(() => {});
      return { refunded: false, refundTxId: res.refundTxId };
    } catch (err) {
      if ((err as { refundPending?: boolean }).refundPending) {
        await this.ctx.store
          .patch(record.swapId, (r) => {
            (r as StoredStablecoinSwap).state = "refund_pending";
            (r as StoredStablecoinSwap).outcome = "refund";
          })
          .catch(() => {});
        this.logger.warn("boltz stablecoin refund pending (timeout not reached) — will retry on resume", {
          swapId: record.swapId
        });
        return { refunded: false };
      }
      throw err;
    }
  }

  // ─── LN RECEIVE (reverse) ────────────────────────────────────────────────

  /**
   * Receive over Lightning into the wallet (§5.3). Creates a reverse swap, binds
   * the returned invoice to OUR preimage (INVOICE_HASH_MISMATCH otherwise), and
   * claims the L-BTC lockup into a backup-gated receive address once the payer
   * pays. An INFLOW — no guardrail.
   */
  async receiveLightning(params: { amountSats: number }): Promise<ReceiveLightningResult> {
    // A receive that never surfaced an invoice locked nothing and told nobody —
    // the payer has seen no invoice, so offering it to the next backend costs a
    // discarded swap id and nothing else. Once the invoice IS out, the call has
    // returned and the fallback is over: from then on this swap belongs to the
    // backend whose invoice a payer may already be paying.
    const { created } = await this.createOnFirstWillingProvider("Lightning receives", (provider) =>
      this.startReceiveOn(provider, params)
    );
    return created;
  }

  /** Drive a reverse swap on ONE backend, resolving as soon as its invoice exists. */
  private async startReceiveOn(
    provider: SwapProvider,
    params: { amountSats: number }
  ): Promise<ReceiveLightningResult> {
    const pairHash = this.deps.getReversePairHash
      ? await this.deps.getReversePairHash()
      : (await getReverseLimits(provider)).hash;

    let resolveInvoice!: (v: { invoice: string; record: ReverseSwapRecord }) => void;
    let rejectInvoice!: (e: unknown) => void;
    const invoiceReady = new Promise<{ invoice: string; record: ReverseSwapRecord }>((res, rej) => {
      resolveInvoice = res;
      rejectInvoice = rej;
    });

    const reverseDeps: ReverseDeps = {
      provider,
      deriveSecrets: async () => (this.deps.deriveSecrets ?? deriveReverseSecrets)(),
      getClaimAddress: () => this.ctx.getReceiveAddress(),
      subscribe: (id, onRaw) => this.trackedSubscribe(id, provider, onRaw),
      persist: async (rec) => {
        const stored: StoredReverseSwap = {
          ...rec,
          type: "reverse",
          providerId: provider.id,
          state: "awaiting_payment",
          createdAt: Date.now()
        };
        // Awaited (durability §5.3) but best-effort: a persist failure logs and
        // does not reject the receive — the frontend's persist is likewise
        // try/caught. receiveViaLightning awaits this before surfacing the invoice.
        try {
          await this.ctx.store.put(stored);
        } catch (e) {
          this.logger.error("failed to persist reverse swap record", {
            swapId: rec.swapId,
            error: String((e as Error)?.message ?? e)
          });
        }
      },
      onInvoice: (invoice, record) => resolveInvoice({ invoice, record }),
      ...(typeof this.ctx.fetchRawTxHex === "function" && typeof this.ctx.fetchAddressUtxos === "function"
        ? { getLockupTxHexes: (rec) => this.fetchLockupCandidatesFromEsplora(rec) }
        : {}),
      ...(typeof this.ctx.broadcastRawTxHex === "function"
        ? { broadcastFallback: (txHex) => this.ctx.broadcastRawTxHex!(txHex) }
        : {}),
      ...(this.deps.reverseClaim ? { claim: this.deps.reverseClaim } : {}),
      ...(this.deps.reverseBroadcast ? { broadcast: this.deps.reverseBroadcast } : {}),
      ...(this.deps.reverseGetLockupTx ? { getLockupTx: this.deps.reverseGetLockupTx } : {}),
      ...(this.deps.reverseCreate ? { createReverseSwap: this.deps.reverseCreate } : {})
    };

    const completion = receiveViaLightning({ amountSats: params.amountSats, pairHash }, reverseDeps).then(
      (outcome) => this.cleanupReverseOutcome(outcome)
    );
    // Only a failure BEFORE the invoice existed can blame swap CREATION, and
    // only that one reaches the caller: `invoiceReady` is already resolved
    // otherwise, so a later claim error stays inside `completion` where it
    // belongs. That is what keeps the fallback above off the post-invoice path.
    completion.catch((err) => rejectInvoice(err));
    // Don't leak an unhandled rejection when the caller only awaits the invoice.
    completion.catch(() => {});

    const { invoice, record } = await invoiceReady;
    return { swapId: record.swapId, invoice, lockupAddress: record.lockupAddress, amountSats: params.amountSats, completion };
  }

  /**
   * Drop a reverse swap record (which holds preimageHex + claimPrivateKeyHex)
   * ONLY when we actually broadcast a claim tx OR Esplora confirms 0 unspent
   * UTXOs at lockupAddress. A hostile provider pushing "failed" or "settled"
   * while L-BTC is still locked on-chain must never delete our claim secrets.
   */
  private async cleanupReverseOutcome(outcome: ReverseOutcome): Promise<ReverseOutcome> {
    const hasClaimTx = Boolean(outcome.record?.claimTxId);
    const safeToDelete =
      (outcome.phase === REVERSE_PHASE.COMPLETED && hasClaimTx) ||
      (await this.canSafelyDeleteLockupRecord(outcome.record?.lockupAddress));
    if (safeToDelete) {
      await this.ctx.store.remove(outcome.swapId).catch(() => {});
    }
    return outcome;
  }

  /**
   * Stop trying to refund a record whose refund key was never persisted. The
   * refund leaf is the user's key alone, so nobody — not the wallet, not the
   * backend — can sweep that lockup; re-deriving the same failure on every open
   * only floods the log. The record is NEVER deleted: it may still stand for
   * locked funds, and only its owner may decide it is worthless (frontend
   * parity, swap-ui.js: classified "unrecoverable" with a manual remove).
   */
  private async parkUnrecoverable(swapId: string): Promise<void> {
    await this.ctx.store
      .patch(swapId, (r) => {
        (r as StoredSubmarineSwap).state = "unrecoverable";
      })
      .catch(() => {});
    this.logger.warn("boltz swap has no refund key — parked as unrecoverable, not retried again", {
      swapId
    });
  }

  // ─── resume (post-crash) ─────────────────────────────────────────────────

  /**
   * Recover in-flight swaps from boltz-swaps.json (§5.3). Submarine records are
   * reconciled with Boltz and refunded if in a refund state; reverse records are
   * re-watched and claimed. Tampered records (failed GCM auth) are discarded.
   * NEVER throws — per-record failures are logged.
   */
  async resume(): Promise<BoltzResumeSummary> {
    const summary: BoltzResumeSummary = {
      submarineResumed: 0,
      submarineRefunded: 0,
      reverseResumed: 0,
      stablecoinResumed: 0,
      stablecoinRefunded: 0,
      discarded: 0,
      removed: 0,
      failed: 0
    };

    let read;
    try {
      read = await this.ctx.store.readAll();
    } catch (err) {
      this.logger.error("could not read boltz-swaps.json — skipping resume", {
        error: String((err as Error)?.message ?? err)
      });
      return summary;
    }

    for (const id of read.tamperedIds) {
      summary.discarded++;
      this.logger.error("boltz swap failed authentication (tampered) — discarding", { swapId: id });
      await this.ctx.store.remove(id).catch(() => {});
    }

    for (const record of read.records) {
      try {
        if (record.type === "submarine") {
          await this.resumeSubmarine(record, summary);
        } else if (record.type === "stablecoin") {
          await this.resumeStablecoin(record, summary);
        } else {
          await this.resumeReverse(record, summary);
        }
      } catch (err) {
        summary.failed++;
        this.logger.error("failed to resume a boltz swap", {
          swapId: record.swapId,
          type: record.type,
          error: String((err as Error)?.message ?? err)
        });
      }
    }
    return summary;
  }

  private async resumeSubmarine(record: StoredSubmarineSwap, summary: BoltzResumeSummary): Promise<void> {
    if (record.state === "unrecoverable") return; // already parked + warned once
    // Reconcile with the swap's originating provider to decide paid vs refund
    // vs still-pending.
    const provider = getProviderById(record.providerId);
    let bucket: ReturnType<typeof mapSubmarineStatus>;
    try {
      const status = await this.clientFor(provider).getSwapStatus(record.swapId);
      bucket = mapSubmarineStatus(status?.status);
    } catch {
      bucket = null;
    }

    if (bucket === "completed" || bucket === "refunded") {
      // Verify on-chain via Esplora that the lockup is actually spent BEFORE
      // deleting refundPrivateKeyHex (7369b40 parity).
      if (await this.canSafelyDeleteLockupRecord(record.lockupAddress)) {
        await this.ctx.store.remove(record.swapId).catch(() => {});
        summary.removed++;
        return;
      }
      // Coins are still unspent on-chain despite the provider's claim: if the
      // timelock has passed, sweep trustlessly; otherwise keep watching.
      if (await this.hasExpiredUnspentLockup(record.timeoutBlockHeight, record.lockupAddress)) {
        const r = await this.refundOne(record.swapId, record.timeoutBlockHeight);
        if (r.refunded) summary.submarineRefunded++;
        else if (!r.parked) summary.submarineResumed++;
        return;
      }
      const completion = this.watchSubmarine(
        record.swapId,
        record.timeoutBlockHeight,
        provider,
        record.lockupAddress
      );
      completion.catch(() => {});
      summary.submarineResumed++;
      return;
    }
    if (bucket === "refund" || record.state === "refund_pending") {
      const r = await this.refundOne(record.swapId, record.timeoutBlockHeight);
      if (r.refunded) summary.submarineRefunded++;
      else if (!r.parked) summary.submarineResumed++; // refund_pending — will retry next resume
      return;
    }
    // Trustless timeout safety net: whether the originating backend is
    // unreachable (e.g. retired Boltz 401 or Coinos 404) OR online and stuck,
    // if the on-chain timelock has passed with unspent L-BTC at lockupAddress,
    // refund trustlessly via Esplora immediately.
    if (await this.hasExpiredUnspentLockup(record.timeoutBlockHeight, record.lockupAddress)) {
      const r = await this.refundOne(record.swapId, record.timeoutBlockHeight);
      if (r.refunded) summary.submarineRefunded++;
      else if (!r.parked) summary.submarineResumed++;
      return;
    }
    // Still in flight — re-attach the watch (best-effort, background).
    const completion = this.watchSubmarine(
      record.swapId,
      record.timeoutBlockHeight,
      provider,
      record.lockupAddress
    );
    completion.catch(() => {});
    summary.submarineResumed++;
  }

  private async resumeReverse(record: StoredReverseSwap, summary: BoltzResumeSummary): Promise<void> {
    const provider = getProviderById(record.providerId);
    const reverseDeps: ReverseDeps = {
      provider,
      deriveSecrets: async () => (this.deps.deriveSecrets ?? deriveReverseSecrets)(),
      getClaimAddress: () => this.ctx.getReceiveAddress(),
      subscribe: (id, onRaw) => this.trackedSubscribe(id, provider, onRaw),
      persist: (rec) => {
        void this.ctx.store
          .patch(rec.swapId, (r) => {
            (r as StoredReverseSwap).claimTxId = rec.claimTxId ?? null;
          })
          .catch(() => {});
      },
      ...(typeof this.ctx.fetchRawTxHex === "function" && typeof this.ctx.fetchAddressUtxos === "function"
        ? { getLockupTxHexes: (rec) => this.fetchLockupCandidatesFromEsplora(rec) }
        : {}),
      ...(typeof this.ctx.broadcastRawTxHex === "function"
        ? { broadcastFallback: (txHex) => this.ctx.broadcastRawTxHex!(txHex) }
        : {}),
      ...(this.deps.reverseClaim ? { claim: this.deps.reverseClaim } : {}),
      ...(this.deps.reverseBroadcast ? { broadcast: this.deps.reverseBroadcast } : {}),
      ...(this.deps.reverseGetLockupTx ? { getLockupTx: this.deps.reverseGetLockupTx } : {})
    };
    const completion = resumeReverseSwap(record, reverseDeps).then((outcome) =>
      this.cleanupReverseOutcome(outcome)
    );
    completion.catch((err) =>
      this.logger.error("reverse swap resume failed", {
        swapId: record.swapId,
        error: String((err as Error)?.message ?? err)
      })
    );
    summary.reverseResumed++;
  }

  private async resumeStablecoin(record: StoredStablecoinSwap, summary: BoltzResumeSummary): Promise<void> {
    if (record.state === "unrecoverable") return; // already parked + warned once
    // Reconcile with Boltz to decide finish (server-locked → execute) vs refund
    // (failed/expired) vs still-pending. A swap we've already decided will refund
    // (outcome:refund) never re-attempts execution — straight to refund.
    let bucket: ReturnType<typeof mapChainSwapStatus>;
    try {
      const status = await this.clientFor(getProviderById(record.providerId)).getSwapStatus(record.swapId);
      bucket = mapChainSwapStatus(status?.status);
    } catch {
      bucket = null;
    }

    if (bucket === "done") {
      if (await this.canSafelyDeleteLockupRecord(record.lockupAddress)) {
        await this.ctx.store.remove(record.swapId).catch(() => {});
        summary.removed++;
        return;
      }
      if (await this.hasExpiredUnspentLockup(record.timeoutBlockHeight, record.lockupAddress)) {
        const r = await this.refundStablecoin(record);
        if (r.dropped) summary.removed++;
        else if (r.refunded) summary.stablecoinRefunded++;
        else if (!r.parked) summary.stablecoinResumed++;
        return;
      }
      // Lockup still unspent (or Esplora unreachable) and timelock has not
      // expired yet: keep the record intact and never fall through to
      // executeStablecoin().
      summary.stablecoinResumed++;
      return;
    }
    if (record.outcome === "refund" || bucket === "refund" || record.state === "refund_pending") {
      const r = await this.refundStablecoin(record);
      if (r.dropped) summary.removed++; // never-locked orphan — dropped, not refunded
      else if (r.refunded) summary.stablecoinRefunded++;
      else if (!r.parked) summary.stablecoinResumed++; // refund_pending — will retry next resume
      return;
    }
    // Trustless timeout safety net: if the on-chain timelock has passed with
    // unspent L-BTC at lockupAddress — whether Boltz is unreachable OR online
    // and stuck in pending/resume — drive the trustless refund via Esplora
    // before falling into executeStablecoin (6584dfa parity).
    if (await this.hasExpiredUnspentLockup(record.timeoutBlockHeight, record.lockupAddress)) {
      const r = await this.refundStablecoin(record);
      if (r.dropped) summary.removed++;
      else if (r.refunded) summary.stablecoinRefunded++;
      else if (!r.parked) summary.stablecoinResumed++;
      return;
    }
    if (bucket === "resume" || record.state === "locked_up") {
      // Server-locked (or funded, awaiting) — finish the swap in the background.
      const completion = this.executeStablecoin(record.swapId);
      completion.catch(() => {});
      summary.stablecoinResumed++;
      return;
    }
    // Still pending (user lockup not yet server-locked) — re-attach execution,
    // which waits for the server lockup before claiming.
    const completion = this.executeStablecoin(record.swapId);
    completion.catch(() => {});
    summary.stablecoinResumed++;
  }
}
