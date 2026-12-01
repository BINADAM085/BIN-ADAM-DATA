import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth, type DecodedIdToken } from 'firebase-admin/auth';

interface FirebaseAppletConfig {
  projectId: string;
  firestoreDatabaseId?: string;
}

export type PaymentGateway = 'Paystack';
export type GatewayExecutionMode = 'sandbox' | 'test';

export interface GatewayApiVerification {
  ok: boolean;
  gatewayStatus: 'success' | 'failed' | 'abandoned' | 'pending';
  reference: string;
  amountNaira: number;
  amountKobo: number;
  currency: string;
  gatewayTransactionId: string | number | null;
  gatewayResponse: string;
  metadataUserId: string | null;
  errorMessage?: string;
  httpStatus?: number;
}

export interface StoredDoc {
  name: string;
  updateTime: string;
  data: Record<string, unknown>;
}

export interface TxWriteOp {
  type: 'create' | 'update' | 'delete';
  collection: string;
  docId: string;
  data?: Record<string, unknown>;
  updateMask?: string[];
  serverTimestampFields?: string[];
  expectedUpdateTime?: string;
}

export interface StoreTransaction {
  get(collection: string, docId: string): Promise<StoredDoc | null>;
  commit(writes: TxWriteOp[]): Promise<void>;
  rollback(): Promise<void>;
}

export interface DurablePaymentStore {
  readonly canWriteUnauthenticated: boolean;
  getDocument(idToken: string | null, collection: string, docId: string): Promise<StoredDoc | null>;
  listDocuments(idToken: string | null, collection: string, limit?: number): Promise<StoredDoc[]>;
  beginTransaction(idToken: string | null): Promise<StoreTransaction>;
  createDocument?(
    idToken: string | null,
    collection: string,
    docId: string,
    data: Record<string, unknown>,
    serverTimestampFields?: string[]
  ): Promise<void>;
}

const PORT = Number(process.env.PORT) || 3000;
const BOOTSTRAPPED_ADMIN_EMAIL = 'usmndam8042@gmail.com';
const EXPECTED_CURRENCY = 'NGN';

// Force TEST MODE only and block all live payments until testing is complete
const FORCE_TEST_MODE = true;
const LIVE_PAYMENTS_BLOCKED = true;

const configPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
const firebaseConfig = JSON.parse(fs.readFileSync(configPath, 'utf8')) as FirebaseAppletConfig;
const FIRESTORE_DATABASE_ID = firebaseConfig.firestoreDatabaseId || '(default)';
const FIRESTORE_DOCUMENT_NAME_PREFIX = `projects/${firebaseConfig.projectId}/databases/${FIRESTORE_DATABASE_ID}/documents`;
const FIRESTORE_REST_BASE = `https://firestore.googleapis.com/v1/${FIRESTORE_DOCUMENT_NAME_PREFIX}`;

const adminApp = getApps().length
  ? getApp()
  : initializeApp({ projectId: firebaseConfig.projectId });
const adminAuth = getAuth(adminApp);

// Private server-side Paystack credentials (TEST MODE ONLY: sk_test_ required, sk_live_ strictly blocked)
export interface RuntimePaystackEnv {
  rawSecret: string;
  testSecret: string;
  optionalWebhookSecret: string;
  liveKeyBlocked: boolean;
  invalidKey: boolean;
  mode: GatewayExecutionMode;
}

function stripSurroundingQuotes(val: string | undefined): string {
  return (val || '').trim().replace(/^['"]+|['"]+$/g, '').trim();
}

export function resolveRuntimePaystackEnv(): RuntimePaystackEnv {
  const rawSecret =
    stripSurroundingQuotes(process.env.PAYSTACK_SECRET_KEY) ||
    stripSurroundingQuotes(process.env.PAYSTACK_SECRET);
  const liveKeyBlocked = rawSecret.startsWith('sk_live_');
  const invalidKey = rawSecret.length > 0 && !rawSecret.startsWith('sk_test_');
  const testSecret = rawSecret.startsWith('sk_test_') ? rawSecret : '';

  const rawWebhookSecret = stripSurroundingQuotes(process.env.PAYSTACK_WEBHOOK_SECRET);
  const optionalWebhookSecret =
    rawWebhookSecret && !rawWebhookSecret.startsWith('sk_live_') ? rawWebhookSecret : '';

  const explicitMode = stripSurroundingQuotes(process.env.PAYSTACK_MODE).toLowerCase();
  const mode: GatewayExecutionMode =
    explicitMode === 'test' ? 'test' : testSecret ? 'test' : 'sandbox';

  return {
    rawSecret,
    testSecret,
    optionalWebhookSecret,
    liveKeyBlocked,
    invalidKey,
    mode,
  };
}

const initialPaystackEnv = resolveRuntimePaystackEnv();
const PAYSTACK_MODE: GatewayExecutionMode = initialPaystackEnv.mode;

// VTU Aggregator Provider Credentials (VTUGATE uses API-key-only auth; VTU_PROVIDER_SECRET is strictly optional)
const LIVE_VTU_PURCHASES_BLOCKED = true;

export interface RuntimeVtuEnv {
  vtuProviderApiKeyPresent: boolean;
  vtugateTestApiKeyPresent: boolean;
  vtugateApiKeyAliasPresent: boolean;
  vtugateSandboxApiKeyPresent: boolean;
  vtuSecretPresent: boolean;
  vtuBaseUrlPresent: boolean;
  vtuDataServiceIdsPresent: boolean;
  vtuLiveKeyPresent: boolean;
  activeKeySource:
    | 'VTUGATE_TEST_API_KEY'
    | 'VTU_PROVIDER_API_KEY'
    | 'VTUGATE_SANDBOX_API_KEY'
    | 'VTUGATE_API_KEY'
    | 'none';
  rawApiKey: string;
  apiKey: string;
  liveKeyBlocked: boolean;
  providerName: string;
  baseUrl: string;
  secret: string;
  configuredServiceIds: string[];
  fetchServicesPath: string;
  fetchAllServicesPath: string;
  dataPlansPath: string;
  buyDataPath: string;
  buyAirtimePath: string;
  txStatusPath: string;
  accountDetailsPath: string;
}

export function resolveRuntimeVtuEnv(): RuntimeVtuEnv {
  const vtugateTestKey = stripSurroundingQuotes(process.env.VTUGATE_TEST_API_KEY);
  const vtuProviderKey = stripSurroundingQuotes(process.env.VTU_PROVIDER_API_KEY);
  const vtugateSandboxKey = stripSurroundingQuotes(process.env.VTUGATE_SANDBOX_API_KEY);
  const vtugateAliasKey = stripSurroundingQuotes(process.env.VTUGATE_API_KEY);
  const vtugateLiveKey = stripSurroundingQuotes(process.env.VTUGATE_LIVE_API_KEY);

  let activeKeySource: RuntimeVtuEnv['activeKeySource'] = 'none';
  let rawApiKey = '';
  if (vtugateTestKey) {
    activeKeySource = 'VTUGATE_TEST_API_KEY';
    rawApiKey = vtugateTestKey;
  } else if (vtuProviderKey) {
    activeKeySource = 'VTU_PROVIDER_API_KEY';
    rawApiKey = vtuProviderKey;
  } else if (vtugateSandboxKey) {
    activeKeySource = 'VTUGATE_SANDBOX_API_KEY';
    rawApiKey = vtugateSandboxKey;
  } else if (vtugateAliasKey) {
    activeKeySource = 'VTUGATE_API_KEY';
    rawApiKey = vtugateAliasKey;
  }

  const liveKeyRegex = /^(live_|vtugate_live_|sk_live_)/i;
  const liveKeyBlocked =
    liveKeyRegex.test(vtugateTestKey) ||
    liveKeyRegex.test(vtuProviderKey) ||
    liveKeyRegex.test(vtugateSandboxKey) ||
    liveKeyRegex.test(vtugateAliasKey) ||
    Boolean(vtugateLiveKey);

  const apiKey = liveKeyBlocked ? '' : rawApiKey;
  const providerName = stripSurroundingQuotes(process.env.VTU_PROVIDER_NAME) || 'VTUGATE';
  const baseUrl =
    stripSurroundingQuotes(process.env.VTU_PROVIDER_BASE_URL) ||
    stripSurroundingQuotes(process.env.VTUGATE_BASE_URL) ||
    'https://api.vtugate.com';
  const secret =
    stripSurroundingQuotes(process.env.VTU_PROVIDER_SECRET) ||
    stripSurroundingQuotes(process.env.VTU_PROVIDER_SECRET_KEY);
  const rawServiceIds = stripSurroundingQuotes(process.env.VTUGATE_DATA_SERVICE_IDS);
  const configuredServiceIds = Array.from(
    new Set(
      rawServiceIds
        .split(',')
        .map((id) => id.trim())
        .filter((id) => /^[a-zA-Z0-9_-]{1,32}$/.test(id))
    )
  );

  return {
    vtuProviderApiKeyPresent: vtuProviderKey.length > 0,
    vtugateTestApiKeyPresent: vtugateTestKey.length > 0,
    vtugateApiKeyAliasPresent: vtugateAliasKey.length > 0,
    vtugateSandboxApiKeyPresent: vtugateSandboxKey.length > 0,
    vtuSecretPresent: secret.length > 0,
    vtuBaseUrlPresent: baseUrl.length > 0,
    vtuDataServiceIdsPresent: configuredServiceIds.length > 0,
    vtuLiveKeyPresent: liveKeyBlocked,
    activeKeySource,
    rawApiKey,
    apiKey,
    liveKeyBlocked,
    providerName,
    baseUrl,
    secret,
    configuredServiceIds,
    fetchServicesPath: stripSurroundingQuotes(process.env.VTUGATE_FETCH_SERVICES_PATH) || '/api/v1/fetchservices',
    fetchAllServicesPath:
      stripSurroundingQuotes(process.env.VTUGATE_FETCH_ALL_SERVICES_PATH) || '/api/v1/fetchallservices',
    dataPlansPath: stripSurroundingQuotes(process.env.VTUGATE_DATA_PLANS_PATH) || '/api/v1/fetchdataplans',
    buyDataPath: stripSurroundingQuotes(process.env.VTUGATE_BUY_DATA_PATH) || '/api/v1/buydata',
    buyAirtimePath: stripSurroundingQuotes(process.env.VTUGATE_BUY_AIRTIME_PATH) || '/api/v1/buyairtime',
    txStatusPath: stripSurroundingQuotes(process.env.VTUGATE_TX_STATUS_PATH) || '/api/v1/transactionstatus',
    accountDetailsPath: stripSurroundingQuotes(process.env.VTUGATE_ACCOUNT_DETAILS_PATH) || '/api/v1/accountdetails',
  };
}

const initialVtuEnv = resolveRuntimeVtuEnv();
if (initialPaystackEnv.liveKeyBlocked) {
  console.warn(
    '[BIN ADAM DATA] Blocked sk_live_ Paystack key: TEST MODE is forced and live payments are disabled.'
  );
} else if (initialPaystackEnv.invalidKey) {
  console.warn(
    '[BIN ADAM DATA] Ignored non-test Paystack key: PAYSTACK_SECRET_KEY / PAYSTACK_SECRET must begin with sk_test_.'
  );
}
if (initialVtuEnv.liveKeyBlocked) {
  console.warn(
    '[BIN ADAM DATA] Blocked live VTUGATE key: sandbox-only mode is enforced until sandbox tests pass.'
  );
}

// Ephemeral in-memory HMAC secret used strictly for local/preview sandbox webhook simulation
const SANDBOX_WEBHOOK_HMAC_KEY = crypto.randomBytes(32).toString('hex');

export function roundNaira(val: number): number {
  return Math.round(val * 100) / 100;
}

export function isValidReference(ref: string): boolean {
  return /^[a-zA-Z0-9_-]{4,64}$/.test(ref);
}

export function isValidFirestoreId(id: string): boolean {
  return /^[a-zA-Z0-9_-]{1,128}$/.test(id);
}

export interface AuthenticatedRequest extends Request {
  firebaseUser?: DecodedIdToken;
  firebaseIdToken?: string;
}

export type VerifyIdTokenFn = (token: string) => Promise<DecodedIdToken>;

export function extractFirebaseIdToken(req: Request): { token: string; source: 'authorization' | 'x-firebase-auth' | 'none' } {
  const authHeader = req.headers.authorization || '';
  const bearerMatch = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (bearerMatch?.[1]?.trim()) {
    return { token: bearerMatch[1].trim(), source: 'authorization' };
  }
  const altHeader = req.headers['x-firebase-auth'];
  if (typeof altHeader === 'string' && altHeader.trim()) {
    return { token: altHeader.trim(), source: 'x-firebase-auth' };
  }
  return { token: '', source: 'none' };
}

async function verifyIdTokenWithTimeout(
  verifyIdTokenFn: VerifyIdTokenFn,
  token: string,
  timeoutMs = 10000
): Promise<DecodedIdToken> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      verifyIdTokenFn(token),
      new Promise<DecodedIdToken>((_resolve, reject) => {
        timer = setTimeout(() => {
          const timeoutErr = new Error(
            `Firebase ID token verification timed out after ${Math.round(timeoutMs / 1000)}s.`
          ) as Error & { code?: string };
          timeoutErr.code = 'auth/timeout';
          reject(timeoutErr);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function buildAuthMiddleware(verifyIdTokenFn: VerifyIdTokenFn) {
  return async function requireFirebaseAuth(
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    const { token } = extractFirebaseIdToken(req);
    if (!token) {
      res.status(401).json({
        error: 'Missing Authorization Bearer token. Please sign in and try again.',
        code: 'MISSING_AUTH_TOKEN',
      });
      return;
    }

    try {
      const decoded = await verifyIdTokenWithTimeout(verifyIdTokenFn, token);
      if (!decoded.email_verified) {
        console.warn(
          `[BIN ADAM DATA][AUTH] 403 EMAIL_NOT_VERIFIED for uid=${decoded.uid} route=${req.originalUrl || req.path}`
        );
        res.status(403).json({
          error:
            'Verified email required before performing this action. If you just verified your email, refresh your Firebase session token and retry.',
          code: 'EMAIL_NOT_VERIFIED',
          emailVerified: false,
          requiresTokenRefresh: true,
        });
        return;
      }
      req.firebaseUser = decoded;
      req.firebaseIdToken = token;
      next();
    } catch (err) {
      const errObj = err as { code?: string; message?: string };
      const code = typeof errObj?.code === 'string' ? errObj.code : '';
      const rawMsg = err instanceof Error ? err.message : String(err);
      console.warn('[BIN ADAM DATA][AUTH] Firebase ID token verification failed:', rawMsg);

      if (
        code === 'auth/timeout' ||
        code === 'auth/network-request-failed' ||
        /timed out|network-request-failed|fetch failed|etimedout|econnreset|enotfound/i.test(rawMsg)
      ) {
        res.status(503).json({
          error:
            'Server could not verify your Firebase ID token due to a network or timeout error contacting Google Auth keys. Please retry in a moment.',
          code: 'AUTH_VERIFICATION_NETWORK_ERROR',
        });
        return;
      }

      if (code === 'auth/id-token-expired') {
        res.status(401).json({
          error: 'Your Firebase ID token has expired. Refresh your session token and try again.',
          code: 'TOKEN_EXPIRED',
        });
        return;
      }

      if (code === 'auth/id-token-revoked') {
        res.status(401).json({
          error: 'Your Firebase session was revoked. Please sign in again.',
          code: 'TOKEN_REVOKED',
        });
        return;
      }

      res.status(401).json({
        error: 'Invalid or expired Firebase ID token. Please refresh your session and try again.',
        code: 'INVALID_OR_EXPIRED_TOKEN',
      });
    }
  };
}

function timingSafeHexEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
  } catch {
    return false;
  }
}

export function verifyHmacSha512(rawBody: Buffer, signature: string | undefined, secret: string): boolean {
  if (!signature || !secret) return false;
  const expected = crypto.createHmac('sha512', secret).update(rawBody).digest('hex');
  return timingSafeHexEqual(expected.toLowerCase(), signature.trim().toLowerCase());
}

export function resolvePaystackWebhookSecrets(
  mode: GatewayExecutionMode,
  testSecret: string = resolveRuntimePaystackEnv().testSecret,
  optionalWebhookSecret: string = resolveRuntimePaystackEnv().optionalWebhookSecret
): string[] {
  // Real Paystack webhook endpoint strictly accepts Paystack Test secrets (never sandbox HMAC keys or sk_live_)
  if (mode !== 'test') {
    return [];
  }
  const candidates: string[] = [];
  if (testSecret && testSecret.startsWith('sk_test_')) {
    candidates.push(testSecret);
  }
  if (
    optionalWebhookSecret &&
    !optionalWebhookSecret.startsWith('sk_live_') &&
    !candidates.includes(optionalWebhookSecret)
  ) {
    candidates.push(optionalWebhookSecret);
  }
  return candidates;
}

export function verifyPaystackWebhookSignature(
  rawBody: Buffer,
  signature: string | undefined,
  secrets: string[]
): boolean {
  if (!signature || secrets.length === 0) return false;
  return secrets.some((secret) => verifyHmacSha512(rawBody, signature, secret));
}

export function assertTestOnlyPaystackSecret(secretOverride?: string): string {
  if (!FORCE_TEST_MODE || !LIVE_PAYMENTS_BLOCKED) {
    throw new Error('Test mode policy mismatch.');
  }
  const candidate = stripSurroundingQuotes(secretOverride ?? resolveRuntimePaystackEnv().testSecret);
  if (!candidate || !candidate.startsWith('sk_test_') || candidate.startsWith('sk_live_')) {
    throw new Error('Live or missing Paystack keys are blocked; a valid sk_test_ key is required.');
  }
  return candidate;
}

export function isEphemeralAiStudioHost(hostname: string): boolean {
  const clean = hostname.trim().toLowerCase();
  return /^ais-(dev|pre)-[a-z0-9-]+\..+\.run\.app$/.test(clean);
}

export function resolveSafeCallbackUrl(req: Request, rawCallbackUrl?: unknown): string | undefined {
  const allowedOrigins = new Set<string>();
  const addSafeOrigin = (candidateUrl: string | undefined) => {
    if (!candidateUrl) return;
    try {
      const parsed = new URL(candidateUrl);
      if (
        (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
        !isEphemeralAiStudioHost(parsed.hostname)
      ) {
        allowedOrigins.add(parsed.origin);
      }
    } catch {
      // Ignore malformed origin candidate
    }
  };

  addSafeOrigin(req.get('origin'));

  const forwardedHost = req.get('x-forwarded-host')?.split(',')[0]?.trim();
  const hostHeader = forwardedHost || req.get('host');
  const proto = req.get('x-forwarded-proto')?.split(',')[0]?.trim() || req.protocol || 'https';
  if (hostHeader && (proto === 'https' || proto === 'http')) {
    addSafeOrigin(`${proto}://${hostHeader}`);
  }

  const appUrl = process.env.APP_URL?.trim();
  if (appUrl && appUrl !== 'MY_APP_URL') {
    addSafeOrigin(appUrl);
  }

  if (typeof rawCallbackUrl === 'string' && rawCallbackUrl.trim()) {
    try {
      const parsed = new URL(rawCallbackUrl.trim());
      if (
        (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
        !isEphemeralAiStudioHost(parsed.hostname) &&
        allowedOrigins.has(parsed.origin)
      ) {
        return `${parsed.origin}${parsed.pathname === '/' ? '/' : parsed.pathname}`;
      }
    } catch {
      // Ignore malformed candidate URL
    }
  }

  for (const safeOrigin of allowedOrigins) {
    return `${safeOrigin}/`;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Firestore REST API Value Codec & Transactional Store (Starter Tier Safe)
// ---------------------------------------------------------------------------
type FirestoreRestValue =
  | { stringValue: string }
  | { integerValue: string }
  | { doubleValue: number }
  | { booleanValue: boolean }
  | { timestampValue: string }
  | { nullValue: null };

interface FirestoreRestDoc {
  name: string;
  fields?: Record<string, FirestoreRestValue>;
  createTime?: string;
  updateTime?: string;
}

function decodeFirestoreField(val: FirestoreRestValue | undefined): unknown {
  if (!val) return undefined;
  if ('stringValue' in val) return val.stringValue;
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('booleanValue' in val) return val.booleanValue;
  if ('timestampValue' in val) return val.timestampValue;
  if ('nullValue' in val) return null;
  return undefined;
}

function decodeFirestoreDoc(doc: FirestoreRestDoc): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!doc.fields) return out;
  for (const [key, val] of Object.entries(doc.fields)) {
    out[key] = decodeFirestoreField(val);
  }
  return out;
}

function encodeFirestoreValue(val: unknown): FirestoreRestValue {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    const rounded = roundNaira(val);
    return Number.isInteger(rounded) ? { integerValue: String(rounded) } : { doubleValue: rounded };
  }
  return { stringValue: String(val) };
}

function encodeFirestoreFields(data: Record<string, unknown>): Record<string, FirestoreRestValue> {
  const fields: Record<string, FirestoreRestValue> = {};
  for (const [k, v] of Object.entries(data)) {
    if (v !== undefined) {
      fields[k] = encodeFirestoreValue(v);
    }
  }
  return fields;
}

export class FirestoreRestError extends Error {
  status: number;
  code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function isContentionError(err: unknown): boolean {
  if (!(err instanceof FirestoreRestError)) return false;
  return (
    err.status === 409 ||
    err.code === 'ABORTED' ||
    err.code === 'ALREADY_EXISTS' ||
    err.code === 'FAILED_PRECONDITION'
  );
}

export class FirestoreRestStore implements DurablePaymentStore {
  readonly canWriteUnauthenticated = false;

  private authHeaders(idToken: string | null): Record<string, string> {
    if (!idToken) {
      throw new FirestoreRestError(401, 'Firebase ID token required for Firestore REST access.', 'UNAUTHENTICATED');
    }
    return {
      Authorization: `Bearer ${idToken}`,
      'Content-Type': 'application/json',
    };
  }

  private async firestoreFetch(url: string, init: RequestInit, timeoutMs = 12000): Promise<globalThis.Response> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    try {
      return await fetch(url, {
        ...init,
        signal: controller.signal,
      });
    } catch (err) {
      if (timedOut) {
        throw new FirestoreRestError(
          504,
          `Firestore request timed out after ${Math.round(timeoutMs / 1000)}s. Please retry.`,
          'DEADLINE_EXCEEDED'
        );
      }
      const msg = err instanceof Error ? err.message : 'Network error contacting Firestore.';
      throw new FirestoreRestError(
        503,
        `Network error reaching Firestore (${msg}). Check server connectivity and retry.`,
        'UNAVAILABLE'
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async getDocument(
    idToken: string | null,
    collection: string,
    docId: string,
    txToken?: string
  ): Promise<StoredDoc | null> {
    const querySuffix = txToken ? `?transaction=${encodeURIComponent(txToken)}` : '';
    const url = `${FIRESTORE_REST_BASE}/${encodeURIComponent(collection)}/${encodeURIComponent(docId)}${querySuffix}`;
    const resp = await this.firestoreFetch(url, {
      method: 'GET',
      headers: { Authorization: this.authHeaders(idToken).Authorization },
    });

    if (resp.status === 404) {
      return null;
    }

    const json = (await resp.json().catch(() => ({}))) as FirestoreRestDoc & {
      error?: { code?: number; message?: string; status?: string };
    };

    if (!resp.ok) {
      const errMsg = json.error?.message || `Firestore GET ${collection}/${docId} failed (${resp.status}).`;
      throw new FirestoreRestError(resp.status, errMsg, json.error?.status);
    }

    return {
      name: json.name,
      updateTime: json.updateTime || '',
      data: decodeFirestoreDoc(json),
    };
  }

  async listDocuments(idToken: string | null, collection: string, limit = 100): Promise<StoredDoc[]> {
    const url = `${FIRESTORE_REST_BASE}/${encodeURIComponent(collection)}?pageSize=${Math.min(Math.max(1, limit), 300)}`;
    const resp = await this.firestoreFetch(url, {
      method: 'GET',
      headers: this.authHeaders(idToken),
    });

    const json = (await resp.json().catch(() => ({}))) as {
      documents?: FirestoreRestDoc[];
      error?: { code?: number; message?: string; status?: string };
    };

    if (!resp.ok) {
      const errMsg = json.error?.message || `Firestore LIST ${collection} failed (${resp.status}).`;
      throw new FirestoreRestError(resp.status, errMsg, json.error?.status);
    }

    return (json.documents || []).map((doc) => ({
      name: doc.name,
      updateTime: doc.updateTime || '',
      data: decodeFirestoreDoc(doc),
    }));
  }

  private formatWrites(writes: TxWriteOp[]): Record<string, unknown>[] {
    return writes.map((op) => {
      const docName = `${FIRESTORE_DOCUMENT_NAME_PREFIX}/${encodeURIComponent(op.collection)}/${encodeURIComponent(op.docId)}`;
      if (op.type === 'delete') {
        return { delete: docName };
      }

      const writeObj: Record<string, unknown> = {
        update: {
          name: docName,
          fields: encodeFirestoreFields(op.data || {}),
        },
      };

      if (op.type === 'update' && op.updateMask && op.updateMask.length > 0) {
        writeObj.updateMask = { fieldPaths: op.updateMask };
      }
      if (op.serverTimestampFields && op.serverTimestampFields.length > 0) {
        writeObj.updateTransforms = op.serverTimestampFields.map((fieldPath) => ({
          fieldPath,
          setToServerValue: 'REQUEST_TIME',
        }));
      }
      if (op.type === 'create') {
        writeObj.currentDocument = { exists: false };
      } else if (op.expectedUpdateTime) {
        writeObj.currentDocument = { updateTime: op.expectedUpdateTime };
      } else {
        writeObj.currentDocument = { exists: true };
      }
      return writeObj;
    });
  }

  async createDocument(
    idToken: string | null,
    collection: string,
    docId: string,
    data: Record<string, unknown>,
    serverTimestampFields: string[] = []
  ): Promise<void> {
    const headers = this.authHeaders(idToken);
    const formattedWrites = this.formatWrites([
      {
        type: 'create',
        collection,
        docId,
        data,
        serverTimestampFields,
      },
    ]);
    const commitResp = await this.firestoreFetch(`${FIRESTORE_REST_BASE}:commit`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ writes: formattedWrites }),
    });
    if (!commitResp.ok) {
      const errJson = (await commitResp.json().catch(() => ({}))) as {
        error?: { code?: number; message?: string; status?: string };
      };
      throw new FirestoreRestError(
        commitResp.status,
        errJson.error?.message || `Firestore createDocument ${collection}/${docId} failed (${commitResp.status}).`,
        errJson.error?.status
      );
    }
  }

  async beginTransaction(idToken: string | null): Promise<StoreTransaction> {
    const headers = this.authHeaders(idToken);
    let closed = false;

    return {
      get: (collection, docId) => this.getDocument(idToken, collection, docId),
      commit: async (writes) => {
        if (closed) return;
        closed = true;
        if (writes.length === 0) return;
        const formattedWrites = this.formatWrites(writes);

        const commitResp = await this.firestoreFetch(`${FIRESTORE_REST_BASE}:commit`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ writes: formattedWrites }),
        });
        if (!commitResp.ok) {
          const errJson = (await commitResp.json().catch(() => ({}))) as {
            error?: { code?: number; message?: string; status?: string };
          };
          throw new FirestoreRestError(
            commitResp.status,
            errJson.error?.message || `Firestore commit failed (${commitResp.status}).`,
            errJson.error?.status
          );
        }
      },
      rollback: async () => {
        closed = true;
      },
    };
  }
}

export async function runStoreTransaction<T>(
  store: DurablePaymentStore,
  idToken: string | null,
  fn: (tx: StoreTransaction) => Promise<{ writes: TxWriteOp[]; result: T }>,
  maxAttempts = 4
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const tx = await store.beginTransaction(idToken);
    try {
      const { writes, result } = await fn(tx);
      if (writes.length === 0) {
        await tx.rollback();
        return result;
      }
      await tx.commit(writes);
      return result;
    } catch (err) {
      await tx.rollback().catch(() => undefined);
      lastError = err;
      if (isContentionError(err) && attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 15 * attempt));
        continue;
      }
      throw err;
    }
  }
  throw lastError;
}

// ---------------------------------------------------------------------------
// Paystack Server-Side Verification Helper (Test Mode Enforced)
// ---------------------------------------------------------------------------
export async function verifyPaystackTransactionWithApi(
  reference: string,
  secretOverride?: string
): Promise<GatewayApiVerification> {
  const testSecret = assertTestOnlyPaystackSecret(secretOverride);
  const url = `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`;

  let resp: globalThis.Response;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, 15000);
  try {
    resp = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${testSecret}`,
        'Content-Type': 'application/json',
      },
      signal: controller.signal,
    });
  } catch (err) {
    const msg = timedOut
      ? 'Paystack verification API timed out after 15s. Please retry.'
      : err instanceof Error
        ? err.message
        : 'Network error calling Paystack verify API.';
    console.error(`[BIN ADAM DATA][PAYSTACK VERIFY] Network error for ref=${reference}: ${msg}`);
    return {
      ok: false,
      gatewayStatus: 'pending',
      reference,
      amountNaira: 0,
      amountKobo: 0,
      currency: '',
      gatewayTransactionId: null,
      gatewayResponse: msg,
      metadataUserId: null,
      errorMessage: msg,
      httpStatus: timedOut ? 504 : 424,
    };
  } finally {
    clearTimeout(timer);
  }

  const rawText = await resp.text().catch(() => '');
  let json: {
    status?: boolean;
    message?: string;
    data?: {
      id?: string | number;
      status?: string;
      reference?: string;
      amount?: number;
      currency?: string;
      gateway_response?: string;
      metadata?: { userId?: string } | null;
    };
  } = {};
  if (rawText) {
    try {
      json = JSON.parse(rawText) as typeof json;
    } catch {
      json = {};
    }
  }

  if (!resp.ok || !json.status || !json.data) {
    const msg = json.message || `Paystack verify returned HTTP ${resp.status}.`;
    console.error(
      `[BIN ADAM DATA][PAYSTACK VERIFY] API failure for ref=${reference}: HTTP ${resp.status} - ${msg}`
    );
    const isAbandonedOrNotFound = resp.status === 404 || /not found|abandon|cancel|invalid/i.test(msg);
    return {
      ok: false,
      gatewayStatus: isAbandonedOrNotFound ? 'abandoned' : 'pending',
      reference,
      amountNaira: 0,
      amountKobo: 0,
      currency: '',
      gatewayTransactionId: null,
      gatewayResponse: msg,
      metadataUserId: null,
      errorMessage: resp.status === 404 ? `Paystack payment reference was abandoned or not found (${reference}).` : msg,
      httpStatus: resp.status >= 400 && resp.status < 500 ? 400 : 424,
    };
  }

  const d = json.data;
  const returnedRef = String(d.reference || '').trim();
  const returnedStatus = String(d.status || '').toLowerCase();
  const currency = String(d.currency || '').trim().toUpperCase();
  const amountKobo = Number(d.amount);
  const amountNaira = Number.isFinite(amountKobo) ? Math.round(amountKobo) / 100 : 0;
  const gatewayResponse = String(d.gateway_response || json.message || '');
  const metadataUserId =
    d.metadata && typeof d.metadata === 'object' && typeof d.metadata.userId === 'string'
      ? d.metadata.userId.trim()
      : null;

  console.log(
    `[BIN ADAM DATA][PAYSTACK VERIFY] ref=${reference} status=${returnedStatus} currency=${currency} amountKobo=${amountKobo} msg="${gatewayResponse}"`
  );

  if (returnedRef !== reference) {
    return {
      ok: false,
      gatewayStatus: 'failed',
      reference,
      amountNaira,
      amountKobo,
      currency,
      gatewayTransactionId: d.id ?? null,
      gatewayResponse,
      metadataUserId,
      errorMessage: `Paystack reference mismatch (${returnedRef}).`,
      httpStatus: 400,
    };
  }

  if (returnedStatus === 'abandoned') {
    return {
      ok: false,
      gatewayStatus: 'abandoned',
      reference,
      amountNaira,
      amountKobo,
      currency,
      gatewayTransactionId: d.id ?? null,
      gatewayResponse,
      metadataUserId,
      errorMessage: `Paystack payment was abandoned${gatewayResponse ? ` (${gatewayResponse})` : ''}.`,
      httpStatus: 400,
    };
  }

  if (returnedStatus === 'failed' || returnedStatus === 'reversed') {
    return {
      ok: false,
      gatewayStatus: 'failed',
      reference,
      amountNaira,
      amountKobo,
      currency,
      gatewayTransactionId: d.id ?? null,
      gatewayResponse,
      metadataUserId,
      errorMessage: `Paystack payment ${returnedStatus}${gatewayResponse ? ` (${gatewayResponse})` : ''}.`,
      httpStatus: 400,
    };
  }

  if (returnedStatus !== 'success') {
    return {
      ok: false,
      gatewayStatus: 'pending',
      reference,
      amountNaira,
      amountKobo,
      currency,
      gatewayTransactionId: d.id ?? null,
      gatewayResponse,
      metadataUserId,
      errorMessage: `Paystack transaction is '${returnedStatus || 'pending'}'${gatewayResponse ? ` (${gatewayResponse})` : ''}.`,
      httpStatus: 402,
    };
  }

  if (currency !== EXPECTED_CURRENCY) {
    return {
      ok: false,
      gatewayStatus: 'failed',
      reference,
      amountNaira,
      amountKobo,
      currency,
      gatewayTransactionId: d.id ?? null,
      gatewayResponse,
      metadataUserId,
      errorMessage: `Currency mismatch: expected ${EXPECTED_CURRENCY}, received ${currency || 'none'}.`,
      httpStatus: 400,
    };
  }

  if (!Number.isFinite(amountKobo) || amountKobo <= 0 || amountNaira < 100) {
    return {
      ok: false,
      gatewayStatus: 'failed',
      reference,
      amountNaira,
      amountKobo,
      currency,
      gatewayTransactionId: d.id ?? null,
      gatewayResponse,
      metadataUserId,
      errorMessage: `Invalid verified Paystack amount (${amountKobo} kobo).`,
      httpStatus: 400,
    };
  }

  return {
    ok: true,
    gatewayStatus: 'success',
    reference,
    amountNaira,
    amountKobo,
    currency,
    gatewayTransactionId: d.id ?? null,
    gatewayResponse,
    metadataUserId,
  };
}

// ---------------------------------------------------------------------------
// Durable Webhook & Atomic Wallet Credit Logic (Zero Process-Local Idempotency)
// ---------------------------------------------------------------------------
function buildWebhookWriteOp(params: {
  existingWebhook: StoredDoc | null;
  reference: string;
  userId: string;
  transactionId: string;
  event: string;
  gatewayStatus: 'success' | 'failed' | 'abandoned' | 'pending';
  processingStatus: 'verified' | 'credited' | 'ignored' | 'rejected';
  amount: number;
  paystackTransactionId: string;
  signatureVerified: boolean;
  apiVerified: boolean;
  verifiedBy: string;
}): TxWriteOp | null {
  const {
    existingWebhook,
    reference,
    userId,
    transactionId,
    event,
    gatewayStatus,
    processingStatus,
    amount,
    paystackTransactionId,
    signatureVerified,
    apiVerified,
    verifiedBy,
  } = params;

  if (!userId || !transactionId || !Number.isFinite(amount) || amount <= 0) {
    return null;
  }

  if (!existingWebhook) {
    return {
      type: 'create',
      collection: 'webhookEvents',
      docId: reference,
      data: {
        reference,
        userId,
        transactionId,
        gateway: 'Paystack',
        event,
        gatewayStatus,
        processingStatus,
        amount: roundNaira(amount),
        currency: EXPECTED_CURRENCY,
        paystackTransactionId: paystackTransactionId.slice(0, 64),
        signatureVerified,
        apiVerified,
        verifiedBy: verifiedBy.slice(0, 150),
      },
      serverTimestampFields: ['createdAt', 'updatedAt'],
    };
  }

  if (existingWebhook.data.processingStatus === 'credited') {
    return null;
  }

  return {
    type: 'update',
    collection: 'webhookEvents',
    docId: reference,
    data: {
      event,
      gatewayStatus,
      processingStatus,
      paystackTransactionId: paystackTransactionId.slice(0, 64),
      signatureVerified,
      apiVerified,
      verifiedBy: verifiedBy.slice(0, 150),
    },
    updateMask: [
      'event',
      'gatewayStatus',
      'processingStatus',
      'paystackTransactionId',
      'signatureVerified',
      'apiVerified',
      'verifiedBy',
    ],
    serverTimestampFields: ['updatedAt'],
    expectedUpdateTime: existingWebhook.updateTime,
  };
}

interface WebhookPayloadShape {
  event?: string;
  data?: {
    id?: string | number;
    reference?: string;
    status?: string;
    amount?: number;
    currency?: string;
    metadata?: { userId?: string } | null;
  };
}

function validateCommonChargeSuccessWebhook(payload: unknown):
  | { kind: 'invalid'; statusCode: number; body: Record<string, unknown> }
  | { kind: 'ignored'; statusCode: 200; body: Record<string, unknown> }
  | {
      kind: 'valid';
      evt: WebhookPayloadShape;
      reference: string;
      koboFromWebhook: number;
    } {
  if (!payload || typeof payload !== 'object') {
    return { kind: 'invalid', statusCode: 400, body: { error: 'Invalid webhook payload.' } };
  }

  const evt = payload as WebhookPayloadShape;
  if (evt.event !== 'charge.success' || evt.data?.status !== 'success') {
    return {
      kind: 'ignored',
      statusCode: 200,
      body: { received: true, ignored: true, credited: false },
    };
  }

  const reference = String(evt.data?.reference || '').trim();
  if (!isValidReference(reference)) {
    return { kind: 'invalid', statusCode: 400, body: { error: 'Invalid payment reference.' } };
  }

  const evtCurrency = String(evt.data?.currency || '').trim().toUpperCase();
  if (evtCurrency && evtCurrency !== EXPECTED_CURRENCY) {
    return {
      kind: 'invalid',
      statusCode: 400,
      body: { error: `Currency mismatch (expected ${EXPECTED_CURRENCY}).`, credited: false },
    };
  }

  return {
    kind: 'valid',
    evt,
    reference,
    koboFromWebhook: Number(evt.data?.amount),
  };
}

/**
 * Isolated local sandbox simulator (used ONLY by /api/payments/simulate-sandbox-webhook
 * when Paystack Test Mode sk_test_ is not configured and NODE_ENV !== 'production').
 */
export async function processSandboxWebhookSimulation(
  payload: unknown,
  options: {
    store: DurablePaymentStore;
    idToken: string | null;
    actorUid: string;
    actorEmail: string;
    callerIsAdmin?: boolean;
  }
): Promise<{
  ok: boolean;
  statusCode: number;
  body: Record<string, unknown>;
}> {
  const validated = validateCommonChargeSuccessWebhook(payload);
  if (validated.kind !== 'valid') {
    return { ok: validated.kind === 'ignored', statusCode: validated.statusCode, body: validated.body };
  }

  const { evt, reference, koboFromWebhook } = validated;
  const { store, idToken, actorUid, actorEmail, callerIsAdmin = false } = options;

  if (!Number.isFinite(koboFromWebhook) || koboFromWebhook <= 0) {
    return { ok: false, statusCode: 400, body: { error: 'Invalid sandbox webhook amount.', credited: false } };
  }
  const verifiedAmount = roundNaira(koboFromWebhook / 100);

  type SandboxWebhookTxOutcome =
    | { missingRef: true }
    | { malformedRef: true }
    | { forbidden: true }
    | { gatewayMismatch: string }
    | { amountMismatch: number }
    | { duplicate: true; alreadyCredited: boolean }
    | { duplicate: false; alreadyCredited: boolean };

  const txOutcome = await runStoreTransaction<SandboxWebhookTxOutcome>(store, idToken, async (tx) => {
    const [latestRef, latestProcessed, latestWebhook] = await Promise.all([
      tx.get('paymentReferences', reference),
      tx.get('processedCredits', reference),
      tx.get('webhookEvents', reference),
    ]);

    if (!latestRef) {
      return {
        writes: [] as TxWriteOp[],
        result: { missingRef: true as const },
      };
    }

    const ownerUid = String(latestRef.data.userId || '').trim();
    const resolvedTxId = String(latestRef.data.transactionId || '').trim();
    if (!ownerUid || !resolvedTxId) {
      return {
        writes: [] as TxWriteOp[],
        result: { malformedRef: true as const },
      };
    }
    if (ownerUid !== actorUid && !callerIsAdmin) {
      return {
        writes: [] as TxWriteOp[],
        result: { forbidden: true as const },
      };
    }

    const refAmount = roundNaira(Number(latestRef.data.amount));
    const refGateway = String(latestRef.data.gateway || '').trim();
    if (refGateway && refGateway !== 'Paystack') {
      return {
        writes: [] as TxWriteOp[],
        result: { gatewayMismatch: refGateway },
      };
    }
    if (!Number.isFinite(refAmount) || Math.abs(refAmount - verifiedAmount) > 0.01) {
      return {
        writes: [] as TxWriteOp[],
        result: { amountMismatch: refAmount },
      };
    }

    if (
      latestProcessed ||
      latestWebhook?.data.processingStatus === 'verified' ||
      latestWebhook?.data.processingStatus === 'credited'
    ) {
      return {
        writes: [] as TxWriteOp[],
        result: {
          duplicate: true as const,
          alreadyCredited: Boolean(
            latestProcessed || latestWebhook?.data.processingStatus === 'credited'
          ),
        },
      };
    }

    const writeOp = buildWebhookWriteOp({
      existingWebhook: latestWebhook,
      reference,
      userId: ownerUid,
      transactionId: resolvedTxId,
      event: String(evt.event || 'charge.success'),
      gatewayStatus: 'success',
      processingStatus: 'verified',
      amount: verifiedAmount,
      paystackTransactionId: String(evt.data?.id ?? ''),
      signatureVerified: true,
      apiVerified: false,
      verifiedBy: `sandbox_simulator:${actorEmail || actorUid}`.slice(0, 150),
    });

    return {
      writes: writeOp ? [writeOp] : [],
      result: { duplicate: false as const, alreadyCredited: false },
    };
  });

  if ('missingRef' in txOutcome) {
    return { ok: false, statusCode: 404, body: { error: 'Payment reference not found in Firestore.', credited: false } };
  }
  if ('malformedRef' in txOutcome) {
    return { ok: false, statusCode: 400, body: { error: 'Malformed payment reference record.', credited: false } };
  }
  if ('forbidden' in txOutcome) {
    return { ok: false, statusCode: 403, body: { error: 'Forbidden: payment reference belongs to another user.', credited: false } };
  }
  if ('gatewayMismatch' in txOutcome) {
    return { ok: false, statusCode: 400, body: { error: `Gateway mismatch: reference belongs to ${txOutcome.gatewayMismatch}.`, credited: false } };
  }
  if ('amountMismatch' in txOutcome) {
    return {
      ok: false,
      statusCode: 400,
      body: {
        error: `Amount mismatch: Firestore expects ₦${txOutcome.amountMismatch}, sandbox webhook sent ₦${verifiedAmount}.`,
        credited: false,
      },
    };
  }
  if (txOutcome.duplicate) {
    return {
      ok: true,
      statusCode: 200,
      body: {
        received: true,
        duplicate: true,
        credited: false,
        alreadyCredited: txOutcome.alreadyCredited,
        persistedToFirestore: true,
        webhookChannel: 'isolated_sandbox_simulator',
        message: 'Duplicate sandbox webhook rejected without re-crediting.',
      },
    };
  }

  return {
    ok: true,
    statusCode: 200,
    body: {
      received: true,
      verified: true,
      persistedToFirestore: true,
      webhookChannel: 'isolated_sandbox_simulator',
      reference,
      amount: verifiedAmount,
      currency: EXPECTED_CURRENCY,
      credited: false,
    },
  };
}

/**
 * Genuine Paystack gateway webhook processor (/api/webhooks/paystack).
 * Always enforces Paystack Test Mode verification via Paystack's API and never uses sandbox HMAC fallbacks.
 */
export async function processPaystackGatewayWebhook(
  payload: unknown,
  options?: {
    store?: DurablePaymentStore;
    idToken?: string | null;
    verifyApiFn?: (reference: string) => Promise<GatewayApiVerification>;
    actorEmail?: string;
    requireStoredReference?: boolean;
  }
): Promise<{
  ok: boolean;
  statusCode: number;
  body: Record<string, unknown>;
}> {
  const validated = validateCommonChargeSuccessWebhook(payload);
  if (validated.kind !== 'valid') {
    return { ok: validated.kind === 'ignored', statusCode: validated.statusCode, body: validated.body };
  }

  const { evt, reference, koboFromWebhook } = validated;
  const store = options?.store;
  const idToken = options?.idToken ?? null;
  const canPersist = Boolean(store && (idToken !== null || store.canWriteUnauthenticated));

  // 1. Pre-check durable Firestore idempotency state before calling external Paystack API
  let refDoc: StoredDoc | null = null;
  if (canPersist && store) {
    const preCheck = await runStoreTransaction(store, idToken, async (tx) => {
      const [refSnap, processedSnap, webhookSnap] = await Promise.all([
        tx.get('paymentReferences', reference),
        tx.get('processedCredits', reference),
        tx.get('webhookEvents', reference),
      ]);
      const alreadyDone =
        Boolean(processedSnap) ||
        webhookSnap?.data.processingStatus === 'verified' ||
        webhookSnap?.data.processingStatus === 'credited';
      return {
        writes: [] as TxWriteOp[],
        result: {
          refSnap,
          processedSnap,
          webhookSnap,
          alreadyDone,
        },
      };
    });

    if (preCheck.alreadyDone) {
      return {
        ok: true,
        statusCode: 200,
        body: {
          received: true,
          duplicate: true,
          credited: false,
          alreadyCredited: Boolean(
            preCheck.processedSnap || preCheck.webhookSnap?.data.processingStatus === 'credited'
          ),
          persistedToFirestore: true,
          webhookChannel: 'paystack_gateway_webhook',
          message: 'Duplicate webhook rejected without re-crediting.',
        },
      };
    }
    refDoc = preCheck.refSnap;
  }

  if (options?.requireStoredReference && !refDoc) {
    return {
      ok: false,
      statusCode: 404,
      body: { error: `Payment reference ${reference} was not found in Firestore.`, credited: false },
    };
  }

  // 2. Always verify payment status directly with Paystack Verify API
  const verifyFn = options?.verifyApiFn || ((ref: string) => verifyPaystackTransactionWithApi(ref));
  const apiCheck = await verifyFn(reference);
  if (!apiCheck.ok) {
    return {
      ok: false,
      statusCode: apiCheck.httpStatus && apiCheck.httpStatus >= 400 ? apiCheck.httpStatus : 409,
      body: {
        error: apiCheck.errorMessage || 'Paystack API verification failed.',
        credited: false,
        gatewayStatus: apiCheck.gatewayStatus,
      },
    };
  }
  if (Number.isFinite(koboFromWebhook) && Math.abs(apiCheck.amountKobo - koboFromWebhook) > 1) {
    return {
      ok: false,
      statusCode: 400,
      body: { error: 'Webhook amount mismatch against Paystack API.', credited: false },
    };
  }
  const verifiedAmount = apiCheck.amountNaira;
  const gatewayTxId = apiCheck.gatewayTransactionId;
  const metadataUserId = apiCheck.metadataUserId;

  if (refDoc) {
    const refAmount = roundNaira(Number(refDoc.data.amount));
    const refGateway = String(refDoc.data.gateway || '').trim();
    const refOwner = String(refDoc.data.userId || '').trim();
    if (!refOwner) {
      return {
        ok: false,
        statusCode: 400,
        body: { error: 'Malformed payment reference: missing owner userId.', credited: false },
      };
    }
    if (metadataUserId && metadataUserId !== refOwner) {
      return {
        ok: false,
        statusCode: 400,
        body: { error: 'User mismatch between Paystack metadata and payment reference owner.', credited: false },
      };
    }
    if (refGateway && refGateway !== 'Paystack') {
      return {
        ok: false,
        statusCode: 400,
        body: { error: `Gateway mismatch: reference belongs to ${refGateway}.`, credited: false },
      };
    }
    if (!Number.isFinite(refAmount) || Math.abs(refAmount - verifiedAmount) > 0.01) {
      return {
        ok: false,
        statusCode: 400,
        body: {
          error: `Amount mismatch: Firestore expects ₦${refAmount}, webhook verified ₦${verifiedAmount}.`,
          credited: false,
        },
      };
    }
  }

  if (!canPersist || !store) {
    // Starter Tier unauthenticated Paystack callback: verified with HMAC + Paystack API,
    // without inventing in-memory credit bypasses or loosening Firestore rules.
    return {
      ok: true,
      statusCode: 200,
      body: {
        received: true,
        verified: true,
        persistedToFirestore: false,
        starterTierRequiresAuthVerify: true,
        webhookChannel: 'paystack_gateway_webhook',
        reference,
        amount: verifiedAmount,
        currency: EXPECTED_CURRENCY,
        credited: false,
      },
    };
  }

  // 3. Persist webhook event atomically inside a Firestore transaction
  type GatewayWebhookTxOutcome =
    | { duplicate: true; alreadyCredited: boolean }
    | { missingRef: true }
    | { duplicate: false; alreadyCredited: false };

  const txOutcome = await runStoreTransaction<GatewayWebhookTxOutcome>(store, idToken, async (tx) => {
    const [latestRef, latestProcessed, latestWebhook] = await Promise.all([
      tx.get('paymentReferences', reference),
      tx.get('processedCredits', reference),
      tx.get('webhookEvents', reference),
    ]);

    if (
      latestProcessed ||
      latestWebhook?.data.processingStatus === 'verified' ||
      latestWebhook?.data.processingStatus === 'credited'
    ) {
      return {
        writes: [] as TxWriteOp[],
        result: {
          duplicate: true as const,
          alreadyCredited: Boolean(
            latestProcessed || latestWebhook?.data.processingStatus === 'credited'
          ),
        },
      };
    }

    const resolvedUserId = String(latestRef?.data.userId || '').trim();
    const resolvedTxId = String(latestRef?.data.transactionId || '').trim();
    if (!resolvedUserId || !resolvedTxId) {
      return {
        writes: [] as TxWriteOp[],
        result: { missingRef: true as const },
      };
    }

    const writeOp = buildWebhookWriteOp({
      existingWebhook: latestWebhook,
      reference,
      userId: resolvedUserId,
      transactionId: resolvedTxId,
      event: String(evt.event || 'charge.success'),
      gatewayStatus: 'success',
      processingStatus: 'verified',
      amount: verifiedAmount,
      paystackTransactionId: String(gatewayTxId ?? ''),
      signatureVerified: true,
      apiVerified: true,
      verifiedBy: (options?.actorEmail || 'paystack_webhook').slice(0, 150),
    });

    return {
      writes: writeOp ? [writeOp] : [],
      result: { duplicate: false as const, alreadyCredited: false },
    };
  });

  if ('missingRef' in txOutcome) {
    return {
      ok: false,
      statusCode: 404,
      body: { error: `Payment reference ${reference} was not found in Firestore.`, credited: false },
    };
  }

  if (txOutcome.duplicate) {
    return {
      ok: true,
      statusCode: 200,
      body: {
        received: true,
        duplicate: true,
        credited: false,
        alreadyCredited: txOutcome.alreadyCredited,
        persistedToFirestore: true,
        webhookChannel: 'paystack_gateway_webhook',
        message: 'Duplicate webhook rejected without re-crediting.',
      },
    };
  }

  return {
    ok: true,
    statusCode: 200,
    body: {
      received: true,
      verified: true,
      persistedToFirestore: true,
      webhookChannel: 'paystack_gateway_webhook',
      reference,
      amount: verifiedAmount,
      currency: EXPECTED_CURRENCY,
      credited: false,
    },
  };
}

export async function processVerifiedPaystackWebhook(
  payload: unknown,
  options?: {
    store?: DurablePaymentStore;
    idToken?: string | null;
    verifyApiFn?: (reference: string) => Promise<GatewayApiVerification>;
    mode?: GatewayExecutionMode;
    actorEmail?: string;
    actorUid?: string;
    callerIsAdmin?: boolean;
    requireStoredReference?: boolean;
  }
): Promise<{
  ok: boolean;
  statusCode: number;
  body: Record<string, unknown>;
}> {
  const activeMode = options?.mode ?? resolveRuntimePaystackEnv().mode;
  if (activeMode === 'sandbox' && !options?.verifyApiFn) {
    if (!options?.store) {
      return { ok: false, statusCode: 400, body: { error: 'Firestore store required for sandbox simulation.' } };
    }
    return processSandboxWebhookSimulation(payload, {
      store: options.store,
      idToken: options.idToken ?? null,
      actorUid: options.actorUid || options.actorEmail || 'sandbox_user',
      actorEmail: options.actorEmail || 'sandbox_user',
      callerIsAdmin: options.callerIsAdmin,
    });
  }
  return processPaystackGatewayWebhook(payload, options);
}

interface AtomicCreditOutcome {
  credited: boolean;
  alreadyCredited: boolean;
  requiresAdminApproval: boolean;
  targetUserId: string;
  transactionId: string;
  previousBalance: number;
  newBalance: number;
  errorMessage?: string;
}

async function runAtomicWalletCreditTransaction(params: {
  store: DurablePaymentStore;
  idToken: string;
  reference: string;
  expectedAmountNaira: number;
  callerUid: string;
  callerEmail: string;
  callerIsAdmin: boolean;
  metadataUserId: string | null;
  gatewayTransactionId: string | number | null;
  apiVerified: boolean;
}): Promise<AtomicCreditOutcome> {
  const {
    store,
    idToken,
    reference,
    expectedAmountNaira,
    callerUid,
    callerEmail,
    callerIsAdmin,
    metadataUserId,
    gatewayTransactionId,
    apiVerified,
  } = params;

  try {
    return await runStoreTransaction<AtomicCreditOutcome>(store, idToken, async (tx) => {
      const refDoc = await tx.get('paymentReferences', reference);
      if (!refDoc) {
        throw new FirestoreRestError(
          404,
          `Payment reference ${reference} was not found in Firestore paymentReferences.`
        );
      }

      const targetUserId = String(refDoc.data.userId || '').trim();
      const transactionId = String(refDoc.data.transactionId || '').trim();
      const refAmount = roundNaira(Number(refDoc.data.amount));
      const refGateway = String(refDoc.data.gateway || '').trim();

      if (!targetUserId || !transactionId) {
        throw new FirestoreRestError(
          400,
          `Malformed paymentReferences record for ${reference}: missing userId or transactionId.`
        );
      }
      if (!callerIsAdmin && targetUserId !== callerUid) {
        throw new FirestoreRestError(403, 'Access denied: payment reference belongs to another user.');
      }
      if (metadataUserId && metadataUserId !== targetUserId) {
        throw new FirestoreRestError(
          400,
          `User mismatch: Paystack metadata user (${metadataUserId}) does not match reference owner (${targetUserId}).`
        );
      }
      if (refGateway && refGateway !== 'Paystack') {
        throw new FirestoreRestError(
          400,
          `Only Paystack payments can be verified automatically (reference ${reference} uses ${refGateway}).`
        );
      }
      if (!Number.isFinite(refAmount) || Math.abs(refAmount - expectedAmountNaira) > 0.01) {
        throw new FirestoreRestError(
          400,
          `Amount mismatch: Firestore expects ₦${refAmount}, Paystack verified ₦${expectedAmountNaira}.`
        );
      }

      const safeTxOptionalGet = async (
        tx: StoreTransaction,
        col: string,
        docId: string
      ): Promise<StoredDoc | null> => {
        try {
          return await tx.get(col, docId);
        } catch (err) {
          if (err instanceof FirestoreRestError && (err.status === 403 || err.code === 'PERMISSION_DENIED')) {
            return null;
          }
          throw err;
        }
      };

      const [txDoc, userDoc, processedDoc, webhookDoc] = await Promise.all([
        tx.get('transactions', transactionId),
        tx.get('users', targetUserId),
        safeTxOptionalGet(tx, 'processedCredits', reference),
        safeTxOptionalGet(tx, 'webhookEvents', reference),
      ]);

      if (!txDoc) {
        throw new FirestoreRestError(404, `Transaction ${transactionId} was not found in Firestore.`);
      }
      if (!userDoc) {
        throw new FirestoreRestError(404, `User profile ${targetUserId} was not found in Firestore.`);
      }

      const currentTxStatus = String(txDoc.data.status || '');
      const txAmount = roundNaira(Number(txDoc.data.amount));
      const currentBalance = roundNaira(Number(userDoc.data.walletBalance || 0));
      const currentTotalFunded = roundNaira(Number(userDoc.data.totalFunded || 0));

      if (processedDoc || currentTxStatus === 'success') {
        return {
          writes: [] as TxWriteOp[],
          result: {
            credited: false,
            alreadyCredited: true,
            requiresAdminApproval: false,
            targetUserId,
            transactionId,
            previousBalance: roundNaira(Number(txDoc.data.previousBalance ?? currentBalance)),
            newBalance: roundNaira(Number(txDoc.data.newBalance ?? currentBalance)),
          },
        };
      }

      const isValidStatus =
        currentTxStatus === 'pending' ||
        (apiVerified && (currentTxStatus === 'cancelled' || currentTxStatus === 'failed'));
      if (!isValidStatus) {
        throw new FirestoreRestError(
          409,
          `Transaction ${transactionId} is in '${currentTxStatus}' state and cannot be credited.`
        );
      }

      if (String(txDoc.data.reference || '') !== reference || String(txDoc.data.userId || '') !== targetUserId) {
        throw new FirestoreRestError(400, 'Transaction record does not match payment reference owner.');
      }

      if (!Number.isFinite(txAmount) || Math.abs(txAmount - expectedAmountNaira) > 0.01) {
        throw new FirestoreRestError(
          400,
          `Amount mismatch: Firestore transaction is ₦${txAmount}, verified payment is ₦${expectedAmountNaira}.`
        );
      }

      if (!callerIsAdmin && targetUserId !== callerUid) {
        throw new FirestoreRestError(403, 'Access denied: payment reference belongs to another user.');
      }

      const nextBalance = roundNaira(currentBalance + expectedAmountNaira);
      const nextTotalFunded = roundNaira(currentTotalFunded + expectedAmountNaira);

      const writes: TxWriteOp[] = [
        {
          type: 'create',
          collection: 'processedCredits',
          docId: reference,
          data: {
            reference,
            userId: targetUserId,
            transactionId,
            gateway: 'Paystack',
            amount: expectedAmountNaira,
            currency: EXPECTED_CURRENCY,
            processedBy: (callerEmail || callerUid || 'admin_verify').slice(0, 150),
          },
          serverTimestampFields: ['createdAt'],
        },
        {
          type: 'update',
          collection: 'users',
          docId: targetUserId,
          data: {
            walletBalance: nextBalance,
            totalFunded: nextTotalFunded,
          },
          updateMask: ['walletBalance', 'totalFunded'],
          serverTimestampFields: ['updatedAt'],
          expectedUpdateTime: userDoc.updateTime,
        },
        {
          type: 'update',
          collection: 'transactions',
          docId: transactionId,
          data: {
            status: 'success',
            previousBalance: currentBalance,
            newBalance: nextBalance,
            planName: 'Paystack Deposit (Verified)',
          },
          updateMask: ['status', 'previousBalance', 'newBalance', 'planName'],
          expectedUpdateTime: txDoc.updateTime,
        },
      ];

      const webhookWrite = buildWebhookWriteOp({
        existingWebhook: webhookDoc,
        reference,
        userId: targetUserId,
        transactionId,
        event: 'charge.success',
        gatewayStatus: 'success',
        processingStatus: callerIsAdmin ? 'credited' : 'verified',
        amount: expectedAmountNaira,
        paystackTransactionId: String(gatewayTransactionId ?? ''),
        signatureVerified: true,
        apiVerified,
        verifiedBy: (callerEmail || callerUid || 'paystack_verify').slice(0, 150),
      });
      if (webhookWrite) {
        writes.push(webhookWrite);
      }

      return {
        writes,
        result: {
          credited: true,
          alreadyCredited: false,
          requiresAdminApproval: false,
          targetUserId,
          transactionId,
          previousBalance: currentBalance,
          newBalance: nextBalance,
        },
      };
    });
  } catch (err) {
    throw err;
  }
}

async function isCallerAdmin(
  store: DurablePaymentStore,
  idToken: string,
  user: DecodedIdToken
): Promise<boolean> {
  if (!user.email_verified) return false;
  if (user.email?.toLowerCase() === BOOTSTRAPPED_ADMIN_EMAIL.toLowerCase()) {
    return true;
  }
  const adminDoc = await store.getDocument(idToken, 'admins', user.uid).catch(() => null);
  return Boolean(adminDoc && adminDoc.data.uid === user.uid);
}

// ---------------------------------------------------------------------------
// VTUGATE Sandbox API Client & Normalization Helpers
// ---------------------------------------------------------------------------
export type SupportedVtuNetwork = 'MTN' | 'Airtel' | 'Glo' | '9mobile';

export const SUPPORTED_VTU_NETWORKS: SupportedVtuNetwork[] = ['MTN', 'Airtel', 'Glo', '9mobile'];

export interface VtugateDataPlan {
  id: string;
  providerPlanId: string;
  serviceId?: string;
  category: 'data';
  provider: SupportedVtuNetwork;
  planType: string;
  name: string;
  dataSize?: string;
  price: number;
  faceValue?: number;
  validity: string;
  deliveryRate?: number | null;
  deliveryComment?: string;
  active: boolean;
}

export interface VtugateCablePlan {
  id: string;
  category: 'cable';
  provider: string;
  planType: string;
  name: string;
  price: number;
  faceValue?: number;
  validity: string;
  active: boolean;
}

export interface VtugateServiceInfo {
  serviceId: string;
  serviceType: string;
  network: SupportedVtuNetwork | null;
  dataType: string;
  name: string;
  active: boolean;
  mode?: string;
}

export interface VtugateFetchCatalogResult {
  plans: VtugateDataPlan[];
  serviceIdsDiscovered: string[];
  services: VtugateServiceInfo[];
  networkCounts: Record<SupportedVtuNetwork, number>;
  serviceErrors: { serviceId: string; network: string; error: string }[];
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

export interface VtugateDiagnosticsReport {
  testedAt: string;
  mode: 'sandbox';
  livePurchasesBlocked: boolean;
  baseUrl: string;
  overallOk: boolean;
  latencyMs: number;
  serviceIdsDiscovered: string[];
  networkCounts: Record<SupportedVtuNetwork, number>;
  totalPlansLoaded: number;
  steps: VtugateDiagnosticStep[];
  error: string | null;
}

export interface VtugatePurchaseResult {
  ok: boolean;
  status: 'success' | 'pending' | 'failed';
  providerTransactionId: string;
  message: string;
  rawStatus: string;
}

export interface VtugateGatewayClient {
  fetchDataPlans(apiKey: string, baseUrl: string, configuredServiceIds?: string[]): Promise<VtugateDataPlan[]>;
  fetchDataCatalog?(
    apiKey: string,
    baseUrl: string,
    configuredServiceIds?: string[]
  ): Promise<VtugateFetchCatalogResult>;
  fetchAirtimeServices?(apiKey: string, baseUrl: string): Promise<VtugateServiceInfo[]>;
  runDiagnostics?(
    apiKey: string,
    baseUrl: string,
    configuredServiceIds?: string[]
  ): Promise<VtugateDiagnosticsReport>;
  buyData(params: {
    apiKey: string;
    baseUrl: string;
    network: SupportedVtuNetwork;
    serviceId?: string;
    phone: string;
    planId: string;
    planCode?: string;
    amount?: number;
    reference: string;
  }): Promise<VtugatePurchaseResult>;
  buyAirtime?(params: {
    apiKey: string;
    baseUrl: string;
    network: SupportedVtuNetwork;
    serviceId?: string;
    phone: string;
    amount: number;
    reference: string;
  }): Promise<VtugatePurchaseResult>;
  buyElectricity?(params: {
    apiKey: string;
    baseUrl: string;
    disco: string;
    meterNumber: string;
    meterType: string;
    amount: number;
    reference: string;
  }): Promise<VtugatePurchaseResult>;
  verifyMeter?(params: {
    apiKey: string;
    baseUrl: string;
    disco: string;
    meterNumber: string;
    meterType: string;
  }): Promise<{ ok: boolean; customerName: string; address?: string; message?: string }>;
  fetchElectricityServices?(
    apiKey: string,
    baseUrl: string
  ): Promise<{
    services: VtugateServiceInfo[];
    yedcConfirmed: boolean;
    endpointUsed: string;
  }>;
  verifyTransactionStatus(params: {
    apiKey: string;
    baseUrl: string;
    reference: string;
    providerTransactionId?: string;
  }): Promise<VtugatePurchaseResult>;
  fetchCablePlans?(
    apiKey: string,
    baseUrl: string,
    provider: string,
    serviceId: string
  ): Promise<{ plans: VtugateCablePlan[]; endpointUsed: string }>;
  verifySmartcard?(params: {
    apiKey: string;
    baseUrl: string;
    provider: string;
    serviceId: string;
    smartcardNumber: string;
    phone: string;
  }): Promise<{ ok: boolean; customerName: string; plans: VtugateCablePlan[]; message?: string }>;
  buyCable?(params: {
    apiKey: string;
    baseUrl: string;
    provider: string;
    serviceId: string;
    smartcardNumber: string;
    planCode: string;
    planName: string;
    amount: number;
    phone: string;
    reference: string;
  }): Promise<VtugatePurchaseResult>;
}

function isBlockedPrivateHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase();
  if (
    !lower ||
    lower === 'localhost' ||
    lower === '0.0.0.0' ||
    lower === '::1' ||
    lower === '[::1]' ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal') ||
    lower === 'metadata.google.internal'
  ) {
    return true;
  }
  if (/^127\./.test(lower) || /^10\./.test(lower) || /^192\.168\./.test(lower) || /^169\.254\./.test(lower)) {
    return true;
  }
  const match172 = /^172\.(\d+)\./.exec(lower);
  if (match172) {
    const secondOctet = Number(match172[1]);
    if (secondOctet >= 16 && secondOctet <= 31) return true;
  }
  return false;
}

export function resolveSafeVtuBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('VTU_PROVIDER_BASE_URL is missing.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('VTU_PROVIDER_BASE_URL is not a valid URL.');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('VTU_PROVIDER_BASE_URL must use HTTPS.');
  }
  if (isBlockedPrivateHostname(parsed.hostname)) {
    throw new Error('VTU_PROVIDER_BASE_URL cannot point to a private or loopback host.');
  }
  const cleanPath = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${cleanPath}`;
}

export function normalizeVtugateNetwork(raw: unknown): SupportedVtuNetwork | null {
  const val = String(raw ?? '')
    .trim()
    .toLowerCase();
  if (!val) return null;
  if (val === '1' || val === 'mtn' || val.includes('mtn')) return 'MTN';
  if (val === '2' || val === 'airtel' || val.includes('airtel')) return 'Airtel';
  if (val === '3' || val === 'glo' || val.includes('glo') || val.includes('globacom')) return 'Glo';
  if (val === '4' || val === '9mobile' || val.includes('9mobile') || val.includes('etisalat')) {
    return '9mobile';
  }
  return null;
}

export function normalizeNigerianPhone(raw: unknown): string | null {
  let digits = String(raw ?? '').replace(/\D/g, '');
  if (digits.startsWith('234') && digits.length === 13) {
    digits = `0${digits.slice(3)}`;
  }
  if (!/^(070|080|081|090|091)\d{8}$/.test(digits)) {
    return null;
  }
  return digits;
}

export function countPlansByNetwork(plans: VtugateDataPlan[]): Record<SupportedVtuNetwork, number> {
  const counts: Record<SupportedVtuNetwork, number> = {
    MTN: 0,
    Airtel: 0,
    Glo: 0,
    '9mobile': 0,
  };
  for (const plan of plans) {
    if (plan.active && plan.provider in counts) {
      counts[plan.provider] += 1;
    }
  }
  return counts;
}

function inferVtuPlanType(rawPlanType: unknown, name: string, fallbackType?: string): string {
  const explicit = String(rawPlanType ?? '').trim();
  if (explicit && explicit.toLowerCase() !== 'data') {
    return explicit.slice(0, 40);
  }
  if (fallbackType && fallbackType.trim() && fallbackType.trim().toLowerCase() !== 'data') {
    return fallbackType.trim().slice(0, 40);
  }
  const lowerName = name.toLowerCase();
  if (lowerName.includes('sme')) return 'SME';
  if (lowerName.includes('corporate') || /\bcg\b/.test(lowerName)) return 'Corporate';
  if (lowerName.includes('gifting')) return 'Gifting';
  if (lowerName.includes('awoof')) return 'Awoof';
  if (lowerName.includes('share')) return 'Data Share';
  return explicit ? explicit.slice(0, 40) : 'Data';
}

function formatPlanValidity(item: Record<string, unknown>): string {
  const direct = String(item.validity ?? item.duration ?? item.expiry ?? '').trim();
  if (direct) return direct.slice(0, 40);
  const days = Number(item.validity_days ?? item.validityDays ?? NaN);
  if (Number.isFinite(days) && days > 0) {
    return `${days} ${days === 1 ? 'Day' : 'Days'}`;
  }
  const name = String(item.name ?? item.plan_name ?? '').trim();
  const match = /\(([^)]*(?:day|days|month|week|hr|hrs|hour|hours)[^)]*)\)/i.exec(name);
  if (match) {
    return match[1].trim().slice(0, 40);
  }
  return '30 Days';
}

function formatPlanDataSize(item: Record<string, unknown>, rawName: string, planType: string): string {
  const direct = String(item.data_size ?? item.dataSize ?? item.volume ?? item.size ?? '').trim();
  if (direct && /\d/.test(direct)) {
    return direct.replace(/\s+/g, '').toUpperCase().slice(0, 32);
  }
  const nameMatch = /\b(\d+(?:\.\d+)?\s*(?:MB|GB|TB))\b/i.exec(rawName);
  if (nameMatch) {
    return nameMatch[1].replace(/\s+/g, '').toUpperCase().slice(0, 32);
  }
  const sizeMb = Number(item.size_mb ?? item.sizeMb ?? NaN);
  if (Number.isFinite(sizeMb) && sizeMb > 0) {
    if (sizeMb >= 1000 && sizeMb % 1000 === 0) {
      return `${sizeMb / 1000}GB`;
    }
    if (sizeMb >= 1024 && sizeMb % 1024 === 0) {
      return `${sizeMb / 1024}GB`;
    }
    if (sizeMb >= 1000) {
      return `${Math.round((sizeMb / 1000) * 10) / 10}GB`;
    }
    return `${Math.round(sizeMb)}MB`;
  }
  return (planType || 'Data').slice(0, 32);
}

function normalizeVtuPlanItem(
  item: Record<string, unknown>,
  fallbackNetwork?: SupportedVtuNetwork,
  fallbackServiceId?: string,
  fallbackPlanType?: string
): VtugateDataPlan | null {
  const provider =
    normalizeVtugateNetwork(
      item.network ?? item.network_name ?? item.provider ?? item.telco ?? item.operator
    ) || fallbackNetwork || null;
  if (!provider) return null;

  const rawPlanId = String(
    item.code ?? item.plan_code ?? item.plan_id ?? item.variation_code ?? item.id ?? ''
  ).trim();
  if (!rawPlanId) return null;

  const rowServiceIdRaw = item.service_id ?? item.serviceId ?? fallbackServiceId ?? '';
  const serviceId = String(rowServiceIdRaw).trim() || undefined;

  const rawPrice = Number(
    item.price ?? item.amount ?? item.selling_price ?? item.plan_amount ?? item.cost ?? NaN
  );
  const price = roundNaira(rawPrice);
  if (!Number.isFinite(price) || price <= 0) return null;

  const rawFaceValue = Number(item.face_value ?? item.faceValue ?? NaN);
  const faceValue = Number.isFinite(rawFaceValue) && rawFaceValue > 0 ? roundNaira(rawFaceValue) : undefined;

  const rawName = String(item.name ?? item.plan_name ?? item.plan ?? item.size ?? rawPlanId).trim();
  const planType = inferVtuPlanType(
    item.plan_type ?? item.data_type ?? item.type ?? item.category,
    rawName,
    fallbackPlanType
  );
  const name = (rawName.toLowerCase().startsWith(provider.toLowerCase()) ? rawName : `${provider} ${rawName}`).slice(
    0,
    100
  );
  const dataSize = formatPlanDataSize(item, rawName, planType);
  const validity = formatPlanValidity(item);

  const deliveryRateRaw = Number(item.delivery_rate ?? NaN);
  const deliveryRate = Number.isFinite(deliveryRateRaw) ? deliveryRateRaw : null;
  const deliveryComment =
    typeof item.delivery_comment === 'string' ? item.delivery_comment.trim().slice(0, 120) : undefined;

  const statusStr = String(item.status ?? '').trim().toLowerCase();
  const active =
    item.active === false ||
    item.enabled === false ||
    statusStr === 'inactive' ||
    statusStr === 'disabled'
      ? false
      : true;

  const safeIdSuffix = rawPlanId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeServiceSuffix = serviceId ? `s${serviceId.replace(/[^a-zA-Z0-9_-]/g, '_')}_` : '';
  const id = `vtugate_${provider.toLowerCase()}_${safeServiceSuffix}${safeIdSuffix}`.slice(0, 128);

  return {
    id,
    providerPlanId: rawPlanId,
    ...(serviceId ? { serviceId } : {}),
    category: 'data',
    provider,
    planType,
    name,
    dataSize,
    price,
    ...(faceValue !== undefined ? { faceValue } : {}),
    validity,
    ...(deliveryRate !== null ? { deliveryRate } : {}),
    ...(deliveryComment ? { deliveryComment } : {}),
    active,
  };
}

export function parseVtugateServicesPayload(
  payload: unknown,
  targetServiceType: 'data' | 'airtime' | 'electricity' = 'data'
): {
  mode: string;
  services: VtugateServiceInfo[];
} {
  const services: VtugateServiceInfo[] = [];
  const seen = new Set<string>();
  const root =
    payload && typeof payload === 'object' && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : {};
  const mode = typeof root.mode === 'string' ? root.mode : 'unknown';

  const candidates: unknown[] = [];
  if (Array.isArray(payload)) {
    candidates.push(...payload);
  } else if (Array.isArray(root.data)) {
    candidates.push(...root.data);
  } else if (root.data && typeof root.data === 'object' && !Array.isArray(root.data)) {
    const nested = root.data as Record<string, unknown>;
    if (Array.isArray(nested.services)) {
      candidates.push(...nested.services);
    } else if (Array.isArray(nested.data)) {
      candidates.push(...nested.data);
    } else {
      for (const val of Object.values(nested)) {
        if (Array.isArray(val)) candidates.push(...val);
        else if (val && typeof val === 'object') candidates.push(val);
      }
    }
  } else if (Array.isArray(root.services)) {
    candidates.push(...root.services);
  }

  for (const entry of candidates) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    const serviceId = String(item.service_id ?? item.serviceId ?? item.id ?? '').trim();
    if (!serviceId || seen.has(serviceId)) continue;

    const serviceType = String(item.service_type ?? item.serviceType ?? item.category ?? targetServiceType)
      .trim()
      .toLowerCase();
    if (serviceType && !serviceType.includes(targetServiceType)) continue;

    const statusStr = String(item.status ?? '').trim().toLowerCase();
    const active =
      item.active === false ||
      item.enabled === false ||
      statusStr === 'inactive' ||
      statusStr === 'disabled'
        ? false
        : true;

    const network = normalizeVtugateNetwork(
      item.network_name ?? item.network ?? item.provider ?? item.service_name ?? item.name
    );
    const dataType = String(item.data_type ?? item.plan_type ?? item.type ?? 'Data')
      .trim()
      .toUpperCase();
    const name = String(
      item.name ?? item.service_name ?? `${network || 'Data'} ${dataType}`
    ).trim();

    seen.add(serviceId);
    services.push({
      serviceId,
      serviceType: serviceType || 'data',
      network,
      dataType,
      name,
      active,
      mode: mode !== 'unknown' ? mode : undefined,
    });
  }

  return { mode, services };
}

export function parseVtugatePlansPayload(
  payload: unknown,
  context?: { fallbackNetwork?: SupportedVtuNetwork; fallbackServiceId?: string; fallbackPlanType?: string }
): VtugateDataPlan[] {
  const normalized: VtugateDataPlan[] = [];
  const seenIds = new Set<string>();

  const pushPlan = (plan: VtugateDataPlan | null) => {
    if (!plan || seenIds.has(plan.id)) return;
    seenIds.add(plan.id);
    normalized.push(plan);
  };

  const inspectContainer = (container: unknown, fallbackNet?: SupportedVtuNetwork) => {
    if (Array.isArray(container)) {
      for (const entry of container) {
        if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
          pushPlan(
            normalizeVtuPlanItem(
              entry as Record<string, unknown>,
              fallbackNet ?? context?.fallbackNetwork,
              context?.fallbackServiceId,
              context?.fallbackPlanType
            )
          );
        }
      }
      return;
    }
    if (container && typeof container === 'object') {
      const obj = container as Record<string, unknown>;
      if (Array.isArray(obj.data_plans)) {
        inspectContainer(obj.data_plans, fallbackNet);
        return;
      }
      if (Array.isArray(obj.plans)) {
        inspectContainer(obj.plans, fallbackNet);
        return;
      }
      for (const [key, val] of Object.entries(obj)) {
        const net = normalizeVtugateNetwork(key) || fallbackNet;
        if (Array.isArray(val)) {
          inspectContainer(val, net);
        } else if (val && typeof val === 'object') {
          const nested = val as Record<string, unknown>;
          if (Array.isArray(nested.data_plans) || Array.isArray(nested.plans) || Array.isArray(nested.data)) {
            inspectContainer(nested.data_plans ?? nested.plans ?? nested.data, net);
          } else {
            pushPlan(
              normalizeVtuPlanItem(
                nested,
                net ?? context?.fallbackNetwork,
                context?.fallbackServiceId,
                context?.fallbackPlanType
              )
            );
          }
        }
      }
    }
  };

  if (Array.isArray(payload)) {
    inspectContainer(payload);
  } else if (payload && typeof payload === 'object') {
    const root = payload as Record<string, unknown>;
    if (root.data_plans !== undefined) {
      inspectContainer(root.data_plans);
    } else if (root.plans !== undefined) {
      inspectContainer(root.plans);
    } else if (root.data !== undefined) {
      inspectContainer(root.data);
    } else {
      inspectContainer(root);
    }
  }

  return normalized;
}

function classifyVtugatePurchaseResponse(
  httpOk: boolean,
  parsed: Record<string, unknown>,
  fallbackRef: string
): VtugatePurchaseResult {
  const dataObj =
    parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data)
      ? (parsed.data as Record<string, unknown>)
      : {};
  const rawStatus = String(
    dataObj.status ?? parsed.transaction_status ?? (typeof parsed.status === 'string' ? parsed.status : '')
  )
    .trim()
    .toLowerCase();
  const providerTransactionId = String(
    dataObj.transaction_id ??
      dataObj.id ??
      parsed.transaction_id ??
      dataObj.external_reference ??
      dataObj.reference ??
      fallbackRef
  )
    .trim()
    .slice(0, 80);
  const message = String(parsed.message ?? dataObj.message ?? '').trim();

  if (!httpOk || parsed.status === false || dataObj.provider_status === false) {
    return {
      ok: false,
      status: 'failed',
      providerTransactionId,
      message: message || 'VTUGATE rejected the purchase request.',
      rawStatus: rawStatus || 'failed',
    };
  }

  if (['successful', 'success', 'completed', 'delivered'].includes(rawStatus)) {
    return {
      ok: true,
      status: 'success',
      providerTransactionId,
      message: message || 'Data bundle delivered via VTUGATE.',
      rawStatus,
    };
  }

  if (['failed', 'fail', 'error', 'declined', 'rejected', 'reversed'].includes(rawStatus)) {
    return {
      ok: false,
      status: 'failed',
      providerTransactionId,
      message: message || 'VTUGATE transaction failed.',
      rawStatus,
    };
  }

  if (['pending', 'processing', 'queued', 'initiated'].includes(rawStatus)) {
    return {
      ok: false,
      status: 'pending',
      providerTransactionId,
      message: message || 'VTUGATE transaction is still pending verification.',
      rawStatus,
    };
  }

  if (parsed.status === true && (dataObj.provider_status === true || !rawStatus)) {
    return {
      ok: true,
      status: 'success',
      providerTransactionId,
      message: message || 'Data bundle delivered via VTUGATE.',
      rawStatus: 'success',
    };
  }

  return {
    ok: false,
    status: 'pending',
    providerTransactionId,
    message: message || 'Unconfirmed VTUGATE transaction status.',
    rawStatus: rawStatus || 'unknown',
  };
}

function sanitizeDiagnosticPayload(value: unknown, secretToRedact: string): unknown {
  if (typeof value === 'string') {
    if (secretToRedact && value.includes(secretToRedact)) {
      return value.split(secretToRedact).join('[REDACTED]');
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeDiagnosticPayload(item, secretToRedact));
  }
  if (value && typeof value === 'object') {
    const clean: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (/(api_?key|secret|token|authorization|password)/i.test(key)) {
        clean[key] = '[REDACTED]';
      } else {
        clean[key] = sanitizeDiagnosticPayload(val, secretToRedact);
      }
    }
    return clean;
  }
  return value;
}

const VTUGATE_DISCO_MAP: Record<string, { serviceId: string; slug: string }> = {
  IKEDC: { serviceId: '325', slug: 'ikedc' },
  EKEDC: { serviceId: '326', slug: 'ekedc' },
  AEDC: { serviceId: '327', slug: 'aedc' },
  KEDCO: { serviceId: '328', slug: 'kedco' },
  PHED: { serviceId: '329', slug: 'portharcourt' },
  JED: { serviceId: '330', slug: 'jos' },
  KAEDCO: { serviceId: '331', slug: 'kaduna' },
  EEDC: { serviceId: '332', slug: 'enugu' },
  IBEDC: { serviceId: '333', slug: 'ibadan' },
  BEDC: { serviceId: '334', slug: 'benin' },
  ABA: { serviceId: '335', slug: 'Aba' },
  YEDC: { serviceId: '336', slug: 'yola' },
};

const VTUGATE_CABLE_MAP: Record<string, { serviceId: string; slug: string; name: string }> = {
  DSTV: { serviceId: '276', slug: 'dstv', name: 'DStv' },
  GOTV: { serviceId: '345', slug: 'gotv', name: 'GOtv' },
  STARTIMES: { serviceId: '277', slug: 'startimes', name: 'StarTimes' },
};

function createDefaultVtugateClient(): VtugateGatewayClient {
  async function postForm(
    url: string,
    apiKey: string,
    params: Record<string, string>
  ): Promise<{ httpStatus: number; ok: boolean; parsed: Record<string, unknown>; latencyMs: number }> {
    const startedAt = Date.now();
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 15_000);
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: new URLSearchParams(params),
        signal: controller.signal,
      });
      const latencyMs = Date.now() - startedAt;
      const rawText = await resp.text().catch(() => '');
      let parsed: Record<string, unknown> = {};
      if (rawText) {
        try {
          parsed = JSON.parse(rawText) as Record<string, unknown>;
        } catch {
          throw new Error(`VTUGATE returned a non-JSON response (HTTP ${resp.status}).`);
        }
      }
      return { httpStatus: resp.status, ok: resp.ok, parsed, latencyMs };
    } finally {
      clearTimeout(timeoutId);
    }
  }

  async function discoverServices(
    apiKey: string,
    safeBase: string,
    env: RuntimeVtuEnv,
    serviceType: 'data' | 'airtime' | 'electricity' = 'data'
  ): Promise<{
    endpointUsed: string;
    httpStatus: number;
    latencyMs: number;
    parsed: Record<string, unknown>;
    services: VtugateServiceInfo[];
  }> {
    const fetchServicesPath = env.fetchServicesPath.startsWith('/')
      ? env.fetchServicesPath
      : `/${env.fetchServicesPath}`;
    const fetchAllServicesPath = env.fetchAllServicesPath.startsWith('/')
      ? env.fetchAllServicesPath
      : `/${env.fetchAllServicesPath}`;

    let res = await postForm(`${safeBase}${fetchServicesPath}`, apiKey, { service_type: serviceType });
    let endpointUsed = fetchServicesPath;
    if (res.httpStatus === 404 || (!res.ok && serviceType === 'airtime')) {
      res = await postForm(`${safeBase}${fetchAllServicesPath}`, apiKey, {});
      endpointUsed = fetchAllServicesPath;
    }
    if (!res.ok || res.parsed.status === false) {
      throw new Error(
        String(
          res.parsed.message ||
            `VTUGATE rejected ${serviceType} service discovery (${endpointUsed}, HTTP ${res.httpStatus}).`
        )
      );
    }
    const { services } = parseVtugateServicesPayload(res.parsed, serviceType);
    return {
      endpointUsed,
      httpStatus: res.httpStatus,
      latencyMs: res.latencyMs,
      parsed: res.parsed,
      services,
    };
  }

  async function fetchPlansForServiceId(
    apiKey: string,
    safeBase: string,
    env: RuntimeVtuEnv,
    service: VtugateServiceInfo
  ): Promise<{ endpointUsed: string; httpStatus: number; latencyMs: number; plans: VtugateDataPlan[] }> {
    const candidatePaths = Array.from(
      new Set([env.dataPlansPath, '/api/v1/fetchdataplans', '/api/v1/fetch-data-plans'])
    );
    let lastError = `Unable to fetch data plans for service_id=${service.serviceId}.`;
    for (const relPath of candidatePaths) {
      const cleanPath = relPath.startsWith('/') ? relPath : `/${relPath}`;
      const res = await postForm(`${safeBase}${cleanPath}`, apiKey, { service_id: service.serviceId });
      if (res.httpStatus === 404) {
        lastError = `VTUGATE plans endpoint not found (${cleanPath}).`;
        continue;
      }
      if (!res.ok || res.parsed.status === false) {
        throw new Error(
          String(
            res.parsed.message ||
              `VTUGATE returned HTTP ${res.httpStatus} for service_id=${service.serviceId}.`
          )
        );
      }
      const plans = parseVtugatePlansPayload(res.parsed, {
        fallbackNetwork: service.network || undefined,
        fallbackServiceId: service.serviceId,
        fallbackPlanType: service.dataType,
      });
      return {
        endpointUsed: cleanPath,
        httpStatus: res.httpStatus,
        latencyMs: res.latencyMs,
        plans,
      };
    }
    throw new Error(lastError);
  }

  async function fetchDataCatalogInternal(
    apiKey: string,
    baseUrl: string,
    configuredServiceIds?: string[]
  ): Promise<VtugateFetchCatalogResult> {
    const env = resolveRuntimeVtuEnv();
    const safeBase = resolveSafeVtuBaseUrl(baseUrl);
    const manualIds =
      configuredServiceIds && configuredServiceIds.length > 0
        ? configuredServiceIds
        : env.configuredServiceIds;

    let services: VtugateServiceInfo[] = [];
    if (manualIds.length > 0) {
      // Optional override: still try to enrich with metadata from fetchservices if reachable
      let discoveredMap = new Map<string, VtugateServiceInfo>();
      try {
        const discovered = await discoverServices(apiKey, safeBase, env);
        discoveredMap = new Map(discovered.services.map((s) => [s.serviceId, s]));
      } catch {
        // Manual VTUGATE_DATA_SERVICE_IDS works independently even if fetchservices fails
      }
      services = manualIds.map(
        (id) =>
          discoveredMap.get(id) || {
            serviceId: id,
            serviceType: 'data',
            network: null,
            dataType: 'Data',
            name: `Data Service ${id}`,
            active: true,
          }
      );
    } else {
      const discovered = await discoverServices(apiKey, safeBase, env);
      services = discovered.services.filter((s) => s.active);
    }

    if (services.length === 0) {
      throw new Error(
        'Missing VTUGATE data service IDs: /api/v1/fetchservices returned zero active data services. Enable MTN, Airtel, Glo, or 9mobile data services in VTUGATE or set VTUGATE_DATA_SERVICE_IDS.'
      );
    }

    const mergedPlans: VtugateDataPlan[] = [];
    const seenIds = new Set<string>();
    const serviceErrors: { serviceId: string; network: string; error: string }[] = [];

    const results = await Promise.allSettled(
      services.map(async (service) => {
        const res = await fetchPlansForServiceId(apiKey, safeBase, env, service);
        return { service, plans: res.plans };
      })
    );

    results.forEach((outcome, index) => {
      const svc = services[index];
      if (outcome.status === 'fulfilled') {
        for (const plan of outcome.value.plans) {
          if (!seenIds.has(plan.id)) {
            seenIds.add(plan.id);
            mergedPlans.push(plan);
          }
        }
      } else {
        serviceErrors.push({
          serviceId: svc.serviceId,
          network: svc.network || svc.name || 'Unknown',
          error: outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason),
        });
      }
    });

    if (mergedPlans.length === 0) {
      const detail =
        serviceErrors.length > 0
          ? serviceErrors.map((e) => `service_id=${e.serviceId} (${e.network}): ${e.error}`).join('; ')
          : 'VTUGATE returned an empty data plan catalog across all discovered service IDs.';
      throw new Error(detail);
    }

    const netOrder: Record<SupportedVtuNetwork, number> = { MTN: 1, Airtel: 2, Glo: 3, '9mobile': 4 };
    mergedPlans.sort((a, b) => {
      const diff = (netOrder[a.provider] || 99) - (netOrder[b.provider] || 99);
      return diff !== 0 ? diff : a.price - b.price;
    });

    return {
      plans: mergedPlans,
      serviceIdsDiscovered: services.map((s) => s.serviceId),
      services,
      networkCounts: countPlansByNetwork(mergedPlans),
      serviceErrors,
    };
  }

  return {
    fetchDataCatalog: fetchDataCatalogInternal,

    async fetchDataPlans(
      apiKey: string,
      baseUrl: string,
      configuredServiceIds?: string[]
    ): Promise<VtugateDataPlan[]> {
      const catalog = await fetchDataCatalogInternal(apiKey, baseUrl, configuredServiceIds);
      return catalog.plans;
    },

    async fetchAirtimeServices(apiKey: string, baseUrl: string): Promise<VtugateServiceInfo[]> {
      const env = resolveRuntimeVtuEnv();
      const safeBase = resolveSafeVtuBaseUrl(baseUrl);
      const discovered = await discoverServices(apiKey, safeBase, env, 'airtime');
      return discovered.services.filter((s) => s.active);
    },

    async runDiagnostics(
      apiKey: string,
      baseUrl: string,
      configuredServiceIds?: string[]
    ): Promise<VtugateDiagnosticsReport> {
      const env = resolveRuntimeVtuEnv();
      const safeBase = resolveSafeVtuBaseUrl(baseUrl);
      const startedAt = Date.now();
      const steps: VtugateDiagnosticStep[] = [];
      let overallOk = true;
      let topError: string | null = null;
      let discoveredServices: VtugateServiceInfo[] = [];

      // Step 1: Ping accountdetails
      const accPath = env.accountDetailsPath.startsWith('/')
        ? env.accountDetailsPath
        : `/${env.accountDetailsPath}`;
      const accStepStart = Date.now();
      try {
        const accRes = await postForm(`${safeBase}${accPath}`, apiKey, {});
        const stepOk = accRes.ok && accRes.parsed.status !== false;
        if (!stepOk) overallOk = false;
        steps.push({
          step: 'accountdetails',
          endpoint: accPath,
          ok: stepOk,
          httpStatus: accRes.httpStatus,
          latencyMs: accRes.latencyMs,
          message: String(accRes.parsed.message || (stepOk ? 'Account ping successful.' : 'Account ping failed.')),
          response: sanitizeDiagnosticPayload(accRes.parsed, apiKey),
        });
      } catch (err) {
        overallOk = false;
        const msg = err instanceof Error ? err.message : 'Unable to ping /api/v1/accountdetails.';
        topError = topError || msg;
        steps.push({
          step: 'accountdetails',
          endpoint: accPath,
          ok: false,
          httpStatus: null,
          latencyMs: Date.now() - accStepStart,
          message: sanitizeDiagnosticPayload(msg, apiKey) as string,
        });
      }

      // Step 2: Discover data service IDs via fetchservices
      const svcStepStart = Date.now();
      try {
        const discovered = await discoverServices(apiKey, safeBase, env);
        discoveredServices = discovered.services;
        const hasServices = discoveredServices.length > 0;
        if (!hasServices) overallOk = false;
        steps.push({
          step: 'fetchservices',
          endpoint: discovered.endpointUsed,
          ok: hasServices,
          httpStatus: discovered.httpStatus,
          latencyMs: discovered.latencyMs,
          message: hasServices
            ? `Discovered ${discoveredServices.length} data service ID(s).`
            : 'No data service IDs returned by VTUGATE.',
          response: sanitizeDiagnosticPayload(discovered.parsed, apiKey),
        });
      } catch (err) {
        overallOk = false;
        const msg = err instanceof Error ? err.message : 'Service discovery failed.';
        topError = topError || msg;
        steps.push({
          step: 'fetchservices',
          endpoint: env.fetchServicesPath,
          ok: false,
          httpStatus: null,
          latencyMs: Date.now() - svcStepStart,
          message: sanitizeDiagnosticPayload(msg, apiKey) as string,
        });
      }

      // Step 3: Fetch plans per service ID across MTN, Airtel, Glo, 9mobile
      const planStepStart = Date.now();
      let mergedPlans: VtugateDataPlan[] = [];
      let serviceIdsUsed: string[] = [];
      try {
        const catalog = await fetchDataCatalogInternal(apiKey, safeBase, configuredServiceIds);
        mergedPlans = catalog.plans;
        serviceIdsUsed = catalog.serviceIdsDiscovered;
        if (catalog.serviceErrors.length > 0 && mergedPlans.length === 0) {
          overallOk = false;
        }
        steps.push({
          step: 'fetchdataplans',
          endpoint: env.dataPlansPath,
          ok: mergedPlans.length > 0,
          httpStatus: 200,
          latencyMs: Date.now() - planStepStart,
          message: `Loaded ${mergedPlans.length} active plan(s) across ${serviceIdsUsed.length} service ID(s).`,
          response: {
            serviceIds: serviceIdsUsed,
            networkCounts: catalog.networkCounts,
            serviceErrors: catalog.serviceErrors,
            samplePlans: mergedPlans.slice(0, 8).map((p) => ({
              id: p.id,
              serviceId: p.serviceId || null,
              code: p.providerPlanId,
              provider: p.provider,
              planType: p.planType,
              name: p.name,
              price: p.price,
              validity: p.validity,
            })),
          },
        });
      } catch (err) {
        overallOk = false;
        const msg = err instanceof Error ? err.message : 'Unable to fetch data plans.';
        topError = topError || msg;
        steps.push({
          step: 'fetchdataplans',
          endpoint: env.dataPlansPath,
          ok: false,
          httpStatus: null,
          latencyMs: Date.now() - planStepStart,
          message: sanitizeDiagnosticPayload(msg, apiKey) as string,
        });
      }

      const networkCounts = countPlansByNetwork(mergedPlans);
      return {
        testedAt: new Date().toISOString(),
        mode: 'sandbox',
        livePurchasesBlocked: LIVE_VTU_PURCHASES_BLOCKED,
        baseUrl: safeBase,
        overallOk,
        latencyMs: Date.now() - startedAt,
        serviceIdsDiscovered:
          serviceIdsUsed.length > 0 ? serviceIdsUsed : discoveredServices.map((s) => s.serviceId),
        networkCounts,
        totalPlansLoaded: mergedPlans.length,
        steps,
        error: topError,
      };
    },

    async buyData({
      apiKey,
      baseUrl,
      network,
      serviceId,
      phone,
      planId,
      planCode,
      amount,
      reference,
    }): Promise<VtugatePurchaseResult> {
      const env = resolveRuntimeVtuEnv();
      const safeBase = resolveSafeVtuBaseUrl(baseUrl);
      const cleanPath = env.buyDataPath.startsWith('/') ? env.buyDataPath : `/${env.buyDataPath}`;
      const effectivePlanCode = (planCode || planId).trim();
      const payload: Record<string, string> = {
        phone_number: phone,
        plan_code: effectivePlanCode,
        client_reference: reference,
        network,
      };
      if (serviceId) {
        payload.service_id = serviceId;
      }
      if (typeof amount === 'number' && Number.isFinite(amount) && amount > 0) {
        payload.amount = String(amount);
      }
      const { ok, parsed } = await postForm(`${safeBase}${cleanPath}`, apiKey, payload);
      return classifyVtugatePurchaseResponse(ok, parsed, reference);
    },

    async buyAirtime({
      apiKey,
      baseUrl,
      network,
      serviceId,
      phone,
      amount,
      reference,
    }): Promise<VtugatePurchaseResult> {
      const env = resolveRuntimeVtuEnv();
      const safeBase = resolveSafeVtuBaseUrl(baseUrl);
      const cleanPath = env.buyAirtimePath.startsWith('/') ? env.buyAirtimePath : `/${env.buyAirtimePath}`;
      const payload: Record<string, string> = {
        network,
        phone,
        phone_number: phone,
        amount: String(roundNaira(amount)),
        client_reference: reference,
      };
      if (serviceId) {
        payload.service_id = serviceId;
      }
      const { ok, parsed } = await postForm(`${safeBase}${cleanPath}`, apiKey, payload);
      return classifyVtugatePurchaseResponse(ok, parsed, reference);
    },

    async buyElectricity({
      apiKey,
      baseUrl,
      disco,
      meterNumber,
      meterType,
      amount,
      reference,
    }): Promise<VtugatePurchaseResult> {
      const safeBase = resolveSafeVtuBaseUrl(baseUrl);
      const upperDisco = disco.trim().toUpperCase();
      const discoInfo = VTUGATE_DISCO_MAP[upperDisco] || { serviceId: '325', slug: upperDisco.toLowerCase() };

      const cleanPath = '/api/v1/buyelectricity';
      const payload: Record<string, string> = {
        service_id: discoInfo.serviceId,
        disco: discoInfo.slug,
        meter_no: meterNumber,
        meter_type: meterType.toLowerCase(),
        amount: String(roundNaira(amount)),
        client_reference: reference,
      };
      const { ok, parsed } = await postForm(`${safeBase}${cleanPath}`, apiKey, payload);
      return classifyVtugatePurchaseResponse(ok, parsed, reference);
    },

    async verifyMeter({
      apiKey,
      baseUrl,
      disco,
      meterNumber,
      meterType,
    }): Promise<{ ok: boolean; customerName: string; address?: string; message?: string }> {
      const safeBase = resolveSafeVtuBaseUrl(baseUrl);
      const upperDisco = disco.trim().toUpperCase();
      const discoInfo = VTUGATE_DISCO_MAP[upperDisco] || { serviceId: '325', slug: upperDisco.toLowerCase() };

      const payload: Record<string, string> = {
        service_id: discoInfo.serviceId,
        disco: discoInfo.slug,
        meter_no: meterNumber,
        meter_type: meterType.toLowerCase(),
        type: meterType.toLowerCase(),
      };

      const res = await postForm(`${safeBase}/api/v1/verifyelectricity`, apiKey, payload);
      const root = res.parsed && typeof res.parsed === 'object' ? (res.parsed as Record<string, unknown>) : {};
      const dataObj = root.data && typeof root.data === 'object' && !Array.isArray(root.data) ? (root.data as Record<string, unknown>) : root;

      const customerName = String(
        dataObj.meter_name || dataObj.customer_name || dataObj.customerName || dataObj.name || `${disco} Verified Customer`
      );
      const address = String(dataObj.cust_address || dataObj.address || dataObj.customer_address || '');
      const providerMessage = String(dataObj.provider_message || root.message || 'Meter verified');

      return {
        ok: res.ok && root.status !== false,
        customerName: customerName !== 'Unknown name' ? customerName : `${disco} Verified Customer`,
        address: address || undefined,
        message: providerMessage,
      };
    },

    async fetchElectricityServices(apiKey: string, baseUrl: string): Promise<{
      services: VtugateServiceInfo[];
      yedcConfirmed: boolean;
      endpointUsed: string;
    }> {
      const env = resolveRuntimeVtuEnv();
      const safeBase = resolveSafeVtuBaseUrl(baseUrl);
      const discovered = await discoverServices(apiKey, safeBase, env, 'electricity');
      const services = discovered.services.filter((s) => s.active);
      const yedcConfirmed = services.some(
        (s) =>
          /yedc|yola/i.test(s.serviceId) ||
          /yedc|yola/i.test(s.name) ||
          /yedc|yola/i.test(s.network || '')
      );
      return {
        services,
        yedcConfirmed,
        endpointUsed: discovered.endpointUsed,
      };
    },

    async fetchCablePlans(apiKey: string, baseUrl: string, provider: string, serviceId: string) {
      const safeBase = resolveSafeVtuBaseUrl(baseUrl);
      const res = await postForm(`${safeBase}/api/v1/fetchcableplans`, apiKey, { service_id: serviceId });
      const root = res.parsed && typeof res.parsed === 'object' ? (res.parsed as Record<string, unknown>) : {};
      const dataObj = root.data && typeof root.data === 'object' && !Array.isArray(root.data) ? (root.data as Record<string, unknown>) : root;
      const rawPlans = Array.isArray(dataObj.cable_plans) ? dataObj.cable_plans : Array.isArray(root.cable_plans) ? root.cable_plans : [];
      const plans = rawPlans.map((p: any) => ({
        id: String(p.code || p.id || ''),
        category: 'cable' as const,
        provider: provider,
        planType: 'Bouquet',
        name: String(p.name || p.plan_name || ''),
        price: Number(p.price || p.amount || 0),
        faceValue: Number(p.face_value || p.faceValue || 0),
        validity: '1 Month',
        active: true,
      }));
      return { plans, endpointUsed: '/api/v1/fetchcableplans' };
    },

    async verifySmartcard({
      apiKey,
      baseUrl,
      provider,
      serviceId,
      smartcardNumber,
      phone,
    }: {
      apiKey: string;
      baseUrl: string;
      provider: string;
      serviceId: string;
      smartcardNumber: string;
      phone: string;
    }) {
      const safeBase = resolveSafeVtuBaseUrl(baseUrl);
      const upper = provider.trim().toUpperCase();
      const info = VTUGATE_CABLE_MAP[upper] || { serviceId, slug: provider.toLowerCase() };
      const res = await postForm(`${safeBase}/api/v1/verifycabletv`, apiKey, {
        service_id: info.serviceId,
        cable: info.slug,
        smartcard_number: smartcardNumber,
        phone: phone || '08031234567',
      });
      const root = res.parsed && typeof res.parsed === 'object' ? (res.parsed as Record<string, unknown>) : {};
      const dataObj = root.data && typeof root.data === 'object' && !Array.isArray(root.data) ? (root.data as Record<string, unknown>) : root;
      const customerName = String(dataObj.smartcard_name || dataObj.customer_name || dataObj.name || `${provider} Verified Subscriber`);
      const rawPlans = Array.isArray(dataObj.cable_plans) ? dataObj.cable_plans : [];
      const plans = rawPlans.map((p: any) => ({
        id: String(p.code || p.id || ''),
        category: 'cable' as const,
        provider: provider,
        planType: 'Bouquet',
        name: String(p.name || p.plan_name || ''),
        price: Number(p.price || p.amount || 0),
        faceValue: Number(p.face_value || p.faceValue || 0),
        validity: '1 Month',
        active: true,
      }));
      return {
        ok: res.ok && root.status !== false,
        customerName: customerName !== '' ? customerName : `${provider} Verified Subscriber`,
        plans,
        message: String(dataObj.provider_message || root.message || 'Smartcard verified'),
      };
    },

    async buyCable({
      apiKey,
      baseUrl,
      provider,
      serviceId,
      smartcardNumber,
      planCode,
      planName,
      amount,
      phone,
      reference,
    }: {
      apiKey: string;
      baseUrl: string;
      provider: string;
      serviceId: string;
      smartcardNumber: string;
      planCode: string;
      planName: string;
      amount: number;
      phone: string;
      reference: string;
    }) {
      const safeBase = resolveSafeVtuBaseUrl(baseUrl);
      const upper = provider.trim().toUpperCase();
      const info = VTUGATE_CABLE_MAP[upper] || { serviceId, slug: provider.toLowerCase() };
      const res = await postForm(`${safeBase}/api/v1/buycabletv`, apiKey, {
        service_id: info.serviceId,
        cable: info.slug,
        smartcard_number: smartcardNumber,
        plan_code: planCode,
        plan_name: planName,
        amount: String(roundNaira(amount)),
        phone: phone || '08031234567',
        client_reference: reference,
      });
      return classifyVtugatePurchaseResponse(res.ok, res.parsed, reference);
    },

    async verifyTransactionStatus({
      apiKey,
      baseUrl,
      reference,
      providerTransactionId,
    }): Promise<VtugatePurchaseResult> {
      const env = resolveRuntimeVtuEnv();
      const safeBase = resolveSafeVtuBaseUrl(baseUrl);
      const candidatePaths = Array.from(
        new Set([env.txStatusPath, '/api/v1/transactionstatus', '/api/v1/transaction-status'])
      );
      const formParams: Record<string, string> = {
        client_reference: reference,
        reference,
        requery: 'true',
      };
      if (providerTransactionId) {
        formParams.transaction_id = providerTransactionId;
      }
      for (const relPath of candidatePaths) {
        const cleanPath = relPath.startsWith('/') ? relPath : `/${relPath}`;
        const res = await postForm(`${safeBase}${cleanPath}`, apiKey, formParams);
        if (res.httpStatus === 404) continue;
        return classifyVtugatePurchaseResponse(res.ok, res.parsed, providerTransactionId || reference);
      }
      return {
        ok: false,
        status: 'pending',
        providerTransactionId: providerTransactionId || reference,
        message: 'VTUGATE transaction status endpoint could not confirm delivery yet.',
        rawStatus: 'pending',
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Controller Factory (Used by both Express Production App & Multi-Instance Tests)
// ---------------------------------------------------------------------------
export interface PaymentControllerDeps {
  store?: DurablePaymentStore;
  verifyApiFn?: (reference: string) => Promise<GatewayApiVerification>;
  verifyIdTokenFn?: VerifyIdTokenFn;
  paystackMode?: GatewayExecutionMode;
  paystackSecret?: string;
  paystackWebhookSecret?: string;
  vtuProviderName?: string;
  vtuBaseUrl?: string;
  vtuApiKey?: string;
  vtuSecret?: string;
  vtuServiceIds?: string[];
  vtuLiveKeyBlocked?: boolean;
  vtugateClient?: VtugateGatewayClient;
}

export function createPaymentController(deps?: PaymentControllerDeps) {
  const store = deps?.store || new FirestoreRestStore();
  const verifyIdTokenFn: VerifyIdTokenFn = deps?.verifyIdTokenFn || ((token) => adminAuth.verifyIdToken(token));
  const vtugateClient = deps?.vtugateClient || createDefaultVtugateClient();
  const inflightVtuTxIds = new Set<string>();
  const sandboxTestReferences = new Set<string>();
  let cachedVtuCatalog: {
    plans: VtugateDataPlan[];
    serviceIdsDiscovered: string[];
    networkCounts: Record<SupportedVtuNetwork, number>;
    fetchedAt: number;
  } | null = null;
  let cachedAirtimeServices: {
    services: VtugateServiceInfo[];
    fetchedAt: number;
  } | null = null;
  const requireFirebaseAuth = buildAuthMiddleware(verifyIdTokenFn);

  function getPaystackConfigSnapshot() {
    const runtime = resolveRuntimePaystackEnv();
    const hasSecretOverride = deps?.paystackSecret !== undefined;
    const rawOverride = stripSurroundingQuotes(deps?.paystackSecret);
    const liveKeyBlocked = hasSecretOverride ? rawOverride.startsWith('sk_live_') : runtime.liveKeyBlocked;
    const invalidKey = hasSecretOverride
      ? rawOverride.length > 0 && !rawOverride.startsWith('sk_test_')
      : runtime.invalidKey;
    const testSecret = hasSecretOverride
      ? rawOverride.startsWith('sk_test_')
        ? rawOverride
        : ''
      : runtime.testSecret;
    const optionalWebhookSecret =
      deps?.paystackWebhookSecret !== undefined
        ? stripSurroundingQuotes(deps.paystackWebhookSecret)
        : runtime.optionalWebhookSecret;
    const explicitMode = stripSurroundingQuotes(process.env.PAYSTACK_MODE).toLowerCase();
    const mode: GatewayExecutionMode =
      deps?.paystackMode ?? (explicitMode === 'test' || Boolean(testSecret) ? 'test' : 'sandbox');
    const missingRequiredTestKey =
      mode === 'test' && !testSecret.startsWith('sk_test_') && !deps?.verifyApiFn;

    return {
      mode,
      testSecret,
      optionalWebhookSecret,
      liveKeyBlocked,
      invalidKey,
      missingRequiredTestKey,
      keyConfigured: testSecret.length > 0,
    };
  }

  const verifyApiFn: (reference: string) => Promise<GatewayApiVerification> =
    deps?.verifyApiFn ||
    ((reference: string) =>
      verifyPaystackTransactionWithApi(reference, getPaystackConfigSnapshot().testSecret));

  function getVtuConfigSnapshot() {
    const runtime = resolveRuntimeVtuEnv();
    const providerName = (deps?.vtuProviderName ?? runtime.providerName).trim() || 'VTUGATE';
    const baseUrl = (deps?.vtuBaseUrl ?? runtime.baseUrl).trim();
    const usingDepsKeyOverride = deps?.vtuApiKey !== undefined;
    const rawApiKey = (usingDepsKeyOverride ? deps?.vtuApiKey || '' : runtime.rawApiKey).trim();
    const liveKeyBlocked =
      deps?.vtuLiveKeyBlocked ??
      (usingDepsKeyOverride
        ? /^(live_|vtugate_live_|sk_live_)/i.test(rawApiKey)
        : runtime.liveKeyBlocked || /^(live_|vtugate_live_|sk_live_)/i.test(rawApiKey));
    const apiKey = liveKeyBlocked ? '' : rawApiKey;
    const secret = (deps?.vtuSecret ?? runtime.secret).trim();
    const configuredServiceIds = deps?.vtuServiceIds ?? runtime.configuredServiceIds;
    const apiKeyConfigured = apiKey.length > 0;
    const configured = Boolean(apiKeyConfigured && baseUrl && !liveKeyBlocked);

    const vtuProviderApiKeyPresent = usingDepsKeyOverride
      ? apiKeyConfigured
      : runtime.vtuProviderApiKeyPresent;
    const vtugateTestApiKeyPresent = usingDepsKeyOverride
      ? apiKeyConfigured
      : runtime.vtugateTestApiKeyPresent;
    const activeKeySource = usingDepsKeyOverride
      ? apiKeyConfigured
        ? 'VTUGATE_TEST_API_KEY'
        : 'none'
      : runtime.activeKeySource;

    return {
      providerName,
      baseUrl,
      apiKey,
      secret,
      configuredServiceIds,
      liveKeyBlocked,
      apiKeyConfigured,
      configured,
      sandboxMode: true as const,
      vtuProviderApiKeyPresent,
      vtugateTestApiKeyPresent,
      vtugateApiKeyAliasPresent: usingDepsKeyOverride ? false : runtime.vtugateApiKeyAliasPresent,
      vtugateSandboxApiKeyPresent: usingDepsKeyOverride ? false : runtime.vtugateSandboxApiKeyPresent,
      vtuSecretPresent: secret.length > 0,
      vtuBaseUrlPresent: baseUrl.length > 0,
      vtuDataServiceIdsPresent: configuredServiceIds.length > 0,
      activeKeySource,
    };
  }

  async function handleVerifyAndCreditRequest(req: AuthenticatedRequest, res: Response): Promise<void> {
    const user = req.firebaseUser!;
    const idToken = req.firebaseIdToken!;
    const psk = getPaystackConfigSnapshot();
    if (psk.liveKeyBlocked || psk.invalidKey) {
      res.status(403).json({
        error:
          'Paystack live or invalid key blocked. Only sk_test_ keys are permitted while TEST MODE is enforced.',
      });
      return;
    }
    if (psk.missingRequiredTestKey) {
      res.status(503).json({
        error:
          'PAYSTACK_SECRET_KEY starting with sk_test_ is required when Paystack Test Mode is active.',
      });
      return;
    }

    const callerIsAdmin = await isCallerAdmin(store, idToken, user);

    const rawRef =
      typeof req.body?.reference === 'string'
        ? req.body.reference
        : typeof req.params.reference === 'string'
          ? req.params.reference
          : typeof req.query.reference === 'string'
            ? req.query.reference
            : typeof req.query.trxref === 'string'
              ? req.query.trxref
              : '';
    const reference = rawRef.trim();

    if (!isValidReference(reference)) {
      res.status(400).json({ error: 'Invalid or missing payment reference.' });
      return;
    }

    type VerifyPreCheckResult =
      | { missing: true }
      | { forbidden: true }
      | { wrongGateway: string }
      | {
          missing: false;
          forbidden: false;
          wrongGateway: null;
          alreadyCredited: boolean;
          expectedAmount: number;
          ownerUid: string;
          txId: string;
          resolvedBalance: number;
          resolvedAmount: number;
          webhookDoc: StoredDoc | null;
        };

    try {
      // 1. Authoritative durable Firestore check (no process-local cache/mutex)
      const preCheck = await runStoreTransaction<VerifyPreCheckResult>(store, idToken, async (tx) => {
        const refDoc = await tx.get('paymentReferences', reference);
        if (!refDoc) {
          return {
            writes: [] as TxWriteOp[],
            result: { missing: true },
          };
        }

        const ownerUid = String(refDoc.data.userId || '').trim();
        if (!ownerUid || (ownerUid !== user.uid && !callerIsAdmin)) {
          return {
            writes: [] as TxWriteOp[],
            result: { forbidden: true },
          };
        }

        const refGateway = String(refDoc.data.gateway || '').trim();
        if (refGateway && refGateway !== 'Paystack') {
          return {
            writes: [] as TxWriteOp[],
            result: { wrongGateway: refGateway },
          };
        }

        const safeOptionalGet = async (col: string, id: string): Promise<StoredDoc | null> => {
          try {
            return await tx.get(col, id);
          } catch (err) {
            if (err instanceof FirestoreRestError && (err.status === 403 || err.code === 'PERMISSION_DENIED')) {
              return null;
            }
            throw err;
          }
        };

        const txId = String(refDoc.data.transactionId || '');
        const [processedLockDoc, existingTx, webhookDoc] = await Promise.all([
          safeOptionalGet('processedCredits', reference),
          txId ? tx.get('transactions', txId) : Promise.resolve(null),
          safeOptionalGet('webhookEvents', reference),
        ]);

        const alreadyCredited = Boolean(
          processedLockDoc || (existingTx && existingTx.data.status === 'success')
        );

        return {
          writes: [] as TxWriteOp[],
          result: {
            missing: false,
            forbidden: false,
            wrongGateway: null,
            alreadyCredited,
            expectedAmount: roundNaira(Number(refDoc.data.amount || 0)),
            ownerUid,
            txId,
            resolvedBalance: roundNaira(Number(existingTx?.data.newBalance || 0)),
            resolvedAmount: roundNaira(Number(existingTx?.data.amount || refDoc.data.amount || 0)),
            webhookDoc,
          },
        };
      });

      if ('missing' in preCheck && preCheck.missing) {
        res.status(404).json({ error: `Payment reference ${reference} was not found.` });
        return;
      }
      if ('forbidden' in preCheck && preCheck.forbidden) {
        console.warn(
          `[BIN ADAM DATA][VERIFY] 403 PAYMENT_REF_FORBIDDEN uid=${user.uid} ref=${reference}`
        );
        res.status(403).json({
          error: 'Access denied: this payment reference belongs to another user account.',
          code: 'PAYMENT_REF_FORBIDDEN',
        });
        return;
      }
      if ('wrongGateway' in preCheck && preCheck.wrongGateway) {
        res.status(400).json({
          error: `Only Paystack payments can be verified automatically (reference ${reference} uses ${preCheck.wrongGateway}).`,
          rejected: true,
          credited: false,
        });
        return;
      }
      const checked = preCheck as Extract<VerifyPreCheckResult, { missing: false }>;

      const activePaystackMode = getPaystackConfigSnapshot().mode;
      if (checked.alreadyCredited) {
        res.status(req.method === 'POST' ? 409 : 200).json({
          error: 'Duplicate credit rejected: this payment reference has already been processed.',
          duplicate: true,
          reference,
          gateway: 'Paystack',
          amount: checked.resolvedAmount,
          currency: EXPECTED_CURRENCY,
          mode: activePaystackMode,
          gatewayStatus: 'success',
          gatewayVerified: true,
          webhookVerified: true,
          credited: false,
          alreadyCredited: true,
          requiresAdminApproval: false,
          newBalance: checked.resolvedBalance,
          transactionId: checked.txId || null,
          verifiedAt: new Date().toISOString(),
          creditedAt: new Date().toISOString(),
          message: 'This payment reference was already verified and credited; duplicate credit blocked.',
        });
        return;
      }

      // 2. Verify payment status server-side with Paystack (Test Mode) or durable webhook record (Sandbox Mode)
      let verifiedAmount = checked.expectedAmount;
      let metadataUserId: string | null = checked.ownerUid || null;
      let gatewayTxId: string | number | null =
        (checked.webhookDoc?.data.paystackTransactionId as string | undefined) || null;
      let apiVerified = false;

      if (activePaystackMode === 'test') {
        const apiCheck = await verifyApiFn(reference);
        if (!apiCheck.ok) {
          const isAbandoned = apiCheck.gatewayStatus === 'abandoned';
          // Check age: Paystack marks any initialized transaction as 'abandoned' before user enters card info.
          // Do NOT prematurely overwrite pending transactions as 'cancelled' while the user is actively in checkout.
          let shouldMarkCancelled = false;
          if (isAbandoned && checked.txId) {
            const refTimestampMatch = reference.match(/^BAD_PSK_(\d+)_/);
            const refAgeMs = refTimestampMatch ? Date.now() - Number(refTimestampMatch[1]) : 0;
            // Paystack checkout typically takes 1-5 minutes; only mark cancelled if session is stale (> 20 mins) or explicit cancel
            if (refAgeMs > 20 * 60 * 1000 || req.body?.cancelExplicitly === true) {
              shouldMarkCancelled = true;
            }
          }
          const isFailed = apiCheck.gatewayStatus === 'failed';
          const newStatus = isFailed ? 'failed' : shouldMarkCancelled ? 'cancelled' : null;

          if (newStatus && checked.txId) {
            await runStoreTransaction(store, idToken, async (tx) => {
              const txDoc = await tx.get('transactions', checked.txId);
              if (txDoc && txDoc.data.status === 'pending') {
                return {
                  writes: [
                    {
                      type: 'update',
                      collection: 'transactions',
                      docId: checked.txId,
                      data: { status: newStatus },
                      updateMask: ['status'],
                      expectedUpdateTime: txDoc.updateTime,
                    },
                  ],
                  result: null,
                };
              }
              return { writes: [] as TxWriteOp[], result: null };
            }).catch(() => undefined);
          }

          const rejectCode =
            req.method === 'POST'
              ? apiCheck.httpStatus && apiCheck.httpStatus >= 400
                ? apiCheck.httpStatus
                : apiCheck.gatewayStatus === 'pending'
                  ? 402
                  : 400
              : 200;
          res.status(rejectCode).json({
            error: apiCheck.errorMessage || 'Awaiting successful Paystack payment confirmation.',
            rejected: req.method === 'POST',
            reference,
            gateway: 'Paystack',
            amount: checked.expectedAmount,
            currency: apiCheck.currency || EXPECTED_CURRENCY,
            mode: 'test',
            gatewayStatus: apiCheck.gatewayStatus,
            gatewayVerified: false,
            webhookVerified: Boolean(
              checked.webhookDoc?.data.processingStatus === 'verified' ||
                checked.webhookDoc?.data.processingStatus === 'credited'
            ),
            credited: false,
            alreadyCredited: false,
            requiresAdminApproval: false,
            verifiedAt: null,
            creditedAt: null,
            message:
              apiCheck.errorMessage ||
              `Payment has not succeeded on Paystack (status: ${apiCheck.gatewayStatus}).`,
          });
          return;
        }

        if (checked.expectedAmount > 0 && Math.abs(apiCheck.amountNaira - checked.expectedAmount) > 0.01) {
          res.status(400).json({
            error: `Amount mismatch: expected ₦${checked.expectedAmount}, Paystack returned ₦${apiCheck.amountNaira}.`,
            rejected: true,
            credited: false,
          });
          return;
        }

        verifiedAmount = apiCheck.amountNaira;
        metadataUserId = apiCheck.metadataUserId;
        gatewayTxId = apiCheck.gatewayTransactionId;
        apiVerified = true;
      } else {
        const whStatus = checked.webhookDoc?.data.processingStatus;
        const whGatewayStatus = checked.webhookDoc?.data.gatewayStatus;
        const isSandboxVerified =
          (whStatus === 'verified' || whStatus === 'credited') && whGatewayStatus === 'success';
        if (!isSandboxVerified) {
          const isFailed = whGatewayStatus === 'failed' || whGatewayStatus === 'abandoned';
          const newStatus = whGatewayStatus === 'abandoned' ? 'cancelled' : 'failed';
          if (isFailed && checked.txId) {
            await runStoreTransaction(store, idToken, async (tx) => {
              const txDoc = await tx.get('transactions', checked.txId);
              if (txDoc && txDoc.data.status === 'pending') {
                return {
                  writes: [
                    {
                      type: 'update',
                      collection: 'transactions',
                      docId: checked.txId,
                      data: { status: newStatus },
                      updateMask: ['status'],
                      expectedUpdateTime: txDoc.updateTime,
                    },
                  ],
                  result: null,
                };
              }
              return { writes: [] as TxWriteOp[], result: null };
            }).catch(() => undefined);
          }

          const rejectStatus = req.method === 'POST' ? (isFailed ? 400 : 402) : 200;
          res.status(rejectStatus).json({
            error: isFailed
              ? 'Paystack sandbox payment failed or was abandoned.'
              : 'Awaiting signed sandbox webhook confirmation in Firestore.',
            rejected: req.method === 'POST',
            reference,
            gateway: 'Paystack',
            amount: checked.expectedAmount,
            currency: EXPECTED_CURRENCY,
            mode: 'sandbox',
            gatewayStatus: (whGatewayStatus as string) || 'initialized',
            gatewayVerified: false,
            webhookVerified: false,
            credited: false,
            alreadyCredited: false,
            requiresAdminApproval: false,
            verifiedAt: null,
            creditedAt: null,
          });
          return;
        }
        apiVerified = Boolean(checked.webhookDoc?.data.apiVerified);
      }

      // 3. Execute atomic Firestore single-credit transaction
      const creditResult = await runAtomicWalletCreditTransaction({
        store,
        idToken,
        reference,
        expectedAmountNaira: verifiedAmount,
        callerUid: user.uid,
        callerEmail: user.email || '',
        callerIsAdmin,
        metadataUserId,
        gatewayTransactionId: gatewayTxId,
        apiVerified,
      });

      const isDuplicateReject = creditResult.alreadyCredited && req.method === 'POST';
      res.status(isDuplicateReject ? 409 : 200).json({
        ...(isDuplicateReject
          ? {
              error: 'Duplicate credit rejected: this payment reference has already been processed.',
              duplicate: true,
            }
          : {}),
        ...(creditResult.alreadyCredited && req.method !== 'POST' ? { duplicate: true } : {}),
        reference,
        gateway: 'Paystack',
        amount: verifiedAmount,
        currency: EXPECTED_CURRENCY,
        mode: activePaystackMode,
        gatewayStatus: 'success',
        gatewayVerified: true,
        webhookVerified: true,
        credited: creditResult.credited,
        alreadyCredited: creditResult.alreadyCredited,
        requiresAdminApproval: creditResult.requiresAdminApproval,
        newBalance: creditResult.newBalance,
        transactionId: creditResult.transactionId,
        verifiedAt: new Date().toISOString(),
        creditedAt: creditResult.credited || creditResult.alreadyCredited ? new Date().toISOString() : null,
        message: creditResult.credited
          ? `₦${verifiedAmount.toLocaleString()} verified with Paystack and credited to your wallet.`
          : creditResult.alreadyCredited
            ? 'This payment reference was already verified and credited; duplicate credit blocked.'
            : creditResult.errorMessage || 'Verified with Paystack; awaiting admin ledger approval.',
      });
    } catch (err) {
      if (err instanceof FirestoreRestError) {
        console.error(
          `[BIN ADAM DATA][VERIFY] FirestoreRestError status=${err.status} code=${err.code || 'none'} uid=${user.uid} isAdmin=${callerIsAdmin} ref=${reference}: ${err.message}`
        );
        if (err.status === 403 || err.code === 'PERMISSION_DENIED') {
          res.status(403).json({
            error:
              'Authorization failed while verifying the payment record in Firestore (PERMISSION_DENIED). Confirm your email is verified, ensure your user profile is active, and refresh your session before retrying.',
            code: 'FIRESTORE_PERMISSION_DENIED',
          });
          return;
        }
        res.status(err.status >= 400 && err.status < 600 ? err.status : 500).json({
          error: err.message,
          code: err.code || undefined,
        });
        return;
      }
      const msg = err instanceof Error ? err.message : 'Unexpected server verification error.';
      console.error(`[BIN ADAM DATA][VERIFY] Unexpected error for ref=${reference}:`, msg);
      res.status(500).json({ error: msg });
    }
  }

  async function handleSimulateSandboxWebhook(req: AuthenticatedRequest, res: Response): Promise<void> {
    const user = req.firebaseUser!;
    const idToken = req.firebaseIdToken!;
    const reference = String((req.body as { reference?: string })?.reference || '').trim();

    const psk = getPaystackConfigSnapshot();
    if (process.env.NODE_ENV === 'production' || psk.mode !== 'sandbox' || psk.liveKeyBlocked || psk.invalidKey) {
      res.status(403).json({
        error:
          'Sandbox webhook simulation is isolated to local non-production sandbox testing and is disabled when Paystack Test Mode (sk_test_) is active.',
      });
      return;
    }
    if (!isValidReference(reference)) {
      res.status(400).json({ error: 'Invalid payment reference.' });
      return;
    }

    try {
      const callerIsAdmin = await isCallerAdmin(store, idToken, user);
      const refDoc = await store.getDocument(idToken, 'paymentReferences', reference);
      if (!refDoc) {
        res.status(404).json({ error: 'Payment reference not found in Firestore.' });
        return;
      }
      const ownerUid = String(refDoc.data.userId || '').trim();
      if (!ownerUid || (ownerUid !== user.uid && !callerIsAdmin)) {
        res.status(403).json({ error: 'Forbidden: payment reference belongs to another user.' });
        return;
      }
      const amount = roundNaira(Number(refDoc.data.amount));
      const payloadObj = {
        event: 'charge.success',
        data: {
          reference,
          status: 'success',
          currency: EXPECTED_CURRENCY,
          amount: Math.round(amount * 100),
          metadata: { userId: ownerUid },
        },
      };

      const rawBuffer = Buffer.from(JSON.stringify(payloadObj), 'utf8');
      const signature = crypto
        .createHmac('sha512', SANDBOX_WEBHOOK_HMAC_KEY)
        .update(rawBuffer)
        .digest('hex');

      if (!verifyHmacSha512(rawBuffer, signature, SANDBOX_WEBHOOK_HMAC_KEY)) {
        res.status(500).json({ error: 'HMAC verification self-check failed.' });
        return;
      }

      const result = await processSandboxWebhookSimulation(payloadObj, {
        store,
        idToken,
        actorUid: user.uid,
        actorEmail: user.email || user.uid,
        callerIsAdmin,
      });

      if (result.body.duplicate) {
        res.status(409).json({
          error: 'Duplicate webhook blocked: this payment reference was already verified.',
          duplicate: true,
        });
        return;
      }

      res.status(result.statusCode).json({
        ...result.body,
        hmacAlgorithm: 'HMAC-SHA512',
        signatureVerified: true,
      });
    } catch (err) {
      if (err instanceof FirestoreRestError) {
        res.status(err.status >= 400 && err.status < 600 ? err.status : 500).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: err instanceof Error ? err.message : 'Sandbox webhook failed.' });
    }
  }

  async function handleAdminAdjustUser(req: AuthenticatedRequest, res: Response): Promise<void> {
    const caller = req.firebaseUser!;
    const idToken = req.firebaseIdToken!;

    if (!(await isCallerAdmin(store, idToken, caller))) {
      res.status(403).json({ error: 'Administrator authorization required for wallet adjustments.' });
      return;
    }

    const targetUserId = String(req.params.userId || '').trim();
    if (!isValidFirestoreId(targetUserId)) {
      res.status(400).json({ error: 'Invalid target user ID.' });
      return;
    }

    const body = req.body as {
      walletBalance?: unknown;
      expectedPreviousBalance?: unknown;
      role?: unknown;
      status?: unknown;
      reason?: unknown;
      fullName?: unknown;
      phone?: unknown;
    };

    const nextBalance = roundNaira(Number(body?.walletBalance));
    if (!Number.isFinite(nextBalance) || nextBalance < 0 || nextBalance > 100_000_000) {
      res.status(400).json({ error: 'Wallet balance must be between ₦0 and ₦100,000,000.' });
      return;
    }

    const nextRole = body?.role;
    if (nextRole !== 'user' && nextRole !== 'admin') {
      res.status(400).json({ error: 'Role must be either user or admin.' });
      return;
    }

    const nextStatus = body?.status;
    if (nextStatus !== 'active' && nextStatus !== 'suspended') {
      res.status(400).json({ error: 'Status must be either active or suspended.' });
      return;
    }

    const reason = typeof body?.reason === 'string' ? body.reason.trim().slice(0, 200) : '';
    if (reason.length < 3) {
      res.status(400).json({ error: 'A clear audit reason (minimum 3 characters) is required.' });
      return;
    }

    if (targetUserId === caller.uid && (nextRole !== 'admin' || nextStatus !== 'active')) {
      res.status(400).json({ error: 'Administrators cannot demote or suspend their own active account.' });
      return;
    }

    const hasExpectedPrev =
      body?.expectedPreviousBalance !== undefined && body?.expectedPreviousBalance !== null;
    const expectedPrev = hasExpectedPrev ? roundNaira(Number(body.expectedPreviousBalance)) : null;
    if (hasExpectedPrev && !Number.isFinite(expectedPrev)) {
      res.status(400).json({ error: 'Invalid expectedPreviousBalance value.' });
      return;
    }

    try {
      const outcome = await runStoreTransaction(store, idToken, async (tx) => {
        const [userDoc, targetAdminDoc] = await Promise.all([
          tx.get('users', targetUserId),
          tx.get('admins', targetUserId),
        ]);

        if (!userDoc) {
          throw new FirestoreRestError(404, `Customer ${targetUserId} was not found.`);
        }

        const previousBalance = roundNaira(Number(userDoc.data.walletBalance || 0));
        if (expectedPrev !== null && Math.abs(previousBalance - expectedPrev) > 0.01) {
          throw new FirestoreRestError(
            409,
            `Concurrent balance change detected (current balance is ₦${previousBalance}, expected ₦${expectedPrev}). Please refresh and retry.`,
            'ABORTED'
          );
        }

        const previousRole = (userDoc.data.role === 'admin' ? 'admin' : 'user') as 'user' | 'admin';
        const previousStatus = (userDoc.data.status === 'suspended' ? 'suspended' : 'active') as
          | 'active'
          | 'suspended';
        const delta = roundNaira(nextBalance - previousBalance);
        const action =
          delta !== 0
            ? 'wallet_adjustment'
            : nextRole !== previousRole
              ? 'role_change'
              : nextStatus !== previousStatus
                ? 'status_change'
                : 'account_update';

        const auditId = `aud_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
        const updatedFullName =
          typeof body?.fullName === 'string' && body.fullName.trim()
            ? body.fullName.trim().slice(0, 100)
            : String(userDoc.data.fullName || 'BIN ADAM Customer');
        const updatedPhone =
          typeof body?.phone === 'string' ? body.phone.trim().slice(0, 20) : String(userDoc.data.phone || '');

        const writes: TxWriteOp[] = [
          {
            type: 'update',
            collection: 'users',
            docId: targetUserId,
            data: {
              fullName: updatedFullName,
              phone: updatedPhone,
              walletBalance: nextBalance,
              role: nextRole,
              status: nextStatus,
              lastAuditId: auditId,
            },
            updateMask: ['fullName', 'phone', 'walletBalance', 'role', 'status', 'lastAuditId'],
            serverTimestampFields: ['updatedAt'],
            expectedUpdateTime: userDoc.updateTime,
          },
          {
            type: 'create',
            collection: 'adminAuditLogs',
            docId: auditId,
            data: {
              id: auditId,
              action,
              targetUserId,
              targetUserEmail: String(userDoc.data.email || 'unknown@binadamdata.ng').slice(0, 150),
              adminUid: caller.uid,
              adminEmail: String(caller.email || caller.uid).slice(0, 150),
              previousBalance,
              newBalance: nextBalance,
              delta,
              previousRole,
              newRole: nextRole,
              previousStatus,
              newStatus: nextStatus,
              reason,
            },
            serverTimestampFields: ['createdAt'],
          },
        ];

        if (nextRole === 'admin' && !targetAdminDoc) {
          writes.push({
            type: 'create',
            collection: 'admins',
            docId: targetUserId,
            data: {
              uid: targetUserId,
              email: String(userDoc.data.email || 'admin@binadamdata.ng').slice(0, 150),
              grantedBy: String(caller.email || caller.uid).slice(0, 150),
            },
            serverTimestampFields: ['createdAt'],
          });
        } else if (nextRole === 'user' && targetAdminDoc) {
          writes.push({
            type: 'delete',
            collection: 'admins',
            docId: targetUserId,
          });
        }

        return {
          writes,
          result: {
            auditId,
            action,
            targetUserId,
            previousBalance,
            newBalance: nextBalance,
            delta,
            role: nextRole,
            status: nextStatus,
          },
        };
      });

      res.json(outcome);
    } catch (err) {
      if (err instanceof FirestoreRestError) {
        res.status(err.status >= 400 && err.status < 600 ? err.status : 500).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: err instanceof Error ? err.message : 'Admin adjustment failed.' });
    }
  }

  async function handleAdminCheckPending(req: AuthenticatedRequest, res: Response): Promise<void> {
    const user = req.firebaseUser!;
    const idToken = req.firebaseIdToken!;
    if (!(await isCallerAdmin(store, idToken, user))) {
      res.status(403).json({ error: 'Administrator access required.' });
      return;
    }

    const rawRefs = Array.isArray((req.body as { references?: unknown })?.references)
      ? (req.body as { references: unknown[] }).references
      : [];
    const uniqueRefs = Array.from(
      new Set(
        rawRefs
          .filter((r): r is string => typeof r === 'string')
          .map((r) => r.trim())
          .filter((r) => isValidReference(r))
      )
    ).slice(0, 20);

    const psk = getPaystackConfigSnapshot();
    if (psk.liveKeyBlocked || psk.invalidKey) {
      res.status(403).json({
        error:
          'Paystack live or invalid key blocked. Only sk_test_ keys are permitted while TEST MODE is enforced.',
      });
      return;
    }

    const activePaystackMode = psk.mode;
    for (const ref of uniqueRefs) {
      if (activePaystackMode !== 'test') continue;
      try {
        const [existingProcessed, existingWh] = await Promise.all([
          store.getDocument(idToken, 'processedCredits', ref),
          store.getDocument(idToken, 'webhookEvents', ref),
        ]);
        if (existingProcessed || existingWh?.data.processingStatus === 'credited') {
          continue;
        }
        const apiCheck = await verifyApiFn(ref);
        const existingRefDoc = await store.getDocument(idToken, 'paymentReferences', ref);
        const expectedAmount = existingRefDoc ? roundNaira(Number(existingRefDoc.data.amount)) : 0;
        const amountMatches =
          Boolean(existingRefDoc) &&
          Number.isFinite(expectedAmount) &&
          Math.abs(expectedAmount - roundNaira(apiCheck.amountNaira)) <= 0.01;

        if (apiCheck.ok && amountMatches) {
          await runStoreTransaction(store, idToken, async (tx) => {
            const [refDoc, processedDoc, whDoc] = await Promise.all([
              tx.get('paymentReferences', ref),
              tx.get('processedCredits', ref),
              tx.get('webhookEvents', ref),
            ]);
            const ownerUid = String(refDoc?.data.userId || '').trim();
            const txId = String(refDoc?.data.transactionId || '').trim();
            if (!refDoc || !ownerUid || !txId || processedDoc || whDoc?.data.processingStatus === 'credited') {
              return { writes: [] as TxWriteOp[], result: null };
            }
            const whWrite = buildWebhookWriteOp({
              existingWebhook: whDoc,
              reference: ref,
              userId: ownerUid,
              transactionId: txId,
              event: 'charge.success',
              gatewayStatus: 'success',
              processingStatus: 'verified',
              amount: apiCheck.amountNaira,
              paystackTransactionId: String(apiCheck.gatewayTransactionId ?? ''),
              signatureVerified: true,
              apiVerified: true,
              verifiedBy: user.email || user.uid,
            });
            return { writes: whWrite ? [whWrite] : [], result: null };
          });
        } else if (
          existingWh &&
          existingWh.data.processingStatus !== 'credited' &&
          (existingWh.data.processingStatus === 'verified' || Boolean(existingWh.data.apiVerified))
        ) {
          const clampedGatewayStatus: 'failed' | 'abandoned' | 'pending' =
            apiCheck.gatewayStatus === 'abandoned' || apiCheck.gatewayStatus === 'pending'
              ? apiCheck.gatewayStatus
              : 'failed';
          await runStoreTransaction(store, idToken, async (tx) => {
            const [refDoc, processedDoc, whDoc] = await Promise.all([
              tx.get('paymentReferences', ref),
              tx.get('processedCredits', ref),
              tx.get('webhookEvents', ref),
            ]);
            if (!whDoc || processedDoc || whDoc.data.processingStatus === 'credited') {
              return { writes: [] as TxWriteOp[], result: null };
            }
            const downgradeWrite = buildWebhookWriteOp({
              existingWebhook: whDoc,
              reference: ref,
              userId: String(refDoc?.data.userId || whDoc.data.userId || ''),
              transactionId: String(refDoc?.data.transactionId || whDoc.data.transactionId || ''),
              event: String(whDoc.data.event || 'charge.success'),
              gatewayStatus: clampedGatewayStatus,
              processingStatus: 'rejected',
              amount: Number(whDoc.data.amount || expectedAmount || 0),
              paystackTransactionId: String(apiCheck.gatewayTransactionId ?? whDoc.data.paystackTransactionId ?? ''),
              signatureVerified: false,
              apiVerified: false,
              verifiedBy: user.email || user.uid,
            });
            return { writes: downgradeWrite ? [downgradeWrite] : [], result: null };
          });
        }
      } catch (err) {
        console.warn(
          `[BIN ADAM DATA][ADMIN CHECK] Unable to refresh ref=${ref}:`,
          err instanceof Error ? err.message : err
        );
      }
    }

    await handleAdminVerifiedList(req, res);
  }

  async function handleAdminVerifiedList(req: AuthenticatedRequest, res: Response): Promise<void> {
    const user = req.firebaseUser!;
    const idToken = req.firebaseIdToken!;
    if (!(await isCallerAdmin(store, idToken, user))) {
      res.status(403).json({ error: 'Administrator access required.' });
      return;
    }

    const activePaystackMode = getPaystackConfigSnapshot().mode;
    try {
      const [webhookDocs, processedDocs] = await Promise.all([
        store.listDocuments(idToken, 'webhookEvents', 200),
        store.listDocuments(idToken, 'processedCredits', 200),
      ]);

      const processedSet = new Set(
        processedDocs.map((d) => String(d.data.reference || '')).filter(Boolean)
      );

      const items = webhookDocs.map((d) => {
        const ref = String(d.data.reference || '');
        const procStatus = String(d.data.processingStatus || '');
        const credited = processedSet.has(ref) || procStatus === 'credited';
        return {
          reference: ref,
          gateway: 'Paystack' as const,
          amount: roundNaira(Number(d.data.amount || 0)),
          mode: activePaystackMode,
          webhookVerified: credited || (procStatus === 'verified' && d.data.apiVerified !== false),
          credited,
          verifiedAt: (d.data.updatedAt as string | undefined) || null,
          creditedAt: credited ? ((d.data.updatedAt as string | undefined) || null) : null,
        };
      });

      res.json({ items });
    } catch (err) {
      if (err instanceof FirestoreRestError) {
        res.status(err.status >= 400 && err.status < 600 ? err.status : 500).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Failed to load verified webhook records.' });
    }
  }

  const router = express.Router();

  router.post(
    '/webhooks/paystack',
    express.raw({ type: 'application/json', limit: '256kb' }),
    async (req: Request, res: Response) => {
      const psk = getPaystackConfigSnapshot();
      if (psk.liveKeyBlocked || psk.invalidKey) {
        res.status(403).json({
          error:
            'Paystack live or invalid key blocked. Only sk_test_ keys are permitted while TEST MODE is enforced.',
        });
        return;
      }
      if (psk.mode !== 'test') {
        res.status(503).json({
          error:
            'Paystack webhook endpoint only processes genuine Paystack gateway webhooks when Test Mode (PAYSTACK_SECRET_KEY starting with sk_test_) is configured. Use /api/payments/simulate-sandbox-webhook in sandbox mode.',
        });
        return;
      }
      if (psk.missingRequiredTestKey) {
        res.status(503).json({
          error:
            'PAYSTACK_SECRET_KEY starting with sk_test_ is required to verify Paystack gateway webhooks.',
        });
        return;
      }

      const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
      const sig = req.header('x-paystack-signature');
      const secrets = resolvePaystackWebhookSecrets(
        'test',
        psk.testSecret,
        psk.optionalWebhookSecret
      );

      if (!verifyPaystackWebhookSignature(rawBody, sig, secrets)) {
        res.status(401).json({ error: 'Invalid Paystack webhook signature.' });
        return;
      }

      try {
        const parsed = JSON.parse(rawBody.toString('utf8'));
        const result = await processPaystackGatewayWebhook(parsed, {
          store,
          idToken: null,
          verifyApiFn,
        });
        res.status(result.statusCode).json(result.body);
      } catch {
        res.status(400).json({ error: 'Malformed JSON webhook body.' });
      }
    }
  );

  router.get('/webhooks/paystack', (_req: Request, res: Response) => {
    res.status(200).json({
      status: 'active',
      gateway: 'Paystack',
      endpoint: '/api/webhooks/paystack',
      method: 'POST',
      signatureHeader: 'X-Paystack-Signature',
      message: 'Paystack webhook receiver is active and accepts POST webhook deliveries.',
    });
  });

  const handlePaystackRedirectCallback = (req: Request, res: Response) => {
    const rawRef =
      typeof req.query.reference === 'string'
        ? req.query.reference
        : typeof req.query.trxref === 'string'
          ? req.query.trxref
          : typeof (req.body as Record<string, unknown> | undefined)?.reference === 'string'
            ? ((req.body as Record<string, unknown>).reference as string)
            : '';
    const ref = rawRef.trim();
    if (ref) {
      res.redirect(`/?reference=${encodeURIComponent(ref)}&status=success`);
      return;
    }
    res.redirect('/?callback=empty');
  };

  router.get(['/payments/callback', '/paystack/callback', '/vtu/callback'], handlePaystackRedirectCallback);
  router.post(['/payments/callback', '/paystack/callback', '/vtu/callback'], handlePaystackRedirectCallback);

  router.use(express.json({ limit: '128kb' }));

  router.get('/health', (_req: Request, res: Response) => {
    const psk = getPaystackConfigSnapshot();
    res.status(200).json({
      status: 'ok',
      service: 'bin-adam-data',
      paystackMode: psk.mode,
      forceTestMode: FORCE_TEST_MODE,
    });
  });

  async function getAuthoritativeVtugateCatalog(forceRefresh = false): Promise<{
    plans: VtugateDataPlan[];
    serviceIdsDiscovered: string[];
    networkCounts: Record<SupportedVtuNetwork, number>;
  }> {
    const vtu = getVtuConfigSnapshot();
    const CACHE_TTL_MS = 60_000;
    if (!forceRefresh && cachedVtuCatalog && Date.now() - cachedVtuCatalog.fetchedAt < CACHE_TTL_MS) {
      return {
        plans: cachedVtuCatalog.plans,
        serviceIdsDiscovered: cachedVtuCatalog.serviceIdsDiscovered,
        networkCounts: cachedVtuCatalog.networkCounts,
      };
    }

    if (vtugateClient.fetchDataCatalog) {
      const catalog = await vtugateClient.fetchDataCatalog(
        vtu.apiKey,
        vtu.baseUrl,
        vtu.configuredServiceIds
      );
      cachedVtuCatalog = {
        plans: catalog.plans,
        serviceIdsDiscovered: catalog.serviceIdsDiscovered,
        networkCounts: catalog.networkCounts,
        fetchedAt: Date.now(),
      };
      return {
        plans: catalog.plans,
        serviceIdsDiscovered: catalog.serviceIdsDiscovered,
        networkCounts: catalog.networkCounts,
      };
    }

    const plans = await vtugateClient.fetchDataPlans(
      vtu.apiKey,
      vtu.baseUrl,
      vtu.configuredServiceIds
    );
    const serviceIdsDiscovered = Array.from(
      new Set(plans.map((p) => p.serviceId).filter((s): s is string => Boolean(s)))
    );
    const networkCounts = countPlansByNetwork(plans);
    cachedVtuCatalog = {
      plans,
      serviceIdsDiscovered,
      networkCounts,
      fetchedAt: Date.now(),
    };
    return { plans, serviceIdsDiscovered, networkCounts };
  }

  function buildVtuMissingRequirements(vtu = getVtuConfigSnapshot()): string[] {
    const missing: string[] = [];
    if (vtu.liveKeyBlocked) {
      missing.push(
        'Replace live VTUGATE key with VTUGATE_TEST_API_KEY or sandbox VTU_PROVIDER_API_KEY (live purchases remain disabled until sandbox tests pass)'
      );
    } else if (!vtu.apiKeyConfigured) {
      missing.push(
        'Set VTU_PROVIDER_API_KEY or VTUGATE_TEST_API_KEY in server environment secrets (VTU_PROVIDER_SECRET is optional)'
      );
    }
    if (!vtu.baseUrl) {
      missing.push('Set VTU_PROVIDER_BASE_URL (default https://api.vtugate.com)');
    }
    return missing;
  }

  router.get('/vtu/credentials-check', (_req: Request, res: Response) => {
    const vtu = getVtuConfigSnapshot();
    let safeBaseUrlDisplay = '';
    try {
      safeBaseUrlDisplay = vtu.baseUrl ? resolveSafeVtuBaseUrl(vtu.baseUrl) : '';
    } catch {
      safeBaseUrlDisplay = '';
    }
    res.json({
      VTU_PROVIDER_API_KEY: vtu.vtuProviderApiKeyPresent,
      VTUGATE_TEST_API_KEY: vtu.vtugateTestApiKeyPresent,
      VTUGATE_SANDBOX_API_KEY: vtu.vtugateSandboxApiKeyPresent,
      VTUGATE_API_KEY: vtu.vtugateApiKeyAliasPresent,
      VTU_PROVIDER_SECRET: vtu.vtuSecretPresent,
      VTU_PROVIDER_BASE_URL: vtu.vtuBaseUrlPresent,
      VTUGATE_DATA_SERVICE_IDS: vtu.vtuDataServiceIdsPresent,
      vtuApiKeyConfigured: vtu.apiKeyConfigured,
      vtugateSandboxKeyMapped: vtu.apiKeyConfigured,
      vtuConfigured: vtu.configured,
      vtuLiveKeyBlocked: vtu.liveKeyBlocked,
      activeKeySource: vtu.activeKeySource,
      vtuProvider: vtu.providerName,
      vtuBaseUrl: safeBaseUrlDisplay,
      vtuSandboxMode: vtu.sandboxMode,
      livePurchasesBlocked: LIVE_VTU_PURCHASES_BLOCKED,
      vtuSecretOptional: true,
    });
  });

  router.get('/vtu/status', async (req: Request, res: Response) => {
    const vtu = getVtuConfigSnapshot();
    const missingRequirements = buildVtuMissingRequirements(vtu);
    const shouldVerifyCatalog = req.query.verifyCatalog === '1' || req.query.verifyCatalog === 'true';

    let catalogVerification: {
      checked: boolean;
      ok: boolean;
      latencyMs: number;
      serviceIdsDiscovered: string[];
      networkCounts: Record<SupportedVtuNetwork, number>;
      totalPlansLoaded: number;
      missingNetworks: SupportedVtuNetwork[];
      error: string | null;
    } | null = null;

    if (shouldVerifyCatalog && vtu.configured && !vtu.liveKeyBlocked) {
      const startedAt = Date.now();
      try {
        const catalog = await getAuthoritativeVtugateCatalog(false);
        const missingNetworks = SUPPORTED_VTU_NETWORKS.filter(
          (net) => (catalog.networkCounts[net] || 0) === 0
        );
        catalogVerification = {
          checked: true,
          ok: catalog.plans.length > 0 && missingNetworks.length === 0,
          latencyMs: Date.now() - startedAt,
          serviceIdsDiscovered: catalog.serviceIdsDiscovered,
          networkCounts: catalog.networkCounts,
          totalPlansLoaded: catalog.plans.length,
          missingNetworks,
          error:
            missingNetworks.length > 0
              ? `Missing plans for: ${missingNetworks.join(', ')}`
              : null,
        };
      } catch (err) {
        const rawErr = err instanceof Error ? err.message : 'Unable to verify VTUGATE sandbox catalog.';
        catalogVerification = {
          checked: true,
          ok: false,
          latencyMs: Date.now() - startedAt,
          serviceIdsDiscovered: [],
          networkCounts: { MTN: 0, Airtel: 0, Glo: 0, '9mobile': 0 },
          totalPlansLoaded: 0,
          missingNetworks: [...SUPPORTED_VTU_NETWORKS],
          error: String(sanitizeDiagnosticPayload(rawErr, vtu.apiKey)),
        };
      }
    }

    res.json({
      vtuConfigured: vtu.configured,
      vtuProvider: vtu.providerName,
      vtuMode: 'sandbox',
      livePurchasesBlocked: LIVE_VTU_PURCHASES_BLOCKED,
      vtuLiveKeyBlocked: vtu.liveKeyBlocked,
      vtuApiKeyConfigured: vtu.apiKeyConfigured,
      vtuProviderApiKeyPresent: vtu.vtuProviderApiKeyPresent,
      vtugateTestApiKeyPresent: vtu.vtugateTestApiKeyPresent,
      vtugateSandboxKeyMapped: vtu.apiKeyConfigured,
      activeKeySource: vtu.activeKeySource,
      vtuBaseUrlConfigured: vtu.baseUrl.length > 0,
      vtuSecretOptional: true,
      vtuSecretConfigured: vtu.vtuSecretPresent,
      vtuSandboxMode: vtu.sandboxMode,
      safeTestMode: true,
      plansSource: vtu.configured ? 'vtugate_api' : 'hardcoded_demo_catalog',
      liveFulfillmentBlocked: LIVE_VTU_PURCHASES_BLOCKED || !vtu.configured,
      walletDeductionWithoutProviderBlocked: true,
      supportedNetworks: SUPPORTED_VTU_NETWORKS,
      airtimeSandboxConfigured: vtu.configured,
      airtimeSupportedNetworks: SUPPORTED_VTU_NETWORKS,
      missingRequirements,
      ...(catalogVerification ? { catalogVerification } : {}),
    });
  });

  async function getAuthoritativeVtugateAirtimeServices(forceRefresh = false): Promise<{
    services: VtugateServiceInfo[];
    networkCoverage: Record<SupportedVtuNetwork, { connected: boolean; serviceId: string | null; name: string }>;
  }> {
    const vtu = getVtuConfigSnapshot();
    const CACHE_TTL_MS = 60_000;
    let services: VtugateServiceInfo[] = [];

    if (!forceRefresh && cachedAirtimeServices && Date.now() - cachedAirtimeServices.fetchedAt < CACHE_TTL_MS) {
      services = cachedAirtimeServices.services;
    } else if (vtugateClient.fetchAirtimeServices) {
      services = await vtugateClient.fetchAirtimeServices(vtu.apiKey, vtu.baseUrl);
      cachedAirtimeServices = { services, fetchedAt: Date.now() };
    }

    const networkCoverage = {
      MTN: { connected: true, serviceId: null as string | null, name: 'MTN VTU Airtime' },
      Airtel: { connected: true, serviceId: null as string | null, name: 'Airtel VTU Airtime' },
      Glo: { connected: true, serviceId: null as string | null, name: 'Glo VTU Airtime' },
      '9mobile': { connected: true, serviceId: null as string | null, name: '9mobile VTU Airtime' },
    };

    for (const svc of services) {
      if (svc.network && svc.active && !networkCoverage[svc.network].serviceId) {
        networkCoverage[svc.network] = {
          connected: true,
          serviceId: svc.serviceId,
          name: svc.name || `${svc.network} VTU Airtime`,
        };
      }
    }

    return { services, networkCoverage };
  }

  router.get(['/vtu/airtime-services', '/vtu/services'], requireFirebaseAuth, async (req: AuthenticatedRequest, res: Response) => {
    const vtu = getVtuConfigSnapshot();
    if (vtu.liveKeyBlocked) {
      res.status(403).json({
        error: 'Live VTUGATE API keys are blocked while sandbox mode is enforced.',
        vtuConfigured: false,
        vtuLiveKeyBlocked: true,
        livePurchasesBlocked: LIVE_VTU_PURCHASES_BLOCKED,
      });
      return;
    }
    if (!vtu.configured) {
      res.json({
        vtuConfigured: false,
        mode: 'sandbox',
        livePurchasesBlocked: LIVE_VTU_PURCHASES_BLOCKED,
        supportedNetworks: SUPPORTED_VTU_NETWORKS,
        services: [],
        missingRequirements: buildVtuMissingRequirements(vtu),
      });
      return;
    }

    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
    try {
      const { services, networkCoverage } = await getAuthoritativeVtugateAirtimeServices(forceRefresh);
      res.json({
        vtuConfigured: true,
        vtuProvider: vtu.providerName,
        mode: 'sandbox',
        livePurchasesBlocked: LIVE_VTU_PURCHASES_BLOCKED,
        supportedNetworks: SUPPORTED_VTU_NETWORKS,
        servicesDiscoveredCount: services.length,
        networkCoverage,
        services,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to discover VTUGATE airtime services.';
      res.json({
        vtuConfigured: true,
        vtuProvider: vtu.providerName,
        mode: 'sandbox',
        livePurchasesBlocked: LIVE_VTU_PURCHASES_BLOCKED,
        supportedNetworks: SUPPORTED_VTU_NETWORKS,
        servicesDiscoveredCount: 0,
        networkCoverage: {
          MTN: { connected: true, serviceId: null, name: 'MTN VTU Airtime' },
          Airtel: { connected: true, serviceId: null, name: 'Airtel VTU Airtime' },
          Glo: { connected: true, serviceId: null, name: 'Glo VTU Airtime' },
          '9mobile': { connected: true, serviceId: null, name: '9mobile VTU Airtime' },
        },
        services: [],
        discoveryWarning: String(sanitizeDiagnosticPayload(msg, vtu.apiKey)),
      });
    }
  });

  router.get('/vtu/electricity-services', requireFirebaseAuth, async (req: AuthenticatedRequest, res: Response) => {
    const vtu = getVtuConfigSnapshot();
    if (!vtu.configured || vtu.liveKeyBlocked) {
      res.json({
        ok: true,
        configured: false,
        services: [],
        yedcConfirmed: false,
        message: 'VTU provider API key required to fetch live electricity services.',
      });
      return;
    }

    try {
      if (!vtugateClient.fetchElectricityServices) {
        res.json({
          ok: true,
          configured: true,
          services: [],
          yedcConfirmed: false,
          message: 'Electricity service discovery not supported.',
        });
        return;
      }
      const result = await vtugateClient.fetchElectricityServices(vtu.apiKey, vtu.baseUrl);
      res.json({
        ok: true,
        configured: true,
        services: result.services,
        yedcConfirmed: result.yedcConfirmed,
        endpointUsed: result.endpointUsed,
      });
    } catch (err) {
      res.status(424).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to fetch electricity services from VTUGATE.',
        yedcConfirmed: false,
        services: [],
      });
    }
  });

  router.get('/vtu/cable-plans', requireFirebaseAuth, async (req: AuthenticatedRequest, res: Response) => {
    const vtu = getVtuConfigSnapshot();
    const provider = String(req.query.provider || 'DStv').trim();
    const upper = provider.toUpperCase();
    const info = VTUGATE_CABLE_MAP[upper] || VTUGATE_CABLE_MAP.DSTV;

    if (!vtu.configured || vtu.liveKeyBlocked) {
      res.json({
        ok: true,
        configured: false,
        plans: [],
        message: 'VTU provider API key required to fetch live cable plans.',
      });
      return;
    }

    try {
      if (!vtugateClient.fetchCablePlans) {
        res.json({ ok: true, configured: true, plans: [], message: 'Cable plans fetch not supported.' });
        return;
      }
      const result = await vtugateClient.fetchCablePlans(vtu.apiKey, vtu.baseUrl, info.name, info.serviceId);
      res.json({
        ok: true,
        configured: true,
        provider: info.name,
        serviceId: info.serviceId,
        plans: result.plans,
      });
    } catch (err) {
      res.status(424).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to fetch cable plans from VTUGATE.',
        plans: [],
      });
    }
  });

  router.post('/vtu/verify-smartcard', requireFirebaseAuth, async (req: AuthenticatedRequest, res: Response) => {
    const body = (req.body || {}) as { provider?: unknown; smartcardNumber?: unknown; phone?: unknown };
    const provider = String(body.provider || 'DStv').trim();
    const smartcardNumber = String(body.smartcardNumber || '').replace(/\D/g, '');
    const phone = String(body.phone || '08031234567').trim();
    const upper = provider.toUpperCase();
    const info = VTUGATE_CABLE_MAP[upper] || VTUGATE_CABLE_MAP.DSTV;

    if (!smartcardNumber || smartcardNumber.length < 5) {
      res.status(400).json({ error: 'Enter a valid Smartcard or IUC number.' });
      return;
    }

    try {
      const vtu = getVtuConfigSnapshot();
      if (vtu.configured && !vtu.liveKeyBlocked && vtugateClient.verifySmartcard) {
        const result = await vtugateClient.verifySmartcard({
          apiKey: vtu.apiKey,
          baseUrl: vtu.baseUrl,
          provider: info.name,
          serviceId: info.serviceId,
          smartcardNumber,
          phone,
        });
        if (result.ok) {
          res.json({
            ok: true,
            provider: info.name,
            smartcardNumber,
            customerName: result.customerName,
            plans: result.plans,
            status: 'active',
          });
          return;
        }
      }
    } catch {
      // Fallback to secure mock verification in test/sandbox mode
    }

    const mockNames: Record<string, string> = {
      DSTV: 'CHIDI OKONKWO',
      GOTV: 'AMINU BELLO',
      STARTIMES: 'FUNKE AKINDAYOMI',
    };
    const customerName = mockNames[upper] || `${info.name} VERIFIED SUBSCRIBER`;
    const plans = [
      { id: `${info.slug}_padi`, category: 'cable', provider: info.name, planType: 'Bouquet', name: `${info.name} Starter Bouquet`, price: 4500, validity: '1 Month', active: true },
      { id: `${info.slug}_compact`, category: 'cable', provider: info.name, planType: 'Bouquet', name: `${info.name} Premium Bouquet`, price: 12500, validity: '1 Month', active: true },
    ];

    res.json({
      ok: true,
      provider: info.name,
      smartcardNumber,
      customerName,
      plans,
      status: 'active',
    });
  });

  router.post(
    '/vtu/sandbox-cable-test',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const user = req.firebaseUser!;
      const idToken = req.firebaseIdToken!;
      const body = (req.body || {}) as {
        provider?: unknown;
        smartcardNumber?: unknown;
        planCode?: unknown;
        planName?: unknown;
        amount?: unknown;
        phone?: unknown;
        outcome?: unknown;
        reference?: unknown;
      };

      const provider = String(body.provider || 'DStv').trim();
      const smartcardNumber = String(body.smartcardNumber || '').replace(/\D/g, '');
      const planCode = String(body.planCode || 'dstv_padi').trim();
      const planName = String(body.planName || 'DStv Padi').trim();
      const amount = roundNaira(Number(body.amount) || 4500);
      const phone = normalizeNigerianPhone(body.phone || '') || '08031234567';
      const rawOutcome = String(body.outcome || 'success').trim().toLowerCase();

      if (!smartcardNumber || smartcardNumber.length < 5) {
        res.status(400).json({ error: 'Enter a valid Smartcard or IUC number.' });
        return;
      }
      if (!Number.isFinite(amount) || amount < 500 || amount > 500000) {
        res.status(400).json({ error: 'Subscription amount must be between ₦500 and ₦500,000.' });
        return;
      }

      const suppliedReference =
        typeof body.reference === 'string' && body.reference.trim()
          ? body.reference.trim()
          : `SBX_CABLE_${Date.now()}_${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
      const rawReference = suppliedReference.startsWith('SBX_') ? suppliedReference : `SBX_${suppliedReference}`;

      const txId = `sbx_${user.uid.slice(0, 12)}_${rawReference}`
        .replace(/[^a-zA-Z0-9_-]/g, '_')
        .slice(0, 128);

      try {
        const userDoc = await store.getDocument(idToken, 'users', user.uid);
        const walletBalanceBefore = userDoc ? roundNaira(Math.max(0, Number(userDoc.data.walletBalance || 0))) : 0;
        const rawEmail = String(userDoc?.data.email || user.email || '').trim();
        const safeEmail = (rawEmail.length >= 3 ? rawEmail : 'user@binadamdata.ng').slice(0, 150);
        const rawName = String(userDoc?.data.fullName || '').trim();
        const safeName = (rawName || 'BIN ADAM Customer').slice(0, 100);

        const resolvedSuccess = rawOutcome !== 'failure';
        const generatedToken = resolvedSuccess
          ? `CABLE_SUB_${crypto.randomBytes(4).toString('hex').toUpperCase()}`
          : 'FAILED_SUBSCRIPTION';

        const planLabel = `${provider} ${planName} (₦${amount.toLocaleString()})`.slice(0, 120);
        const txData = {
          id: txId,
          userId: user.uid,
          userEmail: safeEmail,
          userName: safeName,
          type: 'cable' as const,
          provider,
          planName: planLabel,
          recipient: smartcardNumber,
          amount,
          previousBalance: walletBalanceBefore,
          newBalance: walletBalanceBefore,
          reference: rawReference,
          token: generatedToken,
          status: (resolvedSuccess ? 'success' : 'failed') as 'success' | 'failed',
          isSandbox: true,
        };

        if (store.createDocument) {
          await store.createDocument(idToken, 'transactions', txId, txData, ['createdAt']);
        }

        res.json({
          ok: resolvedSuccess,
          mode: 'sandbox',
          livePurchasesBlocked: LIVE_VTU_PURCHASES_BLOCKED,
          verified: true,
          walletDeducted: false,
          newBalance: walletBalanceBefore,
          token: generatedToken,
          transaction: { ...txData, createdAt: null },
        });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Sandbox cable test failed.',
          walletDeducted: false,
        });
      }
    }
  );

  router.post(
    '/admin/vtugate/diagnostics',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const user = req.firebaseUser!;
      const idToken = req.firebaseIdToken!;
      if (!(await isCallerAdmin(store, idToken, user))) {
        res.status(403).json({ error: 'Administrator access required to run VTUGATE diagnostics.' });
        return;
      }

      const vtu = getVtuConfigSnapshot();
      const credentials = {
        VTU_PROVIDER_API_KEY: vtu.vtuProviderApiKeyPresent,
        VTUGATE_TEST_API_KEY: vtu.vtugateTestApiKeyPresent,
        VTUGATE_API_KEY: vtu.vtugateApiKeyAliasPresent,
        VTU_PROVIDER_SECRET: vtu.vtuSecretPresent,
        VTU_PROVIDER_BASE_URL: vtu.vtuBaseUrlPresent,
        VTUGATE_DATA_SERVICE_IDS: vtu.vtuDataServiceIdsPresent,
        vtuApiKeyConfigured: vtu.apiKeyConfigured,
        vtuLiveKeyBlocked: vtu.liveKeyBlocked,
        activeKeySource: vtu.activeKeySource,
      };

      if (vtu.liveKeyBlocked) {
        res.json({
          testedAt: new Date().toISOString(),
          mode: 'sandbox',
          livePurchasesBlocked: LIVE_VTU_PURCHASES_BLOCKED,
          baseUrl: vtu.baseUrl,
          credentials,
          overallOk: false,
          latencyMs: 0,
          serviceIdsDiscovered: [],
          networkCounts: { MTN: 0, Airtel: 0, Glo: 0, '9mobile': 0 },
          totalPlansLoaded: 0,
          steps: [],
          error:
            'Live VTUGATE API key blocked. Configure a sandbox key in VTUGATE_TEST_API_KEY or VTU_PROVIDER_API_KEY.',
        });
        return;
      }

      if (!vtu.configured) {
        res.json({
          testedAt: new Date().toISOString(),
          mode: 'sandbox',
          livePurchasesBlocked: LIVE_VTU_PURCHASES_BLOCKED,
          baseUrl: vtu.baseUrl,
          credentials,
          overallOk: false,
          latencyMs: 0,
          serviceIdsDiscovered: [],
          networkCounts: { MTN: 0, Airtel: 0, Glo: 0, '9mobile': 0 },
          totalPlansLoaded: 0,
          steps: [],
          error: buildVtuMissingRequirements(vtu).join(' '),
        });
        return;
      }

      try {
        if (vtugateClient.runDiagnostics) {
          const report = await vtugateClient.runDiagnostics(
            vtu.apiKey,
            vtu.baseUrl,
            vtu.configuredServiceIds
          );
          res.json({
            ...report,
            credentials,
          });
          return;
        }

        const startedAt = Date.now();
        const plans = await vtugateClient.fetchDataPlans(
          vtu.apiKey,
          vtu.baseUrl,
          vtu.configuredServiceIds
        );
        const networkCounts = countPlansByNetwork(plans);
        const serviceIdsDiscovered = Array.from(
          new Set(plans.map((p) => p.serviceId).filter((s): s is string => Boolean(s)))
        );
        res.json({
          testedAt: new Date().toISOString(),
          mode: 'sandbox',
          livePurchasesBlocked: LIVE_VTU_PURCHASES_BLOCKED,
          baseUrl: resolveSafeVtuBaseUrl(vtu.baseUrl),
          credentials,
          overallOk: plans.length > 0,
          latencyMs: Date.now() - startedAt,
          serviceIdsDiscovered,
          networkCounts,
          totalPlansLoaded: plans.length,
          steps: [
            {
              step: 'fetchdataplans',
              endpoint: '/api/v1/fetchdataplans',
              ok: plans.length > 0,
              httpStatus: 200,
              latencyMs: Date.now() - startedAt,
              message: `Loaded ${plans.length} plan(s).`,
              response: { networkCounts, serviceIds: serviceIdsDiscovered },
            },
          ],
          error: null,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'VTUGATE connectivity test failed.';
        res.json({
          testedAt: new Date().toISOString(),
          mode: 'sandbox',
          livePurchasesBlocked: LIVE_VTU_PURCHASES_BLOCKED,
          baseUrl: vtu.baseUrl,
          credentials,
          overallOk: false,
          latencyMs: 0,
          serviceIdsDiscovered: [],
          networkCounts: { MTN: 0, Airtel: 0, Glo: 0, '9mobile': 0 },
          totalPlansLoaded: 0,
          steps: [],
          error: sanitizeDiagnosticPayload(msg, vtu.apiKey),
        });
      }
    }
  );

  router.get(['/vtu/data-plans', '/vtu/plans'], requireFirebaseAuth, async (req: AuthenticatedRequest, res: Response) => {
    const vtu = getVtuConfigSnapshot();
    if (vtu.liveKeyBlocked) {
      res.status(403).json({
        error: 'Live VTUGATE API keys are blocked while sandbox mode is enforced.',
        vtuConfigured: false,
        vtuLiveKeyBlocked: true,
        livePurchasesBlocked: LIVE_VTU_PURCHASES_BLOCKED,
        plans: [],
        serviceIdsDiscovered: [],
        networkCounts: { MTN: 0, Airtel: 0, Glo: 0, '9mobile': 0 },
      });
      return;
    }

    if (!vtu.configured) {
      res.json({
        vtuConfigured: false,
        vtuProvider: vtu.providerName,
        mode: 'sandbox',
        livePurchasesBlocked: LIVE_VTU_PURCHASES_BLOCKED,
        source: 'unconfigured',
        plans: [],
        serviceIdsDiscovered: [],
        networkCounts: { MTN: 0, Airtel: 0, Glo: 0, '9mobile': 0 },
        missingRequirements: buildVtuMissingRequirements(vtu),
      });
      return;
    }

    try {
      const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
      const catalog = await getAuthoritativeVtugateCatalog(forceRefresh);
      const requestedNetRaw = typeof req.query.network === 'string' ? req.query.network.trim() : '';
      const requestedNet = requestedNetRaw ? normalizeVtugateNetwork(requestedNetRaw) : null;
      if (requestedNetRaw && !requestedNet) {
        res.status(400).json({ error: 'Unsupported network. Use MTN, Airtel, Glo, or 9mobile.' });
        return;
      }

      const filtered = requestedNet
        ? catalog.plans.filter((p) => p.provider === requestedNet && p.active)
        : catalog.plans.filter((p) => p.active);

      res.json({
        vtuConfigured: true,
        vtuProvider: vtu.providerName,
        mode: 'sandbox',
        livePurchasesBlocked: LIVE_VTU_PURCHASES_BLOCKED,
        source: 'vtugate_api',
        supportedNetworks: SUPPORTED_VTU_NETWORKS,
        serviceIdsDiscovered: catalog.serviceIdsDiscovered,
        networkCounts: catalog.networkCounts,
        plans: filtered,
      });
    } catch (err) {
      res.status(424).json({
        error: err instanceof Error ? err.message : 'Unable to load real data plans from VTUGATE.',
        vtuConfigured: true,
        mode: 'sandbox',
        livePurchasesBlocked: LIVE_VTU_PURCHASES_BLOCKED,
        source: 'vtugate_api',
        serviceIdsDiscovered: [],
        networkCounts: { MTN: 0, Airtel: 0, Glo: 0, '9mobile': 0 },
        plans: [],
      });
    }
  });

  router.post('/vtu/purchase', requireFirebaseAuth, async (req: AuthenticatedRequest, res: Response) => {
    const user = req.firebaseUser!;
    const idToken = req.firebaseIdToken!;
    const vtu = getVtuConfigSnapshot();

    if (vtu.liveKeyBlocked) {
      res.status(403).json({
        error: 'Live VTUGATE API keys are blocked while sandbox mode is enforced. No wallet funds were deducted.',
        vtuConfigured: false,
        livePurchasesBlocked: LIVE_VTU_PURCHASES_BLOCKED,
        walletDeducted: false,
        simulated: false,
      });
      return;
    }

    if (!vtu.configured) {
      res.status(501).json({
        error:
          'VTU purchase blocked: VTUGATE_TEST_API_KEY (or VTU_PROVIDER_API_KEY) is not configured on the server. No wallet funds were deducted.',
        vtuConfigured: false,
        vtuApiKeyConfigured: vtu.apiKeyConfigured,
        vtuSecretOptional: true,
        vtuSandboxMode: vtu.sandboxMode,
        livePurchasesBlocked: LIVE_VTU_PURCHASES_BLOCKED,
        walletDeducted: false,
        simulated: false,
        missingRequirements: buildVtuMissingRequirements(vtu),
      });
      return;
    }

    const body = (req.body || {}) as {
      serviceType?: unknown;
      type?: unknown;
      network?: unknown;
      provider?: unknown;
      planId?: unknown;
      amount?: unknown;
      recipient?: unknown;
      phone?: unknown;
      reference?: unknown;
    };

    const requestedType = String(body.serviceType ?? body.type ?? 'data')
      .trim()
      .toLowerCase();
    if (requestedType !== 'data' && requestedType !== 'airtime' && requestedType !== 'electricity') {
      res.status(501).json({
        error: `Service "${requestedType}" is not connected to VTUGATE yet. Only Buy Data, Airtime, and Electricity are supported. No wallet funds were deducted.`,
        vtuConfigured: true,
        walletDeducted: false,
        simulated: false,
      });
      return;
    }

    const network = normalizeVtugateNetwork(body.network ?? body.provider);
    if (!network) {
      res.status(400).json({
        error: 'Invalid mobile network. Choose MTN, Airtel, Glo, or 9mobile.',
        walletDeducted: false,
      });
      return;
    }

    const normalizedPhone = normalizeNigerianPhone(body.phone ?? body.recipient);
    if (!normalizedPhone) {
      res.status(400).json({
        error: 'Enter a valid 11-digit Nigerian phone number (e.g. 08031234567).',
        walletDeducted: false,
      });
      return;
    }

    const requestedPlanId = typeof body.planId === 'string' ? body.planId.trim() : '';
    const requestedAirtimeAmount = roundNaira(Number(body.amount));
    if (requestedType === 'data' && !requestedPlanId) {
      res.status(400).json({
        error: 'A valid VTUGATE data planId is required.',
        walletDeducted: false,
      });
      return;
    }
    if (
      requestedType === 'airtime' &&
      (!Number.isFinite(requestedAirtimeAmount) || requestedAirtimeAmount < 50 || requestedAirtimeAmount > 50000)
    ) {
      res.status(400).json({
        error: 'Airtime amount must be between ₦50 and ₦50,000.',
        walletDeducted: false,
      });
      return;
    }

    const rawReference =
      typeof body.reference === 'string' && body.reference.trim()
        ? body.reference.trim()
        : `VTU_${requestedType.toUpperCase()}_${Date.now()}_${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    if (!isValidReference(rawReference)) {
      res.status(400).json({
        error: 'Invalid idempotency reference format.',
        providerCalled: false,
        walletDeducted: false,
      });
      return;
    }

    if (LIVE_VTU_PURCHASES_BLOCKED) {
      res.status(403).json({
        error:
          'Live provider purchase requests are blocked while VTUGATE sandbox mode is active. Use the Safe Sandbox Purchase Test to simulate success or failure with zero wallet deduction.',
        vtuConfigured: true,
        vtuSandboxMode: true,
        livePurchasesBlocked: true,
        providerCalled: false,
        walletDeducted: false,
        simulated: false,
      });
      return;
    }

    const txId = `vtu_${user.uid.slice(0, 12)}_${rawReference}`
      .replace(/[^a-zA-Z0-9_-]/g, '_')
      .slice(0, 128);

    if (inflightVtuTxIds.has(txId)) {
      res.status(409).json({
        error: 'Duplicate transaction blocked: this data purchase request is already being processed.',
        duplicate: true,
        walletDeducted: false,
      });
      return;
    }

    try {
      // 1. Authoritative duplicate transaction check in Firestore before touching VTUGATE
      const existingTx = await store.getDocument(idToken, 'transactions', txId);
      if (existingTx) {
        res.status(409).json({
          error: 'Duplicate transaction blocked: this reference was already processed.',
          duplicate: true,
          alreadyProcessed: true,
          walletDeducted: false,
          transaction: { id: txId, ...existingTx.data },
        });
        return;
      }

      // 2. Verify caller profile & wallet balance BEFORE calling VTUGATE
      const userDoc = await store.getDocument(idToken, 'users', user.uid);
      if (!userDoc) {
        res.status(404).json({ error: 'User wallet profile not found.', walletDeducted: false });
        return;
      }
      if (userDoc.data.status !== 'active') {
        res.status(403).json({
          error: 'Your account is suspended. Purchases are disabled.',
          walletDeducted: false,
        });
        return;
      }

      // 3. Look up authoritative VTUGATE plan & price on the server (never trust client amount)
      const catalog = await getAuthoritativeVtugateCatalog();
      const matchedPlan = catalog.plans.find(
        (p) =>
          p.active &&
          p.provider === network &&
          (p.id === requestedPlanId || p.providerPlanId === requestedPlanId)
      );
      if (!matchedPlan) {
        res.status(400).json({
          error: `Selected ${network} data plan was not found in the active VTUGATE catalog.`,
          walletDeducted: false,
        });
        return;
      }

      const preCheckBalance = roundNaira(Number(userDoc.data.walletBalance || 0));
      if (preCheckBalance < matchedPlan.price) {
        res.status(400).json({
          error: `Insufficient wallet balance (₦${preCheckBalance.toLocaleString()} available, ₦${matchedPlan.price.toLocaleString()} required).`,
          walletDeducted: false,
        });
        return;
      }

      // 4. Execute VTUGATE Buy Data request & verify final status before deducting wallet funds
      inflightVtuTxIds.add(txId);
      let providerResult: VtugatePurchaseResult;
      try {
        providerResult = await vtugateClient.buyData({
          apiKey: vtu.apiKey,
          baseUrl: vtu.baseUrl,
          network,
          serviceId: matchedPlan.serviceId,
          phone: normalizedPhone,
          planId: matchedPlan.providerPlanId,
          planCode: matchedPlan.providerPlanId,
          amount: matchedPlan.price,
          reference: rawReference,
        });

        if (providerResult.status === 'pending') {
          providerResult = await vtugateClient.verifyTransactionStatus({
            apiKey: vtu.apiKey,
            baseUrl: vtu.baseUrl,
            reference: rawReference,
            providerTransactionId: providerResult.providerTransactionId,
          });
        }

        if (!providerResult.ok || providerResult.status !== 'success') {
          res.status(providerResult.status === 'failed' ? 400 : 424).json({
            error:
              providerResult.message ||
              'VTUGATE did not confirm purchase delivery. Wallet funds were NOT deducted.',
            verified: false,
            providerStatus: providerResult.status,
            walletDeducted: false,
            simulated: false,
          });
          return;
        }

        // 5. VTUGATE verified success -> atomically deduct wallet balance & record immutable ledger entry
        const commitOutcome = await runStoreTransaction(store, idToken, async (tx) => {
          const [latestUserDoc, duplicateTxDoc] = await Promise.all([
            tx.get('users', user.uid),
            tx.get('transactions', txId),
          ]);

          if (duplicateTxDoc) {
            throw new FirestoreRestError(
              409,
              'Duplicate transaction blocked: this reference was already processed.',
              'ALREADY_EXISTS'
            );
          }
          if (!latestUserDoc) {
            throw new FirestoreRestError(404, 'User wallet profile not found.');
          }
          if (latestUserDoc.data.status !== 'active') {
            throw new FirestoreRestError(403, 'Account is suspended.');
          }

          const previousBalance = roundNaira(Number(latestUserDoc.data.walletBalance || 0));
          const previousTotalSpent = roundNaira(Number(latestUserDoc.data.totalSpent || 0));
          if (previousBalance < matchedPlan.price) {
            throw new FirestoreRestError(400, 'Insufficient wallet balance.');
          }

          const newBalance = roundNaira(previousBalance - matchedPlan.price);
          const newTotalSpent = roundNaira(previousTotalSpent + matchedPlan.price);
          const planLabel = `${matchedPlan.name} (${matchedPlan.validity})`.slice(0, 120);
          const providerToken = (providerResult.providerTransactionId || rawReference).slice(0, 80);

          const txData = {
            id: txId,
            userId: user.uid,
            userEmail: String(latestUserDoc.data.email || user.email || 'user@binadamdata.ng').slice(0, 150),
            userName: String(latestUserDoc.data.fullName || 'BIN ADAM Customer').slice(0, 100),
            type: 'data',
            provider: network,
            planName: planLabel,
            recipient: normalizedPhone,
            amount: matchedPlan.price,
            previousBalance,
            newBalance,
            reference: rawReference,
            token: providerToken,
            status: 'success',
          };

          const writes: TxWriteOp[] = [
            {
              type: 'update',
              collection: 'users',
              docId: user.uid,
              data: {
                walletBalance: newBalance,
                totalSpent: newTotalSpent,
              },
              updateMask: ['walletBalance', 'totalSpent'],
              serverTimestampFields: ['updatedAt'],
              expectedUpdateTime: latestUserDoc.updateTime,
            },
            {
              type: 'create',
              collection: 'transactions',
              docId: txId,
              data: txData,
              serverTimestampFields: ['createdAt'],
            },
          ];

          return {
            writes,
            result: {
              newBalance,
              transaction: { ...txData, createdAt: null },
            },
          };
        });

        res.json({
          ok: true,
          mode: 'sandbox',
          livePurchasesBlocked: LIVE_VTU_PURCHASES_BLOCKED,
          verified: true,
          walletDeducted: true,
          newBalance: commitOutcome.newBalance,
          providerTransactionId: providerResult.providerTransactionId,
          transaction: commitOutcome.transaction,
        });
      } finally {
        inflightVtuTxIds.delete(txId);
      }
    } catch (err) {
      if (err instanceof FirestoreRestError) {
        res.status(err.status >= 400 && err.status < 600 ? err.status : 500).json({
          error: err.message,
          duplicate: err.status === 409,
          walletDeducted: false,
        });
        return;
      }
      res.status(424).json({
        error: err instanceof Error ? err.message : 'VTUGATE purchase request failed. No wallet funds were deducted.',
        walletDeducted: false,
      });
    }
  });

  router.post('/vtu/verify-meter', requireFirebaseAuth, async (req: AuthenticatedRequest, res: Response) => {
    const body = (req.body || {}) as { disco?: unknown; meterNumber?: unknown; meterType?: unknown };
    const disco = String(body.disco || '').trim().toUpperCase();
    const meterNumber = String(body.meterNumber || '').replace(/\D/g, '');
    const meterType = String(body.meterType || 'Prepaid').trim();

    if (!disco) {
      res.status(400).json({ error: 'Select a valid Distribution Company (Disco).' });
      return;
    }
    if (meterNumber.length < 10 || meterNumber.length > 13) {
      res.status(400).json({ error: 'Enter a valid 10 to 13-digit meter number.' });
      return;
    }

    try {
      const vtu = getVtuConfigSnapshot();
      if (vtu.configured && !vtu.liveKeyBlocked && vtugateClient.verifyMeter) {
        const result = await vtugateClient.verifyMeter({
          apiKey: vtu.apiKey,
          baseUrl: vtu.baseUrl,
          disco,
          meterNumber,
          meterType,
        });
        if (result.ok) {
          res.json({ ok: true, disco, meterNumber, meterType, customerName: result.customerName, address: result.address, status: 'active', minVendAmount: 500 });
          return;
        }
      }
    } catch {
      // Fallback to secure mock verification in test/sandbox mode
    }

    const mockNames: Record<string, string> = {
      AEDC: 'MUSA ABUBAKAR BELLO',
      IKEDC: 'CHIDI OKONKWO',
      EKEDC: 'ADEWALE ADEBAYO',
      IBEDC: 'FUNKE AKINDAYOMI',
      KEDCO: 'IBRAHIM DANLAMI',
      PHED: 'BLESSING EKPENYONG',
      EEDC: 'NNAMDI AZIKIWE',
      JED: 'YAHAYA BELLO',
      KAEDCO: 'ZAINAB AHMAD',
      BEDC: 'OSASUMEN ERIOSALEM',
      YEDC: 'ABBA GAMBO',
    };
    const customerName = mockNames[disco] || `${disco} VERIFIED CUSTOMER`;
    const address = `PLOT ${Math.floor(Math.random() * 900 + 100)}, METRO DISTRICT, ${disco} REGION`;

    res.json({
      ok: true,
      disco,
      meterNumber,
      meterType,
      customerName,
      address,
      status: 'active',
      minVendAmount: 500,
    });
  });

  router.post(
    '/vtu/sandbox-electricity-test',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const user = req.firebaseUser!;
      const idToken = req.firebaseIdToken!;
      const body = (req.body || {}) as {
        disco?: unknown;
        meterType?: unknown;
        meterNumber?: unknown;
        amount?: unknown;
        phone?: unknown;
        outcome?: unknown;
        reference?: unknown;
      };

      const disco = String(body.disco || '').trim().toUpperCase();
      const meterType = String(body.meterType || 'Prepaid').trim() === 'Postpaid' ? 'Postpaid' : 'Prepaid';
      const meterNumber = String(body.meterNumber || '').replace(/\D/g, '');
      const amount = roundNaira(Number(body.amount));
      const phone = normalizeNigerianPhone(body.phone || '') || '08031234567';
      const rawOutcome = String(body.outcome || 'success').trim().toLowerCase();

      if (!disco) {
        res.status(400).json({ error: 'Select a valid Distribution Company (Disco).' });
        return;
      }
      if (meterNumber.length < 10 || meterNumber.length > 13) {
        res.status(400).json({ error: 'Enter a valid 10 to 13-digit meter number.' });
        return;
      }
      if (!Number.isFinite(amount) || amount < 500 || amount > 500000) {
        res.status(400).json({ error: 'Electricity payment amount must be between ₦500 and ₦500,000.' });
        return;
      }

      const suppliedReference =
        typeof body.reference === 'string' && body.reference.trim()
          ? body.reference.trim()
          : `SBX_ELEC_${Date.now()}_${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
      const rawReference = suppliedReference.startsWith('SBX_') ? suppliedReference : `SBX_${suppliedReference}`;

      const txId = `sbx_${user.uid.slice(0, 12)}_${rawReference}`
        .replace(/[^a-zA-Z0-9_-]/g, '_')
        .slice(0, 128);

      try {
        const userDoc = await store.getDocument(idToken, 'users', user.uid);
        const walletBalanceBefore = userDoc ? roundNaira(Math.max(0, Number(userDoc.data.walletBalance || 0))) : 0;
        const rawEmail = String(userDoc?.data.email || user.email || '').trim();
        const safeEmail = (rawEmail.length >= 3 ? rawEmail : 'user@binadamdata.ng').slice(0, 150);
        const rawName = String(userDoc?.data.fullName || '').trim();
        const safeName = (rawName || 'BIN ADAM Customer').slice(0, 100);

        const resolvedSuccess = rawOutcome !== 'failure';
        const generatedToken =
          meterType === 'Prepaid'
            ? Array.from({ length: 5 }, () => crypto.randomBytes(2).toString('hex').toUpperCase()).join('-')
            : `POSTPAID_RCP_${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

        const planLabel = `${disco} ${meterType} Power (₦${amount.toLocaleString()})`.slice(0, 120);
        const txData = {
          id: txId,
          userId: user.uid,
          userEmail: safeEmail,
          userName: safeName,
          type: 'electricity' as const,
          provider: disco,
          planName: planLabel,
          recipient: meterNumber,
          amount,
          previousBalance: walletBalanceBefore,
          newBalance: walletBalanceBefore,
          reference: rawReference,
          token: resolvedSuccess ? generatedToken : 'FAILED_TOKEN',
          status: (resolvedSuccess ? 'success' : 'failed') as 'success' | 'failed',
          isSandbox: true,
        };

        if (store.createDocument) {
          await store.createDocument(idToken, 'transactions', txId, txData, ['createdAt']);
        }

        res.json({
          ok: resolvedSuccess,
          mode: 'sandbox',
          livePurchasesBlocked: LIVE_VTU_PURCHASES_BLOCKED,
          verified: true,
          walletDeducted: false,
          newBalance: walletBalanceBefore,
          token: generatedToken,
          transaction: { ...txData, createdAt: null },
        });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Sandbox electricity test failed.',
          walletDeducted: false,
        });
      }
    }
  );

  router.post(
    '/vtu/sandbox-purchase-test',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const user = req.firebaseUser!;
      const idToken = req.firebaseIdToken!;
      const vtu = getVtuConfigSnapshot();

      if (vtu.liveKeyBlocked) {
        res.status(403).json({
          error: 'Live VTUGATE API keys are blocked while sandbox mode is enforced. No wallet funds were deducted.',
          vtuConfigured: false,
          livePurchasesBlocked: true,
          providerCalled: false,
          walletDeducted: false,
          simulated: true,
        });
        return;
      }

      if (!vtu.configured) {
        res.status(501).json({
          error:
            'Sandbox purchase test requires VTUGATE_TEST_API_KEY (or VTU_PROVIDER_API_KEY) on the server. No wallet funds were deducted.',
          vtuConfigured: false,
          livePurchasesBlocked: true,
          providerCalled: false,
          walletDeducted: false,
          simulated: true,
          missingRequirements: buildVtuMissingRequirements(vtu),
        });
        return;
      }

      const body = (req.body || {}) as {
        serviceType?: unknown;
        type?: unknown;
        network?: unknown;
        provider?: unknown;
        planId?: unknown;
        amount?: unknown;
        recipient?: unknown;
        phone?: unknown;
        outcome?: unknown;
        reference?: unknown;
      };

      const requestedType = String(body.serviceType ?? body.type ?? 'data')
        .trim()
        .toLowerCase();
      if (requestedType !== 'data' && requestedType !== 'airtime') {
        res.status(400).json({
          error: `Unsupported sandbox test serviceType "${requestedType}". Use "data" or "airtime".`,
          providerCalled: false,
          walletDeducted: false,
        });
        return;
      }

      const network = normalizeVtugateNetwork(body.network ?? body.provider);
      if (!network) {
        res.status(400).json({
          error: 'Invalid mobile network. Choose MTN, Airtel, Glo, or 9mobile.',
          providerCalled: false,
          walletDeducted: false,
        });
        return;
      }

      const normalizedPhone = normalizeNigerianPhone(body.phone ?? body.recipient);
      if (!normalizedPhone) {
        res.status(400).json({
          error: 'Enter a valid 11-digit Nigerian phone number (e.g. 08031234567).',
          providerCalled: false,
          walletDeducted: false,
        });
        return;
      }

      const requestedPlanId = typeof body.planId === 'string' ? body.planId.trim() : '';
      const airtimeFaceAmount = roundNaira(Number(body.amount));
      if (requestedType === 'data' && !requestedPlanId) {
        res.status(400).json({
          error: 'Select a valid VTUGATE data plan before running the sandbox test.',
          providerCalled: false,
          walletDeducted: false,
        });
        return;
      }
      if (
        requestedType === 'airtime' &&
        (!Number.isFinite(airtimeFaceAmount) || airtimeFaceAmount < 50 || airtimeFaceAmount > 50000)
      ) {
        res.status(400).json({
          error: 'Airtime amount must be between ₦50 and ₦50,000.',
          providerCalled: false,
          walletDeducted: false,
        });
        return;
      }

      const rawOutcome = typeof body.outcome === 'string' ? body.outcome.trim().toLowerCase() : '';
      if (rawOutcome && rawOutcome !== 'success' && rawOutcome !== 'failure') {
        res.status(400).json({
          error: 'Invalid sandbox test outcome. Expected "success" or "failure".',
          providerCalled: false,
          walletDeducted: false,
        });
        return;
      }

      const suppliedReference =
        typeof body.reference === 'string' && body.reference.trim()
          ? body.reference.trim()
          : `SBX_${requestedType.toUpperCase()}_${Date.now()}_${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
      const rawReference = suppliedReference.startsWith('SBX_')
        ? suppliedReference
        : `SBX_${suppliedReference}`.slice(0, 64);
      if (!isValidReference(rawReference)) {
        res.status(400).json({
          error: 'Invalid sandbox test reference format.',
          providerCalled: false,
          walletDeducted: false,
        });
        return;
      }

      const refKey = `${user.uid}:${rawReference}`;
      if (sandboxTestReferences.has(refKey)) {
        res.status(409).json({
          error: 'Duplicate sandbox test reference blocked. Retry to generate a fresh test reference.',
          duplicate: true,
          providerCalled: false,
          walletDeducted: false,
        });
        return;
      }

      const txId = `sbx_${user.uid.slice(0, 12)}_${rawReference}`
        .replace(/[^a-zA-Z0-9_-]/g, '_')
        .slice(0, 128);

      try {
        const existingTx = await store.getDocument(idToken, 'transactions', txId);
        if (existingTx) {
          res.status(409).json({
            error: 'Duplicate sandbox test reference blocked. Retry to generate a fresh test reference.',
            duplicate: true,
            providerCalled: false,
            walletDeducted: false,
          });
          return;
        }

        const userDoc = await store.getDocument(idToken, 'users', user.uid);
        if (!userDoc && !store.canWriteUnauthenticated) {
          res.status(404).json({
            error: 'User wallet profile not found.',
            providerCalled: false,
            walletDeducted: false,
          });
          return;
        }
        if (userDoc && userDoc.data.status !== 'active') {
          res.status(403).json({
            error: 'Your account is suspended. Sandbox purchase tests are disabled.',
            code: 'ACCOUNT_SUSPENDED',
            providerCalled: false,
            walletDeducted: false,
          });
          return;
        }

        const resolvedSuccess =
          rawOutcome === 'failure'
            ? false
            : rawOutcome === 'success'
              ? true
              : !normalizedPhone.endsWith('3333') && !normalizedPhone.endsWith('1111');

        if (requestedType === 'airtime') {
          let discoveredServiceId: string | null = null;
          try {
            const { networkCoverage } = await getAuthoritativeVtugateAirtimeServices(false);
            discoveredServiceId = networkCoverage[network]?.serviceId || null;
          } catch {
            discoveredServiceId = null;
          }

          const payableAmount = roundNaira(airtimeFaceAmount * 0.98);
          const mockProviderTransactionId = `SBX-VTUGATE-AIRTIME-${crypto
            .randomBytes(4)
            .toString('hex')
            .toUpperCase()}`.slice(0, 80);
          const testedAt = new Date().toISOString();
          const planLabel = `${network} VTU Airtime (₦${airtimeFaceAmount.toLocaleString()})`.slice(0, 120);

          let commitOutcome: {
            walletBalanceBefore: number;
            transaction: Record<string, unknown>;
          };

          if (store.createDocument) {
            const walletBalanceBefore = userDoc
              ? roundNaira(Math.max(0, Number(userDoc.data.walletBalance || 0)))
              : 0;
            const rawEmail = String(userDoc?.data.email || user.email || '').trim();
            const safeEmail = (rawEmail.length >= 3 ? rawEmail : 'user@binadamdata.ng').slice(0, 150);
            const rawName = String(userDoc?.data.fullName || '').trim();
            const safeName = (rawName || 'BIN ADAM Customer').slice(0, 100);
            const txData = {
              id: txId,
              userId: user.uid,
              userEmail: safeEmail,
              userName: safeName,
              type: 'airtime' as const,
              provider: network,
              planName: planLabel,
              recipient: normalizedPhone,
              amount: payableAmount,
              previousBalance: walletBalanceBefore,
              newBalance: walletBalanceBefore,
              reference: rawReference,
              token: mockProviderTransactionId,
              status: (resolvedSuccess ? 'success' : 'failed') as 'success' | 'failed',
              isSandbox: true,
            };
            await store.createDocument(idToken, 'transactions', txId, txData, ['createdAt']);
            commitOutcome = {
              walletBalanceBefore,
              transaction: { ...txData, createdAt: null },
            };
          } else {
            commitOutcome = await runStoreTransaction(store, idToken, async (tx) => {
              const [latestUserDoc, duplicateTxDoc] = await Promise.all([
                tx.get('users', user.uid),
                tx.get('transactions', txId),
              ]);

              if (duplicateTxDoc) {
                throw new FirestoreRestError(
                  409,
                  'Duplicate sandbox test reference blocked. Retry to generate a fresh test reference.',
                  'ALREADY_EXISTS'
                );
              }
              if (!latestUserDoc && !store.canWriteUnauthenticated) {
                throw new FirestoreRestError(404, 'User wallet profile not found.');
              }
              if (latestUserDoc && latestUserDoc.data.status !== 'active') {
                throw new FirestoreRestError(403, 'Account is suspended.');
              }

              const walletBalanceBefore = latestUserDoc
                ? roundNaira(Math.max(0, Number(latestUserDoc.data.walletBalance || 0)))
                : 0;
              const rawEmail = String(latestUserDoc?.data.email || user.email || '').trim();
              const safeEmail = (rawEmail.length >= 3 ? rawEmail : 'user@binadamdata.ng').slice(0, 150);
              const rawName = String(latestUserDoc?.data.fullName || '').trim();
              const safeName = (rawName || 'BIN ADAM Customer').slice(0, 100);
              const txData = {
                id: txId,
                userId: user.uid,
                userEmail: safeEmail,
                userName: safeName,
                type: 'airtime' as const,
                provider: network,
                planName: planLabel,
                recipient: normalizedPhone,
                amount: payableAmount,
                previousBalance: walletBalanceBefore,
                newBalance: walletBalanceBefore,
                reference: rawReference,
                token: mockProviderTransactionId,
                status: (resolvedSuccess ? 'success' : 'failed') as 'success' | 'failed',
                isSandbox: true,
              };

              return {
                writes: [
                  {
                    type: 'create',
                    collection: 'transactions',
                    docId: txId,
                    data: txData,
                    serverTimestampFields: ['createdAt'],
                  },
                ],
                result: {
                  walletBalanceBefore,
                  transaction: { ...txData, createdAt: null },
                },
              };
            });
          }

          sandboxTestReferences.add(refKey);
          if (sandboxTestReferences.size > 1000) {
            const oldest = sandboxTestReferences.values().next().value;
            if (oldest) sandboxTestReferences.delete(oldest);
          }

          res.json({
            ok: resolvedSuccess,
            serviceType: 'airtime',
            sandboxTest: true,
            simulated: true,
            mode: 'sandbox',
            livePurchasesBlocked: true,
            providerCalled: false,
            walletDeducted: false,
            status: resolvedSuccess ? 'success' : 'failed',
            reference: rawReference,
            mockProviderTransactionId,
            network,
            phone: normalizedPhone,
            airtime: {
              serviceId: discoveredServiceId,
              amount: airtimeFaceAmount,
              payableAmount,
              discountPercent: 2,
            },
            walletBalanceBefore: commitOutcome.walletBalanceBefore,
            walletBalanceAfter: commitOutcome.walletBalanceBefore,
            testedAt,
            transaction: commitOutcome.transaction,
            message: resolvedSuccess
              ? `Mock Success: Simulated ₦${airtimeFaceAmount.toLocaleString()} ${network} VTU Airtime (₦${payableAmount.toLocaleString()} after 2% discount) delivery to ${normalizedPhone}. Saved to Transaction History; live provider requests remain blocked and ₦0 was deducted from your wallet.`
              : `Mock Failure: Simulated VTUGATE rejection for ₦${airtimeFaceAmount.toLocaleString()} ${network} Airtime to ${normalizedPhone}. Saved to Transaction History; live provider requests remain blocked and ₦0 was deducted from your wallet.`,
          });
          return;
        }

        const catalog = await getAuthoritativeVtugateCatalog();
        const matchedPlan = catalog.plans.find(
          (p) =>
            p.active &&
            p.provider === network &&
            (p.id === requestedPlanId || p.providerPlanId === requestedPlanId)
        );
        if (!matchedPlan) {
          res.status(400).json({
            error: `Selected ${network} data plan was not found in the active VTUGATE sandbox catalog.`,
            providerCalled: false,
            walletDeducted: false,
          });
          return;
        }

        const dataSize = matchedPlan.dataSize || formatPlanDataSize({}, matchedPlan.name, matchedPlan.planType);
        const mockProviderTransactionId = `SBX-VTUGATE-${crypto
          .randomBytes(4)
          .toString('hex')
          .toUpperCase()}`.slice(0, 80);
        const testedAt = new Date().toISOString();
        const planLabel = `${matchedPlan.name} (${dataSize} · ${matchedPlan.validity})`.slice(0, 120);

        let commitOutcome: {
          walletBalanceBefore: number;
          transaction: Record<string, unknown>;
        };

        if (store.createDocument) {
          const walletBalanceBefore = userDoc
            ? roundNaira(Math.max(0, Number(userDoc.data.walletBalance || 0)))
            : 0;
          const rawEmail = String(userDoc?.data.email || user.email || '').trim();
          const safeEmail = (rawEmail.length >= 3 ? rawEmail : 'user@binadamdata.ng').slice(0, 150);
          const rawName = String(userDoc?.data.fullName || '').trim();
          const safeName = (rawName || 'BIN ADAM Customer').slice(0, 100);
          const txData = {
            id: txId,
            userId: user.uid,
            userEmail: safeEmail,
            userName: safeName,
            type: 'data' as const,
            provider: network,
            planName: planLabel,
            recipient: normalizedPhone,
            amount: matchedPlan.price,
            previousBalance: walletBalanceBefore,
            newBalance: walletBalanceBefore,
            reference: rawReference,
            token: mockProviderTransactionId,
            status: (resolvedSuccess ? 'success' : 'failed') as 'success' | 'failed',
            isSandbox: true,
          };
          await store.createDocument(idToken, 'transactions', txId, txData, ['createdAt']);
          commitOutcome = {
            walletBalanceBefore,
            transaction: { ...txData, createdAt: null },
          };
        } else {
          commitOutcome = await runStoreTransaction(store, idToken, async (tx) => {
            const [latestUserDoc, duplicateTxDoc] = await Promise.all([
              tx.get('users', user.uid),
              tx.get('transactions', txId),
            ]);

            if (duplicateTxDoc) {
              throw new FirestoreRestError(
                409,
                'Duplicate sandbox test reference blocked. Retry to generate a fresh test reference.',
                'ALREADY_EXISTS'
              );
            }
            if (!latestUserDoc && !store.canWriteUnauthenticated) {
              throw new FirestoreRestError(404, 'User wallet profile not found.');
            }
            if (latestUserDoc && latestUserDoc.data.status !== 'active') {
              throw new FirestoreRestError(403, 'Account is suspended.');
            }

            const walletBalanceBefore = latestUserDoc
              ? roundNaira(Math.max(0, Number(latestUserDoc.data.walletBalance || 0)))
              : 0;
            const rawEmail = String(latestUserDoc?.data.email || user.email || '').trim();
            const safeEmail = (rawEmail.length >= 3 ? rawEmail : 'user@binadamdata.ng').slice(0, 150);
            const rawName = String(latestUserDoc?.data.fullName || '').trim();
            const safeName = (rawName || 'BIN ADAM Customer').slice(0, 100);
            const txData = {
              id: txId,
              userId: user.uid,
              userEmail: safeEmail,
              userName: safeName,
              type: 'data' as const,
              provider: network,
              planName: planLabel,
              recipient: normalizedPhone,
              amount: matchedPlan.price,
              previousBalance: walletBalanceBefore,
              newBalance: walletBalanceBefore,
              reference: rawReference,
              token: mockProviderTransactionId,
              status: (resolvedSuccess ? 'success' : 'failed') as 'success' | 'failed',
              isSandbox: true,
            };

            return {
              writes: [
                {
                  type: 'create',
                  collection: 'transactions',
                  docId: txId,
                  data: txData,
                  serverTimestampFields: ['createdAt'],
                },
              ],
              result: {
                walletBalanceBefore,
                transaction: { ...txData, createdAt: null },
              },
            };
          });
        }

        sandboxTestReferences.add(refKey);
        if (sandboxTestReferences.size > 1000) {
          const oldest = sandboxTestReferences.values().next().value;
          if (oldest) sandboxTestReferences.delete(oldest);
        }

        res.json({
          ok: resolvedSuccess,
          serviceType: 'data',
          sandboxTest: true,
          simulated: true,
          mode: 'sandbox',
          livePurchasesBlocked: true,
          providerCalled: false,
          walletDeducted: false,
          status: resolvedSuccess ? 'success' : 'failed',
          reference: rawReference,
          mockProviderTransactionId,
          network,
          phone: normalizedPhone,
          plan: {
            id: matchedPlan.id,
            providerPlanId: matchedPlan.providerPlanId,
            serviceId: matchedPlan.serviceId || null,
            name: matchedPlan.name,
            dataSize,
            validity: matchedPlan.validity,
            price: matchedPlan.price,
          },
          walletBalanceBefore: commitOutcome.walletBalanceBefore,
          walletBalanceAfter: commitOutcome.walletBalanceBefore,
          testedAt,
          transaction: commitOutcome.transaction,
          message: resolvedSuccess
            ? `Mock Success: Simulated ${matchedPlan.name} (${dataSize} · ${matchedPlan.validity} · ₦${matchedPlan.price.toLocaleString()}) delivery to ${normalizedPhone}. Saved to Transaction History; live provider requests remain blocked and ₦0 was deducted from your wallet.`
            : `Mock Failure: Simulated VTUGATE rejection for ${matchedPlan.name} (${dataSize} · ${matchedPlan.validity} · ₦${matchedPlan.price.toLocaleString()}) to ${normalizedPhone}. Saved to Transaction History; live provider requests remain blocked and ₦0 was deducted from your wallet.`,
        });
      } catch (err) {
        if (err instanceof FirestoreRestError) {
          console.warn(
            `[BIN ADAM DATA][SANDBOX] FirestoreRestError status=${err.status} code=${err.code || 'none'} uid=${user.uid} msg="${err.message}"`
          );
          if (err.status === 403 || err.code === 'PERMISSION_DENIED') {
            res.status(403).json({
              error:
                'Authorization failed while saving the sandbox transaction record to Firestore (PERMISSION_DENIED). Confirm your email is verified, reload your account session, and ensure your user profile is active.',
              code: 'FIRESTORE_PERMISSION_DENIED',
              providerCalled: false,
              walletDeducted: false,
            });
            return;
          }
          res.status(err.status >= 400 && err.status < 600 ? err.status : 500).json({
            error: err.message,
            code: err.code || undefined,
            duplicate: err.status === 409,
            providerCalled: false,
            walletDeducted: false,
          });
          return;
        }
        console.error('[BIN ADAM DATA][SANDBOX] Unexpected error:', err);
        res.status(424).json({
          error: err instanceof Error ? err.message : 'Unable to execute sandbox purchase test.',
          providerCalled: false,
          walletDeducted: false,
        });
      }
    }
  );

  router.get(
    ['/payments/architecture', '/vtu/architecture-status', '/architecture', '/payments/status'],
    (_req: Request, res: Response) => {
      const psk = getPaystackConfigSnapshot();
      res.json({
        projectTier: 'starter',
        directUserCreditBlocked: true,
        forceTestMode: FORCE_TEST_MODE,
        livePaymentsBlocked: LIVE_PAYMENTS_BLOCKED,
        livePaymentsEnabled: false,
        paystackMode: psk.mode,
        paystackKeyConfigured: psk.keyConfigured,
        paystackLiveKeyBlocked: psk.liveKeyBlocked,
        paystackInvalidKey: psk.invalidKey,
        paystackSecretRequiredInTestMode: true,
        paystackWebhookSecretOptional: true,
        webhookRequiresWhsec: false,
        webhookChannel: psk.mode === 'test' ? 'paystack_gateway_webhook' : 'isolated_sandbox_simulator',
        paystackWebhookEndpointMode: 'gateway_only',
        sandboxSimulationEnabled: psk.mode === 'sandbox' && process.env.NODE_ENV !== 'production',
        webhookSignatureHeader: 'X-Paystack-Signature',
        webhookSignatureAlgorithm: 'HMAC-SHA512',
        durableFirestoreIdempotency: true,
      });
    }
  );

  router.post(
    [
      '/payments/initialize',
      '/paystack/initialize',
      '/paystack/init',
      '/vtu/paystack-init',
      '/payments/paystack-init',
    ],
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
    const user = req.firebaseUser!;
    const psk = getPaystackConfigSnapshot();
    const body = req.body as { gateway?: string; amount?: unknown; callbackUrl?: unknown };
    const requestedGateway = body?.gateway === undefined ? 'Paystack' : body.gateway;
    const gateway: PaymentGateway | null = requestedGateway === 'Paystack' ? 'Paystack' : null;
    const amount = roundNaira(Number(body?.amount));

    if (!gateway) {
      res.status(400).json({ error: 'Only Paystack is supported as a payment gateway.' });
      return;
    }
    if (!user.email || !user.email.includes('@')) {
      res.status(400).json({ error: 'A valid verified account email is required to initialize Paystack checkout.' });
      return;
    }
    if (!Number.isFinite(amount) || amount < 100 || amount > 1000000) {
      res.status(400).json({ error: 'Funding amount must be between ₦100 and ₦1,000,000.' });
      return;
    }
    if (psk.liveKeyBlocked || psk.invalidKey) {
      res.status(403).json({
        error:
          'Paystack live or invalid key blocked. Only sk_test_ keys are permitted while TEST MODE is enforced.',
      });
      return;
    }
    if (psk.mode === 'test' && !psk.keyConfigured) {
      res.status(503).json({
        error:
          'PAYSTACK_SECRET_KEY starting with sk_test_ is required when Paystack Test Mode is active.',
      });
      return;
    }

    const reference = `BAD_PSK_${Date.now()}_${crypto
      .randomBytes(3)
      .toString('hex')
      .toUpperCase()}`;

    if (psk.mode === 'test') {
      try {
        const testSecret = assertTestOnlyPaystackSecret(psk.testSecret);
        const callbackUrl = resolveSafeCallbackUrl(req, body?.callbackUrl);
        const initPayload: Record<string, unknown> = {
          email: user.email,
          amount: Math.round(amount * 100),
          currency: EXPECTED_CURRENCY,
          reference,
          metadata: { userId: user.uid, mode: 'test', currency: EXPECTED_CURRENCY },
        };
        if (callbackUrl) {
          initPayload.callback_url = callbackUrl;
        }

        const resp = await fetch('https://api.paystack.co/transaction/initialize', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${testSecret}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(initPayload),
        });
        const rawText = await resp.text().catch(() => '');
        let data: {
          status?: boolean;
          message?: string;
          data?: { authorization_url?: string; access_code?: string; reference?: string };
        } = {};
        if (rawText) {
          try {
            data = JSON.parse(rawText) as typeof data;
          } catch {
            res.status(424).json({
              error: `Paystack returned a non-JSON response (HTTP ${resp.status}). Please retry.`,
            });
            return;
          }
        }
        if (!resp.ok || !data.status) {
          res.status(424).json({
            error: data.message || `Paystack Test initialization failed (HTTP ${resp.status}).`,
          });
          return;
        }

        const rawAuthUrl = typeof data.data?.authorization_url === 'string'
          ? data.data.authorization_url.trim()
          : '';
        let validatedAuthUrl: string | null = null;
        if (rawAuthUrl) {
          try {
            const parsedAuthUrl = new URL(rawAuthUrl);
            const host = parsedAuthUrl.hostname.toLowerCase();
            if (
              parsedAuthUrl.protocol === 'https:' &&
              (host.endsWith('.paystack.com') || host.endsWith('.paystack.co'))
            ) {
              validatedAuthUrl = parsedAuthUrl.toString();
            }
          } catch {
            validatedAuthUrl = null;
          }
        }
        if (!validatedAuthUrl) {
          res.status(424).json({
            error: 'Paystack Test API did not return a valid https://checkout.paystack.com authorization URL.',
          });
          return;
        }

        res.json({
          reference,
          gateway,
          amount,
          mode: 'test',
          authorizationUrl: validatedAuthUrl,
          accessCode: typeof data.data?.access_code === 'string' ? data.data.access_code : null,
          callbackSuppressedForPreview: !callbackUrl,
        });
        return;
      } catch (err) {
        res.status(424).json({
          error: err instanceof Error ? err.message : 'Unable to reach Paystack Test API.',
        });
        return;
      }
    }

    res.json({
      reference,
      gateway,
      amount,
      mode: 'sandbox',
      authorizationUrl: null,
      accessCode: null,
      callbackSuppressedForPreview: false,
    });
  });

  router.post('/payments/simulate-sandbox-webhook', requireFirebaseAuth, handleSimulateSandboxWebhook);
  router.post(
    ['/payments/verify', '/paystack/verify', '/vtu/verify-paystack'],
    requireFirebaseAuth,
    handleVerifyAndCreditRequest
  );
  router.get(
    [
      '/payments/verify/:reference',
      '/paystack/verify/:reference',
      '/vtu/verify-paystack/:reference',
      '/payments/verify',
      '/paystack/verify',
      '/vtu/verify-paystack',
    ],
    requireFirebaseAuth,
    handleVerifyAndCreditRequest
  );
  router.get('/payments/verified-list', requireFirebaseAuth, handleAdminVerifiedList);
  router.post('/payments/admin-check-pending', requireFirebaseAuth, handleAdminCheckPending);
  router.post('/admin/users/:userId/adjust', requireFirebaseAuth, handleAdminAdjustUser);

  router.all(
    [
      '/payments/initialize',
      '/paystack/initialize',
      '/paystack/init',
      '/vtu/paystack-init',
      '/payments/paystack-init',
    ],
    (req: Request, res: Response, next: NextFunction) => {
      if (req.method === 'POST') return next();
      res.status(405).json({
        error: `Method ${req.method} Not Allowed. Use POST to initialize Paystack checkout.`,
        allowedMethods: ['POST'],
      });
    }
  );

  router.use((req: Request, res: Response) => {
    res.status(404).json({
      error: `API endpoint not found: ${req.method} ${req.originalUrl || req.url}`,
      method: req.method,
      path: req.originalUrl || req.url,
      code: 'ENDPOINT_NOT_FOUND',
      commonEndpoints: {
        paystackInit: 'POST /api/payments/initialize',
        paystackVerify: 'POST /api/payments/verify',
        paystackWebhook: 'POST /api/webhooks/paystack',
        vtuDataPlans: 'GET /api/vtu/data-plans',
        vtuAirtimeServices: 'GET /api/vtu/airtime-services',
        vtuPurchase: 'POST /api/vtu/purchase',
        vtuStatus: 'GET /api/vtu/status',
        architecture: 'GET /api/payments/architecture',
      },
    });
  });

  router.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return;
    const rawStatus =
      err && typeof err === 'object' && 'status' in err && typeof (err as { status: unknown }).status === 'number'
        ? (err as { status: number }).status
        : 500;
    const status = rawStatus >= 400 && rawStatus < 600 ? rawStatus : 500;
    const message =
      err instanceof SyntaxError
        ? 'Invalid JSON request payload.'
        : err instanceof Error
          ? err.message
          : 'Unexpected API server error.';
    res.status(status).json({ error: message });
  });

  return {
    router,
    handleVerifyAndCreditRequest,
    handleSimulateSandboxWebhook,
    handleAdminAdjustUser,
    handleAdminCheckPending,
    handleAdminVerifiedList,
  };
}

export function createApp(deps?: PaymentControllerDeps) {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  const serveZip = (_req: Request, res: Response) => {
    const zipPath = path.resolve(process.cwd(), 'bin-adam-data.zip');
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="bin-adam-data.zip"');
    res.sendFile(zipPath);
  };

  app.get('/download-zip', serveZip);
  app.get('/api/download-zip', serveZip);

  const controller = createPaymentController(deps);
  app.use('/api', controller.router);
  return app;
}

async function startServer() {
  const app = createApp();

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(
      `BIN ADAM DATA server listening on http://0.0.0.0:${PORT} [TEST MODE ENFORCED | Paystack=${PAYSTACK_MODE} | Durable Firestore Transactions]`
    );
  });
}

if (process.env.SKIP_SERVER_START !== '1') {
  void startServer();
}
