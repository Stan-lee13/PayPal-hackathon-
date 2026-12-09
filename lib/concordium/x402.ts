/**
 * x402 payment requirements: what a merchant asks for, and how it is compared with what the agent signed.
 *
 * An HTTP 402 response is input from a stranger. It is never an instruction. The comparison here is exact on
 * every field that decides where money goes — network, asset, recipient, atomic amount, resource — so a merchant
 * that changes any of them between the challenge and the settlement cannot obtain a valid authorization.
 *
 * Amounts stay decimal strings of atomic units. Nothing is converted through a float.
 */
import { canonical, sha256 } from "../envelope/core";

export const X402_VERSION = 1 as const;

export type PaymentRequirements = {
  scheme: "exact";
  /** Chain id as configured (e.g. `ccd:testnet`). Compared as an opaque string. */
  network: string;
  /** Asset id: `ccd`, or a PLT token id. */
  asset: string;
  /** The exact account that must receive the payment. */
  payTo: string;
  /** Atomic units, decimal string. */
  maxAmountRequired: string;
  /** The resource this buys. Bound into the signed intent. */
  resource: string;
  description?: string;
  mimeType?: string;
  maxTimeoutSeconds?: number;
  extra?: Record<string, unknown>;
};

export type PaymentRequiredBody = { x402Version: number; accepts: PaymentRequirements[]; error?: string };

export type RequirementsProblem = { field: string; detail: string };

const ATOMIC = /^[0-9]{1,30}$/;

/** Validate one requirement. Unknown or malformed fields are refused; nothing is coerced. */
export function parseRequirement(raw: unknown): { requirement: PaymentRequirements | null; problems: RequirementsProblem[] } {
  const problems: RequirementsProblem[] = [];
  const r = raw as Partial<PaymentRequirements> | null;
  if (!r || typeof r !== "object") return { requirement: null, problems: [{ field: "accepts", detail: "a payment requirement must be an object" }] };
  if (r.scheme !== "exact") problems.push({ field: "scheme", detail: "only the exact scheme is supported" });
  for (const k of ["network", "asset", "payTo", "resource"] as const) {
    if (typeof r[k] !== "string" || !(r[k] as string).trim()) problems.push({ field: k, detail: `${k} must be a non-empty string` });
  }
  if (typeof r.maxAmountRequired !== "string" || !ATOMIC.test(r.maxAmountRequired)) {
    problems.push({ field: "maxAmountRequired", detail: "maxAmountRequired must be a decimal string of atomic units" });
  }
  if (r.maxTimeoutSeconds !== undefined && (!Number.isSafeInteger(r.maxTimeoutSeconds) || r.maxTimeoutSeconds <= 0)) {
    problems.push({ field: "maxTimeoutSeconds", detail: "maxTimeoutSeconds must be a positive whole number" });
  }
  if (problems.length) return { requirement: null, problems };
  return {
    requirement: {
      scheme: "exact", network: r.network!, asset: r.asset!, payTo: r.payTo!, maxAmountRequired: r.maxAmountRequired!,
      resource: r.resource!, ...(r.description ? { description: String(r.description).slice(0, 400) } : {}),
      ...(r.mimeType ? { mimeType: String(r.mimeType).slice(0, 100) } : {}),
      ...(r.maxTimeoutSeconds ? { maxTimeoutSeconds: r.maxTimeoutSeconds } : {}),
      ...(r.extra && typeof r.extra === "object" ? { extra: r.extra } : {}),
    },
    problems: [],
  };
}

/** Parse a whole 402 body. The first acceptable requirement is returned, not silently chosen for its price. */
export function parsePaymentRequired(body: unknown): { requirements: PaymentRequirements[]; problems: RequirementsProblem[] } {
  const b = body as Partial<PaymentRequiredBody> | null;
  if (!b || typeof b !== "object") return { requirements: [], problems: [{ field: "body", detail: "expected a 402 body" }] };
  if (b.x402Version !== X402_VERSION) return { requirements: [], problems: [{ field: "x402Version", detail: `only version ${X402_VERSION} is supported` }] };
  if (!Array.isArray(b.accepts) || b.accepts.length === 0) return { requirements: [], problems: [{ field: "accepts", detail: "accepts must be a non-empty array" }] };
  const requirements: PaymentRequirements[] = [];
  const problems: RequirementsProblem[] = [];
  b.accepts.forEach((raw, i) => {
    const p = parseRequirement(raw);
    if (p.requirement) requirements.push(p.requirement);
    else problems.push(...p.problems.map((x) => ({ field: `accepts[${i}].${x.field}`, detail: x.detail })));
  });
  return { requirements, problems };
}

/** The commitment a signed intent makes to one requirement. Changing any bound field changes this hash. */
export function requirementsHash(requirement: PaymentRequirements): Promise<string> {
  return sha256(canonical(requirement));
}

export type RequirementMismatch = { code: string; detail: string };

/**
 * Compare what the agent signed with what the merchant asks for now. Any difference that could move money
 * elsewhere is a mismatch, and a mismatch is a refusal, never a warning.
 */
export function compareRequirement(
  intent: { network: string; asset: string; recipient: string; amountAtomic: string; resource: string; requirementsHash: string; payee: string },
  requirement: PaymentRequirements,
  expectedHash: string,
): RequirementMismatch[] {
  const out: RequirementMismatch[] = [];
  if (requirement.network !== intent.network) out.push({ code: "NETWORK_MISMATCH", detail: `merchant asks for ${requirement.network}; the intent is bound to ${intent.network}` });
  if (requirement.asset.toLowerCase() !== intent.asset.toLowerCase()) out.push({ code: "ASSET_MISMATCH", detail: `merchant asks for ${requirement.asset}; the intent is bound to ${intent.asset}` });
  if (requirement.payTo !== intent.recipient) out.push({ code: "RECIPIENT_MISMATCH", detail: "the merchant's payee is not the recipient the agent signed for" });
  if (requirement.maxAmountRequired !== intent.amountAtomic) out.push({ code: "AMOUNT_MISMATCH", detail: `merchant asks for ${requirement.maxAmountRequired} atomic units; the intent allows ${intent.amountAtomic}` });
  if (requirement.resource !== intent.resource) out.push({ code: "RESOURCE_MISMATCH", detail: "the merchant is selling a different resource than the one signed for" });
  if (expectedHash !== intent.requirementsHash) out.push({ code: "REQUIREMENTS_CHANGED", detail: "the requirement the merchant presents is not the one the intent committed to" });
  const canonicalPayee = `ccd:${requirement.payTo}`.toLowerCase();
  if (intent.payee.toLowerCase() !== canonicalPayee) out.push({ code: "PAYEE_NOT_BOUND", detail: `the intent must name the recipient as ${canonicalPayee}` });
  return out;
}

/** The body a resource server returns with 402. Nothing secret is in it. */
export function paymentRequiredBody(accepts: PaymentRequirements[], error?: string): PaymentRequiredBody {
  return { x402Version: X402_VERSION, ...(error ? { error } : {}), accepts };
}
