import React, { useEffect, useState } from 'react';
import { Activity, CheckCircle2, RefreshCw, ShieldAlert, Terminal, Trash2 } from 'lucide-react';
import {
  fetchVtuCredentialsCheck,
  runVtugateDiagnostics,
  type VtuCredentialsCheckResponse,
  type VtugateDiagnosticsResult,
} from '../services/vtuService';

interface DiagnosticLogEntry {
  id: string;
  timestamp: string;
  ok: boolean;
  summary: string;
  rawPayload: unknown;
}

export function VtugateDiagnostics() {
  const [credentials, setCredentials] = useState<VtuCredentialsCheckResponse | null>(null);
  const [credError, setCredError] = useState('');
  const [running, setRunning] = useState(false);
  const [latestReport, setLatestReport] = useState<VtugateDiagnosticsResult | null>(null);
  const [logs, setLogs] = useState<DiagnosticLogEntry[]>([]);

  const loadCredentialAvailability = async () => {
    setCredError('');
    try {
      const data = await fetchVtuCredentialsCheck();
      setCredentials(data);
    } catch (err) {
      setCredError(err instanceof Error ? err.message : 'Unable to check server credentials.');
    }
  };

  useEffect(() => {
    void loadCredentialAvailability();
  }, []);

  const handleRunConnectivityTest = async () => {
    setRunning(true);
    setCredError('');
    try {
      const [credCheck, report] = await Promise.all([
        fetchVtuCredentialsCheck().catch(() => null),
        runVtugateDiagnostics(),
      ]);
      if (credCheck) {
        setCredentials(credCheck);
      }
      setLatestReport(report);

      const summary = report.overallOk
        ? `OK (${report.latencyMs}ms) · ${report.totalPlansLoaded} plans across ${report.serviceIdsDiscovered.length} service ID(s)`
        : `FAILED (${report.latencyMs}ms) · ${report.error || 'Connectivity or service ID check failed'}`;

      setLogs((prev) => [
        {
          id: `diag_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          timestamp: report.testedAt || new Date().toISOString(),
          ok: report.overallOk,
          summary,
          rawPayload: report,
        },
        ...prev.slice(0, 19),
      ]);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Connectivity test request failed.';
      setCredError(message);
      setLogs((prev) => [
        {
          id: `diag_err_${Date.now()}`,
          timestamp: new Date().toISOString(),
          ok: false,
          summary: `ERROR · ${message}`,
          rawPayload: { error: message },
        },
        ...prev.slice(0, 19),
      ]);
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="space-y-5">
      <div className="bg-white border border-purple-100 rounded-2xl p-5 sm:p-6 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h3 className="font-display text-base sm:text-lg font-bold text-slate-900 flex items-center gap-2">
              <Activity className="w-4 h-4 text-violet-700" />
              VTUGate Diagnostics
            </h3>
            <p className="text-xs sm:text-sm text-slate-500 mt-0.5">
              Server-side sandbox ping against VTUGATE account details, data service IDs, and MTN/Airtel/Glo/9mobile catalogs. Live purchases remain disabled.
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void handleRunConnectivityTest()}
              disabled={running}
              className="min-h-[42px] px-4 py-2 rounded-xl bg-violet-700 text-white text-xs sm:text-sm font-semibold hover:bg-violet-800 disabled:opacity-60 inline-flex items-center gap-2 cursor-pointer"
            >
              <RefreshCw className={`w-4 h-4 ${running ? 'animate-spin' : ''}`} />
              {running ? 'Running Test...' : 'Run Connectivity Test'}
            </button>
          </div>
        </div>

        {/* Safe Environment Key Presence Matrix (Booleans Only — Zero Secret Exposure) */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="p-3.5 rounded-xl border border-slate-200 bg-slate-50/70">
            <p className="text-[11px] font-medium text-slate-500">VTU_PROVIDER_API_KEY</p>
            <p
              className={`mt-1 text-xs font-bold inline-flex items-center gap-1.5 ${
                credentials?.VTU_PROVIDER_API_KEY ? 'text-emerald-700' : 'text-amber-700'
              }`}
            >
              {credentials?.VTU_PROVIDER_API_KEY ? (
                <>
                  <CheckCircle2 className="w-3.5 h-3.5" /> Loaded
                </>
              ) : (
                <>
                  <ShieldAlert className="w-3.5 h-3.5" /> Not Set
                </>
              )}
            </p>
          </div>

          <div className="p-3.5 rounded-xl border border-slate-200 bg-slate-50/70">
            <p className="text-[11px] font-medium text-slate-500">VTUGATE_TEST_API_KEY</p>
            <p
              className={`mt-1 text-xs font-bold inline-flex items-center gap-1.5 ${
                credentials?.VTUGATE_TEST_API_KEY ? 'text-emerald-700' : 'text-slate-600'
              }`}
            >
              {credentials?.VTUGATE_TEST_API_KEY ? (
                <>
                  <CheckCircle2 className="w-3.5 h-3.5" /> Loaded
                </>
              ) : (
                'Not Set (Using Fallback)'
              )}
            </p>
          </div>

          <div className="p-3.5 rounded-xl border border-slate-200 bg-slate-50/70">
            <p className="text-[11px] font-medium text-slate-500">VTU_PROVIDER_SECRET</p>
            <p className="mt-1 text-xs font-bold text-slate-700">
              {credentials?.VTU_PROVIDER_SECRET ? 'Configured (Optional)' : 'Optional · Omitted'}
            </p>
          </div>

          <div className="p-3.5 rounded-xl border border-slate-200 bg-slate-50/70">
            <p className="text-[11px] font-medium text-slate-500">Sandbox &amp; Base URL</p>
            <p className="mt-1 text-xs font-semibold text-violet-900 truncate">
              {credentials?.vtuBaseUrl || 'https://api.vtugate.com'}
            </p>
          </div>
        </div>

        {credError && (
          <div className="p-3.5 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800">
            {credError}
          </div>
        )}

        {/* Network Catalog Summary Strip from Latest Test */}
        {latestReport && (
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {(['MTN', 'Airtel', 'Glo', '9mobile'] as const).map((net) => {
              const count = latestReport.networkCounts[net] || 0;
              return (
                <div
                  key={net}
                  className={`p-3 rounded-xl border ${
                    count > 0
                      ? 'border-emerald-200 bg-emerald-50/60'
                      : 'border-amber-200 bg-amber-50/60'
                  }`}
                >
                  <p className="text-[11px] font-semibold text-slate-600">{net} Sandbox Plans</p>
                  <p className="font-mono text-lg font-bold text-slate-900 tabular-nums mt-0.5">
                    {count}
                  </p>
                </div>
              );
            })}
          </div>
        )}

        {/* Scrollable Raw Response & Connectivity Log Window */}
        <div className="rounded-xl border border-slate-800 bg-slate-950 text-slate-100 overflow-hidden">
          <div className="px-4 py-2.5 border-b border-slate-800 flex items-center justify-between gap-2 bg-slate-900/90">
            <div className="flex items-center gap-2 text-xs font-semibold text-slate-200">
              <Terminal className="w-3.5 h-3.5 text-violet-400" />
              <span>Sanitized Connectivity Log</span>
            </div>
            {logs.length > 0 && (
              <button
                type="button"
                onClick={() => setLogs([])}
                className="text-[11px] text-slate-400 hover:text-slate-200 inline-flex items-center gap-1 cursor-pointer"
              >
                <Trash2 className="w-3 h-3" />
                Clear Log
              </button>
            )}
          </div>

          <div className="max-h-96 overflow-y-auto p-4 font-mono text-xs space-y-4">
            {logs.length === 0 ? (
              <p className="text-slate-400">
                Click &quot;Run Connectivity Test&quot; to ping VTUGATE from the server, verify configured sandbox API keys without exposing secrets, discover data service IDs, and inspect raw responses.
              </p>
            ) : (
              logs.map((entry) => (
                <div
                  key={entry.id}
                  className="border border-slate-800 rounded-lg p-3 bg-slate-900/60 space-y-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span
                      className={`font-semibold ${
                        entry.ok ? 'text-emerald-400' : 'text-rose-400'
                      }`}
                    >
                      [{entry.ok ? 'PASS' : 'FAIL'}] {entry.summary}
                    </span>
                    <span className="text-[11px] text-slate-400">{entry.timestamp}</span>
                  </div>
                  <pre className="whitespace-pre-wrap break-words text-[11px] leading-relaxed text-slate-300 overflow-x-auto">
                    {JSON.stringify(entry.rawPayload, null, 2)}
                  </pre>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
