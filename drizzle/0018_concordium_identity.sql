-- 0018 — Concordium agent identity and x402 evidence.
--
-- Forward only. Nothing here alters a PayPal column or reads one: a Concordium transaction hash lives in
-- `concordium_payments.transaction_hash`, never in `spends.capture_id` or a payout column.
--
-- Three facts are kept apart:
--   • a CIS-8004 registration this gateway confirmed (`concordium_identities`);
--   • a challenge and the wallet binding it produced (`concordium_wallet_bindings`);
--   • a chain payment, buying or selling (`concordium_payments`).
--
-- `roots.funding_mode` makes the difference between a provider hold and an Envelope policy ceiling explicit.
-- Existing rows are `provider-hold`, which is what every existing envelope is. A direct-wallet root has no
-- authorization id and cannot use promise/hold features that assume secured funds.
--
-- The org columns are nullable and never guessed, as in 4.2. RLS is enabled on all three tables with the same
-- policy shape as 0016; the request role's SELECT grant on these tables is an operator step, recorded in
-- docs/CONCORDIUM_INTEGRATION_PLAN.md, because a migration cannot know a deployment's role names.

ALTER TABLE "roots" ADD COLUMN IF NOT EXISTS "funding_mode" text DEFAULT 'provider-hold' NOT NULL;--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "concordium_identities" (
  "id" text PRIMARY KEY NOT NULL,
  "org_id" text,
  "agent_key" text NOT NULL,
  "network" text NOT NULL,
  "registry" text NOT NULL,
  "token_id" text NOT NULL,
  "owner_account" text NOT NULL,
  "agent_wallet" text,
  "agent_uri" text NOT NULL,
  "card_hash" text NOT NULL,
  "status" text DEFAULT 'UNKNOWN' NOT NULL,
  "verified_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "concordium_identities_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "organizations"("id") ON DELETE no action ON UPDATE no action
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "concordium_identities_agent" ON "concordium_identities" ("agent_key","network","registry");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "concordium_identities_token" ON "concordium_identities" ("network","registry","token_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "concordium_identities_org" ON "concordium_identities" ("org_id","created_at");--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "concordium_wallet_bindings" (
  "id" text PRIMARY KEY NOT NULL,
  "org_id" text,
  "agent_key" text NOT NULL,
  "network" text NOT NULL,
  "account" text NOT NULL,
  "challenge" jsonb NOT NULL,
  "challenge_hash" text NOT NULL,
  "agent_sig" text,
  "wallet_proof" jsonb,
  "wallet_scheme" text,
  "status" text DEFAULT 'PENDING' NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "verified_at" timestamp with time zone,
  "revoked_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "concordium_wallet_bindings_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "organizations"("id") ON DELETE no action ON UPDATE no action
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "concordium_bindings_agent" ON "concordium_wallet_bindings" ("agent_key","network","status");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "concordium_bindings_org" ON "concordium_wallet_bindings" ("org_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "concordium_bindings_challenge" ON "concordium_wallet_bindings" ("challenge_hash");--> statement-breakpoint
-- One verified binding per agent and network: a second account cannot quietly become the payer.
CREATE UNIQUE INDEX IF NOT EXISTS "concordium_bindings_one_verified" ON "concordium_wallet_bindings" ("agent_key","network") WHERE "status" = 'VERIFIED';--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "concordium_payments" (
  "id" text PRIMARY KEY NOT NULL,
  "org_id" text,
  "direction" text NOT NULL,
  "root_id" text,
  "leaf_id" text,
  "chain_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "agent_key" text,
  "account" text,
  "network" text NOT NULL,
  "asset_id" text NOT NULL,
  "asset_symbol" text NOT NULL,
  "decimals" integer NOT NULL,
  "amount_atomic" text NOT NULL,
  "amount_minor" integer DEFAULT 0 NOT NULL,
  "recipient" text NOT NULL,
  "resource" text NOT NULL,
  "requirements" jsonb NOT NULL,
  "requirements_hash" text NOT NULL,
  "intent_hash" text,
  "intent" jsonb,
  "status" text NOT NULL,
  "transaction_hash" text,
  "payer" text,
  "facilitator" text,
  "finality" text,
  "receipt" jsonb,
  "problems" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "submitted_at" timestamp with time zone,
  "finalized_at" timestamp with time zone,
  "expires_at" timestamp with time zone,
  CONSTRAINT "concordium_payments_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "organizations"("id") ON DELETE no action ON UPDATE no action,
  CONSTRAINT "concordium_payments_root_id_roots_id_fk" FOREIGN KEY ("root_id") REFERENCES "roots"("id") ON DELETE no action ON UPDATE no action
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "concordium_payments_org" ON "concordium_payments" ("org_id","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "concordium_payments_root" ON "concordium_payments" ("root_id","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "concordium_payments_status" ON "concordium_payments" ("status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "concordium_payments_intent" ON "concordium_payments" ("intent_hash");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "concordium_payments_transaction" ON "concordium_payments" ("transaction_hash");--> statement-breakpoint

ALTER TABLE "concordium_identities" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "concordium_wallet_bindings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "concordium_payments" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP POLICY IF EXISTS "concordium_identities_tenant_read" ON "concordium_identities";--> statement-breakpoint
CREATE POLICY "concordium_identities_tenant_read" ON "concordium_identities" FOR SELECT USING ("org_id" IS NOT NULL AND "org_id" = current_setting('envelope.org_id', true));--> statement-breakpoint
DROP POLICY IF EXISTS "concordium_wallet_bindings_tenant_read" ON "concordium_wallet_bindings";--> statement-breakpoint
CREATE POLICY "concordium_wallet_bindings_tenant_read" ON "concordium_wallet_bindings" FOR SELECT USING ("org_id" IS NOT NULL AND "org_id" = current_setting('envelope.org_id', true));--> statement-breakpoint
DROP POLICY IF EXISTS "concordium_payments_tenant_read" ON "concordium_payments";--> statement-breakpoint
CREATE POLICY "concordium_payments_tenant_read" ON "concordium_payments" FOR SELECT USING ("org_id" IS NOT NULL AND "org_id" = current_setting('envelope.org_id', true));
