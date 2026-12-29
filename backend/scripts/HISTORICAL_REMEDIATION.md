# Historical remediation

For a separately authorized deployment only. Keep financial writers paused during cutover and application. Validate on a disposable copy first, including migration ordering, grants, duplicate submission, changed evidence, concurrent application, rollback and independent reconciliation. The planner loads full financial history into memory in one transaction with a 120 second timeout. Size the environment first. Never omit history to make a run fit.

Provision separate PostgreSQL NOLOGIN groups jolfa_hr_operator and jolfa_hr_reviewer before deploying the migrations so conditional grants take effect. Use distinct personal inheriting logins, no shared pool identities, role switching, elevated privileges or overlapping membership. Grant schema usage where required. Restrict operator access to the controlled CLI. Verify the app can read historical_payout_reviews. Deploy the enum migration separately before the remaining migration and regenerate Prisma Client. The second migration records review cases without posting money. Keep evidence, inventory and manifest files in restricted storage outside Git.

## Operator sequence

From backend, after authorization, use node scripts/historical-remediation.js with the arguments below.

1. No arguments gives a read-only inventory. Inspect all reason codes, outstanding claims, bindings, signed history and currency. No classification by role, store membership or order alone.
2. Use dry-run request.json and save stdout privately as manifest.json. Supply a fresh batch ID and one entry per eligible user. Evidence must reference archived source documents, including funding provenance and beneficiary identity. No credentials or raw bank details.

~~~json
{"batchId":"unique-batch-id","accounts":[{"userId":"user-id","evidence":"archive reference","reason":"documented reconciliation rationale"}]}
~~~

3. Compare each side, source, amount, current balance and proposed leg against independent evidence. Existing matched journals need no new entries. Only missing settlement recognition with matching frozen credit and historical wallet capture is supported. Confirm the capture was genuinely funded and no earlier opening, settlement, refund or recovery already accounts for it. Never approve on the strength of the generated file alone.
4. The operator uses submit manifest.json DIGEST. Each of two independent reviewers verifies the exact manifest and separately communicated SHA-256 digest and uses approve manifest.json DIGEST under their own login. Replace DIGEST with the actual value. Withhold approval on any discrepancy. Approvals are immutable and do not expire. Restrict operator access if approval must be withdrawn.
5. Only after explicit release authorization may the operator use apply manifest.json DIGEST. The CLI rebuilds the plan, records one receipt, posts any corrections and releases the listed reviews atomically. On uncertain outcome repeat only the identical command. A committed receipt returns the prior result. For changed evidence stop and prepare a newly reviewed batch. Reconcile both sides, cash, revenue, journal legs and receipts before resuming activity.

## Cases requiring separate decisions

Ambiguous or duplicate references, negative positions, unmatched entries, prior openings, unsupported funding, missing bindings and inconsistent snapshots stay blocked. Obtain original funding and ownership records. Never net across sides. This workflow does not assign unknown balances, authorize top-ups or change old entries.

Review flags are restrictions, not additional deductions. Do not sum refund attempts as independent debts. Trace each to the original capture, refund confirmation, seller reversals and outstanding liability. Obtain bank confirmation of payment or non-payment and match reservation and closing legs for payout cases. Unresolved historical payout flags are immutable. Case closure, disputed claims and any further journal types require separate evidence, owner decisions and an approved implementation. No CLI command settles these obligations.
