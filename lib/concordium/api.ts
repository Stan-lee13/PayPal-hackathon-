/**
 * The Concordium endpoints, as plain functions. `lib/api/handlers.ts` registers them; the same functions are
 * callable from the in-browser gateway, as every other handler is.
 *
 * The public reads here serve identity only. No balance, envelope budget, member, receipt or organization id is
 * returned, whether or not the caller is signed in.
 */
import { z } from "zod";
import type { TenantScope } from "../db/tenant-context";
import { visibleTo } from "../db/tenant-context";
import * as E from "../envelope/core";
import * as G from "../gateway/service";
import { appBaseUrl } from "../base-url";
import { buildAgentCard } from "./agent-card";
import { verifyBadge, httpRegistryReader } from "./badge";
import { challengeMessage, createBindingChallenge, verifyChallengeSignature, verifyWalletProof, type BindingChallenge, type WalletProof } from "./challenge";
import { atomicToMinorExact, capabilities, findAsset, readConfig, type ConcordiumConfig } from "./config";
import { httpFacilitator, type Facilitator } from "./facilitator";
import { intentKey, verifyConcordiumIntent, verifyIntentAgainstRequirement, CONCORDIUM_INTENT_VERSION, type SignedConcordiumIntent } from "./intent";
import * as S from "./store";
import { signerFor, PROPOSAL_NOTE } from "./signer";
import { paymentRequiredBody, parsePaymentRequired, requirementsHash, type PaymentRequirements } from "./x402";

type In = { params: Record<string, string>; body: unknown; headers?: Record<string, string>; scope?: TenantScope | null };
type Out = { status?: number; body: unknown };

const KEY = /^[A-Za-z0-9_-]{43}$/;
const ACCOUNT = /^[A-Za-z0-9._:-]{6,80}$/;

const labelOf = (profile: unknown, key: string): string => {
  const p = profile as { label?: unknown; agentLabel?: unknown; name?: unknown } | null;
  for (const v of [p?.label, p?.agentLabel, p?.name]) if (typeof v === "string" && v.trim()) return v.trim().slice(0, 80);
  return `Agent ${key.slice(0, 8)}`;
};

/** The card's URL is stable and versioned by the agent key: updating a card changes its bytes, not its address. */
export const cardUrl = (key: string, base = appBaseUrl()) => `${base.replace(/\/+$/, "")}/api/agents/${key}/card`;

/**
 * GET /api/agents/:key/card — the exact bytes a registry hashes.
 *
 * The response body is `cardBytes(card)`, and a verifier hashes the response body itself. Only public profile
 * data goes in. A badge is added only for an ACTIVE registration this gateway confirmed.
 */
export async function agentCard(input: In): Promise<Out> {
  const key = input.params.key!;
  if (!KEY.test(key)) return { status: 400, body: { error: "Not an agent key." } };
  const config = readConfig();
  const [profile, identity, binding] = await Promise.all([
    G.agentProfile(key).catch(() => null),
    S.identityByAgent(key, config.network.id).catch(() => null),
    S.bindingFor(key, config.network.id).catch(() => null),
  ]);
  if (!profile && !identity && !binding) return { status: 404, body: { error: "No agent with that key has been seen by this gateway." } };
  const base = appBaseUrl();
  const card = buildAgentCard({
    agentKey: key,
    label: labelOf(profile, key),
    url: cardUrl(key, base),
    profileUrl: `${base.replace(/\/+$/, "")}/api/agents/${key}`,
    x402Support: capabilities(config).x402Support,
    services: [{ name: "Envelope gateway", url: `${base.replace(/\/+$/, "")}/api/agents/${key}`, type: "http" }],
    identity: binding ? {
      scheme: "envelope-ed25519", agentKey: key, concordiumAccount: binding.account, network: binding.network, bindingId: binding.id,
      proves: "The holder of this Envelope key signed a fresh challenge, and the named Concordium account proved control of itself. It grants no spending authority.",
    } : null,
    badge: identity && identity.status === "ACTIVE" ? {
      registry: identity.registry, tokenId: identity.tokenId, network: identity.network, metadataHash: identity.cardHash, status: "Active",
    } : null,
    active: !identity || identity.status !== "REVOKED",
  });
  // The card itself is the response body. A verifier hashes the bytes it received, and `cardBytes` is the same
  // serializer that produced them, so the comparison is over one document, not a re-serialized copy.
  return { body: card };
}

/** GET /api/agents/:key/concordium — public identity: registration, owner, wallet binding. No money. */
export async function concordiumIdentity(input: In): Promise<Out> {
  const key = input.params.key!;
  if (!KEY.test(key)) return { status: 400, body: { error: "Not an agent key." } };
  const config = readConfig();
  const [identity, binding] = await Promise.all([
    S.identityByAgent(key, config.network.id).catch(() => null),
    S.bindingFor(key, config.network.id).catch(() => null),
  ]);
  if (!identity && !binding) return { status: 404, body: { error: "No Concordium identity has been confirmed for this agent." } };
  return { body: {
    network: config.network.id,
    registry: identity ? { contract: identity.registry, tokenId: identity.tokenId, status: identity.status, owner: identity.ownerAccount, agentWallet: identity.agentWallet, agentUri: identity.agentUri, cardHash: identity.cardHash, verifiedAt: identity.verifiedAt } : null,
    wallet: binding ? { account: binding.account, network: binding.network, bindingId: binding.id, verifiedAt: binding.verifiedAt, proves: "A fresh challenge signed by both keys. It grants no spending authority." } : null,
    card: `/api/agents/${key}/card`,
    note: "An identity proves who registered this agent. Spending authority is the signed Envelope chain, which this does not change.",
  } };
}

/** POST /api/concordium/badge/verify — public. */
export async function verifyBadgeEndpoint(input: In): Promise<Out> {
  const b = z.object({ tokenId: z.string().max(30), registry: z.string().max(30).optional(), expectedWallet: z.string().max(80).optional(), agentKey: z.string().max(60).optional() }).safeParse(input.body);
  if (!b.success) return { status: 400, body: { error: "Give a tokenId." } };
  const config = readConfig();
  const registry = b.data.registry ?? config.network.registry.cis8004 ?? "";
  const verdict = await verifyBadge({
    network: config.network,
    registry,
    tokenId: b.data.tokenId,
    reader: config.registryUrl ? httpRegistryReader(config.registryUrl) : null,
    fetchCard: async (uri) => {
      try {
        const res = await fetch(uri, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(10_000) });
        return res.ok ? await res.text() : null;
      } catch { return null; }
    },
    expectedWallet: b.data.expectedWallet ?? null,
    expectedAgentKey: b.data.agentKey ?? null,
  });
  return { status: verdict.status === "valid" ? 200 : verdict.status === "unavailable" ? 503 : 200, body: verdict };
}

/** POST /api/concordium/bindings — step one: a fresh challenge to sign with both keys. */
export async function createBinding(input: In): Promise<Out> {
  const b = z.object({ agentKey: z.string().max(60), account: z.string().max(80), network: z.string().max(40).optional() }).safeParse(input.body);
  if (!b.success) return { status: 400, body: { error: "Give the agent key and the Concordium account." } };
  if (!KEY.test(b.data.agentKey)) return { status: 400, body: { error: "Not an agent key." } };
  if (!ACCOUNT.test(b.data.account)) return { status: 400, body: { error: "Not a Concordium account address." } };
  const config = readConfig();
  const network = b.data.network ?? config.network.id;
  if (network !== config.network.id) return { status: 400, body: { error: `This gateway verifies bindings on ${config.network.id} only.` } };
  const challenge = createBindingChallenge({ agentKey: b.data.agentKey, account: b.data.account, network });
  const challengeHash = await E.sha256(E.canonical(challenge));
  const row = await S.createChallengeRow({ orgId: input.scope?.orgId ?? null, challenge: challenge as unknown as Record<string, unknown>, challengeHash, agentKey: challenge.agentKey, network, account: challenge.account, expiresAt: new Date(challenge.expiresAt) });
  return { status: 201, body: {
    bindingId: row.id, challenge, expiresAt: challenge.expiresAt,
    howToSign: { message: challengeMessage(challenge), envelopeDomain: challenge.v, walletScheme: "concordium-ed25519" },
    note: "The agent signs with its Envelope key; the Concordium account proves control of itself. One challenge, one use.",
  } };
}

/** POST /api/concordium/bindings/verify — step two: both proofs against one pending challenge. */
export async function verifyBinding(input: In): Promise<Out> {
  const b = z.object({
    signed: z.object({ request: z.record(z.string(), z.unknown()), sig: z.string().max(200), by: z.string().max(60) }),
    walletProof: z.object({ scheme: z.enum(["concordium-ed25519", "mock"]), signature: z.string().max(400), publicKey: z.string().max(200).optional() }),
  }).safeParse(input.body);
  if (!b.success) return { status: 400, body: { error: "Give the signed challenge and the wallet proof." } };
  const request = b.data.signed.request as unknown as BindingChallenge;
  if (request?.v !== "envelope-concordium-binding/1") return { status: 400, body: { error: "Not a binding challenge." } };
  const hash = await E.sha256(E.canonical(request));
  const row = await S.bindingByChallengeHash(hash);
  if (!row) return { status: 404, body: { error: "This challenge was not issued here. Ask for a new one." } };
  if (row.status !== "PENDING") return { status: 409, body: { error: `This challenge is already ${row.status.toLowerCase()}.` } };
  if (row.agentKey !== request.agentKey || row.account !== request.account || row.network !== request.network) return { status: 400, body: { error: "The signed challenge names different keys than the row it belongs to." } };
  const agent = await verifyChallengeSignature({ request, sig: b.data.signed.sig, by: b.data.signed.by });
  if (!agent.ok) return { status: agent.reason === "EXPIRED" ? 410 : 401, body: { error: `The Envelope signature is not valid: ${agent.reason}.` } };
  const config = readConfig();
  const allowMock = config.env.NODE_ENV !== "production" && config.env.ENVELOPE_CONCORDIUM_ALLOW_MOCK_PROOF === "1";
  const wallet = await verifyWalletProof(b.data.walletProof as WalletProof, request, { allowMock });
  if (wallet === "unavailable") return { status: 503, body: { error: "This gateway has no Concordium wallet verifier configured, so it cannot confirm the account. It will not record an unverified binding.", status: "unavailable" } };
  if (wallet !== "verified") return { status: 401, body: { error: "The Concordium account did not prove control of itself.", status: "invalid" } };
  const verified = await S.markBindingVerified(row.id, { agentSig: b.data.signed.sig, walletProof: b.data.walletProof as unknown as Record<string, unknown>, walletScheme: b.data.walletProof.scheme });
  if (!verified) return { status: 409, body: { error: "The challenge expired or was consumed by another request." } };
  return { body: { bindingId: verified.id, agentKey: verified.agentKey, account: verified.account, network: verified.network, status: verified.status, note: "Bound. This proves the two keys belong together; it grants no spending authority." } };
}

/**
 * POST /api/concordium/identities — record a registration the gateway itself confirmed.
 *
 * The registration is read from the configured registry and the card's hash is checked before anything is
 * stored. A caller cannot assert its own token id and owner: the registry, not the request, is the authority.
 */
export async function recordIdentity(input: In): Promise<Out> {
  const b = z.object({ agentKey: z.string().max(60), tokenId: z.string().max(30), registry: z.string().max(30).optional() }).safeParse(input.body);
  if (!b.success) return { status: 400, body: { error: "Give the agent key and token id." } };
  if (!KEY.test(b.data.agentKey)) return { status: 400, body: { error: "Not an agent key." } };
  if (!input.scope?.orgId) return { status: 400, body: { error: "Sign in to an organization to record a registration." } };
  const config = readConfig();
  const registry = b.data.registry ?? config.network.registry.cis8004;
  if (!registry) return { status: 503, body: { error: `No CIS-8004 registry is configured for ${config.network.label}.` } };
  if (!config.registryUrl) return { status: 503, body: { error: "No registry reader is configured, so a registration cannot be confirmed." } };
  const verdict = await verifyBadge({
    network: config.network,
    registry,
    tokenId: b.data.tokenId,
    reader: httpRegistryReader(config.registryUrl),
    fetchCard: async (uri) => {
      try { const res = await fetch(uri, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(10_000) }); return res.ok ? await res.text() : null; } catch { return null; }
    },
    expectedAgentKey: b.data.agentKey,
  });
  if (verdict.status !== "valid") return { status: verdict.status === "unavailable" ? 503 : 409, body: { error: `The registration was not confirmed: ${verdict.status}.`, verdict } };
  const identity = await S.saveIdentity({
    orgId: input.scope.orgId, agentKey: b.data.agentKey, network: config.network.id, registry, tokenId: b.data.tokenId,
    ownerAccount: verdict.owner!, agentWallet: verdict.agentWallet, agentUri: verdict.agentUri!, cardHash: verdict.cardHash!, status: "ACTIVE",
  });
  return { status: 201, body: { identity: { id: identity.id, agentKey: identity.agentKey, tokenId: identity.tokenId, owner: identity.ownerAccount, status: identity.status, cardHash: identity.cardHash } } };
}

// ---------------------------------------------------------------------------
// Buyer side: prepare, then settle through a facilitator
// ---------------------------------------------------------------------------

type PreparedBody = { signed: SignedConcordiumIntent; requirement: unknown; paymentId: string };

/**
 * POST /api/concordium/payments/prepare
 *
 * Verify the intent against the chain and the binding, compare it with the requirement, reserve the budget, and
 * ask the signer for a proposal. Nothing is submitted: the signer holds no key, so the answer is a proposal for
 * the owner's wallet. A reservation is held meanwhile, so a second concurrent payment cannot spend it.
 */
export async function preparePayment(input: In): Promise<Out> {
  const b = z.object({ signed: z.object({ request: z.record(z.string(), z.unknown()), sig: z.string().max(300), chain: z.array(z.unknown()).min(1).max(8) }), requirement: z.record(z.string(), z.unknown()) }).safeParse(input.body);
  if (!b.success) return { status: 400, body: { error: "Give the signed intent and the x402 requirement it answers." } };
  const config = readConfig();
  if (!config.network.facilitator) return { status: 503, body: { error: "This gateway has no Concordium facilitator configured, so a payment cannot be completed." } };
  const signed = b.data.signed as unknown as SignedConcordiumIntent;
  const parsed = parsePaymentRequired({ x402Version: 1, accepts: [b.data.requirement] });
  if (!parsed.requirements[0]) return { status: 400, body: { error: "The payment requirement is not valid x402.", problems: parsed.problems } };
  const requirement = parsed.requirements[0];
  const agentKey = signed.request?.agent;
  const bindingRow = agentKey ? await S.bindingFor(agentKey, config.network.id) : null;
  const binding = bindingRow ? { agentKey: bindingRow.agentKey, account: bindingRow.account, network: bindingRow.network } : null;
  const verdict = await verifyConcordiumIntent(signed, config.network, binding);
  if (!verdict.ok) return { status: 403, body: { error: "The intent is not a valid authority to pay.", problems: verdict.problems } };
  const mismatches = verifyIntentAgainstRequirement(signed, requirement, await requirementsHash(requirement));
  if (mismatches.length) return { status: 409, body: { error: "The merchant's requirement is not the one this intent signed for.", problems: mismatches } };

  const key = await intentKey(signed);
  const seen = await S.paymentByIntentHash(key);
  if (seen) return { body: { paymentId: seen.id, status: seen.status, duplicate: true, note: "This signed intent was already received. One intent is one payment." } };

  const rootId = signed.chain[0]!.body.id;
  const chainIds = signed.chain.map((b) => b.body.id);
  const amountMinor = verdict.amountMinor!;
  const reservation = await S.reserveAuthority({ rootId, chainIds, amountMinor, currency: verdict.asset!.symbol });
  if (!reservation.ok) return { status: 409, body: { error: "The envelope cannot cover this payment.", problems: [{ code: reservation.reason, detail: reservation.detail }] } };

  const payment = await S.insertPayment({
    orgId: reservation.orgId, direction: "buyer", rootId, leafId: signed.request.leaf, chainIds,
    agentKey: signed.request.agent, account: signed.request.account, network: config.network.id,
    assetId: verdict.asset!.id, assetSymbol: verdict.asset!.symbol, decimals: verdict.asset!.decimals,
    amountAtomic: signed.request.amountAtomic, amountMinor, recipient: signed.request.recipient, resource: signed.request.resource,
    requirements: requirement as unknown as Record<string, unknown>, requirementsHash: await requirementsHash(requirement),
    intentHash: key, intent: signed.request as unknown as Record<string, unknown>, status: "RESERVED",
    expiresAt: new Date(signed.request.expiresAt),
  });

  // A configured remote signer is reached only through the gate, which claims this payment once before the
  // signing service is called. The default wallet handoff ignores the gate: it signs nothing.
  const signer = signerFor(config, S.paymentSigningGate(config.env));
  const proposal = await signer.sign({
    domain: CONCORDIUM_INTENT_VERSION,
    payload: signed.request,
    summary: { paymentId: payment.id, network: config.network.caip2, asset: payment.assetId, amountAtomic: payment.amountAtomic, recipient: payment.recipient, resource: payment.resource },
  });
  if (proposal.status === "refused") {
    const released = await S.releaseAuthority(payment.id, chainIds, amountMinor, "FAILED");
    return { status: 503, body: { error: proposal.reason, paymentId: payment.id, status: released?.status ?? "FAILED" } };
  }
  if (proposal.status === "signed") {
    // The gate already moved this payment to AWAITING_SIGNATURE; the update is a no-op when it did.
    await S.updatePayment(payment.id, { status: "AWAITING_SIGNATURE" });
    return { status: 202, body: { paymentId: payment.id, status: "AWAITING_SIGNATURE", signature: proposal, note: "Signed by the configured signer after the policy gate checked and claimed this payment. Submit the payload to the facilitator to settle." } };
  }
  await S.updatePayment(payment.id, { status: "AWAITING_SIGNATURE" });
  return { status: 202, body: { paymentId: payment.id, status: "AWAITING_SIGNATURE", proposal: proposal.proposal, note: proposal.note, marker: PROPOSAL_NOTE } };
}

/**
 * POST /api/concordium/payments/:id/settle
 *
 * Ask the facilitator to verify, then to settle, then read the transaction's status. Only a finalized
 * transaction moves the reservation into spent. Pending and unknown outcomes keep it.
 */
export async function settlePayment(input: In, facilitator: Facilitator | null = null): Promise<Out> {
  const payment = await S.paymentById(input.params.id!);
  if (!payment || !visibleTo(input.scope, payment.orgId)) return { status: 404, body: { error: "No such payment." } };
  if (payment.direction !== "buyer") return { status: 409, body: { error: "This record is a merchant payment; it is settled by the resource server." } };
  if (payment.status === "FINALIZED") return { body: { paymentId: payment.id, status: payment.status, transaction: payment.transactionHash, duplicate: true } };
  if (!["RESERVED", "AWAITING_SIGNATURE", "SUBMITTED", "VERIFYING", "IN_DOUBT"].includes(payment.status)) return { status: 409, body: { error: `This payment is ${payment.status} and cannot be settled again.`, paymentId: payment.id } };
  const b = z.object({ payload: z.unknown().optional() }).safeParse(input.body ?? {});
  if (!b.success) return { status: 400, body: { error: "Send the payment payload the wallet produced." } };
  const payload = (b.data as { payload?: unknown }).payload;
  if (payload === undefined) return { status: 400, body: { error: "A payment payload is required: the gateway never invents one." } };

  const config = readConfig();
  const facilitator_ = facilitator ?? (config.network.facilitator ? httpFacilitator(config.network.facilitator) : null);
  if (!facilitator_) return { status: 503, body: { error: "No facilitator is configured." } };
  const requirement = payment.requirements as unknown as PaymentRequirements;
  const chainIds = payment.chainIds ?? [];
  const amountMinor = payment.amountMinor;

  const verify = await facilitator_.verify({ requirements: requirement, payload });
  if (verify.status === "invalid") {
    const released = await S.releaseAuthority(payment.id, chainIds, amountMinor, "FAILED");
    return { status: 402, body: { paymentId: payment.id, status: released?.status ?? payment.status, error: `The facilitator refused the payment: ${verify.reason}` } };
  }
  if (verify.status !== "verified") {
    await S.updatePayment(payment.id, { status: "IN_DOUBT", problems: [{ code: "VERIFY_NOT_CONFIRMED", detail: verify.status === "pending" ? verify.reason : verify.reason }] });
    return { status: 202, body: { paymentId: payment.id, status: "IN_DOUBT", error: "The payment could not be confirmed. The reservation is kept until a positive answer arrives." } };
  }
  await S.updatePayment(payment.id, { status: "VERIFYING" });

  const settle = await facilitator_.settle({ requirements: requirement, payload });
  if (settle.status === "failed") {
    const released = await S.releaseAuthority(payment.id, chainIds, amountMinor, "FAILED");
    return { status: 402, body: { paymentId: payment.id, status: released?.status ?? payment.status, error: `Settlement failed: ${settle.reason}` } };
  }
  if (settle.status === "unavailable" || settle.status === "in_doubt" || settle.status === "pending") {
    const transaction = settle.status === "pending" ? settle.transaction : null;
    await S.updatePayment(payment.id, { status: "IN_DOUBT", ...(transaction ? { transactionHash: transaction } : {}), problems: [{ code: "SETTLEMENT_NOT_CONFIRMED", detail: settle.reason }] });
    return { status: 202, body: { paymentId: payment.id, status: "IN_DOUBT", transaction, error: "Settlement is not confirmed. The reservation is kept; reconcile before trying anything else." } };
  }

  // A transaction hash is recorded once, before finality is claimed.
  const chainStatus = await facilitator_.status(settle.transaction);
  if (chainStatus.status === "failed" || chainStatus.status === "not_found") {
    const released = await S.releaseAuthority(payment.id, chainIds, amountMinor, "FAILED");
    return { status: 402, body: { paymentId: payment.id, status: released?.status ?? payment.status, transaction: settle.transaction, error: chainStatus.status === "failed" ? chainStatus.reason : "The facilitator reported a transaction that the chain does not know." } };
  }
  if (chainStatus.status === "unavailable") {
    await S.updatePayment(payment.id, { status: "IN_DOUBT", transactionHash: settle.transaction, problems: [{ code: "FINALITY_UNKNOWN", detail: chainStatus.reason }] });
    return { status: 202, body: { paymentId: payment.id, status: "IN_DOUBT", transaction: settle.transaction, error: "The transaction is submitted but its finality is unknown. The reservation is kept." } };
  }
  const finalized = chainStatus.status === "finalized";
  const receipt = {
    v: "envelope-concordium-receipt/1",
    payment: payment.id,
    authority: { root: payment.rootId, leaf: payment.leafId, agent: payment.agentKey, chainIds, intent: payment.intent, note: "The signed intent is the authority, provable offline from the signature and the chain." },
    payment_: { network: payment.network, asset: payment.assetId, symbol: payment.assetSymbol, decimals: payment.decimals, amountAtomic: payment.amountAtomic, recipient: payment.recipient, resource: payment.resource, requirementsHash: payment.requirementsHash },
    settlement: { transaction: settle.transaction, status: finalized ? "finalized" : "pending", payer: chainStatus.status === "finalized" ? chainStatus.payer : null, facilitator: facilitator_.id, asOf: new Date().toISOString() },
    verification: {
      offline: ["the intent's signature by the chain's leaf holder", "the chain's links, caps and expiry"],
      external: ["the transaction's finality on the Concordium network, read from the facilitator"],
      note: "The signature proves what Envelope allowed. It does not prove the transaction finalized; that is the external line.",
    },
    issuedAt: new Date().toISOString(),
  };
  if (finalized) {
    const done = await S.settleAuthority(payment.id, chainIds, amountMinor, { transactionHash: settle.transaction, payer: chainStatus.status === "finalized" ? chainStatus.payer : null, finality: "finalized", receipt });
    return { body: { paymentId: payment.id, status: done?.status ?? "FINALIZED", transaction: settle.transaction, finality: "finalized", receipt } };
  }
  await S.updatePayment(payment.id, { status: "SUBMITTED", transactionHash: settle.transaction, payer: null, finality: "pending", receipt });
  return { status: 202, body: { paymentId: payment.id, status: "SUBMITTED", transaction: settle.transaction, finality: "pending", receipt, note: "Submitted and not yet final. Ask again; the reservation stays until it is." } };
}

/** GET /api/concordium/payments/:id — what this gateway recorded. No live chain read is implied. */
export async function paymentStatus(input: In): Promise<Out> {
  const payment = await S.paymentById(input.params.id!);
  if (!payment || !visibleTo(input.scope, payment.orgId)) return { status: 404, body: { error: "No such payment." } };
  return { body: {
    id: payment.id, direction: payment.direction, status: payment.status, network: payment.network,
    asset: { id: payment.assetId, symbol: payment.assetSymbol, decimals: payment.decimals },
    amountAtomic: payment.amountAtomic, amountMinor: payment.amountMinor, recipient: payment.recipient, resource: payment.resource,
    transaction: payment.transactionHash, finality: payment.finality, facilitator: payment.facilitator,
    requirementsHash: payment.requirementsHash, intentHash: payment.intentHash, problems: payment.problems,
    receipt: payment.receipt, createdAt: payment.createdAt, finalizedAt: payment.finalizedAt,
    note: "A signed receipt proves what Envelope recorded. Only the chain, read separately, proves the transaction finalized.",
  } };
}

// ---------------------------------------------------------------------------
// Merchant side: this gateway sells one x402-protected resource
// ---------------------------------------------------------------------------

type MerchantConfig = { enabled: boolean; reason: string | null; requirement: PaymentRequirements | null; config: ConcordiumConfig };

export function merchantConfig(env: Record<string, string | undefined> = process.env): MerchantConfig {
  const config = readConfig(env);
  const need = (name: string) => (env[name] ?? "").trim();
  const path = need("ENVELOPE_X402_RESOURCE");
  const price = need("ENVELOPE_X402_PRICE_ATOMIC");
  const payTo = need("ENVELOPE_X402_PAY_TO");
  const assetId = need("ENVELOPE_X402_ASSET") || "ccd";
  const asset = findAsset(config.network, assetId);
  const missing = [!path && "ENVELOPE_X402_RESOURCE", !price && "ENVELOPE_X402_PRICE_ATOMIC", !payTo && "ENVELOPE_X402_PAY_TO"].filter(Boolean);
  if (missing.length) return { enabled: false, reason: `not configured (${missing.join(", ")})`, requirement: null, config };
  if (!asset) return { enabled: false, reason: `${assetId} is not a configured asset`, requirement: null, config };
  if (!/^[0-9]{1,30}$/.test(price)) return { enabled: false, reason: "ENVELOPE_X402_PRICE_ATOMIC must be a decimal string of atomic units", requirement: null, config };
  if (!config.network.facilitator) return { enabled: false, reason: "no facilitator is configured", requirement: null, config };
  return {
    enabled: true, reason: null, config,
    requirement: {
      scheme: "exact", network: config.network.caip2, asset: asset.id, payTo, maxAmountRequired: price,
      resource: `/api/x402/${path}`, description: need("ENVELOPE_X402_DESCRIPTION") || "Envelope x402 resource",
      mimeType: "application/json", maxTimeoutSeconds: 120,
    },
  };
}

/** GET /api/x402/:resource — the 402 challenges. */
export async function x402Challenge(input: In): Promise<Out> {
  const m = merchantConfig();
  if (!m.enabled || !m.requirement) return { status: 503, body: { error: `This resource is not on sale: ${m.reason}.` } };
  const want = new URL(m.requirement.resource, "http://local").pathname;
  if (`/api/x402/${input.params.resource}` !== want) return { status: 404, body: { error: "No such resource." } };
  return { status: 402, body: paymentRequiredBody([m.requirement], "Payment is required.") };
}

const PAYMENT_HEADER = "x-payment";

/**
 * POST /api/x402/:resource — take payment, then release the resource.
 *
 * The requirement is the one this server configured; the payload is the stranger's. The facilitator is asked to
 * verify it, then to settle it, then for the transaction's status. A resource is released only when all three
 * agree and the transaction is final. Anything else is a refusal or a retry, never access.
 */
export async function x402Settle(input: In, facilitator: Facilitator | null = null): Promise<Out> {
  const m = merchantConfig();
  if (!m.enabled || !m.requirement) return { status: 503, body: { error: `This resource is not on sale: ${m.reason}.` } };
  const want = new URL(m.requirement.resource, "http://local").pathname;
  if (`/api/x402/${input.params.resource}` !== want) return { status: 404, body: { error: "No such resource." } };
  const raw = input.headers?.[PAYMENT_HEADER];
  if (!raw) return { status: 402, body: paymentRequiredBody([m.requirement], "Send the x402 payment header.") };
  let payload: unknown = null;
  try {
    // x402 sends the payload base64-encoded JSON. A payload that does not decode is a refusal, not a 500.
    payload = JSON.parse(atob(raw));
  } catch { return { status: 400, body: { error: "The x-payment header is not base64-encoded JSON." } }; }

  const f = facilitator ?? httpFacilitator(m.config.network.facilitator!);
  const requirement = m.requirement;
  const hash = await requirementsHash(requirement);
  // Idempotency on the payload itself: the same bytes are one payment. `intent_hash` is unique, so a second
  // presentation cannot create a second record (or a second delivery).
  const payloadHash = await E.sha256(E.canonical(payload));
  const duplicate = await S.paymentByIntentHash(payloadHash);
  if (duplicate) return { status: 409, body: { error: "This payment payload was already presented.", paymentId: duplicate.id, status: duplicate.status } };

  const verify = await f.verify({ requirements: requirement, payload });
  if (verify.status !== "verified") {
    return { status: verify.status === "invalid" ? 402 : 503, body: paymentRequiredBody([requirement], verify.status === "invalid" ? verify.reason : "The payment could not be verified. Nothing was released.") };
  }
  const settle = await f.settle({ requirements: requirement, payload });
  if (settle.status !== "settled") {
    return { status: settle.status === "failed" ? 402 : 503, body: paymentRequiredBody([requirement], settle.status === "failed" ? settle.reason : "Settlement is not confirmed. Nothing was released.") };
  }
  const chain = await f.status(settle.transaction);
  const asset = findAsset(m.config.network, requirement.asset)!;
  const minor = atomicToMinorExact(requirement.maxAmountRequired, asset.decimals) ?? 0;
  // The record is created once per payload. Two requests that both finish settling race on the unique
  // `intent_hash`; the one that loses creates nothing and is told so instead of receiving the resource twice.
  const claimed = await S.claimMerchantPayment({
    orgId: input.scope?.orgId ?? null, direction: "merchant", rootId: null, leafId: null, chainIds: [],
    agentKey: null, account: null, network: m.config.network.id, assetId: asset.id, assetSymbol: asset.symbol, decimals: asset.decimals,
    amountAtomic: requirement.maxAmountRequired, amountMinor: minor, recipient: requirement.payTo, resource: requirement.resource,
    requirements: requirement as unknown as Record<string, unknown>, requirementsHash: hash, intentHash: payloadHash, intent: null,
    status: chain.status === "finalized" ? "FINALIZED" : "SUBMITTED", expiresAt: null,
    problems: chain.status === "unavailable" ? [{ code: "FINALITY_UNKNOWN", detail: chain.reason }] : [],
  });
  if (!claimed.row) return { status: 409, body: { error: "This payment payload was already presented.", status: "duplicate" } };
  if (claimed.duplicate) {
    return { status: 409, body: {
      paymentId: claimed.row.id, status: claimed.row.status, transaction: claimed.row.transactionHash, duplicate: true,
      error: "This payment payload was already presented. The resource is released once; read the payment's status instead.",
    } };
  }
  const row = claimed.row;
  await S.updatePayment(row.id, {
    transactionHash: settle.transaction,
    payer: verify.payer ?? (chain.status === "finalized" ? chain.payer : null),
    finality: chain.status === "finalized" ? "finalized" : "pending", facilitator: f.id,
    ...(chain.status === "finalized" ? { finalizedAt: new Date(), status: "FINALIZED" as const } : {}),
  });
  if (chain.status !== "finalized") {
    return { status: 202, body: { paymentId: row.id, status: "SUBMITTED", transaction: settle.transaction, finality: chain.status, note: "The payment is submitted but not final. The resource is not released yet." } };
  }
  return { body: { paymentId: row.id, status: "FINALIZED", transaction: settle.transaction, finality: "finalized", resource: { id: requirement.resource, data: { title: "Envelope x402 resource", paid: true, payer: verify.payer ?? chain.payer }, note: "Paid and final. The receipt is at the payment's status URL." } } };
}

/** Capabilities, for a UI or a health page. Says what is configured and what is not. */
export async function concordiumStatus(): Promise<Out> {
  const c = capabilities();
  const m = merchantConfig();
  return { body: { ...c, registryReader: Boolean(readConfig().registryUrl), merchant: { enabled: m.enabled, reason: m.reason } } };
}
