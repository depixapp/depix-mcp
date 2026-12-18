// SideSwap partner key (`SIDESWAP_API_KEY`) login protocol & build-time baking
// (frontend commit 18df5ab parity).
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SIDESWAP_CLIENT_VERSION,
  SIDESWAP_USER_AGENT,
  SS_ERROR,
  createSideSwapClient,
  type WebSocketCtor,
  type WebSocketLike
} from "../../src/wallet-engine/convert/sideswap-client.js";
import { SIDESWAP_PARTNER_API_KEY } from "../../src/wallet-engine/convert/sideswap-partner.js";
import { SideSwapError } from "../../src/wallet-engine/errors.js";

const PRESET_MARKETS = [
  {
    asset_pair: { base: "base-asset", quote: "quote-asset" },
    fee_asset: "Base",
    type: "Stablecoin"
  }
];

interface RecordedMsg {
  id: number;
  method: string;
  params: unknown;
}

class ControlledSocket implements WebSocketLike {
  static OPEN = 1;
  readyState = 0;
  sent: RecordedMsg[] = [];
  onopen: ((ev?: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev?: unknown) => void) | null = null;
  onerror: ((ev?: unknown) => void) | null = null;

  constructor(readonly url: string) {
    ControlledSocket.instances.push(this);
  }
  static instances: ControlledSocket[] = [];

  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as RecordedMsg);
  }

  replyResult(id: number, result: unknown): void {
    this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id, result }) });
  }

  replyError(id: number, message: string): void {
    this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id, error: { code: -1, message } }) });
  }

  drop(): void {
    this.readyState = 3;
    this.onclose?.({});
  }

  close(): void {
    this.readyState = 3;
  }
}

afterEach(() => {
  ControlledSocket.instances = [];
  vi.useRealTimers();
});

describe("SIDESWAP_PARTNER_API_KEY env default", () => {
  it("matches trimmed process.env.SIDESWAP_API_KEY (empty when unset)", () => {
    expect(SIDESWAP_PARTNER_API_KEY).toBe((process.env.SIDESWAP_API_KEY ?? "").trim());
  });
});

describe("createSideSwapClient — partner login_client flow (18df5ab parity)", () => {
  it("sends NO login_client when partnerApiKey is empty (exact pre-partner behavior)", async () => {
    const client = createSideSwapClient({
      WebSocketImpl: ControlledSocket as unknown as WebSocketCtor,
      partnerApiKey: ""
    });
    const connecting = client.connect();
    const sock = ControlledSocket.instances[0]!;
    sock.open();
    await connecting;

    expect(sock.sent.map((m) => m.method)).toEqual(["market"]);
    expect(sock.sent[0]!.params).toEqual({ list_markets: {} });
    client.disconnect();
  });

  it("sends login_client FIRST, pipelines list_markets immediately, and gates other RPCs until login settles", async () => {
    const client = createSideSwapClient({
      WebSocketImpl: ControlledSocket as unknown as WebSocketCtor,
      partnerApiKey: "partner-secret-key-123"
    });
    const connecting = client.connect();
    const sock = ControlledSocket.instances[0]!;
    sock.open();
    await connecting;

    // Frame 1 = login_client, Frame 2 = list_markets (pipelined, not blocked by login)
    expect(sock.sent).toHaveLength(2);
    expect(sock.sent[0]).toMatchObject({
      method: "login_client",
      params: {
        api_key: "partner-secret-key-123",
        cookie: null,
        user_agent: SIDESWAP_USER_AGENT,
        version: SIDESWAP_CLIENT_VERSION
      }
    });
    expect(sock.sent[1]).toMatchObject({
      method: "market",
      params: { list_markets: {} }
    });

    // Issue pegIn WHILE login_client is still pending — must wait behind loginGate!
    const pegPromise = client.pegIn({ recvAddr: "lq1qdest" });
    await Promise.resolve();
    expect(sock.sent).toHaveLength(2); // peg has NOT gone out yet!

    // Now answer login_client -> peg goes out immediately!
    sock.replyResult(sock.sent[0]!.id, {});
    await vi.waitFor(() => expect(sock.sent).toHaveLength(3));
    expect(sock.sent[2]).toMatchObject({
      method: "peg",
      params: { peg_in: true, recv_addr: "lq1qdest" }
    });

    sock.replyResult(sock.sent[2]!.id, { order_id: "ord-1", peg_addr: "bc1qpeg" });
    expect(await pegPromise).toEqual({ orderId: "ord-1", pegAddr: "bc1qpeg", expiresAt: null });
    client.disconnect();
  });

  it("proceeds unattributed and calls onLoginFailed ONCE (without leaking the key) if login_client is rejected", async () => {
    const onLoginFailed = vi.fn();
    const secretKey = "super-secret-partner-key";
    const client = createSideSwapClient({
      WebSocketImpl: ControlledSocket as unknown as WebSocketCtor,
      partnerApiKey: secretKey,
      presetMarkets: PRESET_MARKETS,
      onLoginFailed
    });
    const connecting = client.connect();
    const sock = ControlledSocket.instances[0]!;
    sock.open();
    await connecting;

    const pegPromise = client.pegIn({ recvAddr: "lq1qdest" });
    // Even if server echoes the key in its error message, onLoginFailed must NOT leak it!
    sock.replyError(sock.sent[0]!.id, `invalid api_key ${secretKey}`);

    await vi.waitFor(() => expect(sock.sent).toHaveLength(2));
    expect(sock.sent[1]!.method).toBe("peg");
    sock.replyResult(sock.sent[1]!.id, { order_id: "ord-unattr", peg_addr: "bc1qpeg" });
    expect(await pegPromise).toEqual({ orderId: "ord-unattr", pegAddr: "bc1qpeg", expiresAt: null });

    expect(onLoginFailed).toHaveBeenCalledTimes(1);
    const err = onLoginFailed.mock.calls[0]![0] as SideSwapError;
    expect(err).toBeInstanceOf(SideSwapError);
    expect(err.message).not.toContain(secretKey);
    client.disconnect();
  });

  it("unblocks queued RPCs after the 5s LOGIN_TIMEOUT_MS and reports onLoginFailed once", async () => {
    vi.useFakeTimers();
    const onLoginFailed = vi.fn();
    const client = createSideSwapClient({
      WebSocketImpl: ControlledSocket as unknown as WebSocketCtor,
      partnerApiKey: "partner-timeout-key",
      presetMarkets: PRESET_MARKETS,
      onLoginFailed
    });
    const connecting = client.connect();
    const sock = ControlledSocket.instances[0]!;
    sock.open();
    await connecting;

    const pegPromise = client.pegIn({ recvAddr: "lq1qdest" });
    expect(sock.sent).toHaveLength(1); // only login_client

    await vi.advanceTimersByTimeAsync(5_000);
    expect(sock.sent).toHaveLength(2); // peg unblocked!
    expect(sock.sent[1]!.method).toBe("peg");
    expect(onLoginFailed).toHaveBeenCalledTimes(1);
    expect((onLoginFailed.mock.calls[0]![0] as SideSwapError).code).toBe(SS_ERROR.TIMEOUT);

    sock.replyResult(sock.sent[1]!.id, { order_id: "ord-2", peg_addr: "bc1qpeg" });
    expect(await pegPromise).toEqual({ orderId: "ord-2", pegAddr: "bc1qpeg", expiresAt: null });
    client.disconnect();
  });

  it("fails held RPCs with CONNECTION_LOST if socket drops during login, and re-logs in on reconnect without duplicating new quote streams", async () => {
    vi.useFakeTimers();
    const client = createSideSwapClient({
      WebSocketImpl: ControlledSocket as unknown as WebSocketCtor,
      partnerApiKey: "partner-reconnect-key",
      presetMarkets: PRESET_MARKETS
    });
    const connecting = client.connect();
    const sock1 = ControlledSocket.instances[0]!;
    sock1.open();
    await connecting;

    // Held behind loginGate on sock1
    const heldPeg = client.pegIn({ recvAddr: "lq1qdest" });
    // Socket drops before login answers!
    sock1.drop();
    await expect(heldPeg).rejects.toSatisfy(
      (e: unknown) => e instanceof SideSwapError && e.code === SS_ERROR.CONNECTION_LOST
    );

    // Advance reconnect timer -> sock2 opens and sends login_client again
    await vi.advanceTimersByTimeAsync(500);
    const sock2 = ControlledSocket.instances[1]!;
    expect(sock2).toBeDefined();
    sock2.open();
    expect(sock2.sent[0]!.method).toBe("login_client");

    // Start a quote stream DURING sock2's login window -> must be sent ONCE after login, not duplicated by resubscribeAll!
    const handle = client.startQuotes({
      sendAsset: "base-asset",
      recvAsset: "quote-asset",
      sendAmountSats: 10_000,
      utxos: [],
      receiveAddress: "lq1qrecv",
      changeAddress: "lq1qchg"
    });
    sock2.replyResult(sock2.sent[0]!.id, {});
    await vi.advanceTimersByTimeAsync(0);

    const startQuotesSent = sock2.sent.filter(
      (m) => m.method === "market" && typeof m.params === "object" && m.params !== null && "start_quotes" in m.params
    );
    expect(startQuotesSent).toHaveLength(1);
    handle.unsubscribe();
    client.disconnect();
  });

  it("reports onLoginFailed once after 3 consecutive socket closes before login_client answers", async () => {
    vi.useFakeTimers();
    const onLoginFailed = vi.fn();
    const client = createSideSwapClient({
      WebSocketImpl: ControlledSocket as unknown as WebSocketCtor,
      partnerApiKey: "bad-key-drops-socket",
      presetMarkets: PRESET_MARKETS,
      onLoginFailed
    });
    const connecting = client.connect();
    const sock1 = ControlledSocket.instances[0]!;
    sock1.open();
    await connecting;

    sock1.drop();
    await vi.advanceTimersByTimeAsync(0);
    expect(onLoginFailed).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1_000);
    const sock2 = ControlledSocket.instances[1]!;
    sock2.open();
    sock2.drop();
    await vi.advanceTimersByTimeAsync(0);
    expect(onLoginFailed).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1_000);
    const sock3 = ControlledSocket.instances[2]!;
    sock3.open();
    sock3.drop();
    await vi.advanceTimersByTimeAsync(0);
    expect(onLoginFailed).toHaveBeenCalledTimes(1);
    expect((onLoginFailed.mock.calls[0]![0] as SideSwapError).code).toBe(SS_ERROR.CONNECTION_LOST);

    client.disconnect();
  });

  it("scrubs partnerApiKey if echoed in any JSON-RPC error message and aborts unsubscribed start_quotes during loginGate", async () => {
    const secretKey = "ss_super_secret_partner_key_999";
    const client = createSideSwapClient({
      WebSocketImpl: ControlledSocket as unknown as WebSocketCtor,
      partnerApiKey: secretKey,
      presetMarkets: PRESET_MARKETS
    });
    const connecting = client.connect();
    const sock = ControlledSocket.instances[0]!;
    sock.open();
    await connecting;

    // Start quotes while login_client is still pending, then immediately unsubscribe.
    const handle = client.startQuotes({
      sendAsset: "base-asset",
      recvAsset: "quote-asset",
      sendAmountSats: 10_000,
      utxos: [],
      receiveAddress: "lq1qrecv",
      changeAddress: "lq1qchg"
    });
    handle.unsubscribe();

    // Complete login_client; start_quotes MUST NOT be sent on the wire after unsubscribe!
    sock.replyResult(sock.sent[0]!.id, {});
    await new Promise((r) => setTimeout(r, 0));
    const startQuotesSent = sock.sent.filter(
      (m) => m.method === "market" && typeof m.params === "object" && m.params !== null && "start_quotes" in m.params
    );
    expect(startQuotesSent).toHaveLength(0);

    // Trigger an RPC whose server error echoes secretKey -> must be scrubbed in SideSwapError!
    const statusP = client.serverStatus({ forceRefresh: true });
    await new Promise((r) => setTimeout(r, 0));
    const statusReq = sock.sent.find((m) => m.method === "server_status")!;
    expect(statusReq).toBeDefined();
    sock.replyError(statusReq.id, `invalid request for key ${secretKey}`);
    await expect(statusP).rejects.toSatisfy(
      (e: unknown) =>
        e instanceof SideSwapError &&
        !e.message.includes(secretKey) &&
        e.message.includes("[redacted]")
    );

    client.disconnect();
  });
});
