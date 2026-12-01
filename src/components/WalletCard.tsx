import { useState } from 'react';
import { Eye, EyeOff, Plus, History } from 'lucide-react';
import { formatNaira } from '../data/vtuCatalog';
import type { UserProfile } from '../types/vtu';

interface WalletCardProps {
  user: UserProfile;
  onFundClick: () => void;
  onHistoryClick: () => void;
}

export function WalletCard({ user, onFundClick, onHistoryClick }: WalletCardProps) {
  const [hidden, setHidden] = useState(false);

  return (
    <div className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-violet-950 via-violet-800 to-purple-700 text-white p-6 sm:p-7 shadow-sm">
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -right-12 -top-12 w-48 h-48 rounded-full bg-white/10"
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -right-4 bottom-0 w-28 h-28 rounded-full bg-purple-400/15"
      />

      <div className="relative z-10 flex items-start justify-between gap-4">
        <div>
          <p className="text-xs font-medium text-violet-200">Available Wallet Balance</p>
          <div className="mt-1.5 flex items-center gap-3">
            <span className="font-mono text-3xl sm:text-4xl font-semibold tracking-tight tabular-nums">
              {hidden ? '₦ ••••••' : formatNaira(user.walletBalance)}
            </span>
            <button
              type="button"
              onClick={() => setHidden((prev) => !prev)}
              aria-label={hidden ? 'Show balance' : 'Hide balance'}
              className="min-w-[40px] min-h-[40px] rounded-xl bg-white/10 hover:bg-white/20 flex items-center justify-center transition-colors cursor-pointer"
            >
              {hidden ? <Eye className="w-4 h-4" /> : <EyeOff className="w-4 h-4" />}
            </button>
          </div>
        </div>

        <button
          type="button"
          onClick={onHistoryClick}
          className="min-h-[40px] px-3 py-2 rounded-xl bg-white/10 hover:bg-white/20 text-xs font-medium text-white inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer"
        >
          <History className="w-3.5 h-3.5" />
          Ledger
        </button>
      </div>

      <div className="relative z-10 mt-6 pt-5 border-t border-white/15 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div className="flex items-center gap-4 text-xs text-violet-100 tabular-nums">
          <span>
            Funded:{' '}
            <strong className="font-mono font-semibold text-white">
              {hidden ? '••••' : formatNaira(user.totalFunded || 0)}
            </strong>
          </span>
          <span aria-hidden="true" className="text-violet-300">
            ·
          </span>
          <span>
            Spent:{' '}
            <strong className="font-mono font-semibold text-white">
              {hidden ? '••••' : formatNaira(user.totalSpent || 0)}
            </strong>
          </span>
        </div>

        <button
          type="button"
          onClick={onFundClick}
          className="min-h-[44px] px-5 py-2.5 rounded-xl bg-white text-violet-950 font-semibold text-sm hover:bg-violet-50 inline-flex items-center justify-center gap-2 whitespace-nowrap shrink-0 transition-colors cursor-pointer"
        >
          <Plus className="w-4 h-4" />
          Fund Wallet
        </button>
      </div>
    </div>
  );
}
