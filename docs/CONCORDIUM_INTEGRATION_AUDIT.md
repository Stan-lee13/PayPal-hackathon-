# Concordium integration audit

Status: stage 0 of the Concordium integration. This document records what the code does *today*.
It changes no behaviour and no schema. Implementation starts after this audit is reviewed.

Everything below was read from the working tree at the commit named in §1. Where a claim was
checked by running something, §11 says what was run and what it printed. Claims that were not
run are labelled "not executed".

---

## 1. Branch graph and selected base

Inspected with `git branch -a`, `git log`, and `git diff --stat` between each branch.

| Branch | Head | Ahead / behind `main` | Role |
| --- | --- | --- | --- |
| `main` | `7c8290a` | — | default branch; a reduced snapshot (see warning) |
| `freebuff/milestone-3.1-review` | `f992ea5` | ancestor of `main` | security review work |
| `freebuff/milestone-3.2-integrity` | `493fffa` | ancestor of `main` | integrity work |
| `freebuff/milestone-4.1-identity` | `61e1364` | 8 ahead / 1 behind | identity milestone |
| `freebuff/milestone-4.6c-membership-integrity` | `bb45e6f` | 13 ahead / 1 behind | **selected base** |
| `stormbreaker-paypal-2026-11-09` | `471810c` | 2 ahead / 115 behind | older submission |
| `ccr-8487dcc7-qzxc0i` | `3f476af` | 1 ahead / 22 behind | README/branding only |

**Selected base: `freebuff/milestone-4.6c-membership-integrity` at `bb45e6f` (2026-11-26).**
It is the newest tree, it contains 4.1 identity, and it also carries the 4.6d read-side organization
audit work despite the branch name.

Two warnings for the implementer:

1. `main` holds commit `7c8290a` ("Put main back where it was before the milestone branch landed on
   it"). That commit removed milestone files: `lib/accounting/*`, `lib/rails/*`, `drizzle/0009`–`0017`,
   `lib/identity/*`, `app/members`, `app/audit`, and many docs. `main → 4.6c` adds 121 files and
   deletes none. **Do not merge `main` into the base.** It would try to undo milestone work.
2. `4.1` and `4.6c` are one commit behind `main` for the same reason. That is not missing work.

Create the work branch from `bb45e6f`. Do not rewrite history. Do not push to `main`.

---

## 2. Architecture summary

| Layer | Files | What it does |
| --- | --- | --- |
| Authority | `lib/envelope/core.ts` | Ed25519 (WebCrypto) signed authority chain. Versioned, domain-separated bodies; canonical JSON; `narrowingViolations`; `verifyChain`; `SPEND_WINDOW_MS = 5 min`; `MAX_MINOR = 1_000_000_000` |
| Budget engine | `lib/gateway/service.ts` (1668 lines) | `registerRoot`, `admit`, `settle`, `resolvePayoutDoubt`, `checkHold`, `promise`/`keep`/`accept`, `revoke`, `standing`, `treasury`, `syncSpend`, `withSettlementLease` |
| Agent bank | `lib/gateway/bank.ts` (608 lines) | accounts, internal balances, transfers, withdrawals, freezes, spending limits, refunds, Xenoncard issue/charge/cancel |
| Rails | `lib/rails/types.ts` (603), `paypal-rail.ts`, `mock-rail.ts`, `registry.ts` | capability-based provider contract, guarantee declarations, idempotency contract per adapter |
| Accounting | `lib/accounting/*` | two books: `ledger` (internal liability) and `position_entries` (external fact); fees; reconciliation; inter-rail refusal |
| Identity / tenancy | `lib/identity/*`, `lib/auth/context.ts`, `lib/api/next.ts` | OIDC sessions, organizations, memberships, permissions, RLS, organization audit chain |
| HTTP | `lib/api/handlers.ts`, `lib/api/route-policy.ts`, `app/api/**` (63 route files) | handler table, route classification, same-origin + rate limit + session + permission wrapper |
| Clients | `sdk/src/*`, `scripts/agent.ts`, `scripts/mcp.ts` | TypeScript SDK, CLI, MCP server with read/action split and an auditor role |

Storage: PostgreSQL via Drizzle (`lib/db/schema.ts`, 741 lines, 27 tables), migrations `0000`–`0017`
(18 SQL files), PGlite fallback for the in-browser demo.

---

## 3. Existing features that Concordium can reuse

* **Signed, narrowable authority.** A root authority is signed by the owner; children are signed by
  their holder; `narrowingViolations` denies any enlargement of amount, per-payment cap, payees,
  purposes, expiry or depth.
* **Atomic reservation at every ancestor** before money moves, under an advisory lock.
* **Settlement lease + fencing generation** (`spends.settling_at`, `spends.settle_generation`), so one
  worker decides the outcome and a stale worker writes nothing.
* **In-doubt handling.** A retryable provider error marks the payment in doubt; it is never refunded on
  the assumption it did not happen. `resolvePayoutDoubt` requires who/where/when/why and asks the
  provider rather than trusting a caller.
* **Provider idempotency contract** (`Rail.idempotency`, `mayRetryAutomatically`).
* **Two-book accounting** with per-rail, per-currency positions and a refusal-first inter-rail path.
* **Receipt V2** separating the authority Envelope signed from the provider's evidence.
* **Public profile and reference endpoints** (`agentProfile`, `reference`, `verifyReference`) — the raw
  material for an Agent Card already exists.
* **Route policy table** with a test that fails on an unclassified route.
* **MCP read/action separation** and an auditor role that cannot act.

---

## 4. Existing PayPal-specific assumptions

These are the seams a Concordium path must not be pushed through.

| Assumption | Where | Why it breaks for x402 |
| --- | --- | --- |
| A root is backed by an authorization hold | `registerRoot`, `checkHold`, `roots.authorization_id`, capability `funding.authorize-hold` | x402 is an immediate transfer. There is no hold and no void. |
| Funding comes from a principal's instrument | `askApproval`, `funding.approval-link`, `funding.test-instrument` | A Concordium root is funded by a wallet balance, not a checkout approval. |
| Settlement means capture | `settle`, `spends.capture_id`, `CaptureRequest` | x402 settles by an on-chain transfer whose finality is read from a node or facilitator. |
| Delivery means a payout item status | `classifyPayoutItem`, `spends.payout_batch_id`, `payout_item_id` | There is no batch and no item. `SUCCESS` has no meaning here. |
| `SPEND_STATES` names the provider lifecycle | `PAYOUT_PENDING`, `UNCLAIMED`, `REFUND_DUE` (`AWAITING_CAPTURE` is a separate constant) | A transfer has no unclaimed state. Reuse would misdescribe money. |
| Receipt carries `PayPalRefs` | `sdk/src/types.ts`: `captureId`, `payoutBatchId`, `payoutItemId`, `payoutStatus` | A Concordium transaction hash is not a capture or a payout. |
| Refunds are provider refunds | `refund.capture`, `refundOrPark` | An on-chain transfer is not reversible by the payer. |
| `guarantees: "authorization-hold"` | `lib/rails/types.ts`, `docs/RAIL_GUARANTEES.md` | A wallet-backed root can only claim `internal-reservation`. |

**Verdict: x402 does not fit `HoldsRail`.** A dedicated immediate-settlement service is required.
Do not add x402 as a third `ENVELOPE_RAIL_PROVIDER`.

---

## 5. Existing security invariants that must survive

The integration must not weaken any of these. Each is covered by an existing test.

1. A child authority can never enlarge a parent (`narrowingViolations`, `verifyChain`).
2. Every ancestor's remaining budget is reserved atomically before money moves.
3. A signed spend older than `SPEND_WINDOW_MS`, or with a used nonce, is refused.
4. A revoked block denies everything below it.
5. A capture never exceeds its authorization; a payout is attributed only to its own item.
6. Uncertain provider outcomes stay in doubt and are never compensated on a guess.
7. Concurrent duplicates do not each decide the outcome (lease + fencing).
8. A balance can only be paid out at a rail that funded it (`requireProviderLiquidity`).
9. No FX and no cross-rail movement without a real funding leg.
10. A signed receipt proves what Envelope recorded, not that money moved.
11. An organization's records are invisible to another organization (session scope + RLS).
12. Every route is classified, and a session route enforces its permission.
13. A mock rail can never be mistaken for a live one.

---

## 6. Concordium capabilities that are missing today

Searched the whole tree (case-insensitive) for `concordium`, `x402`, `CIS-8004`, `CIS-8`,
`agentWallet`, `X-PAYMENT`, `facilitator`: **no matches.** Nothing exists yet.

| Missing | Needed for |
| --- | --- |
| Concordium account model and network configuration | every step |
| Agent Card route with byte-stable output and SHA-256 | CIS-8004 registration |
| CIS-8004 registration preparation, owner-signed submission, token/contract storage | on-chain identity |
| Badge verification (token → owner → status → URI → hash → card) | trust |
| Wallet-binding challenge (fresh, expiring, single-use) | binding an Envelope key to an account |
| x402 payment requirements endpoint | merchant side |
| Facilitator client (verify/settle, finality) | merchant side |
| Signed Concordium payment intent | buyer side |
| Policy-gated signer boundary | buyer side |
| Chain payment record and receipt extension | evidence |
| Concordium-aware receipt verification (offline vs chain) | evidence |

---

## 7. Proposed architecture

Three isolated domains over the existing policy engine:

```
Identity            Envelope authority            Concordium settlement
CIS-8004            signed delegation             x402 requirements
Agent Card          ancestor caps                 policy-gated signer
Verified badge      revocations, freezes          CCD / PLT transfer
account mapping     budget reservation            facilitator + finality
wallet binding      owner approval                chain receipt
```

Rules:

* Concordium contributes identity and settlement. Envelope keeps authority, limits, approval,
  revocation, audit and the reason a payment was allowed.
* A verified badge is a claim about a registry record and a card hash. It grants no spending
  authority.
* An Envelope Ed25519 key is **not** a CIS-8 `solana-ed25519` or `fetch-ai-ed25519` proof. Bind the
  key to the account with a one-time challenge and publish it as an Envelope-namespaced extension.
  Do not claim a native CIS-8 binding.
* Package surface to resolve at implementation time, not from memory: `@x402/concordium`,
  `@x402/core`, `@concordium/web-sdk`. Read the installed typings; do not invent imports.

---

## 8. Security risks to resolve before payment code

1. **Two signatures, two meanings.** The wallet signature authorizes the transfer; the Envelope
   signature authorizes the spend. One cannot replace the other.
2. **A raw key in the agent's hands defeats Envelope.** If an autonomous agent can sign any
   Concordium transfer, Envelope only constrains the payments that go through its own tools. The
   signer must refuse everything except a valid, single-use authorization for the exact payment.
3. **A 402 response is not an instruction.** Before signing, compare recipient, asset, network and
   atomic amount with the signed intent and all ancestor caps. A merchant must not be able to change
   `payTo` and still obtain a valid authorization.
4. **No hold.** A direct wallet payment cannot promise escrow or recall. A wallet-backed root must
   declare `internal-reservation` and must disable or redefine `promise`, `keep`, `checkHold` and
   `closeRoot` semantics that assume held funds.
5. **No PayPal columns.** `capture_id`, `payout_batch_id`, `payout_item_id` and `refund_id` must stay
   PayPal-only. Chain payments get their own table.
6. **Asset identity.** Symbol is not identity. Store network, asset id, decimals and atomic amount;
   never float arithmetic.
7. **Verification must fail closed.** An unreachable node, unknown registry, `not_found`, or
   `hash_mismatch` must never render as a valid badge.
8. **Evolving standards.** The Concordium identity extension for x402 is not stable. Do not make a
   proposal a dependency of the base flow.

---

## 9. Required database changes (proposal, migration `0018`)

Forward-only. Historical migrations are not edited. New tables only; no PayPal column changes.

```
concordium_agent_links
  id, agent_key, org_id (nullable), network, registry_contract,
  token_id, token_address, owner_account, agent_wallet,
  agent_uri, card_hash, status (PENDING|ACTIVE|REVOKED|UNKNOWN),
  registered_at, verified_at, verification_source
  unique (network, registry_contract, token_id)
  unique (agent_key, network)

concordium_wallet_bindings
  id, agent_key, network, account, challenge_id, challenge_expires_at,
  proof, status (PENDING|VERIFIED|REVOKED), verified_at, revoked_at
  unique (challenge_id)
  unique (agent_key, network, account) where status = VERIFIED

concordium_payments
  id, spend_id (nullable), intent_id, network, asset_id, decimals,
  amount_atomic, payer, recipient, resource, requirements_hash,
  tx_hash, facilitator_ref, state, finality, created_at, verified_at
  unique (tx_hash)
  unique (intent_id)
```

Also required: organization scoping plus RLS on every new table, `audit_log` events for
registration, binding, payment submission and settlement, and rate limits on the public card route.
`docs/MILESTONE_4_DATABASE_TENANCY_INVENTORY.md` describes the RLS pattern to copy.

Payment state machine (conceptual, to be reconciled with the existing spend states):

```
prepared → reserved → awaiting_signature → signed → submitted → verifying
        → finalized | failed | expired | in_doubt
```

`in_doubt` releases nothing. Only a verified terminal failure releases the reservation, once.

---

## 10. Required API, SDK and MCP changes

Routes (each must be added to `lib/api/route-policy.ts`, or the route test fails):

| Route | Category |
| --- | --- |
| `GET /api/agents/:key/card` | public |
| `GET /api/agents/:key/concordium` | public |
| `GET /api/concordium/verify/:token` | public |
| `POST /api/concordium/binding/challenge` | signed-agent |
| `POST /api/concordium/binding/verify` | signed-agent |
| `POST /api/concordium/registration/prepare` | signed-owner |
| `POST /api/concordium/registration/confirm` | signed-owner |
| `GET /api/concordium/registration/:id` | session + `envelope.read` |
| `GET /api/x402/:resource` | public (402 or resource) |
| `POST /api/x402/:resource/verify` | webhook-style |
| `GET /api/concordium/payments/:id` | session + `payment.read` |

SDK (`sdk/src`): Concordium identity types, Agent Card type, badge verification, binding challenge,
payment intent, signer interface, x402 client, chain-aware receipt verification. Keep `ReceiptV1` and
`ReceiptV2` untouched; add a new version.

MCP (`scripts/mcp.ts`): read tools `envelope_concordium_agent`, `envelope_concordium_verify_badge`,
`envelope_concordium_card`, `envelope_concordium_payment_status`, `envelope_x402_requirements`;
action tools `envelope_concordium_prepare_registration`,
`envelope_concordium_prepare_wallet_binding`, `envelope_x402_prepare_payment`. Action tools return a
signable proposal; they never take key material and never sign.

---

## 11. Baseline recorded before any change

Environment: fresh cloud VM, this chat's workspace, branch
`freebuff/milestone-4.6c-membership-integrity`, HEAD `bb45e6f`.

| Check | Command | Result |
| --- | --- | --- |
| Dependencies | `npm ci` | ok, `node_modules` populated from `package-lock.json` |
| Typecheck | `npx tsc --noEmit` | **exit 0** |
| Tests | `npx vitest run` | **7 files / 200 tests passed, 34 files / 274 tests skipped** |
| Full suite | needs `TEST_DATABASE_URL` | **not executed here** |

Why the full suite did not run: `tests/global-setup.ts` requires `TEST_DATABASE_URL`, and this VM has
no PostgreSQL server and no Docker. Installing one was refused (`apt` list directory is not writable
by this user). Without the variable, the database suites skip and print a warning; they do not pass.
Setting `REQUIRE_TEST_DB=1` or `CI` makes that a hard failure instead.

The full suite was run for this same commit in CI (run #21, both `acceptance (16)` and
`acceptance (18)` jobs succeeded, 41 files / 669 tests). That run is evidence for `bb45e6f`; it is not
evidence for any change made after it. To reproduce locally:

```
DATABASE_URL=postgres://postgres@127.0.0.1:5432/envelope_test \
TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5432/envelope_test \
REQUIRE_TEST_DB=1 CI=true DB_POOL_MAX=8 npx vitest run
```

Untracked before the work: `artifacts/` (three PNGs). Not mine, left alone.

---

## 12. Open technical decisions

1. **Signer boundary.** Wallet handoff only, or a hosted policy-gated signer? A hosted signer needs
   key management, and a compromised one defeats Envelope. Stage 6 can ship the interface plus a mock
   and testnet signer, with production signing disabled.
2. **Facilitator.** Run one, or use a hosted one? Sponsorship means the operator pays fees, so it needs
   its own funding and abuse controls.
3. **Wallet-backed roots.** A new `funding_mode` on `roots`, or a separate root table? The first keeps
   the engine; the second keeps the PayPal assumptions clean.
4. **Chain receipt shape.** New `ReceiptV3`, or an extension object on V2? V2 stays verifiable either
   way.
5. **Agent Card scope.** Which profile fields are public? The existing profile endpoint was written for
   a public demo; a tenant agent must not publish balances or membership.
6. **Which networks.** Testnet first. Mainnet registry contracts `10082.0` (CIS-8004) and `10081.0`
   (CIS-8) must be configuration, never defaults, and must never be used on testnet.

---

## 13. Implementation order (agreed)

* Stage 0 — this audit. Done.
* Stage 1 — plan and threat model (`docs/CONCORDIUM_INTEGRATION_PLAN.md`).
* Stage 2 — configuration and provider abstractions; no money moves.
* Stage 3 — Agent Card, CIS-8004 registration, badge verification.
* Stage 4 — wallet-binding challenge.
* Stage 5 — x402 merchant side, with a fixture facilitator and a protected resource.
* Stage 6 — buyer side: signed intent and policy-gated signer interface.
* Stage 7 — chain payments, receipts, API, SDK, MCP, UI.
* Stage 8 — hardening, concurrency, RLS, testnet.

After each stage: typecheck, the tests that cover it, and confirmation that the PayPal path still
passes. No single huge patch.
