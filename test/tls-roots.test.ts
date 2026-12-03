import { readFileSync } from "node:fs";
import { X509Certificate } from "node:crypto";
import tls from "node:tls";
import { describe, expect, it } from "vitest";
import { distrustCompromisedRoots, withoutBlockedRoots } from "../src/tls-roots.js";

// The real certificate, exported from the macOS system root keychain, so a typo
// in the fingerprint constant fails here instead of silently blocking nothing.
const EMSIGN_ECC_G3 = readFileSync(new URL("./fixtures/emsign-ecc-root-ca-g3.pem", import.meta.url), "utf8");
const EMSIGN_FINGERPRINT = new X509Certificate(EMSIGN_ECC_G3).fingerprint256;

const fingerprintsOf = (pems: readonly string[]): string[] => pems.map((pem) => new X509Certificate(pem).fingerprint256);

describe("tls-roots", () => {
  it("blocks the real emSign ECC Root CA - G3 certificate", () => {
    expect(new X509Certificate(EMSIGN_ECC_G3).subject).toContain("CN=emSign ECC Root CA - G3");
    expect(withoutBlockedRoots([EMSIGN_ECC_G3])).toEqual([]);
  });

  it("keeps every root that is not blocked", () => {
    const others = tls.getCACertificates("bundled").filter((pem) => new X509Certificate(pem).fingerprint256 !== EMSIGN_FINGERPRINT);
    expect(withoutBlockedRoots(others)).toEqual(others);
  });

  it("drops exactly the root whose fingerprint is blocked", () => {
    const bundled = tls.getCACertificates("bundled");
    const victim = bundled[0]!;
    const kept = withoutBlockedRoots(bundled, new Set([new X509Certificate(victim).fingerprint256]));
    expect(kept).toHaveLength(bundled.length - 1);
    expect(kept).not.toContain(victim);
  });

  // Importing the module already ran it: whether this Node shipped the root or
  // not, the default list that every outbound fetch uses must not contain it.
  it("leaves the default CA list without the root, and a second run is a no-op", () => {
    expect(fingerprintsOf(tls.getCACertificates("default"))).not.toContain(EMSIGN_FINGERPRINT);
    expect(distrustCompromisedRoots()).toBe("already-distrusted");
  });

  it("is imported FIRST by the local stdio entrypoint so the local wallet drops the root too", () => {
    const stdioSrc = readFileSync(new URL("../src/stdio.ts", import.meta.url), "utf8");
    const firstImport = stdioSrc.match(/^import\s+.*$/m)?.[0];
    expect(firstImport).toBe('import "./tls-roots.js";');
  });
});
