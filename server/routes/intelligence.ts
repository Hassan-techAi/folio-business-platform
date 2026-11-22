import { Router } from 'express';
import { z } from 'zod';
import { db, runTransaction } from '../db.ts';
import {
  ALL_PERMISSIONS,
  generateId,
  hashPassword,
  hasPermission,
  inferBusinessMode,
  resolveEffectivePermissions,
  verifyPassword,
  type Permission,
  type UserRole,
} from '../security.ts';
import {
  getClientIp,
  recordAuditLog,
  requireAuth,
  requirePermission,
  type AuthedRequest,
} from '../middleware.ts';
import {
  dispatchSmsReminder,
  dispatchSmsReminderPg,
  evaluateBusinessAlerts,
  evaluateBusinessAlertsPg,
  getSmsGatewayStatus,
} from '../services/alerts.ts';
import {
  evaluateBusinessActions,
  evaluateBusinessActionsPg,
  listBusinessActions,
  listBusinessActionsPg,
} from '../services/actionCenter.ts';
import { sanitizeSpreadsheetValue } from '../securityControls.ts';
import {
  createAnonSupabaseClient,
  getSupabaseAdminClient,
  getSupabaseConfigStatus,
  loadProfileNameMap,
  normalizeNotificationPrefsRow,
  normalizeNotificationRow,
  revokeAllUserSupabaseSessions,
  toFlag,
  toNum,
  verifySupabaseConnection,
} from '../services/supabase.ts';
import { getSmsAdapterConfig } from '../services/smsReminders.ts';

const router = Router();
router.use(requireAuth);

function resolveDateRange(range: string, customFrom?: string, customTo?: string): { from: string; to: string } {
  const now = new Date();
  const fmt = (d: Date) => d.toISOString().slice(0, 10);
  const today = fmt(now);

  switch (range) {
    case 'today':
      return { from: today, to: today };
    case 'yesterday': {
      const y = new Date(now);
      y.setDate(y.getDate() - 1);
      const yStr = fmt(y);
      return { from: yStr, to: yStr };
    }
    case '7d': {
      const d = new Date(now);
      d.setDate(d.getDate() - 6);
      return { from: fmt(d), to: today };
    }
    case '30d': {
      const d = new Date(now);
      d.setDate(d.getDate() - 29);
      return { from: fmt(d), to: today };
    }
    case 'this_month': {
      const first = new Date(now.getFullYear(), now.getMonth(), 1);
      return { from: fmt(first), to: today };
    }
    case 'prev_month': {
      const first = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      const last = new Date(now.getFullYear(), now.getMonth(), 0);
      return { from: fmt(first), to: fmt(last) };
    }
    case 'custom':
      return {
        from: customFrom && /^\d{4}-\d{2}-\d{2}$/.test(customFrom) ? customFrom : today,
        to: customTo && /^\d{4}-\d{2}-\d{2}$/.test(customTo) ? customTo : today,
      };
    default: {
      const d = new Date(now);
      d.setDate(d.getDate() - 29);
      return { from: fmt(d), to: today };
    }
  }
}

// =========================
// OVERVIEW (Department 01)
// =========================

router.get('/overview', async (req: AuthedRequest, res) => {
  const { businessId, userId, role, permissions } = req.auth!;
  const canViewFinance = hasPermission(role, 'view_finance', permissions);
  const canViewCustomers = hasPermission(role, 'view_customers', permissions);

  const range = String(req.query.range || '30d');
  const { from, to } = resolveDateRange(
    range,
    String(req.query.from || ''),
    String(req.query.to || '')
  );

  if (req.supabase) {
    const supabase = req.supabase;
    await evaluateBusinessAlertsPg(supabase, businessId, userId);
    await evaluateBusinessActionsPg(supabase, businessId);

    const todayStr = new Date().toISOString().slice(0, 10);

    const [
      allSalesRes,
      saleItemsRes,
      expensesRes,
      paymentsRes,
      receivablesRes,
      productsRes,
      customersRes,
      notifsRes,
      openActionsRaw,
    ] = await Promise.all([
      supabase
        .from('sales')
        .select('id, sale_number, customer_id, sale_date, total_amount, amount_paid, payment_status, payment_method, status, created_at')
        .eq('business_id', businessId)
        .order('sale_date', { ascending: false })
        .order('created_at', { ascending: false }),
      canViewFinance
        ? supabase.from('sale_items').select('sale_id, quantity, unit_cost').eq('business_id', businessId)
        : Promise.resolve({ data: [] }),
      canViewFinance
        ? supabase.from('expenses').select('amount, expense_date').eq('business_id', businessId)
        : Promise.resolve({ data: [] }),
      canViewFinance
        ? supabase
            .from('payments')
            .select('amount, payment_date')
            .eq('business_id', businessId)
            .eq('direction', 'inflow')
            .gte('payment_date', from)
            .lte('payment_date', to)
        : Promise.resolve({ data: [] }),
      canViewFinance
        ? supabase
            .from('receivables')
            .select('id, customer_id, original_amount, amount_paid, due_date')
            .eq('business_id', businessId)
            .order('due_date', { ascending: true })
        : Promise.resolve({ data: [] }),
      supabase
        .from('products')
        .select('id, name, sku, current_stock, min_stock_level, track_stock, unit')
        .eq('business_id', businessId)
        .order('current_stock', { ascending: true }),
      canViewCustomers
        ? supabase.from('customers').select('id, name, phone').eq('business_id', businessId)
        : Promise.resolve({ data: [] }),
      supabase
        .from('notifications')
        .select('id, type, severity, title, message, is_read, created_at')
        .eq('business_id', businessId)
        .eq('is_read', false)
        .order('created_at', { ascending: false })
        .limit(6),
      listBusinessActionsPg(supabase, businessId, 'open'),
    ]);

    const allSales = allSalesRes.data || [];
    const custMap = new Map<string, { name: string; phone: string }>();
    for (const c of customersRes.data || []) {
      custMap.set(String(c.id), { name: String(c.name), phone: String(c.phone || '') });
    }

    const periodEligibleSales = allSales.filter(
      (s) => s.status !== 'returned' && String(s.sale_date) >= from && String(s.sale_date) <= to
    );
    const periodSaleIds = new Set(periodEligibleSales.map((s) => String(s.id)));
    const totalSales = periodEligibleSales.length;
    const totalRevenue = Number(
      periodEligibleSales.reduce((acc, s) => acc + toNum(s.total_amount), 0).toFixed(2)
    );

    const allExpenses = expensesRes.data || [];
    const periodExpenses = allExpenses.filter(
      (e) => String(e.expense_date) >= from && String(e.expense_date) <= to
    );
    const totalExpenses = canViewFinance
      ? Number(periodExpenses.reduce((acc, e) => acc + toNum(e.amount), 0).toFixed(2))
      : null;

    let totalItems = 0;
    let costedItems = 0;
    let cogsSum = 0;
    if (canViewFinance) {
      for (const item of saleItemsRes.data || []) {
        if (!periodSaleIds.has(String(item.sale_id))) continue;
        totalItems += 1;
        if (item.unit_cost !== null && item.unit_cost !== undefined) {
          costedItems += 1;
          cogsSum += toNum(item.unit_cost) * toNum(item.quantity);
        }
      }
    }

    const paymentsReceived = canViewFinance
      ? Number((paymentsRes.data || []).reduce((acc, p) => acc + toNum(p.amount), 0).toFixed(2))
      : null;

    let outstandingTotal = 0;
    const overdueReceivables: Array<Record<string, unknown>> = [];
    for (const r of receivablesRes.data || []) {
      const rem = Number((toNum(r.original_amount) - toNum(r.amount_paid)).toFixed(2));
      if (rem > 0.009) {
        outstandingTotal += rem;
        if (canViewCustomers && String(r.due_date) < todayStr && overdueReceivables.length < 8) {
          const cust = custMap.get(String(r.customer_id));
          if (cust) {
            overdueReceivables.push({
              id: r.id,
              customer_name: cust.name,
              customer_phone: cust.phone,
              due_date: r.due_date,
              remaining_balance: rem,
            });
          }
        }
      }
    }

    const lowStockProducts = (productsRes.data || [])
      .filter((p) => toFlag(p.track_stock) === 1 && toNum(p.current_stock) <= toNum(p.min_stock_level))
      .slice(0, 8)
      .map((p) => ({
        id: p.id,
        name: p.name,
        sku: p.sku,
        current_stock: toNum(p.current_stock),
        min_stock_level: toNum(p.min_stock_level),
        unit: p.unit,
      }));

    const recentTransactions = allSales.slice(0, 8).map((s) => ({
      id: s.id,
      sale_number: s.sale_number,
      sale_date: s.sale_date,
      total_amount: toNum(s.total_amount),
      amount_paid: toNum(s.amount_paid),
      payment_status: s.payment_status,
      payment_method: s.payment_method,
      customer_name: canViewCustomers
        ? s.customer_id
          ? custMap.get(String(s.customer_id))?.name || 'Walk-in Customer'
          : 'Walk-in Customer'
        : 'Restricted',
    }));

    const salesByDay = new Map<string, { date: string; revenue: number; orders: number }>();
    for (const s of periodEligibleSales) {
      const dt = String(s.sale_date);
      const entry = salesByDay.get(dt) || { date: dt, revenue: 0, orders: 0 };
      entry.revenue = Number((entry.revenue + toNum(s.total_amount)).toFixed(2));
      entry.orders += 1;
      salesByDay.set(dt, entry);
    }
    const salesSeries = Array.from(salesByDay.values()).sort((a, b) => a.date.localeCompare(b.date));

    let monthlyTrends: Array<{ month: string; revenue: number; expenses: number }> = [];
    if (canViewFinance) {
      const monthMap = new Map<string, { month: string; revenue: number; expenses: number }>();
      for (const s of allSales) {
        if (s.status === 'returned') continue;
        const m = String(s.sale_date).slice(0, 7);
        const entry = monthMap.get(m) || { month: m, revenue: 0, expenses: 0 };
        entry.revenue = Number((entry.revenue + toNum(s.total_amount)).toFixed(2));
        monthMap.set(m, entry);
      }
      for (const e of allExpenses) {
        const m = String(e.expense_date).slice(0, 7);
        const entry = monthMap.get(m) || { month: m, revenue: 0, expenses: 0 };
        entry.expenses = Number((entry.expenses + toNum(e.amount)).toFixed(2));
        monthMap.set(m, entry);
      }
      monthlyTrends = Array.from(monthMap.values())
        .sort((a, b) => b.month.localeCompare(a.month))
        .slice(0, 6)
        .reverse();
    }

    const alerts = (notifsRes.data || []).map((n) => normalizeNotificationRow(n as Record<string, unknown>));

    const openActions = openActionsRaw.filter((a) => {
      if (
        !canViewFinance &&
        (a.category === 'expense_spike' || a.category === 'overdue_payment' || a.category === 'outstanding_balance')
      ) {
        return false;
      }
      return true;
    });

    const hasCompleteCostData = canViewFinance && totalItems > 0 && costedItems === totalItems;
    const grossProfit = hasCompleteCostData ? Number((totalRevenue - cogsSum).toFixed(2)) : null;
    const netProfit =
      grossProfit !== null && totalExpenses !== null
        ? Number((grossProfit - totalExpenses).toFixed(2))
        : null;
    const profitMargin =
      netProfit !== null && totalRevenue > 0 ? Number(((netProfit / totalRevenue) * 100).toFixed(1)) : null;

    res.json({
      period: { range, from, to },
      kpis: {
        totalRevenue,
        totalExpenses,
        grossProfit,
        netProfit,
        profitMargin,
        hasCompleteCostData,
        totalSales,
        outstandingPayments: canViewFinance ? Number(outstandingTotal.toFixed(2)) : null,
        paymentsReceived,
        lowStockCount: lowStockProducts.length,
      },
      lowStockProducts,
      overdueReceivables,
      recentTransactions,
      salesSeries,
      monthlyTrends,
      alerts,
      actions: openActions.slice(0, 6),
    });
    return;
  }

  evaluateBusinessAlerts(businessId, userId);
  evaluateBusinessActions(businessId);

  const salesAgg = db
    .prepare(
      `SELECT COUNT(*) AS total_sales, COALESCE(SUM(total_amount), 0) AS total_revenue
       FROM sales
       WHERE business_id = ? AND status != 'returned' AND sale_date >= ? AND sale_date <= ?`
    )
    .get(businessId, from, to) as { total_sales: number; total_revenue: number };

  const expenseAgg = canViewFinance
    ? (db
        .prepare(
          `SELECT COALESCE(SUM(amount), 0) AS total_expenses
           FROM expenses
           WHERE business_id = ? AND expense_date >= ? AND expense_date <= ?`
        )
        .get(businessId, from, to) as { total_expenses: number })
    : { total_expenses: 0 };

  const cogsAgg = canViewFinance
    ? (db
        .prepare(
          `SELECT
            COUNT(*) AS total_items,
            SUM(CASE WHEN si.unit_cost IS NOT NULL THEN 1 ELSE 0 END) AS costed_items,
            COALESCE(SUM(CASE WHEN si.unit_cost IS NOT NULL THEN si.unit_cost * si.quantity ELSE 0 END), 0) AS cogs
           FROM sale_items si
           INNER JOIN sales s ON s.id = si.sale_id
           WHERE s.business_id = ? AND s.status != 'returned' AND s.sale_date >= ? AND s.sale_date <= ?`
        )
        .get(businessId, from, to) as { total_items: number; costed_items: number | null; cogs: number })
    : { total_items: 0, costed_items: 0, cogs: 0 };

  const paymentsIn = canViewFinance
    ? (db
        .prepare(
          `SELECT COALESCE(SUM(amount), 0) AS received
           FROM payments
           WHERE business_id = ? AND direction = 'inflow' AND payment_date >= ? AND payment_date <= ?`
        )
        .get(businessId, from, to) as { received: number })
    : { received: 0 };

  const outstanding = canViewFinance
    ? (db
        .prepare(
          `SELECT COALESCE(SUM(original_amount - amount_paid), 0) AS total_outstanding
           FROM receivables
           WHERE business_id = ? AND (original_amount - amount_paid) > 0.009`
        )
        .get(businessId) as { total_outstanding: number })
    : { total_outstanding: 0 };

  const lowStockProducts = db
    .prepare(
      `SELECT id, name, sku, current_stock, min_stock_level, unit
       FROM products
       WHERE business_id = ? AND track_stock = 1 AND current_stock <= min_stock_level
       ORDER BY current_stock ASC LIMIT 8`
    )
    .all(businessId);

  const recentTransactions = db
    .prepare(
      `SELECT s.id, s.sale_number, s.sale_date, s.total_amount, s.amount_paid, s.payment_status, s.payment_method,
              COALESCE(c.name, 'Walk-in Customer') AS customer_name
       FROM sales s
       LEFT JOIN customers c ON c.id = s.customer_id
       WHERE s.business_id = ?
       ORDER BY s.sale_date DESC, s.created_at DESC
       LIMIT 8`
    )
    .all(businessId)
    .map((tx: Record<string, unknown>) =>
      canViewCustomers ? tx : { ...tx, customer_name: 'Restricted' }
    );

  const salesSeries = db
    .prepare(
      `SELECT sale_date AS date, COALESCE(SUM(total_amount), 0) AS revenue, COUNT(*) AS orders
       FROM sales
       WHERE business_id = ? AND status != 'returned' AND sale_date >= ? AND sale_date <= ?
       GROUP BY sale_date
       ORDER BY sale_date ASC`
    )
    .all(businessId, from, to);

  const monthlyTrends = canViewFinance
    ? db
        .prepare(
          `SELECT month,
                  COALESCE(SUM(rev), 0) AS revenue,
                  COALESCE(SUM(exp), 0) AS expenses
           FROM (
             SELECT substr(sale_date, 1, 7) AS month, total_amount AS rev, 0 AS exp
             FROM sales WHERE business_id = ? AND status != 'returned'
             UNION ALL
             SELECT substr(expense_date, 1, 7) AS month, 0 AS rev, amount AS exp
             FROM expenses WHERE business_id = ?
           )
           GROUP BY month
           ORDER BY month DESC
           LIMIT 6`
        )
        .all(businessId, businessId)
        .reverse()
    : [];

  const alerts = db
    .prepare(
      `SELECT id, type, severity, title, message, is_read, created_at
       FROM notifications
       WHERE business_id = ? AND is_read = 0
       ORDER BY created_at DESC LIMIT 6`
    )
    .all(businessId);

  const todayStr = new Date().toISOString().slice(0, 10);
  const overdueReceivables =
    canViewFinance && canViewCustomers
      ? db
          .prepare(
            `SELECT r.id, c.name AS customer_name, c.phone AS customer_phone, r.due_date,
                    ROUND(r.original_amount - r.amount_paid, 2) AS remaining_balance
             FROM receivables r
             INNER JOIN customers c ON c.id = r.customer_id
             WHERE r.business_id = ? AND (r.original_amount - r.amount_paid) > 0.009 AND r.due_date < ?
             ORDER BY r.due_date ASC LIMIT 8`
          )
          .all(businessId, todayStr)
      : [];

  const openActions = listBusinessActions(businessId, 'open').filter((a) => {
    if (!canViewFinance && (a.category === 'expense_spike' || a.category === 'overdue_payment' || a.category === 'outstanding_balance')) {
      return false;
    }
    return true;
  });

  const hasCompleteCostData =
    canViewFinance &&
    cogsAgg.total_items > 0 &&
    Number(cogsAgg.costed_items || 0) === cogsAgg.total_items;

  const totalRevenue = Number(salesAgg.total_revenue.toFixed(2));
  const totalExpenses = canViewFinance ? Number(expenseAgg.total_expenses.toFixed(2)) : null;
  const grossProfit = hasCompleteCostData ? Number((totalRevenue - cogsAgg.cogs).toFixed(2)) : null;
  const netProfit =
    grossProfit !== null && totalExpenses !== null
      ? Number((grossProfit - totalExpenses).toFixed(2))
      : null;
  const profitMargin =
    netProfit !== null && totalRevenue > 0 ? Number(((netProfit / totalRevenue) * 100).toFixed(1)) : null;

  res.json({
    period: { range, from, to },
    kpis: {
      totalRevenue,
      totalExpenses,
      grossProfit,
      netProfit,
      profitMargin,
      hasCompleteCostData,
      totalSales: salesAgg.total_sales,
      outstandingPayments: canViewFinance ? Number(outstanding.total_outstanding.toFixed(2)) : null,
      paymentsReceived: canViewFinance ? Number(paymentsIn.received.toFixed(2)) : null,
      lowStockCount: lowStockProducts.length,
    },
    lowStockProducts,
    overdueReceivables,
    recentTransactions,
    salesSeries,
    monthlyTrends,
    alerts,
    actions: openActions.slice(0, 6),
  });
});

// ====================================
// BUSINESS ACTION CENTER (Section 13)
// ====================================

router.get('/actions', async (req: AuthedRequest, res) => {
  const { businessId, role, permissions } = req.auth!;
  const statusParam = String(req.query.status || 'all');
  const statusFilter =
    statusParam === 'open' || statusParam === 'resolved' || statusParam === 'dismissed'
      ? statusParam
      : 'all';

  const canViewFinance = hasPermission(role, 'view_finance', permissions);

  if (req.supabase) {
    await evaluateBusinessActionsPg(req.supabase, businessId);
    const list = await listBusinessActionsPg(req.supabase, businessId, statusFilter);
    const actions = list.filter((a) => {
      if (
        !canViewFinance &&
        (a.category === 'expense_spike' || a.category === 'overdue_payment' || a.category === 'outstanding_balance')
      ) {
        return false;
      }
      return true;
    });
    res.json({ actions });
    return;
  }

  evaluateBusinessActions(businessId);
  const actions = listBusinessActions(businessId, statusFilter).filter((a) => {
    if (!canViewFinance && (a.category === 'expense_spike' || a.category === 'overdue_payment' || a.category === 'outstanding_balance')) {
      return false;
    }
    return true;
  });

  res.json({ actions });
});

router.patch('/actions/:id', async (req: AuthedRequest, res) => {
  const parsed = z.object({ status: z.enum(['open', 'resolved', 'dismissed']) }).safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid action status.' });
    return;
  }

  const { businessId, userId } = req.auth!;
  const now = new Date().toISOString();
  const isClosed = parsed.data.status !== 'open';

  if (req.supabase) {
    const supabase = req.supabase;
    const { data: existing } = await supabase
      .from('business_actions')
      .select('id')
      .eq('id', req.params.id)
      .eq('business_id', businessId)
      .maybeSingle();

    if (!existing) {
      res.status(404).json({ error: 'Action item not found.' });
      return;
    }

    const { error } = await supabase
      .from('business_actions')
      .update({
        status: parsed.data.status,
        resolved_by: isClosed ? userId : null,
        resolved_at: isClosed ? now : null,
        updated_at: now,
      })
      .eq('id', req.params.id)
      .eq('business_id', businessId);

    if (error) {
      res.status(500).json({ error: error.message });
      return;
    }

    recordAuditLog({
      businessId,
      userId,
      action: `action_center.${parsed.data.status}`,
      entityType: 'business_action',
      entityId: String(req.params.id),
      ipAddress: getClientIp(req),
      supabase,
    });

    res.json({ success: true, status: parsed.data.status });
    return;
  }

  const existing = db
    .prepare('SELECT id FROM business_actions WHERE id = ? AND business_id = ?')
    .get(req.params.id, businessId);
  if (!existing) {
    res.status(404).json({ error: 'Action item not found.' });
    return;
  }

  db.prepare(
    `UPDATE business_actions
     SET status = ?, resolved_by = ?, resolved_at = ?, updated_at = ?
     WHERE id = ? AND business_id = ?`
  ).run(
    parsed.data.status,
    isClosed ? userId : null,
    isClosed ? now : null,
    now,
    req.params.id,
    businessId
  );

  recordAuditLog({
    businessId,
    userId,
    action: `action_center.${parsed.data.status}`,
    entityType: 'business_action',
    entityId: String(req.params.id),
    ipAddress: getClientIp(req),
  });

  res.json({ success: true, status: parsed.data.status });
});

// =========================
// ANALYTICS (Department 07)
// =========================

router.get('/analytics', requirePermission('view_analytics'), async (req: AuthedRequest, res) => {
  const { businessId } = req.auth!;
  const range = String(req.query.range || '30d');
  const { from, to } = resolveDateRange(range, String(req.query.from || ''), String(req.query.to || ''));

  if (req.supabase) {
    const supabase = req.supabase;
    const [allSalesRes, saleItemsRes, allExpRes, recRes, prodRes, custRes] = await Promise.all([
      supabase
        .from('sales')
        .select('id, customer_id, sale_date, total_amount, status')
        .eq('business_id', businessId),
      supabase
        .from('sale_items')
        .select('sale_id, product_id, description, quantity, unit_cost, line_total')
        .eq('business_id', businessId),
      supabase.from('expenses').select('category, amount, expense_date').eq('business_id', businessId),
      supabase.from('receivables').select('original_amount, amount_paid').eq('business_id', businessId),
      supabase.from('products').select('id, name, sku').eq('business_id', businessId),
      supabase.from('customers').select('id, name, region').eq('business_id', businessId),
    ]);

    const allSales = allSalesRes.data || [];
    const periodSales = allSales.filter((s) => String(s.sale_date) >= from && String(s.sale_date) <= to);
    const eligiblePeriodSales = periodSales.filter((s) => s.status !== 'returned');
    const eligibleSaleIds = new Set(eligiblePeriodSales.map((s) => String(s.id)));

    const grossSales = Number(periodSales.reduce((a, s) => a + toNum(s.total_amount), 0).toFixed(2));
    const refundsTotal = Number(
      periodSales
        .filter((s) => s.status === 'returned')
        .reduce((a, s) => a + toNum(s.total_amount), 0)
        .toFixed(2)
    );
    const eligibleRevenue = Number(
      eligiblePeriodSales.reduce((a, s) => a + toNum(s.total_amount), 0).toFixed(2)
    );
    const eligibleOrders = eligiblePeriodSales.length;

    const prodMap = new Map<string, { name: string; sku: string }>();
    for (const p of prodRes.data || []) {
      prodMap.set(String(p.id), { name: String(p.name), sku: String(p.sku) });
    }
    const custMap = new Map<string, { name: string; region: string }>();
    for (const c of custRes.data || []) {
      custMap.set(String(c.id), { name: String(c.name), region: String(c.region || '') });
    }

    let totalItems = 0;
    let costedItems = 0;
    let cogsSum = 0;
    const prodAgg = new Map<
      string,
      { id: string; name: string; sku: string; units_sold: number; revenue: number; lineCount: number; costedCount: number; gpSum: number }
    >();

    for (const item of saleItemsRes.data || []) {
      if (!eligibleSaleIds.has(String(item.sale_id))) continue;
      totalItems += 1;
      const qty = toNum(item.quantity);
      const lineTotal = toNum(item.line_total);
      const hasCost = item.unit_cost !== null && item.unit_cost !== undefined;
      const unitCost = hasCost ? toNum(item.unit_cost) : 0;
      if (hasCost) {
        costedItems += 1;
        cogsSum += unitCost * qty;
      }

      const prod = item.product_id ? prodMap.get(String(item.product_id)) : undefined;
      const key = prod ? String(item.product_id) : String(item.description);
      const entry = prodAgg.get(key) || {
        id: key,
        name: prod ? prod.name : String(item.description),
        sku: prod ? prod.sku : 'CUSTOM',
        units_sold: 0,
        revenue: 0,
        lineCount: 0,
        costedCount: 0,
        gpSum: 0,
      };
      entry.units_sold += qty;
      entry.revenue = Number((entry.revenue + lineTotal).toFixed(2));
      entry.lineCount += 1;
      if (hasCost) {
        entry.costedCount += 1;
        entry.gpSum = Number((entry.gpSum + (lineTotal - unitCost * qty)).toFixed(2));
      }
      prodAgg.set(key, entry);
    }

    const productPerformance = Array.from(prodAgg.values())
      .map((p) => ({
        id: p.id,
        name: p.name,
        sku: p.sku,
        units_sold: p.units_sold,
        revenue: p.revenue,
        gross_profit: p.lineCount > 0 && p.lineCount === p.costedCount ? p.gpSum : null,
      }))
      .sort((a, b) => b.revenue - a.revenue);

    const allExpenses = allExpRes.data || [];
    const periodExpenses = allExpenses.filter(
      (e) => String(e.expense_date) >= from && String(e.expense_date) <= to
    );
    const operatingExpenses = Number(
      periodExpenses.reduce((a, e) => a + toNum(e.amount), 0).toFixed(2)
    );

    const expCatMap = new Map<string, { category: string; total: number; count: number }>();
    for (const e of periodExpenses) {
      const cat = String(e.category);
      const entry = expCatMap.get(cat) || { category: cat, total: 0, count: 0 };
      entry.total = Number((entry.total + toNum(e.amount)).toFixed(2));
      entry.count += 1;
      expCatMap.set(cat, entry);
    }
    const expenseBreakdown = Array.from(expCatMap.values()).sort((a, b) => b.total - a.total);

    let outstandingBalance = 0;
    for (const r of recRes.data || []) {
      const rem = toNum(r.original_amount) - toNum(r.amount_paid);
      if (rem > 0.009) outstandingBalance += rem;
    }
    outstandingBalance = Number(outstandingBalance.toFixed(2));

    const custPerfMap = new Map<
      string,
      { id: string; name: string; region: string; orders: number; revenue: number; last_purchase_date: string }
    >();
    const regionMap = new Map<string, { region: string; orders: number; revenue: number }>();

    for (const s of eligiblePeriodSales) {
      if (!s.customer_id) continue;
      const cid = String(s.customer_id);
      const cust = custMap.get(cid);
      if (!cust) continue;
      const amt = toNum(s.total_amount);
      const dt = String(s.sale_date);

      const cp = custPerfMap.get(cid) || {
        id: cid,
        name: cust.name,
        region: cust.region,
        orders: 0,
        revenue: 0,
        last_purchase_date: dt,
      };
      cp.orders += 1;
      cp.revenue = Number((cp.revenue + amt).toFixed(2));
      if (dt > cp.last_purchase_date) cp.last_purchase_date = dt;
      custPerfMap.set(cid, cp);

      const trimmedRegion = cust.region.trim();
      if (trimmedRegion) {
        const reg = regionMap.get(trimmedRegion) || { region: trimmedRegion, orders: 0, revenue: 0 };
        reg.orders += 1;
        reg.revenue = Number((reg.revenue + amt).toFixed(2));
        regionMap.set(trimmedRegion, reg);
      }
    }

    const customerPerformance = Array.from(custPerfMap.values())
      .sort((a, b) => b.revenue - a.revenue)
      .slice(0, 15);
    const regionalAnalysis = Array.from(regionMap.values()).sort((a, b) => b.revenue - a.revenue);

    const monthMap = new Map<string, { month: string; revenue: number; expenses: number; orders: number }>();
    for (const s of allSales) {
      if (s.status === 'returned') continue;
      const m = String(s.sale_date).slice(0, 7);
      const entry = monthMap.get(m) || { month: m, revenue: 0, expenses: 0, orders: 0 };
      entry.revenue = Number((entry.revenue + toNum(s.total_amount)).toFixed(2));
      entry.orders += 1;
      monthMap.set(m, entry);
    }
    for (const e of allExpenses) {
      const m = String(e.expense_date).slice(0, 7);
      const entry = monthMap.get(m) || { month: m, revenue: 0, expenses: 0, orders: 0 };
      entry.expenses = Number((entry.expenses + toNum(e.amount)).toFixed(2));
      monthMap.set(m, entry);
    }
    const monthlyComparison = Array.from(monthMap.values())
      .sort((a, b) => a.month.localeCompare(b.month))
      .slice(-12);

    let salesGrowthPercent: number | null = null;
    let growthBasis = 'Insufficient data — requires at least two recorded months of sales.';
    if (monthlyComparison.length >= 2) {
      const prev = monthlyComparison[monthlyComparison.length - 2];
      const curr = monthlyComparison[monthlyComparison.length - 1];
      if (prev.revenue > 0) {
        salesGrowthPercent = Number((((curr.revenue - prev.revenue) / prev.revenue) * 100).toFixed(1));
        growthBasis = `Comparing ${curr.month} (${curr.revenue.toFixed(2)}) against ${prev.month} (${prev.revenue.toFixed(2)}).`;
      } else {
        growthBasis = 'Not available — previous month revenue is zero (zero denominator).';
      }
    }

    const hasCompleteCogs = totalItems > 0 && costedItems === totalItems;
    const cogs = hasCompleteCogs ? Number(cogsSum.toFixed(2)) : null;
    const grossProfit = cogs !== null ? Number((eligibleRevenue - cogs).toFixed(2)) : null;
    const netProfit = grossProfit !== null ? Number((grossProfit - operatingExpenses).toFixed(2)) : null;
    const profitMarginPercent =
      netProfit !== null && eligibleRevenue > 0
        ? Number(((netProfit / eligibleRevenue) * 100).toFixed(2))
        : null;
    const averageOrderValue =
      eligibleOrders > 0 ? Number((eligibleRevenue / eligibleOrders).toFixed(2)) : null;

    const profitAvailabilityNote = hasCompleteCogs
      ? 'Calculated from eligible sales revenue minus recorded COGS and operating expenses.'
      : totalItems === 0
        ? 'Insufficient data — no eligible sales recorded in the selected date range.'
        : `Insufficient data — purchase cost is missing on ${totalItems - costedItems} of ${totalItems} sold line item(s).`;

    res.json({
      period: { range, from, to },
      summary: {
        grossSales,
        refundsTotal,
        totalRevenue: eligibleRevenue,
        eligibleRevenue,
        totalOrders: eligibleOrders,
        cogs,
        cogsCoverage: {
          totalItems,
          costedItems,
          complete: hasCompleteCogs,
        },
        grossProfit,
        operatingExpenses,
        netProfit,
        profitMarginPercent,
        outstandingBalance,
        averageOrderValue,
        salesGrowthPercent,
        growthBasis,
        profitAvailabilityNote,
        refundTreatment:
          'Returned sales are excluded from eligible revenue, order count, COGS, and average order value for the selected date range.',
        cashFlowNote:
          'Revenue and cash collections are reported separately from profit. Profit is never substituted with revenue or cash flow.',
        formulas: {
          revenue: 'Eligible sales revenue (gross sales minus returned/refunded sales within selected date range)',
          grossProfit: 'Eligible revenue minus Cost of Goods Sold (COGS) when 100% of sold items have recorded purchase costs',
          netProfit: 'Gross profit minus recorded operating expenses within selected date range',
          profitMargin: '(Net profit / Eligible revenue) * 100 — returns Not available when eligible revenue is zero or profit data is incomplete',
          outstandingBalance: 'Recorded receivable amounts due minus recorded customer payments',
          averageOrderValue: 'Eligible revenue / Eligible orders — returns Not available when eligible orders equal zero',
          salesGrowthPercent: '((Latest Month Revenue - Previous Month Revenue) / Previous Month Revenue) * 100',
          productGrossProfit: 'Sum(line_total - unit_cost * quantity) when every sold line has recorded purchase cost',
        },
      },
      expenseBreakdown,
      productPerformance,
      customerPerformance,
      regionalAnalysis,
      monthlyComparison,
    });
    return;
  }

  const grossAndRefunds = db
    .prepare(
      `SELECT
        COUNT(CASE WHEN status != 'returned' THEN 1 END) AS eligible_orders,
        COALESCE(SUM(total_amount), 0) AS gross_sales,
        COALESCE(SUM(CASE WHEN status = 'returned' THEN total_amount ELSE 0 END), 0) AS refunds_total,
        COALESCE(SUM(CASE WHEN status != 'returned' THEN total_amount ELSE 0 END), 0) AS eligible_revenue
       FROM sales
       WHERE business_id = ? AND sale_date >= ? AND sale_date <= ?`
    )
    .get(businessId, from, to) as {
    eligible_orders: number;
    gross_sales: number;
    refunds_total: number;
    eligible_revenue: number;
  };

  const cogsRow = db
    .prepare(
      `SELECT
        COUNT(*) AS total_items,
        SUM(CASE WHEN si.unit_cost IS NOT NULL THEN 1 ELSE 0 END) AS costed_items,
        COALESCE(SUM(CASE WHEN si.unit_cost IS NOT NULL THEN si.unit_cost * si.quantity ELSE 0 END), 0) AS cogs
       FROM sale_items si
       INNER JOIN sales s ON s.id = si.sale_id
       WHERE s.business_id = ? AND s.status != 'returned' AND s.sale_date >= ? AND s.sale_date <= ?`
    )
    .get(businessId, from, to) as { total_items: number; costed_items: number | null; cogs: number };

  const expensesTotalRow = db
    .prepare(
      `SELECT COALESCE(SUM(amount), 0) AS total_expenses
       FROM expenses
       WHERE business_id = ? AND expense_date >= ? AND expense_date <= ?`
    )
    .get(businessId, from, to) as { total_expenses: number };

  const outstandingRow = db
    .prepare(
      `SELECT COALESCE(SUM(original_amount - amount_paid), 0) AS outstanding_balance
       FROM receivables
       WHERE business_id = ? AND (original_amount - amount_paid) > 0.009`
    )
    .get(businessId) as { outstanding_balance: number };

  const expenseBreakdown = db
    .prepare(
      `SELECT category, COALESCE(SUM(amount), 0) AS total, COUNT(*) AS count
       FROM expenses
       WHERE business_id = ? AND expense_date >= ? AND expense_date <= ?
       GROUP BY category
       ORDER BY total DESC`
    )
    .all(businessId, from, to);

  const productPerformance = db
    .prepare(
      `SELECT
        COALESCE(p.id, si.description) AS id,
        COALESCE(p.name, si.description) AS name,
        COALESCE(p.sku, 'CUSTOM') AS sku,
        SUM(si.quantity) AS units_sold,
        COALESCE(SUM(si.line_total), 0) AS revenue,
        CASE WHEN COUNT(*) = SUM(CASE WHEN si.unit_cost IS NOT NULL THEN 1 ELSE 0 END)
             THEN COALESCE(SUM(si.line_total - (si.unit_cost * si.quantity)), 0)
             ELSE NULL END AS gross_profit
       FROM sale_items si
       INNER JOIN sales s ON s.id = si.sale_id
       LEFT JOIN products p ON p.id = si.product_id
       WHERE s.business_id = ? AND s.status != 'returned' AND s.sale_date >= ? AND s.sale_date <= ?
       GROUP BY COALESCE(p.id, si.description), COALESCE(p.name, si.description), COALESCE(p.sku, 'CUSTOM')
       ORDER BY revenue DESC`
    )
    .all(businessId, from, to);

  const customerPerformance = db
    .prepare(
      `SELECT
        c.id, c.name, c.region,
        COUNT(s.id) AS orders,
        COALESCE(SUM(s.total_amount), 0) AS revenue,
        MAX(s.sale_date) AS last_purchase_date
       FROM sales s
       INNER JOIN customers c ON c.id = s.customer_id
       WHERE s.business_id = ? AND s.status != 'returned' AND s.sale_date >= ? AND s.sale_date <= ?
       GROUP BY c.id, c.name, c.region
       ORDER BY revenue DESC
       LIMIT 15`
    )
    .all(businessId, from, to);

  const regionalAnalysis = db
    .prepare(
      `SELECT c.region, COUNT(s.id) AS orders, COALESCE(SUM(s.total_amount), 0) AS revenue
       FROM sales s
       INNER JOIN customers c ON c.id = s.customer_id
       WHERE s.business_id = ? AND s.status != 'returned' AND TRIM(c.region) != ''
         AND s.sale_date >= ? AND s.sale_date <= ?
       GROUP BY c.region
       ORDER BY revenue DESC`
    )
    .all(businessId, from, to);

  const monthlyComparison = db
    .prepare(
      `SELECT month,
              COALESCE(SUM(rev), 0) AS revenue,
              COALESCE(SUM(exp), 0) AS expenses,
              SUM(ord) AS orders
       FROM (
         SELECT substr(sale_date, 1, 7) AS month, total_amount AS rev, 0 AS exp, 1 AS ord
         FROM sales WHERE business_id = ? AND status != 'returned'
         UNION ALL
         SELECT substr(expense_date, 1, 7) AS month, 0 AS rev, amount AS exp, 0 AS ord
         FROM expenses WHERE business_id = ?
       )
       GROUP BY month
       ORDER BY month ASC
       LIMIT 12`
    )
    .all(businessId, businessId) as Array<{ month: string; revenue: number; expenses: number; orders: number }>;

  // Growth rate computed strictly when >= 2 consecutive months have revenue
  let salesGrowthPercent: number | null = null;
  let growthBasis = 'Insufficient data — requires at least two recorded months of sales.';
  if (monthlyComparison.length >= 2) {
    const prev = monthlyComparison[monthlyComparison.length - 2];
    const curr = monthlyComparison[monthlyComparison.length - 1];
    if (prev.revenue > 0) {
      salesGrowthPercent = Number((((curr.revenue - prev.revenue) / prev.revenue) * 100).toFixed(1));
      growthBasis = `Comparing ${curr.month} (${curr.revenue.toFixed(2)}) against ${prev.month} (${prev.revenue.toFixed(2)}).`;
    } else {
      growthBasis = 'Not available — previous month revenue is zero (zero denominator).';
    }
  }

  const grossSales = Number(grossAndRefunds.gross_sales.toFixed(2));
  const refundsTotal = Number(grossAndRefunds.refunds_total.toFixed(2));
  const eligibleRevenue = Number(grossAndRefunds.eligible_revenue.toFixed(2));
  const eligibleOrders = grossAndRefunds.eligible_orders;
  const operatingExpenses = Number(expensesTotalRow.total_expenses.toFixed(2));
  const outstandingBalance = Number(outstandingRow.outstanding_balance.toFixed(2));

  const hasCompleteCogs =
    cogsRow.total_items > 0 && Number(cogsRow.costed_items || 0) === cogsRow.total_items;
  const cogs = hasCompleteCogs ? Number(cogsRow.cogs.toFixed(2)) : null;
  const grossProfit = cogs !== null ? Number((eligibleRevenue - cogs).toFixed(2)) : null;
  const netProfit = grossProfit !== null ? Number((grossProfit - operatingExpenses).toFixed(2)) : null;
  const profitMarginPercent =
    netProfit !== null && eligibleRevenue > 0
      ? Number(((netProfit / eligibleRevenue) * 100).toFixed(2))
      : null;

  const averageOrderValue =
    eligibleOrders > 0 ? Number((eligibleRevenue / eligibleOrders).toFixed(2)) : null;

  const profitAvailabilityNote = hasCompleteCogs
    ? 'Calculated from eligible sales revenue minus recorded COGS and operating expenses.'
    : cogsRow.total_items === 0
      ? 'Insufficient data — no eligible sales recorded in the selected date range.'
      : `Insufficient data — purchase cost is missing on ${cogsRow.total_items - Number(cogsRow.costed_items || 0)} of ${cogsRow.total_items} sold line item(s).`;

  res.json({
    period: { range, from, to },
    summary: {
      grossSales,
      refundsTotal,
      totalRevenue: eligibleRevenue,
      eligibleRevenue,
      totalOrders: eligibleOrders,
      cogs,
      cogsCoverage: {
        totalItems: cogsRow.total_items,
        costedItems: Number(cogsRow.costed_items || 0),
        complete: hasCompleteCogs,
      },
      grossProfit,
      operatingExpenses,
      netProfit,
      profitMarginPercent,
      outstandingBalance,
      averageOrderValue,
      salesGrowthPercent,
      growthBasis,
      profitAvailabilityNote,
      refundTreatment:
        'Returned sales are excluded from eligible revenue, order count, COGS, and average order value for the selected date range.',
      cashFlowNote:
        'Revenue and cash collections are reported separately from profit. Profit is never substituted with revenue or cash flow.',
      formulas: {
        revenue: 'Eligible sales revenue (gross sales minus returned/refunded sales within selected date range)',
        grossProfit: 'Eligible revenue minus Cost of Goods Sold (COGS) when 100% of sold items have recorded purchase costs',
        netProfit: 'Gross profit minus recorded operating expenses within selected date range',
        profitMargin: '(Net profit / Eligible revenue) * 100 — returns Not available when eligible revenue is zero or profit data is incomplete',
        outstandingBalance: 'Recorded receivable amounts due minus recorded customer payments',
        averageOrderValue: 'Eligible revenue / Eligible orders — returns Not available when eligible orders equal zero',
        salesGrowthPercent: '((Latest Month Revenue - Previous Month Revenue) / Previous Month Revenue) * 100',
        productGrossProfit: 'Sum(line_total - unit_cost * quantity) when every sold line has recorded purchase cost',
      },
    },
    expenseBreakdown,
    productPerformance,
    customerPerformance,
    regionalAnalysis,
    monthlyComparison,
  });
});

// =======================
// REPORTS (Department 08)
// =======================

router.get('/reports/:type', requirePermission('export_reports'), async (req: AuthedRequest, res) => {
  const { businessId } = req.auth!;
  const type = String(req.params.type);
  const from = String(req.query.from || '2000-01-01');
  const to = String(req.query.to || '2099-12-31');

  let title = '';
  let columns: string[] = [];
  let rows: Array<Record<string, unknown>> = [];

  if (req.supabase) {
    const supabase = req.supabase;
    switch (type) {
      case 'daily-sales':
      case 'weekly-sales':
      case 'monthly-sales': {
        title =
          type === 'daily-sales'
            ? 'Daily Sales Report'
            : type === 'weekly-sales'
              ? 'Weekly Sales Report'
              : 'Monthly Sales Report';
        columns = ['sale_number', 'sale_date', 'customer_name', 'payment_method', 'payment_status', 'total_amount', 'amount_paid'];
        const [salesRes, custRes] = await Promise.all([
          supabase
            .from('sales')
            .select('sale_number, sale_date, customer_id, payment_method, payment_status, total_amount, amount_paid')
            .eq('business_id', businessId)
            .gte('sale_date', from)
            .lte('sale_date', to)
            .order('sale_date', { ascending: false }),
          supabase.from('customers').select('id, name').eq('business_id', businessId),
        ]);
        const custMap = new Map((custRes.data || []).map((c) => [String(c.id), String(c.name)]));
        rows = (salesRes.data || []).map((s) => ({
          sale_number: s.sale_number,
          sale_date: s.sale_date,
          customer_name: s.customer_id ? custMap.get(String(s.customer_id)) || 'Walk-in' : 'Walk-in',
          payment_method: s.payment_method,
          payment_status: s.payment_status,
          total_amount: toNum(s.total_amount),
          amount_paid: toNum(s.amount_paid),
        }));
        break;
      }
      case 'expenses': {
        title = 'Expense Report';
        columns = ['expense_date', 'category', 'vendor', 'payment_method', 'amount', 'notes'];
        const { data } = await supabase
          .from('expenses')
          .select('expense_date, category, vendor, payment_method, amount, notes')
          .eq('business_id', businessId)
          .gte('expense_date', from)
          .lte('expense_date', to)
          .order('expense_date', { ascending: false });
        rows = (data || []).map((e) => ({ ...e, amount: toNum(e.amount) }));
        break;
      }
      case 'profit': {
        title = 'Profit Report';
        columns = ['month', 'revenue', 'recorded_cogs', 'expenses', 'net_indicator'];
        const [salesRes, itemsRes, expRes] = await Promise.all([
          supabase
            .from('sales')
            .select('id, sale_date, total_amount')
            .eq('business_id', businessId)
            .neq('status', 'returned')
            .gte('sale_date', from)
            .lte('sale_date', to),
          supabase.from('sale_items').select('sale_id, quantity, unit_cost').eq('business_id', businessId),
          supabase.from('expenses').select('expense_date, amount').eq('business_id', businessId),
        ]);
        const saleMonthMap = new Map<string, string>();
        const monthBuckets = new Map<string, { revenue: number; recorded_cogs: number; expenses: number }>();
        for (const s of salesRes.data || []) {
          const m = String(s.sale_date).slice(0, 7);
          saleMonthMap.set(String(s.id), m);
          const bucket = monthBuckets.get(m) || { revenue: 0, recorded_cogs: 0, expenses: 0 };
          bucket.revenue += toNum(s.total_amount);
          monthBuckets.set(m, bucket);
        }
        for (const item of itemsRes.data || []) {
          const m = saleMonthMap.get(String(item.sale_id));
          if (!m || item.unit_cost === null || item.unit_cost === undefined) continue;
          const bucket = monthBuckets.get(m);
          if (bucket) bucket.recorded_cogs += toNum(item.unit_cost) * toNum(item.quantity);
        }
        for (const e of expRes.data || []) {
          const m = String(e.expense_date).slice(0, 7);
          const bucket = monthBuckets.get(m);
          if (bucket) bucket.expenses += toNum(e.amount);
        }
        rows = Array.from(monthBuckets.entries())
          .sort((a, b) => b[0].localeCompare(a[0]))
          .map(([month, b]) => {
            const revenue = Number(b.revenue.toFixed(2));
            const recorded_cogs = Number(b.recorded_cogs.toFixed(2));
            const expenses = Number(b.expenses.toFixed(2));
            return {
              month,
              revenue,
              recorded_cogs,
              expenses,
              net_indicator: Number((revenue - recorded_cogs - expenses).toFixed(2)),
            };
          });
        break;
      }
      case 'customers': {
        title = 'Customer Report';
        columns = ['name', 'phone', 'email', 'region', 'total_purchases', 'outstanding_balance'];
        const [custRes, salesRes, recRes] = await Promise.all([
          supabase.from('customers').select('id, name, phone, email, region').eq('business_id', businessId),
          supabase.from('sales').select('customer_id, total_amount, status').eq('business_id', businessId),
          supabase.from('receivables').select('customer_id, original_amount, amount_paid').eq('business_id', businessId),
        ]);
        const purchMap = new Map<string, number>();
        for (const s of salesRes.data || []) {
          if (!s.customer_id || s.status === 'returned') continue;
          const cid = String(s.customer_id);
          purchMap.set(cid, Number(((purchMap.get(cid) || 0) + toNum(s.total_amount)).toFixed(2)));
        }
        const outMap = new Map<string, number>();
        for (const r of recRes.data || []) {
          if (!r.customer_id) continue;
          const rem = toNum(r.original_amount) - toNum(r.amount_paid);
          if (rem > 0.009) {
            const cid = String(r.customer_id);
            outMap.set(cid, Number(((outMap.get(cid) || 0) + rem).toFixed(2)));
          }
        }
        rows = (custRes.data || [])
          .map((c) => ({
            name: c.name,
            phone: c.phone,
            email: c.email,
            region: c.region,
            total_purchases: purchMap.get(String(c.id)) || 0,
            outstanding_balance: outMap.get(String(c.id)) || 0,
          }))
          .sort((a, b) => Number(b.total_purchases) - Number(a.total_purchases));
        break;
      }
      case 'outstanding': {
        title = 'Outstanding Payments Report';
        columns = ['customer_name', 'phone', 'original_amount', 'amount_paid', 'remaining_balance', 'due_date'];
        const [recRes, custRes] = await Promise.all([
          supabase
            .from('receivables')
            .select('customer_id, original_amount, amount_paid, due_date')
            .eq('business_id', businessId)
            .order('due_date', { ascending: true }),
          supabase.from('customers').select('id, name, phone').eq('business_id', businessId),
        ]);
        const custMap = new Map((custRes.data || []).map((c) => [String(c.id), c]));
        rows = (recRes.data || [])
          .map((r) => {
            const orig = toNum(r.original_amount);
            const paid = toNum(r.amount_paid);
            const rem = Number((orig - paid).toFixed(2));
            const cust = custMap.get(String(r.customer_id));
            return {
              customer_name: cust?.name || '',
              phone: cust?.phone || '',
              original_amount: orig,
              amount_paid: paid,
              remaining_balance: rem,
              due_date: r.due_date,
            };
          })
          .filter((r) => r.remaining_balance > 0.009 && r.customer_name);
        break;
      }
      case 'inventory': {
        title = 'Inventory Report';
        columns = ['sku', 'name', 'category', 'current_stock', 'min_stock_level', 'purchase_cost', 'selling_price'];
        const { data } = await supabase
          .from('products')
          .select('sku, name, category, current_stock, min_stock_level, purchase_cost, selling_price')
          .eq('business_id', businessId)
          .order('name', { ascending: true });
        rows = (data || []).map((p) => ({
          ...p,
          current_stock: toNum(p.current_stock),
          min_stock_level: toNum(p.min_stock_level),
          purchase_cost: p.purchase_cost === null || p.purchase_cost === undefined ? null : toNum(p.purchase_cost),
          selling_price: toNum(p.selling_price),
        }));
        break;
      }
      case 'stock-movements': {
        title = 'Stock Movement Report';
        columns = ['created_at', 'sku', 'product_name', 'movement_type', 'quantity_delta', 'balance_after', 'reason'];
        const [movRes, prodRes] = await Promise.all([
          supabase
            .from('stock_movements')
            .select('created_at, product_id, movement_type, quantity_delta, balance_after, reason')
            .eq('business_id', businessId)
            .order('created_at', { ascending: false }),
          supabase.from('products').select('id, sku, name').eq('business_id', businessId),
        ]);
        const prodMap = new Map((prodRes.data || []).map((p) => [String(p.id), p]));
        rows = (movRes.data || [])
          .filter((m) => {
            const dt = String(m.created_at).slice(0, 10);
            return dt >= from && dt <= to && prodMap.has(String(m.product_id));
          })
          .map((m) => {
            const prod = prodMap.get(String(m.product_id))!;
            return {
              created_at: String(m.created_at).slice(0, 10),
              sku: prod.sku,
              product_name: prod.name,
              movement_type: m.movement_type,
              quantity_delta: toNum(m.quantity_delta),
              balance_after: toNum(m.balance_after),
              reason: m.reason,
            };
          });
        break;
      }
      case 'invoices': {
        title = 'Invoice Report';
        columns = ['invoice_number', 'invoice_date', 'due_date', 'customer_name', 'total_amount', 'amount_paid', 'payment_status'];
        const [invRes, custRes] = await Promise.all([
          supabase
            .from('invoices')
            .select('invoice_number, invoice_date, due_date, customer_id, total_amount, amount_paid, payment_status')
            .eq('business_id', businessId)
            .gte('invoice_date', from)
            .lte('invoice_date', to)
            .order('invoice_date', { ascending: false }),
          supabase.from('customers').select('id, name').eq('business_id', businessId),
        ]);
        const custMap = new Map((custRes.data || []).map((c) => [String(c.id), String(c.name)]));
        rows = (invRes.data || []).map((i) => ({
          invoice_number: i.invoice_number,
          invoice_date: i.invoice_date,
          due_date: i.due_date,
          customer_name: i.customer_id ? custMap.get(String(i.customer_id)) || 'Direct' : 'Direct',
          total_amount: toNum(i.total_amount),
          amount_paid: toNum(i.amount_paid),
          payment_status: i.payment_status,
        }));
        break;
      }
      default:
        res.status(400).json({ error: 'Unknown report type.' });
        return;
    }

    const safeRows = rows.map((row) => {
      const out: Record<string, unknown> = {};
      for (const col of columns) {
        const val = row[col];
        out[col] = typeof val === 'string' ? sanitizeSpreadsheetValue(val) : val;
      }
      return out;
    });

    res.json({ type, title, from, to, columns, rows: safeRows, generatedAt: new Date().toISOString() });
    return;
  }

  switch (type) {
    case 'daily-sales':
    case 'weekly-sales':
    case 'monthly-sales': {
      title =
        type === 'daily-sales'
          ? 'Daily Sales Report'
          : type === 'weekly-sales'
            ? 'Weekly Sales Report'
            : 'Monthly Sales Report';
      columns = ['sale_number', 'sale_date', 'customer_name', 'payment_method', 'payment_status', 'total_amount', 'amount_paid'];
      rows = db
        .prepare(
          `SELECT s.sale_number, s.sale_date, COALESCE(c.name, 'Walk-in') AS customer_name,
                  s.payment_method, s.payment_status, s.total_amount, s.amount_paid
           FROM sales s
           LEFT JOIN customers c ON c.id = s.customer_id
           WHERE s.business_id = ? AND s.sale_date >= ? AND s.sale_date <= ?
           ORDER BY s.sale_date DESC`
        )
        .all(businessId, from, to) as Array<Record<string, unknown>>;
      break;
    }
    case 'expenses': {
      title = 'Expense Report';
      columns = ['expense_date', 'category', 'vendor', 'payment_method', 'amount', 'notes'];
      rows = db
        .prepare(
          `SELECT expense_date, category, vendor, payment_method, amount, notes
           FROM expenses
           WHERE business_id = ? AND expense_date >= ? AND expense_date <= ?
           ORDER BY expense_date DESC`
        )
        .all(businessId, from, to) as Array<Record<string, unknown>>;
      break;
    }
    case 'profit': {
      title = 'Profit Report';
      columns = ['month', 'revenue', 'recorded_cogs', 'expenses', 'net_indicator'];
      rows = db
        .prepare(
          `SELECT substr(s.sale_date, 1, 7) AS month,
                  ROUND(SUM(s.total_amount), 2) AS revenue,
                  ROUND(COALESCE((
                    SELECT SUM(si.unit_cost * si.quantity)
                    FROM sale_items si INNER JOIN sales s2 ON s2.id = si.sale_id
                    WHERE s2.business_id = s.business_id AND substr(s2.sale_date,1,7) = substr(s.sale_date,1,7)
                      AND s2.status != 'returned' AND si.unit_cost IS NOT NULL
                  ), 0), 2) AS recorded_cogs,
                  ROUND(COALESCE((
                    SELECT SUM(e.amount) FROM expenses e
                    WHERE e.business_id = s.business_id AND substr(e.expense_date,1,7) = substr(s.sale_date,1,7)
                  ), 0), 2) AS expenses
           FROM sales s
           WHERE s.business_id = ? AND s.status != 'returned' AND s.sale_date >= ? AND s.sale_date <= ?
           GROUP BY substr(s.sale_date, 1, 7)
           ORDER BY month DESC`
        )
        .all(businessId, from, to)
        .map((r: Record<string, unknown>) => ({
          ...r,
          net_indicator: Number((Number(r.revenue) - Number(r.recorded_cogs) - Number(r.expenses)).toFixed(2)),
        }));
      break;
    }
    case 'customers': {
      title = 'Customer Report';
      columns = ['name', 'phone', 'email', 'region', 'total_purchases', 'outstanding_balance'];
      rows = db
        .prepare(
          `SELECT c.name, c.phone, c.email, c.region,
                  COALESCE((SELECT SUM(s.total_amount) FROM sales s WHERE s.customer_id = c.id AND s.status != 'returned'), 0) AS total_purchases,
                  COALESCE((SELECT SUM(r.original_amount - r.amount_paid) FROM receivables r WHERE r.customer_id = c.id AND (r.original_amount - r.amount_paid) > 0.009), 0) AS outstanding_balance
           FROM customers c
           WHERE c.business_id = ?
           ORDER BY total_purchases DESC`
        )
        .all(businessId) as Array<Record<string, unknown>>;
      break;
    }
    case 'outstanding': {
      title = 'Outstanding Payments Report';
      columns = ['customer_name', 'phone', 'original_amount', 'amount_paid', 'remaining_balance', 'due_date'];
      rows = db
        .prepare(
          `SELECT c.name AS customer_name, c.phone, r.original_amount, r.amount_paid,
                  ROUND(r.original_amount - r.amount_paid, 2) AS remaining_balance, r.due_date
           FROM receivables r
           INNER JOIN customers c ON c.id = r.customer_id
           WHERE r.business_id = ? AND (r.original_amount - r.amount_paid) > 0.009
           ORDER BY r.due_date ASC`
        )
        .all(businessId) as Array<Record<string, unknown>>;
      break;
    }
    case 'inventory': {
      title = 'Inventory Report';
      columns = ['sku', 'name', 'category', 'current_stock', 'min_stock_level', 'purchase_cost', 'selling_price'];
      rows = db
        .prepare(
          `SELECT sku, name, category, current_stock, min_stock_level, purchase_cost, selling_price
           FROM products WHERE business_id = ? ORDER BY name ASC`
        )
        .all(businessId) as Array<Record<string, unknown>>;
      break;
    }
    case 'stock-movements': {
      title = 'Stock Movement Report';
      columns = ['created_at', 'sku', 'product_name', 'movement_type', 'quantity_delta', 'balance_after', 'reason'];
      rows = db
        .prepare(
          `SELECT substr(sm.created_at, 1, 10) AS created_at, p.sku, p.name AS product_name,
                  sm.movement_type, sm.quantity_delta, sm.balance_after, sm.reason
           FROM stock_movements sm
           INNER JOIN products p ON p.id = sm.product_id
           WHERE sm.business_id = ? AND substr(sm.created_at, 1, 10) >= ? AND substr(sm.created_at, 1, 10) <= ?
           ORDER BY sm.created_at DESC`
        )
        .all(businessId, from, to) as Array<Record<string, unknown>>;
      break;
    }
    case 'invoices': {
      title = 'Invoice Report';
      columns = ['invoice_number', 'invoice_date', 'due_date', 'customer_name', 'total_amount', 'amount_paid', 'payment_status'];
      rows = db
        .prepare(
          `SELECT i.invoice_number, i.invoice_date, i.due_date, COALESCE(c.name, 'Direct') AS customer_name,
                  i.total_amount, i.amount_paid, i.payment_status
           FROM invoices i
           LEFT JOIN customers c ON c.id = i.customer_id
           WHERE i.business_id = ? AND i.invoice_date >= ? AND i.invoice_date <= ?
           ORDER BY i.invoice_date DESC`
        )
        .all(businessId, from, to) as Array<Record<string, unknown>>;
      break;
    }
    default:
      res.status(400).json({ error: 'Unknown report type.' });
      return;
  }

  const safeRows = rows.map((row) => {
    const out: Record<string, unknown> = {};
    for (const col of columns) {
      const val = row[col];
      out[col] = typeof val === 'string' ? sanitizeSpreadsheetValue(val) : val;
    }
    return out;
  });

  res.json({ type, title, from, to, columns, rows: safeRows, generatedAt: new Date().toISOString() });
});

// ====================================
// NOTIFICATIONS CENTER (Department 09)
// ====================================

router.get('/notifications', async (req: AuthedRequest, res) => {
  const { businessId, userId } = req.auth!;

  if (req.supabase) {
    const supabase = req.supabase;
    await evaluateBusinessAlertsPg(supabase, businessId, userId);

    const [notifsRes, prefsRes, smsRes, custRes] = await Promise.all([
      supabase
        .from('notifications')
        .select('*')
        .eq('business_id', businessId)
        .order('created_at', { ascending: false })
        .limit(100),
      supabase
        .from('notification_preferences')
        .select('*')
        .eq('business_id', businessId)
        .eq('user_id', userId)
        .maybeSingle(),
      supabase
        .from('sms_logs')
        .select('*')
        .eq('business_id', businessId)
        .order('created_at', { ascending: false })
        .limit(50),
      supabase.from('customers').select('id, name').eq('business_id', businessId),
    ]);

    const custMap = new Map((custRes.data || []).map((c) => [String(c.id), String(c.name)]));
    const notifications = (notifsRes.data || []).map((n) =>
      normalizeNotificationRow(n as Record<string, unknown>)
    );
    const preferences = prefsRes.data
      ? normalizeNotificationPrefsRow(prefsRes.data as Record<string, unknown>)
      : null;
    const smsLogs = (smsRes.data || []).map((sl) => ({
      ...sl,
      customer_name: sl.customer_id ? custMap.get(String(sl.customer_id)) || null : null,
    }));

    res.json({
      notifications,
      preferences,
      smsLogs,
      smsGateway: getSmsGatewayStatus(),
    });
    return;
  }

  evaluateBusinessAlerts(businessId, userId);

  const notifications = db
    .prepare('SELECT * FROM notifications WHERE business_id = ? ORDER BY created_at DESC LIMIT 100')
    .all(businessId);
  const preferences = db
    .prepare('SELECT * FROM notification_preferences WHERE business_id = ? AND user_id = ?')
    .get(businessId, userId);
  const smsLogs = db
    .prepare(
      `SELECT sl.*, c.name AS customer_name
       FROM sms_logs sl
       LEFT JOIN customers c ON c.id = sl.customer_id
       WHERE sl.business_id = ?
       ORDER BY sl.created_at DESC LIMIT 50`
    )
    .all(businessId);

  res.json({
    notifications,
    preferences,
    smsLogs,
    smsGateway: getSmsGatewayStatus(),
  });
});

router.patch('/notifications/:id/read', async (req: AuthedRequest, res) => {
  const { businessId } = req.auth!;
  if (req.supabase) {
    await req.supabase
      .from('notifications')
      .update({ is_read: true })
      .eq('id', req.params.id)
      .eq('business_id', businessId);
    res.json({ success: true });
    return;
  }
  db.prepare('UPDATE notifications SET is_read = 1 WHERE id = ? AND business_id = ?').run(
    req.params.id,
    businessId
  );
  res.json({ success: true });
});

router.post('/notifications/mark-all-read', async (req: AuthedRequest, res) => {
  const { businessId } = req.auth!;
  if (req.supabase) {
    await req.supabase
      .from('notifications')
      .update({ is_read: true })
      .eq('business_id', businessId);
    res.json({ success: true });
    return;
  }
  db.prepare('UPDATE notifications SET is_read = 1 WHERE business_id = ?').run(businessId);
  res.json({ success: true });
});

router.put('/notifications/preferences', async (req: AuthedRequest, res) => {
  const schema = z.object({
    overdueAlerts: z.boolean(),
    lowStockAlerts: z.boolean(),
    salesAlerts: z.boolean(),
    unusualExpenseAlerts: z.boolean(),
    paymentReminders: z.boolean(),
    smsEnabled: z.boolean(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid notification preferences.' });
    return;
  }

  const { businessId, userId } = req.auth!;
  const d = parsed.data;

  if (req.supabase) {
    const { error } = await req.supabase.from('notification_preferences').upsert(
      {
        business_id: businessId,
        user_id: userId,
        overdue_alerts: d.overdueAlerts,
        low_stock_alerts: d.lowStockAlerts,
        sales_alerts: d.salesAlerts,
        unusual_expense_alerts: d.unusualExpenseAlerts,
        payment_reminders: d.paymentReminders,
        sms_enabled: d.smsEnabled,
      },
      { onConflict: 'business_id,user_id' }
    );
    if (error) {
      res.status(500).json({ error: error.message });
      return;
    }
    res.json({ success: true });
    return;
  }

  db.prepare(
    `INSERT INTO notification_preferences
      (business_id, user_id, overdue_alerts, low_stock_alerts, sales_alerts, unusual_expense_alerts, payment_reminders, sms_enabled)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(business_id, user_id) DO UPDATE SET
       overdue_alerts = excluded.overdue_alerts,
       low_stock_alerts = excluded.low_stock_alerts,
       sales_alerts = excluded.sales_alerts,
       unusual_expense_alerts = excluded.unusual_expense_alerts,
       payment_reminders = excluded.payment_reminders,
       sms_enabled = excluded.sms_enabled`
  ).run(
    businessId,
    userId,
    d.overdueAlerts ? 1 : 0,
    d.lowStockAlerts ? 1 : 0,
    d.salesAlerts ? 1 : 0,
    d.unusualExpenseAlerts ? 1 : 0,
    d.paymentReminders ? 1 : 0,
    d.smsEnabled ? 1 : 0
  );

  res.json({ success: true });
});

router.post('/notifications/send-reminder', requirePermission('manage_notifications'), async (req: AuthedRequest, res) => {
  const schema = z.object({
    customerId: z.string().nullable().optional(),
    phone: z.string().trim().min(7),
    message: z.string().trim().min(5).max(500),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Provide a valid recipient phone number and reminder message.' });
    return;
  }

  const { businessId, userId } = req.auth!;
  if (req.supabase) {
    const result = await dispatchSmsReminderPg(req.supabase, {
      businessId,
      customerId: parsed.data.customerId || null,
      phone: parsed.data.phone,
      message: parsed.data.message,
    });

    recordAuditLog({
      businessId,
      userId,
      action: 'notifications.sms_reminder_attempted',
      entityType: 'sms_log',
      entityId: result.id,
      details: { status: result.status },
      ipAddress: getClientIp(req),
      supabase: req.supabase,
    });

    res.json(result);
    return;
  }

  const result = dispatchSmsReminder({
    businessId,
    customerId: parsed.data.customerId || null,
    phone: parsed.data.phone,
    message: parsed.data.message,
  });

  recordAuditLog({
    businessId,
    userId,
    action: 'notifications.sms_reminder_attempted',
    entityType: 'sms_log',
    entityId: result.id,
    details: { status: result.status },
    ipAddress: getClientIp(req),
  });

  res.json(result);
});

// ====================================
// SECURITY & SETTINGS (Department 10)
// ====================================

router.put('/settings/business', requirePermission('manage_settings'), async (req: AuthedRequest, res) => {
  const schema = z.object({
    name: z.string().trim().min(2).max(160),
    businessType: z.string().trim().min(2).max(80),
    businessMode: z.enum(['mobile_shop', 'retail', 'wholesale', 'service', 'general']).optional(),
    gstin: z.string().trim().max(32).optional().default(''),
    country: z.string().trim().min(2).max(80),
    currency: z.string().trim().min(3).max(8),
    timezone: z.string().trim().min(2).max(60),
    dateFormat: z.string().trim().min(4).max(20),
    address: z.string().trim().max(300).optional().default(''),
    phone: z.string().trim().max(40).optional().default(''),
    email: z.string().trim().max(160).optional().default(''),
    taxLabel: z.string().trim().max(40).optional().default('Tax'),
    taxRatePercent: z.number().min(0).max(100).default(0),
    invoicePrefix: z.string().trim().min(1).max(12).default('INV'),
    invoiceFooter: z.string().trim().max(500).optional().default(''),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid business profile.' });
    return;
  }
  const { businessId, userId } = req.auth!;
  const d = parsed.data;
  const resolvedMode = inferBusinessMode(d.businessType, d.businessMode);
  const now = new Date().toISOString();

  if (req.supabase) {
    const { error } = await req.supabase
      .from('businesses')
      .update({
        name: d.name,
        business_type: d.businessType,
        business_mode: resolvedMode,
        gstin: (d.gstin || '').toUpperCase(),
        country: d.country,
        currency: d.currency.toUpperCase(),
        timezone: d.timezone,
        date_format: d.dateFormat,
        address: d.address,
        phone: d.phone,
        email: d.email,
        tax_label: d.taxLabel,
        tax_rate_percent: d.taxRatePercent,
        invoice_prefix: d.invoicePrefix.toUpperCase(),
        invoice_footer: d.invoiceFooter,
        updated_at: now,
      })
      .eq('id', businessId);

    if (error) {
      res.status(500).json({ error: error.message });
      return;
    }

    recordAuditLog({
      businessId,
      userId,
      action: 'settings.business_updated',
      entityType: 'business',
      entityId: businessId,
      details: { name: d.name, businessMode: resolvedMode, currency: d.currency.toUpperCase() },
      ipAddress: getClientIp(req),
      supabase: req.supabase,
    });

    res.json({ success: true });
    return;
  }

  db.prepare(
    `UPDATE businesses
     SET name = ?, business_type = ?, business_mode = ?, gstin = ?, country = ?, currency = ?, timezone = ?, date_format = ?,
         address = ?, phone = ?, email = ?, tax_label = ?, tax_rate_percent = ?, invoice_prefix = ?, invoice_footer = ?, updated_at = ?
     WHERE id = ?`
  ).run(
    d.name,
    d.businessType,
    resolvedMode,
    (d.gstin || '').toUpperCase(),
    d.country,
    d.currency.toUpperCase(),
    d.timezone,
    d.dateFormat,
    d.address,
    d.phone,
    d.email,
    d.taxLabel,
    d.taxRatePercent,
    d.invoicePrefix.toUpperCase(),
    d.invoiceFooter,
    now,
    businessId
  );

  recordAuditLog({
    businessId,
    userId,
    action: 'settings.business_updated',
    entityType: 'business',
    entityId: businessId,
    details: { name: d.name, businessMode: resolvedMode, currency: d.currency.toUpperCase() },
    ipAddress: getClientIp(req),
  });

  res.json({ success: true });
});

router.put('/settings/account', async (req: AuthedRequest, res) => {
  const parsed = z.object({ fullName: z.string().trim().min(2).max(120) }).safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Full name must be at least 2 characters.' });
    return;
  }
  const { userId, businessId } = req.auth!;
  const now = new Date().toISOString();

  if (req.supabase) {
    const { error } = await req.supabase
      .from('profiles')
      .update({ full_name: parsed.data.fullName, updated_at: now })
      .eq('user_id', userId);

    if (error) {
      res.status(500).json({ error: error.message });
      return;
    }

    const admin = getSupabaseAdminClient();
    if (admin) {
      await admin.auth.admin.updateUserById(userId, {
        user_metadata: { full_name: parsed.data.fullName },
      });
    }

    recordAuditLog({
      businessId,
      userId,
      action: 'settings.account_updated',
      entityType: 'user',
      entityId: userId,
      ipAddress: getClientIp(req),
      supabase: req.supabase,
    });

    res.json({ success: true });
    return;
  }

  db.prepare('UPDATE users SET full_name = ?, updated_at = ? WHERE id = ?').run(
    parsed.data.fullName,
    now,
    userId
  );
  recordAuditLog({
    businessId,
    userId,
    action: 'settings.account_updated',
    entityType: 'user',
    entityId: userId,
    ipAddress: getClientIp(req),
  });
  res.json({ success: true });
});

router.get('/settings/team', async (req: AuthedRequest, res) => {
  const { businessId, userId, fullName, email } = req.auth!;

  if (req.supabase) {
    const supabase = req.supabase;
    // Query strictly through user-scoped RLS client first
    const { data: rows, error } = await supabase
      .from('business_members')
      .select('id, user_id, role, custom_permissions, status, created_at')
      .eq('business_id', businessId)
      .order('created_at', { ascending: true });

    if (error) {
      res.status(500).json({ error: error.message });
      return;
    }

    const memberRows = rows || [];
    const nameMap = await loadProfileNameMap(
      supabase,
      memberRows.map((m) => String(m.user_id)),
      { userId, fullName }
    );

    const admin = getSupabaseAdminClient();
    const authLookup = new Map<string, { email: string; email_verified: number; mfa_enabled: number }>();
    authLookup.set(userId, {
      email,
      email_verified: 1,
      mfa_enabled: req.auth!.mfaEnabled ? 1 : 0,
    });

    if (admin) {
      await Promise.all(
        memberRows.map(async (m) => {
          const uid = String(m.user_id);
          try {
            const { data: uRes } = await admin.auth.admin.getUserById(uid);
            const u = uRes?.user;
            if (u) {
              const meta = (u.user_metadata || {}) as Record<string, unknown>;
              authLookup.set(uid, {
                email: u.email || '',
                email_verified: u.email_confirmed_at ? 1 : 0,
                mfa_enabled: meta.mfa_enabled === true ? 1 : 0,
              });
              if (!nameMap.has(uid) && typeof meta.full_name === 'string' && meta.full_name) {
                nameMap.set(uid, meta.full_name);
              }
            }
          } catch {
            // Keep graceful fallback
          }
        })
      );
    }

    const members = memberRows.map((m) => {
      const uid = String(m.user_id);
      const authInfo = authLookup.get(uid) || { email: '', email_verified: 0, mfa_enabled: 0 };
      const customPerms = m.custom_permissions as string[] | string | null;
      return {
        id: m.id,
        user_id: uid,
        role: m.role as UserRole,
        custom_permissions: customPerms ? JSON.stringify(customPerms) : null,
        status: m.status,
        created_at: m.created_at,
        full_name: nameMap.get(uid) || authInfo.email || 'Team Member',
        email: authInfo.email,
        email_verified: authInfo.email_verified,
        mfa_enabled: authInfo.mfa_enabled,
        effective_permissions: resolveEffectivePermissions(m.role as UserRole, customPerms),
        has_custom_permissions: Boolean(customPerms),
      };
    });

    res.json({ members, availablePermissions: ALL_PERMISSIONS });
    return;
  }

  const rows = db
    .prepare(
      `SELECT bm.id, bm.user_id, bm.role, bm.custom_permissions, bm.status, bm.created_at,
              u.full_name, u.email, u.email_verified, u.mfa_enabled
       FROM business_members bm
       INNER JOIN users u ON u.id = bm.user_id
       WHERE bm.business_id = ?
       ORDER BY bm.created_at ASC`
    )
    .all(businessId) as Array<{
    id: string;
    user_id: string;
    role: UserRole;
    custom_permissions: string | null;
    status: string;
    created_at: string;
    full_name: string;
    email: string;
    email_verified: number;
    mfa_enabled: number;
  }>;

  const members = rows.map((m) => ({
    ...m,
    effective_permissions: resolveEffectivePermissions(m.role, m.custom_permissions),
    has_custom_permissions: Boolean(m.custom_permissions),
  }));

  res.json({ members, availablePermissions: ALL_PERMISSIONS });
});

router.post('/settings/team', requirePermission('manage_team'), async (req: AuthedRequest, res) => {
  const schema = z.object({
    fullName: z.string().trim().min(2).max(120),
    email: z.string().trim().email(),
    temporaryPassword: z
      .string()
      .min(8)
      .regex(/[A-Z]/, 'Must include uppercase letter.')
      .regex(/[a-z]/, 'Must include lowercase letter.')
      .regex(/[0-9]/, 'Must include a number.'),
    role: z.enum(['manager', 'sales_staff', 'technician', 'employee', 'accountant', 'staff']),
    customPermissions: z.array(z.string()).nullable().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid team member details.' });
    return;
  }

  const { businessId, userId } = req.auth!;
  const d = parsed.data;
  const email = d.email.toLowerCase();
  const now = new Date().toISOString();

  const filteredCustomPerms =
    d.customPermissions && d.customPermissions.length > 0
      ? d.customPermissions.filter((p): p is Permission => ALL_PERMISSIONS.includes(p as Permission))
      : null;

  if (req.supabase) {
    const admin = getSupabaseAdminClient();
    if (!admin) {
      res.status(503).json({ error: 'Authentication service is unavailable.' });
      return;
    }

    const { data: createdAuth, error: authErr } = await admin.auth.admin.createUser({
      email,
      password: d.temporaryPassword,
      email_confirm: true,
      user_metadata: {
        full_name: d.fullName,
        terms_accepted_at: now,
      },
    });

    if (authErr || !createdAuth?.user) {
      const msg = authErr?.message || 'Unable to create team member account.';
      if (/already|registered|exists/i.test(msg)) {
        res.status(409).json({ error: 'An account with this email address already exists.' });
        return;
      }
      res.status(400).json({ error: msg });
      return;
    }

    const newUserId = createdAuth.user.id;
    const memberId = generateId();

    // Bootstrap profile & membership for the newly provisioned user (cannot insert another user's profile via caller JWT)
    await admin.from('profiles').upsert(
      {
        user_id: newUserId,
        full_name: d.fullName,
        created_at: now,
        updated_at: now,
      },
      { onConflict: 'user_id' }
    );

    const { error: memErr } = await admin.from('business_members').insert({
      id: memberId,
      business_id: businessId,
      user_id: newUserId,
      role: d.role,
      custom_permissions: filteredCustomPerms,
      status: 'active',
      created_at: now,
    });

    if (memErr) {
      await admin.auth.admin.deleteUser(newUserId);
      res.status(500).json({ error: memErr.message });
      return;
    }

    await admin.from('notification_preferences').upsert(
      {
        business_id: businessId,
        user_id: newUserId,
        overdue_alerts: true,
        low_stock_alerts: true,
        sales_alerts: true,
        unusual_expense_alerts: true,
        payment_reminders: true,
        sms_enabled: false,
      },
      { onConflict: 'business_id,user_id' }
    );

    recordAuditLog({
      businessId,
      userId,
      action: 'team.member_added',
      entityType: 'user',
      entityId: newUserId,
      details: { email, role: d.role, customPermissions: Boolean(filteredCustomPerms) },
      ipAddress: getClientIp(req),
      supabase: req.supabase,
    });

    res.status(201).json({ success: true, memberId, userId: newUserId });
    return;
  }

  const existing = db.prepare('SELECT id FROM users WHERE LOWER(email) = ?').get(email);
  if (existing) {
    res.status(409).json({ error: 'An account with this email address already exists.' });
    return;
  }

  const cleanCustomPerms = filteredCustomPerms ? JSON.stringify(filteredCustomPerms) : null;
  const newUserId = generateId();
  const memberId = generateId();
  const { hash, salt } = hashPassword(d.temporaryPassword);

  runTransaction(() => {
    db.prepare(
      `INSERT INTO users (id, email, password_hash, password_salt, full_name, email_verified, mfa_enabled, terms_accepted_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, 0, ?, ?, ?)`
    ).run(newUserId, email, hash, salt, d.fullName, now, now, now);

    db.prepare(
      `INSERT INTO business_members (id, business_id, user_id, role, custom_permissions, status, created_at)
       VALUES (?, ?, ?, ?, ?, 'active', ?)`
    ).run(memberId, businessId, newUserId, d.role, cleanCustomPerms, now);

    recordAuditLog({
      businessId,
      userId,
      action: 'team.member_added',
      entityType: 'user',
      entityId: newUserId,
      details: { email, role: d.role, customPermissions: Boolean(cleanCustomPerms) },
      ipAddress: getClientIp(req),
    });
  });

  res.status(201).json({ success: true, memberId, userId: newUserId });
});

router.put('/settings/team/:memberId', requirePermission('manage_team'), async (req: AuthedRequest, res) => {
  const parsed = z
    .object({
      role: z.enum(['manager', 'sales_staff', 'technician', 'employee', 'accountant', 'staff']),
      status: z.enum(['active', 'disabled']),
      customPermissions: z.array(z.string()).nullable().optional(),
    })
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid role or status.' });
    return;
  }

  const { businessId, userId } = req.auth!;

  if (req.supabase) {
    const supabase = req.supabase;
    const { data: target } = await supabase
      .from('business_members')
      .select('id, role, user_id')
      .eq('id', req.params.memberId)
      .eq('business_id', businessId)
      .maybeSingle();

    if (!target) {
      res.status(404).json({ error: 'Team member not found.' });
      return;
    }
    if (target.role === 'owner') {
      res.status(400).json({ error: 'Workspace owner role cannot be modified.' });
      return;
    }

    const updatePayload: Record<string, unknown> = {
      role: parsed.data.role,
      status: parsed.data.status,
    };
    if (parsed.data.customPermissions !== undefined) {
      updatePayload.custom_permissions =
        parsed.data.customPermissions === null
          ? null
          : parsed.data.customPermissions.filter((p): p is Permission =>
              ALL_PERMISSIONS.includes(p as Permission)
            );
    }

    const { error } = await supabase
      .from('business_members')
      .update(updatePayload)
      .eq('id', target.id)
      .eq('business_id', businessId);

    if (error) {
      res.status(500).json({ error: error.message });
      return;
    }

    recordAuditLog({
      businessId,
      userId,
      action: 'team.member_updated',
      entityType: 'business_member',
      entityId: String(target.id),
      details: { role: parsed.data.role, status: parsed.data.status },
      ipAddress: getClientIp(req),
      supabase,
    });
    res.json({ success: true });
    return;
  }

  const target = db
    .prepare('SELECT id, role, user_id FROM business_members WHERE id = ? AND business_id = ?')
    .get(req.params.memberId, businessId) as { id: string; role: UserRole; user_id: string } | undefined;

  if (!target) {
    res.status(404).json({ error: 'Team member not found.' });
    return;
  }
  if (target.role === 'owner') {
    res.status(400).json({ error: 'Workspace owner role cannot be modified.' });
    return;
  }

  const customPermValue =
    parsed.data.customPermissions === undefined
      ? undefined
      : parsed.data.customPermissions === null
        ? null
        : JSON.stringify(
            parsed.data.customPermissions.filter((p): p is Permission =>
              ALL_PERMISSIONS.includes(p as Permission)
            )
          );

  if (customPermValue === undefined) {
    db.prepare('UPDATE business_members SET role = ?, status = ? WHERE id = ?').run(
      parsed.data.role,
      parsed.data.status,
      target.id
    );
  } else {
    db.prepare('UPDATE business_members SET role = ?, status = ?, custom_permissions = ? WHERE id = ?').run(
      parsed.data.role,
      parsed.data.status,
      customPermValue,
      target.id
    );
  }

  recordAuditLog({
    businessId,
    userId,
    action: 'team.member_updated',
    entityType: 'business_member',
    entityId: target.id,
    details: { role: parsed.data.role, status: parsed.data.status },
    ipAddress: getClientIp(req),
  });
  res.json({ success: true });
});

router.get('/settings/audit', async (req: AuthedRequest, res) => {
  const { businessId, userId, fullName, email } = req.auth!;

  if (req.supabase) {
    const supabase = req.supabase;
    const { data, error } = await supabase
      .from('audit_logs')
      .select('*')
      .eq('business_id', businessId)
      .order('created_at', { ascending: false })
      .limit(150);

    if (error) {
      res.status(500).json({ error: error.message });
      return;
    }

    const rows = data || [];
    const nameMap = await loadProfileNameMap(
      supabase,
      rows.map((l) => l.user_id as string | null),
      { userId, fullName }
    );

    const logs = rows.map((l) => ({
      ...l,
      actor_name: l.user_id ? nameMap.get(String(l.user_id)) || null : null,
      actor_email: String(l.user_id || '') === userId ? email : null,
    }));

    res.json({ logs });
    return;
  }

  const logs = db
    .prepare(
      `SELECT al.*, u.full_name AS actor_name, u.email AS actor_email
       FROM audit_logs al
       LEFT JOIN users u ON u.id = al.user_id
       WHERE al.business_id = ?
       ORDER BY al.created_at DESC
       LIMIT 150`
    )
    .all(businessId);
  res.json({ logs });
});

router.get('/settings/export', requirePermission('export_reports'), async (req: AuthedRequest, res) => {
  const { businessId, userId } = req.auth!;

  if (req.supabase) {
    const supabase = req.supabase;
    const [biz, cust, prod, sales, items, rec, pay, exp, inv, mov] = await Promise.all([
      supabase.from('businesses').select('*').eq('id', businessId).maybeSingle(),
      supabase.from('customers').select('*').eq('business_id', businessId),
      supabase.from('products').select('*').eq('business_id', businessId),
      supabase.from('sales').select('*').eq('business_id', businessId),
      supabase.from('sale_items').select('*').eq('business_id', businessId),
      supabase.from('receivables').select('*').eq('business_id', businessId),
      supabase.from('payments').select('*').eq('business_id', businessId),
      supabase.from('expenses').select('*').eq('business_id', businessId),
      supabase.from('invoices').select('*').eq('business_id', businessId),
      supabase.from('stock_movements').select('*').eq('business_id', businessId),
    ]);

    const payload = {
      exportedAt: new Date().toISOString(),
      business: biz.data || null,
      customers: cust.data || [],
      products: prod.data || [],
      sales: sales.data || [],
      saleItems: items.data || [],
      receivables: rec.data || [],
      payments: pay.data || [],
      expenses: exp.data || [],
      invoices: inv.data || [],
      stockMovements: mov.data || [],
    };

    recordAuditLog({
      businessId,
      userId,
      action: 'settings.data_exported',
      entityType: 'business',
      entityId: businessId,
      ipAddress: getClientIp(req),
      supabase,
    });

    res.json(payload);
    return;
  }

  const payload = {
    exportedAt: new Date().toISOString(),
    business: db.prepare('SELECT * FROM businesses WHERE id = ?').get(businessId),
    customers: db.prepare('SELECT * FROM customers WHERE business_id = ?').all(businessId),
    products: db.prepare('SELECT * FROM products WHERE business_id = ?').all(businessId),
    sales: db.prepare('SELECT * FROM sales WHERE business_id = ?').all(businessId),
    saleItems: db.prepare('SELECT * FROM sale_items WHERE business_id = ?').all(businessId),
    receivables: db.prepare('SELECT * FROM receivables WHERE business_id = ?').all(businessId),
    payments: db.prepare('SELECT * FROM payments WHERE business_id = ?').all(businessId),
    expenses: db.prepare('SELECT * FROM expenses WHERE business_id = ?').all(businessId),
    invoices: db.prepare('SELECT * FROM invoices WHERE business_id = ?').all(businessId),
    stockMovements: db.prepare('SELECT * FROM stock_movements WHERE business_id = ?').all(businessId),
  };

  recordAuditLog({
    businessId,
    userId,
    action: 'settings.data_exported',
    entityType: 'business',
    entityId: businessId,
    ipAddress: getClientIp(req),
  });

  res.json(payload);
});

router.delete('/settings/account', async (req: AuthedRequest, res) => {
  const parsed = z.object({ password: z.string().min(1) }).safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Confirm your password to delete your account.' });
    return;
  }

  const { userId, businessId, role, email } = req.auth!;

  if (req.supabase) {
    const anon = createAnonSupabaseClient();
    const { error: pwErr } = await anon.auth.signInWithPassword({
      email,
      password: parsed.data.password,
    });
    if (pwErr) {
      res.status(400).json({ error: 'Incorrect password.' });
      return;
    }

    const admin = getSupabaseAdminClient();
    if (!admin) {
      res.status(503).json({ error: 'Authentication service is unavailable.' });
      return;
    }

    if (role === 'owner') {
      // Delete any child demo workspace and owned businesses (ON DELETE CASCADE cleans tenant data)
      const { data: ownedMemberships } = await admin
        .from('business_members')
        .select('business_id')
        .eq('user_id', userId)
        .eq('role', 'owner');

      const ownedIds = Array.from(
        new Set([businessId, ...(ownedMemberships || []).map((m) => String(m.business_id))])
      );

      for (const bid of ownedIds) {
        await admin.from('businesses').delete().eq('demo_parent_business_id', bid);
      }
      for (const bid of ownedIds) {
        await admin.from('businesses').delete().eq('id', bid);
      }
    }

    await admin.from('profiles').delete().eq('user_id', userId);
    const { error: delUserErr } = await admin.auth.admin.deleteUser(userId);
    if (delUserErr) {
      res.status(500).json({ error: delUserErr.message });
      return;
    }

    revokeAllUserSupabaseSessions(userId);
    res.append(
      'Set-Cookie',
      'folio_session=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=None; Partitioned'
    );
    res.json({ deleted: true });
    return;
  }

  const user = db
    .prepare('SELECT password_hash, password_salt FROM users WHERE id = ?')
    .get(userId) as { password_hash: string; password_salt: string };

  if (!verifyPassword(parsed.data.password, user.password_hash, user.password_salt)) {
    res.status(400).json({ error: 'Incorrect password.' });
    return;
  }

  runTransaction(() => {
    if (role === 'owner') {
      db.prepare('DELETE FROM businesses WHERE id = ?').run(businessId);
    }
    db.prepare('DELETE FROM users WHERE id = ?').run(userId);
  });

  res.append(
    'Set-Cookie',
    'folio_session=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=None; Partitioned'
  );
  res.json({ deleted: true });
});

router.get('/settings/integrations', requirePermission('manage_settings'), async (req: AuthedRequest, res) => {
  const supabase = getSupabaseConfigStatus();
  const sms = getSmsAdapterConfig();
  const smtpConfigured = Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
  const runLiveVerify = req.query.verify === 'true';
  const verification = runLiveVerify ? await verifySupabaseConnection() : null;

  res.json({
    supabase,
    verification,
    smtp: {
      configured: smtpConfigured,
      mode: smtpConfigured ? 'smtp_configured' : 'local_preview_optional',
    },
    sms: {
      configured: sms.configured,
      liveEnabled: sms.liveEnabled,
      mode: sms.mode,
    },
  });
});

export default router;
