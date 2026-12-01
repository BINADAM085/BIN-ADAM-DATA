import React, { useMemo, useState } from 'react';
import {
  createUserWithEmailAndPassword,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
  updateProfile,
  type User as FirebaseUser,
} from 'firebase/auth';
import { ArrowRight, CheckCircle2, Eye, EyeOff, MailCheck, RefreshCw, ShieldCheck } from 'lucide-react';
import {
  formatFirebaseSessionError,
  formatVerificationEmailError,
  inspectFirebaseAuthVerification,
  reloadVerificationStatus,
  sendVerificationEmailForUser,
} from '../lib/authVerification';
import {
  auth,
  configuredFirebaseProjectId,
  getSessionPersistenceMode,
  googleProvider,
} from '../lib/firebase';
import { ensureUserProfile } from '../services/vtuService';

interface AuthScreenProps {
  unverifiedUser: FirebaseUser | null;
  onVerifiedRefresh: () => Promise<void>;
}

export function AuthScreen({ unverifiedUser, onVerifiedRefresh }: AuthScreenProps) {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [fullName, setFullName] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [infoMsg, setInfoMsg] = useState('');
  const [imageFailed, setImageFailed] = useState(false);

  const activeProjectId = auth.app?.options?.projectId || configuredFirebaseProjectId || 'unknown';
  const unverifiedStatus = useMemo(
    () => inspectFirebaseAuthVerification(unverifiedUser),
    [unverifiedUser, unverifiedUser?.email, unverifiedUser?.emailVerified, unverifiedUser?.providerData?.length]
  );

  const mapAuthError = (err: unknown): string => {
    const firebaseErr = err as { code?: string; message?: string };
    const code = typeof firebaseErr?.code === 'string' ? firebaseErr.code.trim() : '';
    const activeProject = auth.app?.options?.projectId || configuredFirebaseProjectId || 'unknown';

    if (code === 'auth/email-already-in-use') {
      return `An account with this email already exists. Switch to Sign In instead. (${code})`;
    }
    if (code === 'auth/invalid-credential' || code === 'auth/wrong-password' || code === 'auth/user-not-found') {
      return `Invalid email or password. Please check your details and try again. (${code})`;
    }
    if (code === 'auth/weak-password') {
      return `Password should be at least 6 characters long. (${code})`;
    }
    if (code === 'auth/popup-closed-by-user') {
      return `Google sign-in popup was closed before completing. (${code})`;
    }
    if (
      code === 'auth/network-request-failed' ||
      code === 'auth/timeout' ||
      code === 'auth/too-many-requests' ||
      code === 'auth/user-token-expired' ||
      code === 'auth/web-storage-unsupported' ||
      code === 'auth/user-disabled'
    ) {
      return formatFirebaseSessionError(err, {
        step: 'authenticating with Firebase',
        projectId: activeProject,
        persistenceMode: getSessionPersistenceMode(),
      });
    }
    const rawMessage =
      err instanceof Error
        ? err.message
        : typeof firebaseErr?.message === 'string'
          ? firebaseErr.message
          : 'Authentication failed. Please try again.';
    if (code) {
      return `${rawMessage} [code: ${code}, projectId: ${activeProject}]`;
    }
    return rawMessage;
  };

  const handleGoogleSignIn = async () => {
    setErrorMsg('');
    setInfoMsg('');
    setLoading(true);
    try {
      const cred = await signInWithPopup(auth, googleProvider);
      await ensureUserProfile(cred.user);
    } catch (err) {
      setErrorMsg(mapAuthError(err));
    } finally {
      setLoading(false);
    }
  };

  const handleEmailSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    setInfoMsg('');
    setLoading(true);

    try {
      if (mode === 'register') {
        if (!fullName.trim()) {
          throw new Error('Please enter your full name.');
        }
        const cred = await createUserWithEmailAndPassword(auth, email.trim(), password);
        await updateProfile(cred.user, { displayName: fullName.trim() });
        try {
          await sendVerificationEmailForUser(cred.user, { activeProjectId });
          setInfoMsg(
            'Account created! A verification link has been sent to your email. Please verify your email to unlock your wallet.'
          );
        } catch (sendErr) {
          const detail =
            sendErr instanceof Error
              ? sendErr.message
              : formatVerificationEmailError(sendErr, activeProjectId);
          setErrorMsg(
            `Account created, but we could not send the verification email yet: ${detail} Click "Resend Verification Email" below to try again.`
          );
        }
      } else {
        const cred = await signInWithEmailAndPassword(auth, email.trim(), password);
        if (cred.user.emailVerified) {
          await ensureUserProfile(cred.user);
        }
      }
    } catch (err) {
      setErrorMsg(mapAuthError(err));
    } finally {
      setLoading(false);
    }
  };

  const handlePasswordReset = async () => {
    setErrorMsg('');
    setInfoMsg('');
    const cleanEmail = email.trim();
    if (!cleanEmail) {
      setErrorMsg('Enter your email address above first, then click Forgot password.');
      return;
    }
    setLoading(true);
    try {
      await sendPasswordResetEmail(auth, cleanEmail);
      setInfoMsg(`Password reset instructions have been sent to ${cleanEmail}.`);
    } catch (err) {
      setErrorMsg(mapAuthError(err));
    } finally {
      setLoading(false);
    }
  };

  const handleResendVerification = async () => {
    if (!unverifiedUser) return;
    setErrorMsg('');
    setInfoMsg('');
    setLoading(true);
    try {
      await sendVerificationEmailForUser(unverifiedUser, { activeProjectId });
      setInfoMsg(`Verification email sent to ${unverifiedStatus.email}. Check your inbox and spam folder.`);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : formatVerificationEmailError(err, activeProjectId)
      );
    } finally {
      setLoading(false);
    }
  };

  const handleCheckVerified = async () => {
    if (!unverifiedUser) return;
    setErrorMsg('');
    setInfoMsg('');
    setLoading(true);
    try {
      const refreshed = await reloadVerificationStatus(unverifiedUser);
      const targetUser = auth.currentUser || unverifiedUser;
      if (refreshed.emailVerified || targetUser.emailVerified) {
        await ensureUserProfile(targetUser, { fullName, phone });
        await onVerifiedRefresh();
      } else {
        setErrorMsg(
          unverifiedStatus.isGoogleOnly
            ? 'Google Sign-In still reports this email as unverified. Verify your email with Google, then click check again.'
            : 'Email is not verified yet. Please click the link sent to your inbox, then check again.'
        );
      }
    } catch (err) {
      setErrorMsg(mapAuthError(err));
    } finally {
      setLoading(false);
    }
  };

  const handleSignOutUnverified = async () => {
    await signOut(auth);
    setErrorMsg('');
    setInfoMsg('');
  };

  return (
    <div className="min-h-screen bg-[#FAF9FC] flex flex-col lg:flex-row">
      {/* Left Brand Showcase (Desktop) & Compact Header (Mobile) */}
      <div className="lg:w-[48%] bg-violet-950 text-white p-6 sm:p-10 lg:p-14 flex flex-col justify-between relative overflow-hidden">
        <div className="relative z-10">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-white text-violet-900 font-display font-extrabold text-lg flex items-center justify-center shrink-0">
              BA
            </div>
            <span className="font-display font-bold text-xl tracking-tight whitespace-nowrap">
              BIN ADAM DATA
            </span>
          </div>

          <div className="mt-8 lg:mt-14 max-w-lg">
            <p className="text-xs font-medium text-violet-200 tracking-wide mb-3">
              Nigerian VTU · Instant Utility Payments
            </p>
            <h1 className="font-display text-3xl sm:text-4xl lg:text-[2.75rem] font-bold leading-[1.15] text-balance mb-4">
              Fast, reliable data, airtime &amp; bills in seconds.
            </h1>
            <p className="text-violet-200 text-sm sm:text-base leading-relaxed">
              Top up MTN, Airtel, Glo and 9mobile data bundles at wholesale rates, settle electricity meters, and renew DStv or GOtv from one unified Naira wallet.
            </p>
          </div>
        </div>

        <div className="relative z-10 mt-8 hidden lg:block">
          <div className="rounded-2xl overflow-hidden border border-white/15 bg-violet-900/40 aspect-[16/9]">
            {!imageFailed ? (
              <img
                src="/src/assets/images/bin_adam_hero_fintech_1795382578668.jpg"
                alt="BIN ADAM DATA architectural visual"
                referrerPolicy="no-referrer"
                onError={() => setImageFailed(true)}
                className="w-full h-full object-cover"
              />
            ) : (
              <div className="w-full h-full bg-gradient-to-br from-violet-800 to-indigo-950 flex flex-col items-center justify-center p-6 text-center">
                <ShieldCheck className="w-10 h-10 text-violet-200 mb-2" />
                <p className="font-display font-semibold text-white">BIN ADAM DATA</p>
                <p className="text-xs text-violet-200 mt-1">Secured by Firebase</p>
              </div>
            )}
          </div>
          <div className="mt-5 flex items-center gap-4 text-xs text-violet-200">
            <span>MTN SME from ₦275/GB</span>
            <span aria-hidden="true">·</span>
            <span>2% Airtime Discount</span>
            <span aria-hidden="true">·</span>
            <span>Instant Meter Tokens</span>
          </div>
        </div>
      </div>

      {/* Right Authentication Form Panel */}
      <div className="flex-1 flex items-center justify-center p-6 sm:p-10 lg:p-14">
        <div className="w-full max-w-md bg-white border border-purple-100 rounded-2xl p-6 sm:p-8 shadow-sm">
          {unverifiedUser ? (
            <div className="space-y-5">
              <div className="w-12 h-12 rounded-xl bg-violet-50 text-violet-700 flex items-center justify-center">
                <MailCheck className="w-6 h-6" />
              </div>
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="font-display text-2xl font-bold text-slate-900">
                    Verify your email address
                  </h2>
                  <span className="text-[11px] font-semibold px-2 py-0.5 rounded-md bg-amber-50 text-amber-800 border border-amber-200">
                    {unverifiedStatus.statusLabel}
                  </span>
                </div>
                <p className="text-sm text-slate-600 mt-2 leading-relaxed">
                  {unverifiedStatus.isGoogleOnly ? (
                    <>
                      Your Google account{' '}
                      <span className="font-semibold text-slate-900">{unverifiedStatus.email}</span>{' '}
                      is currently marked as unverified. Confirm verification in Google, then tap the button below.
                    </>
                  ) : (
                    <>
                      We sent a verification link to{' '}
                      <span className="font-semibold text-slate-900">{unverifiedStatus.email}</span>. Click the link in your inbox to activate your wallet.
                    </>
                  )}
                </p>
              </div>

              {errorMsg && (
                <div className="p-3.5 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800 leading-relaxed">
                  {errorMsg}
                </div>
              )}
              {infoMsg && (
                <div className="p-3.5 rounded-xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-800 leading-relaxed">
                  {infoMsg}
                </div>
              )}

              <div className="space-y-3">
                <button
                  type="button"
                  onClick={handleCheckVerified}
                  disabled={loading}
                  className="w-full min-h-[44px] inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-violet-700 text-white text-sm font-semibold hover:bg-violet-800 disabled:opacity-60 transition-colors cursor-pointer"
                >
                  <CheckCircle2 className="w-4 h-4" />
                  {loading ? 'Checking status...' : "I've Verified — Continue"}
                </button>
                {unverifiedStatus.canResendVerification && (
                  <button
                    type="button"
                    onClick={handleResendVerification}
                    disabled={loading}
                    className="w-full min-h-[44px] inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl border border-purple-200 text-violet-800 text-sm font-medium hover:bg-violet-50 disabled:opacity-60 transition-colors cursor-pointer"
                  >
                    <RefreshCw className="w-4 h-4" />
                    Resend Verification Email
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleSignOutUnverified}
                  className="w-full min-h-[44px] text-sm font-medium text-slate-500 hover:text-slate-900 transition-colors cursor-pointer"
                >
                  Use another account or Google Sign-In
                </button>
              </div>
            </div>
          ) : (
            <>
              <div className="mb-6">
                <h2 className="font-display text-2xl font-bold text-slate-900">
                  {mode === 'login' ? 'Welcome back' : 'Create your account'}
                </h2>
                <p className="text-sm text-slate-500 mt-1">
                  {mode === 'login'
                    ? 'Sign in to manage your wallet and VTU purchases.'
                    : 'Register in seconds to start buying data and paying bills.'}
                </p>
              </div>

              {/* Segmented Auth Mode Switch */}
              <div className="grid grid-cols-2 gap-1 p-1 bg-purple-50/80 rounded-xl mb-6">
                <button
                  type="button"
                  onClick={() => {
                    setMode('login');
                    setErrorMsg('');
                    setInfoMsg('');
                  }}
                  className={`min-h-[40px] rounded-lg text-sm font-semibold transition-colors whitespace-nowrap cursor-pointer ${
                    mode === 'login'
                      ? 'bg-white text-violet-900 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Sign In
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMode('register');
                    setErrorMsg('');
                    setInfoMsg('');
                  }}
                  className={`min-h-[40px] rounded-lg text-sm font-semibold transition-colors whitespace-nowrap cursor-pointer ${
                    mode === 'register'
                      ? 'bg-white text-violet-900 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Create Account
                </button>
              </div>

              {/* Google Sign-In */}
              <button
                type="button"
                onClick={handleGoogleSignIn}
                disabled={loading}
                className="w-full min-h-[46px] inline-flex items-center justify-center gap-3 px-4 py-2.5 rounded-xl border border-slate-200 bg-white text-slate-800 text-sm font-semibold hover:bg-slate-50 disabled:opacity-60 transition-colors cursor-pointer"
              >
                <svg className="w-5 h-5 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
                  <path
                    fill="#4285F4"
                    d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.17Z"
                  />
                  <path
                    fill="#34A853"
                    d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.11-6.72-4.96H1.29v3.14C3.26 21.3 7.31 24 12 24Z"
                  />
                  <path
                    fill="#FBBC05"
                    d="M5.28 14.24c-.24-.72-.38-1.49-.38-2.24s.14-1.52.38-2.24V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.99-3.14Z"
                  />
                  <path
                    fill="#EA4335"
                    d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.99 3.14c.95-2.85 3.6-4.96 6.72-4.96Z"
                  />
                </svg>
                Continue with Google
              </button>

              <div className="my-5 flex items-center gap-3">
                <div className="h-px flex-1 bg-slate-200" />
                <span className="text-xs text-slate-400 font-medium">or with email</span>
                <div className="h-px flex-1 bg-slate-200" />
              </div>

              {errorMsg && (
                <div className="mb-4 p-3.5 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800 leading-relaxed">
                  {errorMsg}
                </div>
              )}
              {infoMsg && (
                <div className="mb-4 p-3.5 rounded-xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-800 leading-relaxed">
                  {infoMsg}
                </div>
              )}

              <form onSubmit={handleEmailSubmit} className="space-y-4">
                {mode === 'register' && (
                  <>
                    <div>
                      <label htmlFor="auth-name" className="block text-xs font-medium text-slate-700 mb-1.5">
                        Full Name
                      </label>
                      <input
                        id="auth-name"
                        type="text"
                        required
                        maxLength={100}
                        value={fullName}
                        onChange={(e) => setFullName(e.target.value)}
                        placeholder="e.g. Adamu Ibrahim"
                        className="w-full min-h-[44px] px-3.5 py-2.5 rounded-xl border border-slate-200 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-violet-600 focus:border-transparent"
                      />
                    </div>
                    <div>
                      <label htmlFor="auth-phone" className="block text-xs font-medium text-slate-700 mb-1.5">
                        Phone Number
                      </label>
                      <input
                        id="auth-phone"
                        type="tel"
                        maxLength={20}
                        value={phone}
                        onChange={(e) => setPhone(e.target.value)}
                        placeholder="0803 123 4567"
                        className="w-full min-h-[44px] px-3.5 py-2.5 rounded-xl border border-slate-200 text-sm font-mono tabular-nums text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-violet-600 focus:border-transparent"
                      />
                    </div>
                  </>
                )}

                <div>
                  <label htmlFor="auth-email" className="block text-xs font-medium text-slate-700 mb-1.5">
                    Email Address
                  </label>
                  <input
                    id="auth-email"
                    type="email"
                    required
                    maxLength={150}
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="you@example.com"
                    className="w-full min-h-[44px] px-3.5 py-2.5 rounded-xl border border-slate-200 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-violet-600 focus:border-transparent"
                  />
                </div>

                <div>
                  <div className="flex items-center justify-between gap-2 mb-1.5">
                    <label htmlFor="auth-password" className="block text-xs font-medium text-slate-700">
                      Password
                    </label>
                    {mode === 'login' && (
                      <button
                        type="button"
                        disabled={loading}
                        onClick={handlePasswordReset}
                        className="text-xs font-medium text-violet-700 hover:text-violet-900 cursor-pointer"
                      >
                        Forgot password?
                      </button>
                    )}
                  </div>
                  <div className="relative">
                    <input
                      id="auth-password"
                      type={showPassword ? 'text' : 'password'}
                      required
                      minLength={6}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="Minimum 6 characters"
                      className="w-full min-h-[44px] px-3.5 py-2.5 pr-11 rounded-xl border border-slate-200 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-violet-600 focus:border-transparent"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((prev) => !prev)}
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                      className="absolute right-1 top-1/2 -translate-y-1/2 w-10 h-10 flex items-center justify-center text-slate-400 hover:text-slate-700 cursor-pointer"
                    >
                      {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={loading}
                  className="w-full min-h-[46px] inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl bg-violet-700 text-white text-sm font-semibold hover:bg-violet-800 disabled:opacity-60 transition-colors cursor-pointer"
                >
                  {loading
                    ? mode === 'login'
                      ? 'Signing in...'
                      : 'Creating account...'
                    : mode === 'login'
                      ? 'Sign In'
                      : 'Create Account'}
                  <ArrowRight className="w-4 h-4" />
                </button>
              </form>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
