import { reload, sendEmailVerification, type User as FirebaseUser } from 'firebase/auth';

export interface FirebaseAuthVerificationStatus {
  email: string;
  emailVerified: boolean;
  providerIds: string[];
  hasGoogleProvider: boolean;
  hasPasswordProvider: boolean;
  isGoogleOnly: boolean;
  canResendVerification: boolean;
  providerLabel: string;
  statusLabel: 'Verified' | 'Not Verified';
  statusDescription: string;
}

export type AuthUserSnapshot = Pick<FirebaseUser, 'email' | 'emailVerified' | 'providerData'>;

export function inspectFirebaseAuthVerification(
  user: AuthUserSnapshot | null | undefined,
  fallbackEmail = ''
): FirebaseAuthVerificationStatus {
  const email = (user?.email || fallbackEmail || '').trim();
  const providerIds = Array.from(
    new Set(
      (user?.providerData || [])
        .map((info) => (info?.providerId || '').trim())
        .filter(Boolean)
    )
  );
  const hasGoogleProvider = providerIds.includes('google.com');
  const hasPasswordProvider = providerIds.includes('password');
  const isGoogleOnly = hasGoogleProvider && !hasPasswordProvider;
  const emailVerified = Boolean(user?.emailVerified);
  const canResendVerification = hasPasswordProvider && Boolean(email);

  let providerLabel = 'Firebase Auth';
  if (hasGoogleProvider && hasPasswordProvider) {
    providerLabel = 'Google & Email/Password';
  } else if (hasGoogleProvider) {
    providerLabel = 'Google Sign-In';
  } else if (hasPasswordProvider) {
    providerLabel = 'Email & Password';
  } else if (providerIds.length > 0) {
    providerLabel = providerIds.join(', ');
  }

  let statusDescription: string;
  if (isGoogleOnly) {
    statusDescription = emailVerified
      ? 'Your email address is verified through Google Sign-In.'
      : 'Google Sign-In reports this email as unverified. Verify your email with Google and refresh status.';
  } else if (hasPasswordProvider) {
    statusDescription = emailVerified
      ? 'Your email address is verified and active for BIN ADAM DATA transactions.'
      : 'Your email address is not verified yet. Check your inbox or spam folder, or resend the verification email.';
  } else {
    statusDescription = emailVerified
      ? 'Your email address is verified in Firebase Authentication.'
      : 'Email verification is required before using wallet services.';
  }

  return {
    email,
    emailVerified,
    providerIds,
    hasGoogleProvider,
    hasPasswordProvider,
    isGoogleOnly,
    canResendVerification,
    providerLabel,
    statusLabel: emailVerified ? 'Verified' : 'Not Verified',
    statusDescription,
  };
}

export function formatVerificationEmailError(err: unknown, activeProjectId?: string): string {
  const firebaseErr = err as { code?: string; message?: string };
  const code = typeof firebaseErr?.code === 'string' ? firebaseErr.code.trim() : '';
  const rawMessage =
    err instanceof Error
      ? err.message
      : typeof firebaseErr?.message === 'string'
        ? firebaseErr.message
        : 'Unable to send verification email.';

  if (code === 'auth/too-many-requests') {
    return 'Too many verification emails were requested in a short time. Wait a few minutes before requesting another email. (auth/too-many-requests)';
  }
  if (code === 'auth/network-request-failed') {
    return 'Network error while contacting Firebase Authentication to send the verification email. Check your connection and try again. (auth/network-request-failed)';
  }
  if (code === 'auth/invalid-email' || code === 'auth/missing-email') {
    return 'This account does not have a valid email address for verification. (auth/invalid-email)';
  }
  if (code === 'auth/user-token-expired' || code === 'auth/requires-recent-login') {
    return `Your sign-in session needs to be refreshed before sending a verification email. Please sign out and sign back in. (${code})`;
  }
  if (
    code === 'auth/unauthorized-continue-uri' ||
    code === 'auth/invalid-continue-uri' ||
    code === 'auth/missing-continue-uri'
  ) {
    return `Firebase rejected the verification link configuration. Check authorized domains in Firebase Console. (${code})`;
  }
  if (code === 'auth/user-disabled') {
    return 'This Firebase account has been disabled and cannot receive verification emails. (auth/user-disabled)';
  }
  if (code) {
    const projectSuffix = activeProjectId ? `, projectId: ${activeProjectId}` : '';
    return `Unable to send verification email: ${rawMessage} [${code}${projectSuffix}]`;
  }
  return rawMessage;
}

export async function sendVerificationEmailForUser(
  user: FirebaseUser | null | undefined,
  options?: {
    activeProjectId?: string;
    sendFn?: (target: FirebaseUser) => Promise<void>;
  }
): Promise<void> {
  if (!user) {
    throw new Error('You must be signed in to send a verification email.');
  }
  const status = inspectFirebaseAuthVerification(user);
  if (!status.email) {
    throw new Error('No email address is attached to this account.');
  }
  if (status.isGoogleOnly) {
    throw new Error(
      'Google Sign-In accounts manage email verification directly through Google and do not use password verification emails.'
    );
  }
  if (!status.hasPasswordProvider) {
    throw new Error(
      `Verification email resend is only available for Email & Password accounts (current provider: ${status.providerLabel}).`
    );
  }

  const sendFn = options?.sendFn || ((target: FirebaseUser) => sendEmailVerification(target));
  try {
    await sendFn(user);
  } catch (err) {
    throw new Error(formatVerificationEmailError(err, options?.activeProjectId));
  }
}

export async function reloadVerificationStatus(
  user: FirebaseUser | null | undefined,
  options?: {
    timeoutMs?: number;
    reloadFn?: (target: FirebaseUser) => Promise<void>;
    getIdTokenFn?: (target: FirebaseUser, forceRefresh?: boolean) => Promise<string>;
  }
): Promise<FirebaseAuthVerificationStatus> {
  if (!user) {
    return inspectFirebaseAuthVerification(null);
  }
  const reloadFn = options?.reloadFn || ((target: FirebaseUser) => reload(target));
  const getIdTokenFn =
    options?.getIdTokenFn || ((target: FirebaseUser, forceRefresh = false) => target.getIdToken(forceRefresh));

  try {
    await withOperationTimeout(
      () => reloadFn(user),
      options?.timeoutMs ?? 12000,
      'reloading Firebase account status'
    );
    await withOperationTimeout(
      () => getIdTokenFn(user, true),
      options?.timeoutMs ?? 12000,
      'refreshing Firebase ID token'
    );
  } catch (err) {
    throw new Error(formatFirebaseSessionError(err));
  }
  return inspectFirebaseAuthVerification(user);
}

export interface AuthHeaderOptions {
  forceRefresh?: boolean;
  includeAlternateHeader?: boolean;
  requireVerifiedEmail?: boolean;
  timeoutMs?: number;
  maxNetworkRetries?: number;
  retryDelayMs?: number;
  persistenceMode?: string;
  activeProjectId?: string;
  currentUserOverride?: FirebaseUser | null;
  authStateReadyFn?: () => Promise<void>;
  persistenceReadyFn?: () => Promise<unknown>;
  reloadFn?: (target: FirebaseUser) => Promise<void>;
  isOnlineFn?: () => boolean;
}

export interface SessionDiagnosticError extends Error {
  code?: string;
  step?: string;
  isTimeout?: boolean;
  isNetworkError?: boolean;
}

export function isTransientNetworkError(err: unknown): boolean {
  const anyErr = err as { code?: string; name?: string; message?: string; isTimeout?: boolean; isNetworkError?: boolean };
  if (anyErr?.isTimeout || anyErr?.isNetworkError) return true;
  const code = typeof anyErr?.code === 'string' ? anyErr.code.trim().toLowerCase() : '';
  const name = typeof anyErr?.name === 'string' ? anyErr.name.trim().toLowerCase() : '';
  const msg =
    err instanceof Error
      ? err.message.toLowerCase()
      : typeof anyErr?.message === 'string'
        ? anyErr.message.toLowerCase()
        : '';

  if (
    code === 'auth/network-request-failed' ||
    code === 'auth/timeout' ||
    code === 'auth/internal-error' ||
    code === 'unavailable' ||
    code === 'deadline-exceeded'
  ) {
    return true;
  }
  if (name === 'aborterror' || name === 'timeouterror') {
    return true;
  }
  return /network-request-failed|failed to fetch|networkerror|fetch failed|timed out|timeout|econnreset|etimedout|enotfound|client is offline/i.test(
    msg
  );
}

export async function withOperationTimeout<T>(
  operation: () => Promise<T>,
  timeoutMs: number,
  stepLabel: string
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return operation();
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation(),
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => {
          const timeoutErr = new Error(
            `Timed out after ${Math.round(timeoutMs / 1000)}s while ${stepLabel}. Check your internet connection or firewall/VPN settings and try again.`
          ) as SessionDiagnosticError;
          timeoutErr.code = 'auth/timeout';
          timeoutErr.step = stepLabel;
          timeoutErr.isTimeout = true;
          timeoutErr.isNetworkError = true;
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

export function formatFirebaseSessionError(
  err: unknown,
  context?: {
    step?: string;
    projectId?: string;
    persistenceMode?: string;
    isOffline?: boolean;
  }
): string {
  const fbErr = err as { code?: string; message?: string; isTimeout?: boolean };
  const code = typeof fbErr?.code === 'string' ? fbErr.code.trim() : '';
  const stepText = context?.step ? ` while ${context.step}` : '';
  const metaParts = [
    code ? `code: ${code}` : '',
    context?.projectId ? `project: ${context.projectId}` : '',
    context?.persistenceMode ? `persistence: ${context.persistenceMode}` : '',
  ].filter(Boolean);
  const metaSuffix = metaParts.length > 0 ? ` [${metaParts.join(', ')}]` : '';

  const offline =
    context?.isOffline ?? (typeof navigator !== 'undefined' && navigator.onLine === false);
  if (offline) {
    return `Your browser appears to be offline${stepText}. Reconnect to the internet and try again.${metaSuffix}`;
  }

  if (code === 'auth/timeout' || fbErr?.isTimeout) {
    const baseMsg =
      err instanceof Error && err.message
        ? err.message
        : `Firebase Auth request timed out${stepText}. Please retry.`;
    return metaSuffix && !baseMsg.includes(code) ? `${baseMsg}${metaSuffix}` : baseMsg;
  }

  if (code === 'auth/network-request-failed') {
    return `Firebase Auth network error${stepText}. Your browser could not reach Google authentication servers (identitytoolkit.googleapis.com / securetoken.googleapis.com). Disable strict ad-blockers or VPN/proxy rules blocking googleapis.com and retry.${metaSuffix}`;
  }

  if (
    code === 'auth/user-token-expired' ||
    code === 'auth/requires-recent-login' ||
    code === 'auth/invalid-user-token'
  ) {
    return `Your Firebase session expired${stepText} (${code}). Please sign out and sign back in, then retry.`;
  }

  if (code === 'auth/too-many-requests') {
    return `Too many Firebase Authentication requests in a short period (${code}). Wait a minute before retrying.`;
  }

  if (code === 'auth/web-storage-unsupported') {
    return `Browser storage is blocked or unsupported in this window (${code}). Enable cookies/site storage or open the app in a standard browser tab.`;
  }

  if (code === 'auth/user-disabled') {
    return 'This Firebase account has been disabled and cannot authorize requests. (auth/user-disabled)';
  }

  if (err instanceof Error && err.message) {
    return isTransientNetworkError(err)
      ? `Network error${stepText}: ${err.message}${metaSuffix}`
      : err.message;
  }
  return `Unable to refresh your Firebase authentication session${stepText}. Please sign in again.${metaSuffix}`;
}

async function runWithTransientRetry<T>(
  operation: () => Promise<T>,
  options: {
    timeoutMs: number;
    maxRetries: number;
    retryDelayMs: number;
    stepLabel: string;
  }
): Promise<T> {
  let lastError: unknown;
  const totalAttempts = 1 + Math.max(0, options.maxRetries);
  for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
    try {
      return await withOperationTimeout(operation, options.timeoutMs, options.stepLabel);
    } catch (err) {
      lastError = err;
      if (attempt < totalAttempts && isTransientNetworkError(err)) {
        if (options.retryDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, options.retryDelayMs));
        }
        continue;
      }
      throw err;
    }
  }
  throw lastError;
}

export async function prepareFreshBearerHeaders(
  options: AuthHeaderOptions = {},
  defaultAuth?: {
    currentUser: FirebaseUser | null;
    authStateReady?: () => Promise<void>;
  }
): Promise<Record<string, string>> {
  const forceRefresh = Boolean(options.forceRefresh);
  const includeAlternateHeader = Boolean(options.includeAlternateHeader);
  const requireVerifiedEmail = Boolean(options.requireVerifiedEmail);
  const timeoutMs = options.timeoutMs ?? 12000;
  const maxRetries = options.maxNetworkRetries ?? 1;
  const retryDelayMs = options.retryDelayMs ?? 300;
  const isOffline =
    options.isOnlineFn !== undefined
      ? !options.isOnlineFn()
      : typeof navigator !== 'undefined' && navigator.onLine === false;

  if (isOffline) {
    throw new Error(
      formatFirebaseSessionError(new Error('Browser offline'), {
        step: 'preparing your Firebase session',
        projectId: options.activeProjectId,
        persistenceMode: options.persistenceMode,
        isOffline: true,
      })
    );
  }

  if (options.persistenceReadyFn) {
    await withOperationTimeout(
      () => options.persistenceReadyFn!(),
      Math.min(timeoutMs, 4000),
      'initializing browser session persistence'
    ).catch(() => undefined);
  }

  let currentUser =
    options.currentUserOverride !== undefined
      ? options.currentUserOverride
      : defaultAuth?.currentUser ?? null;

  if (!currentUser && options.currentUserOverride === undefined) {
    const waitReady =
      options.authStateReadyFn ||
      (defaultAuth && typeof defaultAuth.authStateReady === 'function'
        ? () => defaultAuth.authStateReady!()
        : null);
    if (waitReady) {
      try {
        await withOperationTimeout(waitReady, timeoutMs, 'restoring your Firebase session');
      } catch (err) {
        throw new Error(
          formatFirebaseSessionError(err, {
            step: 'restoring your Firebase session',
            projectId: options.activeProjectId,
            persistenceMode: options.persistenceMode,
          })
        );
      }
    }
    currentUser = defaultAuth?.currentUser ?? null;
  }

  if (!currentUser) {
    const persistenceNote =
      options.persistenceMode === 'memory' || options.persistenceMode === 'session'
        ? ` (current browser storage mode: ${options.persistenceMode})`
        : '';
    throw new Error(
      `No active Firebase session was found${persistenceNote}. Please sign in with your verified account and try again.`
    );
  }

  if (forceRefresh) {
    const doReload = options.reloadFn || ((target: FirebaseUser) => reload(target));
    try {
      await runWithTransientRetry(() => doReload(currentUser!), {
        timeoutMs,
        maxRetries,
        retryDelayMs,
        stepLabel: 'reloading your Firebase user profile',
      });
    } catch (err) {
      // If reload hit a transient network/timeout error but the user is already verified locally,
      // proceed to force-refresh the ID token from securetoken.googleapis.com before failing.
      if (!(currentUser.emailVerified && isTransientNetworkError(err))) {
        throw new Error(
          formatFirebaseSessionError(err, {
            step: 'reloading your Firebase user profile',
            projectId: options.activeProjectId,
            persistenceMode: options.persistenceMode,
          })
        );
      }
    }
    if (options.currentUserOverride === undefined && defaultAuth?.currentUser) {
      currentUser = defaultAuth.currentUser;
    }
  }

  if (requireVerifiedEmail && !currentUser.emailVerified) {
    throw new Error(
      'Your Firebase email is still marked as unverified. Click the verification link in your inbox, refresh verification status, and retry.'
    );
  }

  let token: string;
  try {
    token = await runWithTransientRetry(() => currentUser!.getIdToken(forceRefresh), {
      timeoutMs,
      maxRetries,
      retryDelayMs,
      stepLabel: forceRefresh ? 'force-refreshing your Firebase ID token' : 'reading your Firebase ID token',
    });
  } catch (err) {
    if (forceRefresh && isTransientNetworkError(err)) {
      try {
        token = await currentUser!.getIdToken(false);
      } catch (fallbackErr) {
        throw new Error(
          formatFirebaseSessionError(fallbackErr, {
            step: 'reading your Firebase ID token (fallback)',
            projectId: options.activeProjectId,
            persistenceMode: options.persistenceMode,
          })
        );
      }
    } else {
      throw new Error(
        formatFirebaseSessionError(err, {
          step: forceRefresh ? 'force-refreshing your Firebase ID token' : 'reading your Firebase ID token',
          projectId: options.activeProjectId,
          persistenceMode: options.persistenceMode,
        })
      );
    }
  }

  if (!token) {
    throw new Error('Firebase returned an empty ID token. Please sign out and sign in again.');
  }

  return includeAlternateHeader
    ? {
        Authorization: `Bearer ${token}`,
        'X-Firebase-Auth': token,
        'Content-Type': 'application/json',
      }
    : {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      };
}
