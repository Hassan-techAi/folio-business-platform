import { Router, type Response } from 'express';
import { z } from 'zod';
import { db, runTransaction } from '../db.ts';
import {
  buildOtpAuthUri,
  generateId,
  generateSecureToken,
  generateTotpSecret,
  generateVerificationCode,
  hashPassword,
  inferBusinessMode,
  resolveEffectivePermissions,
  sha256,
  verifyPassword,
  verifyTotpCode,
  type UserRole,
} from '../security.ts';
import {
  getClientIp,
  recordAuditLog,
  requireAuth,
  type AuthedRequest,
} from '../middleware.ts';
import { createRateLimiter } from '../securityControls.ts';
import {
  createAnonSupabaseClient,
  createUserSupabaseClient,
  encodeSupabaseSessionToken,
  getSupabaseAdminClient,
  getSupabaseSessionMeta,
  isSupabasePrimaryActive,
  listUserSupabaseSessions,
  registerSupabaseSession,
  revokeAllUserSupabaseSessions,
  revokeSupabaseSession,
  toFlag,
  toNum,
  updateSupabaseSessionBusiness,
} from '../services/supabase.ts';

const router = Router();

const authSensitiveLimiter = createRateLimiter({
  name: 'auth_sensitive',
  maxRequests: Number(process.env.AUTH_RATE_LIMIT_MAX || 12),
  windowMs: 15 * 60 * 1000,
});

const loginLimiter = createRateLimiter({
  name: 'auth_login',
  maxRequests: Number(process.env.LOGIN_RATE_LIMIT_MAX || 10),
  windowMs: 15 * 60 * 1000,
  keyFn: (req) => `${getClientIp(req)}:${String(req.body?.email || '').toLowerCase()}`,
});

const isSmtpConfigured = Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);

export function setSessionCookie(res: Response, token: string, rememberMe: boolean): void {
  const maxAgeSec = rememberMe ? 30 * 24 * 60 * 60 : 12 * 60 * 60;
  res.append(
    'Set-Cookie',
    `folio_session=${encodeURIComponent(token)}; Path=/; Max-Age=${maxAgeSec}; HttpOnly; Secure; SameSite=None; Partitioned`
  );
}

function clearSessionCookie(res: Response): void {
  res.append(
    'Set-Cookie',
    'folio_session=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=None; Partitioned'
  );
}

async function findSupabaseAuthUserByEmail(normalizedEmail: string) {
  const admin = getSupabaseAdminClient();
  if (!admin) return null;
  let page = 1;
  while (page <= 20) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 200 });
    if (error || !data?.users?.length) return null;
    const match = data.users.find((u) => (u.email || '').toLowerCase() === normalizedEmail);
    if (match) return match;
    if (data.users.length < 200) return null;
    page += 1;
  }
  return null;
}

async function findSupabaseAuthUserByResetTokenHash(tokenHash: string) {
  const admin = getSupabaseAdminClient();
  if (!admin) return null;
  let page = 1;
  while (page <= 20) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 200 });
    if (error || !data?.users?.length) return null;
    const match = data.users.find((u) => {
      const meta = (u.user_metadata || {}) as Record<string, unknown>;
      return meta.password_reset_token_hash === tokenHash;
    });
    if (match) return match;
    if (data.users.length < 200) return null;
    page += 1;
  }
  return null;
}

const registerSchema = z
  .object({
    fullName: z.string().trim().min(2, 'Full name must be at least 2 characters.').max(120),
    email: z.string().trim().email('Enter a valid email address.').max(200),
    password: z
      .string()
      .min(8, 'Password must be at least 8 characters.')
      .max(128)
      .regex(/[A-Z]/, 'Password must include at least one uppercase letter.')
      .regex(/[a-z]/, 'Password must include at least one lowercase letter.')
      .regex(/[0-9]/, 'Password must include at least one number.'),
    confirmPassword: z.string(),
    businessName: z.string().trim().min(2, 'Business name is required.').max(160),
    businessType: z.string().trim().min(2, 'Select a business type.').max(80),
    businessMode: z.enum(['mobile_shop', 'retail', 'wholesale', 'service', 'general']).optional(),
    country: z.string().trim().min(2, 'Select a country.').max(80),
    currency: z.string().trim().min(3).max(8),
    gstin: z.string().trim().max(32).optional().default(''),
    termsAccepted: z.literal(true, {
      error: 'You must accept the Terms of Service and Privacy Policy.',
    }),
  })
  .refine((data) => data.password === data.confirmPassword, {
    message: 'Passwords do not match.',
    path: ['confirmPassword'],
  });

router.post('/register', authSensitiveLimiter, async (req, res) => {
  const parsed = registerSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: parsed.error.issues[0]?.message || 'Invalid registration details.',
      issues: parsed.error.issues,
    });
    return;
  }

  const data = parsed.data;
  const normalizedEmail = data.email.toLowerCase();
  const verificationCode = generateVerificationCode();
  const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
  const now = new Date().toISOString();

  if (isSupabasePrimaryActive()) {
    const admin = getSupabaseAdminClient();
    if (!admin) {
      res.status(500).json({ error: 'Supabase Auth is unavailable.' });
      return;
    }

    try {
      const { data: created, error: createErr } = await admin.auth.admin.createUser({
        email: normalizedEmail,
        password: data.password,
        email_confirm: false,
        user_metadata: {
          full_name: data.fullName,
          terms_accepted_at: now,
          folio_email_verified: false,
          email_verification_code_hash: sha256(verificationCode),
          email_verification_expires_at: expiresAt,
          mfa_enabled: false,
          mfa_secret: null,
        },
      });

      if (createErr || !created?.user) {
        if (createErr && /already been registered|already exists|duplicate/i.test(createErr.message)) {
          res.status(409).json({
            error:
              'An account with this email address already exists. Please sign in or use password recovery.',
            code: 'EMAIL_EXISTS',
          });
          return;
        }
        console.error('Supabase registration error:', createErr?.message);
        res.status(500).json({ error: 'Unable to complete registration right now. Please try again.' });
        return;
      }

      const userId = created.user.id;
      const businessId = generateId();
      const memberId = generateId();

      // Bootstrap tenant workspace rows cleanly before user has a session
      const resolvedMode = inferBusinessMode(data.businessType, data.businessMode);
      const { error: bizErr } = await admin.from('businesses').insert({
        id: businessId,
        name: data.businessName,
        business_type: data.businessType,
        business_mode: resolvedMode,
        gstin: (data.gstin || '').toUpperCase(),
        country: data.country,
        currency: data.currency.toUpperCase(),
        timezone: 'UTC',
        date_format: 'YYYY-MM-DD',
        tax_label: data.country === 'India' ? 'GST' : 'Tax',
        tax_rate_percent: data.country === 'India' && resolvedMode === 'mobile_shop' ? 18 : 0,
        is_demo: false,
        created_at: now,
        updated_at: now,
      });

      if (bizErr) {
        await admin.auth.admin.deleteUser(userId);
        console.error('Supabase business bootstrap error:', bizErr.code, bizErr.message);
        if (bizErr.code === 'PGRST205' || bizErr.code === '42P01') {
          res.status(503).json({
            error:
              'Supabase PostgreSQL tables are not initialized yet. Apply supabase/migrations/001 through 005 in your Supabase SQL Editor, then try again.',
          });
          return;
        }
        res.status(500).json({ error: 'Unable to provision business workspace. Please try again.' });
        return;
      }

      const [profRes, memRes, prefRes] = await Promise.all([
        admin.from('profiles').insert({
          user_id: userId,
          full_name: data.fullName,
          created_at: now,
          updated_at: now,
        }),
        admin.from('business_members').insert({
          id: memberId,
          business_id: businessId,
          user_id: userId,
          role: 'owner',
          status: 'active',
          created_at: now,
        }),
        admin.from('notification_preferences').insert({
          business_id: businessId,
          user_id: userId,
          overdue_alerts: true,
          low_stock_alerts: true,
          sales_alerts: true,
          unusual_expense_alerts: true,
          payment_reminders: true,
          sms_enabled: false,
        }),
      ]);

      if (profRes.error || memRes.error) {
        await admin.from('businesses').delete().eq('id', businessId);
        await admin.auth.admin.deleteUser(userId);
        console.error('Supabase member bootstrap error:', profRes.error?.message || memRes.error?.message);
        res.status(500).json({ error: 'Unable to finalize workspace membership. Please try again.' });
        return;
      }

      if (prefRes.error) {
        console.error('Notification preferences bootstrap warning:', prefRes.error.message);
      }

      recordAuditLog({
        businessId,
        userId,
        action: 'account.registered',
        entityType: 'user',
        entityId: userId,
        details: { businessName: data.businessName, businessType: data.businessType },
        ipAddress: getClientIp(req),
        supabase: admin,
      });

      res.status(201).json({
        requiresVerification: true,
        email: normalizedEmail,
        message: isSmtpConfigured
          ? 'Account created. Please enter the 6-digit verification code sent to your email.'
          : 'Account created. Email verification is required before signing in.',
        smtpConfigured: isSmtpConfigured,
        localVerificationPreview: isSmtpConfigured
          ? undefined
          : {
              code: verificationCode,
              expiresAt,
              notice:
                'SMTP delivery is not configured in this environment. Use this verification code to complete email verification.',
            },
      });
      return;
    } catch (err) {
      console.error('Supabase register exception:', err);
      res.status(500).json({ error: 'Unable to complete registration right now. Please try again.' });
      return;
    }
  }

  // Offline SQLite fallback (unit tests)
  const existing = db.prepare('SELECT id FROM users WHERE LOWER(email) = ?').get(normalizedEmail);
  if (existing) {
    res.status(409).json({
      error:
        'An account with this email address already exists. Please sign in or use password recovery.',
      code: 'EMAIL_EXISTS',
    });
    return;
  }

  const { hash, salt } = hashPassword(data.password);
  const userId = generateId();
  const businessId = generateId();
  const memberId = generateId();
  const verificationId = generateId();

  const resolvedMode = inferBusinessMode(data.businessType, data.businessMode);
  const defaultTaxLabel = data.country === 'India' ? 'GST' : 'Tax';
  const defaultTaxRate = data.country === 'India' && resolvedMode === 'mobile_shop' ? 18 : 0;

  try {
    runTransaction(() => {
      db.prepare(
        `INSERT INTO businesses
          (id, name, business_type, business_mode, gstin, country, currency, timezone, date_format, tax_label, tax_rate_percent, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'UTC', 'YYYY-MM-DD', ?, ?, ?, ?)`
      ).run(
        businessId,
        data.businessName,
        data.businessType,
        resolvedMode,
        (data.gstin || '').toUpperCase(),
        data.country,
        data.currency.toUpperCase(),
        defaultTaxLabel,
        defaultTaxRate,
        now,
        now
      );

      db.prepare(
        `INSERT INTO users
          (id, email, password_hash, password_salt, full_name, email_verified, mfa_enabled, terms_accepted_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?, ?)`
      ).run(userId, normalizedEmail, hash, salt, data.fullName, now, now, now);

      db.prepare(
        `INSERT INTO profiles (user_id, full_name, created_at, updated_at)
         VALUES (?, ?, ?, ?)`
      ).run(userId, data.fullName, now, now);

      db.prepare(
        `INSERT INTO business_members (id, business_id, user_id, role, status, created_at)
         VALUES (?, ?, ?, 'owner', 'active', ?)`
      ).run(memberId, businessId, userId, now);

      db.prepare(
        `INSERT INTO notification_preferences
          (business_id, user_id, overdue_alerts, low_stock_alerts, sales_alerts, unusual_expense_alerts, payment_reminders, sms_enabled)
         VALUES (?, ?, 1, 1, 1, 1, 1, 0)`
      ).run(businessId, userId);

      db.prepare(
        `INSERT INTO email_verifications (id, user_id, code_hash, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?)`
      ).run(verificationId, userId, sha256(verificationCode), expiresAt, now);

      recordAuditLog({
        businessId,
        userId,
        action: 'account.registered',
        entityType: 'user',
        entityId: userId,
        details: { businessName: data.businessName, businessType: data.businessType },
        ipAddress: getClientIp(req),
      });
    });

    res.status(201).json({
      requiresVerification: true,
      email: normalizedEmail,
      message: isSmtpConfigured
        ? 'Account created. Please enter the 6-digit verification code sent to your email.'
        : 'Account created. Email verification is required before signing in.',
      smtpConfigured: isSmtpConfigured,
      localVerificationPreview: isSmtpConfigured
        ? undefined
        : {
            code: verificationCode,
            expiresAt,
            notice:
              'SMTP delivery is not configured in this environment. Use this verification code to complete email verification.',
          },
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : '';
    if (message.includes('UNIQUE')) {
      res.status(409).json({
        error:
          'An account with this email address already exists. Please sign in or use password recovery.',
        code: 'EMAIL_EXISTS',
      });
      return;
    }
    console.error('Registration error:', err);
    res.status(500).json({ error: 'Unable to complete registration right now. Please try again.' });
  }
});

const verifyEmailSchema = z.object({
  email: z.string().trim().email(),
  code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit verification code.'),
});

router.post('/verify-email', authSensitiveLimiter, async (req, res) => {
  const parsed = verifyEmailSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid verification input.' });
    return;
  }

  const normalizedEmail = parsed.data.email.toLowerCase();
  const nowIso = new Date().toISOString();
  const codeHash = sha256(parsed.data.code);

  if (isSupabasePrimaryActive()) {
    const admin = getSupabaseAdminClient();
    if (!admin) {
      res.status(500).json({ error: 'Supabase Auth is unavailable.' });
      return;
    }

    const user = await findSupabaseAuthUserByEmail(normalizedEmail);
    if (!user) {
      res.status(400).json({ error: 'Invalid or expired verification code.' });
      return;
    }

    const meta = (user.user_metadata || {}) as Record<string, unknown>;
    if (user.email_confirmed_at && meta.folio_email_verified !== false) {
      res.json({ verified: true, message: 'Email address is already verified. You can sign in now.' });
      return;
    }

    if (
      meta.email_verification_code_hash !== codeHash ||
      typeof meta.email_verification_expires_at !== 'string' ||
      meta.email_verification_expires_at <= nowIso
    ) {
      res.status(400).json({ error: 'Invalid or expired verification code.' });
      return;
    }

    const { error: updErr } = await admin.auth.admin.updateUserById(user.id, {
      email_confirm: true,
      user_metadata: {
        ...meta,
        folio_email_verified: true,
        email_verification_code_hash: null,
        email_verification_expires_at: null,
      },
    });
    if (updErr) {
      res.status(500).json({ error: 'Unable to verify email right now. Please try again.' });
      return;
    }

    const { data: member } = await admin
      .from('business_members')
      .select('business_id')
      .eq('user_id', user.id)
      .limit(1)
      .maybeSingle();

    if (member?.business_id) {
      recordAuditLog({
        businessId: String(member.business_id),
        userId: user.id,
        action: 'account.email_verified',
        entityType: 'user',
        entityId: user.id,
        ipAddress: getClientIp(req),
        supabase: admin,
      });
    }

    res.json({
      verified: true,
      message: 'Email verified successfully. You may now sign in to your Folio workspace.',
    });
    return;
  }

  const user = db
    .prepare('SELECT id, email_verified FROM users WHERE LOWER(email) = ?')
    .get(normalizedEmail) as { id: string; email_verified: number } | undefined;

  if (!user) {
    res.status(400).json({ error: 'Invalid or expired verification code.' });
    return;
  }

  if (user.email_verified === 1) {
    res.json({ verified: true, message: 'Email address is already verified. You can sign in now.' });
    return;
  }

  const record = db
    .prepare(
      `SELECT id FROM email_verifications
       WHERE user_id = ? AND code_hash = ? AND used_at IS NULL AND expires_at > ?
       ORDER BY created_at DESC LIMIT 1`
    )
    .get(user.id, codeHash, nowIso) as { id: string } | undefined;

  if (!record) {
    res.status(400).json({ error: 'Invalid or expired verification code.' });
    return;
  }

  const member = db
    .prepare('SELECT business_id FROM business_members WHERE user_id = ? LIMIT 1')
    .get(user.id) as { business_id: string } | undefined;

  runTransaction(() => {
    db.prepare('UPDATE users SET email_verified = 1, updated_at = ? WHERE id = ?').run(nowIso, user.id);
    db.prepare('UPDATE email_verifications SET used_at = ? WHERE id = ?').run(nowIso, record.id);
    if (member) {
      recordAuditLog({
        businessId: member.business_id,
        userId: user.id,
        action: 'account.email_verified',
        entityType: 'user',
        entityId: user.id,
        ipAddress: getClientIp(req),
      });
    }
  });

  res.json({
    verified: true,
    message: 'Email verified successfully. You may now sign in to your Folio workspace.',
  });
});

router.post('/resend-verification', async (req, res) => {
  const emailSchema = z.object({ email: z.string().trim().email() });
  const parsed = emailSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Enter a valid email address.' });
    return;
  }

  const normalizedEmail = parsed.data.email.toLowerCase();
  const code = generateVerificationCode();
  const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();

  if (isSupabasePrimaryActive()) {
    const admin = getSupabaseAdminClient();
    const user = await findSupabaseAuthUserByEmail(normalizedEmail);
    const meta = (user?.user_metadata || {}) as Record<string, unknown>;
    if (!admin || !user || (user.email_confirmed_at && meta.folio_email_verified !== false)) {
      res.json({
        message: 'If an unverified account exists for that email, a new verification code has been issued.',
        smtpConfigured: isSmtpConfigured,
      });
      return;
    }

    await admin.auth.admin.updateUserById(user.id, {
      user_metadata: {
        ...meta,
        email_verification_code_hash: sha256(code),
        email_verification_expires_at: expiresAt,
      },
    });

    res.json({
      message: 'A new verification code has been issued.',
      smtpConfigured: isSmtpConfigured,
      localVerificationPreview: isSmtpConfigured
        ? undefined
        : {
            code,
            expiresAt,
            notice:
              'SMTP delivery is not configured in this environment. Use this verification code to verify your email.',
          },
    });
    return;
  }

  const user = db
    .prepare('SELECT id, email_verified FROM users WHERE LOWER(email) = ?')
    .get(normalizedEmail) as { id: string; email_verified: number } | undefined;

  if (!user || user.email_verified === 1) {
    res.json({
      message: 'If an unverified account exists for that email, a new verification code has been issued.',
      smtpConfigured: isSmtpConfigured,
    });
    return;
  }

  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO email_verifications (id, user_id, code_hash, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?)`
  ).run(generateId(), user.id, sha256(code), expiresAt, now);

  res.json({
    message: 'A new verification code has been issued.',
    smtpConfigured: isSmtpConfigured,
    localVerificationPreview: isSmtpConfigured
      ? undefined
      : {
          code,
          expiresAt,
          notice:
            'SMTP delivery is not configured in this environment. Use this verification code to verify your email.',
        },
  });
});

const loginSchema = z.object({
  email: z.string().trim().email('Enter a valid email address.'),
  password: z.string().min(1, 'Enter your password.'),
  rememberMe: z.boolean().optional().default(false),
  mfaCode: z.string().trim().optional(),
});

router.post('/login', loginLimiter, async (req, res) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid credentials.' });
    return;
  }

  const normalizedEmail = parsed.data.email.toLowerCase();

  if (isSupabasePrimaryActive()) {
    try {
      const anon = createAnonSupabaseClient();
      const { data: signInData, error: signInErr } = await anon.auth.signInWithPassword({
        email: normalizedEmail,
        password: parsed.data.password,
      });

      if (signInErr) {
        if (/email not confirmed/i.test(signInErr.message)) {
          res.status(403).json({
            error: 'Please verify your email address before signing in.',
            code: 'EMAIL_NOT_VERIFIED',
            email: normalizedEmail,
          });
          return;
        }
        res.status(401).json({ error: 'Invalid email address or password.' });
        return;
      }

      if (!signInData?.session?.access_token || !signInData.user) {
        res.status(401).json({ error: 'Invalid email address or password.' });
        return;
      }

      const supaUser = signInData.user;
      const meta = (supaUser.user_metadata || {}) as Record<string, unknown>;

      if (!supaUser.email_confirmed_at || meta.folio_email_verified === false) {
        res.status(403).json({
          error: 'Please verify your email address before signing in.',
          code: 'EMAIL_NOT_VERIFIED',
          email: supaUser.email || normalizedEmail,
        });
        return;
      }

      if (meta.mfa_enabled === true && typeof meta.mfa_secret === 'string' && meta.mfa_secret) {
        if (!parsed.data.mfaCode) {
          res.status(200).json({
            requiresMfa: true,
            message: 'Enter the 6-digit code from your authenticator app.',
          });
          return;
        }
        if (!verifyTotpCode(meta.mfa_secret, parsed.data.mfaCode)) {
          res.status(401).json({ error: 'Invalid authentication code. Please try again.' });
          return;
        }
      }

      // Query user's own workspace strictly through user-scoped RLS client
      const userClient = createUserSupabaseClient(signInData.session.access_token);
      const { data: memberships, error: memErr } = await userClient
        .from('business_members')
        .select('business_id, role, custom_permissions, status, created_at')
        .eq('user_id', supaUser.id)
        .eq('status', 'active')
        .order('created_at', { ascending: true });

      if (memErr || !memberships || memberships.length === 0) {
        res.status(403).json({ error: 'No active business workspace is associated with this account.' });
        return;
      }

      const bizIds = memberships.map((m) => String(m.business_id));
      const { data: bizRows, error: bizErr } = await userClient
        .from('businesses')
        .select('id, name, currency, business_type, business_mode, gstin, country, is_demo')
        .in('id', bizIds);

      if (bizErr || !bizRows || bizRows.length === 0) {
        res.status(403).json({ error: 'No accessible business workspace found under access policy.' });
        return;
      }

      const bizMap = new Map(bizRows.map((b) => [String(b.id), b]));
      const combined = memberships
        .map((m) => ({ member: m, biz: bizMap.get(String(m.business_id)) }))
        .filter((x): x is { member: (typeof memberships)[number]; biz: (typeof bizRows)[number] } => Boolean(x.biz))
        .sort((a, b) => toFlag(a.biz.is_demo) - toFlag(b.biz.is_demo));

      const chosen = combined[0];
      if (!chosen) {
        res.status(403).json({ error: 'No active business workspace is associated with this account.' });
        return;
      }

      const { data: profileRow } = await userClient
        .from('profiles')
        .select('full_name')
        .eq('user_id', supaUser.id)
        .maybeSingle();

      const fullName =
        (profileRow?.full_name as string | undefined) ||
        (typeof meta.full_name === 'string' ? meta.full_name : supaUser.email || 'User');

      const sessionId = generateId();
      const now = new Date().toISOString();
      const ttlMs = parsed.data.rememberMe ? 30 * 24 * 60 * 60 * 1000 : 12 * 60 * 60 * 1000;
      const expMs = Date.now() + ttlMs;
      const expiresAt = new Date(expMs).toISOString();
      const userAgent = String(req.headers['user-agent'] || 'Unknown browser').slice(0, 240);
      const ipAddress = getClientIp(req);

      const sessionToken = encodeSupabaseSessionToken({
        sid: sessionId,
        at: signInData.session.access_token,
        rt: signInData.session.refresh_token,
        bid: String(chosen.biz.id),
        exp: expMs,
        rm: parsed.data.rememberMe,
      });

      registerSupabaseSession({
        id: sessionId,
        userId: supaUser.id,
        businessId: String(chosen.biz.id),
        userAgent,
        ipAddress,
        rememberMe: parsed.data.rememberMe,
        createdAt: now,
        lastActiveAt: now,
        expiresAt,
        revokedAt: null,
      });

      recordAuditLog({
        businessId: String(chosen.biz.id),
        userId: supaUser.id,
        action: 'auth.login',
        entityType: 'session',
        entityId: sessionId,
        details: { rememberMe: parsed.data.rememberMe },
        ipAddress,
        supabase: userClient,
      });

      setSessionCookie(res, sessionToken, parsed.data.rememberMe);

      const role = chosen.member.role as UserRole;
      res.json({
        token: sessionToken,
        rememberMe: parsed.data.rememberMe,
        expiresAt,
        user: {
          id: supaUser.id,
          email: supaUser.email || normalizedEmail,
          fullName,
          role,
          mfaEnabled: Boolean(meta.mfa_enabled),
          permissions: resolveEffectivePermissions(
            role,
            chosen.member.custom_permissions as string | string[] | null
          ),
        },
        business: {
          id: String(chosen.biz.id),
          name: String(chosen.biz.name),
          currency: String(chosen.biz.currency),
          businessType: String(chosen.biz.business_type),
          businessMode: inferBusinessMode(
            String(chosen.biz.business_type),
            chosen.biz.business_mode as string | undefined
          ),
          gstin: String(chosen.biz.gstin || ''),
          country: String(chosen.biz.country),
          isDemo: toFlag(chosen.biz.is_demo) === 1,
        },
      });
      return;
    } catch (err) {
      console.error('Supabase login error:', err);
      res.status(500).json({ error: 'Unable to sign in right now. Please try again.' });
      return;
    }
  }

  // Offline SQLite fallback
  const user = db
    .prepare(
      `SELECT id, email, password_hash, password_salt, full_name, email_verified, mfa_enabled, mfa_secret
       FROM users WHERE LOWER(email) = ?`
    )
    .get(normalizedEmail) as
    | {
        id: string;
        email: string;
        password_hash: string;
        password_salt: string;
        full_name: string;
        email_verified: number;
        mfa_enabled: number;
        mfa_secret: string | null;
      }
    | undefined;

  if (!user || !verifyPassword(parsed.data.password, user.password_hash, user.password_salt)) {
    res.status(401).json({ error: 'Invalid email address or password.' });
    return;
  }

  if (user.email_verified !== 1) {
    res.status(403).json({
      error: 'Please verify your email address before signing in.',
      code: 'EMAIL_NOT_VERIFIED',
      email: user.email,
    });
    return;
  }

  if (user.mfa_enabled === 1 && user.mfa_secret) {
    if (!parsed.data.mfaCode) {
      res.status(200).json({
        requiresMfa: true,
        message: 'Enter the 6-digit code from your authenticator app.',
      });
      return;
    }
    if (!verifyTotpCode(user.mfa_secret, parsed.data.mfaCode)) {
      res.status(401).json({ error: 'Invalid authentication code. Please try again.' });
      return;
    }
  }

  const membership = db
    .prepare(
      `SELECT bm.business_id, bm.role, bm.custom_permissions, bm.status, b.name AS business_name, b.currency, b.business_type, b.business_mode, b.gstin, b.country, b.is_demo
       FROM business_members bm
       INNER JOIN businesses b ON b.id = bm.business_id
       WHERE bm.user_id = ? AND bm.status = 'active'
       ORDER BY b.is_demo ASC, bm.created_at ASC LIMIT 1`
    )
    .get(user.id) as
    | {
        business_id: string;
        role: UserRole;
        custom_permissions: string | null;
        status: string;
        business_name: string;
        currency: string;
        business_type: string;
        business_mode: string;
        gstin: string;
        country: string;
        is_demo: number;
      }
    | undefined;

  if (!membership) {
    res.status(403).json({ error: 'No active business workspace is associated with this account.' });
    return;
  }

  const rawToken = generateSecureToken(32);
  const tokenHash = sha256(rawToken);
  const sessionId = generateId();
  const now = new Date().toISOString();
  const ttlMs = parsed.data.rememberMe ? 30 * 24 * 60 * 60 * 1000 : 12 * 60 * 60 * 1000;
  const expiresAt = new Date(Date.now() + ttlMs).toISOString();
  const userAgent = String(req.headers['user-agent'] || 'Unknown browser').slice(0, 240);
  const ipAddress = getClientIp(req);

  db.prepare(
    `INSERT INTO sessions
      (id, user_id, business_id, token_hash, user_agent, ip_address, remember_me, expires_at, created_at, last_active_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    sessionId,
    user.id,
    membership.business_id,
    tokenHash,
    userAgent,
    ipAddress,
    parsed.data.rememberMe ? 1 : 0,
    expiresAt,
    now,
    now
  );

  recordAuditLog({
    businessId: membership.business_id,
    userId: user.id,
    action: 'auth.login',
    entityType: 'session',
    entityId: sessionId,
    details: { rememberMe: parsed.data.rememberMe },
    ipAddress,
  });

  setSessionCookie(res, rawToken, parsed.data.rememberMe);

  res.json({
    token: rawToken,
    rememberMe: parsed.data.rememberMe,
    expiresAt,
    user: {
      id: user.id,
      email: user.email,
      fullName: user.full_name,
      role: membership.role,
      mfaEnabled: user.mfa_enabled === 1,
      permissions: resolveEffectivePermissions(membership.role, membership.custom_permissions),
    },
    business: {
      id: membership.business_id,
      name: membership.business_name,
      currency: membership.currency,
      businessType: membership.business_type,
      businessMode: inferBusinessMode(membership.business_type, membership.business_mode),
      gstin: membership.gstin || '',
      country: membership.country,
      isDemo: membership.is_demo === 1,
    },
  });
});

function resolveSafeAppOrigin(req: { headers: Record<string, string | string[] | undefined>; protocol?: string }): string {
  const configured = (process.env.APP_URL || process.env.RENDER_EXTERNAL_URL || '').trim().replace(/\/$/, '');
  if (configured && configured !== 'MY_APP_URL' && /^https?:\/\//i.test(configured)) {
    return configured;
  }
  const forwardedProto =
    typeof req.headers['x-forwarded-proto'] === 'string'
      ? req.headers['x-forwarded-proto'].split(',')[0].trim()
      : req.protocol || 'http';
  const proto = forwardedProto === 'https' ? 'https' : 'http';
  const host =
    (typeof req.headers['x-forwarded-host'] === 'string'
      ? req.headers['x-forwarded-host'].split(',')[0].trim()
      : typeof req.headers.host === 'string'
        ? req.headers.host
        : 'localhost:3000');
  return `${proto}://${host}`;
}

router.post('/forgot-password', authSensitiveLimiter, async (req, res) => {
  const parsed = z.object({ email: z.string().trim().email('Enter a valid email address.') }).safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Enter a valid email address.' });
    return;
  }

  const normalizedEmail = parsed.data.email.toLowerCase();
  const appOrigin = resolveSafeAppOrigin(req);
  const redirectTo = `${appOrigin}/reset-password`;

  // Supabase Auth: dispatch real recovery email link via Supabase Auth email provider
  if (isSupabasePrimaryActive()) {
    try {
      const anon = createAnonSupabaseClient();
      const { error } = await anon.auth.resetPasswordForEmail(normalizedEmail, {
        redirectTo,
      });

      if (error) {
        const lower = error.message.toLowerCase();
        if (lower.includes('rate limit') || lower.includes('too many')) {
          res.status(429).json({
            error: 'Too many password reset requests were sent recently. Please wait a few minutes before trying again.',
            emailDelivered: false,
          });
          return;
        }
        console.error('Supabase password reset dispatch error:', error.message);
        res.status(503).json({
          error:
            'The email delivery provider could not send the password reset email right now. Verify your Supabase Auth email/SMTP settings and try again.',
          emailDelivered: false,
        });
        return;
      }

      res.json({
        emailDelivered: true,
        provider: 'supabase_auth',
        smtpConfigured: true,
        message:
          'If an account matches that email address, a secure password reset link has been sent. Please check your inbox and spam folder.',
      });
      return;
    } catch (err) {
      console.error('Supabase forgot-password exception:', err);
      res.status(503).json({
        error: 'Unable to reach the email delivery service right now. Please try again shortly.',
        emailDelivered: false,
      });
      return;
    }
  }

  // Local SQLite runtime (used in offline/test mode when Supabase is unconfigured)
  let localRecoveryPreview:
    | { token: string; resetPath: string; expiresAt: string; notice: string }
    | undefined;

  const user = db.prepare('SELECT id FROM users WHERE LOWER(email) = ?').get(normalizedEmail) as
    | { id: string }
    | undefined;

  if (user) {
    const rawToken = generateSecureToken(24);
    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();

    db.prepare(
      `INSERT INTO password_resets (id, user_id, token_hash, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?)`
    ).run(generateId(), user.id, sha256(rawToken), expiresAt, now);

    if (!isSmtpConfigured) {
      localRecoveryPreview = {
        token: rawToken,
        resetPath: `/reset-password?token=${encodeURIComponent(rawToken)}`,
        expiresAt,
        notice:
          'No email delivery provider is configured in this local environment, so no email was sent.',
      };
    }
  }

  res.json({
    emailDelivered: false,
    provider: isSmtpConfigured ? 'smtp' : 'unconfigured',
    smtpConfigured: isSmtpConfigured,
    message: isSmtpConfigured
      ? 'If an account matches that email address, a password reset link has been sent.'
      : 'Email delivery is not configured in this local environment, so no password reset email was sent.',
    localRecoveryPreview,
  });
});

// Automatic background validation for clicked password recovery links (never asks user to enter a token)
router.post('/recovery/validate', authSensitiveLimiter, async (req, res) => {
  const schema = z.object({
    accessToken: z.string().trim().min(10).optional(),
    tokenHash: z.string().trim().min(10).optional(),
    token: z.string().trim().min(10).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success || (!parsed.data.accessToken && !parsed.data.tokenHash && !parsed.data.token)) {
    res.status(400).json({
      valid: false,
      expired: true,
      error: 'This password reset link is incomplete or invalid. Please request a new reset link.',
    });
    return;
  }

  if (isSupabasePrimaryActive()) {
    try {
      if (parsed.data.accessToken) {
        const userClient = createUserSupabaseClient(parsed.data.accessToken);
        const { data, error } = await userClient.auth.getUser(parsed.data.accessToken);
        if (error || !data?.user) {
          res.status(400).json({
            valid: false,
            expired: true,
            error: 'This password reset link has expired or has already been used. Please request a new link.',
          });
          return;
        }
        res.json({
          valid: true,
          email: data.user.email || '',
          mode: 'supabase_session',
        });
        return;
      }

      if (parsed.data.tokenHash) {
        const anon = createAnonSupabaseClient();
        const { data, error } = await anon.auth.verifyOtp({
          token_hash: parsed.data.tokenHash,
          type: 'recovery',
        });
        if (error || !data?.session?.access_token || !data?.user) {
          res.status(400).json({
            valid: false,
            expired: true,
            error: 'This password reset link has expired or has already been used. Please request a new link.',
          });
          return;
        }
        res.json({
          valid: true,
          email: data.user.email || '',
          mode: 'supabase_session',
          accessToken: data.session.access_token,
        });
        return;
      }

      // Legacy fallback check
      if (parsed.data.token) {
        const nowIso = new Date().toISOString();
        const user = await findSupabaseAuthUserByResetTokenHash(sha256(parsed.data.token));
        const meta = (user?.user_metadata || {}) as Record<string, unknown>;
        if (!user || typeof meta.password_reset_expires_at !== 'string' || meta.password_reset_expires_at <= nowIso) {
          res.status(400).json({
            valid: false,
            expired: true,
            error: 'This password reset link has expired or has already been used. Please request a new link.',
          });
          return;
        }
        res.json({
          valid: true,
          email: user.email || '',
          mode: 'link_token',
        });
        return;
      }
    } catch {
      res.status(400).json({
        valid: false,
        expired: true,
        error: 'Unable to validate this password reset link. Please request a new link.',
      });
      return;
    }
  }

  // Offline SQLite validation
  const rawToken = parsed.data.token || '';
  if (!rawToken) {
    res.status(400).json({
      valid: false,
      expired: true,
      error: 'This password reset link is invalid or has expired. Please request a new link.',
    });
    return;
  }

  const nowIso = new Date().toISOString();
  const row = db
    .prepare(
      `SELECT pr.id, u.email
       FROM password_resets pr
       INNER JOIN users u ON u.id = pr.user_id
       WHERE pr.token_hash = ? AND pr.used_at IS NULL AND pr.expires_at > ?`
    )
    .get(sha256(rawToken), nowIso) as { id: string; email: string } | undefined;

  if (!row) {
    res.status(400).json({
      valid: false,
      expired: true,
      error: 'This password reset link has expired or has already been used. Please request a new link.',
    });
    return;
  }

  res.json({
    valid: true,
    email: row.email,
    mode: 'link_token',
  });
});

const resetPasswordSchema = z
  .object({
    token: z.string().trim().min(10).optional(),
    accessToken: z.string().trim().min(10).optional(),
    password: z
      .string()
      .min(8, 'Password must be at least 8 characters.')
      .max(128)
      .regex(/[A-Z]/, 'Password must include at least one uppercase letter.')
      .regex(/[a-z]/, 'Password must include at least one lowercase letter.')
      .regex(/[0-9]/, 'Password must include at least one number.'),
    confirmPassword: z.string(),
  })
  .refine((d) => d.password === d.confirmPassword, {
    message: 'Passwords do not match.',
    path: ['confirmPassword'],
  })
  .refine((d) => Boolean(d.token || d.accessToken), {
    message: 'Your password recovery session is missing or expired. Please request a new reset link.',
  });

router.post('/reset-password', authSensitiveLimiter, async (req, res) => {
  const parsed = resetPasswordSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid password reset request.' });
    return;
  }

  const nowIso = new Date().toISOString();

  if (isSupabasePrimaryActive()) {
    const admin = getSupabaseAdminClient();
    if (!admin) {
      res.status(503).json({ error: 'Authentication service is unavailable.' });
      return;
    }

    // Standard Supabase email-link recovery flow using verified background accessToken
    if (parsed.data.accessToken) {
      const userClient = createUserSupabaseClient(parsed.data.accessToken);
      const { data: userData, error: verifyErr } = await userClient.auth.getUser(parsed.data.accessToken);
      if (verifyErr || !userData?.user) {
        res.status(400).json({
          error: 'Your password reset link has expired or has already been used. Please request a new link.',
        });
        return;
      }

      const targetUser = userData.user;
      const { error: updErr } = await admin.auth.admin.updateUserById(targetUser.id, {
        password: parsed.data.password,
      });
      if (updErr) {
        res.status(500).json({ error: 'Unable to update password right now. Please try again.' });
        return;
      }

      revokeAllUserSupabaseSessions(targetUser.id);
      await admin.auth.admin.signOut(parsed.data.accessToken, 'global').catch(() => undefined);
      res.json({ message: 'Password updated successfully. You can now sign in with your new password.' });
      return;
    }

    // Fallback token path
    const tokenHash = sha256(parsed.data.token || '');
    const user = await findSupabaseAuthUserByResetTokenHash(tokenHash);
    const meta = (user?.user_metadata || {}) as Record<string, unknown>;
    if (
      !user ||
      typeof meta.password_reset_expires_at !== 'string' ||
      meta.password_reset_expires_at <= nowIso
    ) {
      res.status(400).json({
        error: 'This password reset link has expired or has already been used. Please request a new link.',
      });
      return;
    }

    const { error } = await admin.auth.admin.updateUserById(user.id, {
      password: parsed.data.password,
      user_metadata: {
        ...meta,
        password_reset_token_hash: null,
        password_reset_expires_at: null,
      },
    });
    if (error) {
      res.status(500).json({ error: 'Unable to reset password right now. Please try again.' });
      return;
    }

    revokeAllUserSupabaseSessions(user.id);
    res.json({ message: 'Password updated successfully. All prior sessions have been signed out.' });
    return;
  }

  const tokenHash = sha256(parsed.data.token || '');
  const resetRow = db
    .prepare(
      `SELECT id, user_id FROM password_resets
       WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?`
    )
    .get(tokenHash, nowIso) as { id: string; user_id: string } | undefined;

  if (!resetRow) {
    res.status(400).json({
      error: 'This password reset link has expired or has already been used. Please request a new link.',
    });
    return;
  }

  const { hash, salt } = hashPassword(parsed.data.password);

  runTransaction(() => {
    db.prepare('UPDATE users SET password_hash = ?, password_salt = ?, updated_at = ? WHERE id = ?').run(
      hash,
      salt,
      nowIso,
      resetRow.user_id
    );
    db.prepare('UPDATE password_resets SET used_at = ? WHERE id = ?').run(nowIso, resetRow.id);
    db.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(
      nowIso,
      resetRow.user_id
    );
  });

  res.json({ message: 'Password updated successfully. All prior sessions have been signed out.' });
});

router.get('/me', requireAuth, async (req: AuthedRequest, res) => {
  const auth = req.auth!;

  if (req.supabase) {
    const { data: business, error } = await req.supabase
      .from('businesses')
      .select(
        'id, name, business_type, business_mode, gstin, country, currency, timezone, date_format, address, phone, email, tax_label, tax_rate_percent, invoice_prefix, invoice_footer, is_demo'
      )
      .eq('id', auth.businessId)
      .maybeSingle();

    if (error || !business) {
      res.status(404).json({ error: 'Workspace not found.' });
      return;
    }

    res.json({
      user: {
        id: auth.userId,
        email: auth.email,
        fullName: auth.fullName,
        role: auth.role,
        mfaEnabled: auth.mfaEnabled,
        permissions: auth.permissions,
      },
      business: {
        id: business.id,
        name: business.name,
        businessType: business.business_type,
        businessMode: inferBusinessMode(
          String(business.business_type || ''),
          business.business_mode as string | undefined
        ),
        gstin: business.gstin || '',
        country: business.country,
        currency: business.currency,
        timezone: business.timezone,
        dateFormat: business.date_format,
        address: business.address || '',
        phone: business.phone || '',
        email: business.email || '',
        taxLabel: business.tax_label || 'Tax',
        taxRatePercent: toNum(business.tax_rate_percent),
        invoicePrefix: business.invoice_prefix || 'INV',
        invoiceFooter: business.invoice_footer || '',
        isDemo: toFlag(business.is_demo) === 1,
      },
    });
    return;
  }

  const business = db
    .prepare(
      `SELECT id, name, business_type, business_mode, gstin, country, currency, timezone, date_format, address, phone, email,
              tax_label, tax_rate_percent, invoice_prefix, invoice_footer, is_demo
       FROM businesses WHERE id = ?`
    )
    .get(auth.businessId) as Record<string, unknown>;

  res.json({
    user: {
      id: auth.userId,
      email: auth.email,
      fullName: auth.fullName,
      role: auth.role,
      mfaEnabled: auth.mfaEnabled,
      permissions: auth.permissions,
    },
    business: {
      id: business.id,
      name: business.name,
      businessType: business.business_type,
      businessMode: inferBusinessMode(
        String(business.business_type || ''),
        business.business_mode as string | undefined
      ),
      gstin: String(business.gstin || ''),
      country: business.country,
      currency: business.currency,
      timezone: business.timezone,
      dateFormat: business.date_format,
      address: business.address,
      phone: business.phone,
      email: business.email,
      taxLabel: business.tax_label,
      taxRatePercent: business.tax_rate_percent,
      invoicePrefix: business.invoice_prefix,
      invoiceFooter: business.invoice_footer,
      isDemo: Number(business.is_demo) === 1,
    },
  });
});

router.post('/logout', requireAuth, async (req: AuthedRequest, res) => {
  const auth = req.auth!;

  if (req.supabase) {
    revokeSupabaseSession(auth.sessionId);
    const admin = getSupabaseAdminClient();
    if (admin && req.supabaseAccessToken) {
      await admin.auth.admin.signOut(req.supabaseAccessToken, 'local').catch(() => undefined);
    }
    recordAuditLog({
      businessId: auth.businessId,
      userId: auth.userId,
      action: 'auth.logout',
      entityType: 'session',
      entityId: auth.sessionId,
      ipAddress: getClientIp(req),
      supabase: req.supabase,
    });
    clearSessionCookie(res);
    res.json({ success: true });
    return;
  }

  const now = new Date().toISOString();
  db.prepare('UPDATE sessions SET revoked_at = ? WHERE id = ?').run(now, auth.sessionId);
  recordAuditLog({
    businessId: auth.businessId,
    userId: auth.userId,
    action: 'auth.logout',
    entityType: 'session',
    entityId: auth.sessionId,
    ipAddress: getClientIp(req),
  });
  clearSessionCookie(res);
  res.json({ success: true });
});

router.post('/logout-all', requireAuth, async (req: AuthedRequest, res) => {
  const auth = req.auth!;

  if (req.supabase) {
    revokeAllUserSupabaseSessions(auth.userId);
    const admin = getSupabaseAdminClient();
    if (admin && req.supabaseAccessToken) {
      await admin.auth.admin.signOut(req.supabaseAccessToken, 'global').catch(() => undefined);
    }
    recordAuditLog({
      businessId: auth.businessId,
      userId: auth.userId,
      action: 'auth.logout_all_sessions',
      entityType: 'user',
      entityId: auth.userId,
      ipAddress: getClientIp(req),
      supabase: req.supabase,
    });
    clearSessionCookie(res);
    res.json({ success: true });
    return;
  }

  const now = new Date().toISOString();
  db.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(
    now,
    auth.userId
  );
  recordAuditLog({
    businessId: auth.businessId,
    userId: auth.userId,
    action: 'auth.logout_all_sessions',
    entityType: 'user',
    entityId: auth.userId,
    ipAddress: getClientIp(req),
  });
  clearSessionCookie(res);
  res.json({ success: true });
});

router.get('/sessions', requireAuth, (req: AuthedRequest, res) => {
  const auth = req.auth!;

  if (req.supabase) {
    const active = listUserSupabaseSessions(auth.userId);
    res.json({
      sessions: active.map((s) => ({
        id: s.id,
        user_agent: s.userAgent,
        ip_address: s.ipAddress,
        remember_me: s.rememberMe ? 1 : 0,
        created_at: s.createdAt,
        last_active_at: s.lastActiveAt,
        expires_at: s.expiresAt,
        isCurrent: s.id === auth.sessionId,
      })),
    });
    return;
  }

  const now = new Date().toISOString();
  const rows = db
    .prepare(
      `SELECT id, user_agent, ip_address, remember_me, created_at, last_active_at, expires_at
       FROM sessions
       WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?
       ORDER BY last_active_at DESC`
    )
    .all(auth.userId, now) as Array<Record<string, unknown>>;

  res.json({
    sessions: rows.map((row) => ({
      ...row,
      isCurrent: row.id === auth.sessionId,
    })),
  });
});

router.delete('/sessions/:id', requireAuth, (req: AuthedRequest, res) => {
  const auth = req.auth!;

  if (req.supabase) {
    const sessions = listUserSupabaseSessions(auth.userId);
    if (sessions.some((s) => s.id === req.params.id)) {
      revokeSupabaseSession(String(req.params.id));
    }
    recordAuditLog({
      businessId: auth.businessId,
      userId: auth.userId,
      action: 'auth.session_revoked',
      entityType: 'session',
      entityId: String(req.params.id),
      ipAddress: getClientIp(req),
      supabase: req.supabase,
    });
    res.json({ success: true });
    return;
  }

  const now = new Date().toISOString();
  db.prepare('UPDATE sessions SET revoked_at = ? WHERE id = ? AND user_id = ?').run(
    now,
    req.params.id,
    auth.userId
  );
  recordAuditLog({
    businessId: auth.businessId,
    userId: auth.userId,
    action: 'auth.session_revoked',
    entityType: 'session',
    entityId: String(req.params.id),
    ipAddress: getClientIp(req),
  });
  res.json({ success: true });
});

router.post('/change-password', requireAuth, async (req: AuthedRequest, res) => {
  const schema = z
    .object({
      currentPassword: z.string().min(1),
      newPassword: z
        .string()
        .min(8)
        .regex(/[A-Z]/, 'Password must include an uppercase letter.')
        .regex(/[a-z]/, 'Password must include a lowercase letter.')
        .regex(/[0-9]/, 'Password must include a number.'),
      confirmPassword: z.string(),
      revokeOtherSessions: z.boolean().optional().default(true),
    })
    .refine((d) => d.newPassword === d.confirmPassword, {
      message: 'New passwords do not match.',
      path: ['confirmPassword'],
    });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid password input.' });
    return;
  }

  const auth = req.auth!;

  if (req.supabase) {
    const anon = createAnonSupabaseClient();
    const { error: checkErr } = await anon.auth.signInWithPassword({
      email: auth.email,
      password: parsed.data.currentPassword,
    });
    if (checkErr) {
      res.status(400).json({ error: 'Current password is incorrect.' });
      return;
    }

    const admin = getSupabaseAdminClient();
    if (!admin) {
      res.status(500).json({ error: 'Unable to update password right now.' });
      return;
    }

    const { error: updErr } = await admin.auth.admin.updateUserById(auth.userId, {
      password: parsed.data.newPassword,
    });
    if (updErr) {
      res.status(500).json({ error: 'Unable to update password right now.' });
      return;
    }

    if (parsed.data.revokeOtherSessions) {
      revokeAllUserSupabaseSessions(auth.userId, auth.sessionId);
    }

    recordAuditLog({
      businessId: auth.businessId,
      userId: auth.userId,
      action: 'auth.password_changed',
      entityType: 'user',
      entityId: auth.userId,
      ipAddress: getClientIp(req),
      supabase: req.supabase,
    });
    res.json({ success: true, message: 'Password changed successfully.' });
    return;
  }

  const user = db
    .prepare('SELECT password_hash, password_salt FROM users WHERE id = ?')
    .get(auth.userId) as { password_hash: string; password_salt: string };

  if (!verifyPassword(parsed.data.currentPassword, user.password_hash, user.password_salt)) {
    res.status(400).json({ error: 'Current password is incorrect.' });
    return;
  }

  const { hash, salt } = hashPassword(parsed.data.newPassword);
  const now = new Date().toISOString();

  runTransaction(() => {
    db.prepare('UPDATE users SET password_hash = ?, password_salt = ?, updated_at = ? WHERE id = ?').run(
      hash,
      salt,
      now,
      auth.userId
    );
    if (parsed.data.revokeOtherSessions) {
      db.prepare(
        'UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND id != ? AND revoked_at IS NULL'
      ).run(now, auth.userId, auth.sessionId);
    }
    recordAuditLog({
      businessId: auth.businessId,
      userId: auth.userId,
      action: 'auth.password_changed',
      entityType: 'user',
      entityId: auth.userId,
      ipAddress: getClientIp(req),
    });
  });

  res.json({ success: true, message: 'Password changed successfully.' });
});

router.post('/mfa/setup', requireAuth, async (req: AuthedRequest, res) => {
  const auth = req.auth!;
  const secret = generateTotpSecret();

  if (req.supabase) {
    const admin = getSupabaseAdminClient();
    if (!admin) {
      res.status(500).json({ error: 'Unable to configure MFA right now.' });
      return;
    }
    const { data: uData } = await admin.auth.admin.getUserById(auth.userId);
    const meta = (uData?.user?.user_metadata || {}) as Record<string, unknown>;
    await admin.auth.admin.updateUserById(auth.userId, {
      user_metadata: { ...meta, mfa_secret: secret },
    });
    res.json({
      secret,
      otpauthUri: buildOtpAuthUri(auth.email, secret),
    });
    return;
  }

  db.prepare('UPDATE users SET mfa_secret = ?, updated_at = ? WHERE id = ?').run(
    secret,
    new Date().toISOString(),
    auth.userId
  );

  res.json({
    secret,
    otpauthUri: buildOtpAuthUri(auth.email, secret),
  });
});

router.post('/mfa/enable', requireAuth, async (req: AuthedRequest, res) => {
  const parsed = z.object({ code: z.string().trim().regex(/^\d{6}$/) }).safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Enter the 6-digit verification code from your authenticator app.' });
    return;
  }
  const auth = req.auth!;

  if (req.supabase) {
    const admin = getSupabaseAdminClient();
    if (!admin) {
      res.status(500).json({ error: 'Unable to enable MFA right now.' });
      return;
    }
    const { data: uData } = await admin.auth.admin.getUserById(auth.userId);
    const meta = (uData?.user?.user_metadata || {}) as Record<string, unknown>;
    const secret = typeof meta.mfa_secret === 'string' ? meta.mfa_secret : null;
    if (!secret || !verifyTotpCode(secret, parsed.data.code)) {
      res.status(400).json({ error: 'The 6-digit code is invalid. Verify your authenticator clock and retry.' });
      return;
    }

    await admin.auth.admin.updateUserById(auth.userId, {
      user_metadata: { ...meta, mfa_enabled: true },
    });
    recordAuditLog({
      businessId: auth.businessId,
      userId: auth.userId,
      action: 'auth.mfa_enabled',
      entityType: 'user',
      entityId: auth.userId,
      ipAddress: getClientIp(req),
      supabase: req.supabase,
    });
    res.json({ enabled: true });
    return;
  }

  const row = db.prepare('SELECT mfa_secret FROM users WHERE id = ?').get(auth.userId) as {
    mfa_secret: string | null;
  };
  if (!row?.mfa_secret || !verifyTotpCode(row.mfa_secret, parsed.data.code)) {
    res.status(400).json({ error: 'The 6-digit code is invalid. Verify your authenticator clock and retry.' });
    return;
  }

  db.prepare('UPDATE users SET mfa_enabled = 1, updated_at = ? WHERE id = ?').run(
    new Date().toISOString(),
    auth.userId
  );
  recordAuditLog({
    businessId: auth.businessId,
    userId: auth.userId,
    action: 'auth.mfa_enabled',
    entityType: 'user',
    entityId: auth.userId,
    ipAddress: getClientIp(req),
  });
  res.json({ enabled: true });
});

router.post('/mfa/disable', requireAuth, async (req: AuthedRequest, res) => {
  const parsed = z.object({ password: z.string().min(1) }).safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Enter your current password to disable MFA.' });
    return;
  }
  const auth = req.auth!;

  if (req.supabase) {
    const anon = createAnonSupabaseClient();
    const { error: checkErr } = await anon.auth.signInWithPassword({
      email: auth.email,
      password: parsed.data.password,
    });
    if (checkErr) {
      res.status(400).json({ error: 'Incorrect password.' });
      return;
    }

    const admin = getSupabaseAdminClient();
    if (!admin) {
      res.status(500).json({ error: 'Unable to disable MFA right now.' });
      return;
    }
    const { data: uData } = await admin.auth.admin.getUserById(auth.userId);
    const meta = (uData?.user?.user_metadata || {}) as Record<string, unknown>;
    await admin.auth.admin.updateUserById(auth.userId, {
      user_metadata: { ...meta, mfa_enabled: false, mfa_secret: null },
    });
    recordAuditLog({
      businessId: auth.businessId,
      userId: auth.userId,
      action: 'auth.mfa_disabled',
      entityType: 'user',
      entityId: auth.userId,
      ipAddress: getClientIp(req),
      supabase: req.supabase,
    });
    res.json({ enabled: false });
    return;
  }

  const user = db
    .prepare('SELECT password_hash, password_salt FROM users WHERE id = ?')
    .get(auth.userId) as { password_hash: string; password_salt: string };

  if (!verifyPassword(parsed.data.password, user.password_hash, user.password_salt)) {
    res.status(400).json({ error: 'Incorrect password.' });
    return;
  }

  db.prepare('UPDATE users SET mfa_enabled = 0, mfa_secret = NULL, updated_at = ? WHERE id = ?').run(
    new Date().toISOString(),
    auth.userId
  );
  recordAuditLog({
    businessId: auth.businessId,
    userId: auth.userId,
    action: 'auth.mfa_disabled',
    entityType: 'user',
    entityId: auth.userId,
    ipAddress: getClientIp(req),
  });
  res.json({ enabled: false });
});

// =========================================================
// MULTI-BUSINESS SUPPORT UNDER ONE USER ACCOUNT
// =========================================================

router.get('/businesses', requireAuth, async (req: AuthedRequest, res) => {
  const { userId, businessId } = req.auth!;

  if (req.supabase) {
    const { data: memberships, error: mErr } = await req.supabase
      .from('business_members')
      .select('business_id, role, status, created_at')
      .eq('user_id', userId)
      .eq('status', 'active')
      .order('created_at', { ascending: true });

    if (mErr) {
      res.status(500).json({ error: mErr.message });
      return;
    }

    const ids = (memberships || []).map((m) => String(m.business_id));
    if (ids.length === 0) {
      res.json({ businesses: [], activeBusinessId: businessId });
      return;
    }

    const { data: bizRows, error: bErr } = await req.supabase
      .from('businesses')
      .select('id, name, business_type, business_mode, currency, country, gstin, is_demo')
      .in('id', ids);

    if (bErr) {
      res.status(500).json({ error: bErr.message });
      return;
    }

    const roleMap = new Map((memberships || []).map((m) => [String(m.business_id), String(m.role)]));
    const businesses = (bizRows || [])
      .filter((b) => toFlag(b.is_demo) === 0)
      .map((b) => ({
        id: String(b.id),
        name: String(b.name),
        businessType: String(b.business_type),
        businessMode: inferBusinessMode(String(b.business_type), b.business_mode as string | undefined),
        currency: String(b.currency),
        country: String(b.country),
        gstin: String(b.gstin || ''),
        role: roleMap.get(String(b.id)) || 'viewer',
        isActive: String(b.id) === businessId,
      }));

    res.json({ businesses, activeBusinessId: businessId });
    return;
  }

  const rows = db
    .prepare(
      `SELECT b.id, b.name, b.business_type, b.business_mode, b.currency, b.country, b.gstin, bm.role
       FROM business_members bm
       INNER JOIN businesses b ON b.id = bm.business_id
       WHERE bm.user_id = ? AND bm.status = 'active' AND b.is_demo = 0
       ORDER BY bm.created_at ASC`
    )
    .all(userId) as Array<Record<string, unknown>>;

  res.json({
    businesses: rows.map((b) => ({
      id: String(b.id),
      name: String(b.name),
      businessType: String(b.business_type),
      businessMode: inferBusinessMode(String(b.business_type), b.business_mode as string | undefined),
      currency: String(b.currency),
      country: String(b.country),
      gstin: String(b.gstin || ''),
      role: String(b.role),
      isActive: String(b.id) === businessId,
    })),
    activeBusinessId: businessId,
  });
});

const createBusinessSchema = z.object({
  businessName: z.string().trim().min(2, 'Business name is required.').max(160),
  businessType: z.string().trim().min(2, 'Select a business type.').max(80),
  businessMode: z.enum(['mobile_shop', 'retail', 'wholesale', 'service', 'general']).optional(),
  country: z.string().trim().min(2).max(80).default('India'),
  currency: z.string().trim().min(3).max(8).default('INR'),
  gstin: z.string().trim().max(32).optional().default(''),
});

router.post('/businesses', requireAuth, async (req: AuthedRequest, res) => {
  const parsed = createBusinessSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid business details.' });
    return;
  }

  const { userId, sessionId } = req.auth!;
  const d = parsed.data;
  const now = new Date().toISOString();
  const newBusinessId = generateId();
  const memberId = generateId();
  const resolvedMode = inferBusinessMode(d.businessType, d.businessMode);
  const taxLabel = d.country === 'India' ? 'GST' : 'Tax';
  const taxRate = d.country === 'India' && resolvedMode === 'mobile_shop' ? 18 : 0;

  if (req.supabase) {
    const admin = getSupabaseAdminClient();
    if (!admin) {
      res.status(503).json({ error: 'Workspace provisioning service unavailable.' });
      return;
    }

    const { error: bizErr } = await admin.from('businesses').insert({
      id: newBusinessId,
      name: d.businessName,
      business_type: d.businessType,
      business_mode: resolvedMode,
      gstin: (d.gstin || '').toUpperCase(),
      country: d.country,
      currency: d.currency.toUpperCase(),
      timezone: 'UTC',
      date_format: 'YYYY-MM-DD',
      tax_label: taxLabel,
      tax_rate_percent: taxRate,
      is_demo: false,
      created_at: now,
      updated_at: now,
    });

    if (bizErr) {
      res.status(500).json({ error: bizErr.message });
      return;
    }

    const { error: memErr } = await admin.from('business_members').insert({
      id: memberId,
      business_id: newBusinessId,
      user_id: userId,
      role: 'owner',
      status: 'active',
      created_at: now,
    });

    if (memErr) {
      await admin.from('businesses').delete().eq('id', newBusinessId);
      res.status(500).json({ error: memErr.message });
      return;
    }

    await admin.from('notification_preferences').insert({
      business_id: newBusinessId,
      user_id: userId,
      overdue_alerts: true,
      low_stock_alerts: true,
      sales_alerts: true,
      unusual_expense_alerts: true,
      payment_reminders: true,
      sms_enabled: false,
    });

    updateSupabaseSessionBusiness(sessionId, newBusinessId);
    const meta = getSupabaseSessionMeta(sessionId);
    let newToken: string | undefined;
    if (req.supabaseAccessToken && req.supabaseRefreshToken) {
      const expMs = meta ? new Date(meta.expiresAt).getTime() : Date.now() + 12 * 60 * 60 * 1000;
      const rememberMe = Boolean(meta?.rememberMe);
      newToken = encodeSupabaseSessionToken({
        sid: sessionId,
        at: req.supabaseAccessToken,
        rt: req.supabaseRefreshToken,
        bid: newBusinessId,
        exp: expMs,
        rm: rememberMe,
      });
      setSessionCookie(res, newToken, rememberMe);
    }

    recordAuditLog({
      businessId: newBusinessId,
      userId,
      action: 'business.created',
      entityType: 'business',
      entityId: newBusinessId,
      details: { name: d.businessName, businessMode: resolvedMode },
      ipAddress: getClientIp(req),
      supabase: req.supabase,
    });

    res.status(201).json({
      token: newToken,
      business: {
        id: newBusinessId,
        name: d.businessName,
        businessType: d.businessType,
        businessMode: resolvedMode,
        currency: d.currency.toUpperCase(),
        country: d.country,
        gstin: (d.gstin || '').toUpperCase(),
        isDemo: false,
      },
    });
    return;
  }

  runTransaction(() => {
    db.prepare(
      `INSERT INTO businesses
        (id, name, business_type, business_mode, gstin, country, currency, timezone, date_format, tax_label, tax_rate_percent, is_demo, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'UTC', 'YYYY-MM-DD', ?, ?, 0, ?, ?)`
    ).run(
      newBusinessId,
      d.businessName,
      d.businessType,
      resolvedMode,
      (d.gstin || '').toUpperCase(),
      d.country,
      d.currency.toUpperCase(),
      taxLabel,
      taxRate,
      now,
      now
    );

    db.prepare(
      `INSERT INTO business_members (id, business_id, user_id, role, status, created_at)
       VALUES (?, ?, ?, 'owner', 'active', ?)`
    ).run(memberId, newBusinessId, userId, now);

    db.prepare(
      `INSERT INTO notification_preferences
        (business_id, user_id, overdue_alerts, low_stock_alerts, sales_alerts, unusual_expense_alerts, payment_reminders, sms_enabled)
       VALUES (?, ?, 1, 1, 1, 1, 1, 0)`
    ).run(newBusinessId, userId);

    db.prepare('UPDATE sessions SET business_id = ?, last_active_at = ? WHERE id = ?').run(
      newBusinessId,
      now,
      sessionId
    );

    recordAuditLog({
      businessId: newBusinessId,
      userId,
      action: 'business.created',
      entityType: 'business',
      entityId: newBusinessId,
      details: { name: d.businessName, businessMode: resolvedMode },
      ipAddress: getClientIp(req),
    });
  });

  res.status(201).json({
    business: {
      id: newBusinessId,
      name: d.businessName,
      businessType: d.businessType,
      businessMode: resolvedMode,
      currency: d.currency.toUpperCase(),
      country: d.country,
      gstin: (d.gstin || '').toUpperCase(),
      isDemo: false,
    },
  });
});

router.post('/switch-business', requireAuth, async (req: AuthedRequest, res) => {
  const parsed = z.object({ businessId: z.string().min(4) }).safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Valid target business ID is required.' });
    return;
  }

  const { userId, sessionId } = req.auth!;
  const targetId = parsed.data.businessId;

  if (req.supabase) {
    const { data: member } = await req.supabase
      .from('business_members')
      .select('business_id, role, custom_permissions, status')
      .eq('user_id', userId)
      .eq('business_id', targetId)
      .eq('status', 'active')
      .maybeSingle();

    if (!member) {
      res.status(403).json({ error: 'You do not have active access to that business workspace.' });
      return;
    }

    const { data: biz } = await req.supabase
      .from('businesses')
      .select('id, name, currency, business_type, business_mode, gstin, country, is_demo')
      .eq('id', targetId)
      .maybeSingle();

    if (!biz) {
      res.status(404).json({ error: 'Business workspace not found.' });
      return;
    }

    updateSupabaseSessionBusiness(sessionId, targetId);
    const meta = getSupabaseSessionMeta(sessionId);
    let newToken: string | undefined;
    if (req.supabaseAccessToken && req.supabaseRefreshToken) {
      const expMs = meta ? new Date(meta.expiresAt).getTime() : Date.now() + 12 * 60 * 60 * 1000;
      const rememberMe = Boolean(meta?.rememberMe);
      newToken = encodeSupabaseSessionToken({
        sid: sessionId,
        at: req.supabaseAccessToken,
        rt: req.supabaseRefreshToken,
        bid: targetId,
        exp: expMs,
        rm: rememberMe,
      });
      setSessionCookie(res, newToken, rememberMe);
    }

    res.json({
      switched: true,
      token: newToken,
      role: member.role,
      permissions: resolveEffectivePermissions(
        member.role as UserRole,
        member.custom_permissions as string | string[] | null
      ),
      business: {
        id: String(biz.id),
        name: String(biz.name),
        currency: String(biz.currency),
        businessType: String(biz.business_type),
        businessMode: inferBusinessMode(String(biz.business_type), biz.business_mode as string | undefined),
        gstin: String(biz.gstin || ''),
        country: String(biz.country),
        isDemo: toFlag(biz.is_demo) === 1,
      },
    });
    return;
  }

  const membership = db
    .prepare(
      `SELECT bm.role, bm.custom_permissions, b.id, b.name, b.currency, b.business_type, b.business_mode, b.gstin, b.country, b.is_demo
       FROM business_members bm
       INNER JOIN businesses b ON b.id = bm.business_id
       WHERE bm.user_id = ? AND bm.business_id = ? AND bm.status = 'active'`
    )
    .get(userId, targetId) as Record<string, unknown> | undefined;

  if (!membership) {
    res.status(403).json({ error: 'You do not have active access to that business workspace.' });
    return;
  }

  db.prepare('UPDATE sessions SET business_id = ?, last_active_at = ? WHERE id = ?').run(
    targetId,
    new Date().toISOString(),
    sessionId
  );

  res.json({
    switched: true,
    role: membership.role,
    permissions: resolveEffectivePermissions(
      membership.role as UserRole,
      membership.custom_permissions as string | null
    ),
    business: {
      id: String(membership.id),
      name: String(membership.name),
      currency: String(membership.currency),
      businessType: String(membership.business_type),
      businessMode: inferBusinessMode(String(membership.business_type), membership.business_mode as string | undefined),
      gstin: String(membership.gstin || ''),
      country: String(membership.country),
      isDemo: Number(membership.is_demo) === 1,
    },
  });
});

export default router;
