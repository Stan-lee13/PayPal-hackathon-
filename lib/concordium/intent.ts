/**
 * A signed Concordium payment intent: the one document that ties an Envelope delegation to an exact on-chain
 * payment.
 *
 * The intent is a new, versioned, domain-separated record. Existing spend requests are untouched, so no old
 * signature can be read as authority for a chain payment and no chain payment can be replayed as a PayPal spend.
 *
 * The signature is the agent's Envelope key — the same key that holds the leaf block. It proves possession of the
 * delegation, not control of a Concordium account; that second fact is the wallet binding, checked separately.
 *
 * The intent binds the *asset's decimals as configured here*, not as the merchant claims them, and it binds the
 * requirement hash, so a merchant cannot substitute a different payee, amount, asset, network or resource.
 */
import * as E from "../envelope/core";
import { atomicToMinorExact, findAsset, type AssetConfig, type NetworkConfig } from "./config";
import { compareRequirement, requirementsHash, type PaymentRequirements, type RequirementMismatch } from "./x402";

export const CONCORDIUM_INTENT_VERSION = "envelope-concordium-payment/1" as const;
/** How long an intent may be presented. Shorter than the envelope's five-minute spend window. */
export const INTENT_TTL_MS = 3 * 60_000;

export type ConcordiumPaymentIntent = {
  v: typeof CONCORDIUM_INTENT_VERSION;
  /** The leaf block whose holder signs this intent. */
  leaf: string;
  root: string;
  /** The agent's Envelope public key. Must be the leaf's holder. */
  agent: string;
  /** The Concordium account the payment will be sent from. Must be bound to this agent. */
  account: string;
  /** Chain id, exactly as the requirement states it. */
  network: string;
  /** Asset id from configuration. */
  asset: string;
  /** Symbol and decimals from configuration: the merchant's copy is never trusted. */
  symbol: string;
  decimals: number;
  /** The receiving account, exactly as in the requirement. */
  recipient: string;
  /** Atomic units, decimal string. */
  amountAtomic: string;
  /** The amount the envelope is debited, in its own 2-decimal minor units. Exact, never rounded. */
  amountMinor: number;
  resource: string;
  /** SHA-256 of the exact requirement the intent was built against. */
  requirementsHash: string;
  /** The payee recorded against the envelope's caps: `ccd:<recipient>`. */
  payee: string;
  purpose: string;
  nonce: string;
  at: string;
  expiresAt: string;
};

export type SignedConcordiumIntent = { request: ConcordiumPaymentIntent; sig: string; chain: E.Envelope };

export type IntentProblem = { code: string; detail: string; at?: string | null };

export type IntentVerdict = {
  ok: boolean;
  problems: IntentProblem[];
  chain: E.ChainVerdict | null;
  caps: E.Caps | null;
  principal: string | null;
  amountMinor: number | null;
  asset: AssetConfig | null;
};

/** What a wallet binding must say for a payment to use this account. */
export type BindingClaim = { agentKey: string; account: string; network: string } | null;

export type IntentFields = {
  account: string;
  network: string;
  assetId: string;
  recipient: string;
  amountAtomic: string;
  resource: string;
  purpose: string;
  ttlMs?: number;
};

/**
 * Sign an intent. The agent passes the requirement it is answering, so the commitment is to that exact object.
 * Anything the enforcer could disagree about is bound here.
 */
export async function signConcordiumIntent(
  chain: E.Envelope,
  holderKey: E.KeyPair,
  network: NetworkConfig,
  requirement: PaymentRequirements,
  fields: IntentFields,
  now = new Date(),
): Promise<SignedConcordiumIntent> {
  if (chain.length === 0) throw new Error("A Concordium intent needs an envelope chain.");
  const leaf = chain[chain.length - 1]!.body;
  if (leaf.holder !== holderKey.publicKey) throw new Error("Only the holder of the leaf block can sign a payment intent.");
  const asset = findAsset(network, fields.assetId);
  if (!asset) throw new Error(`${fields.assetId} is not an asset this deployment prices in.`);
  const amountMinor = atomicToMinorExact(fields.amountAtomic, asset.decimals);
  if (amountMinor === null) throw new Error(`The amount cannot be expressed exactly in ${asset.symbol} minor units.`);
  if (fields.network !== network.caip2) throw new Error(`This gateway settles ${network.id} (${network.caip2}), not ${fields.network}.`);
  if (!/^[0-9]{1,30}$/.test(fields.amountAtomic)) throw new Error("amountAtomic must be a decimal string of atomic units.");
  if (fields.network !== requirement.network) throw new Error("The intent's network must be the requirement's network.");
  if (fields.recipient !== requirement.payTo) throw new Error("The intent's recipient must be the requirement's payTo.");
  if (fields.amountAtomic !== requirement.maxAmountRequired) throw new Error("The intent's amount must be the requirement's maxAmountRequired.");
  if (fields.resource !== requirement.resource) throw new Error("The intent's resource must be the requirement's resource.");
  const request: ConcordiumPaymentIntent = {
    v: CONCORDIUM_INTENT_VERSION,
    leaf: leaf.id,
    root: leaf.root,
    agent: leaf.holder,
    account: fields.account,
    network: fields.network,
    asset: asset.id,
    symbol: asset.symbol,
    decimals: asset.decimals,
    recipient: fields.recipient,
    amountAtomic: fields.amountAtomic,
    amountMinor,
    resource: fields.resource,
    requirementsHash: await requirementsHash(requirement),
    payee: `ccd:${fields.recipient}`.toLowerCase(),
    purpose: fields.purpose.trim().toLowerCase(),
    nonce: E.randomId("n"),
    at: now.toISOString(),
    expiresAt: new Date(now.getTime() + (fields.ttlMs ?? INTENT_TTL_MS)).toISOString(),
  };
  // Symbol, decimals and the minor amount are read from configuration and signed, so a change to the configured
  // asset rules makes an older intent fail verification instead of silently reinterpreting it.
  return { request, sig: await E.signDetached(holderKey.privateKey, CONCORDIUM_INTENT_VERSION, request), chain };
}

const ATOMIC = /^[0-9]{1,30}$/;

/**
 * Everything about an intent that can be decided without moving money or asking a network. `binding` is the
 * verified wallet association, or null when there is none: a chain payment is never allowed to name an account
 * that this gateway has not proven belongs to the agent.
 */
export async function verifyConcordiumIntent(
  signed: SignedConcordiumIntent,
  network: NetworkConfig,
  binding: BindingClaim,
  now = new Date(),
): Promise<IntentVerdict> {
  const problems: IntentProblem[] = [];
  const add = (code: string, detail: string, at: string | null = null) => problems.push({ code, detail, at });
  const r = signed?.request as Partial<ConcordiumPaymentIntent> | undefined;
  const shapeOk = Boolean(r) && r?.v === CONCORDIUM_INTENT_VERSION
    && typeof r?.leaf === "string" && typeof r?.root === "string" && typeof r?.agent === "string"
    && typeof r?.account === "string" && typeof r?.network === "string" && typeof r?.asset === "string"
    && typeof r?.recipient === "string" && typeof r?.amountAtomic === "string" && typeof r?.resource === "string"
    && typeof r?.requirementsHash === "string" && typeof r?.purpose === "string" && typeof r?.nonce === "string"
    && typeof r?.at === "string" && typeof r?.expiresAt === "string" && typeof signed?.sig === "string"
    && Array.isArray(signed?.chain);
  if (!shapeOk) {
    add("MALFORMED", "the intent is missing required fields");
    return { ok: false, problems, chain: null, caps: null, principal: null, amountMinor: null, asset: null };
  }
  const i = r as ConcordiumPaymentIntent;
  const chain = await E.verifyChain(signed.chain, now);
  for (const v of chain.violations) problems.push({ code: v.code, detail: v.detail, at: v.at });
  const leaf = signed.chain[signed.chain.length - 1]?.body;
  if (!leaf) {
    add("MALFORMED", "the chain has no leaf block");
    return { ok: false, problems, chain, caps: null, principal: null, amountMinor: null, asset: null };
  }
  if (i.leaf !== leaf.id) add("WRONG_LEAF", "the intent names a different envelope than the chain presented");
  if (i.root !== leaf.root) add("WRONG_ROOT", "the intent names a different root than its chain");
  if (i.agent !== leaf.holder) add("NOT_THE_HOLDER", "the intent's agent is not the key this envelope was given to");
  if (!(await E.verifyDetached(leaf.holder, CONCORDIUM_INTENT_VERSION, i, signed.sig))) add("BAD_SIGNATURE", "the intent is not signed by the envelope's holder");

  const at = Date.parse(i.at);
  if (!Number.isFinite(at) || Math.abs(now.getTime() - at) > E.SPEND_WINDOW_MS) add("STALE_INTENT", "the intent is outside the five-minute acceptance window");
  const expires = Date.parse(i.expiresAt);
  if (!Number.isFinite(expires) || expires <= now.getTime()) add("INTENT_EXPIRED", "the intent has expired");

  // The chain and the payment must be in the same network and asset. Nothing is converted between rails.
  if (i.network !== network.caip2) add("WRONG_NETWORK", `this gateway settles ${network.id} (${network.caip2}), not ${i.network}`);
  const asset = findAsset(network, i.asset);
  if (!asset) add("UNKNOWN_ASSET", `${i.asset} is not an asset this deployment prices`);
  else if (asset.symbol !== i.symbol || asset.decimals !== i.decimals) {
    // A mismatch is a refusal, not a correction: the intent was built against different asset rules.
    add("ASSET_MISMATCH", `${i.asset} is ${asset.symbol} with ${asset.decimals} decimals; the intent says ${i.symbol}/${i.decimals}`);
  }

  let amountMinor: number | null = null;
  if (!ATOMIC.test(i.amountAtomic)) add("BAD_AMOUNT", "amountAtomic must be a decimal string of atomic units");
  else if (asset) {
    amountMinor = atomicToMinorExact(i.amountAtomic, asset.decimals);
    if (amountMinor === null) add("AMOUNT_NOT_EXACT", `the amount cannot be expressed exactly in ${asset.symbol} minor units`);
  }
  if (i.payee.toLowerCase() !== `ccd:${i.recipient}`.toLowerCase()) add("PAYEE_NOT_BOUND", "the intent's payee is not its recipient");

  if (!binding) add("ACCOUNT_NOT_BOUND", "the paying account is not bound to this agent by a verified challenge");
  else {
    if (binding.agentKey !== i.agent) add("ACCOUNT_NOT_BOUND", "the wallet binding belongs to a different agent key");
    if (binding.account !== i.account) add("ACCOUNT_NOT_BOUND", "the wallet binding names a different Concordium account");
    if (binding.network !== network.id) add("BINDING_NETWORK_MISMATCH", "the wallet binding was made on a different network");
  }

  const c = chain.caps;
  if (c) {
    const minor = amountMinor ?? 0;
    if (asset && c.currency !== asset.symbol) add("WRONG_CURRENCY", `this envelope is in ${c.currency}, not ${asset.symbol}`);
    if (amountMinor !== null) {
      if (amountMinor <= 0) add("BAD_AMOUNT", "the amount must be positive");
      if (amountMinor > E.MAX_MINOR) add("BAD_AMOUNT", "the amount is larger than any single payment this gateway accepts");
      if (minor > c.perPayment) add("OVER_PER_PAYMENT", `${E.money(minor, c.currency)} is over the per-payment cap of ${E.money(c.perPayment, c.currency)}`);
      if (c.payees !== null && !c.payees.includes(i.payee.toLowerCase())) add("PAYEE_NOT_ALLOWED", `${i.payee} is not a payee this envelope allows`);
      if (c.approveOver !== undefined && minor > c.approveOver) add("NEEDS_OWNER_APPROVAL", `payments over ${E.money(c.approveOver, c.currency)} need the owner's signature`);
    }
    if (c.purposes !== null && !c.purposes.includes(i.purpose)) add("PURPOSE_NOT_ALLOWED", `"${i.purpose}" is not a purpose this envelope allows`);
  }
  return { ok: problems.length === 0, problems, chain, caps: chain.caps, principal: chain.principal, amountMinor, asset: asset ?? null };
}

/** Compare an intent with the requirement the merchant presents at settlement time. */
export function verifyIntentAgainstRequirement(signed: SignedConcordiumIntent, requirement: PaymentRequirements, expectedHash: string): RequirementMismatch[] {
  return compareRequirement(signed.request, requirement, expectedHash);
}

/** Idempotency: the same signed intent is one payment, however often it is presented. */
export function intentKey(signed: SignedConcordiumIntent): Promise<string> {
  return E.sha256(E.canonical({ request: signed.request }));
}
