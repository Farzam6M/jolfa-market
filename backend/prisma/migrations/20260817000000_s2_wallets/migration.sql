-- Apply only with financial writers stopped. No opening entries or inferred allocations.
BEGIN;
LOCK TABLE wallets, wallet_transactions, ledger_accounts, ledger_entries,
  payment_refunds, payments, users, stores IN SHARE ROW EXCLUSIVE MODE;
ALTER TYPE "LedgerEventType" ADD VALUE 'REFUND_HOLD';
ALTER TYPE "LedgerEventType" ADD VALUE 'REFUND_RELEASE';
ALTER TYPE "LedgerAccountOwnerType" ADD VALUE 'REFUND_CLEARING';
CREATE TYPE "WalletSide" AS ENUM ('CUSTOMER','SELLER');
CREATE TABLE account_wallets (
  id text PRIMARY KEY, "userId" text NOT NULL REFERENCES users(id) ON UPDATE CASCADE ON DELETE RESTRICT,
  side "WalletSide" NOT NULL, currency text NOT NULL DEFAULT 'TMN' CHECK(currency='TMN'),
  "cutoverBalance" decimal(20,0) NOT NULL DEFAULT 0,
  "accountId" text NOT NULL UNIQUE REFERENCES ledger_accounts(id) ON UPDATE CASCADE ON DELETE RESTRICT,
  UNIQUE ("userId",side,currency)
);
CREATE TABLE legacy_wallet_reviews (
  "userId" text PRIMARY KEY REFERENCES users(id) ON UPDATE CASCADE ON DELETE RESTRICT,
  "walletId" text UNIQUE, snapshot decimal(12,0), "historyCount" bigint NOT NULL,
  "capturedAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  evidence text, "firstReviewer" text, "secondReviewer" text, "releasedAt" timestamp(3),
  CHECK ("releasedAt" IS NULL OR (COALESCE(length(trim(evidence)),0)>0
    AND "firstReviewer" IS NOT NULL AND "secondReviewer" IS NOT NULL
    AND "firstReviewer"<>"secondReviewer" AND trim("firstReviewer")<>'' AND trim("secondReviewer")<>''))
);
-- Quarantine all nonempty or historically active positions, including Ledger-only ones.
INSERT INTO legacy_wallet_reviews ("userId","walletId",snapshot,"historyCount")
SELECT u.id,w.id,w.balance,h.n FROM users u LEFT JOIN wallets w ON w."userId"=u.id
CROSS JOIN LATERAL (SELECT count(*) n FROM wallet_transactions t WHERE t."walletId"=w.id) h
WHERE w.balance<>0 OR h.n>0 OR EXISTS (
  SELECT 1 FROM ledger_accounts a WHERE a."ownerId"=u.id AND a."ownerType" IN ('CUSTOMER_WALLET','SELLER_WALLET')
  AND (a.balance<>0 OR EXISTS (SELECT 1 FROM ledger_entries e WHERE e."accountId"=a.id))
);
CREATE FUNCTION s2_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'S2 frozen financial history'; END; $$;

-- Protect the binding even if another writer is introduced.
CREATE FUNCTION s2_verify_binding() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM ledger_accounts a WHERE a.id=NEW."accountId"
    AND a."ownerId"=NEW."userId" AND a.currency=NEW.currency
    AND a."ownerType"::text=(NEW.side::text||'_WALLET')) THEN
    RAISE EXCEPTION 'Invalid wallet account binding';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER check_wallet_binding BEFORE INSERT ON account_wallets
FOR EACH ROW EXECUTE FUNCTION s2_verify_binding();
CREATE TRIGGER freeze_account_identity BEFORE UPDATE OF "ownerId","ownerType",currency ON ledger_accounts
FOR EACH ROW EXECUTE FUNCTION s2_frozen();

-- Journals are created before their entries. Check the complete transaction
-- at commit and prohibit later attachments to already committed journals.
CREATE FUNCTION s2_check_journal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.currency <> 'TMN' OR NOT EXISTS (
    SELECT 1 FROM ledger_entries e JOIN ledger_accounts a ON a.id=e."accountId"
    WHERE e."journalId"=NEW.id
    HAVING count(DISTINCT e."accountId") >= 2
      AND bool_and(e.currency=NEW.currency AND e.currency=a.currency)
      AND sum(CASE WHEN e.direction='CREDIT' THEN e.amount ELSE -e.amount END)=0
  ) THEN RAISE EXCEPTION 'Invalid S2 journal %', NEW.id; END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER enforce_s2_journal AFTER INSERT ON journals
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION s2_check_journal();

-- Use an explicit transaction identifier, leaving historical journals sealed.
ALTER TABLE journals ADD COLUMN "postingTransaction" text;
ALTER TABLE journals ALTER COLUMN "postingTransaction" SET DEFAULT txid_current()::text;
CREATE FUNCTION s2_check_append() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM journals j WHERE j.id=NEW."journalId"
      AND j."postingTransaction"=txid_current()::text) THEN
    RAISE EXCEPTION 'Cannot append to a sealed journal';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER enforce_s2_append BEFORE INSERT ON ledger_entries
FOR EACH ROW EXECUTE FUNCTION s2_check_append();

-- Unapproved historical openings must never be treated as funding.
CREATE FUNCTION s2_block_opening() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."eventType"='OPENING_BALANCE' THEN RAISE EXCEPTION 'Opening requires historical review'; END IF;
  NEW."postingTransaction" := txid_current()::text;
  RETURN NEW;
END;
$$;
CREATE TRIGGER s2_seal_journal BEFORE INSERT ON journals
FOR EACH ROW EXECUTE FUNCTION s2_block_opening();

-- A Store establishes ownership only. Never copy a legacy amount.
INSERT INTO ledger_accounts (id,"ownerId","ownerType","updatedAt")
SELECT gen_random_uuid()::text,id,'CUSTOMER_WALLET',CURRENT_TIMESTAMP FROM users
ON CONFLICT ("ownerType","ownerId",currency) DO NOTHING;
INSERT INTO ledger_accounts (id,"ownerId","ownerType","updatedAt")
SELECT gen_random_uuid()::text,"sellerId",'SELLER_WALLET',CURRENT_TIMESTAMP FROM stores
ON CONFLICT ("ownerType","ownerId",currency) DO NOTHING;
INSERT INTO account_wallets(id,"userId",side,"accountId","cutoverBalance")
SELECT gen_random_uuid()::text,u.id,CASE WHEN a."ownerType"='CUSTOMER_WALLET'
  THEN 'CUSTOMER'::"WalletSide" ELSE 'SELLER'::"WalletSide" END,a.id,a.balance
FROM ledger_accounts a JOIN users u ON a."ownerId"=u.id
WHERE a.currency='TMN' AND a."ownerType" IN ('CUSTOMER_WALLET','SELLER_WALLET');

-- A wallet's own positive cutover balance is unavailable pending evidence.
-- New credits on the other side never offset this restriction.
CREATE FUNCTION s2_protect_principal() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE floor_amount numeric;
BEGIN
  SELECT w."cutoverBalance" INTO floor_amount FROM account_wallets w
    JOIN legacy_wallet_reviews r ON r."userId"=w."userId"
    WHERE w."accountId"=OLD.id AND r."releasedAt" IS NULL;
  IF FOUND AND (floor_amount < 0 OR NEW.balance < floor_amount) THEN
    RAISE EXCEPTION 'Historical principal under review';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER preserve_quarantine BEFORE UPDATE OF balance ON ledger_accounts
FOR EACH ROW EXECUTE FUNCTION s2_protect_principal();

CREATE TRIGGER freeze_review_snapshot BEFORE UPDATE OF "userId","walletId",snapshot,"historyCount","capturedAt"
ON legacy_wallet_reviews FOR EACH ROW EXECUTE FUNCTION s2_frozen();
CREATE TRIGGER preserve_review BEFORE DELETE OR TRUNCATE ON legacy_wallet_reviews
FOR EACH STATEMENT EXECUTE FUNCTION s2_frozen();

CREATE TRIGGER freeze_wallets BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON wallets
FOR EACH STATEMENT EXECUTE FUNCTION s2_frozen();
CREATE TRIGGER freeze_history BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON wallet_transactions
FOR EACH STATEMENT EXECUTE FUNCTION s2_frozen();
CREATE TRIGGER freeze_binding BEFORE UPDATE OR DELETE OR TRUNCATE ON account_wallets
FOR EACH STATEMENT EXECUTE FUNCTION s2_frozen();

ALTER TABLE payments ADD COLUMN "walletAccountId" text REFERENCES account_wallets("accountId") ON UPDATE CASCADE ON DELETE RESTRICT;
CREATE UNIQUE INDEX one_s2_wallet_charge ON payments("orderId") WHERE "walletAccountId" IS NOT NULL;
ALTER TABLE payments ADD CONSTRAINT s2_wallet_method CHECK ("walletAccountId" IS NULL OR method='WALLET');
ALTER TABLE payout_requests ADD COLUMN "bankReference" text UNIQUE,
  ADD COLUMN "investigationReason" text, ADD COLUMN "investigationAt" timestamp(3),
  ADD COLUMN "investigationById" text;
CREATE TRIGGER protect_bank_reference BEFORE UPDATE OF "bankReference" ON payout_requests
FOR EACH ROW WHEN (OLD."bankReference" IS NOT NULL AND NEW."bankReference" IS DISTINCT FROM OLD."bankReference")
EXECUTE FUNCTION s2_frozen();
CREATE TABLE refund_obligations (
  id text PRIMARY KEY, "paymentId" text NOT NULL REFERENCES payments(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  amount decimal(12,0) NOT NULL CHECK(amount>0), origin "PaymentRefundOrigin",
  "sourceKey" text NOT NULL UNIQUE, evidence jsonb, "requestedById" text NOT NULL,
  "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "completedAt" timestamp(3),
  "reviewRequired" boolean NOT NULL DEFAULT false
);
CREATE INDEX "refund_obligations_paymentId_completedAt_idx" ON refund_obligations("paymentId","completedAt");
ALTER TABLE payment_refunds ADD COLUMN "obligationId" text REFERENCES refund_obligations(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD COLUMN "decidedById" text, ADD COLUMN "decidedAt" timestamp(3),
  ADD COLUMN "externalReference" text UNIQUE, ADD COLUMN "ledgerHold" boolean NOT NULL DEFAULT false;
CREATE TRIGGER protect_refund_reference BEFORE UPDATE OF "externalReference" ON payment_refunds
FOR EACH ROW WHEN (OLD."externalReference" IS NOT NULL AND NEW."externalReference" IS DISTINCT FROM OLD."externalReference")
EXECUTE FUNCTION s2_frozen();
CREATE UNIQUE INDEX one_refund_completion ON payment_refunds("obligationId")
WHERE "obligationId" IS NOT NULL AND status='PROCESSED';
-- Historical attempts are evidence, not proof of distinct debts. Flag for review only.
INSERT INTO refund_obligations(id,"paymentId",amount,origin,"sourceKey","requestedById","reviewRequired")
SELECT id,"paymentId",amount,origin,'legacy:'||id,"requestedById",true
FROM payment_refunds WHERE status<>'PROCESSED' OR "ledgerStatus" IS DISTINCT FROM 'POSTED';
UPDATE payment_refunds r SET "obligationId"=o.id FROM refund_obligations o WHERE r.id=o.id;
DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='jolfa_app') THEN
    GRANT SELECT, INSERT ON account_wallets, refund_obligations TO jolfa_app;
    GRANT UPDATE ("completedAt") ON refund_obligations TO jolfa_app;
    GRANT SELECT ON legacy_wallet_reviews TO jolfa_app;
    REVOKE UPDATE, DELETE, INSERT ON wallets, wallet_transactions, legacy_wallet_reviews FROM jolfa_app;
  END IF;
END; $$;
COMMIT;
