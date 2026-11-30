import type { Request, Response, NextFunction } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import { db } from './db.ts';
import {
  generateId,
  hasPermission,
  resolveEffectivePermissions,
  sha256,
  type Permission,
  type UserRole,
} from './security.ts';
import {
  createAnonSupabaseClient,
  createUserSupabaseClient,
  decodeSupabaseSessionToken,
  encodeSupabaseSessionToken,
  getSupabaseSessionMeta,
  isSupabasePrimaryActive,
  isSupabaseSessionRevoked,
  registerSupabaseSession,
  toFlag,
  touchSupabaseSession,
} from './services/supabase.ts';

export interface AuthContext {
  sessionId: string;
  userId: string;
  email: string;
  fullName: string;
  businessId: string;
  isDemo: boolean;
  role: UserRole;
  permissions: Permission[];
  mfaEnabled: boolean;
}

export interface AuthedRequest extends Request {
  auth?: AuthContext;
  supabase?: SupabaseClient;
  supabaseAccessToken?: string;
  supabaseRefreshToken?: string;
}

export function extractSessionToken(req: Request): { token: string | null; viaCookie: boolean } {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return { token: authHeader.slice(7).trim(), viaCookie: false };
  }
  const cookieToken = req.cookies?.folio_session;
  if (typeof cookieToken === 'string' && cookieToken.length > 0) {
    return { token: cookieToken, viaCookie: true };
  }
  return { token: null, viaCookie: false };
}

function isTrustedCookieMutation(req: Request): boolean {
  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;
  if (req.headers['x-requested-with'] === 'XMLHttpRequest') return true;

  const origin = req.headers.origin;
  if (!origin) return false;

  const host = req.headers.host;
  const forwardedHost =
    typeof req.headers['x-forwarded-host'] === 'string'
      ? req.headers['x-forwarded-host'].split(',')[0].trim()
      : '';
  const appUrl = (process.env.APP_URL || '').trim().replace(/\/$/, '');
  const renderUrl = (process.env.RENDER_EXTERNAL_URL || '').trim().replace(/\/$/, '');
  const trusted = new Set<string>();
  if (host) {
    trusted.add(`http://${host}`);
    trusted.add(`https://${host}`);
  }
  if (forwardedHost) {
    trusted.add(`http://${forwardedHost}`);
    trusted.add(`https://${forwardedHost}`);
  }
  if (appUrl && appUrl !== 'MY_APP_URL') {
    trusted.add(appUrl);
  }
  if (renderUrl) {
    trusted.add(renderUrl);
  }
  return trusted.has(origin);
}

export function getClientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

function emitRefreshedSessionCookie(res: Response, token: string, rememberMe: boolean): void {
  const maxAgeSec = rememberMe ? 30 * 24 * 60 * 60 : 12 * 60 * 60;
  res.append(
    'Set-Cookie',
    `folio_session=${encodeURIComponent(token)}; Path=/; Max-Age=${maxAgeSec}; HttpOnly; Secure; SameSite=None; Partitioned`
  );
}

export async function requireAuth(req: AuthedRequest, res: Response, next: NextFunction): Promise<void> {
  const { token: rawToken, viaCookie } = extractSessionToken(req);
  if (!rawToken) {
    res.status(401).json({ error: 'Authentication required. Please sign in to continue.' });
    return;
  }

  if (viaCookie && !isTrustedCookieMutation(req)) {
    res.status(403).json({ error: 'Cross-site request blocked by CSRF protection.' });
    return;
  }

  // Primary runtime: Supabase Auth + User-Scoped PostgreSQL RLS
  if (isSupabasePrimaryActive()) {
    try {
      const payload = decodeSupabaseSessionToken(rawToken);
      if (!payload || payload.exp <= Date.now() || isSupabaseSessionRevoked(payload.sid)) {
        res.status(401).json({ error: 'Your session has expired or been revoked. Please sign in again.' });
        return;
      }

      let accessToken = payload.at;
      let refreshToken = payload.rt;
      let userClient = createUserSupabaseClient(accessToken);

      let { data: userData, error: userErr } = await userClient.auth.getUser(accessToken);
      if (userErr || !userData?.user) {
        // Attempt transparent Supabase refresh token rotation
        const anon = createAnonSupabaseClient();
        const { data: refreshed, error: refreshErr } = await anon.auth.refreshSession({
          refresh_token: refreshToken,
        });
        if (refreshErr || !refreshed?.session?.access_token || !refreshed?.user) {
          res.status(401).json({ error: 'Your session has expired or been revoked. Please sign in again.' });
          return;
        }
        accessToken = refreshed.session.access_token;
        refreshToken = refreshed.session.refresh_token || refreshToken;
        userClient = createUserSupabaseClient(accessToken);
        userData = { user: refreshed.user };

        const updatedMeta = getSupabaseSessionMeta(payload.sid);
        const activeBid = updatedMeta?.businessId || payload.bid;
        const rotatedToken = encodeSupabaseSessionToken({
          sid: payload.sid,
          at: accessToken,
          rt: refreshToken,
          bid: activeBid,
          exp: payload.exp,
          rm: payload.rm,
        });
        if (viaCookie) {
          emitRefreshedSessionCookie(res, rotatedToken, payload.rm);
        }
      }

      const supaUser = userData.user;
      if (isSupabaseSessionRevoked(payload.sid, supaUser.id)) {
        res.status(401).json({ error: 'Your session has been revoked. Please sign in again.' });
        return;
      }

      const meta = (supaUser.user_metadata || {}) as Record<string, unknown>;
      if (!supaUser.email_confirmed_at || meta.folio_email_verified === false) {
        res.status(403).json({
          error: 'Email verification is required before accessing Folio.',
          code: 'EMAIL_NOT_VERIFIED',
        });
        return;
      }

      const sessionMeta = getSupabaseSessionMeta(payload.sid);
      const activeBusinessId = sessionMeta?.businessId || payload.bid;

      // Re-hydrate in-memory session list if server restarted while cookie was valid
      if (!sessionMeta) {
        const nowIso = new Date().toISOString();
        registerSupabaseSession({
          id: payload.sid,
          userId: supaUser.id,
          businessId: activeBusinessId,
          userAgent: String(req.headers['user-agent'] || 'Browser session').slice(0, 240),
          ipAddress: getClientIp(req),
          rememberMe: payload.rm,
          createdAt: nowIso,
          lastActiveAt: nowIso,
          expiresAt: new Date(payload.exp).toISOString(),
          revokedAt: null,
        });
      } else {
        touchSupabaseSession(payload.sid);
      }

      // Query membership & business strictly via user-scoped client (RLS enforced!)
      const { data: memberRow, error: memberErr } = await userClient
        .from('business_members')
        .select('business_id, role, custom_permissions, status')
        .eq('business_id', activeBusinessId)
        .eq('user_id', supaUser.id)
        .maybeSingle();

      if (memberErr || !memberRow) {
        res.status(403).json({ error: 'No active workspace membership found for this session.' });
        return;
      }

      if (memberRow.status !== 'active') {
        res.status(403).json({ error: 'Your workspace membership is currently inactive.' });
        return;
      }

      const { data: bizRow, error: bizErr } = await userClient
        .from('businesses')
        .select('id, is_demo')
        .eq('id', activeBusinessId)
        .maybeSingle();

      if (bizErr || !bizRow) {
        res.status(403).json({ error: 'Workspace not found or inaccessible under access policy.' });
        return;
      }

      // Read display name from profiles via user-scoped RLS client
      const { data: profileRow } = await userClient
        .from('profiles')
        .select('full_name')
        .eq('user_id', supaUser.id)
        .maybeSingle();

      const fullName =
        (profileRow?.full_name as string | undefined) ||
        (typeof meta.full_name === 'string' ? meta.full_name : supaUser.email || 'User');

      const role = memberRow.role as UserRole;

      req.supabase = userClient;
      req.supabaseAccessToken = accessToken;
      req.supabaseRefreshToken = refreshToken;
      req.auth = {
        sessionId: payload.sid,
        userId: supaUser.id,
        email: supaUser.email || '',
        fullName,
        businessId: activeBusinessId,
        isDemo: toFlag(bizRow.is_demo) === 1,
        role,
        permissions: resolveEffectivePermissions(
          role,
          memberRow.custom_permissions as string | string[] | null
        ),
        mfaEnabled: Boolean(meta.mfa_enabled),
      };

      next();
      return;
    } catch (err) {
      console.error('Supabase requireAuth error:', err);
      res.status(401).json({ error: 'Unable to validate authentication session. Please sign in again.' });
      return;
    }
  }

  // Fallback runtime: Local SQLite (used only when Supabase is unconfigured, e.g., offline unit tests)
  const tokenHash = sha256(rawToken);
  const nowIso = new Date().toISOString();

  const row = db
    .prepare(
      `SELECT
        s.id AS session_id,
        s.user_id,
        s.business_id,
        s.expires_at,
        s.revoked_at,
        u.email,
        u.full_name,
        u.email_verified,
        u.mfa_enabled,
        bm.role,
        bm.custom_permissions,
        bm.status AS member_status,
        b.is_demo
      FROM sessions s
      INNER JOIN users u ON u.id = s.user_id
      INNER JOIN business_members bm ON bm.user_id = s.user_id AND bm.business_id = s.business_id
      INNER JOIN businesses b ON b.id = s.business_id
      WHERE s.token_hash = ?`
    )
    .get(tokenHash) as
    | {
        session_id: string;
        user_id: string;
        business_id: string;
        expires_at: string;
        revoked_at: string | null;
        email: string;
        full_name: string;
        email_verified: number;
        mfa_enabled: number;
        role: UserRole;
        custom_permissions: string | null;
        member_status: string;
        is_demo: number;
      }
    | undefined;

  if (!row || row.revoked_at !== null || row.expires_at <= nowIso) {
    res.status(401).json({ error: 'Your session has expired or been revoked. Please sign in again.' });
    return;
  }

  if (row.email_verified !== 1) {
    res.status(403).json({ error: 'Email verification is required before accessing Folio.', code: 'EMAIL_NOT_VERIFIED' });
    return;
  }

  if (row.member_status !== 'active') {
    res.status(403).json({ error: 'Your workspace membership is currently inactive.' });
    return;
  }

  db.prepare('UPDATE sessions SET last_active_at = ? WHERE id = ?').run(nowIso, row.session_id);

  req.auth = {
    sessionId: row.session_id,
    userId: row.user_id,
    email: row.email,
    fullName: row.full_name,
    businessId: row.business_id,
    isDemo: row.is_demo === 1,
    role: row.role,
    permissions: resolveEffectivePermissions(row.role, row.custom_permissions),
    mfaEnabled: row.mfa_enabled === 1,
  };

  next();
}

export function requirePermission(permission: Permission) {
  return (req: AuthedRequest, res: Response, next: NextFunction): void => {
    if (!req.auth) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    if (!hasPermission(req.auth.role, permission, req.auth.permissions)) {
      res.status(403).json({ error: 'You do not have permission to perform this action.' });
      return;
    }
    next();
  };
}

export function recordAuditLog(params: {
  businessId: string;
  userId?: string | null;
  action: string;
  entityType: string;
  entityId?: string;
  details?: Record<string, unknown>;
  ipAddress?: string;
  supabase?: SupabaseClient;
}): void {
  const id = generateId();
  const now = new Date().toISOString();
  const detailsStr = JSON.stringify(params.details ?? {});

  if (params.supabase) {
    void params.supabase
      .from('audit_logs')
      .insert({
        id,
        business_id: params.businessId,
        user_id: params.userId ?? null,
        action: params.action,
        entity_type: params.entityType,
        entity_id: params.entityId ?? '',
        details: detailsStr,
        ip_address: params.ipAddress ?? '',
        created_at: now,
      })
      .then(({ error }) => {
        if (error) {
          console.error('[AuditLog PG] insert warning:', error.message);
        }
      });
    return;
  }

  if (isSupabasePrimaryActive()) {
    // Do not write audit logs into SQLite when Supabase PostgreSQL is primary
    return;
  }

  db.prepare(
    `INSERT INTO audit_logs (id, business_id, user_id, action, entity_type, entity_id, details, ip_address, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    params.businessId,
    params.userId ?? null,
    params.action,
    params.entityType,
    params.entityId ?? '',
    detailsStr,
    params.ipAddress ?? '',
    now
  );
}
