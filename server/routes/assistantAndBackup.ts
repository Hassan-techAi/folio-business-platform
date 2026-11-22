import crypto from 'node:crypto';
import { Router } from 'express';
import { GoogleGenAI } from '@google/genai';
import { z } from 'zod';
import { db, runTransaction } from '../db.ts';
import { getClientIp, recordAuditLog, requireAuth, requirePermission, type AuthedRequest } from '../middleware.ts';
import { generateId, verifyPassword } from '../security.ts';
import { createAnonSupabaseClient, isSupabasePrimaryActive, parseJsonField, toNum } from '../services/supabase.ts';

const router = Router();

interface GroundedBusinessSnapshot {
  businessName: string;
  currency: string;
  generatedAt: string;
  timePeriods: {
    today: string;
    monthStart: string;
    lastMonthStart: string;
    lastMonthEnd: string;
  };
  today: {
    salesRevenue: number;
    salesCount: number;
    expenses: number;
    paymentsCollected: number;
  };
  thisMonth: {
    revenue: number;
    cogs: number;
    grossProfit: number;
    expenses: number;
    netProfit: number;
    profitMarginPercent: number;
    salesCount: number;
    avgOrderValue: number;
  };
  lastMonth: {
    revenue: number;
    expenses: number;
    salesCount: number;
  };
  revenueTrendPercent: number | null;
  forecastNext30DaysRevenue: number;
  topProfitProducts: Array<{ name: string; unitsSold: number; revenue: number; estimatedProfit: number }>;
  lowStockProducts: Array<{ name: string; sku: string; currentStock: number; minStockLevel: number }>;
  biggestExpenses: Array<{ category: string; totalAmount: number; count: number }>;
  outstandingCustomers: Array<{ name: string; phone: string; outstandingBalance: number; overdueAmount: number }>;
  totalOutstandingBalance: number;
  repairsAndAppointments: {
    pendingRepairs: number;
    readyRepairs: number;
    upcomingAppointments: number;
    upcomingVideoCalls: number;
  };
  unusualAlerts: Array<{ type: string; title: string; detail: string; amount: number; date: string }>;
  recommendations: string[];
  dataSources: string[];
}

function fmtCurrency(amount: number, currency: string): string {
  try {
    return new Intl.NumberFormat('en-IN', {
      style: 'currency',
      currency: currency || 'INR',
      maximumFractionDigits: 2,
    }).format(amount);
  } catch {
    return `${currency || 'INR'} ${amount.toFixed(2)}`;
  }
}

async function buildGroundedSnapshot(req: AuthedRequest): Promise<GroundedBusinessSnapshot> {
  const auth = req.auth!;
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  const monthStart = `${today.slice(0, 7)}-01`;
  const lastMonthDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  const lastMonthStart = lastMonthDate.toISOString().slice(0, 10);
  const lastMonthEndDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0));
  const lastMonthEnd = lastMonthEndDate.toISOString().slice(0, 10);

  let businessName = 'Your Business';
  let currency = 'INR';
  let sales: Array<Record<string, unknown>> = [];
  let saleItems: Array<Record<string, unknown>> = [];
  let expenses: Array<Record<string, unknown>> = [];
  let products: Array<Record<string, unknown>> = [];
  let customers: Array<Record<string, unknown>> = [];
  let receivables: Array<Record<string, unknown>> = [];
  let payments: Array<Record<string, unknown>> = [];
  let repairs: Array<Record<string, unknown>> = [];
  let appointments: Array<Record<string, unknown>> = [];

  if (req.supabase) {
    const [bRes, sRes, siRes, eRes, pRes, cRes, rRes, payRes, repRes, apptRes] = await Promise.all([
      req.supabase.from('businesses').select('name, currency').eq('id', auth.businessId).maybeSingle(),
      req.supabase.from('sales').select('id, sale_number, sale_date, total_amount, refund_amount, status').eq('business_id', auth.businessId),
      req.supabase.from('sale_items').select('sale_id, description, quantity, unit_price, unit_cost, line_total').eq('business_id', auth.businessId),
      req.supabase.from('expenses').select('id, category, amount, expense_date, vendor').eq('business_id', auth.businessId),
      req.supabase.from('products').select('id, name, sku, current_stock, min_stock_level, track_stock').eq('business_id', auth.businessId),
      req.supabase.from('customers').select('id, name, phone').eq('business_id', auth.businessId),
      req.supabase.from('receivables').select('id, customer_id, original_amount, amount_paid, due_date').eq('business_id', auth.businessId),
      req.supabase.from('payments').select('id, direction, amount, payment_date').eq('business_id', auth.businessId),
      req.supabase.from('repair_jobs').select('id, status').eq('business_id', auth.businessId),
      req.supabase.from('service_appointments').select('id, appointment_type, status, appointment_date').eq('business_id', auth.businessId),
    ]);

    if (bRes.data) {
      businessName = String(bRes.data.name || businessName);
      currency = String(bRes.data.currency || currency);
    }
    sales = (sRes.data || []) as Array<Record<string, unknown>>;
    saleItems = (siRes.data || []) as Array<Record<string, unknown>>;
    expenses = (eRes.data || []) as Array<Record<string, unknown>>;
    products = (pRes.data || []) as Array<Record<string, unknown>>;
    customers = (cRes.data || []) as Array<Record<string, unknown>>;
    receivables = (rRes.data || []) as Array<Record<string, unknown>>;
    payments = (payRes.data || []) as Array<Record<string, unknown>>;
    repairs = (repRes.data || []) as Array<Record<string, unknown>>;
    appointments = apptRes.error ? [] : ((apptRes.data || []) as Array<Record<string, unknown>>);
  } else {
    const biz = db.prepare('SELECT name, currency FROM businesses WHERE id = ?').get(auth.businessId) as
      | { name: string; currency: string }
      | undefined;
    if (biz) {
      businessName = biz.name;
      currency = biz.currency;
    }
    sales = db.prepare('SELECT id, sale_number, sale_date, total_amount, refund_amount, status FROM sales WHERE business_id = ?').all(auth.businessId) as Array<Record<string, unknown>>;
    saleItems = db.prepare('SELECT sale_id, description, quantity, unit_price, unit_cost, line_total FROM sale_items WHERE business_id = ?').all(auth.businessId) as Array<Record<string, unknown>>;
    expenses = db.prepare('SELECT id, category, amount, expense_date, vendor FROM expenses WHERE business_id = ?').all(auth.businessId) as Array<Record<string, unknown>>;
    products = db.prepare('SELECT id, name, sku, current_stock, min_stock_level, track_stock FROM products WHERE business_id = ?').all(auth.businessId) as Array<Record<string, unknown>>;
    customers = db.prepare('SELECT id, name, phone FROM customers WHERE business_id = ?').all(auth.businessId) as Array<Record<string, unknown>>;
    receivables = db.prepare('SELECT id, customer_id, original_amount, amount_paid, due_date FROM receivables WHERE business_id = ?').all(auth.businessId) as Array<Record<string, unknown>>;
    payments = db.prepare('SELECT id, direction, amount, payment_date FROM payments WHERE business_id = ?').all(auth.businessId) as Array<Record<string, unknown>>;
    repairs = db.prepare('SELECT id, status FROM repair_jobs WHERE business_id = ?').all(auth.businessId) as Array<Record<string, unknown>>;
    appointments = db.prepare('SELECT id, appointment_type, status, appointment_date FROM service_appointments WHERE business_id = ?').all(auth.businessId) as Array<Record<string, unknown>>;
  }

  const eligibleSales = sales.filter((s) => s.status !== 'returned');
  const netSaleAmount = (s: Record<string, unknown>) =>
    Math.max(0, toNum(s.total_amount) - toNum(s.refund_amount));

  const todaySales = eligibleSales.filter((s) => String(s.sale_date) === today);
  const todayRevenue = todaySales.reduce((acc, s) => acc + netSaleAmount(s), 0);
  const todayExpenses = expenses
    .filter((e) => String(e.expense_date) === today)
    .reduce((acc, e) => acc + toNum(e.amount), 0);
  const todayCollected = payments
    .filter((p) => p.direction === 'inflow' && String(p.payment_date) === today)
    .reduce((acc, p) => acc + toNum(p.amount), 0);

  const monthSales = eligibleSales.filter((s) => String(s.sale_date) >= monthStart && String(s.sale_date) <= today);
  const monthSaleIds = new Set(monthSales.map((s) => String(s.id)));
  const monthRevenue = monthSales.reduce((acc, s) => acc + netSaleAmount(s), 0);
  const monthExpenses = expenses
    .filter((e) => String(e.expense_date) >= monthStart && String(e.expense_date) <= today)
    .reduce((acc, e) => acc + toNum(e.amount), 0);

  const monthCogs = saleItems
    .filter((si) => monthSaleIds.has(String(si.sale_id)))
    .reduce((acc, si) => acc + toNum(si.unit_cost) * toNum(si.quantity), 0);
  const grossProfit = monthRevenue - monthCogs;
  const netProfit = grossProfit - monthExpenses;
  const profitMarginPercent = monthRevenue > 0 ? Number(((netProfit / monthRevenue) * 100).toFixed(1)) : 0;
  const avgOrderValue = monthSales.length > 0 ? Number((monthRevenue / monthSales.length).toFixed(2)) : 0;

  const lastMonthSales = eligibleSales.filter(
    (s) => String(s.sale_date) >= lastMonthStart && String(s.sale_date) <= lastMonthEnd
  );
  const lastMonthRevenue = lastMonthSales.reduce((acc, s) => acc + netSaleAmount(s), 0);
  const lastMonthExpenses = expenses
    .filter((e) => String(e.expense_date) >= lastMonthStart && String(e.expense_date) <= lastMonthEnd)
    .reduce((acc, e) => acc + toNum(e.amount), 0);

  const revenueTrendPercent =
    lastMonthRevenue > 0 ? Number((((monthRevenue - lastMonthRevenue) / lastMonthRevenue) * 100).toFixed(1)) : null;

  // 30-day revenue forecast from last 30 days daily run rate
  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const last30Revenue = eligibleSales
    .filter((s) => String(s.sale_date) >= thirtyDaysAgo)
    .reduce((acc, s) => acc + netSaleAmount(s), 0);
  const forecastNext30DaysRevenue = Number(last30Revenue.toFixed(2));

  // Product profitability
  const validSaleIds = new Set(eligibleSales.map((s) => String(s.id)));
  const productProfitMap = new Map<string, { name: string; unitsSold: number; revenue: number; estimatedProfit: number }>();
  for (const si of saleItems) {
    if (!validSaleIds.has(String(si.sale_id))) continue;
    const key = String(si.description || 'Item');
    const qty = toNum(si.quantity);
    const rev = toNum(si.line_total);
    const cost = toNum(si.unit_cost) * qty;
    const entry = productProfitMap.get(key) || { name: key, unitsSold: 0, revenue: 0, estimatedProfit: 0 };
    entry.unitsSold += qty;
    entry.revenue += rev;
    entry.estimatedProfit += rev - cost;
    productProfitMap.set(key, entry);
  }
  const topProfitProducts = Array.from(productProfitMap.values())
    .sort((a, b) => b.estimatedProfit - a.estimatedProfit)
    .slice(0, 8);

  // Low stock products
  const lowStockProducts = products
    .filter((p) => Number(p.track_stock ?? 1) !== 0 && toNum(p.current_stock) <= toNum(p.min_stock_level))
    .map((p) => ({
      name: String(p.name),
      sku: String(p.sku),
      currentStock: toNum(p.current_stock),
      minStockLevel: toNum(p.min_stock_level),
    }))
    .sort((a, b) => a.currentStock - b.currentStock)
    .slice(0, 12);

  // Biggest expenses
  const expMap = new Map<string, { category: string; totalAmount: number; count: number }>();
  for (const e of expenses) {
    const cat = String(e.category || 'General');
    const cur = expMap.get(cat) || { category: cat, totalAmount: 0, count: 0 };
    cur.totalAmount += toNum(e.amount);
    cur.count += 1;
    expMap.set(cat, cur);
  }
  const biggestExpenses = Array.from(expMap.values())
    .sort((a, b) => b.totalAmount - a.totalAmount)
    .slice(0, 8);

  // Outstanding customers
  const custMap = new Map(customers.map((c) => [String(c.id), c]));
  const custOutMap = new Map<string, { name: string; phone: string; outstandingBalance: number; overdueAmount: number }>();
  let totalOutstandingBalance = 0;
  for (const r of receivables) {
    const bal = Math.max(0, toNum(r.original_amount) - toNum(r.amount_paid));
    if (bal <= 0) continue;
    totalOutstandingBalance += bal;
    const cid = String(r.customer_id);
    const c = custMap.get(cid);
    const cur = custOutMap.get(cid) || {
      name: String(c?.name || 'Customer'),
      phone: String(c?.phone || ''),
      outstandingBalance: 0,
      overdueAmount: 0,
    };
    cur.outstandingBalance += bal;
    if (String(r.due_date) < today) {
      cur.overdueAmount += bal;
    }
    custOutMap.set(cid, cur);
  }
  const outstandingCustomers = Array.from(custOutMap.values())
    .sort((a, b) => b.outstandingBalance - a.outstandingBalance)
    .slice(0, 10);

  // Unusual transaction detection (> 2.2x average expense or sale)
  const unusualAlerts: GroundedBusinessSnapshot['unusualAlerts'] = [];
  if (expenses.length >= 3) {
    const avgExp = expenses.reduce((s, e) => s + toNum(e.amount), 0) / expenses.length;
    for (const e of expenses) {
      const amt = toNum(e.amount);
      if (amt > avgExp * 2.2) {
        unusualAlerts.push({
          type: 'expense_spike',
          title: `Unusual expense in ${String(e.category)}`,
          detail: `${fmtCurrency(amt, currency)} is ${(amt / avgExp).toFixed(1)}× higher than your average expense (${fmtCurrency(avgExp, currency)}).`,
          amount: amt,
          date: String(e.expense_date),
        });
      }
    }
  }

  const pendingRepairs = repairs.filter((r) => !['delivered', 'cancelled'].includes(String(r.status))).length;
  const readyRepairs = repairs.filter((r) => r.status === 'ready').length;
  const upcomingAppointments = appointments.filter(
    (a) => String(a.appointment_date) >= today && ['pending', 'confirmed', 'rescheduled'].includes(String(a.status))
  ).length;
  const upcomingVideoCalls = appointments.filter(
    (a) =>
      a.appointment_type === 'video_consultation' &&
      String(a.appointment_date) >= today &&
      ['pending', 'confirmed', 'rescheduled', 'in_progress'].includes(String(a.status))
  ).length;

  const recommendations: string[] = [];
  if (outstandingCustomers.length > 0) {
    const topDebtor = outstandingCustomers[0];
    recommendations.push(
      `Follow up on ${fmtCurrency(totalOutstandingBalance, currency)} in customer receivables (highest balance: ${topDebtor.name} owes ${fmtCurrency(topDebtor.outstandingBalance, currency)}).`
    );
  }
  if (lowStockProducts.length > 0) {
    recommendations.push(
      `Restock ${lowStockProducts.length} low-stock item(s), starting with ${lowStockProducts[0].name} (${lowStockProducts[0].currentStock} left).`
    );
  }
  if (biggestExpenses.length > 0 && monthRevenue > 0 && monthExpenses / monthRevenue > 0.35) {
    recommendations.push(
      `Operating expenses are ${((monthExpenses / monthRevenue) * 100).toFixed(0)}% of monthly revenue. Review "${biggestExpenses[0].category}" (${fmtCurrency(biggestExpenses[0].totalAmount, currency)}).`
    );
  }
  if (topProfitProducts.length > 0) {
    recommendations.push(
      `Focus display and promotions on top-margin item "${topProfitProducts[0].name}" (generated ${fmtCurrency(topProfitProducts[0].estimatedProfit, currency)} estimated profit).`
    );
  }
  if (readyRepairs > 0) {
    recommendations.push(
      `Contact customers for ${readyRepairs} repair job(s) marked Ready for Delivery to collect pending service balances.`
    );
  }
  if (recommendations.length === 0) {
    recommendations.push(
      'Record daily sales, purchase costs, and expenses consistently to unlock deeper profit margin and forecasting insights.'
    );
  }

  return {
    businessName,
    currency,
    generatedAt: now.toISOString(),
    timePeriods: { today, monthStart, lastMonthStart, lastMonthEnd },
    today: {
      salesRevenue: Number(todayRevenue.toFixed(2)),
      salesCount: todaySales.length,
      expenses: Number(todayExpenses.toFixed(2)),
      paymentsCollected: Number(todayCollected.toFixed(2)),
    },
    thisMonth: {
      revenue: Number(monthRevenue.toFixed(2)),
      cogs: Number(monthCogs.toFixed(2)),
      grossProfit: Number(grossProfit.toFixed(2)),
      expenses: Number(monthExpenses.toFixed(2)),
      netProfit: Number(netProfit.toFixed(2)),
      profitMarginPercent,
      salesCount: monthSales.length,
      avgOrderValue,
    },
    lastMonth: {
      revenue: Number(lastMonthRevenue.toFixed(2)),
      expenses: Number(lastMonthExpenses.toFixed(2)),
      salesCount: lastMonthSales.length,
    },
    revenueTrendPercent,
    forecastNext30DaysRevenue,
    topProfitProducts,
    lowStockProducts,
    biggestExpenses,
    outstandingCustomers,
    totalOutstandingBalance: Number(totalOutstandingBalance.toFixed(2)),
    repairsAndAppointments: {
      pendingRepairs,
      readyRepairs,
      upcomingAppointments,
      upcomingVideoCalls,
    },
    unusualAlerts: unusualAlerts.slice(0, 5),
    recommendations,
    dataSources: ['sales', 'sale_items', 'expenses', 'products', 'customers', 'receivables', 'payments', 'repair_jobs', 'service_appointments'],
  };
}

function buildDeterministicAnswer(question: string, snap: GroundedBusinessSnapshot): {
  answer: string;
  timePeriod: string;
  sourcesUsed: string[];
  highlights: Array<{ label: string; value: string }>;
} {
  const q = question.toLowerCase();
  const c = snap.currency;

  if (q.includes('today')) {
    return {
      answer: `Today (${snap.timePeriods.today}), ${snap.businessName} recorded ${snap.today.salesCount} sale(s) totaling ${fmtCurrency(snap.today.salesRevenue, c)}, collected ${fmtCurrency(snap.today.paymentsCollected, c)} in incoming payments, and logged ${fmtCurrency(snap.today.expenses, c)} in expenses.`,
      timePeriod: snap.timePeriods.today,
      sourcesUsed: ['sales', 'payments', 'expenses'],
      highlights: [
        { label: "Today's Sales", value: fmtCurrency(snap.today.salesRevenue, c) },
        { label: 'Orders Today', value: String(snap.today.salesCount) },
        { label: 'Payments Collected', value: fmtCurrency(snap.today.paymentsCollected, c) },
        { label: "Today's Expenses", value: fmtCurrency(snap.today.expenses, c) },
      ],
    };
  }

  if (q.includes('highest profit') || q.includes('top product') || q.includes('best selling') || q.includes('most profit')) {
    if (snap.topProfitProducts.length === 0) {
      return {
        answer: 'No eligible sales line items with product records have been recorded yet. Once sales are recorded, Folio calculates exact product-level profit from recorded selling prices and purchase costs.',
        timePeriod: `All recorded sales through ${snap.timePeriods.today}`,
        sourcesUsed: ['sales', 'sale_items'],
        highlights: [],
      };
    }
    const lines = snap.topProfitProducts
      .slice(0, 5)
      .map(
        (p, idx) =>
          `${idx + 1}. ${p.name}: ${fmtCurrency(p.estimatedProfit, c)} profit (${p.unitsSold} sold, ${fmtCurrency(p.revenue, c)} revenue)`
      );
    return {
      answer: `Your highest-profit products based on recorded sales and unit costs are:\n${lines.join('\n')}`,
      timePeriod: `All recorded sales through ${snap.timePeriods.today}`,
      sourcesUsed: ['sales', 'sale_items'],
      highlights: snap.topProfitProducts.slice(0, 4).map((p) => ({
        label: p.name,
        value: fmtCurrency(p.estimatedProfit, c),
      })),
    };
  }

  if (q.includes('low') || q.includes('stock') || q.includes('inventory') || q.includes('restock')) {
    if (snap.lowStockProducts.length === 0) {
      return {
        answer: 'Good news — none of your tracked products are currently at or below their minimum stock alert threshold.',
        timePeriod: `Live inventory as of ${snap.timePeriods.today}`,
        sourcesUsed: ['products'],
        highlights: [{ label: 'Low Stock Items', value: '0' }],
      };
    }
    const lines = snap.lowStockProducts
      .slice(0, 6)
      .map((p) => `• ${p.name} (${p.sku}): ${p.currentStock} left (minimum: ${p.minStockLevel})`);
    return {
      answer: `${snap.lowStockProducts.length} product(s) are currently running low and need restocking:\n${lines.join('\n')}`,
      timePeriod: `Live inventory as of ${snap.timePeriods.today}`,
      sourcesUsed: ['products'],
      highlights: snap.lowStockProducts.slice(0, 4).map((p) => ({
        label: p.name,
        value: `${p.currentStock} / min ${p.minStockLevel}`,
      })),
    };
  }

  if (q.includes('expense') || q.includes('spending') || q.includes('cost')) {
    if (snap.biggestExpenses.length === 0) {
      return {
        answer: 'No operating expenses have been recorded yet for this business.',
        timePeriod: `Through ${snap.timePeriods.today}`,
        sourcesUsed: ['expenses'],
        highlights: [{ label: 'This Month Expenses', value: fmtCurrency(0, c) }],
      };
    }
    const lines = snap.biggestExpenses
      .slice(0, 5)
      .map((e, idx) => `${idx + 1}. ${e.category}: ${fmtCurrency(e.totalAmount, c)} (${e.count} entries)`);
    return {
      answer: `Your biggest recorded expense categories are:\n${lines.join('\n')}\nThis month's total recorded expenses are ${fmtCurrency(snap.thisMonth.expenses, c)} (last month: ${fmtCurrency(snap.lastMonth.expenses, c)}).`,
      timePeriod: `${snap.timePeriods.monthStart} to ${snap.timePeriods.today} & cumulative categories`,
      sourcesUsed: ['expenses'],
      highlights: snap.biggestExpenses.slice(0, 4).map((e) => ({
        label: e.category,
        value: fmtCurrency(e.totalAmount, c),
      })),
    };
  }

  if (q.includes('outstanding') || q.includes('udhaar') || q.includes('due') || q.includes('receivable') || q.includes('owe')) {
    if (snap.outstandingCustomers.length === 0) {
      return {
        answer: 'There are currently no customers with open outstanding balances. All recorded receivables are settled.',
        timePeriod: `As of ${snap.timePeriods.today}`,
        sourcesUsed: ['customers', 'receivables'],
        highlights: [{ label: 'Total Outstanding', value: fmtCurrency(0, c) }],
      };
    }
    const lines = snap.outstandingCustomers
      .slice(0, 6)
      .map(
        (cust) =>
          `• ${cust.name} (${cust.phone || 'no phone'}): ${fmtCurrency(cust.outstandingBalance, c)} due${cust.overdueAmount > 0 ? ` (${fmtCurrency(cust.overdueAmount, c)} overdue)` : ''}`
      );
    return {
      answer: `Total outstanding customer balance is ${fmtCurrency(snap.totalOutstandingBalance, c)} across ${snap.outstandingCustomers.length} customer(s):\n${lines.join('\n')}`,
      timePeriod: `As of ${snap.timePeriods.today}`,
      sourcesUsed: ['customers', 'receivables'],
      highlights: [
        { label: 'Total Receivables', value: fmtCurrency(snap.totalOutstandingBalance, c) },
        { label: 'Customers with Dues', value: String(snap.outstandingCustomers.length) },
      ],
    };
  }

  if (q.includes('improve') || q.includes('recommend') || q.includes('advice') || q.includes('grow')) {
    return {
      answer: `Based strictly on ${snap.businessName}'s current numbers (${snap.timePeriods.monthStart} to ${snap.timePeriods.today}), here are your highest-impact actions to improve profit:\n${snap.recommendations.map((r, i) => `${i + 1}. ${r}`).join('\n')}`,
      timePeriod: `${snap.timePeriods.monthStart} to ${snap.timePeriods.today}`,
      sourcesUsed: ['sales', 'sale_items', 'expenses', 'products', 'receivables', 'repair_jobs'],
      highlights: [
        { label: 'Monthly Net Profit', value: fmtCurrency(snap.thisMonth.netProfit, c) },
        { label: 'Profit Margin', value: `${snap.thisMonth.profitMarginPercent}%` },
        { label: 'Receivables to Collect', value: fmtCurrency(snap.totalOutstandingBalance, c) },
        { label: 'Low Stock SKUs', value: String(snap.lowStockProducts.length) },
      ],
    };
  }

  if (q.includes('forecast') || q.includes('predict') || q.includes('next month')) {
    return {
      answer: `Based on your trailing 30-day actual sales run rate, projected revenue for the next 30 days is approximately ${fmtCurrency(snap.forecastNext30DaysRevenue, c)}. This projection is calculated directly from recorded non-returned sales and does not include unrecorded seasonal promotions.`,
      timePeriod: `Trailing 30 days ending ${snap.timePeriods.today}`,
      sourcesUsed: ['sales'],
      highlights: [
        { label: '30-Day Sales Forecast', value: fmtCurrency(snap.forecastNext30DaysRevenue, c) },
        { label: 'This Month Revenue', value: fmtCurrency(snap.thisMonth.revenue, c) },
        { label: 'Last Month Revenue', value: fmtCurrency(snap.lastMonth.revenue, c) },
      ],
    };
  }

  // Default: monthly business performance summary
  const trendStr =
    snap.revenueTrendPercent !== null
      ? ` (${snap.revenueTrendPercent >= 0 ? '+' : ''}${snap.revenueTrendPercent}% vs last month's ${fmtCurrency(snap.lastMonth.revenue, c)})`
      : '';
  return {
    answer: `From ${snap.timePeriods.monthStart} to ${snap.timePeriods.today}, ${snap.businessName} generated ${fmtCurrency(snap.thisMonth.revenue, c)} in revenue across ${snap.thisMonth.salesCount} sale(s)${trendStr}. Recorded COGS is ${fmtCurrency(snap.thisMonth.cogs, c)}, gross profit is ${fmtCurrency(snap.thisMonth.grossProfit, c)}, operating expenses are ${fmtCurrency(snap.thisMonth.expenses, c)}, and net profit is ${fmtCurrency(snap.thisMonth.netProfit, c)} (${snap.thisMonth.profitMarginPercent}% margin). Open customer receivables stand at ${fmtCurrency(snap.totalOutstandingBalance, c)}.`,
    timePeriod: `${snap.timePeriods.monthStart} to ${snap.timePeriods.today}`,
    sourcesUsed: ['sales', 'sale_items', 'expenses', 'receivables'],
    highlights: [
      { label: 'Month Revenue', value: fmtCurrency(snap.thisMonth.revenue, c) },
      { label: 'Month Net Profit', value: fmtCurrency(snap.thisMonth.netProfit, c) },
      { label: 'Profit Margin', value: `${snap.thisMonth.profitMarginPercent}%` },
      { label: 'Outstanding Dues', value: fmtCurrency(snap.totalOutstandingBalance, c) },
    ],
  };
}

router.get('/assistant/insights', requireAuth, requirePermission('view_analytics'), async (req: AuthedRequest, res) => {
  try {
    const snapshot = await buildGroundedSnapshot(req);
    const geminiConfigured = Boolean((process.env.GEMINI_API_KEY || '').trim());
    const structuredRecs = snapshot.recommendations.map((detail) => {
      const lower = detail.toLowerCase();
      if (lower.includes('receivable') || lower.includes('follow up')) {
        return { priority: 'high' as const, title: 'Follow Up on Pending Receivables', detail, actionPath: '/app/accounts' };
      }
      if (lower.includes('restock') || lower.includes('low stock')) {
        return { priority: 'high' as const, title: 'Restock Low-Inventory Items', detail, actionPath: '/app/inventory' };
      }
      if (lower.includes('repair')) {
        return { priority: 'medium' as const, title: 'Deliver Ready Repair Jobs', detail, actionPath: '/app/mobile/repairs' };
      }
      return { priority: 'info' as const, title: 'Keep Daily Records Current', detail, actionPath: '/app/sales' };
    });

    res.json({
      aiMode: geminiConfigured ? 'gemini_grounded' : 'deterministic_grounded',
      currency: snapshot.currency,
      period: `${snapshot.timePeriods.monthStart} to ${snapshot.timePeriods.today}`,
      summary: {
        totalRevenue: snapshot.thisMonth.revenue,
        last30Revenue: snapshot.thisMonth.revenue,
        prev30Revenue: snapshot.lastMonth.revenue,
        revenueTrendPct: snapshot.revenueTrendPercent,
        totalExpenses: snapshot.thisMonth.expenses,
        netProfit: snapshot.thisMonth.netProfit,
        outstandingReceivables: snapshot.totalOutstandingBalance,
        overdueCount: snapshot.outstandingCustomers.length,
        lowStockCount: snapshot.lowStockProducts.length,
        pendingRepairs: snapshot.repairsAndAppointments.pendingRepairs,
        devicesInStock: 0,
        activeAppointments: snapshot.repairsAndAppointments.upcomingAppointments,
        forecast30DaySales: snapshot.forecastNext30DaysRevenue > 0 ? snapshot.forecastNext30DaysRevenue : null,
        forecastBasis:
          snapshot.forecastNext30DaysRevenue > 0
            ? 'Projected from trailing 30-day actual sales'
            : 'Record more sales to generate a 30-day forecast',
      },
      topProducts: snapshot.topProfitProducts.map((p) => ({
        name: p.name,
        units: p.unitsSold,
        revenue: p.revenue,
      })),
      unusualTransactions: snapshot.unusualAlerts.map((u) => ({
        type: u.type,
        date: snapshot.timePeriods.today,
        reference: u.title,
        amount: 0,
        reason: u.detail,
      })),
      recommendations: structuredRecs,
      suggestedQuestions: [
        'What are my total sales and net profit this month?',
        'How much did we sell today?',
        'Which products gave the highest profit?',
        'Which customers have pending payments?',
        'What are my biggest expenses this month?',
        'Which items are running low on stock?',
        'What is my 30-day sales forecast?',
      ],
      snapshot,
      geminiConfigured,
    });
  } catch {
    res.status(500).json({ error: 'Unable to compute business intelligence insights.' });
  }
});

router.post('/assistant/ask', requireAuth, requirePermission('view_analytics'), async (req: AuthedRequest, res) => {
  const parsed = z
    .object({
      question: z.string().trim().min(2, 'Ask a business question.').max(600),
    })
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Enter a question.' });
    return;
  }

  try {
    const snapshot = await buildGroundedSnapshot(req);
    const deterministic = buildDeterministicAnswer(parsed.data.question, snapshot);
    const geminiApiKey = (process.env.GEMINI_API_KEY || '').trim();
    const disclaimer =
      'All figures are computed exclusively from your authenticated Folio business workspace records.';

    if (geminiApiKey) {
      try {
        const ai = new GoogleGenAI({
          apiKey: geminiApiKey,
          httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
        });
        const response = await ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents: `User question: ${parsed.data.question}\n\nAuthorized business data snapshot (JSON):\n${JSON.stringify(snapshot)}`,
          config: {
            systemInstruction:
              'You are the Folio Business Intelligence Assistant. Answer concisely in clear business English using ONLY the exact figures inside the provided JSON snapshot. NEVER invent or estimate any financial number not present in the JSON. Always state the exact time period and data source tables used. Keep answers crisp and actionable (under 180 words).',
          },
        });
        const text = (response.text || '').trim();
        if (text) {
          res.json({
            question: parsed.data.question,
            answer: text,
            period: deterministic.timePeriod,
            timePeriod: deterministic.timePeriod,
            aiMode: 'gemini_grounded',
            supportingMetrics: deterministic.highlights,
            highlights: deterministic.highlights,
            dataSources: deterministic.sourcesUsed,
            sourcesUsed: deterministic.sourcesUsed,
            recommendations: snapshot.recommendations,
            disclaimer,
            engine: 'grounded_gemini_4_hydrogen',
            generatedAt: snapshot.generatedAt,
          });
          return;
        }
      } catch (err) {
        console.warn('Gemini assistant fallback to deterministic grounded engine:', err instanceof Error ? err.message : err);
      }
    }

    res.json({
      question: parsed.data.question,
      ...deterministic,
      period: deterministic.timePeriod,
      aiMode: 'deterministic_grounded',
      supportingMetrics: deterministic.highlights,
      dataSources: deterministic.sourcesUsed,
      disclaimer,
      recommendations: snapshot.recommendations,
      engine: 'grounded_analytics_engine',
      generatedAt: snapshot.generatedAt,
    });
  } catch {
    res.status(500).json({ error: 'Unable to answer that business question right now.' });
  }
});

// =========================================================================
// PART B: DATA BACKUP & RECOVERY (Owner-Only, Tenant-Isolated, Non-Destructive)
// =========================================================================

const BACKUP_TABLES = [
  'customers',
  'products',
  'suppliers',
  'sales',
  'sale_items',
  'expenses',
  'receivables',
  'invoices',
  'invoice_items',
  'payments',
  'purchase_invoices',
  'purchase_items',
  'supplier_payments',
  'mobile_devices',
  'repair_jobs',
  'repair_status_logs',
  'service_appointments',
] as const;

router.get('/backup/status', requireAuth, requirePermission('manage_settings'), async (req: AuthedRequest, res) => {
  const auth = req.auth!;
  try {
    let logs: Array<Record<string, unknown>> = [];
    const counts: Record<string, number> = {};

    if (req.supabase) {
      const { data: logRows } = await req.supabase
        .from('backup_logs')
        .select('*')
        .eq('business_id', auth.businessId)
        .order('created_at', { ascending: false })
        .limit(15);
      logs = (logRows || []) as Array<Record<string, unknown>>;

      await Promise.all(
        ['customers', 'products', 'sales', 'expenses', 'receivables', 'invoices', 'mobile_devices', 'repair_jobs'].map(
          async (table) => {
            const { count } = await req.supabase!
              .from(table)
              .select('id', { count: 'exact', head: true })
              .eq('business_id', auth.businessId);
            counts[table] = count || 0;
          }
        )
      );
    } else {
      logs = db
        .prepare('SELECT * FROM backup_logs WHERE business_id = ? ORDER BY created_at DESC LIMIT 15')
        .all(auth.businessId) as Array<Record<string, unknown>>;

      for (const table of [
        'customers',
        'products',
        'sales',
        'expenses',
        'receivables',
        'invoices',
        'mobile_devices',
        'repair_jobs',
        'service_appointments',
      ]) {
        const row = db
          .prepare(`SELECT COUNT(*) AS cnt FROM ${table} WHERE business_id = ?`)
          .get(auth.businessId) as { cnt: number };
        counts[table] = Number(row?.cnt || 0);
      }
    }

    res.json({
      businessId: auth.businessId,
      databaseRuntime: req.supabase ? 'supabase_postgresql' : 'sqlite_local',
      canRestore: auth.role === 'owner',
      liveRecordCounts: counts,
      counts: {
        customers: counts.customers || 0,
        products: counts.products || 0,
        sales: counts.sales || 0,
        expenses: counts.expenses || 0,
        receivables: counts.receivables || 0,
        invoices: counts.invoices || 0,
        mobileDevices: counts.mobile_devices || 0,
        repairJobs: counts.repair_jobs || 0,
        appointments: counts.service_appointments || 0,
      },
      lastBackupAt: logs.find((l) => l.action === 'export')?.created_at || null,
      history: logs,
      logs: logs.map((l) => {
        const parsedCounts = parseJsonField<Record<string, number>>(l.record_counts_json, {});
        const totalRecords = Object.values(parsedCounts).reduce<number>((sum, n) => sum + Number(n || 0), 0);
        return {
          id: String(l.id),
          action: (l.action === 'restore' ? 'restore' : 'export') as 'export' | 'restore',
          status: (l.status === 'failed' ? 'failed' : 'completed') as 'completed' | 'failed',
          record_count: totalRecords,
          size_bytes: 0,
          checksum_sha256: String(l.checksum || ''),
          notes: String(l.notes || ''),
          created_at: String(l.created_at || ''),
        };
      }),
    });
  } catch {
    res.status(500).json({ error: 'Unable to load backup status.' });
  }
});

router.get('/backup/export', requireAuth, requirePermission('manage_settings'), async (req: AuthedRequest, res) => {
  const auth = req.auth!;
  if (auth.role !== 'owner') {
    res.status(403).json({ error: 'Only the Business Owner can export full workspace backups.' });
    return;
  }

  try {
    const exportedData: Record<string, Array<Record<string, unknown>>> = {};
    const counts: Record<string, number> = {};

    if (req.supabase) {
      for (const table of BACKUP_TABLES) {
        const { data, error } = await req.supabase.from(table).select('*').eq('business_id', auth.businessId);
        exportedData[table] = error ? [] : ((data || []) as Array<Record<string, unknown>>);
        counts[table] = exportedData[table].length;
      }
    } else {
      for (const table of BACKUP_TABLES) {
        const rows = db.prepare(`SELECT * FROM ${table} WHERE business_id = ?`).all(auth.businessId) as Array<
          Record<string, unknown>
        >;
        exportedData[table] = rows;
        counts[table] = rows.length;
      }
    }

    const serializedData = JSON.stringify(exportedData);
    const checksum = crypto.createHash('sha256').update(serializedData).digest('hex');
    const createdAt = new Date().toISOString();

    const bundle = {
      schemaVersion: 'folio-backup-v1',
      product: 'Folio',
      businessId: auth.businessId,
      exportedBy: auth.email,
      createdAt,
      checksum,
      recordCounts: counts,
      data: exportedData,
    };

    if (req.supabase) {
      await req.supabase.from('backup_logs').insert({
        id: generateId(),
        business_id: auth.businessId,
        action: 'export',
        status: 'completed',
        record_counts_json: counts,
        checksum,
        notes: 'Full owner-authorized JSON workspace backup exported.',
        performed_by: auth.userId,
        created_at: createdAt,
      });
    } else {
      db.prepare(
        `INSERT INTO backup_logs (id, business_id, action, status, record_counts_json, checksum, notes, performed_by, created_at)
         VALUES (?, ?, 'export', 'completed', ?, ?, ?, ?, ?)`
      ).run(
        generateId(),
        auth.businessId,
        JSON.stringify(counts),
        checksum,
        'Full owner-authorized JSON workspace backup exported.',
        auth.userId,
        createdAt
      );
    }

    recordAuditLog({
      businessId: auth.businessId,
      userId: auth.userId,
      action: 'backup.exported',
      entityType: 'business',
      entityId: auth.businessId,
      details: { checksum, recordCounts: counts },
      ipAddress: getClientIp(req),
      supabase: req.supabase,
    });

    res.json(bundle);
  } catch {
    res.status(500).json({ error: 'Unable to generate workspace backup right now.' });
  }
});

// Owner-only, password-verified, non-destructive merge restore (NEVER deletes existing data!)
const restoreSchema = z.object({
  password: z.string().min(1, 'Enter your owner password to authorize restore.'),
  backup: z.object({
    schemaVersion: z.literal('folio-backup-v1'),
    checksum: z.string().min(32),
    data: z.record(z.string(), z.array(z.record(z.string(), z.unknown()))),
  }),
});

router.post('/backup/restore', requireAuth, requirePermission('manage_settings'), async (req: AuthedRequest, res) => {
  const auth = req.auth!;
  if (auth.role !== 'owner') {
    res.status(403).json({ error: 'Only the Business Owner can restore workspace backups.' });
    return;
  }

  const parsed = restoreSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid backup file structure.' });
    return;
  }

  const { password, backup } = parsed.data;
  const computedChecksum = crypto.createHash('sha256').update(JSON.stringify(backup.data)).digest('hex');
  if (computedChecksum !== backup.checksum) {
    res.status(400).json({
      error: 'Backup integrity verification failed: file checksum does not match its contents. Restore aborted.',
    });
    return;
  }

  // Verify owner password before restoring
  if (isSupabasePrimaryActive()) {
    const anon = createAnonSupabaseClient();
    const { error: pwErr } = await anon.auth.signInWithPassword({ email: auth.email, password });
    if (pwErr) {
      res.status(403).json({ error: 'Incorrect owner password. Restore authorization denied.' });
      return;
    }
  } else {
    const userRow = db
      .prepare('SELECT password_hash, password_salt FROM users WHERE id = ?')
      .get(auth.userId) as { password_hash: string; password_salt: string } | undefined;
    if (!userRow || !verifyPassword(password, userRow.password_hash, userRow.password_salt)) {
      res.status(403).json({ error: 'Incorrect owner password. Restore authorization denied.' });
      return;
    }
  }

  const restoredCounts: Record<string, number> = {
    customers: 0,
    products: 0,
    suppliers: 0,
    expenses: 0,
  };
  const now = new Date().toISOString();

  try {
    // Non-destructive merge restore for core entities strictly scoped to auth.businessId
    const safeCustomers = (backup.data.customers || []).slice(0, 5000);
    const safeProducts = (backup.data.products || []).slice(0, 5000);
    const safeSuppliers = (backup.data.suppliers || []).slice(0, 2000);

    if (req.supabase) {
      if (safeCustomers.length > 0) {
        const rows = safeCustomers.map((c) => ({
          id: String(c.id || generateId()),
          business_id: auth.businessId,
          name: String(c.name || 'Customer'),
          phone: String(c.phone || ''),
          email: String(c.email || ''),
          address: String(c.address || ''),
          region: String(c.region || ''),
          notes: String(c.notes || ''),
          created_at: String(c.created_at || now),
          updated_at: now,
        }));
        const { error } = await req.supabase.from('customers').upsert(rows, { onConflict: 'id', ignoreDuplicates: true });
        if (!error) restoredCounts.customers = rows.length;
      }

      if (safeProducts.length > 0) {
        const rows = safeProducts.map((p) => ({
          id: String(p.id || generateId()),
          business_id: auth.businessId,
          name: String(p.name || 'Product'),
          sku: String(p.sku || `SKU-${generateId().slice(0, 6)}`),
          category: String(p.category || 'General'),
          purchase_cost: p.purchase_cost !== null && p.purchase_cost !== undefined ? toNum(p.purchase_cost) : null,
          selling_price: Math.max(0, toNum(p.selling_price)),
          current_stock: Math.max(0, Math.round(toNum(p.current_stock))),
          min_stock_level: Math.max(0, Math.round(toNum(p.min_stock_level, 5))),
          unit: String(p.unit || 'pcs'),
          created_at: String(p.created_at || now),
          updated_at: now,
        }));
        const { error } = await req.supabase.from('products').upsert(rows, { onConflict: 'id', ignoreDuplicates: true });
        if (!error) restoredCounts.products = rows.length;
      }

      if (safeSuppliers.length > 0) {
        const rows = safeSuppliers.map((s) => ({
          id: String(s.id || generateId()),
          business_id: auth.businessId,
          name: String(s.name || 'Supplier'),
          contact_person: String(s.contact_person || ''),
          phone: String(s.phone || ''),
          email: String(s.email || ''),
          gstin: String(s.gstin || ''),
          address: String(s.address || ''),
          notes: String(s.notes || ''),
          created_at: String(s.created_at || now),
          updated_at: now,
        }));
        const { error } = await req.supabase.from('suppliers').upsert(rows, { onConflict: 'id', ignoreDuplicates: true });
        if (!error) restoredCounts.suppliers = rows.length;
      }

      await req.supabase.from('backup_logs').insert({
        id: generateId(),
        business_id: auth.businessId,
        action: 'restore',
        status: 'completed',
        record_counts_json: restoredCounts,
        checksum: backup.checksum,
        notes: 'Non-destructive merge restore verified with owner password & SHA-256 checksum.',
        performed_by: auth.userId,
        created_at: now,
      });
    } else {
      runTransaction(() => {
        for (const c of safeCustomers) {
          const r = db
            .prepare(
              `INSERT OR IGNORE INTO customers (id, business_id, name, phone, email, address, region, notes, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
              String(c.id || generateId()),
              auth.businessId,
              String(c.name || 'Customer'),
              String(c.phone || ''),
              String(c.email || ''),
              String(c.address || ''),
              String(c.region || ''),
              String(c.notes || ''),
              String(c.created_at || now),
              now
            );
          if (r.changes > 0) restoredCounts.customers += 1;
        }

        for (const p of safeProducts) {
          const r = db
            .prepare(
              `INSERT OR IGNORE INTO products (id, business_id, name, sku, category, purchase_cost, selling_price, current_stock, min_stock_level, unit, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
              String(p.id || generateId()),
              auth.businessId,
              String(p.name || 'Product'),
              String(p.sku || `SKU-${generateId().slice(0, 6)}`),
              String(p.category || 'General'),
              p.purchase_cost !== null && p.purchase_cost !== undefined ? toNum(p.purchase_cost) : null,
              Math.max(0, toNum(p.selling_price)),
              Math.max(0, Math.round(toNum(p.current_stock))),
              Math.max(0, Math.round(toNum(p.min_stock_level, 5))),
              String(p.unit || 'pcs'),
              String(p.created_at || now),
              now
            );
          if (r.changes > 0) restoredCounts.products += 1;
        }

        for (const s of safeSuppliers) {
          const r = db
            .prepare(
              `INSERT OR IGNORE INTO suppliers (id, business_id, name, contact_person, phone, email, gstin, address, notes, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
              String(s.id || generateId()),
              auth.businessId,
              String(s.name || 'Supplier'),
              String(s.contact_person || ''),
              String(s.phone || ''),
              String(s.email || ''),
              String(s.gstin || ''),
              String(s.address || ''),
              String(s.notes || ''),
              String(s.created_at || now),
              now
            );
          if (r.changes > 0) restoredCounts.suppliers += 1;
        }

        db.prepare(
          `INSERT INTO backup_logs (id, business_id, action, status, record_counts_json, checksum, notes, performed_by, created_at)
           VALUES (?, ?, 'restore', 'completed', ?, ?, ?, ?, ?)`
        ).run(
          generateId(),
          auth.businessId,
          JSON.stringify(restoredCounts),
          backup.checksum,
          'Non-destructive merge restore verified with owner password & SHA-256 checksum.',
          auth.userId,
          now
        );
      });
    }

    recordAuditLog({
      businessId: auth.businessId,
      userId: auth.userId,
      action: 'backup.restored',
      entityType: 'business',
      entityId: auth.businessId,
      details: { restoredCounts, checksum: backup.checksum },
      ipAddress: getClientIp(req),
      supabase: req.supabase,
    });

    res.json({
      restored: true,
      restoredCounts,
      message: 'Backup verified and safely merged into your business workspace without overwriting existing records.',
    });
  } catch {
    res.status(500).json({ error: 'Restore failed due to a database error. Existing records remain untouched.' });
  }
});

// =========================================================================
// PART C: INVENTORY LOCATION TRANSFER + ADDITIONAL SECTION 15 REPORTS
// =========================================================================

const transferSchema = z.object({
  productId: z.string().min(1),
  toLocation: z.string().trim().min(1, 'Enter the destination stock location.').max(100),
  quantity: z.coerce.number().int().min(1),
  reason: z.string().trim().max(240).optional().default('Stock location transfer'),
});

router.post('/inventory/transfer', requireAuth, requirePermission('manage_inventory'), async (req: AuthedRequest, res) => {
  const parsed = transferSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid stock transfer input.' });
    return;
  }

  const auth = req.auth!;
  const d = parsed.data;
  const now = new Date().toISOString();

  if (req.supabase) {
    const { data: prod } = await req.supabase
      .from('products')
      .select('id, name, current_stock, stock_location')
      .eq('id', d.productId)
      .eq('business_id', auth.businessId)
      .maybeSingle();
    if (!prod) {
      res.status(404).json({ error: 'Product not found.' });
      return;
    }
    const stock = toNum(prod.current_stock);
    if (d.quantity > stock) {
      res.status(400).json({ error: `Cannot transfer ${d.quantity} units; only ${stock} currently in stock.` });
      return;
    }
    const fromLocation = String(prod.stock_location || 'Main Store');
    await req.supabase
      .from('products')
      .update({ stock_location: d.toLocation, updated_at: now })
      .eq('id', d.productId)
      .eq('business_id', auth.businessId);

    await req.supabase.from('stock_movements').insert({
      id: generateId(),
      business_id: auth.businessId,
      product_id: d.productId,
      movement_type: 'adjustment',
      quantity_delta: 0,
      balance_after: stock,
      reference_type: 'transfer',
      reference_id: d.productId,
      reason: `Transferred ${d.quantity} unit(s) from "${fromLocation}" to "${d.toLocation}" (${d.reason})`,
      performed_by: auth.userId,
      created_at: now,
    });

    res.json({ transferred: true, fromLocation, toLocation: d.toLocation, quantity: d.quantity });
    return;
  }

  const prod = db
    .prepare('SELECT id, name, current_stock, stock_location FROM products WHERE id = ? AND business_id = ?')
    .get(d.productId, auth.businessId) as
    | { id: string; name: string; current_stock: number; stock_location: string }
    | undefined;
  if (!prod) {
    res.status(404).json({ error: 'Product not found.' });
    return;
  }
  if (d.quantity > prod.current_stock) {
    res.status(400).json({ error: `Cannot transfer ${d.quantity} units; only ${prod.current_stock} currently in stock.` });
    return;
  }
  const fromLocation = prod.stock_location || 'Main Store';
  runTransaction(() => {
    db.prepare('UPDATE products SET stock_location = ?, updated_at = ? WHERE id = ? AND business_id = ?').run(
      d.toLocation,
      now,
      d.productId,
      auth.businessId
    );
    db.prepare(
      `INSERT INTO stock_movements (id, business_id, product_id, movement_type, quantity_delta, balance_after, reference_type, reference_id, reason, performed_by, created_at)
       VALUES (?, ?, ?, 'adjustment', 0, ?, 'transfer', ?, ?, ?, ?)`
    ).run(
      generateId(),
      auth.businessId,
      d.productId,
      prod.current_stock,
      d.productId,
      `Transferred ${d.quantity} unit(s) from "${fromLocation}" to "${d.toLocation}" (${d.reason})`,
      auth.userId,
      now
    );
  });

  res.json({ transferred: true, fromLocation, toLocation: d.toLocation, quantity: d.quantity });
});

// Additional Pre-Publishing Reports: appointments, video-consultations, business-performance
router.get('/reports-extra/:type', requireAuth, requirePermission('export_reports'), async (req: AuthedRequest, res) => {
  const auth = req.auth!;
  const type = String(req.params.type);
  const today = new Date().toISOString().slice(0, 10);
  const from = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.from || ''))
    ? String(req.query.from)
    : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const to = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.to || '')) ? String(req.query.to) : today;

  if (type === 'appointments' || type === 'video-consultations') {
    const filterType = type === 'video-consultations' ? 'video_consultation' : null;
    let rows: Array<Record<string, unknown>> = [];
    if (req.supabase) {
      let q = req.supabase
        .from('service_appointments')
        .select('*')
        .eq('business_id', auth.businessId)
        .gte('appointment_date', from)
        .lte('appointment_date', to)
        .order('appointment_date', { ascending: false });
      if (filterType) q = q.eq('appointment_type', filterType);
      const { data } = await q;
      rows = (data || []) as Array<Record<string, unknown>>;
    } else {
      rows = filterType
        ? (db
            .prepare(
              `SELECT * FROM service_appointments WHERE business_id = ? AND appointment_type = ? AND appointment_date BETWEEN ? AND ? ORDER BY appointment_date DESC`
            )
            .all(auth.businessId, filterType, from, to) as Array<Record<string, unknown>>)
        : (db
            .prepare(
              `SELECT * FROM service_appointments WHERE business_id = ? AND appointment_date BETWEEN ? AND ? ORDER BY appointment_date DESC`
            )
            .all(auth.businessId, from, to) as Array<Record<string, unknown>>);
    }

    res.json({
      type,
      title: type === 'video-consultations' ? 'Video Consultation Report' : 'Service Appointment Report',
      from,
      to,
      columns: [
        'appointment_code',
        'appointment_type',
        'appointment_date',
        'time_slot',
        'customer_name',
        'customer_phone',
        'device',
        'problem_category',
        'status',
        'estimated_cost',
        'estimate_status',
        'recommendation',
      ],
      rows: rows.map((r) => ({
        appointment_code: r.appointment_code,
        appointment_type: r.appointment_type,
        appointment_date: r.appointment_date,
        time_slot: r.time_slot,
        customer_name: r.customer_name,
        customer_phone: r.customer_phone,
        device: `${r.device_brand || ''} ${r.device_model || ''}`.trim(),
        problem_category: r.problem_category,
        status: r.status,
        estimated_cost: toNum(r.estimated_cost),
        estimate_status: r.estimate_status,
        recommendation: r.recommendation || '—',
      })),
      generatedAt: new Date().toISOString(),
    });
    return;
  }

  if (type === 'business-performance') {
    const snap = await buildGroundedSnapshot(req);
    res.json({
      type,
      title: 'Business Performance Summary Report',
      from,
      to,
      columns: ['metric', 'value', 'notes'],
      rows: [
        { metric: 'This Month Revenue', value: snap.thisMonth.revenue, notes: `${snap.thisMonth.salesCount} completed orders` },
        { metric: 'Cost of Goods Sold (COGS)', value: snap.thisMonth.cogs, notes: 'Recorded unit cost of sold items' },
        { metric: 'Gross Profit', value: snap.thisMonth.grossProfit, notes: 'Revenue minus COGS' },
        { metric: 'Operating Expenses', value: snap.thisMonth.expenses, notes: `${snap.timePeriods.monthStart} to ${snap.timePeriods.today}` },
        { metric: 'Net Profit', value: snap.thisMonth.netProfit, notes: `Profit margin: ${snap.thisMonth.profitMarginPercent}%` },
        { metric: 'Average Order Value', value: snap.thisMonth.avgOrderValue, notes: 'Zero-denominator safe' },
        { metric: '30-Day Revenue Forecast', value: snap.forecastNext30DaysRevenue, notes: 'Based on trailing 30-day actual sales' },
        { metric: 'Total Customer Receivables', value: snap.totalOutstandingBalance, notes: `${snap.outstandingCustomers.length} customer(s) with open balance` },
        { metric: 'Pending Repair Jobs', value: snap.repairsAndAppointments.pendingRepairs, notes: `${snap.repairsAndAppointments.readyRepairs} ready for delivery` },
        { metric: 'Low Stock Products', value: snap.lowStockProducts.length, notes: 'At or below minimum stock level' },
      ],
      generatedAt: snap.generatedAt,
    });
    return;
  }

  res.status(404).json({ error: 'Unknown report type.' });
});

export default router;
