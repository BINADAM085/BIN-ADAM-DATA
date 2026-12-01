import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged, onIdTokenChanged, signOut, type User as FirebaseUser } from 'firebase/auth';
import { collection, doc, onSnapshot, orderBy, query, where } from 'firebase/firestore';
import {
  History,
  Home,
  LayoutGrid,
  LogOut,
  Plus,
  Shield,
  Smartphone,
  Tv,
  User as UserIcon,
  Wifi,
  Zap,
} from 'lucide-react';
import { AdminDashboard } from './components/AdminDashboard';
import { AuthScreen } from './components/AuthScreen';
import { ErrorBoundary } from './components/ErrorBoundary';
import { FundWalletModal } from './components/FundWalletModal';
import { ProfileView } from './components/ProfileView';
import { ReceiptModal } from './components/ReceiptModal';
import { ServicesWorkspace, type VtuTab } from './components/ServicesWorkspace';
import { TransactionHistory } from './components/TransactionHistory';
import { WalletCard } from './components/WalletCard';
import { DEFAULT_SERVICE_PLANS, formatNaira } from './data/vtuCatalog';
import { formatFirebaseSessionError, withOperationTimeout } from './lib/authVerification';
import {
  auth,
  configuredFirebaseProjectId,
  db,
  getSessionPersistenceMode,
  handleFirestoreError,
  OperationType,
  sessionPersistenceReady,
} from './lib/firebase';
import { ensureUserProfile, verifyGatewayPayment } from './services/vtuService';
import {
  BOOTSTRAPPED_ADMIN_EMAIL,
  type AdminAuditLog,
  type ServicePlan,
  type TransactionRecord,
  type UserProfile,
} from './types/vtu';

type NavSection = 'home' | 'services' | 'history' | 'profile' | 'admin';

function MainApp() {
  const [authReady, setAuthReady] = useState(false);
  const [firebaseUser, setFirebaseUser] = useState<FirebaseUser | null>(null);
  const [authRefreshTick, setAuthRefreshTick] = useState(0);
  const [profileInitError, setProfileInitError] = useState<string | null>(null);
  const [userProfile, setUserProfile] = useState<UserProfile | null>(null);
  const [userTransactions, setUserTransactions] = useState<TransactionRecord[]>([]);
  const [txLoading, setTxLoading] = useState(true);

  const [firestorePlans, setFirestorePlans] = useState<ServicePlan[]>([]);
  const [adminUsers, setAdminUsers] = useState<UserProfile[]>([]);
  const [adminTransactions, setAdminTransactions] = useState<TransactionRecord[]>([]);
  const [adminAuditLogs, setAdminAuditLogs] = useState<AdminAuditLog[]>([]);

  const [section, setSection] = useState<NavSection>('home');
  const [serviceTab, setServiceTab] = useState<VtuTab>('data');
  const [fundModalOpen, setFundModalOpen] = useState(false);
  const [selectedTx, setSelectedTx] = useState<TransactionRecord | null>(null);
  const [paymentBanner, setPaymentBanner] = useState<{ ok: boolean; text: string } | null>(null);
  const handledCallbackRefs = useRef<Set<string>>(new Set());

  const liveSelectedTx = useMemo(() => {
    if (!selectedTx) return null;
    return (
      userTransactions.find((t) => t.id === selectedTx.id || t.reference === selectedTx.reference) ||
      adminTransactions.find((t) => t.id === selectedTx.id || t.reference === selectedTx.reference) ||
      selectedTx
    );
  }, [selectedTx, userTransactions, adminTransactions]);

  const isAdmin = useMemo(() => {
    if (!firebaseUser || !firebaseUser.emailVerified) return false;
    if (firebaseUser.email?.toLowerCase() === BOOTSTRAPPED_ADMIN_EMAIL.toLowerCase()) return true;
    return userProfile?.role === 'admin';
  }, [firebaseUser, userProfile]);

  const effectiveServicePlans = useMemo<ServicePlan[]>(() => {
    if (firestorePlans.length > 0) return firestorePlans;
    return DEFAULT_SERVICE_PLANS.map((p) => ({ ...p, updatedAt: null }));
  }, [firestorePlans]);

  const syncVerifiedUser = useCallback(async (fbUser: FirebaseUser) => {
    if (fbUser.emailVerified) {
      setProfileInitError(null);
      try {
        await withOperationTimeout(
          () => ensureUserProfile(fbUser),
          12000,
          'loading your Naira wallet profile'
        );
      } catch (err) {
        const msg = formatFirebaseSessionError(err, {
          step: 'loading your Naira wallet profile',
          projectId: configuredFirebaseProjectId,
          persistenceMode: getSessionPersistenceMode(),
        });
        setProfileInitError(msg);
        throw new Error(msg);
      }
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    let unsubAuth: (() => void) | undefined;
    let unsubToken: (() => void) | undefined;

    const syncSessionUser = async (fbUser: FirebaseUser | null) => {
      if (cancelled) return;
      setFirebaseUser(fbUser);
      setProfileInitError(null);
      if (fbUser && fbUser.emailVerified) {
        try {
          await withOperationTimeout(
            () => ensureUserProfile(fbUser),
            12000,
            'loading your Naira wallet profile'
          );
        } catch (err) {
          console.error(err);
          if (!cancelled) {
            setProfileInitError(
              formatFirebaseSessionError(err, {
                step: 'loading your Naira wallet profile',
                projectId: configuredFirebaseProjectId,
                persistenceMode: getSessionPersistenceMode(),
              })
            );
          }
        }
      } else {
        setUserProfile(null);
        setUserTransactions([]);
        setAdminUsers([]);
        setAdminTransactions([]);
        setAdminAuditLogs([]);
      }
      if (!cancelled) {
        setAuthReady(true);
      }
    };

    const bootAuth = async () => {
      await sessionPersistenceReady.catch(() => undefined);
      if (cancelled) return;
      unsubAuth = onAuthStateChanged(auth, (fbUser) => {
        void syncSessionUser(fbUser);
      });
      unsubToken = onIdTokenChanged(auth, (fbUser) => {
        setFirebaseUser(fbUser);
        setAuthRefreshTick((n) => n + 1);
      });
    };

    void bootAuth();

    return () => {
      cancelled = true;
      unsubAuth?.();
      unsubToken?.();
    };
  }, []);

  // Real-time User Profile listener
  useEffect(() => {
    if (!firebaseUser || !firebaseUser.emailVerified) return;
    const path = `users/${firebaseUser.uid}`;
    const unsub = onSnapshot(
      doc(db, 'users', firebaseUser.uid),
      (snap) => {
        if (snap.exists()) {
          setUserProfile(snap.data() as UserProfile);
        }
      },
      (error) => {
        handleFirestoreError(error, OperationType.GET, path);
      }
    );
    return () => unsub();
  }, [firebaseUser, authRefreshTick]);

  // Real-time User Transactions listener
  useEffect(() => {
    if (!firebaseUser || !firebaseUser.emailVerified) {
      setTxLoading(false);
      return;
    }
    setTxLoading(true);
    const path = 'transactions';
    const q = query(
      collection(db, 'transactions'),
      where('userId', '==', firebaseUser.uid)
    );
    const unsub = onSnapshot(
      q,
      (snap) => {
        const list = snap.docs.map((d) => d.data() as TransactionRecord);
        list.sort((a, b) => {
          const aMs = a.createdAt?.toMillis?.() ?? Number.MAX_SAFE_INTEGER;
          const bMs = b.createdAt?.toMillis?.() ?? Number.MAX_SAFE_INTEGER;
          return bMs - aMs;
        });
        setUserTransactions(list);
        setTxLoading(false);
      },
      (error) => {
        setTxLoading(false);
        handleFirestoreError(error, OperationType.LIST, path);
      }
    );
    return () => unsub();
  }, [firebaseUser, authRefreshTick]);

  // Real-time Service Plans Catalog listener
  useEffect(() => {
    if (!firebaseUser || !firebaseUser.emailVerified) return;
    const unsub = onSnapshot(
      collection(db, 'services'),
      (snap) => {
        const plans = snap.docs.map((d) => d.data() as ServicePlan);
        plans.sort((a, b) => a.price - b.price);
        setFirestorePlans(plans);
      },
      (error) => {
        handleFirestoreError(error, OperationType.LIST, 'services');
      }
    );
    return () => unsub();
  }, [firebaseUser, authRefreshTick]);

  // Real-time Admin listeners (Users & All Transactions)
  useEffect(() => {
    if (!isAdmin || !firebaseUser?.emailVerified) return;

    const unsubUsers = onSnapshot(
      query(collection(db, 'users'), orderBy('createdAt', 'desc')),
      (snap) => {
        setAdminUsers(snap.docs.map((d) => d.data() as UserProfile));
      },
      (error) => {
        handleFirestoreError(error, OperationType.LIST, 'users');
      }
    );

    const unsubTx = onSnapshot(
      query(collection(db, 'transactions'), orderBy('createdAt', 'desc')),
      (snap) => {
        setAdminTransactions(snap.docs.map((d) => d.data() as TransactionRecord));
      },
      (error) => {
        handleFirestoreError(error, OperationType.LIST, 'transactions');
      }
    );

    const unsubAudit = onSnapshot(
      query(collection(db, 'adminAuditLogs'), orderBy('createdAt', 'desc')),
      (snap) => {
        setAdminAuditLogs(snap.docs.map((d) => d.data() as AdminAuditLog));
      },
      (error) => {
        handleFirestoreError(error, OperationType.LIST, 'adminAuditLogs');
      }
    );

    return () => {
      unsubUsers();
      unsubTx();
      unsubAudit();
    };
  }, [isAdmin, firebaseUser, authRefreshTick]);

  // Auto-verify Paystack redirect callbacks (?reference=, ?trxref=)
  useEffect(() => {
    if (!firebaseUser || !firebaseUser.emailVerified) return;
    const params = new URLSearchParams(window.location.search);
    const ref = (params.get('reference') || params.get('trxref') || '').trim();
    if (!ref || !/^[a-zA-Z0-9_-]{4,64}$/.test(ref)) return;
    if (handledCallbackRefs.current.has(ref)) return;
    handledCallbackRefs.current.add(ref);

    params.delete('reference');
    params.delete('trxref');
    const nextSearch = params.toString();
    const cleanUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${window.location.hash}`;
    window.history.replaceState({}, '', cleanUrl);

    setPaymentBanner({
      ok: true,
      text: `Verifying Paystack payment ${ref}...`,
    });

    verifyGatewayPayment(ref, { forceRefreshFirst: true })
      .then((res) => {
        const isDone = Boolean(res.credited || res.alreadyCredited);
        setPaymentBanner({
          ok: Boolean(isDone || res.gatewayVerified),
          text:
            res.message ||
            (isDone
              ? `Payment ${ref} verified and credited to your wallet.`
              : `Payment status for ${ref}: ${res.gatewayStatus}`),
        });
      })
      .catch((err) => {
        setPaymentBanner({
          ok: false,
          text: err instanceof Error ? err.message : `Unable to verify payment ${ref}.`,
        });
      });
  }, [firebaseUser]);

  const handleSignOut = async () => {
    await signOut(auth);
    setSection('home');
  };

  const openServiceShortcut = (tab: VtuTab) => {
    setServiceTab(tab);
    setSection('services');
  };

  if (!authReady) {
    return (
      <div className="min-h-screen bg-[#FAF9FC] flex items-center justify-center">
        <div className="text-center space-y-3">
          <div className="w-12 h-12 rounded-2xl bg-violet-800 text-white font-display font-extrabold text-lg flex items-center justify-center mx-auto animate-pulse">
            BA
          </div>
          <p className="text-sm font-medium text-slate-600">Loading BIN ADAM DATA...</p>
        </div>
      </div>
    );
  }

  if (!firebaseUser || !firebaseUser.emailVerified) {
    return (
      <AuthScreen
        unverifiedUser={firebaseUser && !firebaseUser.emailVerified ? firebaseUser : null}
        onVerifiedRefresh={async () => {
          if (auth.currentUser) {
            await auth.currentUser.getIdToken(true);
            await syncVerifiedUser(auth.currentUser);
            setFirebaseUser(auth.currentUser);
            setAuthRefreshTick((n) => n + 1);
          }
        }}
      />
    );
  }

  if (!userProfile) {
    return (
      <div className="min-h-screen bg-[#FAF9FC] flex items-center justify-center p-6">
        <div className="w-full max-w-md bg-white border border-purple-100 rounded-2xl p-6 text-center space-y-4 shadow-sm">
          <div className="w-12 h-12 rounded-2xl bg-violet-800 text-white font-display font-extrabold text-lg flex items-center justify-center mx-auto">
            BA
          </div>
          {profileInitError ? (
            <>
              <div className="space-y-1.5">
                <p className="font-display text-base font-bold text-slate-900">
                  Firebase Session Connection Issue
                </p>
                <p className="text-xs text-rose-700 bg-rose-50 border border-rose-200 rounded-xl p-3 text-left leading-relaxed">
                  {profileInitError}
                </p>
              </div>
              <div className="flex flex-col sm:flex-row gap-2.5">
                <button
                  type="button"
                  onClick={() => {
                    if (auth.currentUser) {
                      void syncVerifiedUser(auth.currentUser).catch(() => undefined);
                    }
                  }}
                  className="flex-1 min-h-[42px] px-4 py-2 rounded-xl bg-violet-700 text-white text-xs font-semibold hover:bg-violet-800 cursor-pointer"
                >
                  Retry Connection
                </button>
                <button
                  type="button"
                  onClick={() => void handleSignOut()}
                  className="min-h-[42px] px-4 py-2 rounded-xl border border-slate-200 text-slate-700 text-xs font-semibold hover:bg-slate-50 cursor-pointer"
                >
                  Sign Out
                </button>
              </div>
            </>
          ) : (
            <p className="text-sm font-medium text-slate-600">Preparing your Naira wallet...</p>
          )}
        </div>
      </div>
    );
  }

  const navItems: {
    id: NavSection;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
  }[] = [
    { id: 'home', label: 'Home', icon: Home },
    { id: 'services', label: 'Services', icon: LayoutGrid },
    { id: 'history', label: 'History', icon: History },
    { id: 'profile', label: 'Account', icon: UserIcon },
    ...(isAdmin ? [{ id: 'admin' as const, label: 'Admin', icon: Shield }] : []),
  ];

  const pageTitleMap: Record<NavSection, string> = {
    home: 'Wallet Overview',
    services: 'VTU & Utility Services',
    history: 'Transaction Ledger',
    profile: 'Account Settings',
    admin: 'Admin Console',
  };

  return (
    <div className="min-h-screen bg-[#FAF9FC] flex flex-col md:flex-row">
      {/* Desktop Sidebar */}
      <aside className="hidden md:flex md:w-64 md:flex-col md:fixed md:inset-y-0 bg-white border-r border-purple-100 z-30">
        <div className="px-6 h-16 flex items-center gap-3 border-b border-purple-100">
          <div className="w-9 h-9 rounded-xl bg-violet-800 text-white font-display font-extrabold text-sm flex items-center justify-center shrink-0">
            BA
          </div>
          <span className="font-display font-bold text-base tracking-tight text-slate-900 whitespace-nowrap">
            BIN ADAM DATA
          </span>
        </div>

        <nav className="flex-1 p-4 space-y-1">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = section === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setSection(item.id)}
                className={`w-full min-h-[44px] px-3.5 py-2.5 rounded-xl text-sm font-semibold flex items-center gap-3 transition-colors cursor-pointer ${
                  active
                    ? 'bg-violet-50 text-violet-900'
                    : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900'
                }`}
              >
                <Icon className={`w-4 h-4 shrink-0 ${active ? 'text-violet-700' : 'text-slate-400'}`} />
                <span className="whitespace-nowrap">{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="p-4 border-t border-purple-100 space-y-3">
          <div className="px-3 py-2.5 rounded-xl bg-purple-50/70">
            <p className="text-xs font-semibold text-slate-900 truncate">{userProfile.fullName}</p>
            <p className="font-mono text-xs text-violet-800 font-bold tabular-nums mt-0.5">
              {formatNaira(userProfile.walletBalance)}
            </p>
          </div>
          <button
            type="button"
            onClick={handleSignOut}
            className="w-full min-h-[40px] px-3 py-2 rounded-xl text-xs font-semibold text-slate-600 hover:text-rose-700 hover:bg-rose-50 flex items-center gap-2 transition-colors cursor-pointer"
          >
            <LogOut className="w-4 h-4" />
            Sign Out
          </button>
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex-1 md:pl-64 flex flex-col min-w-0 pb-20 md:pb-10">
        {/* Compact Sticky Top App Bar */}
        <header className="sticky top-0 z-20 h-14 sm:h-16 bg-white/90 backdrop-blur-md border-b border-purple-100 px-4 sm:px-8 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <div className="md:hidden w-8 h-8 rounded-lg bg-violet-800 text-white font-display font-extrabold text-xs flex items-center justify-center shrink-0">
              BA
            </div>
            <h1 className="font-display text-base sm:text-lg font-bold text-slate-900 truncate">
              {pageTitleMap[section]}
            </h1>
          </div>

          <button
            type="button"
            onClick={() => setFundModalOpen(true)}
            className="min-h-[38px] px-3.5 py-1.5 rounded-xl bg-violet-700 text-white text-xs font-semibold hover:bg-violet-800 inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            Fund Wallet
          </button>
        </header>

        <main className="flex-1 w-full max-w-6xl mx-auto px-4 sm:px-8 py-6 space-y-6">
          {paymentBanner && (
            <div
              className={`rounded-2xl border p-4 flex items-center justify-between gap-3 text-xs sm:text-sm ${
                paymentBanner.ok
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                  : 'bg-amber-50 border-amber-200 text-amber-900'
              }`}
            >
              <span>{paymentBanner.text}</span>
              <button
                type="button"
                onClick={() => setPaymentBanner(null)}
                className="font-semibold underline shrink-0 cursor-pointer"
              >
                Dismiss
              </button>
            </div>
          )}

          {section === 'home' && (
            <>
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
                <div className="lg:col-span-7">
                  <WalletCard
                    user={userProfile}
                    onFundClick={() => setFundModalOpen(true)}
                    onHistoryClick={() => setSection('history')}
                  />
                </div>

                {/* Quick VTU Actions Grid */}
                <div className="lg:col-span-5 bg-white border border-purple-100 rounded-3xl p-5 sm:p-6 flex flex-col justify-between shadow-sm">
                  <div>
                    <h2 className="font-display text-base font-bold text-slate-900">
                      Quick VTU Services
                    </h2>
                    <p className="text-xs text-slate-500 mt-0.5">
                      Tap any service for instant delivery
                    </p>
                  </div>

                  <div className="grid grid-cols-2 gap-3 mt-4">
                    <button
                      type="button"
                      onClick={() => openServiceShortcut('data')}
                      className="min-h-[76px] p-3.5 rounded-2xl border border-purple-100 bg-purple-50/50 hover:bg-violet-50 hover:border-violet-300 text-left transition-colors cursor-pointer"
                    >
                      <Wifi className="w-5 h-5 text-violet-700 mb-2" />
                      <p className="font-display text-sm font-bold text-slate-900">Buy Data</p>
                      <p className="text-[11px] text-slate-500">MTN · Airtel · Glo · 9mobile</p>
                    </button>

                    <button
                      type="button"
                      onClick={() => openServiceShortcut('airtime')}
                      className="min-h-[76px] p-3.5 rounded-2xl border border-purple-100 bg-purple-50/50 hover:bg-violet-50 hover:border-violet-300 text-left transition-colors cursor-pointer"
                    >
                      <Smartphone className="w-5 h-5 text-violet-700 mb-2" />
                      <p className="font-display text-sm font-bold text-slate-900">Buy Airtime</p>
                      <p className="text-[11px] text-slate-500">2% instant discount</p>
                    </button>

                    <button
                      type="button"
                      onClick={() => openServiceShortcut('electricity')}
                      className="min-h-[76px] p-3.5 rounded-2xl border border-purple-100 bg-purple-50/50 hover:bg-violet-50 hover:border-violet-300 text-left transition-colors cursor-pointer"
                    >
                      <Zap className="w-5 h-5 text-violet-700 mb-2" />
                      <p className="font-display text-sm font-bold text-slate-900">Electricity</p>
                      <p className="text-[11px] text-slate-500">IKEDC · EKEDC · AEDC</p>
                    </button>

                    <button
                      type="button"
                      onClick={() => openServiceShortcut('cable')}
                      className="min-h-[76px] p-3.5 rounded-2xl border border-purple-100 bg-purple-50/50 hover:bg-violet-50 hover:border-violet-300 text-left transition-colors cursor-pointer"
                    >
                      <Tv className="w-5 h-5 text-violet-700 mb-2" />
                      <p className="font-display text-sm font-bold text-slate-900">Cable TV</p>
                      <p className="text-[11px] text-slate-500">DStv · GOtv · Startimes</p>
                    </button>
                  </div>
                </div>
              </div>

              <ServicesWorkspace
                user={userProfile}
                servicePlans={effectiveServicePlans}
                activeTab={serviceTab}
                onTabChange={setServiceTab}
                onPurchaseSuccess={(tx) => setSelectedTx(tx)}
                onNeedFunding={() => setFundModalOpen(true)}
              />

              <TransactionHistory
                transactions={userTransactions}
                loading={txLoading}
                compact
                onSelectTransaction={(tx) => setSelectedTx(tx)}
                onViewAllClick={() => setSection('history')}
              />
            </>
          )}

          {section === 'services' && (
            <ServicesWorkspace
              user={userProfile}
              servicePlans={effectiveServicePlans}
              activeTab={serviceTab}
              onTabChange={setServiceTab}
              onPurchaseSuccess={(tx) => setSelectedTx(tx)}
              onNeedFunding={() => setFundModalOpen(true)}
            />
          )}

          {section === 'history' && (
            <TransactionHistory
              transactions={userTransactions}
              loading={txLoading}
              onSelectTransaction={(tx) => setSelectedTx(tx)}
            />
          )}

          {section === 'profile' && (
            <ProfileView
              user={userProfile}
              firebaseUser={firebaseUser}
              isAdmin={isAdmin}
              onVerificationRefresh={async () => {
                if (auth.currentUser) {
                  await auth.currentUser.getIdToken(true);
                  await syncVerifiedUser(auth.currentUser);
                  setFirebaseUser(auth.currentUser);
                  setAuthRefreshTick((n) => n + 1);
                }
              }}
              onSignOut={handleSignOut}
            />
          )}

          {section === 'admin' && isAdmin && (
            <AdminDashboard
              currentAdmin={userProfile}
              allUsers={adminUsers}
              allTransactions={adminTransactions}
              auditLogs={adminAuditLogs}
              servicePlans={effectiveServicePlans}
              onSelectTransaction={(tx) => setSelectedTx(tx)}
            />
          )}
        </main>
      </div>

      {/* Mobile Fixed Bottom Tab Bar */}
      <nav
        aria-label="Mobile Navigation"
        className="md:hidden fixed bottom-0 left-0 right-0 z-30 bg-white/95 backdrop-blur-md border-t border-purple-100 pb-safe"
      >
        <div
          className={`grid h-16 items-center ${
            navItems.length === 5 ? 'grid-cols-5' : 'grid-cols-4'
          }`}
        >
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = section === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setSection(item.id)}
                className={`h-full flex flex-col items-center justify-center gap-1 transition-colors cursor-pointer ${
                  active ? 'text-violet-800' : 'text-slate-500 hover:text-slate-900'
                }`}
              >
                <Icon className="w-5 h-5" />
                <span className="text-[10px] font-semibold tracking-tight whitespace-nowrap">
                  {item.label}
                </span>
              </button>
            );
          })}
        </div>
      </nav>

      {/* Modals */}
      <FundWalletModal
        open={fundModalOpen}
        user={userProfile}
        onClose={() => setFundModalOpen(false)}
        onSuccess={(tx) => setSelectedTx(tx)}
      />

      <ReceiptModal transaction={liveSelectedTx} onClose={() => setSelectedTx(null)} />
    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <MainApp />
    </ErrorBoundary>
  );
}
