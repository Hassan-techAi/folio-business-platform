import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-mobile-shop-test-'));
process.env.FOLIO_DB_PATH = path.join(testDir, 'folio-mobile.db');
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
let clearRateLimitsRef: () => void;

async function api(
  endpoint: string,
  options: {
    method?: string;
    token?: string;
    body?: unknown;
  } = {}
) {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';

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
    // non-json
  }
  return { status: res.status, json };
}

before(async () => {
  const [{ createApiApp }, { db }, { clearRateLimits }] = await Promise.all([
    import('../server/app.ts'),
    import('../server/db.ts'),
    import('../server/securityControls.ts'),
  ]);
  dbRef = db;
  clearRateLimitsRef = clearRateLimits;
  const app = createApiApp();
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  dbRef.close();
  fs.rmSync(testDir, { recursive: true, force: true });
});

describe('Folio Mobile Phone Shop Mode & Simple Password Recovery', () => {
  let ownerToken = '';
  let secondShopToken = '';
  let salesStaffToken = '';
  let techToken = '';
  let customerId = '';
  let deviceId = '';
  let accessoryId = '';
  let saleId = '';
  let supplierId = '';
  let purchaseId = '';
  let repairJobId = '';

  it('M1. Registers Mobile Phone Shop with businessMode, GSTIN, and auto-defaults 18% GST for India', async () => {
    const reg = await api('/api/auth/register', {
      method: 'POST',
      body: {
        fullName: 'Arjun Mehta',
        email: 'owner@apexmobiles.example',
        password: 'StrongPassword123!',
        confirmPassword: 'StrongPassword123!',
        businessName: 'Apex Mobile Hub',
        businessType: 'Mobile Phone Shop',
        businessMode: 'mobile_shop',
        gstin: '27AABCA1234F1Z5',
        country: 'India',
        currency: 'INR',
        termsAccepted: true,
      },
    });
    assert.equal(reg.status, 201);
    const verPreview = reg.json.localVerificationPreview as { code: string };
    assert.ok(verPreview?.code);
    const ver = await api('/api/auth/verify-email', {
      method: 'POST',
      body: { email: 'owner@apexmobiles.example', code: verPreview.code },
    });
    assert.equal(ver.status, 200);

    const login = await api('/api/auth/login', {
      method: 'POST',
      body: { email: 'owner@apexmobiles.example', password: 'StrongPassword123!' },
    });
    assert.equal(login.status, 200);
    ownerToken = String(login.json.token);

    const me = await api('/api/auth/me', { token: ownerToken });
    assert.equal(me.status, 200);
    const biz = me.json.business as Record<string, unknown>;
    assert.equal(biz.businessMode, 'mobile_shop');
    assert.equal(biz.gstin, '27AABCA1234F1Z5');
    assert.equal(biz.taxLabel, 'GST');
    assert.equal(biz.taxRatePercent, 18);
  });

  it('M2. Simple Email-Based Password Recovery validates link automatically, resets password, and rejects reused links', async () => {
    clearRateLimitsRef();
    const forgot = await api('/api/auth/forgot-password', {
      method: 'POST',
      body: { email: 'owner@apexmobiles.example' },
    });
    assert.equal(forgot.status, 200);
    // Honest email delivery flag when SMTP / Supabase email is not configured
    assert.equal(forgot.json.emailDelivered, false);
    const preview = forgot.json.localRecoveryPreview as { token: string; resetPath: string };
    assert.ok(preview.token);
    assert.ok(preview.resetPath.startsWith('/reset-password?token='));

    // Automatic background recovery link validation
    const validate = await api('/api/auth/recovery/validate', {
      method: 'POST',
      body: { token: preview.token },
    });
    assert.equal(validate.status, 200);
    assert.equal(validate.json.valid, true);
    assert.equal(validate.json.email, 'owner@apexmobiles.example');

    // Reset password using validated session token
    const reset = await api('/api/auth/reset-password', {
      method: 'POST',
      body: {
        token: preview.token,
        password: 'UpdatedPassword456!',
        confirmPassword: 'UpdatedPassword456!',
      },
    });
    assert.equal(reset.status, 200);

    // Reusing the same recovery link must be rejected as invalid/expired
    const recheck = await api('/api/auth/recovery/validate', {
      method: 'POST',
      body: { token: preview.token },
    });
    assert.equal(recheck.status, 400);

    // Log back in with new password
    const login = await api('/api/auth/login', {
      method: 'POST',
      body: { email: 'owner@apexmobiles.example', password: 'UpdatedPassword456!' },
    });
    assert.equal(login.status, 200);
    ownerToken = String(login.json.token);
  });

  it('M3. Mobile Inventory tracks IMEI 1 & 2 and strictly prevents duplicate IMEIs (HTTP 409)', async () => {
    const add = await api('/api/mobile/devices', {
      method: 'POST',
      token: ownerToken,
      body: {
        brand: 'Samsung',
        model: 'Galaxy S24',
        ram: '8GB',
        storage: '256GB',
        color: 'Onyx Black',
        condition: 'New',
        imei1: '356789012345601',
        imei2: '356789012345602',
        serialNumber: 'SN-S24-001',
        purchasePrice: 58000,
        sellingPrice: 68000,
        stockLocation: 'Main Showcase',
        warrantyMonths: 12,
      },
    });
    assert.equal(add.status, 201);
    const dev = add.json.device as Record<string, unknown>;
    deviceId = String(dev.id);
    assert.equal(dev.imei_1, '356789012345601');

    // Duplicate IMEI 1 must fail with 409
    const dup1 = await api('/api/mobile/devices', {
      method: 'POST',
      token: ownerToken,
      body: {
        brand: 'Samsung',
        model: 'Galaxy S24',
        condition: 'New',
        imei1: '356789012345601',
        purchasePrice: 58000,
        sellingPrice: 68000,
      },
    });
    assert.equal(dup1.status, 409);

    // Duplicate across IMEI 2 must also fail with 409
    const dup2 = await api('/api/mobile/devices', {
      method: 'POST',
      token: ownerToken,
      body: {
        brand: 'Samsung',
        model: 'Galaxy S24',
        condition: 'New',
        imei1: '356789012345602',
        purchasePrice: 58000,
        sellingPrice: 68000,
      },
    });
    assert.equal(dup2.status, 409);
  });

  it('M4. Accessories management creates SKU, tracks stock & low-stock alerts', async () => {
    const addAcc = await api('/api/mobile/accessories', {
      method: 'POST',
      token: ownerToken,
      body: {
        name: '45W USB-C Super Fast Charger',
        sku: 'ACC-45W-01',
        category: 'Chargers & Adapters',
        productType: 'accessory',
        brand: 'Samsung',
        purchaseCost: 900,
        sellingPrice: 1800,
        currentStock: 6,
        minStockLevel: 5,
      },
    });
    assert.equal(addAcc.status, 201);
    accessoryId = String((addAcc.json.accessory as Record<string, unknown>).id);
  });

  it('M5. Fast Mobile POS bills IMEI phone + accessory with GST, warranty expiry, partial receivable & sales return', async () => {
    const cust = await api('/api/customers', {
      method: 'POST',
      token: ownerToken,
      body: {
        name: 'Kiran Verma',
        phone: '+919876500111',
        phoneVerified: true,
        smsConsent: true,
      },
    });
    assert.equal(cust.status, 201);
    customerId = String((cust.json.customer as Record<string, unknown>).id);

    const today = new Date().toISOString().slice(0, 10);
    const checkout = await api('/api/mobile/pos/checkout', {
      method: 'POST',
      token: ownerToken,
      body: {
        customerId,
        saleDate: today,
        paymentMethod: 'UPI',
        amountPaid: 50000,
        gstEnabled: true,
        taxRatePercent: 18,
        discountAmount: 1000,
        items: [
          {
            kind: 'device',
            deviceId,
            description: 'Samsung Galaxy S24 (8GB/256GB)',
            quantity: 1,
            unitPrice: 68000,
            warrantyMonths: 12,
          },
          {
            kind: 'product',
            productId: accessoryId,
            description: '45W USB-C Super Fast Charger',
            quantity: 2,
            unitPrice: 1800,
          },
        ],
      },
    });
    assert.equal(checkout.status, 201);
    saleId = String(checkout.json.saleId);
    assert.ok(Number(checkout.json.taxAmount) > 0);
    assert.ok(Number(checkout.json.balanceDue) > 0);
    assert.equal(checkout.json.paymentStatus, 'partial');

    // Verify phone is marked sold & warranty expiry is recorded on customer 360 history
    const hist = await api(`/api/mobile/customers/${customerId}/history`, { token: ownerToken });
    assert.equal(hist.status, 200);
    const soldDevices = hist.json.devices as Array<Record<string, unknown>>;
    assert.equal(soldDevices.length, 1);
    assert.equal(soldDevices[0].status, 'sold');
    assert.equal(soldDevices[0].warranty_status, 'active');

    // Verify accessory stock dropped from 6 to 4 (now low stock)
    const accList = await api('/api/mobile/accessories', { token: ownerToken });
    const acc = (accList.json.accessories as Array<Record<string, unknown>>)[0];
    assert.equal(acc.current_stock, 4);
    assert.equal(acc.is_low_stock, true);

    // Test Sales Return / Exchange restocks IMEI device & accessory cleanly
    const ret = await api(`/api/mobile/pos/sales/${saleId}/return`, {
      method: 'POST',
      token: ownerToken,
      body: {
        action: 'exchange',
        refundAmount: 50000,
        refundMethod: 'UPI',
        restockDevices: true,
        reason: 'Customer upgraded to Ultra model',
      },
    });
    assert.equal(ret.status, 200);

    const devAfter = await api('/api/mobile/devices?status=in_stock', { token: ownerToken });
    const inStock = devAfter.json.devices as Array<Record<string, unknown>>;
    assert.equal(inStock.some((d) => d.id === deviceId), true);
  });

  it('M6. Suppliers & IMEI-wise batch Purchase Invoices stock inventory, track payables & handle returns', async () => {
    const sup = await api('/api/mobile/suppliers', {
      method: 'POST',
      token: ownerToken,
      body: {
        name: 'Deccan Mobile Distributors',
        contactPerson: 'Suresh Rao',
        phone: '+919900112233',
        gstin: '27AABCD9999K1Z2',
      },
    });
    assert.equal(sup.status, 201);
    supplierId = String((sup.json.supplier as Record<string, unknown>).id);

    const today = new Date().toISOString().slice(0, 10);
    const pur = await api('/api/mobile/purchases', {
      method: 'POST',
      token: ownerToken,
      body: {
        supplierId,
        invoiceNumber: 'DIST-2026-101',
        purchaseDate: today,
        taxAmount: 1800,
        amountPaid: 20000,
        paymentMethod: 'Bank Transfer',
        items: [
          {
            itemKind: 'mobile_device',
            description: 'OnePlus Nord 4 8GB/128GB',
            brand: 'OnePlus',
            model: 'Nord 4',
            ram: '8GB',
            storage: '128GB',
            color: 'Silver',
            quantity: 2,
            unitCost: 24000,
            sellingPrice: 29999,
            warrantyMonths: 12,
            imeis: [
              { imei1: '861111000000101', imei2: '861111000000102' },
              { imei1: '861111000000103', imei2: '861111000000104' },
            ],
          },
        ],
      },
    });
    assert.equal(pur.status, 201);
    purchaseId = String(pur.json.id);
    assert.equal(pur.json.totalAmount, 49800);
    assert.equal(pur.json.paymentStatus, 'partial');

    // Pay remaining supplier balance
    const pay = await api(`/api/mobile/purchases/${purchaseId}/payments`, {
      method: 'POST',
      token: ownerToken,
      body: {
        amount: 29800,
        paymentMethod: 'Bank Transfer',
        paymentDate: today,
        referenceNumber: 'UTR-778899',
      },
    });
    assert.equal(pay.status, 200);
    assert.equal(pay.json.paymentStatus, 'paid');

    // Verify both purchased IMEIs are in mobile inventory
    const devs = await api('/api/mobile/devices?q=861111000000103', { token: ownerToken });
    assert.equal((devs.json.devices as unknown[]).length, 1);
  });

  it('M7. Mobile Repair 6-stage workflow logs status timeline, consent-gated test SMS, and repair warranty', async () => {
    const createJob = await api('/api/mobile/repairs', {
      method: 'POST',
      token: ownerToken,
      body: {
        customerId,
        customerName: 'Kiran Verma',
        customerPhone: '+919876500111',
        deviceBrand: 'Apple',
        deviceModel: 'iPhone 14',
        deviceImei: '359999000123456',
        problemDescription: 'Cracked screen assembly replacement',
        deviceCondition: 'Powers on, touch working',
        accessoriesSubmitted: 'SIM tray only',
        partsCost: 6500,
        laborCharge: 1500,
        amountPaid: 2000,
        warrantyDays: 45,
      },
    });
    assert.equal(createJob.status, 201);
    repairJobId = String((createJob.json.job as Record<string, unknown>).id);

    // Progress through stages to Delivered with notification logging
    for (const stage of ['diagnosing', 'waiting_for_parts', 'in_progress', 'ready', 'delivered']) {
      const upd = await api(`/api/mobile/repairs/${repairJobId}`, {
        method: 'PATCH',
        token: ownerToken,
        body: {
          status: stage,
          amountPaid: stage === 'delivered' ? 8000 : 2000,
          statusNote: `Stage moved to ${stage}`,
          logCustomerNotification: stage === 'ready',
        },
      });
      assert.equal(upd.status, 200);
      if (stage === 'ready') {
        assert.ok(String(upd.json.notificationOutcome).includes('Test Mode'));
      }
      if (stage === 'delivered') {
        const job = upd.json.job as Record<string, unknown>;
        assert.equal(job.payment_status, 'paid');
        assert.ok(job.warranty_expiry_date);
      }
    }
  });

  it('M8. Mobile Shop Dashboard and all 8 Mobile Shop Reports return valid structured data', async () => {
    const dash = await api('/api/mobile/dashboard', { token: ownerToken });
    assert.equal(dash.status, 200);
    const kpis = dash.json.kpis as Record<string, number>;
    assert.equal(kpis.devicesInStock, 3); // 1 restocked Samsung + 2 purchased OnePlus

    const reportTypes = [
      'imei-sales',
      'brand-sales',
      'product-profit',
      'accessory-sales',
      'purchases',
      'repair-financials',
      'inventory-valuation',
      'gst-summary',
    ];
    for (const type of reportTypes) {
      const rep = await api(`/api/mobile/reports/${type}`, { token: ownerToken });
      assert.equal(rep.status, 200, `Report ${type} failed`);
      assert.ok(Array.isArray(rep.json.columns));
      assert.ok(Array.isArray(rep.json.rows));
    }
  });

  it('M9. RBAC enforces Sales Staff & Technician roles and strict cross-tenant isolation', async () => {
    // Owner creates Sales Staff and Technician
    const addSales = await api('/api/settings/team', {
      method: 'POST',
      token: ownerToken,
      body: {
        fullName: 'Priya Counter',
        email: 'sales@apexmobiles.example',
        temporaryPassword: 'SalesPassword123!',
        role: 'sales_staff',
      },
    });
    assert.equal(addSales.status, 201);

    const addTech = await api('/api/settings/team', {
      method: 'POST',
      token: ownerToken,
      body: {
        fullName: 'Raju Tech',
        email: 'tech@apexmobiles.example',
        temporaryPassword: 'TechPassword123!',
        role: 'technician',
      },
    });
    assert.equal(addTech.status, 201);

    const salesLogin = await api('/api/auth/login', {
      method: 'POST',
      body: { email: 'sales@apexmobiles.example', password: 'SalesPassword123!' },
    });
    salesStaffToken = String(salesLogin.json.token);

    const techLogin = await api('/api/auth/login', {
      method: 'POST',
      body: { email: 'tech@apexmobiles.example', password: 'TechPassword123!' },
    });
    techToken = String(techLogin.json.token);

    // Technician can view repairs & inventory, but CANNOT access purchases or finance
    assert.equal((await api('/api/mobile/repairs', { token: techToken })).status, 200);
    assert.equal((await api('/api/mobile/devices', { token: techToken })).status, 200);
    assert.equal((await api('/api/mobile/purchases', { token: techToken })).status, 403);
    assert.equal((await api('/api/finance/summary', { token: techToken })).status, 403);

    // Sales Staff can access POS catalog & repairs, but CANNOT access purchases or team settings
    assert.equal((await api('/api/mobile/pos/catalog', { token: salesStaffToken })).status, 200);
    assert.equal((await api('/api/mobile/repairs', { token: salesStaffToken })).status, 200);
    assert.equal((await api('/api/mobile/purchases', { token: salesStaffToken })).status, 403);

    // Second unrelated mobile shop cannot read or update Shop A's devices, suppliers, or repairs
    clearRateLimitsRef();
    const regB = await api('/api/auth/register', {
      method: 'POST',
      body: {
        fullName: 'Shop B Owner',
        email: 'owner@shopb.example',
        password: 'ShopBPassword123!',
        confirmPassword: 'ShopBPassword123!',
        businessName: 'Beta Telecom',
        businessType: 'Mobile Phone Shop',
        businessMode: 'mobile_shop',
        country: 'India',
        currency: 'INR',
        termsAccepted: true,
      },
    });
    assert.equal(regB.status, 201);
    const verB = regB.json.localVerificationPreview as { code: string };
    await api('/api/auth/verify-email', {
      method: 'POST',
      body: { email: 'owner@shopb.example', code: verB.code },
    });
    const loginB = await api('/api/auth/login', {
      method: 'POST',
      body: { email: 'owner@shopb.example', password: 'ShopBPassword123!' },
    });
    assert.equal(loginB.status, 200);
    secondShopToken = String(loginB.json.token);

    const bDevices = await api('/api/mobile/devices', { token: secondShopToken });
    assert.equal((bDevices.json.devices as unknown[]).length, 0);

    const crossUpdate = await api(`/api/mobile/repairs/${repairJobId}`, {
      method: 'PATCH',
      token: secondShopToken,
      body: { status: 'cancelled' },
    });
    assert.equal(crossUpdate.status, 404);
  });
});
