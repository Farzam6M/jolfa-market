-- Replace only the deletion action, atomically. No snapshot data is rewritten.
-- Existing NULLs remain unknown. Retire a used rule by deactivating it.
-- Do not keep both constraints: SET NULL could run before RESTRICT.
BEGIN;
ALTER TABLE "order_item_settlements"
  DROP CONSTRAINT "order_item_settlements_commissionRuleId_fkey",
  ADD CONSTRAINT "order_item_settlements_commissionRuleId_fkey"
    FOREIGN KEY ("commissionRuleId") REFERENCES "commission_rules"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
COMMIT;
