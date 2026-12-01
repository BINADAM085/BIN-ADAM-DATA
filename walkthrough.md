# Security Summary

**Reviewed Files**: 26  
**Issues Resolved**: 5  

### Issues Resolved
| Area | File | Line | What Was Happening | Impact | Status | How It Was Fixed |
|---|---|---|---|---|---|---|
| Forged Uncredited Webhook Verification Bypass | `server.ts` | `3180–3296` | `handleAdminCheckPending()` skipped re-checking Paystack whenever `webhookEvents/{ref}` already had `processingStatus === 'verified'`, and `handleAdminVerifiedList()` trusted `apiVerified` even if rejected. Under Starter Tier rules where customers can write their own pending reference record, an unpaid reference could appear `"Webhook Verified"` to an admin. | High | Fixed | `handleAdminCheckPending()` now only skips already-credited references (`processedCredits` or `processingStatus === 'credited'`), always re-verifies uncredited references via Paystack API plus amount matching, and downgrades forged/unpaid `'verified'` records to `processingStatus: 'rejected'` (`apiVerified: false`). |
| Customer Transaction Listener Composite Index Risk | `src/App.tsx` | `131–145` | The real-time customer `transactions` listener combined `where('userId', '==', uid)` and `orderBy('createdAt', 'desc')`, which fails if a Firestore composite index is absent. | Medium | Fixed | Switched to a single-field `where('userId', '==', uid)` query and sorted transactions descending in memory by `createdAt`. |
| Contradictory Live Fulfillment Flag & Minor UI/Rule Sync | `server.ts`, `src/services/vtuService.ts`, `src/components/AdminDashboard.tsx` | `3429`, `799`, `770` | `/api/vtu/status` reported `liveFulfillmentBlocked: false` when VTUGATE key was set despite live purchases being blocked; `adminRejectFunding()` could read stale profile email instead of token email; admin plan price input did not re-sync when live plan prices updated. | Low | Fixed | Computed `liveFulfillmentBlocked` as `LIVE_VTU_PURCHASES_BLOCKED || !vtu.configured`, resolved `adminEmail` from `auth.currentUser?.email`, and keyed the plan price input on `${plan.id}-${plan.price}`. |
| Untrusted Paystack Callback Redirect | `server.ts` | `190–242` | `resolveSafeCallbackUrl()` accepted any `http:` / `https:` URL in `rawCallbackUrl` without verifying it matched the app's own origin. | Medium | Fixed | Restricted `callbackUrl` strictly to origins matching the request `Origin` / `Host` (`X-Forwarded-Host`) or configured `APP_URL`, falling back to the trusted app origin. |
| Concurrent VTU Wallet Debit Race | `src/services/vtuService.ts` | `337–426` | `executeVtuPurchase()` used `writeBatch(db)` with client React state (`user.walletBalance`) instead of reading fresh server balances atomically. | Medium | Fixed | Converted `executeVtuPurchase()` to Firestore `runTransaction(db, ...)` so active status, `walletBalance`, and `totalSpent` are read and debited atomically. |
| Starter Tier Backend Admin SDK Writes | `server.ts`, `firestore.rules` | `74–78`, `1234–1300` | On Starter Tier (`gen-lang-client-0002511300`), Cloud Run lacks `roles/datastore.user`, so non-admin Paystack deposits queue for admin approval and unauthenticated webhooks cannot persist directly. | High | Needs Follow-Up | Upgrade `gen-lang-client-0002511300` to a user-owned billing project, grant `roles/datastore.user` to the Cloud Run service account, and enable `firebase-admin/firestore` transactions. |

### Safeguards Verified
| Area | File | How It's Protected |
|---|---|---|
| Secret Key Isolation & Test Mode | `server.ts`, `.env.example`, `src/` | `PAYSTACK_SECRET_KEY` (`sk_test_...`), `PAYSTACK_WEBHOOK_SECRET`, and `VTU_PROVIDER_API_KEY` stay server-only in `process.env`; live keys (`sk_live_`, live VTUGATE keys) are blocked (`FORCE_TEST_MODE = true`, `LIVE_PAYMENTS_BLOCKED = true`, `LIVE_VTU_PURCHASES_BLOCKED = true`); no secrets exist in `src/`. |
| Paystack Webhook & Verification | `server.ts` | `POST /api/webhooks/paystack` verifies `x-paystack-signature` over raw JSON bytes (`express.raw`) using `HMAC-SHA512` and `crypto.timingSafeEqual`, validates `NGN` currency and exact kobo/Naira amount, and persists verification state in `/webhookEvents/{reference}`. |
| Duplicate Payment Prevention | `server.ts`, `firestore.rules`, `src/services/vtuService.ts` | Immutable `/paymentReferences/{reference}` locks, atomic `/processedCredits/{reference}` single-credit locks, `/webhookEvents/{reference}` persistence, and HTTP `409` duplicate rejections prevent double-crediting across concurrent calls and restarts. |
| VTUGATE Sandbox & Selected-Plan Guard | `server.ts`, `src/components/ServicesWorkspace.tsx`, `src/data/vtuCatalog.ts` | `POST /api/vtu/purchase` blocks all live provider calls and real wallet deductions (`403`, `providerCalled: false`, `walletDeducted: false`); `POST /api/vtu/sandbox-purchase-test` validates Nigerian phone numbers and catalog plans without deducting wallet funds; UI displays exact selected plan name, size, validity, and price on the Buy button. |
| Firebase Auth & RBAC | `src/App.tsx`, `src/components/AuthScreen.tsx`, `firestore.rules` | All wallet, VTU, and admin features require verified-email Firebase Auth (`email_verified === true`); admin access requires bootstrapped email or `/admins/{uid}`; admin adjustments require an immutable `/adminAuditLogs/{auditId}` entry created atomically. |
| Frontend Output Safety | `src/components/*.tsx` | All user, transaction, and receipt fields render via escaped JSX bindings with zero raw HTML injection sinks. |
| Dependency Audit | `package.json`, `bun.lock` | `bun audit` reported zero direct package advisories; two transitive advisories remain in `@grpc/grpc-js` (pulled in by `firebase` / `firebase-admin`), unused by the REST/Auth server path and browser SDK. |

---

## PoC Verification

### 1. External `callbackUrl` Rejection in `resolveSafeCallbackUrl`

#### Summary
| Field | Value |
|---|---|
| Issue Type | Unvalidated Payment Redirect Callback URL |
| Impact | Medium |
| Affected File | `server.ts:190-242` |
| Test Scenario | Authenticated caller sends `POST /api/payments/initialize` with `{ "gateway": "Paystack", "amount": 2000, "callbackUrl": "https://evil-phish.example.net/steal" }` while app origin is `https://binadamdata.example.com`. |

#### How It Was Fixed
`resolveSafeCallbackUrl()` now builds a strict `allowedOrigins` set from the incoming `Origin` / `Host` (`X-Forwarded-Host`) headers and configured `APP_URL`, rejecting any `callbackUrl` whose origin is not in `allowedOrigins` and falling back to the trusted app origin.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | `POST /api/payments/initialize` passes `body.callbackUrl` into `resolveSafeCallbackUrl(req, body?.callbackUrl)` at `server.ts:2097`. | Enters origin validation. |
| 2 | `resolveSafeCallbackUrl()` checks `allowedOrigins.has(parsed.origin)` at `server.ts:227-235`. | `https://evil-phish.example.net` is not in `allowedOrigins` and is discarded. |
| 3 | Fallback loop at `server.ts:240-242` returns `https://binadamdata.example.com/`. | **Handled Safely** — Paystack never receives an untrusted external redirect domain. |

#### Conclusion
**Fix Verified** - Verified by automated unit test #7 in `tests/duplicate-credit.test.ts`; Paystack `callback_url` can only target the application's trusted origin.

---

### 2. Concurrent VTU Purchase Balance Protection

#### Summary
| Field | Value |
|---|---|
| Issue Type | Stale Client State Race on Wallet Debit |
| Impact | Medium |
| Affected File | `src/services/vtuService.ts:337-426` |
| Test Scenario | Customer submits two VTU purchases concurrently when balance only covers one purchase. |

#### How It Was Fixed
Replaced `writeBatch(db)` with Firestore `runTransaction(db, ...)` inside `executeVtuPurchase()`, reading `users/{uid}` fresh on the server inside the transaction, re-validating `status === 'active'` and `walletBalance >= cleanAmount`, and committing the debit and transaction document atomically alongside `firestore.rules` balance checks.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Concurrent calls enter `executeVtuPurchase()` (`src/services/vtuService.ts:370`). | Both start Firestore transactions reading `users/{uid}`. |
| 2 | First transaction commits `walletBalance = previousBalance - amount`; second transaction detects concurrent write on `users/{uid}` and retries against updated balance. | Second read sees insufficient `walletBalance`. |
| 3 | Guard `if (previousBalance < cleanAmount)` throws `Insufficient wallet balance` (`src/services/vtuService.ts:381-383`) before any write commits. | **Handled Safely** — Wallet cannot be overdrawn or debited twice from stale UI state. |

#### Conclusion
**Fix Verified** - VTU wallet debits execute atomically against live Firestore balance state and fail cleanly if balance is insufficient.

---

### 3. Forged Uncredited `webhookEvents` Verification Bypass

#### Summary
| Field | Value |
|---|---|
| Issue Type | Trusted Client-Writable Verification State Bypass |
| Impact | High |
| Affected File | `server.ts:3180-3296` |
| Test Scenario | A signed-in user initiates a pending `paymentReferences/BAD_PSK_FORGED_WH_01` deposit (`₦5,000`), abandons Paystack checkout, and writes `webhookEvents/BAD_PSK_FORGED_WH_01` directly with `processingStatus: 'verified'` and `apiVerified: true` before an admin opens the Pending Funding panel. |

#### How It Was Fixed
`handleAdminCheckPending()` no longer trusts an existing uncredited `processingStatus === 'verified'` record. Instead, it only skips references with an existing `processedCredits` lock or `processingStatus === 'credited'`, calls Paystack's transaction verification API (`verifyApiFn`) plus amount comparison against `paymentReferences`, and atomically downgrades any unpaid or mismatched `'verified'` document to `processingStatus: 'rejected'` (`apiVerified: false`).

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Admin dashboard triggers `POST /api/payments/admin-check-pending` with `[BAD_PSK_FORGED_WH_01]`. | Enters `handleAdminCheckPending` (`server.ts:3160`). |
| 2 | Check at `server.ts:3183-3189` verifies neither `processedCredits/{ref}` nor `processingStatus === 'credited'` exists, so it does not skip. | Calls `verifyApiFn(ref)` (`server.ts:3190`). |
| 3 | Paystack reports `gatewayStatus: 'abandoned'` (`apiCheck.ok === false`), entering the downgrade branch at `server.ts:3215-3249`. | Updates `webhookEvents` to `processingStatus: 'rejected'`, `apiVerified: false`. |
| 4 | `handleAdminVerifiedList()` computes `webhookVerified` at `server.ts:3290` as `false`. | **Handled Safely** — Forged unpaid records are visibly rejected and never marked verified. |

#### Conclusion
**Fix Verified** - Verified by automated regression test #14 in `tests/duplicate-credit.test.ts`; admins only see `webhookVerified: true` when Paystack API confirms the payment or it is already durably credited.

