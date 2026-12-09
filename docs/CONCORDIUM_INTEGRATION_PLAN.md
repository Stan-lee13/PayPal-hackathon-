# Concordium integration — plan, threat model and what is built

This document is the Stage 1 deliverable of `docs/CONCORDIUM_INTEGRATION_AUDIT.md`, and it also records what
Stages 2 to 6 actually delivered. It is written against the code in this branch, not against a template. Where a
thing is not built or not tested, it says so.

Base commit: `bb45e6f647adb2fc00fa46137157d9e2560f884e` on `freebuff/milestone-4.6c-membership-integrity`.
No `main` merge, no history rewrite, no change to the PayPal rail or to any existing receipt format.

---

## 1. The one architectural decision

Concordium adds **identity** and an **immediate-settlement payment path** beside Envelope's authority engine. It
does not become a third PayPal-shaped rail.

The existing `HoldsRail` contract assumes *authorize → capture part → pay out → refund*. x402 is a transfer that
is already final when it settles. Forcing it into that contract would have meant faking an authorization id or
telling the hold-and-capture code that a transfer is a capture. Both are false, and both would make a receipt lie.

So the money path is separate:

```
Agent Card ─┐
CIS-8004 ───┼─→ identity (who is this agent, who owns it)      lib/concordium/{agent-card,badge,challenge}
            │
Envelope ───┼─→ authority (may this agent spend this, here)    lib/envelope/core.ts + lib/concordium/intent.ts
            │
x402 ───────┴─→ settlement (did this exact transfer finalize) lib/concordium/{x402,facilitator,store}.ts
```

`spends` and its PayPal columns are untouched. A Concordium transaction lives in `concordium_payments`.

---

## 2. Threat model

| # | Threat | Control in this branch |
|---|--------|------------------------|
| T1 | A merchant returns a 402 that pays a different account | The intent signs `recipient`, `amountAtomic`, `asset`, `network`, `resource` and the requirement hash. `compareRequirement` refuses any difference **before** reservation, and again at settlement. Tests: `concordium-x402.test.ts` "catches a merchant that changes the payee". |
| T2 | A merchant changes the amount after the agent signed | `AMOUNT_MISMATCH` plus `REQUIREMENTS_CHANGED` (hash of the exact requirement object). |
| T3 | An agent presents a chain it does not hold | The intent is signed by the leaf holder and verified with `verifyChain`; `BAD_SIGNATURE` / `NOT_THE_HOLDER`. |
| T4 | An agent names a Concordium account it does not control | The account must have a `VERIFIED` wallet binding for that agent key and network; otherwise `ACCOUNT_NOT_BOUND`. |
| T5 | Replay of one signed intent | `intent_hash` is unique; `preparePayment` returns the existing payment as a duplicate instead of reserving again. |
| T6 | Replay of one on-chain transaction | `transaction_hash` is unique; a merchant payload is keyed by its own canonical hash (`intent_hash`). |
| T7 | Two agents race for the same budget | Reservation increments every ancestor in one transaction, with the room condition inside the `UPDATE`. Fewer updated rows than blocks → rollback. |
| T8 | A timeout is read as failure and the money is retried | An unconfirmed outcome is `IN_DOUBT` and keeps the reservation. Only a facilitator "invalid"/"failed", or a chain "failed"/"not_found", releases it — once. |
| T9 | An unreachable registry becomes a valid badge | `verifyBadge` returns `unavailable` for every unreachable or unreadable case. A test asserts it. |
| T10 | A card is edited after registration | The hash is over the served bytes; `hash_mismatch` is its own status, and re-serializing a parsed copy fails the check. |
| T11 | An agent key is presented as a CIS-8 binding | Not done. The card publishes an `envelope-identity/1` extension and says it is an Envelope-verified association. |
| T12 | A server key signs arbitrary transfers | There is no such signer. The default signer builds a proposal and stops. |
| T13 | A direct-wallet envelope is treated as provider-funded | `roots.funding_mode = 'direct-wallet'`, `authorization_id` null. The PayPal admission path requires an authorization, so it refuses such a root; the Concordium reservation path refuses `provider-hold` roots. |
| T14 | Public card leaks tenant data | The card is built from the agent key, a label and URLs only. A test asserts that balance/organization/limit/capture fields are absent. |

Not addressed, and named as such: a compromised agent process that holds its own Concordium wallet key can still
transfer outside Envelope. That is the signer problem, and section 4 says why it is not solved here.

A second policy layer, `lib/concordium/seller.ts`, answers the question a badge alone cannot: is the account being
paid the wallet that badge registers? When a deployment requires registered sellers, only a `valid` badge with an
`agentWallet` equal to `payTo` passes. A merchant that passes identity but asks to be paid elsewhere is refused.
It is exported and tested, and not required by default.

---

## 3. Payment state machine

```
prepare ──► RESERVED ──► AWAITING_SIGNATURE ──► (wallet signs) ──► VERIFYING ──► SUBMITTED ──► FINALIZED
                 │                    │                              │              │
                 │                    └── signer refuses ───────────►│              └── finality pending
                 └── budget refused ──► (no row)                    │
                                                                     ├── verify invalid ─► FAILED (released)
                                                                     ├── settle failed ──► FAILED (released)
                                                                     └── unknown ────────► IN_DOUBT (kept)
```

Rules the code enforces:

- A reservation exists **before** any signature is requested.
- `FINALIZED` is written only after the facilitator reports a transaction **and** the chain status is
  `finalized`. `settleAuthority` moves `reserved_minor` to `spent_minor` in the same transaction.
- `IN_DOUBT` and `SUBMITTED` keep the reservation.
- A release changes the row only from a non-terminal state, so a duplicate release does nothing.
- A payment in `IN_DOUBT` is not retried by this code. It waits for a reconciliation answer.

---

## 4. The signer boundary

`lib/concordium/signer.ts` offers exactly four signers:

| signer | what it does | when it is used |
|--------|--------------|-----------------|
| `wallet-handoff` (default) | returns `{ status: "proposal", payload, summary }` and signs nothing | every deployment unless configured otherwise |
| `mock` | signs in memory, for tests | `ENVELOPE_CONCORDIUM_SIGNER=mock`, never in production |
| `remote` | posts the exact bytes to a deployment-run signing service, behind the gate | `ENVELOPE_CONCORDIUM_SIGNER=remote` **and** `ENVELOPE_CONCORDIUM_SIGNER_URL` |
| `none` | refuses everything | a misconfiguration, or `remote` with no address |

There is deliberately **no private-key signer in this repository**. An agent that can sign any transfer it is
handed is a wallet outside Envelope's policy, and Envelope's limits would become advisory.

`remote` is the only mode that can complete a payment by itself, and it is reachable only through the gate: it
cannot sign a payment the gateway has not recorded, verified and claimed. Without a signing service a real
payment stops at `AWAITING_SIGNATURE`.

### The gate a real signer must sit behind

`lib/concordium/authorization.ts` is the shape a deployment's own signer (wallet bridge, HSM, remote policy
service) must be wrapped in. It holds no key; it decides whether a key may be used.

`policyGatedSigner({ raw, gate })` refuses unless all of these hold:

1. the payment exists and is `RESERVED` or `AWAITING_SIGNATURE`;
2. its signed intent has not expired;
3. it carries a recorded 64-hex intent hash;
4. the network, asset, atomic amount, recipient and resource shown to the signer equal the recorded payment;
5. this is the first claim. The claim is atomic (`claim` returns `claimed` / `already` / `unavailable`), so two
   concurrent arrivals cannot both sign;
6. the raw signer returns a signature. A failure after the claim calls `gate.release`, so a broken signer strands
   one payment instead of paying twice.

It is wired. `signerFor(config, gate)` returns the gated signer for `remote` and the handoff for `wallet-handoff`,
so the gate is the only path to a signature. `paymentSigningGate()` in `lib/concordium/store.ts` is the gate over
`concordium_payments`:

- `load` maps a row to the facts the gate compares: intent hash, status, expiry, account, chain id, asset, atomic
  amount, recipient, resource. The chain id comes from the same configuration the intent was checked against, so
  the comparison is against the value the requirement was written with.
- `claim` is one conditional `UPDATE … SET status = 'AWAITING_SIGNATURE' WHERE id = … AND status = 'RESERVED' AND
  intent_hash = … AND amount_atomic = … AND recipient = …`. One arrival changes a row; a second changes none and
  is told `already`. Nothing new is needed in the schema: the claim *is* the state transition the payment already
  had.
- `release` returns a failed attempt to `RESERVED`, so a signing service that was briefly unreachable may be tried
  again. A call that returned a signature is never released.

The signing service is called with `{ domain, payload, summary }`, the same object a person is shown. A response
without a signature, or with a signature but no scheme, throws and the claim is released.

---

## 5. Database

Migration `drizzle/0018_concordium_identity.sql`, journal entry `idx 18`. Forward only.

- `roots.funding_mode` (`provider-hold` default | `direct-wallet`).
- `concordium_identities` — one CIS-8004 link per (agent, network, registry); unique per token.
- `concordium_wallet_bindings` — challenge, hash, proofs, status; one `VERIFIED` row per (agent, network) by
  partial unique index.
- `concordium_payments` — buyer and merchant records; unique `intent_hash` and `transaction_hash`.

RLS is enabled with the same `envelope.org_id` policy shape as migration 0016. The request role's `SELECT` grant
on the three new tables is an **operator step** (a migration cannot know a deployment's role names):

```sql
GRANT SELECT ON concordium_identities, concordium_wallet_bindings, concordium_payments TO <request_role>;
```

`lib/security/tenant-role.ts` still lists the original eight tables, so the production check is unchanged. Add
the three there only together with the grant, or the check will correctly report a role that cannot read.

Note: `drizzle/meta/0017_snapshot.json` has no `0018` sibling. `db:migrate` (the migrator) needs only the SQL file
and the journal, and both are present. Run `npx drizzle-kit generate` once on a machine with the schema to write
the snapshot before the next `db:generate`.

---

## 6. API

| Route | Category | What it does |
|-------|----------|--------------|
| `GET /api/agents/:key/card` | public | The Agent Card. The body is the bytes a registry hashes. |
| `GET /api/agents/:key/concordium` | public | Confirmed registration and wallet binding. Identity only. |
| `GET /api/concordium/status` | public | What this deployment is configured to do. |
| `POST /api/concordium/badge/verify` | public | Registry + card hash + extension + optional wallet check. |
| `POST /api/concordium/bindings` | public | Issue one short-lived challenge. |
| `POST /api/concordium/bindings/verify` | signed-agent | Both proofs, one challenge, one use. |
| `POST /api/concordium/identities` | session, `provider.manage` | Record a registration the gateway read itself. |
| `POST /api/concordium/payments/prepare` | signed-agent | Verify intent, reserve, return a wallet proposal. |
| `POST /api/concordium/payments/:id/settle` | session, `budget.manage` | Facilitator verify/settle/status. |
| `GET /api/concordium/payments/:id` | session, `payment.read` | The recorded state and receipt. |
| `GET /api/x402/:resource` | public | The 402 challenge. |
| `POST /api/x402/:resource` | public | The `x-payment` payload is the credential; release only when final. |

All twelve are in `lib/api/route-policy.ts`, and `tests/route-authorization.test.ts` passes.

---

## 7. Configuration

| Variable | Meaning |
|----------|---------|
| `ENVELOPE_CONCORDIUM_NETWORK` | `testnet` (default) or `mainnet` |
| `ENVELOPE_CONCORDIUM_REGISTRY_TESTNET` / `_MAINNET` | CIS-8004 contract index. Mainnet defaults to `10082` (CIS-8 `10081`); **testnet has no default** |
| `ENVELOPE_CONCORDIUM_CIS8_TESTNET` / `_MAINNET` | Optional CIS-8 contract index |
| `ENVELOPE_CONCORDIUM_CAIP2_TESTNET` / `_MAINNET` | Chain id string. Default `ccd:4221332d34e1694168c2a0c0b3fd0f27` (testnet) and `ccd:9dd9ca4d19e9393877d2c44b70f89acb` (mainnet), from the official CAIP identifiers page. A name like `ccd:testnet` is not a chain id: Concordium uses the first 32 hex characters of the genesis block hash |
| `ENVELOPE_CONCORDIUM_PLT_TESTNET` / `_MAINNET` | `id:SYMBOL:decimals,...`; decimals are never guessed |
| `ENVELOPE_CONCORDIUM_REGISTRY_URL` | HTTP reader for CIS-8004 tokens; absent → badge checks report `unavailable` |
| `ENVELOPE_CONCORDIUM_FACILITATOR_TESTNET` / `_MAINNET` | Facilitator base URL; absent → payments are refused |
| `ENVELOPE_CONCORDIUM_SIGNER` | `wallet-handoff` (default), `mock`, or anything else → `none` |
| `ENVELOPE_CONCORDIUM_ALLOW_MOCK_PROOF` | `1` outside production allows the test wallet proof |
| `ENVELOPE_CONCORDIUM_DIRECT_WALLET_ROOTS` | `1` allows direct-wallet roots |
| `ENVELOPE_X402_RESOURCE`, `_PRICE_ATOMIC`, `_PAY_TO`, `_ASSET`, `_DESCRIPTION` | The one resource this gateway sells |

Mainnet is never enabled by a default. Payments need a facilitator **and** a signer; without both, every payment
route refuses.

`capabilities()` reports `payments`, `proposalOnly`, `completesPayment` and `x402Support` apart. The default signer
is a wallet handoff, which prepares a proposal and signs nothing, so `x402Support` stays false in that mode: an
Agent Card must not promise a payment path that cannot settle.

---

## 8. Test results (actually run)

```
npx tsc --noEmit                       exit 0
npm run build                           exit 0; /api/x402/[resource] and /api/concordium/* in the route list
npx vitest run                         12 files passed | 34 skipped, 272 passed | 274 skipped
npx vitest run tests/concordium-{config,identity,x402,signer-policy,seller}.test.ts
                                       5 files, 72 tests passed
MCP server, 19 tools                names and read-only annotations checked directly; the suite itself needs a database
MCP server, read-only mode          10 tools, all read-only
```

The migration chain was applied to an in-memory PostgreSQL (PGlite) from `0000` to `0018`: every file applied,
the three tables exist, `roots.funding_mode` exists and the three tenant-read policies are present. That proves
the SQL parses and applies in order. It is not the PostgreSQL concurrency suite.

The 34 skipped files are the database-backed suites, skipped because this workspace has no PostgreSQL. That has
not changed: **no database-backed test ran**, so `store.ts`, the migration and every SQL path are
type-checked only, not executed. CI, with `TEST_DATABASE_URL` set, is where they run.

Not tested against a live node, a real facilitator, or a wallet. No mainnet transaction was made.

---

## 9. Stage status

| Stage | Status |
|-------|--------|
| 0 — audit and baseline | done (`docs/CONCORDIUM_INTEGRATION_AUDIT.md`) |
| 1 — plan and threat model | done (this document) |
| 2 — configuration and provider seams | done: network, assets, signer, facilitator, registry reader |
| 3 — Agent Card and CIS-8004 identity | done in code: card, hash, badge verification, recording. Hosting and verification tested. On-chain registration is **not** submitted: it must be signed by the owner's wallet, and no wallet is integrated |
| 4 — wallet binding challenge | done in code and tested, except the wallet proof itself: no Concordium verifier is installed, so a real proof returns `unavailable`. Only the non-production mock proof can complete a binding |
| 5 — x402 merchant side | done in code: 402, header, verify, settle, finality, record, release. Exercised only with a scripted facilitator, not a live one |
| 6 — buyer side | intent, comparison, reservation, proposal, the policy gate for a real signer and settlement are done; signing is a handoff by default |
| 7 — receipts, SDK, MCP, UI | receipt builder; SDK read methods (`agentCard`, `concordiumIdentity`, `verifyBadge`, `concordiumStatus`, `concordiumPayment`, `x402Requirements`); four MCP **read** tools (`envelope_agent_card`, `envelope_concordium_identity`, `envelope_concordium_verify_badge`, `envelope_x402_requirements`). No UI, and no MCP tool that signs or pays |
| 8 — hardening | pure security tests are in place; concurrency and RLS tests were not run here |

### Not built, and why

- **MCP action tools** (a tool that returns a payment proposal): the flows around them are untestable in this
  workspace (no database). Shipping an untested MCP action that touches money is worse than naming the gap. The
  read tools and the SDK reads are added; the HTTP routes are ready for an action wrapper once CI covers them.
- **Owner UI** for registration, badge and binding: same reason.
- **CIS-8 registration**: an Envelope Ed25519 key is not a `solana-ed25519` or `fetch-ai-ed25519` key. Registering
  it as one would be false.
- **Live CIS-8004 registration and x402 settlement**: both need an owner-controlled wallet and a configured
  facilitator. Neither exists here.
- **Mainnet**: disabled by default; not attempted.

## 10. How to use it

```bash
# what is configured
curl -s localhost:3000/api/concordium/status | jq

# an agent card, and the hash a registry would anchor
curl -s localhost:3000/api/agents/$KEY/card

# a badge check (needs ENVELOPE_CONCORDIUM_REGISTRY_URL)
curl -s -X POST localhost:3000/api/concordium/badge/verify \
  -H 'content-type: application/json' -d '{"tokenId":"7","agentKey":"'$KEY'"}'

# the 402 challenge of the resource this deployment sells
curl -s -i localhost:3000/api/x402/$ENVELOPE_X402_RESOURCE
```

A buyer-side payment is three calls: `POST /api/concordium/bindings`, `POST /api/concordium/bindings/verify`,
`POST /api/concordium/payments/prepare`. The third returns a proposal, not a payment.
