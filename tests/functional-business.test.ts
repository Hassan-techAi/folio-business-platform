import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as XLSX from 'xlsx';

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-functional-test-'));
process.env.FOLIO_DB_PATH = path.join(testDir, 'folio-functional.db');
process.env.FOLIO_PRIVATE_STORAGE = path.join(testDir, 'private_uploads');
process.env.NODE_ENV = 'test';
delete process.env.SMS_PROVIDER;
delete process.env.SMS_API_KEY;
delete process.env.SMS_LIVE_APPROVED;
delete process.env.SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
delete process.env.SUPABASE_ANON_KEY;
delete process.env.SMTP_HOST;
delete process.env.SMTP_USER;
delete process.env.SMTP_PASS;

let server: Server;
let baseUrl = '';
let dbRef: typeof import('../server/db.ts').db;
let clearRateLimitsRef: typeof import('../server/securityControls.ts').clearRateLimits;

async function api(
  endpoint: string,
  options: {
    method?: string;
    token?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {}
) {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(options.headers || {}),
  };
  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(`${baseUrl}${endpoint}`, {
    method: options.method || 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text);
  } catch {
    // non-JSON
  }
  return { status: res.status, headers: res.headers, text, json };
}

async function registerAndLogin(params: {
  fullName: string;
  email: string;
  password: string;
  businessName: string;
}) {
  clearRateLimitsRef();
  const reg = await api('/api/auth/register', {
    method: 'POST',
    body: {
      fullName: params.fullName,
      email: params.email,
      password: params.password,
      confirmPassword: params.password,
      businessName: params.businessName,
      businessType: 'Retail Shop',
      country: 'India',
      currency: 'INR',
      termsAccepted: true,
    },
  });
  assert.equal(reg.status, 201, `Registration failed: ${reg.text}`);
  const preview = reg.json.localVerificationPreview as { code: string };
  assert.ok(preview?.code, 'Expected local verification preview code');

  const verify = await api('/api/auth/verify-email', {
    method: 'POST',
    body: { email: params.email, code: preview.code },
  });
  assert.equal(verify.status, 200, `Verification failed: ${verify.text}`);

  const login = await api('/api/auth/login', {
    method: 'POST',
    body: { email: params.email, password: params.password, rememberMe: false },
  });
  assert.equal(login.status, 200, `Login failed: ${login.text}`);
  return {
    token: String(login.json.token),
    user: login.json.user as { id: string; email: string; role: string },
    business: login.json.business as { id: string; name: string },
  };
}

function isoOffset(daysAgo: number): string {
  return new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

before(async () => {
  const [{ createApiApp }, dbMod, secMod] = await Promise.all([
    import('../server/app.ts'),
    import('../server/db.ts'),
    import('../server/securityControls.ts'),
  ]);
  dbRef = dbMod.db;
  clearRateLimitsRef = secMod.clearRateLimits;

  const app = createApiApp();
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(testDir, { recursive: true, force: true });
});

describe('Folio Section 17 — Functional & Business Logic Verification Suite', () => {
  it('F1. Full authentication lifecycle: registration, email verification, login, password recovery, and logout', async () => {
    const email = 'lifecycle@folio-qa.example';
    const acc = await registerAndLogin({
      fullName: 'Lifecycle Owner',
      email,
      password: 'Password123',
      businessName: 'Lifecycle Trading Co',
    });

    const meOk = await api('/api/auth/me', { token: acc.token });
    assert.equal(meOk.status, 200);
    assert.equal((meOk.json.user as { email: string }).email, email);

    // Password recovery flow
    clearRateLimitsRef();
    const forgot = await api('/api/auth/forgot-password', {
      method: 'POST',
      body: { email },
    });
    assert.equal(forgot.status, 200);
    const recovery = forgot.json.localRecoveryPreview as { token: string };
    assert.ok(recovery?.token, 'Expected local recovery token');

    const reset = await api('/api/auth/reset-password', {
      method: 'POST',
      body: {
        token: recovery.token,
        password: 'NewPassword456',
        confirmPassword: 'NewPassword456',
      },
    });
    assert.equal(reset.status, 200);

    // Previous session must be revoked after password reset
    const oldSessionCheck = await api('/api/auth/me', { token: acc.token });
    assert.equal(oldSessionCheck.status, 401);

    // Login with new password succeeds, then logout invalidates token
    const relogin = await api('/api/auth/login', {
      method: 'POST',
      body: { email, password: 'NewPassword456', rememberMe: false },
    });
    assert.equal(relogin.status, 200);
    const newToken = String(relogin.json.token);

    const logout = await api('/api/auth/logout', { method: 'POST', token: newToken });
    assert.equal(logout.status, 200);

    const postLogout = await api('/api/auth/me', { token: newToken });
    assert.equal(postLogout.status, 401);
  });

  it('F2. Connected department flow: customer, product, credit sale, stock deduction, invoice, and report export', async () => {
    const ws = await registerAndLogin({
      fullName: 'Dept Owner',
      email: 'depts@folio-qa.example',
      password: 'Password123',
      businessName: 'Connected Stores',
    });

    const cust = await api('/api/customers', {
      method: 'POST',
      token: ws.token,
      body: { name: 'Karan Mehta', phone: '+91 9810011223', smsConsent: true, region: 'Delhi' },
    });
    assert.equal(cust.status, 201);
    const customerId = String((cust.json.customer as { id: string }).id);

    const prod = await api('/api/inventory/products', {
      method: 'POST',
      token: ws.token,
      body: {
        name: 'Brass Desk Lamp',
        sku: 'LAMP-01',
        category: 'Lighting',
        purchaseCost: 600,
        sellingPrice: 1000,
        currentStock: 20,
        minStockLevel: 5,
      },
    });
    assert.equal(prod.status, 201);
    const productId = String((prod.json.product as { id: string }).id);

    const today = isoOffset(0);
    const sale = await api('/api/sales', {
      method: 'POST',
      token: ws.token,
      body: {
        customerId,
        saleDate: today,
        paymentMethod: 'UPI',
        amountPaid: 1000,
        dueDate: isoOffset(-7),
        enableSmsReminder: true,
        items: [
          {
            productId,
            description: 'Brass Desk Lamp',
            quantity: 3,
            unitPrice: 1000,
          },
        ],
      },
    });
    assert.equal(sale.status, 201, `Sale failed: ${sale.text}`);

    // Inventory deducted from 20 -> 17
    const inv = await api('/api/inventory/products', { token: ws.token });
    const updatedProd = (inv.json.products as Array<{ id: string; current_stock: number }>).find(
      (p) => p.id === productId
    );
    assert.equal(updatedProd?.current_stock, 17);

    // Receivable & automatic SMS reminder created for remaining 2,000
    const recs = await api('/api/finance/receivables', { token: ws.token });
    const recList = recs.json.receivables as Array<{ remaining_balance: number; customer_id: string }>;
    assert.equal(recList.length, 1);
    assert.equal(recList[0].remaining_balance, 2000);

    const rems = await api('/api/reminders', { token: ws.token });
    assert.equal((rems.json.reminders as unknown[]).length, 1);

    // Invoice creation
    const invoice = await api('/api/billing/invoices', {
      method: 'POST',
      token: ws.token,
      body: {
        customerId,
        invoiceDate: today,
        dueDate: isoOffset(-10),
        taxLabel: 'GST',
        taxRate: 18,
        amountPaid: 0,
        items: [{ productId, description: 'Brass Desk Lamp', quantity: 2, unitPrice: 1000 }],
      },
    });
    assert.equal(invoice.status, 201, `Invoice creation failed: ${invoice.text}`);

    // Reports export returns structured rows
    const report = await api(`/api/reports/monthly-sales?from=${isoOffset(30)}&to=${today}`, {
      token: ws.token,
    });
    assert.equal(report.status, 200);
    assert.equal((report.json.rows as unknown[]).length, 1);
  });

  it('F3. SMS System Configuration Test Mode logs owner simulations into test_sms_logs with zero live credits', async () => {
    const ws = await registerAndLogin({
      fullName: 'SMS Owner',
      email: 'sms-config@folio-qa.example',
      password: 'Password123',
      businessName: 'SMS Check Co',
    });

    const initial = await api('/api/reminders/test-sms-logs', { token: ws.token });
    assert.equal(initial.status, 200);
    const gw = initial.json.gateway as { liveEnabled: boolean; mode: string };
    assert.equal(gw.liveEnabled, false);
    assert.equal(gw.mode, 'test_demo');

    const sim = await api('/api/reminders/test-sms', {
      method: 'POST',
      token: ws.token,
      body: {
        phone: '+91 9899001122',
        message: 'Dear Customer, this is a reminder that your payment of INR 5,000 is due today.',
      },
    });
    assert.equal(sim.status, 201, `Test SMS failed: ${sim.text}`);
    assert.equal(sim.json.simulated, true);
    assert.equal(sim.json.liveCreditsUsed, 0);

    const afterLogs = await api('/api/reminders/test-sms-logs', { token: ws.token });
    assert.equal(afterLogs.status, 200);
    const logs = afterLogs.json.logs as Array<{ phone: string; mode: string; gateway_status: string }>;
    assert.equal(logs.length, 1);
    assert.equal(logs[0].phone, '+91 9899001122');
    assert.equal(logs[0].mode, 'test_mode');
    assert.equal(logs[0].gateway_status, 'not_configured');
  });

  it('F4. Data Import & Quality (Section 11): CSV & XLSX validation, duplicate/error detection, no silent overwrite, and raw staging history', async () => {
    const ws = await registerAndLogin({
      fullName: 'Import Owner',
      email: 'imports@folio-qa.example',
      password: 'Password123',
      businessName: 'Import QA Ltd',
    });

    // Seed an existing customer that MUST NOT be overwritten by CSV import
    const existingCust = await api('/api/customers', {
      method: 'POST',
      token: ws.token,
      body: { name: 'Original Protected Client', phone: '+91 9811111111', region: 'Chennai' },
    });
    assert.equal(existingCust.status, 201);

    // 1. CSV upload with: 1 clean row, 1 existing-DB duplicate, 1 in-file duplicate, 1 missing name, 1 invalid phone
    const csvContent = [
      'Customer Name,Mobile,City',
      'Clean New Client,+91 9822222222,Mumbai',
      'Attempt Overwrite,+91 9811111111,FakeCity',
      'In-File Dup,+91 9822222222,Mumbai',
      ',+91 9833333333,Pune',
      'Bad Phone Client,abc-not-phone,Delhi',
    ].join('\n');

    const previewRes = await api('/api/imports/upload-preview', {
      method: 'POST',
      token: ws.token,
      body: {
        fileName: 'customers-batch.csv',
        targetEntity: 'customers',
        contentBase64: Buffer.from(csvContent, 'utf8').toString('base64'),
      },
    });
    assert.equal(previewRes.status, 201, `CSV preview failed: ${previewRes.text}`);
    const csvImportId = String(previewRes.json.importId);
    assert.equal(previewRes.json.totalRows, 5);

    const valRes = await api(`/api/imports/${csvImportId}/validate`, {
      method: 'POST',
      token: ws.token,
      body: {
        columnMapping: previewRes.json.suggestedMapping,
        cleaningOptions: {
          trimWhitespace: true,
          skipDuplicates: true,
          skipInvalidRows: true,
          defaultPaymentMethod: 'Cash',
          defaultCategory: 'General',
        },
      },
    });
    assert.equal(valRes.status, 200, `CSV validate failed: ${valRes.text}`);
    assert.equal(valRes.json.validRows, 1);
    assert.equal(valRes.json.duplicateRows, 2);
    assert.equal(valRes.json.missingValueCount, 1);
    assert.equal(valRes.json.invalidRows, 2);

    const confirmRes = await api(`/api/imports/${csvImportId}/confirm`, {
      method: 'POST',
      token: ws.token,
    });
    assert.equal(confirmRes.status, 200, `CSV confirm failed: ${confirmRes.text}`);
    assert.equal(confirmRes.json.importedRows, 1);

    // Verify original customer was NOT overwritten & only 1 new customer added
    const custListRes = await api('/api/customers', { token: ws.token });
    const custs = custListRes.json.customers as Array<{ name: string; phone: string; region: string }>;
    assert.equal(custs.length, 2);
    const protectedRec = custs.find((c) => c.phone === '+91 9811111111');
    assert.equal(protectedRec?.name, 'Original Protected Client');
    assert.equal(protectedRec?.region, 'Chennai');

    // 2. Genuine XLSX upload for expenses with 1 valid row, 1 invalid date, 1 invalid negative number
    const wb = XLSX.utils.book_new();
    const wsSheet = XLSX.utils.aoa_to_sheet([
      ['Category', 'Amount', 'Date', 'Vendor'],
      ['Office Supplies', '1250', '2026-11-15', 'Stationery Hub'],
      ['Rent', '5000', 'not-a-date', 'Landlord'],
      ['Utilities', '-50', '2026-11-16', 'Power Grid'],
    ]);
    XLSX.utils.book_append_sheet(wb, wsSheet, 'Expenses');
    const xlsxBuf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;

    const xlsxPreview = await api('/api/imports/upload-preview', {
      method: 'POST',
      token: ws.token,
      body: {
        fileName: 'expenses-nov.xlsx',
        targetEntity: 'expenses',
        contentBase64: xlsxBuf.toString('base64'),
      },
    });
    assert.equal(xlsxPreview.status, 201, `XLSX preview failed: ${xlsxPreview.text}`);
    const xlsxImportId = String(xlsxPreview.json.importId);

    const xlsxVal = await api(`/api/imports/${xlsxImportId}/validate`, {
      method: 'POST',
      token: ws.token,
      body: {
        columnMapping: xlsxPreview.json.suggestedMapping,
        cleaningOptions: {
          trimWhitespace: true,
          skipDuplicates: true,
          skipInvalidRows: true,
          defaultPaymentMethod: 'Bank Transfer',
          defaultCategory: 'General',
        },
      },
    });
    assert.equal(xlsxVal.status, 200);
    assert.equal(xlsxVal.json.validRows, 1);
    assert.ok(Number(xlsxVal.json.invalidDateCount) >= 1);
    assert.ok(Number(xlsxVal.json.invalidNumberCount) >= 1);

    const xlsxConfirm = await api(`/api/imports/${xlsxImportId}/confirm`, {
      method: 'POST',
      token: ws.token,
    });
    assert.equal(xlsxConfirm.status, 200);
    assert.equal(xlsxConfirm.json.importedRows, 1);

    // Verify raw staging history preserved in GET /api/imports
    const histRes = await api('/api/imports', { token: ws.token });
    assert.equal(histRes.status, 200);
    assert.equal((histRes.json.imports as unknown[]).length, 2);

    // 3. Spoofed .xlsx with non-ZIP signature rejected with 400
    const spoofed = await api('/api/imports/upload-preview', {
      method: 'POST',
      token: ws.token,
      body: {
        fileName: 'spoofed.xlsx',
        targetEntity: 'expenses',
        contentBase64: Buffer.from('plain text masquerading as xlsx').toString('base64'),
      },
    });
    assert.equal(spoofed.status, 400);
  });

  it('F5. Business Action Center (Section 13): generates all 7 evidence fields and preserves resolved/dismissed states', async () => {
    const ws = await registerAndLogin({
      fullName: 'Action Owner',
      email: 'actions@folio-qa.example',
      password: 'Password123',
      businessName: 'Action Insights Co',
    });

    // Low-stock product
    await api('/api/inventory/products', {
      method: 'POST',
      token: ws.token,
      body: {
        name: 'Critical Filter Unit',
        sku: 'FLT-99',
        sellingPrice: 500,
        purchaseCost: 250,
        currentStock: 2,
        minStockLevel: 10,
      },
    });

    // Customer + overdue receivable
    const cust = await api('/api/customers', {
      method: 'POST',
      token: ws.token,
      body: { name: 'Overdue Buyer', phone: '+91 9844455566', smsConsent: true },
    });
    const custId = String((cust.json.customer as { id: string }).id);
    await api('/api/finance/receivables', {
      method: 'POST',
      token: ws.token,
      body: {
        customerId: custId,
        originalAmount: 4000,
        amountPaid: 0,
        dueDate: isoOffset(5),
        smsReminderEnabled: false,
        customerSmsConsent: true,
      },
    });

    // Sales decline: large sale 45 days ago vs small sale 3 days ago
    await api('/api/sales', {
      method: 'POST',
      token: ws.token,
      body: {
        saleDate: isoOffset(45),
        paymentMethod: 'Cash',
        amountPaid: 20000,
        items: [{ description: 'Prior Bulk Order', quantity: 20, unitPrice: 1000 }],
      },
    });
    await api('/api/sales', {
      method: 'POST',
      token: ws.token,
      body: {
        saleDate: isoOffset(3),
        paymentMethod: 'Cash',
        amountPaid: 3000,
        items: [{ description: 'Recent Small Order', quantity: 3, unitPrice: 1000 }],
      },
    });

    // Expense spike: small expense 40 days ago vs large expense 4 days ago
    await api('/api/finance/expenses', {
      method: 'POST',
      token: ws.token,
      body: {
        category: 'Logistics',
        amount: 1000,
        expenseDate: isoOffset(40),
        paymentMethod: 'Cash',
      },
    });
    await api('/api/finance/expenses', {
      method: 'POST',
      token: ws.token,
      body: {
        category: 'Logistics',
        amount: 5000,
        expenseDate: isoOffset(4),
        paymentMethod: 'Cash',
      },
    });

    const actionsRes = await api('/api/actions?status=open', { token: ws.token });
    assert.equal(actionsRes.status, 200);
    const items = actionsRes.json.actions as Array<Record<string, unknown>>;
    assert.ok(items.length >= 4, `Expected at least 4 action alerts, got ${items.length}`);

    const categories = new Set(items.map((a) => String(a.category)));
    assert.ok(categories.has('low_stock'));
    assert.ok(categories.has('overdue_payment'));
    assert.ok(categories.has('sales_decline'));
    assert.ok(categories.has('expense_spike'));

    // Every item must populate all 7 transparency fields
    for (const item of items) {
      assert.ok(String(item.what_happened || '').length > 5);
      assert.ok(String(item.supporting_metric || '').length > 3);
      assert.ok(String(item.date_range || '').length > 3);
      assert.ok(String(item.supporting_records || '').length > 5);
      assert.ok(String(item.why_it_matters || '').length > 5);
      assert.ok(String(item.suggested_action || '').length > 5);
      assert.ok(String(item.data_limitations || '').length > 5);
    }

    // Resolve first and dismiss second, then confirm status persists after re-evaluation
    const id1 = String(items[0].id);
    const id2 = String(items[1].id);
    const r1 = await api(`/api/actions/${id1}`, {
      method: 'PATCH',
      token: ws.token,
      body: { status: 'resolved' },
    });
    assert.equal(r1.status, 200);
    const r2 = await api(`/api/actions/${id2}`, {
      method: 'PATCH',
      token: ws.token,
      body: { status: 'dismissed' },
    });
    assert.equal(r2.status, 200);

    const allAfter = await api('/api/actions?status=all', { token: ws.token });
    const listAfter = allAfter.json.actions as Array<{ id: string; status: string }>;
    assert.equal(listAfter.find((a) => a.id === id1)?.status, 'resolved');
    assert.equal(listAfter.find((a) => a.id === id2)?.status, 'dismissed');
  });

  it('B1. Analytics profit calculation (Section 12): exact with complete COGS, explicit Insufficient data when COGS missing', async () => {
    const ws = await registerAndLogin({
      fullName: 'Analytics Owner',
      email: 'analytics@folio-qa.example',
      password: 'Password123',
      businessName: 'Margin Logic Ltd',
    });

    const today = isoOffset(0);
    const prod = await api('/api/inventory/products', {
      method: 'POST',
      token: ws.token,
      body: {
        name: 'Costed Widget',
        sku: 'WDG-100',
        purchaseCost: 60,
        sellingPrice: 100,
        currentStock: 50,
        minStockLevel: 5,
      },
    });
    const prodId = String((prod.json.product as { id: string }).id);

    // Sale of 10 units @ 100 = 1000 revenue, COGS = 600, Gross Profit = 400
    await api('/api/sales', {
      method: 'POST',
      token: ws.token,
      body: {
        saleDate: today,
        paymentMethod: 'Cash',
        amountPaid: 1000,
        items: [{ productId: prodId, description: 'Costed Widget', quantity: 10, unitPrice: 100 }],
      },
    });

    // Operating expense = 150 -> Net Profit = 250, Margin = 25%
    await api('/api/finance/expenses', {
      method: 'POST',
      token: ws.token,
      body: { category: 'Rent', amount: 150, expenseDate: today, paymentMethod: 'Cash' },
    });

    const a1 = await api('/api/analytics?range=30d', { token: ws.token });
    assert.equal(a1.status, 200);
    const s1 = a1.json.summary as Record<string, unknown>;
    assert.equal(s1.eligibleRevenue, 1000);
    assert.equal(s1.cogs, 600);
    assert.equal(s1.grossProfit, 400);
    assert.equal(s1.operatingExpenses, 150);
    assert.equal(s1.netProfit, 250);
    assert.equal(s1.profitMarginPercent, 25);
    assert.equal(s1.averageOrderValue, 1000);

    // Record a custom/uncosted line item (unit_cost IS NULL) -> profit must NOT be invented
    await api('/api/sales', {
      method: 'POST',
      token: ws.token,
      body: {
        saleDate: today,
        paymentMethod: 'Cash',
        amountPaid: 500,
        items: [{ description: 'Custom Uncosted Service', quantity: 1, unitPrice: 500 }],
      },
    });

    const a2 = await api('/api/analytics?range=30d', { token: ws.token });
    const s2 = a2.json.summary as Record<string, unknown>;
    assert.equal(s2.eligibleRevenue, 1500);
    assert.equal(s2.cogs, null);
    assert.equal(s2.grossProfit, null);
    assert.equal(s2.netProfit, null);
    assert.equal(s2.profitMarginPercent, null);
    assert.ok(String(s2.profitAvailabilityNote).includes('Insufficient data'));
  });

  it('B2. Zero-denominator safety and sales return/refund treatment across revenue, inventory, and reminders', async () => {
    const ws = await registerAndLogin({
      fullName: 'Refund Owner',
      email: 'refunds@folio-qa.example',
      password: 'Password123',
      businessName: 'Zero Denom Co',
    });

    // Empty workspace: AOV and Profit Margin must safely return null (never NaN/Infinity)
    const emptyAnalytics = await api('/api/analytics?range=30d', { token: ws.token });
    assert.equal(emptyAnalytics.status, 200);
    const s0 = emptyAnalytics.json.summary as Record<string, unknown>;
    assert.equal(s0.averageOrderValue, null);
    assert.equal(s0.profitMarginPercent, null);

    const cust = await api('/api/customers', {
      method: 'POST',
      token: ws.token,
      body: { name: 'Return Buyer', phone: '+91 9855566677', smsConsent: true },
    });
    const custId = String((cust.json.customer as { id: string }).id);

    const prod = await api('/api/inventory/products', {
      method: 'POST',
      token: ws.token,
      body: {
        name: 'Ceramic Vase',
        sku: 'VASE-01',
        purchaseCost: 200,
        sellingPrice: 500,
        currentStock: 10,
        minStockLevel: 2,
      },
    });
    const prodId = String((prod.json.product as { id: string }).id);

    const today = isoOffset(0);
    const sale = await api('/api/sales', {
      method: 'POST',
      token: ws.token,
      body: {
        customerId: custId,
        saleDate: today,
        paymentMethod: 'Cash',
        amountPaid: 500,
        dueDate: isoOffset(-7),
        enableSmsReminder: true,
        items: [{ productId: prodId, description: 'Ceramic Vase', quantity: 4, unitPrice: 500 }],
      },
    });
    assert.equal(sale.status, 201);
    const saleId = String((sale.json.sale as { id: string }).id);

    // Return the sale
    const ret = await api(`/api/sales/${saleId}/return`, {
      method: 'POST',
      token: ws.token,
      body: { reason: 'Damaged in transit' },
    });
    assert.equal(ret.status, 200);

    // Analytics must show refundsTotal = 2000, eligibleRevenue = 0, averageOrderValue = null
    const afterRet = await api('/api/analytics?range=30d', { token: ws.token });
    const sRet = afterRet.json.summary as Record<string, unknown>;
    assert.equal(sRet.refundsTotal, 2000);
    assert.equal(sRet.eligibleRevenue, 0);
    assert.equal(sRet.averageOrderValue, null);

    // Stock restored back to 10
    const inv = await api('/api/inventory/products', { token: ws.token });
    const vase = (inv.json.products as Array<{ id: string; current_stock: number }>).find(
      (p) => p.id === prodId
    );
    assert.equal(vase?.current_stock, 10);

    // Scheduled reminders cancelled on return
    const remRows = dbRef
      .prepare('SELECT status FROM sms_reminders WHERE business_id = ?')
      .all(ws.business.id) as Array<{ status: string }>;
    assert.ok(remRows.length >= 1);
    assert.ok(remRows.every((r) => r.status === 'cancelled'));
  });

  it('B3. Idempotency duplicate-submission prevention, partial payment balance math, and full-settlement reminder cancellation', async () => {
    const ws = await registerAndLogin({
      fullName: 'Ledger Owner',
      email: 'ledger@folio-qa.example',
      password: 'Password123',
      businessName: 'Exact Ledger Co',
    });

    const cust = await api('/api/customers', {
      method: 'POST',
      token: ws.token,
      body: { name: 'Partial Payer', phone: '+91 9866677788', smsConsent: true },
    });
    const custId = String((cust.json.customer as { id: string }).id);

    const prod = await api('/api/inventory/products', {
      method: 'POST',
      token: ws.token,
      body: {
        name: 'Steel Kettle',
        sku: 'KTL-01',
        purchaseCost: 400,
        sellingPrice: 1000,
        currentStock: 10,
        minStockLevel: 2,
      },
    });
    const prodId = String((prod.json.product as { id: string }).id);

    const salePayload = {
      idempotencyKey: 'idem-sale-unique-001',
      customerId: custId,
      saleDate: isoOffset(0),
      paymentMethod: 'Cash',
      amountPaid: 0,
      dueDate: isoOffset(-5),
      enableSmsReminder: true,
      items: [{ productId: prodId, description: 'Steel Kettle', quantity: 3, unitPrice: 1000 }],
    };

    const s1 = await api('/api/sales', { method: 'POST', token: ws.token, body: salePayload });
    assert.equal(s1.status, 201);

    // Replay exact same request with same idempotencyKey -> must return 200 replay without double-deducting stock
    const s2 = await api('/api/sales', { method: 'POST', token: ws.token, body: salePayload });
    assert.equal(s2.status, 200);
    assert.equal(s2.json.idempotentReplay, true);
    assert.equal((s2.json.sale as { id: string }).id, (s1.json.sale as { id: string }).id);

    // Stock deducted once: 10 - 3 = 7
    const inv = await api('/api/inventory/products', { token: ws.token });
    const kettle = (inv.json.products as Array<{ id: string; current_stock: number }>).find(
      (p) => p.id === prodId
    );
    assert.equal(kettle?.current_stock, 7);

    // Apply partial payment of 1200 against 3000 -> outstanding = 1800
    const recs = await api('/api/finance/receivables', { token: ws.token });
    const recId = String((recs.json.receivables as Array<{ id: string }>)[0].id);

    const pay1 = await api(`/api/finance/receivables/${recId}/pay`, {
      method: 'POST',
      token: ws.token,
      body: { amount: 1200, paymentMethod: 'UPI', paymentDate: isoOffset(0) },
    });
    assert.equal(pay1.status, 200);
    assert.equal(pay1.json.remaining, 1800);

    // Check analytics outstandingBalance === 1800
    const anMid = await api('/api/analytics?range=30d', { token: ws.token });
    assert.equal((anMid.json.summary as { outstandingBalance: number }).outstandingBalance, 1800);

    // Pay remaining 1800 -> settled & reminders cancelled
    const pay2 = await api(`/api/finance/receivables/${recId}/pay`, {
      method: 'POST',
      token: ws.token,
      body: { amount: 1800, paymentMethod: 'Bank Transfer', paymentDate: isoOffset(0) },
    });
    assert.equal(pay2.status, 200);
    assert.equal(pay2.json.remaining, 0);
    assert.ok(Number(pay2.json.cancelledReminders) >= 1);

    const anEnd = await api('/api/analytics?range=30d', { token: ws.token });
    assert.equal((anEnd.json.summary as { outstandingBalance: number }).outstandingBalance, 0);
  });

  it('F6. Reports honest Supabase, Storage, SMTP, and SMS integration status without faking connectivity', async () => {
    const ws = await registerAndLogin({
      fullName: 'Integration Owner',
      email: 'integrations@folio-qa.example',
      password: 'Password123',
      businessName: 'Config Check Co',
    });

    const health = await api('/api/health');
    assert.equal(health.status, 200);
    const hInt = health.json.integrations as Record<string, unknown>;
    assert.equal(hInt.supabaseConfigured, false);
    assert.equal(hInt.storageMode, 'local_fallback');
    assert.equal(hInt.smtpConfigured, false);
    assert.equal(hInt.smsMode, 'test_demo');

    const statusRes = await api('/api/settings/integrations?verify=true', { token: ws.token });
    assert.equal(statusRes.status, 200);
    const supa = statusRes.json.supabase as { configured: boolean; missingRequiredVars: string[] };
    assert.equal(supa.configured, false);
    assert.deepEqual(supa.missingRequiredVars, ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY']);
    const ver = statusRes.json.verification as { configured: boolean; verified: boolean };
    assert.equal(ver.configured, false);
    assert.equal(ver.verified, false);
  });
});

