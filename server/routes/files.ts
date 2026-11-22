import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db.ts';
import { generateId } from '../security.ts';
import {
  getClientIp,
  recordAuditLog,
  requireAuth,
  requirePermission,
  type AuthedRequest,
} from '../middleware.ts';
import { createRateLimiter } from '../securityControls.ts';
import {
  deletePrivateObjectFromSupabase,
  downloadPrivateObjectFromSupabase,
  isSupabaseConfigured,
  loadProfileNameMap,
  uploadPrivateObjectToSupabase,
} from '../services/supabase.ts';

const router = Router();
router.use(requireAuth);

function getLocalPrivateStorageRoot(): string {
  const root = path.resolve(process.cwd(), process.env.FOLIO_PRIVATE_STORAGE || './data/private_uploads');
  fs.mkdirSync(root, { recursive: true });
  return root;
}

const MAX_FILE_BYTES = 5 * 1024 * 1024; // 5 MB strict limit

const ALLOWED_TYPES: Record<string, { extensions: string[]; checkMagic: (buf: Buffer) => boolean }> = {
  'application/pdf': {
    extensions: ['.pdf'],
    checkMagic: (b) => b.length >= 4 && b.subarray(0, 4).toString('ascii') === '%PDF',
  },
  'image/png': {
    extensions: ['.png'],
    checkMagic: (b) =>
      b.length >= 8 &&
      b[0] === 0x89 &&
      b[1] === 0x50 &&
      b[2] === 0x4e &&
      b[3] === 0x47,
  },
  'image/jpeg': {
    extensions: ['.jpg', '.jpeg'],
    checkMagic: (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  },
  'text/csv': {
    extensions: ['.csv'],
    checkMagic: (b) => {
      if (b.includes(0x00)) return false;
      const head = b.subarray(0, 512).toString('utf8').toLowerCase();
      if (head.includes('<script') || head.includes('<!doctype html') || head.includes('<html')) {
        return false;
      }
      return true;
    },
  },
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': {
    extensions: ['.xlsx'],
    checkMagic: (b) => b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04,
  },
};

const uploadLimiter = createRateLimiter({
  name: 'file_upload',
  maxRequests: 30,
  windowMs: 15 * 60 * 1000,
});

const uploadSchema = z.object({
  fileName: z.string().trim().min(1).max(200),
  mimeType: z.string().trim().min(3).max(120),
  contentBase64: z.string().min(4),
  entityType: z.enum(['general', 'expense', 'invoice', 'customer', 'import']).optional().default('general'),
  entityId: z.string().trim().max(120).optional().default(''),
});

router.get('/files', async (req: AuthedRequest, res) => {
  const { businessId, userId, fullName } = req.auth!;

  if (req.supabase) {
    const { data, error } = await req.supabase
      .from('uploaded_files')
      .select('id, original_name, mime_type, size_bytes, entity_type, entity_id, uploaded_by, created_at')
      .eq('business_id', businessId)
      .is('deleted_at', null)
      .order('created_at', { ascending: false })
      .limit(100);

    if (error) {
      res.status(500).json({ error: 'Unable to load private files.' });
      return;
    }

    const nameMap = await loadProfileNameMap(
      req.supabase,
      (data || []).map((r) => String(r.uploaded_by)),
      { userId, fullName }
    );

    const files = (data || []).map((f) => ({
      id: f.id,
      original_name: f.original_name,
      mime_type: f.mime_type,
      size_bytes: Number(f.size_bytes),
      entity_type: f.entity_type,
      entity_id: f.entity_id,
      created_at: f.created_at,
      uploaded_by_name: nameMap.get(String(f.uploaded_by)) || 'Team Member',
    }));

    res.json({ files });
    return;
  }

  const files = db
    .prepare(
      `SELECT f.id, f.original_name, f.mime_type, f.size_bytes, f.entity_type, f.entity_id, f.created_at,
              u.full_name AS uploaded_by_name
       FROM uploaded_files f
       LEFT JOIN users u ON u.id = f.uploaded_by
       WHERE f.business_id = ? AND f.deleted_at IS NULL
       ORDER BY f.created_at DESC LIMIT 100`
    )
    .all(businessId);
  res.json({ files });
});

router.post('/files/upload', uploadLimiter, requirePermission('manage_files'), async (req: AuthedRequest, res) => {
  const parsed = uploadSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid file upload request.' });
    return;
  }

  const { businessId, userId } = req.auth!;
  const d = parsed.data;
  const safeBaseName = path.basename(d.fileName).replace(/[^a-zA-Z0-9._\-\s]/g, '_');
  const ext = path.extname(safeBaseName).toLowerCase();

  const rule = ALLOWED_TYPES[d.mimeType];
  if (!rule || !rule.extensions.includes(ext)) {
    res.status(400).json({
      error: 'Unsupported or unsafe file type. Allowed formats: PDF, PNG, JPG, CSV, and XLSX.',
    });
    return;
  }

  let buffer: Buffer;
  try {
    buffer = Buffer.from(d.contentBase64, 'base64');
  } catch {
    res.status(400).json({ error: 'Invalid file encoding.' });
    return;
  }

  if (buffer.length === 0 || buffer.length > MAX_FILE_BYTES) {
    res.status(400).json({
      error: `File size must be between 1 byte and ${MAX_FILE_BYTES / (1024 * 1024)} MB.`,
    });
    return;
  }

  if (!rule.checkMagic(buffer)) {
    res.status(400).json({
      error: 'File content failed security signature validation and was rejected.',
    });
    return;
  }

  const fileId = generateId();
  const storedName = `${fileId}${ext}`;

  if (isSupabaseConfigured()) {
    try {
      await uploadPrivateObjectToSupabase({
        objectPath: `${businessId}/${storedName}`,
        buffer,
        contentType: d.mimeType,
      });
    } catch (err) {
      console.error('Supabase Storage upload error:', err);
      res.status(502).json({ error: 'Unable to upload file to Supabase private storage.' });
      return;
    }
  } else {
    const storageRoot = getLocalPrivateStorageRoot();
    const bizDir = path.resolve(storageRoot, businessId);
    if (!bizDir.startsWith(storageRoot + path.sep)) {
      res.status(400).json({ error: 'Invalid workspace directory.' });
      return;
    }
    fs.mkdirSync(bizDir, { recursive: true });
    const targetPath = path.resolve(bizDir, storedName);

    if (!targetPath.startsWith(bizDir + path.sep)) {
      res.status(400).json({ error: 'Invalid file path.' });
      return;
    }

    fs.writeFileSync(targetPath, buffer, { mode: 0o600 });
  }

  const sha256Hash = crypto.createHash('sha256').update(buffer).digest('hex');
  const now = new Date().toISOString();

  if (req.supabase) {
    const { error } = await req.supabase.from('uploaded_files').insert({
      id: fileId,
      business_id: businessId,
      uploaded_by: userId,
      original_name: safeBaseName,
      stored_name: storedName,
      mime_type: d.mimeType,
      size_bytes: buffer.length,
      sha256_hash: sha256Hash,
      entity_type: d.entityType,
      entity_id: d.entityId,
      created_at: now,
    });
    if (error) {
      await deletePrivateObjectFromSupabase(`${businessId}/${storedName}`).catch(() => undefined);
      res.status(500).json({ error: 'Unable to save file metadata.' });
      return;
    }

    recordAuditLog({
      businessId,
      userId,
      action: 'file.uploaded',
      entityType: 'uploaded_file',
      entityId: fileId,
      details: { fileName: safeBaseName, mimeType: d.mimeType, sizeBytes: buffer.length },
      ipAddress: getClientIp(req),
      supabase: req.supabase,
    });

    res.status(201).json({
      file: {
        id: fileId,
        original_name: safeBaseName,
        mime_type: d.mimeType,
        size_bytes: buffer.length,
        entity_type: d.entityType,
        entity_id: d.entityId,
        created_at: now,
      },
    });
    return;
  }

  db.prepare(
    `INSERT INTO uploaded_files
      (id, business_id, uploaded_by, original_name, stored_name, mime_type, size_bytes, sha256_hash, entity_type, entity_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    fileId,
    businessId,
    userId,
    safeBaseName,
    storedName,
    d.mimeType,
    buffer.length,
    sha256Hash,
    d.entityType,
    d.entityId,
    now
  );

  recordAuditLog({
    businessId,
    userId,
    action: 'file.uploaded',
    entityType: 'uploaded_file',
    entityId: fileId,
    details: { fileName: safeBaseName, mimeType: d.mimeType, sizeBytes: buffer.length },
    ipAddress: getClientIp(req),
  });

  res.status(201).json({
    file: {
      id: fileId,
      original_name: safeBaseName,
      mime_type: d.mimeType,
      size_bytes: buffer.length,
      entity_type: d.entityType,
      entity_id: d.entityId,
      created_at: now,
    },
  });
});

router.get('/files/:id/download', async (req: AuthedRequest, res) => {
  const { businessId, userId } = req.auth!;
  type DownloadFileRow = { id: string; original_name: string; stored_name: string; mime_type: string };
  let row: DownloadFileRow | null = null;

  if (req.supabase) {
    const { data } = await req.supabase
      .from('uploaded_files')
      .select('id, original_name, stored_name, mime_type')
      .eq('id', req.params.id)
      .eq('business_id', businessId)
      .is('deleted_at', null)
      .maybeSingle();
    row = (data as DownloadFileRow | null) || null;
  } else {
    row =
      (db
        .prepare(
          `SELECT id, original_name, stored_name, mime_type
           FROM uploaded_files
           WHERE id = ? AND business_id = ? AND deleted_at IS NULL`
        )
        .get(req.params.id, businessId) as unknown as DownloadFileRow | undefined) || null;
  }

  if (!row) {
    res.status(404).json({ error: 'File not found.' });
    return;
  }

  const safeDownloadName = row.original_name.replace(/[\r\n"]/g, '_');

  if (isSupabaseConfigured()) {
    const buf = await downloadPrivateObjectFromSupabase(`${businessId}/${row.stored_name}`);
    if (!buf) {
      res.status(404).json({ error: 'File payload is unavailable in Supabase storage.' });
      return;
    }
    recordAuditLog({
      businessId,
      userId,
      action: 'file.downloaded',
      entityType: 'uploaded_file',
      entityId: row.id,
      ipAddress: getClientIp(req),
      supabase: req.supabase,
    });
    res.setHeader('Content-Type', row.mime_type);
    res.setHeader('Content-Disposition', `attachment; filename="${safeDownloadName}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(buf);
    return;
  }

  const storageRoot = getLocalPrivateStorageRoot();
  const bizDir = path.resolve(storageRoot, businessId);
  const filePath = path.resolve(bizDir, row.stored_name);
  if (!filePath.startsWith(bizDir + path.sep) || !fs.existsSync(filePath)) {
    res.status(404).json({ error: 'File payload is unavailable.' });
    return;
  }

  recordAuditLog({
    businessId,
    userId,
    action: 'file.downloaded',
    entityType: 'uploaded_file',
    entityId: row.id,
    ipAddress: getClientIp(req),
  });

  res.setHeader('Content-Type', row.mime_type);
  res.setHeader('Content-Disposition', `attachment; filename="${safeDownloadName}"`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.sendFile(filePath);
});

router.delete('/files/:id', requirePermission('manage_files'), async (req: AuthedRequest, res) => {
  const { businessId, userId } = req.auth!;
  type DeleteFileRow = { id: string; stored_name: string };
  let row: DeleteFileRow | null = null;

  if (req.supabase) {
    const { data } = await req.supabase
      .from('uploaded_files')
      .select('id, stored_name')
      .eq('id', req.params.id)
      .eq('business_id', businessId)
      .is('deleted_at', null)
      .maybeSingle();
    row = (data as DeleteFileRow | null) || null;
  } else {
    row =
      (db
        .prepare('SELECT id, stored_name FROM uploaded_files WHERE id = ? AND business_id = ? AND deleted_at IS NULL')
        .get(req.params.id, businessId) as unknown as DeleteFileRow | undefined) || null;
  }

  if (!row) {
    res.status(404).json({ error: 'File not found.' });
    return;
  }

  const now = new Date().toISOString();
  if (req.supabase) {
    await req.supabase
      .from('uploaded_files')
      .update({ deleted_at: now })
      .eq('id', row.id)
      .eq('business_id', businessId);
  } else {
    db.prepare('UPDATE uploaded_files SET deleted_at = ? WHERE id = ? AND business_id = ?').run(
      now,
      row.id,
      businessId
    );
  }

  if (isSupabaseConfigured()) {
    try {
      await deletePrivateObjectFromSupabase(`${businessId}/${row.stored_name}`);
    } catch {
      // Soft-delete already recorded
    }
  } else {
    const storageRoot = getLocalPrivateStorageRoot();
    const bizDir = path.resolve(storageRoot, businessId);
    const filePath = path.resolve(bizDir, row.stored_name);
    if (filePath.startsWith(bizDir + path.sep) && fs.existsSync(filePath)) {
      try {
        fs.unlinkSync(filePath);
      } catch {
        // Soft-delete already recorded
      }
    }
  }

  recordAuditLog({
    businessId,
    userId,
    action: 'file.deleted',
    entityType: 'uploaded_file',
    entityId: row.id,
    ipAddress: getClientIp(req),
    supabase: req.supabase,
  });

  res.json({ success: true });
});

export default router;
