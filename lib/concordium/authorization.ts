/**
 * The gate in front of a signing key.
 *
 * A signer that accepts any payload it is handed is a wallet outside Envelope's policy: the agent could pay
 * anything, to anyone, and Envelope's limits would only apply to the payments it chose to route through it. This
 * module makes the opposite arrangement possible: a raw signer is wrapped, and it may sign only a payment that
 * this gateway has already verified and reserved, once, before it expires, and only for the exact fields it
 * recorded.
 *
 * Two rules are deliberate:
 *
 *   • the claim comes **before** the signature. If the signer is asked twice, the second ask is refused, not
 *     signed twice. A failure after the claim releases it explicitly (see `gate.release`), and a claim that
 *     cannot be released strands one payment rather than paying twice.
 *   • every field a person must check is compared with the recorded payment. A signer that showed one amount and
 *     signed another would be worse than no signer at all.
 *
 * Nothing here holds a key. The raw signer is supplied by the deployment and is not part of this repository.
 */
import type { ConcordiumPaymentState } from "../db/schema";
import type { PaymentSigner, SignerRequest, SignerResult } from "./signer";

export type SigningFacts = {
  paymentId: string;
  /** SHA-256 of the signed intent this payment was created from. */
  intentHash: string;
  status: ConcordiumPaymentState;
  expiresAt: string;
  account: string;
  /** Chain id, as the intent bound it. */
  network: string;
  asset: string;
  amountAtomic: string;
  recipient: string;
  resource: string;
};

export type SignRefusal = { code: string; detail: string };

const PAYABLE = new Set<ConcordiumPaymentState>(["RESERVED", "AWAITING_SIGNATURE"]);

export type AuthorizeInput = {
  facts: SigningFacts | null;
  summary: SignerRequest["summary"];
  /** True when this payment has already been claimed for signing. */
  claimed: boolean;
  now?: Date;
};

/**
 * All the reasons this payment must not be signed. Empty means it may be. Pure: no key, no database, no clock
 * beyond the one passed in.
 */
export function authorizeSigning(input: AuthorizeInput): SignRefusal[] {
  const { facts, summary } = input;
  const now = input.now ?? new Date();
  if (!facts) return [{ code: "PAYMENT_NOT_FOUND", detail: "no recorded payment matches this id" }];
  const out: SignRefusal[] = [];
  const add = (code: string, detail: string) => out.push({ code, detail });

  if (facts.paymentId !== summary.paymentId) add("PAYMENT_MISMATCH", `the signer was shown ${summary.paymentId}, the record is ${facts.paymentId}`);
  if (!PAYABLE.has(facts.status)) add("PAYMENT_NOT_PAYABLE", `this payment is ${facts.status}; only a reserved or awaiting-signature payment may be signed`);
  if (input.claimed) add("ALREADY_SIGNED", "this payment has already been claimed for signing; it is signed once");
  if (!/^[a-f0-9]{64}$/.test(facts.intentHash)) add("INTENT_NOT_RECORDED", "the payment has no recorded intent hash to sign against");
  const expires = Date.parse(facts.expiresAt);
  if (!Number.isFinite(expires) || expires <= now.getTime()) add("INTENT_EXPIRED", "the signed intent has expired");

  for (const key of ["network", "asset", "amountAtomic", "recipient", "resource"] as const) {
    if (facts[key] !== summary[key]) add("SUMMARY_MISMATCH", `${key}: the signer was shown "${summary[key]}", the record says "${facts[key]}"`);
  }
  return out;
}

export type SigningGate = {
  /** The recorded payment, as the gateway has it. Null when there is no such payment. */
  load(paymentId: string): Promise<SigningFacts | null>;
  /**
   * Claim the single use of this payment's authorization. Must be atomic: `already` means another arrival owns
   * it. `unavailable` means the claim could not be made, which is a refusal, never a maybe.
   */
  claim(facts: SigningFacts): Promise<"claimed" | "already" | "unavailable">;
  /** Give a claim back because the signature was not produced. Optional; without it a failure strands the claim. */
  release?(facts: SigningFacts): Promise<void>;
};

export type PolicyGatedSigner = PaymentSigner & {
  kind: "remote";
  /** Check without claiming or signing: what a UI or an operator asks before approving. */
  check(request: SignerRequest): Promise<SignRefusal[]>;
};

/**
 * Wrap a raw signing function so it can only sign an authorized, unexpired, single-use payment.
 *
 * The deployment supplies `raw` (a hardware wallet bridge, a remote policy signer, an HSM) and the gate that
 * reads and claims the payment. This module never obtains or stores a private key.
 */
export function policyGatedSigner(input: {
  id: string;
  raw: (request: SignerRequest) => Promise<{ signature: string; scheme: string; publicKey: string | null }>;
  gate: SigningGate;
  now?: () => Date;
}): PolicyGatedSigner {
  const now = () => (input.now ?? (() => new Date()))();

  async function inspect(request: SignerRequest): Promise<{ facts: SigningFacts | null; refusals: SignRefusal[] }> {
    const facts = await input.gate.load(request.summary.paymentId);
    const refusals = authorizeSigning({ facts, summary: request.summary, claimed: false, now: now() });
    return { facts, refusals };
  }

  return {
    id: input.id,
    kind: "remote",
    available: () => true,
    check: async (request) => (await inspect(request)).refusals,
    async sign(request): Promise<SignerResult> {
      if (!request.summary.paymentId) return { status: "refused", reason: "The signer request names no payment." };
      const { facts, refusals } = await inspect(request);
      // A payment that is already known to be unpayable is refused without taking a claim, so nothing has to be
      // given back. The claim exists for the race between two arrivals that both look payable.
      if (!facts || refusals.length) return { status: "refused", reason: refusals.map((r) => `${r.code}: ${r.detail}`).join("; ") };
      const claim = await input.gate.claim(facts);
      if (claim === "already") return { status: "refused", reason: "ALREADY_SIGNED: this payment has already been claimed for signing; it is signed once." };
      if (claim === "unavailable") return { status: "refused", reason: "CLAIM_UNAVAILABLE: the signing claim could not be made, so nothing was signed." };
      try {
        const signed = await input.raw(request);
        if (!signed?.signature) {
          await input.gate.release?.(facts);
          return { status: "refused", reason: "The signing service returned no signature." };
        }
        return { status: "signed", scheme: signed.scheme, signature: signed.signature, publicKey: signed.publicKey ?? null };
      } catch (e) {
        await input.gate.release?.(facts);
        return { status: "refused", reason: `The signing service failed: ${e instanceof Error ? e.message : "unknown error"}` };
      }
    },
  };
}
