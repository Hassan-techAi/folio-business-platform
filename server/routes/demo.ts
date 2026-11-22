import { Router } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import { db, runTransaction } from '../db.ts';
import { generateId } from '../security.ts';
import { getClientIp, recordAuditLog, requireAuth, type AuthedRequest } from '../middleware.ts';
import { evaluateBusinessAlerts, evaluateBusinessAlertsPg } from '../services/alerts.ts';
import { evaluateBusinessActions, evaluateBusinessActionsPg } from '../services/actionCenter.ts';
import { scheduleReceivableReminder, scheduleReceivableReminderPg } from '../services/smsReminders.ts';
import {
  encodeSupabaseSessionToken,
  getSupabaseAdminClient,
  getSupabaseSessionMeta,
  toFlag,
  updateSupabaseSessionBusiness,
} from '../services/supabase.ts';
import { setSessionCookie } from './auth.ts';

const router = Router();
router.use(requireAuth);

function isoOffset(daysAgo: number): string {
  return new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

async function seedDemoWorkspaceDataPg(
  supabase: SupabaseClient,
  demoBusinessId: string,
  userId: string
): Promise<void> {
  const now = new Date().toISOString();

  // Clear existing demo data cleanly before seeding fresh sample records (strictly demo workspace!)
  const tablesToClear = [
    'sms_delivery_logs',
    'sms_reminders',
    'test_sms_logs',
    'business_actions',
    'notifications',
    'payments',
    'invoice_items',
    'invoices',
    'receivables',
    'sale_items',
    'sales',
    'stock_movements',
    'expenses',
    'products',
    'customers',
    'data_imports',
  ];
  for (const tbl of tablesToClear) {
    await supabase.from(tbl).delete().eq('business_id', demoBusinessId);
  }

  const c1 = generateId();
  const c2 = generateId();
  const c3 = generateId();
  const customers = [
    { id: c1, name: '[DEMO DATA] Aarav Traders', phone: '+91 9000011101', email: 'aarav@demo.invalid', region: 'Mumbai', consent: true },
    { id: c2, name: '[DEMO DATA] Meera Textiles', phone: '+91 9000011102', email: 'meera@demo.invalid', region: 'Pune', consent: true },
    { id: c3, name: '[DEMO DATA] Kabir Retail Mart', phone: '+91 9000011103', email: 'kabir@demo.invalid', region: 'Bengaluru', consent: false },
  ];

  await supabase.from('customers').insert(
    customers.map((c) => ({
      id: c.id,
      business_id: demoBusinessId,
      name: c.name,
      phone: c.phone,
      phone_verified: true,
      sms_consent: c.consent,
      sms_consent_updated_at: c.consent ? now : null,
      sms_opted_out: false,
      email: c.email,
      address: 'Sample Demo Address',
      region: c.region,
      notes: 'DEMO DATA — Sample record for exploration only.',
      created_at: now,
      updated_at: now,
    }))
  );

  const p1 = generateId();
  const p2 = generateId();
  const p3 = generateId();
  const products = [
    { id: p1, name: '[DEMO DATA] Organic Arabica Coffee 1kg', sku: 'DEMO-COF-01', category: 'Beverages', cost: 480, price: 750, stock: 28, min: 10, unit: 'packs' },
    { id: p2, name: '[DEMO DATA] Cold-Pressed Olive Oil 500ml', sku: 'DEMO-OIL-02', category: 'Pantry', cost: 320, price: 540, stock: 4, min: 10, unit: 'bottles' },
    { id: p3, name: '[DEMO DATA] Woven Cotton Carry Tote', sku: 'DEMO-BAG-03', category: 'Packaging', cost: 90, price: 180, stock: 60, min: 15, unit: 'pcs' },
  ];

  await supabase.from('products').insert(
    products.map((p) => ({
      id: p.id,
      business_id: demoBusinessId,
      name: p.name,
      sku: p.sku,
      category: p.category,
      purchase_cost: p.cost,
      selling_price: p.price,
      current_stock: p.stock,
      min_stock_level: p.min,
      track_stock: true,
      unit: p.unit,
      created_at: now,
      updated_at: now,
    }))
  );

  await supabase.from('stock_movements').insert(
    products.map((p) => ({
      id: generateId(),
      business_id: demoBusinessId,
      product_id: p.id,
      movement_type: 'in',
      quantity_delta: p.stock,
      balance_after: p.stock,
      reference_type: 'demo_seed',
      reference_id: p.id,
      reason: 'DEMO DATA opening stock',
      performed_by: userId,
      created_at: now,
    }))
  );

  const demoSales = [
    { num: 'SL-00001', cust: c1, date: isoOffset(42), prod: p1, desc: products[0].name, qty: 10, price: 750, cost: 480, paid: 7500, status: 'paid', method: 'Bank Transfer' },
    { num: 'SL-00002', cust: c2, date: isoOffset(36), prod: p2, desc: products[1].name, qty: 12, price: 540, cost: 320, paid: 6480, status: 'paid', method: 'UPI' },
    { num: 'SL-00003', cust: c1, date: isoOffset(12), prod: p1, desc: products[0].name, qty: 6, price: 750, cost: 480, paid: 2000, status: 'partial', method: 'Cash', due: isoOffset(3) },
    { num: 'SL-00004', cust: c2, date: isoOffset(4), prod: p3, desc: products[2].name, qty: 15, price: 180, cost: 90, paid: 2700, status: 'paid', method: 'Card' },
  ];

  for (const s of demoSales) {
    const saleId = generateId();
    const total = s.qty * s.price;
    await supabase.from('sales').insert({
      id: saleId,
      business_id: demoBusinessId,
      sale_number: s.num,
      customer_id: s.cust,
      sale_date: s.date,
      subtotal: total,
      discount_amount: 0,
      tax_amount: 0,
      total_amount: total,
      amount_paid: s.paid,
      payment_method: s.method,
      payment_status: s.status,
      status: 'completed',
      notes: 'DEMO DATA sample sale',
      created_by: userId,
      created_at: now,
    });

    await supabase.from('sale_items').insert({
      id: generateId(),
      business_id: demoBusinessId,
      sale_id: saleId,
      product_id: s.prod,
      description: s.desc,
      quantity: s.qty,
      unit_price: s.price,
      unit_cost: s.cost,
      discount_amount: 0,
      line_total: total,
    });

    if (s.paid > 0) {
      await supabase.from('payments').insert({
        id: generateId(),
        business_id: demoBusinessId,
        direction: 'inflow',
        customer_id: s.cust,
        sale_id: saleId,
        amount: s.paid,
        payment_method: s.method,
        payment_date: s.date,
        reference_number: s.num,
        notes: 'DEMO DATA sample payment',
        recorded_by: userId,
        created_at: now,
      });
    }

    if (s.status !== 'paid' && s.due) {
      const recId = generateId();
      await supabase.from('receivables').insert({
        id: recId,
        business_id: demoBusinessId,
        customer_id: s.cust,
        sale_id: saleId,
        original_amount: total,
        amount_paid: s.paid,
        due_date: s.due,
        sms_reminder_enabled: true,
        reminder_paused: false,
        followup_interval_days: 3,
        max_followups: 2,
        notes: 'DEMO DATA sample credit balance',
        created_by: userId,
        created_at: now,
        updated_at: now,
      });
      await scheduleReceivableReminderPg(supabase, { businessId: demoBusinessId, receivableId: recId });
    }
  }

  const demoExpenses = [
    { cat: 'Rent & Utilities', amt: 1800, date: isoOffset(38), vendor: '[DEMO DATA] Metro Properties', method: 'Bank Transfer' },
    { cat: 'Logistics & Delivery', amt: 1100, date: isoOffset(15), vendor: '[DEMO DATA] Swift Freight', method: 'UPI' },
    { cat: 'Rent & Utilities', amt: 2400, date: isoOffset(6), vendor: '[DEMO DATA] Metro Properties', method: 'Bank Transfer' },
  ];

  for (const e of demoExpenses) {
    const expId = generateId();
    await supabase.from('expenses').insert({
      id: expId,
      business_id: demoBusinessId,
      category: e.cat,
      amount: e.amt,
      expense_date: e.date,
      payment_method: e.method,
      vendor: e.vendor,
      notes: 'DEMO DATA sample expense',
      recorded_by: userId,
      created_at: now,
    });

    await supabase.from('payments').insert({
      id: generateId(),
      business_id: demoBusinessId,
      direction: 'outflow',
      expense_id: expId,
      amount: e.amt,
      payment_method: e.method,
      payment_date: e.date,
      reference_number: 'DEMO-EXP',
      notes: 'DEMO DATA expense outflow',
      recorded_by: userId,
      created_at: now,
    });
  }
}

function seedDemoWorkspaceData(demoBusinessId: string, userId: string): void {
  const now = new Date().toISOString();

  db.prepare('DELETE FROM sms_delivery_logs WHERE business_id = ?').run(demoBusinessId);
  db.prepare('DELETE FROM sms_reminders WHERE business_id = ?').run(demoBusinessId);
  db.prepare('DELETE FROM test_sms_logs WHERE business_id = ?').run(demoBusinessId);
  db.prepare('DELETE FROM business_actions WHERE business_id = ?').run(demoBusinessId);
  db.prepare('DELETE FROM notifications WHERE business_id = ?').run(demoBusinessId);
  db.prepare('DELETE FROM payments WHERE business_id = ?').run(demoBusinessId);
  db.prepare('DELETE FROM invoice_items WHERE business_id = ?').run(demoBusinessId);
  db.prepare('DELETE FROM invoices WHERE business_id = ?').run(demoBusinessId);
  db.prepare('DELETE FROM receivables WHERE business_id = ?').run(demoBusinessId);
  db.prepare('DELETE FROM sale_items WHERE business_id = ?').run(demoBusinessId);
  db.prepare('DELETE FROM sales WHERE business_id = ?').run(demoBusinessId);
  db.prepare('DELETE FROM stock_movements WHERE business_id = ?').run(demoBusinessId);
  db.prepare('DELETE FROM expenses WHERE business_id = ?').run(demoBusinessId);
  db.prepare('DELETE FROM products WHERE business_id = ?').run(demoBusinessId);
  db.prepare('DELETE FROM customers WHERE business_id = ?').run(demoBusinessId);
  db.prepare('DELETE FROM data_imports WHERE business_id = ?').run(demoBusinessId);

  const c1 = generateId();
  const c2 = generateId();
  const c3 = generateId();
  const customers = [
    { id: c1, name: '[DEMO DATA] Aarav Traders', phone: '+91 9000011101', email: 'aarav@demo.invalid', region: 'Mumbai', consent: 1 },
    { id: c2, name: '[DEMO DATA] Meera Textiles', phone: '+91 9000011102', email: 'meera@demo.invalid', region: 'Pune', consent: 1 },
    { id: c3, name: '[DEMO DATA] Kabir Retail Mart', phone: '+91 9000011103', email: 'kabir@demo.invalid', region: 'Bengaluru', consent: 0 },
  ];
  for (const c of customers) {
    db.prepare(
      `INSERT INTO customers
        (id, business_id, name, phone, phone_verified, sms_consent, sms_consent_updated_at, sms_opted_out, email, address, region, notes, created_at, updated_at)
       VALUES (?, ?, ?, ?, 1, ?, ?, 0, ?, 'Sample Demo Address', ?, 'DEMO DATA — Sample record for exploration only.', ?, ?)`
    ).run(c.id, demoBusinessId, c.name, c.phone, c.consent, c.consent ? now : null, c.email, c.region, now, now);
  }

  const p1 = generateId();
  const p2 = generateId();
  const p3 = generateId();
  const products = [
    { id: p1, name: '[DEMO DATA] Organic Arabica Coffee 1kg', sku: 'DEMO-COF-01', category: 'Beverages', cost: 480, price: 750, stock: 28, min: 10, unit: 'packs' },
    { id: p2, name: '[DEMO DATA] Cold-Pressed Olive Oil 500ml', sku: 'DEMO-OIL-02', category: 'Pantry', cost: 320, price: 540, stock: 4, min: 10, unit: 'bottles' },
    { id: p3, name: '[DEMO DATA] Woven Cotton Carry Tote', sku: 'DEMO-BAG-03', category: 'Packaging', cost: 90, price: 180, stock: 60, min: 15, unit: 'pcs' },
  ];
  for (const p of products) {
    db.prepare(
      `INSERT INTO products
        (id, business_id, name, sku, category, purchase_cost, selling_price, current_stock, min_stock_level, track_stock, unit, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
    ).run(p.id, demoBusinessId, p.name, p.sku, p.category, p.cost, p.price, p.stock, p.min, p.unit, now, now);

    db.prepare(
      `INSERT INTO stock_movements
        (id, business_id, product_id, movement_type, quantity_delta, balance_after, reference_type, reference_id, reason, performed_by, created_at)
       VALUES (?, ?, ?, 'in', ?, ?, 'demo_seed', ?, 'DEMO DATA opening stock', ?, ?)`
    ).run(generateId(), demoBusinessId, p.id, p.stock, p.stock, p.id, userId, now);
  }

  const demoSales = [
    { num: 'SL-00001', cust: c1, date: isoOffset(42), prod: p1, desc: products[0].name, qty: 10, price: 750, cost: 480, paid: 7500, status: 'paid', method: 'Bank Transfer' },
    { num: 'SL-00002', cust: c2, date: isoOffset(36), prod: p2, desc: products[1].name, qty: 12, price: 540, cost: 320, paid: 6480, status: 'paid', method: 'UPI' },
    { num: 'SL-00003', cust: c1, date: isoOffset(12), prod: p1, desc: products[0].name, qty: 6, price: 750, cost: 480, paid: 2000, status: 'partial', method: 'Cash', due: isoOffset(3) },
    { num: 'SL-00004', cust: c2, date: isoOffset(4), prod: p3, desc: products[2].name, qty: 15, price: 180, cost: 90, paid: 2700, status: 'paid', method: 'Card' },
  ];

  for (const s of demoSales) {
    const saleId = generateId();
    const total = s.qty * s.price;
    db.prepare(
      `INSERT INTO sales
        (id, business_id, sale_number, customer_id, sale_date, subtotal, discount_amount, tax_amount, total_amount, amount_paid, payment_method, payment_status, status, notes, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, 'completed', 'DEMO DATA sample sale', ?, ?)`
    ).run(saleId, demoBusinessId, s.num, s.cust, s.date, total, total, s.paid, s.method, s.status, userId, now);

    db.prepare(
      `INSERT INTO sale_items
        (id, business_id, sale_id, product_id, description, quantity, unit_price, unit_cost, discount_amount, line_total)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
    ).run(generateId(), demoBusinessId, saleId, s.prod, s.desc, s.qty, s.price, s.cost, total);

    if (s.paid > 0) {
      db.prepare(
        `INSERT INTO payments
          (id, business_id, direction, customer_id, sale_id, amount, payment_method, payment_date, reference_number, notes, recorded_by, created_at)
         VALUES (?, ?, 'inflow', ?, ?, ?, ?, ?, ?, 'DEMO DATA sample payment', ?, ?)`
      ).run(generateId(), demoBusinessId, s.cust, saleId, s.paid, s.method, s.date, s.num, userId, now);
    }

    if (s.status !== 'paid' && s.due) {
      const recId = generateId();
      db.prepare(
        `INSERT INTO receivables
          (id, business_id, customer_id, sale_id, original_amount, amount_paid, due_date, sms_reminder_enabled, reminder_paused, followup_interval_days, max_followups, notes, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, 3, 2, 'DEMO DATA sample credit balance', ?, ?, ?)`
      ).run(recId, demoBusinessId, s.cust, saleId, total, s.paid, s.due, userId, now, now);
      scheduleReceivableReminder({ businessId: demoBusinessId, receivableId: recId });
    }
  }

  const demoExpenses = [
    { cat: 'Rent & Utilities', amt: 1800, date: isoOffset(38), vendor: '[DEMO DATA] Metro Properties', method: 'Bank Transfer' },
    { cat: 'Logistics & Delivery', amt: 1100, date: isoOffset(15), vendor: '[DEMO DATA] Swift Freight', method: 'UPI' },
    { cat: 'Rent & Utilities', amt: 2400, date: isoOffset(6), vendor: '[DEMO DATA] Metro Properties', method: 'Bank Transfer' },
  ];
  for (const e of demoExpenses) {
    const expId = generateId();
    db.prepare(
      `INSERT INTO expenses
        (id, business_id, category, amount, expense_date, payment_method, vendor, notes, recorded_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'DEMO DATA sample expense', ?, ?)`
    ).run(expId, demoBusinessId, e.cat, e.amt, e.date, e.method, e.vendor, userId, now);

    db.prepare(
      `INSERT INTO payments
        (id, business_id, direction, expense_id, amount, payment_method, payment_date, reference_number, notes, recorded_by, created_at)
       VALUES (?, ?, 'outflow', ?, ?, ?, ?, 'DEMO-EXP', 'DEMO DATA expense outflow', ?, ?)`
    ).run(generateId(), demoBusinessId, expId, e.amt, e.method, e.date, userId, now);
  }
}

function rotateDemoSessionCookie(req: AuthedRequest, res: import('express').Response, targetBusinessId: string): void {
  const auth = req.auth!;
  updateSupabaseSessionBusiness(auth.sessionId, targetBusinessId);
  if (req.supabaseAccessToken && req.supabaseRefreshToken) {
    const meta = getSupabaseSessionMeta(auth.sessionId);
    const expMs = meta ? new Date(meta.expiresAt).getTime() : Date.now() + 12 * 60 * 60 * 1000;
    const rememberMe = Boolean(meta?.rememberMe);
    const newToken = encodeSupabaseSessionToken({
      sid: auth.sessionId,
      at: req.supabaseAccessToken,
      rt: req.supabaseRefreshToken,
      bid: targetBusinessId,
      exp: expMs,
      rm: rememberMe,
    });
    setSessionCookie(res, newToken, rememberMe);
  }
}

// Enter (or provision on first use) the user's strictly isolated DEMO WORKSPACE
router.post('/demo/enter', async (req: AuthedRequest, res) => {
  const auth = req.auth!;
  if (auth.isDemo) {
    res.json({ isDemo: true, businessId: auth.businessId });
    return;
  }

  if (req.supabase) {
    const { data: liveBiz } = await req.supabase
      .from('businesses')
      .select('id, name, business_type, country, currency, timezone, date_format')
      .eq('id', auth.businessId)
      .maybeSingle();

    if (!liveBiz) {
      res.status(404).json({ error: 'Live workspace not found.' });
      return;
    }

    const { data: existingDemo } = await req.supabase
      .from('businesses')
      .select('id')
      .eq('is_demo', true)
      .eq('demo_parent_business_id', liveBiz.id)
      .limit(1)
      .maybeSingle();

    const now = new Date().toISOString();
    let demoBizId = existingDemo?.id ? String(existingDemo.id) : '';

    if (!demoBizId) {
      // Bootstrap new demo workspace row & owner membership via admin (user isn't a member of the new ID yet)
      const admin = getSupabaseAdminClient();
      if (!admin) {
        res.status(500).json({ error: 'Unable to provision demo workspace.' });
        return;
      }

      const newDemoId = generateId();
      const { error: bizErr } = await admin.from('businesses').insert({
        id: newDemoId,
        name: `DEMO WORKSPACE — ${liveBiz.name}`,
        business_type: liveBiz.business_type,
        country: liveBiz.country,
        currency: liveBiz.currency,
        timezone: liveBiz.timezone,
        date_format: liveBiz.date_format,
        is_demo: true,
        demo_parent_business_id: liveBiz.id,
        created_at: now,
        updated_at: now,
      });
      if (bizErr) {
        res.status(500).json({ error: 'Unable to create isolated demo workspace.' });
        return;
      }

      await admin.from('business_members').insert({
        id: generateId(),
        business_id: newDemoId,
        user_id: auth.userId,
        role: 'owner',
        status: 'active',
        created_at: now,
      });

      await admin.from('notification_preferences').upsert(
        {
          business_id: newDemoId,
          user_id: auth.userId,
          overdue_alerts: true,
          low_stock_alerts: true,
          sales_alerts: true,
          unusual_expense_alerts: true,
          payment_reminders: true,
          sms_enabled: false,
        },
        { onConflict: 'business_id,user_id' }
      );

      // Now that membership exists, seed ALL sample data via user-scoped RLS client!
      await seedDemoWorkspaceDataPg(req.supabase, newDemoId, auth.userId);
      demoBizId = newDemoId;
    }

    rotateDemoSessionCookie(req, res, demoBizId);

    recordAuditLog({
      businessId: String(liveBiz.id),
      userId: auth.userId,
      action: 'demo.entered',
      entityType: 'business',
      entityId: demoBizId,
      ipAddress: getClientIp(req),
      supabase: req.supabase,
    });

    await evaluateBusinessAlertsPg(req.supabase, demoBizId, auth.userId);
    await evaluateBusinessActionsPg(req.supabase, demoBizId);

    res.json({ isDemo: true, businessId: demoBizId });
    return;
  }

  const liveBiz = db
    .prepare('SELECT id, name, business_type, country, currency, timezone, date_format FROM businesses WHERE id = ?')
    .get(auth.businessId) as {
    id: string;
    name: string;
    business_type: string;
    country: string;
    currency: string;
    timezone: string;
    date_format: string;
  };

  let demoBiz = db
    .prepare('SELECT id FROM businesses WHERE is_demo = 1 AND demo_parent_business_id = ? LIMIT 1')
    .get(liveBiz.id) as { id: string } | undefined;

  const now = new Date().toISOString();

  runTransaction(() => {
    if (!demoBiz) {
      const newDemoId = generateId();
      db.prepare(
        `INSERT INTO businesses
          (id, name, business_type, country, currency, timezone, date_format, is_demo, demo_parent_business_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
      ).run(
        newDemoId,
        `DEMO WORKSPACE — ${liveBiz.name}`,
        liveBiz.business_type,
        liveBiz.country,
        liveBiz.currency,
        liveBiz.timezone,
        liveBiz.date_format,
        liveBiz.id,
        now,
        now
      );

      db.prepare(
        `INSERT OR IGNORE INTO business_members (id, business_id, user_id, role, status, created_at)
         VALUES (?, ?, ?, 'owner', 'active', ?)`
      ).run(generateId(), newDemoId, auth.userId, now);

      db.prepare(
        `INSERT OR IGNORE INTO notification_preferences
          (business_id, user_id, overdue_alerts, low_stock_alerts, sales_alerts, unusual_expense_alerts, payment_reminders, sms_enabled)
         VALUES (?, ?, 1, 1, 1, 1, 1, 0)`
      ).run(newDemoId, auth.userId);

      seedDemoWorkspaceData(newDemoId, auth.userId);
      demoBiz = { id: newDemoId };
    } else {
      db.prepare(
        `INSERT OR IGNORE INTO business_members (id, business_id, user_id, role, status, created_at)
         VALUES (?, ?, ?, 'owner', 'active', ?)`
      ).run(generateId(), demoBiz.id, auth.userId, now);
    }

    db.prepare('UPDATE sessions SET business_id = ?, last_active_at = ? WHERE id = ?').run(
      demoBiz.id,
      now,
      auth.sessionId
    );

    recordAuditLog({
      businessId: liveBiz.id,
      userId: auth.userId,
      action: 'demo.entered',
      entityType: 'business',
      entityId: demoBiz.id,
      ipAddress: getClientIp(req),
    });
  });

  evaluateBusinessAlerts(demoBiz!.id, auth.userId);
  evaluateBusinessActions(demoBiz!.id);

  res.json({ isDemo: true, businessId: demoBiz!.id });
});

// Exit demo workspace and return to the real business workspace
router.post('/demo/exit', async (req: AuthedRequest, res) => {
  const auth = req.auth!;
  if (!auth.isDemo) {
    res.json({ isDemo: false, businessId: auth.businessId });
    return;
  }

  if (req.supabase) {
    const { data: demoBiz } = await req.supabase
      .from('businesses')
      .select('demo_parent_business_id')
      .eq('id', auth.businessId)
      .eq('is_demo', true)
      .maybeSingle();

    let targetBusinessId = demoBiz?.demo_parent_business_id ? String(demoBiz.demo_parent_business_id) : null;
    if (!targetBusinessId) {
      const { data: memberships } = await req.supabase
        .from('business_members')
        .select('business_id')
        .eq('user_id', auth.userId)
        .eq('status', 'active');
      const ids = (memberships || []).map((m) => String(m.business_id));
      if (ids.length > 0) {
        const { data: liveBizRows } = await req.supabase
          .from('businesses')
          .select('id, is_demo')
          .in('id', ids);
        const live = (liveBizRows || []).find((b) => toFlag(b.is_demo) === 0);
        targetBusinessId = live ? String(live.id) : null;
      }
    }

    if (!targetBusinessId) {
      res.status(404).json({ error: 'Live business workspace not found.' });
      return;
    }

    rotateDemoSessionCookie(req, res, targetBusinessId);

    recordAuditLog({
      businessId: targetBusinessId,
      userId: auth.userId,
      action: 'demo.exited',
      entityType: 'business',
      entityId: auth.businessId,
      ipAddress: getClientIp(req),
      supabase: req.supabase,
    });

    res.json({ isDemo: false, businessId: targetBusinessId });
    return;
  }

  const demoBiz = db
    .prepare('SELECT demo_parent_business_id FROM businesses WHERE id = ? AND is_demo = 1')
    .get(auth.businessId) as { demo_parent_business_id: string | null } | undefined;

  let targetBusinessId = demoBiz?.demo_parent_business_id || null;
  if (!targetBusinessId) {
    const liveMember = db
      .prepare(
        `SELECT bm.business_id
         FROM business_members bm
         INNER JOIN businesses b ON b.id = bm.business_id
         WHERE bm.user_id = ? AND bm.status = 'active' AND b.is_demo = 0
         ORDER BY bm.created_at ASC LIMIT 1`
      )
      .get(auth.userId) as { business_id: string } | undefined;
    targetBusinessId = liveMember?.business_id || null;
  }

  if (!targetBusinessId) {
    res.status(404).json({ error: 'Live business workspace not found.' });
    return;
  }

  db.prepare('UPDATE sessions SET business_id = ?, last_active_at = ? WHERE id = ?').run(
    targetBusinessId,
    new Date().toISOString(),
    auth.sessionId
  );

  recordAuditLog({
    businessId: targetBusinessId,
    userId: auth.userId,
    action: 'demo.exited',
    entityType: 'business',
    entityId: auth.businessId,
    ipAddress: getClientIp(req),
  });

  res.json({ isDemo: false, businessId: targetBusinessId });
});

// Reset demo workspace back to clean initial sample records (strictly demo workspaces only)
router.post('/demo/reset', async (req: AuthedRequest, res) => {
  const auth = req.auth!;
  if (!auth.isDemo) {
    res.status(400).json({ error: 'Reset is only available inside the separated Demo Workspace. Live business records are never reset.' });
    return;
  }

  if (req.supabase) {
    await seedDemoWorkspaceDataPg(req.supabase, auth.businessId, auth.userId);
    recordAuditLog({
      businessId: auth.businessId,
      userId: auth.userId,
      action: 'demo.reset',
      entityType: 'business',
      entityId: auth.businessId,
      ipAddress: getClientIp(req),
      supabase: req.supabase,
    });
    await evaluateBusinessAlertsPg(req.supabase, auth.businessId, auth.userId);
    await evaluateBusinessActionsPg(req.supabase, auth.businessId);
    res.json({ reset: true, businessId: auth.businessId });
    return;
  }

  runTransaction(() => {
    seedDemoWorkspaceData(auth.businessId, auth.userId);
    recordAuditLog({
      businessId: auth.businessId,
      userId: auth.userId,
      action: 'demo.reset',
      entityType: 'business',
      entityId: auth.businessId,
      ipAddress: getClientIp(req),
    });
  });

  evaluateBusinessAlerts(auth.businessId, auth.userId);
  evaluateBusinessActions(auth.businessId);

  res.json({ reset: true, businessId: auth.businessId });
});

export default router;
