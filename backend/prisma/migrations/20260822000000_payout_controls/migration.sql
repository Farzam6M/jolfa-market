BEGIN;
-- Existing approvals may already have reached the bank. Never arm them.
ALTER TABLE payout_requests
  ADD COLUMN "payoutPostingTx" text,
  ADD COLUMN "dispatchReady" boolean NOT NULL DEFAULT false,
  ADD COLUMN "dispatchAt" timestamp(3),
  ADD COLUMN "dispatchById" text,
  ADD COLUMN "bankEvidence" text UNIQUE;

CREATE TABLE payout_non_payments (
  "payoutId" text PRIMARY KEY REFERENCES payout_requests(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  "bankReference" text NOT NULL UNIQUE CHECK ("bankReference"=btrim("bankReference") AND length("bankReference") BETWEEN 1 AND 200),
  evidence text NOT NULL UNIQUE CHECK (length(btrim(evidence)) BETWEEN 1 AND 200),
  amount decimal(12,0) NOT NULL CHECK (amount>0 AND amount<=999999999999),
  currency text NOT NULL CHECK (currency='TMN'),
  "bankIban" text NOT NULL,
  "verifiedAt" timestamp(3) NOT NULL
);
-- Serialize any future evidence import with bank outcome recording.
-- No importer or application write grant is introduced here.
CREATE FUNCTION s5_validate_non_payment() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p payout_requests%ROWTYPE;
BEGIN
  SELECT * INTO STRICT p FROM payout_requests WHERE id=NEW."payoutId" FOR UPDATE;
  IF p.status<>'APPROVED' OR p."investigationAt" IS NULL OR p."dispatchReady"
    OR p."approvedAt" IS NULL OR NEW."verifiedAt"<COALESCE(p."dispatchAt",p."approvedAt")
    OR NEW."verifiedAt">(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
    OR p.amount<>NEW.amount OR p."bankIban"<>NEW."bankIban"
    OR EXISTS (SELECT 1 FROM payout_requests WHERE "bankReference"=NEW."bankReference" OR "bankEvidence"=NEW.evidence)
    OR EXISTS (SELECT 1 FROM historical_payout_reviews WHERE "payoutId"=p.id)
  THEN RAISE EXCEPTION 'Non-payment conflicts with payout'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER s5_validate_non_payment BEFORE INSERT ON payout_non_payments
FOR EACH ROW EXECUTE FUNCTION s5_validate_non_payment();
CREATE TRIGGER preserve_non_payment BEFORE UPDATE OR DELETE OR TRUNCATE ON payout_non_payments
FOR EACH STATEMENT EXECUTE FUNCTION s2_frozen();
REVOKE ALL ON payout_non_payments FROM PUBLIC;
DO $$ BEGIN
  IF to_regrole('jolfa_app') IS NOT NULL THEN
    REVOKE ALL ON payout_non_payments FROM jolfa_app;
    GRANT SELECT ON payout_non_payments TO jolfa_app;
  END IF;
END; $$;

CREATE FUNCTION s5_payout_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Bind a new journal to a source mutation in this same transaction.
  NEW."payoutPostingTx" := txid_current()::text;
  IF TG_OP='INSERT' THEN
    IF NEW.status<>'REQUESTED' OR NEW.amount<=0 OR NEW."requestedById"<>NEW."sellerId"
      OR NEW."dispatchReady" OR NEW."dispatchAt" IS NOT NULL OR NEW."investigationAt" IS NOT NULL
    THEN RAISE EXCEPTION 'Invalid payout request'; END IF;
  ELSE
    IF (OLD.id, OLD."sellerId", OLD.amount, OLD."idempotencyKey", OLD."bankIban", OLD."bankAccountHolder",
        OLD."bankCardNumber", OLD."bankName", OLD."requestedById", OLD."createdAt")
       IS DISTINCT FROM
       (NEW.id, NEW."sellerId", NEW.amount, NEW."idempotencyKey", NEW."bankIban", NEW."bankAccountHolder",
        NEW."bankCardNumber", NEW."bankName", NEW."requestedById", NEW."createdAt")
      OR OLD.status IN ('PROCESSED','FAILED','REJECTED')
      OR (OLD.status='REQUESTED' AND NEW.status NOT IN ('APPROVED','REJECTED'))
      OR (OLD.status='APPROVED' AND NEW.status NOT IN ('APPROVED','PROCESSED','FAILED'))
      OR (OLD.status='APPROVED' AND (OLD."approvedAt",OLD."approvedById")
          IS DISTINCT FROM (NEW."approvedAt",NEW."approvedById"))
      OR (OLD."investigationAt" IS NOT NULL AND
          (OLD."investigationAt",OLD."investigationById",OLD."investigationReason")
          IS DISTINCT FROM (NEW."investigationAt",NEW."investigationById",NEW."investigationReason"))
      OR (OLD."dispatchAt" IS NOT NULL AND (OLD."dispatchAt",OLD."dispatchById")
          IS DISTINCT FROM (NEW."dispatchAt",NEW."dispatchById"))
      OR (NEW."dispatchReady" AND OLD.status<>'REQUESTED')
      OR (OLD."dispatchAt" IS NULL AND NEW."dispatchAt" IS NOT NULL AND
           (NOT OLD."dispatchReady" OR NEW.status<>'APPROVED' OR NEW."investigationAt" IS NOT NULL))
      OR (NEW.status IN ('PROCESSED','FAILED') AND (OLD."dispatchReady" OR OLD."approvedAt" IS NULL))
      OR (OLD.status='APPROVED' AND NEW.status='APPROVED'
          AND NEW."investigationAt" IS NULL AND NEW."dispatchAt" IS NULL)
      OR (NEW.status='APPROVED' AND NEW."dispatchReady"
          AND (NEW."approvedAt" IS NULL OR NEW."approvedById" IS NULL))
      OR (NEW.status<>'APPROVED' AND EXISTS (SELECT 1 FROM historical_payout_reviews WHERE "payoutId"=NEW.id))
      OR (EXISTS (SELECT 1 FROM historical_payout_reviews WHERE "payoutId"=NEW.id)
          AND (OLD.status<>'APPROVED' OR NEW."investigationAt" IS NULL))
    THEN RAISE EXCEPTION 'Invalid payout transition'; END IF;
  END IF;
  IF (NEW."dispatchAt" IS NULL)<>(NEW."dispatchById" IS NULL)
    OR (NEW."dispatchReady" AND (NEW.status<>'APPROVED' OR NEW."dispatchAt" IS NOT NULL OR NEW."investigationAt" IS NOT NULL))
    OR (NEW.status NOT IN ('PROCESSED','FAILED') AND (NEW."bankReference" IS NOT NULL OR NEW."bankEvidence" IS NOT NULL))
    OR (NEW.status IN ('PROCESSED','FAILED') AND
      (COALESCE(length(trim(NEW."bankReference")),0) NOT BETWEEN 1 AND 200
       OR NEW."bankReference"<>trim(NEW."bankReference")
       OR COALESCE(length(trim(NEW."bankEvidence")),0) NOT BETWEEN 1 AND 200
       OR NEW."processedById" IS NULL OR NEW."processedAt" IS NULL))
    OR (NEW.status='FAILED' AND (NEW."investigationAt" IS NULL OR NOT EXISTS (
      SELECT 1 FROM payout_non_payments n WHERE n."payoutId"=NEW.id AND n.amount=NEW.amount
        AND n."bankIban"=NEW."bankIban" AND n."bankReference"=NEW."bankReference"
        AND n.evidence=NEW."bankEvidence" AND n."verifiedAt">=COALESCE(NEW."dispatchAt",NEW."approvedAt")
        AND n."verifiedAt"<=(CURRENT_TIMESTAMP AT TIME ZONE 'UTC'))))
    OR (NEW.status='PROCESSED' AND EXISTS (SELECT 1 FROM payout_non_payments n
      WHERE n."payoutId"=NEW.id OR n."bankReference"=NEW."bankReference" OR n.evidence=NEW."bankEvidence"))
  THEN RAISE EXCEPTION 'Invalid bank outcome'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER s5_payout_change BEFORE INSERT OR UPDATE ON payout_requests
FOR EACH ROW EXECUTE FUNCTION s5_payout_change();
CREATE TRIGGER s5_preserve_payout BEFORE DELETE OR TRUNCATE ON payout_requests
FOR EACH STATEMENT EXECUTE FUNCTION s2_frozen();

-- Both sides of the association are checked, including direct journal inserts.
CREATE FUNCTION s5_check_payout() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p payout_requests%ROWTYPE; event text; j journals%ROWTYPE;
BEGIN
  IF TG_TABLE_NAME='journals' THEN
    IF NEW."eventType" NOT IN ('PAYOUT_RESERVE','PAYOUT_PROCESSED','PAYOUT_RELEASE') THEN RETURN NULL; END IF;
    SELECT * INTO STRICT p FROM payout_requests WHERE id=NEW."eventId";
    IF p."payoutPostingTx" IS DISTINCT FROM txid_current()::text
      OR (NEW."eventType"='PAYOUT_RESERVE' AND p.status<>'REQUESTED')
    THEN RAISE EXCEPTION 'No matching payout transition'; END IF;
  ELSE
    SELECT * INTO STRICT p FROM payout_requests WHERE id=NEW.id;
    -- Recording uncertainty must remain possible for damaged historic cases.
    IF p.status='APPROVED' AND p."investigationAt" IS NOT NULL THEN RETURN NULL; END IF;
  END IF;
  IF EXISTS (SELECT 1 FROM journals x WHERE x."eventId"=p.id AND
    ((x."eventType"='PAYOUT_RELEASE' AND p.status NOT IN ('FAILED','REJECTED'))
     OR (x."eventType"='PAYOUT_PROCESSED' AND p.status<>'PROCESSED')))
  THEN RAISE EXCEPTION 'Conflicting payout closure'; END IF;
  FOREACH event IN ARRAY ARRAY['PAYOUT_RESERVE', CASE WHEN p.status='PROCESSED' THEN 'PAYOUT_PROCESSED'
    WHEN p.status IN ('REJECTED','FAILED') THEN 'PAYOUT_RELEASE' END] LOOP
    CONTINUE WHEN event IS NULL;
    SELECT * INTO STRICT j FROM journals WHERE "eventId"=p.id AND "eventType"::text=event;
    IF j.currency<>'TMN' OR j."postingTransaction" IS NULL
      OR (event<>'PAYOUT_RESERVE' AND j."postingTransaction"<>txid_current()::text)
      OR (SELECT count(*) FROM ledger_entries WHERE "journalId"=j.id)<>2
      OR NOT EXISTS (SELECT 1 FROM ledger_entries e JOIN ledger_accounts a ON a.id=e."accountId"
        WHERE e."journalId"=j.id AND e.currency='TMN' AND a.currency='TMN' AND e.amount=p.amount
          AND a."ownerType"='PAYOUT_CLEARING' AND a."ownerId"='PLATFORM'
          AND e.direction::text=CASE WHEN event='PAYOUT_RESERVE' THEN 'CREDIT' ELSE 'DEBIT' END)
      OR NOT EXISTS (SELECT 1 FROM ledger_entries e JOIN ledger_accounts a ON a.id=e."accountId"
        WHERE e."journalId"=j.id AND e.currency='TMN' AND a.currency='TMN' AND e.amount=p.amount
          AND e.direction::text=CASE WHEN event='PAYOUT_RESERVE' THEN 'DEBIT' ELSE 'CREDIT' END
          AND ((event='PAYOUT_PROCESSED' AND a."ownerType"='PLATFORM_CASH' AND a."ownerId"='PLATFORM')
            OR (event<>'PAYOUT_PROCESSED' AND a."ownerType"='SELLER_WALLET' AND a."ownerId"=p."sellerId")))
    THEN RAISE EXCEPTION 'Invalid payout journal'; END IF;
  END LOOP;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER s5_payout_source AFTER INSERT OR UPDATE ON payout_requests
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION s5_check_payout();
CREATE CONSTRAINT TRIGGER s5_payout_legs AFTER INSERT ON journals
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION s5_check_payout();
COMMIT;
