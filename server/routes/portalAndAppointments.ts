import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { db, runTransaction } from '../db.ts';
import { getClientIp, recordAuditLog, requireAuth, requirePermission, type AuthedRequest } from '../middleware.ts';
import { generateId, generateSecureToken, hashPassword, sha256, verifyPassword } from '../security.ts';
import { createRateLimiter } from '../securityControls.ts';
import {
  downloadPrivateObjectFromSupabase,
  getSupabaseAdminClient,
  isSupabaseConfigured,
  isSupabasePrimaryActive,
  parseJsonField,
  toFlag,
  toNum,
  uploadPrivateObjectToSupabase,
} from '../services/supabase.ts';
import { getVideoIceConfig, issueVideoRoomTicket } from '../services/videoSignaling.ts';

const router = Router();
const authSensitiveLimiter = createRateLimiter({
  name: 'portal-auth',
  maxRequests: 30,
  windowMs: 15 * 60 * 1000,
});

export const PROBLEM_CATEGORIES = [
  'Display',
  'Battery',
  'Charging',
  'Speaker',
  'Microphone',
  'Camera',
  'Network',
  'Software',
  'Water damage',
  'Other',
] as const;

// Dedicated per-(businessId, phone) PIN brute-force lockout guard (max 5 failed attempts / 15 min)
const PIN_MAX_FAILED_ATTEMPTS = 5;
const PIN_LOCKOUT_MS = 15 * 60 * 1000;
const pinFailureBuckets = new Map<string, { count: number; lockedUntil: number; firstFailedAt: number }>();

function checkPinLockout(key: string): { locked: boolean; retryAfterMinutes: number } {
  const now = Date.now();
  const entry = pinFailureBuckets.get(key);
  if (!entry) return { locked: false, retryAfterMinutes: 0 };
  if (entry.lockedUntil > now) {
    return { locked: true, retryAfterMinutes: Math.max(1, Math.ceil((entry.lockedUntil - now) / 60000)) };
  }
  if (now - entry.firstFailedAt > PIN_LOCKOUT_MS) {
    pinFailureBuckets.delete(key);
    return { locked: false, retryAfterMinutes: 0 };
  }
  return { locked: false, retryAfterMinutes: 0 };
}

function recordPinFailure(key: string): { locked: boolean; remainingAttempts: number } {
  const now = Date.now();
  const existing = pinFailureBuckets.get(key);
  if (!existing || now - existing.firstFailedAt > PIN_LOCKOUT_MS) {
    pinFailureBuckets.set(key, { count: 1, lockedUntil: 0, firstFailedAt: now });
    return { locked: false, remainingAttempts: PIN_MAX_FAILED_ATTEMPTS - 1 };
  }
  const nextCount = existing.count + 1;
  const lockedUntil = nextCount >= PIN_MAX_FAILED_ATTEMPTS ? now + PIN_LOCKOUT_MS : 0;
  pinFailureBuckets.set(key, { count: nextCount, lockedUntil, firstFailedAt: existing.firstFailedAt });
  return { locked: lockedUntil > 0, remainingAttempts: Math.max(0, PIN_MAX_FAILED_ATTEMPTS - nextCount) };
}

function clearPinFailures(key: string): void {
  pinFailureBuckets.delete(key);
}

export interface WorkingHoursDay {
  open: string;
  close: string;
  enabled: boolean;
}

export type WorkingHoursMap = Record<'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun', WorkingHoursDay>;

export interface BlockedSlotItem {
  date: string; // YYYY-MM-DD
  timeSlot?: string; // optional HH:MM; empty means full day blocked
  reason?: string;
}

const DEFAULT_WORKING_HOURS: WorkingHoursMap = {
  mon: { open: '10:00', close: '19:00', enabled: true },
  tue: { open: '10:00', close: '19:00', enabled: true },
  wed: { open: '10:00', close: '19:00', enabled: true },
  thu: { open: '10:00', close: '19:00', enabled: true },
  fri: { open: '10:00', close: '19:00', enabled: true },
  sat: { open: '10:00', close: '18:00', enabled: true },
  sun: { open: '11:00', close: '15:00', enabled: false },
};

const ACTIVE_SLOT_STATUSES = new Set(['pending', 'confirmed', 'rescheduled', 'in_progress']);

function normalizePhone(raw: string): string {
  return raw.replace(/[\s\-()]/g, '').trim();
}

function slugifyBusinessName(name: string, id: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36);
  const suffix = id.replace(/[^a-zA-Z0-9]/g, '').slice(0, 6).toLowerCase();
  return `${base || 'shop'}-${suffix}`;
}

function getWeekdayKey(dateStr: string): keyof WorkingHoursMap {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 1, d || 1));
  const keys: Array<keyof WorkingHoursMap> = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  return keys[dt.getUTCDay()] || 'mon';
}

function parseTimeToMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return (Number.isFinite(h) ? h : 10) * 60 + (Number.isFinite(m) ? m : 0);
}

function formatMinutesToTime(totalMinutes: number): string {
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function generateTimeSlotsForDate(
  dateStr: string,
  workingHours: WorkingHoursMap,
  slotDurationMinutes: number,
  blockedSlots: BlockedSlotItem[]
): string[] {
  const dayKey = getWeekdayKey(dateStr);
  const config = workingHours[dayKey] || DEFAULT_WORKING_HOURS[dayKey];
  if (!config || !config.enabled) return [];

  const fullDayBlocked = blockedSlots.some((b) => b.date === dateStr && (!b.timeSlot || b.timeSlot === 'ALL'));
  if (fullDayBlocked) return [];

  const blockedSet = new Set(
    blockedSlots.filter((b) => b.date === dateStr && b.timeSlot).map((b) => String(b.timeSlot))
  );

  const startMin = parseTimeToMinutes(config.open);
  const endMin = parseTimeToMinutes(config.close);
  const step = [15, 30, 45, 60].includes(slotDurationMinutes) ? slotDurationMinutes : 30;
  const slots: string[] = [];

  for (let cur = startMin; cur + step <= endMin; cur += step) {
    const label = formatMinutesToTime(cur);
    if (!blockedSet.has(label)) {
      slots.push(label);
    }
  }
  return slots;
}

function formatAppointmentForClient(a: Record<string, unknown>, attachmentsOverride?: unknown[]) {
  const attachments = attachmentsOverride ?? parseJsonField<unknown[]>(a.attachment_file_ids_json, []);
  const rawEstimateStatus = String(a.estimate_status || 'none');
  const mappedEstimateStatus =
    rawEstimateStatus === 'pending_approval'
      ? 'pending'
      : rawEstimateStatus === 'none'
        ? 'not_sent'
        : rawEstimateStatus;
  const attachmentIds = Array.isArray(attachments)
    ? attachments.map((item) =>
        typeof item === 'string' ? item : String((item as { id?: string })?.id || '')
      ).filter(Boolean)
    : [];

  return {
    ...a,
    reference_code: String(a.appointment_code || ''),
    appointment_time: String(a.time_slot || ''),
    diagnosis: String(a.diagnosis_notes || ''),
    consultation_notes: String(a.owner_notes || ''),
    video_room_id: String(a.meeting_room_id || ''),
    repair_job_id: (a.converted_repair_job_id as string | null) || null,
    estimated_cost: a.estimated_cost !== null && a.estimated_cost !== undefined ? toNum(a.estimated_cost) : null,
    estimate_approval_status: mappedEstimateStatus,
    recording_consent: toFlag(a.recording_consent) === 1,
    attachment_file_ids: attachmentIds,
    attachments,
  };
}

function formatSettingsForClient(settings: {
  business_id?: string;
  public_slug: string;
  portal_enabled: boolean;
  slot_duration_minutes: number;
  max_concurrent_bookings: number;
  working_hours: WorkingHoursMap;
  blocked_slots: BlockedSlotItem[];
  contact_phone: string;
  contact_whatsapp: string;
  contact_address: string;
  welcome_message: string;
}) {
  const dayKeys: Array<keyof WorkingHoursMap> = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
  const workingDays = dayKeys.filter((k) => settings.working_hours?.[k]?.enabled);
  const firstEnabled = workingDays[0] ? settings.working_hours[workingDays[0]] : DEFAULT_WORKING_HOURS.mon;
  const blockedDates = Array.from(
    new Set(
      (settings.blocked_slots || [])
        .filter((b) => !b.timeSlot || b.timeSlot === 'ALL')
        .map((b) => b.date)
    )
  );
  return {
    ...settings,
    portal_slug: settings.public_slug,
    portal_enabled: settings.portal_enabled ? 1 : 0,
    working_days: workingDays,
    open_time: firstEnabled.open || '10:00',
    close_time: firstEnabled.close || '19:00',
    blocked_dates: blockedDates,
    video_consultation_enabled: 1,
    recording_enabled: 0,
    contact_hours_note: settings.welcome_message || '',
  };
}

function formatShopSummary(b: Record<string, unknown>, s: ReturnType<typeof formatSettingsForClient>) {
  return {
    businessId: String(b.id),
    slug: s.public_slug,
    portalSlug: s.public_slug,
    name: String(b.name),
    businessName: String(b.name),
    businessType: String(b.business_type || ''),
    businessMode: String(b.business_mode || 'general'),
    currency: String(b.currency || 'INR'),
    contactPhone: s.contact_phone,
    contactWhatsapp: s.contact_whatsapp,
    contactAddress: s.contact_address,
    contactHoursNote: s.contact_hours_note,
    email: String(b.email || ''),
    welcomeMessage: s.welcome_message,
    slotDurationMinutes: s.slot_duration_minutes,
    workingHours: s.working_hours,
    workingDays: s.working_days,
    openTime: s.open_time,
    closeTime: s.close_time,
    videoConsultationEnabled: true,
  };
}

async function loadVideoChatHistory(businessId: string, appointmentId: string) {
  if (isSupabasePrimaryActive()) {
    const admin = getSupabaseAdminClient();
    if (!admin) return [];
    const { data } = await admin
      .from('video_call_messages')
      .select('id, sender_role, sender_name, message, created_at')
      .eq('business_id', businessId)
      .eq('appointment_id', appointmentId)
      .order('created_at', { ascending: true })
      .limit(100);
    return data || [];
  }
  return db
    .prepare(
      `SELECT id, sender_role, sender_name, message, created_at
       FROM video_call_messages WHERE business_id = ? AND appointment_id = ?
       ORDER BY created_at ASC LIMIT 100`
    )
    .all(businessId, appointmentId);
}

// =========================================================================
// Customer Portal Signed Token Helpers (AES-256-GCM — zero secret exposure)
// =========================================================================

interface PortalTokenPayload {
  accountId: string;
  businessId: string;
  customerId: string | null;
  phone: string;
  name: string;
  exp: number;
}

interface PortalAuthedRequest extends Request {
  portalAuth?: PortalTokenPayload;
}

let ephemeralPortalSecret: Buffer | null = null;
function getPortalCipherKey(): Buffer {
  const seed =
    (process.env.FOLIO_SESSION_SECRET || '').trim() ||
    (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (seed) {
    return crypto.createHmac('sha256', seed).update('folio-customer-portal-v1').digest();
  }
  if (!ephemeralPortalSecret) {
    ephemeralPortalSecret = crypto.randomBytes(32);
  }
  return ephemeralPortalSecret;
}

function encodePortalToken(payload: Omit<PortalTokenPayload, 'exp'>): string {
  const full: PortalTokenPayload = {
    ...payload,
    exp: Date.now() + 7 * 24 * 60 * 60 * 1000,
  };
  const key = getPortalCipherKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(full), 'utf8')), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `fcp.${iv.toString('base64url')}.${tag.toString('base64url')}.${enc.toString('base64url')}`;
}

function decodePortalToken(token: string): PortalTokenPayload | null {
  if (!token || !token.startsWith('fcp.')) return null;
  const parts = token.split('.');
  if (parts.length !== 4) return null;
  try {
    const iv = Buffer.from(parts[1], 'base64url');
    const tag = Buffer.from(parts[2], 'base64url');
    const enc = Buffer.from(parts[3], 'base64url');
    if (iv.length !== 12 || tag.length !== 16) return null;
    const key = getPortalCipherKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const parsed = JSON.parse(
      Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8')
    ) as Partial<PortalTokenPayload>;
    if (!parsed.accountId || !parsed.businessId || !parsed.phone || !parsed.name || typeof parsed.exp !== 'number') {
      return null;
    }
    if (parsed.exp <= Date.now()) return null;
    return {
      accountId: parsed.accountId,
      businessId: parsed.businessId,
      customerId: parsed.customerId ?? null,
      phone: parsed.phone,
      name: parsed.name,
      exp: parsed.exp,
    };
  } catch {
    return null;
  }
}

function isMissingMigrationError(err: { message?: string; code?: string } | null | undefined): boolean {
  if (!err) return false;
  const msg = String(err.message || '').toLowerCase();
  return (
    err.code === 'PGRST205' ||
    err.code === '42P01' ||
    msg.includes('could not find the table') ||
    msg.includes('does not exist')
  );
}

function handleMigrationMissing(res: Response) {
  res.status(503).json({
    error:
      'Database migration 006 (Customer Portal, Appointments & Video Consultations) has not been applied to your Supabase project yet. Run supabase/migrations/006_portal_appointments_video_backup.sql in your Supabase SQL Editor.',
    code: 'MIGRATION_006_REQUIRED',
  });
}

async function requirePortalAuth(req: PortalAuthedRequest, res: Response, next: NextFunction): Promise<void> {
  const authHeader = req.headers.authorization || '';
  const rawToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const payload = decodePortalToken(rawToken);
  if (!payload) {
    res.status(401).json({ error: 'Please sign in to the Customer Service Portal to continue.' });
    return;
  }

  if (isSupabasePrimaryActive()) {
    const admin = getSupabaseAdminClient();
    if (!admin) {
      res.status(503).json({ error: 'Service database is temporarily unavailable.' });
      return;
    }
    const { data, error } = await admin
      .from('customer_portal_accounts')
      .select('id, business_id, customer_id, name, phone')
      .eq('id', payload.accountId)
      .eq('business_id', payload.businessId)
      .maybeSingle();
    if (isMissingMigrationError(error)) {
      handleMigrationMissing(res);
      return;
    }
    if (error || !data) {
      res.status(401).json({ error: 'Customer portal session is no longer valid. Please sign in again.' });
      return;
    }
    req.portalAuth = {
      ...payload,
      customerId: data.customer_id ? String(data.customer_id) : null,
      name: String(data.name),
      phone: String(data.phone),
    };
    next();
    return;
  }

  const acct = db
    .prepare('SELECT id, business_id, customer_id, name, phone FROM customer_portal_accounts WHERE id = ? AND business_id = ?')
    .get(payload.accountId, payload.businessId) as
    | { id: string; business_id: string; customer_id: string | null; name: string; phone: string }
    | undefined;
  if (!acct) {
    res.status(401).json({ error: 'Customer portal session is no longer valid. Please sign in again.' });
    return;
  }
  req.portalAuth = {
    ...payload,
    customerId: acct.customer_id,
    name: acct.name,
    phone: acct.phone,
  };
  next();
}

// =========================================================================
// Shared Settings, Notification & Attachment Helpers
// =========================================================================

async function ensureShopBookingSettings(businessId: string, bizRow?: {
  name: string;
  phone?: string;
  address?: string;
}) {
  const now = new Date().toISOString();

  if (isSupabasePrimaryActive()) {
    const admin = getSupabaseAdminClient();
    if (!admin) throw new Error('Supabase admin client unavailable.');

    const { data: existing, error } = await admin
      .from('shop_booking_settings')
      .select('*')
      .eq('business_id', businessId)
      .maybeSingle();

    if (error) {
      if (isMissingMigrationError(error)) throw Object.assign(new Error('MIGRATION_006_REQUIRED'), { code: 'MIGRATION_006_REQUIRED' });
      throw new Error(error.message);
    }

    if (existing) {
      return {
        business_id: String(existing.business_id),
        public_slug: String(existing.public_slug),
        portal_enabled: toFlag(existing.portal_enabled) === 1,
        slot_duration_minutes: toNum(existing.slot_duration_minutes, 30),
        max_concurrent_bookings: toNum(existing.max_concurrent_bookings, 1),
        working_hours: parseJsonField<WorkingHoursMap>(existing.working_hours_json, DEFAULT_WORKING_HOURS),
        blocked_slots: parseJsonField<BlockedSlotItem[]>(existing.blocked_slots_json, []),
        contact_phone: String(existing.contact_phone || bizRow?.phone || ''),
        contact_whatsapp: String(existing.contact_whatsapp || bizRow?.phone || ''),
        contact_address: String(existing.contact_address || bizRow?.address || ''),
        welcome_message: String(
          existing.welcome_message || 'Book a repair, schedule a live video checkup, or track your device status.'
        ),
      };
    }

    let bName = bizRow?.name || 'Folio Shop';
    let bPhone = bizRow?.phone || '';
    let bAddr = bizRow?.address || '';
    if (!bizRow) {
      const { data: b } = await admin.from('businesses').select('name, phone, address').eq('id', businessId).maybeSingle();
      if (b) {
        bName = String(b.name || bName);
        bPhone = String(b.phone || '');
        bAddr = String(b.address || '');
      }
    }

    const slug = slugifyBusinessName(bName, businessId);
    const { data: inserted, error: insErr } = await admin
      .from('shop_booking_settings')
      .insert({
        business_id: businessId,
        public_slug: slug,
        portal_enabled: true,
        slot_duration_minutes: 30,
        max_concurrent_bookings: 1,
        working_hours_json: DEFAULT_WORKING_HOURS,
        blocked_slots_json: [],
        contact_phone: bPhone,
        contact_whatsapp: bPhone,
        contact_address: bAddr,
        welcome_message: 'Book a repair, schedule a live video checkup, or track your device status.',
        updated_at: now,
      })
      .select('*')
      .single();

    if (insErr) throw new Error(insErr.message);

    return {
      business_id: String(inserted.business_id),
      public_slug: String(inserted.public_slug),
      portal_enabled: true,
      slot_duration_minutes: 30,
      max_concurrent_bookings: 1,
      working_hours: DEFAULT_WORKING_HOURS,
      blocked_slots: [] as BlockedSlotItem[],
      contact_phone: bPhone,
      contact_whatsapp: bPhone,
      contact_address: bAddr,
      welcome_message: String(inserted.welcome_message),
    };
  }

  const existing = db
    .prepare('SELECT * FROM shop_booking_settings WHERE business_id = ?')
    .get(businessId) as Record<string, unknown> | undefined;

  if (existing) {
    return {
      business_id: String(existing.business_id),
      public_slug: String(existing.public_slug),
      portal_enabled: Number(existing.portal_enabled) === 1,
      slot_duration_minutes: Number(existing.slot_duration_minutes || 30),
      max_concurrent_bookings: Number(existing.max_concurrent_bookings || 1),
      working_hours: parseJsonField<WorkingHoursMap>(existing.working_hours_json, DEFAULT_WORKING_HOURS),
      blocked_slots: parseJsonField<BlockedSlotItem[]>(existing.blocked_slots_json, []),
      contact_phone: String(existing.contact_phone || ''),
      contact_whatsapp: String(existing.contact_whatsapp || ''),
      contact_address: String(existing.contact_address || ''),
      welcome_message: String(existing.welcome_message || ''),
    };
  }

  const biz =
    bizRow ||
    (db.prepare('SELECT name, phone, address FROM businesses WHERE id = ?').get(businessId) as
      | { name: string; phone: string; address: string }
      | undefined);
  const slug = slugifyBusinessName(biz?.name || 'shop', businessId);

  db.prepare(
    `INSERT OR IGNORE INTO shop_booking_settings
      (business_id, public_slug, portal_enabled, slot_duration_minutes, max_concurrent_bookings, working_hours_json, blocked_slots_json, contact_phone, contact_whatsapp, contact_address, welcome_message, updated_at)
     VALUES (?, ?, 1, 30, 1, ?, '[]', ?, ?, ?, ?, ?)`
  ).run(
    businessId,
    slug,
    JSON.stringify(DEFAULT_WORKING_HOURS),
    biz?.phone || '',
    biz?.phone || '',
    biz?.address || '',
    'Book a repair, schedule a live video checkup, or track your device status.',
    now
  );

  return {
    business_id: businessId,
    public_slug: slug,
    portal_enabled: true,
    slot_duration_minutes: 30,
    max_concurrent_bookings: 1,
    working_hours: DEFAULT_WORKING_HOURS,
    blocked_slots: [] as BlockedSlotItem[],
    contact_phone: biz?.phone || '',
    contact_whatsapp: biz?.phone || '',
    contact_address: biz?.address || '',
    welcome_message: 'Book a repair, schedule a live video checkup, or track your device status.',
  };
}

async function emitBusinessNotification(params: {
  businessId: string;
  type: 'appointment' | 'video_call' | 'repair_update' | 'payment_received' | 'system';
  severity: 'info' | 'warning' | 'critical';
  title: string;
  message: string;
  entityType: string;
  entityId: string;
  dedupeKey: string;
}) {
  const now = new Date().toISOString();
  if (isSupabasePrimaryActive()) {
    const admin = getSupabaseAdminClient();
    if (!admin) return;
    await admin
      .from('notifications')
      .upsert(
        {
          id: generateId(),
          business_id: params.businessId,
          type: params.type,
          severity: params.severity,
          title: params.title,
          message: params.message,
          entity_type: params.entityType,
          entity_id: params.entityId,
          dedupe_key: params.dedupeKey,
          is_read: false,
          created_at: now,
        },
        { onConflict: 'business_id,dedupe_key', ignoreDuplicates: true }
      );
    return;
  }

  db.prepare(
    `INSERT OR IGNORE INTO notifications
      (id, business_id, type, severity, title, message, entity_type, entity_id, dedupe_key, is_read, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
  ).run(
    generateId(),
    params.businessId,
    params.type,
    params.severity,
    params.title,
    params.message,
    params.entityType,
    params.entityId,
    params.dedupeKey,
    now
  );
}

const ALLOWED_PORTAL_MEDIA = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'video/mp4',
  'video/webm',
]);

function matchesMediaMagicBytes(mime: string, buf: Buffer): boolean {
  if (buf.length < 4) return false;
  if (mime === 'image/jpeg') return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  if (mime === 'image/png') return buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  if (mime === 'image/webp') {
    return buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP';
  }
  if (mime === 'video/mp4') {
    return buf.length >= 8 && buf.subarray(4, 8).toString('ascii') === 'ftyp';
  }
  if (mime === 'video/webm') {
    return buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3;
  }
  return false;
}

function getLocalStorageDir(): string {
  const dir = path.resolve(process.cwd(), process.env.FOLIO_PRIVATE_STORAGE || './data/private_uploads');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function storePortalAttachment(params: {
  businessId: string;
  appointmentId: string;
  fileName: string;
  mimeType: string;
  base64Data: string;
}): Promise<{ id: string; originalName: string; mimeType: string; sizeBytes: number } | { error: string }> {
  if (!ALLOWED_PORTAL_MEDIA.has(params.mimeType)) {
    return { error: 'Unsupported media type. Upload JPG, PNG, WebP, MP4, or WebM files only.' };
  }
  const cleanB64 = params.base64Data.includes(',') ? params.base64Data.split(',').pop() || '' : params.base64Data;
  const buf = Buffer.from(cleanB64, 'base64');
  if (buf.length === 0 || buf.length > 5 * 1024 * 1024) {
    return { error: 'Attachment must be between 1 byte and 5 MB.' };
  }
  if (!matchesMediaMagicBytes(params.mimeType, buf)) {
    return { error: 'Uploaded file contents do not match its declared image/video format.' };
  }

  const fileId = generateId();
  const safeExt = params.mimeType.split('/')[1].replace(/[^a-z0-9]/g, '') || 'bin';
  const storedName = `${params.businessId}/portal-${fileId}.${safeExt}`;
  const hash = crypto.createHash('sha256').update(buf).digest('hex');
  const now = new Date().toISOString();

  if (isSupabaseConfigured()) {
    await uploadPrivateObjectToSupabase({
      objectPath: storedName,
      buffer: buf,
      contentType: params.mimeType,
    });
  } else {
    const dir = getLocalStorageDir();
    const localFile = path.resolve(dir, storedName.replace(/\//g, '_'));
    if (!localFile.startsWith(dir + path.sep)) {
      return { error: 'Invalid file storage path.' };
    }
    fs.writeFileSync(localFile, buf);
  }

  const cleanName = path.basename(params.fileName || `attachment.${safeExt}`).slice(0, 120);

  if (isSupabasePrimaryActive()) {
    const admin = getSupabaseAdminClient();
    if (admin) {
      // Find owner user_id for FK compatibility on uploaded_files.uploaded_by
      const { data: owner } = await admin
        .from('business_members')
        .select('user_id')
        .eq('business_id', params.businessId)
        .eq('role', 'owner')
        .limit(1)
        .maybeSingle();
      if (owner?.user_id) {
        await admin.from('uploaded_files').insert({
          id: fileId,
          business_id: params.businessId,
          uploaded_by: owner.user_id,
          original_name: cleanName,
          stored_name: storedName,
          mime_type: params.mimeType,
          size_bytes: buf.length,
          sha256_hash: hash,
          entity_type: 'appointment',
          entity_id: params.appointmentId,
          created_at: now,
        });
      }
    }
  } else {
    const owner = db
      .prepare("SELECT user_id FROM business_members WHERE business_id = ? AND role = 'owner' LIMIT 1")
      .get(params.businessId) as { user_id: string } | undefined;
    if (owner?.user_id) {
      db.prepare(
        `INSERT INTO uploaded_files
          (id, business_id, uploaded_by, original_name, stored_name, mime_type, size_bytes, sha256_hash, entity_type, entity_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'appointment', ?, ?)`
      ).run(fileId, params.businessId, owner.user_id, cleanName, storedName, params.mimeType, buf.length, hash, params.appointmentId, now);
    }
  }

  return { id: fileId, originalName: cleanName, mimeType: params.mimeType, sizeBytes: buf.length };
}

async function resolveShopBySlug(slug: string) {
  const cleanSlug = slug.trim().toLowerCase();
  if (isSupabasePrimaryActive()) {
    const admin = getSupabaseAdminClient();
    if (!admin) throw new Error('Supabase admin client unavailable.');
    const { data: settings, error } = await admin
      .from('shop_booking_settings')
      .select('*')
      .eq('public_slug', cleanSlug)
      .eq('portal_enabled', true)
      .maybeSingle();
    if (isMissingMigrationError(error)) {
      throw Object.assign(new Error('MIGRATION_006_REQUIRED'), { code: 'MIGRATION_006_REQUIRED' });
    }
    if (error || !settings) return null;

    const { data: biz } = await admin
      .from('businesses')
      .select('id, name, business_type, business_mode, currency, country, address, phone, email, is_demo')
      .eq('id', settings.business_id)
      .maybeSingle();
    if (!biz) return null;
    return {
      business: biz,
      settings: {
        public_slug: String(settings.public_slug),
        portal_enabled: true,
        slot_duration_minutes: toNum(settings.slot_duration_minutes, 30),
        max_concurrent_bookings: toNum(settings.max_concurrent_bookings, 1),
        working_hours: parseJsonField<WorkingHoursMap>(settings.working_hours_json, DEFAULT_WORKING_HOURS),
        blocked_slots: parseJsonField<BlockedSlotItem[]>(settings.blocked_slots_json, []),
        contact_phone: String(settings.contact_phone || biz.phone || ''),
        contact_whatsapp: String(settings.contact_whatsapp || biz.phone || ''),
        contact_address: String(settings.contact_address || biz.address || ''),
        welcome_message: String(settings.welcome_message || ''),
      },
    };
  }

  const row = db
    .prepare(
      `SELECT s.*, b.id AS b_id, b.name AS b_name, b.business_type, b.business_mode, b.currency, b.country, b.address AS b_address, b.phone AS b_phone, b.email AS b_email, b.is_demo
       FROM shop_booking_settings s
       INNER JOIN businesses b ON b.id = s.business_id
       WHERE LOWER(s.public_slug) = ? AND s.portal_enabled = 1`
    )
    .get(cleanSlug) as Record<string, unknown> | undefined;

  if (!row) return null;
  return {
    business: {
      id: String(row.b_id),
      name: String(row.b_name),
      business_type: String(row.business_type),
      business_mode: String(row.business_mode || 'general'),
      currency: String(row.currency),
      country: String(row.country),
      address: String(row.b_address || ''),
      phone: String(row.b_phone || ''),
      email: String(row.b_email || ''),
      is_demo: Number(row.is_demo) === 1,
    },
    settings: {
      public_slug: String(row.public_slug),
      portal_enabled: true,
      slot_duration_minutes: Number(row.slot_duration_minutes || 30),
      max_concurrent_bookings: Number(row.max_concurrent_bookings || 1),
      working_hours: parseJsonField<WorkingHoursMap>(row.working_hours_json, DEFAULT_WORKING_HOURS),
      blocked_slots: parseJsonField<BlockedSlotItem[]>(row.blocked_slots_json, []),
      contact_phone: String(row.contact_phone || row.b_phone || ''),
      contact_whatsapp: String(row.contact_whatsapp || row.b_phone || ''),
      contact_address: String(row.contact_address || row.b_address || ''),
      welcome_message: String(row.welcome_message || ''),
    },
  };
}

async function countActiveBookingsForSlot(
  businessId: string,
  appointmentDate: string,
  timeSlot: string,
  excludeAppointmentId?: string
): Promise<number> {
  if (isSupabasePrimaryActive()) {
    const admin = getSupabaseAdminClient();
    if (!admin) return 0;
    let query = admin
      .from('service_appointments')
      .select('id, status')
      .eq('business_id', businessId)
      .eq('appointment_date', appointmentDate)
      .eq('time_slot', timeSlot);
    if (excludeAppointmentId) {
      query = query.neq('id', excludeAppointmentId);
    }
    const { data } = await query;
    return (data || []).filter((r) => ACTIVE_SLOT_STATUSES.has(String(r.status))).length;
  }

  const rows = db
    .prepare(
      `SELECT id, status FROM service_appointments
       WHERE business_id = ? AND appointment_date = ? AND time_slot = ?`
    )
    .all(businessId, appointmentDate, timeSlot) as Array<{ id: string; status: string }>;
  return rows.filter((r) => r.id !== excludeAppointmentId && ACTIVE_SLOT_STATUSES.has(r.status)).length;
}

// =========================================================================
// PART A: CUSTOMER-FACING SERVICE PORTAL (/api/portal/*)
// =========================================================================

// List portal-enabled shops (public contact directory only — never exposes business financials)
router.get('/portal/shops', async (_req, res) => {
  try {
    if (isSupabasePrimaryActive()) {
      const admin = getSupabaseAdminClient();
      if (!admin) {
        res.status(503).json({ error: 'Database unavailable.' });
        return;
      }
      const { data: businesses, error: bErr } = await admin
        .from('businesses')
        .select('id, name, business_type, business_mode, currency, phone, address, email, is_demo')
        .eq('is_demo', false)
        .order('created_at', { ascending: false })
        .limit(50);

      if (bErr) {
        res.status(500).json({ error: 'Unable to load available service shops.' });
        return;
      }

      const { data: settingsRows, error: sErr } = await admin
        .from('shop_booking_settings')
        .select('*');

      if (isMissingMigrationError(sErr)) {
        handleMigrationMissing(res);
        return;
      }

      const settingsMap = new Map((settingsRows || []).map((s) => [String(s.business_id), s]));
      const shops = [];
      for (const b of businesses || []) {
        let s = settingsMap.get(String(b.id));
        if (!s) {
          const ensured = await ensureShopBookingSettings(String(b.id), {
            name: String(b.name),
            phone: String(b.phone || ''),
            address: String(b.address || ''),
          });
          shops.push(formatShopSummary(b, formatSettingsForClient(ensured)));
        } else if (toFlag(s.portal_enabled) === 1) {
          const parsedSettings = formatSettingsForClient({
            business_id: String(b.id),
            public_slug: String(s.public_slug),
            portal_enabled: true,
            slot_duration_minutes: Number(s.slot_duration_minutes || 30),
            max_concurrent_bookings: Number(s.max_concurrent_bookings || 1),
            working_hours: parseJsonField<WorkingHoursMap>(s.working_hours_json, DEFAULT_WORKING_HOURS),
            blocked_slots: parseJsonField<BlockedSlotItem[]>(s.blocked_slots_json, []),
            contact_phone: String(s.contact_phone || b.phone || ''),
            contact_whatsapp: String(s.contact_whatsapp || b.phone || ''),
            contact_address: String(s.contact_address || b.address || ''),
            welcome_message: String(s.welcome_message || ''),
          });
          shops.push(formatShopSummary(b, parsedSettings));
        }
      }
      res.json({ shops });
      return;
    }

    const businesses = db
      .prepare('SELECT id, name, business_type, business_mode, currency, phone, address, email FROM businesses WHERE is_demo = 0 ORDER BY created_at DESC LIMIT 50')
      .all() as Array<Record<string, unknown>>;

    const shops = [];
    for (const b of businesses) {
      const ensured = await ensureShopBookingSettings(String(b.id), {
        name: String(b.name),
        phone: String(b.phone || ''),
        address: String(b.address || ''),
      });
      if (ensured.portal_enabled) {
        shops.push(formatShopSummary(b, formatSettingsForClient(ensured)));
      }
    }
    res.json({ shops });
  } catch (err: unknown) {
    if ((err as { code?: string })?.code === 'MIGRATION_006_REQUIRED') {
      handleMigrationMissing(res);
      return;
    }
    res.status(500).json({ error: 'Unable to load service shops right now.' });
  }
});

// Get single shop public profile
router.get('/portal/shop/:slug', async (req, res) => {
  try {
    const resolved = await resolveShopBySlug(String(req.params.slug || ''));
    if (!resolved) {
      res.status(404).json({ error: 'Shop service portal not found or currently unavailable.' });
      return;
    }
    const formattedSettings = formatSettingsForClient(resolved.settings);
    res.json({
      shop: formatShopSummary(resolved.business as Record<string, unknown>, formattedSettings),
      problemCategories: PROBLEM_CATEGORIES,
    });
  } catch (err: unknown) {
    if ((err as { code?: string })?.code === 'MIGRATION_006_REQUIRED') {
      handleMigrationMissing(res);
      return;
    }
    res.status(500).json({ error: 'Unable to load shop profile.' });
  }
});

// Live available slots for a given date (prevents double booking & respects blocked slots)
router.get('/portal/shop/:slug/slots', async (req, res) => {
  const dateStr = String(req.query.date || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    res.status(400).json({ error: 'Select a valid date (YYYY-MM-DD).' });
    return;
  }

  try {
    const resolved = await resolveShopBySlug(String(req.params.slug || ''));
    if (!resolved) {
      res.status(404).json({ error: 'Shop not found.' });
      return;
    }

    const candidateSlots = generateTimeSlotsForDate(
      dateStr,
      resolved.settings.working_hours,
      resolved.settings.slot_duration_minutes,
      resolved.settings.blocked_slots
    );

    const slotCounts = new Map<string, number>();
    if (isSupabasePrimaryActive()) {
      const admin = getSupabaseAdminClient();
      if (admin) {
        const { data } = await admin
          .from('service_appointments')
          .select('time_slot, status')
          .eq('business_id', resolved.business.id)
          .eq('appointment_date', dateStr);
        for (const r of data || []) {
          if (ACTIVE_SLOT_STATUSES.has(String(r.status))) {
            const slot = String(r.time_slot);
            slotCounts.set(slot, (slotCounts.get(slot) || 0) + 1);
          }
        }
      }
    } else {
      const rows = db
        .prepare('SELECT time_slot, status FROM service_appointments WHERE business_id = ? AND appointment_date = ?')
        .all(resolved.business.id, dateStr) as Array<{ time_slot: string; status: string }>;
      for (const r of rows) {
        if (ACTIVE_SLOT_STATUSES.has(r.status)) {
          slotCounts.set(r.time_slot, (slotCounts.get(r.time_slot) || 0) + 1);
        }
      }
    }

    const slots = candidateSlots.map((slot) => {
      const booked = slotCounts.get(slot) || 0;
      const available = booked < resolved.settings.max_concurrent_bookings;
      return {
        time: slot,
        timeSlot: slot,
        available,
        remainingCapacity: Math.max(0, resolved.settings.max_concurrent_bookings - booked),
      };
    });

    res.json({
      date: dateStr,
      slotDurationMinutes: resolved.settings.slot_duration_minutes,
      slots,
    });
  } catch (err: unknown) {
    if ((err as { code?: string })?.code === 'MIGRATION_006_REQUIRED') {
      handleMigrationMissing(res);
      return;
    }
    res.status(500).json({ error: 'Unable to load available time slots.' });
  }
});

// Simple Customer Portal Registration (Name + Mobile Number + 4-6 digit PIN)
const portalRegisterSchema = z
  .object({
    shopSlug: z.string().trim().min(2).optional(),
    slug: z.string().trim().min(2).optional(),
    name: z.string().trim().min(2, 'Enter your full name.').max(120),
    phone: z.string().trim().min(7, 'Enter a valid mobile number.').max(25),
    pin: z.string().trim().regex(/^\d{4,6}$/, 'Choose a 4 to 6 digit security PIN.'),
    email: z.string().trim().max(160).optional(),
  })
  .refine((v) => Boolean(v.shopSlug || v.slug), { message: 'Shop slug is required.' });

router.post('/portal/auth/register', authSensitiveLimiter, async (req, res) => {
  const parsed = portalRegisterSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid registration details.' });
    return;
  }

  try {
    const resolved = await resolveShopBySlug(String(parsed.data.shopSlug || parsed.data.slug || ''));
    if (!resolved) {
      res.status(404).json({ error: 'Selected shop portal was not found.' });
      return;
    }

    const cleanPhone = normalizePhone(parsed.data.phone);
    const { hash, salt } = hashPassword(parsed.data.pin);
    const now = new Date().toISOString();
    const accountId = generateId();
    const businessId = String(resolved.business.id);

    if (isSupabasePrimaryActive()) {
      const admin = getSupabaseAdminClient();
      if (!admin) {
        res.status(503).json({ error: 'Database unavailable.' });
        return;
      }

      const { data: existing } = await admin
        .from('customer_portal_accounts')
        .select('id')
        .eq('business_id', businessId)
        .eq('phone', cleanPhone)
        .maybeSingle();

      if (existing) {
        res.status(409).json({
          error: 'This mobile number is already registered with this shop. Please sign in with your PIN.',
        });
        return;
      }

      // Link or create customer record in business's customers directory
      let customerId: string | null = null;
      const { data: existingCust } = await admin
        .from('customers')
        .select('id')
        .eq('business_id', businessId)
        .eq('phone', cleanPhone)
        .maybeSingle();

      if (existingCust) {
        customerId = String(existingCust.id);
      } else {
        const newCustId = generateId();
        const { error: custErr } = await admin.from('customers').insert({
          id: newCustId,
          business_id: businessId,
          name: parsed.data.name,
          phone: cleanPhone,
          phone_verified: false,
          sms_consent: false,
          created_at: now,
          updated_at: now,
        });
        if (!custErr) customerId = newCustId;
      }

      const { error: insErr } = await admin.from('customer_portal_accounts').insert({
        id: accountId,
        business_id: businessId,
        customer_id: customerId,
        name: parsed.data.name,
        phone: cleanPhone,
        pin_hash: hash,
        pin_salt: salt,
        created_at: now,
        updated_at: now,
      });

      if (insErr) {
        res.status(500).json({ error: 'Unable to create customer account.' });
        return;
      }

      const token = encodePortalToken({
        accountId,
        businessId,
        customerId,
        phone: cleanPhone,
        name: parsed.data.name,
      });

      res.status(201).json({
        token,
        account: { id: accountId, businessId, customerId, name: parsed.data.name, phone: cleanPhone },
        customer: { id: accountId, customerId, name: parsed.data.name, phone: cleanPhone },
        shop: { slug: resolved.settings.public_slug, name: resolved.business.name, currency: resolved.business.currency },
      });
      return;
    }

    const existing = db
      .prepare('SELECT id FROM customer_portal_accounts WHERE business_id = ? AND phone = ?')
      .get(businessId, cleanPhone);
    if (existing) {
      res.status(409).json({
        error: 'This mobile number is already registered with this shop. Please sign in with your PIN.',
      });
      return;
    }

    let customerId: string | null = null;
    const existingCust = db
      .prepare('SELECT id FROM customers WHERE business_id = ? AND phone = ?')
      .get(businessId, cleanPhone) as { id: string } | undefined;

    runTransaction(() => {
      if (existingCust) {
        customerId = existingCust.id;
      } else {
        customerId = generateId();
        db.prepare(
          `INSERT INTO customers (id, business_id, name, phone, phone_verified, sms_consent, created_at, updated_at)
           VALUES (?, ?, ?, ?, 0, 0, ?, ?)`
        ).run(customerId, businessId, parsed.data.name, cleanPhone, now, now);
      }

      db.prepare(
        `INSERT INTO customer_portal_accounts (id, business_id, customer_id, name, phone, pin_hash, pin_salt, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(accountId, businessId, customerId, parsed.data.name, cleanPhone, hash, salt, now, now);
    });

    const token = encodePortalToken({
      accountId,
      businessId,
      customerId,
      phone: cleanPhone,
      name: parsed.data.name,
    });

    res.status(201).json({
      token,
      account: { id: accountId, businessId, customerId, name: parsed.data.name, phone: cleanPhone },
      customer: { id: accountId, customerId, name: parsed.data.name, phone: cleanPhone },
      shop: { slug: resolved.settings.public_slug, name: resolved.business.name, currency: resolved.business.currency },
    });
  } catch (err: unknown) {
    if ((err as { code?: string })?.code === 'MIGRATION_006_REQUIRED') {
      handleMigrationMissing(res);
      return;
    }
    res.status(500).json({ error: 'Unable to complete registration right now.' });
  }
});

// Simple Customer Portal Sign-In (Mobile Number + PIN)
const portalLoginSchema = z
  .object({
    shopSlug: z.string().trim().min(2).optional(),
    slug: z.string().trim().min(2).optional(),
    phone: z.string().trim().min(7).max(25),
    pin: z.string().trim().regex(/^\d{4,6}$/, 'Enter your 4 to 6 digit PIN.'),
  })
  .refine((v) => Boolean(v.shopSlug || v.slug), { message: 'Shop slug is required.' });

router.post('/portal/auth/login', authSensitiveLimiter, async (req, res) => {
  const parsed = portalLoginSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid sign-in details.' });
    return;
  }

  try {
    const resolved = await resolveShopBySlug(String(parsed.data.shopSlug || parsed.data.slug || ''));
    if (!resolved) {
      res.status(404).json({ error: 'Selected shop portal was not found.' });
      return;
    }
    const cleanPhone = normalizePhone(parsed.data.phone);
    const businessId = String(resolved.business.id);
    const pinLockKey = `${businessId}:${cleanPhone}`;
    const lockState = checkPinLockout(pinLockKey);
    if (lockState.locked) {
      res.status(429).json({
        error: `Too many incorrect PIN attempts. Please wait ${lockState.retryAfterMinutes} minute(s) before trying again.`,
      });
      return;
    }

    if (isSupabasePrimaryActive()) {
      const admin = getSupabaseAdminClient();
      if (!admin) {
        res.status(503).json({ error: 'Database unavailable.' });
        return;
      }
      const { data: acct, error } = await admin
        .from('customer_portal_accounts')
        .select('id, customer_id, name, phone, pin_hash, pin_salt')
        .eq('business_id', businessId)
        .eq('phone', cleanPhone)
        .maybeSingle();

      if (isMissingMigrationError(error)) {
        handleMigrationMissing(res);
        return;
      }
      if (!acct || !verifyPassword(parsed.data.pin, String(acct.pin_hash), String(acct.pin_salt))) {
        const fail = recordPinFailure(pinLockKey);
        res.status(fail.locked ? 429 : 401).json({
          error: fail.locked
            ? 'Too many incorrect PIN attempts. Sign-in is temporarily locked for 15 minutes.'
            : 'Invalid mobile number or PIN.',
        });
        return;
      }

      clearPinFailures(pinLockKey);
      const token = encodePortalToken({
        accountId: String(acct.id),
        businessId,
        customerId: acct.customer_id ? String(acct.customer_id) : null,
        phone: String(acct.phone),
        name: String(acct.name),
      });

      res.json({
        token,
        account: { id: String(acct.id), businessId, customerId: acct.customer_id, name: String(acct.name), phone: String(acct.phone) },
        customer: { id: String(acct.id), customerId: acct.customer_id, name: String(acct.name), phone: String(acct.phone) },
        shop: { slug: resolved.settings.public_slug, name: resolved.business.name, currency: resolved.business.currency },
      });
      return;
    }

    const acct = db
      .prepare('SELECT id, customer_id, name, phone, pin_hash, pin_salt FROM customer_portal_accounts WHERE business_id = ? AND phone = ?')
      .get(businessId, cleanPhone) as
      | { id: string; customer_id: string | null; name: string; phone: string; pin_hash: string; pin_salt: string }
      | undefined;

    if (!acct || !verifyPassword(parsed.data.pin, acct.pin_hash, acct.pin_salt)) {
      const fail = recordPinFailure(pinLockKey);
      res.status(fail.locked ? 429 : 401).json({
        error: fail.locked
          ? 'Too many incorrect PIN attempts. Sign-in is temporarily locked for 15 minutes.'
          : 'Invalid mobile number or PIN.',
      });
      return;
    }

    clearPinFailures(pinLockKey);
    const token = encodePortalToken({
      accountId: acct.id,
      businessId,
      customerId: acct.customer_id,
      phone: acct.phone,
      name: acct.name,
    });

    res.json({
      token,
      account: { id: acct.id, businessId, customerId: acct.customer_id, name: acct.name, phone: acct.phone },
      customer: { id: acct.id, customerId: acct.customer_id, name: acct.name, phone: acct.phone },
      shop: { slug: resolved.settings.public_slug, name: resolved.business.name, currency: resolved.business.currency },
    });
  } catch (err: unknown) {
    if ((err as { code?: string })?.code === 'MIGRATION_006_REQUIRED') {
      handleMigrationMissing(res);
      return;
    }
    res.status(500).json({ error: 'Unable to sign in right now.' });
  }
});

// Authenticated Customer Portal Profile + Own Appointments + Own Repair History
router.get('/portal/me', requirePortalAuth, async (req: PortalAuthedRequest, res) => {
  const auth = req.portalAuth!;
  try {
    if (isSupabasePrimaryActive()) {
      const admin = getSupabaseAdminClient();
      if (!admin) {
        res.status(503).json({ error: 'Database unavailable.' });
        return;
      }

      const [{ data: appts }, { data: repairs }, { data: logs }] = await Promise.all([
        admin
          .from('service_appointments')
          .select('*')
          .eq('business_id', auth.businessId)
          .or(`portal_account_id.eq.${auth.accountId},customer_phone.eq.${auth.phone}`)
          .order('created_at', { ascending: false }),
        admin
          .from('repair_jobs')
          .select('*')
          .eq('business_id', auth.businessId)
          .eq('customer_phone', auth.phone)
          .order('created_at', { ascending: false }),
        admin
          .from('repair_status_logs')
          .select('*')
          .eq('business_id', auth.businessId)
          .order('created_at', { ascending: true }),
      ]);

      const logMap = new Map<string, Array<Record<string, unknown>>>();
      for (const l of logs || []) {
        const list = logMap.get(String(l.repair_job_id)) || [];
        list.push(l);
        logMap.set(String(l.repair_job_id), list);
      }

      res.json({
        account: {
          id: auth.accountId,
          businessId: auth.businessId,
          customerId: auth.customerId,
          name: auth.name,
          phone: auth.phone,
        },
        customer: {
          id: auth.accountId,
          customerId: auth.customerId,
          name: auth.name,
          phone: auth.phone,
        },
        appointments: (appts || []).map((a) => formatAppointmentForClient(a as Record<string, unknown>)),
        repairs: (repairs || []).map((r) => ({
          ...r,
          parts_cost: toNum(r.parts_cost),
          labor_charge: toNum(r.labor_charge),
          total_charge: toNum(r.total_charge),
          amount_paid: toNum(r.amount_paid),
          estimated_cost: toNum(r.estimated_cost),
          estimate_approval_status:
            r.estimate_status === 'pending_approval'
              ? 'pending'
              : r.estimate_status === 'none'
                ? 'not_sent'
                : String(r.estimate_status || 'not_sent'),
          parts_used: parseJsonField(r.parts_used_json, []),
          history: logMap.get(String(r.id)) || [],
        })),
      });
      return;
    }

    const appts = db
      .prepare(
        `SELECT * FROM service_appointments
         WHERE business_id = ? AND (portal_account_id = ? OR customer_phone = ?)
         ORDER BY created_at DESC`
      )
      .all(auth.businessId, auth.accountId, auth.phone) as Array<Record<string, unknown>>;

    const repairs = db
      .prepare(
        `SELECT * FROM repair_jobs
         WHERE business_id = ? AND customer_phone = ?
         ORDER BY created_at DESC`
      )
      .all(auth.businessId, auth.phone) as Array<Record<string, unknown>>;

    const logs = db
      .prepare('SELECT * FROM repair_status_logs WHERE business_id = ? ORDER BY created_at ASC')
      .all(auth.businessId) as Array<Record<string, unknown>>;

    const logMap = new Map<string, Array<Record<string, unknown>>>();
    for (const l of logs) {
      const list = logMap.get(String(l.repair_job_id)) || [];
      list.push(l);
      logMap.set(String(l.repair_job_id), list);
    }

    res.json({
      account: {
        id: auth.accountId,
        businessId: auth.businessId,
        customerId: auth.customerId,
        name: auth.name,
        phone: auth.phone,
      },
      customer: {
        id: auth.accountId,
        customerId: auth.customerId,
        name: auth.name,
        phone: auth.phone,
      },
      appointments: appts.map((a) => formatAppointmentForClient(a)),
      repairs: repairs.map((r) => ({
        ...r,
        parts_cost: Number(r.parts_cost || 0),
        labor_charge: Number(r.labor_charge || 0),
        total_charge: Number(r.total_charge || 0),
        amount_paid: Number(r.amount_paid || 0),
        estimated_cost: Number(r.estimated_cost || 0),
        estimate_approval_status:
          r.estimate_status === 'pending_approval'
            ? 'pending'
            : r.estimate_status === 'none'
              ? 'not_sent'
              : String(r.estimate_status || 'not_sent'),
        parts_used: parseJsonField(r.parts_used_json, []),
        history: logMap.get(String(r.id)) || [],
      })),
    });
  } catch {
    res.status(500).json({ error: 'Unable to load your bookings and repair history.' });
  }
});

// Customer Book Repair Appointment OR Video Consultation
const bookAppointmentSchema = z
  .object({
    appointmentType: z.enum(['repair', 'video_consultation']),
    deviceBrand: z.string().trim().min(1, 'Enter your mobile brand.').max(80),
    deviceModel: z.string().trim().min(1, 'Enter your mobile model.').max(120),
    deviceImei: z.string().trim().max(32).optional().default(''),
    problemCategory: z.string().trim().min(1).max(80).optional().default('Other'),
    problemDescription: z.string().trim().min(4, 'Describe the issue briefly.').max(1500),
    appointmentDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Choose a valid appointment date.'),
    timeSlot: z.string().regex(/^\d{2}:\d{2}$/).optional(),
    appointmentTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
    customerNotes: z.string().trim().max(500).optional().default(''),
    attachment: z
      .object({
        fileName: z.string().trim().min(1).max(160),
        mimeType: z.string().trim(),
        base64Data: z.string().min(10),
      })
      .optional(),
    attachments: z
      .array(
        z.object({
          originalName: z.string().trim().min(1).max(160),
          mimeType: z.string().trim(),
          dataUrl: z.string().min(10),
        })
      )
      .max(3)
      .optional(),
  })
  .refine((v) => Boolean(v.timeSlot || v.appointmentTime), {
    message: 'Choose a valid time slot.',
  });

router.post('/portal/appointments', requirePortalAuth, async (req: PortalAuthedRequest, res) => {
  const parsed = bookAppointmentSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid booking details.' });
    return;
  }

  const auth = req.portalAuth!;
  const raw = parsed.data;
  const resolvedSlot = String(raw.timeSlot || raw.appointmentTime || '');
  const data = { ...raw, timeSlot: resolvedSlot };

  try {
    const settings = await ensureShopBookingSettings(auth.businessId);
    const validSlots = generateTimeSlotsForDate(
      data.appointmentDate,
      settings.working_hours,
      settings.slot_duration_minutes,
      settings.blocked_slots
    );

    if (!validSlots.includes(data.timeSlot)) {
      res.status(409).json({
        error: 'The selected date or time slot is outside shop hours or blocked. Please choose another available slot.',
      });
      return;
    }

    const activeCount = await countActiveBookingsForSlot(auth.businessId, data.appointmentDate, data.timeSlot);
    if (activeCount >= settings.max_concurrent_bookings) {
      res.status(409).json({
        error: 'This time slot has just been booked. Please select another available slot.',
      });
      return;
    }

    const appointmentId = generateId();
    const prefix = data.appointmentType === 'video_consultation' ? 'VID' : 'APT';
    const year = new Date().getFullYear();
    const randSuffix = crypto.randomInt(1000, 9999);
    const appointmentCode = `${prefix}-${year}-${randSuffix}`;
    const meetingRoomId =
      data.appointmentType === 'video_consultation' ? `room-${generateSecureToken(12)}` : '';
    const meetingAccessHash =
      data.appointmentType === 'video_consultation' ? sha256(generateSecureToken(16)) : '';
    const now = new Date().toISOString();

    const attachments: Array<{ id: string; originalName: string; mimeType: string; sizeBytes: number }> = [];
    if (data.attachment) {
      const saved = await storePortalAttachment({
        businessId: auth.businessId,
        appointmentId,
        fileName: data.attachment.fileName,
        mimeType: data.attachment.mimeType,
        base64Data: data.attachment.base64Data,
      });
      if ('error' in saved) {
        res.status(400).json({ error: saved.error });
        return;
      }
      attachments.push(saved);
    }
    if (data.attachments && data.attachments.length > 0) {
      for (const att of data.attachments) {
        const commaIdx = att.dataUrl.indexOf(',');
        const base64Data = commaIdx >= 0 ? att.dataUrl.slice(commaIdx + 1) : att.dataUrl;
        const saved = await storePortalAttachment({
          businessId: auth.businessId,
          appointmentId,
          fileName: att.originalName,
          mimeType: att.mimeType,
          base64Data,
        });
        if ('error' in saved) {
          res.status(400).json({ error: saved.error });
          return;
        }
        attachments.push(saved);
      }
    }

    if (isSupabasePrimaryActive()) {
      const admin = getSupabaseAdminClient();
      if (!admin) {
        res.status(503).json({ error: 'Database unavailable.' });
        return;
      }

      const { data: created, error } = await admin
        .from('service_appointments')
        .insert({
          id: appointmentId,
          business_id: auth.businessId,
          appointment_code: appointmentCode,
          appointment_type: data.appointmentType,
          portal_account_id: auth.accountId,
          customer_id: auth.customerId,
          customer_name: auth.name,
          customer_phone: auth.phone,
          device_brand: data.deviceBrand,
          device_model: data.deviceModel,
          device_imei: data.deviceImei,
          problem_category: data.problemCategory,
          problem_description: data.problemDescription,
          appointment_date: data.appointmentDate,
          time_slot: data.timeSlot,
          duration_minutes: settings.slot_duration_minutes,
          status: 'pending',
          attachment_file_ids_json: attachments,
          meeting_room_id: meetingRoomId,
          meeting_access_hash: meetingAccessHash,
          recording_consent: false,
          customer_notes: data.customerNotes,
          created_at: now,
          updated_at: now,
        })
        .select('*')
        .single();

      if (error) {
        res.status(500).json({ error: 'Unable to save booking request.' });
        return;
      }

      await emitBusinessNotification({
        businessId: auth.businessId,
        type: data.appointmentType === 'video_consultation' ? 'video_call' : 'appointment',
        severity: 'info',
        title:
          data.appointmentType === 'video_consultation'
            ? `New Video Consultation: ${appointmentCode}`
            : `New Repair Appointment: ${appointmentCode}`,
        message: `${auth.name} (${auth.phone}) booked ${data.deviceBrand} ${data.deviceModel} (${data.problemCategory}) for ${data.appointmentDate} at ${data.timeSlot}.`,
        entityType: 'service_appointment',
        entityId: appointmentId,
        dedupeKey: `appt-new-${appointmentId}`,
      });

      res.status(201).json({
        appointment: formatAppointmentForClient(created as Record<string, unknown>, attachments),
        message:
          data.appointmentType === 'video_consultation'
            ? `Video consultation request ${appointmentCode} submitted. Once the shop confirms, your Join Video Call button will activate.`
            : `Repair appointment ${appointmentCode} booked for ${data.appointmentDate} at ${data.timeSlot}.`,
      });
      return;
    }

    db.prepare(
      `INSERT INTO service_appointments (
        id, business_id, appointment_code, appointment_type, portal_account_id, customer_id,
        customer_name, customer_phone, device_brand, device_model, device_imei,
        problem_category, problem_description, appointment_date, time_slot, duration_minutes,
        status, attachment_file_ids_json, meeting_room_id, meeting_access_hash, recording_consent,
        customer_notes, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, 0, ?, ?, ?)`
    ).run(
      appointmentId,
      auth.businessId,
      appointmentCode,
      data.appointmentType,
      auth.accountId,
      auth.customerId,
      auth.name,
      auth.phone,
      data.deviceBrand,
      data.deviceModel,
      data.deviceImei,
      data.problemCategory,
      data.problemDescription,
      data.appointmentDate,
      data.timeSlot,
      settings.slot_duration_minutes,
      JSON.stringify(attachments),
      meetingRoomId,
      meetingAccessHash,
      data.customerNotes,
      now,
      now
    );

    await emitBusinessNotification({
      businessId: auth.businessId,
      type: data.appointmentType === 'video_consultation' ? 'video_call' : 'appointment',
      severity: 'info',
      title:
        data.appointmentType === 'video_consultation'
          ? `New Video Consultation: ${appointmentCode}`
          : `New Repair Appointment: ${appointmentCode}`,
      message: `${auth.name} (${auth.phone}) booked ${data.deviceBrand} ${data.deviceModel} (${data.problemCategory}) for ${data.appointmentDate} at ${data.timeSlot}.`,
      entityType: 'service_appointment',
      entityId: appointmentId,
      dedupeKey: `appt-new-${appointmentId}`,
    });

    const created = db.prepare('SELECT * FROM service_appointments WHERE id = ?').get(appointmentId) as Record<
      string,
      unknown
    >;

    res.status(201).json({
      appointment: formatAppointmentForClient(created, attachments),
      message:
        data.appointmentType === 'video_consultation'
          ? `Video consultation request ${appointmentCode} submitted. Once the shop confirms, your Join Video Call button will activate.`
          : `Repair appointment ${appointmentCode} booked for ${data.appointmentDate} at ${data.timeSlot}.`,
    });
  } catch (err: unknown) {
    if ((err as { code?: string })?.code === 'MIGRATION_006_REQUIRED') {
      handleMigrationMissing(res);
      return;
    }
    res.status(500).json({ error: 'Unable to submit booking right now.' });
  }
});

// Customer cancels own appointment
router.patch('/portal/appointments/:id/cancel', requirePortalAuth, async (req: PortalAuthedRequest, res) => {
  const auth = req.portalAuth!;
  const id = String(req.params.id);
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 300) : 'Cancelled by customer';
  const now = new Date().toISOString();

  if (isSupabasePrimaryActive()) {
    const admin = getSupabaseAdminClient();
    if (!admin) {
      res.status(503).json({ error: 'Database unavailable.' });
      return;
    }
    const { data: existing } = await admin
      .from('service_appointments')
      .select('id, appointment_code, portal_account_id, customer_phone, status')
      .eq('id', id)
      .eq('business_id', auth.businessId)
      .maybeSingle();

    if (!existing || (existing.portal_account_id !== auth.accountId && existing.customer_phone !== auth.phone)) {
      res.status(404).json({ error: 'Appointment not found.' });
      return;
    }
    if (existing.status === 'completed' || existing.status === 'cancelled') {
      res.status(400).json({ error: `Cannot cancel an appointment that is already ${existing.status}.` });
      return;
    }

    await admin
      .from('service_appointments')
      .update({ status: 'cancelled', customer_notes: reason, updated_at: now })
      .eq('id', id)
      .eq('business_id', auth.businessId);

    await emitBusinessNotification({
      businessId: auth.businessId,
      type: 'appointment',
      severity: 'warning',
      title: `Appointment Cancelled: ${existing.appointment_code}`,
      message: `${auth.name} cancelled appointment ${existing.appointment_code}. Reason: ${reason}`,
      entityType: 'service_appointment',
      entityId: id,
      dedupeKey: `appt-cancel-${id}-${now.slice(0, 16)}`,
    });

    res.json({ cancelled: true, status: 'cancelled' });
    return;
  }

  const existing = db
    .prepare(
      'SELECT id, appointment_code, portal_account_id, customer_phone, status FROM service_appointments WHERE id = ? AND business_id = ?'
    )
    .get(id, auth.businessId) as
    | { id: string; appointment_code: string; portal_account_id: string | null; customer_phone: string; status: string }
    | undefined;

  if (!existing || (existing.portal_account_id !== auth.accountId && existing.customer_phone !== auth.phone)) {
    res.status(404).json({ error: 'Appointment not found.' });
    return;
  }
  if (existing.status === 'completed' || existing.status === 'cancelled') {
    res.status(400).json({ error: `Cannot cancel an appointment that is already ${existing.status}.` });
    return;
  }

  db.prepare("UPDATE service_appointments SET status = 'cancelled', customer_notes = ?, updated_at = ? WHERE id = ?").run(
    reason,
    now,
    id
  );

  await emitBusinessNotification({
    businessId: auth.businessId,
    type: 'appointment',
    severity: 'warning',
    title: `Appointment Cancelled: ${existing.appointment_code}`,
    message: `${auth.name} cancelled appointment ${existing.appointment_code}. Reason: ${reason}`,
    entityType: 'service_appointment',
    entityId: id,
    dedupeKey: `appt-cancel-${id}-${now.slice(0, 16)}`,
  });

  res.json({ cancelled: true, status: 'cancelled' });
});

// Customer requests reschedule
const customerRescheduleSchema = z
  .object({
    appointmentDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    timeSlot: z.string().regex(/^\d{2}:\d{2}$/).optional(),
    appointmentTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
    reason: z.string().trim().max(300).optional().default(''),
  })
  .refine((v) => Boolean(v.timeSlot || v.appointmentTime), {
    message: 'Select a valid time slot.',
  });

router.patch('/portal/appointments/:id/reschedule', requirePortalAuth, async (req: PortalAuthedRequest, res) => {
  const parsed = customerRescheduleSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Select a valid new date and time slot.' });
    return;
  }

  const nextTimeSlot = String(parsed.data.timeSlot || parsed.data.appointmentTime || '');
  parsed.data.timeSlot = nextTimeSlot;

  const auth = req.portalAuth!;
  const id = String(req.params.id);
  const now = new Date().toISOString();

  try {
    const settings = await ensureShopBookingSettings(auth.businessId);
    const validSlots = generateTimeSlotsForDate(
      parsed.data.appointmentDate,
      settings.working_hours,
      settings.slot_duration_minutes,
      settings.blocked_slots
    );
    if (!validSlots.includes(nextTimeSlot)) {
      res.status(409).json({ error: 'Selected time slot is unavailable or blocked.' });
      return;
    }

    const activeCount = await countActiveBookingsForSlot(
      auth.businessId,
      parsed.data.appointmentDate,
      nextTimeSlot,
      id
    );
    if (activeCount >= settings.max_concurrent_bookings) {
      res.status(409).json({ error: 'That time slot is already booked. Choose another available slot.' });
      return;
    }

    if (isSupabasePrimaryActive()) {
      const admin = getSupabaseAdminClient();
      if (!admin) {
        res.status(503).json({ error: 'Database unavailable.' });
        return;
      }
      const { data: existing } = await admin
        .from('service_appointments')
        .select('id, appointment_code, portal_account_id, customer_phone, status')
        .eq('id', id)
        .eq('business_id', auth.businessId)
        .maybeSingle();

      if (!existing || (existing.portal_account_id !== auth.accountId && existing.customer_phone !== auth.phone)) {
        res.status(404).json({ error: 'Appointment not found.' });
        return;
      }

      await admin
        .from('service_appointments')
        .update({
          appointment_date: parsed.data.appointmentDate,
          time_slot: parsed.data.timeSlot,
          status: 'rescheduled',
          customer_notes: parsed.data.reason || 'Customer requested reschedule',
          updated_at: now,
        })
        .eq('id', id)
        .eq('business_id', auth.businessId);

      await emitBusinessNotification({
        businessId: auth.businessId,
        type: 'appointment',
        severity: 'info',
        title: `Reschedule Requested: ${existing.appointment_code}`,
        message: `${auth.name} rescheduled ${existing.appointment_code} to ${parsed.data.appointmentDate} at ${parsed.data.timeSlot}.`,
        entityType: 'service_appointment',
        entityId: id,
        dedupeKey: `appt-resched-${id}-${parsed.data.appointmentDate}-${parsed.data.timeSlot}`,
      });

      res.json({ rescheduled: true, appointmentDate: parsed.data.appointmentDate, timeSlot: parsed.data.timeSlot });
      return;
    }

    const existing = db
      .prepare(
        'SELECT id, appointment_code, portal_account_id, customer_phone FROM service_appointments WHERE id = ? AND business_id = ?'
      )
      .get(id, auth.businessId) as
      | { id: string; appointment_code: string; portal_account_id: string | null; customer_phone: string }
      | undefined;

    if (!existing || (existing.portal_account_id !== auth.accountId && existing.customer_phone !== auth.phone)) {
      res.status(404).json({ error: 'Appointment not found.' });
      return;
    }

    db.prepare(
      `UPDATE service_appointments
       SET appointment_date = ?, time_slot = ?, status = 'rescheduled', customer_notes = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      parsed.data.appointmentDate,
      parsed.data.timeSlot,
      parsed.data.reason || 'Customer requested reschedule',
      now,
      id
    );

    await emitBusinessNotification({
      businessId: auth.businessId,
      type: 'appointment',
      severity: 'info',
      title: `Reschedule Requested: ${existing.appointment_code}`,
      message: `${auth.name} rescheduled ${existing.appointment_code} to ${parsed.data.appointmentDate} at ${parsed.data.timeSlot}.`,
      entityType: 'service_appointment',
      entityId: id,
      dedupeKey: `appt-resched-${id}-${parsed.data.appointmentDate}-${parsed.data.timeSlot}`,
    });

    res.json({ rescheduled: true, appointmentDate: parsed.data.appointmentDate, timeSlot: parsed.data.timeSlot });
  } catch {
    res.status(500).json({ error: 'Unable to reschedule appointment right now.' });
  }
});

// Customer approves or rejects a repair estimate (on appointment OR repair job)
router.post('/portal/estimates/:kind/:id/respond', requirePortalAuth, async (req: PortalAuthedRequest, res) => {
  const kind = String(req.params.kind);
  const id = String(req.params.id);
  const decision = req.body?.decision === 'approved' ? 'approved' : req.body?.decision === 'rejected' ? 'rejected' : null;
  if (!decision || (kind !== 'appointment' && kind !== 'repair')) {
    res.status(400).json({ error: 'Invalid estimate response.' });
    return;
  }

  const auth = req.portalAuth!;
  const now = new Date().toISOString();

  if (kind === 'appointment') {
    if (isSupabasePrimaryActive()) {
      const admin = getSupabaseAdminClient();
      if (!admin) {
        res.status(503).json({ error: 'Database unavailable.' });
        return;
      }
      const { data: appt } = await admin
        .from('service_appointments')
        .select('id, appointment_code, portal_account_id, customer_phone, estimated_cost')
        .eq('id', id)
        .eq('business_id', auth.businessId)
        .maybeSingle();
      if (!appt || (appt.portal_account_id !== auth.accountId && appt.customer_phone !== auth.phone)) {
        res.status(404).json({ error: 'Appointment estimate not found.' });
        return;
      }
      await admin
        .from('service_appointments')
        .update({ estimate_status: decision, estimate_responded_at: now, updated_at: now })
        .eq('id', id)
        .eq('business_id', auth.businessId);

      await emitBusinessNotification({
        businessId: auth.businessId,
        type: 'repair_update',
        severity: decision === 'approved' ? 'info' : 'warning',
        title: `Estimate ${decision === 'approved' ? 'Approved' : 'Rejected'}: ${appt.appointment_code}`,
        message: `${auth.name} ${decision} the repair estimate of ${toNum(appt.estimated_cost)} for ${appt.appointment_code}.`,
        entityType: 'service_appointment',
        entityId: id,
        dedupeKey: `est-appt-${id}-${decision}-${now.slice(0, 16)}`,
      });

      res.json({ estimateStatus: decision, respondedAt: now });
      return;
    }

    const appt = db
      .prepare('SELECT id, appointment_code, portal_account_id, customer_phone, estimated_cost FROM service_appointments WHERE id = ? AND business_id = ?')
      .get(id, auth.businessId) as Record<string, unknown> | undefined;
    if (!appt || (appt.portal_account_id !== auth.accountId && appt.customer_phone !== auth.phone)) {
      res.status(404).json({ error: 'Appointment estimate not found.' });
      return;
    }

    db.prepare('UPDATE service_appointments SET estimate_status = ?, estimate_responded_at = ?, updated_at = ? WHERE id = ?').run(
      decision,
      now,
      now,
      id
    );

    await emitBusinessNotification({
      businessId: auth.businessId,
      type: 'repair_update',
      severity: decision === 'approved' ? 'info' : 'warning',
      title: `Estimate ${decision === 'approved' ? 'Approved' : 'Rejected'}: ${appt.appointment_code}`,
      message: `${auth.name} ${decision} the repair estimate of ${Number(appt.estimated_cost || 0)} for ${appt.appointment_code}.`,
      entityType: 'service_appointment',
      entityId: id,
      dedupeKey: `est-appt-${id}-${decision}-${now.slice(0, 16)}`,
    });

    res.json({ estimateStatus: decision, respondedAt: now });
    return;
  }

  // Repair job estimate response
  if (isSupabasePrimaryActive()) {
    const admin = getSupabaseAdminClient();
    if (!admin) {
      res.status(503).json({ error: 'Database unavailable.' });
      return;
    }
    const { data: job } = await admin
      .from('repair_jobs')
      .select('id, ticket_number, customer_phone, estimated_cost, status')
      .eq('id', id)
      .eq('business_id', auth.businessId)
      .maybeSingle();
    if (!job || job.customer_phone !== auth.phone) {
      res.status(404).json({ error: 'Repair estimate not found.' });
      return;
    }

    await admin
      .from('repair_jobs')
      .update({ estimate_status: decision, estimate_approved_at: now, updated_at: now })
      .eq('id', id)
      .eq('business_id', auth.businessId);

    await admin.from('repair_status_logs').insert({
      id: generateId(),
      business_id: auth.businessId,
      repair_job_id: id,
      status: job.status,
      note: `Customer ${decision} repair estimate (${toNum(job.estimated_cost)}).`,
      notified_customer: false,
      created_at: now,
    });

    await emitBusinessNotification({
      businessId: auth.businessId,
      type: 'repair_update',
      severity: decision === 'approved' ? 'info' : 'warning',
      title: `Repair Estimate ${decision === 'approved' ? 'Approved' : 'Rejected'}: ${job.ticket_number}`,
      message: `${auth.name} ${decision} the estimate of ${toNum(job.estimated_cost)} on ticket ${job.ticket_number}.`,
      entityType: 'repair_job',
      entityId: id,
      dedupeKey: `est-rep-${id}-${decision}-${now.slice(0, 16)}`,
    });

    res.json({ estimateStatus: decision, respondedAt: now });
    return;
  }

  const job = db
    .prepare('SELECT id, ticket_number, customer_phone, estimated_cost, status FROM repair_jobs WHERE id = ? AND business_id = ?')
    .get(id, auth.businessId) as Record<string, unknown> | undefined;
  if (!job || job.customer_phone !== auth.phone) {
    res.status(404).json({ error: 'Repair estimate not found.' });
    return;
  }

  runTransaction(() => {
    db.prepare('UPDATE repair_jobs SET estimate_status = ?, estimate_approved_at = ?, updated_at = ? WHERE id = ?').run(
      decision,
      now,
      now,
      id
    );
    db.prepare(
      `INSERT INTO repair_status_logs (id, business_id, repair_job_id, status, note, notified_customer, created_at)
       VALUES (?, ?, ?, ?, ?, 0, ?)`
    ).run(
      generateId(),
      auth.businessId,
      id,
      String(job.status),
      `Customer ${decision} repair estimate (${Number(job.estimated_cost || 0)}).`,
      now
    );
  });

  await emitBusinessNotification({
    businessId: auth.businessId,
    type: 'repair_update',
    severity: decision === 'approved' ? 'info' : 'warning',
    title: `Repair Estimate ${decision === 'approved' ? 'Approved' : 'Rejected'}: ${job.ticket_number}`,
    message: `${auth.name} ${decision} the estimate of ${Number(job.estimated_cost || 0)} on ticket ${job.ticket_number}.`,
    entityType: 'repair_job',
    entityId: id,
    dedupeKey: `est-rep-${id}-${decision}-${now.slice(0, 16)}`,
  });

  res.json({ estimateStatus: decision, respondedAt: now });
});

// Quick Track My Repair by Ticket/Appointment ID + Mobile Number (no login required, strictly requires BOTH code + phone match!)
router.get('/portal/track', authSensitiveLimiter, async (req, res) => {
  const shopSlug = String(req.query.shopSlug || req.query.slug || '').trim();
  const code = String(req.query.code || '').trim().toUpperCase();
  const phone = normalizePhone(String(req.query.phone || ''));

  if (!code || phone.length < 7) {
    res.status(400).json({ error: 'Enter both your Repair/Appointment ID and your registered mobile number.' });
    return;
  }

  try {
    let businessId: string | null = null;
    if (shopSlug) {
      const resolved = await resolveShopBySlug(shopSlug);
      if (!resolved) {
        res.status(404).json({ error: 'Shop not found.' });
        return;
      }
      businessId = String(resolved.business.id);
    }

    if (isSupabasePrimaryActive()) {
      const admin = getSupabaseAdminClient();
      if (!admin) {
        res.status(503).json({ error: 'Database unavailable.' });
        return;
      }
      let jobQuery = admin
        .from('repair_jobs')
        .select('id, business_id, ticket_number, device_brand, device_model, status, problem_category, problem_description, diagnosis, estimated_cost, estimate_status, total_charge, amount_paid, payment_status, estimated_delivery_date, warranty_days, warranty_expiry_date, created_at, updated_at')
        .eq('ticket_number', code)
        .eq('customer_phone', phone);
      if (businessId) jobQuery = jobQuery.eq('business_id', businessId);
      const { data: job } = await jobQuery.maybeSingle();

      if (job) {
        const { data: history } = await admin
          .from('repair_status_logs')
          .select('id, status, note, created_at')
          .eq('business_id', job.business_id)
          .eq('repair_job_id', job.id)
          .order('created_at', { ascending: true });
        const fullJob = { ...job, history: history || [] };
        res.json({ kind: 'repair', record: fullJob, repairJob: fullJob, appointment: null });
        return;
      }

      let apptQuery = admin
        .from('service_appointments')
        .select('id, business_id, appointment_code, appointment_type, device_brand, device_model, problem_category, problem_description, appointment_date, time_slot, status, diagnosis_notes, estimated_cost, estimate_status, recommendation, created_at')
        .eq('appointment_code', code)
        .eq('customer_phone', phone);
      if (businessId) apptQuery = apptQuery.eq('business_id', businessId);
      const { data: appt } = await apptQuery.maybeSingle();

      if (appt) {
        const formatted = formatAppointmentForClient(appt as Record<string, unknown>);
        res.json({ kind: 'appointment', record: formatted, appointment: formatted, repairJob: null });
        return;
      }

      res.status(404).json({ error: 'No matching repair ticket or appointment found for that ID and mobile number.' });
      return;
    }

    const job = (businessId
      ? db
          .prepare(
            `SELECT id, business_id, ticket_number, device_brand, device_model, status, problem_category, problem_description, diagnosis, estimated_cost, estimate_status, total_charge, amount_paid, payment_status, estimated_delivery_date, warranty_days, warranty_expiry_date, created_at, updated_at
             FROM repair_jobs WHERE business_id = ? AND UPPER(ticket_number) = ? AND customer_phone = ?`
          )
          .get(businessId, code, phone)
      : db
          .prepare(
            `SELECT id, business_id, ticket_number, device_brand, device_model, status, problem_category, problem_description, diagnosis, estimated_cost, estimate_status, total_charge, amount_paid, payment_status, estimated_delivery_date, warranty_days, warranty_expiry_date, created_at, updated_at
             FROM repair_jobs WHERE UPPER(ticket_number) = ? AND customer_phone = ?`
          )
          .get(code, phone)) as Record<string, unknown> | undefined;

    if (job) {
      const history = db
        .prepare('SELECT id, status, note, created_at FROM repair_status_logs WHERE business_id = ? AND repair_job_id = ? ORDER BY created_at ASC')
        .all(String(job.business_id), String(job.id));
      const fullJob = { ...job, history };
      res.json({ kind: 'repair', record: fullJob, repairJob: fullJob, appointment: null });
      return;
    }

    const appt = (businessId
      ? db
          .prepare(
            `SELECT id, business_id, appointment_code, appointment_type, device_brand, device_model, problem_category, problem_description, appointment_date, time_slot, status, diagnosis_notes, estimated_cost, estimate_status, recommendation, created_at
             FROM service_appointments WHERE business_id = ? AND UPPER(appointment_code) = ? AND customer_phone = ?`
          )
          .get(businessId, code, phone)
      : db
          .prepare(
            `SELECT id, business_id, appointment_code, appointment_type, device_brand, device_model, problem_category, problem_description, appointment_date, time_slot, status, diagnosis_notes, estimated_cost, estimate_status, recommendation, created_at
             FROM service_appointments WHERE UPPER(appointment_code) = ? AND customer_phone = ?`
          )
          .get(code, phone)) as Record<string, unknown> | undefined;

    if (appt) {
      const formatted = formatAppointmentForClient(appt);
      res.json({ kind: 'appointment', record: formatted, appointment: formatted, repairJob: null });
      return;
    }

    res.status(404).json({ error: 'No matching repair ticket or appointment found for that ID and mobile number.' });
  } catch (err: unknown) {
    if ((err as { code?: string })?.code === 'MIGRATION_006_REQUIRED') {
      handleMigrationMissing(res);
      return;
    }
    res.status(500).json({ error: 'Unable to look up tracking details right now.' });
  }
});

// Customer joins authorized confirmed Video Consultation room
router.post('/portal/video/:appointmentId/join', requirePortalAuth, async (req: PortalAuthedRequest, res) => {
  const auth = req.portalAuth!;
  const appointmentId = String(req.params.appointmentId);

  let appt: Record<string, unknown> | undefined;
  if (isSupabasePrimaryActive()) {
    const admin = getSupabaseAdminClient();
    if (!admin) {
      res.status(503).json({ error: 'Database unavailable.' });
      return;
    }
    const { data } = await admin
      .from('service_appointments')
      .select('*')
      .eq('id', appointmentId)
      .eq('business_id', auth.businessId)
      .maybeSingle();
    appt = (data as Record<string, unknown>) || undefined;
  } else {
    appt = db
      .prepare('SELECT * FROM service_appointments WHERE id = ? AND business_id = ?')
      .get(appointmentId, auth.businessId) as Record<string, unknown> | undefined;
  }

  if (
    !appt ||
    (appt.portal_account_id !== auth.accountId && appt.customer_phone !== auth.phone) ||
    appt.appointment_type !== 'video_consultation'
  ) {
    res.status(404).json({ error: 'Authorized video consultation room not found.' });
    return;
  }

  if (!['confirmed', 'in_progress'].includes(String(appt.status))) {
    res.status(403).json({
      error: `This video consultation is currently "${appt.status}". You can join once the shop confirms your slot.`,
    });
    return;
  }

  const roomId = String(appt.meeting_room_id || `room-${appointmentId}`);
  const ticket = issueVideoRoomTicket({
    roomId,
    appointmentId,
    businessId: auth.businessId,
    role: 'customer',
    displayName: auth.name,
    recordingConsent: false,
  });
  const chatHistory = await loadVideoChatHistory(auth.businessId, appointmentId);

  res.json({
    roomId,
    appointmentCode: String(appt.appointment_code),
    ticket,
    wsPath: '/ws/video',
    role: 'customer',
    displayName: auth.name,
    recordingEnabled: false,
    recordingAllowed: false,
    appointment: {
      id: appointmentId,
      referenceCode: String(appt.appointment_code),
      customerName: String(appt.customer_name || auth.name),
      device: `${appt.device_brand || ''} ${appt.device_model || ''}`.trim(),
      date: String(appt.appointment_date || ''),
      time: String(appt.time_slot || ''),
    },
    chatHistory,
    ...getVideoIceConfig(),
  });
});

// =========================================================================
// PART B: OWNER & TECHNICIAN APPOINTMENTS & VIDEO DASHBOARD (/api/appointments/*)
// =========================================================================

// 8-Card Owner & Technician Service Dashboard Summary
router.get('/appointments/dashboard', requireAuth, requirePermission('manage_repairs'), async (req: AuthedRequest, res) => {
  const auth = req.auth!;
  const today = new Date().toISOString().slice(0, 10);

  try {
    let appts: Array<Record<string, unknown>> = [];
    let repairs: Array<Record<string, unknown>> = [];

    if (req.supabase) {
      const [aRes, rRes] = await Promise.all([
        req.supabase.from('service_appointments').select('id, appointment_type, appointment_date, status').eq('business_id', auth.businessId),
        req.supabase.from('repair_jobs').select('id, status').eq('business_id', auth.businessId),
      ]);
      if (isMissingMigrationError(aRes.error)) {
        handleMigrationMissing(res);
        return;
      }
      appts = (aRes.data || []) as Array<Record<string, unknown>>;
      repairs = (rRes.data || []) as Array<Record<string, unknown>>;
    } else {
      appts = db
        .prepare('SELECT id, appointment_type, appointment_date, status FROM service_appointments WHERE business_id = ?')
        .all(auth.businessId) as Array<Record<string, unknown>>;
      repairs = db
        .prepare('SELECT id, status FROM repair_jobs WHERE business_id = ?')
        .all(auth.businessId) as Array<Record<string, unknown>>;
    }

    const settings = await ensureShopBookingSettings(auth.businessId);

    res.json({
      portalSlug: settings.public_slug,
      portalEnabled: settings.portal_enabled,
      settings: formatSettingsForClient(settings),
      kpis: {
        todaysAppointments: appts.filter(
          (a) => String(a.appointment_date) === today && !['cancelled', 'rejected'].includes(String(a.status))
        ).length,
        newRepairRequests: appts.filter((a) => a.appointment_type === 'repair' && a.status === 'pending').length,
        videoConsultationRequests: appts.filter(
          (a) => a.appointment_type === 'video_consultation' && ['pending', 'confirmed', 'rescheduled'].includes(String(a.status))
        ).length,
        confirmedAppointments: appts.filter((a) => a.status === 'confirmed').length,
        ongoingRepairs: repairs.filter((r) => ['appointment_booked', 'received', 'diagnosing', 'in_progress'].includes(String(r.status))).length,
        waitingForParts: repairs.filter((r) => r.status === 'waiting_for_parts').length,
        readyForDelivery: repairs.filter((r) => r.status === 'ready').length,
        completedRepairs: repairs.filter((r) => r.status === 'delivered').length,
      },
    });
  } catch (err: unknown) {
    if ((err as { code?: string })?.code === 'MIGRATION_006_REQUIRED') {
      handleMigrationMissing(res);
      return;
    }
    res.status(500).json({ error: 'Unable to load appointments dashboard.' });
  }
});

// List all appointments & video consultations for tenant
router.get('/appointments', requireAuth, requirePermission('manage_repairs'), async (req: AuthedRequest, res) => {
  const auth = req.auth!;
  const typeFilter = String(req.query.type || '').trim();
  const statusFilter = String(req.query.status || '').trim();

  try {
    let rows: Array<Record<string, unknown>> = [];
    let technicians: Array<{ userId: string; role: string; fullName: string }> = [];
    if (req.supabase) {
      let query = req.supabase
        .from('service_appointments')
        .select('*')
        .eq('business_id', auth.businessId)
        .order('appointment_date', { ascending: true })
        .order('time_slot', { ascending: true });
      if (typeFilter === 'repair' || typeFilter === 'video_consultation') {
        query = query.eq('appointment_type', typeFilter);
      }
      if (statusFilter && statusFilter !== 'all') {
        query = query.eq('status', statusFilter);
      }
      const { data, error } = await query;
      if (isMissingMigrationError(error)) {
        handleMigrationMissing(res);
        return;
      }
      if (error) {
        res.status(500).json({ error: 'Unable to load appointments.' });
        return;
      }
      rows = (data || []) as Array<Record<string, unknown>>;
      const { data: members } = await req.supabase
        .from('business_members')
        .select('user_id, role, users(full_name)')
        .eq('business_id', auth.businessId)
        .eq('status', 'active');
      technicians = (members || []).map((m) => ({
        userId: String(m.user_id),
        role: String(m.role),
        fullName: String((m as { users?: { full_name?: string } }).users?.full_name || 'Staff'),
      }));
    } else {
      const clauses = ['business_id = ?'];
      const params: Array<string> = [auth.businessId];
      if (typeFilter === 'repair' || typeFilter === 'video_consultation') {
        clauses.push('appointment_type = ?');
        params.push(typeFilter);
      }
      if (statusFilter && statusFilter !== 'all') {
        clauses.push('status = ?');
        params.push(statusFilter);
      }
      rows = db
        .prepare(`SELECT * FROM service_appointments WHERE ${clauses.join(' AND ')} ORDER BY appointment_date ASC, time_slot ASC`)
        .all(...params) as Array<Record<string, unknown>>;
      const members = db
        .prepare(
          `SELECT bm.user_id, bm.role, u.full_name
           FROM business_members bm JOIN users u ON u.id = bm.user_id
           WHERE bm.business_id = ? AND bm.status = 'active'`
        )
        .all(auth.businessId) as Array<{ user_id: string; role: string; full_name: string }>;
      technicians = members.map((m) => ({
        userId: m.user_id,
        role: m.role,
        fullName: m.full_name,
      }));
    }

    res.json({
      appointments: rows.map((a) => formatAppointmentForClient(a)),
      technicians,
    });
  } catch {
    res.status(500).json({ error: 'Unable to load appointments.' });
  }
});

// Owner/Technician updates appointment (accept, reject, reschedule, assign technician, diagnosis, estimate, recommendation)
const updateAppointmentSchema = z.object({
  status: z.enum(['requested', 'pending', 'confirmed', 'rescheduled', 'in_progress', 'completed', 'cancelled', 'rejected']).optional(),
  appointmentDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  timeSlot: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  appointmentTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  assignedTechnicianId: z.string().nullable().optional(),
  assignedTechnicianName: z.string().trim().max(120).optional(),
  diagnosisNotes: z.string().trim().max(2000).optional(),
  diagnosis: z.string().trim().max(2000).optional(),
  estimatedCost: z.coerce.number().min(0).max(10_000_000).nullable().optional(),
  sendEstimateForApproval: z.boolean().optional(),
  recommendation: z.enum(['', 'home_troubleshooting', 'physical_shop_repair']).optional(),
  ownerNotes: z.string().trim().max(1000).optional(),
  consultationNotes: z.string().trim().max(1000).optional(),
});

router.patch('/appointments/:id', requireAuth, requirePermission('manage_repairs'), async (req: AuthedRequest, res) => {
  const parsed = updateAppointmentSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid appointment update.' });
    return;
  }

  const auth = req.auth!;
  const id = String(req.params.id);
  const d = parsed.data;
  const requestedTime = d.timeSlot || d.appointmentTime;
  const requestedDiagnosis = d.diagnosisNotes !== undefined ? d.diagnosisNotes : d.diagnosis;
  const requestedOwnerNotes = d.ownerNotes !== undefined ? d.ownerNotes : d.consultationNotes;
  const now = new Date().toISOString();

  try {
    let existing: Record<string, unknown> | undefined;
    if (req.supabase) {
      const { data, error } = await req.supabase
        .from('service_appointments')
        .select('*')
        .eq('id', id)
        .eq('business_id', auth.businessId)
        .maybeSingle();
      if (isMissingMigrationError(error)) {
        handleMigrationMissing(res);
        return;
      }
      existing = (data as Record<string, unknown>) || undefined;
    } else {
      existing = db
        .prepare('SELECT * FROM service_appointments WHERE id = ? AND business_id = ?')
        .get(id, auth.businessId) as Record<string, unknown> | undefined;
    }

    if (!existing) {
      res.status(404).json({ error: 'Appointment not found.' });
      return;
    }

    const nextDate = d.appointmentDate || String(existing.appointment_date);
    const nextSlot = requestedTime || String(existing.time_slot);
    if (d.appointmentDate || requestedTime) {
      const settings = await ensureShopBookingSettings(auth.businessId);
      const count = await countActiveBookingsForSlot(auth.businessId, nextDate, nextSlot, id);
      if (count >= settings.max_concurrent_bookings) {
        res.status(409).json({ error: 'Cannot reschedule: another active appointment already occupies that time slot.' });
        return;
      }
    }

    const normalizedStatus = d.status === 'requested' ? 'pending' : d.status;
    const nextStatus = normalizedStatus ?? String(existing.status);
    const nextEstCost =
      d.estimatedCost !== undefined && d.estimatedCost !== null ? d.estimatedCost : toNum(existing.estimated_cost);
    const nextEstStatus = d.sendEstimateForApproval
      ? 'pending_approval'
      : String(existing.estimate_status || 'none');

    const updatePayload = {
      status: nextStatus,
      appointment_date: nextDate,
      time_slot: nextSlot,
      assigned_technician_id:
        d.assignedTechnicianId !== undefined ? d.assignedTechnicianId : (existing.assigned_technician_id as string | null),
      assigned_technician_name:
        d.assignedTechnicianName !== undefined ? d.assignedTechnicianName : String(existing.assigned_technician_name || ''),
      diagnosis_notes: requestedDiagnosis !== undefined ? requestedDiagnosis : String(existing.diagnosis_notes || ''),
      estimated_cost: nextEstCost,
      estimate_status: nextEstStatus,
      recommendation: d.recommendation !== undefined ? d.recommendation : String(existing.recommendation || ''),
      owner_notes: requestedOwnerNotes !== undefined ? requestedOwnerNotes : String(existing.owner_notes || ''),
      updated_at: now,
    };

    if (req.supabase) {
      const { data: updated, error } = await req.supabase
        .from('service_appointments')
        .update(updatePayload)
        .eq('id', id)
        .eq('business_id', auth.businessId)
        .select('*')
        .single();
      if (error) {
        res.status(500).json({ error: 'Unable to update appointment.' });
        return;
      }

      recordAuditLog({
        businessId: auth.businessId,
        userId: auth.userId,
        action: 'appointment.updated',
        entityType: 'service_appointment',
        entityId: id,
        details: { status: nextStatus, appointmentDate: nextDate, timeSlot: nextSlot },
        ipAddress: getClientIp(req),
        supabase: req.supabase,
      });

      if (['confirmed', 'rescheduled', 'cancelled'].includes(nextStatus)) {
        await emitBusinessNotification({
          businessId: auth.businessId,
          type: updated.appointment_type === 'video_consultation' ? 'video_call' : 'appointment',
          severity: nextStatus === 'cancelled' ? 'warning' : 'info',
          title: `Appointment ${updated.appointment_code} ${nextStatus}`,
          message: `${updated.customer_name} (${updated.device_brand} ${updated.device_model}) scheduled for ${nextDate} at ${nextSlot}.`,
          entityType: 'service_appointment',
          entityId: id,
          dedupeKey: `appt-status-${id}-${nextStatus}-${nextDate}-${nextSlot}`,
        });
      }

      res.json({
        appointment: formatAppointmentForClient(updated as Record<string, unknown>),
      });
      return;
    }

    db.prepare(
      `UPDATE service_appointments
       SET status = ?, appointment_date = ?, time_slot = ?, assigned_technician_id = ?, assigned_technician_name = ?,
           diagnosis_notes = ?, estimated_cost = ?, estimate_status = ?, recommendation = ?, owner_notes = ?, updated_at = ?
       WHERE id = ? AND business_id = ?`
    ).run(
      updatePayload.status,
      updatePayload.appointment_date,
      updatePayload.time_slot,
      updatePayload.assigned_technician_id,
      updatePayload.assigned_technician_name,
      updatePayload.diagnosis_notes,
      updatePayload.estimated_cost,
      updatePayload.estimate_status,
      updatePayload.recommendation,
      updatePayload.owner_notes,
      now,
      id,
      auth.businessId
    );

    recordAuditLog({
      businessId: auth.businessId,
      userId: auth.userId,
      action: 'appointment.updated',
      entityType: 'service_appointment',
      entityId: id,
      details: { status: nextStatus, appointmentDate: nextDate, timeSlot: nextSlot },
      ipAddress: getClientIp(req),
    });

    const updated = db.prepare('SELECT * FROM service_appointments WHERE id = ?').get(id) as Record<string, unknown>;
    if (['confirmed', 'rescheduled', 'cancelled'].includes(nextStatus)) {
      await emitBusinessNotification({
        businessId: auth.businessId,
        type: updated.appointment_type === 'video_consultation' ? 'video_call' : 'appointment',
        severity: nextStatus === 'cancelled' ? 'warning' : 'info',
        title: `Appointment ${updated.appointment_code} ${nextStatus}`,
        message: `${updated.customer_name} (${updated.device_brand} ${updated.device_model}) scheduled for ${nextDate} at ${nextSlot}.`,
        entityType: 'service_appointment',
        entityId: id,
        dedupeKey: `appt-status-${id}-${nextStatus}-${nextDate}-${nextSlot}`,
      });
    }
    res.json({
      appointment: formatAppointmentForClient(updated),
    });
  } catch {
    res.status(500).json({ error: 'Unable to update appointment.' });
  }
});

// Convert Video Consultation or Repair Appointment into a full 8-stage Repair Job
router.post('/appointments/:id/convert-to-repair', requireAuth, requirePermission('manage_repairs'), async (req: AuthedRequest, res) => {
  const auth = req.auth!;
  const id = String(req.params.id);
  const initialStage =
    req.body?.initialStage === 'received' ? 'received' : 'appointment_booked';
  const now = new Date().toISOString();

  try {
    let appt: Record<string, unknown> | undefined;
    if (req.supabase) {
      const { data, error } = await req.supabase
        .from('service_appointments')
        .select('*')
        .eq('id', id)
        .eq('business_id', auth.businessId)
        .maybeSingle();
      if (isMissingMigrationError(error)) {
        handleMigrationMissing(res);
        return;
      }
      appt = (data as Record<string, unknown>) || undefined;
    } else {
      appt = db
        .prepare('SELECT * FROM service_appointments WHERE id = ? AND business_id = ?')
        .get(id, auth.businessId) as Record<string, unknown> | undefined;
    }

    if (!appt) {
      res.status(404).json({ error: 'Appointment not found.' });
      return;
    }

    if (appt.converted_repair_job_id) {
      res.status(409).json({
        error: 'This appointment has already been converted into a repair job.',
        repairJobId: appt.converted_repair_job_id,
      });
      return;
    }

    const jobId = generateId();
    const ticketNumber = `REP-${new Date().getFullYear()}-${crypto.randomInt(1000, 9999)}`;
    const estCost = toNum(appt.estimated_cost);

    if (req.supabase) {
      const { data: job, error: jobErr } = await req.supabase
        .from('repair_jobs')
        .insert({
          id: jobId,
          business_id: auth.businessId,
          ticket_number: ticketNumber,
          appointment_id: id,
          customer_id: appt.customer_id || null,
          customer_name: String(appt.customer_name),
          customer_phone: String(appt.customer_phone),
          device_brand: String(appt.device_brand),
          device_model: String(appt.device_model),
          device_imei: String(appt.device_imei || ''),
          problem_category: String(appt.problem_category || 'Other'),
          problem_description: String(appt.problem_description),
          diagnosis: String(appt.diagnosis_notes || ''),
          assigned_technician_id: appt.assigned_technician_id || null,
          assigned_technician_name: String(appt.assigned_technician_name || ''),
          status: initialStage,
          estimated_cost: estCost,
          estimate_status: String(appt.estimate_status || 'none'),
          labor_charge: estCost,
          total_charge: estCost,
          amount_paid: 0,
          payment_status: 'unpaid',
          warranty_days: 30,
          attachment_file_ids_json: parseJsonField(appt.attachment_file_ids_json, []),
          notes: `Converted from ${appt.appointment_type === 'video_consultation' ? 'Video Consultation' : 'Appointment'} ${appt.appointment_code}`,
          created_by: auth.userId,
          created_at: now,
          updated_at: now,
        })
        .select('*')
        .single();

      if (jobErr) {
        res.status(500).json({ error: 'Unable to convert appointment into repair job.' });
        return;
      }

      await req.supabase.from('repair_status_logs').insert({
        id: generateId(),
        business_id: auth.businessId,
        repair_job_id: jobId,
        status: initialStage,
        note: `Repair ticket ${ticketNumber} created from ${appt.appointment_code}.`,
        notified_customer: false,
        updated_by: auth.userId,
        created_at: now,
      });

      await req.supabase
        .from('service_appointments')
        .update({
          converted_repair_job_id: jobId,
          status: 'completed',
          recommendation: 'physical_shop_repair',
          updated_at: now,
        })
        .eq('id', id)
        .eq('business_id', auth.businessId);

      res.status(201).json({ job, repairJob: job, ticketNumber });
      return;
    }

    runTransaction(() => {
      db.prepare(
        `INSERT INTO repair_jobs (
          id, business_id, ticket_number, appointment_id, customer_id, customer_name, customer_phone,
          device_brand, device_model, device_imei, problem_category, problem_description, diagnosis,
          assigned_technician_id, assigned_technician_name, status, estimated_cost, estimate_status,
          parts_cost, labor_charge, total_charge, amount_paid, payment_status, warranty_days,
          attachment_file_ids_json, notes, created_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, 'unpaid', 30, ?, ?, ?, ?, ?)`
      ).run(
        jobId,
        auth.businessId,
        ticketNumber,
        id,
        (appt!.customer_id as string | null) || null,
        String(appt!.customer_name),
        String(appt!.customer_phone),
        String(appt!.device_brand),
        String(appt!.device_model),
        String(appt!.device_imei || ''),
        String(appt!.problem_category || 'Other'),
        String(appt!.problem_description),
        String(appt!.diagnosis_notes || ''),
        (appt!.assigned_technician_id as string | null) || null,
        String(appt!.assigned_technician_name || ''),
        initialStage,
        estCost,
        String(appt!.estimate_status || 'none'),
        estCost,
        estCost,
        JSON.stringify(parseJsonField(appt!.attachment_file_ids_json, [])),
        `Converted from ${appt!.appointment_type === 'video_consultation' ? 'Video Consultation' : 'Appointment'} ${appt!.appointment_code}`,
        auth.userId,
        now,
        now
      );

      db.prepare(
        `INSERT INTO repair_status_logs (id, business_id, repair_job_id, status, note, notified_customer, updated_by, created_at)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?)`
      ).run(
        generateId(),
        auth.businessId,
        jobId,
        initialStage,
        `Repair ticket ${ticketNumber} created from ${appt!.appointment_code}.`,
        auth.userId,
        now
      );

      db.prepare(
        `UPDATE service_appointments
         SET converted_repair_job_id = ?, status = 'completed', recommendation = 'physical_shop_repair', updated_at = ?
         WHERE id = ? AND business_id = ?`
      ).run(jobId, now, id, auth.businessId);
    });

    const job = db.prepare('SELECT * FROM repair_jobs WHERE id = ?').get(jobId);
    res.status(201).json({ job, repairJob: job, ticketNumber });
  } catch {
    res.status(500).json({ error: 'Unable to convert appointment to repair job.' });
  }
});

// Owner/Technician joins live WebRTC Video Consultation room
router.post('/appointments/:id/video/join', requireAuth, requirePermission('manage_repairs'), async (req: AuthedRequest, res) => {
  const auth = req.auth!;
  const id = String(req.params.id);

  let appt: Record<string, unknown> | undefined;
  if (req.supabase) {
    const { data, error } = await req.supabase
      .from('service_appointments')
      .select('*')
      .eq('id', id)
      .eq('business_id', auth.businessId)
      .maybeSingle();
    if (isMissingMigrationError(error)) {
      handleMigrationMissing(res);
      return;
    }
    appt = (data as Record<string, unknown>) || undefined;
  } else {
    appt = db
      .prepare('SELECT * FROM service_appointments WHERE id = ? AND business_id = ?')
      .get(id, auth.businessId) as Record<string, unknown> | undefined;
  }

  if (!appt || appt.appointment_type !== 'video_consultation') {
    res.status(404).json({ error: 'Video consultation not found.' });
    return;
  }

  // Automatically confirm/activate room when technician joins a pending/confirmed consultation
  const roomId = String(appt.meeting_room_id || `room-${id}`);
  if (appt.status === 'pending' || appt.status === 'confirmed') {
    const now = new Date().toISOString();
    if (req.supabase) {
      await req.supabase
        .from('service_appointments')
        .update({ status: 'in_progress', meeting_room_id: roomId, updated_at: now })
        .eq('id', id)
        .eq('business_id', auth.businessId);
    } else {
      db.prepare("UPDATE service_appointments SET status = 'in_progress', meeting_room_id = ?, updated_at = ? WHERE id = ?").run(
        roomId,
        now,
        id
      );
    }
  }

  const ticket = issueVideoRoomTicket({
    roomId,
    appointmentId: id,
    businessId: auth.businessId,
    role: 'technician',
    displayName: auth.fullName,
    recordingConsent: false,
  });

  const chatHistory = await loadVideoChatHistory(auth.businessId, id);

  res.json({
    roomId,
    appointmentCode: String(appt.appointment_code),
    ticket,
    wsPath: '/ws/video',
    role: 'technician',
    displayName: auth.fullName,
    recordingEnabled: false,
    recordingAllowed: false,
    appointment: {
      id,
      referenceCode: String(appt.appointment_code),
      customerName: String(appt.customer_name || ''),
      device: `${appt.device_brand || ''} ${appt.device_model || ''}`.trim(),
      date: String(appt.appointment_date || ''),
      time: String(appt.time_slot || ''),
    },
    chatHistory,
    customer: {
      name: String(appt.customer_name),
      phone: String(appt.customer_phone),
      deviceBrand: String(appt.device_brand),
      deviceModel: String(appt.device_model),
      problemCategory: String(appt.problem_category),
      problemDescription: String(appt.problem_description),
    },
    ...getVideoIceConfig(),
  });
});

// Download customer-uploaded photo/video attachment (Owner/Tech authorized)
router.get('/appointments/attachments/:fileId', requireAuth, requirePermission('manage_repairs'), async (req: AuthedRequest, res) => {
  const auth = req.auth!;
  const fileId = String(req.params.fileId);

  let row: { original_name: string; stored_name: string; mime_type: string } | undefined;
  if (req.supabase) {
    const { data } = await req.supabase
      .from('uploaded_files')
      .select('original_name, stored_name, mime_type')
      .eq('id', fileId)
      .eq('business_id', auth.businessId)
      .is('deleted_at', null)
      .maybeSingle();
    row = (data as typeof row) || undefined;
  } else {
    row = db
      .prepare('SELECT original_name, stored_name, mime_type FROM uploaded_files WHERE id = ? AND business_id = ? AND deleted_at IS NULL')
      .get(fileId, auth.businessId) as typeof row;
  }

  if (!row) {
    res.status(404).json({ error: 'Attachment not found.' });
    return;
  }

  let buf: Buffer | null = null;
  if (isSupabaseConfigured()) {
    buf = await downloadPrivateObjectFromSupabase(row.stored_name);
  } else {
    const dir = getLocalStorageDir();
    const localFile = path.resolve(dir, row.stored_name.replace(/\//g, '_'));
    if (localFile.startsWith(dir + path.sep) && fs.existsSync(localFile)) {
      buf = fs.readFileSync(localFile);
    }
  }

  if (!buf) {
    res.status(404).json({ error: 'Attachment file is missing from storage.' });
    return;
  }

  res.setHeader('Content-Type', row.mime_type);
  res.setHeader('Content-Disposition', `inline; filename="${row.original_name.replace(/"/g, '')}"`);
  res.send(buf);
});

// Shop Booking Settings (Working Hours, Slot Duration, Blocked Slots, Public Slug, Contact Info)
router.get('/appointments/settings', requireAuth, requirePermission('manage_repairs'), async (req: AuthedRequest, res) => {
  try {
    const settings = await ensureShopBookingSettings(req.auth!.businessId);
    res.json({ settings: formatSettingsForClient(settings) });
  } catch (err: unknown) {
    if ((err as { code?: string })?.code === 'MIGRATION_006_REQUIRED') {
      handleMigrationMissing(res);
      return;
    }
    res.status(500).json({ error: 'Unable to load booking settings.' });
  }
});

const dayHoursSchema = z.object({
  open: z.string().regex(/^\d{2}:\d{2}$/),
  close: z.string().regex(/^\d{2}:\d{2}$/),
  enabled: z.boolean(),
});

const updateBookingSettingsSchema = z.object({
  publicSlug: z.string().trim().min(3).max(60).regex(/^[a-z0-9-]+$/, 'Portal link slug may only contain lowercase letters, numbers, and hyphens.').optional(),
  portalEnabled: z.boolean().optional(),
  slotDurationMinutes: z.union([z.literal(15), z.literal(30), z.literal(45), z.literal(60)]).optional(),
  maxConcurrentBookings: z.coerce.number().int().min(1).max(10).optional(),
  workingHours: z
    .object({
      mon: dayHoursSchema,
      tue: dayHoursSchema,
      wed: dayHoursSchema,
      thu: dayHoursSchema,
      fri: dayHoursSchema,
      sat: dayHoursSchema,
      sun: dayHoursSchema,
    })
    .optional(),
  workingDays: z.array(z.enum(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'])).optional(),
  openTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  closeTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  blockedDates: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).max(200).optional(),
  blockedSlots: z
    .array(
      z.object({
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        timeSlot: z.string().max(10).optional(),
        reason: z.string().max(160).optional(),
      })
    )
    .max(200)
    .optional(),
  videoConsultationEnabled: z.boolean().optional(),
  contactPhone: z.string().trim().max(40).optional(),
  contactWhatsapp: z.string().trim().max(40).optional(),
  contactAddress: z.string().trim().max(300).optional(),
  welcomeMessage: z.string().trim().max(400).optional(),
  contactHoursNote: z.string().trim().max(400).optional(),
});

router.patch('/appointments/settings', requireAuth, requirePermission('manage_settings'), async (req: AuthedRequest, res) => {
  const parsed = updateBookingSettingsSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid booking settings.' });
    return;
  }

  const auth = req.auth!;
  const d = parsed.data;
  const now = new Date().toISOString();

  try {
    const current = await ensureShopBookingSettings(auth.businessId);
    let nextWorkingHours: WorkingHoursMap = d.workingHours ?? current.working_hours;
    if (!d.workingHours && (d.workingDays || d.openTime || d.closeTime)) {
      const activeDays = new Set(d.workingDays || (Object.keys(current.working_hours) as Array<keyof WorkingHoursMap>).filter((k) => current.working_hours[k].enabled));
      const open = d.openTime || '10:00';
      const close = d.closeTime || '19:00';
      const built = { ...current.working_hours };
      for (const key of ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const) {
        built[key] = { open, close, enabled: activeDays.has(key) };
      }
      nextWorkingHours = built;
    }

    const nextBlockedSlots: BlockedSlotItem[] =
      d.blockedSlots ??
      (d.blockedDates
        ? [
            ...current.blocked_slots.filter((b) => b.timeSlot && b.timeSlot !== 'ALL'),
            ...d.blockedDates.map((date) => ({ date, timeSlot: 'ALL', reason: 'Closed / Blocked' })),
          ]
        : current.blocked_slots);

    const next = {
      public_slug: d.publicSlug ? d.publicSlug.toLowerCase() : current.public_slug,
      portal_enabled: d.portalEnabled !== undefined ? d.portalEnabled : current.portal_enabled,
      slot_duration_minutes: d.slotDurationMinutes ?? current.slot_duration_minutes,
      max_concurrent_bookings: d.maxConcurrentBookings ?? current.max_concurrent_bookings,
      working_hours: nextWorkingHours,
      blocked_slots: nextBlockedSlots,
      contact_phone: d.contactPhone !== undefined ? d.contactPhone : current.contact_phone,
      contact_whatsapp: d.contactWhatsapp !== undefined ? d.contactWhatsapp : current.contact_whatsapp,
      contact_address: d.contactAddress !== undefined ? d.contactAddress : current.contact_address,
      welcome_message:
        d.welcomeMessage !== undefined
          ? d.welcomeMessage
          : d.contactHoursNote !== undefined
            ? d.contactHoursNote
            : current.welcome_message,
    };

    if (req.supabase) {
      const { error } = await req.supabase
        .from('shop_booking_settings')
        .update({
          public_slug: next.public_slug,
          portal_enabled: next.portal_enabled,
          slot_duration_minutes: next.slot_duration_minutes,
          max_concurrent_bookings: next.max_concurrent_bookings,
          working_hours_json: next.working_hours,
          blocked_slots_json: next.blocked_slots,
          contact_phone: next.contact_phone,
          contact_whatsapp: next.contact_whatsapp,
          contact_address: next.contact_address,
          welcome_message: next.welcome_message,
          updated_at: now,
        })
        .eq('business_id', auth.businessId);

      if (error) {
        if (error.message.toLowerCase().includes('unique') || error.code === '23505') {
          res.status(409).json({ error: 'That portal link slug is already in use by another shop.' });
          return;
        }
        res.status(500).json({ error: 'Unable to update booking settings.' });
        return;
      }
    } else {
      try {
        db.prepare(
          `UPDATE shop_booking_settings
           SET public_slug = ?, portal_enabled = ?, slot_duration_minutes = ?, max_concurrent_bookings = ?,
               working_hours_json = ?, blocked_slots_json = ?, contact_phone = ?, contact_whatsapp = ?,
               contact_address = ?, welcome_message = ?, updated_at = ?
           WHERE business_id = ?`
        ).run(
          next.public_slug,
          next.portal_enabled ? 1 : 0,
          next.slot_duration_minutes,
          next.max_concurrent_bookings,
          JSON.stringify(next.working_hours),
          JSON.stringify(next.blocked_slots),
          next.contact_phone,
          next.contact_whatsapp,
          next.contact_address,
          next.welcome_message,
          now,
          auth.businessId
        );
      } catch {
        res.status(409).json({ error: 'That portal link slug is already in use.' });
        return;
      }
    }

    res.json({ settings: formatSettingsForClient({ business_id: auth.businessId, ...next }) });
  } catch (err: unknown) {
    if ((err as { code?: string })?.code === 'MIGRATION_006_REQUIRED') {
      handleMigrationMissing(res);
      return;
    }
    res.status(500).json({ error: 'Unable to save booking settings.' });
  }
});

export default router;
