# Seller settlement and bank payouts

Deploy the additive migration and matching Prisma client, API and admin UI together during a pause in payout activity. Retire old admin sessions. Before rollout validate migrations, role grants, concurrent claims, reconciliation, failure rollback, refund races and settlement on a disposable database. Do not mark old approvals ready for dispatch.

## Payout operations

Use the existing payouts:manage permission and PATCH /admin/payouts/:id routes. This system records off-platform activity. It never submits or retries a bank instruction.

1. An authenticated seller reserves whole TMN once per request UUID. Preserve that UUID across retries. The request fixes the destination and amount. Rejection releases the matching reservation only before approval.
2. Approval makes a new request eligible for one claim-dispatch. Confirm the beneficiary, amount and absence of an earlier payment first. Only the successful claimant may perform the one manual bank operation. If the response is lost, the bank times out or any doubt exists, stop. There is no second claim, reset or automatic retry.
3. All old approvals and claimed payouts await bank reconciliation. GET /admin/payouts?investigation=open lists these cases. The bankReference query filters by exact reference. The mark-failed action records failureReason as an investigation and keeps the reservation. It cannot certify non-payment.
4. For a confirmed payment use mark-processed with bankReference, evidence (unique archive locator), amount (whole TMN digit string), currency (TMN) and bankIban from the bank record. Verify them independently. This is a manual admin attestation, not provider verification. Never submit secrets or raw bank documents. Identical retries return the previous result. A conflicting reference or outcome requires investigation.
5. For final non-payment, resolve-unpaid can consume only an immutable matching payout_non_payments record after investigation. The application cannot create this evidence. An approved independent bank evidence source, its provisioning and finality policy remain outstanding. Do not insert guessed outcomes or use temporary failures. Resolution returns the original reserve once to the seller. It does not authorize another transfer.

A missing or invalid reserve, historical review, Ledger drift or unresolved evidence conflict blocks financial closure. Keep the case for reconciliation. Pre-S5 historical review flags remain immutable. The existing reconciliation report now includes TMN totals by state, unknown outcomes, incomplete evidence, closing leg mismatches and clearing differences. Historical evidence gaps are never auto-repaired.

## Delivery settlement

Only a unique matching wallet capture with an intact customer debit and platform credit supports new settlement. Gateway or legacy status alone, missing provenance, ambiguous payments and inconsistent totals require separate review. Settlement and liability recovery use distinct atomic journals. No new shipping or commission policy is introduced.
