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
import { getSmsAdapterConfig } from '../services/smsReminders.ts';
import { loadProfileNameMap, parseJsonField, toFlag, toNum } from '../services/supabase.ts';

const router = Router();
router.use(requireAuth);

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function addDaysIso(dateStr: string, days: number): string | null {
  if (!days || days <= 0) return null;
  const d = new Date(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return null;
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function normalizeImei(val?: string | null): string {
  return (val || '').replace(/\s+/g, '').trim();
}

// ===================================================
// C. PURCHASES & SUPPLIERS
// ===================================================

router.get('/suppliers', requirePermission('manage_purchases'), async (req: AuthedRequest, res) => {
  const { businessId } = req.auth!;

  if (req.supabase) {
    const supabase = req.supabase;
    const [supRes, invRes, payRes] = await Promise.all([
      supabase.from('suppliers').select('*').eq('business_id', businessId).order('name', { ascending: true }),
      supabase
        .from('purchase_invoices')
        .select('supplier_id, total_amount, amount_paid, status')
        .eq('business_id', businessId),
      supabase
        .from('supplier_payments')
        .select('supplier_id, amount')
        .eq('business_id', businessId),
    ]);

    if (supRes.error) {
      res.status(500).json({ error: supRes.error.message });
      return;
    }

    const totals = new Map<string, { purchased: number; paid: number; invoiceCount: number }>();
    for (const inv of invRes.data || []) {
      if (inv.status === 'returned') continue;
      const sid = String(inv.supplier_id);
      const cur = totals.get(sid) || { purchased: 0, paid: 0, invoiceCount: 0 };
      cur.purchased = round2(cur.purchased + toNum(inv.total_amount));
      cur.paid = round2(cur.paid + toNum(inv.amount_paid));
      cur.invoiceCount += 1;
      totals.set(sid, cur);
    }

    const paymentCounts = new Map<string, number>();
    for (const p of payRes.data || []) {
      const sid = String(p.supplier_id);
      paymentCounts.set(sid, (paymentCounts.get(sid) || 0) + 1);
    }

    const suppliers = (supRes.data || []).map((s) => {
      const t = totals.get(String(s.id)) || { purchased: 0, paid: 0, invoiceCount: 0 };
      return {
        ...s,
        total_purchased: t.purchased,
        total_paid: t.paid,
        outstanding_balance: Math.max(0, round2(t.purchased - t.paid)),
        invoice_count: t.invoiceCount,
        payment_count: paymentCounts.get(String(s.id)) || 0,
      };
    });

    res.json({ suppliers });
    return;
  }

  const rows = db
    .prepare(
      `SELECT s.*,
        COALESCE((SELECT SUM(pi.total_amount) FROM purchase_invoices pi WHERE pi.supplier_id = s.id AND pi.business_id = s.business_id AND pi.status <> 'returned'), 0) AS total_purchased,
        COALESCE((SELECT SUM(pi.amount_paid) FROM purchase_invoices pi WHERE pi.supplier_id = s.id AND pi.business_id = s.business_id AND pi.status <> 'returned'), 0) AS total_paid,
        COALESCE((SELECT COUNT(*) FROM purchase_invoices pi WHERE pi.supplier_id = s.id AND pi.business_id = s.business_id AND pi.status <> 'returned'), 0) AS invoice_count
       FROM suppliers s
       WHERE s.business_id = ?
       ORDER BY s.name ASC`
    )
    .all(businessId) as Array<Record<string, unknown>>;

  const suppliers = rows.map((s) => ({
    ...s,
    outstanding_balance: Math.max(0, round2(Number(s.total_purchased || 0) - Number(s.total_paid || 0))),
  }));

  res.json({ suppliers });
});

const supplierSchema = z.object({
  name: z.string().trim().min(2, 'Supplier name is required.').max(140),
  contactPerson: z.string().trim().max(120).optional().default(''),
  phone: z.string().trim().max(40).optional().default(''),
  email: z.string().trim().max(160).optional().default(''),
  gstin: z.string().trim().max(32).optional().default(''),
  address: z.string().trim().max(300).optional().default(''),
  notes: z.string().trim().max(400).optional().default(''),
});

router.post('/suppliers', requirePermission('manage_purchases'), async (req: AuthedRequest, res) => {
  const parsed = supplierSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid supplier details.' });
    return;
  }

  const { businessId, userId } = req.auth!;
  const d = parsed.data;
  const now = new Date().toISOString();
  const id = generateId();

  if (req.supabase) {
    const { data, error } = await req.supabase
      .from('suppliers')
      .insert({
        id,
        business_id: businessId,
        name: d.name,
        contact_person: d.contactPerson,
        phone: d.phone,
        email: d.email,
        gstin: d.gstin.toUpperCase(),
        address: d.address,
        notes: d.notes,
        created_at: now,
        updated_at: now,
      })
      .select('*')
      .single();
    if (error) {
      res.status(500).json({ error: error.message });
      return;
    }
    recordAuditLog({
      businessId,
      userId,
      action: 'supplier.created',
      entityType: 'supplier',
      entityId: id,
      details: { name: d.name },
      ipAddress: getClientIp(req),
      supabase: req.supabase,
    });
    res.status(201).json({ supplier: data });
    return;
  }

  db.prepare(
    `INSERT INTO suppliers (id, business_id, name, contact_person, phone, email, gstin, address, notes, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(id, businessId, d.name, d.contactPerson, d.phone, d.email, d.gstin.toUpperCase(), d.address, d.notes, now, now);

  recordAuditLog({
    businessId,
    userId,
    action: 'supplier.created',
    entityType: 'supplier',
    entityId: id,
    details: { name: d.name },
    ipAddress: getClientIp(req),
  });

  res.status(201).json({ supplier: db.prepare('SELECT * FROM suppliers WHERE id = ?').get(id) });
});

router.get('/purchases', requirePermission('manage_purchases'), async (req: AuthedRequest, res) => {
  const { businessId } = req.auth!;

  if (req.supabase) {
    const supabase = req.supabase;
    const [invRes, itemsRes, supRes, payRes] = await Promise.all([
      supabase
        .from('purchase_invoices')
        .select('*')
        .eq('business_id', businessId)
        .order('purchase_date', { ascending: false })
        .order('created_at', { ascending: false }),
      supabase.from('purchase_items').select('*').eq('business_id', businessId),
      supabase.from('suppliers').select('id, name, phone, gstin').eq('business_id', businessId),
      supabase
        .from('supplier_payments')
        .select('*')
        .eq('business_id', businessId)
        .order('payment_date', { ascending: false }),
    ]);

    if (invRes.error) {
      res.status(500).json({ error: invRes.error.message });
      return;
    }

    const supMap = new Map((supRes.data || []).map((s) => [String(s.id), s]));
    const itemsByInv = new Map<string, Array<Record<string, unknown>>>();
    for (const item of itemsRes.data || []) {
      const iid = String(item.purchase_invoice_id);
      const list = itemsByInv.get(iid) || [];
      list.push({
        ...item,
        unit_cost: toNum(item.unit_cost),
        line_total: toNum(item.line_total),
        imei_list: parseJsonField<unknown[]>(item.imei_list_json, []),
      });
      itemsByInv.set(iid, list);
    }

    const purchases = (invRes.data || []).map((inv) => {
      const sup = supMap.get(String(inv.supplier_id));
      const total = toNum(inv.total_amount);
      const paid = toNum(inv.amount_paid);
      return {
        ...inv,
        subtotal: toNum(inv.subtotal),
        tax_amount: toNum(inv.tax_amount),
        total_amount: total,
        amount_paid: paid,
        outstanding_balance: inv.status === 'returned' ? 0 : Math.max(0, round2(total - paid)),
        supplier_name: sup?.name || 'Supplier',
        supplier_phone: sup?.phone || '',
        items: itemsByInv.get(String(inv.id)) || [],
      };
    });

    res.json({
      purchases,
      payments: (payRes.data || []).map((p) => ({
        ...p,
        amount: toNum(p.amount),
        supplier_name: supMap.get(String(p.supplier_id))?.name || 'Supplier',
      })),
    });
    return;
  }

  const purchasesRaw = db
    .prepare(
      `SELECT pi.*, s.name AS supplier_name, s.phone AS supplier_phone
       FROM purchase_invoices pi
       INNER JOIN suppliers s ON s.id = pi.supplier_id
       WHERE pi.business_id = ?
       ORDER BY pi.purchase_date DESC, pi.created_at DESC`
    )
    .all(businessId) as Array<Record<string, unknown>>;

  const purchases = purchasesRaw.map((inv) => {
    const items = (
      db
        .prepare('SELECT * FROM purchase_items WHERE purchase_invoice_id = ? AND business_id = ?')
        .all(String(inv.id), businessId) as Array<Record<string, unknown>>
    ).map((it) => ({
      ...it,
      imei_list: parseJsonField<unknown[]>(it.imei_list_json, []),
    }));
    const total = Number(inv.total_amount || 0);
    const paid = Number(inv.amount_paid || 0);
    return {
      ...inv,
      outstanding_balance: inv.status === 'returned' ? 0 : Math.max(0, round2(total - paid)),
      items,
    };
  });

  const payments = db
    .prepare(
      `SELECT sp.*, s.name AS supplier_name
       FROM supplier_payments sp
       INNER JOIN suppliers s ON s.id = sp.supplier_id
       WHERE sp.business_id = ?
       ORDER BY sp.payment_date DESC, sp.created_at DESC`
    )
    .all(businessId);

  res.json({ purchases, payments });
});

const purchaseItemSchema = z.object({
  itemKind: z.enum(['mobile_device', 'accessory']).default('mobile_device'),
  productId: z.string().optional().nullable(),
  description: z.string().trim().min(1).max(200),
  brand: z.string().trim().max(80).optional().default(''),
  model: z.string().trim().max(120).optional().default(''),
  variant: z.string().trim().max(80).optional().default(''),
  ram: z.string().trim().max(40).optional().default(''),
  storage: z.string().trim().max(40).optional().default(''),
  color: z.string().trim().max(50).optional().default(''),
  condition: z.enum(['New', 'Refurbished', 'Open Box', 'Used']).optional().default('New'),
  stockLocation: z.string().trim().max(100).optional().default('Main Counter'),
  warrantyMonths: z.number().int().min(0).max(120).optional().default(12),
  quantity: z.number().int().min(1).max(5000),
  unitCost: z.number().min(0),
  sellingPrice: z.number().min(0).optional(),
  imeis: z
    .array(
      z.object({
        imei1: z.string().trim().max(32),
        imei2: z.string().trim().max(32).optional().default(''),
        serialNumber: z.string().trim().max(64).optional().default(''),
      })
    )
    .optional()
    .default([]),
});

const createPurchaseSchema = z.object({
  supplierId: z.string().min(1, 'Select a supplier.'),
  invoiceNumber: z.string().trim().min(1, 'Supplier invoice number is required.').max(80),
  purchaseDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
  taxAmount: z.number().min(0).optional().default(0),
  amountPaid: z.number().min(0).optional().default(0),
  paymentMethod: z.string().trim().max(40).optional().default('Bank Transfer'),
  notes: z.string().trim().max(500).optional().default(''),
  items: z.array(purchaseItemSchema).min(1, 'Add at least one purchase line item.'),
});

router.post('/purchases', requirePermission('manage_purchases'), async (req: AuthedRequest, res) => {
  const parsed = createPurchaseSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid purchase invoice.' });
    return;
  }

  const { businessId, userId } = req.auth!;
  const d = parsed.data;
  const now = new Date().toISOString();
  const invoiceId = generateId();

  // Validate batch IMEIs for uniqueness inside the payload
  const seenImeis = new Set<string>();
  for (const item of d.items) {
    if (item.itemKind === 'mobile_device') {
      if (item.imeis.length > 0 && item.imeis.length !== item.quantity) {
        res.status(400).json({
          error: `IMEI count (${item.imeis.length}) must match purchase quantity (${item.quantity}) for "${item.description}".`,
        });
        return;
      }
      for (const entry of item.imeis) {
        const i1 = normalizeImei(entry.imei1);
        const i2 = normalizeImei(entry.imei2);
        if (i1) {
          if (seenImeis.has(i1)) {
            res.status(409).json({ error: `Duplicate IMEI "${i1}" found within this purchase invoice.` });
            return;
          }
          seenImeis.add(i1);
        }
        if (i2) {
          if (seenImeis.has(i2)) {
            res.status(409).json({ error: `Duplicate IMEI "${i2}" found within this purchase invoice.` });
            return;
          }
          seenImeis.add(i2);
        }
      }
    }
  }

  const subtotal = round2(d.items.reduce((s, it) => s + round2(it.unitCost * it.quantity), 0));
  const totalAmount = round2(subtotal + d.taxAmount);
  const amountPaid = Math.min(round2(d.amountPaid), totalAmount);
  const paymentStatus: 'paid' | 'partial' | 'unpaid' =
    amountPaid >= totalAmount ? 'paid' : amountPaid > 0 ? 'partial' : 'unpaid';

  if (req.supabase) {
    const supabase = req.supabase;
    const { data: supplier } = await supabase
      .from('suppliers')
      .select('id, name')
      .eq('id', d.supplierId)
      .eq('business_id', businessId)
      .maybeSingle();
    if (!supplier) {
      res.status(404).json({ error: 'Selected supplier not found.' });
      return;
    }

    const allImeis = Array.from(seenImeis);
    if (allImeis.length > 0) {
      const [dup1, dup2] = await Promise.all([
        supabase.from('mobile_devices').select('imei_1').eq('business_id', businessId).in('imei_1', allImeis).limit(1),
        supabase.from('mobile_devices').select('imei_2').eq('business_id', businessId).in('imei_2', allImeis).limit(1),
      ]);
      if ((dup1.data && dup1.data.length > 0) || (dup2.data && dup2.data.length > 0)) {
        res.status(409).json({
          error: 'One or more IMEI numbers in this purchase invoice already exist in your inventory.',
        });
        return;
      }
    }

    const { error: invErr } = await supabase.from('purchase_invoices').insert({
      id: invoiceId,
      business_id: businessId,
      supplier_id: d.supplierId,
      invoice_number: d.invoiceNumber,
      purchase_date: d.purchaseDate,
      due_date: d.dueDate || null,
      subtotal,
      tax_amount: round2(d.taxAmount),
      total_amount: totalAmount,
      amount_paid: amountPaid,
      payment_status: paymentStatus,
      status: 'received',
      notes: d.notes,
      created_by: userId,
      created_at: now,
      updated_at: now,
    });
    if (invErr) {
      if (invErr.code === '23505') {
        res.status(409).json({ error: 'A purchase invoice with this invoice number already exists.' });
        return;
      }
      res.status(500).json({ error: invErr.message });
      return;
    }

    for (const item of d.items) {
      const lineTotal = round2(item.unitCost * item.quantity);
      let linkedProductId = item.productId || null;

      if (linkedProductId) {
        const { data: prod } = await supabase
          .from('products')
          .select('id, current_stock')
          .eq('id', linkedProductId)
          .eq('business_id', businessId)
          .maybeSingle();
        if (prod) {
          const nextStock = toNum(prod.current_stock) + item.quantity;
          await supabase
            .from('products')
            .update({ current_stock: nextStock, purchase_cost: item.unitCost, updated_at: now })
            .eq('id', linkedProductId)
            .eq('business_id', businessId);
          await supabase.from('stock_movements').insert({
            id: generateId(),
            business_id: businessId,
            product_id: linkedProductId,
            movement_type: 'in',
            quantity_delta: item.quantity,
            balance_after: nextStock,
            reference_type: 'purchase_invoice',
            reference_id: invoiceId,
            reason: `Purchase ${d.invoiceNumber} from ${supplier.name}`,
            performed_by: userId,
            created_at: now,
          });
        }
      }

      await supabase.from('purchase_items').insert({
        id: generateId(),
        business_id: businessId,
        purchase_invoice_id: invoiceId,
        product_id: linkedProductId,
        description: item.description,
        quantity: item.quantity,
        unit_cost: round2(item.unitCost),
        line_total: lineTotal,
        imei_list_json: item.imeis,
      });

      // Create individual IMEI device records when IMEIs are provided
      if (item.itemKind === 'mobile_device' && item.imeis.length > 0) {
        const defaultSelling = item.sellingPrice ?? round2(item.unitCost * 1.12);
        const variantLabel = item.variant || [item.ram, item.storage].filter(Boolean).join('/');
        for (const entry of item.imeis) {
          await supabase.from('mobile_devices').insert({
            id: generateId(),
            business_id: businessId,
            product_id: linkedProductId,
            supplier_id: d.supplierId,
            purchase_invoice_id: invoiceId,
            brand: item.brand || item.description.split(' ')[0] || 'Mobile',
            model: item.model || item.description,
            variant: variantLabel,
            ram: item.ram,
            storage: item.storage,
            color: item.color,
            condition: item.condition,
            imei_1: normalizeImei(entry.imei1),
            imei_2: normalizeImei(entry.imei2),
            serial_number: entry.serialNumber || '',
            purchase_price: round2(item.unitCost),
            selling_price: round2(defaultSelling),
            stock_location: item.stockLocation,
            warranty_months: item.warrantyMonths,
            status: 'in_stock',
            notes: `Purchased via ${d.invoiceNumber}`,
            created_at: now,
            updated_at: now,
          });
        }
      }
    }

    if (amountPaid > 0) {
      await supabase.from('supplier_payments').insert({
        id: generateId(),
        business_id: businessId,
        supplier_id: d.supplierId,
        purchase_invoice_id: invoiceId,
        amount: amountPaid,
        payment_method: d.paymentMethod,
        payment_date: d.purchaseDate,
        reference_number: d.invoiceNumber,
        notes: `Initial payment for purchase invoice ${d.invoiceNumber}`,
        recorded_by: userId,
        created_at: now,
      });
    }

    recordAuditLog({
      businessId,
      userId,
      action: 'purchase_invoice.created',
      entityType: 'purchase_invoice',
      entityId: invoiceId,
      details: { invoiceNumber: d.invoiceNumber, totalAmount, amountPaid },
      ipAddress: getClientIp(req),
      supabase,
    });

    res.status(201).json({ id: invoiceId, invoiceNumber: d.invoiceNumber, totalAmount, amountPaid, paymentStatus });
    return;
  }

  // SQLite path
  const supplier = db
    .prepare('SELECT id, name FROM suppliers WHERE id = ? AND business_id = ?')
    .get(d.supplierId, businessId) as { id: string; name: string } | undefined;
  if (!supplier) {
    res.status(404).json({ error: 'Selected supplier not found.' });
    return;
  }

  for (const imei of seenImeis) {
    const dup = db
      .prepare('SELECT id FROM mobile_devices WHERE business_id = ? AND (imei_1 = ? OR imei_2 = ?)')
      .get(businessId, imei, imei);
    if (dup) {
      res.status(409).json({
        error: `IMEI "${imei}" already exists in your inventory. Duplicate IMEIs are not permitted.`,
      });
      return;
    }
  }

  try {
    runTransaction(() => {
      db.prepare(
        `INSERT INTO purchase_invoices
          (id, business_id, supplier_id, invoice_number, purchase_date, due_date, subtotal, tax_amount, total_amount, amount_paid, payment_status, status, notes, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?, ?, ?)`
      ).run(
        invoiceId,
        businessId,
        d.supplierId,
        d.invoiceNumber,
        d.purchaseDate,
        d.dueDate || null,
        subtotal,
        round2(d.taxAmount),
        totalAmount,
        amountPaid,
        paymentStatus,
        d.notes,
        userId,
        now,
        now
      );

      for (const item of d.items) {
        const lineTotal = round2(item.unitCost * item.quantity);
        const linkedProductId = item.productId || null;

        if (linkedProductId) {
          const prod = db
            .prepare('SELECT id, current_stock FROM products WHERE id = ? AND business_id = ?')
            .get(linkedProductId, businessId) as { id: string; current_stock: number } | undefined;
          if (prod) {
            const nextStock = prod.current_stock + item.quantity;
            db.prepare('UPDATE products SET current_stock = ?, purchase_cost = ?, updated_at = ? WHERE id = ? AND business_id = ?').run(
              nextStock,
              item.unitCost,
              now,
              linkedProductId,
              businessId
            );
            db.prepare(
              `INSERT INTO stock_movements (id, business_id, product_id, movement_type, quantity_delta, balance_after, reference_type, reference_id, reason, performed_by, created_at)
               VALUES (?, ?, ?, 'in', ?, ?, 'purchase_invoice', ?, ?, ?, ?)`
            ).run(
              generateId(),
              businessId,
              linkedProductId,
              item.quantity,
              nextStock,
              invoiceId,
              `Purchase ${d.invoiceNumber} from ${supplier.name}`,
              userId,
              now
            );
          }
        }

        db.prepare(
          `INSERT INTO purchase_items (id, business_id, purchase_invoice_id, product_id, description, quantity, unit_cost, line_total, imei_list_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          generateId(),
          businessId,
          invoiceId,
          linkedProductId,
          item.description,
          item.quantity,
          round2(item.unitCost),
          lineTotal,
          JSON.stringify(item.imeis)
        );

        if (item.itemKind === 'mobile_device' && item.imeis.length > 0) {
          const defaultSelling = item.sellingPrice ?? round2(item.unitCost * 1.12);
          const variantLabel = item.variant || [item.ram, item.storage].filter(Boolean).join('/');
          for (const entry of item.imeis) {
            db.prepare(
              `INSERT INTO mobile_devices
                (id, business_id, product_id, supplier_id, purchase_invoice_id, brand, model, variant, ram, storage, color, condition, imei_1, imei_2, serial_number, purchase_price, selling_price, stock_location, warranty_months, status, notes, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'in_stock', ?, ?, ?)`
            ).run(
              generateId(),
              businessId,
              linkedProductId,
              d.supplierId,
              invoiceId,
              item.brand || item.description.split(' ')[0] || 'Mobile',
              item.model || item.description,
              variantLabel,
              item.ram,
              item.storage,
              item.color,
              item.condition,
              normalizeImei(entry.imei1),
              normalizeImei(entry.imei2),
              entry.serialNumber || '',
              round2(item.unitCost),
              round2(defaultSelling),
              item.stockLocation,
              item.warrantyMonths,
              `Purchased via ${d.invoiceNumber}`,
              now,
              now
            );
          }
        }
      }

      if (amountPaid > 0) {
        db.prepare(
          `INSERT INTO supplier_payments (id, business_id, supplier_id, purchase_invoice_id, amount, payment_method, payment_date, reference_number, notes, recorded_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          generateId(),
          businessId,
          d.supplierId,
          invoiceId,
          amountPaid,
          d.paymentMethod,
          d.purchaseDate,
          d.invoiceNumber,
          `Initial payment for purchase invoice ${d.invoiceNumber}`,
          userId,
          now
        );
      }

      recordAuditLog({
        businessId,
        userId,
        action: 'purchase_invoice.created',
        entityType: 'purchase_invoice',
        entityId: invoiceId,
        details: { invoiceNumber: d.invoiceNumber, totalAmount, amountPaid },
        ipAddress: getClientIp(req),
      });
    });

    res.status(201).json({ id: invoiceId, invoiceNumber: d.invoiceNumber, totalAmount, amountPaid, paymentStatus });
  } catch (err: unknown) {
    if (err instanceof Error && err.message.includes('UNIQUE')) {
      res.status(409).json({ error: 'A purchase invoice with this invoice number or IMEI already exists.' });
      return;
    }
    res.status(500).json({ error: 'Unable to record purchase invoice.' });
  }
});

router.post('/purchases/:id/payments', requirePermission('manage_purchases'), async (req: AuthedRequest, res) => {
  const schema = z.object({
    amount: z.number().positive('Enter a payment amount greater than zero.'),
    paymentMethod: z.string().trim().min(2).max(40),
    paymentDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    referenceNumber: z.string().trim().max(80).optional().default(''),
    notes: z.string().trim().max(300).optional().default(''),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid supplier payment.' });
    return;
  }

  const { businessId, userId } = req.auth!;
  const invoiceId = req.params.id;
  const d = parsed.data;
  const now = new Date().toISOString();

  if (req.supabase) {
    const supabase = req.supabase;
    const { data: inv } = await supabase
      .from('purchase_invoices')
      .select('*')
      .eq('id', invoiceId)
      .eq('business_id', businessId)
      .maybeSingle();
    if (!inv) {
      res.status(404).json({ error: 'Purchase invoice not found.' });
      return;
    }
    const remaining = round2(toNum(inv.total_amount) - toNum(inv.amount_paid));
    if (d.amount > remaining + 0.01) {
      res.status(400).json({ error: `Payment exceeds remaining balance (${remaining}).` });
      return;
    }
    const nextPaid = round2(toNum(inv.amount_paid) + d.amount);
    const nextStatus = nextPaid >= toNum(inv.total_amount) ? 'paid' : 'partial';

    await supabase.from('supplier_payments').insert({
      id: generateId(),
      business_id: businessId,
      supplier_id: inv.supplier_id,
      purchase_invoice_id: invoiceId,
      amount: round2(d.amount),
      payment_method: d.paymentMethod,
      payment_date: d.paymentDate,
      reference_number: d.referenceNumber,
      notes: d.notes,
      recorded_by: userId,
      created_at: now,
    });

    await supabase
      .from('purchase_invoices')
      .update({ amount_paid: nextPaid, payment_status: nextStatus, updated_at: now })
      .eq('id', invoiceId)
      .eq('business_id', businessId);

    res.json({ success: true, amountPaid: nextPaid, paymentStatus: nextStatus });
    return;
  }

  const inv = db
    .prepare('SELECT * FROM purchase_invoices WHERE id = ? AND business_id = ?')
    .get(invoiceId, businessId) as Record<string, unknown> | undefined;
  if (!inv) {
    res.status(404).json({ error: 'Purchase invoice not found.' });
    return;
  }
  const remaining = round2(Number(inv.total_amount) - Number(inv.amount_paid));
  if (d.amount > remaining + 0.01) {
    res.status(400).json({ error: `Payment exceeds remaining balance (${remaining}).` });
    return;
  }
  const nextPaid = round2(Number(inv.amount_paid) + d.amount);
  const nextStatus = nextPaid >= Number(inv.total_amount) ? 'paid' : 'partial';

  runTransaction(() => {
    db.prepare(
      `INSERT INTO supplier_payments (id, business_id, supplier_id, purchase_invoice_id, amount, payment_method, payment_date, reference_number, notes, recorded_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      generateId(),
      businessId,
      String(inv.supplier_id),
      invoiceId,
      round2(d.amount),
      d.paymentMethod,
      d.paymentDate,
      d.referenceNumber,
      d.notes,
      userId,
      now
    );
    db.prepare(
      `UPDATE purchase_invoices SET amount_paid = ?, payment_status = ?, updated_at = ? WHERE id = ? AND business_id = ?`
    ).run(nextPaid, nextStatus, now, invoiceId, businessId);
  });

  res.json({ success: true, amountPaid: nextPaid, paymentStatus: nextStatus });
});

router.post('/purchases/:id/return', requirePermission('manage_purchases'), async (req: AuthedRequest, res) => {
  const parsed = z.object({ reason: z.string().trim().min(2).max(300) }).safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Provide a reason for the purchase return.' });
    return;
  }
  const { businessId, userId } = req.auth!;
  const invoiceId = req.params.id;
  const now = new Date().toISOString();

  if (req.supabase) {
    const supabase = req.supabase;
    const { data: inv } = await supabase
      .from('purchase_invoices')
      .select('*')
      .eq('id', invoiceId)
      .eq('business_id', businessId)
      .maybeSingle();
    if (!inv || inv.status === 'returned') {
      res.status(400).json({ error: 'Purchase invoice not found or already returned.' });
      return;
    }

    await supabase
      .from('mobile_devices')
      .update({ status: 'returned', updated_at: now })
      .eq('purchase_invoice_id', invoiceId)
      .eq('business_id', businessId)
      .eq('status', 'in_stock');

    await supabase
      .from('purchase_invoices')
      .update({
        status: 'returned',
        notes: `${inv.notes ? `${inv.notes} | ` : ''}[RETURNED] ${parsed.data.reason}`,
        updated_at: now,
      })
      .eq('id', invoiceId)
      .eq('business_id', businessId);

    recordAuditLog({
      businessId,
      userId,
      action: 'purchase_invoice.returned',
      entityType: 'purchase_invoice',
      entityId: invoiceId,
      details: { reason: parsed.data.reason },
      ipAddress: getClientIp(req),
      supabase,
    });
    res.json({ success: true });
    return;
  }

  const inv = db
    .prepare('SELECT * FROM purchase_invoices WHERE id = ? AND business_id = ?')
    .get(invoiceId, businessId) as Record<string, unknown> | undefined;
  if (!inv || inv.status === 'returned') {
    res.status(400).json({ error: 'Purchase invoice not found or already returned.' });
    return;
  }

  runTransaction(() => {
    db.prepare(
      `UPDATE mobile_devices SET status = 'returned', updated_at = ?
       WHERE purchase_invoice_id = ? AND business_id = ? AND status = 'in_stock'`
    ).run(now, invoiceId, businessId);
    db.prepare(
      `UPDATE purchase_invoices SET status = 'returned', notes = ?, updated_at = ?
       WHERE id = ? AND business_id = ?`
    ).run(`${inv.notes ? `${inv.notes} | ` : ''}[RETURNED] ${parsed.data.reason}`, now, invoiceId, businessId);
    recordAuditLog({
      businessId,
      userId,
      action: 'purchase_invoice.returned',
      entityType: 'purchase_invoice',
      entityId: invoiceId,
      details: { reason: parsed.data.reason },
      ipAddress: getClientIp(req),
    });
  });

  res.json({ success: true });
});

// ===================================================
// D. MOBILE REPAIR MANAGEMENT
// ===================================================

router.get('/repairs', requirePermission('manage_repairs'), async (req: AuthedRequest, res) => {
  const { businessId, userId, fullName } = req.auth!;
  const statusFilter = String(req.query.status || '').trim();
  const q = String(req.query.q || '').trim().toLowerCase();

  if (req.supabase) {
    const supabase = req.supabase;
    let query = supabase
      .from('repair_jobs')
      .select('*')
      .eq('business_id', businessId)
      .order('created_at', { ascending: false });
    if (statusFilter && statusFilter !== 'all') {
      query = query.eq('status', statusFilter);
    }

    const [jobsRes, logsRes, membersRes] = await Promise.all([
      query,
      supabase
        .from('repair_status_logs')
        .select('*')
        .eq('business_id', businessId)
        .order('created_at', { ascending: false }),
      supabase
        .from('business_members')
        .select('user_id, role, status')
        .eq('business_id', businessId)
        .eq('status', 'active'),
    ]);

    if (jobsRes.error) {
      res.status(500).json({ error: jobsRes.error.message });
      return;
    }

    const nameMap = await loadProfileNameMap(
      supabase,
      (membersRes.data || []).map((m) => String(m.user_id)),
      { userId, fullName }
    );

    const technicians = (membersRes.data || []).map((m) => ({
      userId: String(m.user_id),
      role: String(m.role),
      fullName: nameMap.get(String(m.user_id)) || 'Staff Member',
    }));

    const logsByJob = new Map<string, Array<Record<string, unknown>>>();
    for (const l of logsRes.data || []) {
      const jid = String(l.repair_job_id);
      const arr = logsByJob.get(jid) || [];
      arr.push({ ...l, notified_customer: toFlag(l.notified_customer) });
      logsByJob.set(jid, arr);
    }

    let jobs = (jobsRes.data || []).map((j) => ({
      ...j,
      parts_cost: toNum(j.parts_cost),
      labor_charge: toNum(j.labor_charge),
      total_charge: toNum(j.total_charge),
      amount_paid: toNum(j.amount_paid),
      warranty_days: toNum(j.warranty_days),
      history: logsByJob.get(String(j.id)) || [],
    }));

    if (q) {
      jobs = jobs.filter((j) =>
        [j.ticket_number, j.customer_name, j.customer_phone, j.device_brand, j.device_model, j.device_imei, j.assigned_technician_name].some(
          (f) => String(f || '').toLowerCase().includes(q)
        )
      );
    }

    res.json({ jobs, technicians, smsMode: getSmsAdapterConfig().mode });
    return;
  }

  let sql = 'SELECT * FROM repair_jobs WHERE business_id = ?';
  const params: Array<string> = [businessId];
  if (statusFilter && statusFilter !== 'all') {
    sql += ' AND status = ?';
    params.push(statusFilter);
  }
  sql += ' ORDER BY created_at DESC';

  let jobs: Array<Record<string, unknown>> = (
    db.prepare(sql).all(...params) as Array<Record<string, unknown>>
  ).map((j) => ({
    ...j,
    history: db
      .prepare('SELECT * FROM repair_status_logs WHERE repair_job_id = ? AND business_id = ? ORDER BY created_at DESC')
      .all(String(j.id), businessId),
  }));

  if (q) {
    jobs = jobs.filter((j) =>
      [j.ticket_number, j.customer_name, j.customer_phone, j.device_brand, j.device_model, j.device_imei, j.assigned_technician_name].some(
        (f) => String(f || '').toLowerCase().includes(q)
      )
    );
  }

  const technicians = db
    .prepare(
      `SELECT bm.user_id AS userId, bm.role, u.full_name AS fullName
       FROM business_members bm
       INNER JOIN users u ON u.id = bm.user_id
       WHERE bm.business_id = ? AND bm.status = 'active'`
    )
    .all(businessId);

  res.json({ jobs: jobs.map((j) => formatRepairJob(j as Record<string, unknown>)), technicians, smsMode: getSmsAdapterConfig().mode });
});

function serializePartsUsed(raw: string | undefined): string[] {
  if (!raw || !raw.trim()) return [];
  return raw
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function formatRepairJob(row: Record<string, unknown> | null | undefined) {
  if (!row) return row;
  let partsArr: string[] = [];
  if (Array.isArray(row.parts_used_json)) {
    partsArr = row.parts_used_json.map((p) => (typeof p === 'string' ? p : String((p as { name?: string })?.name || ''))).filter(Boolean);
  } else if (typeof row.parts_used_json === 'string' && row.parts_used_json.trim()) {
    try {
      const parsed = JSON.parse(row.parts_used_json);
      if (Array.isArray(parsed)) {
        partsArr = parsed.map((p) => (typeof p === 'string' ? p : String((p as { name?: string })?.name || ''))).filter(Boolean);
      }
    } catch {
      partsArr = [];
    }
  }
  const rawEstStatus = String(row.estimate_status || 'none');
  const mappedEstStatus =
    rawEstStatus === 'pending_approval' ? 'pending' : rawEstStatus === 'none' ? 'not_sent' : rawEstStatus;
  return {
    ...row,
    parts_used: typeof row.parts_used === 'string' ? row.parts_used : partsArr.join(', '),
    estimate_approval_status: row.estimate_approval_status || mappedEstStatus,
  };
}

const createRepairSchema = z.object({
  customerId: z.string().optional().nullable(),
  customerName: z.string().trim().min(2, 'Customer name is required.').max(140),
  customerPhone: z.string().trim().min(5, 'Customer phone number is required.').max(40),
  deviceBrand: z.string().trim().min(1, 'Device brand is required.').max(80),
  deviceModel: z.string().trim().min(1, 'Device model is required.').max(120),
  deviceImei: z.string().trim().max(32).optional().default(''),
  deviceSerial: z.string().trim().max(64).optional().default(''),
  problemCategory: z.string().trim().max(80).optional().default('Other'),
  problemDescription: z.string().trim().min(3, 'Describe the device problem.').max(800),
  diagnosis: z.string().trim().max(1000).optional().default(''),
  partsUsed: z.string().trim().max(600).optional().default(''),
  deviceCondition: z.string().trim().max(300).optional().default(''),
  accessoriesSubmitted: z.string().trim().max(200).optional().default(''),
  assignedTechnicianId: z.string().optional().nullable(),
  assignedTechnicianName: z.string().trim().max(120).optional().default(''),
  status: z
    .enum(['appointment_booked', 'received', 'diagnosing', 'waiting_for_parts', 'in_progress', 'ready', 'delivered', 'cancelled'])
    .optional()
    .default('received'),
  estimatedCost: z.number().min(0).optional().nullable(),
  partsCost: z.number().min(0).optional().default(0),
  laborCharge: z.number().min(0).optional().default(0),
  amountPaid: z.number().min(0).optional().default(0),
  estimatedDeliveryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
  warrantyDays: z.number().int().min(0).max(730).optional().default(30),
  notes: z.string().trim().max(400).optional().default(''),
});

router.post('/repairs', requirePermission('manage_repairs'), async (req: AuthedRequest, res) => {
  const parsed = createRepairSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid repair job details.' });
    return;
  }

  const { businessId, userId } = req.auth!;
  const d = parsed.data;
  const now = new Date().toISOString();
  const today = now.slice(0, 10);
  const jobId = generateId();
  const ticketNumber = `REP-${today.replace(/-/g, '')}-${Math.floor(1000 + Math.random() * 9000)}`;
  const totalCharge = round2(d.partsCost + d.laborCharge);
  const amountPaid = Math.min(round2(d.amountPaid), totalCharge);
  const paymentStatus: 'paid' | 'partial' | 'unpaid' =
    totalCharge > 0 && amountPaid >= totalCharge ? 'paid' : amountPaid > 0 ? 'partial' : 'unpaid';

  if (req.supabase) {
    const supabase = req.supabase;
    let resolvedCustomerId = d.customerId || null;
    if (!resolvedCustomerId) {
      const { data: existingCust } = await supabase
        .from('customers')
        .select('id')
        .eq('business_id', businessId)
        .eq('phone', d.customerPhone)
        .limit(1)
        .maybeSingle();
      if (existingCust) {
        resolvedCustomerId = String(existingCust.id);
      } else {
        const newCustId = generateId();
        const { error: ce } = await supabase.from('customers').insert({
          id: newCustId,
          business_id: businessId,
          name: d.customerName,
          phone: d.customerPhone,
          created_at: now,
          updated_at: now,
        });
        if (!ce) resolvedCustomerId = newCustId;
      }
    }

    const basePayload: Record<string, unknown> = {
      id: jobId,
      business_id: businessId,
      ticket_number: ticketNumber,
      customer_id: resolvedCustomerId,
      customer_name: d.customerName,
      customer_phone: d.customerPhone,
      device_brand: d.deviceBrand,
      device_model: d.deviceModel,
      device_imei: normalizeImei(d.deviceImei),
      device_serial: d.deviceSerial,
      problem_description: d.problemDescription,
      device_condition: d.deviceCondition,
      accessories_submitted: d.accessoriesSubmitted,
      assigned_technician_id: d.assignedTechnicianId || null,
      assigned_technician_name: d.assignedTechnicianName,
      status: d.status || 'received',
      parts_cost: round2(d.partsCost),
      labor_charge: round2(d.laborCharge),
      total_charge: totalCharge,
      amount_paid: amountPaid,
      payment_status: paymentStatus,
      estimated_delivery_date: d.estimatedDeliveryDate || null,
      warranty_days: d.warrantyDays,
      notes: d.notes,
      created_by: userId,
      created_at: now,
      updated_at: now,
    };

    const extendedPayload: Record<string, unknown> = {
      ...basePayload,
      problem_category: d.problemCategory,
      diagnosis: d.diagnosis,
      parts_used_json: serializePartsUsed(d.partsUsed),
      estimated_cost: round2(d.estimatedCost ?? 0),
      estimate_status: d.estimatedCost && d.estimatedCost > 0 ? 'pending_approval' : 'none',
    };

    let { data: created, error } = await supabase.from('repair_jobs').insert(extendedPayload).select('*').single();
    if (error && (error.code === '42703' || error.code === 'PGRST204')) {
      const retry = await supabase.from('repair_jobs').insert({ ...basePayload, status: d.status === 'appointment_booked' ? 'received' : (d.status || 'received') }).select('*').single();
      created = retry.data;
      error = retry.error;
    }

    if (error) {
      res.status(500).json({ error: error.message });
      return;
    }

    await supabase.from('repair_status_logs').insert({
      id: generateId(),
      business_id: businessId,
      repair_job_id: jobId,
      status: String(created.status || 'received'),
      note: `Device checked in (${d.deviceBrand} ${d.deviceModel}).`,
      notified_customer: false,
      updated_by: userId,
      created_at: now,
    });

    recordAuditLog({
      businessId,
      userId,
      action: 'repair_job.created',
      entityType: 'repair_job',
      entityId: jobId,
      details: { ticketNumber, device: `${d.deviceBrand} ${d.deviceModel}` },
      ipAddress: getClientIp(req),
      supabase,
    });

    res.status(201).json({ job: formatRepairJob(created as Record<string, unknown>) });
    return;
  }

  const created = runTransaction(() => {
    let resolvedCustomerId = d.customerId || null;
    if (!resolvedCustomerId) {
      const existingCust = db
        .prepare('SELECT id FROM customers WHERE business_id = ? AND phone = ? LIMIT 1')
        .get(businessId, d.customerPhone) as { id: string } | undefined;
      if (existingCust) {
        resolvedCustomerId = existingCust.id;
      } else {
        resolvedCustomerId = generateId();
        db.prepare(
          `INSERT INTO customers (id, business_id, name, phone, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        ).run(resolvedCustomerId, businessId, d.customerName, d.customerPhone, now, now);
      }
    }

    db.prepare(
      `INSERT INTO repair_jobs
        (id, business_id, ticket_number, customer_id, customer_name, customer_phone, device_brand, device_model, device_imei, device_serial, problem_category, problem_description, diagnosis, parts_used_json, device_condition, accessories_submitted, assigned_technician_id, assigned_technician_name, status, estimated_cost, estimate_status, parts_cost, labor_charge, total_charge, amount_paid, payment_status, estimated_delivery_date, warranty_days, notes, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      jobId,
      businessId,
      ticketNumber,
      resolvedCustomerId,
      d.customerName,
      d.customerPhone,
      d.deviceBrand,
      d.deviceModel,
      normalizeImei(d.deviceImei),
      d.deviceSerial,
      d.problemCategory || 'Other',
      d.problemDescription,
      d.diagnosis || '',
      JSON.stringify(serializePartsUsed(d.partsUsed)),
      d.deviceCondition,
      d.accessoriesSubmitted,
      d.assignedTechnicianId || null,
      d.assignedTechnicianName,
      d.status || 'received',
      round2(d.estimatedCost ?? 0),
      d.estimatedCost && d.estimatedCost > 0 ? 'pending_approval' : 'none',
      round2(d.partsCost),
      round2(d.laborCharge),
      totalCharge,
      amountPaid,
      paymentStatus,
      d.estimatedDeliveryDate || null,
      d.warrantyDays,
      d.notes,
      userId,
      now,
      now
    );

    db.prepare(
      `INSERT INTO repair_status_logs (id, business_id, repair_job_id, status, note, notified_customer, updated_by, created_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?)`
    ).run(generateId(), businessId, jobId, d.status || 'received', `Device checked in (${d.deviceBrand} ${d.deviceModel}).`, userId, now);

    recordAuditLog({
      businessId,
      userId,
      action: 'repair_job.created',
      entityType: 'repair_job',
      entityId: jobId,
      details: { ticketNumber, device: `${d.deviceBrand} ${d.deviceModel}` },
      ipAddress: getClientIp(req),
    });

    return db.prepare('SELECT * FROM repair_jobs WHERE id = ?').get(jobId) as Record<string, unknown>;
  });

  res.status(201).json({ job: formatRepairJob(created) });
});

router.patch('/repairs/:id', requirePermission('manage_repairs'), async (req: AuthedRequest, res) => {
  const schema = z.object({
    status: z
      .enum(['appointment_booked', 'received', 'diagnosing', 'waiting_for_parts', 'in_progress', 'ready', 'delivered', 'cancelled'])
      .optional(),
    assignedTechnicianId: z.string().nullable().optional(),
    assignedTechnicianName: z.string().trim().max(120).optional(),
    diagnosis: z.string().trim().max(1000).optional(),
    partsUsed: z.string().trim().max(600).optional(),
    estimatedCost: z.number().min(0).nullable().optional(),
    sendEstimateForApproval: z.boolean().optional(),
    partsCost: z.number().min(0).optional(),
    laborCharge: z.number().min(0).optional(),
    amountPaid: z.number().min(0).optional(),
    estimatedDeliveryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
    warrantyDays: z.number().int().min(0).max(730).optional(),
    statusNote: z.string().trim().max(400).optional(),
    logCustomerNotification: z.boolean().optional().default(false),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid repair update.' });
    return;
  }

  const { businessId, userId } = req.auth!;
  const jobId = req.params.id;
  const d = parsed.data;
  const now = new Date().toISOString();
  const today = now.slice(0, 10);

  if (req.supabase) {
    const supabase = req.supabase;
    const { data: existing } = await supabase
      .from('repair_jobs')
      .select('*')
      .eq('id', jobId)
      .eq('business_id', businessId)
      .maybeSingle();
    if (!existing) {
      res.status(404).json({ error: 'Repair job not found.' });
      return;
    }

    const partsCost = d.partsCost ?? toNum(existing.parts_cost);
    const laborCharge = d.laborCharge ?? toNum(existing.labor_charge);
    const totalCharge = round2(partsCost + laborCharge);
    const amountPaid = Math.min(round2(d.amountPaid ?? toNum(existing.amount_paid)), totalCharge);
    const paymentStatus: 'paid' | 'partial' | 'unpaid' =
      totalCharge > 0 && amountPaid >= totalCharge ? 'paid' : amountPaid > 0 ? 'partial' : 'unpaid';
    const nextStatus = d.status ?? String(existing.status);
    const warrantyDays = d.warrantyDays ?? toNum(existing.warranty_days, 30);
    const deliveredAt = nextStatus === 'delivered' ? (existing.delivered_at || now) : existing.delivered_at;
    const warrantyExpiry =
      nextStatus === 'delivered'
        ? existing.warranty_expiry_date || addDaysIso(today, warrantyDays)
        : existing.warranty_expiry_date;

    const nextEstimateStatus = d.sendEstimateForApproval
      ? 'pending_approval'
      : String(existing.estimate_status || 'none');
    const baseUpdate: Record<string, unknown> = {
      status: nextStatus,
      assigned_technician_id:
        d.assignedTechnicianId !== undefined ? d.assignedTechnicianId : existing.assigned_technician_id,
      assigned_technician_name: d.assignedTechnicianName ?? existing.assigned_technician_name,
      parts_cost: round2(partsCost),
      labor_charge: round2(laborCharge),
      total_charge: totalCharge,
      amount_paid: amountPaid,
      payment_status: paymentStatus,
      estimated_delivery_date:
        d.estimatedDeliveryDate !== undefined ? d.estimatedDeliveryDate : existing.estimated_delivery_date,
      delivered_at: deliveredAt,
      warranty_days: warrantyDays,
      warranty_expiry_date: warrantyExpiry,
      updated_at: now,
    };

    const extendedUpdate: Record<string, unknown> = {
      ...baseUpdate,
      ...(d.diagnosis !== undefined ? { diagnosis: d.diagnosis } : {}),
      ...(d.partsUsed !== undefined ? { parts_used_json: serializePartsUsed(d.partsUsed) } : {}),
      ...(d.estimatedCost !== undefined ? { estimated_cost: round2(d.estimatedCost ?? 0) } : {}),
      ...(d.sendEstimateForApproval ? { estimate_status: nextEstimateStatus } : {}),
    };

    let { data: updated, error } = await supabase
      .from('repair_jobs')
      .update(extendedUpdate)
      .eq('id', jobId)
      .eq('business_id', businessId)
      .select('*')
      .single();

    if (error && (error.code === '42703' || error.code === 'PGRST204')) {
      const retry = await supabase
        .from('repair_jobs')
        .update(baseUpdate)
        .eq('id', jobId)
        .eq('business_id', businessId)
        .select('*')
        .single();
      updated = retry.data;
      error = retry.error;
    }

    if (error) {
      res.status(500).json({ error: error.message });
      return;
    }

    let notificationOutcome = '';
    if (d.status || d.statusNote || d.logCustomerNotification) {
      let notified = false;
      if (d.logCustomerNotification && existing.customer_id) {
        const { data: cust } = await supabase
          .from('customers')
          .select('sms_consent, sms_opted_out')
          .eq('id', existing.customer_id)
          .eq('business_id', businessId)
          .maybeSingle();
        const smsCfg = getSmsAdapterConfig();
        if (cust && toFlag(cust.sms_consent) === 1 && toFlag(cust.sms_opted_out) === 0) {
          notified = true;
          notificationOutcome =
            smsCfg.mode === 'test_demo'
              ? 'Logged in Test Mode (live SMS provider not configured).'
              : 'Queued for SMS provider.';
          await supabase.from('test_sms_logs').insert({
            id: generateId(),
            business_id: businessId,
            user_id: userId,
            phone: String(existing.customer_phone),
            message: `Repair Ticket ${existing.ticket_number} (${existing.device_brand} ${existing.device_model}) status updated to ${nextStatus.replace(/_/g, ' ').toUpperCase()}.`,
            gateway_status: smsCfg.configured ? 'configured' : 'not_configured',
            mode: 'test_mode',
            created_at: now,
          });
        } else {
          notificationOutcome = 'Notification skipped: customer has not granted SMS consent or has opted out.';
        }
      }

      await supabase.from('repair_status_logs').insert({
        id: generateId(),
        business_id: businessId,
        repair_job_id: jobId,
        status: nextStatus,
        note: d.statusNote || `Status updated to ${nextStatus.replace(/_/g, ' ')}.`,
        notified_customer: notified,
        updated_by: userId,
        created_at: now,
      });

      if (nextStatus === 'ready' || nextStatus === 'delivered' || nextStatus === 'waiting_for_parts') {
        await supabase.from('notifications').upsert(
          {
            id: generateId(),
            business_id: businessId,
            type: 'repair_update',
            severity: nextStatus === 'waiting_for_parts' ? 'warning' : 'info',
            title: `Repair ${existing.ticket_number}: ${nextStatus.replace(/_/g, ' ')}`,
            message: `${existing.customer_name}'s ${existing.device_brand} ${existing.device_model} is now ${nextStatus.replace(/_/g, ' ')}.`,
            entity_type: 'repair_job',
            entity_id: jobId,
            dedupe_key: `repair-${jobId}-${nextStatus}`,
            is_read: false,
            created_at: now,
          },
          { onConflict: 'business_id,dedupe_key', ignoreDuplicates: true }
        );
      }
    }

    recordAuditLog({
      businessId,
      userId,
      action: 'repair_job.updated',
      entityType: 'repair_job',
      entityId: jobId,
      details: { status: nextStatus, totalCharge, amountPaid },
      ipAddress: getClientIp(req),
      supabase,
    });

    res.json({ job: formatRepairJob(updated as Record<string, unknown>), notificationOutcome });
    return;
  }

  const existing = db
    .prepare('SELECT * FROM repair_jobs WHERE id = ? AND business_id = ?')
    .get(jobId, businessId) as Record<string, unknown> | undefined;
  if (!existing) {
    res.status(404).json({ error: 'Repair job not found.' });
    return;
  }

  const partsCost = d.partsCost ?? Number(existing.parts_cost || 0);
  const laborCharge = d.laborCharge ?? Number(existing.labor_charge || 0);
  const totalCharge = round2(partsCost + laborCharge);
  const amountPaid = Math.min(round2(d.amountPaid ?? Number(existing.amount_paid || 0)), totalCharge);
  const paymentStatus: 'paid' | 'partial' | 'unpaid' =
    totalCharge > 0 && amountPaid >= totalCharge ? 'paid' : amountPaid > 0 ? 'partial' : 'unpaid';
  const nextStatus = d.status ?? String(existing.status);
  const warrantyDays = d.warrantyDays ?? Number(existing.warranty_days || 30);
  const deliveredAt = nextStatus === 'delivered' ? String(existing.delivered_at || now) : (existing.delivered_at as string | null);
  const warrantyExpiry =
    nextStatus === 'delivered'
      ? (existing.warranty_expiry_date as string | null) || addDaysIso(today, warrantyDays)
      : (existing.warranty_expiry_date as string | null);

  let notificationOutcome = '';

  const nextEstimateStatus = d.sendEstimateForApproval
    ? 'pending_approval'
    : String(existing.estimate_status || 'none');

  runTransaction(() => {
    db.prepare(
      `UPDATE repair_jobs
       SET status = ?, assigned_technician_id = ?, assigned_technician_name = ?, diagnosis = ?, parts_used_json = ?, estimated_cost = ?, estimate_status = ?, parts_cost = ?, labor_charge = ?, total_charge = ?, amount_paid = ?, payment_status = ?, estimated_delivery_date = ?, delivered_at = ?, warranty_days = ?, warranty_expiry_date = ?, updated_at = ?
       WHERE id = ? AND business_id = ?`
    ).run(
      nextStatus,
      d.assignedTechnicianId !== undefined ? d.assignedTechnicianId : (existing.assigned_technician_id as string | null),
      d.assignedTechnicianName ?? String(existing.assigned_technician_name || ''),
      d.diagnosis !== undefined ? d.diagnosis : String(existing.diagnosis || ''),
      d.partsUsed !== undefined ? JSON.stringify(serializePartsUsed(d.partsUsed)) : String(existing.parts_used_json || '[]'),
      d.estimatedCost !== undefined ? round2(d.estimatedCost ?? 0) : round2(Number(existing.estimated_cost || 0)),
      nextEstimateStatus,
      round2(partsCost),
      round2(laborCharge),
      totalCharge,
      amountPaid,
      paymentStatus,
      d.estimatedDeliveryDate !== undefined
        ? d.estimatedDeliveryDate
        : (existing.estimated_delivery_date as string | null),
      deliveredAt,
      warrantyDays,
      warrantyExpiry,
      now,
      jobId,
      businessId
    );

    if (d.status || d.statusNote || d.logCustomerNotification) {
      let notified = 0;
      if (d.logCustomerNotification && existing.customer_id) {
        const cust = db
          .prepare('SELECT sms_consent, sms_opted_out FROM customers WHERE id = ? AND business_id = ?')
          .get(String(existing.customer_id), businessId) as { sms_consent: number; sms_opted_out: number } | undefined;
        const smsCfg = getSmsAdapterConfig();
        if (cust && cust.sms_consent === 1 && cust.sms_opted_out === 0) {
          notified = 1;
          notificationOutcome =
            smsCfg.mode === 'test_demo'
              ? 'Logged in Test Mode (live SMS provider not configured).'
              : 'Queued for SMS provider.';
          db.prepare(
            `INSERT INTO test_sms_logs (id, business_id, user_id, phone, message, gateway_status, mode, created_at)
             VALUES (?, ?, ?, ?, ?, ?, 'test_mode', ?)`
          ).run(
            generateId(),
            businessId,
            userId,
            String(existing.customer_phone),
            `Repair Ticket ${existing.ticket_number} (${existing.device_brand} ${existing.device_model}) status updated to ${nextStatus.replace(/_/g, ' ').toUpperCase()}.`,
            smsCfg.configured ? 'configured' : 'not_configured',
            now
          );
        } else {
          notificationOutcome = 'Notification skipped: customer has not granted SMS consent or has opted out.';
        }
      }

      db.prepare(
        `INSERT INTO repair_status_logs (id, business_id, repair_job_id, status, note, notified_customer, updated_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        generateId(),
        businessId,
        jobId,
        nextStatus,
        d.statusNote || `Status updated to ${nextStatus.replace(/_/g, ' ')}.`,
        notified,
        userId,
        now
      );

      if (nextStatus === 'ready' || nextStatus === 'delivered' || nextStatus === 'waiting_for_parts') {
        db.prepare(
          `INSERT OR IGNORE INTO notifications
            (id, business_id, type, severity, title, message, entity_type, entity_id, dedupe_key, is_read, created_at)
           VALUES (?, ?, 'repair_update', ?, ?, ?, 'repair_job', ?, ?, 0, ?)`
        ).run(
          generateId(),
          businessId,
          nextStatus === 'waiting_for_parts' ? 'warning' : 'info',
          `Repair ${existing.ticket_number}: ${nextStatus.replace(/_/g, ' ')}`,
          `${existing.customer_name}'s ${existing.device_brand} ${existing.device_model} is now ${nextStatus.replace(/_/g, ' ')}.`,
          jobId,
          `repair-${jobId}-${nextStatus}`,
          now
        );
      }
    }

    recordAuditLog({
      businessId,
      userId,
      action: 'repair_job.updated',
      entityType: 'repair_job',
      entityId: jobId,
      details: { status: nextStatus, totalCharge, amountPaid },
      ipAddress: getClientIp(req),
    });
  });

  res.json({
    job: formatRepairJob(db.prepare('SELECT * FROM repair_jobs WHERE id = ?').get(jobId) as Record<string, unknown>),
    notificationOutcome,
  });
});

// ===================================================
// F. CUSTOMER 360° MOBILE HISTORY (IMEI, WARRANTY, REPAIRS)
// ===================================================

router.get('/customers/:id/history', requirePermission('view_customers'), async (req: AuthedRequest, res) => {
  const { businessId } = req.auth!;
  const customerId = req.params.id;
  const today = new Date().toISOString().slice(0, 10);

  if (req.supabase) {
    const supabase = req.supabase;
    const [custRes, devRes, repRes, salesRes, recRes] = await Promise.all([
      supabase.from('customers').select('*').eq('id', customerId).eq('business_id', businessId).maybeSingle(),
      supabase
        .from('mobile_devices')
        .select('*')
        .eq('customer_id', customerId)
        .eq('business_id', businessId)
        .order('sold_at', { ascending: false }),
      supabase
        .from('repair_jobs')
        .select('*')
        .eq('customer_id', customerId)
        .eq('business_id', businessId)
        .order('created_at', { ascending: false }),
      supabase
        .from('sales')
        .select('id, sale_number, sale_date, total_amount, amount_paid, payment_status, payment_method, status')
        .eq('customer_id', customerId)
        .eq('business_id', businessId)
        .order('sale_date', { ascending: false }),
      supabase
        .from('receivables')
        .select('original_amount, amount_paid')
        .eq('customer_id', customerId)
        .eq('business_id', businessId),
    ]);

    if (!custRes.data) {
      res.status(404).json({ error: 'Customer not found.' });
      return;
    }

    const outstandingBalance = round2(
      (recRes.data || []).reduce((s, r) => s + Math.max(0, toNum(r.original_amount) - toNum(r.amount_paid)), 0)
    );

    const devices = (devRes.data || []).map((dev) => ({
      ...dev,
      selling_price: toNum(dev.selling_price),
      warranty_status: dev.warranty_expiry_date
        ? String(dev.warranty_expiry_date) >= today
          ? 'active'
          : 'expired'
        : 'none',
    }));

    res.json({
      customer: custRes.data,
      outstandingBalance,
      devices,
      repairs: repRes.data || [],
      sales: salesRes.data || [],
    });
    return;
  }

  const customer = db
    .prepare('SELECT * FROM customers WHERE id = ? AND business_id = ?')
    .get(customerId, businessId);
  if (!customer) {
    res.status(404).json({ error: 'Customer not found.' });
    return;
  }

  const devices = (
    db
      .prepare('SELECT * FROM mobile_devices WHERE customer_id = ? AND business_id = ? ORDER BY sold_at DESC')
      .all(customerId, businessId) as Array<Record<string, unknown>>
  ).map((dev) => ({
    ...dev,
    warranty_status: dev.warranty_expiry_date
      ? String(dev.warranty_expiry_date) >= today
        ? 'active'
        : 'expired'
      : 'none',
  }));

  const repairs = db
    .prepare('SELECT * FROM repair_jobs WHERE customer_id = ? AND business_id = ? ORDER BY created_at DESC')
    .all(customerId, businessId);
  const sales = db
    .prepare(
      `SELECT id, sale_number, sale_date, total_amount, amount_paid, payment_status, payment_method, status
       FROM sales WHERE customer_id = ? AND business_id = ? ORDER BY sale_date DESC`
    )
    .all(customerId, businessId);
  const recRow = db
    .prepare(
      `SELECT COALESCE(SUM(MAX(0, original_amount - amount_paid)), 0) AS bal
       FROM receivables WHERE customer_id = ? AND business_id = ?`
    )
    .get(customerId, businessId) as { bal: number };

  res.json({
    customer,
    outstandingBalance: round2(Number(recRow?.bal || 0)),
    devices,
    repairs,
    sales,
  });
});

// ===================================================
// G. MOBILE SHOP DASHBOARD
// ===================================================

router.get('/dashboard', async (req: AuthedRequest, res) => {
  const { businessId } = req.auth!;
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  const monthPrefix = today.slice(0, 7);

  if (req.supabase) {
    const supabase = req.supabase;
    const [salesRes, itemsRes, devRes, prodRes, repRes, recRes, purRes] = await Promise.all([
      supabase
        .from('sales')
        .select('id, sale_date, total_amount, tax_amount, status')
        .eq('business_id', businessId),
      supabase
        .from('sale_items')
        .select('sale_id, product_id, device_id, quantity, unit_price, unit_cost, line_total, description')
        .eq('business_id', businessId),
      supabase
        .from('mobile_devices')
        .select('id, brand, model, status, purchase_price, selling_price, sale_id')
        .eq('business_id', businessId),
      supabase
        .from('products')
        .select('id, name, sku, product_type, brand, model, current_stock, min_stock_level, purchase_cost, selling_price')
        .eq('business_id', businessId),
      supabase
        .from('repair_jobs')
        .select('id, status, total_charge, parts_cost, created_at')
        .eq('business_id', businessId),
      supabase
        .from('receivables')
        .select('original_amount, amount_paid')
        .eq('business_id', businessId),
      supabase
        .from('purchase_invoices')
        .select('total_amount, amount_paid, status')
        .eq('business_id', businessId),
    ]);

    const validSales = (salesRes.data || []).filter((s) => s.status !== 'returned');
    const validSaleIds = new Set(validSales.map((s) => String(s.id)));
    const todaySales = round2(
      validSales.filter((s) => String(s.sale_date) === today).reduce((sum, s) => sum + toNum(s.total_amount), 0)
    );
    const monthlyRevenue = round2(
      validSales
        .filter((s) => String(s.sale_date).startsWith(monthPrefix))
        .reduce((sum, s) => sum + toNum(s.total_amount), 0)
    );

    const prodMap = new Map((prodRes.data || []).map((p) => [String(p.id), p]));
    let grossProfit = 0;
    let accessoriesSold = 0;

    for (const it of itemsRes.data || []) {
      if (!validSaleIds.has(String(it.sale_id))) continue;
      const qty = toNum(it.quantity);
      const rev = toNum(it.line_total);
      if (it.unit_cost !== null && it.unit_cost !== undefined) {
        grossProfit += rev - toNum(it.unit_cost) * qty;
      }
      const p = it.product_id ? prodMap.get(String(it.product_id)) : undefined;
      if (!it.device_id && p && (p.product_type === 'accessory' || p.product_type === 'spare_part')) {
        accessoriesSold += qty;
      }
    }

    const devices = devRes.data || [];
    const soldDevices = devices.filter((d) => d.status === 'sold');
    const devicesInStock = devices.filter((d) => d.status === 'in_stock').length;

    const brandStats = new Map<string, { brand: string; units: number; revenue: number }>();
    const modelStats = new Map<string, { label: string; brand: string; model: string; units: number; revenue: number }>();
    for (const dev of soldDevices) {
      const bKey = String(dev.brand || 'Unknown');
      const bEntry = brandStats.get(bKey) || { brand: bKey, units: 0, revenue: 0 };
      bEntry.units += 1;
      bEntry.revenue = round2(bEntry.revenue + toNum(dev.selling_price));
      brandStats.set(bKey, bEntry);

      const mKey = `${dev.brand} ${dev.model}`.trim();
      const mEntry = modelStats.get(mKey) || {
        label: mKey,
        brand: bKey,
        model: String(dev.model || ''),
        units: 0,
        revenue: 0,
      };
      mEntry.units += 1;
      mEntry.revenue = round2(mEntry.revenue + toNum(dev.selling_price));
      modelStats.set(mKey, mEntry);
    }

    const lowStockProducts = (prodRes.data || [])
      .filter((p) => toNum(p.current_stock) <= toNum(p.min_stock_level))
      .map((p) => ({
        id: p.id,
        name: p.name,
        sku: p.sku,
        product_type: p.product_type,
        current_stock: toNum(p.current_stock),
        min_stock_level: toNum(p.min_stock_level),
      }));

    const repairs = repRes.data || [];
    const pendingStatuses = new Set(['received', 'diagnosing', 'waiting_for_parts', 'in_progress', 'ready']);
    const pendingRepairJobs = repairs.filter((r) => pendingStatuses.has(String(r.status))).length;

    const customerOutstanding = round2(
      (recRes.data || []).reduce((s, r) => s + Math.max(0, toNum(r.original_amount) - toNum(r.amount_paid)), 0)
    );
    const supplierOutstanding = round2(
      (purRes.data || [])
        .filter((p) => p.status !== 'returned')
        .reduce((s, p) => s + Math.max(0, toNum(p.total_amount) - toNum(p.amount_paid)), 0)
    );

    res.json({
      kpis: {
        todaySales,
        monthlyRevenue,
        grossProfit: round2(grossProfit),
        totalPhonesSold: soldDevices.length,
        accessoriesSold,
        pendingRepairJobs,
        devicesInStock,
        lowStockCount: lowStockProducts.length,
        customerOutstanding,
        supplierOutstanding,
      },
      lowStockProducts: lowStockProducts.slice(0, 12),
      bestSellingBrands: Array.from(brandStats.values()).sort((a, b) => b.units - a.units).slice(0, 8),
      bestSellingModels: Array.from(modelStats.values()).sort((a, b) => b.units - a.units).slice(0, 8),
    });
    return;
  }

  // SQLite path
  const todaySalesRow = db
    .prepare(`SELECT COALESCE(SUM(total_amount), 0) AS total FROM sales WHERE business_id = ? AND sale_date = ? AND status <> 'returned'`)
    .get(businessId, today) as { total: number };
  const monthSalesRow = db
    .prepare(`SELECT COALESCE(SUM(total_amount), 0) AS total FROM sales WHERE business_id = ? AND sale_date LIKE ? AND status <> 'returned'`)
    .get(businessId, `${monthPrefix}%`) as { total: number };
  const gpRow = db
    .prepare(
      `SELECT COALESCE(SUM(si.line_total - COALESCE(si.unit_cost, 0) * si.quantity), 0) AS gp
       FROM sale_items si
       INNER JOIN sales s ON s.id = si.sale_id
       WHERE si.business_id = ? AND s.status <> 'returned' AND si.unit_cost IS NOT NULL`
    )
    .get(businessId) as { gp: number };
  const phonesSoldRow = db
    .prepare(`SELECT COUNT(*) AS cnt FROM mobile_devices WHERE business_id = ? AND status = 'sold'`)
    .get(businessId) as { cnt: number };
  const devicesInStockRow = db
    .prepare(`SELECT COUNT(*) AS cnt FROM mobile_devices WHERE business_id = ? AND status = 'in_stock'`)
    .get(businessId) as { cnt: number };
  const accSoldRow = db
    .prepare(
      `SELECT COALESCE(SUM(si.quantity), 0) AS cnt
       FROM sale_items si
       INNER JOIN sales s ON s.id = si.sale_id
       INNER JOIN products p ON p.id = si.product_id
       WHERE si.business_id = ? AND s.status <> 'returned' AND p.product_type IN ('accessory', 'spare_part')`
    )
    .get(businessId) as { cnt: number };
  const pendingRepairsRow = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM repair_jobs
       WHERE business_id = ? AND status IN ('received', 'diagnosing', 'waiting_for_parts', 'in_progress', 'ready')`
    )
    .get(businessId) as { cnt: number };
  const lowStockProducts = db
    .prepare(
      `SELECT id, name, sku, product_type, current_stock, min_stock_level
       FROM products WHERE business_id = ? AND track_stock = 1 AND current_stock <= min_stock_level
       ORDER BY current_stock ASC LIMIT 12`
    )
    .all(businessId);
  const custOutRow = db
    .prepare(`SELECT COALESCE(SUM(MAX(0, original_amount - amount_paid)), 0) AS bal FROM receivables WHERE business_id = ?`)
    .get(businessId) as { bal: number };
  const supOutRow = db
    .prepare(`SELECT COALESCE(SUM(MAX(0, total_amount - amount_paid)), 0) AS bal FROM purchase_invoices WHERE business_id = ? AND status <> 'returned'`)
    .get(businessId) as { bal: number };

  const bestSellingBrands = db
    .prepare(
      `SELECT brand, COUNT(*) AS units, ROUND(SUM(selling_price), 2) AS revenue
       FROM mobile_devices WHERE business_id = ? AND status = 'sold'
       GROUP BY brand ORDER BY units DESC, revenue DESC LIMIT 8`
    )
    .all(businessId);

  const bestSellingModels = db
    .prepare(
      `SELECT (brand || ' ' || model) AS label, brand, model, COUNT(*) AS units, ROUND(SUM(selling_price), 2) AS revenue
       FROM mobile_devices WHERE business_id = ? AND status = 'sold'
       GROUP BY brand, model ORDER BY units DESC, revenue DESC LIMIT 8`
    )
    .all(businessId);

  res.json({
    kpis: {
      todaySales: round2(Number(todaySalesRow?.total || 0)),
      monthlyRevenue: round2(Number(monthSalesRow?.total || 0)),
      grossProfit: round2(Number(gpRow?.gp || 0)),
      totalPhonesSold: Number(phonesSoldRow?.cnt || 0),
      accessoriesSold: Number(accSoldRow?.cnt || 0),
      pendingRepairJobs: Number(pendingRepairsRow?.cnt || 0),
      devicesInStock: Number(devicesInStockRow?.cnt || 0),
      lowStockCount: lowStockProducts.length,
      customerOutstanding: round2(Number(custOutRow?.bal || 0)),
      supplierOutstanding: round2(Number(supOutRow?.bal || 0)),
    },
    lowStockProducts,
    bestSellingBrands,
    bestSellingModels,
  });
});

// ===================================================
// H. MOBILE SHOP BUSINESS REPORTS
// ===================================================

router.get('/reports/:type', requirePermission('export_reports'), async (req: AuthedRequest, res) => {
  const { businessId } = req.auth!;
  const type = String(req.params.type);
  const now = new Date();
  const defaultTo = now.toISOString().slice(0, 10);
  const defaultFrom = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const from = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.from || '')) ? String(req.query.from) : defaultFrom;
  const to = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.to || '')) ? String(req.query.to) : defaultTo;

  const respond = (title: string, columns: string[], rows: Array<Record<string, unknown>>) => {
    res.json({
      type,
      title,
      from,
      to,
      columns,
      rows,
      generatedAt: new Date().toISOString(),
    });
  };

  if (req.supabase) {
    const supabase = req.supabase;
    if (type === 'imei-sales') {
      const [salesRes, itemsRes, custRes] = await Promise.all([
        supabase
          .from('sales')
          .select('id, sale_number, sale_date, customer_id, payment_method, status')
          .eq('business_id', businessId)
          .gte('sale_date', from)
          .lte('sale_date', to),
        supabase.from('sale_items').select('*').eq('business_id', businessId),
        supabase.from('customers').select('id, name, phone').eq('business_id', businessId),
      ]);
      const saleMap = new Map((salesRes.data || []).map((s) => [String(s.id), s]));
      const custMap = new Map((custRes.data || []).map((c) => [String(c.id), c]));
      const rows = (itemsRes.data || [])
        .filter((it) => saleMap.has(String(it.sale_id)) && (it.imei_1 || it.device_id))
        .map((it) => {
          const s = saleMap.get(String(it.sale_id))!;
          const c = s.customer_id ? custMap.get(String(s.customer_id)) : undefined;
          return {
            sale_date: s.sale_date,
            sale_number: s.sale_number,
            customer: c?.name || 'Walk-in',
            device: it.description,
            imei_1: it.imei_1 || '—',
            imei_2: it.imei_2 || '—',
            selling_price: round2(toNum(it.line_total)),
            purchase_cost: it.unit_cost !== null && it.unit_cost !== undefined ? round2(toNum(it.unit_cost)) : '—',
            profit:
              it.unit_cost !== null && it.unit_cost !== undefined
                ? round2(toNum(it.line_total) - toNum(it.unit_cost))
                : '—',
            warranty_expiry: it.warranty_expiry_date || '—',
            status: s.status,
          };
        });
      respond(
        'IMEI-Wise Sales History Report',
        ['sale_date', 'sale_number', 'customer', 'device', 'imei_1', 'imei_2', 'selling_price', 'purchase_cost', 'profit', 'warranty_expiry', 'status'],
        rows
      );
      return;
    }

    if (type === 'brand-sales') {
      const [salesRes, devRes] = await Promise.all([
        supabase
          .from('sales')
          .select('id, sale_date, status')
          .eq('business_id', businessId)
          .gte('sale_date', from)
          .lte('sale_date', to),
        supabase.from('mobile_devices').select('*').eq('business_id', businessId).eq('status', 'sold'),
      ]);
      const validIds = new Set((salesRes.data || []).filter((s) => s.status !== 'returned').map((s) => String(s.id)));
      const map = new Map<string, { brand: string; units_sold: number; revenue: number; purchase_cost: number; gross_profit: number }>();
      for (const dev of devRes.data || []) {
        if (dev.sale_id && !validIds.has(String(dev.sale_id))) continue;
        const b = String(dev.brand || 'Other');
        const cur = map.get(b) || { brand: b, units_sold: 0, revenue: 0, purchase_cost: 0, gross_profit: 0 };
        cur.units_sold += 1;
        cur.revenue = round2(cur.revenue + toNum(dev.selling_price));
        cur.purchase_cost = round2(cur.purchase_cost + toNum(dev.purchase_price));
        cur.gross_profit = round2(cur.revenue - cur.purchase_cost);
        map.set(b, cur);
      }
      respond('Brand-Wise Mobile Sales Report', ['brand', 'units_sold', 'revenue', 'purchase_cost', 'gross_profit'], Array.from(map.values()));
      return;
    }

    if (type === 'product-profit' || type === 'accessory-sales') {
      const [salesRes, itemsRes, prodRes] = await Promise.all([
        supabase
          .from('sales')
          .select('id, status')
          .eq('business_id', businessId)
          .gte('sale_date', from)
          .lte('sale_date', to),
        supabase.from('sale_items').select('*').eq('business_id', businessId),
        supabase.from('products').select('id, name, category, product_type, brand').eq('business_id', businessId),
      ]);
      const validIds = new Set((salesRes.data || []).filter((s) => s.status !== 'returned').map((s) => String(s.id)));
      const prodMap = new Map((prodRes.data || []).map((p) => [String(p.id), p]));
      const agg = new Map<string, { product: string; category: string; units_sold: number; revenue: number; cost: number; profit: number }>();

      for (const it of itemsRes.data || []) {
        if (!validIds.has(String(it.sale_id))) continue;
        const p = it.product_id ? prodMap.get(String(it.product_id)) : undefined;
        if (type === 'accessory-sales' && (!p || (p.product_type !== 'accessory' && p.product_type !== 'spare_part'))) {
          continue;
        }
        const key = p ? String(p.name) : String(it.description);
        const cur = agg.get(key) || {
          product: key,
          category: p ? String(p.category) : 'General',
          units_sold: 0,
          revenue: 0,
          cost: 0,
          profit: 0,
        };
        const qty = toNum(it.quantity);
        const rev = toNum(it.line_total);
        const cost = it.unit_cost !== null && it.unit_cost !== undefined ? toNum(it.unit_cost) * qty : 0;
        cur.units_sold += qty;
        cur.revenue = round2(cur.revenue + rev);
        cur.cost = round2(cur.cost + cost);
        cur.profit = round2(cur.revenue - cur.cost);
        agg.set(key, cur);
      }
      respond(
        type === 'accessory-sales' ? 'Accessories Sales & Profit Report' : 'Product-Wise Profit Report',
        ['product', 'category', 'units_sold', 'revenue', 'cost', 'profit'],
        Array.from(agg.values())
      );
      return;
    }

    if (type === 'purchases') {
      const [purRes, supRes] = await Promise.all([
        supabase
          .from('purchase_invoices')
          .select('*')
          .eq('business_id', businessId)
          .gte('purchase_date', from)
          .lte('purchase_date', to)
          .order('purchase_date', { ascending: false }),
        supabase.from('suppliers').select('id, name').eq('business_id', businessId),
      ]);
      const supMap = new Map((supRes.data || []).map((s) => [String(s.id), String(s.name)]));
      const rows = (purRes.data || []).map((p) => ({
        purchase_date: p.purchase_date,
        invoice_number: p.invoice_number,
        supplier: supMap.get(String(p.supplier_id)) || 'Supplier',
        subtotal: round2(toNum(p.subtotal)),
        tax_amount: round2(toNum(p.tax_amount)),
        total_amount: round2(toNum(p.total_amount)),
        amount_paid: round2(toNum(p.amount_paid)),
        balance_due: p.status === 'returned' ? 0 : Math.max(0, round2(toNum(p.total_amount) - toNum(p.amount_paid))),
        status: p.status,
      }));
      respond(
        'Purchase & Supplier Report',
        ['purchase_date', 'invoice_number', 'supplier', 'subtotal', 'tax_amount', 'total_amount', 'amount_paid', 'balance_due', 'status'],
        rows
      );
      return;
    }

    if (type === 'repair-financials') {
      const { data: jobs } = await supabase
        .from('repair_jobs')
        .select('*')
        .eq('business_id', businessId)
        .gte('created_at', `${from}T00:00:00Z`)
        .lte('created_at', `${to}T23:59:59Z`)
        .order('created_at', { ascending: false });
      const rows = (jobs || []).map((j) => ({
        ticket_number: j.ticket_number,
        customer: j.customer_name,
        device: `${j.device_brand} ${j.device_model}`,
        technician: j.assigned_technician_name || 'Unassigned',
        status: j.status,
        parts_cost: round2(toNum(j.parts_cost)),
        labor_charge: round2(toNum(j.labor_charge)),
        total_charge: round2(toNum(j.total_charge)),
        amount_paid: round2(toNum(j.amount_paid)),
        net_repair_income: round2(toNum(j.total_charge) - toNum(j.parts_cost)),
      }));
      respond(
        'Repair Income & Parts Cost Report',
        ['ticket_number', 'customer', 'device', 'technician', 'status', 'parts_cost', 'labor_charge', 'total_charge', 'amount_paid', 'net_repair_income'],
        rows
      );
      return;
    }

    if (type === 'inventory-valuation') {
      const [devRes, prodRes] = await Promise.all([
        supabase.from('mobile_devices').select('*').eq('business_id', businessId).eq('status', 'in_stock'),
        supabase
          .from('products')
          .select('*')
          .eq('business_id', businessId)
          .not('product_type', 'in', '(smartphone,feature_phone)'),
      ]);
      const rows: Array<Record<string, unknown>> = [];
      for (const dev of devRes.data || []) {
        rows.push({
          type: 'Mobile Device',
          item: `${dev.brand} ${dev.model} ${dev.variant}`.trim(),
          identifier: dev.imei_1 || dev.serial_number || '—',
          quantity: 1,
          unit_cost: round2(toNum(dev.purchase_price)),
          selling_price: round2(toNum(dev.selling_price)),
          cost_valuation: round2(toNum(dev.purchase_price)),
          retail_valuation: round2(toNum(dev.selling_price)),
        });
      }
      for (const p of prodRes.data || []) {
        const qty = toNum(p.current_stock);
        const cost = toNum(p.purchase_cost);
        const price = toNum(p.selling_price);
        rows.push({
          type: p.product_type === 'accessory' ? 'Accessory' : 'Product',
          item: p.name,
          identifier: p.sku,
          quantity: qty,
          unit_cost: round2(cost),
          selling_price: round2(price),
          cost_valuation: round2(cost * qty),
          retail_valuation: round2(price * qty),
        });
      }
      respond(
        'Inventory Valuation Report',
        ['type', 'item', 'identifier', 'quantity', 'unit_cost', 'selling_price', 'cost_valuation', 'retail_valuation'],
        rows
      );
      return;
    }

    if (type === 'gst-summary') {
      const [invRes, custRes] = await Promise.all([
        supabase
          .from('invoices')
          .select('*')
          .eq('business_id', businessId)
          .gte('invoice_date', from)
          .lte('invoice_date', to)
          .order('invoice_date', { ascending: false }),
        supabase.from('customers').select('id, name, gstin').eq('business_id', businessId),
      ]);
      const custMap = new Map((custRes.data || []).map((c) => [String(c.id), c]));
      const rows = (invRes.data || []).map((inv) => {
        const c = inv.customer_id ? custMap.get(String(inv.customer_id)) : undefined;
        const taxAmt = round2(toNum(inv.tax_amount));
        const halfTax = round2(taxAmt / 2);
        return {
          invoice_date: inv.invoice_date,
          invoice_number: inv.invoice_number,
          customer: c?.name || 'Walk-in',
          customer_gstin: inv.customer_gstin || c?.gstin || 'Unregistered',
          taxable_value: round2(Math.max(0, toNum(inv.total_amount) - taxAmt)),
          tax_rate_percent: round2(toNum(inv.tax_rate)),
          cgst: halfTax,
          sgst: round2(taxAmt - halfTax),
          total_tax: taxAmt,
          invoice_total: round2(toNum(inv.total_amount)),
        };
      });
      respond(
        'GST Tax Summary Report',
        ['invoice_date', 'invoice_number', 'customer', 'customer_gstin', 'taxable_value', 'tax_rate_percent', 'cgst', 'sgst', 'total_tax', 'invoice_total'],
        rows
      );
      return;
    }

    res.status(404).json({ error: 'Unknown mobile shop report type.' });
    return;
  }

  // SQLite reports
  if (type === 'imei-sales') {
    const rows = db
      .prepare(
        `SELECT s.sale_date, s.sale_number, COALESCE(c.name, 'Walk-in') AS customer,
                si.description AS device, si.imei_1, si.imei_2,
                ROUND(si.line_total, 2) AS selling_price,
                COALESCE(ROUND(si.unit_cost, 2), '—') AS purchase_cost,
                CASE WHEN si.unit_cost IS NOT NULL THEN ROUND(si.line_total - si.unit_cost, 2) ELSE '—' END AS profit,
                COALESCE(si.warranty_expiry_date, '—') AS warranty_expiry,
                s.status
         FROM sale_items si
         INNER JOIN sales s ON s.id = si.sale_id
         LEFT JOIN customers c ON c.id = s.customer_id
         WHERE si.business_id = ? AND s.sale_date BETWEEN ? AND ? AND (si.imei_1 <> '' OR si.device_id IS NOT NULL)
         ORDER BY s.sale_date DESC`
      )
      .all(businessId, from, to) as Array<Record<string, unknown>>;
    respond(
      'IMEI-Wise Sales History Report',
      ['sale_date', 'sale_number', 'customer', 'device', 'imei_1', 'imei_2', 'selling_price', 'purchase_cost', 'profit', 'warranty_expiry', 'status'],
      rows
    );
    return;
  }

  if (type === 'brand-sales') {
    const rows = db
      .prepare(
        `SELECT md.brand, COUNT(*) AS units_sold,
                ROUND(SUM(md.selling_price), 2) AS revenue,
                ROUND(SUM(md.purchase_price), 2) AS purchase_cost,
                ROUND(SUM(md.selling_price - md.purchase_price), 2) AS gross_profit
         FROM mobile_devices md
         LEFT JOIN sales s ON s.id = md.sale_id
         WHERE md.business_id = ? AND md.status = 'sold'
           AND (s.sale_date IS NULL OR s.sale_date BETWEEN ? AND ?)
         GROUP BY md.brand ORDER BY units_sold DESC`
      )
      .all(businessId, from, to) as Array<Record<string, unknown>>;
    respond('Brand-Wise Mobile Sales Report', ['brand', 'units_sold', 'revenue', 'purchase_cost', 'gross_profit'], rows);
    return;
  }

  if (type === 'product-profit' || type === 'accessory-sales') {
    const extraWhere =
      type === 'accessory-sales' ? "AND p.product_type IN ('accessory', 'spare_part')" : '';
    const rows = db
      .prepare(
        `SELECT COALESCE(p.name, si.description) AS product,
                COALESCE(p.category, 'General') AS category,
                SUM(si.quantity) AS units_sold,
                ROUND(SUM(si.line_total), 2) AS revenue,
                ROUND(SUM(COALESCE(si.unit_cost, 0) * si.quantity), 2) AS cost,
                ROUND(SUM(si.line_total - COALESCE(si.unit_cost, 0) * si.quantity), 2) AS profit
         FROM sale_items si
         INNER JOIN sales s ON s.id = si.sale_id
         LEFT JOIN products p ON p.id = si.product_id
         WHERE si.business_id = ? AND s.status <> 'returned' AND s.sale_date BETWEEN ? AND ? ${extraWhere}
         GROUP BY COALESCE(p.name, si.description), COALESCE(p.category, 'General')
         ORDER BY profit DESC`
      )
      .all(businessId, from, to) as Array<Record<string, unknown>>;
    respond(
      type === 'accessory-sales' ? 'Accessories Sales & Profit Report' : 'Product-Wise Profit Report',
      ['product', 'category', 'units_sold', 'revenue', 'cost', 'profit'],
      rows
    );
    return;
  }

  if (type === 'purchases') {
    const rows = db
      .prepare(
        `SELECT pi.purchase_date, pi.invoice_number, s.name AS supplier,
                ROUND(pi.subtotal, 2) AS subtotal, ROUND(pi.tax_amount, 2) AS tax_amount,
                ROUND(pi.total_amount, 2) AS total_amount, ROUND(pi.amount_paid, 2) AS amount_paid,
                CASE WHEN pi.status = 'returned' THEN 0 ELSE ROUND(MAX(0, pi.total_amount - pi.amount_paid), 2) END AS balance_due,
                pi.status
         FROM purchase_invoices pi
         INNER JOIN suppliers s ON s.id = pi.supplier_id
         WHERE pi.business_id = ? AND pi.purchase_date BETWEEN ? AND ?
         ORDER BY pi.purchase_date DESC`
      )
      .all(businessId, from, to) as Array<Record<string, unknown>>;
    respond(
      'Purchase & Supplier Report',
      ['purchase_date', 'invoice_number', 'supplier', 'subtotal', 'tax_amount', 'total_amount', 'amount_paid', 'balance_due', 'status'],
      rows
    );
    return;
  }

  if (type === 'repair-financials') {
    const rows = db
      .prepare(
        `SELECT ticket_number, customer_name AS customer,
                (device_brand || ' ' || device_model) AS device,
                COALESCE(NULLIF(assigned_technician_name, ''), 'Unassigned') AS technician,
                status,
                ROUND(parts_cost, 2) AS parts_cost,
                ROUND(labor_charge, 2) AS labor_charge,
                ROUND(total_charge, 2) AS total_charge,
                ROUND(amount_paid, 2) AS amount_paid,
                ROUND(total_charge - parts_cost, 2) AS net_repair_income
         FROM repair_jobs
         WHERE business_id = ? AND substr(created_at, 1, 10) BETWEEN ? AND ?
         ORDER BY created_at DESC`
      )
      .all(businessId, from, to) as Array<Record<string, unknown>>;
    respond(
      'Repair Income & Parts Cost Report',
      ['ticket_number', 'customer', 'device', 'technician', 'status', 'parts_cost', 'labor_charge', 'total_charge', 'amount_paid', 'net_repair_income'],
      rows
    );
    return;
  }

  if (type === 'inventory-valuation') {
    const devRows = db
      .prepare(
        `SELECT 'Mobile Device' AS type,
                TRIM(brand || ' ' || model || ' ' || variant) AS item,
                COALESCE(NULLIF(imei_1, ''), NULLIF(serial_number, ''), '—') AS identifier,
                1 AS quantity,
                ROUND(purchase_price, 2) AS unit_cost,
                ROUND(selling_price, 2) AS selling_price,
                ROUND(purchase_price, 2) AS cost_valuation,
                ROUND(selling_price, 2) AS retail_valuation
         FROM mobile_devices WHERE business_id = ? AND status = 'in_stock'`
      )
      .all(businessId) as Array<Record<string, unknown>>;
    const prodRows = db
      .prepare(
        `SELECT CASE WHEN product_type = 'accessory' THEN 'Accessory' ELSE 'Product' END AS type,
                name AS item,
                sku AS identifier,
                current_stock AS quantity,
                ROUND(COALESCE(purchase_cost, 0), 2) AS unit_cost,
                ROUND(selling_price, 2) AS selling_price,
                ROUND(COALESCE(purchase_cost, 0) * current_stock, 2) AS cost_valuation,
                ROUND(selling_price * current_stock, 2) AS retail_valuation
         FROM products WHERE business_id = ? AND product_type NOT IN ('smartphone', 'feature_phone')`
      )
      .all(businessId) as Array<Record<string, unknown>>;
    respond(
      'Inventory Valuation Report',
      ['type', 'item', 'identifier', 'quantity', 'unit_cost', 'selling_price', 'cost_valuation', 'retail_valuation'],
      [...devRows, ...prodRows]
    );
    return;
  }

  if (type === 'gst-summary') {
    const raw = db
      .prepare(
        `SELECT inv.invoice_date, inv.invoice_number, COALESCE(c.name, 'Walk-in') AS customer,
                COALESCE(NULLIF(inv.customer_gstin, ''), NULLIF(c.gstin, ''), 'Unregistered') AS customer_gstin,
                ROUND(MAX(0, inv.total_amount - inv.tax_amount), 2) AS taxable_value,
                ROUND(inv.tax_rate, 2) AS tax_rate_percent,
                ROUND(inv.tax_amount / 2.0, 2) AS cgst,
                ROUND(inv.tax_amount - ROUND(inv.tax_amount / 2.0, 2), 2) AS sgst,
                ROUND(inv.tax_amount, 2) AS total_tax,
                ROUND(inv.total_amount, 2) AS invoice_total
         FROM invoices inv
         LEFT JOIN customers c ON c.id = inv.customer_id
         WHERE inv.business_id = ? AND inv.invoice_date BETWEEN ? AND ?
         ORDER BY inv.invoice_date DESC`
      )
      .all(businessId, from, to) as Array<Record<string, unknown>>;
    respond(
      'GST Tax Summary Report',
      ['invoice_date', 'invoice_number', 'customer', 'customer_gstin', 'taxable_value', 'tax_rate_percent', 'cgst', 'sgst', 'total_tax', 'invoice_total'],
      raw
    );
    return;
  }

  res.status(404).json({ error: 'Unknown mobile shop report type.' });
});

export default router;
