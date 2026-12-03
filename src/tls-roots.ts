// Startup distrust of emSign ECC Root CA - G3 (eMudhra compromise, Oct 2026).
// Eight eMudhra intermediate CA keys under this root were generated so weakly
// that anyone can derive them from the public certificates, so a chain that
// ends at this root proves nothing: anyone on the network path can mint a
// certificate for api.depixapp.com or the AuthKit domain. Node checks no
// revocation, so only the trust store can refuse such a chain. Node 22.23.4 /
// 24.22.1 / 26.12.1 dropped the root, but Vercel picks the runtime patch level
// and its functions still ran 24.21.0 on 2026-10-28.
//
// Imported FIRST (side effect only) by every entrypoint that opens outbound
// TLS: api/mcp.ts, api/well-known-oauth-authorization-server.ts, and the local
// CLI/wallet entrypoint src/stdio.ts. ESM evaluates it before the rest of
// their graph, so the root is gone before any fetch runs. The other api/*
// functions make no outbound calls.
//
// Delete this file and those imports once the logs show
// tls_roots_already_distrusted — Vercel has then shipped the fix.

import tls from "node:tls";
import { X509Certificate } from "node:crypto";
import { logger } from "./log.js";

// SHA-256 fingerprint of emSign ECC Root CA - G3.
const BLOCKED_ROOTS: ReadonlySet<string> = new Set([
  "86:A1:EC:BA:08:9C:4A:8D:3B:BE:27:34:C6:12:BA:34:1D:81:3E:04:3C:F9:E8:A8:62:CD:5C:57:A3:6B:BE:6B",
]);

export type DistrustOutcome = "removed" | "already-distrusted" | "unsupported";

export function withoutBlockedRoots(pems: readonly string[], blocked: ReadonlySet<string> = BLOCKED_ROOTS): string[] {
  return pems.filter((pem) => !blocked.has(new X509Certificate(pem).fingerprint256));
}

export function distrustCompromisedRoots(): DistrustOutcome {
  // Typed as always present by @types/node, but older Node releases lack it.
  if (typeof tls.setDefaultCACertificates !== "function") {
    logger.error("tls_roots_unsupported", { node: process.version });
    return "unsupported";
  }
  const current = tls.getCACertificates("default");
  const kept = withoutBlockedRoots(current);
  if (kept.length === current.length) {
    logger.warn("tls_roots_already_distrusted", { node: process.version, note: "delete src/tls-roots.ts" });
    return "already-distrusted";
  }
  tls.setDefaultCACertificates(kept);
  logger.warn("tls_roots_removed", { node: process.version, removed: current.length - kept.length });
  return "removed";
}

distrustCompromisedRoots();
