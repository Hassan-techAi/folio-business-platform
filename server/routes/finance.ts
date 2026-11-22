import { Router } from 'express';
import { z } from 'zod';
import { db, runTransaction } from '../db.ts';
import { generateId } from '../security.ts';
import {
  getClientIp,
  recordAuditLog,
  requireAuth,
  requirePermission,
  type AuthedRequest,
} from '../middleware.ts';
import { evaluateBusinessAlerts, evaluateBusinessAlertsPg } from '../services/alerts.ts';
import {
  cancelRemindersForReceivable,
  cancelRemindersForReceivablePg,
  scheduleReceivableReminder,
  scheduleReceivableReminderPg,
} from '../services/smsReminders.ts';
import {
  loadProfileNameMap,
  normalizeInvoiceRow,
  normalizeReceivableRow,
  toFlag,
  toNum,
} from '../services/supabase.ts';

const router = Router();
router.use(requireAuth);

// ============================
// ACCOUNTS & FINANCE (Dept 04)
// ============================

router.get('/finance/receivables', requirePermission('view_finance'), async (req: AuthedRequest, res) => {
  const { businessId } = req.auth!;
  const today = new Date().toISOString().slice(0, 10);

  if (req.supabase) {
    const supabase = req.supabase;
    const [recRes, custRes, salesRes, payRes, remRes] = await Promise.all([
      supabase
        .from('receivables')
        .select('*')
        .eq('business_id', businessId)
        .order('due_date', { ascending: true })
        .order('created_at', { ascending: false }),
      supabase.from('customers').select('id, name, phone, sms_consent, sms_opted_out').eq('business_id', businessId),
      supabase.from('sales').select('id, sale_number').eq('business_id', businessId),
      supabase
        .from('payments')
        .select('id, receivable_id, sale_id, amount, payment_method, payment_date, reference_number, notes')
        .eq('business_id', businessId)
        .eq('direction', 'inflow')
        .order('payment_date', { ascending: false }),
      supabase
        .from('sms_reminders')
        .select('id, receivable_id, status, scheduled_date, followup_number')
        .eq('business_id', businessId)
        .in('status', ['scheduled', 'paused'])
        .order('scheduled_date', { ascending: true }),
    ]);

    if (recRes.error) {
      res.status(500).json({ error: recRes.error.message });
      return;
    }

    const custMap = new Map<
      string,
      { name: string; phone: string; sms_consent: number; sms_opted_out: number }
    >();
    for (const c of custRes.data || []) {
      custMap.set(String(c.id), {
        name: String(c.name),
        phone: String(c.phone),
        sms_consent: toFlag(c.sms_consent),
        sms_opted_out: toFlag(c.sms_opted_out),
      });
    }

    const saleMap = new Map<string, string>();
    for (const s of salesRes.data || []) {
      saleMap.set(String(s.id), String(s.sale_number));
    }

    const allPayments = (payRes.data || []).map((p) => ({
      ...p,
      amount: toNum(p.amount),
    }));

    const activeRemMap = new Map<
      string,
      { id: string; status: string; scheduled_date: string; followup_number: number }
    >();
    for (const rem of remRes.data || []) {
      const rid = String(rem.receivable_id);
      if (!activeRemMap.has(rid)) {
        activeRemMap.set(rid, {
          id: String(rem.id),
          status: String(rem.status),
          scheduled_date: String(rem.scheduled_date),
          followup_number: toNum(rem.followup_number),
        });
      }
    }

    const enriched = (recRes.data || [])
      .filter((r) => custMap.has(String(r.customer_id)))
      .map((raw) => {
        const r = normalizeReceivableRow(raw as Record<string, unknown>);
        const cust = custMap.get(String(r.customer_id))!;
        const remaining = Math.max(0, Number((toNum(r.original_amount) - toNum(r.amount_paid)).toFixed(2)));
        const isSettled = remaining <= 0.009;
        const isOverdue = !isSettled && String(r.due_date) < today;

        const payments = allPayments
          .filter(
            (p) =>
              String(p.receivable_id || '') === String(r.id) ||
              (r.sale_id && String(p.sale_id || '') === String(r.sale_id))
          )
          .map((p) => ({
            id: p.id,
            amount: p.amount,
            payment_method: p.payment_method,
            payment_date: p.payment_date,
            reference_number: p.reference_number,
            notes: p.notes,
          }));

        return {
          ...r,
          customer_name: cust.name,
          customer_phone: cust.phone,
          sms_consent: cust.sms_consent,
          sms_opted_out: cust.sms_opted_out,
          sale_number: r.sale_id ? saleMap.get(String(r.sale_id)) || null : null,
          remaining_balance: remaining,
          status: isSettled ? 'settled' : isOverdue ? 'overdue' : 'open',
          payment_history: payments,
          active_reminder: activeRemMap.get(String(r.id)) || null,
        };
      });

    res.json({ receivables: enriched });
    return;
  }

  const rows = db
    .prepare(
      `SELECT r.*, c.name AS customer_name, c.phone AS customer_phone, c.sms_consent, c.sms_opted_out, s.sale_number
       FROM receivables r
       INNER JOIN customers c ON c.id = r.customer_id
       LEFT JOIN sales s ON s.id = r.sale_id
       WHERE r.business_id = ?
       ORDER BY r.due_date ASC, r.created_at DESC`
    )
    .all(businessId) as Array<Record<string, unknown>>;

  const enriched = rows.map((r) => {
    const remaining = Math.max(0, Number((Number(r.original_amount) - Number(r.amount_paid)).toFixed(2)));
    const isSettled = remaining <= 0.009;
    const isOverdue = !isSettled && String(r.due_date) < today;
    const payments = db
      .prepare(
        `SELECT id, amount, payment_method, payment_date, reference_number, notes
         FROM payments
         WHERE business_id = ? AND (receivable_id = ? OR (sale_id IS NOT NULL AND sale_id = ?))
           AND direction = 'inflow'
         ORDER BY payment_date DESC`
      )
      .all(businessId, String(r.id), String(r.sale_id || '__none__'));

    const activeReminder = db
      .prepare(
        `SELECT id, status, scheduled_date, followup_number
         FROM sms_reminders
         WHERE business_id = ? AND receivable_id = ? AND status IN ('scheduled', 'paused')
         ORDER BY scheduled_date ASC LIMIT 1`
      )
      .get(businessId, String(r.id));

    return {
      ...r,
      remaining_balance: remaining,
      status: isSettled ? 'settled' : isOverdue ? 'overdue' : 'open',
      payment_history: payments,
      active_reminder: activeReminder || null,
    };
  });

  res.json({ receivables: enriched });
});

const createReceivableSchema = z.object({
  customerId: z.string().min(1, 'Select a customer.'),
  originalAmount: z.number().positive('Amount must be greater than zero.'),
  amountPaid: z.number().min(0).default(0),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Enter a valid due date.'),
  smsReminderEnabled: z.boolean().optional().default(true),
  customerSmsConsent: z.boolean().optional(),
  followupIntervalDays: z.number().int().min(1).max(30).optional().default(3),
  maxFollowups: z.number().int().min(0).max(10).optional().default(3),
  notes: z.string().trim().max(1000).optional().default(''),
});

router.post('/finance/receivables', requirePermission('manage_finance'), async (req: AuthedRequest, res) => {
  const parsed = createReceivableSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid credit record.' });
    return;
  }

  const { businessId, userId } = req.auth!;
  const d = parsed.data;
  if (d.amountPaid > d.originalAmount) {
    res.status(400).json({ error: 'Amount paid cannot exceed the original credit amount.' });
    return;
  }

  const id = generateId();
  const now = new Date().toISOString();
  let reminderStatus: { scheduled: boolean; reminderId?: string; reason?: string } = {
    scheduled: false,
  };

  if (req.supabase) {
    const supabase = req.supabase;
    const { data: customer } = await supabase
      .from('customers')
      .select('id, name, sms_consent')
      .eq('id', d.customerId)
      .eq('business_id', businessId)
      .maybeSingle();

    if (!customer) {
      res.status(404).json({ error: 'Customer not found.' });
      return;
    }

    if (d.customerSmsConsent === true && toFlag(customer.sms_consent) !== 1) {
      await supabase
        .from('customers')
        .update({
          sms_consent: true,
          sms_consent_updated_at: now,
          sms_opted_out: false,
          updated_at: now,
        })
        .eq('id', d.customerId)
        .eq('business_id', businessId);
    }

    const { error: insErr } = await supabase.from('receivables').insert({
      id,
      business_id: businessId,
      customer_id: d.customerId,
      original_amount: d.originalAmount,
      amount_paid: d.amountPaid,
      due_date: d.dueDate,
      sms_reminder_enabled: d.smsReminderEnabled,
      reminder_paused: false,
      followup_interval_days: d.followupIntervalDays,
      max_followups: d.maxFollowups,
      notes: d.notes,
      created_by: userId,
      created_at: now,
      updated_at: now,
    });

    if (insErr) {
      res.status(500).json({ error: insErr.message });
      return;
    }

    if (d.amountPaid > 0.009) {
      await supabase.from('payments').insert({
        id: generateId(),
        business_id: businessId,
        direction: 'inflow',
        customer_id: d.customerId,
        receivable_id: id,
        amount: d.amountPaid,
        payment_method: 'Cash',
        payment_date: now.slice(0, 10),
        reference_number: '',
        notes: 'Initial payment on credit entry',
        recorded_by: userId,
        created_at: now,
      });
    }

    if (d.smsReminderEnabled) {
      reminderStatus = await scheduleReceivableReminderPg(supabase, { businessId, receivableId: id });
    }

    recordAuditLog({
      businessId,
      userId,
      action: 'finance.receivable_created',
      entityType: 'receivable',
      entityId: id,
      details: {
        customerName: customer.name,
        originalAmount: d.originalAmount,
        reminderScheduled: reminderStatus.scheduled,
      },
      ipAddress: getClientIp(req),
      supabase,
    });

    await evaluateBusinessAlertsPg(supabase, businessId, userId);
    res.status(201).json({ id, reminder: reminderStatus });
    return;
  }

  const customer = db
    .prepare('SELECT id, name, sms_consent FROM customers WHERE id = ? AND business_id = ?')
    .get(d.customerId, businessId) as { id: string; name: string; sms_consent: number } | undefined;
  if (!customer) {
    res.status(404).json({ error: 'Customer not found.' });
    return;
  }

  runTransaction(() => {
    if (d.customerSmsConsent === true && customer.sms_consent !== 1) {
      db.prepare(
        'UPDATE customers SET sms_consent = 1, sms_consent_updated_at = ?, sms_opted_out = 0, updated_at = ? WHERE id = ? AND business_id = ?'
      ).run(now, now, d.customerId, businessId);
    }

    db.prepare(
      `INSERT INTO receivables
        (id, business_id, customer_id, original_amount, amount_paid, due_date, sms_reminder_enabled, reminder_paused, followup_interval_days, max_followups, notes, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      businessId,
      d.customerId,
      d.originalAmount,
      d.amountPaid,
      d.dueDate,
      d.smsReminderEnabled ? 1 : 0,
      d.followupIntervalDays,
      d.maxFollowups,
      d.notes,
      userId,
      now,
      now
    );

    if (d.amountPaid > 0.009) {
      db.prepare(
        `INSERT INTO payments
          (id, business_id, direction, customer_id, receivable_id, amount, payment_method, payment_date, reference_number, notes, recorded_by, created_at)
         VALUES (?, ?, 'inflow', ?, ?, ?, 'Cash', ?, '', 'Initial payment on credit entry', ?, ?)`
      ).run(generateId(), businessId, d.customerId, id, d.amountPaid, now.slice(0, 10), userId, now);
    }

    if (d.smsReminderEnabled) {
      reminderStatus = scheduleReceivableReminder({ businessId, receivableId: id });
    }

    recordAuditLog({
      businessId,
      userId,
      action: 'finance.receivable_created',
      entityType: 'receivable',
      entityId: id,
      details: { customerName: customer.name, originalAmount: d.originalAmount, reminderScheduled: reminderStatus.scheduled },
      ipAddress: getClientIp(req),
    });
  });

  evaluateBusinessAlerts(businessId, userId);
  res.status(201).json({ id, reminder: reminderStatus });
});

const payReceivableSchema = z.object({
  amount: z.number().positive('Payment amount must be greater than zero.'),
  paymentMethod: z.string().trim().min(1).max(60),
  paymentDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  referenceNumber: z.string().trim().max(120).optional().default(''),
  notes: z.string().trim().max(500).optional().default(''),
});

router.post('/finance/receivables/:id/pay', requirePermission('manage_finance'), async (req: AuthedRequest, res) => {
  const parsed = payReceivableSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid payment details.' });
    return;
  }

  const { businessId, userId } = req.auth!;
  const d = parsed.data;

  if (req.supabase) {
    const supabase = req.supabase;
    const { data: rec } = await supabase
      .from('receivables')
      .select('id, customer_id, sale_id, original_amount, amount_paid')
      .eq('id', req.params.id)
      .eq('business_id', businessId)
      .maybeSingle();

    if (!rec) {
      res.status(404).json({ error: 'Receivable record not found.' });
      return;
    }

    const orig = toNum(rec.original_amount);
    const paid = toNum(rec.amount_paid);
    const remaining = Number((orig - paid).toFixed(2));
    if (d.amount > remaining + 0.009) {
      res.status(400).json({ error: `Payment exceeds remaining balance (${remaining.toFixed(2)}).` });
      return;
    }

    const nextPaid = Number((paid + d.amount).toFixed(2));
    const nextRemaining = Math.max(0, Number((orig - nextPaid).toFixed(2)));
    const now = new Date().toISOString();

    const { error: updErr } = await supabase
      .from('receivables')
      .update({ amount_paid: nextPaid, updated_at: now })
      .eq('id', rec.id)
      .eq('business_id', businessId);

    if (updErr) {
      res.status(500).json({ error: updErr.message });
      return;
    }

    let remindersCancelled = 0;
    if (nextPaid >= orig - 0.009) {
      remindersCancelled = await cancelRemindersForReceivablePg(
        supabase,
        businessId,
        String(rec.id),
        'Customer balance paid in full'
      );
    }

    await supabase.from('payments').insert({
      id: generateId(),
      business_id: businessId,
      direction: 'inflow',
      customer_id: rec.customer_id,
      sale_id: rec.sale_id || null,
      receivable_id: rec.id,
      amount: d.amount,
      payment_method: d.paymentMethod,
      payment_date: d.paymentDate,
      reference_number: d.referenceNumber,
      notes: d.notes,
      recorded_by: userId,
      created_at: now,
    });

    if (rec.sale_id) {
      const { data: sale } = await supabase
        .from('sales')
        .select('id, total_amount, amount_paid')
        .eq('id', rec.sale_id)
        .eq('business_id', businessId)
        .maybeSingle();

      if (sale) {
        const saleTotal = toNum(sale.total_amount);
        const saleNextPaid = Math.min(saleTotal, Number((toNum(sale.amount_paid) + d.amount).toFixed(2)));
        const saleStatus = saleNextPaid >= saleTotal - 0.009 ? 'paid' : 'partial';
        await supabase
          .from('sales')
          .update({ amount_paid: saleNextPaid, payment_status: saleStatus })
          .eq('id', sale.id)
          .eq('business_id', businessId);
      }
    }

    recordAuditLog({
      businessId,
      userId,
      action: 'finance.receivable_payment',
      entityType: 'receivable',
      entityId: String(rec.id),
      details: { amount: d.amount, paymentMethod: d.paymentMethod, remindersCancelled },
      ipAddress: getClientIp(req),
      supabase,
    });

    res.json({ success: true, remaining: nextRemaining, cancelledReminders: remindersCancelled });
    return;
  }

  try {
    const result = runTransaction(() => {
      const rec = db
        .prepare('SELECT * FROM receivables WHERE id = ? AND business_id = ?')
        .get(req.params.id, businessId) as
        | {
            id: string;
            customer_id: string;
            sale_id: string | null;
            original_amount: number;
            amount_paid: number;
          }
        | undefined;

      if (!rec) throw new Error('NOT_FOUND:Receivable record not found.');
      const remaining = Number((rec.original_amount - rec.amount_paid).toFixed(2));
      if (d.amount > remaining + 0.009) {
        throw new Error(`BAD_REQUEST:Payment exceeds remaining balance (${remaining.toFixed(2)}).`);
      }

      const nextPaid = Number((rec.amount_paid + d.amount).toFixed(2));
      const nextRemaining = Math.max(0, Number((rec.original_amount - nextPaid).toFixed(2)));
      const now = new Date().toISOString();

      db.prepare('UPDATE receivables SET amount_paid = ?, updated_at = ? WHERE id = ?').run(
        nextPaid,
        now,
        rec.id
      );

      let remindersCancelled = 0;
      if (nextPaid >= rec.original_amount - 0.009) {
        remindersCancelled = cancelRemindersForReceivable(
          businessId,
          rec.id,
          'Customer balance paid in full'
        );
      }

      db.prepare(
        `INSERT INTO payments
          (id, business_id, direction, customer_id, sale_id, receivable_id, amount, payment_method, payment_date, reference_number, notes, recorded_by, created_at)
         VALUES (?, ?, 'inflow', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        generateId(),
        businessId,
        rec.customer_id,
        rec.sale_id,
        rec.id,
        d.amount,
        d.paymentMethod,
        d.paymentDate,
        d.referenceNumber,
        d.notes,
        userId,
        now
      );

      if (rec.sale_id) {
        const sale = db
          .prepare('SELECT id, total_amount, amount_paid FROM sales WHERE id = ?')
          .get(rec.sale_id) as { id: string; total_amount: number; amount_paid: number } | undefined;
        if (sale) {
          const saleNextPaid = Math.min(sale.total_amount, Number((sale.amount_paid + d.amount).toFixed(2)));
          const saleStatus = saleNextPaid >= sale.total_amount - 0.009 ? 'paid' : 'partial';
          db.prepare('UPDATE sales SET amount_paid = ?, payment_status = ? WHERE id = ?').run(
            saleNextPaid,
            saleStatus,
            sale.id
          );
        }
      }

      recordAuditLog({
        businessId,
        userId,
        action: 'finance.receivable_payment',
        entityType: 'receivable',
        entityId: rec.id,
        details: { amount: d.amount, paymentMethod: d.paymentMethod, remindersCancelled },
        ipAddress: getClientIp(req),
      });

      return { remaining: nextRemaining, cancelledReminders: remindersCancelled };
    });

    res.json({ success: true, ...result });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Unable to record payment.';
    if (msg.startsWith('NOT_FOUND:')) {
      res.status(404).json({ error: msg.replace('NOT_FOUND:', '') });
      return;
    }
    if (msg.startsWith('BAD_REQUEST:')) {
      res.status(400).json({ error: msg.replace('BAD_REQUEST:', '') });
      return;
    }
    res.status(500).json({ error: 'Unable to record payment.' });
  }
});

// Unified Payment Ledger
router.get('/finance/payments', requirePermission('view_finance'), async (req: AuthedRequest, res) => {
  const { businessId, userId, fullName } = req.auth!;
  const direction = String(req.query.direction || 'all');

  if (req.supabase) {
    const supabase = req.supabase;
    let query = supabase.from('payments').select('*').eq('business_id', businessId);
    if (direction === 'inflow' || direction === 'outflow') {
      query = query.eq('direction', direction);
    }

    const [payRes, custRes] = await Promise.all([
      query.order('payment_date', { ascending: false }).order('created_at', { ascending: false }).limit(250),
      supabase.from('customers').select('id, name').eq('business_id', businessId),
    ]);

    if (payRes.error) {
      res.status(500).json({ error: payRes.error.message });
      return;
    }

    const custMap = new Map<string, string>();
    for (const c of custRes.data || []) {
      custMap.set(String(c.id), String(c.name));
    }

    const rawPayments = payRes.data || [];
    const nameMap = await loadProfileNameMap(
      supabase,
      rawPayments.map((p) => p.recorded_by as string | null),
      { userId, fullName }
    );

    const payments = rawPayments.map((p) => ({
      ...p,
      amount: toNum(p.amount),
      customer_name: p.customer_id ? custMap.get(String(p.customer_id)) || null : null,
      recorded_by_name: p.recorded_by ? nameMap.get(String(p.recorded_by)) || null : null,
    }));

    res.json({ payments });
    return;
  }

  let sql = `
    SELECT p.*, c.name AS customer_name, u.full_name AS recorded_by_name
    FROM payments p
    LEFT JOIN customers c ON c.id = p.customer_id
    LEFT JOIN users u ON u.id = p.recorded_by
    WHERE p.business_id = ?
  `;
  const params: Array<string> = [businessId];
  if (direction === 'inflow' || direction === 'outflow') {
    sql += ' AND p.direction = ?';
    params.push(direction);
  }
  sql += ' ORDER BY p.payment_date DESC, p.created_at DESC LIMIT 250';
  const payments = db.prepare(sql).all(...params);
  res.json({ payments });
});

const createPaymentSchema = z.object({
  direction: z.enum(['inflow', 'outflow']),
  customerId: z.string().nullable().optional(),
  amount: z.number().positive('Amount must be greater than zero.'),
  paymentMethod: z.string().trim().min(1).max(60),
  paymentDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  referenceNumber: z.string().trim().max(120).optional().default(''),
  notes: z.string().trim().max(500).optional().default(''),
});

router.post('/finance/payments', requirePermission('manage_finance'), async (req: AuthedRequest, res) => {
  const parsed = createPaymentSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid payment input.' });
    return;
  }
  const { businessId, userId } = req.auth!;
  const d = parsed.data;
  const id = generateId();
  const now = new Date().toISOString();

  if (req.supabase) {
    const { error } = await req.supabase.from('payments').insert({
      id,
      business_id: businessId,
      direction: d.direction,
      customer_id: d.customerId || null,
      amount: d.amount,
      payment_method: d.paymentMethod,
      payment_date: d.paymentDate,
      reference_number: d.referenceNumber,
      notes: d.notes,
      recorded_by: userId,
      created_at: now,
    });

    if (error) {
      res.status(500).json({ error: error.message });
      return;
    }

    recordAuditLog({
      businessId,
      userId,
      action: 'finance.payment_recorded',
      entityType: 'payment',
      entityId: id,
      details: { direction: d.direction, amount: d.amount, method: d.paymentMethod },
      ipAddress: getClientIp(req),
      supabase: req.supabase,
    });

    res.status(201).json({ id });
    return;
  }

  db.prepare(
    `INSERT INTO payments
      (id, business_id, direction, customer_id, amount, payment_method, payment_date, reference_number, notes, recorded_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    businessId,
    d.direction,
    d.customerId || null,
    d.amount,
    d.paymentMethod,
    d.paymentDate,
    d.referenceNumber,
    d.notes,
    userId,
    now
  );

  recordAuditLog({
    businessId,
    userId,
    action: 'finance.payment_recorded',
    entityType: 'payment',
    entityId: id,
    details: { direction: d.direction, amount: d.amount, method: d.paymentMethod },
    ipAddress: getClientIp(req),
  });

  res.status(201).json({ id });
});

// Expenses
router.get('/finance/expenses', requirePermission('view_finance'), async (req: AuthedRequest, res) => {
  const { businessId, userId, fullName } = req.auth!;
  const today = new Date().toISOString().slice(0, 10);
  const monthPrefix = today.slice(0, 7);

  if (req.supabase) {
    const supabase = req.supabase;
    const { data, error } = await supabase
      .from('expenses')
      .select('*')
      .eq('business_id', businessId)
      .order('expense_date', { ascending: false })
      .order('created_at', { ascending: false });

    if (error) {
      res.status(500).json({ error: error.message });
      return;
    }

    const rawExpenses = data || [];
    const nameMap = await loadProfileNameMap(
      supabase,
      rawExpenses.map((e) => e.recorded_by as string | null),
      { userId, fullName }
    );

    let dailyTotal = 0;
    let monthlyTotal = 0;
    const expenses = rawExpenses.map((e) => {
      const amt = toNum(e.amount);
      const dt = String(e.expense_date || '');
      if (dt === today) dailyTotal += amt;
      if (dt.startsWith(monthPrefix)) monthlyTotal += amt;
      return {
        ...e,
        amount: amt,
        recorded_by_name: e.recorded_by ? nameMap.get(String(e.recorded_by)) || null : null,
      };
    });

    res.json({
      expenses,
      dailyTotal: Number(dailyTotal.toFixed(2)),
      monthlyTotal: Number(monthlyTotal.toFixed(2)),
    });
    return;
  }

  const expenses = db
    .prepare(
      `SELECT e.*, u.full_name AS recorded_by_name
       FROM expenses e
       LEFT JOIN users u ON u.id = e.recorded_by
       WHERE e.business_id = ?
       ORDER BY e.expense_date DESC, e.created_at DESC`
    )
    .all(businessId);

  const dailySummary = db
    .prepare('SELECT COALESCE(SUM(amount), 0) AS total FROM expenses WHERE business_id = ? AND expense_date = ?')
    .get(businessId, today) as { total: number };
  const monthlySummary = db
    .prepare("SELECT COALESCE(SUM(amount), 0) AS total FROM expenses WHERE business_id = ? AND substr(expense_date, 1, 7) = ?")
    .get(businessId, monthPrefix) as { total: number };

  res.json({
    expenses,
    dailyTotal: dailySummary.total,
    monthlyTotal: monthlySummary.total,
  });
});

const createExpenseSchema = z.object({
  category: z.string().trim().min(2, 'Select or enter an expense category.').max(80),
  amount: z.number().positive('Expense amount must be greater than zero.'),
  expenseDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  paymentMethod: z.string().trim().min(1).max(60),
  vendor: z.string().trim().max(120).optional().default(''),
  notes: z.string().trim().max(500).optional().default(''),
});

router.post('/finance/expenses', requirePermission('manage_finance'), async (req: AuthedRequest, res) => {
  const parsed = createExpenseSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid expense input.' });
    return;
  }
  const { businessId, userId } = req.auth!;
  const d = parsed.data;
  const id = generateId();
  const now = new Date().toISOString();

  if (req.supabase) {
    const supabase = req.supabase;
    const { error } = await supabase.from('expenses').insert({
      id,
      business_id: businessId,
      category: d.category,
      amount: d.amount,
      expense_date: d.expenseDate,
      payment_method: d.paymentMethod,
      vendor: d.vendor,
      notes: d.notes,
      recorded_by: userId,
      created_at: now,
    });

    if (error) {
      res.status(500).json({ error: error.message });
      return;
    }

    await supabase.from('payments').insert({
      id: generateId(),
      business_id: businessId,
      direction: 'outflow',
      expense_id: id,
      amount: d.amount,
      payment_method: d.paymentMethod,
      payment_date: d.expenseDate,
      reference_number: `EXP-${d.category.slice(0, 6).toUpperCase()}`,
      notes: d.notes || `Expense: ${d.category}`,
      recorded_by: userId,
      created_at: now,
    });

    recordAuditLog({
      businessId,
      userId,
      action: 'finance.expense_recorded',
      entityType: 'expense',
      entityId: id,
      details: { category: d.category, amount: d.amount },
      ipAddress: getClientIp(req),
      supabase,
    });

    await evaluateBusinessAlertsPg(supabase, businessId, userId);
    res.status(201).json({ id });
    return;
  }

  runTransaction(() => {
    db.prepare(
      `INSERT INTO expenses
        (id, business_id, category, amount, expense_date, payment_method, vendor, notes, recorded_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(id, businessId, d.category, d.amount, d.expenseDate, d.paymentMethod, d.vendor, d.notes, userId, now);

    db.prepare(
      `INSERT INTO payments
        (id, business_id, direction, expense_id, amount, payment_method, payment_date, reference_number, notes, recorded_by, created_at)
       VALUES (?, ?, 'outflow', ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      generateId(),
      businessId,
      id,
      d.amount,
      d.paymentMethod,
      d.expenseDate,
      `EXP-${d.category.slice(0, 6).toUpperCase()}`,
      d.notes || `Expense: ${d.category}`,
      userId,
      now
    );

    recordAuditLog({
      businessId,
      userId,
      action: 'finance.expense_recorded',
      entityType: 'expense',
      entityId: id,
      details: { category: d.category, amount: d.amount },
      ipAddress: getClientIp(req),
    });
  });

  evaluateBusinessAlerts(businessId, userId);
  res.status(201).json({ id });
});

router.delete('/finance/expenses/:id', requirePermission('manage_finance'), async (req: AuthedRequest, res) => {
  const { businessId, userId } = req.auth!;

  if (req.supabase) {
    const supabase = req.supabase;
    const { data: existing } = await supabase
      .from('expenses')
      .select('id')
      .eq('id', req.params.id)
      .eq('business_id', businessId)
      .maybeSingle();

    if (!existing) {
      res.status(404).json({ error: 'Expense not found.' });
      return;
    }

    await supabase.from('payments').delete().eq('expense_id', req.params.id).eq('business_id', businessId);
    const { error } = await supabase
      .from('expenses')
      .delete()
      .eq('id', req.params.id)
      .eq('business_id', businessId);

    if (error) {
      res.status(500).json({ error: error.message });
      return;
    }

    recordAuditLog({
      businessId,
      userId,
      action: 'finance.expense_deleted',
      entityType: 'expense',
      entityId: String(req.params.id),
      ipAddress: getClientIp(req),
      supabase,
    });
    res.json({ success: true });
    return;
  }

  const existing = db
    .prepare('SELECT id FROM expenses WHERE id = ? AND business_id = ?')
    .get(req.params.id, businessId);
  if (!existing) {
    res.status(404).json({ error: 'Expense not found.' });
    return;
  }

  runTransaction(() => {
    db.prepare('DELETE FROM payments WHERE expense_id = ? AND business_id = ?').run(req.params.id, businessId);
    db.prepare('DELETE FROM expenses WHERE id = ? AND business_id = ?').run(req.params.id, businessId);
    recordAuditLog({
      businessId,
      userId,
      action: 'finance.expense_deleted',
      entityType: 'expense',
      entityId: String(req.params.id),
      ipAddress: getClientIp(req),
    });
  });
  res.json({ success: true });
});

// Financial Summary (strictly distinguishing Profit vs Cash Flow)
router.get('/finance/summary', requirePermission('view_finance'), async (req: AuthedRequest, res) => {
  const { businessId } = req.auth!;
  const from = String(req.query.from || '');
  const to = String(req.query.to || '');

  if (req.supabase) {
    const supabase = req.supabase;
    let sQuery = supabase
      .from('sales')
      .select('id, total_amount')
      .eq('business_id', businessId)
      .neq('status', 'returned');
    if (from) sQuery = sQuery.gte('sale_date', from);
    if (to) sQuery = sQuery.lte('sale_date', to);

    let eQuery = supabase.from('expenses').select('amount').eq('business_id', businessId);
    if (from) eQuery = eQuery.gte('expense_date', from);
    if (to) eQuery = eQuery.lte('expense_date', to);

    let pQuery = supabase.from('payments').select('direction, amount').eq('business_id', businessId);
    if (from) pQuery = pQuery.gte('payment_date', from);
    if (to) pQuery = pQuery.lte('payment_date', to);

    const [salesRes, itemsRes, expRes, payRes, recRes] = await Promise.all([
      sQuery,
      supabase.from('sale_items').select('sale_id, quantity, unit_cost').eq('business_id', businessId),
      eQuery,
      pQuery,
      supabase.from('receivables').select('original_amount, amount_paid').eq('business_id', businessId),
    ]);

    const salesList = salesRes.data || [];
    const eligibleSaleIds = new Set(salesList.map((s) => String(s.id)));
    const salesCount = salesList.length;
    const revenue = Number(salesList.reduce((acc, s) => acc + toNum(s.total_amount), 0).toFixed(2));

    let totalItems = 0;
    let itemsWithCost = 0;
    let cogsSum = 0;
    for (const item of itemsRes.data || []) {
      if (!eligibleSaleIds.has(String(item.sale_id))) continue;
      totalItems += 1;
      if (item.unit_cost !== null && item.unit_cost !== undefined) {
        itemsWithCost += 1;
        cogsSum += toNum(item.unit_cost) * toNum(item.quantity);
      }
    }

    const expenses = Number((expRes.data || []).reduce((acc, e) => acc + toNum(e.amount), 0).toFixed(2));

    let cashInflow = 0;
    let cashOutflow = 0;
    for (const p of payRes.data || []) {
      if (p.direction === 'inflow') cashInflow += toNum(p.amount);
      else if (p.direction === 'outflow') cashOutflow += toNum(p.amount);
    }

    let outstandingReceivables = 0;
    for (const r of recRes.data || []) {
      const rem = toNum(r.original_amount) - toNum(r.amount_paid);
      if (rem > 0.009) outstandingReceivables += rem;
    }

    const hasCompleteCogs = totalItems > 0 && itemsWithCost === totalItems;
    const cogs = hasCompleteCogs ? Number(cogsSum.toFixed(2)) : null;
    const grossProfit = cogs !== null ? Number((revenue - cogs).toFixed(2)) : null;
    const netProfit = grossProfit !== null ? Number((grossProfit - expenses).toFixed(2)) : null;
    const profitMarginPercent =
      netProfit !== null && revenue > 0 ? Number(((netProfit / revenue) * 100).toFixed(2)) : null;

    res.json({
      accounting: {
        salesCount,
        revenue,
        cogs,
        cogsCoverage: {
          totalLineItems: totalItems,
          lineItemsWithPurchaseCost: itemsWithCost,
          complete: hasCompleteCogs,
        },
        expenses,
        grossProfit,
        netProfit,
        profitMarginPercent,
        note: hasCompleteCogs
          ? 'Calculated strictly from recorded sales revenue, complete item purchase costs, and recorded expenses.'
          : totalItems === 0
            ? 'No completed sales in selected period.'
            : 'Profit is withheld because one or more sold line items do not have a recorded purchase cost.',
      },
      cashFlow: {
        cashInflow: Number(cashInflow.toFixed(2)),
        cashOutflow: Number(cashOutflow.toFixed(2)),
        netCashFlow: Number((cashInflow - cashOutflow).toFixed(2)),
        outstandingReceivables: Number(outstandingReceivables.toFixed(2)),
        note: 'Cash flow reflects actual recorded inflows and outflows in the payment ledger and is distinct from accrual profit.',
      },
    });
    return;
  }

  const dateFilter = (col: string) => {
    const clauses: string[] = [];
    const vals: string[] = [];
    if (from) {
      clauses.push(`${col} >= ?`);
      vals.push(from);
    }
    if (to) {
      clauses.push(`${col} <= ?`);
      vals.push(to);
    }
    return { sql: clauses.length ? ' AND ' + clauses.join(' AND ') : '', vals };
  };

  const sFilter = dateFilter('sale_date');
  const eFilter = dateFilter('expense_date');
  const pFilter = dateFilter('payment_date');

  const salesRow = db
    .prepare(
      `SELECT COUNT(*) AS count, COALESCE(SUM(total_amount), 0) AS revenue
       FROM sales WHERE business_id = ? AND status != 'returned'${sFilter.sql}`
    )
    .get(businessId, ...sFilter.vals) as { count: number; revenue: number };

  const cogsRow = db
    .prepare(
      `SELECT
        COUNT(*) AS total_items,
        SUM(CASE WHEN si.unit_cost IS NOT NULL THEN 1 ELSE 0 END) AS items_with_cost,
        COALESCE(SUM(CASE WHEN si.unit_cost IS NOT NULL THEN si.unit_cost * si.quantity ELSE 0 END), 0) AS cogs
       FROM sale_items si
       INNER JOIN sales s ON s.id = si.sale_id
       WHERE s.business_id = ? AND s.status != 'returned'${sFilter.sql}`
    )
    .get(businessId, ...sFilter.vals) as {
    total_items: number;
    items_with_cost: number | null;
    cogs: number;
  };

  const expenseRow = db
    .prepare(
      `SELECT COALESCE(SUM(amount), 0) AS total_expenses
       FROM expenses WHERE business_id = ?${eFilter.sql}`
    )
    .get(businessId, ...eFilter.vals) as { total_expenses: number };

  const cashRow = db
    .prepare(
      `SELECT
        COALESCE(SUM(CASE WHEN direction = 'inflow' THEN amount ELSE 0 END), 0) AS cash_inflow,
        COALESCE(SUM(CASE WHEN direction = 'outflow' THEN amount ELSE 0 END), 0) AS cash_outflow
       FROM payments WHERE business_id = ?${pFilter.sql}`
    )
    .get(businessId, ...pFilter.vals) as { cash_inflow: number; cash_outflow: number };

  const receivablesRow = db
    .prepare(
      `SELECT COALESCE(SUM(original_amount - amount_paid), 0) AS outstanding
       FROM receivables WHERE business_id = ? AND (original_amount - amount_paid) > 0.009`
    )
    .get(businessId) as { outstanding: number };

  const hasCompleteCogs =
    cogsRow.total_items > 0 && Number(cogsRow.items_with_cost || 0) === cogsRow.total_items;

  const revenue = Number(salesRow.revenue.toFixed(2));
  const cogs = hasCompleteCogs ? Number(cogsRow.cogs.toFixed(2)) : null;
  const expenses = Number(expenseRow.total_expenses.toFixed(2));
  const grossProfit = cogs !== null ? Number((revenue - cogs).toFixed(2)) : null;
  const netProfit = grossProfit !== null ? Number((grossProfit - expenses).toFixed(2)) : null;
  const profitMarginPercent =
    netProfit !== null && revenue > 0 ? Number(((netProfit / revenue) * 100).toFixed(2)) : null;

  res.json({
    accounting: {
      salesCount: salesRow.count,
      revenue,
      cogs,
      cogsCoverage: {
        totalLineItems: cogsRow.total_items,
        lineItemsWithPurchaseCost: Number(cogsRow.items_with_cost || 0),
        complete: hasCompleteCogs,
      },
      expenses,
      grossProfit,
      netProfit,
      profitMarginPercent,
      note: hasCompleteCogs
        ? 'Calculated strictly from recorded sales revenue, complete item purchase costs, and recorded expenses.'
        : cogsRow.total_items === 0
          ? 'No completed sales in selected period.'
          : 'Profit is withheld because one or more sold line items do not have a recorded purchase cost.',
    },
    cashFlow: {
      cashInflow: Number(cashRow.cash_inflow.toFixed(2)),
      cashOutflow: Number(cashRow.cash_outflow.toFixed(2)),
      netCashFlow: Number((cashRow.cash_inflow - cashRow.cash_outflow).toFixed(2)),
      outstandingReceivables: Number(receivablesRow.outstanding.toFixed(2)),
      note: 'Cash flow reflects actual recorded inflows and outflows in the payment ledger and is distinct from accrual profit.',
    },
  });
});

// ========================
// BILLING (Department 06)
// ========================

router.get('/billing/invoices', async (req: AuthedRequest, res) => {
  const { businessId } = req.auth!;

  if (req.supabase) {
    const supabase = req.supabase;
    const [invRes, custRes] = await Promise.all([
      supabase
        .from('invoices')
        .select('*')
        .eq('business_id', businessId)
        .order('invoice_date', { ascending: false })
        .order('created_at', { ascending: false }),
      supabase.from('customers').select('id, name, phone, email, address').eq('business_id', businessId),
    ]);

    if (invRes.error) {
      res.status(500).json({ error: invRes.error.message });
      return;
    }

    const custMap = new Map<string, { name: string; phone: string; email: string; address: string }>();
    for (const c of custRes.data || []) {
      custMap.set(String(c.id), {
        name: String(c.name || ''),
        phone: String(c.phone || ''),
        email: String(c.email || ''),
        address: String(c.address || ''),
      });
    }

    const invoices = (invRes.data || []).map((i) => {
      const cust = i.customer_id ? custMap.get(String(i.customer_id)) : undefined;
      return {
        ...normalizeInvoiceRow(i as Record<string, unknown>),
        customer_name: cust?.name || null,
        customer_phone: cust?.phone || null,
        customer_email: cust?.email || null,
        customer_address: cust?.address || null,
      };
    });

    res.json({ invoices });
    return;
  }

  const rows = db
    .prepare(
      `SELECT i.*, c.name AS customer_name, c.phone AS customer_phone, c.email AS customer_email, c.address AS customer_address
       FROM invoices i
       LEFT JOIN customers c ON c.id = i.customer_id
       WHERE i.business_id = ?
       ORDER BY i.invoice_date DESC, i.created_at DESC`
    )
    .all(businessId);
  res.json({ invoices: rows });
});

router.get('/billing/invoices/:id', async (req: AuthedRequest, res) => {
  const { businessId } = req.auth!;

  if (req.supabase) {
    const supabase = req.supabase;
    const { data: inv } = await supabase
      .from('invoices')
      .select('*')
      .eq('id', req.params.id)
      .eq('business_id', businessId)
      .maybeSingle();

    if (!inv) {
      res.status(404).json({ error: 'Invoice not found.' });
      return;
    }

    const [custRes, itemsRes, bizRes, payRes] = await Promise.all([
      inv.customer_id
        ? supabase
            .from('customers')
            .select('name, phone, email, address')
            .eq('id', inv.customer_id)
            .eq('business_id', businessId)
            .maybeSingle()
        : Promise.resolve({ data: null }),
      supabase.from('invoice_items').select('*').eq('invoice_id', req.params.id).eq('business_id', businessId),
      supabase.from('businesses').select('*').eq('id', businessId).maybeSingle(),
      supabase
        .from('payments')
        .select('*')
        .eq('invoice_id', req.params.id)
        .eq('business_id', businessId)
        .order('payment_date', { ascending: false }),
    ]);

    const invoice = {
      ...normalizeInvoiceRow(inv as Record<string, unknown>),
      customer_name: custRes.data?.name || null,
      customer_phone: custRes.data?.phone || null,
      customer_email: custRes.data?.email || null,
      customer_address: custRes.data?.address || null,
    };

    const items = (itemsRes.data || []).map((i) => ({
      ...i,
      quantity: toNum(i.quantity),
      unit_price: toNum(i.unit_price),
      line_total: toNum(i.line_total),
    }));

    const business = bizRes.data
      ? {
          ...bizRes.data,
          is_demo: toFlag(bizRes.data.is_demo),
          tax_rate_percent: toNum(bizRes.data.tax_rate_percent),
        }
      : null;

    const payments = (payRes.data || []).map((p) => ({ ...p, amount: toNum(p.amount) }));

    res.json({ invoice, items, business, payments });
    return;
  }

  const invoice = db
    .prepare(
      `SELECT i.*, c.name AS customer_name, c.phone AS customer_phone, c.email AS customer_email, c.address AS customer_address
       FROM invoices i
       LEFT JOIN customers c ON c.id = i.customer_id
       WHERE i.id = ? AND i.business_id = ?`
    )
    .get(req.params.id, businessId);
  if (!invoice) {
    res.status(404).json({ error: 'Invoice not found.' });
    return;
  }
  const items = db
    .prepare('SELECT * FROM invoice_items WHERE invoice_id = ? AND business_id = ?')
    .all(req.params.id, businessId);
  const business = db.prepare('SELECT * FROM businesses WHERE id = ?').get(businessId);
  const payments = db
    .prepare('SELECT * FROM payments WHERE invoice_id = ? AND business_id = ? ORDER BY payment_date DESC')
    .all(req.params.id, businessId);

  res.json({ invoice, items, business, payments });
});

const createInvoiceSchema = z.object({
  customerId: z.string().nullable().optional(),
  invoiceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  discountAmount: z.number().min(0).default(0),
  taxLabel: z.string().trim().max(40).default('Tax'),
  taxRate: z.number().min(0).max(100).default(0),
  amountPaid: z.number().min(0).default(0),
  paymentMethod: z.string().trim().max(60).optional().default('Bank Transfer'),
  notes: z.string().trim().max(1000).optional().default(''),
  items: z
    .array(
      z.object({
        productId: z.string().nullable().optional(),
        description: z.string().trim().min(1).max(200),
        quantity: z.number().int().positive(),
        unitPrice: z.number().min(0),
      })
    )
    .min(1, 'Add at least one line item.'),
});

router.post('/billing/invoices', requirePermission('manage_billing'), async (req: AuthedRequest, res) => {
  const parsed = createInvoiceSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid invoice details.' });
    return;
  }

  const { businessId, userId } = req.auth!;
  const d = parsed.data;
  const invoiceId = generateId();
  const now = new Date().toISOString();

  const subtotal = Number(
    d.items.reduce((acc, item) => acc + item.quantity * item.unitPrice, 0).toFixed(2)
  );
  const taxable = Math.max(0, Number((subtotal - d.discountAmount).toFixed(2)));
  const taxAmount = Number(((taxable * d.taxRate) / 100).toFixed(2));
  const totalAmount = Number((taxable + taxAmount).toFixed(2));
  const paid = Number(Math.min(d.amountPaid, totalAmount).toFixed(2));
  const paymentStatus: 'paid' | 'partial' | 'unpaid' =
    paid >= totalAmount - 0.009 ? 'paid' : paid > 0.009 ? 'partial' : 'unpaid';

  if (req.supabase) {
    const supabase = req.supabase;
    const [{ data: business }, { count: invCount }] = await Promise.all([
      supabase.from('businesses').select('invoice_prefix').eq('id', businessId).maybeSingle(),
      supabase.from('invoices').select('id', { count: 'exact', head: true }).eq('business_id', businessId),
    ]);

    const prefix = String(business?.invoice_prefix || 'INV').toUpperCase();
    const invoiceNumber = `${prefix}-${String((invCount || 0) + 1).padStart(5, '0')}`;

    const { data: created, error } = await supabase
      .from('invoices')
      .insert({
        id: invoiceId,
        business_id: businessId,
        invoice_number: invoiceNumber,
        customer_id: d.customerId || null,
        invoice_date: d.invoiceDate,
        due_date: d.dueDate,
        subtotal,
        discount_amount: d.discountAmount,
        tax_label: d.taxLabel,
        tax_rate: d.taxRate,
        tax_amount: taxAmount,
        total_amount: totalAmount,
        amount_paid: paid,
        payment_status: paymentStatus,
        notes: d.notes,
        created_by: userId,
        created_at: now,
      })
      .select('*')
      .single();

    if (error || !created) {
      res.status(500).json({ error: error?.message || 'Unable to create invoice.' });
      return;
    }

    await supabase.from('invoice_items').insert(
      d.items.map((item) => ({
        id: generateId(),
        business_id: businessId,
        invoice_id: invoiceId,
        product_id: item.productId || null,
        description: item.description,
        quantity: item.quantity,
        unit_price: item.unitPrice,
        line_total: Number((item.quantity * item.unitPrice).toFixed(2)),
      }))
    );

    if (paid > 0.009) {
      await supabase.from('payments').insert({
        id: generateId(),
        business_id: businessId,
        direction: 'inflow',
        customer_id: d.customerId || null,
        invoice_id: invoiceId,
        amount: paid,
        payment_method: d.paymentMethod,
        payment_date: d.invoiceDate,
        reference_number: invoiceNumber,
        notes: `Payment on invoice ${invoiceNumber}`,
        recorded_by: userId,
        created_at: now,
      });
    }

    recordAuditLog({
      businessId,
      userId,
      action: 'billing.invoice_created',
      entityType: 'invoice',
      entityId: invoiceId,
      details: { invoiceNumber, totalAmount, paymentStatus },
      ipAddress: getClientIp(req),
      supabase,
    });

    res.status(201).json({ invoice: normalizeInvoiceRow(created as Record<string, unknown>) });
    return;
  }

  const business = db
    .prepare('SELECT invoice_prefix FROM businesses WHERE id = ?')
    .get(businessId) as { invoice_prefix: string };
  const countRow = db
    .prepare('SELECT COUNT(*) AS cnt FROM invoices WHERE business_id = ?')
    .get(businessId) as { cnt: number };

  const prefix = (business?.invoice_prefix || 'INV').toUpperCase();
  const invoiceNumber = `${prefix}-${String(countRow.cnt + 1).padStart(5, '0')}`;

  runTransaction(() => {
    db.prepare(
      `INSERT INTO invoices
        (id, business_id, invoice_number, customer_id, invoice_date, due_date, subtotal, discount_amount, tax_label, tax_rate, tax_amount, total_amount, amount_paid, payment_status, notes, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      invoiceId,
      businessId,
      invoiceNumber,
      d.customerId || null,
      d.invoiceDate,
      d.dueDate,
      subtotal,
      d.discountAmount,
      d.taxLabel,
      d.taxRate,
      taxAmount,
      totalAmount,
      paid,
      paymentStatus,
      d.notes,
      userId,
      now
    );

    for (const item of d.items) {
      db.prepare(
        `INSERT INTO invoice_items
          (id, business_id, invoice_id, product_id, description, quantity, unit_price, line_total)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        generateId(),
        businessId,
        invoiceId,
        item.productId || null,
        item.description,
        item.quantity,
        item.unitPrice,
        Number((item.quantity * item.unitPrice).toFixed(2))
      );
    }

    if (paid > 0.009) {
      db.prepare(
        `INSERT INTO payments
          (id, business_id, direction, customer_id, invoice_id, amount, payment_method, payment_date, reference_number, notes, recorded_by, created_at)
         VALUES (?, ?, 'inflow', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        generateId(),
        businessId,
        d.customerId || null,
        invoiceId,
        paid,
        d.paymentMethod,
        d.invoiceDate,
        invoiceNumber,
        `Payment on invoice ${invoiceNumber}`,
        userId,
        now
      );
    }

    recordAuditLog({
      businessId,
      userId,
      action: 'billing.invoice_created',
      entityType: 'invoice',
      entityId: invoiceId,
      details: { invoiceNumber, totalAmount, paymentStatus },
      ipAddress: getClientIp(req),
    });
  });

  const invoice = db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoiceId);
  res.status(201).json({ invoice });
});

router.post('/billing/invoices/:id/payment', requirePermission('manage_billing'), async (req: AuthedRequest, res) => {
  const parsed = payReceivableSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid payment input.' });
    return;
  }

  const { businessId, userId } = req.auth!;
  const d = parsed.data;

  if (req.supabase) {
    const supabase = req.supabase;
    const { data: inv } = await supabase
      .from('invoices')
      .select('id, invoice_number, customer_id, total_amount, amount_paid')
      .eq('id', req.params.id)
      .eq('business_id', businessId)
      .maybeSingle();

    if (!inv) {
      res.status(404).json({ error: 'Invoice not found.' });
      return;
    }

    const total = toNum(inv.total_amount);
    const paid = toNum(inv.amount_paid);
    const remaining = Number((total - paid).toFixed(2));
    if (d.amount > remaining + 0.009) {
      res.status(400).json({ error: `Payment exceeds remaining invoice balance (${remaining.toFixed(2)}).` });
      return;
    }

    const nextPaid = Number((paid + d.amount).toFixed(2));
    const nextStatus = nextPaid >= total - 0.009 ? 'paid' : 'partial';
    const now = new Date().toISOString();

    const { error: updErr } = await supabase
      .from('invoices')
      .update({ amount_paid: nextPaid, payment_status: nextStatus })
      .eq('id', inv.id)
      .eq('business_id', businessId);

    if (updErr) {
      res.status(500).json({ error: updErr.message });
      return;
    }

    await supabase.from('payments').insert({
      id: generateId(),
      business_id: businessId,
      direction: 'inflow',
      customer_id: inv.customer_id || null,
      invoice_id: inv.id,
      amount: d.amount,
      payment_method: d.paymentMethod,
      payment_date: d.paymentDate,
      reference_number: d.referenceNumber || String(inv.invoice_number),
      notes: d.notes || `Payment recorded for ${inv.invoice_number}`,
      recorded_by: userId,
      created_at: now,
    });

    recordAuditLog({
      businessId,
      userId,
      action: 'billing.invoice_payment',
      entityType: 'invoice',
      entityId: String(inv.id),
      details: { invoiceNumber: inv.invoice_number, amount: d.amount },
      ipAddress: getClientIp(req),
      supabase,
    });

    res.json({ success: true });
    return;
  }

  try {
    runTransaction(() => {
      const inv = db
        .prepare('SELECT * FROM invoices WHERE id = ? AND business_id = ?')
        .get(req.params.id, businessId) as
        | {
            id: string;
            invoice_number: string;
            customer_id: string | null;
            total_amount: number;
            amount_paid: number;
          }
        | undefined;
      if (!inv) throw new Error('NOT_FOUND:Invoice not found.');

      const remaining = Number((inv.total_amount - inv.amount_paid).toFixed(2));
      if (d.amount > remaining + 0.009) {
        throw new Error(`BAD_REQUEST:Payment exceeds remaining invoice balance (${remaining.toFixed(2)}).`);
      }

      const nextPaid = Number((inv.amount_paid + d.amount).toFixed(2));
      const nextStatus = nextPaid >= inv.total_amount - 0.009 ? 'paid' : 'partial';
      const now = new Date().toISOString();

      db.prepare('UPDATE invoices SET amount_paid = ?, payment_status = ? WHERE id = ?').run(
        nextPaid,
        nextStatus,
        inv.id
      );

      db.prepare(
        `INSERT INTO payments
          (id, business_id, direction, customer_id, invoice_id, amount, payment_method, payment_date, reference_number, notes, recorded_by, created_at)
         VALUES (?, ?, 'inflow', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        generateId(),
        businessId,
        inv.customer_id,
        inv.id,
        d.amount,
        d.paymentMethod,
        d.paymentDate,
        d.referenceNumber || inv.invoice_number,
        d.notes || `Payment recorded for ${inv.invoice_number}`,
        userId,
        now
      );

      recordAuditLog({
        businessId,
        userId,
        action: 'billing.invoice_payment',
        entityType: 'invoice',
        entityId: inv.id,
        details: { invoiceNumber: inv.invoice_number, amount: d.amount },
        ipAddress: getClientIp(req),
      });
    });

    res.json({ success: true });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Unable to record invoice payment.';
    if (msg.startsWith('NOT_FOUND:')) {
      res.status(404).json({ error: msg.replace('NOT_FOUND:', '') });
      return;
    }
    if (msg.startsWith('BAD_REQUEST:')) {
      res.status(400).json({ error: msg.replace('BAD_REQUEST:', '') });
      return;
    }
    res.status(500).json({ error: 'Unable to record invoice payment.' });
  }
});

export default router;
