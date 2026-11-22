import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db.ts';
import {
  getClientIp,
  recordAuditLog,
  requireAuth,
  requirePermission,
  type AuthedRequest,
} from '../middleware.ts';
import {
  cancelRemindersForReceivable,
  cancelRemindersForReceivablePg,
  getSmsAdapterConfig,
  processDuePaymentReminders,
  processDuePaymentRemindersPg,
  scheduleReceivableReminder,
  scheduleReceivableReminderPg,
} from '../services/smsReminders.ts';
import { createRateLimiter } from '../securityControls.ts';
import { generateId, hasPermission } from '../security.ts';
import { loadProfileNameMap, toFlag, toNum } from '../services/supabase.ts';

const router = Router();
router.use(requireAuth);

const reminderTriggerLimiter = createRateLimiter({
  name: 'sms_reminder_trigger',
  maxRequests: 25,
  windowMs: 15 * 60 * 1000,
});

// List scheduled/historical SMS payment reminders & delivery logs
router.get('/reminders', async (req: AuthedRequest, res) => {
  const { businessId } = req.auth!;

  if (req.supabase) {
    const [{ data: remRows }, { data: logRows }, { data: custRows }, { data: recRows }, { data: bizConfig }] =
      await Promise.all([
        req.supabase
          .from('sms_reminders')
          .select('*')
          .eq('business_id', businessId)
          .order('scheduled_date', { ascending: true })
          .order('created_at', { ascending: false })
          .limit(150),
        req.supabase
          .from('sms_delivery_logs')
          .select('*')
          .eq('business_id', businessId)
          .order('created_at', { ascending: false })
          .limit(150),
        req.supabase
          .from('customers')
          .select('id, name, sms_consent, sms_opted_out')
          .eq('business_id', businessId),
        req.supabase
          .from('receivables')
          .select('id, original_amount, amount_paid, due_date')
          .eq('business_id', businessId),
        req.supabase
          .from('businesses')
          .select('sms_sender_id, dlt_entity_id, dlt_template_id, reminder_followup_days, reminder_max_followups')
          .eq('id', businessId)
          .maybeSingle(),
      ]);

    const custMap = new Map<string, Record<string, unknown>>((custRows || []).map((c) => [String(c.id), c]));
    const recMap = new Map<string, Record<string, unknown>>((recRows || []).map((r) => [String(r.id), r]));

    const reminders = (remRows || []).map((sr) => {
      const c = custMap.get(String(sr.customer_id));
      const r = recMap.get(String(sr.receivable_id));
      const orig = toNum(r?.original_amount);
      const paid = toNum(r?.amount_paid);
      return {
        ...sr,
        customer_name: c?.name || 'Customer',
        sms_consent: toFlag(c?.sms_consent),
        sms_opted_out: toFlag(c?.sms_opted_out),
        original_amount: orig,
        amount_paid: paid,
        due_date: r?.due_date || sr.scheduled_date,
        remaining_balance: Number(Math.max(0, orig - paid).toFixed(2)),
      };
    });

    const deliveryLogs = (logRows || []).map((dl) => {
      const c = dl.customer_id ? custMap.get(String(dl.customer_id)) : undefined;
      return {
        ...dl,
        message_body: dl.message,
        customer_name: c?.name || null,
      };
    });

    res.json({
      gateway: getSmsAdapterConfig(),
      businessSmsConfig: bizConfig || null,
      reminders,
      deliveryLogs,
    });
    return;
  }

  const reminders = db
    .prepare(
      `SELECT sr.*, c.name AS customer_name, c.sms_consent, c.sms_opted_out,
              r.original_amount, r.amount_paid, r.due_date,
              ROUND(r.original_amount - r.amount_paid, 2) AS remaining_balance
       FROM sms_reminders sr
       INNER JOIN customers c ON c.id = sr.customer_id
       INNER JOIN receivables r ON r.id = sr.receivable_id
       WHERE sr.business_id = ?
       ORDER BY sr.scheduled_date ASC, sr.created_at DESC
       LIMIT 150`
    )
    .all(businessId);

  const deliveryLogs = db
    .prepare(
      `SELECT dl.*, dl.message AS message_body, c.name AS customer_name
       FROM sms_delivery_logs dl
       LEFT JOIN customers c ON c.id = dl.customer_id
       WHERE dl.business_id = ?
       ORDER BY dl.created_at DESC
       LIMIT 150`
    )
    .all(businessId);

  const bizConfig = db
    .prepare(
      `SELECT sms_sender_id, dlt_entity_id, dlt_template_id, reminder_followup_days, reminder_max_followups
       FROM businesses WHERE id = ?`
    )
    .get(businessId);

  res.json({
    gateway: getSmsAdapterConfig(),
    businessSmsConfig: bizConfig,
    reminders,
    deliveryLogs,
  });
});

// Schedule a reminder for an existing receivable
router.post('/reminders/schedule', reminderTriggerLimiter, requirePermission('manage_notifications'), async (req: AuthedRequest, res) => {
  const parsed = z.object({ receivableId: z.string().min(1) }).safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Select a receivable to schedule a reminder.' });
    return;
  }

  const { businessId, userId } = req.auth!;

  if (req.supabase) {
    const { data: rec } = await req.supabase
      .from('receivables')
      .select('id')
      .eq('id', parsed.data.receivableId)
      .eq('business_id', businessId)
      .maybeSingle();
    if (!rec) {
      res.status(404).json({ error: 'Receivable not found.' });
      return;
    }

    await req.supabase
      .from('receivables')
      .update({ sms_reminder_enabled: true, reminder_paused: false, updated_at: new Date().toISOString() })
      .eq('id', parsed.data.receivableId)
      .eq('business_id', businessId);

    const result = await scheduleReceivableReminderPg(req.supabase, {
      businessId,
      receivableId: parsed.data.receivableId,
    });

    if (!result.scheduled && !result.reminderId) {
      res.status(400).json({ error: result.reason || 'Reminder could not be scheduled.' });
      return;
    }

    recordAuditLog({
      businessId,
      userId,
      action: 'sms_reminder.scheduled',
      entityType: 'receivable',
      entityId: parsed.data.receivableId,
      details: result,
      ipAddress: getClientIp(req),
      supabase: req.supabase,
    });

    res.json(result);
    return;
  }

  const rec = db
    .prepare('SELECT id FROM receivables WHERE id = ? AND business_id = ?')
    .get(parsed.data.receivableId, businessId);
  if (!rec) {
    res.status(404).json({ error: 'Receivable not found.' });
    return;
  }

  db.prepare('UPDATE receivables SET sms_reminder_enabled = 1, reminder_paused = 0 WHERE id = ? AND business_id = ?').run(
    parsed.data.receivableId,
    businessId
  );

  const result = scheduleReceivableReminder({
    businessId,
    receivableId: parsed.data.receivableId,
  });

  if (!result.scheduled && !result.reminderId) {
    res.status(400).json({ error: result.reason || 'Reminder could not be scheduled.' });
    return;
  }

  recordAuditLog({
    businessId,
    userId,
    action: 'sms_reminder.scheduled',
    entityType: 'receivable',
    entityId: parsed.data.receivableId,
    details: result,
    ipAddress: getClientIp(req),
  });

  res.json(result);
});

// Pause, resume, or cancel an individual reminder
router.patch('/reminders/:id', requirePermission('manage_notifications'), async (req: AuthedRequest, res) => {
  const parsed = z
    .object({ action: z.enum(['pause', 'resume', 'cancel']) })
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid reminder action.' });
    return;
  }

  const { businessId, userId } = req.auth!;
  const now = new Date().toISOString();

  if (req.supabase) {
    const { data: row } = await req.supabase
      .from('sms_reminders')
      .select('id, receivable_id, status')
      .eq('id', req.params.id)
      .eq('business_id', businessId)
      .maybeSingle();

    if (!row) {
      res.status(404).json({ error: 'Reminder not found.' });
      return;
    }

    if (parsed.data.action === 'pause') {
      await req.supabase
        .from('sms_reminders')
        .update({ status: 'paused', updated_at: now })
        .eq('id', row.id)
        .eq('business_id', businessId);
      await req.supabase
        .from('receivables')
        .update({ reminder_paused: true, updated_at: now })
        .eq('id', row.receivable_id)
        .eq('business_id', businessId);
    } else if (parsed.data.action === 'resume') {
      await req.supabase
        .from('sms_reminders')
        .update({ status: 'scheduled', updated_at: now })
        .eq('id', row.id)
        .eq('business_id', businessId);
      await req.supabase
        .from('receivables')
        .update({ reminder_paused: false, updated_at: now })
        .eq('id', row.receivable_id)
        .eq('business_id', businessId);
    } else {
      await cancelRemindersForReceivablePg(
        req.supabase,
        businessId,
        String(row.receivable_id),
        'Cancelled by authorized user'
      );
    }

    recordAuditLog({
      businessId,
      userId,
      action: `sms_reminder.${parsed.data.action}`,
      entityType: 'sms_reminder',
      entityId: String(row.id),
      ipAddress: getClientIp(req),
      supabase: req.supabase,
    });

    res.json({ success: true });
    return;
  }

  const row = db
    .prepare('SELECT id, receivable_id, status FROM sms_reminders WHERE id = ? AND business_id = ?')
    .get(req.params.id, businessId) as { id: string; receivable_id: string; status: string } | undefined;

  if (!row) {
    res.status(404).json({ error: 'Reminder not found.' });
    return;
  }

  if (parsed.data.action === 'pause') {
    db.prepare("UPDATE sms_reminders SET status = 'paused', updated_at = ? WHERE id = ?").run(now, row.id);
    db.prepare('UPDATE receivables SET reminder_paused = 1, updated_at = ? WHERE id = ?').run(
      now,
      row.receivable_id
    );
  } else if (parsed.data.action === 'resume') {
    db.prepare("UPDATE sms_reminders SET status = 'scheduled', updated_at = ? WHERE id = ?").run(
      now,
      row.id
    );
    db.prepare('UPDATE receivables SET reminder_paused = 0, updated_at = ? WHERE id = ?').run(
      now,
      row.receivable_id
    );
  } else {
    cancelRemindersForReceivable(businessId, row.receivable_id, 'Cancelled by authorized user');
  }

  recordAuditLog({
    businessId,
    userId,
    action: `sms_reminder.${parsed.data.action}`,
    entityType: 'sms_reminder',
    entityId: row.id,
    ipAddress: getClientIp(req),
  });

  res.json({ success: true });
});

// Run due reminders check for current workspace (runs in Demo/Test mode unless live approved)
router.post('/reminders/process-due', reminderTriggerLimiter, requirePermission('manage_notifications'), async (req: AuthedRequest, res) => {
  const { businessId, userId } = req.auth!;
  const referenceDate =
    typeof req.body?.referenceDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.body.referenceDate)
      ? req.body.referenceDate
      : undefined;

  const summary = req.supabase
    ? await processDuePaymentRemindersPg(req.supabase, { businessId, referenceDate })
    : processDuePaymentReminders({ businessId, referenceDate });

  recordAuditLog({
    businessId,
    userId,
    action: 'sms_reminder.batch_processed',
    entityType: 'business',
    entityId: businessId,
    details: summary,
    ipAddress: getClientIp(req),
    supabase: req.supabase,
  });

  res.json(summary);
});

// Update business SMS / TRAI DLT compliance configuration
router.put('/reminders/config', requirePermission('manage_settings'), async (req: AuthedRequest, res) => {
  const schema = z.object({
    smsSenderId: z.string().trim().max(11).default(''),
    dltEntityId: z.string().trim().max(40).default(''),
    dltTemplateId: z.string().trim().max(40).default(''),
    reminderFollowupDays: z.number().int().min(1).max(30).default(3),
    reminderMaxFollowups: z.number().int().min(0).max(10).default(3),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid SMS configuration.' });
    return;
  }

  const { businessId, userId } = req.auth!;
  const d = parsed.data;
  const now = new Date().toISOString();

  if (req.supabase) {
    const { error } = await req.supabase
      .from('businesses')
      .update({
        sms_sender_id: d.smsSenderId.toUpperCase(),
        dlt_entity_id: d.dltEntityId,
        dlt_template_id: d.dltTemplateId,
        reminder_followup_days: d.reminderFollowupDays,
        reminder_max_followups: d.reminderMaxFollowups,
        updated_at: now,
      })
      .eq('id', businessId);
    if (error) {
      res.status(500).json({ error: 'Unable to save SMS configuration.' });
      return;
    }
  } else {
    db.prepare(
      `UPDATE businesses
       SET sms_sender_id = ?, dlt_entity_id = ?, dlt_template_id = ?, reminder_followup_days = ?, reminder_max_followups = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      d.smsSenderId.toUpperCase(),
      d.dltEntityId,
      d.dltTemplateId,
      d.reminderFollowupDays,
      d.reminderMaxFollowups,
      now,
      businessId
    );
  }

  recordAuditLog({
    businessId,
    userId,
    action: 'sms_reminder.config_updated',
    entityType: 'business',
    entityId: businessId,
    details: { smsSenderId: d.smsSenderId.toUpperCase(), reminderFollowupDays: d.reminderFollowupDays },
    ipAddress: getClientIp(req),
    supabase: req.supabase,
  });

  res.json({ success: true });
});

// SMS System Configuration modal: inspect gateway status & test_sms_logs history
router.get('/reminders/test-sms-logs', async (req: AuthedRequest, res) => {
  const { businessId, isDemo, userId, fullName } = req.auth!;
  const gateway = getSmsAdapterConfig();

  if (req.supabase) {
    const { data } = await req.supabase
      .from('test_sms_logs')
      .select('*')
      .eq('business_id', businessId)
      .order('created_at', { ascending: false })
      .limit(50);

    const nameMap = await loadProfileNameMap(
      req.supabase,
      (data || []).map((r) => (r.user_id ? String(r.user_id) : null)),
      { userId, fullName }
    );

    const logs = (data || []).map((tl) => ({
      ...tl,
      sent_by_name: tl.user_id ? nameMap.get(String(tl.user_id)) || fullName : 'System',
    }));

    res.json({
      gateway: { ...gateway, isDemoWorkspace: isDemo },
      logs,
    });
    return;
  }

  const logs = db
    .prepare(
      `SELECT tl.*, u.full_name AS sent_by_name
       FROM test_sms_logs tl
       LEFT JOIN users u ON u.id = tl.user_id
       WHERE tl.business_id = ?
       ORDER BY tl.created_at DESC
       LIMIT 50`
    )
    .all(businessId);

  res.json({
    gateway: {
      ...gateway,
      isDemoWorkspace: isDemo,
    },
    logs,
  });
});

// Simulate sending a test payment reminder to owner's mobile number without live credits
router.post('/reminders/test-sms', reminderTriggerLimiter, requirePermission('manage_settings'), async (req: AuthedRequest, res) => {
  const schema = z.object({
    phone: z
      .string()
      .trim()
      .min(7, 'Enter a valid mobile number.')
      .max(30)
      .regex(/^[+\d\s\-()]+$/, 'Mobile number contains invalid characters.'),
    message: z
      .string()
      .trim()
      .min(5, 'Enter a reminder message to simulate.')
      .max(500),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid test SMS details.' });
    return;
  }

  const { businessId, userId, fullName, isDemo } = req.auth!;
  const gateway = getSmsAdapterConfig();
  const id = generateId();
  const now = new Date().toISOString();
  const gatewayStatus = isDemo
    ? 'demo_workspace_blocked'
    : gateway.liveEnabled
      ? 'live_configured'
      : 'not_configured';

  if (req.supabase) {
    const { data: inserted, error } = await req.supabase
      .from('test_sms_logs')
      .insert({
        id,
        business_id: businessId,
        user_id: userId,
        phone: parsed.data.phone,
        message: parsed.data.message,
        gateway_status: gatewayStatus,
        mode: 'test_mode',
        created_at: now,
      })
      .select('*')
      .single();

    if (error) {
      res.status(500).json({ error: 'Unable to log test SMS simulation.' });
      return;
    }

    recordAuditLog({
      businessId,
      userId,
      action: 'sms.test_simulation_logged',
      entityType: 'test_sms_log',
      entityId: id,
      details: { phone: parsed.data.phone, gatewayStatus, mode: 'test_mode' },
      ipAddress: getClientIp(req),
      supabase: req.supabase,
    });

    res.status(201).json({
      simulated: true,
      liveCreditsUsed: 0,
      message:
        'Test Mode simulation logged to test_sms_logs. No live SMS was transmitted and no credits were consumed.',
      log: { ...inserted, sent_by_name: fullName },
    });
    return;
  }

  db.prepare(
    `INSERT INTO test_sms_logs (id, business_id, user_id, phone, message, gateway_status, mode, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'test_mode', ?)`
  ).run(id, businessId, userId, parsed.data.phone, parsed.data.message, gatewayStatus, now);

  recordAuditLog({
    businessId,
    userId,
    action: 'sms.test_simulation_logged',
    entityType: 'test_sms_log',
    entityId: id,
    details: { phone: parsed.data.phone, gatewayStatus, mode: 'test_mode' },
    ipAddress: getClientIp(req),
  });

  const log = db
    .prepare(
      `SELECT tl.*, u.full_name AS sent_by_name
       FROM test_sms_logs tl
       LEFT JOIN users u ON u.id = tl.user_id
       WHERE tl.id = ?`
    )
    .get(id);

  res.status(201).json({
    simulated: true,
    liveCreditsUsed: 0,
    message:
      'Test Mode simulation logged to test_sms_logs. No live SMS was transmitted and no credits were consumed.',
    log,
  });
});

// Tenant-scoped Global Search (Section 8 Navigation) — respects RBAC permissions
router.get('/search', async (req: AuthedRequest, res) => {
  const { businessId, role, permissions } = req.auth!;
  const q = String(req.query.q || '').trim();
  if (q.length < 2) {
    res.json({ results: [] });
    return;
  }

  const canViewCustomers = hasPermission(role, 'view_customers', permissions);
  const canViewBilling = hasPermission(role, 'manage_billing', permissions) || hasPermission(role, 'view_finance', permissions);

  if (req.supabase) {
    const qLower = q.toLowerCase();
    const [custRes, prodRes, saleRes, invRes] = await Promise.all([
      canViewCustomers
        ? req.supabase.from('customers').select('id, name, phone, email').eq('business_id', businessId).limit(200)
        : Promise.resolve({ data: [] as Array<Record<string, unknown>> }),
      req.supabase.from('products').select('id, name, sku, category, current_stock').eq('business_id', businessId).limit(200),
      req.supabase.from('sales').select('id, sale_number, sale_date, total_amount').eq('business_id', businessId).limit(200),
      canViewBilling
        ? req.supabase.from('invoices').select('id, invoice_number, invoice_date, total_amount').eq('business_id', businessId).limit(200)
        : Promise.resolve({ data: [] as Array<Record<string, unknown>> }),
    ]);

    const customers = (custRes.data || [])
      .filter(
        (c) =>
          String(c.name || '').toLowerCase().includes(qLower) ||
          String(c.phone || '').toLowerCase().includes(qLower) ||
          String(c.email || '').toLowerCase().includes(qLower)
      )
      .slice(0, 5);

    const products = (prodRes.data || [])
      .filter(
        (p) =>
          String(p.name || '').toLowerCase().includes(qLower) ||
          String(p.sku || '').toLowerCase().includes(qLower) ||
          String(p.category || '').toLowerCase().includes(qLower)
      )
      .slice(0, 5);

    const sales = (saleRes.data || [])
      .filter((s) => String(s.sale_number || '').toLowerCase().includes(qLower))
      .slice(0, 5);

    const invoices = (invRes.data || [])
      .filter((i) => String(i.invoice_number || '').toLowerCase().includes(qLower))
      .slice(0, 5);

    res.json({
      results: [
        ...customers.map((c) => ({
          type: 'Customer',
          id: String(c.id),
          title: String(c.name),
          subtitle: String(c.phone),
          route: '/app/customers',
        })),
        ...products.map((p) => ({
          type: 'Product',
          id: String(p.id),
          title: String(p.name),
          subtitle: `${p.sku} · Stock ${toNum(p.current_stock)}`,
          route: '/app/inventory',
        })),
        ...sales.map((s) => ({
          type: 'Sale',
          id: String(s.id),
          title: String(s.sale_number),
          subtitle: `${s.sale_date} · ${toNum(s.total_amount)}`,
          route: '/app/sales',
        })),
        ...invoices.map((i) => ({
          type: 'Invoice',
          id: String(i.id),
          title: String(i.invoice_number),
          subtitle: `${i.invoice_date} · ${toNum(i.total_amount)}`,
          route: '/app/billing',
        })),
      ],
    });
    return;
  }

  const like = `%${q.toLowerCase()}%`;

  const customers = canViewCustomers
    ? (db
        .prepare(
          `SELECT id, name, phone FROM customers
           WHERE business_id = ? AND (LOWER(name) LIKE ? OR LOWER(phone) LIKE ? OR LOWER(email) LIKE ?)
           LIMIT 5`
        )
        .all(businessId, like, like, like) as Array<{ id: string; name: string; phone: string }>)
    : [];

  const products = db
    .prepare(
      `SELECT id, name, sku, current_stock FROM products
       WHERE business_id = ? AND (LOWER(name) LIKE ? OR LOWER(sku) LIKE ? OR LOWER(category) LIKE ?)
       LIMIT 5`
    )
    .all(businessId, like, like, like) as Array<{ id: string; name: string; sku: string; current_stock: number }>;

  const sales = db
    .prepare(
      `SELECT id, sale_number, sale_date, total_amount FROM sales
       WHERE business_id = ? AND LOWER(sale_number) LIKE ?
       LIMIT 5`
    )
    .all(businessId, like) as Array<{ id: string; sale_number: string; sale_date: string; total_amount: number }>;

  const invoices = canViewBilling
    ? (db
        .prepare(
          `SELECT id, invoice_number, invoice_date, total_amount FROM invoices
           WHERE business_id = ? AND LOWER(invoice_number) LIKE ?
           LIMIT 5`
        )
        .all(businessId, like) as Array<{ id: string; invoice_number: string; invoice_date: string; total_amount: number }>)
    : [];

  const results = [
    ...customers.map((c) => ({
      type: 'Customer',
      id: c.id,
      title: c.name,
      subtitle: c.phone,
      route: '/app/customers',
    })),
    ...products.map((p) => ({
      type: 'Product',
      id: p.id,
      title: p.name,
      subtitle: `${p.sku} · Stock ${p.current_stock}`,
      route: '/app/inventory',
    })),
    ...sales.map((s) => ({
      type: 'Sale',
      id: s.id,
      title: s.sale_number,
      subtitle: `${s.sale_date} · ${s.total_amount}`,
      route: '/app/sales',
    })),
    ...invoices.map((i) => ({
      type: 'Invoice',
      id: i.id,
      title: i.invoice_number,
      subtitle: `${i.invoice_date} · ${i.total_amount}`,
      route: '/app/billing',
    })),
  ];

  res.json({ results });
});

export default router;
