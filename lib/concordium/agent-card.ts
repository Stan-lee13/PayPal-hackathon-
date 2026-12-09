/**
 * An Agent Card: the public, curated description of one Envelope agent, and the bytes whose hash a registry
 * pins on chain.
 *
 * The card is built from fields that are already public, and from nothing else. No organization id, no balance,
 * no member, no receipt and no envelope budget goes into it. A card is a name plate, not a statement.
 *
 * The hash covers the exact bytes that are served. `cardBytes()` is the only serializer used both to serve and
 * to hash, so a verifier that hashes the response body compares against the same input. Re-serializing a parsed
 * copy is deliberately not offered: key order, spacing and floats could differ, and a badge would fail for a
 * reason that has nothing to do with trust.
 */
import { canonical } from "../envelope/core";

export const CARD_VERSION = "envelope-agent-card/1" as const;
export const ENVELOPE_IDENTITY_EXTENSION = "envelope-identity/1" as const;
export const CONCORDIUM_BADGE_EXTENSION = "verified-by-concordium" as const;

export type CardService = {
  name: string;
  /** Where the service answers. */
  url: string;
  /** `mcp`, `a2a`, `a2a-json-rpc`, `x402`, `http`. */
  type: string;
  description?: string;
};

export type CardSkill = { id: string; name: string; description: string; tags?: string[] };

/** The Envelope-specific extension. It is an Envelope-verified association, not a native CIS-8 binding. */
export type EnvelopeIdentityExtension = {
  scheme: "envelope-ed25519";
  agentKey: string;
  /** The Concordium account proven to belong to this agent, when a wallet binding exists. */
  concordiumAccount: string | null;
  network: string;
  /** The binding's id, so the proof can be looked up and re-checked. Null until a binding is verified. */
  bindingId: string | null;
  /** What the binding proves, in one sentence. Never "this agent is safe" and never "this agent may spend". */
  proves: string;
};

export type ConcordiumBadgeExtension = {
  registry: string;
  tokenId: string;
  network: string;
  /** SHA-256 of the card bytes, as pinned on chain. */
  metadataHash: string;
  status: "Active" | "Revoked" | "Unknown";
};

export type AgentCard = {
  name: string;
  description: string;
  version: string;
  url: string;
  protocolVersion: "0.3.0";
  provider: { organization: string; url?: string };
  capabilities: {
    /** True only when this deployment's x402 payment path is configured. */
    x402Support: boolean;
    extensions: Array<
      | { uri: typeof CONCORDIUM_BADGE_EXTENSION; description: string; required: false; params: ConcordiumBadgeExtension }
      | { uri: typeof ENVELOPE_IDENTITY_EXTENSION; description: string; required: false; params: EnvelopeIdentityExtension }
    >;
  };
  defaultInputModes: string[];
  defaultOutputModes: string[];
  skills: CardSkill[];
  services: CardService[];
  /** ERC-8004-shaped registration references, as the CIS-8004 card expects. */
  registrations: Array<{ agentId: string; agentRegistry: string }>;
  active: boolean;
};

export type CardInput = {
  /** The agent's public key. It is already public at /api/agents/:key. */
  agentKey: string;
  /** A label the gateway already publishes. */
  label: string;
  /** Where this card is served. Absolute and stable: a card's URL is part of its identity. */
  url: string;
  /** The agent's public page. */
  profileUrl: string;
  /** Whether the deployment's x402 path is configured. Never inferred from hope. */
  x402Support: boolean;
  services?: CardService[];
  skills?: CardSkill[];
  identity?: EnvelopeIdentityExtension | null;
  badge?: ConcordiumBadgeExtension | null;
  active?: boolean;
};

const clean = (s: string, max: number) => s.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);

/**
 * Build a curated card. Field order is fixed by construction, so the bytes are stable for identical input.
 * Nothing is read from the database here: the caller passes only public values.
 */
export function buildAgentCard(input: CardInput): AgentCard {
  const agentKey = String(input.agentKey);
  const label = clean(input.label || "Envelope agent", 80);
  const extensions: AgentCard["capabilities"]["extensions"] = [];
  if (input.badge) {
    extensions.push({
      uri: CONCORDIUM_BADGE_EXTENSION,
      description: "This agent has an active CIS-8004 registration whose anchored hash matches this card. It does not grant spending authority.",
      required: false,
      params: input.badge,
    });
  }
  if (input.identity) {
    extensions.push({
      uri: ENVELOPE_IDENTITY_EXTENSION,
      description: "An Envelope-verified association between this agent's Ed25519 key and a Concordium account. Not a native CIS-8 binding.",
      required: false,
      params: input.identity,
    });
  }
  return {
    name: label,
    description: `${label} pays through Envelope, where every payment carries a signed delegation chain from its owner.`,
    version: "1.0.0",
    url: clean(input.url, 400),
    protocolVersion: "0.3.0",
    provider: { organization: "Envelope", url: clean(input.profileUrl, 400) },
    capabilities: { x402Support: Boolean(input.x402Support), extensions },
    defaultInputModes: ["application/json"],
    defaultOutputModes: ["application/json"],
    skills: (input.skills ?? []).slice(0, 20).map((s) => ({
      id: clean(s.id, 60),
      name: clean(s.name, 80),
      description: clean(s.description, 400),
      ...(s.tags ? { tags: s.tags.slice(0, 10).map((t) => clean(t, 40)) } : {}),
    })),
    services: (input.services ?? [{ name: "Envelope gateway", url: clean(input.profileUrl, 400), type: "http" }]).slice(0, 20).map((s) => ({
      name: clean(s.name, 80),
      url: clean(s.url, 400),
      type: clean(s.type, 40),
      ...(s.description ? { description: clean(s.description, 300) } : {}),
    })),
    registrations: input.badge ? [{ agentId: input.badge.tokenId, agentRegistry: input.badge.registry }] : [],
    active: input.active !== false,
  };
}

/** The exact bytes that are served AND hashed. The only serializer. */
export function cardBytes(card: AgentCard): string {
  return JSON.stringify(card);
}

/** SHA-256 of the card bytes, lower-case hex, as CIS-8004's `metadata_hash` expects. */
export async function cardHash(card: AgentCard): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(cardBytes(card)));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Compare served bytes with the hash pinned on chain. Whitespace, key order or a changed field all change the
 * hash, and that is the point: the on-chain value commits to one exact document.
 */
export async function verifyCardBytes(bytes: string, expectedHash: string): Promise<boolean> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(bytes));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return hex === String(expectedHash ?? "").trim().toLowerCase();
}

/** The card's structure, summarized for a verifier: what a badge check can rely on and what it cannot. */
export function cardSummary(card: AgentCard) {
  return {
    name: card.name,
    url: card.url,
    active: card.active,
    x402Support: card.capabilities.x402Support,
    registrations: card.registrations,
    extensions: card.capabilities.extensions.map((x) => x.uri),
    services: card.services.map((s) => ({ name: s.name, type: s.type, url: s.url })),
    /** The canonical form is shown so two readers can compare a card's content without trusting key order. */
    canonical: canonical(card),
  };
}
