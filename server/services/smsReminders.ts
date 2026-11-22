import type { SupabaseClient } from '@supabase/supabase-js';
import { db, runTransaction } from '../db.ts';
import { generateId } from '../security.ts';
import { toFlag, toNum } from './supabase.ts';

export interface SmsGatewayConfiguration {
  liveEnabled: boolean;
  configured: boolean;
  liveApproved: boolean;
  mode: 'test_demo' | 'live';
  provider: string;
  senderIdConfigured: boolean;
  dltConfigured: boolean;
  notice: string;
}

export function getSmsAdapterConfig(): SmsGatewayConfiguration {
  const provider = (process.env.SMS_PROVIDER || '').trim();
  const apiKey = (process.env.SMS_API_KEY || '').trim();
  const senderId = (process.env.SMS_SENDER_ID || '').trim();
  const dltEntityId = (process.env.SMS_DLT_ENTITY_ID || '').trim();
  const dltTemplateId = (process.env.SMS_DLT_TEMPLATE_ID || '').trim();
  const configured = Boolean(provider && apiKey);
  const liveApproved = process.env.SMS_LIVE_APPROVED === 'true';

  const liveEnabled = Boolean(configured && liveApproved);

  return {
    liveEnabled,
    configured,
    liveApproved,
    mode: liveEnabled ? 'live' : 'test_demo',
    provider: liveEnabled ? provider : 'test_demo_adapter',
    senderIdConfigured: Boolean(senderId),
    dltConfigured: Boolean(dltEntityId && dltTemplateId),
    notice: liveEnabled
      ? `Live SMS gateway active via ${provider}.`
      : 'Demo / Test Mode active: No paid SMS gateway is configured or approved. Scheduled reminders are logged in test mode and never falsely marked as delivered.',
  };
}

function formatAmountWithSymbol(amount: number, currency: string): string {
  const symbols: Record<string, string> = {
    INR: '₹',
    USD: '$',
    EUR: '€',
    GBP: '£',
    AED: 'AED ',
    PKR: 'PKR ',
    SAR: 'SAR ',
  };
  const prefix = symbols[currency.toUpperCase()] ?? `${currency.toUpperCase()} `;
  return `${prefix}${amount.toLocaleString('en-IN', {
    minimumFractionDigits: amount % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
}

export function buildPaymentReminderMessage(params: {
  customerName: string;
  amount: number;
  currency: string;
  dueDate: string;
  isFollowup: boolean;
}): string {
  const formattedAmt = formatAmountWithSymbol(params.amount, params.currency);
  const today = new Date().toISOString().slice(0, 10);
  if (!params.isFollowup && params.dueDate === today) {
    return `Dear ${params.customerName}, this is a reminder that your payment of ${formattedAmt} is due today. Kindly complete your payment. Thank you.`;
  }
  if (params.isFollowup) {
    return `Dear ${params.customerName}, this is a follow-up reminder that your payment of ${formattedAmt} (due ${params.dueDate}) remains pending. Kindly complete your payment. Thank you.`;
  }
  return `Dear ${params.customerName}, this is a reminder that your payment of ${formattedAmt} is due on ${params.dueDate}. Kindly complete your payment. Thank you.`;
}

function addDaysIso(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

// ===========================================================
// Supabase PostgreSQL (User-Scoped RLS) Implementations
// ===========================================================

export async function scheduleReceivableReminderPg(
  supabase: SupabaseClient,
  params: { businessId: string; receivableId: string }
): Promise<{ scheduled: boolean; reminderId?: string; reason?: string }> {
  const { data: rec } = await supabase
    .from('receivables')
    .select('id, customer_id, original_amount, amount_paid, due_date, sms_reminder_enabled, reminder_paused')
    .eq('id', params.receivableId)
    .eq('business_id', params.businessId)
    .maybeSingle();

  if (!rec) return { scheduled: false, reason: 'Receivable not found.' };
  if (toFlag(rec.sms_reminder_enabled) !== 1) return { scheduled: false, reason: 'Reminders disabled for this receivable.' };
  if (toFlag(rec.reminder_paused) === 1) return { scheduled: false, reason: 'Reminders are paused.' };

  const [{ data: cust }, { data: biz }] = await Promise.all([
    supabase
      .from('customers')
      .select('id, name, phone, sms_consent, sms_opted_out')
      .eq('id', rec.customer_id)
      .eq('business_id', params.businessId)
      .maybeSingle(),
    supabase
      .from('businesses')
      .select('currency, dlt_template_id')
      .eq('id', params.businessId)
      .maybeSingle(),
  ]);

  if (!cust) return { scheduled: false, reason: 'Customer not found.' };
  if (toFlag(cust.sms_consent) !== 1) return { scheduled: false, reason: 'Customer has not consented to SMS reminders.' };
  if (toFlag(cust.sms_opted_out) === 1) return { scheduled: false, reason: 'Customer has opted out of SMS reminders.' };

  const remaining = Number((toNum(rec.original_amount) - toNum(rec.amount_paid)).toFixed(2));
  if (remaining <= 0.009) {
    return { scheduled: false, reason: 'Receivable is already settled.' };
  }

  const dedupeKey = `rec:${rec.id}:due:${rec.due_date}`;
  const { data: existing } = await supabase
    .from('sms_reminders')
    .select('id')
    .eq('business_id', params.businessId)
    .eq('dedupe_key', dedupeKey)
    .maybeSingle();

  if (existing) {
    return { scheduled: false, reminderId: String(existing.id), reason: 'Reminder already scheduled (deduplicated).' };
  }

  const id = generateId();
  const now = new Date().toISOString();
  const messageBody = buildPaymentReminderMessage({
    customerName: String(cust.name),
    amount: remaining,
    currency: String(biz?.currency || 'USD'),
    dueDate: String(rec.due_date),
    isFollowup: false,
  });

  const { error } = await supabase.from('sms_reminders').insert({
    id,
    business_id: params.businessId,
    customer_id: rec.customer_id,
    receivable_id: rec.id,
    phone: String(cust.phone),
    scheduled_date: String(rec.due_date),
    reminder_type: 'due_date',
    followup_number: 0,
    dlt_template_id: String(biz?.dlt_template_id || process.env.SMS_DLT_TEMPLATE_ID || ''),
    message_body: messageBody,
    status: 'scheduled',
    retry_count: 0,
    max_retries: 3,
    dedupe_key: dedupeKey,
    cancelled_reason: '',
    created_at: now,
    updated_at: now,
  });

  if (error) {
    return { scheduled: false, reason: error.message };
  }
  return { scheduled: true, reminderId: id };
}

export async function cancelRemindersForReceivablePg(
  supabase: SupabaseClient,
  businessId: string,
  receivableId: string,
  reason: string
): Promise<number> {
  const now = new Date().toISOString();
  const { data } = await supabase
    .from('sms_reminders')
    .update({ status: 'cancelled', cancelled_reason: reason, updated_at: now })
    .eq('business_id', businessId)
    .eq('receivable_id', receivableId)
    .in('status', ['scheduled', 'paused'])
    .select('id');
  return Array.isArray(data) ? data.length : 0;
}

export async function processDuePaymentRemindersPg(
  supabase: SupabaseClient,
  options: { businessId: string; referenceDate?: string }
): Promise<{
  processed: number;
  testModeLogged: number;
  sent: number;
  cancelled: number;
  skipped: number;
  followupsScheduled: number;
  mode: 'test_demo' | 'live';
}> {
  const adapter = getSmsAdapterConfig();
  const today = options.referenceDate || new Date().toISOString().slice(0, 10);

  const [{ data: reminders }, { data: recs }, { data: custs }, { data: biz }] = await Promise.all([
    supabase
      .from('sms_reminders')
      .select('*')
      .eq('business_id', options.businessId)
      .eq('status', 'scheduled')
      .lte('scheduled_date', today)
      .order('scheduled_date', { ascending: true })
      .limit(100),
    supabase.from('receivables').select('*').eq('business_id', options.businessId),
    supabase.from('customers').select('id, name, sms_consent, sms_opted_out').eq('business_id', options.businessId),
    supabase
      .from('businesses')
      .select('currency, sms_sender_id, dlt_template_id, is_demo')
      .eq('id', options.businessId)
      .maybeSingle(),
  ]);

  const recMap = new Map<string, Record<string, unknown>>((recs || []).map((r) => [String(r.id), r]));
  const custMap = new Map<string, Record<string, unknown>>((custs || []).map((c) => [String(c.id), c]));

  let processed = 0;
  let testModeLogged = 0;
  let sent = 0;
  let cancelled = 0;
  let skipped = 0;
  let followupsScheduled = 0;

  for (const row of reminders || []) {
    if (toNum(row.retry_count) >= toNum(row.max_retries, 3)) continue;
    const rec = recMap.get(String(row.receivable_id));
    const cust = custMap.get(String(row.customer_id));
    if (!rec || !cust) continue;

    const now = new Date().toISOString();
    const remaining = Number((toNum(rec.original_amount) - toNum(rec.amount_paid)).toFixed(2));

    if (remaining <= 0.009) {
      await cancelRemindersForReceivablePg(supabase, options.businessId, String(row.receivable_id), 'Balance paid in full');
      cancelled += 1;
      continue;
    }
    if (toFlag(rec.reminder_paused) === 1) {
      await supabase
        .from('sms_reminders')
        .update({ status: 'paused', updated_at: now })
        .eq('id', row.id)
        .eq('business_id', options.businessId);
      skipped += 1;
      continue;
    }
    if (toFlag(cust.sms_consent) !== 1 || toFlag(cust.sms_opted_out) === 1) {
      await supabase
        .from('sms_reminders')
        .update({
          status: 'cancelled',
          cancelled_reason: 'Customer consent withdrawn or opted out',
          updated_at: now,
        })
        .eq('id', row.id)
        .eq('business_id', options.businessId);
      cancelled += 1;
      continue;
    }

    const followupNum = toNum(row.followup_number);
    const message = buildPaymentReminderMessage({
      customerName: String(cust.name),
      amount: remaining,
      currency: String(biz?.currency || 'USD'),
      dueDate: String(rec.due_date),
      isFollowup: followupNum > 0,
    });

    const senderId = String(biz?.sms_sender_id || process.env.SMS_SENDER_ID || '');
    const dltTemplateId = String(row.dlt_template_id || biz?.dlt_template_id || process.env.SMS_DLT_TEMPLATE_ID || '');
    const isDemo = toFlag(biz?.is_demo) === 1;

    if (!adapter.liveEnabled || isDemo) {
      const demoReason = isDemo
        ? 'Demo Workspace: real SMS sending is permanently disabled for demo data.'
        : 'Demo/Test Mode: no live SMS gateway configured or approved.';

      await supabase
        .from('sms_reminders')
        .update({ status: 'test_mode', message_body: message, last_attempt_at: now, updated_at: now })
        .eq('id', row.id)
        .eq('business_id', options.businessId);

      await supabase.from('sms_delivery_logs').insert({
        id: generateId(),
        business_id: options.businessId,
        reminder_id: row.id,
        customer_id: row.customer_id,
        phone: String(row.phone),
        message,
        provider: 'test_demo_adapter',
        mode: 'test_demo',
        sender_id: senderId,
        dlt_template_id: dltTemplateId,
        provider_message_id: '',
        status: 'test_mode_logged',
        error_message: demoReason,
        created_at: now,
      });
      testModeLogged += 1;
    } else {
      await supabase
        .from('sms_reminders')
        .update({ status: 'sent', message_body: message, last_attempt_at: now, updated_at: now })
        .eq('id', row.id)
        .eq('business_id', options.businessId);

      await supabase.from('sms_delivery_logs').insert({
        id: generateId(),
        business_id: options.businessId,
        reminder_id: row.id,
        customer_id: row.customer_id,
        phone: String(row.phone),
        message,
        provider: adapter.provider,
        mode: 'live',
        sender_id: senderId,
        dlt_template_id: dltTemplateId,
        provider_message_id: '',
        status: 'queued',
        error_message: '',
        created_at: now,
      });
      sent += 1;
    }

    processed += 1;

    const nextFollowupNum = followupNum + 1;
    const maxFollowups = toNum(rec.max_followups, 3);
    if (nextFollowupNum <= maxFollowups) {
      const nextDate = addDaysIso(String(row.scheduled_date), Math.max(1, toNum(rec.followup_interval_days, 3)));
      const nextDedupe = `rec:${row.receivable_id}:followup:${nextFollowupNum}`;
      const { data: dup } = await supabase
        .from('sms_reminders')
        .select('id')
        .eq('business_id', options.businessId)
        .eq('dedupe_key', nextDedupe)
        .maybeSingle();

      if (!dup) {
        const nextMsg = buildPaymentReminderMessage({
          customerName: String(cust.name),
          amount: remaining,
          currency: String(biz?.currency || 'USD'),
          dueDate: String(rec.due_date),
          isFollowup: true,
        });
        await supabase.from('sms_reminders').insert({
          id: generateId(),
          business_id: options.businessId,
          customer_id: row.customer_id,
          receivable_id: row.receivable_id,
          phone: String(row.phone),
          scheduled_date: nextDate,
          reminder_type: 'followup',
          followup_number: nextFollowupNum,
          dlt_template_id: dltTemplateId,
          message_body: nextMsg,
          status: 'scheduled',
          retry_count: 0,
          max_retries: 3,
          dedupe_key: nextDedupe,
          cancelled_reason: '',
          created_at: now,
          updated_at: now,
        });
        followupsScheduled += 1;
      }
    }
  }

  return { processed, testModeLogged, sent, cancelled, skipped, followupsScheduled, mode: adapter.mode };
}

// ===========================================================
// Local SQLite fallback functions (used in offline test mode)
// ===========================================================

export function scheduleReceivableReminder(params: {
  businessId: string;
  receivableId: string;
}): { scheduled: boolean; reminderId?: string; reason?: string } {
  const rec = db
    .prepare(
      `SELECT r.id, r.customer_id, r.original_amount, r.amount_paid, r.due_date,
              r.sms_reminder_enabled, r.reminder_paused,
              c.name AS customer_name, c.phone, c.sms_consent, c.sms_opted_out,
              b.currency, b.dlt_template_id
       FROM receivables r
       INNER JOIN customers c ON c.id = r.customer_id
       INNER JOIN businesses b ON b.id = r.business_id
       WHERE r.id = ? AND r.business_id = ?`
    )
    .get(params.receivableId, params.businessId) as
    | {
        id: string;
        customer_id: string;
        original_amount: number;
        amount_paid: number;
        due_date: string;
        sms_reminder_enabled: number;
        reminder_paused: number;
        customer_name: string;
        phone: string;
        sms_consent: number;
        sms_opted_out: number;
        currency: string;
        dlt_template_id: string;
      }
    | undefined;

  if (!rec) return { scheduled: false, reason: 'Receivable not found.' };
  if (rec.sms_reminder_enabled !== 1) return { scheduled: false, reason: 'Reminders disabled for this receivable.' };
  if (rec.reminder_paused === 1) return { scheduled: false, reason: 'Reminders are paused.' };
  if (rec.sms_consent !== 1) return { scheduled: false, reason: 'Customer has not consented to SMS reminders.' };
  if (rec.sms_opted_out === 1) return { scheduled: false, reason: 'Customer has opted out of SMS reminders.' };

  const remaining = Number((rec.original_amount - rec.amount_paid).toFixed(2));
  if (remaining <= 0.009) {
    return { scheduled: false, reason: 'Receivable is already settled.' };
  }

  const dedupeKey = `rec:${rec.id}:due:${rec.due_date}`;
  const existing = db
    .prepare('SELECT id FROM sms_reminders WHERE business_id = ? AND dedupe_key = ?')
    .get(params.businessId, dedupeKey) as { id: string } | undefined;

  if (existing) {
    return { scheduled: false, reminderId: existing.id, reason: 'Reminder already scheduled (deduplicated).' };
  }

  const id = generateId();
  const now = new Date().toISOString();
  const messageBody = buildPaymentReminderMessage({
    customerName: rec.customer_name,
    amount: remaining,
    currency: rec.currency,
    dueDate: rec.due_date,
    isFollowup: false,
  });

  db.prepare(
    `INSERT INTO sms_reminders
      (id, business_id, customer_id, receivable_id, phone, scheduled_date, reminder_type, followup_number, dlt_template_id, message_body, status, retry_count, max_retries, dedupe_key, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'due_date', 0, ?, ?, 'scheduled', 0, 3, ?, ?, ?)`
  ).run(
    id,
    params.businessId,
    rec.customer_id,
    rec.id,
    rec.phone,
    rec.due_date,
    rec.dlt_template_id || process.env.SMS_DLT_TEMPLATE_ID || '',
    messageBody,
    dedupeKey,
    now,
    now
  );

  return { scheduled: true, reminderId: id };
}

export function cancelRemindersForReceivable(
  businessId: string,
  receivableId: string,
  reason: string
): number {
  const now = new Date().toISOString();
  const result = db
    .prepare(
      `UPDATE sms_reminders
       SET status = 'cancelled', cancelled_reason = ?, updated_at = ?
       WHERE business_id = ? AND receivable_id = ? AND status IN ('scheduled', 'paused')`
    )
    .run(reason, now, businessId, receivableId);
  return Number(result.changes || 0);
}

export function processDuePaymentReminders(options?: {
  businessId?: string;
  referenceDate?: string;
}): {
  processed: number;
  testModeLogged: number;
  sent: number;
  cancelled: number;
  skipped: number;
  followupsScheduled: number;
  mode: 'test_demo' | 'live';
} {
  const adapter = getSmsAdapterConfig();
  const today = options?.referenceDate || new Date().toISOString().slice(0, 10);

  let sql = `
    SELECT sr.*, r.original_amount, r.amount_paid, r.due_date, r.reminder_paused,
           r.followup_interval_days, r.max_followups,
           c.name AS customer_name, c.sms_consent, c.sms_opted_out,
           b.currency, b.sms_sender_id, b.dlt_template_id AS biz_dlt_template_id, b.is_demo
    FROM sms_reminders sr
    INNER JOIN receivables r ON r.id = sr.receivable_id
    INNER JOIN customers c ON c.id = sr.customer_id
    INNER JOIN businesses b ON b.id = sr.business_id
    WHERE sr.status = 'scheduled'
      AND sr.scheduled_date <= ?
      AND sr.retry_count < sr.max_retries
  `;
  const params: Array<string> = [today];
  if (options?.businessId) {
    sql += ' AND sr.business_id = ?';
    params.push(options.businessId);
  }
  sql += ' ORDER BY sr.scheduled_date ASC LIMIT 100';

  const dueRows = db.prepare(sql).all(...params) as Array<{
    id: string;
    business_id: string;
    customer_id: string;
    receivable_id: string;
    phone: string;
    scheduled_date: string;
    reminder_type: string;
    followup_number: number;
    dlt_template_id: string;
    message_body: string;
    retry_count: number;
    max_retries: number;
    original_amount: number;
    amount_paid: number;
    due_date: string;
    reminder_paused: number;
    followup_interval_days: number;
    max_followups: number;
    customer_name: string;
    sms_consent: number;
    sms_opted_out: number;
    currency: string;
    sms_sender_id: string;
    biz_dlt_template_id: string;
    is_demo: number;
  }>;

  let processed = 0;
  let testModeLogged = 0;
  let sent = 0;
  let cancelled = 0;
  let skipped = 0;
  let followupsScheduled = 0;

  for (const row of dueRows) {
    const now = new Date().toISOString();
    const remaining = Number((row.original_amount - row.amount_paid).toFixed(2));

    if (remaining <= 0.009) {
      cancelRemindersForReceivable(row.business_id, row.receivable_id, 'Balance paid in full');
      cancelled += 1;
      continue;
    }
    if (row.reminder_paused === 1) {
      db.prepare("UPDATE sms_reminders SET status = 'paused', updated_at = ? WHERE id = ?").run(now, row.id);
      skipped += 1;
      continue;
    }
    if (row.sms_consent !== 1 || row.sms_opted_out === 1) {
      db.prepare(
        "UPDATE sms_reminders SET status = 'cancelled', cancelled_reason = 'Customer consent withdrawn or opted out', updated_at = ? WHERE id = ?"
      ).run(now, row.id);
      cancelled += 1;
      continue;
    }

    const message = buildPaymentReminderMessage({
      customerName: row.customer_name,
      amount: remaining,
      currency: row.currency,
      dueDate: row.due_date,
      isFollowup: row.followup_number > 0,
    });

    const senderId = row.sms_sender_id || process.env.SMS_SENDER_ID || '';
    const dltTemplateId = row.dlt_template_id || row.biz_dlt_template_id || process.env.SMS_DLT_TEMPLATE_ID || '';

    runTransaction(() => {
      if (!adapter.liveEnabled || row.is_demo === 1) {
        const demoReason =
          row.is_demo === 1
            ? 'Demo Workspace: real SMS sending is permanently disabled for demo data.'
            : 'Demo/Test Mode: no live SMS gateway configured or approved.';
        db.prepare(
          `UPDATE sms_reminders
           SET status = 'test_mode', message_body = ?, last_attempt_at = ?, updated_at = ?
           WHERE id = ?`
        ).run(message, now, now, row.id);

        db.prepare(
          `INSERT INTO sms_delivery_logs
            (id, business_id, reminder_id, customer_id, phone, message, provider, mode, sender_id, dlt_template_id, provider_message_id, status, error_message, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'test_demo_adapter', 'test_demo', ?, ?, '', 'test_mode_logged', ?, ?)`
        ).run(
          generateId(),
          row.business_id,
          row.id,
          row.customer_id,
          row.phone,
          message,
          senderId,
          dltTemplateId,
          demoReason,
          now
        );
        testModeLogged += 1;
      } else {
        db.prepare(
          `UPDATE sms_reminders
           SET status = 'sent', message_body = ?, last_attempt_at = ?, updated_at = ?
           WHERE id = ?`
        ).run(message, now, now, row.id);

        db.prepare(
          `INSERT INTO sms_delivery_logs
            (id, business_id, reminder_id, customer_id, phone, message, provider, mode, sender_id, dlt_template_id, provider_message_id, status, error_message, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'live', ?, ?, '', 'queued', '', ?)`
        ).run(
          generateId(),
          row.business_id,
          row.id,
          row.customer_id,
          row.phone,
          message,
          adapter.provider,
          senderId,
          dltTemplateId,
          now
        );
        sent += 1;
      }

      processed += 1;

      const nextFollowupNum = row.followup_number + 1;
      if (nextFollowupNum <= row.max_followups) {
        const nextDate = addDaysIso(row.scheduled_date, Math.max(1, row.followup_interval_days));
        const nextDedupe = `rec:${row.receivable_id}:followup:${nextFollowupNum}`;
        const dup = db
          .prepare('SELECT id FROM sms_reminders WHERE business_id = ? AND dedupe_key = ?')
          .get(row.business_id, nextDedupe);

        if (!dup) {
          const nextMsg = buildPaymentReminderMessage({
            customerName: row.customer_name,
            amount: remaining,
            currency: row.currency,
            dueDate: row.due_date,
            isFollowup: true,
          });
          db.prepare(
            `INSERT INTO sms_reminders
              (id, business_id, customer_id, receivable_id, phone, scheduled_date, reminder_type, followup_number, dlt_template_id, message_body, status, retry_count, max_retries, dedupe_key, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, 'followup', ?, ?, ?, 'scheduled', 0, 3, ?, ?, ?)`
          ).run(
            generateId(),
            row.business_id,
            row.customer_id,
            row.receivable_id,
            row.phone,
            nextDate,
            nextFollowupNum,
            dltTemplateId,
            nextMsg,
            nextDedupe,
            now,
            now
          );
          followupsScheduled += 1;
        }
      }
    });
  }

  return { processed, testModeLogged, sent, cancelled, skipped, followupsScheduled, mode: adapter.mode };
}
