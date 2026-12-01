import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Activity, Check, Database, Plus, RefreshCw, Search, Shield, ShieldCheck, Trash2, Users, X } from 'lucide-react';
import { formatNaira, MOBILE_NETWORKS } from '../data/vtuCatalog';
import { VtugateDiagnostics } from './VtugateDiagnostics';
import {
  adminApproveFunding,
  adminRejectFunding,
  adminUpdateUser,
  checkPendingGatewayStatuses,
  removeServicePlan,
  saveServicePlan,
  seedDefaultServiceCatalog,
  type ServerVerifiedItem,
} from '../services/vtuService';
import type {
  AdminAuditLog,
  ServiceCategory,
  ServicePlan,
  TransactionRecord,
  UserProfile,
} from '../types/vtu';

interface AdminDashboardProps {
  currentAdmin: UserProfile;
  allUsers: UserProfile[];
  allTransactions: TransactionRecord[];
  auditLogs: AdminAuditLog[];
  servicePlans: ServicePlan[];
  onSelectTransaction: (tx: TransactionRecord) => void;
}

export function AdminDashboard({
  currentAdmin,
  allUsers,
  allTransactions,
  auditLogs,
  servicePlans,
  onSelectTransaction,
}: AdminDashboardProps) {
  const [adminTab, setAdminTab] = useState<'overview' | 'users' | 'plans' | 'diagnostics'>('overview');
  const [userSearch, setUserSearch] = useState('');
  const [txSearch, setTxSearch] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState('');
  const [verifiedMap, setVerifiedMap] = useState<Record<string, ServerVerifiedItem>>({});

  // Wallet adjustment modal state
  const [editingUser, setEditingUser] = useState<UserProfile | null>(null);
  const [editBalanceInput, setEditBalanceInput] = useState('');
  const [editStatus, setEditStatus] = useState<'active' | 'suspended'>('active');
  const [editRole, setEditRole] = useState<'user' | 'admin'>('user');
  const [editReason, setEditReason] = useState('');

  // New Service Plan form state
  const [showNewPlanForm, setShowNewPlanForm] = useState(false);
  const [newCategory, setNewCategory] = useState<ServiceCategory>('data');
  const [newProvider, setNewProvider] = useState('MTN');
  const [newPlanType, setNewPlanType] = useState('SME');
  const [newName, setNewName] = useState('');
  const [newPrice, setNewPrice] = useState('');
  const [newValidity, setNewValidity] = useState('30 Days');

  const pendingTransactions = useMemo(
    () => allTransactions.filter((t) => t.status === 'pending'),
    [allTransactions]
  );

  const refreshServerVerifications = async (manual = false) => {
    try {
      const pendingGatewayRefs = pendingTransactions
        .filter((t) => t.provider === 'Paystack' && t.reference)
        .map((t) => t.reference);
      const items = await checkPendingGatewayStatuses(pendingGatewayRefs);
      const next: Record<string, ServerVerifiedItem> = {};
      for (const item of items) {
        next[item.reference] = item;
      }
      setVerifiedMap(next);
      if (manual) {
        setFeedback(`Refreshed Paystack verification statuses (${items.length} record${items.length === 1 ? '' : 's'}).`);
      }
    } catch (err) {
      if (manual) {
        setFeedback(err instanceof Error ? err.message : 'Unable to refresh Paystack statuses.');
      }
    }
  };

  useEffect(() => {
    void refreshServerVerifications();
  }, [allTransactions.length]);

  const stats = useMemo(() => {
    const totalSales = allTransactions
      .filter((t) => t.type !== 'wallet_funding' && t.status === 'success' && !t.isSandbox)
      .reduce((acc, t) => acc + t.amount, 0);
    const totalWalletFloat = allUsers.reduce((acc, u) => acc + (u.walletBalance || 0), 0);
    const pendingApprovals = allTransactions.filter((t) => t.status === 'pending').length;
    return {
      totalSales,
      totalWalletFloat,
      totalUsers: allUsers.length,
      pendingApprovals,
    };
  }, [allTransactions, allUsers]);

  const filteredTransactions = useMemo(() => {
    const q = txSearch.trim().toLowerCase();
    return allTransactions.filter((tx) => {
      if (!q) return true;
      return (
        tx.userEmail.toLowerCase().includes(q) ||
        tx.userName.toLowerCase().includes(q) ||
        tx.planName.toLowerCase().includes(q) ||
        tx.recipient.toLowerCase().includes(q) ||
        tx.reference.toLowerCase().includes(q)
      );
    });
  }, [allTransactions, txSearch]);

  const filteredUsers = useMemo(() => {
    const q = userSearch.trim().toLowerCase();
    return allUsers.filter((u) => {
      if (!q) return true;
      return (
        u.fullName.toLowerCase().includes(q) ||
        u.email.toLowerCase().includes(q) ||
        u.phone.toLowerCase().includes(q)
      );
    });
  }, [allUsers, userSearch]);

  const approvingRefsRef = useRef<Set<string>>(new Set());

  const handleApproveFunding = async (tx: TransactionRecord) => {
    const lockKey = tx.reference || tx.id;
    if (approvingRefsRef.current.has(lockKey) || busyId === tx.id || tx.status !== 'pending') {
      setFeedback(`Transaction ${tx.reference} is already being processed — duplicate click blocked.`);
      return;
    }

    approvingRefsRef.current.add(lockKey);
    setBusyId(tx.id);
    setFeedback('');
    try {
      const outcome = await adminApproveFunding(tx, currentAdmin.email);
      setFeedback(
        outcome === 'already_processed'
          ? `Transaction ${tx.reference} was already processed — duplicate wallet credit prevented.`
          : `Approved ${formatNaira(tx.amount)} funding for ${tx.userName}.`
      );
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Approval failed.');
    } finally {
      approvingRefsRef.current.delete(lockKey);
      setBusyId(null);
    }
  };

  const handleRejectFunding = async (tx: TransactionRecord) => {
    setBusyId(tx.id);
    setFeedback('');
    try {
      await adminRejectFunding(tx, { uid: currentAdmin.uid, email: currentAdmin.email });
      setFeedback(`Marked transaction ${tx.reference} as failed (audit logged).`);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Update failed.');
    } finally {
      setBusyId(null);
    }
  };

  const openEditUser = (u: UserProfile) => {
    setEditingUser(u);
    setEditBalanceInput(String(u.walletBalance));
    setEditStatus(u.status);
    setEditRole(u.role);
    setEditReason('');
  };

  const handleSaveUserChanges = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingUser) return;
    if (editReason.trim().length < 3) {
      setFeedback('Please provide an audit reason (at least 3 characters) before saving.');
      return;
    }
    setBusyId(editingUser.uid);
    setFeedback('');
    try {
      const result = await adminUpdateUser({
        targetUser: editingUser,
        walletBalance: Number(editBalanceInput) || 0,
        role: editRole,
        status: editStatus,
        reason: editReason.trim(),
        currentAdminEmail: currentAdmin.email,
      });
      setFeedback(
        `Updated ${editingUser.fullName}'s account (Audit ID: ${result.auditId}).`
      );
      setEditingUser(null);
      setEditReason('');
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Failed to update customer.');
    } finally {
      setBusyId(null);
    }
  };

  const handleSeedCatalog = async () => {
    setBusyId('seed');
    setFeedback('');
    try {
      const count = await seedDefaultServiceCatalog();
      setFeedback(`Synced ${count} Nigerian VTU service plans in Firestore.`);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Seeding failed.');
    } finally {
      setBusyId(null);
    }
  };

  const handleTogglePlanActive = async (plan: ServicePlan) => {
    setBusyId(plan.id);
    setFeedback('');
    try {
      await saveServicePlan({
        ...plan,
        active: !plan.active,
      });
      setFeedback(`${plan.name} is now ${!plan.active ? 'active' : 'paused'}.`);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Unable to update plan status.');
    } finally {
      setBusyId(null);
    }
  };

  const handleUpdatePlanPrice = async (plan: ServicePlan, priceStr: string) => {
    const num = Number(priceStr);
    if (!Number.isFinite(num) || num <= 0 || num === plan.price) return;
    setBusyId(plan.id);
    setFeedback('');
    try {
      await saveServicePlan({
        ...plan,
        price: num,
      });
      setFeedback(`Updated ${plan.name} price to ${formatNaira(num)}.`);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Unable to update plan price.');
    } finally {
      setBusyId(null);
    }
  };

  const handleCreatePlan = async (e: React.FormEvent) => {
    e.preventDefault();
    const priceNum = Number(newPrice);
    if (!newName.trim() || !Number.isFinite(priceNum) || priceNum <= 0) return;

    const id = `${newProvider.toLowerCase()}_${newPlanType.toLowerCase()}_${Date.now()}`
      .replace(/[^a-z0-9_]/g, '_');
    setBusyId('new-plan');
    setFeedback('');
    try {
      await saveServicePlan({
        id,
        category: newCategory,
        provider: newProvider,
        planType: newPlanType,
        name: newName.trim(),
        price: priceNum,
        validity: newValidity.trim() || '30 Days',
        active: true,
      });
      setShowNewPlanForm(false);
      setNewName('');
      setNewPrice('');
      setFeedback(`Added new plan: ${newName.trim()}`);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Unable to create plan.');
    } finally {
      setBusyId(null);
    }
  };

  const handleDeletePlan = async (plan: ServicePlan) => {
    setBusyId(plan.id);
    setFeedback('');
    try {
      await removeServicePlan(plan.id);
      setFeedback(`Removed plan ${plan.name}.`);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Unable to delete plan.');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-6">
      {/* KPI Overview Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white border border-purple-100 rounded-2xl p-5">
          <p className="text-xs font-medium text-slate-500">VTU Sales Volume</p>
          <p className="font-mono text-2xl font-bold text-slate-900 tabular-nums mt-1.5">
            {formatNaira(stats.totalSales)}
          </p>
        </div>
        <div className="bg-white border border-purple-100 rounded-2xl p-5">
          <p className="text-xs font-medium text-slate-500">Customer Wallet Float</p>
          <p className="font-mono text-2xl font-bold text-violet-800 tabular-nums mt-1.5">
            {formatNaira(stats.totalWalletFloat)}
          </p>
        </div>
        <div className="bg-white border border-purple-100 rounded-2xl p-5">
          <p className="text-xs font-medium text-slate-500">Registered Customers</p>
          <p className="font-mono text-2xl font-bold text-slate-900 tabular-nums mt-1.5">
            {stats.totalUsers}
          </p>
        </div>
        <div className="bg-white border border-purple-100 rounded-2xl p-5">
          <p className="text-xs font-medium text-slate-500">Pending Approvals</p>
          <p className="font-mono text-2xl font-bold text-amber-700 tabular-nums mt-1.5">
            {stats.pendingApprovals}
          </p>
        </div>
      </div>

      {/* Security Architecture Posture Notice */}
      <div className="bg-violet-50/70 border border-violet-200 rounded-2xl p-4 flex items-start gap-3 text-xs text-violet-950 leading-relaxed">
        <ShieldCheck className="w-5 h-5 text-violet-700 shrink-0 mt-0.5" />
        <div>
          <span className="font-semibold">Hardened Durable Ledger Architecture:</span> Duplicate-credit locks (processedCredits), Paystack webhook records (webhookEvents), and admin wallet adjustments (adminAuditLogs) are enforced atomically in Firestore transactions.
        </div>
      </div>

      {feedback && (
        <div className="p-3.5 rounded-xl bg-violet-50 border border-violet-200 text-xs sm:text-sm text-violet-900 flex items-center justify-between gap-3">
          <span>{feedback}</span>
          <button
            type="button"
            onClick={() => setFeedback('')}
            className="text-violet-700 hover:text-violet-950 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Admin Sub-Navigation */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1 p-1 bg-purple-50 rounded-xl">
          <button
            type="button"
            onClick={() => setAdminTab('overview')}
            className={`min-h-[40px] px-4 rounded-lg text-xs sm:text-sm font-semibold inline-flex items-center gap-2 cursor-pointer ${
              adminTab === 'overview' ? 'bg-white text-violet-900 shadow-sm' : 'text-slate-600'
            }`}
          >
            <Shield className="w-4 h-4" />
            Ledger &amp; Approvals
          </button>
          <button
            type="button"
            onClick={() => setAdminTab('users')}
            className={`min-h-[40px] px-4 rounded-lg text-xs sm:text-sm font-semibold inline-flex items-center gap-2 cursor-pointer ${
              adminTab === 'users' ? 'bg-white text-violet-900 shadow-sm' : 'text-slate-600'
            }`}
          >
            <Users className="w-4 h-4" />
            Customers ({allUsers.length})
          </button>
          <button
            type="button"
            onClick={() => setAdminTab('plans')}
            className={`min-h-[40px] px-4 rounded-lg text-xs sm:text-sm font-semibold inline-flex items-center gap-2 cursor-pointer ${
              adminTab === 'plans' ? 'bg-white text-violet-900 shadow-sm' : 'text-slate-600'
            }`}
          >
            <Database className="w-4 h-4" />
            Service Plans ({servicePlans.length})
          </button>
          <button
            type="button"
            onClick={() => setAdminTab('diagnostics')}
            className={`min-h-[40px] px-4 rounded-lg text-xs sm:text-sm font-semibold inline-flex items-center gap-2 cursor-pointer ${
              adminTab === 'diagnostics' ? 'bg-white text-violet-900 shadow-sm' : 'text-slate-600'
            }`}
          >
            <Activity className="w-4 h-4" />
            VTUGate Diagnostics
          </button>
        </div>
      </div>

      {/* TAB 1: TRANSACTIONS & APPROVALS */}
      {adminTab === 'overview' && (
        <div className="space-y-6">
          {pendingTransactions.length > 0 && (
            <div className="bg-white border border-amber-200 rounded-2xl p-5 sm:p-6">
              <div className="flex items-center justify-between gap-3 mb-4">
                <div>
                  <h3 className="font-display text-base font-bold text-slate-900">
                    Pending Wallet Deposits ({pendingTransactions.length})
                  </h3>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Verify Paystack payment status before crediting pending deposits.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void refreshServerVerifications(true)}
                  className="min-h-[36px] px-3 rounded-lg border border-purple-200 text-violet-900 text-xs font-semibold hover:bg-violet-50 inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  Refresh Webhooks
                </button>
              </div>

              <div className="divide-y divide-slate-100">
                {pendingTransactions.map((tx) => {
                  const serverStatus = verifiedMap[tx.reference];
                  const isGateway = tx.provider === 'Paystack';

                  return (
                    <div
                      key={tx.id}
                      className="py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                    >
                      <div>
                        <p className="text-sm font-semibold text-slate-900">
                          {tx.userName} ·{' '}
                          <span className="font-mono text-violet-800 tabular-nums">
                            {formatNaira(tx.amount)}
                          </span>
                        </p>
                        <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
                          {tx.userEmail} · {tx.provider} · {tx.reference}
                          {isGateway && (
                            <span
                              className={`ml-1.5 font-semibold ${
                                serverStatus?.webhookVerified ? 'text-emerald-700' : 'text-amber-700'
                              }`}
                            >
                              · {serverStatus?.webhookVerified ? 'Webhook Verified' : 'Awaiting Webhook'}
                            </span>
                          )}
                        </p>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          type="button"
                          disabled={busyId === tx.id}
                          onClick={() => handleApproveFunding(tx)}
                          className="min-h-[38px] px-3.5 py-1.5 rounded-lg bg-emerald-600 text-white text-xs font-semibold hover:bg-emerald-700 disabled:opacity-50 inline-flex items-center gap-1.5 cursor-pointer"
                        >
                          <Check className="w-3.5 h-3.5" />
                          Approve &amp; Credit
                        </button>
                        <button
                          type="button"
                          disabled={busyId === tx.id}
                          onClick={() => handleRejectFunding(tx)}
                          className="min-h-[38px] px-3.5 py-1.5 rounded-lg border border-rose-200 text-rose-700 text-xs font-semibold hover:bg-rose-50 disabled:opacity-50 cursor-pointer"
                        >
                          Decline
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          <div className="bg-white border border-purple-100 rounded-2xl p-5 sm:p-6">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
              <h3 className="font-display text-base font-bold text-slate-900">
                All Platform Transactions
              </h3>
              <div className="relative sm:w-72">
                <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                <input
                  type="search"
                  value={txSearch}
                  onChange={(e) => setTxSearch(e.target.value)}
                  placeholder="Search user, ref or plan..."
                  className="w-full min-h-[40px] pl-10 pr-4 py-2 rounded-xl border border-slate-200 text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-violet-600"
                />
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 text-[11px] font-semibold text-slate-500">
                    <th className="py-2.5 pr-4">Customer</th>
                    <th className="py-2.5 pr-4">Service</th>
                    <th className="py-2.5 pr-4">Recipient</th>
                    <th className="py-2.5 pr-4 text-right">Amount</th>
                    <th className="py-2.5 pl-4 text-right">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-xs sm:text-sm">
                  {filteredTransactions.slice(0, 40).map((tx) => (
                    <tr
                      key={tx.id}
                      onClick={() => onSelectTransaction(tx)}
                      className="hover:bg-purple-50/40 cursor-pointer"
                    >
                      <td className="py-3 pr-4">
                        <p className="font-medium text-slate-900">{tx.userName}</p>
                        <p className="text-[11px] text-slate-500">{tx.userEmail}</p>
                      </td>
                      <td className="py-3 pr-4">
                        <p className="text-slate-900">
                          {tx.planName}
                          {tx.isSandbox && (
                            <span className="ml-1.5 text-[10px] font-semibold uppercase text-violet-800 bg-violet-100 px-1.5 py-0.5 rounded">
                              Sandbox
                            </span>
                          )}
                        </p>
                        <p className="font-mono text-[11px] text-slate-400">{tx.reference}</p>
                      </td>
                      <td className="py-3 pr-4 font-mono text-xs text-slate-700 tabular-nums">
                        {tx.recipient}
                      </td>
                      <td className="py-3 pr-4 text-right font-mono font-semibold text-slate-900 tabular-nums">
                        {formatNaira(tx.amount)}
                      </td>
                      <td className="py-3 pl-4 text-right font-medium capitalize">
                        <span
                          className={
                            tx.status === 'success'
                              ? 'text-emerald-700'
                              : tx.status === 'pending'
                                ? 'text-amber-700'
                                : 'text-rose-700'
                          }
                        >
                          {tx.status}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {auditLogs.length > 0 && (
            <div className="bg-white border border-purple-100 rounded-2xl p-5 sm:p-6">
              <h3 className="font-display text-base font-bold text-slate-900 mb-3">
                Immutable Admin Audit Trail
              </h3>
              <div className="divide-y divide-slate-100 text-xs">
                {auditLogs.slice(0, 15).map((log) => (
                  <div key={log.id} className="py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                    <div>
                      <p className="font-semibold text-slate-900">
                        {log.action.replace('_', ' ')} · {log.targetUserEmail}
                      </p>
                      <p className="text-slate-500 mt-0.5">
                        By {log.adminEmail} · Reason: {log.reason}
                      </p>
                    </div>
                    <div className="font-mono text-right tabular-nums shrink-0">
                      <span className="text-slate-700">
                        {formatNaira(log.previousBalance)} → {formatNaira(log.newBalance)}
                      </span>
                      <span
                        className={`ml-2 font-bold ${
                          log.delta > 0
                            ? 'text-emerald-700'
                            : log.delta < 0
                              ? 'text-rose-700'
                              : 'text-slate-500'
                        }`}
                      >
                        ({log.delta >= 0 ? `+${formatNaira(log.delta)}` : formatNaira(log.delta)})
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* TAB 2: CUSTOMERS */}
      {adminTab === 'users' && (
        <div className="bg-white border border-purple-100 rounded-2xl p-5 sm:p-6">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
            <h3 className="font-display text-base font-bold text-slate-900">
              Customer Directory
            </h3>
            <div className="relative sm:w-72">
              <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
              <input
                type="search"
                value={userSearch}
                onChange={(e) => setUserSearch(e.target.value)}
                placeholder="Search name, email or phone..."
                className="w-full min-h-[40px] pl-10 pr-4 py-2 rounded-xl border border-slate-200 text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-violet-600"
              />
            </div>
          </div>

          <div className="divide-y divide-slate-100">
            {filteredUsers.map((u) => (
              <div
                key={u.uid}
                className="py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
              >
                <div>
                  <p className="text-sm font-semibold text-slate-900">
                    {u.fullName}
                    {u.role === 'admin' && (
                      <span className="text-xs font-medium text-violet-700 ml-2">· Admin</span>
                    )}
                    {u.status === 'suspended' && (
                      <span className="text-xs font-medium text-rose-600 ml-2">· Suspended</span>
                    )}
                  </p>
                  <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
                    {u.email} {u.phone ? `· ${u.phone}` : ''}
                  </p>
                </div>

                <div className="flex items-center justify-between sm:justify-end gap-4">
                  <div className="text-left sm:text-right">
                    <p className="font-mono text-sm font-bold text-slate-900 tabular-nums">
                      {formatNaira(u.walletBalance)}
                    </p>
                    <p className="text-[11px] text-slate-400 tabular-nums">
                      Spent {formatNaira(u.totalSpent || 0)}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => openEditUser(u)}
                    className="min-h-[38px] px-3.5 py-1.5 rounded-lg border border-purple-200 text-violet-900 text-xs font-semibold hover:bg-violet-50 cursor-pointer"
                  >
                    Manage
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* TAB 3: SERVICE PLANS */}
      {adminTab === 'plans' && (
        <div className="bg-white border border-purple-100 rounded-2xl p-5 sm:p-6 space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h3 className="font-display text-base font-bold text-slate-900">
                VTU Data &amp; Cable Catalog
              </h3>
              <p className="text-xs text-slate-500 mt-0.5">
                Adjust Naira prices, toggle availability, or add new bundles in Firestore.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={busyId === 'seed'}
                onClick={handleSeedCatalog}
                className="min-h-[40px] px-3.5 py-2 rounded-xl border border-purple-200 text-violet-900 text-xs font-semibold hover:bg-violet-50 cursor-pointer"
              >
                {busyId === 'seed' ? 'Syncing...' : 'Seed Default Catalog'}
              </button>
              <button
                type="button"
                onClick={() => setShowNewPlanForm((prev) => !prev)}
                className="min-h-[40px] px-3.5 py-2 rounded-xl bg-violet-700 text-white text-xs font-semibold hover:bg-violet-800 inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Plus className="w-4 h-4" />
                Add Plan
              </button>
            </div>
          </div>

          {showNewPlanForm && (
            <form
              onSubmit={handleCreatePlan}
              className="p-4 rounded-xl bg-purple-50/70 border border-purple-100 grid grid-cols-1 sm:grid-cols-3 gap-3"
            >
              <select
                value={newCategory}
                onChange={(e) => setNewCategory(e.target.value as ServiceCategory)}
                className="min-h-[42px] px-3 rounded-lg border border-slate-200 bg-white text-xs"
              >
                <option value="data">Data Bundle</option>
                <option value="cable">Cable Bouquet</option>
              </select>
              <select
                value={newProvider}
                onChange={(e) => setNewProvider(e.target.value)}
                className="min-h-[42px] px-3 rounded-lg border border-slate-200 bg-white text-xs"
              >
                {MOBILE_NETWORKS.map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.id}
                  </option>
                ))}
                <option value="DStv">DStv</option>
                <option value="GOtv">GOtv</option>
                <option value="Startimes">Startimes</option>
              </select>
              <input
                type="text"
                required
                value={newPlanType}
                onChange={(e) => setNewPlanType(e.target.value)}
                placeholder="Type (e.g. SME, Gifting)"
                className="min-h-[42px] px-3 rounded-lg border border-slate-200 bg-white text-xs"
              />
              <input
                type="text"
                required
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="Plan Name (e.g. MTN 1.5GB SME)"
                className="min-h-[42px] px-3 rounded-lg border border-slate-200 bg-white text-xs"
              />
              <input
                type="number"
                required
                min={1}
                value={newPrice}
                onChange={(e) => setNewPrice(e.target.value)}
                placeholder="Price in ₦"
                className="min-h-[42px] px-3 rounded-lg border border-slate-200 bg-white text-xs font-mono"
              />
              <div className="flex gap-2">
                <input
                  type="text"
                  required
                  value={newValidity}
                  onChange={(e) => setNewValidity(e.target.value)}
                  placeholder="30 Days"
                  className="flex-1 min-h-[42px] px-3 rounded-lg border border-slate-200 bg-white text-xs"
                />
                <button
                  type="submit"
                  disabled={busyId === 'new-plan'}
                  className="min-h-[42px] px-4 rounded-lg bg-violet-700 text-white text-xs font-semibold hover:bg-violet-800 cursor-pointer"
                >
                  Save
                </button>
              </div>
            </form>
          )}

          <div className="divide-y divide-slate-100">
            {servicePlans.map((plan) => (
              <div
                key={plan.id}
                className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
              >
                <div>
                  <p className="text-sm font-semibold text-slate-900">{plan.name}</p>
                  <p className="text-xs text-slate-500">
                    {plan.provider} · {plan.planType} · {plan.validity}
                  </p>
                </div>

                <div className="flex items-center gap-2.5">
                  <input
                    key={`${plan.id}-${plan.price}`}
                    type="number"
                    defaultValue={plan.price}
                    onBlur={(e) => void handleUpdatePlanPrice(plan, e.target.value)}
                    aria-label={`Price for ${plan.name}`}
                    className="w-24 min-h-[38px] px-2.5 py-1 rounded-lg border border-slate-200 font-mono text-xs font-semibold text-right tabular-nums"
                  />
                  <button
                    type="button"
                    disabled={busyId === plan.id}
                    onClick={() => handleTogglePlanActive(plan)}
                    className={`min-h-[38px] px-3 py-1 rounded-lg text-xs font-semibold cursor-pointer ${
                      plan.active
                        ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                        : 'bg-slate-100 text-slate-600 border border-slate-200'
                    }`}
                  >
                    {plan.active ? 'Active' : 'Paused'}
                  </button>
                  <button
                    type="button"
                    disabled={busyId === plan.id}
                    onClick={() => handleDeletePlan(plan)}
                    aria-label={`Delete ${plan.name}`}
                    className="min-w-[38px] min-h-[38px] rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 flex items-center justify-center cursor-pointer"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* TAB 4: VTUGATE DIAGNOSTICS */}
      {adminTab === 'diagnostics' && <VtugateDiagnostics />}

      {/* Manage User Modal */}
      {editingUser && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 backdrop-blur-sm p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-md bg-white rounded-2xl border border-purple-100 p-6 shadow-xl">
            <div className="flex items-center justify-between mb-4">
              <h3 className="font-display text-lg font-bold text-slate-900">
                Manage {editingUser.fullName}
              </h3>
              <button
                type="button"
                onClick={() => setEditingUser(null)}
                className="w-9 h-9 rounded-lg text-slate-500 hover:bg-slate-100 flex items-center justify-center cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSaveUserChanges} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1.5">
                  Wallet Balance (₦)
                </label>
                <input
                  type="number"
                  min={0}
                  step="any"
                  value={editBalanceInput}
                  onChange={(e) => setEditBalanceInput(e.target.value)}
                  className="w-full min-h-[44px] px-3.5 py-2 rounded-xl border border-slate-200 font-mono text-sm font-semibold tabular-nums"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1.5">
                    Account Status
                  </label>
                  <select
                    value={editStatus}
                    onChange={(e) => setEditStatus(e.target.value as 'active' | 'suspended')}
                    className="w-full min-h-[44px] px-3 py-2 rounded-xl border border-slate-200 text-sm bg-white"
                  >
                    <option value="active">Active</option>
                    <option value="suspended">Suspended</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1.5">
                    Role
                  </label>
                  <select
                    value={editRole}
                    disabled={editingUser.uid === currentAdmin.uid}
                    onChange={(e) => setEditRole(e.target.value as 'user' | 'admin')}
                    className="w-full min-h-[44px] px-3 py-2 rounded-xl border border-slate-200 text-sm bg-white disabled:opacity-60"
                  >
                    <option value="user">Customer</option>
                    <option value="admin">Admin</option>
                  </select>
                </div>
              </div>

              <div>
                <label htmlFor="admin-audit-reason" className="block text-xs font-medium text-slate-700 mb-1.5">
                  Audit Reason (Required)
                </label>
                <input
                  id="admin-audit-reason"
                  type="text"
                  required
                  minLength={3}
                  maxLength={200}
                  value={editReason}
                  onChange={(e) => setEditReason(e.target.value)}
                  placeholder="e.g. Manual reconciliation or bonus adjustment"
                  className="w-full min-h-[44px] px-3.5 py-2 rounded-xl border border-slate-200 text-xs sm:text-sm"
                />
              </div>

              <div className="flex gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => setEditingUser(null)}
                  className="flex-1 min-h-[44px] rounded-xl border border-slate-200 text-sm font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={busyId === editingUser.uid || editReason.trim().length < 3}
                  className="flex-1 min-h-[44px] rounded-xl bg-violet-700 text-white text-sm font-semibold hover:bg-violet-800 disabled:opacity-60 cursor-pointer"
                >
                  Save Changes
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
