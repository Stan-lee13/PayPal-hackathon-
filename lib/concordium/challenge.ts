/**
 * Wallet binding: proof that an Envelope agent key and a Concordium account belong together.
 *
 * The two keys are different identities. Neither signature is allowed to stand in for the other:
 *
 *   • the Envelope key signs the challenge, which proves the holder of the delegation asked for this;
 *   • the Concordium account proves control of itself, through a wallet-supported signature.
 *
 * The challenge is random, short-lived and single use. The binding is published as an Envelope extension in the
 * Agent Card, named as an Envelope-verified association. It is never described as a native CIS-8 external key
 * binding, because an ordinary WebCrypto Ed25519 key is not a Solana or Fetch.ai key.
 *
 * When no wallet verifier is configured, the wallet half returns `unavailable`. It never returns `verified`
 * because it could not check.
 */
import { canonical, randomId, verifyDetached } from "../envelope/core";

export const BINDING_VERSION = "envelope-concordium-binding/1" as const;
export const CHALLENGE_TTL_MS = 10 * 60_000;

export type BindingChallenge = {
  v: typeof BINDING_VERSION;
  agentKey: string;
  account: string;
  network: string;
  /** 32 random bytes, base64url. */
  challenge: string;
  issuedAt: string;
  expiresAt: string;
};

export type SignedChallenge = { request: BindingChallenge; sig: string; by: string };

export function createBindingChallenge(
  input: { agentKey: string; account: string; network: string },
  now = new Date(),
): BindingChallenge {
  if (!/^[A-Za-z0-9_-]{43}$/.test(input.agentKey)) throw new Error("Not an Envelope agent key.");
  if (!/^[A-Za-z0-9._:-]{6,80}$/.test(input.account)) throw new Error("Not a Concordium account address.");
  if (!input.network) throw new Error("A network is required.");
  return {
    v: BINDING_VERSION,
    agentKey: input.agentKey,
    account: input.account,
    network: input.network,
    challenge: randomId("bind").slice(5),
    issuedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + CHALLENGE_TTL_MS).toISOString(),
  };
}

/** The exact bytes the agent signs. Domain separated by the version, as every other Envelope request is. */
export const challengeMessage = (request: BindingChallenge) => `${BINDING_VERSION}\n${canonical(request)}`;

export function challengeExpired(request: BindingChallenge, now = new Date()): boolean {
  const t = Date.parse(request.expiresAt);
  return !Number.isFinite(t) || t <= now.getTime();
}

/** The agent half: the challenge must be signed by the very key it names, and must not have expired. */
export async function verifyChallengeSignature(signed: SignedChallenge, now = new Date()): Promise<{ ok: boolean; reason: string | null }> {
  if (!signed?.request || typeof signed.sig !== "string") return { ok: false, reason: "MALFORMED" };
  if (signed.request.v !== BINDING_VERSION) return { ok: false, reason: "MALFORMED" };
  if (signed.by !== signed.request.agentKey) return { ok: false, reason: "WRONG_KEY" };
  if (challengeExpired(signed.request, now)) return { ok: false, reason: "EXPIRED" };
  return (await verifyDetached(signed.request.agentKey, BINDING_VERSION, signed.request, signed.sig)) ? { ok: true, reason: null } : { ok: false, reason: "BAD_SIGNATURE" };
}

export type WalletProof = {
  /** `concordium-ed25519`: a signature checked against the account's credential key. `mock`: tests only. */
  scheme: "concordium-ed25519" | "mock";
  signature: string;
  /** The public key the account is controlled by, when the verifier needs it. */
  publicKey?: string;
};

export type WalletProofVerdict = "verified" | "invalid" | "unavailable";

/**
 * The wallet half. A verifier is supplied by the deployment: it knows how to check a Concordium account's
 * signature. This module does not implement Concordium credential proofs, and a missing verifier is
 * `unavailable`, not trust.
 */
export async function verifyWalletProof(
  proof: WalletProof,
  request: BindingChallenge,
  deps: { allowMock: boolean; verify?: (args: { account: string; message: string; proof: WalletProof }) => Promise<boolean> },
): Promise<WalletProofVerdict> {
  if (!proof || typeof proof.signature !== "string" || !proof.signature) return "invalid";
  if (proof.scheme === "mock") {
    if (!deps.allowMock) return "unavailable";
    return proof.signature === `mock:${request.challenge}` ? "verified" : "invalid";
  }
  if (proof.scheme !== "concordium-ed25519") return "invalid";
  if (!deps.verify) return "unavailable";
  try {
    return (await deps.verify({ account: request.account, message: challengeMessage(request), proof })) ? "verified" : "invalid";
  } catch {
    return "unavailable";
  }
}

/** The binding as it is published in an Agent Card. It states exactly what it proves. */
export function bindingExtension(input: {
  agentKey: string; account: string; network: string; bindingId: string;
}) {
  return {
    scheme: "envelope-ed25519" as const,
    agentKey: input.agentKey,
    concordiumAccount: input.account,
    network: input.network,
    bindingId: input.bindingId,
    proves: "The holder of this Envelope key signed a fresh challenge, and the named Concordium account proved control of itself. It grants no spending authority.",
  };
}
