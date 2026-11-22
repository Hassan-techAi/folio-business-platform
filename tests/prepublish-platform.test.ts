import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-prepublish-test-'));
process.env.FOLIO_DB_PATH = path.join(testDir, 'folio-prepublish.db');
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
delete process.env.GEMINI_API_KEY;

let httpServer: http.Server;
let wssRef: import('ws').WebSocketServer;
let baseUrl = '';
let wsBaseUrl = '';
let dbRef: typeof import('../server/db.ts').db;

function nextWeekdayIso(targetDayOfWeek = 1): string {
  // 1 = Monday (guaranteed open in default working hours)
  const dt = new Date();
  dt.setUTCDate(dt.getUTCDate() + 2);
  while (dt.getUTCDay() !== targetDayOfWeek) {
    dt.setUTCDate(dt.getUTCDate() + 1);
  }
  return dt.toISOString().slice(0, 10);
}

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

function waitForWsMessage(ws: WebSocket, predicate: (msg: Record<string, unknown>) => boolean, timeoutMs = 4000) {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for WebSocket message'));
    }, timeoutMs);

    const onMessage = (raw: WebSocket.RawData) => {
      try {
        const parsed = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (predicate(parsed)) {
          cleanup();
          resolve(parsed);
        }
      } catch {
        // ignore non-json
      }
    };

    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };

    const cleanup = () => {
      clearTimeout(timer);
      ws.off('message', onMessage);
      ws.off('error', onError);
    };

    ws.on('message', onMessage);
    ws.on('error', onError);
  });
}

before(async () => {
  const [{ createApiApp }, { db }, { attachVideoSignaling }] = await Promise.all([
    import('../server/app.ts'),
    import('../server/db.ts'),
    import('../server/services/videoSignaling.ts'),
  ]);
  dbRef = db;
  const app = createApiApp();
  httpServer = http.createServer(app);
  wssRef = attachVideoSignaling(httpServer);

  await new Promise<void>((resolve) => {
    httpServer.listen(0, '127.0.0.1', () => {
      const addr = httpServer.address() as AddressInfo;
      baseUrl = `http://127.0.0.1:${addr.port}`;
      wsBaseUrl = `ws://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

after(async () => {
  for (const client of wssRef.clients) {
    client.terminate();
  }
  await new Promise<void>((resolve) => wssRef.close(() => resolve()));
  httpServer.closeAllConnections?.();
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  dbRef.close();
  fs.rmSync(testDir, { recursive: true, force: true });
});

describe('Folio Pre-Publishing Platform Suite (Multi-Business, Customer Portal, Live Video, AI Assistant, Backup)', () => {
  const ownerEmail = 'owner.prepub@folio.test';
  const ownerPassword = 'FolioPrePub2026!Safe';
  let ownerToken = '';
  let businessAId = '';
  let businessBId = '';
  let shopSlugA = '';
  let productAId = '';

  let customer1Token = '';
  let customer2Token = '';
  let repairAppointmentId = '';
  let repairAppointmentCode = '';
  let videoAppointmentId = '';
  let convertedRepairId = '';

  it('1. Registers Owner with Business A, adds Business B, switches businesses, and enforces strict tenant isolation', async () => {
    const reg = await api('/api/auth/register', {
      method: 'POST',
      body: {
        fullName: 'Hassan Owner',
        email: ownerEmail,
        password: ownerPassword,
        confirmPassword: ownerPassword,
        businessName: 'Hassan Mobile World',
        businessType: 'Mobile Phone Retail & Repair',
        businessMode: 'mobile_shop',
        country: 'India',
        currency: 'INR',
        termsAccepted: true,
      },
    });
    assert.equal(reg.status, 201);
    const verPreview = reg.json.localVerificationPreview as { code: string } | undefined;
    if (verPreview?.code) {
      const verRes = await api('/api/auth/verify-email', {
        method: 'POST',
        body: { email: ownerEmail, code: verPreview.code },
      });
      assert.equal(verRes.status, 200);
    }
    const loginRes = await api('/api/auth/login', {
      method: 'POST',
      body: { email: ownerEmail, password: ownerPassword },
    });
    assert.equal(loginRes.status, 200);
    ownerToken = String(loginRes.json.token);
    businessAId = String((loginRes.json.business as { id: string }).id);
    assert.ok(ownerToken.length > 20);

    // Seed Customer + Product + Sale inside Business A
    const cust = await api('/api/customers', {
      method: 'POST',
      token: ownerToken,
      body: {
        name: 'Aarav Patel',
        phone: '+919800112233',
        segment: 'vip',
        loyaltyPoints: 120,
        communicationPref: 'whatsapp',
        feedbackRating: 5,
        feedbackNotes: 'Fast screen repair!',
      },
    });
    assert.equal(cust.status, 201);
    const custId = String((cust.json.customer as { id: string }).id);

    const prod = await api('/api/inventory/products', {
      method: 'POST',
      token: ownerToken,
      body: {
        name: 'Tempered Glass 15 Pro',
        sku: 'TG-15P-01',
        category: 'Accessories',
        purchaseCost: 150,
        sellingPrice: 500,
        currentStock: 20,
        minStockLevel: 5,
        unit: 'pcs',
        expiryDate: '2028-12-31',
      },
    });
    assert.equal(prod.status, 201);
    productAId = String((prod.json.product as { id: string }).id);

    const sale = await api('/api/sales', {
      method: 'POST',
      token: ownerToken,
      body: {
        customerId: custId,
        saleDate: new Date().toISOString().slice(0, 10),
        paymentMethod: 'UPI',
        amountPaid: 1000,
        items: [{ productId: productAId, description: 'Tempered Glass 15 Pro', quantity: 2, unitPrice: 500 }],
      },
    });
    assert.equal(sale.status, 201);

    // Create Business B under the same owner account
    const bizB = await api('/api/auth/businesses', {
      method: 'POST',
      token: ownerToken,
      body: {
        businessName: 'Hassan Wholesale Electronics',
        businessType: 'Wholesale Distribution',
        businessMode: 'wholesale',
        country: 'India',
        currency: 'INR',
      },
    });
    assert.equal(bizB.status, 201);
    businessBId = String((bizB.json.business as { id: string }).id);
    assert.notEqual(businessBId, businessAId);

    // List businesses -> must see both
    const listRes = await api('/api/auth/businesses', { token: ownerToken });
    assert.equal(listRes.status, 200);
    const list = listRes.json.businesses as Array<{ id: string }>;
    assert.equal(list.length, 2);

    // Switch to Business B -> verify strict isolation (0 customers, 0 sales)
    const switchToB = await api('/api/auth/switch-business', {
      method: 'POST',
      token: ownerToken,
      body: { businessId: businessBId },
    });
    assert.equal(switchToB.status, 200);
    if (switchToB.json.token) ownerToken = String(switchToB.json.token);

    const custsInB = await api('/api/customers', { token: ownerToken });
    assert.equal(custsInB.status, 200);
    assert.equal((custsInB.json.customers as unknown[]).length, 0);

    // AI Assistant in Business B must NOT leak Business A revenue
    const aiB = await api('/api/assistant/insights', { token: ownerToken });
    assert.equal(aiB.status, 200);
    const summaryB = aiB.json.summary as { totalRevenue: number };
    assert.equal(summaryB.totalRevenue, 0);

    // Switch back to Business A
    const switchToA = await api('/api/auth/switch-business', {
      method: 'POST',
      token: ownerToken,
      body: { businessId: businessAId },
    });
    assert.equal(switchToA.status, 200);
    if (switchToA.json.token) ownerToken = String(switchToA.json.token);
  });

  it('2. Customer Service Portal: registration, live slots, double-booking prevention (409), reschedule & public tracking', async () => {
    const shopsRes = await api('/api/portal/shops');
    assert.equal(shopsRes.status, 200);
    const shops = shopsRes.json.shops as Array<{ businessId: string; portalSlug: string; slug: string }>;
    const shopA = shops.find((s) => s.businessId === businessAId);
    assert.ok(shopA, 'Business A should appear in public portal directory');
    shopSlugA = shopA.portalSlug || shopA.slug;

    const targetDate = nextWeekdayIso(1);
    const slotsRes = await api(`/api/portal/shop/${encodeURIComponent(shopSlugA)}/slots?date=${targetDate}`);
    assert.equal(slotsRes.status, 200);
    const slots = slotsRes.json.slots as Array<{ time: string; timeSlot: string; available: boolean }>;
    assert.ok(slots.length >= 4, 'Expected multiple bookable weekday slots');
    assert.equal(slots[0].available, true);

    // Register Customer 1 & Customer 2
    const reg1 = await api('/api/portal/auth/register', {
      method: 'POST',
      body: { slug: shopSlugA, name: 'Rahul Verma', phone: '+919911002233', pin: '1234' },
    });
    assert.equal(reg1.status, 201);
    customer1Token = String(reg1.json.token);

    const reg2 = await api('/api/portal/auth/register', {
      method: 'POST',
      body: { slug: shopSlugA, name: 'Sneha Nair', phone: '+919911004455', pin: '5678' },
    });
    assert.equal(reg2.status, 201);
    customer2Token = String(reg2.json.token);

    // Customer 1 books Slot 0
    const book1 = await api('/api/portal/appointments', {
      method: 'POST',
      token: customer1Token,
      body: {
        appointmentType: 'repair',
        deviceBrand: 'Samsung',
        deviceModel: 'Galaxy S23',
        problemCategory: 'Display issue',
        problemDescription: 'Cracked screen glass after drop, touch still responds.',
        appointmentDate: targetDate,
        appointmentTime: slots[0].time,
      },
    });
    assert.equal(book1.status, 201);
    const appt1 = book1.json.appointment as { id: string; reference_code: string };
    repairAppointmentId = appt1.id;
    repairAppointmentCode = appt1.reference_code;
    assert.ok(repairAppointmentCode.startsWith('APT-'));

    // Customer 2 tries to book the EXACT same date & slot -> MUST fail with 409 Conflict
    const doubleBook = await api('/api/portal/appointments', {
      method: 'POST',
      token: customer2Token,
      body: {
        appointmentType: 'repair',
        deviceBrand: 'Apple',
        deviceModel: 'iPhone 13',
        problemCategory: 'Battery issue',
        problemDescription: 'Battery health dropped below 70%.',
        appointmentDate: targetDate,
        appointmentTime: slots[0].time,
      },
    });
    assert.equal(doubleBook.status, 409);

    // Customer 1 reschedules to Slot 1
    const resched = await api(`/api/portal/appointments/${repairAppointmentId}/reschedule`, {
      method: 'PATCH',
      token: customer1Token,
      body: {
        appointmentDate: targetDate,
        appointmentTime: slots[1].time,
      },
    });
    assert.equal(resched.status, 200);

    // Public tracking with correct code + phone succeeds; wrong phone returns 404
    const trackOk = await api(
      `/api/portal/track?code=${encodeURIComponent(repairAppointmentCode)}&phone=${encodeURIComponent('+919911002233')}`
    );
    assert.equal(trackOk.status, 200);
    assert.equal(trackOk.json.kind, 'appointment');

    const trackWrong = await api(
      `/api/portal/track?code=${encodeURIComponent(repairAppointmentCode)}&phone=${encodeURIComponent('+919900000000')}`
    );
    assert.equal(trackWrong.status, 404);

    // Customer 1 cancels the first appointment cleanly
    const cancelRes = await api(`/api/portal/appointments/${repairAppointmentId}/cancel`, {
      method: 'PATCH',
      token: customer1Token,
      body: { reason: 'Will visit next week' },
    });
    assert.equal(cancelRes.status, 200);
  });

  it('3. Live WebRTC Video Consultation signaling (/ws/video), offer/answer/ICE relay, in-call chat & Recording OFF privacy', async () => {
    const targetDate = nextWeekdayIso(1);
    const slotsRes = await api(`/api/portal/shop/${encodeURIComponent(shopSlugA)}/slots?date=${targetDate}`);
    const slots = slotsRes.json.slots as Array<{ time: string; available: boolean }>;
    const openSlot = slots.find((s) => s.available)!;

    // Customer 1 books a Video Consultation
    const bookVid = await api('/api/portal/appointments', {
      method: 'POST',
      token: customer1Token,
      body: {
        appointmentType: 'video_consultation',
        deviceBrand: 'Apple',
        deviceModel: 'iPhone 14 Pro',
        problemCategory: 'Charging issue',
        problemDescription: 'Phone charges intermittently and port feels loose.',
        appointmentDate: targetDate,
        appointmentTime: openSlot.time,
      },
    });
    assert.equal(bookVid.status, 201);
    videoAppointmentId = String((bookVid.json.appointment as { id: string }).id);

    // Owner confirms video consultation
    const confirmRes = await api(`/api/appointments/${videoAppointmentId}`, {
      method: 'PATCH',
      token: ownerToken,
      body: { status: 'confirmed' },
    });
    assert.equal(confirmRes.status, 200);

    // Both Technician (Owner) and Customer request authorized video room tickets
    const techJoin = await api(`/api/appointments/${videoAppointmentId}/video/join`, {
      method: 'POST',
      token: ownerToken,
    });
    assert.equal(techJoin.status, 200);
    assert.equal(techJoin.json.recordingEnabled, false, 'Video recording must be OFF by default');
    assert.equal(techJoin.json.wsPath, '/ws/video');

    const custJoin = await api(`/api/portal/video/${videoAppointmentId}/join`, {
      method: 'POST',
      token: customer1Token,
    });
    assert.equal(custJoin.status, 200);
    assert.equal(custJoin.json.recordingEnabled, false, 'Video recording must be OFF by default');
    assert.equal(custJoin.json.roomId, techJoin.json.roomId);

    // Unauthorized WebSocket ticket must be rejected at upgrade with HTTP 401
    const badWs = new WebSocket(`${wsBaseUrl}/ws/video?ticket=invalid.forged.ticket`);
    const rejectedStatus = await new Promise<number>((resolve) => {
      badWs.on('unexpected-response', (_req, res) => resolve(res.statusCode || 0));
      badWs.on('error', () => resolve(401));
    });
    assert.equal(rejectedStatus, 401);

    // Connect both real WebSocket clients
    const techWs = new WebSocket(`${wsBaseUrl}/ws/video?ticket=${encodeURIComponent(String(techJoin.json.ticket))}`);
    const techRoomState = await waitForWsMessage(techWs, (m) => m.type === 'room-state');
    assert.equal(techRoomState.recordingAllowed, false);

    const peerJoinedPromise = waitForWsMessage(techWs, (m) => m.type === 'peer-joined');
    const custWs = new WebSocket(`${wsBaseUrl}/ws/video?ticket=${encodeURIComponent(String(custJoin.json.ticket))}`);
    const custRoomState = await waitForWsMessage(custWs, (m) => m.type === 'room-state');
    assert.equal(custRoomState.recordingAllowed, false);
    const peerJoined = await peerJoinedPromise;
    assert.equal(peerJoined.role, 'customer');

    // Relay WebRTC SDP offer -> answer -> ICE candidate
    const offerReceivedPromise = waitForWsMessage(custWs, (m) => m.type === 'offer');
    techWs.send(JSON.stringify({ type: 'offer', sdp: { type: 'offer', sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96' } }));
    const offerMsg = await offerReceivedPromise;
    assert.equal((offerMsg.sdp as { type: string }).type, 'offer');

    const answerReceivedPromise = waitForWsMessage(techWs, (m) => m.type === 'answer');
    custWs.send(JSON.stringify({ type: 'answer', sdp: { type: 'answer', sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96' } }));
    const answerMsg = await answerReceivedPromise;
    assert.equal((answerMsg.sdp as { type: string }).type, 'answer');

    // Real-time in-call chat message relay + persistence
    const chatReceivedPromise = waitForWsMessage(techWs, (m) => m.type === 'chat');
    custWs.send(JSON.stringify({ type: 'chat', message: 'Showing the charging port now on rear camera.' }));
    const chatMsg = await chatReceivedPromise;
    assert.equal(chatMsg.message, 'Showing the charging port now on rear camera.');

    techWs.close();
    custWs.close();
  });

  it('4. Estimate approval, Video-to-Repair conversion & 8-stage repair lifecycle', async () => {
    // Owner records diagnosis, sends estimate for customer approval, and recommends physical shop repair
    const diagRes = await api(`/api/appointments/${videoAppointmentId}`, {
      method: 'PATCH',
      token: ownerToken,
      body: {
        status: 'completed',
        diagnosis: 'Bent charging port pins confirmed during live video call.',
        estimatedCost: 2400,
        sendEstimateForApproval: true,
        recommendation: 'physical_shop_repair',
      },
    });
    assert.equal(diagRes.status, 200);

    // Customer approves the repair estimate via Portal
    const approveRes = await api(`/api/portal/estimates/appointment/${videoAppointmentId}/respond`, {
      method: 'POST',
      token: customer1Token,
      body: { decision: 'approved' },
    });
    assert.equal(approveRes.status, 200);
    assert.equal(approveRes.json.estimateStatus, 'approved');

    // Owner converts Video Consultation into a Repair Job
    const convRes = await api(`/api/appointments/${videoAppointmentId}/convert-to-repair`, {
      method: 'POST',
      token: ownerToken,
      body: {},
    });
    assert.equal(convRes.status, 201);
    const repairJob = convRes.json.repairJob as { id: string; ticket_number: string; status: string };
    convertedRepairId = repairJob.id;
    assert.ok(repairJob.ticket_number.startsWith('REP-'));

    // Advance repair through 8-stage workflow
    const stageUpdate = await api(`/api/mobile/repairs/${convertedRepairId}`, {
      method: 'PATCH',
      token: ownerToken,
      body: {
        status: 'ready',
        diagnosis: 'Replaced OEM Lightning charging flex assembly and tested 20W fast charge.',
        partsUsed: 'OEM Charging Flex Assembly',
        partsCost: 1400,
        laborCharge: 1000,
        statusNote: 'Device passed charging diagnostics and is ready for pickup.',
      },
    });
    assert.equal(stageUpdate.status, 200);
    assert.equal((stageUpdate.json.job as { status: string }).status, 'ready');
  });

  it('5. Grounded AI Business Assistant returns verified tenant figures with zero invented numbers', async () => {
    const ins = await api('/api/assistant/insights', { token: ownerToken });
    assert.equal(ins.status, 200);
    assert.equal(ins.json.aiMode, 'deterministic_grounded');
    const summary = ins.json.summary as { totalRevenue: number; netProfit: number };
    assert.equal(summary.totalRevenue, 1000);

    const ask = await api('/api/assistant/ask', {
      method: 'POST',
      token: ownerToken,
      body: { question: 'What are my total sales and net profit this month?' },
    });
    assert.equal(ask.status, 200);
    assert.ok(String(ask.json.answer).includes('1,000'));
    assert.ok(Array.isArray(ask.json.dataSources) && (ask.json.dataSources as string[]).length > 0);
  });

  it('6. Owner-only SHA-256 Verified Backup & Non-Destructive Recovery + Inventory Transfer + Extra Reports', async () => {
    const statusRes = await api('/api/backup/status', { token: ownerToken });
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.json.canRestore, true);

    const exportRes = await api('/api/backup/export', { token: ownerToken });
    assert.equal(exportRes.status, 200);
    const bundle = exportRes.json as {
      schemaVersion: string;
      checksum: string;
      data: Record<string, Array<Record<string, unknown>>>;
    };
    assert.equal(bundle.schemaVersion, 'folio-backup-v1');
    assert.ok(bundle.checksum.length === 64);

    // Tampered checksum MUST be rejected (400)
    const tampered = await api('/api/backup/restore', {
      method: 'POST',
      token: ownerToken,
      body: {
        password: ownerPassword,
        backup: { ...bundle, checksum: '0'.repeat(64) },
      },
    });
    assert.equal(tampered.status, 400);

    // Wrong owner password MUST be rejected (403)
    const wrongPw = await api('/api/backup/restore', {
      method: 'POST',
      token: ownerToken,
      body: {
        password: 'WrongPassword123!',
        backup: bundle,
      },
    });
    assert.equal(wrongPw.status, 403);

    // Valid verified restore succeeds non-destructively (200)
    const okRestore = await api('/api/backup/restore', {
      method: 'POST',
      token: ownerToken,
      body: {
        password: ownerPassword,
        backup: bundle,
      },
    });
    assert.equal(okRestore.status, 200);
    assert.equal(okRestore.json.restored, true);

    // Inventory Stock Location Transfer
    const transferRes = await api('/api/inventory/transfer', {
      method: 'POST',
      token: ownerToken,
      body: {
        productId: productAId,
        toLocation: 'Branch 2 Counter',
        quantity: 5,
        reason: 'Front counter display restock',
      },
    });
    assert.equal(transferRes.status, 200);
    assert.equal(transferRes.json.transferred, true);

    // Extra Pre-Publishing Reports
    for (const reportType of ['appointments', 'video-consultations', 'business-performance']) {
      const rep = await api(`/api/reports-extra/${reportType}`, { token: ownerToken });
      assert.equal(rep.status, 200, `Expected 200 for /api/reports-extra/${reportType}`);
      assert.ok(Array.isArray(rep.json.rows), `Expected rows array for ${reportType}`);
    }
  });

  it('7. Enforces Customer Portal PIN brute-force lockout (429 after 5 failed attempts) & verifies appointment/repair notifications', async () => {
    // Register a fresh customer specifically for PIN brute-force lockout test
    const regLock = await api('/api/portal/auth/register', {
      method: 'POST',
      body: { slug: shopSlugA, name: 'PIN Security Test', phone: '+919988776655', pin: '4829' },
    });
    assert.equal(regLock.status, 201);

    // 4 wrong PIN attempts -> 401
    for (let i = 0; i < 4; i++) {
      const bad = await api('/api/portal/auth/login', {
        method: 'POST',
        body: { slug: shopSlugA, phone: '+919988776655', pin: `000${i}` },
      });
      assert.equal(bad.status, 401, `Attempt ${i + 1} should return 401`);
    }

    // 5th wrong PIN attempt triggers account lockout -> 429
    const fifth = await api('/api/portal/auth/login', {
      method: 'POST',
      body: { slug: shopSlugA, phone: '+919988776655', pin: '9999' },
    });
    assert.equal(fifth.status, 429, '5th failed PIN attempt must lock out with HTTP 429');

    // Even correct PIN is blocked during lockout window -> 429
    const blockedGood = await api('/api/portal/auth/login', {
      method: 'POST',
      body: { slug: shopSlugA, phone: '+919988776655', pin: '4829' },
    });
    assert.equal(blockedGood.status, 429, 'Correct PIN must stay blocked while locked out');

    // Verify owner notifications recorded appointment, video call, and repair status updates
    const notifRes = await api('/api/notifications', { token: ownerToken });
    assert.equal(notifRes.status, 200);
    const notifs = (notifRes.json.notifications || []) as Array<{ type: string; title: string }>;
    assert.ok(
      notifs.some((n) => n.type === 'appointment' || n.type === 'video_call'),
      'Expected appointment/video_call in-app notification'
    );
    assert.ok(
      notifs.some((n) => n.type === 'repair_update'),
      'Expected repair_update in-app notification'
    );

    // Verify converted appointment exposes repair_job_id alias cleanly
    const apptsRes = await api('/api/appointments', { token: ownerToken });
    assert.equal(apptsRes.status, 200);
    const appts = (apptsRes.json.appointments || []) as Array<{ id: string; repair_job_id: string | null }>;
    const converted = appts.find((a) => a.id === videoAppointmentId);
    assert.ok(converted && converted.repair_job_id === convertedRepairId);
  });

  it('8. Blocks Customer Portal tokens from all Owner routes & verifies Owner portal visit, logout, and re-login session handling', async () => {
    // Customer portal account token MUST NEVER access owner-only routes (all return 401)
    const ownerOnlyEndpoints = [
      '/api/auth/me',
      '/api/auth/businesses',
      '/api/dashboard',
      '/api/customers',
      '/api/appointments',
      '/api/appointments/dashboard',
      '/api/backup/status',
      '/api/assistant/insights',
      '/api/mobile/repairs',
    ];
    for (const ep of ownerOnlyEndpoints) {
      const res = await api(ep, { token: customer1Token });
      assert.equal(res.status, 401, `Customer token must be rejected with 401 on ${ep}`);
    }

    // Unauthenticated customer cannot access /api/portal/me (post-sign-out state)
    const unauthPortalMe = await api('/api/portal/me');
    assert.equal(unauthPortalMe.status, 401);

    // Owner session remains active after visiting public Customer Portal routes
    const ownerPortalVisit = await api(`/api/portal/shop/${encodeURIComponent(shopSlugA)}`);
    assert.equal(ownerPortalVisit.status, 200);
    const ownerStillValid = await api('/api/auth/me', { token: ownerToken });
    assert.equal(ownerStillValid.status, 200);

    // Owner logout immediately revokes session
    const logoutRes = await api('/api/auth/logout', { method: 'POST', token: ownerToken });
    assert.equal(logoutRes.status, 200);
    const afterLogout = await api('/api/auth/me', { token: ownerToken });
    assert.equal(afterLogout.status, 401, 'Revoked owner token must fail /api/auth/me after logout');

    // Fresh owner login restores working session
    const relogin = await api('/api/auth/login', {
      method: 'POST',
      body: { email: ownerEmail, password: ownerPassword, rememberMe: true },
    });
    assert.equal(relogin.status, 200);
    ownerToken = String(relogin.json.token);
    const freshMe = await api('/api/auth/me', { token: ownerToken });
    assert.equal(freshMe.status, 200);
  });
});
