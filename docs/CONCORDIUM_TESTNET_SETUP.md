# Concordium testnet setup

This page lists what a testnet run needs, what already works, and what the owner must do in a wallet. It does not
claim that a real payment has happened: none has.

## What is real, and what is not

| Part | State |
|------|-------|
| Agent Card, badge verification against a configured registry reader | Implemented and unit tested |
| Wallet-binding challenge, bindings, identities | Implemented; a real account proof returns `unavailable` because no verifier is configured |
| Signed payment intent, requirement comparison, budget reservation | Implemented and unit tested; the reservation SQL needs a PostgreSQL run |
| Signer | `wallet-handoff` by default: it builds a proposal and signs nothing. `remote` is implemented behind a policy gate, but no signing service is configured here |
| Facilitator | Adapter only; not tested against a live service |
| Real testnet payment, registration, settlement | **Not done** |
| Owner UI | **Not built** |

So today an owner can see the identity, the card and a prepared payment. The transaction cannot be completed yet.

## Accounts

| Role | Address | Needs a key |
|------|---------|-------------|
| Merchant (receives the test payment) | `4C6haY5cSTm3ADfYinJn27VZWhuwVW35LS1uYnaBM1cKiGtt2T` | No. A public address is enough to be paid. |
| Payer (spends the test payment) | An account the owner controls in a wallet | Yes, and only the wallet holds it |

A payer transaction must be approved in the wallet that holds the account. An address alone cannot sign, so no
payment is possible with only the merchant address above.

## Settings

| Variable | Value for a testnet run |
|----------|-------------------------|
| `ENVELOPE_CONCORDIUM_NETWORK` | `testnet` |
| `ENVELOPE_CONCORDIUM_CAIP2_TESTNET` | `ccd:4221332d34e1694168c2a0c0b3fd0f27` (the default) |
| `ENVELOPE_CONCORDIUM_REGISTRY_TESTNET` | The CIS-8004 registry contract on **testnet**. There is no default: the mainnet `10082` is a different contract |
| `ENVELOPE_CONCORDIUM_REGISTRY_URL` | A reader that resolves CIS-8004 tokens. Absent, every badge check reports `unavailable` |
| `ENVELOPE_CONCORDIUM_FACILITATOR_TESTNET` | The x402 facilitator base URL. Absent, every payment is refused |
| `ENVELOPE_CONCORDIUM_SIGNER` | `wallet-handoff` (default). `mock` is refused in production. `remote` needs the next row |
| `ENVELOPE_CONCORDIUM_SIGNER_URL` | The address of your own signing service. Without it, `remote` is reported as `none` and nothing is signed |
| `ENVELOPE_X402_RESOURCE` | The resource name this gateway sells, e.g. `market-data` |
| `ENVELOPE_X402_PRICE_ATOMIC` | The price in atomic units, as a decimal string |
| `ENVELOPE_X402_PAY_TO` | The merchant address above |
| `ENVELOPE_X402_ASSET` | `ccd` |

Do not set `ENVELOPE_CONCORDIUM_DIRECT_WALLET_ROOTS=1` unless you intend to create roots that spend from a wallet
with Envelope as its ceiling.

## What the owner must do

1. Install a Concordium wallet that supports connecting to a web app, and create or import a **testnet** account.
   The documented route is the Concordium Wallet for Web in a Chromium browser; check your wallet's own
   documentation for whether it can connect from a phone.
2. Request test CCD from the faucet in the wallet.
3. Keep the account's key in the wallet. Do not send the key, the seed phrase or a wallet password to anyone,
   including this assistant.
4. When the wallet handoff is wired to a submit path, approve each transaction in the wallet after reading the
   amount, asset and recipient.

## Safety rules this repository keeps

- No private key is read, stored or passed by the gateway.
- No mainnet transaction is made by a test.
- A payment the wallet has not approved stays unsigned.
- A payment that is merely not yet indexed is not treated as failed.

## Next steps, in order

1. A signing service that holds a testnet key. The gateway already refuses to use one without a gate, and the
   gate already claims a payment once over `concordium_payments`; the service itself is yours to run.
2. An owner page that shows the card, the badge verdict and a proposed payment before approval.
3. A live registry reader and a live facilitator, then one real testnet payment from a payer account to the
   merchant address above.
