BEGIN;
CREATE TYPE "WalletTopUpStatus" AS ENUM
  ('PENDING','REQUIRES_REVIEW','FAILED','CANCELLED','VERIFIED','CREDITED');

CREATE TABLE wallet_top_ups (
  id text PRIMARY KEY,
  "userId" text NOT NULL,
  "walletAccountId" text NOT NULL REFERENCES account_wallets("accountId") ON UPDATE RESTRICT ON DELETE RESTRICT,
  amount decimal(12,0) NOT NULL CHECK (amount > 0 AND amount <= 999999999999),
  currency text NOT NULL DEFAULT 'TMN' CHECK (currency='TMN'),
  status "WalletTopUpStatus" NOT NULL DEFAULT 'PENDING',
  "idempotencyKey" text NOT NULL CHECK (length(trim("idempotencyKey")) BETWEEN 1 AND 128),
  provider text,
  "providerReference" text,
  "verificationReference" text,
  "verifiedAt" timestamp(3),
  "creditedAt" timestamp(3),
  "failureCode" text,
  "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" timestamp(3) NOT NULL,
  UNIQUE ("userId","idempotencyKey"),
  UNIQUE (provider,"providerReference"),
  UNIQUE (provider,"verificationReference"),
  CHECK ("providerReference" IS NULL OR (provider IS NOT NULL AND trim(provider)<>'' AND trim("providerReference")<>'')),
  -- A future provider deployment must replace this with evidence and
  -- journal constraints. A reference alone never authorizes a credit.
  CONSTRAINT s4_no_provider CHECK (status NOT IN ('VERIFIED','CREDITED')
    AND "verificationReference" IS NULL AND "verifiedAt" IS NULL AND "creditedAt" IS NULL)
);
CREATE INDEX "wallet_top_ups_userId_createdAt_id_idx" ON wallet_top_ups("userId","createdAt",id);

CREATE FUNCTION s4_check_top_up() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.status<>'PENDING' OR NOT EXISTS (
      SELECT 1 FROM account_wallets w JOIN ledger_accounts a ON a.id=w."accountId"
      JOIN users u ON u.id=w."userId"
      WHERE w."accountId"=NEW."walletAccountId" AND w."userId"=NEW."userId"
        AND w.side='CUSTOMER' AND w.currency=NEW.currency AND a.currency=w.currency
        AND a."ownerType"='CUSTOMER_WALLET' AND a."ownerId"=w."userId"
        AND a.status='ACTIVE' AND u.status='ACTIVE' AND u."deletedAt" IS NULL
        AND NOT EXISTS (SELECT 1 FROM legacy_wallet_reviews r
          WHERE r."userId"=w."userId" AND r."releasedAt" IS NULL)
    ) THEN RAISE EXCEPTION 'Invalid customer funding request'; END IF;
  ELSE
    IF (NEW.id,NEW."userId",NEW."walletAccountId",NEW.amount,NEW.currency,NEW."idempotencyKey",NEW."createdAt")
       IS DISTINCT FROM
       (OLD.id,OLD."userId",OLD."walletAccountId",OLD.amount,OLD.currency,OLD."idempotencyKey",OLD."createdAt")
       OR (OLD.provider IS NOT NULL AND OLD.provider IS DISTINCT FROM NEW.provider)
       OR (OLD."providerReference" IS NOT NULL AND OLD."providerReference" IS DISTINCT FROM NEW."providerReference")
       OR OLD.status<>'PENDING' OR NEW.status NOT IN ('PENDING','REQUIRES_REVIEW','FAILED','CANCELLED')
    THEN RAISE EXCEPTION 'Invalid top-up transition'; END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER s4_check_top_up BEFORE INSERT OR UPDATE ON wallet_top_ups
FOR EACH ROW EXECUTE FUNCTION s4_check_top_up();
CREATE TRIGGER s4_preserve_top_ups BEFORE DELETE OR TRUNCATE ON wallet_top_ups
FOR EACH STATEMENT EXECUTE FUNCTION s2_frozen();

REVOKE ALL ON wallet_top_ups FROM PUBLIC;
DO $$ BEGIN
  IF to_regrole('jolfa_app') IS NOT NULL THEN
    REVOKE ALL ON wallet_top_ups FROM jolfa_app;
    GRANT SELECT ON wallet_top_ups TO jolfa_app;
  END IF;
END; $$;
COMMIT;
