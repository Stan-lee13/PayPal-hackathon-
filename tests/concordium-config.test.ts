/**
 * What the deployment says about itself.
 *
 * A capability is a promise to a merchant and to an Agent Card reader. The dangerous direction is claiming too
 * much: a wallet handoff that only produces a proposal must never be reported as x402 support.
 */
import { describe, expect, it } from "vitest";
import { CONCORDIUM_CAIP2, capabilities, readConfig, readNetworkConfig } from "../lib/concordium/config";

const FACILITATOR = "https://facilitator.example";

describe("network identifiers", () => {
  it("defaults to the genesis-hash chain ids, not the names of networks", () => {
    expect(readNetworkConfig({}).caip2).toBe(CONCORDIUM_CAIP2.testnet);
    expect(readNetworkConfig({ ENVELOPE_CONCORDIUM_NETWORK: "mainnet" }).caip2).toBe(CONCORDIUM_CAIP2.mainnet);
    expect(CONCORDIUM_CAIP2.testnet).toBe("ccd:4221332d34e1694168c2a0c0b3fd0f27");
    expect(CONCORDIUM_CAIP2.mainnet).toBe("ccd:9dd9ca4d19e9393877d2c44b70f89acb");
  });

  it("still lets a deployment override the chain id, because a new testnet gets a new genesis hash", () => {
    expect(readNetworkConfig({ ENVELOPE_CONCORDIUM_CAIP2_TESTNET: "ccd:0000000000000000000000000000beef" }).caip2).toBe("ccd:0000000000000000000000000000beef");
  });
});

describe("capabilities", () => {
  it("claims nothing when no facilitator is configured", () => {
    const c = capabilities(readConfig({ ENVELOPE_CONCORDIUM_SIGNER: "wallet-handoff" }));
    expect(c.payments).toBe(false);
    expect(c.x402Support).toBe(false);
    expect(c.completesPayment).toBe(false);
  });

  it("does not call a wallet handoff x402 support", () => {
    const c = capabilities(readConfig({ ENVELOPE_CONCORDIUM_FACILITATOR: FACILITATOR, ENVELOPE_CONCORDIUM_SIGNER: "wallet-handoff" }));
    expect(c.payments).toBe(true);
    expect(c.proposalOnly).toBe(true);
    expect(c.completesPayment).toBe(false);
    expect(c.x402Support).toBe(false);
    expect(c.note).toContain("not claimed");
  });

  it("reports a signer that can finish as support", () => {
    const c = capabilities(readConfig({ ENVELOPE_CONCORDIUM_FACILITATOR: FACILITATOR, ENVELOPE_CONCORDIUM_SIGNER: "mock" }));
    expect(c.proposalOnly).toBe(false);
    expect(c.completesPayment).toBe(true);
    expect(c.x402Support).toBe(true);
  });

  it("claims nothing when the signer setting is unknown, and never offers a mock signer in production", () => {
    expect(capabilities(readConfig({ ENVELOPE_CONCORDIUM_FACILITATOR: FACILITATOR, ENVELOPE_CONCORDIUM_SIGNER: "remote-typo" })).signer).toBe("none");
    expect(capabilities(readConfig({ NODE_ENV: "production", ENVELOPE_CONCORDIUM_FACILITATOR: FACILITATOR, ENVELOPE_CONCORDIUM_SIGNER: "mock" })).x402Support).toBe(false);
  });
});
