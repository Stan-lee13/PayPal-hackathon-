/**
 * Concordium identity: the Agent Card, the badge check, and the wallet binding.
 *
 * These are pure tests. They need no database, no network and no wallet: the registry and the card fetch are
 * injected, which is the point of the modules — a verification that cannot be reached reports `unavailable`,
 * and that is testable without a Concordium node.
 */
import { describe, expect, it } from "vitest";
import { buildAgentCard, cardBytes, cardHash, verifyCardBytes, type AgentCard } from "../lib/concordium/agent-card";
import { verifyBadge, type RegistryLookup } from "../lib/concordium/badge";
import { challengeExpired, createBindingChallenge, verifyChallengeSignature, verifyWalletProof } from "../lib/concordium/challenge";
import { atomicToMinorExact, minorToAtomic, parsePltList, readNetworkConfig } from "../lib/concordium/config";
import * as E from "../lib/envelope/core";

const KEY = "A".repeat(43);
const ACCOUNT = "4agenttestnetaccount0000000000000000000";
const OTHER_KEY = "B".repeat(43);
const MAINNET = readNetworkConfig({ ENVELOPE_CONCORDIUM_NETWORK: "mainnet" });
const TESTNET = readNetworkConfig({});
const REGISTRY = MAINNET.registry.cis8004!;

async function aCard(overrides: { badge?: boolean; identity?: boolean } = {}) {
  const card = buildAgentCard({
    agentKey: KEY,
    label: "Data buyer",
    url: "https://gateway.example/api/agents/" + KEY + "/card",
    profileUrl: "https://gateway.example/api/agents/" + KEY,
    x402Support: true,
    identity: overrides.identity === false ? null : { scheme: "envelope-ed25519", agentKey: KEY, concordiumAccount: ACCOUNT, network: MAINNET.id, bindingId: "bind_test", proves: "Two signatures over one challenge." },
    badge: overrides.badge === false ? null : { registry: REGISTRY, tokenId: "7", network: MAINNET.id, metadataHash: "0".repeat(64), status: "Active" },
  });
  return card;
}

function readerFor(entry: RegistryLookup): (args: { network: string; registry: string; tokenId: string }) => Promise<RegistryLookup> {
  return async () => entry;
}

describe("Agent Card", () => {
  it("publishes only curated public fields", async () => {
    const card = await aCard();
    const text = cardBytes(card);
    for (const forbidden of ["balance", "orgId", "org_id", "limitMinor", "captureId", "member"]) expect(text).not.toContain(forbidden);
    expect(card.name).toBe("Data buyer");
    expect(card.active).toBe(true);
    expect(card.capabilities.x402Support).toBe(true);
    expect(card.registrations).toEqual([{ agentId: "7", agentRegistry: REGISTRY }]);
  });

  it("hashes exactly the bytes it serves, and nothing else", async () => {
    const card = await aCard();
    const bytes = cardBytes(card);
    const hash = await cardHash(card);
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
    expect(await verifyCardBytes(bytes, hash)).toBe(true);
    expect(await verifyCardBytes(bytes + " ", hash)).toBe(false);
    expect(await verifyCardBytes(JSON.stringify(JSON.parse(bytes), null, 2), hash)).toBe(false);
  });

  it("keeps x402Support false unless the deployment says it works", async () => {
    const card = buildAgentCard({ agentKey: KEY, label: "No payments", url: "https://x/card", profileUrl: "https://x", x402Support: false });
    expect(card.capabilities.x402Support).toBe(false);
  });
});

describe("badge verification", () => {
  const base = async () => {
    const card = await aCard();
    const bytes = cardBytes(card);
    const hash = await cardHash(card);
    return { bytes, hash };
  };

  it("is valid for an active record whose card hashes to the anchored value", async () => {
    const { bytes, hash } = await base();
    const verdict = await verifyBadge({
      network: MAINNET, registry: REGISTRY, tokenId: "7",
      reader: readerFor({ status: "found", entry: { tokenId: "7", active: true, owner: ACCOUNT, agentUri: "https://gateway.example/api/agents/" + KEY + "/card", metadataHash: hash, agentWallet: null } }),
      fetchCard: async () => bytes,
      expectedAgentKey: KEY,
    });
    expect(verdict.status).toBe("valid");
    expect(verdict.owner).toBe(ACCOUNT);
    expect(verdict.agentKey).toBe(KEY);
  });

  it("is revoked when the registry record is not Active", async () => {
    const { bytes, hash } = await base();
    const verdict = await verifyBadge({ network: MAINNET, registry: REGISTRY, tokenId: "7", reader: readerFor({ status: "found", entry: { tokenId: "7", active: false, owner: ACCOUNT, agentUri: "https://x", metadataHash: hash, agentWallet: null } }), fetchCard: async () => bytes });
    expect(verdict.status).toBe("revoked");
  });

  it("is hash_mismatch when the served card is not the anchored one", async () => {
    const { bytes, hash } = await base();
    const verdict = await verifyBadge({ network: MAINNET, registry: REGISTRY, tokenId: "7", reader: readerFor({ status: "found", entry: { tokenId: "7", active: true, owner: ACCOUNT, agentUri: "https://x", metadataHash: hash, agentWallet: null } }), fetchCard: async () => bytes.replace("Data buyer", "Data buyer ") });
    expect(verdict.status).toBe("hash_mismatch");
  });

  it("refuses a registry this gateway does not trust", async () => {
    const { bytes, hash } = await base();
    const verdict = await verifyBadge({ network: MAINNET, registry: "9999", tokenId: "7", reader: readerFor({ status: "found", entry: { tokenId: "7", active: true, owner: ACCOUNT, agentUri: "https://x", metadataHash: hash, agentWallet: null } }), fetchCard: async () => bytes });
    expect(verdict.status).toBe("invalid_registry");
  });

  it("refuses a network with no configured registry instead of guessing one", async () => {
    const verdict = await verifyBadge({ network: TESTNET, registry: "", tokenId: "7", reader: null, fetchCard: async () => null });
    expect(verdict.status).toBe("unsupported_network");
    expect(TESTNET.registry.cis8004).toBeNull();
  });

  it("is unavailable, never valid, when the registry cannot be read", async () => {
    const unreachable = await verifyBadge({ network: MAINNET, registry: REGISTRY, tokenId: "7", reader: null, fetchCard: async () => null });
    expect(unreachable.status).toBe("unavailable");
    const down = await verifyBadge({ network: MAINNET, registry: REGISTRY, tokenId: "7", reader: readerFor({ status: "unavailable", detail: "timeout" }), fetchCard: async () => null });
    expect(down.status).toBe("unavailable");
  });

  it("is unavailable when the card itself cannot be fetched", async () => {
    const verdict = await verifyBadge({ network: MAINNET, registry: REGISTRY, tokenId: "7", reader: readerFor({ status: "found", entry: { tokenId: "7", active: true, owner: ACCOUNT, agentUri: "https://x", metadataHash: "a".repeat(64), agentWallet: null } }), fetchCard: async () => null });
    expect(verdict.status).toBe("unavailable");
  });

  it("is not_found for a token the registry does not know", async () => {
    const verdict = await verifyBadge({ network: MAINNET, registry: REGISTRY, tokenId: "8", reader: readerFor({ status: "not_found" }), fetchCard: async () => null });
    expect(verdict.status).toBe("not_found");
  });

  it("requires the Envelope identity extension", async () => {
    const card = await aCard({ identity: false });
    const bytes = cardBytes(card);
    const hash = await cardHash(card);
    const verdict = await verifyBadge({ network: MAINNET, registry: REGISTRY, tokenId: "7", reader: readerFor({ status: "found", entry: { tokenId: "7", active: true, owner: ACCOUNT, agentUri: "https://x", metadataHash: hash, agentWallet: null } }), fetchCard: async () => bytes });
    expect(verdict.status).toBe("missing_extension");
  });

  it("refuses a registered wallet that is not the expected payee", async () => {
    const { bytes, hash } = await base();
    const verdict = await verifyBadge({ network: MAINNET, registry: REGISTRY, tokenId: "7", expectedWallet: "4someoneelse000000000000000000000000", reader: readerFor({ status: "found", entry: { tokenId: "7", active: true, owner: ACCOUNT, agentUri: "https://x", metadataHash: hash, agentWallet: ACCOUNT } }), fetchCard: async () => bytes });
    expect(verdict.status).toBe("wallet_mismatch");
  });

  it("calls a card without the badge extension missing_extension", async () => {
    const card = await aCard({ badge: false });
    const bytes = cardBytes(card);
    const hash = await cardHash(card);
    const verdict = await verifyBadge({ network: MAINNET, registry: REGISTRY, tokenId: "7", reader: readerFor({ status: "found", entry: { tokenId: "7", active: true, owner: ACCOUNT, agentUri: "https://x", metadataHash: hash, agentWallet: null } }), fetchCard: async () => bytes });
    expect(verdict.status).toBe("missing_extension");
  });
});

describe("wallet binding challenge", () => {
  it("is signed by the named Envelope key and expires", async () => {
    const kp = await E.generateKeyPair();
    const challenge = createBindingChallenge({ agentKey: kp.publicKey, account: ACCOUNT, network: MAINNET.id });
    const sig = await E.signDetached(kp.privateKey, challenge.v, challenge);
    expect(await verifyChallengeSignature({ request: challenge, sig, by: kp.publicKey })).toEqual({ ok: true, reason: null });
    expect(challengeExpired(challenge)).toBe(false);
    expect(challengeExpired(challenge, new Date(Date.parse(challenge.expiresAt) + 1000))).toBe(true);
  });

  it("refuses a signature from any other key", async () => {
    const kp = await E.generateKeyPair();
    const other = await E.generateKeyPair();
    const challenge = createBindingChallenge({ agentKey: kp.publicKey, account: ACCOUNT, network: MAINNET.id });
    const sig = await E.signDetached(other.privateKey, challenge.v, challenge);
    const verdict = await verifyChallengeSignature({ request: challenge, sig, by: kp.publicKey });
    expect(verdict).toEqual({ ok: false, reason: "BAD_SIGNATURE" });
  });

  it("refuses an expired challenge even with a good signature", async () => {
    const kp = await E.generateKeyPair();
    const challenge = createBindingChallenge({ agentKey: kp.publicKey, account: ACCOUNT, network: MAINNET.id }, new Date(Date.now() - 60 * 60_000));
    const sig = await E.signDetached(kp.privateKey, challenge.v, challenge);
    expect((await verifyChallengeSignature({ request: challenge, sig, by: kp.publicKey })).reason).toBe("EXPIRED");
  });

  it("has a hash that changes when any bound field changes, which is what makes it single use", async () => {
    const challenge = createBindingChallenge({ agentKey: KEY, account: ACCOUNT, network: MAINNET.id });
    const a = await E.sha256(E.canonical(challenge));
    const b = await E.sha256(E.canonical({ ...challenge, account: "4otheraccount0000000000000000000000000" }));
    const c = await E.sha256(E.canonical({ ...challenge, network: "concordium-testnet" }));
    expect(new Set([a, b, c]).size).toBe(3);
  });

  it("never invents a wallet proof: no verifier is unavailable, mock needs explicit permission", async () => {
    const challenge = createBindingChallenge({ agentKey: KEY, account: ACCOUNT, network: MAINNET.id });
    const proof = { scheme: "concordium-ed25519" as const, signature: "abc" };
    expect(await verifyWalletProof(proof, challenge, { allowMock: false })).toBe("unavailable");
    expect(await verifyWalletProof({ scheme: "mock", signature: "x" }, challenge, { allowMock: false })).toBe("unavailable");
    expect(await verifyWalletProof({ scheme: "mock", signature: "x" }, challenge, { allowMock: true })).toBe("invalid");
    expect(await verifyWalletProof({ scheme: "mock", signature: `mock:${challenge.challenge}` }, challenge, { allowMock: true })).toBe("verified");
    expect(await verifyWalletProof(proof, challenge, { allowMock: false, verify: async () => true })).toBe("verified");
    expect(await verifyWalletProof(proof, challenge, { allowMock: false, verify: async () => { throw new Error("node down"); } })).toBe("unavailable");
  });
});

describe("configuration", () => {
  it("does not borrow a mainnet address for testnet", () => {
    expect(MAINNET.registry.cis8004).toBe("10082");
    expect(MAINNET.registry.cis8).toBe("10081");
    expect(TESTNET.registry.cis8004).toBeNull();
    expect(readNetworkConfig({ ENVELOPE_CONCORDIUM_REGISTRY_TESTNET: "4221" }).registry.cis8004).toBe("4221");
  });

  it("parses PLT assets strictly, and never assumes a precision", () => {
    expect(parsePltList("eur:EURO:2, gold:XAU:6").assets).toEqual([
      { id: "eur", kind: "PLT", symbol: "EURO", decimals: 2 },
      { id: "gold", kind: "PLT", symbol: "XAU", decimals: 6 },
    ]);
    expect(parsePltList("bad, x:y, a:b:99").problems).toHaveLength(3);
  });

  it("converts atomic units exactly, and refuses a lossy conversion", () => {
    expect(atomicToMinorExact("250000", 6)).toBe(25);
    expect(atomicToMinorExact("250001", 6)).toBeNull();
    expect(atomicToMinorExact("100", 2)).toBe(100);
    expect(atomicToMinorExact("5", 0)).toBe(500);
    expect(atomicToMinorExact("1.5", 6)).toBeNull();
    expect(minorToAtomic(25, 6)).toBe("250000");
  });
});

describe("card shape guard", () => {
  it("keeps the canonical summary free of anything not in the card", async () => {
    const card: AgentCard = await aCard();
    const bytes = cardBytes(card);
    expect(bytes).not.toContain(OTHER_KEY);
  });
});
