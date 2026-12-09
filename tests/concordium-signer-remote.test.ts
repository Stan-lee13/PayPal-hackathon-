/**
 * The remote signing service, and the policy gate that must stand in front of it.
 *
 * The tests here are about two facts: a signing service is asked only for a payment this gateway recorded, and it
 * is asked once. Everything else about the service (which key, which host) is the deployment's business.
 */
import { describe, expect, it } from "vitest";
import { capabilities, readConfig, readSignerMode } from "../lib/concordium/config";
import { httpRawSigner, remoteSigner } from "../lib/concordium/remote-signer";
import { signerFor } from "../lib/concordium/signer";
import type { SignerRequest } from "../lib/concordium/signer";
import type { SigningFacts, SigningGate } from "../lib/concordium/authorization";

const NOW = new Date("2026-12-09T12:00:00.000Z");
const FACILITATOR = "https://facilitator.example/x402";
const SIGNER_URL = "https://signer.example/sign";

const facts: SigningFacts = {
  paymentId: "ccp_1",
  intentHash: "b".repeat(64),
  status: "RESERVED",
  expiresAt: new Date(NOW.getTime() + 60_000).toISOString(),
  account: "4buyeraccount0000000000000000000000000",
  network: "ccd:4221332d34e1694168c2a0c0b3fd0f27",
  asset: "ccd",
  amountAtomic: "250000",
  recipient: "4C6haY5cSTm3ADfYinJn27VZWhuwVW35LS1uYnaBM1cKiGtt2T",
  resource: "/api/x402/market-data",
};

const request: SignerRequest = {
  domain: "envelope-concordium-payment/1",
  payload: { nonce: "n_1" },
  summary: { paymentId: "ccp_1", network: facts.network, asset: facts.asset, amountAtomic: facts.amountAtomic, recipient: facts.recipient, resource: facts.resource },
};

/** A fetch that records its calls and answers with a fixed status and body. */
function fakeFetch(status: number, body: unknown) {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const impl = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) };
  }) as unknown as typeof fetch;
  return { impl, calls };
}

function memGate(overrides: Partial<SigningFacts> = {}) {
  let claimed = false;
  const calls: string[] = [];
  const gate: SigningGate = {
    async load() { calls.push("load"); return { ...facts, ...overrides }; },
    async claim() { calls.push("claim"); if (claimed) return "already"; claimed = true; return "claimed"; },
    async release() { calls.push("release"); claimed = false; },
  };
  return { gate, calls };
}

describe("readSignerMode", () => {
  it("accepts a remote signer only with an http address", () => {
    expect(readSignerMode({ ENVELOPE_CONCORDIUM_SIGNER: "remote", ENVELOPE_CONCORDIUM_SIGNER_URL: SIGNER_URL })).toBe("remote");
    expect(readSignerMode({ ENVELOPE_CONCORDIUM_SIGNER: "remote" })).toBe("none");
    expect(readSignerMode({ ENVELOPE_CONCORDIUM_SIGNER: "remote", ENVELOPE_CONCORDIUM_SIGNER_URL: "ftp://signer.example" })).toBe("none");
    expect(readSignerMode({ ENVELOPE_CONCORDIUM_SIGNER: "remote", ENVELOPE_CONCORDIUM_SIGNER_URL: "  " })).toBe("none");
  });

  it("reports x402 support for a remote signer, and not for a wallet handoff", () => {
    const remote = capabilities(readConfig({ ENVELOPE_CONCORDIUM_FACILITATOR: FACILITATOR, ENVELOPE_CONCORDIUM_SIGNER: "remote", ENVELOPE_CONCORDIUM_SIGNER_URL: SIGNER_URL }));
    expect(remote.signer).toBe("remote");
    expect(remote.policyGatedSigner).toBe(true);
    expect(remote.proposalOnly).toBe(false);
    expect(remote.completesPayment).toBe(true);
    expect(remote.x402Support).toBe(true);

    const handoff = capabilities(readConfig({ ENVELOPE_CONCORDIUM_FACILITATOR: FACILITATOR, ENVELOPE_CONCORDIUM_SIGNER: "wallet-handoff" }));
    expect(handoff.policyGatedSigner).toBe(false);
    expect(handoff.proposalOnly).toBe(true);
    expect(handoff.x402Support).toBe(false);
  });

  it("claims nothing when the signer is remote but no address is set", () => {
    const c = capabilities(readConfig({ ENVELOPE_CONCORDIUM_FACILITATOR: FACILITATOR, ENVELOPE_CONCORDIUM_SIGNER: "remote" }));
    expect(c.signer).toBe("none");
    expect(c.completesPayment).toBe(false);
    expect(c.x402Support).toBe(false);
  });
});

describe("httpRawSigner", () => {
  it("posts the exact request and returns the signature it is given", async () => {
    const { impl, calls } = fakeFetch(200, { signature: "sig-1", scheme: "concordium-ed25519", publicKey: "pk-1" });
    const raw = httpRawSigner(SIGNER_URL, impl);
    await expect(raw(request)).resolves.toEqual({ signature: "sig-1", scheme: "concordium-ed25519", publicKey: "pk-1" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(SIGNER_URL);
    const body = JSON.parse(String(calls[0]!.init!.body));
    expect(body).toEqual({ domain: request.domain, payload: request.payload, summary: request.summary });
  });

  it("throws, and so signs nothing, on an HTTP error or an answer that is not a signature", async () => {
    await expect(httpRawSigner(SIGNER_URL, fakeFetch(500, { error: "boom" }).impl)(request)).rejects.toThrow(/HTTP 500/);
    await expect(httpRawSigner(SIGNER_URL, fakeFetch(200, { scheme: "x" }).impl)(request)).rejects.toThrow(/no signature/);
    await expect(httpRawSigner(SIGNER_URL, fakeFetch(200, { signature: "sig", scheme: "" }).impl)(request)).rejects.toThrow(/no scheme/);
    await expect(httpRawSigner(SIGNER_URL, fakeFetch(200, { signature: "   ", scheme: "x" }).impl)(request)).rejects.toThrow(/no signature/);
  });

  it("throws when the service cannot be reached", async () => {
    const impl = (async () => { throw new Error("connect ECONNREFUSED"); }) as unknown as typeof fetch;
    await expect(httpRawSigner(SIGNER_URL, impl)(request)).rejects.toThrow(/could not be reached/);
  });
});

describe("remoteSigner", () => {
  it("checks, claims, then signs once; a second ask is refused without another call", async () => {
    const { gate, calls } = memGate();
    const { impl, calls: posted } = fakeFetch(200, { signature: "sig-1", scheme: "concordium-ed25519", publicKey: null });
    const signer = remoteSigner({ url: SIGNER_URL, gate, fetchImpl: impl, now: () => NOW });

    const first = await signer.sign(request);
    expect(first.status).toBe("signed");
    expect(calls).toEqual(["load", "claim"]);
    expect(posted).toHaveLength(1);

    const second = await signer.sign(request);
    expect(second.status).toBe("refused");
    expect(second.status === "refused" && second.reason).toContain("ALREADY_SIGNED");
    expect(posted).toHaveLength(1);
  });

  it("refuses a payment whose recorded amount is not the amount shown, and asks the service for nothing", async () => {
    const { gate } = memGate({ amountAtomic: "999999" });
    const { impl, calls: posted } = fakeFetch(200, { signature: "sig", scheme: "x" });
    const signer = remoteSigner({ url: SIGNER_URL, gate, fetchImpl: impl, now: () => NOW });
    const result = await signer.sign(request);
    expect(result.status).toBe("refused");
    expect(result.status === "refused" && result.reason).toContain("SUMMARY_MISMATCH");
    expect(posted).toHaveLength(0);
  });

  it("gives the claim back when the service fails, so the payment can be tried again", async () => {
    const { gate, calls } = memGate();
    const failing = (async () => ({ ok: false, status: 503, json: async () => ({}) })) as unknown as typeof fetch;
    const signer = remoteSigner({ url: SIGNER_URL, gate, fetchImpl: failing, now: () => NOW });
    const result = await signer.sign(request);
    expect(result.status).toBe("refused");
    expect(calls).toEqual(["load", "claim", "release"]);
  });

  it("answers a check without claiming or signing", async () => {
    const { gate, calls } = memGate();
    const { impl, calls: posted } = fakeFetch(200, { signature: "sig", scheme: "x" });
    const signer = remoteSigner({ url: SIGNER_URL, gate, fetchImpl: impl, now: () => NOW });
    await expect(signer.check(request)).resolves.toEqual([]);
    expect(calls).toEqual(["load"]);
    expect(posted).toHaveLength(0);
  });
});

describe("signerFor with a remote signer", () => {
  it("refuses without an address, and refuses without a gate", async () => {
    // Through the environment, a remote signer with no address is already reported as `none`.
    const fromEnv = readConfig({ ENVELOPE_CONCORDIUM_SIGNER: "remote" });
    expect(fromEnv.signer).toBe("none");
    const a = await signerFor(fromEnv).sign(request);
    expect(a.status).toBe("refused");

    // A configuration built by hand still cannot sign without an address: the signer says why.
    const handBuilt = { ...fromEnv, signer: "remote" as const };
    const b = await signerFor(handBuilt).sign(request);
    expect(b.status === "refused" && b.reason).toContain("SIGNER_URL");

    const ungated = signerFor(readConfig({ ENVELOPE_CONCORDIUM_SIGNER: "remote", ENVELOPE_CONCORDIUM_SIGNER_URL: SIGNER_URL }));
    const c = await ungated.sign(request);
    expect(c.status === "refused" && c.reason).toContain("signing gate");
  });

  it("uses the gate when one is given", async () => {
    const config = readConfig({ ENVELOPE_CONCORDIUM_SIGNER: "remote", ENVELOPE_CONCORDIUM_SIGNER_URL: SIGNER_URL });
    const { gate } = memGate({ status: "FINALIZED" });
    const signer = signerFor(config, gate);
    expect(signer.kind).toBe("remote");
    const result = await signer.sign(request);
    expect(result.status).toBe("refused");
    expect(result.status === "refused" && result.reason).toContain("PAYMENT_NOT_PAYABLE");
  });

  it("keeps the wallet handoff as the default, with no gate", async () => {
    const signer = signerFor(readConfig({ ENVELOPE_CONCORDIUM_SIGNER: "wallet-handoff" }), memGate().gate);
    expect(signer.kind).toBe("wallet-handoff");
    expect((await signer.sign(request)).status).toBe("proposal");
  });
});
