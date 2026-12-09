/**
 * Concordium configuration: which network, which registry, which assets, and whether money may move at all.
 *
 * Two rules are enforced here, not in prose:
 *
 *   • an address (registry contract, asset id) is never borrowed from another network — the mainnet registry
 *     defaults exist only for mainnet, and testnet must name its own contract or verification is `unavailable`;
 *   • payments are disabled unless the network, the facilitator and the signer are all configured. A missing
 *     setting is never read as "use a default and hope".
 *
 * Nothing in this module holds a key or a secret. It reads the environment and returns plain data.
 */

export type ConcordiumNetworkId = "concordium-testnet" | "concordium-mainnet";

export type AssetKind = "CCD" | "PLT";

export type AssetConfig = {
  /** The identifier used on the wire: `ccd` for the native coin, the token id for a PLT. */
  id: string;
  kind: AssetKind;
  symbol: string;
  /** Atomic units per whole coin, as a power of ten. CCD has 6. A PLT is configured, never assumed. */
  decimals: number;
};

export type RegistryContracts = {
  /** CIS-8004 agent registry contract index, e.g. "10082" on mainnet. Null when this network has none configured. */
  cis8004: string | null;
  /** CIS-8 external key registry contract index. Null when not configured. */
  cis8: string | null;
};

export type NetworkConfig = {
  id: ConcordiumNetworkId;
  /** CAIP-2 style chain id from configuration. It is compared as an opaque string, never derived from a guess. */
  caip2: string;
  label: string;
  /** Where a human can look at a transaction. Display only. */
  explorer: string | null;
  registry: RegistryContracts;
  /** Assets this deployment is willing to price an Envelope payment in. */
  assets: AssetConfig[];
  /** True only when a facilitator is configured for this network. */
  facilitator: string | null;
};

export type ConcordiumConfig = {
  network: NetworkConfig;
  /** A registry reader that resolves CIS-8004 tokens. Null: verification reports `unavailable`. */
  registryUrl: string | null;
  /**
   * The signer boundary in use. `remote` means a deployment-run signing service behind the policy gate. `none`
   * means no payment can be signed at all.
   */
  signer: "none" | "mock" | "wallet-handoff" | "remote";
  /** Direct-wallet roots are only allowed when this says so. */
  directWalletRoots: boolean;
  /** Read at use time so a test or a deployment can change it without a rebuild. */
  env: Record<string, string | undefined>;
};

const CCD: AssetConfig = { id: "ccd", kind: "CCD", symbol: "CCD", decimals: 6 };

/**
 * The official mainnet contracts named in the integration plan. They are mainnet-only on purpose: a testnet
 * deployment must configure its own, because an address is not portable between networks.
 */
const MAINNET_REGISTRY: RegistryContracts = { cis8004: "10082", cis8: "10081" };

/**
 * CAIP-2 chain ids. Concordium names a network by the first 32 hex characters of its genesis block hash, so
 * `ccd:testnet` is not an identifier: it names no network at all. These two values are the ones in the official
 * CAIP identifiers page and in the x402 Concordium scheme. An override is still read from the environment.
 */
export const CONCORDIUM_CAIP2 = {
  testnet: "ccd:4221332d34e1694168c2a0c0b3fd0f27",
  mainnet: "ccd:9dd9ca4d19e9393877d2c44b70f89acb",
} as const;

/** A PLT list from the environment: `id:symbol:decimals` entries separated by commas. A bad entry is refused. */
export function parsePltList(value: string | undefined): { assets: AssetConfig[]; problems: string[] } {
  const assets: AssetConfig[] = [];
  const problems: string[] = [];
  for (const raw of (value ?? "").split(",").map((x) => x.trim()).filter(Boolean)) {
    const parts = raw.split(":");
    if (parts.length !== 3) { problems.push(`${raw}: expected id:symbol:decimals`); continue; }
    const [id, symbol, decimalsRaw] = parts as [string, string, string];
    const decimals = Number(decimalsRaw);
    if (!/^[A-Za-z0-9._:-]{2,80}$/.test(id)) { problems.push(`${raw}: bad id`); continue; }
    if (!/^[A-Z0-9]{2,10}$/.test(symbol)) { problems.push(`${raw}: symbol must be upper case letters or digits`); continue; }
    if (!Number.isSafeInteger(decimals) || decimals < 0 || decimals > 18) { problems.push(`${raw}: decimals must be 0-18`); continue; }
    assets.push({ id, kind: "PLT", symbol, decimals });
  }
  return { assets, problems };
}

export function readNetworkConfig(env: Record<string, string | undefined> = process.env): NetworkConfig {
  const id: ConcordiumNetworkId = env.ENVELOPE_CONCORDIUM_NETWORK === "mainnet" ? "concordium-mainnet" : "concordium-testnet";
  const mainnet = id === "concordium-mainnet";
  const plt = parsePltList(mainnet ? env.ENVELOPE_CONCORDIUM_PLT_MAINNET : env.ENVELOPE_CONCORDIUM_PLT_TESTNET);
  return {
    id,
    caip2: (mainnet ? env.ENVELOPE_CONCORDIUM_CAIP2_MAINNET : env.ENVELOPE_CONCORDIUM_CAIP2_TESTNET)
      ?? (mainnet ? CONCORDIUM_CAIP2.mainnet : CONCORDIUM_CAIP2.testnet),
    label: mainnet ? "Concordium mainnet" : "Concordium testnet",
    explorer: (mainnet ? env.ENVELOPE_CONCORDIUM_EXPLORER_MAINNET : env.ENVELOPE_CONCORDIUM_EXPLORER_TESTNET) ?? null,
    registry: {
      cis8004: (mainnet ? env.ENVELOPE_CONCORDIUM_REGISTRY_MAINNET : env.ENVELOPE_CONCORDIUM_REGISTRY_TESTNET)
        ?? (mainnet ? MAINNET_REGISTRY.cis8004 : null),
      cis8: (mainnet ? env.ENVELOPE_CONCORDIUM_CIS8_MAINNET : env.ENVELOPE_CONCORDIUM_CIS8_TESTNET)
        ?? (mainnet ? MAINNET_REGISTRY.cis8 : null),
    },
    assets: [CCD, ...plt.assets],
    facilitator: (mainnet ? env.ENVELOPE_CONCORDIUM_FACILITATOR_MAINNET : env.ENVELOPE_CONCORDIUM_FACILITATOR_TESTNET) ?? env.ENVELOPE_CONCORDIUM_FACILITATOR ?? null,
  };
}

/**
 * The signer in force. A mock signer is never available in production; a missing signer signs nothing.
 *
 * `remote` demands `ENVELOPE_CONCORDIUM_SIGNER_URL`. A remote signer with no address signs nothing, so the mode
 * is reported as `none` rather than as a capability that does not exist.
 */
export function readSignerMode(env: Record<string, string | undefined> = process.env): ConcordiumConfig["signer"] {
  const want = env.ENVELOPE_CONCORDIUM_SIGNER ?? "wallet-handoff";
  if (want === "mock") return env.NODE_ENV === "production" ? "none" : "mock";
  if (want === "wallet-handoff") return "wallet-handoff";
  if (want === "remote") {
    const url = (env.ENVELOPE_CONCORDIUM_SIGNER_URL ?? "").trim();
    return /^https?:\/\/[^\s]+$/.test(url) ? "remote" : "none";
  }
  return "none";
}

export function readConfig(env: Record<string, string | undefined> = process.env): ConcordiumConfig {
  return {
    network: readNetworkConfig(env),
    registryUrl: env.ENVELOPE_CONCORDIUM_REGISTRY_URL ?? null,
    signer: readSignerMode(env),
    directWalletRoots: env.ENVELOPE_CONCORDIUM_DIRECT_WALLET_ROOTS === "1",
    env,
  };
}

/** An asset this network is configured to price. Symbol and decimals come from here, never from the request. */
export function findAsset(network: NetworkConfig, idOrSymbol: string): AssetConfig | null {
  const want = String(idOrSymbol ?? "").trim().toLowerCase();
  return network.assets.find((a) => a.id.toLowerCase() === want || a.symbol.toLowerCase() === want) ?? null;
}

/**
 * Atomic units to the Envelope's 2-decimal minor units, exactly. Null when the conversion would lose value:
 * a payment is never rounded into an authority check.
 */
export function atomicToMinorExact(amountAtomic: string, decimals: number): number | null {
  if (!/^[0-9]{1,30}$/.test(amountAtomic)) return null;
  if (!Number.isSafeInteger(decimals) || decimals < 0 || decimals > 18) return null;
  const n = BigInt(amountAtomic);
  if (decimals >= 2) {
    const divisor = 10n ** BigInt(decimals - 2);
    if (n % divisor !== 0n) return null;
    const minor = n / divisor;
    return minor <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(minor) : null;
  }
  const minor = n * 10n ** BigInt(2 - decimals);
  return minor <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(minor) : null;
}

/** Minor units back to atomic units, for showing a merchant what to ask for. Exact; no floats. */
export function minorToAtomic(minor: number, decimals: number): string {
  if (!Number.isSafeInteger(minor) || minor < 0) throw new Error("minor must be a non-negative whole number");
  const n = BigInt(minor);
  return decimals >= 2 ? (n * 10n ** BigInt(decimals - 2)).toString() : (n / 10n ** BigInt(2 - decimals)).toString();
}

/**
 * Capabilities this deployment actually has. A UI or an Agent Card reads this, so it cannot claim x402 support
 * that is not configured.
 */
export function capabilities(config: ConcordiumConfig = readConfig()) {
  const problems = parsePltList(config.env[config.network.id === "concordium-mainnet" ? "ENVELOPE_CONCORDIUM_PLT_MAINNET" : "ENVELOPE_CONCORDIUM_PLT_TESTNET"]).problems;
  const configured = Boolean(config.network.facilitator) && config.signer !== "none";
  // A wallet handoff returns a proposal, not a payment. Calling that "x402 support" would tell a merchant or an
  // Agent Card reader that money can move when it cannot, so the two are reported apart.
  const proposalOnly = config.signer === "wallet-handoff";
  const completes = configured && !proposalOnly;
  return {
    network: config.network.id,
    caip2: config.network.caip2,
    registry: config.network.registry,
    assets: config.network.assets,
    assetProblems: problems,
    identity: Boolean(config.network.registry.cis8004) && Boolean(config.registryUrl),
    payments: configured,
    proposalOnly,
    completesPayment: completes,
    x402Support: completes,
    signer: config.signer,
    /** True only for a deployment-run signing service behind the policy gate. */
    policyGatedSigner: config.signer === "remote",
    directWalletRoots: config.directWalletRoots,
    note: !configured
      ? "No payment can be signed here: a facilitator and a signer must both be configured."
      : proposalOnly
        ? "A payment can be prepared for a wallet to approve. Nothing is signed or settled by this gateway, so x402 support is not claimed."
        : "Payments are configured. A payment is signed only through the signer boundary, which checks it against the recorded payment first.",
  };
}
