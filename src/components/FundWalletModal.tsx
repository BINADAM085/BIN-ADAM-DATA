import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  CreditCard,
  ShieldCheck,
  X,
} from 'lucide-react';
import { formatNaira } from '../data/vtuCatalog';
import {
  createPendingFundingRequest,
  fetchPaymentArchitecture,
  initializePaystackPayment,
  triggerSandboxWebhook,
  verifyGatewayPayment,
  type PaymentArchitectureStatus,
  type PaymentInitResponse,
} from '../services/vtuService';
import type { TransactionRecord, UserProfile } from '../types/vtu';

interface FundWalletModalProps {
  open: boolean;
  user: UserProfile;
  onClose: () => void;
  onSuccess: (tx: TransactionRecord) => void;
}

const QUICK_AMOUNTS = [1000, 2000, 5000, 10000, 25000];

export function FundWalletModal({ open, user, onClose, onSuccess }: FundWalletModalProps) {
  const [amountInput, setAmountInput] = useState('2000');
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  const [serverArch, setServerArch] = useState<PaymentArchitectureStatus | null>(null);
  const [archLoading, setArchLoading] = useState(false);

  const [initializedPayment, setInitializedPayment] = useState<PaymentInitResponse | null>(null);
  const [pendingTx, setPendingTx] = useState<TransactionRecord | null>(null);
  const [webhookVerified, setWebhookVerified] = useState(false);
  const [walletCredited, setWalletCredited] = useState(false);
  const [requiresAdminApproval, setRequiresAdminApproval] = useState(false);
  const [checkoutOpened, setCheckoutOpened] = useState(false);
  const [webhookMessage, setWebhookMessage] = useState('');

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setArchLoading(true);
    fetchPaymentArchitecture()
      .then((status) => {
        if (!cancelled) setServerArch(status);
      })
      .catch(() => {
        if (!cancelled) setServerArch(null);
      })
      .finally(() => {
        if (!cancelled) setArchLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  // Automatically verify with Paystack while checkout tab is open & when user returns
  useEffect(() => {
    if (!open || !initializedPayment || !checkoutOpened || walletCredited || requiresAdminApproval) {
      return;
    }
    const reference = initializedPayment.reference;
    let active = true;

    const runAutoCheck = async () => {
      if (!active || loading) return;
      try {
        const res = await verifyGatewayPayment(reference);
        if (!active) return;
        setWebhookVerified(Boolean(res.gatewayVerified || res.webhookVerified));
        if (res.credited || res.alreadyCredited) {
          setWalletCredited(true);
          setRequiresAdminApproval(false);
          setWebhookMessage(
            res.message || `₦${res.amount.toLocaleString()} verified and credited to your wallet.`
          );
        } else if (res.requiresAdminApproval) {
          setRequiresAdminApproval(true);
          setWebhookMessage(
            res.message || 'Payment verified with Paystack and queued for admin approval.'
          );
        }
      } catch {
        // Ignore transient checks while user is still completing Paystack checkout
      }
    };

    const onFocus = () => void runAutoCheck();
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        void runAutoCheck();
      }
    };
    const pollTimer = window.setInterval(() => {
      void runAutoCheck();
    }, 4500);

    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      active = false;
      window.clearInterval(pollTimer);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [open, initializedPayment, checkoutOpened, walletCredited, requiresAdminApproval, loading]);

  if (!open) return null;

  const parsedAmount = Number(amountInput);
  const isValidAmount = Number.isFinite(parsedAmount) && parsedAmount >= 100;

  const isPaystackBlocked = Boolean(
    serverArch?.paystackLiveKeyBlocked || serverArch?.paystackInvalidKey
  );

  const getPaystackModeLabel = () => {
    if (archLoading || !serverArch) return 'Checking server credentials...';
    if (serverArch.paystackLiveKeyBlocked) return 'Blocked (sk_live_ rejected)';
    if (serverArch.paystackInvalidKey) return 'Blocked (invalid key prefix)';
    return serverArch.paystackMode === 'test'
      ? 'Paystack Test Mode (sk_test_)'
      : 'Local Sandbox Mode (no key set)';
  };

  const resetGatewayFlow = () => {
    setInitializedPayment(null);
    setPendingTx(null);
    setWebhookVerified(false);
    setWalletCredited(false);
    setRequiresAdminApproval(false);
    setCheckoutOpened(false);
    setWebhookMessage('');
    setErrorMsg('');
  };

  const handleClose = () => {
    resetGatewayFlow();
    onClose();
  };

  const handleInitializePaystack = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isValidAmount) {
      setErrorMsg('Please enter an amount of at least ₦100.');
      return;
    }
    if (isPaystackBlocked) {
      setErrorMsg(
        'Live or invalid Paystack keys are blocked while TEST MODE is enforced on the server.'
      );
      return;
    }

    setErrorMsg('');
    setLoading(true);
    try {
      const init = await initializePaystackPayment(parsedAmount);
      const tx = await createPendingFundingRequest({
        user,
        amount: init.amount,
        reference: init.reference,
      });
      setInitializedPayment(init);
      setPendingTx(tx);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to initialize Paystack payment.');
    } finally {
      setLoading(false);
    }
  };

  const handleSimulateWebhook = async () => {
    if (!initializedPayment) return;
    setErrorMsg('');
    setLoading(true);
    try {
      const res = await triggerSandboxWebhook(initializedPayment.reference);
      const verifyRes = await verifyGatewayPayment(initializedPayment.reference);
      const isDone = Boolean(verifyRes.credited || verifyRes.alreadyCredited);
      setWebhookVerified(Boolean(res.verified || verifyRes.webhookVerified));
      setWalletCredited(isDone);
      setRequiresAdminApproval(Boolean(verifyRes.requiresAdminApproval));
      setWebhookMessage(
        isDone
          ? verifyRes.message ||
              `Signed sandbox webhook verified (${res.hmacAlgorithm || 'HMAC-SHA512'}) and wallet credited.`
          : `Signed webhook verified (${res.hmacAlgorithm || 'HMAC-SHA512'}). ${verifyRes.message || ''}`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Webhook simulation failed.');
    } finally {
      setLoading(false);
    }
  };

  const handleVerifyPaystackStatus = async () => {
    if (!initializedPayment) return;
    setErrorMsg('');
    setLoading(true);
    try {
      const res = await verifyGatewayPayment(initializedPayment.reference, {
        forceRefreshFirst: true,
      });
      const isDone = Boolean(res.credited || res.alreadyCredited);
      const isGatewayPaid = Boolean(
        res.gatewayVerified || res.webhookVerified || res.gatewayStatus === 'success'
      );
      setWebhookVerified(isGatewayPaid);
      setWalletCredited(isDone);
      setRequiresAdminApproval(Boolean(res.requiresAdminApproval));

      if (isDone) {
        setWebhookMessage(
          res.message ||
            `₦${res.amount.toLocaleString()} verified with Paystack and credited to your wallet.`
        );
      } else if (res.requiresAdminApproval) {
        setWebhookMessage(
          res.message || 'Payment verified with Paystack; awaiting admin ledger approval.'
        );
      } else {
        setWebhookMessage(
          res.message ||
            'Payment has not completed on Paystack yet. Complete checkout then verify again.'
        );
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Verification check failed.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-slate-950/50 backdrop-blur-sm p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="fund-wallet-title"
    >
      <div className="w-full sm:max-w-lg bg-white rounded-t-3xl sm:rounded-2xl border border-purple-100 shadow-xl overflow-hidden max-h-[92vh] flex flex-col">
        <div className="sm:hidden w-10 h-1.5 bg-slate-200 rounded-full mx-auto mt-3" />

        <div className="px-6 py-4 border-b border-purple-100 flex items-center justify-between gap-4">
          <div>
            <h2 id="fund-wallet-title" className="font-display text-lg font-bold text-slate-900">
              Fund Naira Wallet
            </h2>
            <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
              Current balance: {formatNaira(user.walletBalance)}
            </p>
          </div>
          <button
            type="button"
            onClick={handleClose}
            aria-label="Close modal"
            className="min-w-[44px] min-h-[44px] rounded-xl text-slate-500 hover:bg-slate-100 flex items-center justify-center cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-6 space-y-5 overflow-y-auto">
          <div className="rounded-xl bg-violet-50/80 border border-violet-200 p-3.5 flex items-start gap-2.5 text-xs text-violet-950 leading-relaxed">
            <ShieldCheck className="w-4 h-4 text-violet-700 shrink-0 mt-0.5" />
            <span>
              Paystack Test Mode enforced · Live payments are blocked. Direct client wallet credits are disabled in Firestore rules.
            </span>
          </div>

          {isPaystackBlocked && (
            <div className="rounded-xl bg-rose-50 border border-rose-200 p-3.5 flex items-start gap-2.5 text-xs text-rose-900 leading-relaxed">
              <AlertTriangle className="w-4 h-4 text-rose-700 shrink-0 mt-0.5" />
              <span>
                Live or invalid PAYSTACK_SECRET_KEY detected on the server and blocked. Configure a valid key starting with sk_test_ in Secrets to use Paystack Test Mode.
              </span>
            </div>
          )}

          {initializedPayment ? (
            <div className="space-y-4">
              <div className="rounded-2xl border border-purple-200 bg-purple-50/50 p-4 space-y-2.5 text-xs">
                <div className="flex items-center justify-between">
                  <span className="text-slate-500">Payment Gateway</span>
                  <span className="font-semibold text-slate-900">
                    Paystack ·{' '}
                    {initializedPayment.mode === 'test' ? 'Test Mode (sk_test_)' : 'Local Sandbox'}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-slate-500">Amount</span>
                  <span className="font-mono font-bold text-slate-900 tabular-nums">
                    {formatNaira(initializedPayment.amount)}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-slate-500">Idempotent Reference</span>
                  <span className="font-mono font-semibold text-violet-800">
                    {initializedPayment.reference}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-slate-500">Verification &amp; Credit</span>
                  <span
                    className={`font-semibold ${
                      walletCredited
                        ? 'text-emerald-700'
                        : webhookVerified
                          ? 'text-violet-700'
                          : 'text-amber-700'
                    }`}
                  >
                    {walletCredited
                      ? 'Verified & Credited'
                      : webhookVerified
                        ? requiresAdminApproval
                          ? 'Verified (Awaiting Admin)'
                          : 'Paystack Verified'
                        : 'Awaiting Verification'}
                  </span>
                </div>
              </div>

              {webhookMessage && (
                <div
                  className={`p-3.5 rounded-xl border text-xs flex items-start gap-2 ${
                    walletCredited
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                      : webhookVerified
                        ? 'bg-violet-50 border-violet-200 text-violet-900'
                        : 'bg-amber-50 border-amber-200 text-amber-900'
                  }`}
                >
                  <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{webhookMessage}</span>
                </div>
              )}

              {errorMsg && (
                <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800">
                  {errorMsg}
                </div>
              )}

              <div className="space-y-2.5">
                {initializedPayment.mode === 'sandbox' && !webhookVerified && (
                  <button
                    type="button"
                    disabled={loading}
                    onClick={handleSimulateWebhook}
                    className="w-full min-h-[46px] px-4 py-2.5 rounded-xl bg-violet-700 text-white text-sm font-semibold hover:bg-violet-800 disabled:opacity-60 cursor-pointer"
                  >
                    {loading ? 'Verifying Signature...' : 'Send Signed Sandbox Webhook'}
                  </button>
                )}

                {initializedPayment.mode === 'test' &&
                  initializedPayment.authorizationUrl &&
                  !walletCredited &&
                  !requiresAdminApproval && (
                    <div className="space-y-1.5">
                      <a
                        href={initializedPayment.authorizationUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={() => setCheckoutOpened(true)}
                        className="w-full min-h-[46px] px-4 py-2.5 rounded-xl bg-violet-700 text-white text-sm font-semibold hover:bg-violet-800 flex items-center justify-center"
                      >
                        Open Paystack Test Checkout
                      </a>
                      {initializedPayment.callbackSuppressedForPreview && (
                        <p className="text-[11px] text-slate-500 text-center">
                          Complete payment in the Paystack tab, then close it or switch back here — verification runs automatically.
                        </p>
                      )}
                    </div>
                  )}

                {!walletCredited && (
                  <button
                    type="button"
                    disabled={loading}
                    onClick={handleVerifyPaystackStatus}
                    className="w-full min-h-[44px] px-4 py-2.5 rounded-xl border border-purple-200 text-violet-900 text-xs font-semibold hover:bg-violet-50 disabled:opacity-60 cursor-pointer"
                  >
                    {loading
                      ? 'Verifying with Paystack...'
                      : 'Verify Paystack Payment & Credit Wallet'}
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => {
                    if (pendingTx) onSuccess(pendingTx);
                    handleClose();
                  }}
                  className={`w-full min-h-[44px] px-4 py-2.5 rounded-xl text-sm font-semibold cursor-pointer ${
                    walletCredited
                      ? 'bg-emerald-600 text-white hover:bg-emerald-700'
                      : 'border border-slate-200 text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  {walletCredited ? 'Done & View Receipt' : 'View Pending Receipt'}
                </button>
              </div>
            </div>
          ) : (
            <form onSubmit={handleInitializePaystack} className="space-y-5">
              <div className="rounded-xl border border-purple-100 bg-purple-50/50 px-4 py-3 flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5">
                  <CreditCard className="w-4 h-4 text-violet-700 shrink-0" />
                  <span className="text-sm font-semibold text-slate-900">Paystack Checkout</span>
                </div>
                <span className="text-xs font-medium text-violet-800">{getPaystackModeLabel()}</span>
              </div>

              <div>
                <label htmlFor="fund-amount" className="block text-xs font-medium text-slate-700 mb-2">
                  Amount (₦)
                </label>
                <div className="grid grid-cols-3 sm:grid-cols-5 gap-2 mb-3">
                  {QUICK_AMOUNTS.map((amt) => (
                    <button
                      key={amt}
                      type="button"
                      onClick={() => setAmountInput(String(amt))}
                      className={`min-h-[44px] px-2 py-1.5 rounded-xl border font-mono text-xs font-semibold tabular-nums transition-colors cursor-pointer ${
                        Number(amountInput) === amt
                          ? 'border-violet-700 bg-violet-700 text-white'
                          : 'border-slate-200 bg-white text-slate-700 hover:border-violet-300'
                      }`}
                    >
                      ₦{amt.toLocaleString()}
                    </button>
                  ))}
                </div>
                <input
                  id="fund-amount"
                  type="number"
                  min={100}
                  max={1000000}
                  step="any"
                  required
                  value={amountInput}
                  onChange={(e) => setAmountInput(e.target.value)}
                  placeholder="Enter amount in Naira"
                  className="w-full min-h-[46px] px-4 py-2.5 rounded-xl border border-slate-200 font-mono text-base font-semibold tabular-nums text-slate-900 focus:outline-none focus:ring-2 focus:ring-violet-600"
                />
              </div>

              {errorMsg && (
                <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800">
                  {errorMsg}
                </div>
              )}

              <button
                type="submit"
                disabled={loading || !isValidAmount || archLoading || isPaystackBlocked}
                className="w-full min-h-[48px] px-5 py-3 rounded-xl bg-violet-700 text-white text-sm font-semibold hover:bg-violet-800 disabled:opacity-60 transition-colors cursor-pointer"
              >
                {loading
                  ? 'Initializing...'
                  : `Pay with Paystack (${serverArch?.paystackMode === 'test' ? 'Test' : 'Sandbox'} · ${
                      isValidAmount ? formatNaira(parsedAmount) : '₦0'
                    })`}
              </button>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
