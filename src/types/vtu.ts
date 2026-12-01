import type { Timestamp } from 'firebase/firestore';

export type UserRole = 'user' | 'admin';
export type UserStatus = 'active' | 'suspended';
export type TransactionType = 'wallet_funding' | 'data' | 'airtime' | 'electricity' | 'cable';
export type TransactionStatus = 'success' | 'pending' | 'failed' | 'cancelled';
export type ServiceCategory = 'data' | 'cable' | 'electricity';
export type AdminAuditAction =
  | 'wallet_adjustment'
  | 'role_change'
  | 'status_change'
  | 'account_update'
  | 'funding_decline';

export const BOOTSTRAPPED_ADMIN_EMAIL = 'usmndam8042@gmail.com';

export const FIELD_LIMITS = {
  ID_MAX: 128,
  NAME_MAX: 100,
  EMAIL_MAX: 150,
  PHONE_MAX: 20,
  PROVIDER_MAX: 60,
  PLAN_NAME_MAX: 120,
  RECIPIENT_MAX: 80,
  REFERENCE_MAX: 64,
  TOKEN_MAX: 80,
  REASON_MAX: 200,
  ID_PATTERN: /^[a-zA-Z0-9_-]+$/,
} as const;

export interface UserProfile {
  uid: string;
  fullName: string;
  email: string;
  phone: string;
  walletBalance: number;
  totalFunded: number;
  totalSpent: number;
  role: UserRole;
  status: UserStatus;
  lastAuditId?: string;
  createdAt?: Timestamp | null;
  updatedAt?: Timestamp | null;
}

export interface TransactionRecord {
  id: string;
  userId: string;
  userEmail: string;
  userName: string;
  type: TransactionType;
  provider: string;
  planName: string;
  recipient: string;
  amount: number;
  previousBalance: number;
  newBalance: number;
  reference: string;
  token: string;
  status: TransactionStatus;
  isSandbox?: boolean;
  createdAt?: Timestamp | null;
}

export interface ServicePlan {
  id: string;
  category: ServiceCategory;
  provider: string;
  planType: string;
  name: string;
  dataSize?: string;
  price: number;
  validity: string;
  active: boolean;
  updatedAt?: Timestamp | null;
}

export interface AdminAuditLog {
  id: string;
  action: AdminAuditAction;
  targetUserId: string;
  targetUserEmail: string;
  adminUid: string;
  adminEmail: string;
  previousBalance: number;
  newBalance: number;
  delta: number;
  previousRole: UserRole;
  newRole: UserRole;
  previousStatus: UserStatus;
  newStatus: UserStatus;
  reason: string;
  createdAt?: Timestamp | null;
}
