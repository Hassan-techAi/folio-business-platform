import type { SupabaseClient } from '@supabase/supabase-js';
import { db } from '../db.ts';
import { generateId } from '../security.ts';
import { toFlag, toNum } from './supabase.ts';

function upsertNotification(params: {
  businessId: string;
  type: 'payment_reminder' | 'overdue_payment' | 'low_stock' | 'sales_alert' | 'unusual_expense' | 'system';
  severity: 'info' | 'warning' | 'critical';
  title: string;
  message: string;
  entityType: string;
  entityId: string;
  dedupeKey: string;
}): void {
  const existing = db
    .prepare('SELECT id FROM notifications WHERE business_id = ? AND dedupe_key = ?')
    .get(params.businessId, params.dedupeKey);
  if (existing) return;

  db.prepare(
    `INSERT INTO notifications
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
    new Date().toISOString()
  );
}

async function upsertNotificationPg(
  supabase: SupabaseClient,
  params: {
    businessId: string;
    type: 'payment_reminder' | 'overdue_payment' | 'low_stock' | 'sales_alert' | 'unusual_expense' | 'system';
    severity: 'info' | 'warning' | 'critical';
    title: string;
    message: string;
    entityType: string;
    entityId: string;
    dedupeKey: string;
  }
): Promise<void> {
  const { data: existing } = await supabase
    .from('notifications')
    .select('id')
    .eq('business_id', params.businessId)
    .eq('dedupe_key', params.dedupeKey)
    .maybeSingle();
  if (existing) return;

  await supabase.from('notifications').insert({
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
    created_at: new Date().toISOString(),
  });
}

export async function evaluateBusinessAlertsPg(
  supabase: SupabaseClient,
  businessId: string,
  userId: string
): Promise<void> {
  const { data: prefs } = await supabase
    .from('notification_preferences')
    .select('overdue_alerts, low_stock_alerts, unusual_expense_alerts')
    .eq('business_id', businessId)
    .eq('user_id', userId)
    .maybeSingle();

  const today = new Date().toISOString().slice(0, 10);

  // 1. Overdue receivables alerts
  if (!prefs || toFlag(prefs.overdue_alerts) === 1) {
    const [{ data: recs }, { data: custs }] = await Promise.all([
      supabase
        .from('receivables')
        .select('id, customer_id, original_amount, amount_paid, due_date')
        .eq('business_id', businessId)
        .lt('due_date', today),
      supabase.from('customers').select('id, name').eq('business_id', businessId),
    ]);

    const custMap = new Map<string, string>((custs || []).map((c) => [String(c.id), String(c.name)]));
    for (const item of recs || []) {
      const remaining = Number((toNum(item.original_amount) - toNum(item.amount_paid)).toFixed(2));
      if (remaining <= 0.009) continue;
      const customerName = custMap.get(String(item.customer_id)) || 'Customer';
      await upsertNotificationPg(supabase, {
        businessId,
        type: 'overdue_payment',
        severity: 'critical',
        title: `Overdue payment: ${customerName}`,
        message: `Balance of ${remaining.toFixed(2)} was due on ${item.due_date}.`,
        entityType: 'receivable',
        entityId: String(item.id),
        dedupeKey: `overdue:${item.id}:${item.due_date}`,
      });
    }
  }

  // 2. Low-stock product alerts
  if (!prefs || toFlag(prefs.low_stock_alerts) === 1) {
    const { data: products } = await supabase
      .from('products')
      .select('id, name, sku, current_stock, min_stock_level, track_stock, unit')
      .eq('business_id', businessId)
      .eq('track_stock', true);

    for (const p of products || []) {
      const stock = toNum(p.current_stock);
      const minLevel = toNum(p.min_stock_level);
      if (stock > minLevel) continue;
      await upsertNotificationPg(supabase, {
        businessId,
        type: 'low_stock',
        severity: stock === 0 ? 'critical' : 'warning',
        title: stock === 0 ? `Out of stock: ${p.name}` : `Low stock: ${p.name}`,
        message: `${stock} ${p.unit} remaining (minimum level: ${minLevel} ${p.unit}, SKU ${p.sku}).`,
        entityType: 'product',
        entityId: String(p.id),
        dedupeKey: `low_stock:${p.id}:${stock}`,
      });
    }
  }

  // 3. Unusual expense alerts (only when >= 3 expenses exist and entry exceeds 2x average)
  if (!prefs || toFlag(prefs.unusual_expense_alerts) === 1) {
    const { data: expenses } = await supabase
      .from('expenses')
      .select('id, category, amount, expense_date')
      .eq('business_id', businessId)
      .order('expense_date', { ascending: false });

    const list = expenses || [];
    if (list.length >= 3) {
      const avg = list.reduce((acc, e) => acc + toNum(e.amount), 0) / list.length;
      if (avg > 0) {
        const spikes = list.filter((e) => toNum(e.amount) > avg * 2).slice(0, 5);
        for (const exp of spikes) {
          await upsertNotificationPg(supabase, {
            businessId,
            type: 'unusual_expense',
            severity: 'warning',
            title: `Unusual expense in ${exp.category}`,
            message: `Recorded ${toNum(exp.amount).toFixed(2)} on ${exp.expense_date}, more than 2x your average recorded expense (${avg.toFixed(2)}).`,
            entityType: 'expense',
            entityId: String(exp.id),
            dedupeKey: `unusual_expense:${exp.id}`,
          });
        }
      }
    }
  }
}

export function evaluateBusinessAlerts(businessId: string, userId: string): void {
  const prefs = db
    .prepare('SELECT * FROM notification_preferences WHERE business_id = ? AND user_id = ?')
    .get(businessId, userId) as
    | {
        overdue_alerts: number;
        low_stock_alerts: number;
        unusual_expense_alerts: number;
      }
    | undefined;

  const today = new Date().toISOString().slice(0, 10);

  // 1. Overdue receivables alerts
  if (!prefs || prefs.overdue_alerts === 1) {
    const overdue = db
      .prepare(
        `SELECT r.id, r.original_amount, r.amount_paid, r.due_date, c.name AS customer_name
         FROM receivables r
         INNER JOIN customers c ON c.id = r.customer_id
         WHERE r.business_id = ?
           AND (r.original_amount - r.amount_paid) > 0.009
           AND r.due_date < ?`
      )
      .all(businessId, today) as Array<{
      id: string;
      original_amount: number;
      amount_paid: number;
      due_date: string;
      customer_name: string;
    }>;

    for (const item of overdue) {
      const remaining = Number((item.original_amount - item.amount_paid).toFixed(2));
      upsertNotification({
        businessId,
        type: 'overdue_payment',
        severity: 'critical',
        title: `Overdue payment: ${item.customer_name}`,
        message: `Balance of ${remaining.toFixed(2)} was due on ${item.due_date}.`,
        entityType: 'receivable',
        entityId: item.id,
        dedupeKey: `overdue:${item.id}:${item.due_date}`,
      });
    }
  }

  // 2. Low-stock product alerts
  if (!prefs || prefs.low_stock_alerts === 1) {
    const lowStock = db
      .prepare(
        `SELECT id, name, sku, current_stock, min_stock_level, unit
         FROM products
         WHERE business_id = ? AND track_stock = 1 AND current_stock <= min_stock_level`
      )
      .all(businessId) as Array<{
      id: string;
      name: string;
      sku: string;
      current_stock: number;
      min_stock_level: number;
      unit: string;
    }>;

    for (const p of lowStock) {
      upsertNotification({
        businessId,
        type: 'low_stock',
        severity: p.current_stock === 0 ? 'critical' : 'warning',
        title: p.current_stock === 0 ? `Out of stock: ${p.name}` : `Low stock: ${p.name}`,
        message: `${p.current_stock} ${p.unit} remaining (minimum level: ${p.min_stock_level} ${p.unit}, SKU ${p.sku}).`,
        entityType: 'product',
        entityId: p.id,
        dedupeKey: `low_stock:${p.id}:${p.current_stock}`,
      });
    }
  }

  // 3. Unusual expense alerts (only when >= 3 expenses exist and latest exceeds 2x average)
  if (!prefs || prefs.unusual_expense_alerts === 1) {
    const stats = db
      .prepare(
        `SELECT COUNT(*) AS cnt, AVG(amount) AS avg_amount
         FROM expenses
         WHERE business_id = ?`
      )
      .get(businessId) as { cnt: number; avg_amount: number | null };

    if (stats.cnt >= 3 && stats.avg_amount && stats.avg_amount > 0) {
      const spikes = db
        .prepare(
          `SELECT id, category, amount, expense_date
           FROM expenses
           WHERE business_id = ? AND amount > ?
           ORDER BY expense_date DESC
           LIMIT 5`
        )
        .all(businessId, stats.avg_amount * 2) as Array<{
        id: string;
        category: string;
        amount: number;
        expense_date: string;
      }>;

      for (const exp of spikes) {
        upsertNotification({
          businessId,
          type: 'unusual_expense',
          severity: 'warning',
          title: `Unusual expense in ${exp.category}`,
          message: `Recorded ${exp.amount.toFixed(2)} on ${exp.expense_date}, more than 2x your average recorded expense (${stats.avg_amount.toFixed(2)}).`,
          entityType: 'expense',
          entityId: exp.id,
          dedupeKey: `unusual_expense:${exp.id}`,
        });
      }
    }
  }
}

export function getSmsGatewayStatus(): { configured: boolean; provider: string } {
  const provider = (process.env.SMS_PROVIDER || '').trim();
  const apiKey = (process.env.SMS_API_KEY || '').trim();
  if (provider && apiKey) {
    return { configured: true, provider };
  }
  return { configured: false, provider: 'unconfigured' };
}

export async function dispatchSmsReminderPg(
  supabase: SupabaseClient,
  params: {
    businessId: string;
    customerId: string | null;
    phone: string;
    message: string;
  }
): Promise<{ id: string; status: 'not_configured' | 'queued'; detail: string }> {
  const gateway = getSmsGatewayStatus();
  const id = generateId();
  const now = new Date().toISOString();

  if (!gateway.configured) {
    const detail = 'SMS gateway credentials (SMS_PROVIDER and SMS_API_KEY) are not configured on the server.';
    await supabase.from('sms_logs').insert({
      id,
      business_id: params.businessId,
      customer_id: params.customerId,
      phone: params.phone,
      message: params.message,
      provider: 'unconfigured',
      status: 'not_configured',
      error_message: detail,
      created_at: now,
    });
    return { id, status: 'not_configured', detail };
  }

  await supabase.from('sms_logs').insert({
    id,
    business_id: params.businessId,
    customer_id: params.customerId,
    phone: params.phone,
    message: params.message,
    provider: gateway.provider,
    status: 'queued',
    error_message: '',
    created_at: now,
  });

  return { id, status: 'queued', detail: `Queued via ${gateway.provider}.` };
}

export function dispatchSmsReminder(params: {
  businessId: string;
  customerId: string | null;
  phone: string;
  message: string;
}): { id: string; status: 'not_configured' | 'queued'; detail: string } {
  const gateway = getSmsGatewayStatus();
  const id = generateId();
  const now = new Date().toISOString();

  if (!gateway.configured) {
    const detail = 'SMS gateway credentials (SMS_PROVIDER and SMS_API_KEY) are not configured on the server.';
    db.prepare(
      `INSERT INTO sms_logs (id, business_id, customer_id, phone, message, provider, status, error_message, created_at)
       VALUES (?, ?, ?, ?, ?, 'unconfigured', 'not_configured', ?, ?)`
    ).run(id, params.businessId, params.customerId, params.phone, params.message, detail, now);
    return { id, status: 'not_configured', detail };
  }

  db.prepare(
    `INSERT INTO sms_logs (id, business_id, customer_id, phone, message, provider, status, error_message, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'queued', '', ?)`
  ).run(id, params.businessId, params.customerId, params.phone, params.message, gateway.provider, now);

  return { id, status: 'queued', detail: `Queued via ${gateway.provider}.` };
}
