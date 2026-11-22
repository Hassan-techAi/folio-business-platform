# Folio Row Level Security (RLS) & Security Checklist

## 1. PostgreSQL Row Level Security Architecture

All three SQL migrations in `supabase/migrations/` enforce multi-tenant isolation at the database layer using PostgreSQL Row Level Security (RLS) anchored on the helper function `public.is_business_member(target_business_id UUID)`:

```sql
-- Active workspace membership predicate (defined in 001_initial_schema.sql)
CREATE OR REPLACE FUNCTION public.is_business_member(target_business_id UUID)
RETURNS BOOLEAN LANGUAGE SQL SECURITY DEFINER STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.business_members bm
    WHERE bm.business_id = target_business_id
      AND bm.user_id = auth.uid()
      AND bm.status = 'active'
  );
$$;
```

### Tenant-Isolated Tables with RLS Enabled

| Migration | Tables Covered | Policy Scope |
| --- | --- | --- |
| `001_initial_schema.sql` | `businesses`, `business_members`, `customers`, `products`, `sales`, `sale_items`, `stock_movements`, `receivables`, `payments`, `expenses`, `invoices`, `invoice_items`, `notifications`, `notification_preferences`, `sms_logs`, `audit_logs` | Every `SELECT`, `INSERT`, `UPDATE`, and `DELETE` is gated by active membership in `business_id` (`public.is_business_member(business_id)`). |
| `002_part2_reminders_files_rbac.sql` | `profiles`, `user_preferences`, `sms_reminders`, `sms_delivery_logs`, `uploaded_files` | `profiles` restricted strictly to `user_id = auth.uid()`; `user_preferences` restricted to own user + active business member; operational tables restricted by `public.is_business_member(business_id)`. |
| `003_part3_imports_actions_demo_rbac.sql` | `test_sms_logs`, `data_imports`, `business_actions` | Strict `FOR ALL` tenant isolation using `is_business_member(business_id)` on both `USING` and `WITH CHECK`. Also expands `business_members.role` constraint to include `employee` and adds `custom_permissions JSONB` + `businesses.is_demo`. |

---

## 2. Role-Based Access Control (RBAC) Matrix

Enforced server-side via `requirePermission(...)` in `server/middleware.ts` and `server/security.ts`. Business Owners can override permissions per team member via `business_members.custom_permissions`.

| Role | Default Permissions | Restricted by Default |
| --- | --- | --- |
| **Owner** (`owner`) | All 13 permissions (`view_overview`, `manage_sales`, `view_customers`, `manage_customers`, `view_finance`, `manage_finance`, `manage_inventory`, `manage_billing`, `view_analytics`, `export_reports`, `manage_imports`, `manage_notifications`, `manage_settings`, `manage_team`, `manage_files`) | None |
| **Manager** (`manager`) | All operational, customer, finance, analytics, import, file, and report permissions | `manage_settings`, `manage_team` |
| **Accountant** (`accountant`) | `view_overview`, `view_customers`, `view_finance`, `manage_finance`, `manage_billing`, `view_analytics`, `export_reports`, `manage_imports`, `manage_files` | `manage_sales`, `manage_customers`, `manage_inventory`, `manage_settings`, `manage_team` |
| **Employee** (`employee`) | `view_overview`, `manage_sales`, `manage_inventory` | Blocked from **all financial** (`view_finance`, `manage_finance`, `view_analytics`, `export_reports`) and **all customer** (`view_customers`, `manage_customers`) endpoints unless explicitly granted by the Owner |
| **Staff** (`staff`) | `view_overview`, `manage_sales`, `view_customers`, `manage_customers`, `manage_inventory`, `manage_billing`, `manage_files` | Finance, analytics, reports, imports, settings, team |

---

## 3. Verified Security Controls Checklist

| Control | Implementation & Verification |
| --- | --- |
| **Password Hashing** | Per-user random 16-byte salt + Node `crypto.scryptSync` (64-byte derived key) + `crypto.timingSafeEqual` verification (`server/security.ts`). |
| **Session Management** | 256-bit cryptographically random session tokens stored exclusively as SHA-256 hashes in `sessions`. Emitted via `HttpOnly; Secure; SameSite=None; Partitioned` cookie (`folio_session`) with fallback bearer token kept strictly in JS memory (never `localStorage`/`sessionStorage`). Verified by Security Tests 6 & 17. |
| **CSRF Protection** | Mutating API calls authenticated via session cookie require `X-Requested-With: XMLHttpRequest` or a verified same-origin `Origin` header (`server/middleware.ts`). Verified by Security Test 17. |
| **Strict CORS** | Only allows origins matching `Host`, `X-Forwarded-Host`, or configured `APP_URL`. Never emits wildcard `*` on authenticated routes (`server/securityControls.ts`). |
| **Multi-Factor Auth (MFA)** | RFC 6238 TOTP (SHA-1, 30s window, ±1 step drift) built with Node `crypto.createHmac` (`server/security.ts`). |
| **Brute-Force & Abuse Rate Limiting** | Sliding window rate limiters on login (`10/15m`), auth sensitive endpoints (`12/15m`), file uploads (`30/15m`), data imports (`30/15m`), and SMS triggers (`25/15m`). Verified by Security Test 11. |
| **SQL Injection Protection** | 100% parameterized prepared statements across all queries. Verified by Security Test 10. |
| **CSV / Spreadsheet Formula Injection** | Leading `=`, `+`, `-`, `@`, `\t`, `\r` neutralized with a leading `'` via `sanitizeSpreadsheetValue` across reports and imports. Verified by Security Test 10. |
| **Private File Upload Hardening** | Strict allowlist (PDF, PNG, JPG, CSV, XLSX), 5 MB limit, binary magic-byte verification, script/null rejection, `path.resolve` + trailing `path.sep` confinement on upload/download/delete, `Content-Disposition` filename sanitization, and `X-Content-Type-Options: nosniff`. Verified by Security Tests 5 & 9. |
| **Secret Isolation** | Zero secrets committed in source code or `.env.example`. `SUPABASE_SERVICE_ROLE_KEY`, `SMTP_PASS`, and `SMS_API_KEY` are read exclusively on the server and never bundled into `src/`. |
| **Sanitized Error Handling** | Centralized Express error handler (`server/app.ts`) and React `ErrorBoundary` never expose raw SQL errors, stack traces, or internal tokens to clients. |
| **SMS Compliance & Demo Guard** | Customer consent and opt-out respected; automatic cancellation upon full payment or return; duplicate deduplication keys; Test/Demo Mode enforced unless `SMS_LIVE_APPROVED=true` with credentials; Demo Workspaces permanently blocked from real SMS. Verified by Security Tests 12, 13 & 16. |

---

## 4. Pre-Production Security Actions Required Before Real-Business Launch

1. Migrate the runtime data layer from local SQLite to hosted PostgreSQL (e.g., Supabase) with TLS enforced and apply migrations `001`–`003`.
2. Replace in-memory rate limiting with a distributed store (e.g., Redis) if deploying more than one server instance.
3. Configure authenticated SMTP with SPF/DKIM/DMARC so verification codes and password recovery tokens are never surfaced in API preview payloads.
4. Replace or upgrade `xlsx@0.18.5` (e.g., to `exceljs` or official SheetJS >= `0.20.2`) to resolve the two upstream npm advisories flagged by `bun audit`.
5. Complete an independent penetration test, dependency vulnerability review, automated encrypted backups, and external carrier TRAI/DLT registration before enabling live SMS.
