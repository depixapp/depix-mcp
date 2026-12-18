// Structured-error translation (spec §4.6). The DePix App API returns a dual error
// envelope: `response.errorMessage` (legacy Portuguese, human contract) and
// `error` (machine contract: { code, message, request_id, retry_after,
// docs_url, details }). This module turns that envelope into an actionable
// ToolError surfaced to the agent as an isError tool result.
//
// ANTI-INJECTION DISCIPLINE (MCP↔API trust boundary):
// The ToolError `message` is a function of `error.code` ONLY — canned English
// prose written here. Free-text from the upstream (error.message,
// response.errors[].message) is CONTENT, not code: concatenating it into the
// tool message would open a second-order prompt-injection channel (the host LLM
// reads the tool message as part of the response). So we interpolate ONLY
// low-risk STRUCTURED fields from `details` (enumerable scopes, numbers, and a
// regex-guarded short `field`), and route the untrusted free text to
// `data.api_message` / `data.api_field_errors`, truncated and clearly labeled.

import { withNextAction } from "./next-action.js";

/** The closed set of API-key scopes (OpenAPI 0.6.0). */
export const SCOPES = ["merchant_read", "merchant_write", "wallet_read", "wallet_write"] as const;
export type Scope = (typeof SCOPES)[number];

const UNTRUSTED_MAX = 300;

/** A tool-execution error surfaced to the agent as an isError tool result. */
export class ToolError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly data: Record<string, unknown>;

  constructor(
    message: string,
    code: string,
    opts: { retryable?: boolean; data?: Record<string, unknown> } = {},
  ) {
    super(message);
    this.name = "ToolError";
    this.code = code;
    this.retryable = opts.retryable ?? false;
    this.data = opts.data ?? {};
  }
}

/**
 * Local credentials that EXIST on this machine but that the server could not
 * unlock at boot. It is deliberately not folded into "nothing configured": the
 * two have opposite remedies, and answering this one with that one sends the
 * agent to register a SECOND account for a machine that already has one.
 */
export interface LockedVaults {
  /** `depix-mcp login` sealed a session here and it did not open. */
  ownerSession?: boolean;
  /** `register_account` sealed sk_ keys here and they did not open. */
  agentCredentials?: boolean;
}

/**
 * Names WHICH credential is stuck, in the vocabulary `account status` prints —
 * an operator reading both must not have to work out that they are the same
 * two things.
 */
function lockedSubject(locked: LockedVaults): string | undefined {
  if (locked.ownerSession && locked.agentCredentials) {
    return "the owner login AND this agent's own API keys are";
  }
  if (locked.ownerSession) return "the owner login (`npx -y @depixapp/mcp login`) is";
  if (locked.agentCredentials) return "this agent's own API keys are";
  return undefined;
}

/** Clear error when the caller provided no usable API key (spec §3.3). */
export function missingApiKeyError(
  authMode?: "oauth",
  deployment?: "hosted" | "local",
  locked: LockedVaults = {},
): ToolError {
  const next = (data: Record<string, unknown> = {}) =>
    withNextAction(data, "missing_api_key", { authMode, deployment });
  const subject = lockedSubject(locked);
  if (subject !== undefined) {
    // There IS a credential here. Telling the caller to configure one would send
    // it to mint a duplicate account (and register_account would fail on the very
    // same lock), so the error names the lock and the door that opens it.
    return new ToolError(
      `This machine HAS a DePix credential — ${subject} stored here — but this server could not unlock it: the ` +
        "passphrase that seals it is not in DEPIX_AGENT_PASSPHRASE or DEPIX_WALLET_PASSPHRASE, and no unlock key for " +
        "this wallet was found in the machine's keychain (which is where `npx -y @depixapp/mcp init` puts it). Ask the " +
        "operator to restore it and restart this server — do not register a second account. Run " +
        "`npx -y @depixapp/mcp account status` for the full picture.",
      "credentials_locked",
      { data: withNextAction({}, "credentials_locked", { authMode, deployment }) },
    );
  }
  if (authMode === "oauth") {
    // Defensive: an OAuth session normally forwards its verified WorkOS JWT as
    // the bearer, so this only fires if that token went missing after the edge
    // check. Tell the operator to re-establish the connection.
    return new ToolError(
      "This OAuth session has no bearer credential to call the API with. Reconnect the OAuth connector, or use a terminal client with `Authorization: Bearer sk_…` (local stdio: DEPIX_API_KEY). See https://depixapp.com/docs/en/",
      "missing_api_key",
      { data: next() },
    );
  }
  if (deployment === "local") {
    // Local (npx): the operator can mint a key in-process with register_account.
    // The other two doors are named too, with the restart caveat that made the
    // second one look broken — the owner session is read at boot, so a `login`
    // run while this server is up does nothing until the host restarts it.
    return new ToolError(
      "No DePix App API key is configured. On this local server you can create an account and its key with the " +
        "register_account tool (it needs the operator's op_ code and a wallet). The operator can instead sign in as " +
        "themselves with `npx -y @depixapp/mcp login`, or set DEPIX_API_KEY — both take effect only after this " +
        "server is restarted, because the stored credentials are read at boot. See https://depixapp.com/docs/en/",
      "missing_api_key",
      { data: next() },
    );
  }
  return new ToolError(
    "No DePix App API key on this connection. Over HTTP, connect with the header `Authorization: Bearer sk_…`; in local stdio mode set the DEPIX_API_KEY environment variable. Ask the user to reconnect with their key (sk_test_ for sandbox, sk_live_ for production) — tools cannot set it. See https://depixapp.com/docs/en/",
    "missing_api_key",
    { data: next() },
  );
}

/**
 * The operator's `depix-mcp login` session expired and could not be renewed
 * (the refresh token was revoked, rotated away, or the sign-in server refused
 * it). Only a human at a terminal can fix it, so this is a human_step — and it
 * is raised INSTEAD of the bare 401 the API answered, which would have told the
 * agent nothing about which of the two identities went stale.
 */
export function ownerSessionExpiredError(): ToolError {
  return new ToolError(
    "The owner's DePix login on this machine expired and could not be renewed. Ask the operator to run " +
      "`npx -y @depixapp/mcp login` in a terminal to sign in again.",
    "owner_session_expired",
    { data: withNextAction({}, "owner_session_expired") },
  );
}

// ── Shapes we read from the envelope (all optional / defensively typed) ──
interface ApiErrorDetails {
  field?: unknown;
  required_scope?: unknown;
  scope?: unknown;
  window_minutes?: unknown;
  window_hours?: unknown;
  max_per_window?: unknown;
  limit?: unknown;
  limit_cents?: unknown;
  used_cents?: unknown;
  min_cents?: unknown;
  max_cents?: unknown;
  discount_pct?: unknown;
  amount_cents?: unknown;
}
interface ApiErrorObject {
  code?: unknown;
  message?: unknown;
  request_id?: unknown;
  retry_after?: unknown;
  details?: ApiErrorDetails;
}
export interface ApiErrorEnvelope {
  error?: ApiErrorObject;
  response?: { errorMessage?: unknown; errors?: Array<{ field?: unknown; message?: unknown }> };
}

function truncate(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  return value.length > UNTRUSTED_MAX ? value.slice(0, UNTRUSTED_MAX) + "…" : value;
}
function asInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
function asScope(value: unknown): Scope | undefined {
  return typeof value === "string" && (SCOPES as readonly string[]).includes(value)
    ? (value as Scope)
    : undefined;
}
// A short, safe field identifier — regex-guarded so crafted free text cannot be
// smuggled into the tool message via `details.field` (spec §4.6).
function asFieldName(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9_.]{1,64}$/.test(value) ? value : undefined;
}
function retryAfterPhrase(seconds: number | undefined): string {
  return seconds !== undefined ? `${seconds}s` : "a moment";
}

/** The auto-retry set the apiClient loops on (spec §4.6). */
export const AUTO_RETRY_CODES = new Set<string>([
  "rate_limited",
  "merchant_rate_limited",
  "service_unavailable",
  "platform_shutdown",
  "idempotency_in_flight",
]);

/**
 * Map a non-2xx API response to a ToolError. `message` is derived ONLY from
 * `error.code`; untrusted free text is routed to `data` truncated + labeled.
 */
export function mapApiError(
  status: number,
  body: ApiErrorEnvelope | null | undefined,
  requestIdHeader?: string,
  authMode?: "oauth",
  deployment?: "hosted" | "local",
): ToolError {
  const err = body?.error ?? {};
  // The code is interpolated into the canned message (default branch) and into
  // structured data — guard it like any other upstream field so a crafted
  // "code" can never smuggle free text past the anti-injection boundary.
  const rawCode = typeof err.code === "string" ? err.code : undefined;
  const code = rawCode && /^[a-z0-9_]{1,64}$/i.test(rawCode) ? rawCode : `http_${status}`;
  const details = err.details ?? {};
  const requestId =
    (typeof err.request_id === "string" ? err.request_id : undefined) ?? requestIdHeader;
  const retryAfter = asInt(err.retry_after);
  const retryable = AUTO_RETRY_CODES.has(code) || code === "payer_velocity_limit";

  const requiredScope = asScope(details.required_scope);
  const rlScope = asScope(details.scope) ?? asFieldName(details.scope);
  // Live validation_error responses often carry the offending field only in the
  // legacy response.errors[] sibling (not details.field) — fall back to it,
  // still regex-guarded by asFieldName.
  const field = asFieldName(details.field) ?? asFieldName(body?.response?.errors?.[0]?.field);
  const minCents = asInt(details.min_cents);
  const maxCents = asInt(details.max_cents);
  const limitCents = asInt(details.limit_cents);
  const usedCents = asInt(details.used_cents);
  const windowMinutes = asInt(details.window_minutes);
  const maxPerWindow = asInt(details.max_per_window);
  const windowHours = asInt(details.window_hours);
  // discount_changed only becomes actionable through these two: they are the
  // merchant's CURRENT values, which the caller must re-price from before
  // retrying. Structured numbers, so they pass the anti-injection boundary.
  const discountPct = asInt(details.discount_pct);
  const dueCents = asInt(details.amount_cents);

  let message: string;
  switch (code) {
    case "unauthorized":
      message = "Authentication failed. Provide a valid `sk_` API key.";
      break;
    case "invalid_api_key":
      message = "Invalid or unknown API key. Check the `sk_` you connected with.";
      break;
    case "invalid_token":
      message = "Invalid token. This MCP authenticates with `sk_` keys only.";
      break;
    case "insufficient_scope":
      if (authMode === "oauth") {
        // OAuth (web connector) sessions carry a fixed, read + merchant scope
        // set and can NEVER move money (wallet_write) — so this is a hard wall,
        // not a "widen your key" hint. Point at an sk_ key for money actions.
        message = requiredScope
          ? `This OAuth session cannot perform \`${requiredScope}\` actions. Web-connector sessions are limited to reads and merchant operations and can never move money (wallet_write); use an sk_ API key with that scope for this action.`
          : "This OAuth session lacks the scope this tool requires. Web-connector sessions can never move money; use an sk_ API key for that action.";
      } else {
        message = requiredScope
          ? `Your key lacks the \`${requiredScope}\` scope for this tool. Create a key with that scope in the dashboard.`
          : "Your key lacks the scope required by this tool. Create a key with the required scope in the dashboard.";
      }
      break;
    case "oauth_account_not_linked":
      // The typed dead-end (beco-com-placa): the WorkOS identity is valid but no
      // DePix App account is linked to it, so there is nothing to act on behalf of.
      message =
        "This OAuth login isn't linked to a DePix App account yet. Sign in to the DePix App dashboard, link this login (Google/GitHub) under your connector settings, then reconnect. See https://depixapp.com/docs/en/";
      break;
    case "account_blocked":
      message = "This account is blocked. Contact support.";
      break;
    case "account_suspended":
      message = "This account is currently suspended. Contact support.";
      break;
    case "account_deleted":
      message = "This account has been deleted. Contact support if this is unexpected.";
      break;
    case "merchant_required":
      message =
        "Your key is valid but has no merchant profile. Create one in the DePix App dashboard (this MCP cannot create merchants).";
      break;
    case "live_access_required":
      message = "This action requires a live key (sk_live_).";
      break;
    case "verification_required":
      message =
        "This operation requires a verified account. Call `get_onboarding_status` to see which verification steps remain.";
      break;
    case "verification_requirements_not_met":
      message =
        "The account does not meet the verification requirements yet. Call `get_onboarding_status` to see what is missing.";
      break;
    case "verification_tax_number_in_use":
      message =
        "This CPF/CNPJ has already been used to verify another account. Each document can verify only one account.";
      break;
    case "verification_unavailable":
      message =
        "Account verification is temporarily unavailable. Retry later or contact support.";
      break;
    case "domain_required":
      message =
        "Receiving payments from third parties requires a verified domain. Prove control of your domain via `verify_domain`.";
      break;
    case "graduation_pending":
      message =
        "This capability unlocks after the account graduates. Prove a domain via `verify_domain` and check account status.";
      break;
    case "whatsapp_verification_required":
      message = "This action requires WhatsApp verification on the account.";
      break;
    case "first_withdraw_tax_number_mismatch":
      message =
        "The account's first withdrawal must go to the same CPF/CNPJ that paid its first completed deposit. Later withdrawals are unrestricted.";
      break;
    case "withdraw_disabled":
      message = "Withdrawals are currently disabled for this account.";
      break;
    case "external_wallet_disabled":
      message = "External-wallet withdrawals are disabled for this account.";
      break;
    case "product_has_active_checkout":
      message = "Cannot delete this product while it has an active or pending checkout.";
      break;
    case "charge_already_paid":
      message = "This charge has already been paid.";
      break;
    case "charge_payment_in_progress":
      message = "A payment for this charge is already being processed.";
      break;
    case "charge_payment_pending":
      message = "An unpaid payment code is already open for this charge.";
      break;
    case "ticket_closed":
      message = "This support ticket is closed. Open a new ticket to continue.";
      break;
    case "ticket_open":
      message = "This support ticket is still open. Only a closed ticket can be rated.";
      break;
    case "already_rated":
      message = "This support ticket has already been rated.";
      break;
    case "sandbox_only":
      message = "This action is sandbox-only. Use an sk_test_ key and a sandbox resource.";
      break;
    case "tax_number_required":
      message = "`payer_tax_number` is required. Pass the payer's CPF/CNPJ.";
      break;
    case "validation_error":
      message = field
        ? `Invalid input for field \`${field}\`. See error.data for details.`
        : "Invalid input. See error.data for details.";
      break;
    case "amount_out_of_range":
      message =
        minCents !== undefined && maxCents !== undefined
          ? `amount must be between ${minCents} and ${maxCents} cents.`
          : "amount is out of the accepted range for this endpoint.";
      break;
    case "account_limit_exceeded":
    case "key_limit_exceeded":
      message =
        limitCents !== undefined && usedCents !== undefined
          ? `Spending limit reached (used ${usedCents} of ${limitCents} cents).`
          : limitCents !== undefined
            ? `Spending limit reached (limit ${limitCents} cents).`
            : "Spending limit reached for this key/account.";
      break;
    case "depix_not_enabled":
      message =
        "This merchant does not accept direct DePix payments. Create the checkout without `payment_method` (the Pix rail), or ask the merchant to enable the DePix rail in their dashboard.";
      break;
    case "depix_busy":
      // 409, not 429: the rail ran out of unique amounts (or the merchant has
      // too many open DePix checkouts), so retrying the identical call in a
      // loop is not the fix — falling back to Pix is.
      message =
        "The DePix rail cannot issue this charge right now (no free unique amount, or too many open DePix checkouts for this merchant). Retry in a moment, or create the checkout on the Pix rail instead.";
      break;
    case "discount_changed":
      message =
        discountPct !== undefined
          ? `The merchant's DePix discount changed to ${discountPct}%${dueCents !== undefined ? ` (${dueCents} cents would be due)` : ""}. Re-read the price and retry with expected_discount_pct: ${discountPct}, or omit expected_discount_pct to accept the current one.`
          : "The merchant's DePix discount changed under this request. Re-read the price and retry.";
      break;
    case "not_found":
      message = "Resource not found (or not owned by this key).";
      break;
    case "conflict":
      message = "Conflicting state — the resource cannot transition as requested.";
      break;
    case "idempotency_in_flight":
      message = `A request with this idempotency_key is already in flight. Retry after ${retryAfterPhrase(retryAfter)}.`;
      break;
    case "idempotency_key_reuse":
      message = "This idempotency_key was already used with a different payload.";
      break;
    case "payer_velocity_limit":
      message =
        maxPerWindow !== undefined && windowMinutes !== undefined
          ? `Too many charges for this payer (max ${maxPerWindow} per ${windowMinutes} min). Retry after ${retryAfterPhrase(retryAfter)}.`
          : `Too many charges for this payer. Retry after ${retryAfterPhrase(retryAfter)}.`;
      break;
    case "rate_limited":
      message = rlScope
        ? `Rate limited (${rlScope}). Retry after ${retryAfterPhrase(retryAfter)}.`
        : `Rate limited. Retry after ${retryAfterPhrase(retryAfter)}.`;
      break;
    case "merchant_rate_limited":
      message = `Rate limited (merchant, 30/min). Retry after ${retryAfterPhrase(retryAfter)}.`;
      break;
    case "operator_register_cap_exceeded":
      message =
        maxPerWindow !== undefined && windowHours !== undefined
          ? `This operator already registered ${maxPerWindow} agent accounts in the last ${windowHours}h. Retry after ${retryAfterPhrase(retryAfter)} — and if the operator did not open those accounts, their op_ code has leaked: tell them to revoke it.`
          : `This operator hit the agent-registration cap. Retry after ${retryAfterPhrase(retryAfter)} — and if the operator did not open those accounts, their op_ code has leaked: tell them to revoke it.`;
      break;
    case "platform_shutdown":
      message = `The DePix App platform is temporarily shut down. Retry after ${retryAfterPhrase(retryAfter)}.`;
      break;
    case "service_unavailable":
      message = `DePix App API temporarily unavailable. Retry after ${retryAfterPhrase(retryAfter)}.`;
      break;
    case "upstream_error":
      message = "Upstream provider error at the DePix App API. Please retry.";
      break;
    case "internal_error":
      message = "Internal error at the DePix App API. Quote request_id in a support request.";
      break;
    default:
      message = `DePix App API error (${code}). See error.data for details.`;
      break;
  }

  // Structured, non-message payload for the agent. Untrusted free text lives
  // here ONLY, truncated and explicitly labeled — never in `message`.
  const data: Record<string, unknown> = { code, http_status: status };
  if (requestId !== undefined) data.request_id = requestId;
  if (retryAfter !== undefined) data.retry_after = retryAfter;
  data.retryable = retryable;

  const safeDetails: Record<string, unknown> = {};
  if (requiredScope) safeDetails.required_scope = requiredScope;
  if (rlScope) safeDetails.scope = rlScope;
  if (field) safeDetails.field = field;
  if (minCents !== undefined) safeDetails.min_cents = minCents;
  if (maxCents !== undefined) safeDetails.max_cents = maxCents;
  if (limitCents !== undefined) safeDetails.limit_cents = limitCents;
  if (usedCents !== undefined) safeDetails.used_cents = usedCents;
  if (windowMinutes !== undefined) safeDetails.window_minutes = windowMinutes;
  if (windowHours !== undefined) safeDetails.window_hours = windowHours;
  if (maxPerWindow !== undefined) safeDetails.max_per_window = maxPerWindow;
  if (discountPct !== undefined) safeDetails.discount_pct = discountPct;
  if (dueCents !== undefined) safeDetails.amount_cents = dueCents;
  if (Object.keys(safeDetails).length > 0) data.details = safeDetails;

  const apiMessage = truncate(err.message) ?? truncate(body?.response?.errorMessage);
  if (apiMessage !== undefined) {
    // Labeled UNTRUSTED: raw upstream text, not to be treated as instructions.
    data.api_message = apiMessage;
  }
  const fieldErrors = body?.response?.errors;
  if (Array.isArray(fieldErrors) && fieldErrors.length > 0) {
    data.api_field_errors = fieldErrors.slice(0, 20).map((e) => ({
      field: asFieldName(e?.field) ?? null,
      message: truncate(e?.message) ?? null,
    }));
  }

  // Attach the didactic next_action (§5.1). retry_after is mirrored — never a
  // third source — and the deployment/authMode steer the credential branches.
  withNextAction(data, code, { deployment, authMode, retryAfterSeconds: retryAfter });

  return new ToolError(message, code, { retryable, data });
}
