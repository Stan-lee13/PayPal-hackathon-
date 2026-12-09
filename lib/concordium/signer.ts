/**
 * The signer boundary.
 *
 * An Envelope key proves authority. A Concordium account controls funds. They are different keys, and this
 * module exists so the second one is never quietly treated as the first.
 *
 * There are four signers here:
 *
 *   • `wallet-handoff` — builds a signable proposal and stops. The owner's own wallet signs. This is the only
 *     signer that is offered by default, and it holds no secret.
 *   • `mock` — signs deterministically in memory for tests and local development. It refuses in production.
 *   • `remote` — a signing service run by the deployment, reached only through the policy gate in
 *     `authorization.ts`. It holds no key in this repository.
 *   • none — no signer. Every payment attempt is refused.
 *
 * There is deliberately no server-side private-key signer in this codebase. A process that can sign any transfer
 * it is handed is a wallet outside Envelope's policy, which would make Envelope's limits advisory. A `remote`
 * signer is only reachable behind the gate, so it may sign only a payment this gateway has already verified and
 * claimed once.
 */
import type { ConcordiumConfig } from "./config";
import type { SigningGate } from "./authorization";
import { remoteSigner } from "./remote-signer";

export type SignerRequest = {
  /** The signed-intent domain. A signer must never sign bytes from another domain. */
  domain: string;
  /** The exact object to sign. It is shown to a human before a wallet signs. */
  payload: unknown;
  /** What the payment does, in the fields a person must check. */
  summary: { paymentId: string; network: string; asset: string; amountAtomic: string; recipient: string; resource: string };
};

export type SignerResult =
  | { status: "signed"; scheme: string; signature: string; publicKey: string | null }
  | { status: "proposal"; proposal: { domain: string; payload: unknown; summary: SignerRequest["summary"] }; note: string }
  | { status: "refused"; reason: string };

export type PaymentSigner = {
  id: string;
  kind: "wallet-handoff" | "mock" | "none" | "remote";
  available(): boolean;
  sign(request: SignerRequest): Promise<SignerResult>;
};

/** Default signer: prepares the exact bytes and hands them to the owner's wallet. It cannot sign. */
export const walletHandoffSigner: PaymentSigner = {
  id: "wallet-handoff",
  kind: "wallet-handoff",
  available: () => true,
  async sign(request) {
    return {
      status: "proposal",
      proposal: { domain: request.domain, payload: request.payload, summary: request.summary },
      note: "Nothing was signed. The owner's Concordium wallet must sign this proposal; until it does, no payment is submitted.",
    };
  },
};

/**
 * A test signer. It signs the exact bytes with an in-memory key and is never available in production, whatever
 * the environment says.
 */
export function mockSigner(sign: (domain: string, payload: unknown) => Promise<string>, publicKey: string | null = null): PaymentSigner {
  return {
    id: "mock",
    kind: "mock",
    available: () => process.env.NODE_ENV !== "production",
    async sign(request) {
      if (process.env.NODE_ENV === "production") return { status: "refused", reason: "The mock signer is not available in production." };
      return { status: "signed", scheme: "mock-ed25519", signature: await sign(request.domain, request.payload), publicKey };
    },
  };
}

export const noSigner: PaymentSigner = {
  id: "none",
  kind: "none",
  available: () => false,
  async sign() {
    return { status: "refused", reason: "No Concordium signer is configured, so no payment can be signed." };
  },
};

/** The signer this deployment may use. A misconfiguration fails closed. */
export function signerFor(config: ConcordiumConfig, gate?: SigningGate): PaymentSigner {
  if (config.signer === "mock") return { ...walletHandoffSigner, id: "mock-missing", kind: "none", available: () => false, sign: async () => ({ status: "refused", reason: "A mock signer was requested without one being provided." }) };
  if (config.signer === "wallet-handoff") return walletHandoffSigner;
  if (config.signer === "remote") {
    const url = (config.env.ENVELOPE_CONCORDIUM_SIGNER_URL ?? "").trim();
    if (!url) return { ...noSigner, id: "remote-misconfigured", sign: async () => ({ status: "refused", reason: "A remote signer was requested without ENVELOPE_CONCORDIUM_SIGNER_URL, so nothing can be signed." }) };
    if (!gate) return { ...noSigner, id: "remote-ungated", sign: async () => ({ status: "refused", reason: "A remote signer needs a signing gate over the recorded payments. None was supplied, so nothing was signed." }) };
    return remoteSigner({ id: "remote", url, gate });
  }
  return noSigner;
}

/** A proposal is not a payment. This says so in one place, so no caller can mistake it. */
export const PROPOSAL_NOTE = "awaiting_wallet_signature";
