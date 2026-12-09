/**
 * The seller-identity policy: may this agent pay this merchant at all?
 *
 * A badge check answers "is this identity real". This module answers the question a payment policy actually asks:
 * "is the account I am about to pay the account of the agent I checked". A merchant can pass every identity check
 * and still ask to be paid somewhere else; that is the case this refuses.
 *
 * It is a policy layer, not a protocol feature. The x402 identity extensions are still proposals, so nothing here
 * depends on them: the caller supplies what it learned, and this decides.
 */
import type { BadgeVerdict } from "./badge";
import type { SignRefusal } from "./authorization";
import type { PaymentRequirements } from "./x402";

export type SellerPolicyInput = {
  /** When false the policy says nothing (the deployment does not require registered sellers). */
  required: boolean;
  /** The badge verdict for the seller's card, or null when none was checked. */
  badge: BadgeVerdict | null;
  /** The exact account the requirement pays. */
  payTo: string;
  /** When set, the card must name this Envelope agent key. */
  expectedAgentKey?: string | null;
};

export type SellerVerdict = { ok: boolean; problems: SignRefusal[]; checked: boolean };

/**
 * Only a `valid` badge with a registered payment wallet equal to `payTo` passes. Every other state — including
 * `unavailable`, which means nothing was proven — is a refusal when the policy is required.
 */
export function sellerPolicy(input: SellerPolicyInput): SellerVerdict {
  if (!input.required) return { ok: true, problems: [], checked: false };
  const problems: SignRefusal[] = [];
  const badge = input.badge;
  if (!badge) problems.push({ code: "SELLER_NOT_CHECKED", detail: "a registered seller is required, and no badge check was made" });
  else if (badge.status !== "valid") problems.push({ code: "SELLER_NOT_VERIFIED", detail: `the seller's badge is ${badge.status}; only a valid badge is accepted` });
  else {
    if (!badge.agentWallet) problems.push({ code: "SELLER_WALLET_UNKNOWN", detail: "the seller's registration names no payment wallet, so the payee cannot be matched to it" });
    else if (badge.agentWallet !== input.payTo) problems.push({ code: "SELLER_WALLET_MISMATCH", detail: `the requirement pays ${input.payTo}, but the registered wallet is ${badge.agentWallet}` });
    if (input.expectedAgentKey && badge.agentKey !== input.expectedAgentKey) problems.push({ code: "SELLER_AGENT_MISMATCH", detail: "the card names a different Envelope agent key" });
  }
  return { ok: problems.length === 0, problems, checked: true };
}

/**
 * The seller identity a requirement advertises, if any.
 *
 * This reads a proposed `extra` extension. It is deliberately tolerant and returns null rather than guessing, and
 * nothing in the payment path depends on it being present.
 */
export function sellerRequestFrom(requirement: PaymentRequirements): { tokenId: string; registry: string | null } | null {
  const extra = requirement.extra as { agentId?: unknown; agentRegistry?: unknown } | undefined;
  if (!extra || typeof extra.agentId !== "string" || !/^[0-9]{1,20}$/.test(extra.agentId)) return null;
  return { tokenId: extra.agentId, registry: typeof extra.agentRegistry === "string" && extra.agentRegistry ? extra.agentRegistry : null };
}
