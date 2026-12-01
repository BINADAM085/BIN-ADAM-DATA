import { useMemo, useState } from 'react';
import { ArrowDownLeft, ArrowUpRight, ChevronRight, Search, Smartphone, Tv, Wifi, Zap } from 'lucide-react';
import { formatNaira } from '../data/vtuCatalog';
import type { TransactionRecord, TransactionType } from '../types/vtu';

interface TransactionHistoryProps {
  transactions: TransactionRecord[];
  loading: boolean;
  compact?: boolean;
  onSelectTransaction: (tx: TransactionRecord) => void;
  onViewAllClick?: () => void;
}

const FILTER_OPTIONS: { id: 'all' | TransactionType; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'data', label: 'Data' },
  { id: 'airtime', label: 'Airtime' },
  { id: 'electricity', label: 'Electricity' },
  { id: 'cable', label: 'Cable' },
  { id: 'wallet_funding', label: 'Funding' },
];

export function TransactionHistory({
  transactions,
  loading,
  compact = false,
  onSelectTransaction,
  onViewAllClick,
}: TransactionHistoryProps) {
  const [filter, setFilter] = useState<'all' | TransactionType>('all');
  const [search, setSearch] = useState('');

  const serviceTypeLabel = (type: TransactionType) => {
    if (type === 'wallet_funding') return 'Wallet Funding';
    if (type === 'data') return 'Buy Data';
    if (type === 'airtime') return 'Airtime';
    if (type === 'electricity') return 'Electricity';
    if (type === 'cable') return 'Cable TV';
    return 'VTU';
  };

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = transactions.filter((tx) => {
      if (filter !== 'all' && tx.type !== filter) return false;
      if (!q) return true;
      return (
        tx.planName.toLowerCase().includes(q) ||
        tx.provider.toLowerCase().includes(q) ||
        tx.recipient.toLowerCase().includes(q) ||
        tx.reference.toLowerCase().includes(q) ||
        tx.status.toLowerCase().includes(q) ||
        serviceTypeLabel(tx.type).toLowerCase().includes(q) ||
        (tx.isSandbox ? 'sandbox' : '').includes(q)
      );
    });
    return compact ? list.slice(0, 6) : list;
  }, [transactions, filter, search, compact]);

  const getTypeIcon = (type: TransactionType) => {
    if (type === 'wallet_funding') return ArrowDownLeft;
    if (type === 'data') return Wifi;
    if (type === 'airtime') return Smartphone;
    if (type === 'electricity') return Zap;
    if (type === 'cable') return Tv;
    return ArrowUpRight;
  };

  const formatTime = (ts: TransactionRecord['createdAt']) => {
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

  const statusText = (status: TransactionRecord['status']) => {
    if (status === 'success') return { label: 'Success', cls: 'text-emerald-700 bg-emerald-50' };
    if (status === 'pending') return { label: 'Pending', cls: 'text-amber-700 bg-amber-50' };
    if (status === 'cancelled') return { label: 'Cancelled', cls: 'text-rose-700 bg-rose-50' };
    return { label: 'Failed', cls: 'text-rose-700 bg-rose-50' };
  };

  return (
    <section className="bg-white border border-purple-100 rounded-2xl p-5 sm:p-6 shadow-sm">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 mb-5">
        <div>
          <h2 className="font-display text-lg font-bold text-slate-900">
            {compact ? 'Recent Transactions' : 'Transaction History'}
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Tap any entry to inspect or print your receipt
          </p>
        </div>

        {compact && onViewAllClick && transactions.length > 0 && (
          <button
            type="button"
            onClick={onViewAllClick}
            className="text-xs font-semibold text-violet-700 hover:text-violet-900 inline-flex items-center gap-1 self-start sm:self-auto cursor-pointer"
          >
            View all ({transactions.length})
            <ChevronRight className="w-4 h-4" />
          </button>
        )}
      </div>

      {!compact && (
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 mb-5">
          <div className="flex items-center gap-1 p-1 bg-purple-50 rounded-xl overflow-x-auto">
            {FILTER_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setFilter(opt.id)}
                className={`min-h-[36px] px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap transition-colors cursor-pointer ${
                  filter === opt.id
                    ? 'bg-white text-violet-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <div className="relative md:w-72">
            <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search phone, plan, network or ref..."
              className="w-full min-h-[42px] pl-10 pr-4 py-2 rounded-xl border border-slate-200 text-xs sm:text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-violet-600"
            />
          </div>
        </div>
      )}

      {loading ? (
        <div className="space-y-3">
          {[1, 2, 3].map((i) => (
            <div key={i} className="h-16 rounded-xl bg-slate-100 animate-pulse" />
          ))}
        </div>
      ) : filtered.length === 0 ? (
        <div className="py-10 text-center border border-dashed border-purple-200 rounded-xl">
          <p className="text-sm font-medium text-slate-700">No transactions found</p>
          <p className="text-xs text-slate-500 mt-1">
            {transactions.length === 0
              ? 'Fund your wallet or run a sandbox purchase test to see your transaction records here.'
              : 'Try clearing your search or switching category filters.'}
          </p>
        </div>
      ) : (
        <div className="divide-y divide-slate-100">
          {filtered.map((tx) => {
            const Icon = getTypeIcon(tx.type);
            const isCredit = tx.type === 'wallet_funding';
            const st = statusText(tx.status);
            const typeLabel = serviceTypeLabel(tx.type);

            return (
              <button
                key={tx.id}
                type="button"
                onClick={() => onSelectTransaction(tx)}
                className="w-full py-3.5 px-2 -mx-2 rounded-xl hover:bg-purple-50/50 transition-colors flex items-center justify-between gap-3 text-left cursor-pointer"
              >
                <div className="flex items-center gap-3.5 min-w-0">
                  <div
                    className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
                      isCredit ? 'bg-emerald-50 text-emerald-700' : 'bg-violet-50 text-violet-700'
                    }`}
                  >
                    <Icon className="w-4 h-4" />
                  </div>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      <p className="text-sm font-semibold text-slate-900 truncate">{tx.planName}</p>
                      {tx.isSandbox && (
                        <span className="text-[10px] font-semibold uppercase tracking-wide text-violet-800 bg-violet-100 px-1.5 py-0.5 rounded">
                          Sandbox
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-slate-500 truncate mt-0.5 tabular-nums">
                      <span>{typeLabel}</span>
                      <span aria-hidden="true"> · </span>
                      <span>{tx.provider}</span>
                      <span aria-hidden="true"> · </span>
                      <span>{tx.recipient}</span>
                      <span aria-hidden="true"> · </span>
                      <span>{formatTime(tx.createdAt)}</span>
                      <span aria-hidden="true"> · </span>
                      <span className={`font-semibold ${st.cls}`}>{st.label}</span>
                    </p>
                  </div>
                </div>

                <div className="text-right shrink-0">
                  <p
                    className={`font-mono text-sm font-bold tabular-nums ${
                      tx.isSandbox
                        ? 'text-slate-700'
                        : isCredit
                          ? 'text-emerald-700'
                          : 'text-slate-900'
                    }`}
                  >
                    {tx.isSandbox ? '' : isCredit ? '+' : '-'}
                    {formatNaira(tx.amount)}
                  </p>
                  <p className="font-mono text-[11px] text-slate-400 mt-0.5">
                    {tx.isSandbox ? `${tx.reference} · ₦0 deducted` : tx.reference}
                  </p>
                </div>
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
}
