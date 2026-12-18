// Boltz L-BTC lockup refund engine (spec §5.3; port of
// depix-frontend/wallet/boltz/refund.js). Recovers the user's L-BTC lockup when
// a submarine swap can't complete — always L-BTC back to the wallet.
//
// Two modes, tried in order (runRefund):
//   - COOPERATIVE (nLockTime=0): a Taproot key-path spend co-signed via MuSig2
//     with Boltz — fast, low fee, broadcastable now. Needs Boltz online.
//   - UNCOOPERATIVE / TIMEOUT (nLockTime=timeoutBlockHeight): the trustless
//     script-path spend via the refund leaf, signed locally. No Boltz needed,
//     but only mineable AFTER the lock expires — before that, RefundPendingError
//     so the caller retries later (resume, §5.3).
//
// The crypto is delegated to the audited boltz-swaps/utxo + boltz-core/liquid
// primitives; the unit tests inject deps.refund/broadcast/getBlockHeight and
// assert the cooperative→timeout orchestration without touching real crypto.

import { hex } from "@scure/base";
import { ConversionError } from "../../errors.js";
import { BoltzClient, ensureBoltzConfig } from "./client.js";
import { getProviderById, withProvider, type SwapProvider } from "./providers.js";
import { ensureBoltzUtxoSecp } from "./secp.js";

const LBTC = "L-BTC";
const NETWORK = "mainnet";
const WITNESS_VBYTES = 20;
const LIQUID_MIN_FEE_RATE = 0.1;
const FALLBACK_FEE_RATE = 0.11;

/**
 * nLockTime for a refund tx. The trustless (script-path) refund spends the CLTV
 * refund leaf, so it MUST equal the timeout. The cooperative (MuSig2 key-path)
 * refund does NOT touch the timeout leaf, so it must be FINAL (0) — a future
 * locktime makes the tx non-final and the node rejects it as "non-final" until
 * the timeout passes, breaking the fast cooperative refund.
 */
export function refundLockTime(cooperative: boolean, timeout: number): number {
  return cooperative ? 0 : Number(timeout) || 0;
}

/** Thrown when the cooperative refund failed AND the timeout hasn't been reached
 *  yet — the trustless fallback can't broadcast. Keep the record and retry later. */
export class RefundPendingError extends ConversionError {
  readonly refundPending = true;
  constructor(message: string, cause?: unknown) {
    super("SWAP_VALIDATION_FAILED", message, cause !== undefined ? { cause } : undefined);
    this.name = "RefundPendingError";
  }
}

/** Persisted submarine-swap refund material (a subset of the boltz-swaps record). */
export interface SubmarineRefundRecord {
  swapId: string;
  claimPublicKey: string;
  swapTree: unknown;
  blindingKey?: string;
  timeoutBlockHeight: number;
  refundPrivateKeyHex: string;
  refundPublicKeyHex: string;
  lockupAddress?: string;
  lockupTxid?: string;
  expectedAmountSats?: number;
}

export interface RefundResult {
  refundTxId: string | null;
  cooperative: boolean;
  /**
   * True when more than one unspent UTXO was seen at the lockup address during
   * refund — callers MUST keep the swap record (and its refundPrivateKeyHex)
   * until a subsequent sweep confirms no UTXOs remain (frontend 7edc86c parity).
   */
  hasRemainingUtxos?: boolean;
}

export type LockupCandidatesResult =
  | readonly (string | null | undefined)[]
  | {
      hexes: readonly (string | null | undefined)[];
      utxoCount?: number | null;
      unknownUtxoCount?: boolean;
    }
  | null
  | undefined;

interface RefundKeys {
  privateKey: Uint8Array;
  publicKey: Uint8Array;
}

export interface BuildRefundTxParams {
  swapId: string;
  /** The backend holding the lockup — the only one that can co-sign the refund. */
  provider?: SwapProvider;
  /** Boltz's key in the lockup (hex) — claimPublicKey (submarine). Aggregated FIRST. */
  boltzPublicKey: string;
  swapTree: unknown;
  blindingKey?: string;
  timeoutBlockHeight: number;
  swapType: "submarine" | "chain";
  lockupTxHex: string;
  refundKeys: RefundKeys;
  refundAddress: string;
  cooperative?: boolean;
  /**
   * Minimum expected output value (sats). Used on multi-UTXO candidate sweeps
   * so a dust decoy alongside the real lockup cannot be chosen ahead of the
   * real lockup (frontend 7edc86c parity).
   */
  minInputSum?: number;
}

async function resolveFeeRate(): Promise<number> {
  try {
    const { getFeeEstimations } = (await import("boltz-swaps/client")) as unknown as {
      getFeeEstimations: () => Promise<Record<string, number>>;
    };
    const fees = await getFeeEstimations();
    const rate = fees?.[LBTC] ?? fees?.["L-BTC"];
    if (typeof rate === "number" && rate > 0) return rate;
  } catch {
    // fall through
  }
  return FALLBACK_FEE_RATE;
}

/**
 * Build a refund tx that sweeps a Boltz L-BTC lockup back to the wallet, returning
 * the broadcastable hex. Generic over swap type (submarine differs only in
 * `boltzPublicKey`/`swapType`).
 */
export async function buildRefundTx(params: BuildRefundTxParams): Promise<string> {
  const {
    swapId,
    boltzPublicKey,
    swapTree,
    blindingKey,
    timeoutBlockHeight,
    swapType,
    lockupTxHex,
    refundKeys,
    refundAddress,
    cooperative = true,
    minInputSum = 0
  } = params;
  const provider = params.provider ?? getProviderById(undefined);

  await ensureBoltzConfig();
  await ensureBoltzUtxoSecp();

  /* eslint-disable @typescript-eslint/no-explicit-any */
  const utxo = (await import("boltz-swaps/utxo")) as any;
  const boltzCore = (await import("boltz-core")) as any;
  const liquid = (await import("boltz-core/liquid")) as any;
  const client = (await import("boltz-swaps/client")) as any;
  const { SwapType } = (await import("boltz-swaps/types")) as any;
  /* eslint-enable @typescript-eslint/no-explicit-any */

  const net = utxo.getNetwork(LBTC, NETWORK);
  // Boltz is the CLAIMER on the lockup; the user refunds. The key aggregation
  // always lists Boltz's key first (matches the swap address).
  const boltzPub = hex.decode(boltzPublicKey);
  const tree = boltzCore.SwapTreeSerializer.deserializeSwapTree(swapTree);
  const keyAgg = utxo.createMusig(refundKeys, boltzPub);
  const tweaked = utxo.tweakMusig(LBTC, keyAgg, tree.tree);

  const lockupTx = utxo.getTransaction(LBTC).fromHex(lockupTxHex);
  // detectSwap is a boltz-core export, NOT boltz-swaps/utxo — same port bug as
  // reverse.ts; on `utxo` it threw "detectSwap is not a function", which would
  // have broken every on-failure lockup refund (submarine + chain).
  const swapOutput = boltzCore.detectSwap(tweaked.aggPubkey, lockupTx);
  if (swapOutput === undefined) {
    throw new ConversionError(
      "SWAP_VALIDATION_FAILED",
      "refund: could not find the swap output in the lockup tx"
    );
  }

  const blindingPrivateKey = blindingKey ? Buffer.from(blindingKey, "hex") : undefined;
  const details = [
    {
      ...swapOutput,
      cooperative,
      swapTree: tree,
      privateKey: refundKeys.privateKey,
      type: boltzCore.OutputType.Taproot,
      transactionId: utxo.txToId(lockupTx),
      blindingPrivateKey,
      internalKey: keyAgg.aggPubkey
      // no preimage — this is a refund, not a claim
    }
  ];

  const inputSum = await utxo.getOutputAmount(LBTC, details[0]);
  if (Number.isFinite(minInputSum) && minInputSum > 0 && inputSum < minInputSum) {
    const err = new ConversionError(
      "SWAP_VALIDATION_FAILED",
      `refund: lockup output pays ${inputSum} sats, below expected ${minInputSum}`
    );
    (err as { shortLockup?: boolean }).shortLockup = true;
    throw err;
  }
  const decoded = utxo.decodeAddress(LBTC, refundAddress, NETWORK);
  const timeout = Number(timeoutBlockHeight) || 0;
  const lockTime = refundLockTime(cooperative, timeout);

  const feeRate = Math.max(await withProvider(provider, resolveFeeRate), LIQUID_MIN_FEE_RATE);
  const skeleton = liquid.constructRefundTransaction(
    details,
    decoded.script,
    lockTime,
    1n,
    true,
    net,
    decoded.blindingKey
  );
  const vbytes =
    typeof skeleton.virtualSize === "function"
      ? skeleton.virtualSize()
      : Math.ceil(skeleton.weight() / 4);
  const fee = Math.max(1, Math.ceil((vbytes + WITNESS_VBYTES) * feeRate));
  if (fee >= inputSum) {
    throw new ConversionError("SWAP_VALIDATION_FAILED", "refund: network fee exceeds the locked amount");
  }
  const refundTx = liquid.constructRefundTransaction(
    details,
    decoded.script,
    lockTime,
    BigInt(fee),
    true,
    net,
    decoded.blindingKey
  );

  if (cooperative) {
    const sigHash = utxo.hashForWitnessV1(LBTC, net, details, refundTx, 0);
    const withNonce = tweaked.message(sigHash).generateNonce();
    const type = swapType === "chain" ? SwapType.Chain : SwapType.Submarine;
    const boltzSig = await withProvider<{ pubNonce: unknown; signature: unknown }>(provider, () =>
      client.getPartialRefundSignature(swapId, type, withNonce.publicNonce, utxo.txToHex(refundTx), 0)
    );
    const aggNonces = withNonce.aggregateNonces([[boltzPub, boltzSig.pubNonce]]);
    const session = aggNonces.initializeSession();
    const withTheirs = session.addPartial(boltzPub, boltzSig.signature);
    const signed = withTheirs.signPartial();
    utxo.setCooperativeWitness(refundTx, 0, signed.aggregatePartials());
  }
  // Non-cooperative path: constructRefundTransaction already signed the
  // script-path spend via the refund leaf — nothing more to do.

  return utxo.txToHex(refundTx);
}

/** SUBMARINE lockup refund builder — Boltz's key is claimPublicKey. */
export function buildSubmarineRefundTx(args: {
  swap: SubmarineRefundRecord;
  lockupTxHex: string;
  refundKeys: RefundKeys;
  refundAddress: string;
  cooperative?: boolean;
  provider?: SwapProvider;
  minInputSum?: number;
}): Promise<string> {
  return buildRefundTx({
    ...(args.provider ? { provider: args.provider } : {}),
    swapId: args.swap.swapId,
    boltzPublicKey: args.swap.claimPublicKey,
    swapTree: args.swap.swapTree,
    blindingKey: args.swap.blindingKey,
    timeoutBlockHeight: args.swap.timeoutBlockHeight,
    swapType: "submarine",
    lockupTxHex: args.lockupTxHex,
    refundKeys: args.refundKeys,
    refundAddress: args.refundAddress,
    cooperative: args.cooperative ?? true,
    ...(args.minInputSum !== undefined ? { minInputSum: args.minInputSum } : {})
  });
}

/**
 * Persisted CHAIN-swap (L-BTC -> stablecoin) refund material (§5.3). Same lockup
 * refund shape as the submarine record except Boltz's key in the lockup is
 * `serverPublicKey` (not claimPublicKey) — the DEX/bridge legs are irrelevant to
 * sweeping the L-BTC lockup back; the Taproot cooperative→timeout logic is
 * identical.
 */
export interface ChainRefundRecord {
  swapId: string;
  serverPublicKey: string;
  swapTree: unknown;
  blindingKey?: string;
  timeoutBlockHeight: number;
  refundPrivateKeyHex: string;
  refundPublicKeyHex: string;
  lockupAddress?: string;
  lockupTxid?: string;
  lockAmountSats?: number;
}

/** CHAIN lockup refund builder — Boltz's key is serverPublicKey. */
export function buildChainRefundTx(args: {
  swap: ChainRefundRecord;
  lockupTxHex: string;
  refundKeys: RefundKeys;
  refundAddress: string;
  cooperative?: boolean;
  provider?: SwapProvider;
  minInputSum?: number;
}): Promise<string> {
  return buildRefundTx({
    ...(args.provider ? { provider: args.provider } : {}),
    swapId: args.swap.swapId,
    boltzPublicKey: args.swap.serverPublicKey,
    swapTree: args.swap.swapTree,
    blindingKey: args.swap.blindingKey,
    timeoutBlockHeight: args.swap.timeoutBlockHeight,
    swapType: "chain",
    lockupTxHex: args.lockupTxHex,
    refundKeys: args.refundKeys,
    refundAddress: args.refundAddress,
    cooperative: args.cooperative ?? true,
    ...(args.minInputSum !== undefined ? { minInputSum: args.minInputSum } : {})
  });
}

export interface RefundDeps {
  /**
   * The backend that created the swap. Absent = Boltz, which is what a record
   * written before the engine had a fallback means.
   */
  provider?: SwapProvider;
  /** Required — the wallet L-BTC receive address the lockup is refunded to. */
  getRefundAddress: () => Promise<string>;
  /** Override the lockup-hex fetch (default: boltz-swaps/client getLockupTransaction). */
  getLockupHex?: () => Promise<string | null | undefined>;
  /** Trustless Esplora fallback for single lockup tx hex (used when getLockupTxHexes absent). */
  getLockupTxHex?: (record: SubmarineRefundRecord) => Promise<string | null | undefined>;
  /** Trustless Esplora UTXO candidate list — ALWAYS merged with provider's answer (7369b40 parity). */
  getLockupTxHexes?: (record: SubmarineRefundRecord) => Promise<LockupCandidatesResult>;
  /** Override the L-BTC broadcast (default: boltz-swaps/client broadcastApiTransaction). */
  broadcast?: (asset: string, txHex: string) => Promise<{ id?: string } | null>;
  /** Trustless Esplora raw-tx broadcast fallback (preferred on timeout refunds, 6584dfa parity). */
  broadcastFallback?: (txHex: string) => Promise<{ id?: string } | null>;
  /** Override the chain-height read for the timeout gate. */
  getBlockHeight?: () => Promise<number | null>;
  /** Override the tx builder (tests). */
  refund?: (args: {
    swap: SubmarineRefundRecord;
    lockupTxHex: string;
    refundKeys: RefundKeys;
    refundAddress: string;
    cooperative?: boolean;
    provider?: SwapProvider;
    minInputSum?: number;
  }) => Promise<string>;
}

/** Deps for {@link refundChainSwap} — mirrors RefundDeps with a chain-record refund fn. */
export interface ChainRefundDeps {
  provider?: SwapProvider;
  getRefundAddress: () => Promise<string>;
  getLockupHex?: () => Promise<string | null | undefined>;
  getLockupTxHex?: (record: ChainRefundRecord) => Promise<string | null | undefined>;
  getLockupTxHexes?: (record: ChainRefundRecord) => Promise<LockupCandidatesResult>;
  broadcast?: (asset: string, txHex: string) => Promise<{ id?: string } | null>;
  broadcastFallback?: (txHex: string) => Promise<{ id?: string } | null>;
  getBlockHeight?: () => Promise<number | null>;
  refund?: (args: {
    swap: ChainRefundRecord;
    lockupTxHex: string;
    refundKeys: RefundKeys;
    refundAddress: string;
    cooperative?: boolean;
    provider?: SwapProvider;
    minInputSum?: number;
  }) => Promise<string>;
}

interface LockupCandidates {
  hexes: string[];
  utxoCount: number;
  unknownUtxoCount: boolean;
}

/**
 * Gather candidate lockup tx hexes from BOTH the swap backend and Esplora
 * (when available), deduplicated (frontend 7369b40 parity). Never trust an
 * online backend's single answer alone to set utxoCount=1 or short-circuit
 * Esplora: a hostile online backend could return a dust decoy or bogus tx hex
 * to skip the real lockup or trigger premature deletion of refundPrivateKeyHex.
 */
async function collectLockupCandidates<R extends { swapId: string }>(args: {
  record: R;
  swapType: "submarine" | "chain";
  provider: SwapProvider;
  deps: {
    getLockupHex?: () => Promise<string | null | undefined>;
    getLockupTxHex?: (record: R) => Promise<string | null | undefined>;
    getLockupTxHexes?: (record: R) => Promise<LockupCandidatesResult>;
  };
}): Promise<LockupCandidates> {
  const { record, swapType, provider, deps } = args;
  const hexes: string[] = [];
  const seen = new Set<string>();
  const pushHex = (h: unknown): void => {
    if (typeof h === "string" && h.length > 0 && !seen.has(h)) {
      seen.add(h);
      hexes.push(h);
    }
  };

  if (typeof deps.getLockupHex === "function") {
    try {
      pushHex(await withProvider(provider, deps.getLockupHex));
    } catch {
      // fall through to Esplora candidates if available
    }
  } else {
    try {
      await ensureBoltzConfig();
      const [{ getLockupTransaction }, { SwapType }] = (await Promise.all([
        import("boltz-swaps/client"),
        import("boltz-swaps/types")
      ])) as unknown as [
        { getLockupTransaction: (id: string, t: unknown) => Promise<{ hex?: string }> },
        { SwapType: { Submarine: unknown; Chain: unknown } }
      ];
      const t = swapType === "chain" ? SwapType.Chain : SwapType.Submarine;
      pushHex(await withProvider(provider, async () => (await getLockupTransaction(record.swapId, t))?.hex));
    } catch {
      // provider may be offline — rely on Esplora
    }
  }

  let utxoCount = hexes.length;
  let unknownUtxoCount = false;
  if (typeof deps.getLockupTxHexes === "function") {
    try {
      const res = await deps.getLockupTxHexes(record);
      if (res == null) {
        // Esplora UTXO query returned null/undefined — UTXO count is unverified,
        // so callers must NOT delete refundPrivateKeyHex.
        unknownUtxoCount = true;
      } else if (Array.isArray(res)) {
        let nonEmpty = 0;
        for (const h of res) {
          if (typeof h === "string" && h.length > 0) nonEmpty++;
          pushHex(h);
        }
        utxoCount = Math.max(utxoCount, nonEmpty);
      } else if (typeof res === "object" && "hexes" in res && Array.isArray(res.hexes)) {
        let nonEmpty = 0;
        for (const h of res.hexes) {
          if (typeof h === "string" && h.length > 0) nonEmpty++;
          pushHex(h);
        }
        if (res.unknownUtxoCount === true || res.utxoCount === null) {
          unknownUtxoCount = true;
        } else {
          const reported = Number(res.utxoCount);
          utxoCount = Math.max(utxoCount, Number.isFinite(reported) && reported > 0 ? reported : nonEmpty);
        }
      }
    } catch {
      // Esplora candidate lookup failed — UTXO set is unverified; keep any
      // provider hex collected above, but force hasRemainingUtxos = true.
      unknownUtxoCount = true;
    }
  } else if (hexes.length === 0 && typeof deps.getLockupTxHex === "function") {
    try {
      pushHex(await deps.getLockupTxHex(record));
      utxoCount = Math.max(utxoCount, hexes.length);
    } catch {
      // leave empty
    }
  }
  return { hexes, utxoCount, unknownUtxoCount };
}

/**
 * Shared cooperative→timeout orchestration. Tries the cooperative refund (Boltz
 * co-signs — broadcastable now). On failure, falls back to the trustless TIMEOUT
 * refund — but only once the lock has expired; otherwise RefundPendingError.
 * Generic over the record type (submarine record / chain record) — the body only
 * forwards `record` to `refundFn`, so both lockup kinds share one orchestrator.
 */
async function runRefund<R>(args: {
  record: R;
  refundKeys: RefundKeys;
  refundFn: (a: {
    swap: R;
    lockupTxHex: string;
    refundKeys: RefundKeys;
    refundAddress: string;
    cooperative?: boolean;
    provider?: SwapProvider;
    minInputSum?: number;
  }) => Promise<string>;
  getLockupCandidates: () => Promise<LockupCandidates>;
  expectedAmountSats?: number;
  timeoutBlockHeight: number;
  deps: {
    provider?: SwapProvider;
    getRefundAddress: () => Promise<string>;
    broadcast?: RefundDeps["broadcast"];
    broadcastFallback?: RefundDeps["broadcastFallback"];
    getBlockHeight?: RefundDeps["getBlockHeight"];
  };
}): Promise<RefundResult> {
  const { record, refundKeys, refundFn, getLockupCandidates, expectedAmountSats, timeoutBlockHeight, deps } =
    args;
  const provider = deps.provider ?? getProviderById(undefined);
  const refundAddress = await deps.getRefundAddress();
  const { hexes, utxoCount, unknownUtxoCount } = await getLockupCandidates();
  if (!Array.isArray(hexes) || hexes.length === 0) {
    throw new ConversionError("SWAP_VALIDATION_FAILED", "refund: lockup transaction unavailable");
  }
  const baseHasRemainingUtxos = unknownUtxoCount || utxoCount > 1;
  const expectedMin =
    typeof expectedAmountSats === "number" && Number.isFinite(expectedAmountSats) && expectedAmountSats > 0
      ? expectedAmountSats
      : 0;

  const broadcastViaProvider = async (asset: string, txHex: string): Promise<{ id?: string } | null> => {
    const { broadcastApiTransaction } = (await import("boltz-swaps/client")) as unknown as {
      broadcastApiTransaction: (a: string, h: string) => Promise<{ id?: string }>;
    };
    return broadcastApiTransaction(asset, txHex);
  };

  // Broadcast helper preserving injected test `deps.broadcast` and adding an
  // Esplora fallback when the swap backend is offline/uncooperative. On the
  // trustless timeout path, prefer Esplora first so the refund still lands on
  // Liquid even if the swap provider is completely gone (6584dfa parity).
  const broadcastRefund = async (
    txHex: string,
    preferFallback: boolean
  ): Promise<{ id?: string } | null> => {
    if (typeof deps.broadcast === "function") {
      return withProvider(provider, () => deps.broadcast!("L-BTC", txHex));
    }
    if (preferFallback && typeof deps.broadcastFallback === "function") {
      try {
        return await deps.broadcastFallback(txHex);
      } catch (fallbackErr) {
        try {
          return await withProvider(provider, () => broadcastViaProvider("L-BTC", txHex));
        } catch {
          throw fallbackErr;
        }
      }
    }
    try {
      return await withProvider(provider, () => broadcastViaProvider("L-BTC", txHex));
    } catch (providerErr) {
      if (typeof deps.broadcastFallback === "function") {
        return await deps.broadcastFallback(txHex);
      }
      throw providerErr;
    }
  };

  // Build + broadcast against the first candidate lockup tx that passes.
  // When expectedMin > 0:
  //   - On the COOPERATIVE pass, NEVER drop minInputSum to 0: a hostile backend
  //     returning only a dust decoy during an Esplora outage must never trick
  //     us into co-signing a decoy sweep and marking the swap refunded.
  //   - On the trustless TIMEOUT script-path pass, try expectedMin first and
  //     allow a fallback sweep (< expectedMin) even when hexes.length === 1; if
  //     that fallback sweeps < expectedMin, ALWAYS set hasRemainingUtxos = true
  //     so refundPrivateKeyHex is kept until Esplora confirms 0 UTXOs remain.
  const tryCandidates = async (cooperative: boolean, preferFallback: boolean): Promise<RefundResult> => {
    const passes =
      expectedMin > 0 ? (cooperative ? [expectedMin] : [expectedMin, 0]) : [0];
    let lastErr: unknown;
    for (const minInputSum of passes) {
      const partialSweep = expectedMin > 0 && minInputSum === 0;
      for (const lockupTxHex of hexes) {
        try {
          const txHex = await withProvider(provider, () =>
            refundFn({
              swap: record,
              lockupTxHex,
              refundKeys,
              refundAddress,
              cooperative,
              provider,
              ...(minInputSum > 0 ? { minInputSum } : {})
            })
          );
          const res = await broadcastRefund(txHex, preferFallback);
          const hasRemainingUtxos = baseHasRemainingUtxos || partialSweep;
          return {
            refundTxId: res?.id ?? null,
            cooperative,
            ...(hasRemainingUtxos ? { hasRemainingUtxos: true } : {})
          };
        } catch (err) {
          lastErr = err;
        }
      }
    }
    throw lastErr;
  };

  // 1. Cooperative refund — fast, broadcastable now.
  try {
    return await tryCandidates(true, false);
  } catch (coopErr) {
    // 2. Cooperative failed → trustless TIMEOUT refund. Only valid once the lock
    //    has expired (the tx's nLockTime is non-final before then).
    let height: number | null = null;
    try {
      height = deps.getBlockHeight ? await deps.getBlockHeight() : await defaultChainHeight(provider);
    } catch {
      // height unknown
    }
    if (height == null || !Number.isFinite(height) || height < timeoutBlockHeight) {
      throw new RefundPendingError(
        "refund: cooperative failed and the timeout has not been reached yet",
        coopErr
      );
    }
    return await tryCandidates(false, true);
  }
}

/**
 * Read the L-BTC tip when the caller injects no getBlockHeight. Height is
 * chain-global, but it is read from the backend that HOLDS this lockup: the
 * session's selected provider may be the one that is down (frontend parity —
 * refund.js reads it against the record's own provider.apiUrl).
 *
 * Answering null here would be worse than an error: the timeout refund would
 * never fire and every attempt would come back RefundPendingError forever.
 */
async function defaultChainHeight(provider: SwapProvider): Promise<number | null> {
  return new BoltzClient({ apiBase: provider.apiUrl, wsUrl: provider.wsUrl }).getChainHeight(LBTC);
}

/** Refund a failed SUBMARINE swap from its persisted boltz-swaps record. */
export async function refundSubmarineSwap(
  record: SubmarineRefundRecord,
  deps: RefundDeps
): Promise<RefundResult> {
  if (typeof deps?.getRefundAddress !== "function") {
    throw new TypeError("refundSubmarineSwap requires a getRefundAddress dep");
  }
  if (
    !record?.swapId ||
    !record?.claimPublicKey ||
    !record?.refundPrivateKeyHex ||
    !record?.refundPublicKeyHex
  ) {
    throw new TypeError("refundSubmarineSwap: record is missing refund material");
  }
  await ensureBoltzConfig();
  const provider = deps.provider ?? getProviderById(undefined);
  const refundKeys: RefundKeys = {
    privateKey: hex.decode(record.refundPrivateKeyHex),
    publicKey: hex.decode(record.refundPublicKeyHex)
  };
  return runRefund({
    record,
    refundKeys,
    refundFn: deps.refund ?? buildSubmarineRefundTx,
    getLockupCandidates: () =>
      collectLockupCandidates({ record, swapType: "submarine", provider, deps }),
    expectedAmountSats: Number(record.expectedAmountSats) || 0,
    timeoutBlockHeight: Number(record.timeoutBlockHeight) || 0,
    deps
  });
}

/**
 * Refund a failed CHAIN swap (L-BTC -> stablecoin) from its persisted
 * boltz-swaps record (§5.3). Same cooperative→timeout logic as the submarine
 * refund; only Boltz's key (serverPublicKey) and the lockup SwapType differ.
 */
export async function refundChainSwap(
  record: ChainRefundRecord,
  deps: ChainRefundDeps
): Promise<RefundResult> {
  if (typeof deps?.getRefundAddress !== "function") {
    throw new TypeError("refundChainSwap requires a getRefundAddress dep");
  }
  if (
    !record?.swapId ||
    !record?.serverPublicKey ||
    !record?.swapTree ||
    !record?.refundPrivateKeyHex ||
    !record?.refundPublicKeyHex
  ) {
    throw new TypeError("refundChainSwap: record is missing refund material");
  }
  await ensureBoltzConfig();
  const provider = deps.provider ?? getProviderById(undefined);
  const refundKeys: RefundKeys = {
    privateKey: hex.decode(record.refundPrivateKeyHex),
    publicKey: hex.decode(record.refundPublicKeyHex)
  };
  return runRefund({
    record,
    refundKeys,
    refundFn: deps.refund ?? buildChainRefundTx,
    getLockupCandidates: () => collectLockupCandidates({ record, swapType: "chain", provider, deps }),
    expectedAmountSats: Number(record.lockAmountSats) || 0,
    timeoutBlockHeight: Number(record.timeoutBlockHeight) || 0,
    deps
  });
}
