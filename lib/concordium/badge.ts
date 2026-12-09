/**
 * Badge verification: does this token really identify an active agent whose card matches its anchored hash?
 *
 * The answer has explicit states, and only one of them is `valid`. A registry that cannot be reached is
 * `unavailable`; it is never treated as "probably fine". A card whose bytes hash differently is
 * `hash_mismatch`; the registry entry is not re-read into a new card to make it pass.
 *
 * This verifies identity only. It does not say the agent may spend, and it grants no authority.
 */
import { CONCORDIUM_BADGE_EXTENSION, ENVELOPE_IDENTITY_EXTENSION, verifyCardBytes } from "./agent-card";
import type { NetworkConfig } from "./config";

export type RegistryEntry = {
  tokenId: string;
  active: boolean;
  owner: string;
  agentUri: string;
  metadataHash: string;
  agentWallet: string | null;
};

export type RegistryLookup =
  | { status: "found"; entry: RegistryEntry }
  | { status: "not_found" }
  | { status: "unavailable"; detail: string };

export type RegistryReader = (args: { network: string; registry: string; tokenId: string }) => Promise<RegistryLookup>;

export type BadgeStatus =
  | "valid"
  | "revoked"
  | "not_found"
  | "hash_mismatch"
  | "invalid_registry"
  | "unsupported_network"
  | "unavailable"
  | "pending"
  | "wallet_mismatch"
  | "missing_extension";

export type BadgeVerdict = {
  status: BadgeStatus;
  /** What was checked and what was found, for a human. */
  detail: string;
  tokenId: string;
  network: string;
  registry: string;
  owner: string | null;
  agentWallet: string | null;
  agentUri: string | null;
  cardHash: string | null;
  /** The Envelope key the card claims, when the extension is present. */
  agentKey: string | null;
  checkedAt: string;
};

const HEX64 = /^[a-f0-9]{64}$/;

/**
 * A registry reader over an HTTP gateway that resolves a CIS-8004 token. The URL and its response shape are a
 * deployment decision; an unrecognized response is `unavailable`.
 */
export function httpRegistryReader(baseUrl: string, fetchImpl: typeof fetch = fetch): RegistryReader {
  const base = baseUrl.replace(/\/+$/, "");
  return async ({ network, registry, tokenId }) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const url = `${base}/agents/${encodeURIComponent(network)}/${encodeURIComponent(registry)}/${encodeURIComponent(tokenId)}`;
      const res = await fetchImpl(url, { headers: { accept: "application/json" }, signal: controller.signal });
      if (res.status === 404) return { status: "not_found" };
      if (!res.ok) return { status: "unavailable", detail: `registry answered HTTP ${res.status}` };
      const body = (await res.json()) as Partial<RegistryEntry> | null;
      if (!body || typeof body.tokenId !== "string" || typeof body.metadataHash !== "string" || typeof body.owner !== "string") {
        return { status: "unavailable", detail: "the registry's answer was not understood" };
      }
      return {
        status: "found",
        entry: {
          tokenId: body.tokenId,
          active: body.active === true,
          owner: body.owner,
          agentUri: String(body.agentUri ?? ""),
          metadataHash: body.metadataHash.toLowerCase(),
          agentWallet: typeof body.agentWallet === "string" && body.agentWallet ? body.agentWallet : null,
        },
      };
    } catch (e) {
      return { status: "unavailable", detail: e instanceof Error ? e.message : "registry unreachable" };
    } finally {
      clearTimeout(timer);
    }
  };
}

export type BadgeInput = {
  /** The deployment's configured network. A request may not choose another one. */
  network: NetworkConfig;
  registry: string;
  tokenId: string;
  reader: RegistryReader | null;
  /** Fetch the exact bytes served at the agent URI. Null on failure. */
  fetchCard: (uri: string) => Promise<string | null>;
  /** When the policy requires a registered payment wallet, the x402 payee must equal it. */
  expectedWallet?: string | null;
  /** When the caller knows which Envelope agent it means, the card must name that key. */
  expectedAgentKey?: string | null;
  now?: Date;
};

type CardExtensions = { extensions?: Array<{ uri?: unknown; params?: Record<string, unknown> }> } | null;

function envelopeExtension(cardText: string): { agentKey: string | null; concordiumAccount: string | null } | null {
  try {
    const card = JSON.parse(cardText) as { capabilities?: CardExtensions };
    const list = card.capabilities?.extensions;
    if (!Array.isArray(list)) return null;
    const ext = list.find((x) => x && x.uri === ENVELOPE_IDENTITY_EXTENSION);
    if (!ext || !ext.params) return null;
    return {
      agentKey: typeof ext.params.agentKey === "string" ? ext.params.agentKey : null,
      concordiumAccount: typeof ext.params.concordiumAccount === "string" ? ext.params.concordiumAccount : null,
    };
  } catch {
    return null;
  }
}

/** True when the card advertises the Concordium badge at all. A badge a verifier cannot find is not a badge. */
function advertisesBadge(cardText: string): boolean {
  try {
    const card = JSON.parse(cardText) as { capabilities?: CardExtensions };
    return Boolean(card.capabilities?.extensions?.some((x) => x && x.uri === CONCORDIUM_BADGE_EXTENSION));
  } catch {
    return false;
  }
}

export async function verifyBadge(input: BadgeInput): Promise<BadgeVerdict> {
  const checkedAt = (input.now ?? new Date()).toISOString();
  const base = { tokenId: input.tokenId, network: input.network.id, registry: input.registry, owner: null, agentWallet: null, agentUri: null, cardHash: null, agentKey: null, checkedAt };
  const fail = (status: BadgeStatus, detail: string, extra: Partial<BadgeVerdict> = {}): BadgeVerdict => ({ ...base, status, detail, ...extra });

  const configured = input.network.registry.cis8004;
  if (!configured) return fail("unsupported_network", `${input.network.label} has no CIS-8004 registry configured, so nothing can be verified here.`);
  if (!input.registry || input.registry !== configured) return fail("invalid_registry", `this gateway trusts CIS-8004 contract ${configured} on ${input.network.label}, not ${input.registry || "an unnamed contract"}.`);
  if (!/^[0-9]{1,20}$/.test(String(input.tokenId ?? ""))) return fail("not_found", "a token id is a decimal contract token number.");
  if (!input.reader) return fail("unavailable", "no registry reader is configured, so the registration cannot be read.");

  const found = await input.reader({ network: input.network.id, registry: input.registry, tokenId: input.tokenId });
  if (found.status === "unavailable") return fail("unavailable", `the registry could not be read: ${found.detail}`);
  if (found.status === "not_found") return fail("not_found", "the registry has no such token.");
  const entry = found.entry;
  const withEntry = { owner: entry.owner, agentWallet: entry.agentWallet, agentUri: entry.agentUri || null, cardHash: entry.metadataHash || null };
  if (!entry.active) return fail("revoked", "the registry record is not Active.", withEntry);
  if (!HEX64.test(entry.metadataHash)) return fail("hash_mismatch", "the registry does not hold a SHA-256 hash for this agent's card.", withEntry);
  if (!entry.agentUri) return fail("not_found", "the registry record names no agent URI, so there is no card to check.", withEntry);

  const cardText = await input.fetchCard(entry.agentUri);
  if (cardText === null) return fail("unavailable", "the agent card could not be fetched; its hash is therefore unverified.", withEntry);
  if (!(await verifyCardBytes(cardText, entry.metadataHash))) return fail("hash_mismatch", "the served card does not hash to the value on chain.", withEntry);
  if (!advertisesBadge(cardText)) return fail("missing_extension", "the card does not advertise this Concordium badge.", withEntry);

  const ext = envelopeExtension(cardText);
  if (!ext || !ext.agentKey) return fail("missing_extension", "the card has no Envelope identity extension.", withEntry);
  if (input.expectedAgentKey && ext.agentKey !== input.expectedAgentKey) {
    return fail("wallet_mismatch", "the card names a different Envelope agent key.", { ...withEntry, agentKey: ext.agentKey });
  }
  if (input.expectedWallet && entry.agentWallet !== input.expectedWallet) {
    return fail("wallet_mismatch", "the registered payment wallet is not the payee the payment names.", { ...withEntry, agentKey: ext.agentKey });
  }
  return {
    ...base, status: "valid",
    detail: "The registry record is Active, the card's bytes hash to the anchored value, and the card's Envelope identity matches.",
    ...withEntry, agentKey: ext.agentKey,
  };
}
