// SideSwap partner API key — BAKED AT BUILD TIME (mirroring sideshift-affiliate.ts
// and depix-frontend commit 18df5ab).
//
// SideSwap shares 50% of its fees (market swaps, peg-in, peg-out) on flow
// running through a WebSocket session logged in with our partner key via
// `login_client`. Unlike SIDESHIFT_AFFILIATE_ID, the key is OPTIONAL: an empty
// string means no `login_client` is sent and swaps proceed unattributed.
//
// Isolated in its own tiny module so scripts/postbuild.mjs can overwrite the
// compiled dist/wallet-engine/convert/sideswap-partner.js deterministically
// when SIDESWAP_API_KEY is set at build/publish time, while keeping the
// runtime `process.env.SIDESWAP_API_KEY` read when unset (dev / npx builds).
export const SIDESWAP_PARTNER_API_KEY: string = (process.env.SIDESWAP_API_KEY ?? "").trim();
