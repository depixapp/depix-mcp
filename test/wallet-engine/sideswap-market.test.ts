// SideSwap market orchestration (spec §5.1) with a fake client + fake hooks:
// the guardrail counts the SENT side in BRL BEFORE signing, the swap is exempt
// from the allowlist (protocolBound — funds return to us), a fail-closed
// validation aborts WITHOUT recording or broadcasting, and transient blinding
// errors are ignored while quoting.
import { describe, expect, it, beforeEach } from "vitest";
import type { Wollet } from "lwk_node";
import { ASSETS, type AssetKey } from "../../src/wallet-engine/assets.js";
import { ConversionError, GuardrailError, SideSwapError, isDepixSdkError } from "../../src/wallet-engine/errors.js";
import { liquidScriptHex } from "../../src/wallet-engine/guardrails/allowlist.js";
import type { ConvertWalletHooks } from "../../src/wallet-engine/convert/hooks.js";
import type { GuardrailIntent } from "../../src/wallet-engine/guardrails/guardrails.js";
import {
  SideSwapMarket,
  SS_ERROR,
  type SideSwapMarketDeps,
  type SwapPsetInspection
} from "../../src/wallet-engine/convert/sideswap.js";
import { FakeSideSwapClient } from "./support/sideswap-mock.js";
import { fakeClock } from "./support/mock.js";

// A real mainnet confidential address (golden addr[1]) so liquidScriptHex works.
const RECEIVE_ADDRESS =
  "lq1qqfk0uw9vlmqlggzs7cxmw49x8ks37l87udspmpt3ssgxjrkqqlww63xvus3c5gaz89r2kd393c4fvurwxf06qj87y2kd3vsln";
const EXPECTED_SCRIPT = liquidScriptHex(RECEIVE_ADDRESS);
const DEPIX = ASSETS.DEPIX.id;
const LBTC = ASSETS.LBTC.id;

/** A fake WalletTxOut collectSwapUtxos can read. */
function fakeUtxo(assetId: string, value: number, height: number | undefined) {
  return {
    outpoint: () => ({ txid: () => ({ toString: () => "aa".repeat(32) }), vout: () => 0 }),
    unblinded: () => ({
      asset: () => ({ toString: () => assetId }),
      assetBlindingFactor: () => ({ toString: () => "abf" }),
      value: () => value,
      valueBlindingFactor: () => ({ toString: () => "vbf" })
    }),
    height: () => height
  };
}
const fakeWollet = { utxos: () => [fakeUtxo(DEPIX, 1_000_000, 100)] } as unknown as Wollet;

interface Spies {
  valuate: Array<[AssetKey, bigint]>;
  enforce: GuardrailIntent[];
  record: Array<[number, string]>;
}

function makeHooks(over: Partial<ConvertWalletHooks> & { clockNow?: () => number } = {}): {
  hooks: ConvertWalletHooks;
  spies: Spies;
} {
  const spies: Spies = { valuate: [], enforce: [], record: [] };
  const hooks: ConvertWalletHooks = {
    dataDir: "/tmp/none",
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    ensureWollet: async () => fakeWollet,
    getReceiveAddress: async () => RECEIVE_ADDRESS,
    decryptMnemonic: async () => {
      throw new Error("decryptMnemonic should not run — signForeignPset is faked");
    },
    valuate: async (asset, sats) => {
      spies.valuate.push([asset, sats]);
      return 5_000; // R$ 50 default
    },
    enforceGuardrails: async (intent) => {
      spies.enforce.push(intent);
    },
    recordSpend: async (cents, kind) => {
      spies.record.push([cents, kind]);
    },
    runExclusive: (fn) => fn(),
    broadcast: async () => "unused",
    assertOpen: () => {},
    now: over.clockNow ?? (() => 0),
    ...over
  };
  return { hooks, spies };
}

const goodInspection: SwapPsetInspection = {
  outputScriptsHex: [EXPECTED_SCRIPT],
  netBalances: new Map([[LBTC, 5n]])
};
const okSigner = async (_p: string, validate: (i: SwapPsetInspection) => void): Promise<string> => {
  validate(goodInspection);
  return "SIGNED_PSET_B64";
};

function makeMarket(
  hooks: ConvertWalletHooks,
  client: FakeSideSwapClient,
  signer: SideSwapMarketDeps["signForeignPset"] = okSigner,
  now = () => 0
) {
  return new SideSwapMarket({ hooks, clientFactory: () => client, signForeignPset: signer, now });
}

async function openStreamWithQuote(
  market: SideSwapMarket,
  client: FakeSideSwapClient,
  recvAmount = 5n,
  ttlMs = 30_000
) {
  const stream = await market.quote({ from: "DEPIX", to: "LBTC", amountSats: 1000n });
  client.emitQuote({
    quoteId: "Q1",
    sendAmount: 1000n,
    recvAmount,
    serverFee: 1n,
    fixedFee: 0n,
    feeAsset: null,
    ttlMs,
    sendAsset: DEPIX,
    recvAsset: LBTC
  });
  const quote = await stream.next();
  return { stream, quote };
}

describe("execute() — guardrail counts the SENT side BEFORE signing (§4.3)", () => {
  let client: FakeSideSwapClient;
  beforeEach(() => {
    client = new FakeSideSwapClient();
  });

  it("valuates and enforces the SENT amount, exempt from the allowlist (protocolBound), then records + taker_signs", async () => {
    const { hooks, spies } = makeHooks();
    const market = makeMarket(hooks, client);
    const { stream, quote } = await openStreamWithQuote(market, client);

    const res = await stream.execute(quote);

    // Guardrail counted the SENT side (from asset, quote.sendAmount).
    expect(spies.valuate).toEqual([["DEPIX", 1000n]]);
    expect(spies.enforce).toHaveLength(1);
    const intent = spies.enforce[0]!;
    expect(intent.kind).toBe("sideswap-swap");
    expect(intent.brlCents).toBe(5_000);
    // EXEMPT from the allowlist — the only destination is protocolBound.
    expect(intent.destinations).toEqual([expect.objectContaining({ kind: "protocolBound" })]);
    // Accounted the SENT side, then taker_sign (SideSwap broadcasts).
    expect(spies.record).toEqual([[5_000, "sideswap-swap"]]);
    expect(client.getQuoteCalls).toEqual(["Q1"]);
    expect(client.takerSignCalls).toEqual([{ quoteId: "Q1", signedPset: "SIGNED_PSET_B64" }]);
    expect(res.txid).toBe("fake_txid");
    expect(res.brlCents).toBe(5_000);
    stream.close();
  });

  it("blocks over the per-tx cap: no get_quote, no signing, no record", async () => {
    const { hooks, spies } = makeHooks({
      valuate: async () => 10_001,
      enforceGuardrails: async (intent) => {
        if (intent.brlCents > 10_000) {
          throw new GuardrailError("GUARDRAIL_PER_TX_LIMIT", "over cap");
        }
      }
    });
    const market = makeMarket(hooks, client);
    const { stream, quote } = await openStreamWithQuote(market, client);

    await expect(stream.execute(quote)).rejects.toSatisfy((e) => isDepixSdkError(e, "GUARDRAIL_PER_TX_LIMIT"));
    expect(client.getQuoteCalls).toHaveLength(0);
    expect(client.takerSignCalls).toHaveLength(0);
    expect(spies.record).toHaveLength(0);
    stream.close();
  });
});

describe("execute() — fail-closed validation aborts before recording/broadcasting (§5.1/G3)", () => {
  it("a null-inspection validate throw (SWAP_VALIDATION_FAILED) stops the swap: no record, no taker_sign", async () => {
    const client = new FakeSideSwapClient();
    const failClosedSigner = async (_p: string, validate: (i: SwapPsetInspection) => void): Promise<string> => {
      // Primary passes (script present) but the net-balance inspection is null →
      // the SDK's fail-closed check (G3) aborts inside validate.
      validate({ outputScriptsHex: [EXPECTED_SCRIPT], netBalances: null });
      return "NEVER";
    };
    const { hooks, spies } = makeHooks();
    const market = makeMarket(hooks, client, failClosedSigner);
    const { stream, quote } = await openStreamWithQuote(market, client);

    await expect(stream.execute(quote)).rejects.toSatisfy((e) => isDepixSdkError(e, "SWAP_VALIDATION_FAILED"));
    // get_quote ran, but nothing was accounted and taker_sign never fired.
    expect(client.getQuoteCalls).toEqual(["Q1"]);
    expect(spies.record).toHaveLength(0);
    expect(client.takerSignCalls).toHaveLength(0);
    stream.close();
  });

  it("a signer that completes WITHOUT running validate() is refused (SWAP_VALIDATION_FAILED): no record, no taker_sign", async () => {
    const client = new FakeSideSwapClient();
    // A future/custom signer that validated out-of-band and never invoked the
    // callback — actualRecvSats stays null. The executor must refuse to report
    // an unverified receipt rather than fall back to the pre-fee quote figure.
    const noValidateSigner = async (): Promise<string> => "SIGNED_BUT_UNVALIDATED";
    const { hooks, spies } = makeHooks();
    const market = makeMarket(hooks, client, noValidateSigner);
    const { stream, quote } = await openStreamWithQuote(market, client);

    await expect(stream.execute(quote)).rejects.toSatisfy((e) => isDepixSdkError(e, "SWAP_VALIDATION_FAILED"));
    expect(client.getQuoteCalls).toEqual(["Q1"]);
    expect(spies.record).toHaveLength(0);
    expect(client.takerSignCalls).toHaveLength(0);
    stream.close();
  });

  it("a SHRUNK/OMITTED change (from-net beyond sendAmount + slack) aborts: no record, no taker_sign", async () => {
    const client = new FakeSideSwapClient();
    // Dealer pays us the exact recv (LBTC +5) but consumes a whole 1,000,000-unit
    // DEPIX UTXO to send 1000 — pocketing our change. The send-side bound catches it.
    const changeDiversionSigner = async (
      _p: string,
      validate: (i: SwapPsetInspection) => void
    ): Promise<string> => {
      validate({ outputScriptsHex: [EXPECTED_SCRIPT], netBalances: new Map([[LBTC, 5n], [DEPIX, -1_000_000n]]) });
      return "NEVER";
    };
    const { hooks, spies } = makeHooks();
    const market = makeMarket(hooks, client, changeDiversionSigner);
    const { stream, quote } = await openStreamWithQuote(market, client);

    await expect(stream.execute(quote)).rejects.toSatisfy((e) => isDepixSdkError(e, "SWAP_VALIDATION_FAILED"));
    expect(client.getQuoteCalls).toEqual(["Q1"]);
    expect(spies.record).toHaveLength(0);
    expect(client.takerSignCalls).toHaveLength(0);
    stream.close();
  });
  it("a THIRD-ASSET input the dealer slipped in (neither side of the pair) aborts: no record, no taker_sign", async () => {
    const client = new FakeSideSwapClient();
    // The pair is honest — LBTC +5 for DEPIX -1000 — but the dealer also spends a
    // USDT UTXO of ours (it blinded that output when it paid us) and keeps it.
    // Only an all-asset bound sees it: recv and from each read a single key.
    const thirdAssetSigner = async (
      _p: string,
      validate: (i: SwapPsetInspection) => void
    ): Promise<string> => {
      validate({
        outputScriptsHex: [EXPECTED_SCRIPT],
        netBalances: new Map([[LBTC, 5n], [DEPIX, -1000n], [ASSETS.USDT.id, -50_000_000n]])
      });
      return "NEVER";
    };
    const { hooks, spies } = makeHooks();
    const market = makeMarket(hooks, client, thirdAssetSigner);
    const { stream, quote } = await openStreamWithQuote(market, client);

    await expect(stream.execute(quote)).rejects.toSatisfy((e) => isDepixSdkError(e, "SWAP_VALIDATION_FAILED"));
    expect(spies.record).toHaveLength(0);
    expect(client.takerSignCalls).toHaveLength(0);
    stream.close();
  });
});

describe("execute() — the signer learns which UTXOs were offered (§5.1/G3)", () => {
  it("hands the signer exactly the UTXOs start_quotes was given, so an unoffered input has nothing to hide behind", async () => {
    const client = new FakeSideSwapClient();
    let offered: readonly { txid: string; vout: number }[] | undefined;
    const capturingSigner = async (
      _p: string,
      validate: (i: SwapPsetInspection) => void,
      offeredUtxos: readonly { txid: string; vout: number }[]
    ): Promise<string> => {
      offered = offeredUtxos;
      validate(goodInspection);
      return "SIGNED_PSET_B64";
    };
    const { hooks } = makeHooks();
    const market = makeMarket(hooks, client, capturingSigner);
    const { stream, quote } = await openStreamWithQuote(market, client);

    await stream.execute(quote);

    expect(client.startQuotesCalls).toHaveLength(1);
    expect(offered).toEqual(client.startQuotesCalls[0]!.utxos);
    expect(offered).toEqual([expect.objectContaining({ txid: "aa".repeat(32), vout: 0 })]);
    stream.close();
  });
});

describe("execute() — the quote's fee leg reaches the PSET validator end to end", () => {
  // The recv-leg fee is what lets the validator accept a PSET that credits LESS
  // than the quote. It only gets there if execute() forwards `feeAssetId` from
  // the quote: drop that one field and this honest swap is rejected as a
  // divergence, because 900 of fee is far outside the 100-unit tolerance.
  it("accepts a fee-netted PSET when the fee falls on the RECEIVED asset", async () => {
    const client = new FakeSideSwapClient();
    const feeNettedSigner = async (
      _p: string,
      validate: (i: SwapPsetInspection) => void
    ): Promise<string> => {
      validate({ outputScriptsHex: [EXPECTED_SCRIPT], netBalances: new Map([[LBTC, 4_100n]]) });
      return "SIGNED_PSET_B64";
    };
    const { hooks, spies } = makeHooks();
    const market = makeMarket(hooks, client, feeNettedSigner);
    const stream = await market.quote({ from: "DEPIX", to: "LBTC", amountSats: 1000n });
    client.emitQuote({
      quoteId: "Q1",
      sendAmount: 1000n,
      recvAmount: 5_000n,
      serverFee: 900n,
      fixedFee: 0n,
      feeAsset: "Base",
      feeAssetId: LBTC,
      ttlMs: 30_000,
      sendAsset: DEPIX,
      recvAsset: LBTC
    });
    const quote = await stream.next();

    const res = await stream.execute(quote);

    // The reported receipt is the PSET's real post-fee net, not the quote figure.
    expect(res.recvAmountSats).toBe(4_100n);
    expect(spies.record).toEqual([[5_000, "sideswap-swap"]]);
    expect(client.takerSignCalls).toEqual([{ quoteId: "Q1", signedPset: "SIGNED_PSET_B64" }]);
    stream.close();
  });

  it("refuses the SAME PSET when the fee is charged on the SENT asset", async () => {
    const client = new FakeSideSwapClient();
    const feeNettedSigner = async (
      _p: string,
      validate: (i: SwapPsetInspection) => void
    ): Promise<string> => {
      validate({ outputScriptsHex: [EXPECTED_SCRIPT], netBalances: new Map([[LBTC, 4_100n]]) });
      return "NEVER";
    };
    const { hooks, spies } = makeHooks();
    const market = makeMarket(hooks, client, feeNettedSigner);
    const stream = await market.quote({ from: "DEPIX", to: "LBTC", amountSats: 1000n });
    client.emitQuote({
      quoteId: "Q1",
      sendAmount: 1000n,
      recvAmount: 5_000n,
      serverFee: 900n,
      fixedFee: 0n,
      feeAsset: "Quote",
      feeAssetId: DEPIX,
      ttlMs: 30_000,
      sendAsset: DEPIX,
      recvAsset: LBTC
    });
    const quote = await stream.next();

    await expect(stream.execute(quote)).rejects.toSatisfy((e) => isDepixSdkError(e, "SWAP_VALIDATION_FAILED"));
    expect(spies.record).toHaveLength(0);
    expect(client.takerSignCalls).toHaveLength(0);
    stream.close();
  });
});

describe("execute() — quote TTL guard (§5.1)", () => {
  it("refuses a (nearly) expired quote with SWAP_QUOTE_EXPIRED — no get_quote", async () => {
    const clock = fakeClock(1_000_000);
    const client = new FakeSideSwapClient();
    const { hooks } = makeHooks({ clockNow: clock.now });
    const market = makeMarket(hooks, client, okSigner, clock.now);
    // ttl 1s → within QUOTE_MIN_REMAINING (3s) of expiry immediately.
    const { stream, quote } = await openStreamWithQuote(market, client, 5n, 1_000);

    await expect(stream.execute(quote)).rejects.toSatisfy((e) => isDepixSdkError(e, "SWAP_QUOTE_EXPIRED"));
    expect(client.getQuoteCalls).toHaveLength(0);
    stream.close();
  });

  it("rejects a foreign quote object not issued by the stream", async () => {
    const client = new FakeSideSwapClient();
    const { hooks } = makeHooks();
    const market = makeMarket(hooks, client);
    const { stream } = await openStreamWithQuote(market, client);
    const foreign = { ...(await Promise.resolve({})) } as never;
    await expect(stream.execute(foreign)).rejects.toBeInstanceOf(ConversionError);
    stream.close();
  });
});

describe("stream — transient vs terminal quote errors (§5.1)", () => {
  it("IGNORES a transient blinding error (keeps the waiter alive for the next tick)", async () => {
    const client = new FakeSideSwapClient();
    const { hooks } = makeHooks();
    const market = makeMarket(hooks, client);
    const stream = await market.quote({ from: "DEPIX", to: "LBTC", amountSats: 1000n });

    const pending = stream.next({ timeoutMs: 5_000 });
    client.emitError(new SideSwapError(SS_ERROR.SERVER_ERROR, "failed to prove surjection for output 1"));
    client.emitQuote({
      quoteId: "Q2",
      sendAmount: 1000n,
      recvAmount: 5n,
      serverFee: 0n,
      fixedFee: 0n,
      feeAsset: null,
      ttlMs: 30_000,
      sendAsset: DEPIX,
      recvAsset: LBTC
    });
    const q = await pending;
    expect(q.quoteId).toBe("Q2");
    stream.close();
  });

  it("rejects the pending next() on LowBalance, mapped to SWAP_LOW_BALANCE", async () => {
    const client = new FakeSideSwapClient();
    const { hooks } = makeHooks();
    const market = makeMarket(hooks, client);
    const stream = await market.quote({ from: "DEPIX", to: "LBTC", amountSats: 1000n });

    const pending = stream.next({ timeoutMs: 5_000 });
    client.emitError(new SideSwapError(SS_ERROR.LOW_BALANCE, "Insufficient liquidity. Available: 10 sats"));
    await expect(pending).rejects.toSatisfy((e) => isDepixSdkError(e, "SWAP_LOW_BALANCE"));
    stream.close();
  });
});
