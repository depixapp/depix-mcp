// HTTP endpoint behavior: GET short-circuit (no SSE stream to offer, so 405 per
// the Streamable HTTP spec) and the Bearer extraction helper.

import { describe, expect, it } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  MAX_ATTACHMENT_BODY_BYTES,
  MAX_HTTP_BODY_BYTES,
  MAX_JSONRPC_BATCH_SIZE,
  extractBearer,
  handleMcpHttp,
} from "../src/http.js";

interface FakeRes {
  statusCode?: number;
  headers?: Record<string, string>;
  body?: string;
  ended: boolean;
}

function makeRes(): { res: ServerResponse; state: FakeRes } {
  const state: FakeRes = { ended: false };
  const res = {
    writeHead(status: number, headers?: Record<string, string>) {
      state.statusCode = status;
      state.headers = headers;
      return res;
    },
    end(body?: string) {
      state.body = body;
      state.ended = true;
      return res;
    },
    on() {
      return res;
    },
  } as unknown as ServerResponse;
  return { res, state };
}

describe("GET /mcp is 405 (stateless server offers no standalone SSE stream)", () => {
  it("short-circuits before the transport with Allow: POST, DELETE", async () => {
    const req = { method: "GET", headers: {} } as unknown as IncomingMessage;
    const { res, state } = makeRes();
    await handleMcpHttp(req, res, undefined);
    expect(state.statusCode).toBe(405);
    expect(state.headers?.Allow).toBe("POST, DELETE");
    expect(state.ended).toBe(true);
    // Body is valid JSON (JSON-RPC error shape).
    const body = JSON.parse(state.body ?? "{}");
    expect(body.error.code).toBe(-32000);
  });
});

describe("extractBearer", () => {
  it("extracts the raw token", () => {
    expect(extractBearer("Bearer sk_test_ABC")).toBe("sk_test_ABC");
    expect(extractBearer("bearer sk_live_x")).toBe("sk_live_x");
  });
  it("returns undefined for missing/malformed headers", () => {
    expect(extractBearer(undefined)).toBeUndefined();
    expect(extractBearer("Basic dXNlcjpwYXNz")).toBeUndefined();
  });
});

describe("edge DoS guards (batch size and payload size)", () => {
  it("rejects JSON-RPC batch arrays exceeding MAX_JSONRPC_BATCH_SIZE with 400", async () => {
    const req = {
      method: "POST",
      headers: { host: "mcp.depixapp.com", authorization: "Bearer sk_test_abc123" },
    } as unknown as IncomingMessage;
    const { res, state } = makeRes();
    const oversizedBatch = Array.from({ length: MAX_JSONRPC_BATCH_SIZE + 1 }, (_, i) => ({
      jsonrpc: "2.0",
      id: i + 1,
      method: "ping",
    }));
    await handleMcpHttp(req, res, oversizedBatch);
    expect(state.statusCode).toBe(400);
    expect(state.ended).toBe(true);
    const body = JSON.parse(state.body ?? "{}");
    expect(body.error.code).toBe(-32600);
  });

  it("rejects empty JSON-RPC batch arrays with 400", async () => {
    const req = { method: "POST", headers: { host: "mcp.depixapp.com" } } as unknown as IncomingMessage;
    const { res, state } = makeRes();
    await handleMcpHttp(req, res, []);
    expect(state.statusCode).toBe(400);
  });

  it("rejects payloads exceeding MAX_HTTP_BODY_BYTES (header or parsed body) with 413", async () => {
    const reqHeader = {
      method: "POST",
      headers: { host: "mcp.depixapp.com", "content-length": String(MAX_HTTP_BODY_BYTES + 1) },
    } as unknown as IncomingMessage;
    const r1 = makeRes();
    await handleMcpHttp(reqHeader, r1.res, { jsonrpc: "2.0", id: 1, method: "ping" });
    expect(r1.state.statusCode).toBe(413);

    const reqBody = { method: "POST", headers: { host: "mcp.depixapp.com" } } as unknown as IncomingMessage;
    const r2 = makeRes();
    await handleMcpHttp(reqBody, r2.res, {
      jsonrpc: "2.0",
      id: 1,
      method: "ping",
      params: { pad: "x".repeat(MAX_HTTP_BODY_BYTES + 100) },
    });
    expect(r2.state.statusCode).toBe(413);
  });

  it("allows attach_support_ticket_file above 256 KiB up to MAX_ATTACHMENT_BODY_BYTES, rejecting above it", async () => {
    process.env.AUTHKIT_DOMAIN = "https://depix-test.authkit.app";
    process.env.MCP_RESOURCE_URL = "https://mcp.depixapp.com/mcp";
    try {
      // >256 KiB attachment reaches the auth layer (401), NOT rejected as 413
      const reqAllowed = { method: "POST", headers: { host: "mcp.depixapp.com" } } as unknown as IncomingMessage;
      const rAllowed = makeRes();
      await handleMcpHttp(reqAllowed, rAllowed.res, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "attach_support_ticket_file",
          arguments: { ticket_id: "tkt_1", filename: "a.png", file_b64: "A".repeat(MAX_HTTP_BODY_BYTES + 50_000) },
        },
      });
      expect(rAllowed.state.statusCode).toBe(401);

      // >MAX_ATTACHMENT_BODY_BYTES is still rejected with 413
      const reqTooBig = {
        method: "POST",
        headers: { host: "mcp.depixapp.com", "content-length": String(MAX_ATTACHMENT_BODY_BYTES + 1) },
      } as unknown as IncomingMessage;
      const rTooBig = makeRes();
      await handleMcpHttp(reqTooBig, rTooBig.res, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "attach_support_ticket_file", arguments: {} },
      });
      expect(rTooBig.state.statusCode).toBe(413);
    } finally {
      delete process.env.AUTHKIT_DOMAIN;
      delete process.env.MCP_RESOURCE_URL;
    }
  });

  it("does not bypass OAuth for malformed sk_ prefixes when AUTHKIT_DOMAIN is set", async () => {
    process.env.AUTHKIT_DOMAIN = "https://depix-test.authkit.app";
    process.env.MCP_RESOURCE_URL = "https://mcp.depixapp.com/mcp";
    try {
      const req = {
        method: "POST",
        headers: { host: "mcp.depixapp.com", authorization: "Bearer sk_not_a_real_key_shape" },
      } as unknown as IncomingMessage;
      const { res, state } = makeRes();
      await handleMcpHttp(req, res, { jsonrpc: "2.0", id: 1, method: "ping" });
      expect(state.statusCode).toBe(401);
    } finally {
      delete process.env.AUTHKIT_DOMAIN;
      delete process.env.MCP_RESOURCE_URL;
    }
  });
});
