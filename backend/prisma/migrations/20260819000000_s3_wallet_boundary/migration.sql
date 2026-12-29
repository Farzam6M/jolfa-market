-- S2 seals entries to the creating transaction. Check the finished journal
-- once, after refundDeliveredOrder has also inserted its reversal rows.
CREATE FUNCTION s3_wallet_boundary() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  wallet_debits integer;
  wallet_credits integer;
  credit_count integer;
  net numeric;
  valid_entries boolean;
BEGIN
  SELECT count(*) FILTER (WHERE e.direction='DEBIT' AND a."ownerType" IN ('CUSTOMER_WALLET','SELLER_WALLET')),
         count(*) FILTER (WHERE e.direction='CREDIT' AND a."ownerType" IN ('CUSTOMER_WALLET','SELLER_WALLET')),
         count(*) FILTER (WHERE e.direction='CREDIT'),
         sum(CASE WHEN e.direction='CREDIT' THEN e.amount ELSE -e.amount END),
         bool_and(e.amount>0 AND e.currency='TMN' AND a.currency='TMN')
    INTO wallet_debits, wallet_credits, credit_count, net, valid_entries
    FROM ledger_entries e JOIN ledger_accounts a ON a.id=e."accountId"
    WHERE e."journalId"=NEW.id;

  IF wallet_debits=0 OR wallet_credits=0 THEN RETURN NULL; END IF;
  IF NEW."eventType"<>'REFUND' OR NEW.currency<>'TMN' OR credit_count<>1
     OR net<>0 OR NOT valid_entries THEN
    RAISE EXCEPTION 'Wallet transfers are disabled';
  END IF;

  -- A real post-delivery refund returns the exact amount to the account
  -- used to pay. No arbitrary recipient or substitute payment is permitted.
  IF NOT EXISTS (
    SELECT 1 FROM payment_refunds r
    JOIN payments p ON p.id=r."paymentId" AND p."orderId"=r."orderId"
    JOIN orders o ON o.id=p."orderId"
    JOIN refund_obligations ob ON ob.id=r."obligationId" AND ob."paymentId"=p.id
    JOIN ledger_entries e ON e."journalId"=NEW.id AND e.direction='CREDIT'
    JOIN ledger_accounts a ON a.id=e."accountId"
    WHERE r.id=NEW."eventId" AND r.origin='POST_DELIVERY_REFUND'
      AND r.status='PROCESSED' AND r."ledgerStatus"='POSTED'
      AND ob."completedAt" IS NOT NULL AND NOT ob."reviewRequired" AND ob.amount=r.amount
      AND p.method='WALLET' AND p."walletAccountId"=a.id AND e.amount=r.amount
      AND a."ownerType"='CUSTOMER_WALLET' AND a."ownerId"=o."userId"
      AND r.amount=(SELECT sum(v."refundedGrossAmount") FROM order_item_settlement_reversals v
                    WHERE v."refundId"=r.id)
  ) THEN RAISE EXCEPTION 'Missing wallet refund evidence'; END IF;

  -- Several sellers may contribute. A shortfall can reduce the collected
  -- amount, but a seller cannot fund more than its share of this refund.
  IF EXISTS (
    SELECT 1 FROM ledger_entries e JOIN ledger_accounts a ON a.id=e."accountId"
    WHERE e."journalId"=NEW.id AND e.direction='DEBIT'
      AND a."ownerType" NOT IN ('SELLER_WALLET','PLATFORM_REVENUE','PLATFORM_RECEIVABLE')
  ) OR EXISTS (
    SELECT 1 FROM ledger_entries e JOIN ledger_accounts a ON a.id=e."accountId"
    WHERE e."journalId"=NEW.id AND e.direction='DEBIT' AND a."ownerType"='SELLER_WALLET'
    GROUP BY a."ownerId"
    HAVING sum(e.amount)>COALESCE((
      SELECT sum(v."refundedSellerEarning") FROM order_item_settlement_reversals v
      JOIN order_item_settlements s ON s.id=v."settlementId"
      JOIN stores st ON st.id=s."storeId"
      JOIN payment_refunds r ON r.id=v."refundId" AND r."orderId"=s."orderId"
      WHERE v."refundId"=NEW."eventId" AND st."sellerId"=a."ownerId"
    ),0)
  ) THEN RAISE EXCEPTION 'Invalid wallet refund funding'; END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER s3_wallet_boundary_check AFTER INSERT ON journals
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION s3_wallet_boundary();
