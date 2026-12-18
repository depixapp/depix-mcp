// Swap-provider registry, liveness probe and per-call routing (§5.3, frontend
// 6584dfa parity).
//
// SATS Routing is the sole active Lightning provider (SWAP_PROVIDERS). Boltz
// and Coinos live in INACTIVE_SWAP_PROVIDERS / ALL_SWAP_PROVIDERS strictly so
// existing persisted swap records remain resolvable for watching, claiming, and
// refunding — they are NEVER probed or used as fallback for new Lightning swaps.
// The stablecoin route stays pinned to Boltz (STABLECOIN_PROVIDER).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ensureBoltzConfig,
  resetBoltzConfigForTests
} from "../../src/wallet-engine/convert/boltz/client.js";
import {
  ALL_SWAP_PROVIDERS,
  INACTIVE_SWAP_PROVIDERS,
  SELECTION_TTL_MS,
  SWAP_PROVIDERS,
  STABLECOIN_PROVIDER,
  assertStablecoinProviderLive,
  currentBoltzApiUrl,
  forceSwapProvider,
  getProviderById,
  getSelectedProvider,
  invalidateSelectionOnCreationFailure,
  isStablecoinProviderLive,
  probeProvider,
  resetSwapProviderSelection,
  selectSwapProvider,
  withProvider,
  type ProbeFetch,
  type SwapProvider
} from "../../src/wallet-engine/convert/boltz/providers.js";
import {
  BoltzApiError,
  ConversionError,
  GuardrailError,
  WalletError,
  isDepixSdkError
} from "../../src/wallet-engine/errors.js";

const SATS_ROUTING = getProviderById("satsrouting");
const BOLTZ = getProviderById("boltz");
const COINOS = getProviderById("coinos");

const DISABLED = { status: 400, body: '{"error":"swap creation is disabled"}' };
const ALIVE = { status: 400, body: '{"error":"1 is less than minimal of 100"}' };

/** A probe fetch scripted per provider host, recording every request it saw. */
function scriptedProbe(byHost: Record<string, { status: number; body: string } | "throw">) {
  const calls: Array<{ url: string; body: unknown }> = [];
  const fetchImpl: ProbeFetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    const key = Object.keys(byHost).find((h) => url.startsWith(h));
    const scripted = key ? byHost[key]! : "throw";
    if (scripted === "throw") throw new TypeError("fetch failed");
    return { status: scripted.status, text: async () => scripted.body };
  };
  return { fetchImpl, calls };
}

beforeEach(() => {
  resetSwapProviderSelection();
});
afterEach(() => {
  resetSwapProviderSelection();
});

describe("provider registry — SATS Routing active, Boltz & Coinos retired (recovery-only)", () => {
  it("lists only SATS Routing as active Lightning provider and keeps Boltz/Coinos inactive", () => {
    expect(SWAP_PROVIDERS.map((p) => p.id)).toEqual(["satsrouting"]);
    expect(INACTIVE_SWAP_PROVIDERS.map((p) => p.id)).toEqual(["boltz", "coinos"]);
    expect(ALL_SWAP_PROVIDERS.map((p) => p.id)).toEqual(["satsrouting", "boltz", "coinos"]);
    expect(SATS_ROUTING.apiUrl).toBe("https://api.satsrouting.exchange");
    expect(SATS_ROUTING.wsUrl).toBe("wss://api.satsrouting.exchange/v2/ws");
    expect(BOLTZ.active).toBe(false);
    expect(COINOS.active).toBe(false);
    expect(STABLECOIN_PROVIDER.id).toBe("boltz");
  });
});

describe("probeProvider — liveness comes from the creation path, read as HTTP 400 JSON complaint", () => {
  it("posts a creation request no backend can accept, and never asks for a swap it could get", async () => {
    const { fetchImpl, calls } = scriptedProbe({ [SATS_ROUTING.apiUrl]: ALIVE });
    await probeProvider(SATS_ROUTING, fetchImpl);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${SATS_ROUTING.apiUrl}/v2/swap/reverse`);
    expect(calls[0]!.body).toMatchObject({ from: "BTC", to: "L-BTC", invoiceAmount: 1 });
  });

  it("reads the JSON error complaint on HTTP 400", async () => {
    const disabled = scriptedProbe({ [SATS_ROUTING.apiUrl]: DISABLED });
    const alive = scriptedProbe({ [SATS_ROUTING.apiUrl]: ALIVE });
    expect(await probeProvider(SATS_ROUTING, disabled.fetchImpl)).toBe(false);
    expect(await probeProvider(SATS_ROUTING, alive.fetchImpl)).toBe(true);
  });

  it("rejects 401/403/404/5xx, unreachable hosts, non-JSON 400, and maintenance notices", async () => {
    for (const scripted of [
      { status: 401, body: '{"error":"Unauthorized"}' },
      { status: 401, body: '{"error":"1 is less than minimal of 100"}' },
      { status: 403, body: '{"error":"Forbidden"}' },
      { status: 404, body: '{"error":"Not Found"}' },
      { status: 502, body: "bad gateway" },
      { status: 400, body: "1 is less than minimal of 100" }, // plain text, not JSON
      { status: 400, body: "backend is under maintenance" },
      { status: 400, body: '{"error":"swaps are currently disabled"}' },
      { status: 400, body: '{"error":""}' }
    ]) {
      const { fetchImpl } = scriptedProbe({ [SATS_ROUTING.apiUrl]: scripted });
      expect(await probeProvider(SATS_ROUTING, fetchImpl)).toBe(false);
    }
    const { fetchImpl } = scriptedProbe({});
    expect(await probeProvider(SATS_ROUTING, fetchImpl)).toBe(false);
  });

  it("uses a random preimage hash with no known preimage", async () => {
    const { fetchImpl, calls } = scriptedProbe({ [SATS_ROUTING.apiUrl]: ALIVE });
    await probeProvider(SATS_ROUTING, fetchImpl);
    await probeProvider(SATS_ROUTING, fetchImpl);
    const hashes = calls.map((c) => (c.body as { preimageHash: string }).preimageHash);
    expect(hashes[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(hashes[0]).not.toBe(hashes[1]);
  });
});

describe("probeProvider — alive has to be PROVEN, never assumed", () => {
  it("accepts the amount complaint in the wordings a backend actually returns", async () => {
    for (const body of [
      '{"error":"1 is less than minimal of 100"}',
      '{"error":"1 is less than minimal of 25000"}',
      '{"error":"BENEATH_MINIMAL"}',
      '{"error":"amount is below the minimum"}',
      '{"error":"invoiceAmount too small"}'
    ]) {
      const { fetchImpl } = scriptedProbe({ [SATS_ROUTING.apiUrl]: { status: 400, body } });
      expect(await probeProvider(SATS_ROUTING, fetchImpl)).toBe(true);
    }
  });

  it("calls a 400 nobody has a pattern for DEAD", async () => {
    for (const body of [
      '{"error":"swaps are paused for maintenence"}',
      '{"error":"could not create swap"}',
      '{"error":"unsupported pair"}',
      "Bad Request",
      ""
    ]) {
      const { fetchImpl } = scriptedProbe({ [SATS_ROUTING.apiUrl]: { status: 400, body } });
      expect(await probeProvider(SATS_ROUTING, fetchImpl)).toBe(false);
    }
  });

  it("a 2xx means the probe CREATED something — alive, and loud about it", async () => {
    const logger = { warn: vi.fn() };
    const { fetchImpl } = scriptedProbe({
      [SATS_ROUTING.apiUrl]: {
        status: 201,
        body: '{"id":"probe-created-a-swap","invoice":"lnbc10n1probe"}'
      }
    });
    expect(await probeProvider(SATS_ROUTING, fetchImpl, logger)).toBe(true);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it("rejects a 2xx response that does not carry valid swap JSON (id + invoice)", async () => {
    const logger = { warn: vi.fn() };
    for (const body of ["<html>captive portal</html>", "{}", '{"id":"only-id"}', '{"invoice":"only-inv"}']) {
      const { fetchImpl } = scriptedProbe({
        [SATS_ROUTING.apiUrl]: { status: 200, body }
      });
      expect(await probeProvider(SATS_ROUTING, fetchImpl, logger)).toBe(false);
    }
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe("selectSwapProvider — probes active providers only, cached per process", () => {
  it("selects SATS Routing and NEVER probes inactive Boltz or Coinos", async () => {
    const { fetchImpl, calls } = scriptedProbe({
      [SATS_ROUTING.apiUrl]: ALIVE,
      [BOLTZ.apiUrl]: ALIVE,
      [COINOS.apiUrl]: ALIVE
    });
    expect((await selectSwapProvider({ fetchImpl })).id).toBe("satsrouting");
    expect(calls.map((c) => c.url)).toEqual([`${SATS_ROUTING.apiUrl}/v2/swap/reverse`]);
    expect(getSelectedProvider()?.id).toBe("satsrouting");
  });

  it("fails cleanly with SWAP_PROVIDER_UNAVAILABLE when SATS Routing is down — NEVER falls back to Boltz or Coinos", async () => {
    const { fetchImpl, calls } = scriptedProbe({
      [SATS_ROUTING.apiUrl]: DISABLED,
      [BOLTZ.apiUrl]: ALIVE,
      [COINOS.apiUrl]: ALIVE
    });
    await expect(selectSwapProvider({ fetchImpl })).rejects.toSatisfy((e) =>
      isDepixSdkError(e, "SWAP_PROVIDER_UNAVAILABLE")
    );
    expect(calls.map((c) => c.url)).toEqual([`${SATS_ROUTING.apiUrl}/v2/swap/reverse`]);
  });

  it("caches the answer, and a forced re-probe bypasses the cache", async () => {
    const { fetchImpl, calls } = scriptedProbe({ [SATS_ROUTING.apiUrl]: ALIVE });
    await selectSwapProvider({ fetchImpl });
    await selectSwapProvider({ fetchImpl });
    expect(calls).toHaveLength(1);
    await selectSwapProvider({ fetchImpl, force: true });
    expect(calls).toHaveLength(2);
  });

  it("does NOT cache a failed selection, so recovery works on the next call", async () => {
    const dead = scriptedProbe({ [SATS_ROUTING.apiUrl]: DISABLED });
    await expect(selectSwapProvider({ fetchImpl: dead.fetchImpl })).rejects.toSatisfy((e) =>
      isDepixSdkError(e, "SWAP_PROVIDER_UNAVAILABLE")
    );
    await expect(selectSwapProvider({ fetchImpl: dead.fetchImpl })).rejects.toThrow();
    expect(dead.calls).toHaveLength(2);

    const recovered = scriptedProbe({ [SATS_ROUTING.apiUrl]: ALIVE });
    expect((await selectSwapProvider({ fetchImpl: recovered.fetchImpl })).id).toBe("satsrouting");
  });

  it("carries the contact of every active provider in the unavailable error (G3 actionable)", async () => {
    const { fetchImpl } = scriptedProbe({ [SATS_ROUTING.apiUrl]: DISABLED });
    try {
      await selectSwapProvider({ fetchImpl });
      expect.unreachable();
    } catch (e) {
      const details = (e as { details?: Record<string, unknown> }).details ?? {};
      expect(details.retryable).toBe(true);
      expect(details.nextStep).toEqual(expect.any(String));
      expect(details.providers).toEqual(
        SWAP_PROVIDERS.map((p) => ({ id: p.id, name: p.name, contact: p.contact }))
      );
    }
  });
});

describe("selectSwapProvider — the cached pick expires", () => {
  it("answers from the cache for the whole TTL and re-probes once expired", async () => {
    const { fetchImpl, calls } = scriptedProbe({ [SATS_ROUTING.apiUrl]: ALIVE });
    let t = 1_700_000_000_000;
    const now = (): number => t;
    await selectSwapProvider({ fetchImpl, now });
    t += SELECTION_TTL_MS - 1;
    await selectSwapProvider({ fetchImpl, now });
    expect(calls).toHaveLength(1);

    t += 1;
    await selectSwapProvider({ fetchImpl, now });
    expect(calls).toHaveLength(2);
  });

  it("a creation failure drops the pick long before the TTL", async () => {
    let t = 1_700_000_000_000;
    const now = (): number => t;
    const first = scriptedProbe({ [SATS_ROUTING.apiUrl]: ALIVE });
    await selectSwapProvider({ fetchImpl: first.fetchImpl, now });

    expect(invalidateSelectionOnCreationFailure(new Error("refused"))).toBe(true);

    t += 1;
    const second = scriptedProbe({ [SATS_ROUTING.apiUrl]: DISABLED });
    await expect(selectSwapProvider({ fetchImpl: second.fetchImpl, now })).rejects.toSatisfy((e) =>
      isDepixSdkError(e, "SWAP_PROVIDER_UNAVAILABLE")
    );
  });

  it("a FORCED pin does not expire — the harness stays where it was put", async () => {
    let t = 1_700_000_000_000;
    const now = (): number => t;
    forceSwapProvider("coinos");
    t += SELECTION_TTL_MS * 10;
    const { fetchImpl, calls } = scriptedProbe({ [SATS_ROUTING.apiUrl]: ALIVE });
    expect((await selectSwapProvider({ fetchImpl, now })).id).toBe("coinos");
    expect(calls).toHaveLength(0);
  });

  it("the pinned stablecoin route's own liveness answer expires on the same clock", async () => {
    let t = 1_700_000_000_000;
    const now = (): number => t;
    const down = scriptedProbe({ [BOLTZ.apiUrl]: DISABLED });
    expect(await isStablecoinProviderLive({ fetchImpl: down.fetchImpl, now })).toBe(false);
    expect(await isStablecoinProviderLive({ fetchImpl: down.fetchImpl, now })).toBe(false);
    expect(down.calls).toHaveLength(1);

    t += SELECTION_TTL_MS;
    const revived = scriptedProbe({ [BOLTZ.apiUrl]: ALIVE });
    expect(await isStablecoinProviderLive({ fetchImpl: revived.fetchImpl, now })).toBe(true);
  });
});

describe("invalidateSelectionOnCreationFailure — a dead pick is not retried forever", () => {
  it("blames the backend for anything that is not one of OUR typed guards", async () => {
    for (const err of [
      new BoltzApiError("swaps are paused for maintenence", { status: 400 }),
      new BoltzApiError("Internal Server Error", { status: 502 }),
      new TypeError("fetch failed"),
      new Error("some wording nobody has written a regex for yet")
    ]) {
      expect(invalidateSelectionOnCreationFailure(err)).toBe(true);
    }
    for (const err of [
      new ConversionError("INVOICE_NO_AMOUNT", "This invoice has no defined amount"),
      new ConversionError("LOCKUP_INFLATED", "expectedAmount exceeds the invoice + margin"),
      new WalletError("INSUFFICIENT_FUNDS", "not enough L-BTC"),
      new GuardrailError("GUARDRAIL_PER_TX_LIMIT", "over cap")
    ]) {
      expect(invalidateSelectionOnCreationFailure(err)).toBe(false);
    }
  });

  it("keeps the cached selection when the failure was ours", async () => {
    const { fetchImpl, calls } = scriptedProbe({ [SATS_ROUTING.apiUrl]: ALIVE });
    await selectSwapProvider({ fetchImpl });
    invalidateSelectionOnCreationFailure(new ConversionError("INVOICE_NO_AMOUNT", "no amount"));
    await selectSwapProvider({ fetchImpl });
    expect(calls).toHaveLength(1);
  });
});

describe("getProviderById — a swap belongs to whoever created it (including retired providers)", () => {
  it("resolves active and retired ids and falls back to Boltz for pre-provider records", () => {
    expect(getProviderById("satsrouting").id).toBe("satsrouting");
    expect(getProviderById("coinos").id).toBe("coinos");
    expect(getProviderById("boltz").id).toBe("boltz");
    expect(getProviderById(undefined).id).toBe("boltz");
    expect(getProviderById(null).id).toBe("boltz");
    expect(getProviderById("someone-else").id).toBe("boltz");
  });
});

describe("the stablecoin route stays pinned to Boltz", () => {
  it("is Boltz, and its liveness is probed on its own (independent of SATS Routing)", async () => {
    expect(STABLECOIN_PROVIDER.id).toBe("boltz");
    const { fetchImpl, calls } = scriptedProbe({ [SATS_ROUTING.apiUrl]: ALIVE, [BOLTZ.apiUrl]: DISABLED });
    expect((await selectSwapProvider({ fetchImpl })).id).toBe("satsrouting");
    expect(await isStablecoinProviderLive({ fetchImpl })).toBe(false);
    expect(calls.map((c) => c.url)).toEqual([
      `${SATS_ROUTING.apiUrl}/v2/swap/reverse`,
      `${BOLTZ.apiUrl}/v2/swap/reverse`
    ]);
    await expect(assertStablecoinProviderLive({ fetchImpl })).rejects.toSatisfy((e) =>
      isDepixSdkError(e, "SWAP_PROVIDER_UNAVAILABLE")
    );
  });

  it("passes through when Boltz is creating swaps", async () => {
    const { fetchImpl } = scriptedProbe({ [BOLTZ.apiUrl]: ALIVE });
    await expect(assertStablecoinProviderLive({ fetchImpl })).resolves.toBeUndefined();
  });
});

describe("forceSwapProvider — the dry-run harness pins any known provider (active or inactive)", () => {
  it("selects without probing, and rejects an unknown id", async () => {
    expect(forceSwapProvider("satsrouting").id).toBe("satsrouting");
    expect(forceSwapProvider("coinos").id).toBe("coinos");
    const { fetchImpl, calls } = scriptedProbe({ [SATS_ROUTING.apiUrl]: ALIVE });
    expect((await selectSwapProvider({ fetchImpl })).id).toBe("coinos");
    expect(calls).toHaveLength(0);
    expect(() => forceSwapProvider("nope" as never)).toThrow(/Unknown swap provider/);
  });
});

describe("withProvider — each call chain resolves its OWN backend", () => {
  beforeEach(() => {
    resetBoltzConfigForTests();
  });

  async function configuredApiUrl(): Promise<() => string> {
    await ensureBoltzConfig();
    const { getBoltzApiUrl } = (await import("boltz-swaps/config")) as unknown as {
      getBoltzApiUrl: () => string;
    };
    return getBoltzApiUrl;
  }

  it("defaults to Boltz outside any context", async () => {
    const getBoltzApiUrl = await configuredApiUrl();
    expect(currentBoltzApiUrl()).toBe(BOLTZ.apiUrl);
    expect(getBoltzApiUrl()).toBe(BOLTZ.apiUrl);
  });

  it("survives an await inside the context", async () => {
    const getBoltzApiUrl = await configuredApiUrl();
    await withProvider(SATS_ROUTING, async () => {
      await new Promise((r) => setTimeout(r, 5));
      expect(getBoltzApiUrl()).toBe(SATS_ROUTING.apiUrl);
    });
    expect(getBoltzApiUrl()).toBe(BOLTZ.apiUrl);
  });

  it("keeps a Lightning flow on SATS Routing while a stablecoin flow interleaves on Boltz", async () => {
    const getBoltzApiUrl = await configuredApiUrl();
    const observe = (provider: SwapProvider, delays: number[]): Promise<string[]> =>
      withProvider(provider, async () => {
        const seen: string[] = [];
        for (const d of delays) {
          await new Promise((r) => setTimeout(r, d));
          seen.push(getBoltzApiUrl());
        }
        return seen;
      });

    const [lightning, stablecoin] = await Promise.all([
      observe(SATS_ROUTING, [0, 4, 8, 12]),
      observe(STABLECOIN_PROVIDER, [2, 6, 10, 14])
    ]);

    expect(lightning).toEqual(Array(4).fill(SATS_ROUTING.apiUrl));
    expect(stablecoin).toEqual(Array(4).fill(BOLTZ.apiUrl));
  });
});
