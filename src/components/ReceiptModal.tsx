import { useEffect, useState } from 'react';
import { Check, CheckCircle2, Clock, Copy, Printer, RefreshCw, X, XCircle } from 'lucide-react';
import { formatNaira } from '../data/vtuCatalog';
import { verifyGatewayPayment } from '../services/vtuService';
import type { TransactionRecord } from '../types/vtu';

interface ReceiptModalProps {
  transaction: TransactionRecord | null;
  onClose: () => void;
}

export function ReceiptModal({ transaction, onClose }: ReceiptModalProps) {
  const [copiedKey, setCopiedKey] = useState<'ref' | 'token' | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [verifyFeedback, setVerifyFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    setVerifyFeedback(null);
    setCopiedKey(null);
    if (
      transaction &&
      transaction.type === 'wallet_funding' &&
      transaction.provider === 'Paystack' &&
      transaction.status === 'pending'
    ) {
      verifyGatewayPayment(transaction.reference, { forceRefreshFirst: false }).catch(() => {});
    }
  }, [transaction?.id]);

  if (!transaction) return null;

  const handleVerifyGateway = async () => {
    setVerifying(true);
    setVerifyFeedback(null);
    try {
      const res = await verifyGatewayPayment(transaction.reference, {
        forceRefreshFirst: true,
      });
      setVerifyFeedback({
        ok: Boolean(res.credited || res.gatewayVerified),
        text:
          res.message ||
          (res.credited
            ? 'Payment verified and wallet credited.'
            : `Payment is still awaiting confirmation on ${transaction.provider}.`),
      });
    } catch (err) {
      setVerifyFeedback({
        ok: false,
        text: err instanceof Error ? err.message : 'Unable to verify payment right now.',
      });
    } finally {
      setVerifying(false);
    }
  };

  const copyText = async (text: string, key: 'ref' | 'token') => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 2000);
    } catch {
      // Ignore clipboard failure
    }
  };

  const formatDate = (ts: TransactionRecord['createdAt']) => {
    if (!ts) return 'Just now';
    if (typeof ts.toDate === 'function') {
      return ts.toDate().toLocaleString('en-NG', {
        dateStyle: 'medium',
        timeStyle: 'short',
      });
    }
    if (typeof (ts as unknown) === 'string') {
      const d = new Date(ts as unknown as string);
      if (!Number.isNaN(d.getTime())) {
        return d.toLocaleString('en-NG', { dateStyle: 'medium', timeStyle: 'short' });
      }
    }
    return 'Just now';
  };

  const serviceTypeLabel =
    transaction.type === 'wallet_funding'
      ? 'Wallet Funding'
      : transaction.type === 'data'
        ? 'Buy Data'
        : transaction.type === 'airtime'
          ? 'Airtime'
          : transaction.type === 'electricity'
            ? 'Electricity'
            : 'Cable TV';

  const StatusIcon =
    transaction.status === 'success'
      ? CheckCircle2
      : transaction.status === 'pending'
        ? Clock
        : XCircle;

  const statusColor =
    transaction.status === 'success'
      ? 'text-emerald-700 bg-emerald-50'
      : transaction.status === 'pending'
        ? 'text-amber-700 bg-amber-50'
        : 'text-rose-700 bg-rose-50';

  const statusLabel =
    transaction.status === 'success'
      ? 'Success'
      : transaction.status === 'pending'
        ? 'Pending Review'
        : transaction.status === 'cancelled'
          ? 'Cancelled'
          : 'Failed';

  const canVerifyGateway =
    transaction.type === 'wallet_funding' &&
    transaction.provider === 'Paystack' &&
    transaction.status !== 'success';

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-slate-950/50 backdrop-blur-sm p-0 sm:p-4 print:static print:bg-white print:p-0"
      role="dialog"
      aria-modal="true"
      aria-labelledby="receipt-title"
    >
      <div className="w-full sm:max-w-md bg-white rounded-t-3xl sm:rounded-2xl border border-purple-100 shadow-xl overflow-hidden max-h-[92vh] flex flex-col print:max-h-none print:shadow-none print:border-slate-300 print:rounded-none">
        <div className="sm:hidden w-10 h-1.5 bg-slate-200 rounded-full mx-auto mt-3 print:hidden" />

        <div className="px-6 py-4 border-b border-purple-100 flex items-center justify-between">
          <h2 id="receipt-title" className="font-display text-base font-bold text-slate-900">
            BIN ADAM DATA — Transaction Receipt
          </h2>
          <button
            type="button"
            onClick={() => {
              setVerifyFeedback(null);
              onClose();
            }}
            aria-label="Close receipt"
            className="min-w-[40px] min-h-[40px] rounded-xl text-slate-500 hover:bg-slate-100 flex items-center justify-center cursor-pointer print:hidden"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-6 space-y-5 overflow-y-auto">
          <div className="text-center pb-5 border-b border-dashed border-slate-200">
            <div className={`w-12 h-12 rounded-2xl mx-auto flex items-center justify-center mb-3 ${statusColor}`}>
              <StatusIcon className="w-6 h-6" />
            </div>
            <p className="text-xs font-medium text-slate-500">
              {transaction.provider} · {serviceTypeLabel} · {statusLabel}
              {transaction.isSandbox ? ' (Sandbox Mock)' : ''}
            </p>
            <p className="font-mono text-3xl font-bold text-slate-900 tabular-nums mt-1">
              {transaction.isSandbox ? '' : transaction.type === 'wallet_funding' ? '+' : '-'}
              {formatNaira(transaction.amount)}
            </p>
            <p className="text-sm font-medium text-slate-700 mt-1">{transaction.planName}</p>
            {transaction.isSandbox && (
              <p className="text-xs text-violet-800 bg-violet-50 border border-violet-200 rounded-lg px-3 py-1.5 mt-3">
                Sandbox test record — live provider requests blocked and ₦0 deducted from your wallet.
              </p>
            )}
          </div>

          {transaction.token && (
            <div className="rounded-xl bg-violet-50 border border-violet-200 p-4 text-center">
              <p className="text-xs font-medium text-violet-800 mb-1">
                {transaction.isSandbox ? 'Sandbox Mock Reference ID' : 'Electricity Prepaid Token'}
              </p>
              <button
                type="button"
                onClick={() => copyText(transaction.token, 'token')}
                className="inline-flex items-center justify-center gap-2 font-mono text-lg font-bold text-violet-950 tracking-wider cursor-pointer"
              >
                {transaction.token}
                {copiedKey === 'token' ? (
                  <Check className="w-4 h-4 text-emerald-600" />
                ) : (
                  <Copy className="w-4 h-4 text-violet-700" />
                )}
              </button>
            </div>
          )}

          {verifyFeedback && (
            <div
              className={`p-3 rounded-xl border text-xs ${
                verifyFeedback.ok
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                  : 'bg-amber-50 border-amber-200 text-amber-900'
              }`}
            >
              {verifyFeedback.text}
            </div>
          )}

          <dl className="space-y-3 text-sm">
            <div className="flex items-center justify-between gap-4">
              <dt className="text-slate-500">Service Type</dt>
              <dd className="font-medium text-slate-900 text-right">
                {serviceTypeLabel}
                {transaction.isSandbox ? ' (Sandbox)' : ''}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-4">
              <dt className="text-slate-500">Network / Provider</dt>
              <dd className="font-medium text-slate-900 text-right">{transaction.provider}</dd>
            </div>
            <div className="flex items-center justify-between gap-4">
              <dt className="text-slate-500">Recipient</dt>
              <dd className="font-mono font-medium text-slate-900 tabular-nums text-right">
                {transaction.recipient}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-4">
              <dt className="text-slate-500">Status</dt>
              <dd className="font-semibold text-slate-900 text-right">{statusLabel}</dd>
            </div>
            <div className="flex items-center justify-between gap-4">
              <dt className="text-slate-500">Date &amp; Time</dt>
              <dd className="text-slate-900 tabular-nums text-right">{formatDate(transaction.createdAt)}</dd>
            </div>
            <div className="flex items-center justify-between gap-4">
              <dt className="text-slate-500">Previous Balance</dt>
              <dd className="font-mono text-slate-700 tabular-nums">{formatNaira(transaction.previousBalance)}</dd>
            </div>
            <div className="flex items-center justify-between gap-4">
              <dt className="text-slate-500">New Balance</dt>
              <dd className="font-mono font-semibold text-slate-900 tabular-nums">
                {formatNaira(transaction.newBalance)}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-4 pt-2 border-t border-slate-100">
              <dt className="text-slate-500">Reference</dt>
              <dd>
                <button
                  type="button"
                  onClick={() => copyText(transaction.reference, 'ref')}
                  className="inline-flex items-center gap-1.5 font-mono text-xs font-semibold text-violet-700 hover:text-violet-900 cursor-pointer"
                >
                  {transaction.reference}
                  {copiedKey === 'ref' ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                </button>
              </dd>
            </div>
          </dl>

          {canVerifyGateway && (
            <button
              type="button"
              disabled={verifying}
              onClick={handleVerifyGateway}
              className="w-full min-h-[44px] px-4 py-2.5 rounded-xl bg-violet-50 border border-violet-200 text-violet-900 text-sm font-semibold hover:bg-violet-100 disabled:opacity-60 inline-flex items-center justify-center gap-2 cursor-pointer print:hidden"
            >
              <RefreshCw className={`w-4 h-4 ${verifying ? 'animate-spin' : ''}`} />
              {verifying
                ? `Verifying with ${transaction.provider}...`
                : `Verify ${transaction.provider} Payment & Credit`}
            </button>
          )}

          <div className="grid grid-cols-2 gap-3 pt-2 print:hidden">
            <button
              type="button"
              onClick={() => window.print()}
              className="min-h-[44px] px-4 py-2.5 rounded-xl border border-purple-200 text-violet-900 text-sm font-semibold hover:bg-violet-50 inline-flex items-center justify-center gap-2 cursor-pointer"
            >
              <Printer className="w-4 h-4" />
              Print
            </button>
            <button
              type="button"
              onClick={() => {
                setVerifyFeedback(null);
                onClose();
              }}
              className="min-h-[44px] px-4 py-2.5 rounded-xl bg-violet-700 text-white text-sm font-semibold hover:bg-violet-800 cursor-pointer"
            >
              Done
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
