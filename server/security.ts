import crypto from 'node:crypto';

export type BusinessMode = 'mobile_shop' | 'retail' | 'wholesale' | 'service' | 'general';

export function inferBusinessMode(businessType: string, explicitMode?: string | null): BusinessMode {
  if (
    explicitMode === 'mobile_shop' ||
    explicitMode === 'retail' ||
    explicitMode === 'wholesale' ||
    explicitMode === 'service' ||
    explicitMode === 'general'
  ) {
    return explicitMode;
  }
  const normalized = (businessType || '').toLowerCase();
  if (normalized.includes('mobile') || normalized.includes('phone')) return 'mobile_shop';
  if (normalized.includes('wholesale') || normalized.includes('distribution')) return 'wholesale';
  if (normalized.includes('service') || normalized.includes('agency') || normalized.includes('repair')) {
    return 'service';
  }
  if (normalized.includes('retail') || normalized.includes('shop') || normalized.includes('store')) {
    return 'retail';
  }
  return 'general';
}

export type UserRole =
  | 'owner'
  | 'manager'
  | 'sales_staff'
  | 'technician'
  | 'employee'
  | 'accountant'
  | 'staff';

export type Permission =
  | 'view_overview'
  | 'manage_sales'
  | 'view_customers'
  | 'manage_customers'
  | 'view_finance'
  | 'manage_finance'
  | 'manage_inventory'
  | 'manage_billing'
  | 'manage_purchases'
  | 'manage_repairs'
  | 'view_analytics'
  | 'export_reports'
  | 'manage_notifications'
  | 'manage_imports'
  | 'manage_settings'
  | 'manage_team'
  | 'manage_files';

export const ALL_PERMISSIONS: Permission[] = [
  'view_overview',
  'manage_sales',
  'view_customers',
  'manage_customers',
  'view_finance',
  'manage_finance',
  'manage_inventory',
  'manage_billing',
  'manage_purchases',
  'manage_repairs',
  'view_analytics',
  'export_reports',
  'manage_notifications',
  'manage_imports',
  'manage_settings',
  'manage_team',
  'manage_files',
];

export const ROLE_PERMISSIONS: Record<UserRole, Permission[]> = {
  owner: [...ALL_PERMISSIONS],
  manager: [
    'view_overview',
    'manage_sales',
    'view_customers',
    'manage_customers',
    'view_finance',
    'manage_finance',
    'manage_inventory',
    'manage_billing',
    'manage_purchases',
    'manage_repairs',
    'view_analytics',
    'export_reports',
    'manage_notifications',
    'manage_imports',
    'manage_settings',
    'manage_files',
  ],
  sales_staff: [
    'view_overview',
    'manage_sales',
    'view_customers',
    'manage_customers',
    'manage_inventory',
    'manage_billing',
    'manage_repairs',
    'manage_files',
  ],
  technician: [
    'view_overview',
    'manage_repairs',
    'manage_inventory',
  ],
  accountant: [
    'view_overview',
    'view_customers',
    'view_finance',
    'manage_finance',
    'manage_billing',
    'manage_purchases',
    'view_analytics',
    'export_reports',
    'manage_notifications',
    'manage_imports',
    'manage_files',
  ],
  // Employee strictly has NO access to financial or customer records unless explicitly granted by the Business Owner
  employee: [
    'view_overview',
    'manage_sales',
    'manage_inventory',
  ],
  // Backward-compatible staff role
  staff: [
    'view_overview',
    'manage_sales',
    'view_customers',
    'manage_customers',
    'manage_inventory',
    'manage_billing',
    'manage_repairs',
    'manage_files',
  ],
};

export function resolveEffectivePermissions(
  role: UserRole,
  customPermissionsJson?: string | string[] | null
): Permission[] {
  if (role === 'owner') return [...ALL_PERMISSIONS];
  if (customPermissionsJson) {
    try {
      const parsed = Array.isArray(customPermissionsJson)
        ? customPermissionsJson
        : JSON.parse(customPermissionsJson);
      if (Array.isArray(parsed)) {
        const valid = parsed.filter((p): p is Permission =>
          ALL_PERMISSIONS.includes(p as Permission)
        );
        return Array.from(new Set(valid));
      }
    } catch {
      // Fall back to role defaults if malformed
    }
  }
  return ROLE_PERMISSIONS[role] ?? [];
}

export function hasPermission(
  role: UserRole,
  permission: Permission,
  effectivePermissions?: Permission[]
): boolean {
  if (role === 'owner') return true;
  if (effectivePermissions) return effectivePermissions.includes(permission);
  return ROLE_PERMISSIONS[role]?.includes(permission) ?? false;
}

export function generateId(): string {
  return crypto.randomUUID();
}

export function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function generateSecureToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('hex');
}

export function generateVerificationCode(): string {
  const num = crypto.randomInt(100000, 1000000);
  return String(num);
}

export function hashPassword(password: string): { hash: string; salt: string } {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
  return { hash: derived, salt };
}

export function verifyPassword(password: string, storedHash: string, storedSalt: string): boolean {
  const derived = crypto.scryptSync(password, storedSalt, 64, { N: 16384, r: 8, p: 1 });
  const expected = Buffer.from(storedHash, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

// RFC 6238 TOTP Implementation (HMAC-SHA1, 6 digits, 30s period)
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function generateTotpSecret(): string {
  const bytes = crypto.randomBytes(20);
  let bits = '';
  for (const byte of bytes) {
    bits += byte.toString(2).padStart(8, '0');
  }
  let output = '';
  for (let i = 0; i < bits.length; i += 5) {
    const chunk = bits.slice(i, i + 5).padEnd(5, '0');
    output += BASE32_ALPHABET[parseInt(chunk, 2)];
  }
  return output;
}

function decodeBase32(secret: string): Buffer {
  const clean = secret.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = '';
  for (const char of clean) {
    const val = BASE32_ALPHABET.indexOf(char);
    if (val >= 0) bits += val.toString(2).padStart(5, '0');
  }
  const bytes: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    bytes.push(parseInt(bits.slice(i, i + 8), 2));
  }
  return Buffer.from(bytes);
}

export function generateTotpCode(secret: string, timestampMs = Date.now()): string {
  const counter = Math.floor(timestampMs / 1000 / 30);
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  counterBuf.writeUInt32BE(counter >>> 0, 4);

  const key = decodeBase32(secret);
  const hmac = crypto.createHmac('sha1', key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(binary % 1000000).padStart(6, '0');
}

export function verifyTotpCode(secret: string, code: string): boolean {
  const normalized = code.replace(/\s+/g, '');
  if (!/^\d{6}$/.test(normalized)) return false;
  const now = Date.now();
  // Allow +/- 1 time window (30s drift)
  for (const drift of [-30000, 0, 30000]) {
    const expected = generateTotpCode(secret, now + drift);
    if (crypto.timingSafeEqual(Buffer.from(normalized), Buffer.from(expected))) {
      return true;
    }
  }
  return false;
}

export function buildOtpAuthUri(email: string, secret: string): string {
  const issuer = encodeURIComponent('Folio');
  const label = encodeURIComponent(`Folio:${email}`);
  return `otpauth://totp/${label}?secret=${secret}&issuer=${issuer}&algorithm=SHA1&digits=6&period=30`;
}
