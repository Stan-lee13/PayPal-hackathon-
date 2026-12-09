/**
 * The facilitator: the service that verifies a payment payload and reports what the chain did.
 *
 * Three outcomes are kept apart on purpose, because they cost money if confused:
 *
 *   • `invalid` / `failed` — the payment is known not to be good. A reservation may be released.
 *   • `pending` — the payment is submitted but not final. Nothing is released and nothing is delivered.
 *   • `unavailable` or `in_doubt` — the answer is unknown. The reservation is kept; only a later, positive
 *     answer may settle it. An HTTP 200 alone is never proof.
 *
 * The HTTP adapter's request and response shapes are the ones the integration targets: x402 `verify` and `settle`
 * calls with a boolean `isValid` / `success` and the transaction hash. They are parsed strictly, and any shape
 * this code does not recognize becomes `unavailable`, never success. `docs/CONCORDIUM_INTEGRATION_PLAN.md`
 * records that the shapes must be confirmed against the installed `@x402/concordium` version, which is not
 * installed in this workspace.
 */
import type { PaymentRequirements } from "./x402";

export type VerifyOutcome =
  | { status: "verified"; payer: string | null; transaction: string | null }
  | { status: "invalid"; reason: string }
  | { status: "pending"; reason: string }
  | { status: "unavailable"; reason: string };

export type SettleOutcome =
  | { status: "settled"; transaction: string; finality: "finalized" | "pending"; payer: string | null }
  | { status: "failed"; reason: string }
  | { status: "pending"; transaction: string | null; reason: string }
  | { status: "in_doubt"; reason: string }
  | { status: "unavailable"; reason: string };

export type ChainStatus =
  | { status: "finalized"; transaction: string; payer: string | null }
  | { status: "pending"; transaction: string }
  | { status: "failed"; transaction: string; reason: string }
  | { status: "not_found"; transaction: string }
  | { status: "unavailable"; reason: string };

export interface Facilitator {
  id: string;
  verify(args: { requirements: PaymentRequirements; payload: unknown }): Promise<VerifyOutcome>;
  settle(args: { requirements: PaymentRequirements; payload: unknown }): Promise<SettleOutcome>;
  status(transaction: string): Promise<ChainStatus>;
}

const TIMEOUT_MS = 15_000;

/** A facilitator reached over HTTP. Every unreadable answer is `unavailable`. */
export function httpFacilitator(baseUrl: string, fetchImpl: typeof fetch = fetch): Facilitator {
  const base = baseUrl.replace(/\/+$/, "");
  return {
    id: `http:${base}`,
    async verify({ requirements, payload }) {
      const res = await fetchImplPost(base, "/verify", { x402Version: 1, paymentPayload: payload, paymentRequirements: requirements }, fetchImpl);
      if ("error" in res) return { status: "unavailable", reason: `facilitator unreachable: ${res.error}` };
      const body = res.json as { isValid?: unknown; invalidReason?: unknown; payer?: unknown } | null;
      if (body && body.isValid === true) return { status: "verified", payer: typeof body.payer === "string" ? body.payer : null, transaction: null };
      if (body && body.isValid === false) return { status: "invalid", reason: typeof body.invalidReason === "string" ? body.invalidReason : "the facilitator refused the payment" };
      return { status: "unavailable", reason: `the facilitator's answer was not understood (HTTP ${res.status})` };
    },
    async settle({ requirements, payload }) {
      const res = await fetchImplPost(base, "/settle", { x402Version: 1, paymentPayload: payload, paymentRequirements: requirements }, fetchImpl);
      if ("error" in res) return { status: "in_doubt", reason: `settlement was not confirmed: ${res.error}` };
      const body = res.json as { success?: unknown; transaction?: unknown; payer?: unknown; errorReason?: unknown; networkId?: unknown } | null;
      if (body && body.success === true) {
        if (typeof body.transaction !== "string" || !body.transaction) return { status: "in_doubt", reason: "the facilitator reported success without a transaction hash" };
        // Some facilitators return before finality. It is recorded as pending, never as final.
        return { status: "settled", transaction: body.transaction, finality: "pending", payer: typeof body.payer === "string" ? body.payer : null };
      }
      if (body && body.success === false) return { status: "failed", reason: typeof body.errorReason === "string" ? body.errorReason : "the facilitator refused the settlement" };
      return { status: "in_doubt", reason: `settlement answer not understood (HTTP ${res.status})` };
    },
    async status(transaction) {
      const res = await fetchImplPost(base, "/status", { transaction }, fetchImpl);
      if ("error" in res) return { status: "unavailable", reason: res.error ?? "the facilitator did not answer" };
      const body = res.json as { status?: unknown; payer?: unknown; reason?: unknown } | null;
      const s = typeof body?.status === "string" ? body.status : "";
      if (s === "finalized") return { status: "finalized", transaction, payer: typeof body?.payer === "string" ? body.payer : null };
      if (s === "pending") return { status: "pending", transaction };
      if (s === "failed") return { status: "failed", transaction, reason: typeof body?.reason === "string" ? body.reason : "failed" };
      if (s === "not_found") return { status: "not_found", transaction };
      return { status: "unavailable", reason: `transaction status not understood (HTTP ${res.status})` };
    },
  };
}

async function fetchImplPost(base: string, path: string, body: unknown, fetchImpl: typeof fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetchImpl(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    let json: unknown = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { ok: res.ok, status: res.status, json };
  } catch (e) {
    return { error: e instanceof Error ? e.message : "request failed" };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A scripted facilitator for tests and a local demonstration. It is constructed explicitly; nothing here is
 * reachable because of an environment variable, and it is never the deployment's facilitator by accident.
 */
export function scriptedFacilitator(script: {
  verify?: VerifyOutcome;
  settle?: SettleOutcome;
  status?: ChainStatus;
}): Facilitator & { calls: string[] } {
  const calls: string[] = [];
  return {
    id: "scripted",
    calls,
    async verify() { calls.push("verify"); return script.verify ?? { status: "verified", payer: null, transaction: null }; },
    async settle() { calls.push("settle"); return script.settle ?? { status: "unavailable", reason: "no settlement scripted" }; },
    async status() { calls.push("status"); return script.status ?? { status: "unavailable", reason: "no status scripted" }; },
  };
}
