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
  normalizeCustomerRow,
  normalizeProductRow,
  normalizeReceivableRow,
  normalizeSaleRow,
  toFlag,
  toNullableNum,
  toNum,
} from '../services/supabase.ts';

const router = Router();
router.use(requireAuth);

// =========================
// CUSTOMERS (Department 03)
// =========================

const customerSchema = z.object({
  name: z.string().trim().min(2, 'Customer name is required.').max(160),
  phone: z
    .string()
    .trim()
    .min(7, 'Enter a valid mobile or phone number.')
    .max(30)
    .regex(/^[+\d\s\-()]+$/, 'Phone number contains invalid characters.'),
  phoneVerified: z.boolean().optional().default(false),
  smsConsent: z.boolean().optional().default(false),
  smsOptedOut: z.boolean().optional().default(false),
  email: z.string().trim().email('Enter a valid email address.').or(z.literal('')).optional().default(''),
  address: z.string().trim().max(300).optional().default(''),
  region: z.string().trim().max(100).optional().default(''),
  notes: z.string().trim().max(1000).optional().default(''),
  segment: z.enum(['regular', 'vip', 'wholesale', 'credit', 'new']).optional().default('regular'),
  loyaltyPoints: z.number().int().min(0).max(1000000).optional().default(0),
  communicationPref: z.enum(['sms', 'whatsapp', 'email', 'phone', 'none']).optional().default('sms'),
  feedbackRating: z.number().int().min(1).max(5).nullable().optional(),
  feedbackNotes: z.string().trim().max(500).optional().default(''),
});

router.get('/customers', requirePermission('view_customers'), async (req: AuthedRequest, res) => {
  const { businessId } = req.auth!;
  const search = String(req.query.search || '').trim().toLowerCase();
  const filter = String(req.query.filter || 'all');

  if (req.supabase) {
    const supabase = req.supabase;
    const [custRes, salesRes, payRes, recRes] = await Promise.all([
      supabase.from('customers').select('*').eq('business_id', businessId).order('created_at', { ascending: false }),
      supabase.from('sales').select('customer_id, total_amount, status').eq('business_id', businessId),
      supabase
        .from('payments')
        .select('customer_id, amount')
        .eq('business_id', businessId)
        .eq('direction', 'inflow'),
      supabase.from('receivables').select('customer_id, original_amount, amount_paid').eq('business_id', businessId),
    ]);

    if (custRes.error) {
      res.status(500).json({ error: custRes.error.message });
      return;
    }

    const salesTotals = new Map<string, { purchases: number; count: number }>();
    for (const s of salesRes.data || []) {
      if (!s.customer_id) continue;
      const cid = String(s.customer_id);
      const entry = salesTotals.get(cid) || { purchases: 0, count: 0 };
      entry.count += 1;
      if (s.status !== 'returned') {
        entry.purchases = Number((entry.purchases + toNum(s.total_amount)).toFixed(2));
      }
      salesTotals.set(cid, entry);
    }

    const payTotals = new Map<string, number>();
    for (const p of payRes.data || []) {
      if (!p.customer_id) continue;
      const cid = String(p.customer_id);
      payTotals.set(cid, Number(((payTotals.get(cid) || 0) + toNum(p.amount)).toFixed(2)));
    }

    const outstandingTotals = new Map<string, number>();
    for (const r of recRes.data || []) {
      if (!r.customer_id) continue;
      const rem = Number((toNum(r.original_amount) - toNum(r.amount_paid)).toFixed(2));
      if (rem > 0.009) {
        const cid = String(r.customer_id);
        outstandingTotals.set(cid, Number(((outstandingTotals.get(cid) || 0) + rem).toFixed(2)));
      }
    }

    const rows: Array<Record<string, unknown>> = (custRes.data || []).map((raw) => {
      const c = normalizeCustomerRow(raw as Record<string, unknown>);
      const cid = String(c.id);
      const st = salesTotals.get(cid) || { purchases: 0, count: 0 };
      return {
        ...c,
        total_purchases: st.purchases,
        sales_count: st.count,
        total_payments: payTotals.get(cid) || 0,
        outstanding_balance: outstandingTotals.get(cid) || 0,
      };
    });

    const filtered = rows.filter((row) => {
      const matchesSearch =
        !search ||
        String(row.name).toLowerCase().includes(search) ||
        String(row.phone).toLowerCase().includes(search) ||
        String(row.email || '').toLowerCase().includes(search) ||
        String(row.region || '').toLowerCase().includes(search);

      if (!matchesSearch) return false;
      if (filter === 'outstanding') return Number(row.outstanding_balance) > 0.009;
      if (filter === 'verified') return Number(row.phone_verified) === 1;
      return true;
    });

    res.json({ customers: filtered });
    return;
  }

  const rows = db
    .prepare(
      `SELECT
        c.*,
        COALESCE((SELECT SUM(s.total_amount) FROM sales s WHERE s.business_id = c.business_id AND s.customer_id = c.id AND s.status != 'returned'), 0) AS total_purchases,
        COALESCE((SELECT COUNT(*) FROM sales s WHERE s.business_id = c.business_id AND s.customer_id = c.id), 0) AS sales_count,
        COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.business_id = c.business_id AND p.customer_id = c.id AND p.direction = 'inflow'), 0) AS total_payments,
        COALESCE((SELECT SUM(r.original_amount - r.amount_paid) FROM receivables r WHERE r.business_id = c.business_id AND r.customer_id = c.id AND (r.original_amount - r.amount_paid) > 0.009), 0) AS outstanding_balance
       FROM customers c
       WHERE c.business_id = ?
       ORDER BY c.created_at DESC`
    )
    .all(businessId) as Array<Record<string, unknown>>;

  const filtered = rows.filter((row) => {
    const matchesSearch =
      !search ||
      String(row.name).toLowerCase().includes(search) ||
      String(row.phone).toLowerCase().includes(search) ||
      String(row.email || '').toLowerCase().includes(search) ||
      String(row.region || '').toLowerCase().includes(search);

    if (!matchesSearch) return false;
    if (filter === 'outstanding') return Number(row.outstanding_balance) > 0.009;
    if (filter === 'verified') return Number(row.phone_verified) === 1;
    return true;
  });

  res.json({ customers: filtered });
});

router.post('/customers', requirePermission('manage_customers'), async (req: AuthedRequest, res) => {
  const parsed = customerSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid customer details.' });
    return;
  }

  const { businessId, userId } = req.auth!;
  const id = generateId();
  const now = new Date().toISOString();
  const d = parsed.data;

  if (req.supabase) {
    const baseRow = {
      id,
      business_id: businessId,
      name: d.name,
      phone: d.phone,
      phone_verified: d.phoneVerified,
      sms_consent: d.smsConsent,
      sms_consent_updated_at: d.smsConsent ? now : null,
      sms_opted_out: d.smsOptedOut,
      email: d.email,
      address: d.address,
      region: d.region,
      notes: d.notes,
      created_at: now,
      updated_at: now,
    };
    let { data, error } = await req.supabase
      .from('customers')
      .insert({
        ...baseRow,
        segment: d.segment,
        loyalty_points: d.loyaltyPoints,
        communication_pref: d.communicationPref,
        feedback_rating: d.feedbackRating ?? null,
        feedback_notes: d.feedbackNotes,
      })
      .select('*')
      .single();

    if (error && (error.code === '42703' || error.code === 'PGRST204')) {
      const retry = await req.supabase.from('customers').insert(baseRow).select('*').single();
      data = retry.data;
      error = retry.error;
    }

    if (error || !data) {
      res.status(500).json({ error: error?.message || 'Unable to save customer.' });
      return;
    }

    recordAuditLog({
      businessId,
      userId,
      action: 'customer.created',
      entityType: 'customer',
      entityId: id,
      details: { name: d.name },
      ipAddress: getClientIp(req),
      supabase: req.supabase,
    });

    res.status(201).json({ customer: normalizeCustomerRow(data as Record<string, unknown>) });
    return;
  }

  db.prepare(
    `INSERT INTO customers
      (id, business_id, name, phone, phone_verified, sms_consent, sms_consent_updated_at, sms_opted_out, email, address, region, notes, segment, loyalty_points, communication_pref, feedback_rating, feedback_notes, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    businessId,
    d.name,
    d.phone,
    d.phoneVerified ? 1 : 0,
    d.smsConsent ? 1 : 0,
    d.smsConsent ? now : null,
    d.smsOptedOut ? 1 : 0,
    d.email,
    d.address,
    d.region,
    d.notes,
    d.segment,
    d.loyaltyPoints,
    d.communicationPref,
    d.feedbackRating ?? null,
    d.feedbackNotes,
    now,
    now
  );

  recordAuditLog({
    businessId,
    userId,
    action: 'customer.created',
    entityType: 'customer',
    entityId: id,
    details: { name: d.name },
    ipAddress: getClientIp(req),
  });

  const customer = db.prepare('SELECT * FROM customers WHERE id = ? AND business_id = ?').get(id, businessId);
  res.status(201).json({ customer });
});

router.put('/customers/:id', requirePermission('manage_customers'), async (req: AuthedRequest, res) => {
  const parsed = customerSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid customer details.' });
    return;
  }
  const { businessId, userId } = req.auth!;
  const d = parsed.data;
  const now = new Date().toISOString();

  if (req.supabase) {
    const { data: existing } = await req.supabase
      .from('customers')
      .select('id')
      .eq('id', req.params.id)
      .eq('business_id', businessId)
      .maybeSingle();

    if (!existing) {
      res.status(404).json({ error: 'Customer not found.' });
      return;
    }

    const baseUpdate = {
      name: d.name,
      phone: d.phone,
      phone_verified: d.phoneVerified,
      sms_consent: d.smsConsent,
      sms_consent_updated_at: now,
      sms_opted_out: d.smsOptedOut,
      email: d.email,
      address: d.address,
      region: d.region,
      notes: d.notes,
      updated_at: now,
    };

    let { data: updated, error } = await req.supabase
      .from('customers')
      .update({
        ...baseUpdate,
        segment: d.segment,
        loyalty_points: d.loyaltyPoints,
        communication_pref: d.communicationPref,
        feedback_rating: d.feedbackRating ?? null,
        feedback_notes: d.feedbackNotes,
      })
      .eq('id', req.params.id)
      .eq('business_id', businessId)
      .select('*')
      .single();

    if (error && (error.code === '42703' || error.code === 'PGRST204')) {
      const retry = await req.supabase
        .from('customers')
        .update(baseUpdate)
        .eq('id', req.params.id)
        .eq('business_id', businessId)
        .select('*')
        .single();
      updated = retry.data;
      error = retry.error;
    }

    if (error || !updated) {
      res.status(500).json({ error: error?.message || 'Unable to update customer.' });
      return;
    }

    if (!d.smsConsent || d.smsOptedOut) {
      await req.supabase
        .from('sms_reminders')
        .update({
          status: 'cancelled',
          cancelled_reason: 'Customer consent withdrawn or opted out',
          updated_at: now,
        })
        .eq('business_id', businessId)
        .eq('customer_id', String(req.params.id))
        .in('status', ['scheduled', 'paused']);
    }

    recordAuditLog({
      businessId,
      userId,
      action: 'customer.updated',
      entityType: 'customer',
      entityId: String(req.params.id),
      details: { name: d.name },
      ipAddress: getClientIp(req),
      supabase: req.supabase,
    });

    res.json({ customer: normalizeCustomerRow(updated as Record<string, unknown>) });
    return;
  }

  const existing = db
    .prepare('SELECT id FROM customers WHERE id = ? AND business_id = ?')
    .get(req.params.id, businessId);
  if (!existing) {
    res.status(404).json({ error: 'Customer not found.' });
    return;
  }

  db.prepare(
    `UPDATE customers
     SET name = ?, phone = ?, phone_verified = ?, sms_consent = ?, sms_consent_updated_at = ?, sms_opted_out = ?, email = ?, address = ?, region = ?, notes = ?, segment = ?, loyalty_points = ?, communication_pref = ?, feedback_rating = ?, feedback_notes = ?, updated_at = ?
     WHERE id = ? AND business_id = ?`
  ).run(
    d.name,
    d.phone,
    d.phoneVerified ? 1 : 0,
    d.smsConsent ? 1 : 0,
    now,
    d.smsOptedOut ? 1 : 0,
    d.email,
    d.address,
    d.region,
    d.notes,
    d.segment,
    d.loyaltyPoints,
    d.communicationPref,
    d.feedbackRating ?? null,
    d.feedbackNotes,
    now,
    req.params.id,
    businessId
  );

  // Immediately cancel scheduled reminders if customer opts out or revokes consent
  if (!d.smsConsent || d.smsOptedOut) {
    db.prepare(
      `UPDATE sms_reminders
       SET status = 'cancelled', cancelled_reason = 'Customer consent withdrawn or opted out', updated_at = ?
       WHERE business_id = ? AND customer_id = ? AND status IN ('scheduled', 'paused')`
    ).run(now, businessId, String(req.params.id));
  }

  recordAuditLog({
    businessId,
    userId,
    action: 'customer.updated',
    entityType: 'customer',
    entityId: String(req.params.id),
    details: { name: d.name },
    ipAddress: getClientIp(req),
  });

  const customer = db
    .prepare('SELECT * FROM customers WHERE id = ? AND business_id = ?')
    .get(req.params.id, businessId);
  res.json({ customer });
});

router.get('/customers/:id', requirePermission('view_customers'), async (req: AuthedRequest, res) => {
  const { businessId } = req.auth!;

  if (req.supabase) {
    const supabase = req.supabase;
    const { data: customer } = await supabase
      .from('customers')
      .select('*')
      .eq('id', req.params.id)
      .eq('business_id', businessId)
      .maybeSingle();

    if (!customer) {
      res.status(404).json({ error: 'Customer not found.' });
      return;
    }

    const [salesRes, paymentsRes, recRes] = await Promise.all([
      supabase
        .from('sales')
        .select('id, sale_number, sale_date, total_amount, amount_paid, payment_status, status, payment_method')
        .eq('business_id', businessId)
        .eq('customer_id', req.params.id)
        .order('sale_date', { ascending: false })
        .order('created_at', { ascending: false }),
      supabase
        .from('payments')
        .select('id, amount, payment_method, payment_date, reference_number, notes, direction')
        .eq('business_id', businessId)
        .eq('customer_id', req.params.id)
        .order('payment_date', { ascending: false })
        .order('created_at', { ascending: false }),
      supabase
        .from('receivables')
        .select('id, original_amount, amount_paid, due_date, notes, created_at')
        .eq('business_id', businessId)
        .eq('customer_id', req.params.id)
        .order('due_date', { ascending: true }),
    ]);

    res.json({
      customer: normalizeCustomerRow(customer as Record<string, unknown>),
      sales: (salesRes.data || []).map((s) => ({
        ...s,
        total_amount: toNum(s.total_amount),
        amount_paid: toNum(s.amount_paid),
      })),
      payments: (paymentsRes.data || []).map((p) => ({
        ...p,
        amount: toNum(p.amount),
      })),
      receivables: (recRes.data || []).map((r) => ({
        ...r,
        original_amount: toNum(r.original_amount),
        amount_paid: toNum(r.amount_paid),
      })),
    });
    return;
  }

  const customer = db
    .prepare('SELECT * FROM customers WHERE id = ? AND business_id = ?')
    .get(req.params.id, businessId);
  if (!customer) {
    res.status(404).json({ error: 'Customer not found.' });
    return;
  }

  const sales = db
    .prepare(
      `SELECT id, sale_number, sale_date, total_amount, amount_paid, payment_status, status, payment_method
       FROM sales WHERE business_id = ? AND customer_id = ? ORDER BY sale_date DESC, created_at DESC`
    )
    .all(businessId, req.params.id);

  const payments = db
    .prepare(
      `SELECT id, amount, payment_method, payment_date, reference_number, notes, direction
       FROM payments WHERE business_id = ? AND customer_id = ? ORDER BY payment_date DESC, created_at DESC`
    )
    .all(businessId, req.params.id);

  const receivables = db
    .prepare(
      `SELECT id, original_amount, amount_paid, due_date, notes, created_at
       FROM receivables WHERE business_id = ? AND customer_id = ? ORDER BY due_date ASC`
    )
    .all(businessId, req.params.id);

  res.json({ customer, sales, payments, receivables });
});

// =========================
// INVENTORY (Department 05)
// =========================

const productSchema = z.object({
  name: z.string().trim().min(2, 'Product name is required.').max(160),
  sku: z.string().trim().min(1, 'SKU or product code is required.').max(64),
  category: z.string().trim().min(1).max(80).default('General'),
  purchaseCost: z.number().min(0, 'Purchase cost cannot be negative.').nullable().optional(),
  sellingPrice: z.number().min(0, 'Selling price cannot be negative.'),
  currentStock: z.number().int().min(0, 'Stock quantity cannot be negative.').default(0),
  minStockLevel: z.number().int().min(0, 'Minimum stock level cannot be negative.').default(5),
  trackStock: z.boolean().default(true),
  unit: z.string().trim().min(1).max(24).default('pcs'),
  expiryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).or(z.literal('')).nullable().optional(),
});

router.get('/inventory/products', async (req: AuthedRequest, res) => {
  const { businessId } = req.auth!;
  const search = String(req.query.search || '').trim().toLowerCase();
  const category = String(req.query.category || 'all');

  if (req.supabase) {
    const { data, error } = await req.supabase
      .from('products')
      .select('*')
      .eq('business_id', businessId)
      .order('name', { ascending: true });

    if (error) {
      res.status(500).json({ error: error.message });
      return;
    }

    const rows = (data || []).map((p) => normalizeProductRow(p as Record<string, unknown>));
    const filtered = rows.filter((p) => {
      const matchesSearch =
        !search ||
        String(p.name).toLowerCase().includes(search) ||
        String(p.sku).toLowerCase().includes(search) ||
        String(p.category).toLowerCase().includes(search);
      const matchesCat = category === 'all' || p.category === category;
      return matchesSearch && matchesCat;
    });

    res.json({ products: filtered });
    return;
  }

  const rows = db
    .prepare('SELECT * FROM products WHERE business_id = ? ORDER BY name ASC')
    .all(businessId) as Array<Record<string, unknown>>;

  const filtered = rows.filter((p) => {
    const matchesSearch =
      !search ||
      String(p.name).toLowerCase().includes(search) ||
      String(p.sku).toLowerCase().includes(search) ||
      String(p.category).toLowerCase().includes(search);
    const matchesCat = category === 'all' || p.category === category;
    return matchesSearch && matchesCat;
  });

  res.json({ products: filtered });
});

router.post('/inventory/products', requirePermission('manage_inventory'), async (req: AuthedRequest, res) => {
  const parsed = productSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid product details.' });
    return;
  }

  const { businessId, userId } = req.auth!;
  const d = parsed.data;
  const id = generateId();
  const now = new Date().toISOString();

  if (req.supabase) {
    const supabase = req.supabase;
    const { data: existingSkus } = await supabase
      .from('products')
      .select('id, sku')
      .eq('business_id', businessId);

    const dup = (existingSkus || []).find((p) => String(p.sku).toLowerCase() === d.sku.toLowerCase());
    if (dup) {
      res.status(409).json({ error: `A product with SKU "${d.sku}" already exists.` });
      return;
    }

    const baseProduct = {
      id,
      business_id: businessId,
      name: d.name,
      sku: d.sku.toUpperCase(),
      category: d.category,
      purchase_cost: d.purchaseCost ?? null,
      selling_price: d.sellingPrice,
      current_stock: d.currentStock,
      min_stock_level: d.minStockLevel,
      track_stock: d.trackStock,
      unit: d.unit,
      created_at: now,
      updated_at: now,
    };

    let { data: created, error } = await supabase
      .from('products')
      .insert({ ...baseProduct, expiry_date: d.expiryDate || null })
      .select('*')
      .single();

    if (error && (error.code === '42703' || error.code === 'PGRST204')) {
      const retry = await supabase.from('products').insert(baseProduct).select('*').single();
      created = retry.data;
      error = retry.error;
    }

    if (error || !created) {
      res.status(500).json({ error: error?.message || 'Unable to create product.' });
      return;
    }

    if (d.trackStock && d.currentStock > 0) {
      await supabase.from('stock_movements').insert({
        id: generateId(),
        business_id: businessId,
        product_id: id,
        movement_type: 'in',
        quantity_delta: d.currentStock,
        balance_after: d.currentStock,
        reference_type: 'initial_stock',
        reference_id: id,
        reason: 'Opening stock balance',
        performed_by: userId,
        created_at: now,
      });
    }

    recordAuditLog({
      businessId,
      userId,
      action: 'inventory.product_created',
      entityType: 'product',
      entityId: id,
      details: { sku: d.sku.toUpperCase(), name: d.name, openingStock: d.currentStock },
      ipAddress: getClientIp(req),
      supabase,
    });

    await evaluateBusinessAlertsPg(supabase, businessId, userId);

    res.status(201).json({ product: normalizeProductRow(created as Record<string, unknown>) });
    return;
  }

  const dup = db
    .prepare('SELECT id FROM products WHERE business_id = ? AND LOWER(sku) = LOWER(?)')
    .get(businessId, d.sku);
  if (dup) {
    res.status(409).json({ error: `A product with SKU "${d.sku}" already exists.` });
    return;
  }

  runTransaction(() => {
    db.prepare(
      `INSERT INTO products
        (id, business_id, name, sku, category, purchase_cost, selling_price, current_stock, min_stock_level, track_stock, unit, expiry_date, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      businessId,
      d.name,
      d.sku.toUpperCase(),
      d.category,
      d.purchaseCost ?? null,
      d.sellingPrice,
      d.currentStock,
      d.minStockLevel,
      d.trackStock ? 1 : 0,
      d.unit,
      d.expiryDate || null,
      now,
      now
    );

    if (d.trackStock && d.currentStock > 0) {
      db.prepare(
        `INSERT INTO stock_movements
          (id, business_id, product_id, movement_type, quantity_delta, balance_after, reference_type, reference_id, reason, performed_by, created_at)
         VALUES (?, ?, ?, 'in', ?, ?, 'initial_stock', ?, 'Opening stock balance', ?, ?)`
      ).run(generateId(), businessId, id, d.currentStock, d.currentStock, id, userId, now);
    }

    recordAuditLog({
      businessId,
      userId,
      action: 'inventory.product_created',
      entityType: 'product',
      entityId: id,
      details: { sku: d.sku.toUpperCase(), name: d.name, openingStock: d.currentStock },
      ipAddress: getClientIp(req),
    });
  });

  evaluateBusinessAlerts(businessId, userId);

  const product = db.prepare('SELECT * FROM products WHERE id = ?').get(id);
  res.status(201).json({ product });
});

router.put('/inventory/products/:id', requirePermission('manage_inventory'), async (req: AuthedRequest, res) => {
  const updateSchema = productSchema.omit({ currentStock: true });
  const parsed = updateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid product update.' });
    return;
  }

  const { businessId, userId } = req.auth!;
  const d = parsed.data;
  const now = new Date().toISOString();

  if (req.supabase) {
    const supabase = req.supabase;
    const { data: existing } = await supabase
      .from('products')
      .select('id')
      .eq('id', req.params.id)
      .eq('business_id', businessId)
      .maybeSingle();

    if (!existing) {
      res.status(404).json({ error: 'Product not found.' });
      return;
    }

    const { data: allSkus } = await supabase
      .from('products')
      .select('id, sku')
      .eq('business_id', businessId);

    const dup = (allSkus || []).find(
      (p) => String(p.id) !== String(req.params.id) && String(p.sku).toLowerCase() === d.sku.toLowerCase()
    );
    if (dup) {
      res.status(409).json({ error: `Another product already uses SKU "${d.sku}".` });
      return;
    }

    const baseProdUpdate = {
      name: d.name,
      sku: d.sku.toUpperCase(),
      category: d.category,
      purchase_cost: d.purchaseCost ?? null,
      selling_price: d.sellingPrice,
      min_stock_level: d.minStockLevel,
      track_stock: d.trackStock,
      unit: d.unit,
      updated_at: now,
    };

    let { data: updated, error } = await supabase
      .from('products')
      .update({ ...baseProdUpdate, expiry_date: d.expiryDate || null })
      .eq('id', req.params.id)
      .eq('business_id', businessId)
      .select('*')
      .single();

    if (error && (error.code === '42703' || error.code === 'PGRST204')) {
      const retry = await supabase
        .from('products')
        .update(baseProdUpdate)
        .eq('id', req.params.id)
        .eq('business_id', businessId)
        .select('*')
        .single();
      updated = retry.data;
      error = retry.error;
    }

    if (error || !updated) {
      res.status(500).json({ error: error?.message || 'Unable to update product.' });
      return;
    }

    recordAuditLog({
      businessId,
      userId,
      action: 'inventory.product_updated',
      entityType: 'product',
      entityId: String(req.params.id),
      details: { sku: d.sku.toUpperCase(), name: d.name },
      ipAddress: getClientIp(req),
      supabase,
    });

    await evaluateBusinessAlertsPg(supabase, businessId, userId);

    res.json({ product: normalizeProductRow(updated as Record<string, unknown>) });
    return;
  }

  const existing = db
    .prepare('SELECT id FROM products WHERE id = ? AND business_id = ?')
    .get(req.params.id, businessId);
  if (!existing) {
    res.status(404).json({ error: 'Product not found.' });
    return;
  }

  const dup = db
    .prepare('SELECT id FROM products WHERE business_id = ? AND LOWER(sku) = LOWER(?) AND id != ?')
    .get(businessId, d.sku, req.params.id);
  if (dup) {
    res.status(409).json({ error: `Another product already uses SKU "${d.sku}".` });
    return;
  }

  db.prepare(
    `UPDATE products
     SET name = ?, sku = ?, category = ?, purchase_cost = ?, selling_price = ?, min_stock_level = ?, track_stock = ?, unit = ?, expiry_date = ?, updated_at = ?
     WHERE id = ? AND business_id = ?`
  ).run(
    d.name,
    d.sku.toUpperCase(),
    d.category,
    d.purchaseCost ?? null,
    d.sellingPrice,
    d.minStockLevel,
    d.trackStock ? 1 : 0,
    d.unit,
    d.expiryDate || null,
    now,
    req.params.id,
    businessId
  );

  recordAuditLog({
    businessId,
    userId,
    action: 'inventory.product_updated',
    entityType: 'product',
    entityId: String(req.params.id),
    details: { sku: d.sku.toUpperCase(), name: d.name },
    ipAddress: getClientIp(req),
  });

  evaluateBusinessAlerts(businessId, userId);

  const product = db.prepare('SELECT * FROM products WHERE id = ?').get(req.params.id);
  res.json({ product });
});

const adjustStockSchema = z.object({
  productId: z.string().min(1),
  movementType: z.enum(['in', 'out', 'adjustment']),
  quantity: z.number().int().positive('Quantity must be a positive whole number.'),
  reason: z.string().trim().min(2, 'Provide a reason for this stock movement.').max(300),
  adjustmentDirection: z.enum(['increase', 'decrease']).optional(),
});

router.post('/inventory/adjust', requirePermission('manage_inventory'), async (req: AuthedRequest, res) => {
  const parsed = adjustStockSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid stock adjustment.' });
    return;
  }

  const { businessId, userId } = req.auth!;
  const d = parsed.data;

  if (req.supabase) {
    const supabase = req.supabase;
    const { data: product } = await supabase
      .from('products')
      .select('id, name, current_stock, track_stock')
      .eq('id', d.productId)
      .eq('business_id', businessId)
      .maybeSingle();

    if (!product) {
      res.status(404).json({ error: 'Product not found.' });
      return;
    }

    const isDecrease =
      d.movementType === 'out' || (d.movementType === 'adjustment' && d.adjustmentDirection === 'decrease');
    const delta = isDecrease ? -d.quantity : d.quantity;
    const currentStock = toNum(product.current_stock);
    const newBalance = currentStock + delta;

    if (newBalance < 0) {
      res.status(400).json({
        error: `Adjustment would reduce stock below zero (current: ${currentStock}).`,
      });
      return;
    }

    const now = new Date().toISOString();
    const { data: updated, error: updErr } = await supabase
      .from('products')
      .update({ current_stock: newBalance, updated_at: now })
      .eq('id', product.id)
      .eq('business_id', businessId)
      .select('*')
      .single();

    if (updErr || !updated) {
      res.status(500).json({ error: updErr?.message || 'Unable to record stock adjustment.' });
      return;
    }

    await supabase.from('stock_movements').insert({
      id: generateId(),
      business_id: businessId,
      product_id: product.id,
      movement_type: d.movementType,
      quantity_delta: delta,
      balance_after: newBalance,
      reference_type: 'manual',
      reference_id: '',
      reason: d.reason,
      performed_by: userId,
      created_at: now,
    });

    recordAuditLog({
      businessId,
      userId,
      action: 'inventory.stock_adjusted',
      entityType: 'product',
      entityId: String(product.id),
      details: { movementType: d.movementType, delta, balanceAfter: newBalance, reason: d.reason },
      ipAddress: getClientIp(req),
      supabase,
    });

    await evaluateBusinessAlertsPg(supabase, businessId, userId);
    res.json({ product: normalizeProductRow(updated as Record<string, unknown>) });
    return;
  }

  try {
    const updated = runTransaction(() => {
      const product = db
        .prepare('SELECT id, name, current_stock, track_stock FROM products WHERE id = ? AND business_id = ?')
        .get(d.productId, businessId) as
        | { id: string; name: string; current_stock: number; track_stock: number }
        | undefined;

      if (!product) {
        throw new Error('NOT_FOUND:Product not found.');
      }

      const isDecrease =
        d.movementType === 'out' || (d.movementType === 'adjustment' && d.adjustmentDirection === 'decrease');
      const delta = isDecrease ? -d.quantity : d.quantity;
      const newBalance = product.current_stock + delta;

      if (newBalance < 0) {
        throw new Error(
          `INVALID_STOCK:Adjustment would reduce stock below zero (current: ${product.current_stock}).`
        );
      }

      const now = new Date().toISOString();
      db.prepare('UPDATE products SET current_stock = ?, updated_at = ? WHERE id = ?').run(
        newBalance,
        now,
        product.id
      );

      db.prepare(
        `INSERT INTO stock_movements
          (id, business_id, product_id, movement_type, quantity_delta, balance_after, reference_type, reference_id, reason, performed_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'manual', '', ?, ?, ?)`
      ).run(generateId(), businessId, product.id, d.movementType, delta, newBalance, d.reason, userId, now);

      recordAuditLog({
        businessId,
        userId,
        action: 'inventory.stock_adjusted',
        entityType: 'product',
        entityId: product.id,
        details: { movementType: d.movementType, delta, balanceAfter: newBalance, reason: d.reason },
        ipAddress: getClientIp(req),
      });

      return db.prepare('SELECT * FROM products WHERE id = ?').get(product.id);
    });

    evaluateBusinessAlerts(businessId, userId);
    res.json({ product: updated });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Stock adjustment failed.';
    if (msg.startsWith('NOT_FOUND:')) {
      res.status(404).json({ error: msg.replace('NOT_FOUND:', '') });
      return;
    }
    if (msg.startsWith('INVALID_STOCK:')) {
      res.status(400).json({ error: msg.replace('INVALID_STOCK:', '') });
      return;
    }
    res.status(500).json({ error: 'Unable to record stock adjustment.' });
  }
});

router.get('/inventory/movements', async (req: AuthedRequest, res) => {
  const { businessId, userId, fullName } = req.auth!;

  if (req.supabase) {
    const supabase = req.supabase;
    const [movRes, prodRes] = await Promise.all([
      supabase
        .from('stock_movements')
        .select('*')
        .eq('business_id', businessId)
        .order('created_at', { ascending: false })
        .limit(200),
      supabase.from('products').select('id, name, sku, unit').eq('business_id', businessId),
    ]);

    if (movRes.error) {
      res.status(500).json({ error: movRes.error.message });
      return;
    }

    const prodMap = new Map<string, { name: string; sku: string; unit: string }>();
    for (const p of prodRes.data || []) {
      prodMap.set(String(p.id), { name: String(p.name), sku: String(p.sku), unit: String(p.unit) });
    }

    const rows = movRes.data || [];
    const nameMap = await loadProfileNameMap(
      supabase,
      rows.map((m) => m.performed_by as string | null),
      { userId, fullName }
    );

    const movements = rows
      .filter((m) => prodMap.has(String(m.product_id)))
      .map((m) => {
        const prod = prodMap.get(String(m.product_id))!;
        return {
          ...m,
          quantity_delta: toNum(m.quantity_delta),
          balance_after: toNum(m.balance_after),
          product_name: prod.name,
          sku: prod.sku,
          unit: prod.unit,
          performed_by_name: m.performed_by ? nameMap.get(String(m.performed_by)) || null : null,
        };
      });

    res.json({ movements });
    return;
  }

  const rows = db
    .prepare(
      `SELECT sm.*, p.name AS product_name, p.sku, p.unit, u.full_name AS performed_by_name
       FROM stock_movements sm
       INNER JOIN products p ON p.id = sm.product_id
       LEFT JOIN users u ON u.id = sm.performed_by
       WHERE sm.business_id = ?
       ORDER BY sm.created_at DESC
       LIMIT 200`
    )
    .all(businessId);
  res.json({ movements: rows });
});

router.get('/inventory/insights', async (req: AuthedRequest, res) => {
  const { businessId } = req.auth!;
  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

  if (req.supabase) {
    const supabase = req.supabase;
    const [prodRes, salesRes, itemsRes] = await Promise.all([
      supabase
        .from('products')
        .select('id, name, sku, category, current_stock, min_stock_level, track_stock, unit')
        .eq('business_id', businessId)
        .order('current_stock', { ascending: true }),
      supabase
        .from('sales')
        .select('id')
        .eq('business_id', businessId)
        .neq('status', 'returned')
        .gte('sale_date', thirtyDaysAgo),
      supabase.from('sale_items').select('sale_id, product_id, quantity').eq('business_id', businessId),
    ]);

    if (prodRes.error) {
      res.status(500).json({ error: prodRes.error.message });
      return;
    }

    const eligibleSaleIds = new Set((salesRes.data || []).map((s) => String(s.id)));
    const soldMap = new Map<string, number>();
    for (const item of itemsRes.data || []) {
      if (!item.product_id || !eligibleSaleIds.has(String(item.sale_id))) continue;
      const pid = String(item.product_id);
      soldMap.set(pid, (soldMap.get(pid) || 0) + toNum(item.quantity));
    }

    const products = (prodRes.data || []).map((p) => ({
      id: String(p.id),
      name: String(p.name),
      sku: String(p.sku),
      category: String(p.category),
      current_stock: toNum(p.current_stock),
      min_stock_level: toNum(p.min_stock_level),
      track_stock: toFlag(p.track_stock),
      unit: String(p.unit),
      units_sold_30d: soldMap.get(String(p.id)) || 0,
    }));

    const lowStock = products.filter((p) => p.track_stock === 1 && p.current_stock <= p.min_stock_level);
    const slowMoving = products.filter((p) => p.track_stock === 1 && p.current_stock > 0 && p.units_sold_30d === 0);

    const reorderEstimates = products
      .filter((p) => p.track_stock === 1)
      .map((p) => {
        if (p.units_sold_30d <= 0) {
          return {
            productId: p.id,
            name: p.name,
            sku: p.sku,
            currentStock: p.current_stock,
            minStockLevel: p.min_stock_level,
            unitsSold30d: 0,
            dailyVelocity: null,
            daysOfStockRemaining: null,
            suggestedReorderQty: p.current_stock < p.min_stock_level ? p.min_stock_level - p.current_stock : 0,
            basis: 'No sales recorded in last 30 days',
          };
        }
        const dailyVelocity = Number((p.units_sold_30d / 30).toFixed(2));
        const daysRemaining = Math.floor(p.current_stock / dailyVelocity);
        const target30DayStock = Math.max(p.min_stock_level, Math.ceil(p.units_sold_30d));
        const suggestedReorderQty = Math.max(0, target30DayStock - p.current_stock);
        return {
          productId: p.id,
          name: p.name,
          sku: p.sku,
          currentStock: p.current_stock,
          minStockLevel: p.min_stock_level,
          unitsSold30d: p.units_sold_30d,
          dailyVelocity,
          daysOfStockRemaining: daysRemaining,
          suggestedReorderQty,
          basis: `Based on ${p.units_sold_30d} ${p.unit} sold over the last 30 days`,
        };
      });

    res.json({ lowStock, slowMoving, reorderEstimates });
    return;
  }

  const products = db
    .prepare(
      `SELECT
        p.id, p.name, p.sku, p.category, p.current_stock, p.min_stock_level, p.track_stock, p.unit,
        COALESCE((
          SELECT SUM(si.quantity)
          FROM sale_items si
          INNER JOIN sales s ON s.id = si.sale_id
          WHERE si.product_id = p.id AND s.business_id = p.business_id
            AND s.status != 'returned' AND s.sale_date >= ?
        ), 0) AS units_sold_30d
       FROM products p
       WHERE p.business_id = ?
       ORDER BY p.current_stock ASC`
    )
    .all(thirtyDaysAgo, businessId) as Array<{
    id: string;
    name: string;
    sku: string;
    category: string;
    current_stock: number;
    min_stock_level: number;
    track_stock: number;
    unit: string;
    units_sold_30d: number;
  }>;

  const lowStock = products.filter((p) => p.track_stock === 1 && p.current_stock <= p.min_stock_level);
  const slowMoving = products.filter((p) => p.track_stock === 1 && p.current_stock > 0 && p.units_sold_30d === 0);

  const reorderEstimates = products
    .filter((p) => p.track_stock === 1)
    .map((p) => {
      if (p.units_sold_30d <= 0) {
        return {
          productId: p.id,
          name: p.name,
          sku: p.sku,
          currentStock: p.current_stock,
          minStockLevel: p.min_stock_level,
          unitsSold30d: 0,
          dailyVelocity: null,
          daysOfStockRemaining: null,
          suggestedReorderQty: p.current_stock < p.min_stock_level ? p.min_stock_level - p.current_stock : 0,
          basis: 'No sales recorded in last 30 days',
        };
      }
      const dailyVelocity = Number((p.units_sold_30d / 30).toFixed(2));
      const daysRemaining = Math.floor(p.current_stock / dailyVelocity);
      // 30-day target coverage strictly based on observed 30-day demand
      const target30DayStock = Math.max(p.min_stock_level, Math.ceil(p.units_sold_30d));
      const suggestedReorderQty = Math.max(0, target30DayStock - p.current_stock);
      return {
        productId: p.id,
        name: p.name,
        sku: p.sku,
        currentStock: p.current_stock,
        minStockLevel: p.min_stock_level,
        unitsSold30d: p.units_sold_30d,
        dailyVelocity,
        daysOfStockRemaining: daysRemaining,
        suggestedReorderQty,
        basis: `Based on ${p.units_sold_30d} ${p.unit} sold over the last 30 days`,
      };
    });

  res.json({ lowStock, slowMoving, reorderEstimates });
});

// =========================
// SALES (Department 02)
// =========================

const createSaleSchema = z.object({
  idempotencyKey: z.string().trim().max(120).optional(),
  customerId: z.string().nullable().optional(),
  saleDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Enter a valid sale date (YYYY-MM-DD).'),
  paymentMethod: z.string().trim().min(1, 'Select a payment method.').max(60),
  amountPaid: z.number().min(0, 'Amount paid cannot be negative.'),
  discountAmount: z.number().min(0).default(0),
  taxRatePercent: z.number().min(0).max(100).default(0),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  enableSmsReminder: z.boolean().optional().default(true),
  notes: z.string().trim().max(1000).optional().default(''),
  items: z
    .array(
      z.object({
        productId: z.string().nullable().optional(),
        description: z.string().trim().min(1, 'Item description is required.').max(200),
        quantity: z.number().int().positive('Quantity must be at least 1.'),
        unitPrice: z.number().min(0, 'Unit price cannot be negative.'),
        discountAmount: z.number().min(0).default(0),
      })
    )
    .min(1, 'Add at least one line item to record a sale.'),
});

router.get('/sales', async (req: AuthedRequest, res) => {
  const { businessId, userId, fullName } = req.auth!;
  const search = String(req.query.search || '').trim().toLowerCase();
  const from = String(req.query.from || '');
  const to = String(req.query.to || '');
  const status = String(req.query.status || 'all');

  if (req.supabase) {
    const supabase = req.supabase;
    let query = supabase.from('sales').select('*').eq('business_id', businessId);
    if (from) query = query.gte('sale_date', from);
    if (to) query = query.lte('sale_date', to);
    if (status !== 'all') query = query.eq('payment_status', status);

    const [salesRes, custRes] = await Promise.all([
      query.order('sale_date', { ascending: false }).order('created_at', { ascending: false }),
      supabase.from('customers').select('id, name').eq('business_id', businessId),
    ]);

    if (salesRes.error) {
      res.status(500).json({ error: salesRes.error.message });
      return;
    }

    const custMap = new Map<string, string>();
    for (const c of custRes.data || []) {
      custMap.set(String(c.id), String(c.name));
    }

    const rawSales = salesRes.data || [];
    const nameMap = await loadProfileNameMap(
      supabase,
      rawSales.map((s) => s.created_by as string | null),
      { userId, fullName }
    );

    const rows: Array<Record<string, unknown>> = rawSales.map((s) => ({
      ...normalizeSaleRow(s as Record<string, unknown>),
      customer_name: s.customer_id ? custMap.get(String(s.customer_id)) || null : null,
      created_by_name: s.created_by ? nameMap.get(String(s.created_by)) || null : null,
    }));

    const filtered = rows.filter(
      (r) =>
        !search ||
        String(r.sale_number).toLowerCase().includes(search) ||
        String(r.customer_name || 'walk-in').toLowerCase().includes(search) ||
        String(r.payment_method).toLowerCase().includes(search)
    );

    res.json({ sales: filtered });
    return;
  }

  let sql = `
    SELECT s.*, c.name AS customer_name, u.full_name AS created_by_name
    FROM sales s
    LEFT JOIN customers c ON c.id = s.customer_id
    LEFT JOIN users u ON u.id = s.created_by
    WHERE s.business_id = ?
  `;
  const params: Array<string | number> = [businessId];

  if (from) {
    sql += ' AND s.sale_date >= ?';
    params.push(from);
  }
  if (to) {
    sql += ' AND s.sale_date <= ?';
    params.push(to);
  }
  if (status !== 'all') {
    sql += ' AND s.payment_status = ?';
    params.push(status);
  }
  sql += ' ORDER BY s.sale_date DESC, s.created_at DESC';

  const rows = db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
  const filtered = rows.filter(
    (r) =>
      !search ||
      String(r.sale_number).toLowerCase().includes(search) ||
      String(r.customer_name || 'walk-in').toLowerCase().includes(search) ||
      String(r.payment_method).toLowerCase().includes(search)
  );

  res.json({ sales: filtered });
});

router.get('/sales/:id', async (req: AuthedRequest, res) => {
  const { businessId, userId, fullName } = req.auth!;

  if (req.supabase) {
    const supabase = req.supabase;
    const { data: saleRow } = await supabase
      .from('sales')
      .select('*')
      .eq('id', req.params.id)
      .eq('business_id', businessId)
      .maybeSingle();

    if (!saleRow) {
      res.status(404).json({ error: 'Sale transaction not found.' });
      return;
    }

    const [custRes, itemsRes, paymentsRes, nameMap] = await Promise.all([
      saleRow.customer_id
        ? supabase
            .from('customers')
            .select('name, phone, email')
            .eq('id', saleRow.customer_id)
            .eq('business_id', businessId)
            .maybeSingle()
        : Promise.resolve({ data: null }),
      supabase.from('sale_items').select('*').eq('sale_id', req.params.id).eq('business_id', businessId),
      supabase
        .from('payments')
        .select('*')
        .eq('sale_id', req.params.id)
        .eq('business_id', businessId)
        .order('payment_date', { ascending: false }),
      loadProfileNameMap(supabase, [saleRow.created_by as string | null], { userId, fullName }),
    ]);

    const sale = {
      ...normalizeSaleRow(saleRow as Record<string, unknown>),
      customer_name: custRes.data?.name || null,
      customer_phone: custRes.data?.phone || null,
      customer_email: custRes.data?.email || null,
      created_by_name: saleRow.created_by ? nameMap.get(String(saleRow.created_by)) || null : null,
    };

    const items = (itemsRes.data || []).map((i) => ({
      ...i,
      quantity: toNum(i.quantity),
      unit_price: toNum(i.unit_price),
      unit_cost: toNullableNum(i.unit_cost),
      discount_amount: toNum(i.discount_amount),
      line_total: toNum(i.line_total),
    }));

    const payments = (paymentsRes.data || []).map((p) => ({
      ...p,
      amount: toNum(p.amount),
    }));

    res.json({ sale, items, payments });
    return;
  }

  const sale = db
    .prepare(
      `SELECT s.*, c.name AS customer_name, c.phone AS customer_phone, c.email AS customer_email, u.full_name AS created_by_name
       FROM sales s
       LEFT JOIN customers c ON c.id = s.customer_id
       LEFT JOIN users u ON u.id = s.created_by
       WHERE s.id = ? AND s.business_id = ?`
    )
    .get(req.params.id, businessId);

  if (!sale) {
    res.status(404).json({ error: 'Sale transaction not found.' });
    return;
  }

  const items = db
    .prepare('SELECT * FROM sale_items WHERE sale_id = ? AND business_id = ?')
    .all(req.params.id, businessId);
  const payments = db
    .prepare('SELECT * FROM payments WHERE sale_id = ? AND business_id = ? ORDER BY payment_date DESC')
    .all(req.params.id, businessId);

  res.json({ sale, items, payments });
});

router.post('/sales', requirePermission('manage_sales'), async (req: AuthedRequest, res) => {
  const parsed = createSaleSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid sale details.' });
    return;
  }

  const { businessId, userId } = req.auth!;
  const d = parsed.data;
  const headerIdem = req.headers['idempotency-key'];
  const idempotencyKey =
    d.idempotencyKey || (typeof headerIdem === 'string' && headerIdem.trim() ? headerIdem.trim() : null);

  if (req.supabase) {
    const supabase = req.supabase;
    if (idempotencyKey) {
      const { data: existingSale } = await supabase
        .from('sales')
        .select('*')
        .eq('business_id', businessId)
        .eq('idempotency_key', idempotencyKey)
        .maybeSingle();

      if (existingSale) {
        res.status(200).json({
          sale: normalizeSaleRow(existingSale as Record<string, unknown>),
          idempotentReplay: true,
        });
        return;
      }
    }

    if (d.customerId) {
      const { data: customerExists } = await supabase
        .from('customers')
        .select('id')
        .eq('id', d.customerId)
        .eq('business_id', businessId)
        .maybeSingle();
      if (!customerExists) {
        res.status(400).json({ error: 'Selected customer does not belong to this workspace.' });
        return;
      }
    }

    let subtotal = 0;
    const preparedItems: Array<{
      productId: string | null;
      description: string;
      quantity: number;
      unitPrice: number;
      unitCost: number | null;
      discountAmount: number;
      lineTotal: number;
      trackStock: boolean;
      currentStock: number;
    }> = [];

    // Pre-fetch all referenced products
    const productIds = Array.from(
      new Set(d.items.map((i) => i.productId).filter((id): id is string => Boolean(id)))
    );
    const productMap = new Map<
      string,
      { id: string; name: string; purchase_cost: number | null; current_stock: number; track_stock: boolean }
    >();

    if (productIds.length > 0) {
      const { data: prodRows } = await supabase
        .from('products')
        .select('id, name, purchase_cost, current_stock, track_stock')
        .eq('business_id', businessId)
        .in('id', productIds);

      for (const p of prodRows || []) {
        productMap.set(String(p.id), {
          id: String(p.id),
          name: String(p.name),
          purchase_cost: toNullableNum(p.purchase_cost),
          current_stock: toNum(p.current_stock),
          track_stock: toFlag(p.track_stock) === 1,
        });
      }
    }

    // Track cumulative requested qty per product so multiple lines for same SKU cannot overdraw stock
    const runningStock = new Map<string, number>();
    for (const [pid, prod] of productMap.entries()) {
      runningStock.set(pid, prod.current_stock);
    }

    for (const item of d.items) {
      let unitCost: number | null = null;
      let trackStock = false;
      let currentStock = 0;

      if (item.productId) {
        const product = productMap.get(item.productId);
        if (!product) {
          res.status(400).json({ error: 'Selected product not found.' });
          return;
        }
        const avail = runningStock.get(product.id) ?? product.current_stock;
        if (product.track_stock && avail < item.quantity) {
          res.status(400).json({
            error: `Insufficient stock for "${product.name}" (available: ${avail}, requested: ${item.quantity}).`,
          });
          return;
        }
        if (product.track_stock) {
          runningStock.set(product.id, avail - item.quantity);
        }
        unitCost = product.purchase_cost;
        trackStock = product.track_stock;
        currentStock = avail;
      }

      const lineTotal = Math.max(0, Number((item.quantity * item.unitPrice - item.discountAmount).toFixed(2)));
      subtotal = Number((subtotal + lineTotal).toFixed(2));
      preparedItems.push({
        productId: item.productId || null,
        description: item.description,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        unitCost,
        discountAmount: item.discountAmount,
        lineTotal,
        trackStock,
        currentStock,
      });
    }

    const taxableBase = Math.max(0, Number((subtotal - d.discountAmount).toFixed(2)));
    const taxAmount = Number(((taxableBase * d.taxRatePercent) / 100).toFixed(2));
    const totalAmount = Number((taxableBase + taxAmount).toFixed(2));
    const clampedPaid = Number(Math.min(d.amountPaid, totalAmount).toFixed(2));

    let paymentStatus: 'paid' | 'partial' | 'unpaid' = 'unpaid';
    if (clampedPaid >= totalAmount - 0.009) {
      paymentStatus = 'paid';
    } else if (clampedPaid > 0.009) {
      paymentStatus = 'partial';
    }

    if (paymentStatus !== 'paid' && !d.customerId) {
      res.status(400).json({
        error:
          'Select a customer when recording an unpaid or partially paid sale so outstanding credit can be tracked.',
      });
      return;
    }

    const { count: existingCount } = await supabase
      .from('sales')
      .select('id', { count: 'exact', head: true })
      .eq('business_id', businessId);

    const saleNumber = `SL-${String((existingCount || 0) + 1).padStart(5, '0')}`;
    const saleId = generateId();
    const now = new Date().toISOString();

    const { data: createdSale, error: saleErr } = await supabase
      .from('sales')
      .insert({
        id: saleId,
        business_id: businessId,
        sale_number: saleNumber,
        idempotency_key: idempotencyKey,
        customer_id: d.customerId || null,
        sale_date: d.saleDate,
        subtotal,
        discount_amount: d.discountAmount,
        tax_amount: taxAmount,
        total_amount: totalAmount,
        amount_paid: clampedPaid,
        payment_method: d.paymentMethod,
        payment_status: paymentStatus,
        status: 'completed',
        notes: d.notes,
        created_by: userId,
        created_at: now,
      })
      .select('*')
      .single();

    if (saleErr || !createdSale) {
      res.status(500).json({ error: saleErr?.message || 'Unable to record sale.' });
      return;
    }

    const saleItemRows = preparedItems.map((item) => ({
      id: generateId(),
      business_id: businessId,
      sale_id: saleId,
      product_id: item.productId,
      description: item.description,
      quantity: item.quantity,
      unit_price: item.unitPrice,
      unit_cost: item.unitCost,
      discount_amount: item.discountAmount,
      line_total: item.lineTotal,
    }));

    const { error: itemsErr } = await supabase.from('sale_items').insert(saleItemRows);
    if (itemsErr) {
      console.error('PG sale_items insert error:', itemsErr.message);
    }

    // Deduct stock and record stock movements
    const trackedBalances = new Map<string, number>();
    for (const item of preparedItems) {
      if (item.productId && item.trackStock) {
        const baseStock = trackedBalances.has(item.productId)
          ? trackedBalances.get(item.productId)!
          : productMap.get(item.productId)!.current_stock;
        const nextBalance = Math.max(0, baseStock - item.quantity);
        trackedBalances.set(item.productId, nextBalance);

        await supabase
          .from('products')
          .update({ current_stock: nextBalance, updated_at: now })
          .eq('id', item.productId)
          .eq('business_id', businessId);

        await supabase.from('stock_movements').insert({
          id: generateId(),
          business_id: businessId,
          product_id: item.productId,
          movement_type: 'sale',
          quantity_delta: -item.quantity,
          balance_after: nextBalance,
          reference_type: 'sale',
          reference_id: saleId,
          reason: `Sale ${saleNumber}`,
          performed_by: userId,
          created_at: now,
        });
      }
    }

    if (clampedPaid > 0.009) {
      await supabase.from('payments').insert({
        id: generateId(),
        business_id: businessId,
        direction: 'inflow',
        customer_id: d.customerId || null,
        sale_id: saleId,
        amount: clampedPaid,
        payment_method: d.paymentMethod,
        payment_date: d.saleDate,
        reference_number: saleNumber,
        notes: `Payment received for ${saleNumber}`,
        recorded_by: userId,
        created_at: now,
      });
    }

    const remaining = Number((totalAmount - clampedPaid).toFixed(2));
    if (remaining > 0.009 && d.customerId) {
      const dueDate =
        d.dueDate || new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      const recId = generateId();
      const { data: bizCfg } = await supabase
        .from('businesses')
        .select('reminder_followup_days, reminder_max_followups')
        .eq('id', businessId)
        .maybeSingle();

      await supabase.from('receivables').insert({
        id: recId,
        business_id: businessId,
        customer_id: d.customerId,
        sale_id: saleId,
        original_amount: totalAmount,
        amount_paid: clampedPaid,
        due_date: dueDate,
        sms_reminder_enabled: d.enableSmsReminder,
        reminder_paused: false,
        followup_interval_days: toNum(bizCfg?.reminder_followup_days, 3),
        max_followups: toNum(bizCfg?.reminder_max_followups, 3),
        notes: `Credit balance from ${saleNumber}`,
        created_by: userId,
        created_at: now,
        updated_at: now,
      });

      if (d.enableSmsReminder) {
        await scheduleReceivableReminderPg(supabase, { businessId, receivableId: recId });
      }
    }

    recordAuditLog({
      businessId,
      userId,
      action: 'sale.created',
      entityType: 'sale',
      entityId: saleId,
      details: { saleNumber, totalAmount, paymentStatus },
      ipAddress: getClientIp(req),
      supabase,
    });

    await evaluateBusinessAlertsPg(supabase, businessId, userId);
    res.status(201).json({ sale: normalizeSaleRow(createdSale as Record<string, unknown>) });
    return;
  }

  if (idempotencyKey) {
    const existingSale = db
      .prepare('SELECT * FROM sales WHERE business_id = ? AND idempotency_key = ?')
      .get(businessId, idempotencyKey);
    if (existingSale) {
      res.status(200).json({ sale: existingSale, idempotentReplay: true });
      return;
    }
  }

  try {
    const createdSale = runTransaction(() => {
      if (d.customerId) {
        const customerExists = db
          .prepare('SELECT id FROM customers WHERE id = ? AND business_id = ?')
          .get(d.customerId, businessId);
        if (!customerExists) {
          throw new Error('BAD_REQUEST:Selected customer does not belong to this workspace.');
        }
      }

      let subtotal = 0;
      const preparedItems: Array<{
        productId: string | null;
        description: string;
        quantity: number;
        unitPrice: number;
        unitCost: number | null;
        discountAmount: number;
        lineTotal: number;
        trackStock: boolean;
        currentStock: number;
      }> = [];

      for (const item of d.items) {
        let unitCost: number | null = null;
        let trackStock = false;
        let currentStock = 0;

        if (item.productId) {
          const product = db
            .prepare(
              'SELECT id, name, purchase_cost, current_stock, track_stock FROM products WHERE id = ? AND business_id = ?'
            )
            .get(item.productId, businessId) as
            | {
                id: string;
                name: string;
                purchase_cost: number | null;
                current_stock: number;
                track_stock: number;
              }
            | undefined;

          if (!product) {
            throw new Error('BAD_REQUEST:Selected product not found.');
          }
          if (product.track_stock === 1 && product.current_stock < item.quantity) {
            throw new Error(
              `BAD_REQUEST:Insufficient stock for "${product.name}" (available: ${product.current_stock}, requested: ${item.quantity}).`
            );
          }
          unitCost = product.purchase_cost;
          trackStock = product.track_stock === 1;
          currentStock = product.current_stock;
        }

        const lineTotal = Math.max(0, Number((item.quantity * item.unitPrice - item.discountAmount).toFixed(2)));
        subtotal = Number((subtotal + lineTotal).toFixed(2));
        preparedItems.push({
          productId: item.productId || null,
          description: item.description,
          quantity: item.quantity,
          unitPrice: item.unitPrice,
          unitCost,
          discountAmount: item.discountAmount,
          lineTotal,
          trackStock,
          currentStock,
        });
      }

      const taxableBase = Math.max(0, Number((subtotal - d.discountAmount).toFixed(2)));
      const taxAmount = Number(((taxableBase * d.taxRatePercent) / 100).toFixed(2));
      const totalAmount = Number((taxableBase + taxAmount).toFixed(2));
      const clampedPaid = Number(Math.min(d.amountPaid, totalAmount).toFixed(2));

      let paymentStatus: 'paid' | 'partial' | 'unpaid' = 'unpaid';
      if (clampedPaid >= totalAmount - 0.009) {
        paymentStatus = 'paid';
      } else if (clampedPaid > 0.009) {
        paymentStatus = 'partial';
      }

      if (paymentStatus !== 'paid' && !d.customerId) {
        throw new Error(
          'BAD_REQUEST:Select a customer when recording an unpaid or partially paid sale so outstanding credit can be tracked.'
        );
      }

      const countRow = db
        .prepare('SELECT COUNT(*) AS cnt FROM sales WHERE business_id = ?')
        .get(businessId) as { cnt: number };
      const saleNumber = `SL-${String(countRow.cnt + 1).padStart(5, '0')}`;
      const saleId = generateId();
      const now = new Date().toISOString();

      db.prepare(
        `INSERT INTO sales
          (id, business_id, sale_number, idempotency_key, customer_id, sale_date, subtotal, discount_amount, tax_amount, total_amount, amount_paid, payment_method, payment_status, status, notes, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'completed', ?, ?, ?)`
      ).run(
        saleId,
        businessId,
        saleNumber,
        idempotencyKey,
        d.customerId || null,
        d.saleDate,
        subtotal,
        d.discountAmount,
        taxAmount,
        totalAmount,
        clampedPaid,
        d.paymentMethod,
        paymentStatus,
        d.notes,
        userId,
        now
      );

      for (const item of preparedItems) {
        db.prepare(
          `INSERT INTO sale_items
            (id, business_id, sale_id, product_id, description, quantity, unit_price, unit_cost, discount_amount, line_total)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          generateId(),
          businessId,
          saleId,
          item.productId,
          item.description,
          item.quantity,
          item.unitPrice,
          item.unitCost,
          item.discountAmount,
          item.lineTotal
        );

        if (item.productId && item.trackStock) {
          const fresh = db
            .prepare('SELECT current_stock FROM products WHERE id = ?')
            .get(item.productId) as { current_stock: number };
          const nextBalance = fresh.current_stock - item.quantity;
          if (nextBalance < 0) {
            throw new Error(`BAD_REQUEST:Insufficient stock for "${item.description}".`);
          }
          db.prepare('UPDATE products SET current_stock = ?, updated_at = ? WHERE id = ?').run(
            nextBalance,
            now,
            item.productId
          );
          db.prepare(
            `INSERT INTO stock_movements
              (id, business_id, product_id, movement_type, quantity_delta, balance_after, reference_type, reference_id, reason, performed_by, created_at)
             VALUES (?, ?, ?, 'sale', ?, ?, 'sale', ?, ?, ?, ?)`
          ).run(
            generateId(),
            businessId,
            item.productId,
            -item.quantity,
            nextBalance,
            saleId,
            `Sale ${saleNumber}`,
            userId,
            now
          );
        }
      }

      if (clampedPaid > 0.009) {
        db.prepare(
          `INSERT INTO payments
            (id, business_id, direction, customer_id, sale_id, amount, payment_method, payment_date, reference_number, notes, recorded_by, created_at)
           VALUES (?, ?, 'inflow', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          generateId(),
          businessId,
          d.customerId || null,
          saleId,
          clampedPaid,
          d.paymentMethod,
          d.saleDate,
          saleNumber,
          `Payment received for ${saleNumber}`,
          userId,
          now
        );
      }

      const remaining = Number((totalAmount - clampedPaid).toFixed(2));
      if (remaining > 0.009 && d.customerId) {
        const dueDate =
          d.dueDate || new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
        const recId = generateId();
        const bizCfg = db
          .prepare('SELECT reminder_followup_days, reminder_max_followups FROM businesses WHERE id = ?')
          .get(businessId) as { reminder_followup_days: number; reminder_max_followups: number } | undefined;
        db.prepare(
          `INSERT INTO receivables
            (id, business_id, customer_id, sale_id, original_amount, amount_paid, due_date, sms_reminder_enabled, reminder_paused, followup_interval_days, max_followups, notes, created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`
        ).run(
          recId,
          businessId,
          d.customerId,
          saleId,
          totalAmount,
          clampedPaid,
          dueDate,
          d.enableSmsReminder ? 1 : 0,
          bizCfg?.reminder_followup_days ?? 3,
          bizCfg?.reminder_max_followups ?? 3,
          `Credit balance from ${saleNumber}`,
          userId,
          now,
          now
        );
        if (d.enableSmsReminder) {
          scheduleReceivableReminder({ businessId, receivableId: recId });
        }
      }

      recordAuditLog({
        businessId,
        userId,
        action: 'sale.created',
        entityType: 'sale',
        entityId: saleId,
        details: { saleNumber, totalAmount, paymentStatus },
        ipAddress: getClientIp(req),
      });

      return db.prepare('SELECT * FROM sales WHERE id = ?').get(saleId);
    });

    evaluateBusinessAlerts(businessId, userId);
    res.status(201).json({ sale: createdSale });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Unable to record sale.';
    if (msg.startsWith('BAD_REQUEST:')) {
      res.status(400).json({ error: msg.replace('BAD_REQUEST:', '') });
      return;
    }
    console.error('Create sale error:', err);
    res.status(500).json({ error: 'Unable to record sale.' });
  }
});

router.post('/sales/:id/return', requirePermission('manage_sales'), async (req: AuthedRequest, res) => {
  const { businessId, userId } = req.auth!;
  const reason = String(req.body?.reason || 'Customer sales return').trim().slice(0, 300);

  if (req.supabase) {
    const supabase = req.supabase;
    const { data: sale } = await supabase
      .from('sales')
      .select('*')
      .eq('id', req.params.id)
      .eq('business_id', businessId)
      .maybeSingle();

    if (!sale) {
      res.status(404).json({ error: 'Sale not found.' });
      return;
    }
    if (sale.status === 'returned') {
      res.status(400).json({ error: 'This sale has already been returned.' });
      return;
    }

    const { data: items } = await supabase
      .from('sale_items')
      .select('product_id, quantity')
      .eq('sale_id', sale.id)
      .eq('business_id', businessId);

    const now = new Date().toISOString();
    const today = now.slice(0, 10);

    for (const item of items || []) {
      if (!item.product_id) continue;
      const { data: product } = await supabase
        .from('products')
        .select('id, current_stock, track_stock')
        .eq('id', item.product_id)
        .eq('business_id', businessId)
        .maybeSingle();

      if (product && toFlag(product.track_stock) === 1) {
        const nextBalance = toNum(product.current_stock) + toNum(item.quantity);
        await supabase
          .from('products')
          .update({ current_stock: nextBalance, updated_at: now })
          .eq('id', product.id)
          .eq('business_id', businessId);

        await supabase.from('stock_movements').insert({
          id: generateId(),
          business_id: businessId,
          product_id: product.id,
          movement_type: 'return',
          quantity_delta: toNum(item.quantity),
          balance_after: nextBalance,
          reference_type: 'sale_return',
          reference_id: sale.id,
          reason: `Return of ${sale.sale_number}: ${reason}`,
          performed_by: userId,
          created_at: now,
        });
      }
    }

    await supabase
      .from('sales')
      .update({ status: 'returned' })
      .eq('id', sale.id)
      .eq('business_id', businessId);

    const { data: linkedReceivables } = await supabase
      .from('receivables')
      .select('id, original_amount')
      .eq('sale_id', sale.id)
      .eq('business_id', businessId);

    for (const lr of linkedReceivables || []) {
      await supabase
        .from('receivables')
        .update({ amount_paid: toNum(lr.original_amount), updated_at: now })
        .eq('id', lr.id)
        .eq('business_id', businessId);

      await cancelRemindersForReceivablePg(
        supabase,
        businessId,
        String(lr.id),
        `Linked sale ${sale.sale_number} returned`
      );
    }

    const paidAmount = toNum(sale.amount_paid);
    if (paidAmount > 0.009) {
      await supabase.from('payments').insert({
        id: generateId(),
        business_id: businessId,
        direction: 'outflow',
        customer_id: sale.customer_id || null,
        sale_id: sale.id,
        amount: paidAmount,
        payment_method: String(sale.payment_method),
        payment_date: today,
        reference_number: `RET-${sale.sale_number}`,
        notes: `Refund for returned sale ${sale.sale_number}: ${reason}`,
        recorded_by: userId,
        created_at: now,
      });
    }

    recordAuditLog({
      businessId,
      userId,
      action: 'sale.returned',
      entityType: 'sale',
      entityId: String(sale.id),
      details: { saleNumber: sale.sale_number, reason },
      ipAddress: getClientIp(req),
      supabase,
    });

    res.json({ success: true });
    return;
  }

  try {
    runTransaction(() => {
      const sale = db
        .prepare('SELECT * FROM sales WHERE id = ? AND business_id = ?')
        .get(req.params.id, businessId) as
        | {
            id: string;
            sale_number: string;
            status: string;
            amount_paid: number;
            customer_id: string | null;
            payment_method: string;
          }
        | undefined;

      if (!sale) throw new Error('NOT_FOUND:Sale not found.');
      if (sale.status === 'returned') throw new Error('BAD_REQUEST:This sale has already been returned.');

      const items = db
        .prepare('SELECT product_id, quantity FROM sale_items WHERE sale_id = ? AND business_id = ?')
        .all(sale.id, businessId) as Array<{ product_id: string | null; quantity: number }>;

      const now = new Date().toISOString();
      const today = now.slice(0, 10);

      for (const item of items) {
        if (!item.product_id) continue;
        const product = db
          .prepare('SELECT id, current_stock, track_stock FROM products WHERE id = ? AND business_id = ?')
          .get(item.product_id, businessId) as
          | { id: string; current_stock: number; track_stock: number }
          | undefined;
        if (product && product.track_stock === 1) {
          const nextBalance = product.current_stock + item.quantity;
          db.prepare('UPDATE products SET current_stock = ?, updated_at = ? WHERE id = ?').run(
            nextBalance,
            now,
            product.id
          );
          db.prepare(
            `INSERT INTO stock_movements
              (id, business_id, product_id, movement_type, quantity_delta, balance_after, reference_type, reference_id, reason, performed_by, created_at)
             VALUES (?, ?, ?, 'return', ?, ?, 'sale_return', ?, ?, ?, ?)`
          ).run(
            generateId(),
            businessId,
            product.id,
            item.quantity,
            nextBalance,
            sale.id,
            `Return of ${sale.sale_number}: ${reason}`,
            userId,
            now
          );
        }
      }

      db.prepare("UPDATE sales SET status = 'returned' WHERE id = ?").run(sale.id);

      const linkedReceivables = db
        .prepare('SELECT id FROM receivables WHERE sale_id = ? AND business_id = ?')
        .all(sale.id, businessId) as Array<{ id: string }>;
      db.prepare('UPDATE receivables SET amount_paid = original_amount, updated_at = ? WHERE sale_id = ?').run(
        now,
        sale.id
      );
      for (const lr of linkedReceivables) {
        cancelRemindersForReceivable(businessId, lr.id, `Linked sale ${sale.sale_number} returned`);
      }

      if (sale.amount_paid > 0.009) {
        db.prepare(
          `INSERT INTO payments
            (id, business_id, direction, customer_id, sale_id, amount, payment_method, payment_date, reference_number, notes, recorded_by, created_at)
           VALUES (?, ?, 'outflow', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          generateId(),
          businessId,
          sale.customer_id,
          sale.id,
          sale.amount_paid,
          sale.payment_method,
          today,
          `RET-${sale.sale_number}`,
          `Refund for returned sale ${sale.sale_number}: ${reason}`,
          userId,
          now
        );
      }

      recordAuditLog({
        businessId,
        userId,
        action: 'sale.returned',
        entityType: 'sale',
        entityId: sale.id,
        details: { saleNumber: sale.sale_number, reason },
        ipAddress: getClientIp(req),
      });
    });

    res.json({ success: true });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Return failed.';
    if (msg.startsWith('NOT_FOUND:')) {
      res.status(404).json({ error: msg.replace('NOT_FOUND:', '') });
      return;
    }
    if (msg.startsWith('BAD_REQUEST:')) {
      res.status(400).json({ error: msg.replace('BAD_REQUEST:', '') });
      return;
    }
    res.status(500).json({ error: 'Unable to process sales return.' });
  }
});

export default router;
