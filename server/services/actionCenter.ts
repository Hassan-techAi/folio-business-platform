import type { SupabaseClient } from '@supabase/supabase-js';
import { db } from '../db.ts';
import { generateId } from '../security.ts';
import { parseJsonField, toFlag, toNum } from './supabase.ts';

export interface BusinessActionRecord {
  id: string;
  business_id: string;
  action_key: string;
  category: 'sales_decline' | 'overdue_payment' | 'low_stock' | 'expense_spike' | 'outstanding_balance';
  severity: 'info' | 'warning' | 'critical';
  title: string;
  what_happened: string;
  supporting_metric: string;
  date_range: string;
  supporting_records: Array<Record<string, unknown>>;
  why_it_matters: string;
  suggested_action: string;
  data_limitations: string;
  status: 'open' | 'resolved' | 'dismissed';
  resolved_by: string | null;
  resolved_at: string | null;
  created_at: string;
  updated_at: string;
}

function isoDateDaysAgo(days: number): string {
  const dt = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  return dt.toISOString().slice(0, 10);
}

function formatNum(value: number, currency: string): string {
  return `${currency} ${value.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

interface ActionUpsertInput {
  businessId: string;
  actionKey: string;
  category: BusinessActionRecord['category'];
  severity: BusinessActionRecord['severity'];
  title: string;
  whatHappened: string;
  supportingMetric: string;
  dateRange: string;
  supportingRecords: Array<Record<string, unknown>>;
  whyItMatters: string;
  suggestedAction: string;
  dataLimitations: string;
}

async function upsertActionPg(supabase: SupabaseClient, params: ActionUpsertInput): Promise<void> {
  const now = new Date().toISOString();
  const { data: existing } = await supabase
    .from('business_actions')
    .select('id, status')
    .eq('business_id', params.businessId)
    .eq('action_key', params.actionKey)
    .maybeSingle();

  if (existing) {
    if (existing.status === 'open') {
      await supabase
        .from('business_actions')
        .update({
          severity: params.severity,
          title: params.title,
          what_happened: params.whatHappened,
          supporting_metric: params.supportingMetric,
          date_range: params.dateRange,
          supporting_records_json: params.supportingRecords,
          why_it_matters: params.whyItMatters,
          suggested_action: params.suggestedAction,
          data_limitations: params.dataLimitations,
          updated_at: now,
        })
        .eq('id', existing.id)
        .eq('business_id', params.businessId);
    }
    return;
  }

  await supabase.from('business_actions').insert({
    id: generateId(),
    business_id: params.businessId,
    action_key: params.actionKey,
    category: params.category,
    severity: params.severity,
    title: params.title,
    what_happened: params.whatHappened,
    supporting_metric: params.supportingMetric,
    date_range: params.dateRange,
    supporting_records_json: params.supportingRecords,
    why_it_matters: params.whyItMatters,
    suggested_action: params.suggestedAction,
    data_limitations: params.dataLimitations,
    status: 'open',
    created_at: now,
    updated_at: now,
  });
}

export async function evaluateBusinessActionsPg(
  supabase: SupabaseClient,
  businessId: string
): Promise<void> {
  const today = isoDateDaysAgo(0);
  const currStart = isoDateDaysAgo(29);
  const prevStart = isoDateDaysAgo(59);
  const prevEnd = isoDateDaysAgo(30);

  const [
    { data: biz },
    { data: salesRows },
    { data: recRows },
    { data: custRows },
    { data: prodRows },
    { data: expRows },
  ] = await Promise.all([
    supabase.from('businesses').select('currency, is_demo').eq('id', businessId).maybeSingle(),
    supabase
      .from('sales')
      .select('sale_date, total_amount, status')
      .eq('business_id', businessId)
      .gte('sale_date', prevStart)
      .lte('sale_date', today),
    supabase
      .from('receivables')
      .select('id, customer_id, original_amount, amount_paid, due_date')
      .eq('business_id', businessId),
    supabase.from('customers').select('id, name, phone').eq('business_id', businessId),
    supabase
      .from('products')
      .select('id, name, sku, current_stock, min_stock_level, track_stock, unit')
      .eq('business_id', businessId)
      .eq('track_stock', true),
    supabase
      .from('expenses')
      .select('category, amount, expense_date')
      .eq('business_id', businessId)
      .gte('expense_date', prevStart)
      .lte('expense_date', today),
  ]);

  const currency = (biz?.currency as string) || 'USD';
  const demoLimitationPrefix =
    toFlag(biz?.is_demo) === 1 ? 'DEMO DATA ONLY (sample workspace, not real business performance). ' : '';
  const custMap = new Map<string, { name: string; phone: string }>(
    (custRows || []).map((c) => [String(c.id), { name: String(c.name), phone: String(c.phone || '') }])
  );

  // 1. Sales decline compared with previous 30-day window
  const activeSales = (salesRows || []).filter((s) => s.status !== 'returned');
  const currSales = activeSales.filter((s) => String(s.sale_date) >= currStart && String(s.sale_date) <= today);
  const prevSales = activeSales.filter((s) => String(s.sale_date) >= prevStart && String(s.sale_date) <= prevEnd);
  const currRev = currSales.reduce((a, s) => a + toNum(s.total_amount), 0);
  const prevRev = prevSales.reduce((a, s) => a + toNum(s.total_amount), 0);

  if (prevRev > 0 && currRev < prevRev) {
    const pctChange = Number((((currRev - prevRev) / prevRev) * 100).toFixed(1));
    if (pctChange <= -15) {
      await upsertActionPg(supabase, {
        businessId,
        actionKey: `sales_decline:${currStart}:${today}`,
        category: 'sales_decline',
        severity: pctChange <= -30 ? 'critical' : 'warning',
        title: `Sales revenue declined ${Math.abs(pctChange)}% compared with the prior 30 days`,
        whatHappened: `Recorded non-returned sales revenue fell from ${formatNum(prevRev, currency)} (${prevSales.length} orders) in the prior 30-day window to ${formatNum(currRev, currency)} (${currSales.length} orders) in the last 30 days.`,
        supportingMetric: `${pctChange}% period-over-period change (${formatNum(currRev - prevRev, currency)})`,
        dateRange: `${currStart} to ${today} vs ${prevStart} to ${prevEnd}`,
        supportingRecords: [
          { period: `${currStart} to ${today}`, orders: currSales.length, revenue: Number(currRev.toFixed(2)) },
          { period: `${prevStart} to ${prevEnd}`, orders: prevSales.length, revenue: Number(prevRev.toFixed(2)) },
        ],
        whyItMatters:
          'A sustained drop in sales revenue can tighten operating cash flow and reduce stock turnover if expenses remain unchanged.',
        suggestedAction:
          'Review product and customer performance in Analytics to identify whether fewer repeat orders or lower-volume items explain the variance.',
        dataLimitations: `${demoLimitationPrefix}Comparison covers recorded sales dates only and does not account for seasonality, store closures, or unrecorded offline sales.`,
      });
    }
  }

  // 2. Overdue customer payments
  const openRecs = (recRows || [])
    .map((r) => ({
      id: String(r.id),
      customer_id: String(r.customer_id),
      due_date: String(r.due_date),
      remaining: Number((toNum(r.original_amount) - toNum(r.amount_paid)).toFixed(2)),
      customer_name: custMap.get(String(r.customer_id))?.name || 'Customer',
    }))
    .filter((r) => r.remaining > 0.009);

  const overdueRows = openRecs
    .filter((r) => r.due_date < today)
    .sort((a, b) => a.due_date.localeCompare(b.due_date))
    .slice(0, 10);

  if (overdueRows.length > 0) {
    const overdueTotal = overdueRows.reduce((acc, r) => acc + r.remaining, 0);
    const earliestDue = overdueRows[0].due_date;
    await upsertActionPg(supabase, {
      businessId,
      actionKey: `overdue_payments:${today.slice(0, 7)}:${overdueRows.length}`,
      category: 'overdue_payment',
      severity: 'critical',
      title: `${overdueRows.length} customer payment${overdueRows.length > 1 ? 's are' : ' is'} past due`,
      whatHappened: `${overdueRows.length} open customer receivable record${overdueRows.length > 1 ? 's have' : ' has'} passed the recorded due date, totaling ${formatNum(overdueTotal, currency)}.`,
      supportingMetric: `${formatNum(overdueTotal, currency)} overdue across ${overdueRows.length} record${overdueRows.length > 1 ? 's' : ''}`,
      dateRange: `Due dates from ${earliestDue} through ${today}`,
      supportingRecords: overdueRows.slice(0, 5).map((r) => ({
        receivableId: r.id,
        customer: r.customer_name,
        dueDate: r.due_date,
        remainingBalance: r.remaining,
      })),
      whyItMatters:
        'Uncollected credit balances tie up working capital and increase the likelihood of delayed supplier or expense settlements.',
      suggestedAction:
        'Review open overdue entries in Accounts & Finance, confirm whether any offline payments still need to be recorded, and follow up with consented payment reminders.',
      dataLimitations: `${demoLimitationPrefix}Reflects recorded receivables only; cash or bank payments received outside Folio will still appear overdue until logged.`,
    });
  }

  // 3. Low stock products
  const lowStockRows = (prodRows || [])
    .filter((p) => toNum(p.current_stock) <= toNum(p.min_stock_level))
    .sort((a, b) => toNum(a.current_stock) - toNum(b.current_stock))
    .slice(0, 10);

  if (lowStockRows.length > 0) {
    const outCount = lowStockRows.filter((p) => toNum(p.current_stock) === 0).length;
    await upsertActionPg(supabase, {
      businessId,
      actionKey: `low_stock:${lowStockRows.map((p) => `${p.sku}:${toNum(p.current_stock)}`).slice(0, 5).join(',')}`,
      category: 'low_stock',
      severity: outCount > 0 ? 'critical' : 'warning',
      title: `${lowStockRows.length} tracked product${lowStockRows.length > 1 ? 's are' : ' is'} at or below minimum stock`,
      whatHappened: `${lowStockRows.length} inventory item${lowStockRows.length > 1 ? 's' : ''} (${outCount} at zero stock) fell to or below the configured minimum reorder threshold.`,
      supportingMetric: `${lowStockRows.length} low-stock SKU${lowStockRows.length > 1 ? 's' : ''} (${outCount} out of stock)`,
      dateRange: `As of ${today}`,
      supportingRecords: lowStockRows.slice(0, 5).map((p) => ({
        sku: p.sku,
        product: p.name,
        currentStock: `${toNum(p.current_stock)} ${p.unit}`,
        minLevel: `${toNum(p.min_stock_level)} ${p.unit}`,
      })),
      whyItMatters:
        'Running out of stocked items can prevent fulfilling customer orders and interrupt sales continuity.',
      suggestedAction:
        'Verify physical shelf counts in Inventory, check 30-day sales velocity on the Reorder Estimates tab, and record incoming restock deliveries.',
      dataLimitations: `${demoLimitationPrefix}Based strictly on recorded stock movements and user-configured minimum stock thresholds; supplier lead times are not stored.`,
    });
  }

  // 4. Expense spike
  const currExps = (expRows || []).filter((e) => String(e.expense_date) >= currStart && String(e.expense_date) <= today);
  const prevExps = (expRows || []).filter((e) => String(e.expense_date) >= prevStart && String(e.expense_date) <= prevEnd);
  const currExpTotal = currExps.reduce((a, e) => a + toNum(e.amount), 0);
  const prevExpTotal = prevExps.reduce((a, e) => a + toNum(e.amount), 0);

  if (prevExpTotal > 0 && currExpTotal > prevExpTotal) {
    const pctUp = Number((((currExpTotal - prevExpTotal) / prevExpTotal) * 100).toFixed(1));
    if (pctUp >= 25) {
      const catTotals = new Map<string, number>();
      for (const e of currExps) {
        const cat = String(e.category);
        catTotals.set(cat, Number(((catTotals.get(cat) || 0) + toNum(e.amount)).toFixed(2)));
      }
      const topCats = Array.from(catTotals.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3);

      await upsertActionPg(supabase, {
        businessId,
        actionKey: `expense_spike:${currStart}:${today}`,
        category: 'expense_spike',
        severity: pctUp >= 50 ? 'critical' : 'warning',
        title: `Operating expenses increased ${pctUp}% compared with the prior 30 days`,
        whatHappened: `Recorded expenses rose from ${formatNum(prevExpTotal, currency)} (${prevExps.length} entries) to ${formatNum(currExpTotal, currency)} (${currExps.length} entries).`,
        supportingMetric: `+${pctUp}% (+${formatNum(currExpTotal - prevExpTotal, currency)})`,
        dateRange: `${currStart} to ${today} vs ${prevStart} to ${prevEnd}`,
        supportingRecords: topCats.map(([category, periodTotal]) => ({ category, periodTotal })),
        whyItMatters:
          'Higher operating costs reduce net profit margin unless matched by corresponding revenue growth or one-time capital outlays.',
        suggestedAction:
          'Inspect top expense categories in Accounts & Finance to confirm whether the increase reflects one-time purchases, duplicate entries, or recurring cost changes.',
        dataLimitations: `${demoLimitationPrefix}Includes only expenses entered with dates inside the two 30-day windows; annual or quarterly bills paid in a single month can appear as a spike.`,
      });
    }
  }

  // 5. Open outstanding balances grouped by customer
  const byCust = new Map<string, { name: string; entries: number; balance: number; next_due: string }>();
  for (const r of openRecs) {
    const prev = byCust.get(r.customer_id);
    if (!prev) {
      byCust.set(r.customer_id, {
        name: r.customer_name,
        entries: 1,
        balance: r.remaining,
        next_due: r.due_date,
      });
    } else {
      prev.entries += 1;
      prev.balance = Number((prev.balance + r.remaining).toFixed(2));
      if (r.due_date < prev.next_due) prev.next_due = r.due_date;
    }
  }
  const openBalances = Array.from(byCust.values())
    .sort((a, b) => b.balance - a.balance)
    .slice(0, 8);

  if (openBalances.length > 0) {
    const totalOpen = openBalances.reduce((acc, c) => acc + c.balance, 0);
    await upsertActionPg(supabase, {
      businessId,
      actionKey: `outstanding_balance:${today.slice(0, 7)}:${openBalances.length}`,
      category: 'outstanding_balance',
      severity: 'info',
      title: `${openBalances.length} customer${openBalances.length > 1 ? 's hold' : ' holds'} an active outstanding credit balance`,
      whatHappened: `${openBalances.length} customer account${openBalances.length > 1 ? 's' : ''} currently carry unpaid credit balances totaling ${formatNum(totalOpen, currency)}.`,
      supportingMetric: `${formatNum(totalOpen, currency)} total open credit across ${openBalances.length} customer${openBalances.length > 1 ? 's' : ''}`,
      dateRange: `Open balances as of ${today} (earliest due ${openBalances[0].next_due})`,
      supportingRecords: openBalances.slice(0, 5).map((c) => ({
        customer: c.name,
        openEntries: c.entries,
        balance: c.balance,
        earliestDueDate: c.next_due,
      })),
      whyItMatters:
        'Tracking open credit balances before they become overdue helps maintain predictable cash collections and accurate customer limits.',
      suggestedAction:
        'Verify due dates and customer SMS consent in Customers or Accounts & Finance so scheduled due-date reminders are ready.',
      dataLimitations: `${demoLimitationPrefix}Shows recorded receivable balances minus recorded payments; pending bank transfers not yet logged are excluded.`,
    });
  }
}

export async function listBusinessActionsPg(
  supabase: SupabaseClient,
  businessId: string,
  statusFilter: 'open' | 'resolved' | 'dismissed' | 'all' = 'all'
): Promise<BusinessActionRecord[]> {
  let query = supabase.from('business_actions').select('*').eq('business_id', businessId);
  if (statusFilter !== 'all') {
    query = query.eq('status', statusFilter);
  }
  const { data } = await query.order('updated_at', { ascending: false }).limit(50);

  const statusOrder: Record<string, number> = { open: 0, resolved: 1, dismissed: 2 };
  const sevOrder: Record<string, number> = { critical: 0, warning: 1, info: 2 };

  return (data || [])
    .map((row) => ({
      ...(row as Record<string, unknown>),
      supporting_records: parseJsonField<Array<Record<string, unknown>>>(row.supporting_records_json, []),
    }) as BusinessActionRecord)
    .sort((a, b) => {
      const sd = (statusOrder[a.status] ?? 3) - (statusOrder[b.status] ?? 3);
      if (sd !== 0) return sd;
      const sv = (sevOrder[a.severity] ?? 3) - (sevOrder[b.severity] ?? 3);
      if (sv !== 0) return sv;
      return b.updated_at.localeCompare(a.updated_at);
    });
}

// ===========================================================
// Local SQLite fallback functions (used in offline test mode)
// ===========================================================

function upsertAction(params: ActionUpsertInput): void {
  const now = new Date().toISOString();
  const existing = db
    .prepare('SELECT id, status FROM business_actions WHERE business_id = ? AND action_key = ?')
    .get(params.businessId, params.actionKey) as { id: string; status: string } | undefined;

  if (existing) {
    if (existing.status === 'open') {
      db.prepare(
        `UPDATE business_actions
         SET severity = ?, title = ?, what_happened = ?, supporting_metric = ?, date_range = ?,
             supporting_records_json = ?, why_it_matters = ?, suggested_action = ?, data_limitations = ?,
             updated_at = ?
         WHERE id = ?`
      ).run(
        params.severity,
        params.title,
        params.whatHappened,
        params.supportingMetric,
        params.dateRange,
        JSON.stringify(params.supportingRecords),
        params.whyItMatters,
        params.suggestedAction,
        params.dataLimitations,
        now,
        existing.id
      );
    }
    return;
  }

  db.prepare(
    `INSERT INTO business_actions
      (id, business_id, action_key, category, severity, title, what_happened, supporting_metric, date_range,
       supporting_records_json, why_it_matters, suggested_action, data_limitations, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`
  ).run(
    generateId(),
    params.businessId,
    params.actionKey,
    params.category,
    params.severity,
    params.title,
    params.whatHappened,
    params.supportingMetric,
    params.dateRange,
    JSON.stringify(params.supportingRecords),
    params.whyItMatters,
    params.suggestedAction,
    params.dataLimitations,
    now,
    now
  );
}

export function evaluateBusinessActions(businessId: string): void {
  const biz = db
    .prepare('SELECT currency, is_demo FROM businesses WHERE id = ?')
    .get(businessId) as { currency: string; is_demo: number } | undefined;
  const currency = biz?.currency || 'USD';
  const demoLimitationPrefix =
    biz?.is_demo === 1 ? 'DEMO DATA ONLY (sample workspace, not real business performance). ' : '';

  const today = isoDateDaysAgo(0);
  const currStart = isoDateDaysAgo(29);
  const prevStart = isoDateDaysAgo(59);
  const prevEnd = isoDateDaysAgo(30);

  const currSales = db
    .prepare(
      `SELECT COUNT(*) AS cnt, COALESCE(SUM(total_amount), 0) AS rev
       FROM sales WHERE business_id = ? AND status != 'returned' AND sale_date >= ? AND sale_date <= ?`
    )
    .get(businessId, currStart, today) as { cnt: number; rev: number };

  const prevSales = db
    .prepare(
      `SELECT COUNT(*) AS cnt, COALESCE(SUM(total_amount), 0) AS rev
       FROM sales WHERE business_id = ? AND status != 'returned' AND sale_date >= ? AND sale_date <= ?`
    )
    .get(businessId, prevStart, prevEnd) as { cnt: number; rev: number };

  if (prevSales.rev > 0 && currSales.rev < prevSales.rev) {
    const pctChange = Number((((currSales.rev - prevSales.rev) / prevSales.rev) * 100).toFixed(1));
    if (pctChange <= -15) {
      upsertAction({
        businessId,
        actionKey: `sales_decline:${currStart}:${today}`,
        category: 'sales_decline',
        severity: pctChange <= -30 ? 'critical' : 'warning',
        title: `Sales revenue declined ${Math.abs(pctChange)}% compared with the prior 30 days`,
        whatHappened: `Recorded non-returned sales revenue fell from ${formatNum(prevSales.rev, currency)} (${prevSales.cnt} orders) in the prior 30-day window to ${formatNum(currSales.rev, currency)} (${currSales.cnt} orders) in the last 30 days.`,
        supportingMetric: `${pctChange}% period-over-period change (${formatNum(currSales.rev - prevSales.rev, currency)})`,
        dateRange: `${currStart} to ${today} vs ${prevStart} to ${prevEnd}`,
        supportingRecords: [
          { period: `${currStart} to ${today}`, orders: currSales.cnt, revenue: Number(currSales.rev.toFixed(2)) },
          { period: `${prevStart} to ${prevEnd}`, orders: prevSales.cnt, revenue: Number(prevSales.rev.toFixed(2)) },
        ],
        whyItMatters:
          'A sustained drop in sales revenue can tighten operating cash flow and reduce stock turnover if expenses remain unchanged.',
        suggestedAction:
          'Review product and customer performance in Analytics to identify whether fewer repeat orders or lower-volume items explain the variance.',
        dataLimitations: `${demoLimitationPrefix}Comparison covers recorded sales dates only and does not account for seasonality, store closures, or unrecorded offline sales.`,
      });
    }
  }

  const overdueRows = db
    .prepare(
      `SELECT r.id, r.due_date, r.original_amount, r.amount_paid,
              ROUND(r.original_amount - r.amount_paid, 2) AS remaining,
              c.name AS customer_name, c.phone
       FROM receivables r
       INNER JOIN customers c ON c.id = r.customer_id
       WHERE r.business_id = ? AND (r.original_amount - r.amount_paid) > 0.009 AND r.due_date < ?
       ORDER BY r.due_date ASC LIMIT 10`
    )
    .all(businessId, today) as Array<{
    id: string;
    due_date: string;
    original_amount: number;
    amount_paid: number;
    remaining: number;
    customer_name: string;
    phone: string;
  }>;

  if (overdueRows.length > 0) {
    const overdueTotal = overdueRows.reduce((acc, r) => acc + Number(r.remaining), 0);
    const earliestDue = overdueRows[0].due_date;
    upsertAction({
      businessId,
      actionKey: `overdue_payments:${today.slice(0, 7)}:${overdueRows.length}`,
      category: 'overdue_payment',
      severity: 'critical',
      title: `${overdueRows.length} customer payment${overdueRows.length > 1 ? 's are' : ' is'} past due`,
      whatHappened: `${overdueRows.length} open customer receivable record${overdueRows.length > 1 ? 's have' : ' has'} passed the recorded due date, totaling ${formatNum(overdueTotal, currency)}.`,
      supportingMetric: `${formatNum(overdueTotal, currency)} overdue across ${overdueRows.length} record${overdueRows.length > 1 ? 's' : ''}`,
      dateRange: `Due dates from ${earliestDue} through ${today}`,
      supportingRecords: overdueRows.slice(0, 5).map((r) => ({
        receivableId: r.id,
        customer: r.customer_name,
        dueDate: r.due_date,
        remainingBalance: r.remaining,
      })),
      whyItMatters:
        'Uncollected credit balances tie up working capital and increase the likelihood of delayed supplier or expense settlements.',
      suggestedAction:
        'Review open overdue entries in Accounts & Finance, confirm whether any offline payments still need to be recorded, and follow up with consented payment reminders.',
      dataLimitations: `${demoLimitationPrefix}Reflects recorded receivables only; cash or bank payments received outside Folio will still appear overdue until logged.`,
    });
  }

  const lowStockRows = db
    .prepare(
      `SELECT id, name, sku, current_stock, min_stock_level, unit
       FROM products
       WHERE business_id = ? AND track_stock = 1 AND current_stock <= min_stock_level
       ORDER BY current_stock ASC LIMIT 10`
    )
    .all(businessId) as Array<{
    id: string;
    name: string;
    sku: string;
    current_stock: number;
    min_stock_level: number;
    unit: string;
  }>;

  if (lowStockRows.length > 0) {
    const outCount = lowStockRows.filter((p) => p.current_stock === 0).length;
    upsertAction({
      businessId,
      actionKey: `low_stock:${lowStockRows.map((p) => `${p.sku}:${p.current_stock}`).slice(0, 5).join(',')}`,
      category: 'low_stock',
      severity: outCount > 0 ? 'critical' : 'warning',
      title: `${lowStockRows.length} tracked product${lowStockRows.length > 1 ? 's are' : ' is'} at or below minimum stock`,
      whatHappened: `${lowStockRows.length} inventory item${lowStockRows.length > 1 ? 's' : ''} (${outCount} at zero stock) fell to or below the configured minimum reorder threshold.`,
      supportingMetric: `${lowStockRows.length} low-stock SKU${lowStockRows.length > 1 ? 's' : ''} (${outCount} out of stock)`,
      dateRange: `As of ${today}`,
      supportingRecords: lowStockRows.slice(0, 5).map((p) => ({
        sku: p.sku,
        product: p.name,
        currentStock: `${p.current_stock} ${p.unit}`,
        minLevel: `${p.min_stock_level} ${p.unit}`,
      })),
      whyItMatters:
        'Running out of stocked items can prevent fulfilling customer orders and interrupt sales continuity.',
      suggestedAction:
        'Verify physical shelf counts in Inventory, check 30-day sales velocity on the Reorder Estimates tab, and record incoming restock deliveries.',
      dataLimitations: `${demoLimitationPrefix}Based strictly on recorded stock movements and user-configured minimum stock thresholds; supplier lead times are not stored.`,
    });
  }

  const currExp = db
    .prepare(
      `SELECT COUNT(*) AS cnt, COALESCE(SUM(amount), 0) AS total
       FROM expenses WHERE business_id = ? AND expense_date >= ? AND expense_date <= ?`
    )
    .get(businessId, currStart, today) as { cnt: number; total: number };

  const prevExp = db
    .prepare(
      `SELECT COUNT(*) AS cnt, COALESCE(SUM(amount), 0) AS total
       FROM expenses WHERE business_id = ? AND expense_date >= ? AND expense_date <= ?`
    )
    .get(businessId, prevStart, prevEnd) as { cnt: number; total: number };

  if (prevExp.total > 0 && currExp.total > prevExp.total) {
    const pctUp = Number((((currExp.total - prevExp.total) / prevExp.total) * 100).toFixed(1));
    if (pctUp >= 25) {
      const topCats = db
        .prepare(
          `SELECT category, ROUND(SUM(amount), 2) AS total
           FROM expenses WHERE business_id = ? AND expense_date >= ? AND expense_date <= ?
           GROUP BY category ORDER BY total DESC LIMIT 3`
        )
        .all(businessId, currStart, today) as Array<{ category: string; total: number }>;

      upsertAction({
        businessId,
        actionKey: `expense_spike:${currStart}:${today}`,
        category: 'expense_spike',
        severity: pctUp >= 50 ? 'critical' : 'warning',
        title: `Operating expenses increased ${pctUp}% compared with the prior 30 days`,
        whatHappened: `Recorded expenses rose from ${formatNum(prevExp.total, currency)} (${prevExp.cnt} entries) to ${formatNum(currExp.total, currency)} (${currExp.cnt} entries).`,
        supportingMetric: `+${pctUp}% (+${formatNum(currExp.total - prevExp.total, currency)})`,
        dateRange: `${currStart} to ${today} vs ${prevStart} to ${prevEnd}`,
        supportingRecords: topCats.map((c) => ({ category: c.category, periodTotal: c.total })),
        whyItMatters:
          'Higher operating costs reduce net profit margin unless matched by corresponding revenue growth or one-time capital outlays.',
        suggestedAction:
          'Inspect top expense categories in Accounts & Finance to confirm whether the increase reflects one-time purchases, duplicate entries, or recurring cost changes.',
        dataLimitations: `${demoLimitationPrefix}Includes only expenses entered with dates inside the two 30-day windows; annual or quarterly bills paid in a single month can appear as a spike.`,
      });
    }
  }

  const openBalances = db
    .prepare(
      `SELECT c.id, c.name, COUNT(r.id) AS entries,
              ROUND(SUM(r.original_amount - r.amount_paid), 2) AS balance,
              MIN(r.due_date) AS next_due
       FROM receivables r
       INNER JOIN customers c ON c.id = r.customer_id
       WHERE r.business_id = ? AND (r.original_amount - r.amount_paid) > 0.009
       GROUP BY c.id, c.name
       ORDER BY balance DESC
       LIMIT 8`
    )
    .all(businessId) as Array<{
    id: string;
    name: string;
    entries: number;
    balance: number;
    next_due: string;
  }>;

  if (openBalances.length > 0) {
    const totalOpen = openBalances.reduce((acc, c) => acc + Number(c.balance), 0);
    upsertAction({
      businessId,
      actionKey: `outstanding_balance:${today.slice(0, 7)}:${openBalances.length}`,
      category: 'outstanding_balance',
      severity: 'info',
      title: `${openBalances.length} customer${openBalances.length > 1 ? 's hold' : ' holds'} an active outstanding credit balance`,
      whatHappened: `${openBalances.length} customer account${openBalances.length > 1 ? 's' : ''} currently carry unpaid credit balances totaling ${formatNum(totalOpen, currency)}.`,
      supportingMetric: `${formatNum(totalOpen, currency)} total open credit across ${openBalances.length} customer${openBalances.length > 1 ? 's' : ''}`,
      dateRange: `Open balances as of ${today} (earliest due ${openBalances[0].next_due})`,
      supportingRecords: openBalances.slice(0, 5).map((c) => ({
        customer: c.name,
        openEntries: c.entries,
        balance: c.balance,
        earliestDueDate: c.next_due,
      })),
      whyItMatters:
        'Tracking open credit balances before they become overdue helps maintain predictable cash collections and accurate customer limits.',
      suggestedAction:
        'Verify due dates and customer SMS consent in Customers or Accounts & Finance so scheduled due-date reminders are ready.',
      dataLimitations: `${demoLimitationPrefix}Shows recorded receivable balances minus recorded payments; pending bank transfers not yet logged are excluded.`,
    });
  }
}

export function listBusinessActions(
  businessId: string,
  statusFilter: 'open' | 'resolved' | 'dismissed' | 'all' = 'all'
): BusinessActionRecord[] {
  let sql = 'SELECT * FROM business_actions WHERE business_id = ?';
  const params: Array<string> = [businessId];
  if (statusFilter !== 'all') {
    sql += ' AND status = ?';
    params.push(statusFilter);
  }
  sql += ` ORDER BY CASE status WHEN 'open' THEN 0 WHEN 'resolved' THEN 1 ELSE 2 END,
           CASE severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END,
           updated_at DESC LIMIT 50`;

  const rows = db.prepare(sql).all(...params) as Array<
    Omit<BusinessActionRecord, 'supporting_records'> & { supporting_records_json: string }
  >;

  return rows.map((row) => ({
    ...row,
    supporting_records: parseJsonField<Array<Record<string, unknown>>>(row.supporting_records_json, []),
  }));
}
