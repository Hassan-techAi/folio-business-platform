import crypto from 'node:crypto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

export interface SupabaseConfigStatus {
  configured: boolean;
  urlPresent: boolean;
  serviceRolePresent: boolean;
  anonKeyPresent: boolean;
  storageBucket: string;
  storageMode: 'supabase_storage' | 'local_fallback';
  databaseRuntime: 'supabase_postgresql' | 'local_sqlite';
  supabaseSchemaTarget: 'postgresql_rls_migrations_001_006';
  missingRequiredVars: string[];
}

export interface SupabaseVerificationResult {
  configured: boolean;
  verified: boolean;
  databaseReachable: boolean;
  storageBucketReady: boolean;
  hasAnonKey: boolean;
  hasDirectPostgresUrl: boolean;
  checkedAt: string;
  tablesPresent: string[];
  tablesMissing: string[];
  detail: string;
}

const DEFAULT_PRIVATE_BUCKET = 'folio-private-files';

let cachedAdminClient: SupabaseClient | null = null;
let cachedClientSignature = '';

function readEnv(key: string): string {
  return (process.env[key] || '').trim();
}

export function getSupabaseStorageBucket(): string {
  return readEnv('SUPABASE_STORAGE_BUCKET') || DEFAULT_PRIVATE_BUCKET;
}

export function isSupabaseConfigured(): boolean {
  const url = readEnv('SUPABASE_URL');
  const serviceRoleKey = readEnv('SUPABASE_SERVICE_ROLE_KEY');
  return Boolean(url && serviceRoleKey);
}

/**
 * Returns true when Supabase PostgreSQL + Supabase Auth (user-scoped RLS) is the active primary database.
 * Requires SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (for auth bootstrap/admin), and SUPABASE_ANON_KEY (for user JWT RLS).
 */
export function isSupabasePrimaryActive(): boolean {
  const url = readEnv('SUPABASE_URL');
  const serviceRoleKey = readEnv('SUPABASE_SERVICE_ROLE_KEY');
  const anonKey = readEnv('SUPABASE_ANON_KEY');
  return Boolean(url && serviceRoleKey && anonKey);
}

export function getSupabaseConfigStatus(): SupabaseConfigStatus {
  const url = readEnv('SUPABASE_URL');
  const serviceRoleKey = readEnv('SUPABASE_SERVICE_ROLE_KEY');
  const anonKey = readEnv('SUPABASE_ANON_KEY');
  const missingRequiredVars: string[] = [];

  if (!url) missingRequiredVars.push('SUPABASE_URL');
  if (!serviceRoleKey) missingRequiredVars.push('SUPABASE_SERVICE_ROLE_KEY');
  if (!anonKey) missingRequiredVars.push('SUPABASE_ANON_KEY');

  const configured = Boolean(url && serviceRoleKey);
  const primaryActive = isSupabasePrimaryActive();
  return {
    configured,
    urlPresent: Boolean(url),
    serviceRolePresent: Boolean(serviceRoleKey),
    anonKeyPresent: Boolean(anonKey),
    storageBucket: getSupabaseStorageBucket(),
    storageMode: configured ? 'supabase_storage' : 'local_fallback',
    databaseRuntime: primaryActive ? 'supabase_postgresql' : 'local_sqlite',
    supabaseSchemaTarget: 'postgresql_rls_migrations_001_006',
    missingRequiredVars,
  };
}

/**
 * Server-side Supabase admin client using SUPABASE_SERVICE_ROLE_KEY.
 * Strictly server-only — used ONLY for auth bootstrap/admin operations and private storage after RLS ownership checks.
 * NEVER used to bypass RLS for ordinary user reads/writes.
 */
export function getSupabaseAdminClient(): SupabaseClient | null {
  const url = readEnv('SUPABASE_URL');
  const serviceRoleKey = readEnv('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !serviceRoleKey) {
    cachedAdminClient = null;
    cachedClientSignature = '';
    return null;
  }

  const signature = `${url}|${serviceRoleKey.length}`;
  if (cachedAdminClient && cachedClientSignature === signature) {
    return cachedAdminClient;
  }

  cachedAdminClient = createClient(url, serviceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
  cachedClientSignature = signature;
  return cachedAdminClient;
}

/**
 * Unauthenticated Supabase anon client used solely for signInWithPassword / refreshSession.
 */
export function createAnonSupabaseClient(): SupabaseClient {
  const url = readEnv('SUPABASE_URL');
  const anonKey = readEnv('SUPABASE_ANON_KEY');
  if (!url || !anonKey) {
    throw new Error('Supabase URL and ANON key are required for authentication.');
  }
  return createClient(url, anonKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
}

/**
 * User-scoped Supabase client carrying the authenticated user's JWT.
 * Enforces PostgreSQL Row Level Security (RLS) via auth.uid() on every query.
 */
export function createUserSupabaseClient(accessToken: string): SupabaseClient {
  const url = readEnv('SUPABASE_URL');
  const anonKey = readEnv('SUPABASE_ANON_KEY');
  if (!url || !anonKey) {
    throw new Error('Supabase URL and ANON key are required for user-scoped queries.');
  }
  return createClient(url, anonKey, {
    global: {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    },
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
}

// =========================================================================
// AES-256-GCM Encrypted Session Tokens & In-Memory Session Tracking (No SQLite)
// =========================================================================

export interface SupabaseSessionPayload {
  sid: string;
  at: string;
  rt: string;
  bid: string;
  exp: number; // epoch ms
  rm: boolean;
}

export interface TrackedSupabaseSession {
  id: string;
  userId: string;
  businessId: string;
  userAgent: string;
  ipAddress: string;
  rememberMe: boolean;
  createdAt: string;
  lastActiveAt: string;
  expiresAt: string;
  revokedAt: string | null;
}

const sessionStore = new Map<string, TrackedSupabaseSession>();
const revokedSessionIds = new Set<string>();
const userRevokedBeforeMs = new Map<string, number>();
let ephemeralFallbackSecret: Buffer | null = null;

function getSessionCipherKey(): Buffer {
  const seed = readEnv('FOLIO_SESSION_SECRET') || readEnv('SUPABASE_SERVICE_ROLE_KEY');
  if (seed) {
    return crypto.createHmac('sha256', seed).update('folio-supabase-session-v1').digest();
  }
  if (!ephemeralFallbackSecret) {
    ephemeralFallbackSecret = crypto.randomBytes(32);
  }
  return ephemeralFallbackSecret;
}

export function encodeSupabaseSessionToken(payload: SupabaseSessionPayload): string {
  const key = getSessionCipherKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `fls.${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

export function decodeSupabaseSessionToken(token: string): SupabaseSessionPayload | null {
  if (!token.startsWith('fls.')) return null;
  const parts = token.split('.');
  if (parts.length !== 4) return null;
  try {
    const iv = Buffer.from(parts[1], 'base64url');
    const tag = Buffer.from(parts[2], 'base64url');
    const ciphertext = Buffer.from(parts[3], 'base64url');
    if (iv.length !== 12 || tag.length !== 16) return null;
    const key = getSessionCipherKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(decrypted) as Partial<SupabaseSessionPayload>;
    if (!parsed.sid || !parsed.at || !parsed.rt || !parsed.bid || typeof parsed.exp !== 'number') {
      return null;
    }
    return {
      sid: parsed.sid,
      at: parsed.at,
      rt: parsed.rt,
      bid: parsed.bid,
      exp: parsed.exp,
      rm: Boolean(parsed.rm),
    };
  } catch {
    return null;
  }
}

export function registerSupabaseSession(meta: TrackedSupabaseSession): void {
  sessionStore.set(meta.id, meta);
  // Prevent unbounded growth by pruning expired entries
  if (sessionStore.size > 5000) {
    const nowIso = new Date().toISOString();
    for (const [id, entry] of sessionStore.entries()) {
      if (entry.revokedAt || entry.expiresAt <= nowIso) {
        sessionStore.delete(id);
      }
    }
  }
}

export function getSupabaseSessionMeta(sessionId: string): TrackedSupabaseSession | undefined {
  return sessionStore.get(sessionId);
}

export function touchSupabaseSession(sessionId: string): void {
  const existing = sessionStore.get(sessionId);
  if (existing) {
    existing.lastActiveAt = new Date().toISOString();
  }
}

export function updateSupabaseSessionBusiness(sessionId: string, newBusinessId: string): void {
  const existing = sessionStore.get(sessionId);
  if (existing) {
    existing.businessId = newBusinessId;
    existing.lastActiveAt = new Date().toISOString();
  }
}

export function revokeSupabaseSession(sessionId: string): void {
  revokedSessionIds.add(sessionId);
  const existing = sessionStore.get(sessionId);
  if (existing) {
    existing.revokedAt = new Date().toISOString();
  }
}

export function revokeAllUserSupabaseSessions(userId: string, exceptSessionId?: string): void {
  const now = new Date();
  const nowIso = now.toISOString();
  if (!exceptSessionId) {
    userRevokedBeforeMs.set(userId, now.getTime());
  }
  for (const entry of sessionStore.values()) {
    if (entry.userId === userId && entry.id !== exceptSessionId && !entry.revokedAt) {
      entry.revokedAt = nowIso;
      revokedSessionIds.add(entry.id);
    }
  }
}

export function isSupabaseSessionRevoked(sessionId: string, userId?: string): boolean {
  if (revokedSessionIds.has(sessionId)) return true;
  const entry = sessionStore.get(sessionId);
  if (entry?.revokedAt) return true;
  if (userId) {
    const cutoff = userRevokedBeforeMs.get(userId);
    if (cutoff && entry && new Date(entry.createdAt).getTime() <= cutoff) {
      return true;
    }
  }
  return false;
}

export function listUserSupabaseSessions(userId: string): TrackedSupabaseSession[] {
  const nowIso = new Date().toISOString();
  const results: TrackedSupabaseSession[] = [];
  for (const entry of sessionStore.values()) {
    if (entry.userId === userId && !entry.revokedAt && entry.expiresAt > nowIso) {
      results.push(entry);
    }
  }
  return results.sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt));
}

// =========================================================================
// PostgreSQL Row Normalization Helpers (Keep 100% API Compatibility with UI)
// =========================================================================

export function toFlag(val: unknown): number {
  return val === true || val === 1 || val === '1' || val === 'true' ? 1 : 0;
}

export function toNum(val: unknown, fallback = 0): number {
  if (val === null || val === undefined || val === '') return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

export function toNullableNum(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

export function parseJsonField<T>(val: unknown, fallback: T): T {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'string') {
    try {
      return JSON.parse(val) as T;
    } catch {
      return fallback;
    }
  }
  return val as T;
}

export function normalizeCustomerRow<T extends Record<string, unknown>>(row: T): T {
  return {
    ...row,
    phone_verified: toFlag(row.phone_verified),
    sms_consent: toFlag(row.sms_consent),
    sms_opted_out: toFlag(row.sms_opted_out),
  };
}

export function normalizeProductRow<T extends Record<string, unknown>>(row: T): T {
  return {
    ...row,
    purchase_cost: toNullableNum(row.purchase_cost),
    selling_price: toNum(row.selling_price),
    current_stock: toNum(row.current_stock),
    min_stock_level: toNum(row.min_stock_level),
    track_stock: toFlag(row.track_stock),
  };
}

export function normalizeReceivableRow<T extends Record<string, unknown>>(row: T): T {
  return {
    ...row,
    original_amount: toNum(row.original_amount),
    amount_paid: toNum(row.amount_paid),
    sms_reminder_enabled: toFlag(row.sms_reminder_enabled),
    reminder_paused: toFlag(row.reminder_paused),
    followup_interval_days: toNum(row.followup_interval_days, 3),
    max_followups: toNum(row.max_followups, 3),
  };
}

export function normalizeSaleRow<T extends Record<string, unknown>>(row: T): T {
  return {
    ...row,
    subtotal: toNum(row.subtotal),
    discount_amount: toNum(row.discount_amount),
    tax_amount: toNum(row.tax_amount),
    total_amount: toNum(row.total_amount),
    amount_paid: toNum(row.amount_paid),
  };
}

export function normalizeInvoiceRow<T extends Record<string, unknown>>(row: T): T {
  return {
    ...row,
    subtotal: toNum(row.subtotal),
    discount_amount: toNum(row.discount_amount),
    tax_rate: toNum(row.tax_rate),
    tax_amount: toNum(row.tax_amount),
    total_amount: toNum(row.total_amount),
    amount_paid: toNum(row.amount_paid),
  };
}

export function normalizeNotificationRow<T extends Record<string, unknown>>(row: T): T {
  return {
    ...row,
    is_read: toFlag(row.is_read),
  };
}

export function normalizeNotificationPrefsRow<T extends Record<string, unknown>>(row: T): T {
  return {
    ...row,
    overdue_alerts: toFlag(row.overdue_alerts),
    low_stock_alerts: toFlag(row.low_stock_alerts),
    sales_alerts: toFlag(row.sales_alerts),
    unusual_expense_alerts: toFlag(row.unusual_expense_alerts),
    payment_reminders: toFlag(row.payment_reminders),
    sms_enabled: toFlag(row.sms_enabled),
  };
}

/**
 * Loads display names from public.profiles via the user-scoped RLS client.
 * Falls back cleanly if a profile is not visible.
 */
export async function loadProfileNameMap(
  supabase: SupabaseClient,
  userIds: Array<string | null | undefined>,
  fallbackSelf?: { userId: string; fullName: string }
): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (fallbackSelf) {
    map.set(fallbackSelf.userId, fallbackSelf.fullName);
  }
  const unique = Array.from(new Set(userIds.filter((id): id is string => Boolean(id))));
  if (unique.length === 0) return map;

  const { data } = await supabase
    .from('profiles')
    .select('user_id, full_name')
    .in('user_id', unique);

  if (Array.isArray(data)) {
    for (const row of data) {
      if (row.user_id && row.full_name) {
        map.set(String(row.user_id), String(row.full_name));
      }
    }
  }
  return map;
}

// =========================================================================
// Connection Verification & Private Storage Helpers
// =========================================================================

const FOLIO_SCHEMA_TABLES = [
  'businesses',
  'business_members',
  'profiles',
  'customers',
  'products',
  'stock_movements',
  'sales',
  'sale_items',
  'receivables',
  'expenses',
  'invoices',
  'invoice_items',
  'payments',
  'notifications',
  'notification_preferences',
  'user_preferences',
  'sms_reminders',
  'sms_delivery_logs',
  'sms_logs',
  'test_sms_logs',
  'uploaded_files',
  'data_imports',
  'business_actions',
  'audit_logs',
  'suppliers',
  'purchase_invoices',
  'purchase_items',
  'supplier_payments',
  'mobile_devices',
  'repair_jobs',
  'repair_status_logs',
  'shop_booking_settings',
  'customer_portal_accounts',
  'service_appointments',
  'video_call_messages',
  'backup_logs',
] as const;

export async function ensurePrivateBucket(client: SupabaseClient, bucket: string): Promise<void> {
  const { error } = await client.storage.getBucket(bucket);
  if (!error) return;
  const { error: createErr } = await client.storage.createBucket(bucket, {
    public: false,
    fileSizeLimit: 5 * 1024 * 1024,
  });
  if (createErr && !/already exists/i.test(createErr.message)) {
    throw new Error(`Unable to ensure private Supabase storage bucket: ${createErr.message}`);
  }
}

export async function verifySupabaseConnection(): Promise<SupabaseVerificationResult> {
  const checkedAt = new Date().toISOString();
  const status = getSupabaseConfigStatus();
  const hasDirectPostgresUrl = Boolean(readEnv('DATABASE_URL') || readEnv('SUPABASE_DB_URL'));

  if (!status.configured) {
    return {
      configured: false,
      verified: false,
      databaseReachable: false,
      storageBucketReady: false,
      hasAnonKey: status.anonKeyPresent,
      hasDirectPostgresUrl,
      checkedAt,
      tablesPresent: [],
      tablesMissing: [...FOLIO_SCHEMA_TABLES],
      detail: `Supabase credentials not set (${status.missingRequiredVars.join(', ')}).`,
    };
  }

  const client = getSupabaseAdminClient();
  if (!client) {
    return {
      configured: false,
      verified: false,
      databaseReachable: false,
      storageBucketReady: false,
      hasAnonKey: status.anonKeyPresent,
      hasDirectPostgresUrl,
      checkedAt,
      tablesPresent: [],
      tablesMissing: [...FOLIO_SCHEMA_TABLES],
      detail: 'Unable to initialize Supabase server client.',
    };
  }

  const tablesPresent: string[] = [];
  const tablesMissing: string[] = [];
  let storageBucketReady = false;
  let authReachable = false;
  const issues: string[] = [];

  // Verify Supabase Auth Admin reachability
  try {
    const { error: authErr } = await client.auth.admin.listUsers({ page: 1, perPage: 1 });
    if (authErr) {
      issues.push(`Supabase Auth check failed: ${authErr.message}`);
    } else {
      authReachable = true;
    }
  } catch (err) {
    issues.push(`Supabase Auth unreachable: ${err instanceof Error ? err.message : 'unknown error'}`);
  }

  // Use real GET .limit(1) probes (NOT head:true, which can swallow PGRST205 missing-table errors in PostgREST)
  await Promise.all(
    FOLIO_SCHEMA_TABLES.map(async (table) => {
      try {
        const { error } = await client.from(table).select('*').limit(1);
        if (error) {
          tablesMissing.push(table);
        } else {
          tablesPresent.push(table);
        }
      } catch {
        tablesMissing.push(table);
      }
    })
  );

  tablesPresent.sort();
  tablesMissing.sort();

  const databaseReachable = tablesPresent.length > 0 || authReachable;
  if (tablesMissing.length > 0) {
    issues.push(`Missing tables (${tablesMissing.length}/${FOLIO_SCHEMA_TABLES.length}): ${tablesMissing.join(', ')}`);
  }

  // Non-destructive column readiness probe on core tables (only for tables that exist)
  const schemaProbes: Array<{ table: string; columns: string }> = [
    {
      table: 'businesses',
      columns:
        'id, name, business_type, country, currency, timezone, date_format, is_demo, demo_parent_business_id, sms_sender_id, dlt_entity_id, dlt_template_id, reminder_followup_days, reminder_max_followups',
    },
    { table: 'business_members', columns: 'id, business_id, user_id, role, custom_permissions, status' },
    {
      table: 'customers',
      columns: 'id, business_id, name, phone, phone_verified, sms_consent, sms_opted_out, segment, loyalty_points, communication_pref, feedback_rating, feedback_notes',
    },
    { table: 'products', columns: 'id, business_id, name, expiry_date' },
    { table: 'sales', columns: 'id, business_id, sale_number, idempotency_key, total_amount, payment_status' },
    {
      table: 'receivables',
      columns: 'id, business_id, customer_id, original_amount, amount_paid, sms_reminder_enabled, reminder_paused',
    },
    {
      table: 'repair_jobs',
      columns: 'id, business_id, ticket_number, appointment_id, problem_category, diagnosis, estimated_cost, estimate_status, estimate_approved_at, parts_used_json, attachment_file_ids_json',
    },
    {
      table: 'shop_booking_settings',
      columns: 'business_id, public_slug, portal_enabled, slot_duration_minutes, working_hours_json, blocked_slots_json',
    },
    {
      table: 'customer_portal_accounts',
      columns: 'id, business_id, name, phone, pin_hash, pin_salt',
    },
    {
      table: 'service_appointments',
      columns: 'id, business_id, appointment_code, appointment_type, appointment_date, time_slot, status, meeting_room_id, recording_consent, estimate_status, converted_repair_job_id',
    },
    {
      table: 'video_call_messages',
      columns: 'id, business_id, appointment_id, sender_role, sender_name, message',
    },
    {
      table: 'backup_logs',
      columns: 'id, business_id, action, status, checksum, record_counts_json',
    },
    { table: 'profiles', columns: 'user_id, full_name' },
  ];

  await Promise.all(
    schemaProbes.map(async (probe) => {
      if (tablesMissing.includes(probe.table)) return;
      const { error } = await client.from(probe.table).select(probe.columns).limit(1);
      if (error) {
        issues.push(`Schema mismatch on ${probe.table}: ${error.message}`);
      }
    })
  );

  try {
    await ensurePrivateBucket(client, status.storageBucket);
    const { error } = await client.storage.getBucket(status.storageBucket);
    if (error) {
      issues.push(`Storage bucket "${status.storageBucket}": ${error.message}`);
    } else {
      storageBucketReady = true;
    }
  } catch (err) {
    issues.push(`Storage check error: ${err instanceof Error ? err.message : 'unreachable'}`);
  }

  const verified =
    issues.length === 0 &&
    tablesMissing.length === 0 &&
    tablesPresent.length === FOLIO_SCHEMA_TABLES.length &&
    storageBucketReady &&
    status.anonKeyPresent;

  return {
    configured: true,
    verified,
    databaseReachable,
    storageBucketReady,
    hasAnonKey: status.anonKeyPresent,
    hasDirectPostgresUrl,
    checkedAt,
    tablesPresent,
    tablesMissing,
    detail: verified
      ? `Verified live connection to all ${tablesPresent.length} Folio PostgreSQL tables and private bucket "${status.storageBucket}".`
      : issues.join(' | '),
  };
}

export async function uploadPrivateObjectToSupabase(params: {
  objectPath: string;
  buffer: Buffer;
  contentType: string;
}): Promise<void> {
  const client = getSupabaseAdminClient();
  if (!client) throw new Error('Supabase Storage is not configured.');
  const bucket = getSupabaseStorageBucket();
  await ensurePrivateBucket(client, bucket);

  const { error } = await client.storage.from(bucket).upload(params.objectPath, params.buffer, {
    contentType: params.contentType,
    upsert: false,
  });
  if (error) {
    throw new Error(`Supabase Storage upload failed: ${error.message}`);
  }
}

export async function downloadPrivateObjectFromSupabase(objectPath: string): Promise<Buffer | null> {
  const client = getSupabaseAdminClient();
  if (!client) return null;
  const bucket = getSupabaseStorageBucket();

  const { data, error } = await client.storage.from(bucket).download(objectPath);
  if (error || !data) {
    return null;
  }
  const arrayBuffer = await data.arrayBuffer();
  return Buffer.from(arrayBuffer);
}

export async function deletePrivateObjectFromSupabase(objectPath: string): Promise<void> {
  const client = getSupabaseAdminClient();
  if (!client) return;
  const bucket = getSupabaseStorageBucket();
  await client.storage.from(bucket).remove([objectPath]);
}
