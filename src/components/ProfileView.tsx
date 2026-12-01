import React, { useMemo, useState } from 'react';
import type { User as FirebaseUser } from 'firebase/auth';
import {
  AlertCircle,
  CheckCircle2,
  Download,
  LogOut,
  Mail,
  RefreshCw,
  Save,
  ShieldCheck,
  User as UserIcon,
} from 'lucide-react';
import { formatNaira } from '../data/vtuCatalog';
import {
  formatFirebaseSessionError,
  inspectFirebaseAuthVerification,
  reloadVerificationStatus,
  sendVerificationEmailForUser,
} from '../lib/authVerification';
import { configuredFirebaseProjectId, getSessionPersistenceMode } from '../lib/firebase';
import { updateUserProfileDetails } from '../services/vtuService';
import type { UserProfile } from '../types/vtu';

interface ProfileViewProps {
  user: UserProfile;
  firebaseUser: FirebaseUser | null;
  isAdmin: boolean;
  onVerificationRefresh?: () => Promise<void>;
  onSignOut: () => Promise<void>;
}

export function ProfileView({
  user,
  firebaseUser,
  isAdmin,
  onVerificationRefresh,
  onSignOut,
}: ProfileViewProps) {
  const [fullName, setFullName] = useState(user.fullName);
  const [phone, setPhone] = useState(user.phone || '');
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  const [sendingVerification, setSendingVerification] = useState(false);
  const [refreshingStatus, setRefreshingStatus] = useState(false);
  const [verificationFeedback, setVerificationFeedback] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);

  const verification = useMemo(
    () => inspectFirebaseAuthVerification(firebaseUser, user.email),
    [
      firebaseUser,
      firebaseUser?.email,
      firebaseUser?.emailVerified,
      firebaseUser?.providerData?.length,
      user.email,
    ]
  );

  const activeProjectId = configuredFirebaseProjectId;

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setMessage(null);
    try {
      await updateUserProfileDetails(user.uid, fullName, phone);
      setMessage({ ok: true, text: 'Profile details updated.' });
    } catch (err) {
      setMessage({
        ok: false,
        text: err instanceof Error ? err.message : 'Unable to save profile.',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleResendVerification = async () => {
    setSendingVerification(true);
    setVerificationFeedback(null);
    try {
      await sendVerificationEmailForUser(firebaseUser, { activeProjectId });
      setVerificationFeedback({
        ok: true,
        text: `Verification email sent to ${verification.email}. Check your inbox and spam folder.`,
      });
    } catch (err) {
      setVerificationFeedback({
        ok: false,
        text:
          err instanceof Error
            ? err.message
            : 'Unable to send verification email. Please try again.',
      });
    } finally {
      setSendingVerification(false);
    }
  };

  const handleRefreshStatus = async () => {
    if (!firebaseUser) return;
    setRefreshingStatus(true);
    setVerificationFeedback(null);
    try {
      const refreshed = await reloadVerificationStatus(firebaseUser);
      if (onVerificationRefresh) {
        await onVerificationRefresh();
      }
      setVerificationFeedback({
        ok: refreshed.emailVerified,
        text: refreshed.emailVerified
          ? `Email verification confirmed (${refreshed.providerLabel}).`
          : 'Email is still marked as unverified in Firebase Authentication.',
      });
    } catch (err) {
      setVerificationFeedback({
        ok: false,
        text: formatFirebaseSessionError(err, {
          step: 'refreshing Firebase verification status',
          projectId: activeProjectId,
          persistenceMode: getSessionPersistenceMode(),
        }),
      });
    } finally {
      setRefreshingStatus(false);
    }
  };

  const [downloadingZip, setDownloadingZip] = useState(false);
  const [downloadZipMsg, setDownloadZipMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const handleDownloadZip = async () => {
    setDownloadingZip(true);
    setDownloadZipMsg(null);
    try {
      const res = await fetch('/api/download-zip');
      if (!res.ok) {
        throw new Error(`Failed to download project zip (HTTP ${res.status})`);
      }
      const blob = await res.blob();
      if (!blob || blob.size < 1000) {
        throw new Error('Downloaded archive was too small or corrupted.');
      }
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'bin-adam-data.zip';
      document.body.appendChild(a);
      a.click();
      window.URL.revokeObjectURL(url);
      a.remove();
      setDownloadZipMsg({
        ok: true,
        text: `Successfully downloaded bin-adam-data.zip (${(blob.size / 1024).toFixed(0)} KB)! Extract it to view all 37 source files.`,
      });
    } catch (err) {
      setDownloadZipMsg({
        ok: false,
        text: err instanceof Error ? err.message : 'Download failed.',
      });
    } finally {
      setDownloadingZip(false);
    }
  };

  return (
    <div className="max-w-2xl space-y-6">
      <div className="bg-white border border-purple-100 rounded-2xl p-6 shadow-sm">
        <div className="flex items-center gap-4 pb-6 border-b border-slate-100">
          <div className="w-14 h-14 rounded-2xl bg-violet-100 text-violet-800 flex items-center justify-center shrink-0">
            <UserIcon className="w-7 h-7" />
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="font-display text-lg font-bold text-slate-900 truncate">
              {user.fullName}
            </h2>
            <p className="text-xs sm:text-sm text-slate-500 truncate">
              {user.email} · {isAdmin ? 'Administrator' : 'Customer Account'}
            </p>
          </div>
          <span
            className={`px-2.5 py-1 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 shrink-0 ${
              verification.emailVerified
                ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
                : 'bg-amber-50 text-amber-800 border border-amber-200'
            }`}
          >
            {verification.emailVerified ? (
              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-700" />
            ) : (
              <AlertCircle className="w-3.5 h-3.5 text-amber-700" />
            )}
            {verification.statusLabel}
          </span>
        </div>

        <div className="grid grid-cols-3 gap-4 py-5 border-b border-slate-100 text-center">
          <div>
            <p className="text-[11px] text-slate-500">Wallet</p>
            <p className="font-mono text-sm sm:text-base font-bold text-violet-800 tabular-nums mt-0.5">
              {formatNaira(user.walletBalance)}
            </p>
          </div>
          <div>
            <p className="text-[11px] text-slate-500">Total Funded</p>
            <p className="font-mono text-sm sm:text-base font-semibold text-slate-900 tabular-nums mt-0.5">
              {formatNaira(user.totalFunded || 0)}
            </p>
          </div>
          <div>
            <p className="text-[11px] text-slate-500">Total Spent</p>
            <p className="font-mono text-sm sm:text-base font-semibold text-slate-900 tabular-nums mt-0.5">
              {formatNaira(user.totalSpent || 0)}
            </p>
          </div>
        </div>

        {/* Email Verification Status & Provider Details */}
        <div className="py-5 border-b border-slate-100 space-y-3">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex items-start gap-2.5">
              <Mail className="w-4 h-4 text-violet-700 shrink-0 mt-0.5" />
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-xs sm:text-sm font-semibold text-slate-900">
                    Email Verification Status
                  </p>
                  <span className="text-[11px] font-medium px-2 py-0.5 rounded-md bg-purple-50 text-violet-800 border border-purple-200">
                    {verification.providerLabel}
                  </span>
                  <span className="text-[11px] font-medium px-2 py-0.5 rounded-md bg-slate-50 text-slate-600 border border-slate-200">
                    Session: {getSessionPersistenceMode()}
                  </span>
                </div>
                <p className="text-xs text-slate-600 leading-relaxed">
                  {verification.statusDescription}
                </p>
              </div>
            </div>
          </div>

          {verificationFeedback && (
            <div
              role="alert"
              className={`rounded-xl border px-3.5 py-2.5 text-xs leading-relaxed ${
                verificationFeedback.ok
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                  : 'bg-rose-50 border-rose-200 text-rose-800'
              }`}
            >
              {verificationFeedback.text}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2.5 pt-1">
            {verification.canResendVerification && (
              <button
                type="button"
                onClick={handleResendVerification}
                disabled={sendingVerification || refreshingStatus}
                className="min-h-[40px] px-4 py-2 rounded-xl border border-purple-200 bg-violet-50 text-violet-900 text-xs font-semibold hover:bg-violet-100 disabled:opacity-60 inline-flex items-center gap-2 transition-colors cursor-pointer"
              >
                <Mail className="w-3.5 h-3.5" />
                {sendingVerification ? 'Sending Verification Email...' : 'Resend Verification Email'}
              </button>
            )}
            <button
              type="button"
              onClick={handleRefreshStatus}
              disabled={refreshingStatus || sendingVerification || !firebaseUser}
              className="min-h-[40px] px-3.5 py-2 rounded-xl border border-slate-200 bg-white text-slate-700 text-xs font-semibold hover:bg-slate-50 disabled:opacity-60 inline-flex items-center gap-2 transition-colors cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${refreshingStatus ? 'animate-spin' : ''}`} />
              {refreshingStatus ? 'Refreshing...' : 'Refresh Verification Status'}
            </button>
          </div>
        </div>

        <form onSubmit={handleSave} className="pt-6 space-y-4">
          <div>
            <label htmlFor="profile-name" className="block text-xs font-medium text-slate-700 mb-1.5">
              Full Name
            </label>
            <input
              id="profile-name"
              type="text"
              required
              maxLength={100}
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
              className="w-full min-h-[44px] px-3.5 py-2.5 rounded-xl border border-slate-200 text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-violet-600"
            />
          </div>

          <div>
            <label htmlFor="profile-phone" className="block text-xs font-medium text-slate-700 mb-1.5">
              Default Nigerian Phone Number
            </label>
            <input
              id="profile-phone"
              type="tel"
              maxLength={20}
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              placeholder="0803 123 4567"
              className="w-full min-h-[44px] px-3.5 py-2.5 rounded-xl border border-slate-200 font-mono text-sm tabular-nums text-slate-900 focus:outline-none focus:ring-2 focus:ring-violet-600"
            />
          </div>

          {message && (
            <p
              className={`text-xs font-medium border rounded-xl px-3.5 py-2.5 ${
                message.ok
                  ? 'text-emerald-700 bg-emerald-50 border-emerald-200'
                  : 'text-rose-700 bg-rose-50 border-rose-200'
              }`}
            >
              {message.text}
            </p>
          )}

          <div className="flex flex-col sm:flex-row gap-3 pt-2">
            <button
              type="submit"
              disabled={saving}
              className="flex-1 min-h-[46px] px-5 py-2.5 rounded-xl bg-violet-700 text-white text-sm font-semibold hover:bg-violet-800 inline-flex items-center justify-center gap-2 cursor-pointer"
            >
              <Save className="w-4 h-4" />
              {saving ? 'Saving...' : 'Save Changes'}
            </button>
            <button
              type="button"
              onClick={onSignOut}
              className="min-h-[46px] px-5 py-2.5 rounded-xl border border-rose-200 text-rose-700 text-sm font-semibold hover:bg-rose-50 inline-flex items-center justify-center gap-2 cursor-pointer"
            >
              <LogOut className="w-4 h-4" />
              Sign Out
            </button>
          </div>
        </form>
      </div>

      {isAdmin && (
        <div className="bg-violet-50 border border-violet-200 rounded-2xl p-4 flex items-center gap-3 text-xs text-violet-900">
          <ShieldCheck className="w-5 h-5 text-violet-700 shrink-0" />
          <span>
            Administrator access is active for this account. You can manage customer wallets, approve bank transfers, and update service pricing from the Admin Console.
          </span>
        </div>
      )}

      {/* Project Export (ZIP) */}
      <div className="bg-white border border-purple-100 rounded-2xl p-6 shadow-sm space-y-3">
        <div>
          <h3 className="text-sm font-bold text-slate-900">Project Export (GitHub Archive)</h3>
          <p className="text-xs text-slate-600 mt-1 leading-relaxed">
            Download the complete, production-ready BIN ADAM DATA codebase as an extractable ZIP archive. Includes all 37 source files (frontend, backend Express server, Firestore security rules, configurations, and test suites). Sensitive .env secrets are excluded.
          </p>
        </div>

        {downloadZipMsg && (
          <div
            role="alert"
            className={`rounded-xl border px-3.5 py-2.5 text-xs leading-relaxed ${
              downloadZipMsg.ok
                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                : 'bg-rose-50 border-rose-200 text-rose-800'
            }`}
          >
            {downloadZipMsg.text}
          </div>
        )}

        <div className="pt-1">
          <button
            type="button"
            onClick={handleDownloadZip}
            disabled={downloadingZip}
            className="w-full sm:w-auto min-h-[44px] px-5 py-2.5 rounded-xl bg-violet-700 text-white text-xs sm:text-sm font-semibold hover:bg-violet-800 disabled:opacity-60 inline-flex items-center justify-center gap-2 cursor-pointer shadow-sm transition-colors"
          >
            <Download className={`w-4 h-4 ${downloadingZip ? 'animate-bounce' : ''}`} />
            {downloadingZip ? 'Preparing Download...' : 'Download Project Source (ZIP)'}
          </button>
        </div>
      </div>
    </div>
  );
}
