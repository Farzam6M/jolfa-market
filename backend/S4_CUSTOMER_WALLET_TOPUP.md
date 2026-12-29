# S4 customer wallet funding

Online funding is unavailable. The application has read-only access to wallet_top_ups. The first migration blocks WALLET_TOP_UP journals, including direct inserts. The second blocks verified and credited states and preserves the customer binding and request identity. No existing records are copied. The enum migration requires PostgreSQL 12 or later for transactional ADD VALUE.

Under the payments API, authenticated CUSTOMER accounts with wallet read and top-up permissions can read GET /wallet/top-ups and GET /wallet/top-ups/:id. History uses a cursor from the same customer account. Provider evidence and request keys stay private.

POST /wallet/top-ups accepts only amount (positive whole Toman string of up to 12 digits), currency (TMN) and idempotencyKey (1–128 ASCII letters, digits or . _ : -). An existing matching request returns its recorded status. A conflicting key or restricted wallet returns 409. Valid new requests return 503 without consuming a key, starting a payment or changing funds. There is no callback or administrative credit route. Enabling order checkout cannot enable funding.

## Conditions for a separate provider deployment

Require independent server-side verification of merchant, customer intent, exact amount, units, final capture and immutable provider identity. Bind the external capture once across order payments and top-ups using a shared unique claim. Resolve fees, settlement, limits, reversals and disputed captures before activation. A reference overlap in reconciliation requires investigation and does not prove a duplicate capture.

Persist evidence before credit. Preserve uncertain or restricted captures for review. Keep provider calls outside retryable transactions. Recheck account ownership, active status, quarantine and Ledger consistency in the posting transaction. Atomically claim verified state, post once through the Ledger and record completion. Reject mismatched replays. Replace the database prohibitions only with equivalent verified-source and exact-leg constraints. The reconciliation diagnostic assumes the existing gateway clearing convention for inspection only. No accounting mapping is enabled.

Validate migrations, privileges, concurrent retries, interrupted capture recovery, reconciliation and existing payment, refund and payout paths before deployment.
