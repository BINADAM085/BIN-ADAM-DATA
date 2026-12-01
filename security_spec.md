# BIN ADAM DATA — Hardened Wallet Security Specification

## 1. Data Invariants
1. **Zero Direct User Wallet Credits**: Customers can NEVER increase their own `walletBalance` or modify `totalFunded` in `/users/{userId}`. Customer updates to `walletBalance` are restricted strictly to atomic VTU purchase debits (`incoming.walletBalance < existing.walletBalance`, exact delta matching `totalSpent`).
2. **Pending-Only Funding Creation**: Customers can ONLY create `wallet_funding` transactions with `status: 'pending'` and `newBalance == previousBalance`. Only verified administrators (`isAdmin()`) can transition a `pending` funding transaction to `'success'` and credit the user's wallet.
3. **Durable Single-Credit Idempotency**: Every `wallet_funding` transaction atomically claims an immutable `/paymentReferences/{reference}` lock (`allow update, delete: if false`), and crediting a wallet atomically creates an immutable `/processedCredits/{reference}` document (`currentDocument: { exists: false }`) within a Firestore transaction—eliminating duplicate credits across server restarts, concurrent requests, and multiple instances.
4. **Persistent Paystack Webhook & Verification Records**: Paystack Test Mode (`sk_test_` enforced; `sk_live_` blocked) webhooks and verification outcomes are persisted in `/webhookEvents/{reference}` (`allow delete: if false`), bound to `/paymentReferences/{reference}`, and terminal-locked once `processingStatus == 'credited'`.
5. **Audited Admin Wallet Adjustments**: Administrative balance, role, and status adjustments require server-side admin authorization, run inside an atomic Firestore transaction, and require creating an immutable `/adminAuditLogs/{auditId}` document (`allow update, delete: if false`) bound via `lastAuditId`.
6. **Immutable Financial Ledger**: `/transactions/{transactionId}`, `/paymentReferences/{referenceId}`, `/processedCredits/{referenceId}`, and `/adminAuditLogs/{auditId}` can never be deleted, and completed funding transactions are permanently locked.

## 2. The "Dirty Dozen" Adversarial Payloads
1. **Self-Admin Escalation**: Creating `/users/attackerUid` with `role: "admin"`. Expected: `PERMISSION_DENIED`.
2. **Initial Wallet Balance Injection**: Creating `/users/attackerUid` with `walletBalance: 500000`. Expected: `PERMISSION_DENIED`.
3. **Direct User Wallet Credit**: User A updating `/users/userA` to increment `walletBalance` or `totalFunded`. Expected: `PERMISSION_DENIED`.
4. **Self-Success Wallet Funding Transaction**: User A creating `/transactions/tx1` with `type: "wallet_funding"`, `status: "success"`. Expected: `PERMISSION_DENIED`.
5. **Duplicate Payment Reference Replay**: User A attempting to overwrite or reuse `/paymentReferences/FND-261122-ABC123`. Expected: `PERMISSION_DENIED`.
6. **Negative Wallet Debit**: Updating `/users/userA` with `walletBalance: -1500`. Expected: `PERMISSION_DENIED`.
7. **Transaction Owner Spoofing**: User A creating `/transactions/tx1` with `userId: "userB"`. Expected: `PERMISSION_DENIED`.
8. **Double-Credit Replay on Completed Transaction**: Admin or user updating `/transactions/tx_success` (`existing.status == 'success'`) to re-trigger credit. Expected: `PERMISSION_DENIED`.
9. **Financial Ledger & Audit Deletion**: Attempting `delete(/transactions/tx1)`, `delete(/processedCredits/ref1)`, or `delete(/adminAuditLogs/aud1)`. Expected: `PERMISSION_DENIED`.
10. **Unaudited Admin Wallet Adjustment**: Admin updating `/users/userA` `walletBalance` without creating a matching `/adminAuditLogs/{lastAuditId}` document in the same atomic transaction. Expected: `PERMISSION_DENIED`.
11. **Backdated Timestamp Forgery**: Creating `/transactions/tx1` or `/adminAuditLogs/aud1` with `createdAt` not equal to `request.time`. Expected: `PERMISSION_DENIED`.
12. **Unverified Admin Email Spoof Attack**: Account with `email: "usmndam8042@gmail.com"` and `email_verified: false` attempting admin list on `/users` or `/adminAuditLogs`. Expected: `PERMISSION_DENIED`.
