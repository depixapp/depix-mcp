import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ApiClient } from "../src/apiClient.js";
import { getAccount } from "../src/tools/account.js";
import { getDepositStatus, getWithdrawalStatus } from "../src/tools/payStatus.js";
import { getVaultStatus } from "../src/tools/vault.js";
import * as s from "../src/schemas.js";
import { makeFetch, errorEnvelope, type MockResponseSpec } from "./helpers/mockFetch.js";

const BASE = "https://api.depixapp.com";
const KEY = "sk_test_ABC";

function makeClient(specs: MockResponseSpec[]) {
  const { fetchImpl, requests } = makeFetch(specs);
  return {
    client: new ApiClient({ apiKey: KEY, apiBase: BASE, fetchImpl, sleep: async () => {} }),
    requests,
  };
}

describe("get_account (spec §4.4)", () => {
  it("returns the merchant with is_live normalized; no scopes field", async () => {
    const { client } = makeClient([
      {
        status: 200,
        json: {
          merchant_id: "mrc_1",
          name: "Loja Teste",
          username: "owner",
          merchant_slug: "loja-teste",
          is_live: false,
          created_at: "2026-01-01 00:00:00",
        },
      },
    ]);
    const out = await getAccount(client);
    expect(out).toMatchObject({ merchant_id: "mrc_1", is_live: false });
    expect(out).not.toHaveProperty("scopes");
    expect(z.object(s.getAccountOutput).safeParse(out).success).toBe(true);
  });

  it("translates a 404 into an actionable 'no merchant profile' error", async () => {
    const { client } = makeClient([{ status: 404, json: errorEnvelope("not_found", { request_id: "req_1" }) }]);
    await expect(getAccount(client)).rejects.toMatchObject({
      code: "merchant_required",
    });
  });
});

describe("get_deposit_status (spec §4.5)", () => {
  it("derives terminal, surfaces rejection_reasons, marks sandbox", async () => {
    const { client } = makeClient([
      {
        status: 200,
        json: {
          id: "sandbox_dep_1",
          type: "deposit",
          amount_cents: 5000,
          status: "depix_sent",
          created_at: "2026-07-01 12:00:00",
          updated_at: "2026-07-01 12:00:00",
          sandbox: true,
          rejection_reasons: [],
        },
      },
    ]);
    const out = await getDepositStatus(client, { deposit_id: "sandbox_dep_1" });
    expect(out).toMatchObject({
      type: "deposit",
      status: "depix_sent",
      terminal: true,
      sandbox: true,
      rejection_reasons: [],
    });
    expect(z.object(s.getDepositStatusOutput).safeParse(out).success).toBe(true);
  });

  it("surfaces provider rejection reasons on a non-success terminal state", async () => {
    const { client } = makeClient([
      {
        status: 200,
        json: {
          id: "dep_2",
          type: "deposit",
          amount_cents: 10000,
          status: "refunded",
          created_at: "2026-07-01 12:00:00",
          updated_at: "2026-07-01 12:05:00",
          rejection_reasons: ["PAYER_MISMATCH", "HIGH_VELOCITY"],
        },
      },
    ]);
    const out = await getDepositStatus(client, { deposit_id: "dep_2" });
    expect(out.terminal).toBe(true);
    expect(out.sandbox).toBe(false);
    expect(out.rejection_reasons).toEqual(["PAYER_MISMATCH", "HIGH_VELOCITY"]);
  });
});

describe("get_withdrawal_status (spec §4.5)", () => {
  it("treats sandbox 'confirmed' as terminal and omits liquid_txid when absent", async () => {
    const { client } = makeClient([
      {
        status: 200,
        json: {
          id: "sandbox_wd_1",
          type: "withdraw",
          amount_cents: 5000,
          status: "confirmed",
          created_at: "2026-07-01 12:00:00",
          updated_at: "2026-07-01 12:00:00",
          sandbox: true,
        },
      },
    ]);
    const out = await getWithdrawalStatus(client, { withdrawal_id: "sandbox_wd_1" });
    expect(out).toMatchObject({ status: "confirmed", terminal: true, sandbox: true });
    expect(out).not.toHaveProperty("liquid_txid");
    expect(z.object(s.getWithdrawalStatusOutput).safeParse(out).success).toBe(true);
  });

  it("includes liquid_txid when present on a live terminal row", async () => {
    const { client } = makeClient([
      {
        status: 200,
        json: {
          id: "wd_2",
          type: "withdraw",
          amount_cents: 5000,
          status: "sent",
          created_at: "2026-07-01 12:00:00",
          updated_at: "2026-07-01 12:05:00",
          liquid_txid: "ab".repeat(32),
        },
      },
    ]);
    const out = await getWithdrawalStatus(client, { withdrawal_id: "wd_2" });
    expect(out.terminal).toBe(true);
    expect(out.liquid_txid).toBe("ab".repeat(32));
  });
});

describe("get_vault_status (OpenAPI 0.54.0 additive fields)", () => {
  it("passes through policy_version, cap.pinned, instant, progress, merchant_tools and kyc when present", async () => {
    const { client } = makeClient([
      {
        status: 200,
        json: {
          vault_active: true,
          policy_version: "2026-07-30.1",
          vault_window_hours: 24,
          level: { current: 1, max: 4, eligible: 1, pinned: false, frozen_until: null },
          cap: {
            enforced: true,
            cents: 500000,
            used_cents: 100000,
            available_cents: 400000,
            window_days: 30,
            resets_at: "2026-08-30T00:00:00.000Z",
            pinned: true,
            first_deposit_pending: false,
          },
          instant: {
            enabled: true,
            max_per_tx_cents: 50000,
            cap_cents: 100000,
            used_cents: 0,
            window_days: 7,
            graduation_completed: false,
            deposits_settled: 1,
            deposits_required: 3,
            identity_ok: true,
            graduation_hold_hours: 24,
            graduation_per_tx_cents: 50000,
            graduation_first_max_cents: 20000,
          },
          progress: {
            account_age_days: 10,
            matured_volume_cents: 100000,
            next_level: {
              level: 2,
              cap_cents: 2000000,
              window_hours: 12,
              min_age_days: 30,
              min_volume_cents: 500000,
              current_age_days: 10,
              current_volume_cents: 100000,
              missing_age_days: 20,
              missing_volume_cents: 400000,
            },
          },
          merchant_tools: { verified: true },
          kyc: {
            available: true,
            mode: "video",
            booking_url: null,
            target_level: 3,
            eligible: true,
            status: "not_started",
            ineligible_reason: null,
          },
        },
      },
    ]);
    const out = await getVaultStatus(client);
    expect(out.policy_version).toBe("2026-07-30.1");
    expect((out.cap as Record<string, unknown>).pinned).toBe(true);
    expect((out.instant as Record<string, unknown>).deposits_required).toBe(3);
    expect((out.progress as Record<string, unknown>).account_age_days).toBe(10);
    expect((out.merchant_tools as Record<string, unknown>).verified).toBe(true);
    expect((out.kyc as Record<string, unknown>).mode).toBe("video");
    expect(z.object(s.getVaultStatusOutput).safeParse(out).success).toBe(true);
  });

  it("omits additive 0.54.0 fields when absent on older backend responses", async () => {
    const { client } = makeClient([
      {
        status: 200,
        json: {
          vault_active: false,
          vault_window_hours: 0,
          level: { current: 0, max: 4, eligible: 0, pinned: false, frozen_until: null },
          cap: {
            enforced: false,
            cents: 0,
            used_cents: 0,
            available_cents: 0,
            window_days: 30,
            resets_at: null,
            first_deposit_pending: false,
          },
        },
      },
    ]);
    const out = await getVaultStatus(client);
    expect(out).not.toHaveProperty("policy_version");
    expect(out).not.toHaveProperty("instant");
    expect(out).not.toHaveProperty("progress");
    expect(out).not.toHaveProperty("merchant_tools");
    expect(out).not.toHaveProperty("kyc");
    expect(out.cap).not.toHaveProperty("pinned");
    expect(z.object(s.getVaultStatusOutput).safeParse(out).success).toBe(true);
  });
});
