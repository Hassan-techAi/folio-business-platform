import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-security-test-'));
process.env.FOLIO_DB_PATH = path.join(testDir, 'folio-test.db');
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
    // non-JSON response (e.g., file download)
  }
  return { status: res.status, headers: res.headers, text, json };
}

async function registerAndLogin(params: {
  fullName: string;
  email: string;
  password: string;
  businessName: string;
}) {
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
  assert.ok(preview?.code, 'Expected local verification code');

  const verify = await api('/api/auth/verify-email', {
    method: 'POST',
    body: { email: params.email, code: preview.code },
  });
  assert.equal(verify.status, 200, `Email verification failed: ${verify.text}`);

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

let userA: Awaited<ReturnType<typeof registerAndLogin>>;
let userB: Awaited<ReturnType<typeof registerAndLogin>>;
let userBCustomerId = '';
let userBProductId = '';
let userBExpenseId = '';
let userBFileId = '';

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

  userA = await registerAndLogin({
    fullName: 'Amina Trader',
    email: 'amina@alpha-store.example',
    password: 'Password123',
    businessName: 'Alpha Goods',
  });
  clearRateLimitsRef();

  userB = await registerAndLogin({
    fullName: 'Bilal Merchant',
    email: 'bilal@beta-store.example',
    password: 'Password123',
    businessName: 'Beta Wholesale',
  });
  clearRateLimitsRef();

  // Seed User B records for cross-tenant isolation tests
  const custRes = await api('/api/customers', {
    method: 'POST',
    token: userB.token,
    body: {
      name: 'User B Confidential Client',
      phone: '+91 9876500001',
      smsConsent: true,
    },
  });
  assert.equal(custRes.status, 201);
  userBCustomerId = String((custRes.json.customer as { id: string }).id);
  assert.ok(userBCustomerId && userBCustomerId !== 'undefined', 'Expected valid User B customer ID');

  const prodRes = await api('/api/inventory/products', {
    method: 'POST',
    token: userB.token,
    body: {
      name: 'Beta Private SKU',
      sku: 'BETA-001',
      sellingPrice: 1200,
      purchaseCost: 800,
      currentStock: 25,
      minStockLevel: 5,
    },
  });
  assert.equal(prodRes.status, 201);
  userBProductId = String((prodRes.json.product as { id: string }).id);
  assert.ok(userBProductId && userBProductId !== 'undefined', 'Expected valid User B product ID');

  const expRes = await api('/api/finance/expenses', {
    method: 'POST',
    token: userB.token,
    body: {
      category: 'Rent & Utilities',
      amount: 15000,
      expenseDate: '2026-11-20',
      paymentMethod: 'Bank Transfer',
      vendor: 'Beta Landlord',
    },
  });
  assert.equal(expRes.status, 201);
  userBExpenseId = String(expRes.json.id);
  assert.ok(userBExpenseId && userBExpenseId !== 'undefined', 'Expected valid User B expense ID');

  const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n', 'ascii');
  const fileRes = await api('/api/files/upload', {
    method: 'POST',
    token: userB.token,
    body: {
      fileName: 'beta-receipt.pdf',
      mimeType: 'application/pdf',
      contentBase64: pdfBytes.toString('base64'),
      entityType: 'expense',
    },
  });
  assert.equal(fileRes.status, 201);
  userBFileId = String((fileRes.json.file as { id: string }).id);
  assert.ok(userBFileId && userBFileId !== 'undefined', 'Expected valid User B file ID');
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(testDir, { recursive: true, force: true });
});

describe('Folio Mandatory Security Acceptance Suite (Section 9H)', () => {
  it('1. Blocks unauthenticated access to all private routes', async () => {
    const protectedEndpoints = [
      '/api/overview',
      '/api/customers',
      '/api/sales',
      '/api/inventory/products',
      '/api/finance/receivables',
      '/api/billing/invoices',
      '/api/notifications',
      '/api/reminders',
      '/api/files',
      '/api/settings/team',
      '/api/search?q=beta',
    ];
    for (const ep of protectedEndpoints) {
      const res = await api(ep);
      assert.equal(res.status, 401, `Expected 401 for ${ep}, got ${res.status}`);
    }
  });

  it('2. Prevents User A from reading User B records across departments', async () => {
    const custList = await api('/api/customers', { token: userA.token });
    assert.equal(custList.status, 200);
    assert.equal((custList.json.customers as unknown[]).length, 0);

    const custDetail = await api(`/api/customers/${userBCustomerId}`, { token: userA.token });
    assert.equal(custDetail.status, 404);

    const prodList = await api('/api/inventory/products', { token: userA.token });
    assert.equal((prodList.json.products as unknown[]).length, 0);

    const searchRes = await api('/api/search?q=Beta', { token: userA.token });
    assert.equal(searchRes.status, 200);
    assert.equal((searchRes.json.results as unknown[]).length, 0);
  });

  it('3. Prevents User A from editing User B records', async () => {
    const editCust = await api(`/api/customers/${userBCustomerId}`, {
      method: 'PUT',
      token: userA.token,
      body: { name: 'Tampered Name', phone: '+91 9876500001' },
    });
    assert.equal(editCust.status, 404);

    const editProd = await api(`/api/inventory/products/${userBProductId}`, {
      method: 'PUT',
      token: userA.token,
      body: {
        name: 'Tampered SKU',
        sku: 'BETA-001',
        sellingPrice: 1,
        minStockLevel: 1,
      },
    });
    assert.equal(editProd.status, 404);
  });

  it('4. Prevents User A from deleting User B records', async () => {
    const delExpense = await api(`/api/finance/expenses/${userBExpenseId}`, {
      method: 'DELETE',
      token: userA.token,
    });
    assert.equal(delExpense.status, 404);

    const delFile = await api(`/api/files/${userBFileId}`, {
      method: 'DELETE',
      token: userA.token,
    });
    assert.equal(delFile.status, 404);
  });

  it('5. Prevents User A from downloading User B private files while allowing User B', async () => {
    const crossDownload = await api(`/api/files/${userBFileId}/download`, {
      token: userA.token,
    });
    assert.equal(crossDownload.status, 404);

    const ownerDownload = await api(`/api/files/${userBFileId}/download`, {
      token: userB.token,
    });
    assert.equal(ownerDownload.status, 200);
    assert.ok(ownerDownload.text.startsWith('%PDF-1.4'));
  });

  it('6. Rejects expired and revoked sessions', async () => {
    const temp = await registerAndLogin({
      fullName: 'Session Tester',
      email: 'session-test@example.com',
      password: 'Password123',
      businessName: 'Session Co',
    });
    clearRateLimitsRef();

    // Valid before logout
    const okRes = await api('/api/auth/me', { token: temp.token });
    assert.equal(okRes.status, 200);

    // Revoked after logout
    await api('/api/auth/logout', { method: 'POST', token: temp.token });
    const afterLogout = await api('/api/auth/me', { token: temp.token });
    assert.equal(afterLogout.status, 401);

    // Re-login and expire session in DB
    const login2 = await api('/api/auth/login', {
      method: 'POST',
      body: { email: 'session-test@example.com', password: 'Password123', rememberMe: false },
    });
    const token2 = String(login2.json.token);
    dbRef
      .prepare("UPDATE sessions SET expires_at = '2020-01-01T00:00:00.000Z' WHERE user_id = ?")
      .run(temp.user.id);

    const expiredRes = await api('/api/auth/me', { token: token2 });
    assert.equal(expiredRes.status, 401);
  });

  it('7. Enforces role permissions (staff cannot manage team or business settings)', async () => {
    const addStaff = await api('/api/settings/team', {
      method: 'POST',
      token: userA.token,
      body: {
        fullName: 'Staff Member',
        email: 'staff@alpha-store.example',
        temporaryPassword: 'Password123',
        role: 'staff',
      },
    });
    assert.equal(addStaff.status, 201);

    const staffLogin = await api('/api/auth/login', {
      method: 'POST',
      body: { email: 'staff@alpha-store.example', password: 'Password123', rememberMe: false },
    });
    assert.equal(staffLogin.status, 200);
    const staffToken = String(staffLogin.json.token);

    // Staff blocked from adding users (manage_team)
    const staffAdd = await api('/api/settings/team', {
      method: 'POST',
      token: staffToken,
      body: {
        fullName: 'Rogue Admin',
        email: 'rogue@alpha-store.example',
        temporaryPassword: 'Password123',
        role: 'manager',
      },
    });
    assert.equal(staffAdd.status, 403);

    // Staff blocked from editing business settings (manage_settings)
    const staffBizEdit = await api('/api/settings/business', {
      method: 'PUT',
      token: staffToken,
      body: {
        name: 'Hijacked Name',
        businessType: 'Retail Shop',
        country: 'India',
        currency: 'INR',
      },
    });
    assert.equal(staffBizEdit.status, 403);
  });

  it('8. Blocks duplicate email registration (case-insensitive)', async () => {
    clearRateLimitsRef();
    const dup = await api('/api/auth/register', {
      method: 'POST',
      body: {
        fullName: 'Duplicate Attempt',
        email: 'AMINA@ALPHA-STORE.EXAMPLE',
        password: 'Password123',
        confirmPassword: 'Password123',
        businessName: 'Second Biz',
        businessType: 'Retail Shop',
        country: 'India',
        currency: 'INR',
        termsAccepted: true,
      },
    });
    assert.equal(dup.status, 409);
  });

  it('9. Rejects invalid, spoofed, and oversized file uploads', async () => {
    // Disallowed HTML upload
    const htmlUpload = await api('/api/files/upload', {
      method: 'POST',
      token: userA.token,
      body: {
        fileName: 'exploit.html',
        mimeType: 'text/html',
        contentBase64: Buffer.from('<script>alert(1)</script>').toString('base64'),
      },
    });
    assert.equal(htmlUpload.status, 400);

    // Spoofed PDF extension/MIME with non-PDF bytes
    const spoofedPdf = await api('/api/files/upload', {
      method: 'POST',
      token: userA.token,
      body: {
        fileName: 'fake.pdf',
        mimeType: 'application/pdf',
        contentBase64: Buffer.from('MZ\x90\x00not a pdf executable').toString('base64'),
      },
    });
    assert.equal(spoofedPdf.status, 400);

    // CSV with embedded <script> rejected
    const xssCsv = await api('/api/files/upload', {
      method: 'POST',
      token: userA.token,
      body: {
        fileName: 'bad.csv',
        mimeType: 'text/csv',
        contentBase64: Buffer.from('<script>alert(1)</script>,100').toString('base64'),
      },
    });
    assert.equal(xssCsv.status, 400);

    // Oversized > 5MB upload rejected
    const oversized = Buffer.alloc(5 * 1024 * 1024 + 64, 0x41);
    oversized.write('%PDF-1.4', 0, 'ascii');
    const bigRes = await api('/api/files/upload', {
      method: 'POST',
      token: userA.token,
      body: {
        fileName: 'too-big.pdf',
        mimeType: 'application/pdf',
        contentBase64: oversized.toString('base64'),
      },
    });
    assert.ok(bigRes.status === 400 || bigRes.status === 413);
  });

  it('10. Handles SQL injection safely & neutralizes CSV/spreadsheet formula injection', async () => {
    // SQL injection payload in search must not leak User B records
    const sqliSearch = await api(
      `/api/customers?search=${encodeURIComponent("' OR 1=1 --")}`,
      { token: userA.token }
    );
    assert.equal(sqliSearch.status, 200);
    assert.equal((sqliSearch.json.customers as unknown[]).length, 0);

    // Create customer with formula injection payload in name
    const formulaCust = await api('/api/customers', {
      method: 'POST',
      token: userA.token,
      body: {
        name: "=CMD|' /C calc'!A0",
        phone: '+91 9876543210',
        smsConsent: true,
      },
    });
    assert.equal(formulaCust.status, 201);

    // Report API must neutralize leading '=' with single quote
    const reportRes = await api('/api/reports/customers', { token: userA.token });
    assert.equal(reportRes.status, 200);
    const rows = reportRes.json.rows as Array<{ name: string }>;
    const found = rows.find((r) => r.name.includes('CMD'));
    assert.ok(found, 'Expected customer row in report');
    assert.ok(found.name.startsWith("'="), `Expected formula neutralized, got: ${found.name}`);
  });

  it('11. Triggers rate limiting (429) on repeated failed login attempts', async () => {
    clearRateLimitsRef();
    let hit429 = false;
    for (let i = 0; i < 15; i++) {
      const attempt = await api('/api/auth/login', {
        method: 'POST',
        body: { email: 'amina@alpha-store.example', password: 'WrongPassword1', rememberMe: false },
      });
      if (attempt.status === 429) {
        hit429 = true;
        break;
      }
    }
    assert.equal(hit429, true, 'Expected rate limiter to return HTTP 429 on brute-force attempts');
    clearRateLimitsRef();
  });

  it('12. Prevents duplicate SMS payment reminders & logs honestly in Test/Demo Mode', async () => {
    const cust = await api('/api/customers', {
      method: 'POST',
      token: userA.token,
      body: {
        name: 'Rahul Kumar',
        phone: '+91 9811122233',
        smsConsent: true,
      },
    });
    assert.equal(cust.status, 201);
    const rahulId = String((cust.json.customer as { id: string }).id);

    const dueToday = '2026-11-25';
    const credit = await api('/api/finance/receivables', {
      method: 'POST',
      token: userA.token,
      body: {
        customerId: rahulId,
        originalAmount: 5000,
        amountPaid: 0,
        dueDate: dueToday,
        smsReminderEnabled: true,
        customerSmsConsent: true,
        followupIntervalDays: 3,
        maxFollowups: 2,
      },
    });
    assert.equal(credit.status, 201);
    const recId = String(credit.json.id);

    // Attempt duplicate manual schedule call
    const dupSchedule = await api('/api/reminders/schedule', {
      method: 'POST',
      token: userA.token,
      body: { receivableId: recId },
    });
    assert.equal(dupSchedule.status, 200);
    assert.equal(dupSchedule.json.scheduled, false);

    // Run due-date batch twice for same reference date
    const run1 = await api('/api/reminders/process-due', {
      method: 'POST',
      token: userA.token,
      body: { referenceDate: dueToday },
    });
    assert.equal(run1.status, 200);
    assert.equal(run1.json.mode, 'test_demo');
    assert.equal(run1.json.testModeLogged, 1);
    assert.equal(run1.json.sent, 0);

    const run2 = await api('/api/reminders/process-due', {
      method: 'POST',
      token: userA.token,
      body: { referenceDate: dueToday },
    });
    assert.equal(run2.status, 200);
    assert.equal(run2.json.testModeLogged, 0, 'Must not send duplicate SMS for same due date');

    // Verify delivery log message and honest test_mode_logged status
    const remList = await api('/api/reminders', { token: userA.token });
    assert.equal(remList.status, 200);
    const logs = remList.json.deliveryLogs as Array<{ status: string; mode: string; message_body: string }>;
    assert.equal(logs.length, 1);
    assert.equal(logs[0].mode, 'test_demo');
    assert.equal(logs[0].status, 'test_mode_logged');
    assert.ok(logs[0].message_body.includes('5,000'));
  });

  it('13. Automatically cancels future reminders when receivable is fully paid', async () => {
    const cust = await api('/api/customers', {
      method: 'POST',
      token: userA.token,
      body: {
        name: 'Priya Sharma',
        phone: '+91 9822233344',
        smsConsent: true,
      },
    });
    assert.equal(cust.status, 201);
    const priyaId = String((cust.json.customer as { id: string }).id);

    const credit = await api('/api/finance/receivables', {
      method: 'POST',
      token: userA.token,
      body: {
        customerId: priyaId,
        originalAmount: 2500,
        amountPaid: 0,
        dueDate: '2026-12-01',
        smsReminderEnabled: true,
        customerSmsConsent: true,
      },
    });
    assert.equal(credit.status, 201);
    const recId = String(credit.json.id);

    // Pay in full
    const payRes = await api(`/api/finance/receivables/${recId}/pay`, {
      method: 'POST',
      token: userA.token,
      body: {
        amount: 2500,
        paymentMethod: 'Cash',
        paymentDate: '2026-11-26',
      },
    });
    assert.equal(payRes.status, 200);
    assert.equal(payRes.json.remaining, 0);
    assert.equal(Number(payRes.json.cancelledReminders) >= 1, true);

    // Confirm all reminders for this receivable are cancelled
    const rows = dbRef
      .prepare('SELECT status FROM sms_reminders WHERE receivable_id = ?')
      .all(recId) as Array<{ status: string }>;
    assert.ok(rows.length > 0);
    for (const r of rows) {
      assert.equal(r.status, 'cancelled');
    }
  });

  it('14. Verifies password-protected account deletion and revokes access immediately', async () => {
    clearRateLimitsRef();
    const doomed = await registerAndLogin({
      fullName: 'Delete Me',
      email: 'delete-me@example.com',
      password: 'Password123',
      businessName: 'Temp Delete Co',
    });

    // Wrong password rejected
    const wrongPw = await api('/api/settings/account', {
      method: 'DELETE',
      token: doomed.token,
      body: { password: 'WrongPassword1' },
    });
    assert.equal(wrongPw.status, 400);

    // Correct password deletes account & workspace
    const okDelete = await api('/api/settings/account', {
      method: 'DELETE',
      token: doomed.token,
      body: { password: 'Password123' },
    });
    assert.equal(okDelete.status, 200);

    // Token is immediately invalid
    const postDelete = await api('/api/auth/me', { token: doomed.token });
    assert.equal(postDelete.status, 401);
  });

  it('15. Enforces Employee RBAC restrictions and Owner custom permission overrides (Section 14)', async () => {
    clearRateLimitsRef();
    const addEmp = await api('/api/settings/team', {
      method: 'POST',
      token: userA.token,
      body: {
        fullName: 'Store Employee',
        email: 'employee@alpha-store.example',
        temporaryPassword: 'Password123',
        role: 'employee',
      },
    });
    assert.equal(addEmp.status, 201, `Add employee failed: ${addEmp.text}`);
    const memberId = String(addEmp.json.memberId);
    assert.ok(memberId && memberId !== 'undefined');

    const empLogin = await api('/api/auth/login', {
      method: 'POST',
      body: { email: 'employee@alpha-store.example', password: 'Password123', rememberMe: false },
    });
    assert.equal(empLogin.status, 200);
    const empToken = String(empLogin.json.token);

    // By default, Employee is blocked from customer, financial, analytics, and import routes
    const blockedEndpoints = [
      '/api/customers',
      '/api/finance/receivables',
      '/api/finance/expenses',
      '/api/finance/summary',
      '/api/analytics',
      '/api/imports',
    ];
    for (const ep of blockedEndpoints) {
      const res = await api(ep, { token: empToken });
      assert.equal(res.status, 403, `Expected 403 for employee on ${ep}, got ${res.status}`);
    }

    // Overview hides financial totals for Employee while inventory remains accessible
    const empOverview = await api('/api/overview', { token: empToken });
    assert.equal(empOverview.status, 200);
    const kpis = empOverview.json.kpis as Record<string, unknown>;
    assert.equal(kpis.totalExpenses, null);
    assert.equal(kpis.paymentsReceived, null);
    assert.equal(kpis.outstandingPayments, null);

    const empInv = await api('/api/inventory/products', { token: empToken });
    assert.equal(empInv.status, 200);

    // Owner explicitly authorizes view_customers for this Employee via customPermissions
    const grantCustom = await api(`/api/settings/team/${memberId}`, {
      method: 'PUT',
      token: userA.token,
      body: {
        role: 'employee',
        status: 'active',
        customPermissions: ['view_overview', 'manage_sales', 'manage_inventory', 'view_customers'],
      },
    });
    assert.equal(grantCustom.status, 200);

    // Employee can now view customers, while finance remains strictly blocked
    const empCustAfter = await api('/api/customers', { token: empToken });
    assert.equal(empCustAfter.status, 200);

    const empFinAfter = await api('/api/finance/summary', { token: empToken });
    assert.equal(empFinAfter.status, 403);
  });

  it('16. Isolates Demo Workspace from live business records and hard-blocks live SMS (Section 15)', async () => {
    clearRateLimitsRef();
    const liveCustBefore = await api('/api/customers', { token: userA.token });
    assert.equal(liveCustBefore.status, 200);
    const liveCountBefore = (liveCustBefore.json.customers as unknown[]).length;

    // Reset is strictly rejected on a live workspace
    const liveReset = await api('/api/demo/reset', { method: 'POST', token: userA.token });
    assert.equal(liveReset.status, 400);

    // Enter isolated Demo Workspace
    const enterRes = await api('/api/demo/enter', { method: 'POST', token: userA.token });
    assert.equal(enterRes.status, 200);
    assert.equal(enterRes.json.isDemo, true);

    const meDemo = await api('/api/auth/me', { token: userA.token });
    assert.equal(meDemo.status, 200);
    assert.equal((meDemo.json.business as { isDemo: boolean }).isDemo, true);

    // Verify seeded [DEMO DATA] records exist
    const demoCusts = await api('/api/customers', { token: userA.token });
    assert.equal(demoCusts.status, 200);
    const demoCustList = demoCusts.json.customers as Array<{ name: string }>;
    assert.ok(demoCustList.length >= 3);
    assert.ok(demoCustList.every((c) => c.name.includes('[DEMO DATA]')));

    // Add a temporary customer inside Demo Workspace
    const addDemoCust = await api('/api/customers', {
      method: 'POST',
      token: userA.token,
      body: { name: 'Temporary Demo Client', phone: '+91 9000099999', smsConsent: true },
    });
    assert.equal(addDemoCust.status, 201);

    // Due-reminder batch in Demo Workspace is permanently locked to test_demo (0 live sent)
    const demoBatch = await api('/api/reminders/process-due', {
      method: 'POST',
      token: userA.token,
      body: { referenceDate: '2099-01-01' },
    });
    assert.equal(demoBatch.status, 200);
    assert.equal(demoBatch.json.mode, 'test_demo');
    assert.equal(demoBatch.json.sent, 0);

    // Reset Demo Workspace clears the temporary record and restores clean sample set
    const resetRes = await api('/api/demo/reset', { method: 'POST', token: userA.token });
    assert.equal(resetRes.status, 200);
    assert.equal(resetRes.json.reset, true);

    const demoCustsAfterReset = await api('/api/customers', { token: userA.token });
    const resetList = demoCustsAfterReset.json.customers as Array<{ name: string }>;
    assert.equal(resetList.some((c) => c.name === 'Temporary Demo Client'), false);

    // Exit Demo Workspace and confirm live workspace has zero demo contamination
    const exitRes = await api('/api/demo/exit', { method: 'POST', token: userA.token });
    assert.equal(exitRes.status, 200);
    assert.equal(exitRes.json.isDemo, false);

    const liveCustAfter = await api('/api/customers', { token: userA.token });
    assert.equal(liveCustAfter.status, 200);
    const liveListAfter = liveCustAfter.json.customers as Array<{ name: string }>;
    assert.equal(liveListAfter.length, liveCountBefore);
    assert.equal(liveListAfter.some((c) => c.name.includes('[DEMO DATA]') || c.name === 'Temporary Demo Client'), false);
  });

  it('17. Emits HttpOnly Partitioned session cookies and blocks cross-site cookie mutations without CSRF header/origin', async () => {
    clearRateLimitsRef();
    const loginRes = await api('/api/auth/login', {
      method: 'POST',
      body: { email: 'amina@alpha-store.example', password: 'Password123', rememberMe: false },
    });
    assert.equal(loginRes.status, 200);
    const setCookie = loginRes.headers.get('set-cookie') || '';
    assert.ok(setCookie.includes('folio_session='), 'Expected folio_session cookie');
    assert.ok(setCookie.includes('HttpOnly'), 'Expected HttpOnly flag');
    assert.ok(setCookie.includes('Secure'), 'Expected Secure flag');
    assert.ok(setCookie.includes('SameSite=None'), 'Expected SameSite=None flag');
    assert.ok(setCookie.includes('Partitioned'), 'Expected Partitioned flag');

    const cookiePair = setCookie.split(';')[0];

    // Cross-site POST with cookie only and untrusted origin (no X-Requested-With) must be blocked (403)
    const blockedCsrf = await api('/api/notifications/mark-all-read', {
      method: 'POST',
      headers: {
        Cookie: cookiePair,
        Origin: 'https://evil-site.example',
      },
    });
    assert.equal(blockedCsrf.status, 403);

    // Legitimate XHR mutation with cookie + X-Requested-With header succeeds (200)
    const validCookieXhr = await api('/api/notifications/mark-all-read', {
      method: 'POST',
      headers: {
        Cookie: cookiePair,
        'X-Requested-With': 'XMLHttpRequest',
      },
    });
    assert.equal(validCookieXhr.status, 200);
  });
});


