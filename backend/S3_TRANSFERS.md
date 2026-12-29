# S3 wallet isolation

Voluntary wallet-to-wallet transfers are permanently out of scope. This applies to both directions between customer and seller wallets, wallets held by the same person, transfers between users and administrative transfers. No role may initiate one.

The generic Ledger writer rejects journals containing both wallet debits and wallet credits. Only the dedicated purchase refund builder may combine seller debits with a customer credit. The deferred database constraint checks new mixed journals against the original paying wallet, completed refund obligation, refunded items and seller shares after the order service records the reversals.

Order payments, cancellation reversals, settlements, gateway refunds, payout reservations, releases and payout completion do not combine wallet debits with wallet credits. The constraint leaves these paths alone. It never rewrites historical entries or changes reconciliation.
