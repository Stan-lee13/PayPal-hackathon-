/**
 * Concordium x402 payments: the signed intent, the requirement comparison, the signer boundary and the
 * facilitator's outcomes.
 *
 * These are pure tests with real Ed25519 keys and real signed chains. No database, no wallet, no network: the
 * facilitator is scripted or given a failing fetch, which is exactly how "unavailable" must be proven.
 */
import { describe, expect, it, vi } from "vitest";
import { readNetworkConfig } from "../lib/concordium/config";
import { httpFacilitator, scriptedFacilitator } from "../lib/concordium/facilitator";
import { CONCORDIUM_INTENT_VERSION, intentKey, signConcordiumIntent, verifyConcordiumIntent, verifyIntentAgainstRequirement, type SignedConcordiumIntent } from "../lib/concordium/intent";
import { mockSigner, walletHandoffSigner } from "../lib/concordium/signer";
import { parsePaymentRequired, paymentRequiredBody, requirementsHash, type PaymentRequirements } from "../lib/concordium/x402";
import * as E from "../lib/envelope/core";

const NETWORK = readNetworkConfig({});
const RECIPIENT = "4merchanttestnet000000000000000000000";
const ACCOUNT = "4buyertestnet000000000000000000000000";
const RESOURCE = "/api/x402/market-data";

async function fixture() {
  const principal = await E.generateKeyPair();
  const agent = await E.generateKeyPair();
  const notAfter = new Date(Date.now() + 60 * 60_000).toISOString();
  const chain = await E.seal(principal, { publicKey: agent.publicKey, label: "Buyer" }, {
    currency: "CCD", limit: 5_000_000, perPayment: 2_000_000, payees: [`ccd:${RECIPIENT}`], purposes: ["data"], notAfter, splits: 1,
  });
  const requirement: PaymentRequirements = {
    scheme: "exact", network: NETWORK.caip2, asset: "ccd", payTo: RECIPIENT, maxAmountRequired: "250000", resource: RESOURCE, maxTimeoutSeconds: 120,
  };
  const signed = await signConcordiumIntent(chain, agent, NETWORK, requirement, {
    account: ACCOUNT, network: NETWORK.caip2, assetId: "ccd", recipient: RECIPIENT, amountAtomic: "250000", resource: RESOURCE, purpose: "data",
  });
  const binding = { agentKey: agent.publicKey, account: ACCOUNT, network: NETWORK.id };
  return { principal, agent, chain, requirement, signed, binding };
}

async function resign(agent: E.KeyPair, signed: SignedConcordiumIntent, patch: Record<string, unknown>): Promise<SignedConcordiumIntent> {
  const request = { ...signed.request, ...patch } as SignedConcordiumIntent["request"];
  return { ...signed, request, sig: await E.signDetached(agent.privateKey, CONCORDIUM_INTENT_VERSION, request) };
}

describe("signed Concordium payment intent", () => {
  it("verifies against the chain, the binding and the configured asset", async () => {
    const f = await fixture();
    const verdict = await verifyConcordiumIntent(f.signed, NETWORK, f.binding);
    expect(verdict.problems).toEqual([]);
    expect(verdict.ok).toBe(true);
    expect(verdict.amountMinor).toBe(25);
    expect(verdict.asset?.symbol).toBe("CCD");
    expect(verdict.principal).not.toBeNull();
    expect(f.signed.request.expiresAt > f.signed.request.at).toBe(true);
  });

  it("is one payment however often it is presented", async () => {
    const f = await fixture();
    expect(await intentKey(f.signed)).toBe(await intentKey(f.signed));
    const other = await resign(f.agent, f.signed, { nonce: E.randomId("n") });
    expect(await intentKey(other)).not.toBe(await intentKey(f.signed));
  });

  it("refuses a chain that belongs to another agent key", async () => {
    const f = await fixture();
    const stranger = await E.generateKeyPair();
    const signed = { ...f.signed, sig: await E.signDetached(stranger.privateKey, CONCORDIUM_INTENT_VERSION, f.signed.request) };
    const verdict = await verifyConcordiumIntent(signed, NETWORK, f.binding);
    expect(verdict.ok).toBe(false);
    expect(verdict.problems.map((p) => p.code)).toContain("BAD_SIGNATURE");
  });

  it("refuses an account that no challenge bound", async () => {
    const f = await fixture();
    const none = await verifyConcordiumIntent(f.signed, NETWORK, null);
    expect(none.problems.map((p) => p.code)).toContain("ACCOUNT_NOT_BOUND");
    const wrong = await verifyConcordiumIntent(f.signed, NETWORK, { ...f.binding, account: "4otheraccount000000000000000000000000" });
    expect(wrong.problems.map((p) => p.code)).toContain("ACCOUNT_NOT_BOUND");
    const otherNetwork = await verifyConcordiumIntent(f.signed, NETWORK, { ...f.binding, network: "concordium-mainnet" });
    expect(otherNetwork.problems.map((p) => p.code)).toContain("BINDING_NETWORK_MISMATCH");
  });

  it("refuses the wrong network", async () => {
    const f = await fixture();
    const signed = await resign(f.agent, f.signed, { network: "ccd:mainnet" });
    const verdict = await verifyConcordiumIntent(signed, NETWORK, f.binding);
    expect(verdict.problems.map((p) => p.code)).toContain("WRONG_NETWORK");
  });

  it("refuses an amount that cannot be expressed exactly in the envelope's minor units", async () => {
    const f = await fixture();
    const signed = await resign(f.agent, f.signed, { amountAtomic: "250001" });
    const verdict = await verifyConcordiumIntent(signed, NETWORK, f.binding);
    expect(verdict.problems.map((p) => p.code)).toContain("AMOUNT_NOT_EXACT");
  });

  it("refuses an amount over the per-payment cap, and one over the envelope's currency", async () => {
    const f = await fixture();
    const tooMuch = await resign(f.agent, f.signed, { amountAtomic: "30000000000" });
    const over = await verifyConcordiumIntent(tooMuch, NETWORK, f.binding);
    expect(over.problems.map((p) => p.code)).toContain("OVER_PER_PAYMENT");

    const asset = await resign(f.agent, f.signed, { asset: "gold", symbol: "XAU", decimals: 6 });
    const wrong = await verifyConcordiumIntent(asset, NETWORK, f.binding);
    expect(wrong.problems.map((p) => p.code)).toContain("UNKNOWN_ASSET");
  });

  it("refuses a payee that is not the recipient", async () => {
    const f = await fixture();
    // Changing only the recipient breaks the binding between the intent and the payment.
    const recipient = await resign(f.agent, f.signed, { recipient: "4someoneelse000000000000000000000000" });
    expect((await verifyConcordiumIntent(recipient, NETWORK, f.binding)).problems.map((p) => p.code)).toContain("PAYEE_NOT_BOUND");
    // Changing both keeps the two consistent, so the envelope's own payee list is what refuses it.
    const both = await resign(f.agent, f.signed, { recipient: "4someoneelse000000000000000000000000", payee: "ccd:4someoneelse000000000000000000000000" });
    expect((await verifyConcordiumIntent(both, NETWORK, f.binding)).problems.map((p) => p.code)).toContain("PAYEE_NOT_ALLOWED");
  });

  it("refuses an expired intent and a stale one", async () => {
    const f = await fixture();
    const expired = await resign(f.agent, f.signed, { expiresAt: new Date(Date.now() - 1000).toISOString() });
    expect((await verifyConcordiumIntent(expired, NETWORK, f.binding)).problems.map((p) => p.code)).toContain("INTENT_EXPIRED");
    const stale = await resign(f.agent, f.signed, { at: new Date(Date.now() - 30 * 60_000).toISOString() });
    expect((await verifyConcordiumIntent(stale, NETWORK, f.binding)).problems.map((p) => p.code)).toContain("STALE_INTENT");
  });

  it("refuses a purpose the envelope does not allow", async () => {
    const f = await fixture();
    const signed = await resign(f.agent, f.signed, { purpose: "gambling" });
    expect((await verifyConcordiumIntent(signed, NETWORK, f.binding)).problems.map((p) => p.code)).toContain("PURPOSE_NOT_ALLOWED");
  });
});

describe("merchant requirements against a signed intent", () => {
  it("passes only for the exact requirement the intent committed to", async () => {
    const f = await fixture();
    const hash = await requirementsHash(f.requirement);
    expect(hash).toBe(f.signed.request.requirementsHash);
    expect(verifyIntentAgainstRequirement(f.signed, f.requirement, hash)).toEqual([]);
  });

  it("catches a merchant that changes the payee", async () => {
    const f = await fixture();
    const changed = { ...f.requirement, payTo: "4attackeraccount0000000000000000000000" };
    const problems = verifyIntentAgainstRequirement(f.signed, changed, await requirementsHash(changed));
    expect(problems.map((p) => p.code)).toEqual(expect.arrayContaining(["RECIPIENT_MISMATCH", "REQUIREMENTS_CHANGED"]));
  });

  it("catches a changed amount, asset, network or resource", async () => {
    const f = await fixture();
    const cases: Array<[Partial<PaymentRequirements>, string]> = [
      [{ maxAmountRequired: "999999" }, "AMOUNT_MISMATCH"],
      [{ asset: "gold" }, "ASSET_MISMATCH"],
      [{ network: "ccd:mainnet" }, "NETWORK_MISMATCH"],
      [{ resource: "/api/x402/other" }, "RESOURCE_MISMATCH"],
    ];
    for (const [patch, code] of cases) {
      const changed = { ...f.requirement, ...patch };
      expect(verifyIntentAgainstRequirement(f.signed, changed, await requirementsHash(changed)).map((p) => p.code)).toContain(code);
    }
  });

  it("refuses an old requirement re-presented with a matching hash", async () => {
    const f = await fixture();
    const hash = await requirementsHash(f.requirement);
    const changed = { ...f.requirement, payTo: "4attackeraccount0000000000000000000000" };
    // Same hash, different object: the field comparison still refuses it.
    expect(verifyIntentAgainstRequirement(f.signed, changed, hash).map((p) => p.code)).toContain("RECIPIENT_MISMATCH");
  });
});

describe("x402 requirements", () => {
  it("accepts a well-formed body and refuses a malformed one", () => {
    const good = parsePaymentRequired(paymentRequiredBody([{ scheme: "exact", network: NETWORK.caip2, asset: "ccd", payTo: RECIPIENT, maxAmountRequired: "250000", resource: RESOURCE }]));
    expect(good.requirements).toHaveLength(1);
    expect(parsePaymentRequired({ x402Version: 1, accepts: [] }).problems[0]?.field).toBe("accepts");
    expect(parsePaymentRequired({ x402Version: 99, accepts: [] }).problems[0]?.field).toBe("x402Version");
    expect(parsePaymentRequired({ x402Version: 1, accepts: [{ scheme: "upto", network: "x", asset: "ccd", payTo: "y", maxAmountRequired: "1", resource: "/r" }] }).problems.map((p) => p.field)).toContain("accepts[0].scheme");
    expect(parsePaymentRequired({ x402Version: 1, accepts: [{ scheme: "exact", network: "x", asset: "ccd", payTo: "y", maxAmountRequired: 1, resource: "/r" }] }).problems.map((p) => p.field)).toContain("accepts[0].maxAmountRequired");
    expect(parsePaymentRequired({ x402Version: 1, accepts: [{ scheme: "exact", network: "x", asset: "ccd", payTo: "y", maxAmountRequired: "1.5", resource: "/r" }] }).problems).toHaveLength(1);
  });
});

describe("the signer boundary", () => {
  it("hands a proposal to the owner's wallet and signs nothing", async () => {
    const result = await walletHandoffSigner.sign({ domain: CONCORDIUM_INTENT_VERSION, payload: { a: 1 }, summary: { paymentId: "p", network: NETWORK.caip2, asset: "ccd", amountAtomic: "250000", recipient: RECIPIENT, resource: RESOURCE } });
    expect(result.status).toBe("proposal");
    expect(JSON.stringify(result)).not.toContain("signature");
  });

  it("lets a mock sign only outside production", async () => {
    const signer = mockSigner(async (domain, payload) => `${domain}:${E.canonical(payload)}`, "mock-key");
    const request = { domain: CONCORDIUM_INTENT_VERSION, payload: { a: 1 }, summary: { paymentId: "p", network: NETWORK.caip2, asset: "ccd", amountAtomic: "250000", recipient: RECIPIENT, resource: RESOURCE } };
    expect((await signer.sign(request)).status).toBe("signed");
    vi.stubEnv("NODE_ENV", "production");
    try {
      expect((await signer.sign(request)).status).toBe("refused");
      expect(signer.available()).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("the facilitator", () => {
  it("reports a scripted answer as it is, and never upgrades one", async () => {
    const f = scriptedFacilitator({
      verify: { status: "verified", payer: ACCOUNT, transaction: null },
      settle: { status: "settled", transaction: "tx1", finality: "pending", payer: ACCOUNT },
      status: { status: "pending", transaction: "tx1" },
    });
    expect((await f.verify({ requirements: {} as PaymentRequirements, payload: {} })).status).toBe("verified");
    expect((await f.settle({ requirements: {} as PaymentRequirements, payload: {} })).status).toBe("settled");
    expect((await f.status("tx1")).status).toBe("pending");
  });

  it("treats an unreachable facilitator as unavailable and unknown settlement as in_doubt", async () => {
    const down = (async () => { throw new Error("connect refused"); }) as unknown as typeof fetch;
    const f = httpFacilitator("https://facilitator.example", down);
    const req = { scheme: "exact", network: NETWORK.caip2, asset: "ccd", payTo: RECIPIENT, maxAmountRequired: "250000", resource: RESOURCE } as PaymentRequirements;
    expect((await f.verify({ requirements: req, payload: {} })).status).toBe("unavailable");
    expect((await f.settle({ requirements: req, payload: {} })).status).toBe("in_doubt");
    expect((await f.status("tx1")).status).toBe("unavailable");
  });

  it("refuses an answer it does not understand, and a success with no transaction", async () => {
    const weird = (async () => new Response(JSON.stringify({ ok: "maybe" }), { status: 200 })) as unknown as typeof fetch;
    const f = httpFacilitator("https://facilitator.example", weird);
    const req = { scheme: "exact", network: NETWORK.caip2, asset: "ccd", payTo: RECIPIENT, maxAmountRequired: "250000", resource: RESOURCE } as PaymentRequirements;
    expect((await f.verify({ requirements: req, payload: {} })).status).toBe("unavailable");
    const noTx = (async () => new Response(JSON.stringify({ success: true }), { status: 200 })) as unknown as typeof fetch;
    expect((await httpFacilitator("https://facilitator.example", noTx).settle({ requirements: req, payload: {} })).status).toBe("in_doubt");
  });
});
