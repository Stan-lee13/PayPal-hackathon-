/**
 * Seller identity: the badge must be valid, and the account being paid must be the wallet that badge registers.
 */
import { describe, expect, it } from "vitest";
import type { BadgeVerdict, BadgeStatus } from "../lib/concordium/badge";
import { sellerPolicy, sellerRequestFrom } from "../lib/concordium/seller";
import type { PaymentRequirements } from "../lib/concordium/x402";

const PAY_TO = "4merchant0000000000000000000000000000";
const AGENT_KEY = "A".repeat(43);

function verdict(status: BadgeStatus, wallet: string | null = PAY_TO, agentKey: string | null = AGENT_KEY): BadgeVerdict {
  return {
    status, detail: "test", tokenId: "7", network: "concordium-testnet", registry: "10082",
    owner: "4owner00000000000000000000000000000000", agentWallet: wallet, agentUri: "https://x/card",
    cardHash: "a".repeat(64), agentKey, checkedAt: new Date(0).toISOString(),
  };
}

describe("seller policy", () => {
  it("says nothing when registration is not required", () => {
    expect(sellerPolicy({ required: false, badge: verdict("hash_mismatch"), payTo: PAY_TO })).toEqual({ ok: true, problems: [], checked: false });
  });

  it("passes only a valid badge whose registered wallet is the payee", () => {
    expect(sellerPolicy({ required: true, badge: verdict("valid"), payTo: PAY_TO, expectedAgentKey: AGENT_KEY })).toEqual({ ok: true, problems: [], checked: true });
  });

  it("refuses every badge state that is not valid, including unavailable", () => {
    for (const status of ["unavailable", "revoked", "not_found", "hash_mismatch", "invalid_registry", "pending", "missing_extension"] as BadgeStatus[]) {
      const v = sellerPolicy({ required: true, badge: verdict(status), payTo: PAY_TO });
      expect(v.ok, status).toBe(false);
      expect(v.problems.map((p) => p.code), status).toContain("SELLER_NOT_VERIFIED");
    }
  });

  it("refuses when no check was made", () => {
    expect(sellerPolicy({ required: true, badge: null, payTo: PAY_TO }).problems.map((p) => p.code)).toEqual(["SELLER_NOT_CHECKED"]);
  });

  it("refuses a payee that is not the registered wallet", () => {
    const v = sellerPolicy({ required: true, badge: verdict("valid", "4somewhereelse000000000000000000000000"), payTo: PAY_TO });
    expect(v.ok).toBe(false);
    expect(v.problems.map((p) => p.code)).toContain("SELLER_WALLET_MISMATCH");
  });

  it("refuses a registration with no wallet, because nothing can be matched", () => {
    const v = sellerPolicy({ required: true, badge: verdict("valid", null), payTo: PAY_TO });
    expect(v.problems.map((p) => p.code)).toContain("SELLER_WALLET_UNKNOWN");
  });

  it("refuses a card that names another agent key", () => {
    const v = sellerPolicy({ required: true, badge: verdict("valid", PAY_TO, "B".repeat(43)), payTo: PAY_TO, expectedAgentKey: AGENT_KEY });
    expect(v.problems.map((p) => p.code)).toContain("SELLER_AGENT_MISMATCH");
  });

  it("reads a seller reference only when one is actually advertised", () => {
    const base = { scheme: "exact", network: "ccd:testnet", asset: "ccd", payTo: PAY_TO, maxAmountRequired: "1", resource: "/r" } as PaymentRequirements;
    expect(sellerRequestFrom(base)).toBeNull();
    expect(sellerRequestFrom({ ...base, extra: { agentId: "7" } })).toEqual({ tokenId: "7", registry: null });
    expect(sellerRequestFrom({ ...base, extra: { agentId: "7", agentRegistry: "10082" } })).toEqual({ tokenId: "7", registry: "10082" });
    expect(sellerRequestFrom({ ...base, extra: { agentId: "not-a-token" } })).toBeNull();
  });
});
