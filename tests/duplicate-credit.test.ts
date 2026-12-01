import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import type { DecodedIdToken } from 'firebase-admin/auth';

process.env.SKIP_SERVER_START = '1';

import type {
  DurablePaymentStore,
  StoredDoc,
  StoreTransaction,
  TxWriteOp,
  VtugateDataPlan,
  VtugateGatewayClient,
} from '../server.ts';

import {
  extractPlanDataSize,
  isValidNigerianPhone,
  normalizeNigerianPhoneClient,
} from '../src/data/vtuCatalog.ts';

import {
  formatFirebaseSessionError,
  formatVerificationEmailError,
  inspectFirebaseAuthVerification,
  isTransientNetworkError,
  prepareFreshBearerHeaders,
  reloadVerificationStatus,
  sendVerificationEmailForUser,
  withOperationTimeout,
} from '../src/lib/authVerification.ts';

const serverMod = await import('../server.ts');
const {
  createApp,
  FirestoreRestError,
  isEphemeralAiStudioHost,
  normalizeNigerianPhone,
  parseVtugatePlansPayload,
  parseVtugateServicesPayload,
  processPaystackGatewayWebhook,
  processSandboxWebhookSimulation,
  processVerifiedPaystackWebhook,
  resolvePaystackWebhookSecrets,
  resolveSafeCallbackUrl,
  resolveSafeVtuBaseUrl,
  verifyHmacSha512,
  verifyPaystackWebhookSignature,
} = serverMod;

/**
 * Shared durable transactional Firestore simulator.
 * Implements readWrite transaction snapshots, ABORTED contention errors,
 * ALREADY_EXISTS on create, and expectedUpdateTime precondition checks
 * across independent server instances and simulated server restarts.
 */
class InMemoryTransactionalFirestore implements DurablePaymentStore {
  readonly canWriteUnauthenticated = true;
  private collections = new Map<string, Map<string, { version: number; data: Record<string, unknown> }>>();
  private txCounter = 0;

  private ensureCol(name: string) {
    let col = this.collections.get(name);
    if (!col) {
      col = new Map();
      this.collections.set(name, col);
    }
    return col;
  }

  seed(collection: string, docId: string, data: Record<string, unknown>) {
    this.ensureCol(collection).set(docId, {
      version: 1,
      data: structuredClone(data),
    });
  }

  inspect(collection: string, docId: string): Record<string, unknown> | null {
    const entry = this.collections.get(collection)?.get(docId);
    return entry ? structuredClone(entry.data) : null;
  }

  count(collection: string): number {
    return this.collections.get(collection)?.size ?? 0;
  }

  async getDocument(_idToken: string | null, collection: string, docId: string): Promise<StoredDoc | null> {
    const entry = this.collections.get(collection)?.get(docId);
    if (!entry) return null;
    return {
      name: `projects/test/databases/test/documents/${collection}/${docId}`,
      updateTime: String(entry.version),
      data: structuredClone(entry.data),
    };
  }

  async listDocuments(_idToken: string | null, collection: string, limit = 100): Promise<StoredDoc[]> {
    const col = this.ensureCol(collection);
    return Array.from(col.entries())
      .slice(0, limit)
      .map(([docId, entry]) => ({
        name: `projects/test/databases/test/documents/${collection}/${docId}`,
        updateTime: String(entry.version),
        data: structuredClone(entry.data),
      }));
  }

  async beginTransaction(_idToken: string | null): Promise<StoreTransaction> {
    this.txCounter += 1;
    const readVersions = new Map<string, number>();

    return {
      get: async (collection: string, docId: string): Promise<StoredDoc | null> => {
        // Yield briefly to increase interleaving during concurrency tests
        await new Promise((r) => setTimeout(r, 3));
        const key = `${collection}/${docId}`;
        const entry = this.collections.get(collection)?.get(docId);
        const currentVer = entry ? entry.version : 0;
        if (!readVersions.has(key)) {
          readVersions.set(key, currentVer);
        }
        if (!entry) return null;
        return {
          name: `projects/test/databases/test/documents/${collection}/${docId}`,
          updateTime: String(entry.version),
          data: structuredClone(entry.data),
        };
      },
      commit: async (writes: TxWriteOp[]): Promise<void> => {
        await new Promise((r) => setTimeout(r, 5));
        // 1. Validate snapshot consistency for every read doc
        for (const [key, expectedVer] of readVersions.entries()) {
          const [col, id] = key.split('/');
          const actualVer = this.collections.get(col)?.get(id)?.version ?? 0;
          if (actualVer !== expectedVer) {
            throw new FirestoreRestError(409, `Transaction aborted due to concurrent modification on ${key}.`, 'ABORTED');
          }
        }

        // 2. Validate write preconditions
        for (const op of writes) {
          const existing = this.collections.get(op.collection)?.get(op.docId);
          if (op.type === 'create' && existing) {
            throw new FirestoreRestError(409, `Document ${op.collection}/${op.docId} already exists.`, 'ALREADY_EXISTS');
          }
          if (op.type === 'update') {
            if (!existing) {
              throw new FirestoreRestError(404, `Document ${op.collection}/${op.docId} not found.`, 'NOT_FOUND');
            }
            if (op.expectedUpdateTime && String(existing.version) !== op.expectedUpdateTime) {
              throw new FirestoreRestError(409, `Precondition failed for ${op.collection}/${op.docId}.`, 'FAILED_PRECONDITION');
            }
          }
        }

        // 3. Apply atomically
        const nowIso = new Date().toISOString();
        for (const op of writes) {
          const col = this.ensureCol(op.collection);
          if (op.type === 'delete') {
            col.delete(op.docId);
            continue;
          }
          if (op.type === 'create') {
            const nextData = structuredClone(op.data || {});
            for (const tsField of op.serverTimestampFields || []) {
              nextData[tsField] = nowIso;
            }
            col.set(op.docId, { version: 1, data: nextData });
            continue;
          }
          const prev = col.get(op.docId)!;
          const merged = { ...structuredClone(prev.data), ...structuredClone(op.data || {}) };
          for (const tsField of op.serverTimestampFields || []) {
            merged[tsField] = nowIso;
          }
          col.set(op.docId, { version: prev.version + 1, data: merged });
        }
      },
      rollback: async (): Promise<void> => {},
    };
  }
}

async function startTestHttpServer(app: ReturnType<typeof createApp>): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

function makeFakeVerifier(): (token: string) => Promise<DecodedIdToken> {
  const tokens: Record<string, DecodedIdToken> = {
    'admin-token': {
      uid: 'admin_uid_1',
      email: 'usmndam8042@gmail.com',
      email_verified: true,
    } as DecodedIdToken,
    'customer-token': {
      uid: 'user_1',
      email: 'customer@example.com',
      email_verified: true,
    } as DecodedIdToken,
    'other-user-token': {
      uid: 'user_2',
      email: 'other@example.com',
      email_verified: true,
    } as DecodedIdToken,
  };
  return async (token: string) => {
    const decoded = tokens[token];
    if (!decoded) throw new Error('Invalid test token');
    return decoded;
  };
}

test('1. Paystack HMAC-SHA512 signature & NGN currency validation', async () => {
  const secret = 'sk_test_mock_secret_for_unit_test_only';
  const payload = JSON.stringify({
    event: 'charge.success',
    data: { reference: 'BAD_PSK_UNIT_SIG_01', status: 'success', amount: 200000, currency: 'NGN' },
  });
  const validSig = crypto.createHmac('sha512', secret).update(Buffer.from(payload)).digest('hex');

  assert.equal(verifyHmacSha512(Buffer.from(payload), validSig, secret), true);
  assert.equal(verifyHmacSha512(Buffer.from(payload), 'tampered_sig', secret), false);

  const store = new InMemoryTransactionalFirestore();
  const usdPaystackRes = await processVerifiedPaystackWebhook(
    {
      event: 'charge.success',
      data: { reference: 'BAD_PSK_UNIT_USD_01', status: 'success', amount: 200000, currency: 'USD' },
    },
    {
      store,
      verifyApiFn: async (ref) => ({
        ok: true,
        gatewayStatus: 'success',
        reference: ref,
        amountNaira: 2000,
        amountKobo: 200000,
        currency: 'USD',
        gatewayTransactionId: 101,
        gatewayResponse: 'Approved',
        metadataUserId: 'user_test_1',
      }),
    }
  );
  assert.equal(usdPaystackRes.statusCode, 400);
  assert.match(String(usdPaystackRes.body.error), /Currency mismatch/i);
  assert.equal('processVerifiedMonnifyWebhook' in serverMod, false, 'Monnify webhook handler must be removed');
});

test('2. Duplicate Paystack webhooks persist to Firestore and reject replays across concurrent calls & server restarts', async () => {
  const store = new InMemoryTransactionalFirestore();
  const pskRef = `BAD_PSK_DUP_WH_${Date.now()}`;
  store.seed('paymentReferences', pskRef, {
    reference: pskRef,
    userId: 'user_1',
    transactionId: 'tx_wh_1',
    gateway: 'Paystack',
    amount: 1500,
  });

  let pskApiCalls = 0;
  const mockPaystackApi = async (reference: string) => {
    pskApiCalls += 1;
    await new Promise((r) => setTimeout(r, 15));
    return {
      ok: true,
      gatewayStatus: 'success' as const,
      reference,
      amountNaira: 1500,
      amountKobo: 150000,
      currency: 'NGN',
      gatewayTransactionId: 9001,
      gatewayResponse: 'Successful',
      metadataUserId: 'user_1',
    };
  };

  const pskPayload = {
    event: 'charge.success',
    data: {
      id: 9001,
      reference: pskRef,
      status: 'success',
      amount: 150000,
      currency: 'NGN',
      metadata: { userId: 'user_1' },
    },
  };

  // Concurrent burst across 5 webhook deliveries + sequential deliveries
  const concurrent = await Promise.all(
    Array.from({ length: 5 }, () =>
      processVerifiedPaystackWebhook(pskPayload, {
        store,
        mode: 'test',
        verifyApiFn: mockPaystackApi,
      })
    )
  );
  const seq1 = await processVerifiedPaystackWebhook(pskPayload, {
    store,
    mode: 'test',
    verifyApiFn: mockPaystackApi,
  });

  // Simulate full server restart by instantiating a brand-new Express controller with zero shared JS memory
  const restartedApp = createApp({
    store,
    paystackMode: 'test',
    verifyIdTokenFn: makeFakeVerifier(),
    verifyApiFn: mockPaystackApi,
  });
  const restartedServer = await startTestHttpServer(restartedApp);
  try {
    // Replay webhook directly via processVerifiedPaystackWebhook after simulated restart
    const postRestartReplay = await processVerifiedPaystackWebhook(pskPayload, {
      store,
      mode: 'test',
      verifyApiFn: mockPaystackApi,
    });

    const all = [...concurrent, seq1, postRestartReplay];
    assert.equal(all.filter((r) => r.body.verified === true).length, 1, 'Only 1 webhook delivery must verify and persist');
    assert.equal(all.filter((r) => r.body.duplicate === true).length, 6, 'All 6 duplicate deliveries must be blocked');
    assert.equal(postRestartReplay.body.duplicate, true);
    assert.equal(postRestartReplay.body.credited, false);
    assert.equal(postRestartReplay.body.persistedToFirestore, true);

    const persistedWebhook = store.inspect('webhookEvents', pskRef);
    assert.ok(persistedWebhook, 'Webhook event must be persisted in Firestore webhookEvents collection');
    assert.equal(persistedWebhook.processingStatus, 'verified');
    assert.equal(persistedWebhook.reference, pskRef);
    assert.equal(persistedWebhook.amount, 1500);
    // Pre-check skips Paystack API completely on post-persistence replays
    assert.ok(pskApiCalls <= 5, 'Duplicate replay after persistence should not call Paystack again');
  } finally {
    await restartedServer.close();
  }
});

test('3. Reject abandoned, failed, and pending Paystack payments without crediting', async () => {
  const store = new InMemoryTransactionalFirestore();

  const abandonedPaystack = await processVerifiedPaystackWebhook(
    {
      event: 'charge.success',
      data: { reference: 'BAD_PSK_ABANDONED_01', status: 'success', amount: 100000, currency: 'NGN' },
    },
    {
      store,
      mode: 'test',
      verifyApiFn: async (ref) => ({
        ok: false,
        gatewayStatus: 'abandoned',
        reference: ref,
        amountNaira: 1000,
        amountKobo: 100000,
        currency: 'NGN',
        gatewayTransactionId: 501,
        gatewayResponse: 'Abandoned by user',
        metadataUserId: 'user_1',
        errorMessage: 'Paystack payment was abandoned.',
        httpStatus: 400,
      }),
    }
  );
  assert.equal(abandonedPaystack.ok, false);
  assert.equal(abandonedPaystack.statusCode, 400);
  assert.equal(abandonedPaystack.body.credited, false);

  const pendingPaystack = await processVerifiedPaystackWebhook(
    {
      event: 'charge.success',
      data: { reference: 'BAD_PSK_PENDING_01', status: 'success', amount: 100000, currency: 'NGN' },
    },
    {
      store,
      mode: 'test',
      verifyApiFn: async (ref) => ({
        ok: false,
        gatewayStatus: 'pending',
        reference: ref,
        amountNaira: 0,
        amountKobo: 0,
        currency: 'NGN',
        gatewayTransactionId: 502,
        gatewayResponse: 'Ongoing',
        metadataUserId: 'user_1',
        errorMessage: 'Paystack transaction is pending.',
        httpStatus: 402,
      }),
    }
  );
  assert.equal(pendingPaystack.ok, false);
  assert.equal(pendingPaystack.statusCode, 402);
  assert.equal(pendingPaystack.body.credited, false);

  const nonSuccessPaystackEvt = await processVerifiedPaystackWebhook(
    {
      event: 'charge.failed',
      data: { reference: 'BAD_PSK_FAILED_01', status: 'failed', amount: 100000, currency: 'NGN' },
    },
    { store }
  );
  assert.equal(nonSuccessPaystackEvt.body.ignored, true);
  assert.equal(nonSuccessPaystackEvt.body.credited, false);
  assert.equal(store.count('webhookEvents'), 0);
  assert.equal(store.count('processedCredits'), 0);
});

test('4. Concurrent multi-instance verification & post-restart replay credit wallet strictly once via Firestore transactions', async () => {
  const store = new InMemoryTransactionalFirestore();
  const ref = 'BAD_PSK_MULTI_INST_01';
  store.seed('users', 'user_1', {
    uid: 'user_1',
    fullName: 'Test Customer',
    email: 'customer@example.com',
    phone: '08000000000',
    walletBalance: 2000,
    totalFunded: 2000,
    totalSpent: 0,
    role: 'user',
    status: 'active',
  });
  store.seed('paymentReferences', ref, {
    reference: ref,
    userId: 'user_1',
    transactionId: 'tx_1',
    gateway: 'Paystack',
    amount: 1500,
  });
  store.seed('transactions', 'tx_1', {
    id: 'tx_1',
    userId: 'user_1',
    userEmail: 'customer@example.com',
    userName: 'Test Customer',
    type: 'wallet_funding',
    provider: 'Paystack',
    planName: 'Paystack Deposit (Awaiting Verification)',
    recipient: 'customer@example.com',
    amount: 1500,
    previousBalance: 2000,
    newBalance: 2000,
    reference: ref,
    token: '',
    status: 'pending',
  });

  const verifyApiFn = async (reference: string) => ({
    ok: true,
    gatewayStatus: 'success' as const,
    reference,
    amountNaira: 1500,
    amountKobo: 150000,
    currency: 'NGN',
    gatewayTransactionId: 882211,
    gatewayResponse: 'Approved',
    metadataUserId: 'user_1',
  });

  const verifyIdTokenFn = makeFakeVerifier();

  // Spin up TWO independent server instances sharing only the durable Firestore store
  const instanceA = await startTestHttpServer(
    createApp({ store, paystackMode: 'test', verifyApiFn, verifyIdTokenFn })
  );
  const instanceB = await startTestHttpServer(
    createApp({ store, paystackMode: 'test', verifyApiFn, verifyIdTokenFn })
  );

  try {
    // 6 concurrent verification calls split across Instance A and Instance B
    const concurrentCalls = await Promise.all(
      [instanceA, instanceB, instanceA, instanceB, instanceA, instanceB].map(async (inst) => {
        const resp = await fetch(`${inst.baseUrl}/api/payments/verify`, {
          method: 'POST',
          headers: {
            Authorization: 'Bearer admin-token',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ reference: ref }),
        });
        const json = (await resp.json()) as Record<string, unknown>;
        return { status: resp.status, json };
      })
    );

    const winners = concurrentCalls.filter((c) => c.status === 200 && c.json.credited === true);
    const dupRejects = concurrentCalls.filter(
      (c) => c.status === 409 && c.json.credited === false && c.json.alreadyCredited === true
    );

    assert.equal(winners.length, 1, 'Exactly one concurrent verification across instances may credit');
    assert.equal(dupRejects.length, 5, 'All other 5 concurrent calls must return HTTP 409 alreadyCredited');
    assert.equal(store.inspect('users', 'user_1')?.walletBalance, 3500);
    assert.equal(store.inspect('users', 'user_1')?.totalFunded, 3500);
    assert.equal(store.inspect('transactions', 'tx_1')?.status, 'success');
    assert.equal(store.inspect('processedCredits', ref)?.amount, 1500);
    assert.equal(store.inspect('webhookEvents', ref)?.processingStatus, 'credited');
  } finally {
    await Promise.all([instanceA.close(), instanceB.close()]);
  }

  // Simulate full server restart with a brand new Express instance C
  const instanceRestarted = await startTestHttpServer(
    createApp({ store, paystackMode: 'test', verifyApiFn, verifyIdTokenFn })
  );
  try {
    const postResp = await fetch(`${instanceRestarted.baseUrl}/api/payments/verify`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ reference: ref }),
    });
    const postBody = (await postResp.json()) as Record<string, unknown>;
    assert.equal(postResp.status, 409);
    assert.equal(postBody.credited, false);
    assert.equal(postBody.alreadyCredited, true);
    assert.equal(postBody.duplicate, true);

    const getResp = await fetch(`${instanceRestarted.baseUrl}/api/payments/verify/${ref}`, {
      method: 'GET',
      headers: { Authorization: 'Bearer customer-token' },
    });
    const getBody = (await getResp.json()) as Record<string, unknown>;
    assert.equal(getResp.status, 200);
    assert.equal(getBody.credited, false);
    assert.equal(getBody.alreadyCredited, true);
    assert.equal(store.inspect('users', 'user_1')?.walletBalance, 3500, 'Balance must stay 3500 after restart');
  } finally {
    await instanceRestarted.close();
  }
});

test('5. Admin wallet adjustments enforce authorization, validation, concurrency guard, and immutable audit logs', async () => {
  const store = new InMemoryTransactionalFirestore();
  store.seed('users', 'user_1', {
    uid: 'user_1',
    fullName: 'Test Customer',
    email: 'customer@example.com',
    phone: '08011112222',
    walletBalance: 3500,
    totalFunded: 3500,
    totalSpent: 0,
    role: 'user',
    status: 'active',
  });
  store.seed('users', 'admin_uid_1', {
    uid: 'admin_uid_1',
    fullName: 'Boot Admin',
    email: 'usmndam8042@gmail.com',
    phone: '08000000000',
    walletBalance: 0,
    totalFunded: 0,
    totalSpent: 0,
    role: 'admin',
    status: 'active',
  });

  const server = await startTestHttpServer(
    createApp({ store, paystackMode: 'test', verifyIdTokenFn: makeFakeVerifier() })
  );

  try {
    // 1. Non-admin caller blocked with 403
    const nonAdminResp = await fetch(`${server.baseUrl}/api/admin/users/user_1/adjust`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer customer-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        walletBalance: 99999,
        role: 'user',
        status: 'active',
        reason: 'Unauthorized self credit attempt',
      }),
    });
    assert.equal(nonAdminResp.status, 403);
    assert.equal(store.inspect('users', 'user_1')?.walletBalance, 3500);

    // 2. Negative balance rejected with 400
    const negResp = await fetch(`${server.baseUrl}/api/admin/users/user_1/adjust`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        walletBalance: -500,
        role: 'user',
        status: 'active',
        reason: 'Invalid negative adjustment',
      }),
    });
    assert.equal(negResp.status, 400);

    // 3. Missing audit reason rejected with 400
    const noReasonResp = await fetch(`${server.baseUrl}/api/admin/users/user_1/adjust`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        walletBalance: 4000,
        role: 'user',
        status: 'active',
        reason: 'no',
      }),
    });
    assert.equal(noReasonResp.status, 400);

    // 4. Admin self-demotion rejected with 400
    const selfDemoteResp = await fetch(`${server.baseUrl}/api/admin/users/admin_uid_1/adjust`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        walletBalance: 0,
        role: 'user',
        status: 'active',
        reason: 'Self demote attempt',
      }),
    });
    assert.equal(selfDemoteResp.status, 400);

    // 5. Valid atomic admin wallet adjustment creates immutable audit record
    const okResp = await fetch(`${server.baseUrl}/api/admin/users/user_1/adjust`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        walletBalance: 5000,
        expectedPreviousBalance: 3500,
        role: 'user',
        status: 'active',
        reason: 'Manual reconciliation for bank error',
      }),
    });
    const okBody = (await okResp.json()) as Record<string, unknown>;
    assert.equal(okResp.status, 200);
    assert.equal(okBody.previousBalance, 3500);
    assert.equal(okBody.newBalance, 5000);
    assert.equal(okBody.delta, 1500);

    const auditId = String(okBody.auditId);
    const updatedUser = store.inspect('users', 'user_1');
    const auditDoc = store.inspect('adminAuditLogs', auditId);
    assert.equal(updatedUser?.walletBalance, 5000);
    assert.equal(updatedUser?.lastAuditId, auditId);
    assert.ok(auditDoc, 'Immutable adminAuditLogs document must be created atomically');
    assert.equal(auditDoc.action, 'wallet_adjustment');
    assert.equal(auditDoc.previousBalance, 3500);
    assert.equal(auditDoc.newBalance, 5000);
    assert.equal(auditDoc.delta, 1500);
    assert.equal(auditDoc.adminEmail, 'usmndam8042@gmail.com');
    assert.equal(auditDoc.reason, 'Manual reconciliation for bank error');

    // 6. Stale concurrent adjustment using old expectedPreviousBalance (3500) is blocked with 409
    const staleResp = await fetch(`${server.baseUrl}/api/admin/users/user_1/adjust`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        walletBalance: 4200,
        expectedPreviousBalance: 3500,
        role: 'user',
        status: 'active',
        reason: 'Stale second tab adjustment',
      }),
    });
    assert.equal(staleResp.status, 409);
    assert.equal(store.inspect('users', 'user_1')?.walletBalance, 5000);
    assert.equal(store.count('adminAuditLogs'), 1);
  } finally {
    await server.close();
  }
});

test('6. Live Express server enforces Paystack Test Mode, durable architecture, auth, and webhook signature checks (http://localhost:3000)', async () => {
  const archResp = await fetch('http://localhost:3000/api/payments/architecture');
  assert.equal(archResp.status, 200);
  const arch = (await archResp.json()) as Record<string, unknown>;
  assert.equal(arch.forceTestMode, true);
  assert.equal(arch.livePaymentsBlocked, true);
  assert.equal(arch.paystackMode, 'test');
  assert.equal(arch.paystackKeyConfigured, true);
  assert.equal(arch.durableFirestoreIdempotency, true);
  assert.equal('monnifyMode' in arch, false, 'Monnify fields must not appear in architecture status');

  const badPskSigResp = await fetch('http://localhost:3000/api/webhooks/paystack', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-paystack-signature': 'invalid_signature_value',
    },
    body: JSON.stringify({
      event: 'charge.success',
      data: { reference: 'BAD_PSK_LIVE_CHECK', status: 'success', currency: 'NGN', amount: 200000 },
    }),
  });
  assert.equal(badPskSigResp.status, 401);

  const removedMnfWebhookResp = await fetch('http://localhost:3000/api/webhooks/monnify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ eventType: 'SUCCESSFUL_TRANSACTION' }),
  });
  assert.equal(removedMnfWebhookResp.status, 404);

  const unauthVerifyResp = await fetch('http://localhost:3000/api/payments/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reference: 'BAD_PSK_LIVE_CHECK' }),
  });
  assert.equal(unauthVerifyResp.status, 401);

  const unauthAdminAdjustResp = await fetch('http://localhost:3000/api/admin/users/user_1/adjust', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ walletBalance: 5000, role: 'user', status: 'active', reason: 'Unauth test' }),
  });
  assert.equal(unauthAdminAdjustResp.status, 401);
});

test('7. Paystack callback URL validator rejects external untrusted redirect origins', () => {
  const makeMockReq = (headers: Record<string, string>) =>
    ({
      protocol: 'https',
      get(name: string) {
        return headers[name.toLowerCase()];
      },
    }) as unknown as Parameters<typeof resolveSafeCallbackUrl>[0];

  const req = makeMockReq({
    origin: 'https://binadamdata.example.com',
    host: 'binadamdata.example.com',
  });

  // Untrusted phishing domain must be ignored and fall back to trusted origin
  const blockedEvil = resolveSafeCallbackUrl(req, 'https://evil-phish.example.net/steal');
  assert.equal(blockedEvil, 'https://binadamdata.example.com/');

  // Trusted same-origin callback path is preserved
  const allowedSame = resolveSafeCallbackUrl(req, 'https://binadamdata.example.com/checkout');
  assert.equal(allowedSame, 'https://binadamdata.example.com/checkout');
});

test('8. Legacy X-Paystack-Signature verifies raw request body with PAYSTACK_SECRET_KEY (sk_test_) without requiring PAYSTACK_WEBHOOK_SECRET (whsec_)', async () => {
  const testSecretKey = 'sk_test_legacy_webhook_unit_key_001';
  const optionalWhsec = 'whsec_optional_unit_secret_002';

  // Ensure sk_live_ keys are always excluded from webhook verification secrets
  assert.deepEqual(
    resolvePaystackWebhookSecrets('test', 'sk_live_forbidden_key', 'sk_live_forbidden_wh'),
    []
  );

  // Without PAYSTACK_WEBHOOK_SECRET, only sk_test_ is used
  assert.deepEqual(resolvePaystackWebhookSecrets('test', testSecretKey, ''), [testSecretKey]);

  // Helper rejects tampered raw body even if JSON semantics would match
  const rawBody = Buffer.from(
    JSON.stringify({
      event: 'charge.success',
      data: {
        id: 778899,
        reference: 'BAD_PSK_LEGACY_WH_01',
        status: 'success',
        amount: 250000,
        currency: 'NGN',
        metadata: { userId: 'user_1' },
      },
    })
  );
  const legacySig = crypto.createHmac('sha512', testSecretKey).update(rawBody).digest('hex');
  assert.equal(verifyPaystackWebhookSignature(rawBody, legacySig, [testSecretKey]), true);

  const modifiedRawWhitespace = Buffer.from(`${rawBody.toString('utf8')} `);
  assert.equal(
    verifyPaystackWebhookSignature(modifiedRawWhitespace, legacySig, [testSecretKey]),
    false,
    'Raw body modification must invalidate HMAC-SHA512 signature'
  );

  // End-to-end HTTP Express route test: NO PAYSTACK_WEBHOOK_SECRET configured
  const storeNoWhsec = new InMemoryTransactionalFirestore();
  storeNoWhsec.seed('paymentReferences', 'BAD_PSK_LEGACY_WH_01', {
    reference: 'BAD_PSK_LEGACY_WH_01',
    userId: 'user_1',
    transactionId: 'tx_legacy_1',
    gateway: 'Paystack',
    amount: 2500,
  });

  const serverNoWhsec = await startTestHttpServer(
    createApp({
      store: storeNoWhsec,
      paystackMode: 'test',
      paystackSecret: testSecretKey,
      paystackWebhookSecret: '',
      verifyIdTokenFn: makeFakeVerifier(),
      verifyApiFn: async (reference) => ({
        ok: true,
        gatewayStatus: 'success',
        reference,
        amountNaira: 2500,
        amountKobo: 250000,
        currency: 'NGN',
        gatewayTransactionId: 778899,
        gatewayResponse: 'Successful',
        metadataUserId: 'user_1',
      }),
    })
  );

  try {
    // 1. Modified raw body with old signature must return 401
    const tamperedResp = await fetch(`${serverNoWhsec.baseUrl}/api/webhooks/paystack`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-paystack-signature': legacySig,
      },
      body: modifiedRawWhitespace,
    });
    assert.equal(tamperedResp.status, 401);

    // 2. Authentic raw body signed with PAYSTACK_SECRET_KEY (sk_test_) succeeds with HTTP 200
    const okResp = await fetch(`${serverNoWhsec.baseUrl}/api/webhooks/paystack`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-paystack-signature': legacySig,
      },
      body: rawBody,
    });
    const okJson = (await okResp.json()) as Record<string, unknown>;
    assert.equal(okResp.status, 200);
    assert.equal(okJson.verified, true);
    assert.equal(storeNoWhsec.inspect('webhookEvents', 'BAD_PSK_LEGACY_WH_01')?.processingStatus, 'verified');
  } finally {
    await serverNoWhsec.close();
  }

  // End-to-end HTTP Express route test: legacy sk_test_ signature STILL works when whsec_ is also present
  const storeWithWhsec = new InMemoryTransactionalFirestore();
  storeWithWhsec.seed('paymentReferences', 'BAD_PSK_LEGACY_WH_01', {
    reference: 'BAD_PSK_LEGACY_WH_01',
    userId: 'user_1',
    transactionId: 'tx_legacy_2',
    gateway: 'Paystack',
    amount: 2500,
  });

  const serverWithWhsec = await startTestHttpServer(
    createApp({
      store: storeWithWhsec,
      paystackMode: 'test',
      paystackSecret: testSecretKey,
      paystackWebhookSecret: optionalWhsec,
      verifyIdTokenFn: makeFakeVerifier(),
      verifyApiFn: async (reference) => ({
        ok: true,
        gatewayStatus: 'success',
        reference,
        amountNaira: 2500,
        amountKobo: 250000,
        currency: 'NGN',
        gatewayTransactionId: 778899,
        gatewayResponse: 'Successful',
        metadataUserId: 'user_1',
      }),
    })
  );

  try {
    const legacyResp = await fetch(`${serverWithWhsec.baseUrl}/api/webhooks/paystack`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-paystack-signature': legacySig,
      },
      body: rawBody,
    });
    assert.equal(legacyResp.status, 200);
    assert.equal(storeWithWhsec.inspect('webhookEvents', 'BAD_PSK_LEGACY_WH_01')?.processingStatus, 'verified');
  } finally {
    await serverWithWhsec.close();
  }
});

test('9. Paystack callback credits ₦4,000 -> ₦5,000 once, rejects failed payments, blocks duplicate webhooks, and always returns JSON errors', async () => {
  const store = new InMemoryTransactionalFirestore();
  const testSecret = 'sk_test_callback_credit_unit_001';
  const okRef = 'BAD_PSK_CB_SUCCESS_01';
  const failRef = 'BAD_PSK_CB_FAILED_01';

  store.seed('users', 'admin_uid_1', {
    uid: 'admin_uid_1',
    fullName: 'Boot Admin',
    email: 'usmndam8042@gmail.com',
    phone: '08000000000',
    walletBalance: 4000,
    totalFunded: 4000,
    totalSpent: 0,
    role: 'admin',
    status: 'active',
  });
  store.seed('paymentReferences', okRef, {
    reference: okRef,
    userId: 'admin_uid_1',
    transactionId: 'tx_cb_ok_1',
    gateway: 'Paystack',
    amount: 1000,
  });
  store.seed('transactions', 'tx_cb_ok_1', {
    id: 'tx_cb_ok_1',
    userId: 'admin_uid_1',
    userEmail: 'usmndam8042@gmail.com',
    userName: 'Boot Admin',
    type: 'wallet_funding',
    provider: 'Paystack',
    planName: 'Paystack Deposit (Awaiting Verification)',
    recipient: 'usmndam8042@gmail.com',
    amount: 1000,
    previousBalance: 4000,
    newBalance: 4000,
    reference: okRef,
    token: '',
    status: 'pending',
  });

  store.seed('paymentReferences', failRef, {
    reference: failRef,
    userId: 'admin_uid_1',
    transactionId: 'tx_cb_fail_1',
    gateway: 'Paystack',
    amount: 1000,
  });
  store.seed('transactions', 'tx_cb_fail_1', {
    id: 'tx_cb_fail_1',
    userId: 'admin_uid_1',
    userEmail: 'usmndam8042@gmail.com',
    userName: 'Boot Admin',
    type: 'wallet_funding',
    provider: 'Paystack',
    planName: 'Paystack Deposit (Awaiting Verification)',
    recipient: 'usmndam8042@gmail.com',
    amount: 1000,
    previousBalance: 4000,
    newBalance: 4000,
    reference: failRef,
    token: '',
    status: 'pending',
  });

  // Simulate pre-fix Firestore 403 on missing optional processedCredits/webhookEvents docs for non-admin token
  class StrictPreCheckStore extends InMemoryTransactionalFirestore {
    override async beginTransaction(idToken: string | null): Promise<StoreTransaction> {
      const inner = await super.beginTransaction(idToken);
      return {
        get: async (collection: string, docId: string) => {
          const doc = await inner.get(collection, docId);
          if (
            !doc &&
            idToken !== 'admin-token' &&
            (collection === 'processedCredits' || collection === 'webhookEvents')
          ) {
            throw new FirestoreRestError(403, 'Simulated missing-doc rule denial', 'PERMISSION_DENIED');
          }
          return doc;
        },
        commit: async (writes) => {
          return inner.commit(writes);
        },
        rollback: () => inner.rollback(),
      };
    }
  }

  const strictStore = new StrictPreCheckStore();
  strictStore.seed('users', 'admin_uid_1', store.inspect('users', 'admin_uid_1')!);
  strictStore.seed('users', 'user_1', {
    uid: 'user_1',
    fullName: 'Customer One',
    email: 'customer@example.com',
    phone: '08011112222',
    walletBalance: 4000,
    totalFunded: 4000,
    totalSpent: 0,
    role: 'user',
    status: 'active',
  });
  strictStore.seed('paymentReferences', okRef, store.inspect('paymentReferences', okRef)!);
  strictStore.seed('transactions', 'tx_cb_ok_1', store.inspect('transactions', 'tx_cb_ok_1')!);
  strictStore.seed('paymentReferences', failRef, store.inspect('paymentReferences', failRef)!);
  strictStore.seed('transactions', 'tx_cb_fail_1', store.inspect('transactions', 'tx_cb_fail_1')!);
  strictStore.seed('paymentReferences', 'BAD_PSK_CUST_CB_01', {
    reference: 'BAD_PSK_CUST_CB_01',
    userId: 'user_1',
    transactionId: 'tx_cust_cb_1',
    gateway: 'Paystack',
    amount: 1000,
  });
  strictStore.seed('transactions', 'tx_cust_cb_1', {
    id: 'tx_cust_cb_1',
    userId: 'user_1',
    userEmail: 'customer@example.com',
    userName: 'Customer One',
    type: 'wallet_funding',
    provider: 'Paystack',
    planName: 'Paystack Deposit (Awaiting Verification)',
    recipient: 'customer@example.com',
    amount: 1000,
    previousBalance: 4000,
    newBalance: 4000,
    reference: 'BAD_PSK_CUST_CB_01',
    token: '',
    status: 'pending',
  });

  const verifyApiFn = async (reference: string) => {
    if (reference === failRef) {
      return {
        ok: false,
        gatewayStatus: 'failed' as const,
        reference,
        amountNaira: 1000,
        amountKobo: 100000,
        currency: 'NGN',
        gatewayTransactionId: 551100,
        gatewayResponse: 'Declined by issuer',
        metadataUserId: 'admin_uid_1',
        errorMessage: 'Paystack payment failed (Declined by issuer).',
        httpStatus: 400,
      };
    }
    return {
      ok: true,
      gatewayStatus: 'success' as const,
      reference,
      amountNaira: 1000,
      amountKobo: 100000,
      currency: 'NGN',
      gatewayTransactionId: 551199,
      gatewayResponse: 'Successful',
      metadataUserId: reference === 'BAD_PSK_CUST_CB_01' ? 'user_1' : 'admin_uid_1',
    };
  };

  const server = await startTestHttpServer(
    createApp({
      store: strictStore,
      paystackMode: 'test',
      paystackSecret: testSecret,
      verifyIdTokenFn: makeFakeVerifier(),
      verifyApiFn,
    })
  );

  try {
    // 1. Malformed JSON request to /api/payments/verify must return valid JSON (never HTML)
    const malformedResp = await fetch(`${server.baseUrl}/api/payments/verify`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin-token',
        'Content-Type': 'application/json',
      },
      body: '{invalid-json',
    });
    assert.equal(malformedResp.status, 400);
    assert.match(malformedResp.headers.get('content-type') || '', /application\/json/i);
    const malformedBody = (await malformedResp.json()) as Record<string, unknown>;
    assert.ok(typeof malformedBody.error === 'string' && malformedBody.error.length > 0);

    // 2. Customer callback verification must return 200 JSON (never 403 HTML!) even when processedCredits/webhookEvents are absent
    const custResp = await fetch(`${server.baseUrl}/api/payments/verify`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer customer-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ reference: 'BAD_PSK_CUST_CB_01' }),
    });
    assert.equal(custResp.status, 200);
    assert.match(custResp.headers.get('content-type') || '', /application\/json/i);
    const custBody = (await custResp.json()) as Record<string, unknown>;
    assert.equal(custBody.gatewayVerified, true);
    assert.equal(custBody.credited, true);
    assert.equal(custBody.requiresAdminApproval, false);

    // 3. Failed Paystack payment returns 400 JSON without crediting wallet
    const failedResp = await fetch(`${server.baseUrl}/api/payments/verify`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ reference: failRef }),
    });
    assert.equal(failedResp.status, 400);
    const failedBody = (await failedResp.json()) as Record<string, unknown>;
    assert.equal(failedBody.credited, false);
    assert.equal(strictStore.inspect('users', 'admin_uid_1')?.walletBalance, 4000);
    assert.equal(strictStore.inspect('processedCredits', failRef), null);

    // 4. Successful Paystack payment credits ₦4,000 -> ₦5,000 atomically once
    const okResp = await fetch(`${server.baseUrl}/api/payments/verify`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ reference: okRef }),
    });
    assert.equal(okResp.status, 200);
    const okBody = (await okResp.json()) as Record<string, unknown>;
    assert.equal(okBody.credited, true);
    assert.equal(okBody.newBalance, 5000);
    assert.equal(strictStore.inspect('users', 'admin_uid_1')?.walletBalance, 5000);
    assert.equal(strictStore.inspect('transactions', 'tx_cb_ok_1')?.status, 'success');
    assert.equal(strictStore.inspect('processedCredits', okRef)?.amount, 1000);

    // 4. Repeat callback verify returns 409 JSON without adding extra funds
    const dupCallbackResp = await fetch(`${server.baseUrl}/api/payments/verify`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ reference: okRef }),
    });
    assert.equal(dupCallbackResp.status, 409);
    const dupCallbackBody = (await dupCallbackResp.json()) as Record<string, unknown>;
    assert.equal(dupCallbackBody.credited, false);
    assert.equal(dupCallbackBody.alreadyCredited, true);
    assert.equal(strictStore.inspect('users', 'admin_uid_1')?.walletBalance, 5000);

    // 5. Duplicate signed Paystack webhook after credit is rejected as duplicate without re-crediting
    const whBody = Buffer.from(
      JSON.stringify({
        event: 'charge.success',
        data: {
          id: 551199,
          reference: okRef,
          status: 'success',
          amount: 100000,
          currency: 'NGN',
          metadata: { userId: 'admin_uid_1' },
        },
      })
    );
    const whSig = crypto.createHmac('sha512', testSecret).update(whBody).digest('hex');
    const dupWhResp = await fetch(`${server.baseUrl}/api/webhooks/paystack`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-paystack-signature': whSig,
      },
      body: whBody,
    });
    assert.equal(dupWhResp.status, 200);
    const dupWhBody = (await dupWhResp.json()) as Record<string, unknown>;
    assert.equal(dupWhBody.duplicate, true);
    assert.equal(dupWhBody.credited, false);
    assert.equal(strictStore.inspect('users', 'admin_uid_1')?.walletBalance, 5000);
  } finally {
    await server.close();
  }
});

test('10. VTU Buy Data refuses simulated purchases and never deducts wallet funds without connected VTU provider', async () => {
  const store = new InMemoryTransactionalFirestore();
  store.seed('users', 'user_1', {
    uid: 'user_1',
    fullName: 'Customer One',
    email: 'customer@example.com',
    phone: '08031234567',
    walletBalance: 4000,
    totalFunded: 4000,
    totalSpent: 0,
    role: 'user',
    status: 'active',
  });

  const server = await startTestHttpServer(
    createApp({
      store,
      paystackMode: 'test',
      vtuApiKey: '',
      verifyIdTokenFn: makeFakeVerifier(),
    })
  );

  try {
    const statusResp = await fetch(`${server.baseUrl}/api/vtu/status`);
    assert.equal(statusResp.status, 200);
    const statusBody = (await statusResp.json()) as Record<string, unknown>;
    assert.equal(statusBody.vtuConfigured, false);
    assert.equal(statusBody.plansSource, 'hardcoded_demo_catalog');
    assert.equal(statusBody.liveFulfillmentBlocked, true);
    assert.equal(statusBody.walletDeductionWithoutProviderBlocked, true);

    const purchaseResp = await fetch(`${server.baseUrl}/api/vtu/purchase`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer customer-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        type: 'data',
        provider: 'MTN',
        planName: 'MTN 1GB SME (30 Days)',
        recipient: '08031234567',
        amount: 275,
      }),
    });
    assert.equal(purchaseResp.status, 501);
    assert.match(purchaseResp.headers.get('content-type') || '', /application\/json/i);
    const purchaseBody = (await purchaseResp.json()) as Record<string, unknown>;
    assert.equal(purchaseBody.vtuConfigured, false);
    assert.equal(purchaseBody.walletDeducted, false);
    assert.equal(purchaseBody.simulated, false);

    // Wallet balance and transactions remain completely untouched
    assert.equal(store.inspect('users', 'user_1')?.walletBalance, 4000);
    assert.equal(store.count('transactions'), 0);
  } finally {
    await server.close();
  }
});

test('11. VTUGATE Test API Key works without VTU_PROVIDER_SECRET and Paystack X-Paystack-Signature verifies raw body without PAYSTACK_WEBHOOK_SECRET', async () => {
  const store = new InMemoryTransactionalFirestore();
  const paystackSecret = 'sk_test_only_key_unit_11';
  const vtugateTestApiKey = 'vtugate_test_api_key_unit_11';
  const ref = 'BAD_PSK_VTUGATE_11';

  store.seed('paymentReferences', ref, {
    reference: ref,
    userId: 'user_1',
    transactionId: 'tx_11',
    gateway: 'Paystack',
    amount: 1000,
  });

  const server = await startTestHttpServer(
    createApp({
      store,
      paystackMode: 'test',
      paystackSecret,
      paystackWebhookSecret: '',
      vtuProviderName: 'VTUGATE',
      vtuBaseUrl: 'https://sandbox.vtugate.example/api',
      vtuApiKey: vtugateTestApiKey,
      vtuSecret: '',
      verifyIdTokenFn: makeFakeVerifier(),
      verifyApiFn: async (reference) => ({
        ok: true,
        gatewayStatus: 'success',
        reference,
        amountNaira: 1000,
        amountKobo: 100000,
        currency: 'NGN',
        gatewayTransactionId: 889900,
        gatewayResponse: 'Successful',
        metadataUserId: 'user_1',
      }),
    })
  );

  try {
    // 1. Architecture endpoint reports optional webhook secret & never leaks PAYSTACK_SECRET_KEY
    const archResp = await fetch(`${server.baseUrl}/api/payments/architecture`);
    assert.equal(archResp.status, 200);
    const archRaw = await archResp.text();
    assert.equal(archRaw.includes(paystackSecret), false, 'Paystack secret must never be exposed');
    const archBody = JSON.parse(archRaw) as Record<string, unknown>;
    assert.equal(archBody.paystackKeyConfigured, true);
    assert.equal(archBody.paystackWebhookSecretOptional, true);
    assert.equal(archBody.webhookRequiresWhsec, false);
    assert.equal(archBody.webhookSignatureHeader, 'X-Paystack-Signature');
    assert.equal(archBody.webhookSignatureAlgorithm, 'HMAC-SHA512');

    // 2. VTU status endpoint confirms VTUGATE API-key-only sandbox mode without requiring VTU_PROVIDER_SECRET
    const vtuResp = await fetch(`${server.baseUrl}/api/vtu/status`);
    assert.equal(vtuResp.status, 200);
    const vtuRaw = await vtuResp.text();
    assert.equal(vtuRaw.includes(vtugateTestApiKey), false, 'VTUGATE API key must never be exposed');
    const vtuBody = JSON.parse(vtuRaw) as Record<string, unknown>;
    assert.equal(vtuBody.vtuConfigured, true);
    assert.equal(vtuBody.vtuProvider, 'VTUGATE');
    assert.equal(vtuBody.vtuApiKeyConfigured, true);
    assert.equal(vtuBody.vtuSecretOptional, true);
    assert.equal(vtuBody.vtuSecretConfigured, false);
    assert.equal(vtuBody.vtuSandboxMode, true);

    // 3. Paystack webhook verifies X-Paystack-Signature using PAYSTACK_SECRET_KEY over raw request body
    const rawBody = Buffer.from(
      JSON.stringify({
        event: 'charge.success',
        data: {
          id: 889900,
          reference: ref,
          status: 'success',
          amount: 100000,
          currency: 'NGN',
          metadata: { userId: 'user_1' },
        },
      })
    );
    const signature = crypto.createHmac('sha512', paystackSecret).update(rawBody).digest('hex');

    const whResp = await fetch(`${server.baseUrl}/api/webhooks/paystack`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Paystack-Signature': signature,
      },
      body: rawBody,
    });
    assert.equal(whResp.status, 200);
    const whBody = (await whResp.json()) as Record<string, unknown>;
    assert.equal(whBody.verified, true);
  } finally {
    await server.close();
  }
});

test('12. VTUGATE data plans support MTN, Airtel, Glo, 9mobile, service_id discovery, credentials-check, and SSRF validation', async () => {
  // 1. SSRF URL validation
  assert.equal(resolveSafeVtuBaseUrl('https://api.vtugate.com/'), 'https://api.vtugate.com');
  assert.throws(() => resolveSafeVtuBaseUrl('http://api.vtugate.com'), /HTTPS/i);
  assert.throws(() => resolveSafeVtuBaseUrl('https://127.0.0.1/api'), /private or loopback/i);
  assert.throws(() => resolveSafeVtuBaseUrl('https://169.254.169.254/latest'), /private or loopback/i);

  // 2. Service discovery parser handles VTUGATE /api/v1/fetchservices across all 4 networks
  const svcParsed = parseVtugateServicesPayload({
    status: true,
    service_type: 'data',
    mode: 'managed',
    data: [
      { service_id: 149, service_type: 'data', network_name: 'mtn', data_type: 'sme', status: 'active' },
      { service_id: 150, service_type: 'data', network_name: 'airtel', data_type: 'corporate', status: 'active' },
      { service_id: 151, service_type: 'data', network_name: 'glo', data_type: 'corporate', status: 'active' },
      { service_id: 152, service_type: 'data', network_name: '9mobile', data_type: 'sme', status: 'active' },
    ],
  });
  assert.equal(svcParsed.mode, 'managed');
  assert.equal(svcParsed.services.length, 4);
  assert.deepEqual(
    svcParsed.services.map((s) => `${s.serviceId}:${s.network}`),
    ['149:MTN', '150:Airtel', '151:Glo', '152:9mobile']
  );

  // 3. Payload parser handles official VTUGATE data.data_plans shape without code collision across service_ids
  const mtnOfficialPlans = parseVtugatePlansPayload(
    {
      status: true,
      message: 'Plans fetched',
      data: {
        provider_status: true,
        data_plans: [
          {
            code: '1',
            name: 'MTN 1GB (30 days) validity',
            price: 350,
            face_value: 400,
            network_name: 'mtn',
            service_id: 149,
            size_mb: 1000,
            validity_days: 30,
          },
        ],
      },
    },
    { fallbackNetwork: 'MTN', fallbackServiceId: '149', fallbackPlanType: 'SME' }
  );
  assert.equal(mtnOfficialPlans.length, 1);
  assert.equal(mtnOfficialPlans[0].serviceId, '149');
  assert.equal(mtnOfficialPlans[0].providerPlanId, '1');
  assert.equal(mtnOfficialPlans[0].dataSize, '1GB');
  assert.equal(mtnOfficialPlans[0].price, 350);
  assert.equal(mtnOfficialPlans[0].validity, '30 Days');

  // Legacy/nested network map shape also remains supported
  const parsed = parseVtugatePlansPayload({
    status: true,
    data: {
      MTN: [{ code: '101', name: '1GB SME', plan_type: 'SME', price: 280, service_id: 149, validity_days: 30 }],
      Airtel: [{ code: '201', name: '1GB CG', plan_type: 'Corporate', price: 295, service_id: 150, validity_days: 30 }],
      Glo: [{ code: '301', name: '1GB CG', plan_type: 'Corporate', price: 270, service_id: 151, validity_days: 30 }],
      '9mobile': [{ code: '401', name: '1GB SME', plan_type: 'SME', price: 260, service_id: 152, validity_days: 30 }],
    },
  });
  assert.equal(parsed.length, 4);
  assert.deepEqual(
    parsed.map((p) => p.provider),
    ['MTN', 'Airtel', 'Glo', '9mobile']
  );

  // 4. Live VTUGATE keys are blocked while sandbox tests pass
  const store = new InMemoryTransactionalFirestore();
  const blockedServer = await startTestHttpServer(
    createApp({
      store,
      vtuApiKey: 'vtugate_live_forbidden_key',
      vtuBaseUrl: 'https://api.vtugate.com',
      verifyIdTokenFn: makeFakeVerifier(),
    })
  );
  try {
    const plansBlockedResp = await fetch(`${blockedServer.baseUrl}/api/vtu/data-plans`, {
      headers: { Authorization: 'Bearer customer-token' },
    });
    assert.equal(plansBlockedResp.status, 403);
    const blockedBody = (await plansBlockedResp.json()) as Record<string, unknown>;
    assert.equal(blockedBody.livePurchasesBlocked, true);
    assert.equal(blockedBody.vtuLiveKeyBlocked, true);
  } finally {
    await blockedServer.close();
  }

  // 5. Sandbox key fetches real plans across all 4 networks, exposes boolean credentials-check, and runs admin diagnostics safely
  const testApiKey = 'vtugate_test_sandbox_only_12';
  const mockPlans: VtugateDataPlan[] = parsed;
  const mockClient: VtugateGatewayClient = {
    async fetchDataPlans(apiKey) {
      assert.equal(apiKey, testApiKey);
      return mockPlans;
    },
    async runDiagnostics(apiKey, baseUrl) {
      assert.equal(apiKey, testApiKey);
      return {
        testedAt: new Date().toISOString(),
        mode: 'sandbox',
        livePurchasesBlocked: true,
        baseUrl,
        overallOk: true,
        latencyMs: 85,
        serviceIdsDiscovered: ['149', '150', '151', '152'],
        networkCounts: { MTN: 1, Airtel: 1, Glo: 1, '9mobile': 1 },
        totalPlansLoaded: 4,
        steps: [
          {
            step: 'accountdetails',
            endpoint: '/api/v1/accountdetails',
            ok: true,
            httpStatus: 200,
            latencyMs: 30,
            message: 'Account details fetched successfully',
            response: { status: true, data: { account_status: 'active' } },
          },
          {
            step: 'fetchservices',
            endpoint: '/api/v1/fetchservices',
            ok: true,
            httpStatus: 200,
            latencyMs: 25,
            message: 'Discovered 4 data service ID(s).',
            response: { status: true, data: ['149', '150', '151', '152'] },
          },
          {
            step: 'fetchdataplans',
            endpoint: '/api/v1/fetchdataplans',
            ok: true,
            httpStatus: 200,
            latencyMs: 30,
            message: 'Loaded 4 plans.',
            response: { networkCounts: { MTN: 1, Airtel: 1, Glo: 1, '9mobile': 1 } },
          },
        ],
        error: null,
      };
    },
    async buyData() {
      throw new Error('Not used');
    },
    async verifyTransactionStatus() {
      throw new Error('Not used');
    },
  };

  const sandboxServer = await startTestHttpServer(
    createApp({
      store,
      vtuApiKey: testApiKey,
      vtuBaseUrl: 'https://api.vtugate.com',
      vtugateClient: mockClient,
      verifyIdTokenFn: makeFakeVerifier(),
    })
  );
  try {
    // Credential-check route returns booleans without leaking API key
    const credResp = await fetch(`${sandboxServer.baseUrl}/api/vtu/credentials-check`);
    assert.equal(credResp.status, 200);
    const credRaw = await credResp.text();
    assert.equal(credRaw.includes(testApiKey), false, 'credentials-check must never leak key value');
    const credBody = JSON.parse(credRaw) as Record<string, unknown>;
    assert.equal(credBody.VTU_PROVIDER_API_KEY, true);
    assert.equal(credBody.VTUGATE_TEST_API_KEY, true);
    assert.equal(credBody.VTU_PROVIDER_SECRET, false);
    assert.equal(credBody.vtuApiKeyConfigured, true);
    assert.equal(credBody.vtuSandboxMode, true);
    assert.equal(credBody.livePurchasesBlocked, true);

    // Non-admin cannot invoke admin VTUGate diagnostics
    const nonAdminDiagResp = await fetch(`${sandboxServer.baseUrl}/api/admin/vtugate/diagnostics`, {
      method: 'POST',
      headers: { Authorization: 'Bearer customer-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(nonAdminDiagResp.status, 403);

    // Admin invokes VTUGate diagnostics & gets sanitized response without secrets
    const adminDiagResp = await fetch(`${sandboxServer.baseUrl}/api/admin/vtugate/diagnostics`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(adminDiagResp.status, 200);
    const adminDiagRaw = await adminDiagResp.text();
    assert.equal(adminDiagRaw.includes(testApiKey), false, 'Diagnostics log must never expose API key');
    const adminDiagBody = JSON.parse(adminDiagRaw) as {
      overallOk: boolean;
      serviceIdsDiscovered: string[];
      networkCounts: Record<string, number>;
      steps: unknown[];
    };
    assert.equal(adminDiagBody.overallOk, true);
    assert.deepEqual(adminDiagBody.serviceIdsDiscovered, ['149', '150', '151', '152']);
    assert.deepEqual(adminDiagBody.networkCounts, { MTN: 1, Airtel: 1, Glo: 1, '9mobile': 1 });
    assert.equal(adminDiagBody.steps.length, 3);

    const allResp = await fetch(`${sandboxServer.baseUrl}/api/vtu/data-plans`, {
      headers: { Authorization: 'Bearer customer-token' },
    });
    assert.equal(allResp.status, 200);
    const allRaw = await allResp.text();
    assert.equal(allRaw.includes(testApiKey), false, 'VTUGATE test API key must never reach frontend');
    const allBody = JSON.parse(allRaw) as {
      vtuConfigured: boolean;
      mode: string;
      livePurchasesBlocked: boolean;
      source: string;
      serviceIdsDiscovered: string[];
      networkCounts: Record<string, number>;
      plans: VtugateDataPlan[];
    };
    assert.equal(allBody.vtuConfigured, true);
    assert.equal(allBody.mode, 'sandbox');
    assert.equal(allBody.livePurchasesBlocked, true);
    assert.equal(allBody.source, 'vtugate_api');
    assert.deepEqual(allBody.serviceIdsDiscovered, ['149', '150', '151', '152']);
    assert.deepEqual(allBody.networkCounts, { MTN: 1, Airtel: 1, Glo: 1, '9mobile': 1 });
    assert.equal(allBody.plans.length, 4);

    const mtnResp = await fetch(`${sandboxServer.baseUrl}/api/vtu/data-plans?network=MTN`, {
      headers: { Authorization: 'Bearer customer-token' },
    });
    const mtnBody = (await mtnResp.json()) as { plans: VtugateDataPlan[] };
    assert.equal(mtnBody.plans.length, 1);
    assert.equal(mtnBody.plans[0].provider, 'MTN');
    assert.equal(mtnBody.plans[0].serviceId, '149');
  } finally {
    await sandboxServer.close();
  }
});

test('13. Buy Data enforces Nigerian phone validation, blocks all live provider purchase requests, keeps real wallet funds untouched, and runs Safe Sandbox Purchase Test mock success/failure', async () => {
  // 1. Client and server phone validators stay strictly aligned
  assert.equal(isValidNigerianPhone('0803 123 4567'), true);
  assert.equal(normalizeNigerianPhoneClient('+234 803 123 4567'), '08031234567');
  assert.equal(normalizeNigerianPhone('+234 803 123 4567'), '08031234567');
  assert.equal(isValidNigerianPhone('07101234567'), false);
  assert.equal(normalizeNigerianPhone('07101234567'), null);
  assert.equal(isValidNigerianPhone('080312345'), false);

  assert.equal(
    extractPlanDataSize({ name: 'MTN 2.5GB SME', planType: 'SME' }),
    '2.5GB'
  );

  const store = new InMemoryTransactionalFirestore();
  store.seed('users', 'user_1', {
    uid: 'user_1',
    fullName: 'Customer One',
    email: 'customer@example.com',
    phone: '08031234567',
    walletBalance: 4000,
    totalFunded: 4000,
    totalSpent: 0,
    role: 'user',
    status: 'active',
  });

  const testApiKey = 'vtugate_test_sandbox_only_13';
  const catalogPlans: VtugateDataPlan[] = [
    {
      id: 'vtugate_mtn_s149_101',
      providerPlanId: '101',
      serviceId: '149',
      category: 'data',
      provider: 'MTN',
      planType: 'SME',
      name: 'MTN 1GB SME',
      dataSize: '1GB',
      price: 280,
      validity: '30 Days',
      active: true,
    },
  ];

  let buyCallCount = 0;
  let verifyCallCount = 0;

  const mockClient: VtugateGatewayClient = {
    async fetchDataPlans() {
      return catalogPlans;
    },
    async buyData() {
      buyCallCount += 1;
      throw new Error('Live provider buyData must never be called while sandbox mode is enforced');
    },
    async verifyTransactionStatus() {
      verifyCallCount += 1;
      throw new Error('verifyTransactionStatus must not be called while live purchases are blocked');
    },
  };

  const server = await startTestHttpServer(
    createApp({
      store,
      vtuApiKey: testApiKey,
      vtuBaseUrl: 'https://api.vtugate.com',
      vtugateClient: mockClient,
      verifyIdTokenFn: makeFakeVerifier(),
    })
  );

  try {
    // 2. Invalid phone number is rejected on /api/vtu/purchase with 400
    const badPhonePurchaseResp = await fetch(`${server.baseUrl}/api/vtu/purchase`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer customer-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        serviceType: 'data',
        network: 'MTN',
        planId: 'vtugate_mtn_s149_101',
        phone: '07101234567',
        reference: 'VTU_BAD_PHONE_01',
      }),
    });
    assert.equal(badPhonePurchaseResp.status, 400);
    assert.equal(buyCallCount, 0);

    // 3. Valid /api/vtu/purchase attempt is strictly blocked with 403 while sandbox mode is active
    const blockedPurchaseResp = await fetch(`${server.baseUrl}/api/vtu/purchase`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer customer-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        serviceType: 'data',
        network: 'MTN',
        planId: 'vtugate_mtn_s149_101',
        phone: '+2348031234567',
        amount: 280,
        reference: 'VTU_BLOCKED_01',
      }),
    });
    assert.equal(blockedPurchaseResp.status, 403);
    const blockedBody = (await blockedPurchaseResp.json()) as Record<string, unknown>;
    assert.equal(blockedBody.livePurchasesBlocked, true);
    assert.equal(blockedBody.vtuSandboxMode, true);
    assert.equal(blockedBody.providerCalled, false);
    assert.equal(blockedBody.walletDeducted, false);
    assert.equal(blockedBody.simulated, false);
    assert.equal(buyCallCount, 0);
    assert.equal(verifyCallCount, 0);
    assert.equal(store.inspect('users', 'user_1')?.walletBalance, 4000);
    assert.equal(store.count('transactions'), 0);

    // 4. Safe Sandbox Purchase Test rejects invalid phone numbers with 400
    const badSandboxPhoneResp = await fetch(`${server.baseUrl}/api/vtu/sandbox-purchase-test`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer customer-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        network: 'MTN',
        planId: 'vtugate_mtn_s149_101',
        phone: '07101234567',
        outcome: 'success',
        reference: 'SBX_BAD_PHONE',
      }),
    });
    assert.equal(badSandboxPhoneResp.status, 400);

    // 5. Safe Sandbox Purchase Test returns clear mock SUCCESS without touching provider or wallet funds
    const sbxSuccessResp = await fetch(`${server.baseUrl}/api/vtu/sandbox-purchase-test`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer customer-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        network: 'MTN',
        planId: 'vtugate_mtn_s149_101',
        phone: '+2348031234567',
        outcome: 'success',
        reference: 'SBX_OK_01',
      }),
    });
    assert.equal(sbxSuccessResp.status, 200);
    const sbxSuccessBody = (await sbxSuccessResp.json()) as {
      ok: boolean;
      sandboxTest: boolean;
      simulated: boolean;
      livePurchasesBlocked: boolean;
      providerCalled: boolean;
      walletDeducted: boolean;
      status: string;
      reference: string;
      phone: string;
      walletBalanceBefore: number;
      walletBalanceAfter: number;
      plan: { name: string; dataSize: string; validity: string; price: number };
      transaction?: {
        id: string;
        reference: string;
        type: string;
        provider: string;
        planName: string;
        amount: number;
        recipient: string;
        status: string;
        isSandbox?: boolean;
        previousBalance: number;
        newBalance: number;
      };
      message: string;
    };
    assert.equal(sbxSuccessBody.ok, true);
    assert.equal(sbxSuccessBody.sandboxTest, true);
    assert.equal(sbxSuccessBody.simulated, true);
    assert.equal(sbxSuccessBody.livePurchasesBlocked, true);
    assert.equal(sbxSuccessBody.providerCalled, false);
    assert.equal(sbxSuccessBody.walletDeducted, false);
    assert.equal(sbxSuccessBody.status, 'success');
    assert.equal(sbxSuccessBody.reference, 'SBX_OK_01');
    assert.equal(sbxSuccessBody.phone, '08031234567');
    assert.equal(sbxSuccessBody.walletBalanceBefore, 4000);
    assert.equal(sbxSuccessBody.walletBalanceAfter, 4000);
    assert.equal(sbxSuccessBody.plan.name, 'MTN 1GB SME');
    assert.equal(sbxSuccessBody.plan.dataSize, '1GB');
    assert.equal(sbxSuccessBody.plan.validity, '30 Days');
    assert.equal(sbxSuccessBody.plan.price, 280);
    assert.equal(sbxSuccessBody.transaction?.reference, 'SBX_OK_01');
    assert.equal(sbxSuccessBody.transaction?.type, 'data');
    assert.equal(sbxSuccessBody.transaction?.provider, 'MTN');
    assert.equal(sbxSuccessBody.transaction?.status, 'success');
    assert.equal(sbxSuccessBody.transaction?.isSandbox, true);
    assert.match(sbxSuccessBody.message, /Mock Success/i);

    // 6. Duplicate sandbox test reference is blocked with 409
    const sbxDupResp = await fetch(`${server.baseUrl}/api/vtu/sandbox-purchase-test`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer customer-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        network: 'MTN',
        planId: 'vtugate_mtn_s149_101',
        phone: '08031234567',
        outcome: 'success',
        reference: 'SBX_OK_01',
      }),
    });
    assert.equal(sbxDupResp.status, 409);

    // 7. Safe Sandbox Purchase Test returns clear mock FAILURE without touching provider or wallet funds
    const sbxFailResp = await fetch(`${server.baseUrl}/api/vtu/sandbox-purchase-test`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer customer-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        network: 'MTN',
        planId: 'vtugate_mtn_s149_101',
        phone: '08031234567',
        outcome: 'failure',
        reference: 'SBX_FAIL_01',
      }),
    });
    assert.equal(sbxFailResp.status, 200);
    const sbxFailBody = (await sbxFailResp.json()) as {
      ok: boolean;
      status: string;
      reference: string;
      providerCalled: boolean;
      walletDeducted: boolean;
      walletBalanceBefore: number;
      walletBalanceAfter: number;
      transaction?: {
        id: string;
        reference: string;
        type: string;
        provider: string;
        planName: string;
        amount: number;
        recipient: string;
        status: string;
        isSandbox?: boolean;
        previousBalance: number;
        newBalance: number;
      };
      message: string;
    };
    assert.equal(sbxFailBody.ok, false);
    assert.equal(sbxFailBody.status, 'failed');
    assert.equal(sbxFailBody.reference, 'SBX_FAIL_01');
    assert.equal(sbxFailBody.providerCalled, false);
    assert.equal(sbxFailBody.walletDeducted, false);
    assert.equal(sbxFailBody.walletBalanceBefore, 4000);
    assert.equal(sbxFailBody.walletBalanceAfter, 4000);
    assert.equal(sbxFailBody.transaction?.status, 'failed');
    assert.equal(sbxFailBody.transaction?.isSandbox, true);
    assert.match(sbxFailBody.message, /Mock Failure/i);

    // Real wallet balance and outbound buyData counter remain untouched, while BOTH mock results are saved to transactions
    assert.equal(buyCallCount, 0);
    assert.equal(store.inspect('users', 'user_1')?.walletBalance, 4000);
    assert.equal(store.inspect('users', 'user_1')?.totalSpent, 0);
    assert.equal(store.count('transactions'), 2);

    const savedSuccessDoc = store.inspect('transactions', 'sbx_user_1_SBX_OK_01');
    assert.ok(savedSuccessDoc, 'Mock Success data purchase must be saved to transactions');
    assert.equal(savedSuccessDoc.userId, 'user_1');
    assert.equal(savedSuccessDoc.reference, 'SBX_OK_01');
    assert.equal(savedSuccessDoc.type, 'data');
    assert.equal(savedSuccessDoc.provider, 'MTN');
    assert.equal(savedSuccessDoc.planName, 'MTN 1GB SME (1GB · 30 Days)');
    assert.equal(savedSuccessDoc.amount, 280);
    assert.equal(savedSuccessDoc.recipient, '08031234567');
    assert.equal(savedSuccessDoc.status, 'success');
    assert.equal(savedSuccessDoc.isSandbox, true);
    assert.equal(savedSuccessDoc.previousBalance, 4000);
    assert.equal(savedSuccessDoc.newBalance, 4000);
    assert.equal(typeof savedSuccessDoc.createdAt, 'string');

    const savedFailDoc = store.inspect('transactions', 'sbx_user_1_SBX_FAIL_01');
    assert.ok(savedFailDoc, 'Mock Failure data purchase must be saved to transactions');
    assert.equal(savedFailDoc.userId, 'user_1');
    assert.equal(savedFailDoc.reference, 'SBX_FAIL_01');
    assert.equal(savedFailDoc.type, 'data');
    assert.equal(savedFailDoc.provider, 'MTN');
    assert.equal(savedFailDoc.planName, 'MTN 1GB SME (1GB · 30 Days)');
    assert.equal(savedFailDoc.amount, 280);
    assert.equal(savedFailDoc.recipient, '08031234567');
    assert.equal(savedFailDoc.status, 'failed');
    assert.equal(savedFailDoc.isSandbox, true);
    assert.equal(savedFailDoc.previousBalance, 4000);
    assert.equal(savedFailDoc.newBalance, 4000);
    assert.equal(typeof savedFailDoc.createdAt, 'string');
  } finally {
    await server.close();
  }
});

test('14. Admin pending check re-verifies uncredited webhookEvents against Paystack API and downgrades forged verified docs', async () => {
  const store = new InMemoryTransactionalFirestore();
  const forgedRef = 'BAD_PSK_FORGED_WH_01';

  store.seed('users', 'admin_uid_1', {
    uid: 'admin_uid_1',
    fullName: 'Boot Admin',
    email: 'usmndam8042@gmail.com',
    phone: '08000000000',
    walletBalance: 0,
    totalFunded: 0,
    totalSpent: 0,
    role: 'admin',
    status: 'active',
  });
  store.seed('users', 'user_1', {
    uid: 'user_1',
    fullName: 'Malicious Tester',
    email: 'customer@example.com',
    phone: '08011112222',
    walletBalance: 500,
    totalFunded: 500,
    totalSpent: 0,
    role: 'user',
    status: 'active',
  });
  store.seed('paymentReferences', forgedRef, {
    reference: forgedRef,
    userId: 'user_1',
    transactionId: 'tx_forged_1',
    gateway: 'Paystack',
    amount: 5000,
  });
  // Customer directly writes a forged webhookEvents doc claiming status=verified without paying Paystack
  store.seed('webhookEvents', forgedRef, {
    reference: forgedRef,
    userId: 'user_1',
    transactionId: 'tx_forged_1',
    gateway: 'Paystack',
    event: 'charge.success',
    gatewayStatus: 'success',
    processingStatus: 'verified',
    amount: 5000,
    currency: 'NGN',
    paystackTransactionId: 'forged_id',
    signatureVerified: true,
    apiVerified: true,
    verifiedBy: 'customer@example.com',
  });

  let gatewayPaid = false;
  const server = await startTestHttpServer(
    createApp({
      store,
      paystackMode: 'test',
      verifyIdTokenFn: makeFakeVerifier(),
      verifyApiFn: async (reference) => {
        if (!gatewayPaid) {
          return {
            ok: false,
            gatewayStatus: 'abandoned',
            reference,
            amountNaira: 0,
            amountKobo: 0,
            currency: 'NGN',
            gatewayTransactionId: null,
            gatewayResponse: 'Abandoned by user',
            metadataUserId: 'user_1',
            errorMessage: 'Paystack payment was abandoned.',
            httpStatus: 400,
          };
        }
        return {
          ok: true,
          gatewayStatus: 'success',
          reference,
          amountNaira: 5000,
          amountKobo: 500000,
          currency: 'NGN',
          gatewayTransactionId: 991122,
          gatewayResponse: 'Successful',
          metadataUserId: 'user_1',
        };
      },
    })
  );

  try {
    // 1. Before Paystack confirms payment, admin-check-pending must reject & downgrade the forged doc
    const checkResp1 = await fetch(`${server.baseUrl}/api/payments/admin-check-pending`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ references: [forgedRef] }),
    });
    assert.equal(checkResp1.status, 200);
    const body1 = (await checkResp1.json()) as {
      items: Array<{ reference: string; webhookVerified: boolean; credited: boolean }>;
    };
    const item1 = body1.items.find((i) => i.reference === forgedRef);
    assert.ok(item1, 'Webhook record should be returned');
    assert.equal(item1.webhookVerified, false, 'Forged uncredited webhookEvents doc must NOT show as verified');
    assert.equal(item1.credited, false);
    assert.equal(store.inspect('webhookEvents', forgedRef)?.processingStatus, 'rejected');
    assert.equal(store.inspect('webhookEvents', forgedRef)?.apiVerified, false);

    // 2. Once Paystack API actually confirms payment, admin-check-pending updates it to verified
    gatewayPaid = true;
    const checkResp2 = await fetch(`${server.baseUrl}/api/payments/admin-check-pending`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ references: [forgedRef] }),
    });
    assert.equal(checkResp2.status, 200);
    const body2 = (await checkResp2.json()) as {
      items: Array<{ reference: string; webhookVerified: boolean; credited: boolean }>;
    };
    const item2 = body2.items.find((i) => i.reference === forgedRef);
    assert.ok(item2);
    assert.equal(item2.webhookVerified, true);
    assert.equal(store.inspect('webhookEvents', forgedRef)?.processingStatus, 'verified');
    assert.equal(store.inspect('webhookEvents', forgedRef)?.apiVerified, true);
  } finally {
    await server.close();
  }
});

test('15. Paystack test initialization suppresses AI Studio proxy callback URLs (preventing 403 redirects), enforces sk_test_ keys, and requires email', async () => {
  const makeMockReq = (headers: Record<string, string>) =>
    ({
      protocol: 'https',
      get(name: string) {
        return headers[name.toLowerCase()];
      },
    }) as unknown as Parameters<typeof resolveSafeCallbackUrl>[0];

  assert.equal(
    isEphemeralAiStudioHost('ais-dev-jkhg36hfzqdum4q23fda3e-1013953773989.europe-west2.run.app'),
    true
  );
  assert.equal(
    isEphemeralAiStudioHost('ais-pre-jkhg36hfzqdum4q23fda3e-1013953773989.europe-west2.run.app'),
    true
  );
  assert.equal(isEphemeralAiStudioHost('binadamdata.example.com'), false);

  // Ephemeral AI Studio proxy origin must NOT be emitted as callback_url because checkout redirects hit proxy HTTP 403
  const aisReq = makeMockReq({
    origin: 'https://ais-dev-jkhg36hfzqdum4q23fda3e-1013953773989.europe-west2.run.app',
    host: 'ais-dev-jkhg36hfzqdum4q23fda3e-1013953773989.europe-west2.run.app',
  });
  assert.equal(
    resolveSafeCallbackUrl(
      aisReq,
      'https://ais-dev-jkhg36hfzqdum4q23fda3e-1013953773989.europe-west2.run.app/'
    ),
    undefined
  );

  // Non-proxy production origin still preserves callback_url safely
  const prodReq = makeMockReq({
    origin: 'https://app.binadamdata.com',
    host: 'app.binadamdata.com',
  });
  assert.equal(
    resolveSafeCallbackUrl(prodReq, 'https://app.binadamdata.com/wallet'),
    'https://app.binadamdata.com/wallet'
  );

  // Reject sk_live_ key injection at runtime with HTTP 403
  const store = new InMemoryTransactionalFirestore();
  const liveBlockedServer = await startTestHttpServer(
    createApp({
      store,
      paystackSecret: 'sk_live_forbidden_test_key',
      verifyIdTokenFn: makeFakeVerifier(),
    })
  );
  try {
    const resp = await fetch(`${liveBlockedServer.baseUrl}/api/payments/initialize`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer customer-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ gateway: 'Paystack', amount: 2000 }),
    });
    assert.equal(resp.status, 403);
    const body = (await resp.json()) as { error?: string };
    assert.match(String(body.error), /sk_test_/i);
  } finally {
    await liveBlockedServer.close();
  }

  // Missing verified email returns 400 cleanly instead of failing inside Paystack checkout
  const noEmailServer = await startTestHttpServer(
    createApp({
      store,
      paystackSecret: 'sk_test_mock_secret_for_unit_test_only',
      verifyIdTokenFn: async () => ({
        uid: 'user_no_email',
        email_verified: true,
      }) as DecodedIdToken,
    })
  );
  try {
    const resp = await fetch(`${noEmailServer.baseUrl}/api/payments/initialize`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer custom-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ gateway: 'Paystack', amount: 2000 }),
    });
    assert.equal(resp.status, 400);
  } finally {
    await noEmailServer.close();
  }
});

test('16. Starter Tier hardening: paymentReferences ownership, sk_test_ enforcement, isolated webhooks, and zero-403 customer verification', async () => {
  const testSecret = 'sk_test_mock_secret_for_unit_test_only';
  const sandboxHmacKey = 'sandbox_hmac_secret_unit_test';

  // --- A. paymentReferences ownership & fail-closed admin authorization ---
  {
    const store = new InMemoryTransactionalFirestore();
    const refOwned = `BAD_PSK_OWN_16_${Date.now()}`;
    const refCorrupt = `BAD_PSK_CORRUPT_16_${Date.now()}`;

    store.seed('users', 'user_1', { uid: 'user_1', walletBalance: 500, totalFunded: 500 });
    store.seed('transactions', 'tx_own_16', {
      id: 'tx_own_16',
      userId: 'user_1',
      reference: refOwned,
      amount: 1000,
      status: 'pending',
    });
    store.seed('paymentReferences', refOwned, {
      reference: refOwned,
      userId: 'user_1',
      transactionId: 'tx_own_16',
      gateway: 'Paystack',
      amount: 1000,
    });
    store.seed('paymentReferences', refCorrupt, {
      reference: refCorrupt,
      userId: '',
      transactionId: 'tx_corrupt_16',
      gateway: 'Paystack',
      amount: 1000,
    });

    const server = await startTestHttpServer(
      createApp({
        store,
        paystackSecret: testSecret,
        verifyIdTokenFn: makeFakeVerifier(),
        verifyApiFn: async (ref: string) => ({
          ok: true,
          gatewayStatus: 'success',
          reference: ref,
          amountNaira: 1000,
          amountKobo: 100000,
          currency: 'NGN',
          gatewayTransactionId: 5001,
          gatewayResponse: 'Approved',
          metadataUserId: ref === refOwned ? 'user_1' : null,
        }),
      })
    );

    try {
      // Another user must get 403
      const otherResp = await fetch(`${server.baseUrl}/api/payments/verify`, {
        method: 'POST',
        headers: { Authorization: 'Bearer other-user-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ reference: refOwned }),
      });
      assert.equal(otherResp.status, 403);

      // Corrupted empty-owner reference must fail closed (403) even for non-admin
      const corruptResp = await fetch(`${server.baseUrl}/api/payments/verify`, {
        method: 'POST',
        headers: { Authorization: 'Bearer customer-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ reference: refCorrupt }),
      });
      assert.equal(corruptResp.status, 403);

      // Owner succeeds
      const ownerResp = await fetch(`${server.baseUrl}/api/payments/verify`, {
        method: 'POST',
        headers: { Authorization: 'Bearer customer-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ reference: refOwned }),
      });
      assert.equal(ownerResp.status, 200);
      const ownerBody = (await ownerResp.json()) as {
        gatewayVerified?: boolean;
        webhookVerified?: boolean;
        credited?: boolean;
      };
      assert.equal(ownerBody.gatewayVerified, true);
      assert.equal(ownerBody.webhookVerified, true);
      assert.equal(ownerBody.credited, true);
    } finally {
      await server.close();
    }
  }

  // --- B. Paystack Test Mode key enforcement (reject sk_live_, invalid keys, and missing sk_test_) ---
  {
    const store = new InMemoryTransactionalFirestore();
    for (const badSecret of ['sk_live_forbidden_12345', 'not_a_paystack_key_123']) {
      const badServer = await startTestHttpServer(
        createApp({
          store,
          paystackSecret: badSecret,
          verifyIdTokenFn: makeFakeVerifier(),
        })
      );
      try {
        const verifyResp = await fetch(`${badServer.baseUrl}/api/payments/verify`, {
          method: 'POST',
          headers: { Authorization: 'Bearer customer-token', 'Content-Type': 'application/json' },
          body: JSON.stringify({ reference: 'BAD_PSK_KEY_CHECK_16' }),
        });
        assert.equal(verifyResp.status, 403, `Expected 403 on /verify for key ${badSecret}`);

        const adminCheckResp = await fetch(`${badServer.baseUrl}/api/payments/admin-check-pending`, {
          method: 'POST',
          headers: { Authorization: 'Bearer admin-token', 'Content-Type': 'application/json' },
          body: JSON.stringify({ references: ['BAD_PSK_KEY_CHECK_16'] }),
        });
        assert.equal(adminCheckResp.status, 403, `Expected 403 on /admin-check-pending for key ${badSecret}`);

        const whResp = await fetch(`${badServer.baseUrl}/api/webhooks/paystack`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ event: 'charge.success', data: { reference: 'BAD_PSK_KEY_CHECK_16', status: 'success', amount: 100000, currency: 'NGN' } }),
        });
        assert.equal(whResp.status, 403, `Expected 403 on /webhooks/paystack for key ${badSecret}`);
      } finally {
        await badServer.close();
      }
    }

    // In Test Mode without sk_test_ (and without mock verifyApiFn), initialize & verify must reject with 503
    const origPaystackKey = process.env.PAYSTACK_SECRET_KEY;
    const origPaystackMode = process.env.PAYSTACK_MODE;
    process.env.PAYSTACK_MODE = 'test';
    delete process.env.PAYSTACK_SECRET_KEY;
    const missingKeyServer = await startTestHttpServer(
      createApp({
        store,
        paystackSecret: '',
        verifyIdTokenFn: makeFakeVerifier(),
      })
    );
    try {
      const initResp = await fetch(`${missingKeyServer.baseUrl}/api/payments/initialize`, {
        method: 'POST',
        headers: { Authorization: 'Bearer customer-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ gateway: 'Paystack', amount: 1000 }),
      });
      assert.equal(initResp.status, 503);

      const verifyResp = await fetch(`${missingKeyServer.baseUrl}/api/payments/verify`, {
        method: 'POST',
        headers: { Authorization: 'Bearer customer-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ reference: 'BAD_PSK_MISSING_KEY_16' }),
      });
      assert.equal(verifyResp.status, 503);
    } finally {
      await missingKeyServer.close();
      if (origPaystackKey !== undefined) process.env.PAYSTACK_SECRET_KEY = origPaystackKey;
      else delete process.env.PAYSTACK_SECRET_KEY;
      if (origPaystackMode !== undefined) process.env.PAYSTACK_MODE = origPaystackMode;
      else delete process.env.PAYSTACK_MODE;
    }
  }

  // --- C. Isolated Sandbox Simulation vs Paystack Gateway Webhook ---
  {
    const store = new InMemoryTransactionalFirestore();
    const refSim = `BAD_PSK_SIM_16_${Date.now()}`;
    store.seed('paymentReferences', refSim, {
      reference: refSim,
      userId: 'user_1',
      transactionId: 'tx_sim_16',
      gateway: 'Paystack',
      amount: 1500,
    });

    // resolvePaystackWebhookSecrets must NOT return sandbox HMAC keys or secrets in sandbox mode
    const resolvedTestSecrets = resolvePaystackWebhookSecrets('test', testSecret, '');
    assert.deepEqual(resolvedTestSecrets, [testSecret]);
    assert.deepEqual(
      resolvePaystackWebhookSecrets('sandbox', '', ''),
      []
    );
    assert.deepEqual(
      resolvePaystackWebhookSecrets('sandbox', testSecret, 'whsec_test_123'),
      []
    );

    // Gateway webhook endpoint in sandbox mode must return 503; simulate-sandbox-webhook in test mode must return 403
    const origMode = process.env.PAYSTACK_MODE;
    process.env.PAYSTACK_MODE = 'test';
    const testModeServer = await startTestHttpServer(
      createApp({
        store,
        paystackSecret: testSecret,
        verifyIdTokenFn: makeFakeVerifier(),
      })
    );
    try {
      const simInTestResp = await fetch(`${testModeServer.baseUrl}/api/payments/simulate-sandbox-webhook`, {
        method: 'POST',
        headers: { Authorization: 'Bearer customer-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ reference: refSim }),
      });
      assert.equal(simInTestResp.status, 403);

      // Signing /api/webhooks/paystack with SANDBOX_WEBHOOK_HMAC_KEY must fail with 401
      const rawBody = JSON.stringify({
        event: 'charge.success',
        data: { reference: refSim, status: 'success', amount: 150000, currency: 'NGN' },
      });
      const badHmac = crypto.createHmac('sha512', sandboxHmacKey).update(rawBody).digest('hex');
      const whSandboxSigResp = await fetch(`${testModeServer.baseUrl}/api/webhooks/paystack`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-paystack-signature': badHmac },
        body: rawBody,
      });
      assert.equal(whSandboxSigResp.status, 401);
    } finally {
      await testModeServer.close();
      if (origMode !== undefined) process.env.PAYSTACK_MODE = origMode;
      else delete process.env.PAYSTACK_MODE;
    }

    // In sandbox mode: /api/webhooks/paystack returns 503, and /api/payments/simulate-sandbox-webhook enforces ownership & records apiVerified: false
    const origNodeEnv = process.env.NODE_ENV;
    const origKey = process.env.PAYSTACK_SECRET_KEY;
    process.env.NODE_ENV = 'development';
    process.env.PAYSTACK_MODE = 'sandbox';
    delete process.env.PAYSTACK_SECRET_KEY;
    const sandboxServer = await startTestHttpServer(
      createApp({
        store,
        paystackSecret: '',
        verifyIdTokenFn: makeFakeVerifier(),
      })
    );
    try {
      const gwInSandbox = await fetch(`${sandboxServer.baseUrl}/api/webhooks/paystack`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event: 'charge.success', data: { reference: refSim, status: 'success', amount: 150000, currency: 'NGN' } }),
      });
      assert.equal(gwInSandbox.status, 503);

      const simOtherUser = await fetch(`${sandboxServer.baseUrl}/api/payments/simulate-sandbox-webhook`, {
        method: 'POST',
        headers: { Authorization: 'Bearer other-user-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ reference: refSim }),
      });
      assert.equal(simOtherUser.status, 403);

      const simOwner = await fetch(`${sandboxServer.baseUrl}/api/payments/simulate-sandbox-webhook`, {
        method: 'POST',
        headers: { Authorization: 'Bearer customer-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ reference: refSim }),
      });
      assert.equal(simOwner.status, 200);
      const simBody = (await simOwner.json()) as { webhookChannel?: string; verified?: boolean };
      assert.equal(simBody.webhookChannel, 'isolated_sandbox_simulator');
      assert.equal(simBody.verified, true);
      const savedSimWebhook = store.inspect('webhookEvents', refSim);
      assert.equal(savedSimWebhook?.apiVerified, false);
      assert.equal(savedSimWebhook?.processingStatus, 'verified');

      // Direct unit check on processSandboxWebhookSimulation vs processPaystackGatewayWebhook
      const directMissing = await processPaystackGatewayWebhook(
        { event: 'charge.success', data: { reference: 'BAD_PSK_MISSING_REF_16', status: 'success', amount: 100000, currency: 'NGN' } },
        {
          store,
          requireStoredReference: true,
          verifyApiFn: async (ref) => ({
            ok: true,
            gatewayStatus: 'success',
            reference: ref,
            amountNaira: 1000,
            amountKobo: 100000,
            currency: 'NGN',
            gatewayTransactionId: 901,
            gatewayResponse: 'Successful',
            metadataUserId: 'user_1',
          }),
        }
      );
      assert.equal(directMissing.statusCode, 404);
      const directSim = await processSandboxWebhookSimulation(
        { event: 'charge.success', data: { reference: refSim, status: 'success', amount: 150000, currency: 'NGN' } },
        { store, idToken: 'customer-token', actorUid: 'user_1', actorEmail: 'customer@example.com' }
      );
      assert.equal(directSim.statusCode, 200);
      assert.equal((directSim.body as { duplicate?: boolean }).duplicate, true);
    } finally {
      await sandboxServer.close();
      process.env.NODE_ENV = origNodeEnv;
      if (origMode !== undefined) process.env.PAYSTACK_MODE = origMode;
      else delete process.env.PAYSTACK_MODE;
      if (origKey !== undefined) process.env.PAYSTACK_SECRET_KEY = origKey;
      else delete process.env.PAYSTACK_SECRET_KEY;
    }
  }

  // --- D. Server-verified Paystack test payment automatic crediting flow ---
  {
    const inner = new InMemoryTransactionalFirestore();
    const refStarter = `BAD_PSK_STARTER_16_${Date.now()}`;
    inner.seed('users', 'user_1', { uid: 'user_1', walletBalance: 250, totalFunded: 250 });
    inner.seed('transactions', 'tx_starter_16', {
      id: 'tx_starter_16',
      userId: 'user_1',
      reference: refStarter,
      amount: 2000,
      status: 'pending',
    });
    inner.seed('paymentReferences', refStarter, {
      reference: refStarter,
      userId: 'user_1',
      transactionId: 'tx_starter_16',
      gateway: 'Paystack',
      amount: 2000,
    });

    const starterServer = await startTestHttpServer(
      createApp({
        store: inner,
        paystackSecret: testSecret,
        verifyIdTokenFn: makeFakeVerifier(),
        verifyApiFn: async (ref: string) => ({
          ok: true,
          gatewayStatus: 'success',
          reference: ref,
          amountNaira: 2000,
          amountKobo: 200000,
          currency: 'NGN',
          gatewayTransactionId: 778899,
          gatewayResponse: 'Approved',
          metadataUserId: 'user_1',
        }),
      })
    );

    try {
      // 1. Customer verifies verified test payment -> automatically credits wallet immediately (zero admin approval required)
      const customerVerify = await fetch(`${starterServer.baseUrl}/api/payments/verify`, {
        method: 'POST',
        headers: { Authorization: 'Bearer customer-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ reference: refStarter }),
      });
      assert.equal(customerVerify.status, 200);
      const custBody = (await customerVerify.json()) as {
        gatewayVerified?: boolean;
        webhookVerified?: boolean;
        credited?: boolean;
        requiresAdminApproval?: boolean;
        newBalance?: number;
      };
      assert.equal(custBody.gatewayVerified, true);
      assert.equal(custBody.credited, true);
      assert.equal(custBody.requiresAdminApproval, false);
      assert.equal(custBody.newBalance, 2250);
      assert.equal(inner.inspect('users', 'user_1')?.walletBalance, 2250);
      assert.equal(inner.inspect('transactions', 'tx_starter_16')?.status, 'success');
      assert.ok(inner.inspect('processedCredits', refStarter));

      // 2. Replay/duplicate verification is blocked cleanly with 409 without double-crediting
      const replayVerify = await fetch(`${starterServer.baseUrl}/api/payments/verify`, {
        method: 'POST',
        headers: { Authorization: 'Bearer customer-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ reference: refStarter }),
      });
      assert.equal(replayVerify.status, 409);
      const replayBody = (await replayVerify.json()) as { duplicate?: boolean; alreadyCredited?: boolean };
      assert.equal(replayBody.duplicate, true);
      assert.equal(replayBody.alreadyCredited, true);
      assert.equal(inner.inspect('users', 'user_1')?.walletBalance, 2250);
    } finally {
      await starterServer.close();
    }
  }
});

test('17. VTUGATE Airtime Sandbox Integration: all 4 networks, validation, live-block, and Mock Success/Failure with zero wallet deduction', async () => {
  // 1. parseVtugateServicesPayload extracts MTN, Airtel, Glo, 9mobile airtime services cleanly
  const parsedAirtime = parseVtugateServicesPayload(
    {
      mode: 'sandbox',
      data: [
        { service_id: '201', service_type: 'airtime', network_name: 'MTN', name: 'MTN VTU Airtime', status: 'active' },
        { service_id: '202', service_type: 'airtime', network_name: 'Airtel', name: 'Airtel VTU Airtime', status: 'active' },
        { service_id: '203', service_type: 'airtime', network_name: 'Glo', name: 'Glo VTU Airtime', status: 'active' },
        { service_id: '204', service_type: 'airtime', network_name: '9mobile', name: '9mobile VTU Airtime', status: 'active' },
        { service_id: '149', service_type: 'data', network_name: 'MTN', name: 'MTN Data SME', status: 'active' },
      ],
    },
    'airtime'
  );
  assert.equal(parsedAirtime.services.length, 4);
  assert.deepEqual(
    parsedAirtime.services.map((s) => s.network),
    ['MTN', 'Airtel', 'Glo', '9mobile']
  );

  const store = new InMemoryTransactionalFirestore();
  store.seed('users', 'user_1', {
    uid: 'user_1',
    fullName: 'Customer One',
    email: 'customer@example.com',
    phone: '08031234567',
    walletBalance: 4000,
    totalFunded: 4000,
    totalSpent: 0,
    role: 'user',
    status: 'active',
  });

  let buyAirtimeCalls = 0;
  let buyDataCalls = 0;
  const mockClient: VtugateGatewayClient = {
    async fetchDataPlans() {
      return [];
    },
    async fetchAirtimeServices() {
      return parsedAirtime.services;
    },
    async buyData() {
      buyDataCalls += 1;
      throw new Error('buyData must never be called while sandbox mode is enforced');
    },
    async buyAirtime() {
      buyAirtimeCalls += 1;
      throw new Error('buyAirtime must never be called while sandbox mode is enforced');
    },
    async verifyTransactionStatus() {
      throw new Error('verifyTransactionStatus must never be called while sandbox mode is enforced');
    },
  };

  const server = await startTestHttpServer(
    createApp({
      store,
      vtuApiKey: 'vtugate_test_airtime_sandbox_17',
      vtuBaseUrl: 'https://api.vtugate.com',
      vtugateClient: mockClient,
      verifyIdTokenFn: makeFakeVerifier(),
    })
  );

  try {
    // 2. /api/vtu/status exposes airtimeSandboxConfigured & all 4 networks
    const statusResp = await fetch(`${server.baseUrl}/api/vtu/status`);
    assert.equal(statusResp.status, 200);
    const statusBody = (await statusResp.json()) as {
      airtimeSandboxConfigured?: boolean;
      airtimeSupportedNetworks?: string[];
      livePurchasesBlocked?: boolean;
    };
    assert.equal(statusBody.airtimeSandboxConfigured, true);
    assert.equal(statusBody.livePurchasesBlocked, true);
    assert.deepEqual(statusBody.airtimeSupportedNetworks, ['MTN', 'Airtel', 'Glo', '9mobile']);

    // 3. /api/vtu/airtime-services discovers MTN, Airtel, Glo, 9mobile
    const svcResp = await fetch(`${server.baseUrl}/api/vtu/airtime-services`, {
      headers: { Authorization: 'Bearer customer-token' },
    });
    assert.equal(svcResp.status, 200);
    const svcBody = (await svcResp.json()) as {
      vtuConfigured: boolean;
      servicesDiscoveredCount: number;
      networkCoverage: Record<string, { connected: boolean; serviceId: string | null }>;
    };
    assert.equal(svcBody.vtuConfigured, true);
    assert.equal(svcBody.servicesDiscoveredCount, 4);
    assert.equal(svcBody.networkCoverage.MTN.serviceId, '201');
    assert.equal(svcBody.networkCoverage.Airtel.serviceId, '202');
    assert.equal(svcBody.networkCoverage.Glo.serviceId, '203');
    assert.equal(svcBody.networkCoverage['9mobile'].serviceId, '204');

    // 4. /api/vtu/purchase validates phone & amount, and strictly blocks live airtime purchases (403)
    const badPhoneResp = await fetch(`${server.baseUrl}/api/vtu/purchase`, {
      method: 'POST',
      headers: { Authorization: 'Bearer customer-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serviceType: 'airtime',
        network: 'MTN',
        phone: '07101234567',
        amount: 500,
      }),
    });
    assert.equal(badPhoneResp.status, 400);

    for (const badAmount of [49, 50001]) {
      const badAmtResp = await fetch(`${server.baseUrl}/api/vtu/purchase`, {
        method: 'POST',
        headers: { Authorization: 'Bearer customer-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          serviceType: 'airtime',
          network: 'MTN',
          phone: '08031234567',
          amount: badAmount,
        }),
      });
      assert.equal(badAmtResp.status, 400);
    }

    const blockedAirtimeResp = await fetch(`${server.baseUrl}/api/vtu/purchase`, {
      method: 'POST',
      headers: { Authorization: 'Bearer customer-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serviceType: 'airtime',
        network: 'Airtel',
        phone: '+2348021234567',
        amount: 1000,
        reference: 'VTU_AIRTIME_BLOCKED_17',
      }),
    });
    assert.equal(blockedAirtimeResp.status, 403);
    const blockedBody = (await blockedAirtimeResp.json()) as Record<string, unknown>;
    assert.equal(blockedBody.livePurchasesBlocked, true);
    assert.equal(blockedBody.providerCalled, false);
    assert.equal(blockedBody.walletDeducted, false);

    // 5. Safe Sandbox Airtime Test: validation + Mock Success across MTN, Airtel, Glo, 9mobile
    const badSandboxAmt = await fetch(`${server.baseUrl}/api/vtu/sandbox-purchase-test`, {
      method: 'POST',
      headers: { Authorization: 'Bearer customer-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serviceType: 'airtime',
        network: 'Glo',
        phone: '08051234567',
        amount: 25,
        outcome: 'success',
        reference: 'SBX_AIRTIME_BAD_AMT',
      }),
    });
    assert.equal(badSandboxAmt.status, 400);

    const networkSamples = [
      { network: 'MTN', phone: '+2348031234567', expectedPhone: '08031234567', expectedServiceId: '201' },
      { network: 'Airtel', phone: '08021234567', expectedPhone: '08021234567', expectedServiceId: '202' },
      { network: 'Glo', phone: '08051234567', expectedPhone: '08051234567', expectedServiceId: '203' },
      { network: '9mobile', phone: '08091234567', expectedPhone: '08091234567', expectedServiceId: '204' },
    ];

    for (const sample of networkSamples) {
      const okResp = await fetch(`${server.baseUrl}/api/vtu/sandbox-purchase-test`, {
        method: 'POST',
        headers: { Authorization: 'Bearer customer-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          serviceType: 'airtime',
          network: sample.network,
          phone: sample.phone,
          amount: 500,
          outcome: 'success',
          reference: `SBX_AIR_OK_${sample.network.toUpperCase()}`,
        }),
      });
      assert.equal(okResp.status, 200);
      const okBody = (await okResp.json()) as {
        ok: boolean;
        serviceType: string;
        status: string;
        reference: string;
        providerCalled: boolean;
        walletDeducted: boolean;
        phone: string;
        walletBalanceBefore: number;
        walletBalanceAfter: number;
        airtime: { serviceId: string | null; amount: number; payableAmount: number; discountPercent: number };
        transaction?: {
          id: string;
          reference: string;
          type: string;
          provider: string;
          planName: string;
          amount: number;
          recipient: string;
          status: string;
          isSandbox?: boolean;
          previousBalance: number;
          newBalance: number;
        };
        message: string;
      };
      assert.equal(okBody.ok, true);
      assert.equal(okBody.serviceType, 'airtime');
      assert.equal(okBody.status, 'success');
      assert.equal(okBody.reference, `SBX_AIR_OK_${sample.network.toUpperCase()}`);
      assert.equal(okBody.providerCalled, false);
      assert.equal(okBody.walletDeducted, false);
      assert.equal(okBody.phone, sample.expectedPhone);
      assert.equal(okBody.airtime.serviceId, sample.expectedServiceId);
      assert.equal(okBody.airtime.amount, 500);
      assert.equal(okBody.airtime.payableAmount, 490);
      assert.equal(okBody.walletBalanceBefore, 4000);
      assert.equal(okBody.walletBalanceAfter, 4000);
      assert.equal(okBody.transaction?.type, 'airtime');
      assert.equal(okBody.transaction?.provider, sample.network);
      assert.equal(okBody.transaction?.status, 'success');
      assert.equal(okBody.transaction?.isSandbox, true);
      assert.match(okBody.message, /Mock Success/i);
    }

    // 6. Duplicate sandbox airtime reference blocked with 409
    const dupResp = await fetch(`${server.baseUrl}/api/vtu/sandbox-purchase-test`, {
      method: 'POST',
      headers: { Authorization: 'Bearer customer-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serviceType: 'airtime',
        network: 'MTN',
        phone: '08031234567',
        amount: 500,
        outcome: 'success',
        reference: 'SBX_AIR_OK_MTN',
      }),
    });
    assert.equal(dupResp.status, 409);

    // 7. Mock Failure returns clean failed mock result with zero wallet deduction
    const failResp = await fetch(`${server.baseUrl}/api/vtu/sandbox-purchase-test`, {
      method: 'POST',
      headers: { Authorization: 'Bearer customer-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serviceType: 'airtime',
        network: '9mobile',
        phone: '08091234567',
        amount: 1000,
        outcome: 'failure',
        reference: 'SBX_AIR_FAIL_17',
      }),
    });
    assert.equal(failResp.status, 200);
    const failBody = (await failResp.json()) as {
      ok: boolean;
      serviceType: string;
      status: string;
      reference: string;
      providerCalled: boolean;
      walletDeducted: boolean;
      walletBalanceBefore: number;
      walletBalanceAfter: number;
      transaction?: {
        id: string;
        reference: string;
        type: string;
        provider: string;
        planName: string;
        amount: number;
        recipient: string;
        status: string;
        isSandbox?: boolean;
        previousBalance: number;
        newBalance: number;
      };
      message: string;
    };
    assert.equal(failBody.ok, false);
    assert.equal(failBody.serviceType, 'airtime');
    assert.equal(failBody.status, 'failed');
    assert.equal(failBody.reference, 'SBX_AIR_FAIL_17');
    assert.equal(failBody.providerCalled, false);
    assert.equal(failBody.walletDeducted, false);
    assert.equal(failBody.walletBalanceBefore, 4000);
    assert.equal(failBody.walletBalanceAfter, 4000);
    assert.equal(failBody.transaction?.status, 'failed');
    assert.equal(failBody.transaction?.isSandbox, true);
    assert.match(failBody.message, /Mock Failure/i);

    assert.equal(buyAirtimeCalls, 0);
    assert.equal(buyDataCalls, 0);
    assert.equal(store.inspect('users', 'user_1')?.walletBalance, 4000);
    assert.equal(store.inspect('users', 'user_1')?.totalSpent, 0);
    assert.equal(store.count('transactions'), 5);

    for (const sample of networkSamples) {
      const ref = `SBX_AIR_OK_${sample.network.toUpperCase()}`;
      const doc = store.inspect('transactions', `sbx_user_1_${ref}`);
      assert.ok(doc, `Expected saved sandbox airtime transaction for ${sample.network}`);
      assert.equal(doc.reference, ref);
      assert.equal(doc.type, 'airtime');
      assert.equal(doc.provider, sample.network);
      assert.match(String(doc.planName), /₦500/);
      assert.equal(doc.amount, 490);
      assert.equal(doc.recipient, sample.expectedPhone);
      assert.equal(doc.status, 'success');
      assert.equal(doc.isSandbox, true);
      assert.equal(doc.previousBalance, 4000);
      assert.equal(doc.newBalance, 4000);
      assert.equal(typeof doc.createdAt, 'string');
    }

    const failedAirtimeDoc = store.inspect('transactions', 'sbx_user_1_SBX_AIR_FAIL_17');
    assert.ok(failedAirtimeDoc, 'Mock Failure airtime purchase must be saved to transactions');
    assert.equal(failedAirtimeDoc.reference, 'SBX_AIR_FAIL_17');
    assert.equal(failedAirtimeDoc.type, 'airtime');
    assert.equal(failedAirtimeDoc.provider, '9mobile');
    assert.match(String(failedAirtimeDoc.planName), /₦1,000/);
    assert.equal(failedAirtimeDoc.amount, 980);
    assert.equal(failedAirtimeDoc.recipient, '08091234567');
    assert.equal(failedAirtimeDoc.status, 'failed');
    assert.equal(failedAirtimeDoc.isSandbox, true);
    assert.equal(failedAirtimeDoc.previousBalance, 4000);
    assert.equal(failedAirtimeDoc.newBalance, 4000);
    assert.equal(typeof failedAirtimeDoc.createdAt, 'string');

    // 8. Firestore-backed duplicate check survives simulated server restart (fresh in-memory Set)
    const restartedServer = await startTestHttpServer(
      createApp({
        store,
        vtuApiKey: 'vtugate_test_airtime_sandbox_17',
        vtuBaseUrl: 'https://api.vtugate.com',
        vtugateClient: mockClient,
        verifyIdTokenFn: makeFakeVerifier(),
      })
    );
    try {
      const restartedDupResp = await fetch(`${restartedServer.baseUrl}/api/vtu/sandbox-purchase-test`, {
        method: 'POST',
        headers: { Authorization: 'Bearer customer-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          serviceType: 'airtime',
          network: 'MTN',
          phone: '08031234567',
          amount: 500,
          outcome: 'success',
          reference: 'SBX_AIR_OK_MTN',
        }),
      });
      assert.equal(restartedDupResp.status, 409);
    } finally {
      await restartedServer.close();
    }
  } finally {
    await server.close();
  }
});

test('18. Sandbox purchase test auth & session verification: rejects unauthenticated/unverified tokens, supports verified X-Firebase-Auth header, and keeps wallet untouched', async () => {
  const store = new InMemoryTransactionalFirestore();
  store.seed('users', 'user_1', {
    uid: 'user_1',
    fullName: 'Verified Customer',
    email: 'customer@example.com',
    phone: '08031234567',
    walletBalance: 1500,
    totalFunded: 1500,
    totalSpent: 0,
    role: 'user',
    status: 'active',
  });
  store.seed('users', 'suspended_1', {
    uid: 'suspended_1',
    fullName: 'Suspended User',
    email: 'suspended@example.com',
    phone: '08031234568',
    walletBalance: 1500,
    totalFunded: 1500,
    totalSpent: 0,
    role: 'user',
    status: 'suspended',
  });

  const samplePlans: VtugateDataPlan[] = [
    {
      id: 'vtugate_mtn_s149_101',
      providerPlanId: '101',
      serviceId: '149',
      category: 'data',
      provider: 'MTN',
      planType: 'SME',
      name: 'MTN 1GB SME',
      dataSize: '1GB',
      price: 280,
      validity: '30 Days',
      active: true,
    },
  ];

  let buyDataCalls = 0;
  let buyAirtimeCalls = 0;
  const mockClient: VtugateGatewayClient = {
    async fetchDataPlans() {
      return samplePlans;
    },
    async fetchAirtimeServices() {
      return [];
    },
    async buyData() {
      buyDataCalls += 1;
      throw new Error('buyData must never be called during sandbox testing');
    },
    async buyAirtime() {
      buyAirtimeCalls += 1;
      throw new Error('buyAirtime must never be called during sandbox testing');
    },
    async verifyTransactionStatus() {
      throw new Error('verifyTransactionStatus must never be called during sandbox testing');
    },
  };

  const verifyIdTokenFn = async (token: string): Promise<DecodedIdToken> => {
    if (token === 'unverified-token') {
      return {
        uid: 'user_1',
        email: 'customer@example.com',
        email_verified: false,
      } as DecodedIdToken;
    }
    if (token === 'suspended-token') {
      return {
        uid: 'suspended_1',
        email: 'suspended@example.com',
        email_verified: true,
      } as DecodedIdToken;
    }
    if (token === 'customer-token') {
      return {
        uid: 'user_1',
        email: 'customer@example.com',
        email_verified: true,
      } as DecodedIdToken;
    }
    throw new Error('Firebase ID token has expired or is invalid.');
  };

  const server = await startTestHttpServer(
    createApp({
      store,
      vtuApiKey: 'vtugate_test_auth_18',
      vtuBaseUrl: 'https://api.vtugate.com',
      vtugateClient: mockClient,
      verifyIdTokenFn,
    })
  );

  try {
    // 1. Missing token -> 401
    const noAuthResp = await fetch(`${server.baseUrl}/api/vtu/sandbox-purchase-test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serviceType: 'data',
        network: 'MTN',
        planId: 'vtugate_mtn_s149_101',
        phone: '08031234567',
        outcome: 'success',
      }),
    });
    assert.equal(noAuthResp.status, 401);

    // 2. Expired/invalid token -> 401
    const badTokenResp = await fetch(`${server.baseUrl}/api/vtu/sandbox-purchase-test`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer expired-invalid-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        serviceType: 'data',
        network: 'MTN',
        planId: 'vtugate_mtn_s149_101',
        phone: '08031234567',
        outcome: 'success',
      }),
    });
    assert.equal(badTokenResp.status, 401);

    // 3. Stale unverified email token -> 403 with EMAIL_NOT_VERIFIED code
    const unverifiedResp = await fetch(`${server.baseUrl}/api/vtu/sandbox-purchase-test`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer unverified-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        serviceType: 'data',
        network: 'MTN',
        planId: 'vtugate_mtn_s149_101',
        phone: '08031234567',
        outcome: 'success',
      }),
    });
    assert.equal(unverifiedResp.status, 403);
    const unverifiedBody = (await unverifiedResp.json()) as { error?: string; code?: string };
    assert.equal(unverifiedBody.code, 'EMAIL_NOT_VERIFIED');

    // 4. Suspended account -> 403
    const suspendedResp = await fetch(`${server.baseUrl}/api/vtu/sandbox-purchase-test`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer suspended-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        serviceType: 'data',
        network: 'MTN',
        planId: 'vtugate_mtn_s149_101',
        phone: '08031234567',
        outcome: 'success',
      }),
    });
    assert.equal(suspendedResp.status, 403);

    // 5. Verified token via X-Firebase-Auth proxy-safe header succeeds for Mock Success & Mock Failure
    const xAuthSuccessResp = await fetch(`${server.baseUrl}/api/vtu/sandbox-purchase-test`, {
      method: 'POST',
      headers: {
        'X-Firebase-Auth': 'customer-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        serviceType: 'data',
        network: 'MTN',
        planId: 'vtugate_mtn_s149_101',
        phone: '08031234567',
        outcome: 'success',
        reference: 'SBX_AUTH18_OK',
      }),
    });
    assert.equal(xAuthSuccessResp.status, 200);
    const xAuthSuccessBody = (await xAuthSuccessResp.json()) as {
      ok: boolean;
      status: string;
      walletDeducted: boolean;
      providerCalled: boolean;
    };
    assert.equal(xAuthSuccessBody.ok, true);
    assert.equal(xAuthSuccessBody.status, 'success');
    assert.equal(xAuthSuccessBody.walletDeducted, false);
    assert.equal(xAuthSuccessBody.providerCalled, false);

    const xAuthFailResp = await fetch(`${server.baseUrl}/api/vtu/sandbox-purchase-test`, {
      method: 'POST',
      headers: {
        'X-Firebase-Auth': 'customer-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        serviceType: 'airtime',
        network: 'MTN',
        amount: 500,
        phone: '08031234567',
        outcome: 'failure',
        reference: 'SBX_AUTH18_FAIL',
      }),
    });
    assert.equal(xAuthFailResp.status, 200);
    const xAuthFailBody = (await xAuthFailResp.json()) as {
      ok: boolean;
      status: string;
      walletDeducted: boolean;
      providerCalled: boolean;
    };
    assert.equal(xAuthFailBody.ok, false);
    assert.equal(xAuthFailBody.status, 'failed');
    assert.equal(xAuthFailBody.walletDeducted, false);
    assert.equal(xAuthFailBody.providerCalled, false);

    assert.equal(buyDataCalls, 0);
    assert.equal(buyAirtimeCalls, 0);
    assert.equal(store.inspect('users', 'user_1')?.walletBalance, 1500);
    assert.equal(store.inspect('users', 'user_1')?.totalSpent, 0);
    assert.equal(store.count('transactions'), 2);
  } finally {
    await server.close();
  }
});

test('19. Email verification status checks Firebase providerData, Google verified status, password resend, and clear errors', async () => {
  const googleVerified = inspectFirebaseAuthVerification({
    email: 'google.user@example.com',
    emailVerified: true,
    providerData: [{ providerId: 'google.com' }] as never,
  });
  assert.equal(googleVerified.emailVerified, true);
  assert.equal(googleVerified.statusLabel, 'Verified');
  assert.equal(googleVerified.hasGoogleProvider, true);
  assert.equal(googleVerified.hasPasswordProvider, false);
  assert.equal(googleVerified.isGoogleOnly, true);
  assert.equal(googleVerified.canResendVerification, false);
  assert.equal(googleVerified.providerLabel, 'Google Sign-In');

  const googleUnverified = inspectFirebaseAuthVerification({
    email: 'google.unverified@example.com',
    emailVerified: false,
    providerData: [{ providerId: 'google.com' }] as never,
  });
  assert.equal(googleUnverified.emailVerified, false);
  assert.equal(googleUnverified.statusLabel, 'Not Verified');
  assert.equal(googleUnverified.isGoogleOnly, true);
  assert.equal(googleUnverified.canResendVerification, false);

  const passwordUnverified = inspectFirebaseAuthVerification({
    email: 'pass.user@example.com',
    emailVerified: false,
    providerData: [{ providerId: 'password' }] as never,
  });
  assert.equal(passwordUnverified.emailVerified, false);
  assert.equal(passwordUnverified.statusLabel, 'Not Verified');
  assert.equal(passwordUnverified.hasPasswordProvider, true);
  assert.equal(passwordUnverified.isGoogleOnly, false);
  assert.equal(passwordUnverified.canResendVerification, true);
  assert.equal(passwordUnverified.providerLabel, 'Email & Password');

  const linkedUser = inspectFirebaseAuthVerification({
    email: 'linked@example.com',
    emailVerified: true,
    providerData: [{ providerId: 'google.com' }, { providerId: 'password' }] as never,
  });
  assert.equal(linkedUser.hasGoogleProvider, true);
  assert.equal(linkedUser.hasPasswordProvider, true);
  assert.equal(linkedUser.isGoogleOnly, false);
  assert.equal(linkedUser.canResendVerification, true);
  assert.equal(linkedUser.providerLabel, 'Google & Email/Password');

  let sendCount = 0;
  const mockPasswordUser = {
    email: 'pass.user@example.com',
    emailVerified: false,
    providerData: [{ providerId: 'password' }],
    async getIdToken() {
      return 'refreshed-token';
    },
  } as unknown as Parameters<typeof sendVerificationEmailForUser>[0];

  await sendVerificationEmailForUser(mockPasswordUser, {
    activeProjectId: 'bin-adam-data',
    sendFn: async () => {
      sendCount += 1;
    },
  });
  assert.equal(sendCount, 1);

  const mockGoogleUser = {
    email: 'google.user@example.com',
    emailVerified: true,
    providerData: [{ providerId: 'google.com' }],
  } as unknown as Parameters<typeof sendVerificationEmailForUser>[0];

  await assert.rejects(
    () =>
      sendVerificationEmailForUser(mockGoogleUser, {
        sendFn: async () => {
          throw new Error('Must not send verification email to Google-only user');
        },
      }),
    /Google Sign-In accounts manage email verification directly/i
  );

  await assert.rejects(
    () =>
      sendVerificationEmailForUser(mockPasswordUser, {
        activeProjectId: 'bin-adam-data',
        sendFn: async () => {
          throw Object.assign(new Error('Too many requests'), { code: 'auth/too-many-requests' });
        },
      }),
    /Too many verification emails were requested/i
  );

  await assert.rejects(
    () =>
      sendVerificationEmailForUser(mockPasswordUser, {
        activeProjectId: 'bin-adam-data',
        sendFn: async () => {
          throw Object.assign(new Error('Network offline'), { code: 'auth/network-request-failed' });
        },
      }),
    /Network error while contacting Firebase Authentication/i
  );

  assert.match(
    formatVerificationEmailError({ code: 'auth/unauthorized-continue-uri', message: 'Bad domain' }, 'bin-adam-data'),
    /authorized domains/i
  );

  let tokenForceRefreshArg = false;
  const mutablePasswordUser = {
    email: 'pass.user@example.com',
    emailVerified: false,
    providerData: [{ providerId: 'password' }],
    async getIdToken(forceRefresh?: boolean) {
      tokenForceRefreshArg = Boolean(forceRefresh);
      return 'fresh-token';
    },
  };

  const reloaded = await reloadVerificationStatus(mutablePasswordUser as never, {
    reloadFn: async (target) => {
      (target as unknown as { emailVerified: boolean }).emailVerified = true;
    },
  });
  assert.equal(tokenForceRefreshArg, true);
  assert.equal(reloaded.emailVerified, true);
  assert.equal(reloaded.statusLabel, 'Verified');
});

test('20. Sandbox purchase auth refreshes currentUser + getIdToken(true), sends fresh Bearer token, and reports clear 403 reasons', async () => {
  const callOrder: string[] = [];
  const fakeUser = {
    uid: 'user_1',
    email: 'verified.user@example.com',
    emailVerified: false,
    async getIdToken(forceRefresh?: boolean) {
      callOrder.push(`getIdToken:${Boolean(forceRefresh)}`);
      return forceRefresh ? 'fresh-verified-jwt' : 'stale-unverified-jwt';
    },
  };

  // 1. When reload reveals emailVerified=true, prepareFreshBearerHeaders reloads user, calls getIdToken(true), and returns fresh Bearer header
  const headers = await prepareFreshBearerHeaders({
    forceRefresh: true,
    requireVerifiedEmail: true,
    currentUserOverride: fakeUser as never,
    reloadFn: async (target) => {
      callOrder.push('reload');
      (target as unknown as { emailVerified: boolean }).emailVerified = true;
    },
  });
  assert.deepEqual(callOrder, ['reload', 'getIdToken:true']);
  assert.equal(headers.Authorization, 'Bearer fresh-verified-jwt');

  // 2. If user is STILL unverified after reload(), clear client-side error is thrown before calling backend
  const stillUnverifiedUser = {
    uid: 'user_unv',
    email: 'still.unverified@example.com',
    emailVerified: false,
    async getIdToken() {
      throw new Error('getIdToken must not run for unverified user');
    },
  };
  await assert.rejects(
    () =>
      prepareFreshBearerHeaders({
        forceRefresh: true,
        requireVerifiedEmail: true,
        currentUserOverride: stillUnverifiedUser as never,
        reloadFn: async () => {},
      }),
    /still marked as unverified/i
  );

  // 3. Reload session error produces a clear user-facing error
  await assert.rejects(
    () =>
      prepareFreshBearerHeaders({
        forceRefresh: true,
        requireVerifiedEmail: true,
        currentUserOverride: stillUnverifiedUser as never,
        reloadFn: async () => {
          throw Object.assign(new Error('Token expired'), { code: 'auth/user-token-expired' });
        },
      }),
    /Firebase session expired/i
  );

  // 4. End-to-end backend test: fresh Bearer token succeeds while Firestore PERMISSION_DENIED yields clear FIRESTORE_PERMISSION_DENIED 403
  class PermissionDeniedSandboxStore extends InMemoryTransactionalFirestore {
    override async beginTransaction(idToken: string | null): Promise<StoreTransaction> {
      const inner = await super.beginTransaction(idToken);
      return {
        get: inner.get,
        commit: async () => {
          throw new FirestoreRestError(403, 'Missing or insufficient permissions.', 'PERMISSION_DENIED');
        },
        rollback: inner.rollback,
      };
    }
  }

  const deniedStore = new PermissionDeniedSandboxStore();
  deniedStore.seed('users', 'user_1', {
    uid: 'user_1',
    fullName: 'Verified Customer',
    email: 'customer@example.com',
    phone: '08031234567',
    walletBalance: 1500,
    totalFunded: 1500,
    totalSpent: 0,
    role: 'user',
    status: 'active',
  });

  const samplePlans: VtugateDataPlan[] = [
    {
      id: 'vtugate_mtn_s149_101',
      providerPlanId: '101',
      serviceId: '149',
      category: 'data',
      provider: 'MTN',
      planType: 'SME',
      name: 'MTN 1GB SME',
      dataSize: '1GB',
      price: 280,
      validity: '30 Days',
      active: true,
    },
  ];

  const mockClient: VtugateGatewayClient = {
    async fetchDataPlans() {
      return samplePlans;
    },
    async fetchAirtimeServices() {
      return [];
    },
    async buyData() {
      throw new Error('buyData must never be called during sandbox testing');
    },
    async buyAirtime() {
      throw new Error('buyAirtime must never be called during sandbox testing');
    },
    async verifyTransactionStatus() {
      throw new Error('verifyTransactionStatus must never be called during sandbox testing');
    },
  };

  const server = await startTestHttpServer(
    createApp({
      store: deniedStore,
      vtuApiKey: 'vtugate_test_auth_20',
      vtuBaseUrl: 'https://api.vtugate.com',
      vtugateClient: mockClient,
      verifyIdTokenFn: async (token) => {
        if (token === 'fresh-verified-jwt') {
          return {
            uid: 'user_1',
            email: 'customer@example.com',
            email_verified: true,
          } as DecodedIdToken;
        }
        return {
          uid: 'user_1',
          email: 'customer@example.com',
          email_verified: false,
        } as DecodedIdToken;
      },
    })
  );

  try {
    const staleResp = await fetch(`${server.baseUrl}/api/vtu/sandbox-purchase-test`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer stale-unverified-jwt',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        serviceType: 'data',
        network: 'MTN',
        planId: 'vtugate_mtn_s149_101',
        phone: '08031234567',
        outcome: 'success',
        reference: 'SBX_STALE_20',
      }),
    });
    assert.equal(staleResp.status, 403);
    const staleBody = (await staleResp.json()) as { code?: string; requiresTokenRefresh?: boolean; error?: string };
    assert.equal(staleBody.code, 'EMAIL_NOT_VERIFIED');
    assert.equal(staleBody.requiresTokenRefresh, true);
    assert.match(staleBody.error || '', /refresh your Firebase session token/i);

    const firestore403Resp = await fetch(`${server.baseUrl}/api/vtu/sandbox-purchase-test`, {
      method: 'POST',
      headers: {
        Authorization: headers.Authorization,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        serviceType: 'data',
        network: 'MTN',
        planId: 'vtugate_mtn_s149_101',
        phone: '08031234567',
        outcome: 'success',
        reference: 'SBX_FS403_20',
      }),
    });
    assert.equal(firestore403Resp.status, 403);
    const firestore403Body = (await firestore403Resp.json()) as {
      code?: string;
      error?: string;
      providerCalled?: boolean;
      walletDeducted?: boolean;
    };
    assert.equal(firestore403Body.code, 'FIRESTORE_PERMISSION_DENIED');
    assert.equal(firestore403Body.providerCalled, false);
    assert.equal(firestore403Body.walletDeducted, false);
    assert.match(firestore403Body.error || '', /PERMISSION_DENIED/i);
    assert.equal(deniedStore.inspect('users', 'user_1')?.walletBalance, 1500);
  } finally {
    await server.close();
  }
});

test('21. Firebase session network error: offline, timeout, transient retry, fallback, persistence diagnostics, and server 503/401 responses', async () => {
  const verifiedUser = {
    uid: 'user_net_21',
    email: 'customer@example.com',
    emailVerified: true,
    providerData: [{ providerId: 'password' }],
    async getIdToken() {
      return 'fresh-net-token-21';
    },
  } as unknown as Parameters<typeof inspectFirebaseAuthVerification>[0] & {
    getIdToken: (forceRefresh?: boolean) => Promise<string>;
  };

  // 1) Offline detection fails fast with clear diagnostic message
  await assert.rejects(
    () =>
      prepareFreshBearerHeaders({
        forceRefresh: true,
        currentUserOverride: verifiedUser as never,
        isOnlineFn: () => false,
        activeProjectId: 'bin-adam-data',
        persistenceMode: 'indexedDB',
      }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /offline/i);
      assert.match(err.message, /project: bin-adam-data/);
      assert.match(err.message, /persistence: indexedDB/);
      return true;
    }
  );

  // 2) Timeout handling converts hung operation into auth/timeout diagnostic
  await assert.rejects(
    () =>
      withOperationTimeout(
        () => new Promise<string>(() => undefined),
        25,
        'refreshing Firebase ID token'
      ),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      const diag = err as { code?: string; isTimeout?: boolean };
      assert.equal(diag.code, 'auth/timeout');
      assert.equal(diag.isTimeout, true);
      assert.equal(isTransientNetworkError(err), true);
      assert.match(err.message, /Timed out/i);
      return true;
    }
  );

  // 3) Transient auth/network-request-failed retries once and succeeds
  let reloadAttempts = 0;
  let tokenAttempts = 0;
  const retryUser = {
    uid: 'user_net_retry_21',
    email: 'customer@example.com',
    emailVerified: false,
    providerData: [{ providerId: 'password' }],
    async getIdToken(forceRefresh?: boolean) {
      assert.equal(forceRefresh, true);
      tokenAttempts += 1;
      if (tokenAttempts === 1) {
        const netErr = new Error('Firebase: Error (auth/network-request-failed).') as Error & {
          code?: string;
        };
        netErr.code = 'auth/network-request-failed';
        throw netErr;
      }
      return 'recovered-token-21';
    },
  };

  const retryHeaders = await prepareFreshBearerHeaders({
    forceRefresh: true,
    requireVerifiedEmail: true,
    retryDelayMs: 5,
    currentUserOverride: retryUser as never,
    isOnlineFn: () => true,
    reloadFn: async (target) => {
      reloadAttempts += 1;
      if (reloadAttempts === 1) {
        const netErr = new Error('Firebase: Error (auth/network-request-failed).') as Error & {
          code?: string;
        };
        netErr.code = 'auth/network-request-failed';
        throw netErr;
      }
      (target as { emailVerified: boolean }).emailVerified = true;
    },
  });
  assert.equal(reloadAttempts, 2);
  assert.equal(tokenAttempts, 2);
  assert.equal(retryHeaders.Authorization, 'Bearer recovered-token-21');

  // 4) Reload hitting network error falls back to getIdToken(true) if user is already verified locally
  let fallbackTokenCalls = 0;
  const fallbackUser = {
    uid: 'user_net_fallback_21',
    email: 'customer@example.com',
    emailVerified: true,
    providerData: [{ providerId: 'password' }],
    async getIdToken(forceRefresh?: boolean) {
      fallbackTokenCalls += 1;
      assert.equal(forceRefresh, true);
      return 'fallback-securetoken-jwt';
    },
  };
  const fallbackHeaders = await prepareFreshBearerHeaders({
    forceRefresh: true,
    requireVerifiedEmail: true,
    maxNetworkRetries: 0,
    currentUserOverride: fallbackUser as never,
    isOnlineFn: () => true,
    reloadFn: async () => {
      const netErr = new Error('Firebase: Error (auth/network-request-failed).') as Error & {
        code?: string;
      };
      netErr.code = 'auth/network-request-failed';
      throw netErr;
    },
  });
  assert.equal(fallbackTokenCalls, 1);
  assert.equal(fallbackHeaders.Authorization, 'Bearer fallback-securetoken-jwt');

  // 5) Persistent network & storage error diagnostics name endpoints/project/persistence
  const netMsg = formatFirebaseSessionError(
    Object.assign(new Error('network failed'), { code: 'auth/network-request-failed' }),
    {
      step: 'force-refreshing your Firebase ID token',
      projectId: 'bin-adam-data',
      persistenceMode: 'indexedDB',
      isOffline: false,
    }
  );
  assert.match(netMsg, /identitytoolkit\.googleapis\.com/);
  assert.match(netMsg, /securetoken\.googleapis\.com/);
  assert.match(netMsg, /code: auth\/network-request-failed/);
  assert.match(netMsg, /project: bin-adam-data/);
  assert.match(netMsg, /persistence: indexedDB/);

  const storageMsg = formatFirebaseSessionError(
    Object.assign(new Error('storage disabled'), { code: 'auth/web-storage-unsupported' }),
    { isOffline: false }
  );
  assert.match(storageMsg, /Browser storage is blocked or unsupported/i);

  // 6) Server auth middleware distinguishes 503 AUTH_VERIFICATION_NETWORK_ERROR and 401 TOKEN_EXPIRED
  const store = new InMemoryTransactionalFirestore();
  store.seed('users', 'user_net_21', {
    uid: 'user_net_21',
    email: 'customer@example.com',
    phone: '08031234567',
    walletBalance: 1000,
    totalFunded: 1000,
    totalSpent: 0,
    role: 'user',
    status: 'active',
  });

  const server = await startTestHttpServer(
    createApp({
      store,
      vtuApiKey: 'vtugate_test_auth_21',
      vtuBaseUrl: 'https://api.vtugate.com',
      verifyIdTokenFn: async (token) => {
        if (token === 'network-fail-jwt') {
          const err = new Error('network-request-failed fetching Google certs') as Error & {
            code?: string;
          };
          err.code = 'auth/network-request-failed';
          throw err;
        }
        if (token === 'expired-jwt') {
          const err = new Error('Firebase ID token has expired') as Error & { code?: string };
          err.code = 'auth/id-token-expired';
          throw err;
        }
        return {
          uid: 'user_net_21',
          email: 'customer@example.com',
          email_verified: true,
        } as DecodedIdToken;
      },
    })
  );

  try {
    const netResp = await fetch(`${server.baseUrl}/api/vtu/sandbox-purchase-test`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer network-fail-jwt',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        serviceType: 'airtime',
        network: 'MTN',
        phone: '08031234567',
        amount: 200,
        outcome: 'success',
      }),
    });
    assert.equal(netResp.status, 503);
    const netBody = (await netResp.json()) as { code?: string; error?: string };
    assert.equal(netBody.code, 'AUTH_VERIFICATION_NETWORK_ERROR');
    assert.match(netBody.error || '', /network or timeout error/i);

    const expiredResp = await fetch(`${server.baseUrl}/api/vtu/sandbox-purchase-test`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer expired-jwt',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        serviceType: 'airtime',
        network: 'MTN',
        phone: '08031234567',
        amount: 200,
        outcome: 'success',
      }),
    });
    assert.equal(expiredResp.status, 401);
    const expiredBody = (await expiredResp.json()) as { code?: string; error?: string };
    assert.equal(expiredBody.code, 'TOKEN_EXPIRED');
    assert.match(expiredBody.error || '', /expired/i);

    // Confirm wallet was never deducted
    assert.equal(store.inspect('users', 'user_net_21')?.walletBalance, 1000);
  } finally {
    await server.close();
  }
});

test('22. Sandbox purchase uses direct createDocument commit (never beginTransaction) for data & airtime', async () => {
  const baseStore = new InMemoryTransactionalFirestore();
  baseStore.seed('users', 'user_direct_22', {
    uid: 'user_direct_22',
    email: 'verified.customer@example.com',
    fullName: 'Verified Customer',
    phone: '08031234567',
    walletBalance: 5000,
    totalFunded: 5000,
    totalSpent: 0,
    role: 'user',
    status: 'active',
  });

  let beginTxCalls = 0;
  const createdRecords: Array<{
    collection: string;
    docId: string;
    data: Record<string, unknown>;
    serverTimestampFields?: string[];
  }> = [];
  let forceCreateError: Error | null = null;

  const directCommitStore: DurablePaymentStore = {
    canWriteUnauthenticated: true,
    getDocument(idToken, collection, docId) {
      return baseStore.getDocument(idToken, collection, docId);
    },
    listDocuments(idToken, collection, limit) {
      return baseStore.listDocuments(idToken, collection, limit);
    },
    async beginTransaction() {
      beginTxCalls += 1;
      throw new Error('documents:beginTransaction must NOT be called for sandbox purchases');
    },
    async createDocument(_idToken, collection, docId, data, serverTimestampFields) {
      if (forceCreateError) {
        throw forceCreateError;
      }
      if (baseStore.inspect(collection, docId)) {
        throw new FirestoreRestError(409, 'Document already exists', 'ALREADY_EXISTS');
      }
      baseStore.seed(collection, docId, { ...data, createdAt: new Date().toISOString() });
      createdRecords.push({ collection, docId, data, serverTimestampFields });
    },
  };

  const vtuClient: VtugateGatewayClient = {
    async fetchDataPlans() {
      return [
        {
          id: 'vtugate_mtn_direct_1gb',
          providerPlanId: '101',
          serviceId: 's149',
          category: 'data',
          provider: 'MTN',
          planType: 'SME',
          name: '1GB Direct Test',
          dataSize: '1GB',
          validity: '30 days',
          price: 350,
          active: true,
        },
      ];
    },
    async buyData() {
      throw new Error('Live VTUGATE buyData must never be called during sandbox testing');
    },
    async buyAirtime() {
      throw new Error('Live VTUGATE buyAirtime must never be called during sandbox testing');
    },
    async verifyTransactionStatus() {
      throw new Error('Live VTUGATE verifyTransactionStatus must never be called during sandbox testing');
    },
  };

  const server = await startTestHttpServer(
    createApp({
      store: directCommitStore,
      vtugateClient: vtuClient,
      vtuApiKey: 'vtugate_test_direct_22',
      vtuBaseUrl: 'https://api.vtugate.com',
      verifyIdTokenFn: async () =>
        ({
          uid: 'user_direct_22',
          email: 'verified.customer@example.com',
          email_verified: true,
        }) as DecodedIdToken,
    })
  );

  try {
    // 1) Airtime mock success uses createDocument directly without beginTransaction
    const airtimeOk = await fetch(`${server.baseUrl}/api/vtu/sandbox-purchase-test`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer verified-jwt-22',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        serviceType: 'airtime',
        network: 'MTN',
        phone: '08031234567',
        amount: 500,
        outcome: 'success',
        reference: 'SBX_DIRECT_AIRTIME_OK',
      }),
    });
    assert.equal(airtimeOk.status, 200);
    const airtimeOkBody = (await airtimeOk.json()) as {
      ok: boolean;
      status: string;
      walletDeducted: boolean;
      providerCalled: boolean;
    };
    assert.equal(airtimeOkBody.ok, true);
    assert.equal(airtimeOkBody.status, 'success');
    assert.equal(airtimeOkBody.walletDeducted, false);
    assert.equal(airtimeOkBody.providerCalled, false);

    // 2) Data mock failure uses createDocument directly without beginTransaction
    const dataFail = await fetch(`${server.baseUrl}/api/vtu/sandbox-purchase-test`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer verified-jwt-22',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        serviceType: 'data',
        network: 'MTN',
        planId: 'vtugate_mtn_direct_1gb',
        phone: '08031234567',
        outcome: 'failure',
        reference: 'SBX_DIRECT_DATA_FAIL',
      }),
    });
    assert.equal(dataFail.status, 200);
    const dataFailBody = (await dataFail.json()) as {
      ok: boolean;
      status: string;
      walletDeducted: boolean;
      providerCalled: boolean;
    };
    assert.equal(dataFailBody.ok, false);
    assert.equal(dataFailBody.status, 'failed');
    assert.equal(dataFailBody.walletDeducted, false);
    assert.equal(dataFailBody.providerCalled, false);

    // Verify beginTransaction was NEVER called and both records have createdAt serverTimestampField
    assert.equal(beginTxCalls, 0);
    assert.equal(createdRecords.length, 2);
    assert.deepEqual(createdRecords[0].serverTimestampFields, ['createdAt']);
    assert.deepEqual(createdRecords[1].serverTimestampFields, ['createdAt']);
    assert.equal(createdRecords[0].data.isSandbox, true);
    assert.equal(createdRecords[1].data.isSandbox, true);

    // 3) Firestore PERMISSION_DENIED on createDocument maps cleanly to FIRESTORE_PERMISSION_DENIED
    forceCreateError = new FirestoreRestError(403, 'Missing or insufficient permissions.', 'PERMISSION_DENIED');
    const permDeniedResp = await fetch(`${server.baseUrl}/api/vtu/sandbox-purchase-test`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer verified-jwt-22',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        serviceType: 'airtime',
        network: 'MTN',
        phone: '08031234567',
        amount: 200,
        outcome: 'success',
        reference: 'SBX_DIRECT_PERM_ERR',
      }),
    });
    assert.equal(permDeniedResp.status, 403);
    const permDeniedBody = (await permDeniedResp.json()) as { code?: string; error?: string };
    assert.equal(permDeniedBody.code, 'FIRESTORE_PERMISSION_DENIED');
    assert.match(permDeniedBody.error || '', /PERMISSION_DENIED/);
    forceCreateError = null;

    // 4) Firestore ALREADY_EXISTS (409) on commit maps to 409 duplicate
    forceCreateError = new FirestoreRestError(409, 'Document already exists', 'ALREADY_EXISTS');
    const dupResp = await fetch(`${server.baseUrl}/api/vtu/sandbox-purchase-test`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer verified-jwt-22',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        serviceType: 'airtime',
        network: 'MTN',
        phone: '08031234567',
        amount: 200,
        outcome: 'success',
        reference: 'SBX_DIRECT_ALREADY_EXISTS',
      }),
    });
    assert.equal(dupResp.status, 409);
    const dupBody = (await dupResp.json()) as { duplicate?: boolean };
    assert.equal(dupBody.duplicate, true);
    forceCreateError = null;

    // Wallet balance remained untouched throughout
    assert.equal(baseStore.inspect('users', 'user_direct_22')?.walletBalance, 5000);
    assert.equal(beginTxCalls, 0);
  } finally {
    await server.close();
  }
});

test('23. Paystack Test Mode: fresh checkout avoids premature cancellation, and previously cancelled payments recover to SUCCESS and credit wallet once', async () => {
  const store = new InMemoryTransactionalFirestore();
  const testSecret = 'sk_test_mock_secret_key_for_test_23';
  const now = Date.now();
  const freshRef = `BAD_PSK_${now}_TEST23_FRESH`;
  const cancelledRef = `BAD_PSK_${now - 30 * 60 * 1000}_TEST23_CAN`;

  // 1. Setup user and pending transaction for fresh checkout
  store.seed('users', 'admin_uid_1', {
    uid: 'admin_uid_1',
    fullName: 'Boot Admin',
    email: 'usmndam8042@gmail.com',
    phone: '08000000000',
    walletBalance: 1000,
    totalFunded: 1000,
    totalSpent: 0,
    role: 'admin',
    status: 'active',
  });

  store.seed('paymentReferences', freshRef, {
    reference: freshRef,
    userId: 'admin_uid_1',
    transactionId: 'tx_fresh_23',
    gateway: 'Paystack',
    amount: 2500,
  });

  store.seed('transactions', 'tx_fresh_23', {
    id: 'tx_fresh_23',
    userId: 'admin_uid_1',
    userEmail: 'usmndam8042@gmail.com',
    userName: 'Boot Admin',
    type: 'wallet_funding',
    provider: 'Paystack',
    planName: 'Paystack Deposit (Awaiting Verification)',
    recipient: 'usmndam8042@gmail.com',
    amount: 2500,
    previousBalance: 1000,
    newBalance: 1000,
    reference: freshRef,
    token: '',
    status: 'pending',
  });

  // Setup cancelled transaction
  store.seed('paymentReferences', cancelledRef, {
    reference: cancelledRef,
    userId: 'admin_uid_1',
    transactionId: 'tx_can_23',
    gateway: 'Paystack',
    amount: 3000,
  });

  store.seed('transactions', 'tx_can_23', {
    id: 'tx_can_23',
    userId: 'admin_uid_1',
    userEmail: 'usmndam8042@gmail.com',
    userName: 'Boot Admin',
    type: 'wallet_funding',
    provider: 'Paystack',
    planName: 'Paystack Deposit (Awaiting Verification)',
    recipient: 'usmndam8042@gmail.com',
    amount: 3000,
    previousBalance: 1000,
    newBalance: 1000,
    reference: cancelledRef,
    token: '',
    status: 'cancelled',
  });

  let paystackApiStatus: 'abandoned' | 'success' = 'abandoned';

  const server = await startTestHttpServer(
    createApp({
      store,
      paystackMode: 'test',
      paystackSecret: testSecret,
      verifyIdTokenFn: makeFakeVerifier(),
      verifyApiFn: async (ref: string) => {
        if (ref === freshRef) {
          if (paystackApiStatus === 'abandoned') {
            return {
              ok: false,
              gatewayStatus: 'abandoned',
              reference: ref,
              amountNaira: 2500,
              amountKobo: 250000,
              currency: 'NGN',
              gatewayTransactionId: null,
              gatewayResponse: 'Abandoned',
              metadataUserId: 'admin_uid_1',
              errorMessage: 'Paystack payment was abandoned.',
              httpStatus: 400,
            };
          }
          return {
            ok: true,
            gatewayStatus: 'success',
            reference: ref,
            amountNaira: 2500,
            amountKobo: 250000,
            currency: 'NGN',
            gatewayTransactionId: 991100,
            gatewayResponse: 'Successful',
            metadataUserId: 'admin_uid_1',
          };
        }

        if (ref === cancelledRef) {
          return {
            ok: true,
            gatewayStatus: 'success',
            reference: ref,
            amountNaira: 3000,
            amountKobo: 300000,
            currency: 'NGN',
            gatewayTransactionId: 991200,
            gatewayResponse: 'Successful',
            metadataUserId: 'admin_uid_1',
          };
        }

        return {
          ok: false,
          gatewayStatus: 'failed',
          reference: ref,
          amountNaira: 0,
          amountKobo: 0,
          currency: 'NGN',
          gatewayTransactionId: null,
          gatewayResponse: 'Not found',
          metadataUserId: null,
          errorMessage: 'Not found',
          httpStatus: 404,
        };
      },
    })
  );

  try {
    // A) Fresh checkout returning abandoned does NOT prematurely mark transaction as cancelled
    const pollResp = await fetch(`${server.baseUrl}/api/payments/verify`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ reference: freshRef }),
    });
    assert.equal(pollResp.status, 400);
    const pollBody = (await pollResp.json()) as Record<string, unknown>;
    assert.equal(pollBody.credited, false);
    assert.equal(store.inspect('transactions', 'tx_fresh_23')?.status, 'pending', 'Fresh transaction must remain pending while checkout is active');

    // B) User finishes payment on Paystack -> Paystack verify returns SUCCESS -> transaction recovers to SUCCESS and credits wallet exactly once
    paystackApiStatus = 'success';
    const finishResp = await fetch(`${server.baseUrl}/api/payments/verify`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ reference: freshRef }),
    });
    assert.equal(finishResp.status, 200);
    const finishBody = (await finishResp.json()) as { credited?: boolean; newBalance?: number };
    assert.equal(finishBody.credited, true);
    assert.equal(finishBody.newBalance, 3500);
    assert.equal(store.inspect('users', 'admin_uid_1')?.walletBalance, 3500);
    assert.equal(store.inspect('transactions', 'tx_fresh_23')?.status, 'success');
    assert.ok(store.inspect('processedCredits', freshRef));

    // C) Previously cancelled transaction (e.g. from an earlier stale check) recovers to SUCCESS when Paystack confirms SUCCESS
    const canRecoverResp = await fetch(`${server.baseUrl}/api/payments/verify`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ reference: cancelledRef }),
    });
    assert.equal(canRecoverResp.status, 200);
    const canRecoverBody = (await canRecoverResp.json()) as { credited?: boolean; newBalance?: number };
    assert.equal(canRecoverBody.credited, true);
    assert.equal(canRecoverBody.newBalance, 6500);
    assert.equal(store.inspect('users', 'admin_uid_1')?.walletBalance, 6500);
    assert.equal(store.inspect('transactions', 'tx_can_23')?.status, 'success');
    assert.ok(store.inspect('processedCredits', cancelledRef));

    // D) Replay of recovered transaction is blocked cleanly without duplicate credit
    const replayResp = await fetch(`${server.baseUrl}/api/payments/verify`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ reference: cancelledRef }),
    });
    assert.equal(replayResp.status, 409);
    const replayBody = (await replayResp.json()) as { duplicate?: boolean; credited?: boolean };
    assert.equal(replayBody.duplicate, true);
    assert.equal(replayBody.credited, false);
    assert.equal(store.inspect('users', 'admin_uid_1')?.walletBalance, 6500, 'Balance must remain 6500 after duplicate verify');
  } finally {
    await server.close();
  }
});

test('24. Backend API Route Aliases & Error Handling: supports query-param verify, callback redirects, aliases, and structured 404/405 JSON', async () => {
  const store = new InMemoryTransactionalFirestore();
  const testSecret = 'sk_test_mock_secret_key_for_test_24';
  const now = Date.now();
  const ref24 = `BAD_PSK_${now}_TEST24`;
  const ref24Alias = `BAD_PSK_${now}_TEST24_ALIAS`;
  const ref24Psk = `BAD_PSK_${now}_TEST24_PSK`;

  store.seed('users', 'user_1', {
    uid: 'user_1',
    fullName: 'Test User',
    email: 'user1@example.com',
    phone: '08012345678',
    walletBalance: 500,
    totalFunded: 500,
    totalSpent: 0,
    role: 'user',
    status: 'active',
  });

  store.seed('paymentReferences', ref24, {
    reference: ref24,
    userId: 'user_1',
    transactionId: 'tx_24',
    gateway: 'Paystack',
    amount: 1000,
  });

  store.seed('transactions', 'tx_24', {
    id: 'tx_24',
    userId: 'user_1',
    userEmail: 'user1@example.com',
    userName: 'Test User',
    type: 'wallet_funding',
    provider: 'Paystack',
    planName: 'Paystack Deposit (Awaiting Verification)',
    recipient: 'user1@example.com',
    amount: 1000,
    previousBalance: 500,
    newBalance: 500,
    reference: ref24,
    token: '',
    status: 'pending',
  });

  store.seed('paymentReferences', ref24Alias, {
    reference: ref24Alias,
    userId: 'user_1',
    transactionId: 'tx_24_alias',
    gateway: 'Paystack',
    amount: 1500,
  });

  store.seed('transactions', 'tx_24_alias', {
    id: 'tx_24_alias',
    userId: 'user_1',
    userEmail: 'user1@example.com',
    userName: 'Test User',
    type: 'wallet_funding',
    provider: 'Paystack',
    planName: 'Paystack Deposit (Awaiting Verification)',
    recipient: 'user1@example.com',
    amount: 1500,
    previousBalance: 500,
    newBalance: 500,
    reference: ref24Alias,
    token: '',
    status: 'pending',
  });

  store.seed('paymentReferences', ref24Psk, {
    reference: ref24Psk,
    userId: 'user_1',
    transactionId: 'tx_24_psk',
    gateway: 'Paystack',
    amount: 2000,
  });

  store.seed('transactions', 'tx_24_psk', {
    id: 'tx_24_psk',
    userId: 'user_1',
    userEmail: 'user1@example.com',
    userName: 'Test User',
    type: 'wallet_funding',
    provider: 'Paystack',
    planName: 'Paystack Deposit (Awaiting Verification)',
    recipient: 'user1@example.com',
    amount: 2000,
    previousBalance: 500,
    newBalance: 500,
    reference: ref24Psk,
    token: '',
    status: 'pending',
  });

  const server = await startTestHttpServer(
    createApp({
      store,
      paystackMode: 'test',
      paystackSecret: testSecret,
      verifyIdTokenFn: makeFakeVerifier(),
      verifyApiFn: async (ref: string) => ({
        ok: true,
        gatewayStatus: 'success',
        reference: ref,
        amountNaira: ref === ref24 ? 1000 : ref === ref24Alias ? 1500 : 2000,
        amountKobo: (ref === ref24 ? 1000 : ref === ref24Alias ? 1500 : 2000) * 100,
        currency: 'NGN',
        gatewayTransactionId: 992400,
        gatewayResponse: 'Successful',
        metadataUserId: 'user_1',
      }),
    })
  );

  try {
    // 1. GET /api/payments/verify?reference=... handles query parameters
    const getQueryVerify = await fetch(`${server.baseUrl}/api/payments/verify?reference=${ref24}`, {
      method: 'GET',
      headers: { Authorization: 'Bearer customer-token' },
    });
    assert.equal(getQueryVerify.status, 200);
    const getQueryBody = (await getQueryVerify.json()) as { gatewayVerified?: boolean };
    assert.equal(getQueryBody.gatewayVerified, true);

    // 1b. Duplicate verification returns 409
    const dupVerify = await fetch(`${server.baseUrl}/api/payments/verify?reference=${ref24}`, {
      method: 'GET',
      headers: { Authorization: 'Bearer customer-token' },
    });
    assert.equal(dupVerify.status, 200); // GET returns 200 with alreadyCredited: true
    const dupBody = (await dupVerify.json()) as { alreadyCredited?: boolean };
    assert.equal(dupBody.alreadyCredited, true);

    // 2. Route alias /api/vtu/verify-paystack works identically
    const aliasVerify = await fetch(`${server.baseUrl}/api/vtu/verify-paystack`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer customer-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ reference: ref24Alias }),
    });
    assert.equal(aliasVerify.status, 200);

    // 3. Route alias /api/paystack/verify works identically
    const pskAliasVerify = await fetch(`${server.baseUrl}/api/paystack/verify/${ref24Psk}`, {
      method: 'GET',
      headers: { Authorization: 'Bearer customer-token' },
    });
    assert.equal(pskAliasVerify.status, 200);

    // 4. Paystack callback redirect: GET /api/payments/callback?reference=... redirects to SPA
    const cbResp = await fetch(`${server.baseUrl}/api/payments/callback?reference=${ref24}`, {
      method: 'GET',
      redirect: 'manual',
    });
    assert.equal(cbResp.status, 302);
    assert.match(cbResp.headers.get('location') || '', new RegExp(`reference=${ref24}`));

    // 5. Paystack webhook GET info: GET /api/webhooks/paystack returns 200 status
    const whGetResp = await fetch(`${server.baseUrl}/api/webhooks/paystack`, { method: 'GET' });
    assert.equal(whGetResp.status, 200);
    const whGetBody = (await whGetResp.json()) as { status?: string };
    assert.equal(whGetBody.status, 'active');

    // 6. VTU catalog aliases: GET /api/vtu/plans works
    const plansAliasResp = await fetch(`${server.baseUrl}/api/vtu/plans`, {
      headers: { Authorization: 'Bearer customer-token' },
    });
    assert.equal(plansAliasResp.status, 200);

    // 7. Method guard: GET /api/payments/initialize returns 405 Method Not Allowed
    const methodNotAllowedResp = await fetch(`${server.baseUrl}/api/payments/initialize`, {
      method: 'GET',
      headers: { Authorization: 'Bearer customer-token' },
    });
    assert.equal(methodNotAllowedResp.status, 405);
    const methodNotAllowedBody = (await methodNotAllowedResp.json()) as { error?: string };
    assert.match(methodNotAllowedBody.error || '', /Method GET Not Allowed/i);

    // 8. Unrecognized endpoint returns structured JSON 404 with code ENDPOINT_NOT_FOUND
    const missingResp = await fetch(`${server.baseUrl}/api/non-existent-endpoint`, { method: 'GET' });
    assert.equal(missingResp.status, 404);
    const missingBody = (await missingResp.json()) as { error?: string; code?: string; commonEndpoints?: unknown };
    assert.equal(missingBody.code, 'ENDPOINT_NOT_FOUND');
    assert.match(missingBody.error || '', /API endpoint not found/i);
    assert.ok(missingBody.commonEndpoints);
  } finally {
    await server.close();
  }
});

test('25. DStv Cable Sandbox Test: supports Mock Success & Mock Failure with zero wallet deduction and Firestore transaction persistence', async () => {
  const store = new InMemoryTransactionalFirestore();
  store.seed('users', 'user_1', {
    uid: 'user_1',
    fullName: 'Cable Test User',
    email: 'cableuser@binadamdata.ng',
    phone: '08031234567',
    walletBalance: 15000,
    totalFunded: 20000,
    totalSpent: 5000,
    role: 'user',
    status: 'active',
    createdAt: { seconds: Math.floor(Date.now() / 1000) },
    updatedAt: { seconds: Math.floor(Date.now() / 1000) },
  });

  const server = await startTestHttpServer(
    createApp({
      store,
      verifyIdTokenFn: makeFakeVerifier(),
    })
  );

  try {
    // 1. Mock Success test
    const successResp = await fetch(`${server.baseUrl}/api/vtu/sandbox-cable-test`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer customer-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        provider: 'DStv',
        smartcardNumber: '123456789',
        planCode: 'dstv_padi',
        planName: 'DSTV Padi',
        amount: 4500,
        phone: '08031234567',
        outcome: 'success',
      }),
    });
    assert.equal(successResp.status, 200);
    const successBody = (await successResp.json()) as { ok: boolean; walletDeducted: boolean; newBalance: number; token?: string };
    assert.equal(successBody.ok, true);
    assert.equal(successBody.walletDeducted, false);
    assert.equal(successBody.newBalance, 15000);
    assert.ok(successBody.token);

    // 2. Mock Failure test
    const failResp = await fetch(`${server.baseUrl}/api/vtu/sandbox-cable-test`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer customer-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        provider: 'DStv',
        smartcardNumber: '123456789',
        planCode: 'dstv_padi',
        planName: 'DSTV Padi',
        amount: 4500,
        phone: '08031234567',
        outcome: 'failure',
      }),
    });
    assert.equal(failResp.status, 200);
    const failBody = (await failResp.json()) as { ok: boolean; walletDeducted: boolean; newBalance: number };
    assert.equal(failBody.ok, false);
    assert.equal(failBody.walletDeducted, false);
    assert.equal(failBody.newBalance, 15000);
  } finally {
    await server.close();
  }
});
