import type { ServicePlan } from '../types/vtu';

export type MobileNetwork = 'MTN' | 'Airtel' | 'Glo' | '9mobile';
export type CableProvider = 'DStv' | 'GOtv' | 'Startimes';

export interface NetworkMeta {
  id: MobileNetwork;
  label: string;
  bgClass: string;
  textClass: string;
  borderClass: string;
  accentHex: string;
  shortCode: string;
}

export const MOBILE_NETWORKS: NetworkMeta[] = [
  {
    id: 'MTN',
    label: 'MTN Nigeria',
    bgClass: 'bg-amber-400',
    textClass: 'text-slate-950',
    borderClass: 'border-amber-400',
    accentHex: '#FBBF24',
    shortCode: 'MTN',
  },
  {
    id: 'Airtel',
    label: 'Airtel Nigeria',
    bgClass: 'bg-rose-600',
    textClass: 'text-white',
    borderClass: 'border-rose-600',
    accentHex: '#E11D48',
    shortCode: 'AIR',
  },
  {
    id: 'Glo',
    label: 'Globacom',
    bgClass: 'bg-emerald-600',
    textClass: 'text-white',
    borderClass: 'border-emerald-600',
    accentHex: '#059669',
    shortCode: 'GLO',
  },
  {
    id: '9mobile',
    label: '9mobile',
    bgClass: 'bg-teal-800',
    textClass: 'text-white',
    borderClass: 'border-teal-800',
    accentHex: '#115E59',
    shortCode: '9MB',
  },
];

export interface DiscoInfo {
  id: string;
  name: string;
  region: string;
  serviceId?: number;
  slug?: string;
}

export const ELECTRICITY_DISCOS: DiscoInfo[] = [
  { id: 'IKEDC', name: 'Ikeja Electric (IKEDC)', region: 'Lagos Mainland & Ikeja', serviceId: 325, slug: 'ikedc' },
  { id: 'EKEDC', name: 'Eko Electric (EKEDC)', region: 'Lagos Island, Victoria Island & Lekki', serviceId: 326, slug: 'ekedc' },
  { id: 'AEDC', name: 'Abuja Electric (AEDC)', region: 'FCT Abuja, Niger, Kogi & Nasarawa', serviceId: 327, slug: 'aedc' },
  { id: 'IBEDC', name: 'Ibadan Electric (IBEDC)', region: 'Oyo, Ogun, Osun & Kwara', serviceId: 333, slug: 'ibadan' },
  { id: 'KEDCO', name: 'Kano Electric (KEDCO)', region: 'Kano, Katsina & Jigawa', serviceId: 328, slug: 'kedco' },
  { id: 'PHED', name: 'Port Harcourt Electric (PHED)', region: 'Rivers, Bayelsa, Akwa Ibom', serviceId: 329, slug: 'portharcourt' },
  { id: 'EEDC', name: 'Enugu Electric (EEDC)', region: 'Enugu, Anambra, Imo & Abia', serviceId: 332, slug: 'enugu' },
  { id: 'JED', name: 'Jos Electric (JED)', region: 'Plateau, Bauchi, Benue & Gombe', serviceId: 330, slug: 'jos' },
  { id: 'KAEDCO', name: 'Kaduna Electric (KAEDCO)', region: 'Kaduna, Kebbi, Sokoto & Zamfara', serviceId: 331, slug: 'kaduna' },
  { id: 'BEDC', name: 'Benin Electric (BEDC)', region: 'Edo, Delta, Ondo & Ekiti', serviceId: 334, slug: 'benin' },
  { id: 'YEDC', name: 'Yola Electric (YEDC)', region: 'Adamawa, Taraba, Borno & Yobe', serviceId: 336, slug: 'yola' },
  { id: 'ABA', name: 'Aba Power (APLE)', region: 'Aba Ring-fenced Area, Abia', serviceId: 335, slug: 'Aba' },
];

export const CABLE_PROVIDERS: { id: CableProvider; name: string; colorClass: string }[] = [
  { id: 'DStv', name: 'DStv', colorClass: 'bg-sky-700 text-white' },
  { id: 'GOtv', name: 'GOtv', colorClass: 'bg-emerald-700 text-white' },
  { id: 'Startimes', name: 'Startimes', colorClass: 'bg-orange-600 text-white' },
];

export const DEFAULT_SERVICE_PLANS: Omit<ServicePlan, 'updatedAt'>[] = [
  // MTN SME & Gifting
  { id: 'mtn_sme_500mb', category: 'data', provider: 'MTN', planType: 'SME', name: 'MTN 500MB SME', price: 145, validity: '30 Days', active: true },
  { id: 'mtn_sme_1gb', category: 'data', provider: 'MTN', planType: 'SME', name: 'MTN 1GB SME', price: 275, validity: '30 Days', active: true },
  { id: 'mtn_sme_2gb', category: 'data', provider: 'MTN', planType: 'SME', name: 'MTN 2GB SME', price: 550, validity: '30 Days', active: true },
  { id: 'mtn_sme_3gb', category: 'data', provider: 'MTN', planType: 'SME', name: 'MTN 3GB SME', price: 825, validity: '30 Days', active: true },
  { id: 'mtn_sme_5gb', category: 'data', provider: 'MTN', planType: 'SME', name: 'MTN 5GB SME', price: 1375, validity: '30 Days', active: true },
  { id: 'mtn_cg_10gb', category: 'data', provider: 'MTN', planType: 'Corporate', name: 'MTN 10GB Corporate', price: 2800, validity: '30 Days', active: true },
  { id: 'mtn_gift_20gb', category: 'data', provider: 'MTN', planType: 'Gifting', name: 'MTN 20GB Direct', price: 5400, validity: '30 Days', active: true },

  // Airtel
  { id: 'airtel_cg_500mb', category: 'data', provider: 'Airtel', planType: 'Corporate', name: 'Airtel 500MB Corporate', price: 150, validity: '30 Days', active: true },
  { id: 'airtel_cg_1gb', category: 'data', provider: 'Airtel', planType: 'Corporate', name: 'Airtel 1GB Corporate', price: 290, validity: '30 Days', active: true },
  { id: 'airtel_cg_2gb', category: 'data', provider: 'Airtel', planType: 'Corporate', name: 'Airtel 2GB Corporate', price: 580, validity: '30 Days', active: true },
  { id: 'airtel_cg_5gb', category: 'data', provider: 'Airtel', planType: 'Corporate', name: 'Airtel 5GB Corporate', price: 1450, validity: '30 Days', active: true },
  { id: 'airtel_gift_10gb', category: 'data', provider: 'Airtel', planType: 'Gifting', name: 'Airtel 10GB Gifting', price: 2900, validity: '30 Days', active: true },

  // Glo
  { id: 'glo_cg_500mb', category: 'data', provider: 'Glo', planType: 'Corporate', name: 'Glo 500MB Corporate', price: 140, validity: '30 Days', active: true },
  { id: 'glo_cg_1gb', category: 'data', provider: 'Glo', planType: 'Corporate', name: 'Glo 1GB Corporate', price: 270, validity: '30 Days', active: true },
  { id: 'glo_cg_2gb', category: 'data', provider: 'Glo', planType: 'Corporate', name: 'Glo 2GB Corporate', price: 540, validity: '30 Days', active: true },
  { id: 'glo_cg_5gb', category: 'data', provider: 'Glo', planType: 'Corporate', name: 'Glo 5GB Corporate', price: 1350, validity: '30 Days', active: true },
  { id: 'glo_gift_10gb', category: 'data', provider: 'Glo', planType: 'Gifting', name: 'Glo 10GB Direct', price: 2700, validity: '30 Days', active: true },

  // 9mobile
  { id: '9mobile_sme_500mb', category: 'data', provider: '9mobile', planType: 'SME', name: '9mobile 500MB SME', price: 135, validity: '30 Days', active: true },
  { id: '9mobile_sme_1gb', category: 'data', provider: '9mobile', planType: 'SME', name: '9mobile 1GB SME', price: 250, validity: '30 Days', active: true },
  { id: '9mobile_sme_2gb', category: 'data', provider: '9mobile', planType: 'SME', name: '9mobile 2GB SME', price: 500, validity: '30 Days', active: true },
  { id: '9mobile_gift_5gb', category: 'data', provider: '9mobile', planType: 'Gifting', name: '9mobile 5GB Direct', price: 1250, validity: '30 Days', active: true },

  // Cable TV
  { id: 'dstv_padi', category: 'cable', provider: 'DStv', planType: 'Bouquet', name: 'DStv Padi', price: 3600, validity: '1 Month', active: true },
  { id: 'dstv_yanga', category: 'cable', provider: 'DStv', planType: 'Bouquet', name: 'DStv Yanga', price: 5100, validity: '1 Month', active: true },
  { id: 'dstv_confam', category: 'cable', provider: 'DStv', planType: 'Bouquet', name: 'DStv Confam', price: 9300, validity: '1 Month', active: true },
  { id: 'dstv_compact', category: 'cable', provider: 'DStv', planType: 'Bouquet', name: 'DStv Compact', price: 15700, validity: '1 Month', active: true },
  { id: 'dstv_compact_plus', category: 'cable', provider: 'DStv', planType: 'Bouquet', name: 'DStv Compact Plus', price: 25000, validity: '1 Month', active: true },
  { id: 'dstv_premium', category: 'cable', provider: 'DStv', planType: 'Bouquet', name: 'DStv Premium', price: 37000, validity: '1 Month', active: true },

  { id: 'gotv_smallie', category: 'cable', provider: 'GOtv', planType: 'Bouquet', name: 'GOtv Smallie', price: 1575, validity: '1 Month', active: true },
  { id: 'gotv_jinja', category: 'cable', provider: 'GOtv', planType: 'Bouquet', name: 'GOtv Jinja', price: 3300, validity: '1 Month', active: true },
  { id: 'gotv_jolli', category: 'cable', provider: 'GOtv', planType: 'Bouquet', name: 'GOtv Jolli', price: 4850, validity: '1 Month', active: true },
  { id: 'gotv_max', category: 'cable', provider: 'GOtv', planType: 'Bouquet', name: 'GOtv Max', price: 7200, validity: '1 Month', active: true },
  { id: 'gotv_supa', category: 'cable', provider: 'GOtv', planType: 'Bouquet', name: 'GOtv Supa', price: 9600, validity: '1 Month', active: true },

  { id: 'startimes_nova', category: 'cable', provider: 'Startimes', planType: 'Bouquet', name: 'Startimes Nova', price: 1900, validity: '1 Month', active: true },
  { id: 'startimes_basic', category: 'cable', provider: 'Startimes', planType: 'Bouquet', name: 'Startimes Basic', price: 3300, validity: '1 Month', active: true },
  { id: 'startimes_smart', category: 'cable', provider: 'Startimes', planType: 'Bouquet', name: 'Startimes Smart', price: 4200, validity: '1 Month', active: true },
  { id: 'startimes_classic', category: 'cable', provider: 'Startimes', planType: 'Bouquet', name: 'Startimes Classic', price: 5000, validity: '1 Month', active: true },
];

const MTN_PREFIXES = ['0803', '0806', '0703', '0706', '0813', '0816', '0810', '0814', '0903', '0906', '0913', '0916', '0702'];
const AIRTEL_PREFIXES = ['0802', '0808', '0708', '0812', '0701', '0902', '0901', '0904', '0907', '0912'];
const GLO_PREFIXES = ['0805', '0807', '0705', '0815', '0811', '0905', '0915'];
const NINE_MOBILE_PREFIXES = ['0809', '0817', '0818', '0909', '0908'];

export function detectNetworkFromPhone(rawPhone: string): MobileNetwork | null {
  const digits = rawPhone.replace(/\D/g, '');
  let normalized = digits;
  if (digits.startsWith('234') && digits.length >= 13) {
    normalized = '0' + digits.slice(3);
  }
  if (normalized.length < 4) return null;
  const prefix = normalized.slice(0, 4);
  if (MTN_PREFIXES.includes(prefix)) return 'MTN';
  if (AIRTEL_PREFIXES.includes(prefix)) return 'Airtel';
  if (GLO_PREFIXES.includes(prefix)) return 'Glo';
  if (NINE_MOBILE_PREFIXES.includes(prefix)) return '9mobile';
  return null;
}

export function normalizeNigerianPhoneClient(rawPhone: string): string | null {
  let digits = rawPhone.replace(/\D/g, '');
  if (digits.startsWith('234') && digits.length === 13) {
    digits = `0${digits.slice(3)}`;
  }
  if (!/^(070|080|081|090|091)\d{8}$/.test(digits)) {
    return null;
  }
  return digits;
}

export function isValidNigerianPhone(rawPhone: string): boolean {
  return normalizeNigerianPhoneClient(rawPhone) !== null;
}

export function extractPlanDataSize(
  plan: Pick<ServicePlan, 'name' | 'dataSize' | 'planType'>
): string {
  if (typeof plan.dataSize === 'string' && plan.dataSize.trim()) {
    return plan.dataSize.trim();
  }
  const match = /\b(\d+(?:\.\d+)?\s*(?:MB|GB|TB))\b/i.exec(plan.name || '');
  if (match) {
    return match[1].replace(/\s+/g, '').toUpperCase();
  }
  return plan.planType || 'Data';
}

export function formatNaira(amount: number): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  return new Intl.NumberFormat('en-NG', {
    style: 'currency',
    currency: 'NGN',
    minimumFractionDigits: safe % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(safe);
}

export function generateReference(prefix = 'BAD'): string {
  const now = new Date();
  const y = now.getFullYear().toString().slice(-2);
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  const rand = Math.random().toString(36).substring(2, 8).toUpperCase();
  return `${prefix}-${y}${m}${d}-${rand}`;
}

export function generatePrepaidMeterToken(): string {
  const segments: string[] = [];
  for (let i = 0; i < 5; i++) {
    const seg = Math.floor(1000 + Math.random() * 9000).toString();
    segments.push(seg);
  }
  return segments.join('-');
}

export function lookupCustomerPreview(identifier: string, context: string): string {
  const names = [
    'Ibrahim Abdullahi',
    'Chidinma Okafor',
    'Adewale Babatunde',
    'Fatima Usman',
    'Emeka Nwosu',
    'Zainab Mohammed',
    'Oluwaseun Adeyemi',
  ];
  let hash = 0;
  for (let i = 0; i < identifier.length; i++) {
    hash = (hash * 31 + identifier.charCodeAt(i)) % 10000;
  }
  const chosen = names[hash % names.length];
  return `${chosen} (${context})`;
}
