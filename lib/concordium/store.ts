/**
 * The database side of the Concordium integration: identity links, wallet bindings and chain payments.
 *
 * Every write that decides money is inside a transaction, and every reservation is guarded by a condition on the
 * rows it changes. A reservation that races another one updates fewer rows than the chain has blocks, and the
 * transaction is rolled back — the same principle as `lib/gateway/service.ts`, not a copy of its PayPal procedure.
 *
 * Nothing here writes a PayPal column, and nothing here holds a key.
 */
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { getDb } from "../db";
import { blocks, concordiumIdentities, concordiumPayments, concordiumWalletBindings, roots } from "../db/schema";
import { visibleTo, type TenantScope } from "../db/tenant-context";
import * as E from "../envelope/core";
import { newId } from "../ids";
import type { ConcordiumPaymentState } from "../db/schema";
import type { SigningFacts, SigningGate } from "./authorization";
import { readNetworkConfig } from "./config";

// ---------------------------------------------------------------------------
// Identity links
// ---------------------------------------------------------------------------

export async function identityByAgent(agentKey: string, network: string) {
  return getDb().query.concordiumIdentities.findFirst({ where: and(eq(concordiumIdentities.agentKey, agentKey), eq(concordiumIdentities.network, network)) });
}

export async function identityByToken(network: string, registry: string, tokenId: string) {
  return getDb().query.concordiumIdentities.findFirst({ where: and(eq(concordiumIdentities.network, network), eq(concordiumIdentities.registry, registry), eq(concordiumIdentities.tokenId, tokenId)) });
}

export type IdentityRecord = {
  orgId: string | null; agentKey: string; network: string; registry: string; tokenId: string;
  ownerAccount: string; agentWallet: string | null; agentUri: string; cardHash: string;
  status: "ACTIVE" | "REVOKED" | "UNKNOWN";
};

/**
 * Record a registration that was verified against the registry. Upsert on (agent, network, registry): a second
 * confirmation of the same agent replaces the stored evidence, it does not create a second identity.
 */
export async function saveIdentity(record: IdentityRecord) {
  const [row] = await getDb()
    .insert(concordiumIdentities)
    .values({ id: newId("cid"), ...record, verifiedAt: record.status === "ACTIVE" ? new Date() : null })
    .onConflictDoUpdate({
      target: [concordiumIdentities.agentKey, concordiumIdentities.network, concordiumIdentities.registry],
      set: { tokenId: record.tokenId, ownerAccount: record.ownerAccount, agentWallet: record.agentWallet, agentUri: record.agentUri, cardHash: record.cardHash, status: record.status, verifiedAt: record.status === "ACTIVE" ? new Date() : null },
    })
    .returning();
  return row!;
}

export async function identitiesVisible(scope: TenantScope | null | undefined, limit = 50) {
  const rows = await getDb().select().from(concordiumIdentities).orderBy(desc(concordiumIdentities.createdAt)).limit(limit);
  return rows.filter((r) => visibleTo(scope, r.orgId));
}

// ---------------------------------------------------------------------------
// Wallet bindings
// ---------------------------------------------------------------------------

export async function createChallengeRow(input: { orgId: string | null; challenge: Record<string, unknown>; challengeHash: string; agentKey: string; network: string; account: string; expiresAt: Date }) {
  const [row] = await getDb().insert(concordiumWalletBindings).values({
    id: newId("cbind"), orgId: input.orgId, agentKey: input.agentKey, network: input.network, account: input.account,
    challenge: input.challenge, challengeHash: input.challengeHash, status: "PENDING", expiresAt: input.expiresAt,
  }).returning();
  return row!;
}

export async function bindingByChallengeHash(hash: string) {
  return getDb().query.concordiumWalletBindings.findFirst({ where: eq(concordiumWalletBindings.challengeHash, hash) });
}

/**
 * Mark a pending, unexpired challenge as verified. The condition is in the UPDATE, so two arrivals cannot both
 * consume one challenge: only the first changes a row.
 */
export async function markBindingVerified(id: string, input: { agentSig: string; walletProof: Record<string, unknown>; walletScheme: string }) {
  const [row] = await getDb().update(concordiumWalletBindings).set({
    status: "VERIFIED", agentSig: input.agentSig, walletProof: input.walletProof, walletScheme: input.walletScheme, verifiedAt: new Date(),
  }).where(and(
    eq(concordiumWalletBindings.id, id),
    eq(concordiumWalletBindings.status, "PENDING"),
    sql`${concordiumWalletBindings.expiresAt} > now()`,
  )).returning();
  return row ?? null;
}

export async function bindingFor(agentKey: string, network: string) {
  return getDb().query.concordiumWalletBindings.findFirst({ where: and(eq(concordiumWalletBindings.agentKey, agentKey), eq(concordiumWalletBindings.network, network), eq(concordiumWalletBindings.status, "VERIFIED")) });
}

export async function revokeBinding(scope: TenantScope | null | undefined, id: string) {
  const row = await getDb().query.concordiumWalletBindings.findFirst({ where: eq(concordiumWalletBindings.id, id) });
  if (!row || !visibleTo(scope, row.orgId)) return null;
  const [updated] = await getDb().update(concordiumWalletBindings).set({ status: "REVOKED", revokedAt: new Date() }).where(and(eq(concordiumWalletBindings.id, id), eq(concordiumWalletBindings.status, "VERIFIED"))).returning();
  return updated ?? null;
}

// ---------------------------------------------------------------------------
// Direct-wallet roots and budget reservation
// ---------------------------------------------------------------------------

/**
 * Seal a root whose ceiling is Envelope policy, not a provider hold.
 *
 * `fundingMode: "direct-wallet"` and `authorizationId: null` are what make this distinct: the PayPal admission
 * path refuses such a root (it requires an authorization), so no chain payment can ever be treated as a capture,
 * and no promise can claim secured funds. The signed chain is verified here, exactly as it is everywhere else.
 */
export async function registerDirectWalletRoot(input: { chain: E.Envelope; principalName?: string; title?: string; orgId: string | null }) {
  const verdict = await E.verifyChain(input.chain);
  if (!verdict.ok) return { ok: false as const, problems: verdict.violations };
  const root = input.chain[0]!.body;
  if (input.chain.length !== 1) return { ok: false as const, problems: [{ code: "MALFORMED" as const, at: root.id, detail: "a direct-wallet root is sealed as one block; splits are announced separately" }] };
  if (!Number.isSafeInteger(root.caps.limit) || root.caps.limit <= 0 || root.caps.limit > E.MAX_MINOR) {
    return { ok: false as const, problems: [{ code: "MALFORMED" as const, at: root.id, detail: "the ceiling must be a positive whole number of minor units within the gateway's limit" }] };
  }
  const db = getDb();
  const existing = await db.query.roots.findFirst({ where: eq(roots.id, root.id) });
  if (existing) return { ok: true as const, root: existing, duplicate: true };
  const hash = await E.blockHash(input.chain[0]!);
  const created = await db.transaction(async (tx) => {
    const [row] = await tx.insert(roots).values({
      id: root.id, principal: root.issuer, orgId: input.orgId, principalName: (input.principalName ?? "Principal").slice(0, 80), title: (input.title ?? "Concordium envelope").slice(0, 120),
      currency: root.caps.currency, limitMinor: root.caps.limit, status: "ACTIVE", railProvider: "concordium", fundingMode: "direct-wallet",
    }).returning();
    await tx.insert(blocks).values({
      id: root.id, rootId: root.id, orgId: input.orgId, parentId: null, depth: 0, hash, holder: root.holder, holderLabel: root.holderLabel,
      caps: root.caps, raw: input.chain[0]!,
    }).onConflictDoNothing();
    return row!;
  });
  return { ok: true as const, root: created, duplicate: false };
}

export type ReservationResult = { ok: true; rootId: string; orgId: string | null } | { ok: false; reason: string; detail: string };

/**
 * Reserve the amount at every ancestor before anything is signed.
 *
 * The UPDATE carries the room condition as well as the read, so a concurrent reservation that gets in first makes
 * this one update fewer rows. Fewer rows than blocks means the transaction rolls back: no partial reservation.
 */
export async function reserveAuthority(input: { rootId: string; chainIds: string[]; amountMinor: number; currency: string }): Promise<ReservationResult> {
  const db = getDb();
  return db.transaction(async (tx): Promise<ReservationResult> => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${input.rootId}))`);
    const root = await tx.query.roots.findFirst({ where: eq(roots.id, input.rootId) });
    if (!root) return { ok: false, reason: "UNKNOWN_ROOT", detail: "this root envelope was never sealed with the gateway" };
    if (root.fundingMode !== "direct-wallet") return { ok: false, reason: "WRONG_FUNDING_MODE", detail: "this envelope is backed by a provider hold; pay it through the PayPal path" };
    if (root.status !== "ACTIVE") return { ok: false, reason: "REVOKED", detail: "the root envelope was closed by its owner" };
    const rows = await tx.select().from(blocks).where(inArray(blocks.id, input.chainIds));
    if (rows.length !== input.chainIds.length) return { ok: false, reason: "CHAIN_NOT_ON_RECORD", detail: "a block in this chain has not been announced to the gateway" };
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const id of input.chainIds) {
      const row = byId.get(id)!;
      if (row.revokedAt) return { ok: false, reason: "REVOKED", detail: `${row.holderLabel}'s envelope was revoked` };
      if (row.caps.currency !== input.currency) return { ok: false, reason: "WRONG_CURRENCY", detail: `this envelope is in ${row.caps.currency}, not ${input.currency}` };
      const left = row.caps.limit - row.spentMinor - row.reservedMinor;
      if (input.amountMinor > left) return { ok: false, reason: "OVER_ENVELOPE_LIMIT", detail: `${row.holderLabel} has ${left} minor units left of ${row.caps.limit}` };
    }
    const updated = await tx.update(blocks)
      .set({ reservedMinor: sql`${blocks.reservedMinor} + ${input.amountMinor}` })
      .where(and(
        inArray(blocks.id, input.chainIds),
        isNull(blocks.revokedAt),
        sql`${blocks.spentMinor} + ${blocks.reservedMinor} + ${input.amountMinor} <= (${blocks.caps} ->> 'limit')::bigint`,
      ))
      .returning({ id: blocks.id });
    if (updated.length !== input.chainIds.length) throw new Error("reservation raced another payment; nothing was reserved");
    return { ok: true, rootId: root.id, orgId: root.orgId };
  });
}

/** A verified failure releases the reservation exactly once; a duplicate release changes nothing. */
export async function releaseAuthority(paymentId: string, chainIds: string[], amountMinor: number, status: Extract<ConcordiumPaymentState, "FAILED" | "EXPIRED">) {
  const db = getDb();
  return db.transaction(async (tx) => {
    const [changed] = await tx.update(concordiumPayments).set({ status }).where(and(
      eq(concordiumPayments.id, paymentId),
      inArray(concordiumPayments.status, ["RESERVED", "AWAITING_SIGNATURE", "SUBMITTED", "VERIFYING", "IN_DOUBT"]),
    )).returning();
    if (!changed) return null;
    if (chainIds.length) await tx.update(blocks).set({ reservedMinor: sql`${blocks.reservedMinor} - ${amountMinor}` }).where(inArray(blocks.id, chainIds));
    return changed;
  });
}

/** Final settlement moves the reservation into spent, once. */
export async function settleAuthority(paymentId: string, chainIds: string[], amountMinor: number, extra: { transactionHash: string; payer: string | null; finality: string; receipt: Record<string, unknown> }) {
  const db = getDb();
  return db.transaction(async (tx) => {
    const [changed] = await tx.update(concordiumPayments).set({
      status: "FINALIZED", transactionHash: extra.transactionHash, payer: extra.payer, finality: extra.finality, receipt: extra.receipt, finalizedAt: new Date(),
    }).where(and(eq(concordiumPayments.id, paymentId), inArray(concordiumPayments.status, ["RESERVED", "AWAITING_SIGNATURE", "SUBMITTED", "VERIFYING", "IN_DOUBT"]))).returning();
    if (!changed) return null;
    if (chainIds.length) {
      await tx.update(blocks).set({ reservedMinor: sql`${blocks.reservedMinor} - ${amountMinor}`, spentMinor: sql`${blocks.spentMinor} + ${amountMinor}` }).where(inArray(blocks.id, chainIds));
    }
    return changed;
  });
}

// ---------------------------------------------------------------------------
// Payments
// ---------------------------------------------------------------------------

export type NewPayment = {
  orgId: string | null; direction: "buyer" | "merchant"; rootId: string | null; leafId: string | null; chainIds: string[];
  agentKey: string | null; account: string | null; network: string; assetId: string; assetSymbol: string; decimals: number;
  amountAtomic: string; amountMinor: number; recipient: string; resource: string;
  requirements: Record<string, unknown>; requirementsHash: string; intentHash: string | null; intent: Record<string, unknown> | null;
  status: ConcordiumPaymentState; problems?: Array<{ code: string; detail: string }>; expiresAt: Date | null;
};

export async function insertPayment(input: NewPayment) {
  const [row] = await getDb().insert(concordiumPayments).values({ id: newId("ccp"), ...input }).returning();
  return row!;
}

/**
 * Insert a merchant payment once per payload.
 *
 * Two requests that carry the same bytes may both finish their facilitator calls. The unique index on
 * `intent_hash` decides which one creates the record: the loser gets `duplicate` and must not release the
 * resource. That is the difference between a retry and a second delivery.
 */
export async function claimMerchantPayment(input: NewPayment & { intentHash: string }) {
  const [row] = await getDb().insert(concordiumPayments).values({ id: newId("ccp"), ...input })
    .onConflictDoNothing({ target: concordiumPayments.intentHash })
    .returning();
  if (row) return { row, duplicate: false as const };
  return { row: await paymentByIntentHash(input.intentHash), duplicate: true as const };
}

export async function paymentByIntentHash(hash: string) {
  return getDb().query.concordiumPayments.findFirst({ where: eq(concordiumPayments.intentHash, hash) });
}

export async function paymentById(id: string) {
  return getDb().query.concordiumPayments.findFirst({ where: eq(concordiumPayments.id, id) });
}

export async function paymentByTransaction(hash: string) {
  return getDb().query.concordiumPayments.findFirst({ where: eq(concordiumPayments.transactionHash, hash) });
}

export async function updatePayment(id: string, patch: Partial<typeof concordiumPayments.$inferInsert>) {
  const [row] = await getDb().update(concordiumPayments).set(patch).where(eq(concordiumPayments.id, id)).returning();
  return row ?? null;
}

/**
 * The signing gate over `concordium_payments`.
 *
 * The claim is one conditional UPDATE: `RESERVED` becomes `AWAITING_SIGNATURE` for exactly one arrival. A second
 * arrival updates nothing and is told `already`. `release` puts a failed attempt back to `RESERVED`, so a signing
 * service that was briefly unreachable can be tried again; a claim that produced a signature is never released.
 *
 * The network fact is the chain id the intent bound, which is how the requirement was written. The row stores the
 * network id, so it is mapped through the same configuration the intent was checked against.
 */
export function paymentSigningGate(env: Record<string, string | undefined> = process.env): SigningGate {
  return {
    async load(paymentId) {
      const row = await paymentById(paymentId);
      if (!row) return null;
      const network = readNetworkConfig({ ...env, ENVELOPE_CONCORDIUM_NETWORK: row.network === "concordium-mainnet" ? "mainnet" : "testnet" }).caip2;
      const facts: SigningFacts = {
        paymentId: row.id,
        intentHash: row.intentHash ?? "",
        status: row.status,
        expiresAt: row.expiresAt ? new Date(row.expiresAt).toISOString() : "",
        account: row.account ?? "",
        network,
        asset: row.assetId,
        amountAtomic: row.amountAtomic,
        recipient: row.recipient,
        resource: row.resource,
      };
      return facts;
    },
    async claim(facts) {
      const [claimed] = await getDb().update(concordiumPayments)
        .set({ status: "AWAITING_SIGNATURE" })
        .where(and(
          eq(concordiumPayments.id, facts.paymentId),
          eq(concordiumPayments.status, "RESERVED"),
          eq(concordiumPayments.intentHash, facts.intentHash),
          sql`${concordiumPayments.amountAtomic} = ${facts.amountAtomic}`,
          sql`${concordiumPayments.recipient} = ${facts.recipient}`,
        ))
        .returning({ id: concordiumPayments.id });
      if (claimed) return "claimed";
      const now = await paymentById(facts.paymentId);
      if (!now) return "unavailable";
      return now.status === "RESERVED" ? "unavailable" : "already";
    },
    async release(facts) {
      await getDb().update(concordiumPayments)
        .set({ status: "RESERVED" })
        .where(and(
          eq(concordiumPayments.id, facts.paymentId),
          eq(concordiumPayments.status, "AWAITING_SIGNATURE"),
          eq(concordiumPayments.intentHash, facts.intentHash),
        ));
    },
  };
}

export async function paymentsVisible(scope: TenantScope | null | undefined, limit = 50) {
  const rows = await getDb().select().from(concordiumPayments).orderBy(desc(concordiumPayments.createdAt)).limit(limit);
  return rows.filter((r) => visibleTo(scope, r.orgId));
}
