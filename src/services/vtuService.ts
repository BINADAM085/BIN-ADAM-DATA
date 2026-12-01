import type { User as FirebaseUser } from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch,
} from 'firebase/firestore';
import { DEFAULT_SERVICE_PLANS, generateReference } from '../data/vtuCatalog';
import {
  formatFirebaseSessionError,
  prepareFreshBearerHeaders,
  type AuthHeaderOptions,
} from '../lib/authVerification';
import {
  auth,
  configuredFirebaseProjectId,
  db,
  getSessionPersistenceMode,
  handleFirestoreError,
  OperationType,
  sessionPersistenceReady,
} from '../lib/firebase';
import {
  BOOTSTRAPPED_ADMIN_EMAIL,
  FIELD_LIMITS,
  type ServicePlan,
  type TransactionRecord,
  type TransactionType,
  type UserProfile,
  type UserRole,
  type UserStatus,
} from '../types/vtu';

export { prepareFreshBearerHeaders, type AuthHeaderOptions };

function clampString(val: string, maxLen: number): string {
  return val.trim().slice(0, maxLen);
}

function roundNaira(val: number): number {
  return Math.round(val * 100) / 100;
}

function makeDocId(prefix: string): string {
  const rand = Math.random().toString(36).substring(2, 9);
  const raw = `${prefix}_${Date.now()}_${rand}`;
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, FIELD_LIMITS.ID_MAX);
}

async function fetchWithTimeout(
  input: string,
  init: RequestInit,
  timeoutMs = 15000
): Promise<Response> {
  const controller = new AbortController();
  const upstreamSignal = init.signal;
  const onUpstreamAbort = () => controller.abort();
  if (upstreamSignal) {
    if (upstreamSignal.aborted) {
      controller.abort();
    } else {
      upstreamSignal.addEventListener('abort', onUpstreamAbort, { once: true });
    }
  }

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    return await fetch(input, {
      credentials: 'same-origin',
      ...init,
      signal: controller.signal,
    });
  } catch (err) {
    if (timedOut) {
      throw new Error(
        `Request to ${input} timed out after ${Math.round(timeoutMs / 1000)}s. Please check your connection and retry.`
      );
    }
    throw new Error(
      formatFirebaseSessionError(err, {
        step: `calling ${input}`,
        projectId: configuredFirebaseProjectId,
        persistenceMode: getSessionPersistenceMode(),
      })
    );
  } finally {
    clearTimeout(timer);
    if (upstreamSignal) {
      upstreamSignal.removeEventListener('abort', onUpstreamAbort);
    }
  }
}

async function getAuthHeaders(
  forceRefresh = false,
  includeAlternateHeader = false,
  requireVerifiedEmail = false
): Promise<Record<string, string>> {
  return prepareFreshBearerHeaders(
    {
      forceRefresh,
      includeAlternateHeader,
      requireVerifiedEmail,
      activeProjectId: configuredFirebaseProjectId,
      persistenceMode: getSessionPersistenceMode(),
      persistenceReadyFn: () => sessionPersistenceReady,
    },
    auth
  );
}

async function fetchWithAuthRetry(
  input: string,
  init: RequestInit,
  options?: { forceRefreshFirst?: boolean; requireVerifiedEmail?: boolean; timeoutMs?: number }
): Promise<Response> {
  const forceFirst = Boolean(options?.forceRefreshFirst);
  const requireVerified = Boolean(options?.requireVerifiedEmail);
  const timeoutMs = options?.timeoutMs ?? 15000;
  const headers = await getAuthHeaders(forceFirst, false, requireVerified);
  const resp = await fetchWithTimeout(
    input,
    {
      ...init,
      headers: {
        ...headers,
        ...(init.headers || {}),
      },
    },
    timeoutMs
  );

  if (resp.status === 401 || resp.status === 403) {
    const clonedText = await resp.clone().text().catch(() => '');
    const looksLikeHtml = /^\s*</.test(clonedText);
    const isAuthOrClaimError =
      resp.status === 401 ||
      /Verified email required|EMAIL_NOT_VERIFIED|FIRESTORE_PERMISSION_DENIED|Missing or insufficient permissions|Invalid or expired Firebase ID token|INVALID_OR_EXPIRED_TOKEN|TOKEN_EXPIRED|Missing Authorization/i.test(
        clonedText
      );

    if ((looksLikeHtml || isAuthOrClaimError) && auth.currentUser) {
      const freshHeaders = await getAuthHeaders(true, looksLikeHtml && resp.status === 403, requireVerified);
      return fetchWithTimeout(
        input,
        {
          ...init,
          headers: {
            ...freshHeaders,
            ...(init.headers || {}),
          },
        },
        timeoutMs
      );
    }
  }
  return resp;
}

export type GatewayMode = 'sandbox' | 'test';

export interface PaymentArchitectureStatus {
  projectTier: string;
  directUserCreditBlocked: boolean;
  forceTestMode: boolean;
  livePaymentsBlocked: boolean;
  livePaymentsEnabled: boolean;
  paystackMode: GatewayMode;
  paystackKeyConfigured: boolean;
  paystackLiveKeyBlocked: boolean;
  paystackInvalidKey: boolean;
  paystackWebhookSecretOptional?: boolean;
  webhookRequiresWhsec?: boolean;
  webhookSignatureHeader?: string;
  webhookSignatureAlgorithm?: string;
}

export interface PaymentInitResponse {
  reference: string;
  gateway: 'Paystack';
  amount: number;
  mode: GatewayMode;
  authorizationUrl: string | null;
  accessCode?: string | null;
  callbackSuppressedForPreview?: boolean;
}

export interface PaymentVerifyResponse {
  reference: string;
  gateway: 'Paystack';
  amount: number;
  currency?: string;
  mode: GatewayMode;
  gatewayStatus: 'initialized' | 'pending' | 'abandoned' | 'success' | 'failed';
  gatewayVerified?: boolean;
  webhookVerified: boolean;
  credited?: boolean;
  alreadyCredited?: boolean;
  rejected?: boolean;
  requiresAdminApproval?: boolean;
  newBalance?: number;
  transactionId?: string | null;
  verifiedAt: string | null;
  creditedAt?: string | null;
  message?: string;
}

export interface ServerVerifiedItem {
  reference: string;
  gateway: 'Paystack';
  amount: number;
  mode: GatewayMode;
  webhookVerified: boolean;
  credited?: boolean;
  verifiedAt: string | null;
  creditedAt?: string | null;
}

export interface VtuStatusResponse {
  vtuConfigured: boolean;
  vtuProvider: string | null;
  vtuMode?: 'sandbox' | 'live';
  livePurchasesBlocked?: boolean;
  vtuLiveKeyBlocked?: boolean;
  vtuApiKeyConfigured?: boolean;
  vtuProviderApiKeyPresent?: boolean;
  vtugateTestApiKeyPresent?: boolean;
  activeKeySource?: string;
  vtuBaseUrlConfigured?: boolean;
  vtuSecretOptional?: boolean;
  vtuSecretConfigured?: boolean;
  vtuSandboxMode?: boolean;
  safeTestMode: boolean;
  plansSource: 'hardcoded_demo_catalog' | 'vtugate_api' | 'provider_api';
  liveFulfillmentBlocked: boolean;
  walletDeductionWithoutProviderBlocked: boolean;
  supportedNetworks?: string[];
  airtimeSandboxConfigured?: boolean;
  airtimeSupportedNetworks?: string[];
  missingRequirements: string[];
}

export interface VtuCredentialsCheckResponse {
  VTU_PROVIDER_API_KEY: boolean;
  VTUGATE_TEST_API_KEY: boolean;
  VTUGATE_API_KEY?: boolean;
  VTU_PROVIDER_SECRET: boolean;
  VTU_PROVIDER_BASE_URL: boolean;
  VTUGATE_DATA_SERVICE_IDS?: boolean;
  vtuApiKeyConfigured: boolean;
  vtuConfigured: boolean;
  vtuLiveKeyBlocked: boolean;
  activeKeySource: 'VTUGATE_TEST_API_KEY' | 'VTU_PROVIDER_API_KEY' | 'VTUGATE_API_KEY' | 'none';
  vtuProvider: string;
  vtuBaseUrl: string;
  vtuSandboxMode: boolean;
  livePurchasesBlocked: boolean;
  vtuSecretOptional: boolean;
}

export interface VtugateDiagnosticStep {
  step: string;
  endpoint: string;
  ok: boolean;
  httpStatus: number | null;
  latencyMs: number;
  message?: string;
  response?: unknown;
}

export interface VtugateDiagnosticsResult {
  testedAt: string;
  mode: 'sandbox';
  livePurchasesBlocked: boolean;
  baseUrl: string;
  credentials: {
    VTU_PROVIDER_API_KEY: boolean;
    VTUGATE_TEST_API_KEY: boolean;
    VTUGATE_API_KEY?: boolean;
    VTU_PROVIDER_SECRET: boolean;
    VTU_PROVIDER_BASE_URL: boolean;
    VTUGATE_DATA_SERVICE_IDS?: boolean;
    vtuApiKeyConfigured: boolean;
    vtuLiveKeyBlocked: boolean;
    activeKeySource: string;
  };
  overallOk: boolean;
  latencyMs: number;
  serviceIdsDiscovered: string[];
  networkCounts: Record<'MTN' | 'Airtel' | 'Glo' | '9mobile', number>;
  totalPlansLoaded: number;
  steps: VtugateDiagnosticStep[];
  error: string | null;
}

export interface VtuDataPlansResponse {
  vtuConfigured: boolean;
  vtuProvider: string | null;
  mode: 'sandbox' | 'live';
  livePurchasesBlocked: boolean;
  source: 'vtugate_api' | 'unconfigured';
  plans: ServicePlan[];
  serviceIdsDiscovered?: string[];
  networkCounts?: Record<'MTN' | 'Airtel' | 'Glo' | '9mobile', number>;
  missingRequirements?: string[];
  error?: string;
}

export interface VtuAirtimeServiceCoverageItem {
  connected: boolean;
  serviceId: string | null;
  name: string;
}

export interface VtuAirtimeServicesResponse {
  vtuConfigured: boolean;
  vtuProvider?: string | null;
  mode: 'sandbox' | 'live';
  livePurchasesBlocked: boolean;
  supportedNetworks: string[];
  servicesDiscoveredCount?: number;
  networkCoverage?: Record<'MTN' | 'Airtel' | 'Glo' | '9mobile', VtuAirtimeServiceCoverageItem>;
  services: Array<{
    serviceId: string;
    serviceType: string;
    network: 'MTN' | 'Airtel' | 'Glo' | '9mobile' | null;
    dataType: string;
    name: string;
    active: boolean;
  }>;
  discoveryWarning?: string;
  missingRequirements?: string[];
  error?: string;
}

async function parseApiJson<T>(resp: Response, fallbackError: string): Promise<T> {
  const rawText = await resp.text();
  if (!rawText) {
    if (!resp.ok) {
      throw new Error(`${fallbackError} (HTTP ${resp.status}).`);
    }
    return {} as T;
  }

  try {
    return JSON.parse(rawText) as T;
  } catch {
    const looksLikeHtml = /^\s*</.test(rawText);
    if (looksLikeHtml && resp.status === 403) {
      throw new Error(
        'HTTP 403 Forbidden (the preview proxy masked the JSON error response). Confirm your email is verified in Account Settings, ensure your user profile is active, and refresh or sign in again.'
      );
    }
    if (looksLikeHtml) {
      throw new Error(
        `${fallbackError} Server returned an unexpected HTML response (HTTP ${resp.status}). Please refresh and retry.`
      );
    }
    throw new Error(`${fallbackError} (HTTP ${resp.status}).`);
  }
}

export async function fetchPaymentArchitecture(): Promise<PaymentArchitectureStatus> {
  const resp = await fetch('/api/payments/architecture');
  const data = await parseApiJson<PaymentArchitectureStatus & { error?: string }>(
    resp,
    'Unable to verify server payment mode.'
  );
  if (!resp.ok) {
    throw new Error(data.error || 'Unable to verify server payment mode.');
  }
  return data as PaymentArchitectureStatus;
}

function isEphemeralAiStudioHostname(hostname: string): boolean {
  return /^ais-(dev|pre)-[a-z0-9-]+\..+\.run\.app$/i.test(hostname.trim());
}

export async function initializePaystackPayment(amount: number): Promise<PaymentInitResponse> {
  const callbackUrl =
    typeof window !== 'undefined' && !isEphemeralAiStudioHostname(window.location.hostname)
      ? `${window.location.origin}${window.location.pathname}`
      : undefined;
  const resp = await fetchWithAuthRetry(
    '/api/payments/initialize',
    {
      method: 'POST',
      body: JSON.stringify({ gateway: 'Paystack', amount, callbackUrl }),
    },
    { forceRefreshFirst: false, requireVerifiedEmail: true }
  );
  const data = await parseApiJson<PaymentInitResponse & { error?: string; code?: string }>(
    resp,
    'Failed to initialize Paystack payment.'
  );
  if (!resp.ok) {
    const prefix = resp.status === 403 || resp.status === 401 ? `Authorization failed (HTTP ${resp.status}): ` : '';
    const detail = data.error || 'Failed to initialize Paystack payment.';
    const codeSuffix = data.code ? ` [${data.code}]` : '';
    throw new Error(`${prefix}${detail}${codeSuffix}`);
  }
  return data as PaymentInitResponse;
}

export async function triggerSandboxWebhook(reference: string): Promise<{
  verified: boolean;
  hmacAlgorithm?: string;
  signatureVerified?: boolean;
}> {
  const resp = await fetchWithAuthRetry(
    '/api/payments/simulate-sandbox-webhook',
    {
      method: 'POST',
      body: JSON.stringify({ reference }),
    },
    { forceRefreshFirst: false, requireVerifiedEmail: true }
  );
  const data = await parseApiJson<{
    verified: boolean;
    hmacAlgorithm?: string;
    signatureVerified?: boolean;
    error?: string;
  }>(resp, 'Webhook verification failed.');
  if (!resp.ok) {
    throw new Error(data.error || 'Webhook verification failed.');
  }
  return data;
}

export async function verifyGatewayPayment(
  reference: string,
  options?: { forceRefreshFirst?: boolean }
): Promise<PaymentVerifyResponse> {
  const resp = await fetchWithAuthRetry(
    '/api/payments/verify',
    {
      method: 'POST',
      body: JSON.stringify({ reference }),
    },
    {
      forceRefreshFirst: Boolean(options?.forceRefreshFirst),
      requireVerifiedEmail: true,
    }
  );
  const data = await parseApiJson<PaymentVerifyResponse & { error?: string; code?: string }>(
    resp,
    'Unable to verify payment.'
  );
  if (resp.status === 409 && data?.alreadyCredited) {
    return {
      ...(data as PaymentVerifyResponse),
      credited: false,
      alreadyCredited: true,
    };
  }
  if (!resp.ok) {
    const prefix = resp.status === 403 || resp.status === 401 ? `Authorization failed (HTTP ${resp.status}): ` : '';
    const detail = data.error || 'Unable to verify payment.';
    const codeSuffix = data.code ? ` [${data.code}]` : '';
    throw new Error(`${prefix}${detail}${codeSuffix}`);
  }
  return data as PaymentVerifyResponse;
}

export async function checkGatewayVerification(reference: string): Promise<PaymentVerifyResponse> {
  return verifyGatewayPayment(reference);
}

export async function fetchAdminVerifiedPayments(): Promise<ServerVerifiedItem[]> {
  const resp = await fetchWithAuthRetry('/api/payments/verified-list', {
    method: 'GET',
  });
  if (!resp.ok) {
    return [];
  }
  const data = await parseApiJson<{ items?: ServerVerifiedItem[] }>(
    resp,
    'Unable to fetch verified payments.'
  );
  return data.items || [];
}

export async function checkPendingGatewayStatuses(
  references: string[]
): Promise<ServerVerifiedItem[]> {
  const resp = await fetchWithAuthRetry('/api/payments/admin-check-pending', {
    method: 'POST',
    body: JSON.stringify({ references }),
  });
  if (!resp.ok) {
    return fetchAdminVerifiedPayments();
  }
  const data = await parseApiJson<{ items?: ServerVerifiedItem[] }>(
    resp,
    'Unable to check pending payments.'
  );
  return data.items || [];
}

export const checkPendingPaystackStatuses = checkPendingGatewayStatuses;

export async function fetchVtuStatus(): Promise<VtuStatusResponse> {
  const resp = await fetch('/api/vtu/status');
  const data = await parseApiJson<VtuStatusResponse & { error?: string }>(
    resp,
    'Unable to check VTU provider status.'
  );
  if (!resp.ok) {
    throw new Error(data.error || 'Unable to check VTU provider status.');
  }
  return data;
}

export async function fetchVtuCredentialsCheck(): Promise<VtuCredentialsCheckResponse> {
  const resp = await fetch('/api/vtu/credentials-check');
  const data = await parseApiJson<VtuCredentialsCheckResponse & { error?: string }>(
    resp,
    'Unable to inspect VTU credential availability.'
  );
  if (!resp.ok) {
    throw new Error(data.error || 'Unable to inspect VTU credential availability.');
  }
  return data;
}

export async function runVtugateDiagnostics(): Promise<VtugateDiagnosticsResult> {
  const resp = await fetchWithAuthRetry('/api/admin/vtugate/diagnostics', {
    method: 'POST',
    body: JSON.stringify({}),
  });
  const data = await parseApiJson<VtugateDiagnosticsResult & { error?: string }>(
    resp,
    'Unable to run VTUGATE connectivity diagnostics.'
  );
  if (!resp.ok) {
    throw new Error(data.error || 'Unable to run VTUGATE connectivity diagnostics.');
  }
  return data;
}

export interface SandboxPurchaseTestResult {
  ok: boolean;
  serviceType?: 'data' | 'airtime';
  sandboxTest: boolean;
  simulated: boolean;
  mode: 'sandbox';
  livePurchasesBlocked: boolean;
  providerCalled: boolean;
  walletDeducted: boolean;
  status: 'success' | 'failed';
  reference: string;
  token?: string;
  mockProviderTransactionId: string;
  network: string;
  phone: string;
  plan?: {
    id: string;
    providerPlanId: string;
    serviceId: string | null;
    name: string;
    dataSize: string;
    validity: string;
    price: number;
  };
  airtime?: {
    serviceId: string | null;
    amount: number;
    payableAmount: number;
    discountPercent: number;
  };
  walletBalanceBefore: number;
  walletBalanceAfter: number;
  testedAt: string;
  transaction?: TransactionRecord;
  message: string;
}

export async function runSandboxPurchaseTest(params: {
  serviceType?: 'data' | 'airtime';
  network: string;
  planId?: string;
  amount?: number;
  phone: string;
  outcome: 'success' | 'failure';
  reference?: string;
}): Promise<SandboxPurchaseTestResult> {
  const resp = await fetchWithAuthRetry(
    '/api/vtu/sandbox-purchase-test',
    {
      method: 'POST',
      body: JSON.stringify({
        serviceType: params.serviceType || 'data',
        network: clampString(params.network, FIELD_LIMITS.PROVIDER_MAX),
        ...(params.planId ? { planId: clampString(params.planId, FIELD_LIMITS.ID_MAX) } : {}),
        ...(typeof params.amount === 'number' && Number.isFinite(params.amount)
          ? { amount: roundNaira(params.amount) }
          : {}),
        phone: clampString(params.phone, FIELD_LIMITS.RECIPIENT_MAX),
        outcome: params.outcome,
        reference: params.reference ? clampString(params.reference, FIELD_LIMITS.REFERENCE_MAX) : undefined,
      }),
    },
    { forceRefreshFirst: false, requireVerifiedEmail: true }
  );
  const data = await parseApiJson<SandboxPurchaseTestResult & { error?: string; code?: string }>(
    resp,
    'Unable to run VTUGATE sandbox purchase test.'
  );
  if (!resp.ok) {
    const prefix = resp.status === 403 || resp.status === 401 ? `Authorization failed (HTTP ${resp.status}): ` : '';
    const detail = data.error || 'Unable to run VTUGATE sandbox purchase test.';
    const codeSuffix = data.code ? ` [${data.code}]` : '';
    throw new Error(`${prefix}${detail}${codeSuffix}`);
  }
  return data;
}

export interface MeterVerificationResult {
  ok: boolean;
  disco: string;
  meterNumber: string;
  meterType: string;
  customerName: string;
  address?: string;
  status: string;
  minVendAmount: number;
}

export async function verifyMeter(params: {
  disco: string;
  meterNumber: string;
  meterType: 'Prepaid' | 'Postpaid';
}): Promise<MeterVerificationResult> {
  const resp = await fetchWithAuthRetry(
    '/api/vtu/verify-meter',
    {
      method: 'POST',
      body: JSON.stringify({
        disco: clampString(params.disco, FIELD_LIMITS.PROVIDER_MAX),
        meterNumber: clampString(params.meterNumber, FIELD_LIMITS.RECIPIENT_MAX),
        meterType: params.meterType,
      }),
    },
    { forceRefreshFirst: false, requireVerifiedEmail: true }
  );
  const data = await parseApiJson<MeterVerificationResult & { error?: string }>(
    resp,
    'Failed to verify meter number.'
  );
  if (!resp.ok || !data.ok) {
    throw new Error(data.error || 'Meter verification failed.');
  }
  return data;
}

export async function sandboxElectricityTest(params: {
  disco: string;
  meterType: 'Prepaid' | 'Postpaid';
  meterNumber: string;
  amount: number;
  phone: string;
  outcome: 'success' | 'failure';
  reference?: string;
}): Promise<SandboxPurchaseTestResult> {
  const resp = await fetchWithAuthRetry(
    '/api/vtu/sandbox-electricity-test',
    {
      method: 'POST',
      body: JSON.stringify({
        disco: clampString(params.disco, FIELD_LIMITS.PROVIDER_MAX),
        meterType: params.meterType,
        meterNumber: clampString(params.meterNumber, FIELD_LIMITS.RECIPIENT_MAX),
        amount: roundNaira(params.amount),
        phone: clampString(params.phone, FIELD_LIMITS.RECIPIENT_MAX),
        outcome: params.outcome,
        reference: params.reference ? clampString(params.reference, FIELD_LIMITS.REFERENCE_MAX) : undefined,
      }),
    },
    { forceRefreshFirst: false, requireVerifiedEmail: true }
  );
  const data = await parseApiJson<SandboxPurchaseTestResult & { error?: string }>(
    resp,
    'Sandbox electricity test failed.'
  );
  if (!resp.ok) {
    throw new Error(data.error || 'Sandbox electricity test failed.');
  }
  return data;
}

export interface CablePlansResponse {
  ok: boolean;
  configured: boolean;
  provider: string;
  serviceId: string;
  plans: ServicePlan[];
  message?: string;
  error?: string;
}

export async function fetchCablePlans(provider = 'DStv', refresh = false): Promise<CablePlansResponse> {
  const url = refresh
    ? `/api/vtu/cable-plans?provider=${encodeURIComponent(provider)}&refresh=1`
    : `/api/vtu/cable-plans?provider=${encodeURIComponent(provider)}`;
  const resp = await fetchWithAuthRetry(url, { method: 'GET' });
  const data = await parseApiJson<CablePlansResponse>(resp, 'Unable to fetch cable plans from VTUGATE.');
  if (!resp.ok) {
    throw new Error(data.error || 'Failed to fetch cable plans.');
  }
  return data;
}

export interface SmartcardVerificationResult {
  ok: boolean;
  provider: string;
  smartcardNumber: string;
  customerName: string;
  plans: ServicePlan[];
  status: string;
}

export async function verifySmartcard(params: {
  provider: string;
  smartcardNumber: string;
  phone?: string;
}): Promise<SmartcardVerificationResult> {
  const resp = await fetchWithAuthRetry(
    '/api/vtu/verify-smartcard',
    {
      method: 'POST',
      body: JSON.stringify({
        provider: clampString(params.provider, FIELD_LIMITS.PROVIDER_MAX),
        smartcardNumber: clampString(params.smartcardNumber, FIELD_LIMITS.RECIPIENT_MAX),
        phone: params.phone ? clampString(params.phone, FIELD_LIMITS.RECIPIENT_MAX) : undefined,
      }),
    },
    { forceRefreshFirst: false, requireVerifiedEmail: true }
  );
  const data = await parseApiJson<SmartcardVerificationResult & { error?: string }>(
    resp,
    'Failed to verify smartcard number.'
  );
  if (!resp.ok || !data.ok) {
    throw new Error(data.error || 'Smartcard verification failed.');
  }
  return data;
}

export async function sandboxCableTest(params: {
  provider: string;
  smartcardNumber: string;
  planCode: string;
  planName: string;
  amount: number;
  phone: string;
  outcome: 'success' | 'failure';
  reference?: string;
}): Promise<SandboxPurchaseTestResult> {
  const resp = await fetchWithAuthRetry(
    '/api/vtu/sandbox-cable-test',
    {
      method: 'POST',
      body: JSON.stringify({
        provider: clampString(params.provider, FIELD_LIMITS.PROVIDER_MAX),
        smartcardNumber: clampString(params.smartcardNumber, FIELD_LIMITS.RECIPIENT_MAX),
        planCode: clampString(params.planCode, FIELD_LIMITS.ID_MAX),
        planName: clampString(params.planName, FIELD_LIMITS.PLAN_NAME_MAX),
        amount: roundNaira(params.amount),
        phone: clampString(params.phone, FIELD_LIMITS.RECIPIENT_MAX),
        outcome: params.outcome,
        reference: params.reference ? clampString(params.reference, FIELD_LIMITS.REFERENCE_MAX) : undefined,
      }),
    },
    { forceRefreshFirst: false, requireVerifiedEmail: true }
  );
  const data = await parseApiJson<SandboxPurchaseTestResult & { error?: string }>(
    resp,
    'Sandbox cable test failed.'
  );
  if (!resp.ok) {
    throw new Error(data.error || 'Sandbox cable test failed.');
  }
  return data;
}

export interface VtugateServiceInfo {
  serviceId: string;
  serviceType: string;
  network?: string;
  dataType?: string;
  name: string;
  active: boolean;
  mode?: string;
}

export interface ElectricityServicesResponse {
  ok: boolean;
  configured: boolean;
  services: VtugateServiceInfo[];
  yedcConfirmed: boolean;
  endpointUsed?: string;
  message?: string;
  error?: string;
}

export async function fetchElectricityServices(refresh = false): Promise<ElectricityServicesResponse> {
  const url = refresh ? '/api/vtu/electricity-services?refresh=1' : '/api/vtu/electricity-services';
  const resp = await fetchWithAuthRetry(url, { method: 'GET' });
  const data = await parseApiJson<ElectricityServicesResponse>(
    resp,
    'Unable to fetch electricity services from VTUGATE.'
  );
  if (!resp.ok) {
    throw new Error(data.error || 'Failed to fetch electricity services.');
  }
  return data;
}

export async function fetchVtuAirtimeServices(refresh = false): Promise<VtuAirtimeServicesResponse> {
  const url = refresh ? '/api/vtu/airtime-services?refresh=1' : '/api/vtu/airtime-services';
  const resp = await fetchWithAuthRetry(url, {
    method: 'GET',
  });
  const data = await parseApiJson<VtuAirtimeServicesResponse>(
    resp,
    'Unable to fetch airtime services from VTUGATE.'
  );
  if (!resp.ok) {
    throw new Error(data.error || 'Unable to fetch airtime services from VTUGATE.');
  }
  return data;
}

export async function fetchVtuDataPlans(refresh = false): Promise<VtuDataPlansResponse> {
  const url = refresh ? '/api/vtu/data-plans?refresh=1' : '/api/vtu/data-plans';
  const resp = await fetchWithAuthRetry(url, {
    method: 'GET',
  });
  const data = await parseApiJson<VtuDataPlansResponse>(
    resp,
    'Unable to fetch data plans from VTUGATE.'
  );
  if (!resp.ok) {
    throw new Error(data.error || 'Unable to fetch data plans from VTUGATE.');
  }
  return data;
}

export async function ensureUserProfile(
  fbUser: FirebaseUser,
  overrides?: { fullName?: string; phone?: string }
): Promise<UserProfile> {
  const path = `users/${fbUser.uid}`;
  try {
    const userRef = doc(db, 'users', fbUser.uid);
    const snap = await getDoc(userRef);
    if (snap.exists()) {
      return snap.data() as UserProfile;
    }

    const isBootAdmin =
      fbUser.email?.toLowerCase() === BOOTSTRAPPED_ADMIN_EMAIL.toLowerCase() &&
      fbUser.emailVerified;

    const fullName = clampString(
      overrides?.fullName || fbUser.displayName || fbUser.email?.split('@')[0] || 'BIN ADAM Customer',
      FIELD_LIMITS.NAME_MAX
    );
    const email = clampString(fbUser.email || 'user@binadamdata.ng', FIELD_LIMITS.EMAIL_MAX);
    const phone = clampString(overrides?.phone || fbUser.phoneNumber || '', FIELD_LIMITS.PHONE_MAX);

    const payload = {
      uid: fbUser.uid,
      fullName,
      email,
      phone,
      walletBalance: 0,
      totalFunded: 0,
      totalSpent: 0,
      role: isBootAdmin ? 'admin' : 'user',
      status: 'active',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };

    await setDoc(userRef, payload);
    const createdSnap = await getDoc(userRef);
    return createdSnap.data() as UserProfile;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function updateUserProfileDetails(
  uid: string,
  fullName: string,
  phone: string
): Promise<void> {
  const path = `users/${uid}`;
  try {
    const safeName = clampString(fullName, FIELD_LIMITS.NAME_MAX);
    const safePhone = clampString(phone, FIELD_LIMITS.PHONE_MAX);
    if (!safeName) throw new Error('Full name is required.');

    await updateDoc(doc(db, 'users', uid), {
      fullName: safeName,
      phone: safePhone,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

/**
 * Records a pending funding request with an immutable /paymentReferences/{reference}
 * idempotency lock. Customers can NEVER credit their wallet directly in Firestore.
 */
export async function createPendingFundingRequest(params: {
  user: UserProfile;
  amount: number;
  reference: string;
}): Promise<TransactionRecord> {
  const { user, amount } = params;
  const cleanAmount = roundNaira(amount);
  if (!Number.isFinite(cleanAmount) || cleanAmount < 100) {
    throw new Error('Minimum wallet funding amount is ₦100.');
  }
  if (user.status !== 'active') {
    throw new Error('Your account is currently suspended. Contact support.');
  }

  const gateway = 'Paystack' as const;
  const reference = clampString(params.reference, FIELD_LIMITS.REFERENCE_MAX);
  if (!reference || !FIELD_LIMITS.ID_PATTERN.test(reference)) {
    throw new Error('Invalid Paystack payment reference.');
  }
  const txId = makeDocId('tx');
  const currentBalance = roundNaira(user.walletBalance);
  const planLabel = 'Paystack Deposit (Awaiting Verification)';

  const txPayload = {
    id: txId,
    userId: user.uid,
    userEmail: clampString(user.email, FIELD_LIMITS.EMAIL_MAX),
    userName: clampString(user.fullName, FIELD_LIMITS.NAME_MAX),
    type: 'wallet_funding' as TransactionType,
    provider: gateway,
    planName: clampString(planLabel, FIELD_LIMITS.PLAN_NAME_MAX),
    recipient: clampString(user.email, FIELD_LIMITS.RECIPIENT_MAX),
    amount: cleanAmount,
    previousBalance: currentBalance,
    newBalance: currentBalance,
    reference,
    token: '',
    status: 'pending' as const,
    createdAt: serverTimestamp(),
  };

  const refLockPayload = {
    reference,
    userId: user.uid,
    transactionId: txId,
    gateway,
    amount: cleanAmount,
    createdAt: serverTimestamp(),
  };

  try {
    const batch = writeBatch(db);
    batch.set(doc(db, 'paymentReferences', reference), refLockPayload);
    batch.set(doc(db, 'transactions', txId), txPayload);
    await batch.commit();

    return { ...txPayload, createdAt: null };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `transactions/${txId}`);
  }
}

export async function executeVtuPurchase(params: {
  user: UserProfile;
  type: Exclude<TransactionType, 'wallet_funding'>;
  provider: string;
  planId?: string;
  planName: string;
  recipient: string;
  amount: number;
  reference?: string;
  token?: string;
}): Promise<TransactionRecord> {
  const { type, provider, planId, planName, recipient, amount, reference } = params;
  const cleanAmount = roundNaira(amount);
  if (!Number.isFinite(cleanAmount) || cleanAmount <= 0) {
    throw new Error('Invalid purchase amount.');
  }

  const resp = await fetchWithAuthRetry('/api/vtu/purchase', {
    method: 'POST',
    body: JSON.stringify({
      serviceType: type,
      type,
      network: clampString(provider, FIELD_LIMITS.PROVIDER_MAX),
      provider: clampString(provider, FIELD_LIMITS.PROVIDER_MAX),
      planId: planId ? clampString(planId, FIELD_LIMITS.ID_MAX) : undefined,
      planName: clampString(planName, FIELD_LIMITS.PLAN_NAME_MAX),
      recipient: clampString(recipient, FIELD_LIMITS.RECIPIENT_MAX),
      phone: clampString(recipient, FIELD_LIMITS.RECIPIENT_MAX),
      amount: cleanAmount,
      reference: reference ? clampString(reference, FIELD_LIMITS.REFERENCE_MAX) : undefined,
    }),
  });
  const data = await parseApiJson<{ transaction?: TransactionRecord; error?: string }>(
    resp,
    'VTU purchase could not be completed.'
  );
  if (!resp.ok || !data.transaction) {
    throw new Error(
      data.error ||
        'VTU purchase could not be completed. No wallet funds were deducted.'
    );
  }
  return data.transaction;
}

const inFlightAdminApprovals = new Map<string, Promise<'credited' | 'already_processed'>>();

export async function adminApproveFunding(
  tx: TransactionRecord,
  processedByEmail = 'admin'
): Promise<'credited' | 'already_processed'> {
  if (tx.status !== 'pending') return 'already_processed';
  const lockKey = tx.reference || tx.id;
  if (inFlightAdminApprovals.has(lockKey)) {
    // Reject/short-circuit duplicate simultaneous click while the first approval is running
    await inFlightAdminApprovals.get(lockKey);
    return 'already_processed';
  }

  const userPath = `users/${tx.userId}`;
  const runPromise = (async (): Promise<'credited' | 'already_processed'> => {
    try {
      return await runTransaction(db, async (transaction) => {
        const txRef = doc(db, 'transactions', tx.id);
        const userRef = doc(db, 'users', tx.userId);
        const processedCreditRef = doc(db, 'processedCredits', tx.reference);
        const webhookEventRef = doc(db, 'webhookEvents', tx.reference);

        const [txSnap, userSnap, processedCreditSnap, webhookEventSnap] = await Promise.all([
          transaction.get(txRef),
          transaction.get(userRef),
          transaction.get(processedCreditRef),
          tx.provider === 'Paystack' ? transaction.get(webhookEventRef) : Promise.resolve(null),
        ]);

        if (!txSnap.exists()) {
          throw new Error('Transaction record not found.');
        }
        const latestTx = txSnap.data() as TransactionRecord;
        if (processedCreditSnap.exists() || latestTx.status !== 'pending') {
          // Already credited or declined; never double-credit
          return 'already_processed' as const;
        }
        if (latestTx.type !== 'wallet_funding' || !Number.isFinite(latestTx.amount) || latestTx.amount <= 0) {
          throw new Error('Invalid wallet funding transaction.');
        }
        if (!userSnap.exists()) {
          throw new Error('Customer profile not found.');
        }

        const targetUser = userSnap.data() as UserProfile;
        const previousBalance = roundNaira(targetUser.walletBalance || 0);
        const updatedBalance = roundNaira(previousBalance + latestTx.amount);
        const updatedTotalFunded = roundNaira((targetUser.totalFunded || 0) + latestTx.amount);
        const gatewayLabel =
          latestTx.provider === 'Paystack' ||
          latestTx.provider === 'Monnify' ||
          latestTx.provider === 'Bank Transfer'
            ? latestTx.provider
            : 'Bank Transfer';

        transaction.set(processedCreditRef, {
          reference: latestTx.reference,
          userId: latestTx.userId,
          transactionId: latestTx.id,
          gateway: gatewayLabel,
          amount: roundNaira(latestTx.amount),
          currency: 'NGN',
          processedBy: clampString(processedByEmail, FIELD_LIMITS.EMAIL_MAX) || 'admin',
          createdAt: serverTimestamp(),
        });
        transaction.update(userRef, {
          walletBalance: updatedBalance,
          totalFunded: updatedTotalFunded,
          updatedAt: serverTimestamp(),
        });
        transaction.update(txRef, {
          status: 'success',
          previousBalance,
          newBalance: updatedBalance,
          planName: `${latestTx.provider} Deposit (Verified)`,
        });

        if (latestTx.provider === 'Paystack') {
          if (webhookEventSnap && webhookEventSnap.exists()) {
            if (webhookEventSnap.data().processingStatus !== 'credited') {
              transaction.update(webhookEventRef, {
                event: 'charge.success',
                gatewayStatus: 'success',
                processingStatus: 'credited',
                paystackTransactionId: String(webhookEventSnap.data().paystackTransactionId || ''),
                signatureVerified: Boolean(webhookEventSnap.data().signatureVerified),
                apiVerified: Boolean(webhookEventSnap.data().apiVerified),
                verifiedBy: clampString(processedByEmail, FIELD_LIMITS.EMAIL_MAX) || 'admin',
                updatedAt: serverTimestamp(),
              });
            }
          } else {
            transaction.set(webhookEventRef, {
              reference: latestTx.reference,
              userId: latestTx.userId,
              transactionId: latestTx.id,
              gateway: 'Paystack',
              event: 'charge.success',
              gatewayStatus: 'success',
              processingStatus: 'credited',
              amount: roundNaira(latestTx.amount),
              currency: 'NGN',
              paystackTransactionId: '',
              signatureVerified: true,
              apiVerified: true,
              verifiedBy: clampString(processedByEmail, FIELD_LIMITS.EMAIL_MAX) || 'admin',
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
          }
        }
        return 'credited' as const;
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, userPath);
    }
  })();

  inFlightAdminApprovals.set(lockKey, runPromise);
  try {
    return await runPromise;
  } finally {
    inFlightAdminApprovals.delete(lockKey);
  }
}

export async function adminRejectFunding(
  tx: TransactionRecord,
  adminUser?: { uid: string; email: string }
): Promise<void> {
  const path = `transactions/${tx.id}`;
  try {
    await runTransaction(db, async (transaction) => {
      const txRef = doc(db, 'transactions', tx.id);
      const userRef = doc(db, 'users', tx.userId);
      const [txSnap, userSnap] = await Promise.all([
        transaction.get(txRef),
        transaction.get(userRef),
      ]);
      if (!txSnap.exists()) {
        throw new Error('Transaction record not found.');
      }
      const latestTx = txSnap.data() as TransactionRecord;
      if (latestTx.status !== 'pending') {
        throw new Error('Only pending transactions can be declined.');
      }
      transaction.update(txRef, {
        status: 'failed',
      });

      if (adminUser?.uid && userSnap.exists()) {
        const targetUser = userSnap.data() as UserProfile;
        const auditId = makeDocId('aud');
        const currentBalance = roundNaira(targetUser.walletBalance || 0);
        transaction.set(doc(db, 'adminAuditLogs', auditId), {
          id: auditId,
          action: 'funding_decline',
          targetUserId: targetUser.uid,
          targetUserEmail: clampString(targetUser.email, FIELD_LIMITS.EMAIL_MAX),
          adminUid: adminUser.uid,
          adminEmail: clampString(auth.currentUser?.email || adminUser.email, FIELD_LIMITS.EMAIL_MAX),
          previousBalance: currentBalance,
          newBalance: currentBalance,
          delta: 0,
          previousRole: targetUser.role,
          newRole: targetUser.role,
          previousStatus: targetUser.status,
          newStatus: targetUser.status,
          reason: clampString(`Declined pending deposit ${latestTx.reference}`, FIELD_LIMITS.REASON_MAX),
          createdAt: serverTimestamp(),
        });
      }
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function adminUpdateUser(params: {
  targetUser: UserProfile;
  walletBalance: number;
  role: UserRole;
  status: UserStatus;
  reason: string;
  currentAdminEmail?: string;
}): Promise<{ auditId: string; newBalance: number; delta: number }> {
  const { targetUser, walletBalance, role, status, reason } = params;
  const cleanBalance = roundNaira(walletBalance);
  if (!Number.isFinite(cleanBalance) || cleanBalance < 0) {
    throw new Error('Wallet balance cannot be negative.');
  }
  const cleanReason = clampString(reason, FIELD_LIMITS.REASON_MAX);
  if (cleanReason.length < 3) {
    throw new Error('An audit reason (minimum 3 characters) is required for admin adjustments.');
  }

  const resp = await fetchWithAuthRetry(`/api/admin/users/${encodeURIComponent(targetUser.uid)}/adjust`, {
    method: 'POST',
    body: JSON.stringify({
      walletBalance: cleanBalance,
      expectedPreviousBalance: roundNaira(targetUser.walletBalance || 0),
      role,
      status,
      reason: cleanReason,
      fullName: targetUser.fullName,
      phone: targetUser.phone,
    }),
  });
  const data = await parseApiJson<{ auditId: string; newBalance: number; delta: number; error?: string }>(
    resp,
    'Failed to apply audited admin wallet adjustment.'
  );
  if (!resp.ok) {
    throw new Error(data.error || 'Failed to apply audited admin wallet adjustment.');
  }
  return data;
}

export async function seedDefaultServiceCatalog(): Promise<number> {
  const path = 'services';
  try {
    const existingSnap = await getDocs(collection(db, 'services'));
    if (!existingSnap.empty) return existingSnap.size;

    const batch = writeBatch(db);
    for (const plan of DEFAULT_SERVICE_PLANS) {
      batch.set(doc(db, 'services', plan.id), {
        ...plan,
        updatedAt: serverTimestamp(),
      });
    }
    await batch.commit();
    return DEFAULT_SERVICE_PLANS.length;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function saveServicePlan(plan: Omit<ServicePlan, 'updatedAt'>): Promise<void> {
  const safeId = plan.id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, FIELD_LIMITS.ID_MAX);
  const path = `services/${safeId}`;
  try {
    await setDoc(doc(db, 'services', safeId), {
      id: safeId,
      category: plan.category,
      provider: clampString(plan.provider, 40),
      planType: clampString(plan.planType, 40),
      name: clampString(plan.name, 100),
      price: roundNaira(Math.max(1, plan.price)),
      validity: clampString(plan.validity, 40),
      active: Boolean(plan.active),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function removeServicePlan(planId: string): Promise<void> {
  const path = `services/${planId}`;
  try {
    await deleteDoc(doc(db, 'services', planId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}
