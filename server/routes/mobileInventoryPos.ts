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
import { toFlag, toNum, toNullableNum } from '../services/supabase.ts';

const router = Router();
router.use(requireAuth);

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function addMonthsIso(dateStr: string, months: number): string | null {
  if (!months || months <= 0) return null;
  const d = new Date(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return null;
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.toISOString().slice(0, 10);
}

function normalizeImei(val?: string | null): string {
  return (val || '').replace(/\s+/g, '').trim();
}

function buildDeviceSku(brand: string, model: string, variant: string, storage: string, color: string): string {
  const parts = [brand, model, variant || storage, color]
    .filter(Boolean)
    .map((p) => p.replace(/[^a-zA-Z0-9]+/g, '').toUpperCase().slice(0, 8));
  return `MOB-${parts.join('-') || 'UNIT'}-${Math.floor(100 + Math.random() * 900)}`;
}

// ===================================================
// A. MOBILE DEVICES & IMEI INVENTORY
// ===================================================

router.get('/devices', requirePermission('manage_inventory'), async (req: AuthedRequest, res) => {
  const { businessId } = req.auth!;
  const q = String(req.query.q || '').trim().toLowerCase();
  const status = String(req.query.status || '').trim();
  const brand = String(req.query.brand || '').trim().toLowerCase();

  if (req.supabase) {
    const supabase = req.supabase;
    let query = supabase
      .from('mobile_devices')
      .select('*')
      .eq('business_id', businessId)
      .order('created_at', { ascending: false });

    if (status && status !== 'all') {
      query = query.eq('status', status);
    }

    const { data, error } = await query;
    if (error) {
      res.status(500).json({ error: error.message });
      return;
    }

    let rows = (data || []).map((r) => ({
      ...r,
      purchase_price: toNum(r.purchase_price),
      selling_price: toNum(r.selling_price),
      warranty_months: toNum(r.warranty_months),
    }));

    if (brand) {
      rows = rows.filter((r) => String(r.brand || '').toLowerCase() === brand);
    }
    if (q) {
      rows = rows.filter((r) =>
        [r.imei_1, r.imei_2, r.serial_number, r.brand, r.model, r.variant, r.color, r.stock_location]
          .some((f) => String(f || '').toLowerCase().includes(q))
      );
    }

    const custIds = Array.from(new Set(rows.map((r) => r.customer_id).filter(Boolean) as string[]));
    const custMap = new Map<string, { name: string; phone: string }>();
    if (custIds.length > 0) {
      const { data: custRows } = await supabase
        .from('customers')
        .select('id, name, phone')
        .eq('business_id', businessId)
        .in('id', custIds);
      for (const c of custRows || []) {
        custMap.set(String(c.id), { name: String(c.name), phone: String(c.phone || '') });
      }
    }

    const enriched = rows.map((r) => {
      const c = r.customer_id ? custMap.get(String(r.customer_id)) : undefined;
      return {
        ...r,
        customer_name: c?.name || null,
        customer_phone: c?.phone || null,
      };
    });

    res.json({ devices: enriched });
    return;
  }

  let sql = `
    SELECT md.*, c.name AS customer_name, c.phone AS customer_phone
    FROM mobile_devices md
    LEFT JOIN customers c ON c.id = md.customer_id AND c.business_id = md.business_id
    WHERE md.business_id = ?
  `;
  const params: Array<string | number> = [businessId];
  if (status && status !== 'all') {
    sql += ' AND md.status = ?';
    params.push(status);
  }
  sql += ' ORDER BY md.created_at DESC';

  let rows = db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
  if (brand) {
    rows = rows.filter((r) => String(r.brand || '').toLowerCase() === brand);
  }
  if (q) {
    rows = rows.filter((r) =>
      [r.imei_1, r.imei_2, r.serial_number, r.brand, r.model, r.variant, r.color, r.stock_location]
        .some((f) => String(f || '').toLowerCase().includes(q))
    );
  }

  res.json({ devices: rows });
});

const deviceSchema = z.object({
  productId: z.string().optional().nullable(),
  supplierId: z.string().optional().nullable(),
  productType: z.enum(['smartphone', 'feature_phone']).optional().default('smartphone'),
  brand: z.string().trim().min(1, 'Brand is required.').max(80),
  model: z.string().trim().min(1, 'Model is required.').max(120),
  variant: z.string().trim().max(80).optional().default(''),
  ram: z.string().trim().max(40).optional().default(''),
  storage: z.string().trim().max(40).optional().default(''),
  color: z.string().trim().max(50).optional().default(''),
  condition: z.enum(['New', 'Refurbished', 'Open Box', 'Used']).default('New'),
  imei1: z.string().trim().max(32).optional().default(''),
  imei2: z.string().trim().max(32).optional().default(''),
  serialNumber: z.string().trim().max(64).optional().default(''),
  purchasePrice: z.number().min(0),
  sellingPrice: z.number().min(0),
  stockLocation: z.string().trim().max(100).optional().default('Main Counter'),
  warrantyMonths: z.number().int().min(0).max(120).optional().default(12),
  minStockLevel: z.number().int().min(0).optional().default(2),
  hsnCode: z.string().trim().max(24).optional().default('8517'),
  gstRatePercent: z.number().min(0).max(100).nullable().optional(),
  notes: z.string().trim().max(400).optional().default(''),
});

router.post('/devices', requirePermission('manage_inventory'), async (req: AuthedRequest, res) => {
  const parsed = deviceSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid mobile device details.' });
    return;
  }

  const { businessId, userId } = req.auth!;
  const d = parsed.data;
  const imei1 = normalizeImei(d.imei1);
  const imei2 = normalizeImei(d.imei2);
  const serial = d.serialNumber.trim();

  if (!imei1 && !serial) {
    res.status(400).json({ error: 'Enter at least IMEI 1 or a Serial Number to track this device uniquely.' });
    return;
  }
  if (imei1 && imei2 && imei1 === imei2) {
    res.status(400).json({ error: 'IMEI 1 and IMEI 2 cannot be identical.' });
    return;
  }

  const now = new Date().toISOString();
  const deviceId = generateId();
  const variantLabel = d.variant || [d.ram, d.storage].filter(Boolean).join('/');
  const productDisplayName = [d.brand, d.model, variantLabel, d.color].filter(Boolean).join(' ');

  if (req.supabase) {
    const supabase = req.supabase;

    // Duplicate IMEI validation across both imei_1 and imei_2
    const imeisToCheck = [imei1, imei2].filter(Boolean);
    if (imeisToCheck.length > 0) {
      const { data: dup1 } = await supabase
        .from('mobile_devices')
        .select('id, imei_1, imei_2')
        .eq('business_id', businessId)
        .in('imei_1', imeisToCheck)
        .limit(1);
      const { data: dup2 } = await supabase
        .from('mobile_devices')
        .select('id, imei_1, imei_2')
        .eq('business_id', businessId)
        .in('imei_2', imeisToCheck)
        .limit(1);
      if ((dup1 && dup1.length > 0) || (dup2 && dup2.length > 0)) {
        res.status(409).json({
          error: 'Duplicate IMEI detected. A device with this IMEI is already registered in your shop inventory.',
        });
        return;
      }
    }

    let linkedProductId = d.productId || null;
    if (!linkedProductId) {
      const { data: existingProd } = await supabase
        .from('products')
        .select('id, current_stock')
        .eq('business_id', businessId)
        .eq('brand', d.brand)
        .eq('model', d.model)
        .eq('ram', d.ram)
        .eq('storage', d.storage)
        .eq('color', d.color)
        .eq('device_condition', d.condition)
        .limit(1)
        .maybeSingle();

      if (existingProd) {
        linkedProductId = String(existingProd.id);
        const nextStock = toNum(existingProd.current_stock) + 1;
        await supabase
          .from('products')
          .update({
            current_stock: nextStock,
            purchase_cost: d.purchasePrice,
            selling_price: d.sellingPrice,
            stock_location: d.stockLocation,
            updated_at: now,
          })
          .eq('id', linkedProductId)
          .eq('business_id', businessId);

        await supabase.from('stock_movements').insert({
          id: generateId(),
          business_id: businessId,
          product_id: linkedProductId,
          movement_type: 'in',
          quantity_delta: 1,
          balance_after: nextStock,
          reference_type: 'mobile_device',
          reference_id: deviceId,
          reason: `Device added (IMEI: ${imei1 || serial})`,
          performed_by: userId,
          created_at: now,
        });
      } else {
        linkedProductId = generateId();
        const sku = buildDeviceSku(d.brand, d.model, variantLabel, d.storage, d.color);
        const { error: prodErr } = await supabase.from('products').insert({
          id: linkedProductId,
          business_id: businessId,
          name: productDisplayName,
          sku,
          category: d.productType === 'feature_phone' ? 'Feature Phones' : 'Smartphones',
          product_type: d.productType,
          brand: d.brand,
          model: d.model,
          variant: variantLabel,
          ram: d.ram,
          storage: d.storage,
          color: d.color,
          device_condition: d.condition,
          stock_location: d.stockLocation,
          warranty_months: d.warrantyMonths,
          hsn_code: d.hsnCode,
          gst_rate_percent: d.gstRatePercent ?? null,
          purchase_cost: d.purchasePrice,
          selling_price: d.sellingPrice,
          current_stock: 1,
          min_stock_level: d.minStockLevel,
          track_stock: true,
          unit: 'unit',
          created_at: now,
          updated_at: now,
        });
        if (prodErr) {
          res.status(500).json({ error: prodErr.message });
          return;
        }
        await supabase.from('stock_movements').insert({
          id: generateId(),
          business_id: businessId,
          product_id: linkedProductId,
          movement_type: 'in',
          quantity_delta: 1,
          balance_after: 1,
          reference_type: 'mobile_device',
          reference_id: deviceId,
          reason: `Initial device entry (IMEI: ${imei1 || serial})`,
          performed_by: userId,
          created_at: now,
        });
      }
    } else {
      const { data: prod } = await supabase
        .from('products')
        .select('id, current_stock')
        .eq('id', linkedProductId)
        .eq('business_id', businessId)
        .maybeSingle();
      if (prod) {
        const nextStock = toNum(prod.current_stock) + 1;
        await supabase
          .from('products')
          .update({ current_stock: nextStock, updated_at: now })
          .eq('id', linkedProductId)
          .eq('business_id', businessId);
        await supabase.from('stock_movements').insert({
          id: generateId(),
          business_id: businessId,
          product_id: linkedProductId,
          movement_type: 'in',
          quantity_delta: 1,
          balance_after: nextStock,
          reference_type: 'mobile_device',
          reference_id: deviceId,
          reason: `Device added (IMEI: ${imei1 || serial})`,
          performed_by: userId,
          created_at: now,
        });
      }
    }

    const { data: created, error } = await supabase
      .from('mobile_devices')
      .insert({
        id: deviceId,
        business_id: businessId,
        product_id: linkedProductId,
        supplier_id: d.supplierId || null,
        brand: d.brand,
        model: d.model,
        variant: variantLabel,
        ram: d.ram,
        storage: d.storage,
        color: d.color,
        condition: d.condition,
        imei_1: imei1,
        imei_2: imei2,
        serial_number: serial,
        purchase_price: d.purchasePrice,
        selling_price: d.sellingPrice,
        stock_location: d.stockLocation,
        warranty_months: d.warrantyMonths,
        status: 'in_stock',
        notes: d.notes,
        created_at: now,
        updated_at: now,
      })
      .select('*')
      .single();

    if (error) {
      if (error.code === '23505') {
        res.status(409).json({ error: 'Duplicate IMEI detected. This device is already in inventory.' });
        return;
      }
      res.status(500).json({ error: error.message });
      return;
    }

    recordAuditLog({
      businessId,
      userId,
      action: 'mobile_device.created',
      entityType: 'mobile_device',
      entityId: deviceId,
      details: { brand: d.brand, model: d.model, imei1, imei2 },
      ipAddress: getClientIp(req),
      supabase,
    });

    res.status(201).json({ device: created });
    return;
  }

  // SQLite path
  if (imei1) {
    const dup = db
      .prepare(
        `SELECT id FROM mobile_devices WHERE business_id = ? AND (imei_1 = ? OR imei_2 = ?)`
      )
      .get(businessId, imei1, imei1);
    if (dup) {
      res.status(409).json({
        error: 'Duplicate IMEI detected. A device with this IMEI is already registered in your shop inventory.',
      });
      return;
    }
  }
  if (imei2) {
    const dup = db
      .prepare(
        `SELECT id FROM mobile_devices WHERE business_id = ? AND (imei_1 = ? OR imei_2 = ?)`
      )
      .get(businessId, imei2, imei2);
    if (dup) {
      res.status(409).json({
        error: 'Duplicate IMEI 2 detected. A device with this IMEI is already registered in your shop inventory.',
      });
      return;
    }
  }

  const created = runTransaction(() => {
    let linkedProductId = d.productId || null;
    if (!linkedProductId) {
      const existingProd = db
        .prepare(
          `SELECT id, current_stock FROM products
           WHERE business_id = ? AND brand = ? AND model = ? AND ram = ? AND storage = ? AND color = ? AND device_condition = ?
           LIMIT 1`
        )
        .get(businessId, d.brand, d.model, d.ram, d.storage, d.color, d.condition) as
        | { id: string; current_stock: number }
        | undefined;

      if (existingProd) {
        linkedProductId = existingProd.id;
        const nextStock = existingProd.current_stock + 1;
        db.prepare(
          `UPDATE products SET current_stock = ?, purchase_cost = ?, selling_price = ?, stock_location = ?, updated_at = ?
           WHERE id = ? AND business_id = ?`
        ).run(nextStock, d.purchasePrice, d.sellingPrice, d.stockLocation, now, linkedProductId, businessId);

        db.prepare(
          `INSERT INTO stock_movements (id, business_id, product_id, movement_type, quantity_delta, balance_after, reference_type, reference_id, reason, performed_by, created_at)
           VALUES (?, ?, ?, 'in', 1, ?, 'mobile_device', ?, ?, ?, ?)`
        ).run(
          generateId(),
          businessId,
          linkedProductId,
          nextStock,
          deviceId,
          `Device added (IMEI: ${imei1 || serial})`,
          userId,
          now
        );
      } else {
        linkedProductId = generateId();
        const sku = buildDeviceSku(d.brand, d.model, variantLabel, d.storage, d.color);
        db.prepare(
          `INSERT INTO products
            (id, business_id, name, sku, category, product_type, brand, model, variant, ram, storage, color, device_condition, stock_location, warranty_months, hsn_code, gst_rate_percent, purchase_cost, selling_price, current_stock, min_stock_level, track_stock, unit, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 1, 'unit', ?, ?)`
        ).run(
          linkedProductId,
          businessId,
          productDisplayName,
          sku,
          d.productType === 'feature_phone' ? 'Feature Phones' : 'Smartphones',
          d.productType,
          d.brand,
          d.model,
          variantLabel,
          d.ram,
          d.storage,
          d.color,
          d.condition,
          d.stockLocation,
          d.warrantyMonths,
          d.hsnCode,
          d.gstRatePercent ?? null,
          d.purchasePrice,
          d.sellingPrice,
          d.minStockLevel,
          now,
          now
        );
        db.prepare(
          `INSERT INTO stock_movements (id, business_id, product_id, movement_type, quantity_delta, balance_after, reference_type, reference_id, reason, performed_by, created_at)
           VALUES (?, ?, ?, 'in', 1, 1, 'mobile_device', ?, ?, ?, ?)`
        ).run(
          generateId(),
          businessId,
          linkedProductId,
          deviceId,
          `Initial device entry (IMEI: ${imei1 || serial})`,
          userId,
          now
        );
      }
    } else {
      const prod = db
        .prepare('SELECT id, current_stock FROM products WHERE id = ? AND business_id = ?')
        .get(linkedProductId, businessId) as { id: string; current_stock: number } | undefined;
      if (prod) {
        const nextStock = prod.current_stock + 1;
        db.prepare('UPDATE products SET current_stock = ?, updated_at = ? WHERE id = ? AND business_id = ?').run(
          nextStock,
          now,
          linkedProductId,
          businessId
        );
        db.prepare(
          `INSERT INTO stock_movements (id, business_id, product_id, movement_type, quantity_delta, balance_after, reference_type, reference_id, reason, performed_by, created_at)
           VALUES (?, ?, ?, 'in', 1, ?, 'mobile_device', ?, ?, ?, ?)`
        ).run(
          generateId(),
          businessId,
          linkedProductId,
          nextStock,
          deviceId,
          `Device added (IMEI: ${imei1 || serial})`,
          userId,
          now
        );
      }
    }

    db.prepare(
      `INSERT INTO mobile_devices
        (id, business_id, product_id, supplier_id, brand, model, variant, ram, storage, color, condition, imei_1, imei_2, serial_number, purchase_price, selling_price, stock_location, warranty_months, status, notes, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'in_stock', ?, ?, ?)`
    ).run(
      deviceId,
      businessId,
      linkedProductId,
      d.supplierId || null,
      d.brand,
      d.model,
      variantLabel,
      d.ram,
      d.storage,
      d.color,
      d.condition,
      imei1,
      imei2,
      serial,
      d.purchasePrice,
      d.sellingPrice,
      d.stockLocation,
      d.warrantyMonths,
      d.notes,
      now,
      now
    );

    recordAuditLog({
      businessId,
      userId,
      action: 'mobile_device.created',
      entityType: 'mobile_device',
      entityId: deviceId,
      details: { brand: d.brand, model: d.model, imei1, imei2 },
      ipAddress: getClientIp(req),
    });

    return db.prepare('SELECT * FROM mobile_devices WHERE id = ?').get(deviceId);
  });

  res.status(201).json({ device: created });
});

router.put('/devices/:id', requirePermission('manage_inventory'), async (req: AuthedRequest, res) => {
  const schema = z.object({
    sellingPrice: z.number().min(0).optional(),
    purchasePrice: z.number().min(0).optional(),
    stockLocation: z.string().trim().max(100).optional(),
    condition: z.enum(['New', 'Refurbished', 'Open Box', 'Used']).optional(),
    warrantyMonths: z.number().int().min(0).max(120).optional(),
    status: z.enum(['in_stock', 'reserved', 'defective', 'returned']).optional(),
    notes: z.string().trim().max(400).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid update fields.' });
    return;
  }

  const { businessId, userId } = req.auth!;
  const deviceId = req.params.id;
  const now = new Date().toISOString();
  const d = parsed.data;

  if (req.supabase) {
    const supabase = req.supabase;
    const { data: existing } = await supabase
      .from('mobile_devices')
      .select('id, status')
      .eq('id', deviceId)
      .eq('business_id', businessId)
      .maybeSingle();

    if (!existing) {
      res.status(404).json({ error: 'Device not found.' });
      return;
    }

    const patch: Record<string, unknown> = { updated_at: now };
    if (d.sellingPrice !== undefined) patch.selling_price = d.sellingPrice;
    if (d.purchasePrice !== undefined) patch.purchase_price = d.purchasePrice;
    if (d.stockLocation !== undefined) patch.stock_location = d.stockLocation;
    if (d.condition !== undefined) patch.condition = d.condition;
    if (d.warrantyMonths !== undefined) patch.warranty_months = d.warrantyMonths;
    if (d.status !== undefined && existing.status !== 'sold') patch.status = d.status;
    if (d.notes !== undefined) patch.notes = d.notes;

    const { data: updated, error } = await supabase
      .from('mobile_devices')
      .update(patch)
      .eq('id', deviceId)
      .eq('business_id', businessId)
      .select('*')
      .single();

    if (error) {
      res.status(500).json({ error: error.message });
      return;
    }
    recordAuditLog({
      businessId,
      userId,
      action: 'mobile_device.updated',
      entityType: 'mobile_device',
      entityId: deviceId,
      details: patch,
      ipAddress: getClientIp(req),
      supabase,
    });
    res.json({ device: updated });
    return;
  }

  const existing = db
    .prepare('SELECT * FROM mobile_devices WHERE id = ? AND business_id = ?')
    .get(deviceId, businessId) as Record<string, unknown> | undefined;
  if (!existing) {
    res.status(404).json({ error: 'Device not found.' });
    return;
  }

  const nextStatus =
    d.status && existing.status !== 'sold' ? d.status : String(existing.status);

  db.prepare(
    `UPDATE mobile_devices
     SET selling_price = ?, purchase_price = ?, stock_location = ?, condition = ?, warranty_months = ?, status = ?, notes = ?, updated_at = ?
     WHERE id = ? AND business_id = ?`
  ).run(
    d.sellingPrice ?? Number(existing.selling_price),
    d.purchasePrice ?? Number(existing.purchase_price),
    d.stockLocation ?? String(existing.stock_location || ''),
    d.condition ?? String(existing.condition),
    d.warrantyMonths ?? Number(existing.warranty_months || 0),
    nextStatus,
    d.notes ?? String(existing.notes || ''),
    now,
    deviceId,
    businessId
  );

  recordAuditLog({
    businessId,
    userId,
    action: 'mobile_device.updated',
    entityType: 'mobile_device',
    entityId: deviceId,
    ipAddress: getClientIp(req),
  });

  res.json({ device: db.prepare('SELECT * FROM mobile_devices WHERE id = ?').get(deviceId) });
});

// ===================================================
// E. ACCESSORIES MANAGEMENT
// ===================================================

router.get('/accessories', requirePermission('manage_inventory'), async (req: AuthedRequest, res) => {
  const { businessId } = req.auth!;
  const q = String(req.query.q || '').trim().toLowerCase();
  const category = String(req.query.category || '').trim().toLowerCase();

  if (req.supabase) {
    const supabase = req.supabase;
    const [prodRes, itemsRes] = await Promise.all([
      supabase
        .from('products')
        .select('*')
        .eq('business_id', businessId)
        .in('product_type', ['accessory', 'spare_part'])
        .order('name', { ascending: true }),
      supabase
        .from('sale_items')
        .select('product_id, quantity, line_total')
        .eq('business_id', businessId),
    ]);

    if (prodRes.error) {
      res.status(500).json({ error: prodRes.error.message });
      return;
    }

    const salesByProd = new Map<string, { unitsSold: number; revenue: number }>();
    for (const si of itemsRes.data || []) {
      if (!si.product_id) continue;
      const pid = String(si.product_id);
      const prev = salesByProd.get(pid) || { unitsSold: 0, revenue: 0 };
      prev.unitsSold += toNum(si.quantity);
      prev.revenue = round2(prev.revenue + toNum(si.line_total));
      salesByProd.set(pid, prev);
    }

    let accessories = (prodRes.data || []).map((p) => {
      const sold = salesByProd.get(String(p.id)) || { unitsSold: 0, revenue: 0 };
      const currentStock = toNum(p.current_stock);
      const minStock = toNum(p.min_stock_level);
      return {
        ...p,
        purchase_cost: toNullableNum(p.purchase_cost),
        selling_price: toNum(p.selling_price),
        current_stock: currentStock,
        min_stock_level: minStock,
        track_stock: toFlag(p.track_stock),
        units_sold: sold.unitsSold,
        sales_revenue: sold.revenue,
        is_low_stock: currentStock <= minStock,
      };
    });

    if (category && category !== 'all') {
      accessories = accessories.filter((a) => String(a.category || '').toLowerCase() === category);
    }
    if (q) {
      accessories = accessories.filter((a) =>
        [a.name, a.sku, a.brand, a.variant, a.category, a.color, a.stock_location].some((f) =>
          String(f || '').toLowerCase().includes(q)
        )
      );
    }

    res.json({ accessories });
    return;
  }

  const rows = db
    .prepare(
      `SELECT p.*,
        COALESCE((SELECT SUM(si.quantity) FROM sale_items si INNER JOIN sales s ON s.id = si.sale_id WHERE si.product_id = p.id AND s.business_id = p.business_id AND s.status <> 'returned'), 0) AS units_sold,
        COALESCE((SELECT SUM(si.line_total) FROM sale_items si INNER JOIN sales s ON s.id = si.sale_id WHERE si.product_id = p.id AND s.business_id = p.business_id AND s.status <> 'returned'), 0) AS sales_revenue
       FROM products p
       WHERE p.business_id = ? AND p.product_type IN ('accessory', 'spare_part')
       ORDER BY p.name ASC`
    )
    .all(businessId) as Array<Record<string, unknown>>;

  let accessories: Array<Record<string, unknown>> = rows.map((p) => ({
    ...p,
    is_low_stock: Number(p.current_stock) <= Number(p.min_stock_level),
  }));

  if (category && category !== 'all') {
    accessories = accessories.filter((a) => String(a.category || '').toLowerCase() === category);
  }
  if (q) {
    accessories = accessories.filter((a) =>
      [a.name, a.sku, a.brand, a.variant, a.category, a.color, a.stock_location].some((f) =>
        String(f || '').toLowerCase().includes(q)
      )
    );
  }

  res.json({ accessories });
});

const accessorySchema = z.object({
  name: z.string().trim().min(2, 'Accessory name is required.').max(140),
  sku: z.string().trim().min(2, 'SKU is required.').max(64),
  category: z.string().trim().min(2).max(80).default('Chargers & Adapters'),
  productType: z.enum(['accessory', 'spare_part']).optional().default('accessory'),
  brand: z.string().trim().max(80).optional().default(''),
  variant: z.string().trim().max(80).optional().default(''),
  color: z.string().trim().max(50).optional().default(''),
  purchaseCost: z.number().min(0),
  sellingPrice: z.number().min(0),
  currentStock: z.number().int().min(0).default(0),
  minStockLevel: z.number().int().min(0).default(5),
  stockLocation: z.string().trim().max(100).optional().default('Accessories Rack'),
  warrantyMonths: z.number().int().min(0).max(60).optional().default(0),
  hsnCode: z.string().trim().max(24).optional().default('8504'),
  gstRatePercent: z.number().min(0).max(100).nullable().optional(),
  unit: z.string().trim().max(20).optional().default('pcs'),
});

router.post('/accessories', requirePermission('manage_inventory'), async (req: AuthedRequest, res) => {
  const parsed = accessorySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid accessory details.' });
    return;
  }

  const { businessId, userId } = req.auth!;
  const d = parsed.data;
  const now = new Date().toISOString();
  const id = generateId();
  const skuUpper = d.sku.toUpperCase();

  if (req.supabase) {
    const supabase = req.supabase;
    const { data: created, error } = await supabase
      .from('products')
      .insert({
        id,
        business_id: businessId,
        name: d.name,
        sku: skuUpper,
        category: d.category,
        product_type: d.productType,
        brand: d.brand,
        variant: d.variant,
        color: d.color,
        purchase_cost: d.purchaseCost,
        selling_price: d.sellingPrice,
        current_stock: d.currentStock,
        min_stock_level: d.minStockLevel,
        stock_location: d.stockLocation,
        warranty_months: d.warrantyMonths,
        hsn_code: d.hsnCode,
        gst_rate_percent: d.gstRatePercent ?? null,
        track_stock: true,
        unit: d.unit,
        created_at: now,
        updated_at: now,
      })
      .select('*')
      .single();

    if (error) {
      if (error.code === '23505') {
        res.status(409).json({ error: 'An item with this SKU already exists.' });
        return;
      }
      res.status(500).json({ error: error.message });
      return;
    }

    if (d.currentStock > 0) {
      await supabase.from('stock_movements').insert({
        id: generateId(),
        business_id: businessId,
        product_id: id,
        movement_type: 'in',
        quantity_delta: d.currentStock,
        balance_after: d.currentStock,
        reference_type: 'accessory_init',
        reference_id: id,
        reason: 'Opening accessory stock',
        performed_by: userId,
        created_at: now,
      });
    }

    recordAuditLog({
      businessId,
      userId,
      action: 'accessory.created',
      entityType: 'product',
      entityId: id,
      details: { name: d.name, sku: skuUpper, category: d.category },
      ipAddress: getClientIp(req),
      supabase,
    });

    res.status(201).json({ accessory: created });
    return;
  }

  try {
    const created = runTransaction(() => {
      db.prepare(
        `INSERT INTO products
          (id, business_id, name, sku, category, product_type, brand, variant, color, purchase_cost, selling_price, current_stock, min_stock_level, stock_location, warranty_months, hsn_code, gst_rate_percent, track_stock, unit, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
      ).run(
        id,
        businessId,
        d.name,
        skuUpper,
        d.category,
        d.productType,
        d.brand,
        d.variant,
        d.color,
        d.purchaseCost,
        d.sellingPrice,
        d.currentStock,
        d.minStockLevel,
        d.stockLocation,
        d.warrantyMonths,
        d.hsnCode,
        d.gstRatePercent ?? null,
        d.unit,
        now,
        now
      );

      if (d.currentStock > 0) {
        db.prepare(
          `INSERT INTO stock_movements (id, business_id, product_id, movement_type, quantity_delta, balance_after, reference_type, reference_id, reason, performed_by, created_at)
           VALUES (?, ?, ?, 'in', ?, ?, 'accessory_init', ?, 'Opening accessory stock', ?, ?)`
        ).run(generateId(), businessId, id, d.currentStock, d.currentStock, id, userId, now);
      }

      recordAuditLog({
        businessId,
        userId,
        action: 'accessory.created',
        entityType: 'product',
        entityId: id,
        details: { name: d.name, sku: skuUpper, category: d.category },
        ipAddress: getClientIp(req),
      });

      return db.prepare('SELECT * FROM products WHERE id = ?').get(id);
    });
    res.status(201).json({ accessory: created });
  } catch (err: unknown) {
    if (err instanceof Error && err.message.includes('UNIQUE')) {
      res.status(409).json({ error: 'An item with this SKU already exists.' });
      return;
    }
    res.status(500).json({ error: 'Unable to create accessory.' });
  }
});

// ===================================================
// B. FAST MOBILE POS BILLING, GST INVOICING & EXCHANGES
// ===================================================

router.get('/pos/catalog', requirePermission('manage_sales'), async (req: AuthedRequest, res) => {
  const { businessId } = req.auth!;

  if (req.supabase) {
    const supabase = req.supabase;
    const [bizRes, devRes, prodRes, custRes, salesRes] = await Promise.all([
      supabase
        .from('businesses')
        .select('id, name, gstin, tax_label, tax_rate_percent, invoice_prefix, invoice_footer, address, phone, currency')
        .eq('id', businessId)
        .maybeSingle(),
      supabase
        .from('mobile_devices')
        .select('*')
        .eq('business_id', businessId)
        .eq('status', 'in_stock')
        .order('created_at', { ascending: false }),
      supabase
        .from('products')
        .select('*')
        .eq('business_id', businessId)
        .not('product_type', 'in', '(smartphone,feature_phone)')
        .gt('current_stock', 0)
        .order('name', { ascending: true }),
      supabase
        .from('customers')
        .select('id, name, phone, email, address, gstin, sms_consent')
        .eq('business_id', businessId)
        .order('name', { ascending: true }),
      supabase
        .from('sales')
        .select('*')
        .eq('business_id', businessId)
        .order('created_at', { ascending: false })
        .limit(40),
    ]);

    const saleIds = (salesRes.data || []).map((s) => String(s.id));
    let itemsBySale = new Map<string, Array<Record<string, unknown>>>();
    if (saleIds.length > 0) {
      const { data: items } = await supabase
        .from('sale_items')
        .select('*')
        .eq('business_id', businessId)
        .in('sale_id', saleIds);
      for (const item of items || []) {
        const sid = String(item.sale_id);
        const list = itemsBySale.get(sid) || [];
        list.push(item);
        itemsBySale.set(sid, list);
      }
    }

    const custMap = new Map((custRes.data || []).map((c) => [String(c.id), c]));

    res.json({
      business: bizRes.data || null,
      devices: (devRes.data || []).map((d) => ({
        ...d,
        purchase_price: toNum(d.purchase_price),
        selling_price: toNum(d.selling_price),
        warranty_months: toNum(d.warranty_months),
      })),
      products: (prodRes.data || []).map((p) => ({
        ...p,
        purchase_cost: toNullableNum(p.purchase_cost),
        selling_price: toNum(p.selling_price),
        current_stock: toNum(p.current_stock),
        gst_rate_percent: toNullableNum(p.gst_rate_percent),
      })),
      customers: custRes.data || [],
      recentSales: (salesRes.data || []).map((s) => ({
        ...s,
        total_amount: toNum(s.total_amount),
        amount_paid: toNum(s.amount_paid),
        tax_amount: toNum(s.tax_amount),
        discount_amount: toNum(s.discount_amount),
        customer_name: s.customer_id ? custMap.get(String(s.customer_id))?.name || 'Walk-in Customer' : 'Walk-in Customer',
        items: itemsBySale.get(String(s.id)) || [],
      })),
    });
    return;
  }

  const business = db
    .prepare(
      `SELECT id, name, gstin, tax_label, tax_rate_percent, invoice_prefix, invoice_footer, address, phone, currency
       FROM businesses WHERE id = ?`
    )
    .get(businessId);
  const devices = db
    .prepare(`SELECT * FROM mobile_devices WHERE business_id = ? AND status = 'in_stock' ORDER BY created_at DESC`)
    .all(businessId);
  const products = db
    .prepare(
      `SELECT * FROM products
       WHERE business_id = ? AND product_type NOT IN ('smartphone', 'feature_phone') AND current_stock > 0
       ORDER BY name ASC`
    )
    .all(businessId);
  const customers = db
    .prepare(`SELECT id, name, phone, email, address, gstin, sms_consent FROM customers WHERE business_id = ? ORDER BY name ASC`)
    .all(businessId);

  const recentSalesRaw = db
    .prepare(
      `SELECT s.*, COALESCE(c.name, 'Walk-in Customer') AS customer_name
       FROM sales s
       LEFT JOIN customers c ON c.id = s.customer_id
       WHERE s.business_id = ?
       ORDER BY s.created_at DESC
       LIMIT 40`
    )
    .all(businessId) as Array<Record<string, unknown>>;

  const recentSales = recentSalesRaw.map((s) => ({
    ...s,
    items: db.prepare('SELECT * FROM sale_items WHERE sale_id = ? AND business_id = ?').all(String(s.id), businessId),
  }));

  res.json({ business, devices, products, customers, recentSales });
});

const posLineItemSchema = z.object({
  kind: z.enum(['device', 'product', 'custom']),
  deviceId: z.string().optional().nullable(),
  productId: z.string().optional().nullable(),
  description: z.string().trim().min(1).max(200),
  quantity: z.number().int().min(1).max(10000),
  unitPrice: z.number().min(0),
  discountAmount: z.number().min(0).optional().default(0),
  taxRate: z.number().min(0).max(100).optional(),
  warrantyMonths: z.number().int().min(0).max(120).optional().default(0),
});

const posCheckoutSchema = z.object({
  customerId: z.string().optional().nullable(),
  customerName: z.string().trim().max(140).optional(),
  customerPhone: z.string().trim().max(40).optional(),
  customerGstin: z.string().trim().max(32).optional().default(''),
  saleDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  paymentMethod: z.enum(['Cash', 'UPI', 'Card', 'Bank Transfer', 'Mixed']),
  amountPaid: z.number().min(0),
  discountAmount: z.number().min(0).optional().default(0),
  exchangeCredit: z.number().min(0).optional().default(0),
  taxRatePercent: z.number().min(0).max(100).optional(),
  gstEnabled: z.boolean().optional().default(true),
  notes: z.string().trim().max(500).optional().default(''),
  items: z.array(posLineItemSchema).min(1, 'Add at least one phone or item to complete the bill.'),
});

router.post('/pos/checkout', requirePermission('manage_sales'), async (req: AuthedRequest, res) => {
  const parsed = posCheckoutSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid POS bill data.' });
    return;
  }

  const { businessId, userId } = req.auth!;
  const d = parsed.data;
  const now = new Date().toISOString();
  const saleId = generateId();
  const invoiceId = generateId();
  const saleNumber = `POS-${d.saleDate.replace(/-/g, '')}-${Math.floor(1000 + Math.random() * 9000)}`;

  // Ensure no duplicate deviceId in same bill
  const requestedDeviceIds = d.items.filter((i) => i.kind === 'device' && i.deviceId).map((i) => i.deviceId!);
  if (new Set(requestedDeviceIds).size !== requestedDeviceIds.length) {
    res.status(400).json({ error: 'The same IMEI device cannot be added twice to one bill.' });
    return;
  }

  if (req.supabase) {
    const supabase = req.supabase;
    const { data: biz } = await supabase
      .from('businesses')
      .select('gstin, tax_label, tax_rate_percent, invoice_prefix')
      .eq('id', businessId)
      .maybeSingle();

    const defaultTaxRate = d.gstEnabled
      ? d.taxRatePercent ?? toNum(biz?.tax_rate_percent, 0)
      : 0;
    const taxLabel = String(biz?.tax_label || 'GST');
    const businessGstin = String(biz?.gstin || '');
    const invoicePrefix = String(biz?.invoice_prefix || 'INV');
    const invoiceNumber = `${invoicePrefix}-${d.saleDate.replace(/-/g, '')}-${Math.floor(1000 + Math.random() * 9000)}`;

    // Resolve or create quick customer if provided
    let resolvedCustomerId = d.customerId || null;
    if (!resolvedCustomerId && d.customerName && d.customerPhone) {
      const newCustId = generateId();
      const { error: custErr } = await supabase.from('customers').insert({
        id: newCustId,
        business_id: businessId,
        name: d.customerName,
        phone: d.customerPhone,
        gstin: d.customerGstin.toUpperCase(),
        created_at: now,
        updated_at: now,
      });
      if (!custErr) {
        resolvedCustomerId = newCustId;
      }
    }

    // Validate devices & products
    const resolvedLines: Array<{
      kind: 'device' | 'product' | 'custom';
      deviceId: string | null;
      productId: string | null;
      description: string;
      quantity: number;
      unitPrice: number;
      unitCost: number | null;
      discountAmount: number;
      taxRate: number;
      taxAmount: number;
      lineTotal: number;
      imei1: string;
      imei2: string;
      serialNumber: string;
      warrantyMonths: number;
      warrantyExpiryDate: string | null;
    }> = [];

    for (const item of d.items) {
      if (item.kind === 'device') {
        if (!item.deviceId) {
          res.status(400).json({ error: 'Select a valid in-stock IMEI device.' });
          return;
        }
        const { data: dev } = await supabase
          .from('mobile_devices')
          .select('*')
          .eq('id', item.deviceId)
          .eq('business_id', businessId)
          .maybeSingle();
        if (!dev || dev.status !== 'in_stock') {
          res.status(409).json({
            error: `Device "${item.description}" is no longer available in stock.`,
          });
          return;
        }
        const lineRate = item.taxRate ?? defaultTaxRate;
        const taxable = Math.max(0, round2(item.unitPrice - item.discountAmount));
        const lineTax = d.gstEnabled ? round2((taxable * lineRate) / 100) : 0;
        const warrantyMonths = item.warrantyMonths || toNum(dev.warranty_months, 12);
        resolvedLines.push({
          kind: 'device',
          deviceId: String(dev.id),
          productId: dev.product_id ? String(dev.product_id) : null,
          description: `${dev.brand} ${dev.model}${dev.variant ? ` (${dev.variant})` : ''}${dev.imei_1 ? ` — IMEI: ${dev.imei_1}` : ''}`,
          quantity: 1,
          unitPrice: round2(item.unitPrice),
          unitCost: toNum(dev.purchase_price),
          discountAmount: round2(item.discountAmount),
          taxRate: lineRate,
          taxAmount: lineTax,
          lineTotal: round2(taxable + lineTax),
          imei1: String(dev.imei_1 || ''),
          imei2: String(dev.imei_2 || ''),
          serialNumber: String(dev.serial_number || ''),
          warrantyMonths,
          warrantyExpiryDate: addMonthsIso(d.saleDate, warrantyMonths),
        });
      } else if (item.kind === 'product' && item.productId) {
        const { data: prod } = await supabase
          .from('products')
          .select('*')
          .eq('id', item.productId)
          .eq('business_id', businessId)
          .maybeSingle();
        if (!prod) {
          res.status(404).json({ error: `Product "${item.description}" not found.` });
          return;
        }
        if (toFlag(prod.track_stock) === 1 && toNum(prod.current_stock) < item.quantity) {
          res.status(400).json({
            error: `Insufficient stock for ${prod.name}. Available: ${prod.current_stock}.`,
          });
          return;
        }
        const lineRate = item.taxRate ?? (prod.gst_rate_percent !== null && prod.gst_rate_percent !== undefined ? toNum(prod.gst_rate_percent) : defaultTaxRate);
        const taxable = Math.max(0, round2(item.unitPrice * item.quantity - item.discountAmount));
        const lineTax = d.gstEnabled ? round2((taxable * lineRate) / 100) : 0;
        const warrantyMonths = item.warrantyMonths || toNum(prod.warranty_months, 0);
        resolvedLines.push({
          kind: 'product',
          deviceId: null,
          productId: String(prod.id),
          description: item.description || String(prod.name),
          quantity: item.quantity,
          unitPrice: round2(item.unitPrice),
          unitCost: toNullableNum(prod.purchase_cost),
          discountAmount: round2(item.discountAmount),
          taxRate: lineRate,
          taxAmount: lineTax,
          lineTotal: round2(taxable + lineTax),
          imei1: '',
          imei2: '',
          serialNumber: '',
          warrantyMonths,
          warrantyExpiryDate: addMonthsIso(d.saleDate, warrantyMonths),
        });
      } else {
        const lineRate = item.taxRate ?? defaultTaxRate;
        const taxable = Math.max(0, round2(item.unitPrice * item.quantity - item.discountAmount));
        const lineTax = d.gstEnabled ? round2((taxable * lineRate) / 100) : 0;
        resolvedLines.push({
          kind: 'custom',
          deviceId: null,
          productId: null,
          description: item.description,
          quantity: item.quantity,
          unitPrice: round2(item.unitPrice),
          unitCost: null,
          discountAmount: round2(item.discountAmount),
          taxRate: lineRate,
          taxAmount: lineTax,
          lineTotal: round2(taxable + lineTax),
          imei1: '',
          imei2: '',
          serialNumber: '',
          warrantyMonths: item.warrantyMonths || 0,
          warrantyExpiryDate: addMonthsIso(d.saleDate, item.warrantyMonths || 0),
        });
      }
    }

    const subtotal = round2(resolvedLines.reduce((s, l) => s + l.unitPrice * l.quantity, 0));
    const lineDiscounts = round2(resolvedLines.reduce((s, l) => s + l.discountAmount, 0));
    const totalDiscount = round2(lineDiscounts + d.discountAmount);
    const totalTax = round2(resolvedLines.reduce((s, l) => s + l.taxAmount, 0));
    const totalAmount = Math.max(0, round2(subtotal - totalDiscount - d.exchangeCredit + totalTax));
    const amountPaid = Math.min(round2(d.amountPaid), totalAmount);
    const balanceDue = round2(totalAmount - amountPaid);

    if (balanceDue > 0 && !resolvedCustomerId) {
      res.status(400).json({
        error: 'Select or enter customer details when recording a partial or unpaid credit balance.',
      });
      return;
    }

    const paymentStatus: 'paid' | 'partial' | 'unpaid' =
      balanceDue <= 0 ? 'paid' : amountPaid > 0 ? 'partial' : 'unpaid';

    // Create GST Invoice first so sale can link to it
    const { error: invErr } = await supabase.from('invoices').insert({
      id: invoiceId,
      business_id: businessId,
      invoice_number: invoiceNumber,
      customer_id: resolvedCustomerId,
      sale_id: null,
      invoice_date: d.saleDate,
      due_date: d.dueDate || d.saleDate,
      subtotal,
      discount_amount: round2(totalDiscount + d.exchangeCredit),
      tax_label: taxLabel,
      tax_rate: defaultTaxRate,
      tax_amount: totalTax,
      total_amount: totalAmount,
      amount_paid: amountPaid,
      payment_status: paymentStatus,
      business_gstin: businessGstin,
      customer_gstin: d.customerGstin.toUpperCase(),
      notes: d.notes,
      created_by: userId,
      created_at: now,
    });
    if (invErr) {
      res.status(500).json({ error: invErr.message });
      return;
    }

    const { error: saleErr } = await supabase.from('sales').insert({
      id: saleId,
      business_id: businessId,
      sale_number: saleNumber,
      customer_id: resolvedCustomerId,
      sale_date: d.saleDate,
      subtotal,
      discount_amount: totalDiscount,
      tax_amount: totalTax,
      total_amount: totalAmount,
      amount_paid: amountPaid,
      payment_method: d.paymentMethod,
      payment_status: paymentStatus,
      status: 'completed',
      gstin: businessGstin,
      invoice_id: invoiceId,
      exchange_credit: round2(d.exchangeCredit),
      refund_amount: 0,
      notes: d.notes,
      created_by: userId,
      created_at: now,
    });
    if (saleErr) {
      res.status(500).json({ error: saleErr.message });
      return;
    }

    await supabase.from('invoices').update({ sale_id: saleId }).eq('id', invoiceId).eq('business_id', businessId);

    for (const line of resolvedLines) {
      await supabase.from('sale_items').insert({
        id: generateId(),
        business_id: businessId,
        sale_id: saleId,
        product_id: line.productId,
        device_id: line.deviceId,
        description: line.description,
        quantity: line.quantity,
        unit_price: line.unitPrice,
        unit_cost: line.unitCost,
        discount_amount: line.discountAmount,
        tax_rate: line.taxRate,
        tax_amount: line.taxAmount,
        line_total: line.lineTotal,
        imei_1: line.imei1,
        imei_2: line.imei2,
        serial_number: line.serialNumber,
        warranty_months: line.warrantyMonths,
        warranty_expiry_date: line.warrantyExpiryDate,
      });

      await supabase.from('invoice_items').insert({
        id: generateId(),
        business_id: businessId,
        invoice_id: invoiceId,
        product_id: line.productId,
        description: line.description,
        quantity: line.quantity,
        unit_price: line.unitPrice,
        line_total: line.lineTotal,
      });

      if (line.kind === 'device' && line.deviceId) {
        await supabase
          .from('mobile_devices')
          .update({
            status: 'sold',
            sale_id: saleId,
            customer_id: resolvedCustomerId,
            sold_at: now,
            selling_price: line.unitPrice,
            warranty_months: line.warrantyMonths,
            warranty_start_date: d.saleDate,
            warranty_expiry_date: line.warrantyExpiryDate,
            updated_at: now,
          })
          .eq('id', line.deviceId)
          .eq('business_id', businessId);
      }

      if (line.productId) {
        const { data: prod } = await supabase
          .from('products')
          .select('current_stock, track_stock')
          .eq('id', line.productId)
          .eq('business_id', businessId)
          .maybeSingle();
        if (prod && toFlag(prod.track_stock) === 1) {
          const nextStock = Math.max(0, toNum(prod.current_stock) - line.quantity);
          await supabase
            .from('products')
            .update({ current_stock: nextStock, updated_at: now })
            .eq('id', line.productId)
            .eq('business_id', businessId);
          await supabase.from('stock_movements').insert({
            id: generateId(),
            business_id: businessId,
            product_id: line.productId,
            movement_type: 'sale',
            quantity_delta: -line.quantity,
            balance_after: nextStock,
            reference_type: 'sale',
            reference_id: saleId,
            reason: `POS Bill ${saleNumber}${line.imei1 ? ` (IMEI ${line.imei1})` : ''}`,
            performed_by: userId,
            created_at: now,
          });
        }
      }
    }

    if (amountPaid > 0) {
      await supabase.from('payments').insert({
        id: generateId(),
        business_id: businessId,
        direction: 'inflow',
        customer_id: resolvedCustomerId,
        sale_id: saleId,
        invoice_id: invoiceId,
        amount: amountPaid,
        payment_method: d.paymentMethod,
        payment_date: d.saleDate,
        reference_number: saleNumber,
        notes: `POS bill payment (${invoiceNumber})`,
        recorded_by: userId,
        created_at: now,
      });
    }

    if (balanceDue > 0 && resolvedCustomerId) {
      await supabase.from('receivables').insert({
        id: generateId(),
        business_id: businessId,
        customer_id: resolvedCustomerId,
        sale_id: saleId,
        original_amount: balanceDue,
        amount_paid: 0,
        due_date: d.dueDate || addMonthsIso(d.saleDate, 1) || d.saleDate,
        notes: `Outstanding balance for POS Bill ${saleNumber}`,
        created_by: userId,
        created_at: now,
        updated_at: now,
      });
    }

    recordAuditLog({
      businessId,
      userId,
      action: 'mobile_pos.sale_completed',
      entityType: 'sale',
      entityId: saleId,
      details: { saleNumber, invoiceNumber, totalAmount, amountPaid, paymentMethod: d.paymentMethod },
      ipAddress: getClientIp(req),
      supabase,
    });

    res.status(201).json({
      saleId,
      saleNumber,
      invoiceId,
      invoiceNumber,
      subtotal,
      discountAmount: totalDiscount,
      exchangeCredit: round2(d.exchangeCredit),
      taxAmount: totalTax,
      totalAmount,
      amountPaid,
      balanceDue,
      paymentStatus,
      businessGstin,
      items: resolvedLines,
    });
    return;
  }

  // SQLite atomic transaction
  try {
    const result = runTransaction(() => {
      const biz = db
        .prepare('SELECT gstin, tax_label, tax_rate_percent, invoice_prefix FROM businesses WHERE id = ?')
        .get(businessId) as
        | { gstin: string; tax_label: string; tax_rate_percent: number; invoice_prefix: string }
        | undefined;

      const defaultTaxRate = d.gstEnabled ? d.taxRatePercent ?? Number(biz?.tax_rate_percent || 0) : 0;
      const taxLabel = biz?.tax_label || 'GST';
      const businessGstin = biz?.gstin || '';
      const invoicePrefix = biz?.invoice_prefix || 'INV';
      const invoiceNumber = `${invoicePrefix}-${d.saleDate.replace(/-/g, '')}-${Math.floor(1000 + Math.random() * 9000)}`;

      let resolvedCustomerId = d.customerId || null;
      if (!resolvedCustomerId && d.customerName && d.customerPhone) {
        resolvedCustomerId = generateId();
        db.prepare(
          `INSERT INTO customers (id, business_id, name, phone, gstin, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).run(resolvedCustomerId, businessId, d.customerName, d.customerPhone, d.customerGstin.toUpperCase(), now, now);
      }

      const resolvedLines: Array<{
        kind: 'device' | 'product' | 'custom';
        deviceId: string | null;
        productId: string | null;
        description: string;
        quantity: number;
        unitPrice: number;
        unitCost: number | null;
        discountAmount: number;
        taxRate: number;
        taxAmount: number;
        lineTotal: number;
        imei1: string;
        imei2: string;
        serialNumber: string;
        warrantyMonths: number;
        warrantyExpiryDate: string | null;
      }> = [];

      for (const item of d.items) {
        if (item.kind === 'device') {
          const dev = item.deviceId
            ? (db
                .prepare('SELECT * FROM mobile_devices WHERE id = ? AND business_id = ?')
                .get(item.deviceId, businessId) as Record<string, unknown> | undefined)
            : undefined;
          if (!dev || dev.status !== 'in_stock') {
            throw Object.assign(new Error(`Device "${item.description}" is no longer available in stock.`), {
              statusCode: 409,
            });
          }
          const lineRate = item.taxRate ?? defaultTaxRate;
          const taxable = Math.max(0, round2(item.unitPrice - item.discountAmount));
          const lineTax = d.gstEnabled ? round2((taxable * lineRate) / 100) : 0;
          const warrantyMonths = item.warrantyMonths || Number(dev.warranty_months || 12);
          resolvedLines.push({
            kind: 'device',
            deviceId: String(dev.id),
            productId: dev.product_id ? String(dev.product_id) : null,
            description: `${dev.brand} ${dev.model}${dev.variant ? ` (${dev.variant})` : ''}${dev.imei_1 ? ` — IMEI: ${dev.imei_1}` : ''}`,
            quantity: 1,
            unitPrice: round2(item.unitPrice),
            unitCost: Number(dev.purchase_price || 0),
            discountAmount: round2(item.discountAmount),
            taxRate: lineRate,
            taxAmount: lineTax,
            lineTotal: round2(taxable + lineTax),
            imei1: String(dev.imei_1 || ''),
            imei2: String(dev.imei_2 || ''),
            serialNumber: String(dev.serial_number || ''),
            warrantyMonths,
            warrantyExpiryDate: addMonthsIso(d.saleDate, warrantyMonths),
          });
        } else if (item.kind === 'product' && item.productId) {
          const prod = db
            .prepare('SELECT * FROM products WHERE id = ? AND business_id = ?')
            .get(item.productId, businessId) as Record<string, unknown> | undefined;
          if (!prod) {
            throw Object.assign(new Error(`Product "${item.description}" not found.`), { statusCode: 404 });
          }
          if (Number(prod.track_stock) === 1 && Number(prod.current_stock) < item.quantity) {
            throw Object.assign(
              new Error(`Insufficient stock for ${prod.name}. Available: ${prod.current_stock}.`),
              { statusCode: 400 }
            );
          }
          const lineRate =
            item.taxRate ??
            (prod.gst_rate_percent !== null && prod.gst_rate_percent !== undefined
              ? Number(prod.gst_rate_percent)
              : defaultTaxRate);
          const taxable = Math.max(0, round2(item.unitPrice * item.quantity - item.discountAmount));
          const lineTax = d.gstEnabled ? round2((taxable * lineRate) / 100) : 0;
          const warrantyMonths = item.warrantyMonths || Number(prod.warranty_months || 0);
          resolvedLines.push({
            kind: 'product',
            deviceId: null,
            productId: String(prod.id),
            description: item.description || String(prod.name),
            quantity: item.quantity,
            unitPrice: round2(item.unitPrice),
            unitCost: prod.purchase_cost !== null && prod.purchase_cost !== undefined ? Number(prod.purchase_cost) : null,
            discountAmount: round2(item.discountAmount),
            taxRate: lineRate,
            taxAmount: lineTax,
            lineTotal: round2(taxable + lineTax),
            imei1: '',
            imei2: '',
            serialNumber: '',
            warrantyMonths,
            warrantyExpiryDate: addMonthsIso(d.saleDate, warrantyMonths),
          });
        } else {
          const lineRate = item.taxRate ?? defaultTaxRate;
          const taxable = Math.max(0, round2(item.unitPrice * item.quantity - item.discountAmount));
          const lineTax = d.gstEnabled ? round2((taxable * lineRate) / 100) : 0;
          resolvedLines.push({
            kind: 'custom',
            deviceId: null,
            productId: null,
            description: item.description,
            quantity: item.quantity,
            unitPrice: round2(item.unitPrice),
            unitCost: null,
            discountAmount: round2(item.discountAmount),
            taxRate: lineRate,
            taxAmount: lineTax,
            lineTotal: round2(taxable + lineTax),
            imei1: '',
            imei2: '',
            serialNumber: '',
            warrantyMonths: item.warrantyMonths || 0,
            warrantyExpiryDate: addMonthsIso(d.saleDate, item.warrantyMonths || 0),
          });
        }
      }

      const subtotal = round2(resolvedLines.reduce((s, l) => s + l.unitPrice * l.quantity, 0));
      const lineDiscounts = round2(resolvedLines.reduce((s, l) => s + l.discountAmount, 0));
      const totalDiscount = round2(lineDiscounts + d.discountAmount);
      const totalTax = round2(resolvedLines.reduce((s, l) => s + l.taxAmount, 0));
      const totalAmount = Math.max(0, round2(subtotal - totalDiscount - d.exchangeCredit + totalTax));
      const amountPaid = Math.min(round2(d.amountPaid), totalAmount);
      const balanceDue = round2(totalAmount - amountPaid);

      if (balanceDue > 0 && !resolvedCustomerId) {
        throw Object.assign(
          new Error('Select or enter customer details when recording a partial or unpaid credit balance.'),
          { statusCode: 400 }
        );
      }

      const paymentStatus: 'paid' | 'partial' | 'unpaid' =
        balanceDue <= 0 ? 'paid' : amountPaid > 0 ? 'partial' : 'unpaid';

      db.prepare(
        `INSERT INTO sales
          (id, business_id, sale_number, customer_id, sale_date, subtotal, discount_amount, tax_amount, total_amount, amount_paid, payment_method, payment_status, status, gstin, invoice_id, exchange_credit, refund_amount, notes, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'completed', ?, ?, ?, 0, ?, ?, ?)`
      ).run(
        saleId,
        businessId,
        saleNumber,
        resolvedCustomerId,
        d.saleDate,
        subtotal,
        totalDiscount,
        totalTax,
        totalAmount,
        amountPaid,
        d.paymentMethod,
        paymentStatus,
        businessGstin,
        invoiceId,
        round2(d.exchangeCredit),
        d.notes,
        userId,
        now
      );

      db.prepare(
        `INSERT INTO invoices
          (id, business_id, invoice_number, customer_id, sale_id, invoice_date, due_date, subtotal, discount_amount, tax_label, tax_rate, tax_amount, total_amount, amount_paid, payment_status, business_gstin, customer_gstin, notes, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        invoiceId,
        businessId,
        invoiceNumber,
        resolvedCustomerId,
        saleId,
        d.saleDate,
        d.dueDate || d.saleDate,
        subtotal,
        round2(totalDiscount + d.exchangeCredit),
        taxLabel,
        defaultTaxRate,
        totalTax,
        totalAmount,
        amountPaid,
        paymentStatus,
        businessGstin,
        d.customerGstin.toUpperCase(),
        d.notes,
        userId,
        now
      );

      for (const line of resolvedLines) {
        db.prepare(
          `INSERT INTO sale_items
            (id, business_id, sale_id, product_id, device_id, description, quantity, unit_price, unit_cost, discount_amount, tax_rate, tax_amount, line_total, imei_1, imei_2, serial_number, warranty_months, warranty_expiry_date)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          generateId(),
          businessId,
          saleId,
          line.productId,
          line.deviceId,
          line.description,
          line.quantity,
          line.unitPrice,
          line.unitCost,
          line.discountAmount,
          line.taxRate,
          line.taxAmount,
          line.lineTotal,
          line.imei1,
          line.imei2,
          line.serialNumber,
          line.warrantyMonths,
          line.warrantyExpiryDate
        );

        db.prepare(
          `INSERT INTO invoice_items (id, business_id, invoice_id, product_id, description, quantity, unit_price, line_total)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          generateId(),
          businessId,
          invoiceId,
          line.productId,
          line.description,
          line.quantity,
          line.unitPrice,
          line.lineTotal
        );

        if (line.kind === 'device' && line.deviceId) {
          db.prepare(
            `UPDATE mobile_devices
             SET status = 'sold', sale_id = ?, customer_id = ?, sold_at = ?, selling_price = ?, warranty_months = ?, warranty_start_date = ?, warranty_expiry_date = ?, updated_at = ?
             WHERE id = ? AND business_id = ?`
          ).run(
            saleId,
            resolvedCustomerId,
            now,
            line.unitPrice,
            line.warrantyMonths,
            d.saleDate,
            line.warrantyExpiryDate,
            now,
            line.deviceId,
            businessId
          );
        }

        if (line.productId) {
          const prod = db
            .prepare('SELECT current_stock, track_stock FROM products WHERE id = ? AND business_id = ?')
            .get(line.productId, businessId) as { current_stock: number; track_stock: number } | undefined;
          if (prod && prod.track_stock === 1) {
            const nextStock = Math.max(0, prod.current_stock - line.quantity);
            db.prepare('UPDATE products SET current_stock = ?, updated_at = ? WHERE id = ? AND business_id = ?').run(
              nextStock,
              now,
              line.productId,
              businessId
            );
            db.prepare(
              `INSERT INTO stock_movements (id, business_id, product_id, movement_type, quantity_delta, balance_after, reference_type, reference_id, reason, performed_by, created_at)
               VALUES (?, ?, ?, 'sale', ?, ?, 'sale', ?, ?, ?, ?)`
            ).run(
              generateId(),
              businessId,
              line.productId,
              -line.quantity,
              nextStock,
              saleId,
              `POS Bill ${saleNumber}${line.imei1 ? ` (IMEI ${line.imei1})` : ''}`,
              userId,
              now
            );
          }
        }
      }

      if (amountPaid > 0) {
        db.prepare(
          `INSERT INTO payments (id, business_id, direction, customer_id, sale_id, invoice_id, amount, payment_method, payment_date, reference_number, notes, recorded_by, created_at)
           VALUES (?, ?, 'inflow', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          generateId(),
          businessId,
          resolvedCustomerId,
          saleId,
          invoiceId,
          amountPaid,
          d.paymentMethod,
          d.saleDate,
          saleNumber,
          `POS bill payment (${invoiceNumber})`,
          userId,
          now
        );
      }

      if (balanceDue > 0 && resolvedCustomerId) {
        db.prepare(
          `INSERT INTO receivables (id, business_id, customer_id, sale_id, original_amount, amount_paid, due_date, notes, created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`
        ).run(
          generateId(),
          businessId,
          resolvedCustomerId,
          saleId,
          balanceDue,
          d.dueDate || addMonthsIso(d.saleDate, 1) || d.saleDate,
          `Outstanding balance for POS Bill ${saleNumber}`,
          userId,
          now,
          now
        );
      }

      recordAuditLog({
        businessId,
        userId,
        action: 'mobile_pos.sale_completed',
        entityType: 'sale',
        entityId: saleId,
        details: { saleNumber, invoiceNumber, totalAmount, amountPaid, paymentMethod: d.paymentMethod },
        ipAddress: getClientIp(req),
      });

      return {
        saleId,
        saleNumber,
        invoiceId,
        invoiceNumber,
        subtotal,
        discountAmount: totalDiscount,
        exchangeCredit: round2(d.exchangeCredit),
        taxAmount: totalTax,
        totalAmount,
        amountPaid,
        balanceDue,
        paymentStatus,
        businessGstin,
        items: resolvedLines,
      };
    });

    res.status(201).json(result);
  } catch (err: unknown) {
    const e = err as Error & { statusCode?: number };
    res.status(e.statusCode || 500).json({ error: e.message || 'Unable to complete POS sale.' });
  }
});

// Sales return, exchange, or refund for Mobile POS
router.post('/pos/sales/:id/return', requirePermission('manage_sales'), async (req: AuthedRequest, res) => {
  const schema = z.object({
    action: z.enum(['return', 'exchange', 'refund']).default('return'),
    refundAmount: z.number().min(0).optional(),
    refundMethod: z.string().trim().max(40).optional().default('Cash'),
    restockDevices: z.boolean().optional().default(true),
    reason: z.string().trim().min(2, 'Enter a reason for the return/exchange.').max(300),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid return request.' });
    return;
  }

  const { businessId, userId } = req.auth!;
  const saleId = req.params.id;
  const d = parsed.data;
  const now = new Date().toISOString();
  const today = now.slice(0, 10);

  if (req.supabase) {
    const supabase = req.supabase;
    const { data: sale } = await supabase
      .from('sales')
      .select('*')
      .eq('id', saleId)
      .eq('business_id', businessId)
      .maybeSingle();
    if (!sale) {
      res.status(404).json({ error: 'Sale record not found.' });
      return;
    }
    if (sale.status === 'returned') {
      res.status(400).json({ error: 'This sale has already been returned.' });
      return;
    }

    const refundAmt = round2(Math.min(d.refundAmount ?? toNum(sale.amount_paid), toNum(sale.amount_paid)));
    const { data: items } = await supabase
      .from('sale_items')
      .select('*')
      .eq('sale_id', saleId)
      .eq('business_id', businessId);

    for (const item of items || []) {
      if (item.device_id) {
        await supabase
          .from('mobile_devices')
          .update({
            status: d.restockDevices ? 'in_stock' : d.action === 'exchange' ? 'exchanged' : 'returned',
            sale_id: null,
            customer_id: null,
            sold_at: null,
            updated_at: now,
          })
          .eq('id', item.device_id)
          .eq('business_id', businessId);
      }
      if (item.product_id && d.restockDevices) {
        const { data: prod } = await supabase
          .from('products')
          .select('current_stock, track_stock')
          .eq('id', item.product_id)
          .eq('business_id', businessId)
          .maybeSingle();
        if (prod && toFlag(prod.track_stock) === 1) {
          const nextStock = toNum(prod.current_stock) + toNum(item.quantity);
          await supabase
            .from('products')
            .update({ current_stock: nextStock, updated_at: now })
            .eq('id', item.product_id)
            .eq('business_id', businessId);
          await supabase.from('stock_movements').insert({
            id: generateId(),
            business_id: businessId,
            product_id: item.product_id,
            movement_type: 'return',
            quantity_delta: toNum(item.quantity),
            balance_after: nextStock,
            reference_type: 'sale_return',
            reference_id: saleId,
            reason: `${d.action.toUpperCase()}: ${d.reason}`,
            performed_by: userId,
            created_at: now,
          });
        }
      }
    }

    await supabase
      .from('sales')
      .update({
        status: 'returned',
        refund_amount: refundAmt,
        notes: `${sale.notes ? `${sale.notes} | ` : ''}[${d.action.toUpperCase()}] ${d.reason}`,
      })
      .eq('id', saleId)
      .eq('business_id', businessId);

    if (refundAmt > 0) {
      await supabase.from('payments').insert({
        id: generateId(),
        business_id: businessId,
        direction: 'outflow',
        customer_id: sale.customer_id || null,
        sale_id: saleId,
        amount: refundAmt,
        payment_method: d.refundMethod,
        payment_date: today,
        reference_number: `REF-${sale.sale_number}`,
        notes: `${d.action} refund: ${d.reason}`,
        recorded_by: userId,
        created_at: now,
      });
    }

    recordAuditLog({
      businessId,
      userId,
      action: `mobile_pos.${d.action}`,
      entityType: 'sale',
      entityId: saleId,
      details: { action: d.action, refundAmt, reason: d.reason },
      ipAddress: getClientIp(req),
      supabase,
    });

    res.json({ success: true, refundAmount: refundAmt });
    return;
  }

  const sale = db
    .prepare('SELECT * FROM sales WHERE id = ? AND business_id = ?')
    .get(saleId, businessId) as Record<string, unknown> | undefined;
  if (!sale) {
    res.status(404).json({ error: 'Sale record not found.' });
    return;
  }
  if (sale.status === 'returned') {
    res.status(400).json({ error: 'This sale has already been returned.' });
    return;
  }

  const refundAmt = round2(Math.min(d.refundAmount ?? Number(sale.amount_paid || 0), Number(sale.amount_paid || 0)));

  runTransaction(() => {
    const items = db
      .prepare('SELECT * FROM sale_items WHERE sale_id = ? AND business_id = ?')
      .all(saleId, businessId) as Array<Record<string, unknown>>;

    for (const item of items) {
      if (item.device_id) {
        db.prepare(
          `UPDATE mobile_devices
           SET status = ?, sale_id = NULL, customer_id = NULL, sold_at = NULL, updated_at = ?
           WHERE id = ? AND business_id = ?`
        ).run(
          d.restockDevices ? 'in_stock' : d.action === 'exchange' ? 'exchanged' : 'returned',
          now,
          String(item.device_id),
          businessId
        );
      }
      if (item.product_id && d.restockDevices) {
        const prod = db
          .prepare('SELECT current_stock, track_stock FROM products WHERE id = ? AND business_id = ?')
          .get(String(item.product_id), businessId) as { current_stock: number; track_stock: number } | undefined;
        if (prod && prod.track_stock === 1) {
          const nextStock = prod.current_stock + Number(item.quantity);
          db.prepare('UPDATE products SET current_stock = ?, updated_at = ? WHERE id = ? AND business_id = ?').run(
            nextStock,
            now,
            String(item.product_id),
            businessId
          );
          db.prepare(
            `INSERT INTO stock_movements (id, business_id, product_id, movement_type, quantity_delta, balance_after, reference_type, reference_id, reason, performed_by, created_at)
             VALUES (?, ?, ?, 'return', ?, ?, 'sale_return', ?, ?, ?, ?)`
          ).run(
            generateId(),
            businessId,
            String(item.product_id),
            Number(item.quantity),
            nextStock,
            saleId,
            `${d.action.toUpperCase()}: ${d.reason}`,
            userId,
            now
          );
        }
      }
    }

    db.prepare(
      `UPDATE sales SET status = 'returned', refund_amount = ?, notes = ? WHERE id = ? AND business_id = ?`
    ).run(
      refundAmt,
      `${sale.notes ? `${sale.notes} | ` : ''}[${d.action.toUpperCase()}] ${d.reason}`,
      saleId,
      businessId
    );

    if (refundAmt > 0) {
      db.prepare(
        `INSERT INTO payments (id, business_id, direction, customer_id, sale_id, amount, payment_method, payment_date, reference_number, notes, recorded_by, created_at)
         VALUES (?, ?, 'outflow', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        generateId(),
        businessId,
        sale.customer_id ? String(sale.customer_id) : null,
        saleId,
        refundAmt,
        d.refundMethod,
        today,
        `REF-${sale.sale_number}`,
        `${d.action} refund: ${d.reason}`,
        userId,
        now
      );
    }

    recordAuditLog({
      businessId,
      userId,
      action: `mobile_pos.${d.action}`,
      entityType: 'sale',
      entityId: saleId,
      details: { action: d.action, refundAmt, reason: d.reason },
      ipAddress: getClientIp(req),
    });
  });

  res.json({ success: true, refundAmount: refundAmt });
});

export default router;
