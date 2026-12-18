// get_vault_status (§3.8) — GET /api/vault/status (scope wallet_read). Read-only:
// the account's position in the Cofre (deposit-hold) mechanism — the trust level,
// the rolling receive cap and how much is left, and how long a new deposit is
// held. Reshapes the known fields; the mechanism's on/off state comes first
// because every number is meaningless when the Cofre is switched off.

import type { ApiClient } from "../apiClient.js";
import { numOrNull, rec, strOrNull } from "./access.js";

function boolOrNull(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export async function getVaultStatus(client: ApiClient) {
  const { data } = await client.request({ method: "GET", path: "/api/vault/status", tool: "get_vault_status" });
  const d = rec(data);
  const level = rec(d.level);
  const cap = rec(d.cap);

  const capOut: Record<string, unknown> = {
    enforced: boolOrNull(cap.enforced) ?? false,
    cents: numOrNull(cap.cents),
    used_cents: numOrNull(cap.used_cents),
    available_cents: numOrNull(cap.available_cents),
    window_days: numOrNull(cap.window_days),
    resets_at: strOrNull(cap.resets_at),
    first_deposit_pending: boolOrNull(cap.first_deposit_pending) ?? false,
  };
  if ("pinned" in cap) capOut.pinned = boolOrNull(cap.pinned) ?? false;

  const out: Record<string, unknown> = {
    vault_active: d.vault_active === true,
    vault_window_hours: numOrNull(d.vault_window_hours),
    level: {
      current: numOrNull(level.current),
      max: numOrNull(level.max),
      eligible: numOrNull(level.eligible),
      pinned: boolOrNull(level.pinned) ?? false,
      frozen_until: strOrNull(level.frozen_until),
    },
    cap: capOut,
  };

  // Additive OpenAPI 0.54.0 fields: passed through when present, omitted on
  // older backend deployments for backwards compatibility.
  if (typeof d.policy_version === "string") out.policy_version = d.policy_version;
  if (isPlainObject(d.instant)) {
    const inst = d.instant;
    out.instant = {
      enabled: boolOrNull(inst.enabled) ?? false,
      max_per_tx_cents: numOrNull(inst.max_per_tx_cents),
      cap_cents: numOrNull(inst.cap_cents),
      used_cents: numOrNull(inst.used_cents),
      window_days: numOrNull(inst.window_days),
      graduation_completed: boolOrNull(inst.graduation_completed) ?? false,
      deposits_settled: numOrNull(inst.deposits_settled),
      deposits_required: numOrNull(inst.deposits_required),
      identity_ok: boolOrNull(inst.identity_ok) ?? false,
      graduation_hold_hours: numOrNull(inst.graduation_hold_hours),
      graduation_per_tx_cents: numOrNull(inst.graduation_per_tx_cents),
      graduation_first_max_cents: numOrNull(inst.graduation_first_max_cents),
    };
  }
  if (isPlainObject(d.progress)) {
    const prog = d.progress;
    const nl = isPlainObject(prog.next_level)
      ? {
          level: numOrNull(prog.next_level.level),
          cap_cents: numOrNull(prog.next_level.cap_cents),
          window_hours: numOrNull(prog.next_level.window_hours),
          min_age_days: numOrNull(prog.next_level.min_age_days),
          min_volume_cents: numOrNull(prog.next_level.min_volume_cents),
          current_age_days: numOrNull(prog.next_level.current_age_days),
          current_volume_cents: numOrNull(prog.next_level.current_volume_cents),
          missing_age_days: numOrNull(prog.next_level.missing_age_days),
          missing_volume_cents: numOrNull(prog.next_level.missing_volume_cents),
        }
      : null;
    out.progress = {
      account_age_days: numOrNull(prog.account_age_days),
      matured_volume_cents: numOrNull(prog.matured_volume_cents),
      next_level: nl,
    };
  }
  if (isPlainObject(d.merchant_tools)) {
    out.merchant_tools = {
      verified: boolOrNull(d.merchant_tools.verified) ?? false,
    };
  }
  if (isPlainObject(d.kyc)) {
    const kyc = d.kyc;
    out.kyc = {
      available: boolOrNull(kyc.available) ?? false,
      mode: strOrNull(kyc.mode),
      booking_url: strOrNull(kyc.booking_url),
      target_level: numOrNull(kyc.target_level),
      eligible: boolOrNull(kyc.eligible) ?? false,
      status: strOrNull(kyc.status),
      ineligible_reason: strOrNull(kyc.ineligible_reason),
    };
  }

  return out;
}
