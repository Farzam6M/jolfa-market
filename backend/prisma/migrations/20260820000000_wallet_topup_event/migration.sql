-- Install the guard atomically with the enum. Compare text so the new
-- value need not be used as an enum literal before this transaction commits.
BEGIN;
CREATE FUNCTION s4_block_unverified_funding() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."eventType"::text = 'WALLET_TOP_UP' THEN
    RAISE EXCEPTION 'No verified wallet funding provider';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER s4_block_unverified_funding BEFORE INSERT ON journals
FOR EACH ROW EXECUTE FUNCTION s4_block_unverified_funding();
ALTER TYPE "LedgerEventType" ADD VALUE 'WALLET_TOP_UP';
COMMIT;
