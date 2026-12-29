-- Additive, run only at authorized cutover with financial writers stopped.
BEGIN;
-- Recover omitted S2 review markers from frozen facts only. Never assign
-- an amount from these facts to a customer or seller account.
INSERT INTO legacy_wallet_reviews ("userId","walletId",snapshot,"historyCount")
SELECT u.id,w.id,w.balance,h.n FROM users u LEFT JOIN wallets w ON w."userId"=u.id
CROSS JOIN LATERAL (SELECT count(*) n FROM wallet_transactions t WHERE t."walletId"=w.id) h
WHERE h.n>0 OR w.balance<>0 OR EXISTS (
  SELECT 1 FROM account_wallets b WHERE b."userId"=u.id AND b."cutoverBalance"<>0
)
ON CONFLICT ("userId") DO NOTHING;

CREATE TABLE historical_payout_reviews (
  "payoutId" text PRIMARY KEY REFERENCES payout_requests(id) ON DELETE RESTRICT,
  "sellerId" text NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  reason text NOT NULL, "openedAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "historical_payout_reviews_sellerId_idx" ON historical_payout_reviews("sellerId");

-- S2 journals have a posting transaction. Missing or older reservations
-- need proof, including terminal payouts with no closing evidence.
INSERT INTO historical_payout_reviews ("payoutId","sellerId",reason)
SELECT p.id,p."sellerId", CASE
  WHEN r.id IS NULL THEN 'MISSING_RESERVATION'
  WHEN p.status IN ('APPROVED','REQUESTED') THEN 'OPEN_LEGACY_PAYOUT'
  WHEN p.status='PROCESSED' THEN 'VERIFY_BANK_SETTLEMENT'
  ELSE 'VERIFY_RELEASE' END
FROM payout_requests p
LEFT JOIN journals r ON r."eventType"='PAYOUT_RESERVE' AND r."eventId"=p.id
LEFT JOIN journals c ON c."eventId"=p.id AND c."eventType"::text=
  CASE WHEN p.status='PROCESSED' THEN 'PAYOUT_PROCESSED' ELSE 'PAYOUT_RELEASE' END
WHERE r.id IS NULL OR (r."postingTransaction" IS NULL AND p.status IN ('REQUESTED','APPROVED'))
   OR (p.status='PROCESSED' AND NULLIF(trim(p."bankReference"),'') IS NULL)
   OR (p.status IN ('PROCESSED','FAILED','REJECTED') AND c.id IS NULL)
   OR r.currency<>'TMN'
   OR EXISTS (SELECT 1 FROM journals x WHERE x."eventId"=p.id
       AND x."eventType" IN ('PAYOUT_PROCESSED','PAYOUT_RELEASE')
       AND (p.status IN ('APPROVED','REQUESTED') OR x.id IS DISTINCT FROM c.id))
   OR (c.id IS NOT NULL AND (c.currency<>'TMN'
       OR (SELECT count(*) FROM ledger_entries e WHERE e."journalId"=c.id)<>2
       OR NOT EXISTS (SELECT 1 FROM ledger_entries e JOIN ledger_accounts a ON a.id=e."accountId"
         WHERE e."journalId"=c.id AND a."ownerType"='PAYOUT_CLEARING' AND a."ownerId"='PLATFORM'
           AND e.direction='DEBIT' AND e.amount=p.amount AND e.currency='TMN' AND a.currency='TMN')
       OR NOT EXISTS (SELECT 1 FROM ledger_entries e JOIN ledger_accounts a ON a.id=e."accountId"
         WHERE e."journalId"=c.id AND e.direction='CREDIT' AND e.amount=p.amount
           AND e.currency='TMN' AND a.currency='TMN'
           AND ((p.status='PROCESSED' AND a."ownerType"='PLATFORM_CASH' AND a."ownerId"='PLATFORM')
             OR (p.status IN ('FAILED','REJECTED') AND a."ownerType"='SELLER_WALLET' AND a."ownerId"=p."sellerId")))))
   OR (SELECT count(*) FROM ledger_entries e WHERE e."journalId"=r.id)<>2
   OR NOT EXISTS (SELECT 1 FROM ledger_entries e JOIN ledger_accounts a ON a.id=e."accountId"
       WHERE e."journalId"=r.id AND a."ownerType"='SELLER_WALLET' AND a."ownerId"=p."sellerId"
       AND e.direction='DEBIT' AND e.amount=p.amount AND e.currency='TMN' AND a.currency='TMN')
   OR NOT EXISTS (SELECT 1 FROM ledger_entries e JOIN ledger_accounts a ON a.id=e."accountId"
       WHERE e."journalId"=r.id AND a."ownerType"='PAYOUT_CLEARING' AND a."ownerId"='PLATFORM'
       AND e.direction='CREDIT' AND e.amount=p.amount AND e.currency='TMN' AND a.currency='TMN');

-- Reuse S2 cases. A review record is not a second seller liability.
-- Do not infer the origin or change an old attempt's status or amount.
INSERT INTO refund_obligations(id,"paymentId",amount,origin,"sourceKey","requestedById","reviewRequired")
SELECT gen_random_uuid()::text,r."paymentId",r.amount,r.origin,'legacy:'||r.id,r."requestedById",true
FROM payment_refunds r
WHERE r."obligationId" IS NULL AND (r.origin IS NULL OR r.status<>'PROCESSED'
  OR r."ledgerStatus" IS DISTINCT FROM 'POSTED' OR NOT EXISTS (
    SELECT 1 FROM journals j WHERE
      (r.origin='POST_DELIVERY_REFUND' AND j."eventType"='REFUND' AND j."eventId"=r.id)
      OR (r.origin='PRE_DELIVERY_CANCELLATION' AND j."eventType"='PAYMENT_REVERSED' AND j."eventId"=r."paymentId")))
ON CONFLICT ("sourceKey") DO NOTHING;

CREATE TRIGGER historical_payout_preserve BEFORE UPDATE OR DELETE OR TRUNCATE ON historical_payout_reviews
FOR EACH STATEMENT EXECUTE FUNCTION s2_frozen();

CREATE TABLE remediation_batches (
  id text PRIMARY KEY, digest text NOT NULL UNIQUE CHECK (digest ~ '^[0-9a-f]{64}$'),
  manifest jsonb NOT NULL, "submittedBy" text NOT NULL, "submittedAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK (manifest->>'batchId'=id AND jsonb_typeof(manifest->'accounts')='array')
);
CREATE TABLE remediation_approvals (
  "batchId" text NOT NULL REFERENCES remediation_batches(id) ON UPDATE CASCADE ON DELETE RESTRICT,
  reviewer text NOT NULL, "approvedAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("batchId", reviewer)
);
CREATE TABLE remediation_receipts (
  "batchId" text PRIMARY KEY REFERENCES remediation_batches(id) ON UPDATE CASCADE ON DELETE RESTRICT,
  "appliedBy" text NOT NULL, "appliedAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "transactionId" text NOT NULL UNIQUE
);

-- No shared application login may act as reviewer. Membership is provisioned
-- separately by the owner. Never accept a reviewer identity from a manifest.
CREATE FUNCTION hr_authorize() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE who text := session_user;
BEGIN
  IF who IN ('jolfa_app','jolfa_maintenance') OR current_user <> session_user
     OR (SELECT rolsuper FROM pg_roles WHERE rolname=who) THEN
    RAISE EXCEPTION 'Dedicated remediation login required';
  END IF;
  IF TG_TABLE_NAME='remediation_approvals' THEN
    IF NOT pg_has_role(session_user,'jolfa_hr_reviewer','MEMBER') OR EXISTS (
      SELECT 1 FROM remediation_batches WHERE id=NEW."batchId" AND "submittedBy"=who
    ) OR EXISTS (SELECT 1 FROM remediation_receipts WHERE "batchId"=NEW."batchId")
    THEN RAISE EXCEPTION 'Independent reviewer required'; END IF;
    NEW.reviewer := who;
    NEW."approvedAt" := CURRENT_TIMESTAMP;
  ELSIF TG_TABLE_NAME='remediation_batches' THEN
    IF NOT pg_has_role(session_user,'jolfa_hr_operator','MEMBER') THEN RAISE EXCEPTION 'Operator required'; END IF;
    NEW."submittedBy" := who;
    NEW."submittedAt" := CURRENT_TIMESTAMP;
  ELSE
    IF NOT pg_has_role(session_user,'jolfa_hr_operator','MEMBER') OR
      (SELECT count(*) FROM remediation_approvals WHERE "batchId"=NEW."batchId" AND reviewer<>who)<2
      OR EXISTS (SELECT 1 FROM remediation_approvals WHERE "batchId"=NEW."batchId" AND reviewer=who)
    THEN RAISE EXCEPTION 'Two independent approvals required'; END IF;
    NEW."appliedBy" := who;
    NEW."appliedAt" := CURRENT_TIMESTAMP;
    NEW."transactionId" := txid_current()::text;
  END IF;
  RETURN NEW;
END;
$$;
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['remediation_batches','remediation_approvals','remediation_receipts'] LOOP
    EXECUTE format('CREATE TRIGGER authorize BEFORE INSERT ON %I FOR EACH ROW EXECUTE FUNCTION hr_authorize()',t);
    EXECUTE format('CREATE TRIGGER immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION s2_frozen()',t);
  END LOOP;
END;
$$;
-- Only a receipt in this transaction permits a release, and only for
-- the reviewed owner. The S2 snapshot and its principal guard stay intact.
CREATE FUNCTION hr_check_release() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."releasedAt" IS NOT NULL OR NEW."releasedAt" IS NULL OR NOT EXISTS (
    SELECT 1 FROM remediation_receipts r JOIN remediation_batches b ON b.id=r."batchId"
      CROSS JOIN LATERAL jsonb_array_elements(b.manifest->'accounts') a
    WHERE r."transactionId"=txid_current()::text AND a->>'userId'=OLD."userId"
      AND a->>'action'='RELEASE' AND NEW.evidence=b.digest
      AND (SELECT count(*) FROM remediation_approvals v WHERE v."batchId"=b.id
        AND v.reviewer IN (NEW."firstReviewer",NEW."secondReviewer"))=2
  ) THEN RAISE EXCEPTION 'Missing approved historical release'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER approved_release BEFORE UPDATE ON legacy_wallet_reviews
FOR EACH ROW EXECUTE FUNCTION hr_check_release();

-- A deferred check binds the complete set of financial legs to the reviewed
-- plan. The original settlement must never also be posted as a separate event.
CREATE FUNCTION hr_check_correction() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE planned jsonb; actual jsonb;
BEGIN
  IF NEW."eventType"::text='SETTLEMENT' AND EXISTS (
    SELECT 1 FROM journals WHERE "eventType"::text='BALANCE_CORRECTION' AND "eventId"=NEW."eventId"
  ) THEN RAISE EXCEPTION 'Settlement already corrected'; END IF;
  IF NEW."eventType"::text<>'BALANCE_CORRECTION' THEN RETURN NULL; END IF;
  SELECT c->'legs' INTO STRICT planned FROM remediation_receipts r
    JOIN remediation_batches b ON b.id=r."batchId"
    CROSS JOIN LATERAL jsonb_array_elements(b.manifest->'accounts') a
    CROSS JOIN LATERAL jsonb_array_elements(a->'corrections') c
    WHERE r."transactionId"=txid_current()::text AND a->>'action'='RELEASE'
      AND c->>'eventId'=NEW."eventId" AND r."appliedBy"=session_user;
  SELECT jsonb_agg(jsonb_build_object('accountId',"accountId",'direction',direction::text,'amount',amount::text))
    INTO actual FROM ledger_entries WHERE "journalId"=NEW.id;
  IF NEW.currency<>'TMN' OR planned IS NULL OR actual IS NULL OR
    NOT (planned @> actual AND actual @> planned AND jsonb_array_length(planned)=jsonb_array_length(actual))
    OR EXISTS (SELECT 1 FROM journals WHERE "eventType"='SETTLEMENT' AND "eventId"=NEW."eventId")
  THEN RAISE EXCEPTION 'Historical correction mismatch'; END IF;
  RETURN NULL;
END;
$$;
CREATE UNIQUE INDEX one_settlement_recognition ON journals("eventId")
  WHERE "eventType" IN ('SETTLEMENT','BALANCE_CORRECTION');
CREATE CONSTRAINT TRIGGER approved_correction AFTER INSERT ON journals
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION hr_check_correction();

-- Dedicated operators may post only approved correction journals. A cache
-- change must equal the signed immutable entries, even on direct writes.
CREATE FUNCTION hr_operator_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF COALESCE(pg_has_role(session_user,to_regrole('jolfa_hr_operator'),'MEMBER'),false)
     AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname=session_user) THEN
    IF TG_TABLE_NAME='journals' THEN
      IF NEW."eventType"::text <> 'BALANCE_CORRECTION' THEN RAISE EXCEPTION 'Correction only'; END IF;
    ELSE
      IF NOT EXISTS (SELECT 1 FROM remediation_receipts WHERE "transactionId"=txid_current()::text)
        OR NOT EXISTS (SELECT 1 FROM ledger_entries e JOIN journals j ON j.id=e."journalId"
          WHERE e."accountId"=NEW.id AND j."postingTransaction"=txid_current()::text
          AND j."eventType"='BALANCE_CORRECTION')
        OR NEW.balance IS DISTINCT FROM (
          SELECT COALESCE(sum(CASE WHEN direction='CREDIT' THEN amount ELSE -amount END),0)
          FROM ledger_entries WHERE "accountId"=NEW.id
        ) THEN RAISE EXCEPTION 'Unapproved account change'; END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER hr_operator_post BEFORE INSERT ON journals
FOR EACH ROW EXECUTE FUNCTION hr_operator_guard();
CREATE TRIGGER hr_operator_balance BEFORE UPDATE OF balance ON ledger_accounts
FOR EACH ROW EXECUTE FUNCTION hr_operator_guard();

-- Incomplete receipts cannot commit. Validate every approved source and its
-- economic counterpart independently of the manifest's proposed amounts.
CREATE FUNCTION hr_complete() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE item jsonb; correction jsonb; plan jsonb; correction_id text;
BEGIN
  SELECT manifest INTO STRICT plan FROM remediation_batches WHERE id=NEW."batchId";
  IF jsonb_array_length(plan->'accounts') > 0 THEN
    FOR item IN SELECT value FROM jsonb_array_elements(plan->'accounts') LOOP
      IF NOT EXISTS (SELECT 1 FROM legacy_wallet_reviews w JOIN remediation_batches b ON b.digest=w.evidence
        WHERE w."userId"=item->>'userId' AND w."releasedAt" IS NOT NULL AND b.id=NEW."batchId")
        OR COALESCE(trim(item->>'evidence'),'')='' OR COALESCE(trim(item->>'reason'),'')=''
      THEN RAISE EXCEPTION 'Missing release or evidence'; END IF;
      FOR correction IN SELECT value FROM jsonb_array_elements(item->'corrections') LOOP
        SELECT j.id INTO STRICT correction_id FROM journals j
          JOIN order_item_settlements s ON s.id=j."eventId"
          JOIN stores st ON st.id=s."storeId"
          JOIN wallets w ON w."userId"=st."sellerId"
          JOIN wallet_transactions t ON t."walletId"=w.id AND t."refId"=s."orderItemId"
          WHERE j."postingTransaction"=NEW."transactionId" AND j."eventType"='BALANCE_CORRECTION'
            AND j."eventId"=correction->>'eventId' AND t.id=correction->>'transactionId'
            AND t.type='CREDIT' AND t.amount=s."sellerEarning" AND st."sellerId"=item->>'userId'
            AND s."grossAmount"=s."sellerEarning"+s."commissionAmount"
            AND NOT EXISTS (
              SELECT 1 FROM ledger_entries e JOIN ledger_accounts a ON a.id=e."accountId"
              WHERE e."journalId"=j.id AND (a.currency<>'TMN' OR e.currency<>'TMN' OR a.status<>'ACTIVE' OR NOT (
                (a."ownerType"='SELLER_WALLET' AND a."ownerId"=st."sellerId" AND e.direction='CREDIT' AND e.amount=s."sellerEarning")
                OR (a."ownerType"='PLATFORM_CASH' AND a."ownerId"='PLATFORM' AND e.direction='DEBIT' AND e.amount=s."grossAmount")
                OR (a."ownerType"='PLATFORM_REVENUE' AND a."ownerId"='PLATFORM' AND e.direction='CREDIT' AND e.amount=s."commissionAmount")
              )))
            AND (SELECT count(*) FROM ledger_entries WHERE "journalId"=j.id)
              = CASE WHEN s."commissionAmount">0 THEN 3 ELSE 2 END
            AND (SELECT count(DISTINCT "accountId") FROM ledger_entries WHERE "journalId"=j.id)
              = CASE WHEN s."commissionAmount">0 THEN 3 ELSE 2 END;
        IF EXISTS (SELECT 1 FROM ledger_accounts a JOIN ledger_entries e ON e."accountId"=a.id
          WHERE e."journalId"=correction_id AND a.balance IS DISTINCT FROM
          (SELECT sum(CASE WHEN direction='CREDIT' THEN amount ELSE -amount END)
           FROM ledger_entries WHERE "accountId"=a.id)) THEN RAISE EXCEPTION 'Ledger cache mismatch'; END IF;
      END LOOP;
    END LOOP;
  ELSE RAISE EXCEPTION 'Empty batch'; END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER complete_receipt AFTER INSERT ON remediation_receipts
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION hr_complete();

DO $$ BEGIN
  IF to_regrole('jolfa_app') IS NOT NULL THEN
    GRANT SELECT ON historical_payout_reviews TO jolfa_app;
  END IF;
  IF to_regrole('jolfa_hr_reviewer') IS NOT NULL THEN
    GRANT SELECT ON remediation_batches,remediation_approvals,remediation_receipts TO jolfa_hr_reviewer;
    GRANT INSERT ON remediation_approvals TO jolfa_hr_reviewer;
  END IF;
  IF to_regrole('jolfa_hr_operator') IS NOT NULL THEN
    GRANT SELECT ON remediation_batches,remediation_approvals,remediation_receipts,historical_payout_reviews,
      wallets,wallet_transactions,legacy_wallet_reviews,account_wallets,ledger_accounts,ledger_entries,
      journals,order_item_settlements,orders,order_items,stores,payments,payment_refunds,refund_obligations,
      payout_requests,seller_payout_liabilities,order_item_settlement_reversals TO jolfa_hr_operator;
    GRANT INSERT ON remediation_batches,remediation_receipts,journals,ledger_entries TO jolfa_hr_operator;
    GRANT UPDATE (balance,"updatedAt") ON ledger_accounts TO jolfa_hr_operator;
    GRANT UPDATE ("firstReviewer","secondReviewer",evidence,"releasedAt") ON legacy_wallet_reviews TO jolfa_hr_operator;
  END IF;
END; $$;
COMMIT;
