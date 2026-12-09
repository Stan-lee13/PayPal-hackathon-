/**
 * The policy gate in front of a signing key.
 *
 * The point of these tests is the order: authorize, then claim, then sign. A signer that signs first and asks
 * later cannot be told apart from a wallet with no policy at all.
 */
import { describe, expect, it } from "vitest";
import { authorizeSigning, policyGatedSigner, type SigningFacts, type SigningGate } from "../lib/concordium/authorization";
import type { SignerRequest } from "../lib/concordium/signer";

const NOW = new Date("2026-12-09T12:00:00.000Z");

const facts: SigningFacts = {
  paymentId: "ccp_1",
  intentHash: "a".repeat(64),
  status: "RESERVED",
  expiresAt: new Date(NOW.getTime() + 60_000).toISOString(),
  account: "4buyeraccount0000000000000000000000000",
  network: "ccd:testnet",
  asset: "ccd",
  amountAtomic: "250000",
  recipient: "4merchant0000000000000000000000000000",
  resource: "/api/x402/market-data",
};

const request: SignerRequest = {
  domain: "envelope-concordium-payment/1",
  payload: { nonce: "n_1" },
  summary: { paymentId: "ccp_1", network: facts.network, asset: facts.asset, amountAtomic: facts.amountAtomic, recipient: facts.recipient, resource: facts.resource },
};

function gate(overrides: Partial<SigningFacts> | null = {}, claim: "claimed" | "already" | "unavailable" = "claimed") {
  const calls: string[] = [];
  const g: SigningGate = {
    async load(id) {
      calls.push(`load:${id}`);
      if (overrides === null) return null;
      return { ...facts, ...overrides };
    },
    async claim() { calls.push("claim"); return claim; },
    async release() { calls.push("release"); },
  };
  return { g, calls };
}

describe("authorizeSigning", () => {
  it("allows exactly a reserved, unexpired payment whose recorded fields match the summary", () => {
    expect(authorizeSigning({ facts, summary: request.summary, claimed: false, now: NOW })).toEqual([]);
  });

  it("refuses a payment that is not payable", () => {
    expect(authorizeSigning({ facts: { ...facts, status: "FAILED" }, summary: request.summary, claimed: false, now: NOW }).map((r) => r.code)).toContain("PAYMENT_NOT_PAYABLE");
    expect(authorizeSigning({ facts: { ...facts, status: "FINALIZED" }, summary: request.summary, claimed: false, now: NOW }).map((r) => r.code)).toContain("PAYMENT_NOT_PAYABLE");
  });

  it("refuses a second signing of the same payment", () => {
    expect(authorizeSigning({ facts, summary: request.summary, claimed: true, now: NOW }).map((r) => r.code)).toContain("ALREADY_SIGNED");
  });

  it("refuses an expired intent, and one whose expiry does not parse", () => {
    expect(authorizeSigning({ facts: { ...facts, expiresAt: new Date(NOW.getTime() - 1).toISOString() }, summary: request.summary, claimed: false, now: NOW }).map((r) => r.code)).toContain("INTENT_EXPIRED");
    expect(authorizeSigning({ facts: { ...facts, expiresAt: "not a time" }, summary: request.summary, claimed: false, now: NOW }).map((r) => r.code)).toContain("INTENT_EXPIRED");
  });

  it("refuses a summary that differs from the record, on every bound field", () => {
    const cases: Array<[keyof SignerRequest["summary"], string, string]> = [
      ["network", "ccd:mainnet", "SUMMARY_MISMATCH"],
      ["asset", "gold", "SUMMARY_MISMATCH"],
      ["amountAtomic", "999999999", "SUMMARY_MISMATCH"],
      ["recipient", "4attacker0000000000000000000000000000", "SUMMARY_MISMATCH"],
      ["resource", "/api/x402/other", "SUMMARY_MISMATCH"],
      ["paymentId", "ccp_2", "PAYMENT_MISMATCH"],
    ];
    for (const [field, value, code] of cases) {
      const summary = { ...request.summary, [field]: value };
      expect(authorizeSigning({ facts, summary, claimed: false, now: NOW }).map((r) => r.code), field).toContain(code);
    }
  });

  it("refuses a payment with no recorded intent hash", () => {
    expect(authorizeSigning({ facts: { ...facts, intentHash: "" }, summary: request.summary, claimed: false, now: NOW }).map((r) => r.code)).toContain("INTENT_NOT_RECORDED");
  });

  it("refuses a payment that does not exist", () => {
    expect(authorizeSigning({ facts: null, summary: request.summary, claimed: false, now: NOW }).map((r) => r.code)).toEqual(["PAYMENT_NOT_FOUND"]);
  });
});

describe("policyGatedSigner", () => {
  it("claims once and then signs", async () => {
    const { g, calls } = gate();
    let signed = 0;
    const signer = policyGatedSigner({ id: "remote", gate: g, raw: async () => { signed++; return { signature: "sig", scheme: "concordium-ed25519", publicKey: "pk" }; }, now: () => NOW });
    const result = await signer.sign(request);
    expect(result).toEqual({ status: "signed", scheme: "concordium-ed25519", signature: "sig", publicKey: "pk" });
    expect(signed).toBe(1);
    expect(calls).toEqual(["load:ccp_1", "claim"]);
  });

  it("does not sign twice", async () => {
    const { g } = gate({}, "already");
    let signed = 0;
    const signer = policyGatedSigner({ id: "remote", gate: g, raw: async () => { signed++; return { signature: "sig", scheme: "x", publicKey: null }; }, now: () => NOW });
    const result = await signer.sign(request);
    expect(result.status).toBe("refused");
    expect(signed).toBe(0);
  });

  it("does not sign an expired payment, and takes no claim", async () => {
    const { g, calls } = gate({ expiresAt: new Date(NOW.getTime() - 1000).toISOString() });
    let signed = 0;
    const signer = policyGatedSigner({ id: "remote", gate: g, raw: async () => { signed++; return { signature: "sig", scheme: "x", publicKey: null }; }, now: () => NOW });
    const result = await signer.sign(request);
    expect(result.status).toBe("refused");
    expect(signed).toBe(0);
    expect(calls).not.toContain("claim");
  });

  it("does not sign when the summary was changed, and takes no claim", async () => {
    const { g, calls } = gate({ amountAtomic: "250000" });
    let signed = 0;
    const signer = policyGatedSigner({ id: "remote", gate: g, raw: async () => { signed++; return { signature: "sig", scheme: "x", publicKey: null }; }, now: () => NOW });
    const result = await signer.sign({ ...request, summary: { ...request.summary, recipient: "4attacker0000000000000000000000000000" } });
    expect(result.status).toBe("refused");
    expect(signed).toBe(0);
    expect(calls).not.toContain("claim");
  });

  it("refuses when the claim cannot be made", async () => {
    const { g } = gate({}, "unavailable");
    let signed = 0;
    const signer = policyGatedSigner({ id: "remote", gate: g, raw: async () => { signed++; return { signature: "sig", scheme: "x", publicKey: null }; }, now: () => NOW });
    expect((await signer.sign(request)).status).toBe("refused");
    expect(signed).toBe(0);
  });

  it("refuses when the payment is unknown", async () => {
    const { g } = gate(null);
    const signer = policyGatedSigner({ id: "remote", gate: g, raw: async () => ({ signature: "sig", scheme: "x", publicKey: null }), now: () => NOW });
    const result = await signer.sign(request);
    expect(result.status).toBe("refused");
    expect(JSON.stringify(result)).toContain("PAYMENT_NOT_FOUND");
  });

  it("gives the claim back when the raw signer fails", async () => {
    const { g, calls } = gate();
    const signer = policyGatedSigner({ id: "remote", gate: g, raw: async () => { throw new Error("HSM offline"); }, now: () => NOW });
    const result = await signer.sign(request);
    expect(result.status).toBe("refused");
    expect(JSON.stringify(result)).toContain("HSM offline");
    expect(calls).toContain("release");
  });

  it("checks without claiming or signing", async () => {
    const { g, calls } = gate();
    let signed = 0;
    const signer = policyGatedSigner({ id: "remote", gate: g, raw: async () => { signed++; return { signature: "sig", scheme: "x", publicKey: null }; }, now: () => NOW });
    expect(await signer.check(request)).toEqual([]);
    expect(await signer.check({ ...request, summary: { ...request.summary, amountAtomic: "1" } })).not.toEqual([]);
    expect(signed).toBe(0);
    expect(calls).not.toContain("claim");
  });
});
