import { Router } from 'express';
import { z } from 'zod';
import * as XLSX from 'xlsx';
import type { SupabaseClient } from '@supabase/supabase-js';
import { db, runTransaction } from '../db.ts';
import { generateId } from '../security.ts';
import {
  getClientIp,
  recordAuditLog,
  requireAuth,
  requirePermission,
  type AuthedRequest,
} from '../middleware.ts';
import { createRateLimiter, sanitizeSpreadsheetValue } from '../securityControls.ts';
import { evaluateBusinessAlerts, evaluateBusinessAlertsPg } from '../services/alerts.ts';
import { loadProfileNameMap, parseJsonField } from '../services/supabase.ts';

const router = Router();
router.use(requireAuth);

const MAX_IMPORT_BYTES = 5 * 1024 * 1024; // 5 MB
const MAX_IMPORT_ROWS = 2000;

const importLimiter = createRateLimiter({
  name: 'data_imports',
  maxRequests: 30,
  windowMs: 15 * 60 * 1000,
});

type TargetEntity = 'customers' | 'products' | 'expenses' | 'sales';

interface FieldSpec {
  key: string;
  label: string;
  required: boolean;
  type: 'string' | 'number' | 'integer' | 'date' | 'phone' | 'email';
  aliases: string[];
}

const ENTITY_FIELDS: Record<TargetEntity, FieldSpec[]> = {
  customers: [
    { key: 'name', label: 'Customer Name', required: true, type: 'string', aliases: ['name', 'customer', 'customer_name', 'full_name', 'client'] },
    { key: 'phone', label: 'Mobile / Phone', required: true, type: 'phone', aliases: ['phone', 'mobile', 'phone_number', 'contact', 'tel'] },
    { key: 'email', label: 'Email', required: false, type: 'email', aliases: ['email', 'email_address', 'mail'] },
    { key: 'region', label: 'City / Region', required: false, type: 'string', aliases: ['region', 'city', 'location', 'area', 'state'] },
    { key: 'address', label: 'Address', required: false, type: 'string', aliases: ['address', 'street'] },
    { key: 'notes', label: 'Notes', required: false, type: 'string', aliases: ['notes', 'remarks', 'comment'] },
  ],
  products: [
    { key: 'name', label: 'Product Name', required: true, type: 'string', aliases: ['name', 'product', 'product_name', 'item', 'title'] },
    { key: 'sku', label: 'SKU / Code', required: true, type: 'string', aliases: ['sku', 'code', 'product_code', 'item_code', 'barcode'] },
    { key: 'category', label: 'Category', required: false, type: 'string', aliases: ['category', 'group', 'department', 'type'] },
    { key: 'sellingPrice', label: 'Selling Price', required: true, type: 'number', aliases: ['selling_price', 'price', 'rate', 'mrp', 'sale_price', 'unit_price'] },
    { key: 'purchaseCost', label: 'Purchase Cost', required: false, type: 'number', aliases: ['purchase_cost', 'cost', 'cost_price', 'buy_price', 'unit_cost'] },
    { key: 'currentStock', label: 'Opening Stock', required: false, type: 'integer', aliases: ['current_stock', 'stock', 'qty', 'quantity', 'opening_stock'] },
    { key: 'minStockLevel', label: 'Min Stock Level', required: false, type: 'integer', aliases: ['min_stock_level', 'min_stock', 'reorder_level', 'minimum_stock'] },
    { key: 'unit', label: 'Unit', required: false, type: 'string', aliases: ['unit', 'uom'] },
  ],
  expenses: [
    { key: 'category', label: 'Category', required: true, type: 'string', aliases: ['category', 'expense_category', 'type', 'head'] },
    { key: 'amount', label: 'Amount', required: true, type: 'number', aliases: ['amount', 'total', 'cost', 'value', 'expense_amount'] },
    { key: 'expenseDate', label: 'Expense Date (YYYY-MM-DD)', required: true, type: 'date', aliases: ['expense_date', 'date', 'paid_date', 'day'] },
    { key: 'paymentMethod', label: 'Payment Method', required: false, type: 'string', aliases: ['payment_method', 'method', 'mode', 'paid_via'] },
    { key: 'vendor', label: 'Vendor / Payee', required: false, type: 'string', aliases: ['vendor', 'supplier', 'payee', 'merchant'] },
    { key: 'notes', label: 'Notes', required: false, type: 'string', aliases: ['notes', 'description', 'memo', 'remarks'] },
  ],
  sales: [
    { key: 'saleDate', label: 'Sale Date (YYYY-MM-DD)', required: true, type: 'date', aliases: ['sale_date', 'date', 'order_date', 'invoice_date'] },
    { key: 'description', label: 'Item Description', required: true, type: 'string', aliases: ['description', 'item', 'product', 'product_name', 'line_item'] },
    { key: 'quantity', label: 'Quantity', required: true, type: 'integer', aliases: ['quantity', 'qty', 'units', 'count'] },
    { key: 'unitPrice', label: 'Unit Price', required: true, type: 'number', aliases: ['unit_price', 'price', 'rate', 'selling_price'] },
    { key: 'paymentMethod', label: 'Payment Method', required: false, type: 'string', aliases: ['payment_method', 'method', 'mode'] },
    { key: 'customerPhone', label: 'Customer Phone (optional match)', required: false, type: 'phone', aliases: ['customer_phone', 'phone', 'mobile'] },
    { key: 'notes', label: 'Notes', required: false, type: 'string', aliases: ['notes', 'reference', 'remarks'] },
  ],
};

function normalizeHeader(h: string): string {
  return h.toLowerCase().trim().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

function autoSuggestMapping(headers: string[], target: TargetEntity): Record<string, string> {
  const fields = ENTITY_FIELDS[target];
  const mapping: Record<string, string> = {};
  const normalizedHeaders = headers.map((h) => ({ raw: h, norm: normalizeHeader(h) }));

  for (const field of fields) {
    const match = normalizedHeaders.find(
      (h) => h.norm === field.key.toLowerCase() || field.aliases.includes(h.norm)
    );
    if (match) {
      mapping[field.key] = match.raw;
    }
  }
  return mapping;
}

function parseIsoDate(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const [y, m, d] = trimmed.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d) {
      return trimmed;
    }
    return null;
  }
  if (/^\d{5}$/.test(trimmed)) {
    const serial = Number(trimmed);
    if (serial > 20000 && serial < 70000) {
      const utcMs = (serial - 25569) * 86400 * 1000;
      const dt = new Date(utcMs);
      if (!Number.isNaN(dt.getTime())) return dt.toISOString().slice(0, 10);
    }
  }
  const slashMatch = trimmed.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (slashMatch) {
    const a = Number(slashMatch[1]);
    const b = Number(slashMatch[2]);
    const y = Number(slashMatch[3]);
    const day = a > 12 ? a : b > 12 ? b : a;
    const month = a > 12 ? b : b > 12 ? a : b;
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      const dt = new Date(Date.UTC(y, month - 1, day));
      if (dt.getUTCFullYear() === y && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day) {
        return dt.toISOString().slice(0, 10);
      }
    }
  }
  return null;
}

function parseNumeric(raw: string): number | null {
  const cleaned = raw.trim().replace(/[,$₹€£\s]/g, '');
  if (!cleaned) return null;
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : null;
}

function validateFileBuffer(fileName: string, buffer: Buffer): { ok: true; fileType: 'csv' | 'xlsx' } | { ok: false; error: string } {
  if (buffer.length === 0) return { ok: false, error: 'Uploaded file is empty.' };
  if (buffer.length > MAX_IMPORT_BYTES) return { ok: false, error: 'Import file exceeds the 5 MB limit.' };

  const ext = fileName.toLowerCase().split('.').pop() || '';
  if (ext === 'xlsx') {
    const isZip =
      buffer.length >= 4 &&
      buffer[0] === 0x50 &&
      buffer[1] === 0x4b &&
      buffer[2] === 0x03 &&
      buffer[3] === 0x04;
    if (!isZip) {
      return { ok: false, error: 'Invalid XLSX file signature. Please upload a genuine .xlsx workbook.' };
    }
    return { ok: true, fileType: 'xlsx' };
  }

  if (ext === 'csv') {
    const sample = buffer.subarray(0, 4096).toString('utf8');
    if (sample.includes('\u0000') || /<script\b/i.test(sample)) {
      return { ok: false, error: 'CSV file contains invalid binary or script content.' };
    }
    return { ok: true, fileType: 'csv' };
  }

  return { ok: false, error: 'Only CSV (.csv) and Excel (.xlsx) files are supported for data import.' };
}

const FORBIDDEN_HEADER_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function extractRowsFromBuffer(buffer: Buffer, fileType: 'csv' | 'xlsx'): { headers: string[]; rows: Array<Record<string, string>> } {
  const workbook =
    fileType === 'csv'
      ? XLSX.read(buffer.toString('utf8'), { type: 'string', raw: false, sheetRows: MAX_IMPORT_ROWS + 2 })
      : XLSX.read(buffer, { type: 'buffer', raw: false, sheetRows: MAX_IMPORT_ROWS + 2 });

  const sheetName = workbook.SheetNames[0];
  if (!sheetName) return { headers: [], rows: [] };
  const sheet = workbook.Sheets[sheetName];
  const matrix = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: '', blankrows: false });

  if (matrix.length === 0) return { headers: [], rows: [] };

  const rawHeaders = (matrix[0] || []).map((cell, idx) => {
    const label = String(cell ?? '').trim();
    if (!label || FORBIDDEN_HEADER_KEYS.has(label.toLowerCase())) {
      return `Column_${idx + 1}`;
    }
    return label;
  });

  const rows: Array<Record<string, string>> = [];
  for (let i = 1; i < Math.min(matrix.length, MAX_IMPORT_ROWS + 1); i++) {
    const line = matrix[i] || [];
    const obj: Record<string, string> = Object.create(null);
    let hasAnyValue = false;
    for (let c = 0; c < rawHeaders.length; c++) {
      const val = String(line[c] ?? '');
      if (val.trim() !== '') hasAnyValue = true;
      obj[rawHeaders[c]] = val;
    }
    if (hasAnyValue) rows.push({ ...obj });
  }

  return { headers: rawHeaders, rows };
}

interface CleaningOptions {
  trimWhitespace: boolean;
  skipDuplicates: boolean;
  skipInvalidRows: boolean;
  defaultPaymentMethod: string;
  defaultCategory: string;
}

interface RowValidationIssue {
  rowNumber: number;
  type: 'missing_value' | 'duplicate' | 'invalid_date' | 'invalid_number' | 'invalid_format';
  field: string;
  message: string;
}

async function loadExistingKeys(
  businessId: string,
  target: TargetEntity,
  supabase?: SupabaseClient
): Promise<Set<string>> {
  const existingKeys = new Set<string>();
  if (supabase) {
    if (target === 'customers') {
      const { data } = await supabase.from('customers').select('phone').eq('business_id', businessId);
      for (const r of data || []) existingKeys.add(String(r.phone || '').replace(/\s+/g, '').toLowerCase());
    } else if (target === 'products') {
      const { data } = await supabase.from('products').select('sku').eq('business_id', businessId);
      for (const r of data || []) existingKeys.add(String(r.sku || '').trim().toUpperCase());
    }
    return existingKeys;
  }

  if (target === 'customers') {
    const rows = db.prepare('SELECT phone FROM customers WHERE business_id = ?').all(businessId) as Array<{ phone: string }>;
    for (const r of rows) existingKeys.add(r.phone.replace(/\s+/g, '').toLowerCase());
  } else if (target === 'products') {
    const rows = db.prepare('SELECT sku FROM products WHERE business_id = ?').all(businessId) as Array<{ sku: string }>;
    for (const r of rows) existingKeys.add(r.sku.trim().toUpperCase());
  }
  return existingKeys;
}

async function validateAndCleanRows(params: {
  businessId: string;
  target: TargetEntity;
  rawRows: Array<Record<string, string>>;
  mapping: Record<string, string>;
  options: CleaningOptions;
  supabase?: SupabaseClient;
}) {
  const { businessId, target, rawRows, mapping, options, supabase } = params;
  const specs = ENTITY_FIELDS[target];

  const existingKeys = await loadExistingKeys(businessId, target, supabase);

  const seenInFile = new Set<string>();
  const issues: RowValidationIssue[] = [];
  const cleanedValidRows: Array<Record<string, unknown>> = [];

  let missingCount = 0;
  let duplicateCount = 0;
  let invalidDateCount = 0;
  let invalidNumberCount = 0;
  let invalidRowsCount = 0;

  for (let i = 0; i < rawRows.length; i++) {
    const rowNum = i + 2;
    const raw = rawRows[i];
    const cleaned: Record<string, unknown> = {};
    let rowHasError = false;

    for (const spec of specs) {
      const sourceCol = mapping[spec.key];
      let valStr = sourceCol ? String(raw[sourceCol] ?? '') : '';
      if (options.trimWhitespace) valStr = valStr.trim();

      if (!valStr) {
        if (spec.required) {
          missingCount += 1;
          rowHasError = true;
          issues.push({
            rowNumber: rowNum,
            type: 'missing_value',
            field: spec.label,
            message: `Missing required value for ${spec.label}.`,
          });
        } else {
          cleaned[spec.key] = null;
        }
        continue;
      }

      if (spec.type === 'number' || spec.type === 'integer') {
        const parsed = parseNumeric(valStr);
        if (parsed === null || parsed < 0 || (spec.type === 'integer' && !Number.isInteger(parsed))) {
          invalidNumberCount += 1;
          rowHasError = true;
          issues.push({
            rowNumber: rowNum,
            type: 'invalid_number',
            field: spec.label,
            message: `"${valStr}" is not a valid non-negative ${spec.type === 'integer' ? 'whole number' : 'number'}.`,
          });
        } else if ((spec.key === 'amount' || spec.key === 'quantity') && parsed <= 0) {
          invalidNumberCount += 1;
          rowHasError = true;
          issues.push({
            rowNumber: rowNum,
            type: 'invalid_number',
            field: spec.label,
            message: `${spec.label} must be greater than zero.`,
          });
        } else {
          cleaned[spec.key] = parsed;
        }
      } else if (spec.type === 'date') {
        const iso = parseIsoDate(valStr);
        if (!iso) {
          invalidDateCount += 1;
          rowHasError = true;
          issues.push({
            rowNumber: rowNum,
            type: 'invalid_date',
            field: spec.label,
            message: `"${valStr}" is not a valid date (use YYYY-MM-DD).`,
          });
        } else {
          cleaned[spec.key] = iso;
        }
      } else if (spec.type === 'phone') {
        if (valStr.length < 7 || !/^[+\d\s\-()]+$/.test(valStr)) {
          rowHasError = true;
          issues.push({
            rowNumber: rowNum,
            type: 'invalid_format',
            field: spec.label,
            message: `"${valStr}" is not a valid phone number.`,
          });
        } else {
          cleaned[spec.key] = valStr;
        }
      } else if (spec.type === 'email') {
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(valStr)) {
          rowHasError = true;
          issues.push({
            rowNumber: rowNum,
            type: 'invalid_format',
            field: spec.label,
            message: `"${valStr}" is not a valid email address.`,
          });
        } else {
          cleaned[spec.key] = valStr;
        }
      } else {
        cleaned[spec.key] = sanitizeSpreadsheetValue(valStr);
      }
    }

    let dedupeKey = '';
    if (!rowHasError) {
      if (target === 'customers') {
        dedupeKey = String(cleaned.phone || '').replace(/\s+/g, '').toLowerCase();
      } else if (target === 'products') {
        dedupeKey = String(cleaned.sku || '').trim().toUpperCase();
      } else if (target === 'expenses') {
        dedupeKey = `${cleaned.expenseDate}|${String(cleaned.category || '').toLowerCase()}|${cleaned.amount}|${String(cleaned.vendor || '').toLowerCase()}`;
      } else if (target === 'sales') {
        dedupeKey = `${cleaned.saleDate}|${String(cleaned.description || '').toLowerCase()}|${cleaned.quantity}|${cleaned.unitPrice}|${String(cleaned.notes || '').toLowerCase()}`;
      }

      if (dedupeKey && (existingKeys.has(dedupeKey) || seenInFile.has(dedupeKey))) {
        duplicateCount += 1;
        issues.push({
          rowNumber: rowNum,
          type: 'duplicate',
          field: target === 'products' ? 'SKU' : target === 'customers' ? 'Phone' : 'Record',
          message: existingKeys.has(dedupeKey)
            ? `Matches an existing business record (${dedupeKey}). Original record will not be overwritten.`
            : `Duplicate row detected within uploaded file (${dedupeKey}).`,
        });
        if (options.skipDuplicates) {
          continue;
        }
        rowHasError = true;
      } else if (dedupeKey) {
        seenInFile.add(dedupeKey);
      }
    }

    if (rowHasError) {
      invalidRowsCount += 1;
      continue;
    }

    cleanedValidRows.push(cleaned);
  }

  return {
    totalRows: rawRows.length,
    validRows: cleanedValidRows.length,
    invalidRows: invalidRowsCount,
    duplicateRows: duplicateCount,
    missingValueCount: missingCount,
    invalidDateCount,
    invalidNumberCount,
    issues: issues.slice(0, 100),
    cleanedPreview: cleanedValidRows.slice(0, 20),
    cleanedValidRows,
  };
}

// Get import history & target field specifications
router.get('/imports', requirePermission('manage_imports'), async (req: AuthedRequest, res) => {
  const { businessId, userId, fullName } = req.auth!;

  if (req.supabase) {
    const { data, error } = await req.supabase
      .from('data_imports')
      .select(
        'id, file_name, file_type, target_entity, status, total_rows, valid_rows, imported_rows, duplicate_rows, skipped_rows, invalid_rows, column_mapping, cleaning_options, validation_summary_json, created_at, confirmed_at, uploaded_by'
      )
      .eq('business_id', businessId)
      .order('created_at', { ascending: false })
      .limit(50);

    if (error) {
      res.status(500).json({ error: 'Unable to load import history.' });
      return;
    }

    const nameMap = await loadProfileNameMap(
      req.supabase,
      (data || []).map((r) => String(r.uploaded_by)),
      { userId, fullName }
    );

    const imports = (data || []).map((di) => ({
      ...di,
      uploaded_by_name: nameMap.get(String(di.uploaded_by)) || fullName,
    }));

    res.json({ imports, fieldSpecs: ENTITY_FIELDS });
    return;
  }

  const imports = db
    .prepare(
      `SELECT di.id, di.file_name, di.file_type, di.target_entity, di.status,
              di.total_rows, di.valid_rows, di.imported_rows, di.duplicate_rows,
              di.skipped_rows, di.invalid_rows, di.column_mapping, di.cleaning_options,
              di.validation_summary_json, di.created_at, di.confirmed_at,
              u.full_name AS uploaded_by_name
       FROM data_imports di
       LEFT JOIN users u ON u.id = di.uploaded_by
       WHERE di.business_id = ?
       ORDER BY di.created_at DESC
       LIMIT 50`
    )
    .all(businessId);

  res.json({ imports, fieldSpecs: ENTITY_FIELDS });
});

// Step 1–4: Upload CSV/XLSX, validate type/size, store raw staging record, detect columns & suggest mapping
router.post('/imports/upload-preview', importLimiter, requirePermission('manage_imports'), async (req: AuthedRequest, res) => {
  const schema = z.object({
    fileName: z.string().trim().min(1).max(200),
    targetEntity: z.enum(['customers', 'products', 'expenses', 'sales']),
    contentBase64: z.string().min(1),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid import upload.' });
    return;
  }

  const buffer = Buffer.from(parsed.data.contentBase64, 'base64');
  const check = validateFileBuffer(parsed.data.fileName, buffer);
  if (!check.ok) {
    res.status(400).json({ error: check.error });
    return;
  }

  let extracted: { headers: string[]; rows: Array<Record<string, string>> };
  try {
    extracted = extractRowsFromBuffer(buffer, check.fileType);
  } catch {
    res.status(400).json({ error: 'Unable to parse spreadsheet. Verify the file is a valid CSV or XLSX document.' });
    return;
  }

  if (extracted.headers.length === 0 || extracted.rows.length === 0) {
    res.status(400).json({ error: 'Uploaded spreadsheet contains no data rows.' });
    return;
  }

  const { businessId, userId } = req.auth!;
  const importId = generateId();
  const now = new Date().toISOString();
  const suggestedMapping = autoSuggestMapping(extracted.headers, parsed.data.targetEntity);

  if (req.supabase) {
    const { error } = await req.supabase.from('data_imports').insert({
      id: importId,
      business_id: businessId,
      uploaded_by: userId,
      file_name: parsed.data.fileName,
      file_type: check.fileType,
      target_entity: parsed.data.targetEntity,
      status: 'previewed',
      total_rows: extracted.rows.length,
      column_mapping: suggestedMapping,
      raw_payload_json: extracted.rows,
      created_at: now,
    });
    if (error) {
      res.status(500).json({ error: 'Unable to stage uploaded import.' });
      return;
    }
  } else {
    db.prepare(
      `INSERT INTO data_imports
        (id, business_id, uploaded_by, file_name, file_type, target_entity, status, total_rows, column_mapping, raw_payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'previewed', ?, ?, ?, ?)`
    ).run(
      importId,
      businessId,
      userId,
      parsed.data.fileName,
      check.fileType,
      parsed.data.targetEntity,
      extracted.rows.length,
      JSON.stringify(suggestedMapping),
      JSON.stringify(extracted.rows),
      now
    );
  }

  recordAuditLog({
    businessId,
    userId,
    action: 'import.uploaded_preview',
    entityType: 'data_import',
    entityId: importId,
    details: { fileName: parsed.data.fileName, targetEntity: parsed.data.targetEntity, totalRows: extracted.rows.length },
    ipAddress: getClientIp(req),
    supabase: req.supabase,
  });

  res.status(201).json({
    importId,
    fileName: parsed.data.fileName,
    fileType: check.fileType,
    targetEntity: parsed.data.targetEntity,
    totalRows: extracted.rows.length,
    detectedColumns: extracted.headers,
    suggestedMapping,
    fieldSpecs: ENTITY_FIELDS[parsed.data.targetEntity],
    previewRows: extracted.rows.slice(0, 20),
  });
});

// Step 5–10: Map columns, identify missing values, duplicates, invalid dates/numbers, return validation report
router.post('/imports/:id/validate', requirePermission('manage_imports'), async (req: AuthedRequest, res) => {
  const schema = z.object({
    columnMapping: z.record(z.string(), z.string()),
    cleaningOptions: z
      .object({
        trimWhitespace: z.boolean().default(true),
        skipDuplicates: z.boolean().default(true),
        skipInvalidRows: z.boolean().default(true),
        defaultPaymentMethod: z.string().trim().max(60).default('Cash'),
        defaultCategory: z.string().trim().max(80).default('General'),
      })
      .default({
        trimWhitespace: true,
        skipDuplicates: true,
        skipInvalidRows: true,
        defaultPaymentMethod: 'Cash',
        defaultCategory: 'General',
      }),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid column mapping or cleaning options.' });
    return;
  }

  const { businessId } = req.auth!;
  type ValidateImportRow = { id: string; target_entity: TargetEntity; status: string; raw_payload_json: unknown };
  let rec: ValidateImportRow | null = null;

  if (req.supabase) {
    const { data } = await req.supabase
      .from('data_imports')
      .select('id, target_entity, status, raw_payload_json')
      .eq('id', req.params.id)
      .eq('business_id', businessId)
      .maybeSingle();
    rec = (data as ValidateImportRow | null) || null;
  } else {
    rec =
      (db
        .prepare('SELECT id, target_entity, status, raw_payload_json FROM data_imports WHERE id = ? AND business_id = ?')
        .get(req.params.id, businessId) as unknown as ValidateImportRow | undefined) || null;
  }

  if (!rec) {
    res.status(404).json({ error: 'Import session not found.' });
    return;
  }
  if (rec.status === 'confirmed') {
    res.status(400).json({ error: 'This import has already been confirmed.' });
    return;
  }

  const rawRows = parseJsonField<Array<Record<string, string>>>(rec.raw_payload_json, []);
  const analysis = await validateAndCleanRows({
    businessId,
    target: rec.target_entity,
    rawRows,
    mapping: parsed.data.columnMapping,
    options: parsed.data.cleaningOptions,
    supabase: req.supabase,
  });

  const summaryPayload = {
    totalRows: analysis.totalRows,
    validRows: analysis.validRows,
    invalidRows: analysis.invalidRows,
    duplicateRows: analysis.duplicateRows,
    missingValueCount: analysis.missingValueCount,
    invalidDateCount: analysis.invalidDateCount,
    invalidNumberCount: analysis.invalidNumberCount,
    issues: analysis.issues,
  };

  if (req.supabase) {
    await req.supabase
      .from('data_imports')
      .update({
        status: 'validated',
        valid_rows: analysis.validRows,
        duplicate_rows: analysis.duplicateRows,
        invalid_rows: analysis.invalidRows,
        column_mapping: parsed.data.columnMapping,
        cleaning_options: parsed.data.cleaningOptions,
        validation_summary_json: summaryPayload,
      })
      .eq('id', rec.id)
      .eq('business_id', businessId);
  } else {
    db.prepare(
      `UPDATE data_imports
       SET status = 'validated', valid_rows = ?, duplicate_rows = ?, invalid_rows = ?,
           column_mapping = ?, cleaning_options = ?, validation_summary_json = ?
       WHERE id = ?`
    ).run(
      analysis.validRows,
      analysis.duplicateRows,
      analysis.invalidRows,
      JSON.stringify(parsed.data.columnMapping),
      JSON.stringify(parsed.data.cleaningOptions),
      JSON.stringify(summaryPayload),
      rec.id
    );
  }

  res.json({
    importId: rec.id,
    targetEntity: rec.target_entity,
    ...summaryPayload,
    cleanedPreview: analysis.cleanedPreview,
  });
});

// Step 11–12: Confirm import — insert cleaned rows into live business records while keeping raw staging untouched
router.post('/imports/:id/confirm', requirePermission('manage_imports'), async (req: AuthedRequest, res) => {
  const { businessId, userId } = req.auth!;
  type ConfirmImportRow = {
    id: string;
    file_name: string;
    target_entity: TargetEntity;
    status: string;
    column_mapping: unknown;
    cleaning_options: unknown;
    raw_payload_json: unknown;
  };
  let rec: ConfirmImportRow | null = null;

  if (req.supabase) {
    const { data } = await req.supabase
      .from('data_imports')
      .select('id, file_name, target_entity, status, column_mapping, cleaning_options, raw_payload_json')
      .eq('id', req.params.id)
      .eq('business_id', businessId)
      .maybeSingle();
    rec = (data as ConfirmImportRow | null) || null;
  } else {
    rec =
      (db
        .prepare(
          `SELECT id, file_name, target_entity, status, column_mapping, cleaning_options, raw_payload_json
           FROM data_imports WHERE id = ? AND business_id = ?`
        )
        .get(req.params.id, businessId) as unknown as ConfirmImportRow | undefined) || null;
  }

  if (!rec) {
    res.status(404).json({ error: 'Import session not found.' });
    return;
  }
  if (rec.status === 'confirmed') {
    res.status(409).json({ error: 'This import batch has already been confirmed.' });
    return;
  }

  const rawRows = parseJsonField<Array<Record<string, string>>>(rec.raw_payload_json, []);
  const mapping = parseJsonField<Record<string, string>>(rec.column_mapping, {});
  const options: CleaningOptions = {
    trimWhitespace: true,
    skipDuplicates: true,
    skipInvalidRows: true,
    defaultPaymentMethod: 'Cash',
    defaultCategory: 'General',
    ...parseJsonField<Partial<CleaningOptions>>(rec.cleaning_options, {}),
  };

  const analysis = await validateAndCleanRows({
    businessId,
    target: rec.target_entity,
    rawRows,
    mapping,
    options,
    supabase: req.supabase,
  });

  if (!options.skipInvalidRows && analysis.invalidRows > 0) {
    res.status(400).json({
      error: `Import blocked: ${analysis.invalidRows} row(s) have validation errors. Fix the source file or enable "Skip invalid rows" to import only valid rows.`,
    });
    return;
  }

  if (analysis.cleanedValidRows.length === 0) {
    res.status(400).json({ error: 'No valid, non-duplicate rows are available to import.' });
    return;
  }

  const now = new Date().toISOString();
  let importedCount = 0;

  if (req.supabase) {
    if (rec.target_entity === 'customers') {
      const inserts = analysis.cleanedValidRows.map((row) => ({
        id: generateId(),
        business_id: businessId,
        name: String(row.name),
        phone: String(row.phone),
        phone_verified: false,
        sms_consent: false,
        sms_opted_out: false,
        email: String(row.email || ''),
        address: String(row.address || ''),
        region: String(row.region || ''),
        notes: String(row.notes || ''),
        created_at: now,
        updated_at: now,
      }));
      const { error } = await req.supabase.from('customers').insert(inserts);
      if (error) {
        res.status(500).json({ error: 'Unable to import customer records.' });
        return;
      }
      importedCount = inserts.length;
    } else if (rec.target_entity === 'products') {
      const prodInserts: Array<Record<string, unknown>> = [];
      const moveInserts: Array<Record<string, unknown>> = [];
      for (const row of analysis.cleanedValidRows) {
        const prodId = generateId();
        const stock = Number(row.currentStock ?? 0);
        const minStock = Number(row.minStockLevel ?? 5);
        prodInserts.push({
          id: prodId,
          business_id: businessId,
          name: String(row.name),
          sku: String(row.sku).toUpperCase(),
          category: String(row.category || options.defaultCategory || 'General'),
          purchase_cost: row.purchaseCost !== null && row.purchaseCost !== undefined ? Number(row.purchaseCost) : null,
          selling_price: Number(row.sellingPrice),
          current_stock: stock,
          min_stock_level: minStock,
          track_stock: true,
          unit: String(row.unit || 'pcs'),
          created_at: now,
          updated_at: now,
        });
        if (stock > 0) {
          moveInserts.push({
            id: generateId(),
            business_id: businessId,
            product_id: prodId,
            movement_type: 'in',
            quantity_delta: stock,
            balance_after: stock,
            reference_type: 'import',
            reference_id: rec.id,
            reason: `Imported from ${rec.file_name}`,
            performed_by: userId,
            created_at: now,
          });
        }
      }
      const { error } = await req.supabase.from('products').insert(prodInserts);
      if (error) {
        res.status(500).json({ error: 'Unable to import product records.' });
        return;
      }
      if (moveInserts.length > 0) {
        await req.supabase.from('stock_movements').insert(moveInserts);
      }
      importedCount = prodInserts.length;
    } else if (rec.target_entity === 'expenses') {
      const expInserts: Array<Record<string, unknown>> = [];
      const payInserts: Array<Record<string, unknown>> = [];
      for (const row of analysis.cleanedValidRows) {
        const expId = generateId();
        const cat = String(row.category);
        const amt = Number(row.amount);
        const dt = String(row.expenseDate);
        const method = String(row.paymentMethod || options.defaultPaymentMethod || 'Cash');
        expInserts.push({
          id: expId,
          business_id: businessId,
          category: cat,
          amount: amt,
          expense_date: dt,
          payment_method: method,
          vendor: String(row.vendor || ''),
          notes: String(row.notes || ''),
          recorded_by: userId,
          created_at: now,
        });
        payInserts.push({
          id: generateId(),
          business_id: businessId,
          direction: 'outflow',
          expense_id: expId,
          amount: amt,
          payment_method: method,
          payment_date: dt,
          reference_number: 'IMP-EXP',
          notes: String(row.notes || `Imported expense: ${cat}`),
          recorded_by: userId,
          created_at: now,
        });
      }
      const { error } = await req.supabase.from('expenses').insert(expInserts);
      if (error) {
        res.status(500).json({ error: 'Unable to import expense records.' });
        return;
      }
      await req.supabase.from('payments').insert(payInserts);
      importedCount = expInserts.length;
    } else if (rec.target_entity === 'sales') {
      const [{ count }, { data: custRows }] = await Promise.all([
        req.supabase.from('sales').select('*', { count: 'exact', head: true }).eq('business_id', businessId),
        req.supabase.from('customers').select('id, phone').eq('business_id', businessId),
      ]);
      const phoneToCust = new Map<string, string>(
        (custRows || []).map((c) => [String(c.phone || '').trim(), String(c.id)])
      );
      let seq = count || 0;

      for (const row of analysis.cleanedValidRows) {
        seq += 1;
        const saleId = generateId();
        const saleNumber = `SL-${String(seq).padStart(5, '0')}`;
        const qty = Number(row.quantity);
        const price = Number(row.unitPrice);
        const total = Number((qty * price).toFixed(2));
        const method = String(row.paymentMethod || options.defaultPaymentMethod || 'Cash');
        const saleDate = String(row.saleDate);
        const customerId = row.customerPhone ? phoneToCust.get(String(row.customerPhone).trim()) || null : null;

        await req.supabase.from('sales').insert({
          id: saleId,
          business_id: businessId,
          sale_number: saleNumber,
          customer_id: customerId,
          sale_date: saleDate,
          subtotal: total,
          discount_amount: 0,
          tax_amount: 0,
          total_amount: total,
          amount_paid: total,
          payment_method: method,
          payment_status: 'paid',
          status: 'completed',
          notes: String(row.notes || `Imported from ${rec.file_name}`),
          created_by: userId,
          created_at: now,
        });

        await req.supabase.from('sale_items').insert({
          id: generateId(),
          business_id: businessId,
          sale_id: saleId,
          product_id: null,
          description: String(row.description),
          quantity: qty,
          unit_price: price,
          unit_cost: null,
          discount_amount: 0,
          line_total: total,
        });

        await req.supabase.from('payments').insert({
          id: generateId(),
          business_id: businessId,
          direction: 'inflow',
          customer_id: customerId,
          sale_id: saleId,
          amount: total,
          payment_method: method,
          payment_date: saleDate,
          reference_number: saleNumber,
          notes: `Imported sale ${saleNumber}`,
          recorded_by: userId,
          created_at: now,
        });

        importedCount += 1;
      }
    }

    const skippedCount = analysis.totalRows - importedCount;
    await req.supabase
      .from('data_imports')
      .update({
        status: 'confirmed',
        imported_rows: importedCount,
        skipped_rows: skippedCount,
        duplicate_rows: analysis.duplicateRows,
        invalid_rows: analysis.invalidRows,
        confirmed_at: now,
      })
      .eq('id', rec.id)
      .eq('business_id', businessId);

    recordAuditLog({
      businessId,
      userId,
      action: 'import.confirmed',
      entityType: 'data_import',
      entityId: rec.id,
      details: {
        fileName: rec.file_name,
        targetEntity: rec.target_entity,
        importedRows: importedCount,
        skippedRows: skippedCount,
        duplicateRows: analysis.duplicateRows,
      },
      ipAddress: getClientIp(req),
      supabase: req.supabase,
    });

    await evaluateBusinessAlertsPg(req.supabase, businessId, userId);

    res.json({
      confirmed: true,
      importId: rec.id,
      importedRows: importedCount,
      skippedRows: skippedCount,
      duplicateRows: analysis.duplicateRows,
      invalidRows: analysis.invalidRows,
    });
    return;
  }

  runTransaction(() => {
    if (rec!.target_entity === 'customers') {
      const insertStmt = db.prepare(
        `INSERT INTO customers
          (id, business_id, name, phone, phone_verified, sms_consent, sms_opted_out, email, address, region, notes, created_at, updated_at)
         VALUES (?, ?, ?, ?, 0, 0, 0, ?, ?, ?, ?, ?, ?)`
      );
      for (const row of analysis.cleanedValidRows) {
        insertStmt.run(
          generateId(),
          businessId,
          String(row.name),
          String(row.phone),
          String(row.email || ''),
          String(row.address || ''),
          String(row.region || ''),
          String(row.notes || ''),
          now,
          now
        );
        importedCount += 1;
      }
    } else if (rec!.target_entity === 'products') {
      const insertProd = db.prepare(
        `INSERT INTO products
          (id, business_id, name, sku, category, purchase_cost, selling_price, current_stock, min_stock_level, track_stock, unit, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
      );
      const insertMove = db.prepare(
        `INSERT INTO stock_movements
          (id, business_id, product_id, movement_type, quantity_delta, balance_after, reference_type, reference_id, reason, performed_by, created_at)
         VALUES (?, ?, ?, 'in', ?, ?, 'import', ?, ?, ?, ?)`
      );
      for (const row of analysis.cleanedValidRows) {
        const prodId = generateId();
        const stock = Number(row.currentStock ?? 0);
        const minStock = Number(row.minStockLevel ?? 5);
        insertProd.run(
          prodId,
          businessId,
          String(row.name),
          String(row.sku).toUpperCase(),
          String(row.category || options.defaultCategory || 'General'),
          row.purchaseCost !== null && row.purchaseCost !== undefined ? Number(row.purchaseCost) : null,
          Number(row.sellingPrice),
          stock,
          minStock,
          String(row.unit || 'pcs'),
          now,
          now
        );
        if (stock > 0) {
          insertMove.run(
            generateId(),
            businessId,
            prodId,
            stock,
            stock,
            rec!.id,
            `Imported from ${rec!.file_name}`,
            userId,
            now
          );
        }
        importedCount += 1;
      }
    } else if (rec!.target_entity === 'expenses') {
      const insertExp = db.prepare(
        `INSERT INTO expenses
          (id, business_id, category, amount, expense_date, payment_method, vendor, notes, recorded_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      const insertPay = db.prepare(
        `INSERT INTO payments
          (id, business_id, direction, expense_id, amount, payment_method, payment_date, reference_number, notes, recorded_by, created_at)
         VALUES (?, ?, 'outflow', ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const row of analysis.cleanedValidRows) {
        const expId = generateId();
        const cat = String(row.category);
        const amt = Number(row.amount);
        const dt = String(row.expenseDate);
        const method = String(row.paymentMethod || options.defaultPaymentMethod || 'Cash');
        insertExp.run(
          expId,
          businessId,
          cat,
          amt,
          dt,
          method,
          String(row.vendor || ''),
          String(row.notes || ''),
          userId,
          now
        );
        insertPay.run(
          generateId(),
          businessId,
          expId,
          amt,
          method,
          dt,
          `IMP-EXP`,
          String(row.notes || `Imported expense: ${cat}`),
          userId,
          now
        );
        importedCount += 1;
      }
    } else if (rec!.target_entity === 'sales') {
      const countRow = db
        .prepare('SELECT COUNT(*) AS cnt FROM sales WHERE business_id = ?')
        .get(businessId) as { cnt: number };
      let seq = countRow.cnt;

      for (const row of analysis.cleanedValidRows) {
        seq += 1;
        const saleId = generateId();
        const saleNumber = `SL-${String(seq).padStart(5, '0')}`;
        const qty = Number(row.quantity);
        const price = Number(row.unitPrice);
        const total = Number((qty * price).toFixed(2));
        const method = String(row.paymentMethod || options.defaultPaymentMethod || 'Cash');
        const saleDate = String(row.saleDate);

        let customerId: string | null = null;
        if (row.customerPhone) {
          const found = db
            .prepare('SELECT id FROM customers WHERE business_id = ? AND phone = ? LIMIT 1')
            .get(businessId, String(row.customerPhone)) as { id: string } | undefined;
          if (found) customerId = found.id;
        }

        db.prepare(
          `INSERT INTO sales
            (id, business_id, sale_number, customer_id, sale_date, subtotal, discount_amount, tax_amount, total_amount, amount_paid, payment_method, payment_status, status, notes, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, 'paid', 'completed', ?, ?, ?)`
        ).run(
          saleId,
          businessId,
          saleNumber,
          customerId,
          saleDate,
          total,
          total,
          total,
          method,
          String(row.notes || `Imported from ${rec!.file_name}`),
          userId,
          now
        );

        db.prepare(
          `INSERT INTO sale_items
            (id, business_id, sale_id, product_id, description, quantity, unit_price, unit_cost, discount_amount, line_total)
           VALUES (?, ?, ?, NULL, ?, ?, ?, NULL, 0, ?)`
        ).run(generateId(), businessId, saleId, String(row.description), qty, price, total);

        db.prepare(
          `INSERT INTO payments
            (id, business_id, direction, customer_id, sale_id, amount, payment_method, payment_date, reference_number, notes, recorded_by, created_at)
           VALUES (?, ?, 'inflow', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          generateId(),
          businessId,
          customerId,
          saleId,
          total,
          method,
          saleDate,
          saleNumber,
          `Imported sale ${saleNumber}`,
          userId,
          now
        );

        importedCount += 1;
      }
    }

    const skippedCount = analysis.totalRows - importedCount;
    db.prepare(
      `UPDATE data_imports
       SET status = 'confirmed', imported_rows = ?, skipped_rows = ?, duplicate_rows = ?, invalid_rows = ?, confirmed_at = ?
       WHERE id = ?`
    ).run(importedCount, skippedCount, analysis.duplicateRows, analysis.invalidRows, now, rec!.id);

    recordAuditLog({
      businessId,
      userId,
      action: 'import.confirmed',
      entityType: 'data_import',
      entityId: rec!.id,
      details: {
        fileName: rec!.file_name,
        targetEntity: rec!.target_entity,
        importedRows: importedCount,
        skippedRows: skippedCount,
        duplicateRows: analysis.duplicateRows,
      },
      ipAddress: getClientIp(req),
    });
  });

  evaluateBusinessAlerts(businessId, userId);

  res.json({
    confirmed: true,
    importId: rec.id,
    importedRows: importedCount,
    skippedRows: analysis.totalRows - importedCount,
    duplicateRows: analysis.duplicateRows,
    invalidRows: analysis.invalidRows,
  });
});

export default router;
