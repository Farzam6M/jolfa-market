BEGIN;
CREATE TABLE payout_resolutions (
  id text PRIMARY KEY,
  "payoutId" text UNIQUE NOT NULL REFERENCES payout_requests(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  outcome "PayoutStatus" NOT NULL CHECK (outcome IN ('PROCESSED','FAILED')),
  "bankReference" text UNIQUE NOT NULL,
  evidence text UNIQUE NOT NULL,
  "proposedById" text NOT NULL,
  "proposedAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE payout_bank_evidence (
  id text PRIMARY KEY,
  "payoutId" text UNIQUE NOT NULL REFERENCES payout_requests(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  outcome "PayoutStatus" NOT NULL CHECK (outcome IN ('PROCESSED','FAILED')),
  "bankReference" text UNIQUE NOT NULL,
  evidence text UNIQUE NOT NULL,
  amount decimal(12,0) NOT NULL CHECK (amount>0 AND amount<=999999999999),
  currency text NOT NULL CHECK (currency='TMN'),
  "bankIban" text NOT NULL,
  source text NOT NULL CHECK (trim(source)<>''),
  "sourceEvent" text NOT NULL CHECK (trim("sourceEvent")<>''),
  "artifactDigest" text UNIQUE NOT NULL CHECK ("artifactDigest" ~ '^[0-9a-f]{64}$'),
  "verifiedAt" timestamp(3) NOT NULL,
  "importedBy" text NOT NULL DEFAULT SESSION_USER,
  "importedAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (source,"sourceEvent")
);
REVOKE ALL ON payout_bank_evidence,payout_resolutions FROM PUBLIC;
DO $$ BEGIN
  IF to_regrole('jolfa_app') IS NOT NULL THEN
    REVOKE ALL ON payout_bank_evidence,payout_resolutions FROM jolfa_app;
    GRANT SELECT ON payout_bank_evidence,payout_resolutions TO jolfa_app;
    GRANT INSERT ON payout_resolutions TO jolfa_app;
  END IF;
END; $$;

-- The trusted importer role is deliberately neither created nor granted.
-- A future deployment must bind it to a reviewed independent verifier.
CREATE FUNCTION s5b_record() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p payout_requests%ROWTYPE;
BEGIN
  SELECT * INTO STRICT p FROM payout_requests WHERE id=NEW."payoutId" FOR UPDATE;
  IF p.status<>'APPROVED' OR p."dispatchReady" OR p."approvedAt" IS NULL
    OR p."bankReference" IS NOT NULL OR p."bankEvidence" IS NOT NULL
    OR length(trim(NEW."bankReference")) NOT BETWEEN 1 AND 200
    OR length(trim(NEW.evidence)) NOT BETWEEN 1 AND 200
    OR NEW."bankReference"<>trim(NEW."bankReference") OR NEW.evidence<>trim(NEW.evidence)
    OR EXISTS (SELECT 1 FROM historical_payout_reviews WHERE "payoutId"=p.id)
    OR EXISTS (SELECT 1 FROM payout_requests WHERE trim("bankReference")=NEW."bankReference"
        OR trim("bankEvidence")=NEW.evidence)
    OR EXISTS (SELECT 1 FROM payout_non_payments n WHERE
      (n."payoutId"=p.id AND NEW.outcome='PROCESSED') OR
      (n."payoutId"<>p.id AND (n."bankReference"=NEW."bankReference" OR n.evidence=NEW.evidence)))
    OR (NEW.outcome='FAILED' AND (p."investigationAt" IS NULL OR NOT EXISTS (
      SELECT 1 FROM payout_non_payments n WHERE n."payoutId"=p.id AND n.amount=p.amount
        AND n."bankIban"=p."bankIban" AND n."bankReference"=NEW."bankReference" AND n.evidence=NEW.evidence)))
  THEN RAISE EXCEPTION 'Payout cannot accept this resolution'; END IF;
  IF TG_TABLE_NAME='payout_bank_evidence' THEN
    IF session_user IN ('jolfa_app','jolfa_maintenance') OR current_user<>session_user
      OR NOT COALESCE(pg_has_role(session_user,to_regrole('jolfa_bank_verifier'),'MEMBER'),false)
      OR COALESCE(pg_has_role(session_user,to_regrole('jolfa_app'),'MEMBER'),false)
      OR (SELECT rolsuper FROM pg_roles WHERE rolname=session_user)
      OR NEW.amount<>p.amount OR NEW."bankIban"<>p."bankIban"
      OR NEW."verifiedAt"<COALESCE(p."dispatchAt",p."approvedAt")
      OR NEW."verifiedAt">(clock_timestamp() AT TIME ZONE 'UTC')
      OR NOT isfinite(NEW."verifiedAt")
    THEN RAISE EXCEPTION 'Independent bank verifier required'; END IF;
    IF NEW.id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    THEN RAISE EXCEPTION 'Evidence UUID required'; END IF;
    NEW."importedBy" := session_user;
    NEW."importedAt" := clock_timestamp() AT TIME ZONE 'UTC';
  ELSE
    IF EXISTS (SELECT 1 FROM payout_bank_evidence b WHERE
      (b."payoutId"=p.id AND (b.outcome<>NEW.outcome OR b."bankReference"<>NEW."bankReference" OR b.evidence<>NEW.evidence))
      OR (b."payoutId"<>p.id AND (b."bankReference"=NEW."bankReference" OR b.evidence=NEW.evidence)))
    THEN RAISE EXCEPTION 'Conflicting bank evidence'; END IF;
    IF NEW."proposedById"=p."sellerId" OR NOT EXISTS (
      SELECT 1 FROM users u JOIN roles k ON k.id=u."roleId"
      WHERE u.id=NEW."proposedById" AND u.status='ACTIVE' AND u."deletedAt" IS NULL
        AND k.key IN ('ADMIN','SUPER_ADMIN')
    ) THEN RAISE EXCEPTION 'Invalid payout proposer'; END IF;
    NEW."proposedAt" := clock_timestamp() AT TIME ZONE 'UTC';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER validate_proposal BEFORE INSERT ON payout_resolutions FOR EACH ROW EXECUTE FUNCTION s5b_record();
CREATE TRIGGER validate_evidence BEFORE INSERT ON payout_bank_evidence FOR EACH ROW EXECUTE FUNCTION s5b_record();
CREATE TRIGGER freeze_proposal BEFORE UPDATE OR DELETE OR TRUNCATE ON payout_resolutions
FOR EACH STATEMENT EXECUTE FUNCTION s2_frozen();
CREATE TRIGGER freeze_evidence BEFORE UPDATE OR DELETE OR TRUNCATE ON payout_bank_evidence
FOR EACH STATEMENT EXECUTE FUNCTION s2_frozen();

-- S5-A already enforces single terminal transition, immutable bank fields,
-- historical holds, non-payment matching and exact transactional journal legs.
CREATE FUNCTION s5b_finality() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status IN ('PROCESSED','FAILED') AND NOT EXISTS (
    SELECT 1 FROM payout_resolutions r JOIN payout_bank_evidence b ON b."payoutId"=r."payoutId"
      JOIN users u ON u.id=NEW."processedById"
      JOIN roles k ON k.id=u."roleId" AND k.key IN ('ADMIN','SUPER_ADMIN')
    WHERE r."payoutId"=NEW.id AND r.outcome=NEW.status AND b.outcome=NEW.status
      AND r."bankReference"=NEW."bankReference" AND b."bankReference"=NEW."bankReference"
      AND r.evidence=NEW."bankEvidence" AND b.evidence=NEW."bankEvidence"
      AND b.amount=NEW.amount AND b."bankIban"=NEW."bankIban" AND b.currency='TMN'
      AND u.status='ACTIVE' AND u."deletedAt" IS NULL AND u.id<>r."proposedById"
      AND u.id<>NEW."sellerId" AND u.id IS DISTINCT FROM NEW."dispatchById"
      AND u.id IS DISTINCT FROM NEW."investigationById"
      AND NOT EXISTS (SELECT 1 FROM payout_requests x WHERE x.id<>NEW.id
        AND (trim(x."bankReference")=b."bankReference" OR trim(x."bankEvidence")=b.evidence))
      AND NOT EXISTS (SELECT 1 FROM payout_resolutions x WHERE x."payoutId"<>NEW.id
        AND (x."bankReference"=b."bankReference" OR x.evidence=b.evidence))
  ) THEN RAISE EXCEPTION 'Independent bank evidence and separate reviewer required'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER s5b_finality BEFORE UPDATE ON payout_requests FOR EACH ROW EXECUTE FUNCTION s5b_finality();
COMMIT;
