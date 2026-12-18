// createLwkEsploraClient — pins the LWK 0.21+ builder + 45s per-request timeout
// API against the REAL lwk_node WASM binary AND verifies graceful degradation
// guards on synthetic fakes (frontend commit 9ff586c parity).
import { describe, expect, it } from "vitest";
import {
  ESPLORA_REQUEST_TIMEOUT_S,
  createLwkEsploraClient,
  lwk,
  mainnetNetwork,
  type LwkClientFactorySurface
} from "../../src/wallet-engine/engine/lwk.js";
import type { EsploraClientLike } from "../../src/wallet-engine/sync/sync.js";

const PROXY_URL = "https://api.depixapp.com/api/esplora";
const USED_METHODS = ["fullScan", "fullScanToIndex", "broadcast", "broadcastTx", "free"] as const;

describe("createLwkEsploraClient — real lwk_node@0.21.0 WASM", () => {
  it("ESPLORA_REQUEST_TIMEOUT_S is a valid LWK u8 (> 30s proxy scan budget, <= 255)", () => {
    expect(Number.isInteger(ESPLORA_REQUEST_TIMEOUT_S)).toBe(true);
    expect(ESPLORA_REQUEST_TIMEOUT_S).toBe(45);
    expect(ESPLORA_REQUEST_TIMEOUT_S).toBeGreaterThan(30);
    expect(ESPLORA_REQUEST_TIMEOUT_S).toBeLessThanOrEqual(255);
  });

  it("shipped lwk_node exposes both builders and their experimental .timeout()", () => {
    const net = mainnetNetwork();
    for (const Builder of [lwk.WaterfallsClientBuilder, lwk.EsploraClientBuilder]) {
      expect(typeof Builder).toBe("function");
      const builder = new Builder(net, PROXY_URL);
      expect(typeof builder.concurrency).toBe("function");
      expect(typeof builder.timeout).toBe("function");
      expect(typeof builder.build).toBe("function");
      builder.free();
    }
  });

  it("builds real Waterfalls and Esplora clients exposing the full SyncEngine surface", () => {
    const net = mainnetNetwork();
    for (const waterfalls of [true, false]) {
      const client = createLwkEsploraClient<EsploraClientLike>(lwk, net, PROXY_URL, {
        waterfalls,
        concurrency: 8
      });
      try {
        for (const method of USED_METHODS) {
          expect(typeof client[method]).toBe("function");
        }
      } finally {
        client.free?.();
      }
    }
  });
});

describe("createLwkEsploraClient — degradation guards (fake LWK)", () => {
  function fakeLwk(opts: { withBuilders?: boolean; withTimeout?: boolean } = {}) {
    const { withBuilders = true, withTimeout = true } = opts;
    const calls: unknown[][] = [];
    class FakeBuilder {
      constructor(net: unknown, url: unknown) {
        calls.push(["new", this.constructor.name, net, url]);
      }
      concurrency(n: number) {
        calls.push(["concurrency", n]);
        return this;
      }
      build() {
        calls.push(["build"]);
        return { kind: "built" };
      }
    }
    if (withTimeout) {
      (FakeBuilder.prototype as unknown as { timeout: (s: number) => unknown }).timeout = function (
        s: number
      ) {
        calls.push(["timeout", s]);
        return this;
      };
    }
    class WaterfallsClientBuilder extends FakeBuilder {}
    class EsploraClientBuilder extends FakeBuilder {}
    class EsploraClient {
      constructor(...args: unknown[]) {
        calls.push(["ctor", ...args]);
      }
    }
    const surface = (
      withBuilders
        ? { WaterfallsClientBuilder, EsploraClientBuilder, EsploraClient }
        : { EsploraClient }
    ) as unknown as LwkClientFactorySurface;
    return { surface, calls };
  }

  it("sets concurrency and the 45s request timeout on the right builder", () => {
    const wf = fakeLwk();
    const out = createLwkEsploraClient(wf.surface, "NET" as never, "U", {
      waterfalls: true,
      concurrency: 8
    });
    expect(out).toEqual({ kind: "built" });
    expect(wf.calls).toEqual([
      ["new", "WaterfallsClientBuilder", "NET", "U"],
      ["concurrency", 8],
      ["timeout", ESPLORA_REQUEST_TIMEOUT_S],
      ["build"]
    ]);

    const plain = fakeLwk();
    createLwkEsploraClient(plain.surface, "NET" as never, "U", {
      waterfalls: false,
      concurrency: 1
    });
    expect(plain.calls[0]![1]).toBe("EsploraClientBuilder");
  });

  it("degrades cleanly when a future LWK drops .timeout()", () => {
    const { surface, calls } = fakeLwk({ withTimeout: false });
    expect(
      createLwkEsploraClient(surface, "NET" as never, "U", { waterfalls: true, concurrency: 8 })
    ).toEqual({ kind: "built" });
    expect(calls.some((c) => c[0] === "timeout")).toBe(false);
  });

  it("falls back to the 5-argument EsploraClient constructor when builders are absent", () => {
    const { surface, calls } = fakeLwk({ withBuilders: false });
    const out = createLwkEsploraClient(surface, "NET" as never, "U", {
      waterfalls: true,
      concurrency: 8
    });
    expect(out).toBeInstanceOf(surface.EsploraClient);
    expect(calls).toEqual([["ctor", "NET", "U", true, 8, false]]);
  });
});
