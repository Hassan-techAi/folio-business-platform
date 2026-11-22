# Folio

**See clearly. Decide better.**

*POWERED BY MOHAMMED HASSAN*

Folio is a multi-tenant business management and intelligence SaaS platform designed for small businesses, retail shops, wholesalers, and growing operations. It consolidates sales, customer records, customer credit (Udhaar), automatic payment reminders, expenses, inventory, invoicing, documented financial analytics, reports, CSV/XLSX data imports, and a Business Action Center inside a login-first private workspace.

---

## Core Capabilities

- **Authentication & Workspace Isolation**: Unique verified email registration, sign-in, forgot/reset password recovery, optional RFC 6238 TOTP two-factor authentication (MFA), active session management, and strict tenant isolation per business workspace.
- **11 Workspace Departments**:
  1. **Overview**: Executive KPI summary, revenue trend chart, low-stock and overdue alerts, recent transactions, and Business Action Center.
  2. **Sales**: Sale entry with idempotency duplicate-submission protection, automatic stock deduction, customer ledger linkage, partial/unpaid credit tracking, and sales returns.
  3. **Customers**: Customer directory, purchase/payment/credit history, SMS consent and opt-out governance.
  4. **Accounts & Finance**: Receivables (Udhaar) ledger, partial/full payment collection (auto-cancelling scheduled SMS reminders on settlement), unified payment ledger, expense tracking, and separated cash flow vs. accrual profit reporting.
  5. **Inventory**: Product catalog, SKU uniqueness, stock adjustments, stock movement audit trail, and 30-day velocity reorder insights.
  6. **Billing**: Invoice builder with configurable tax/prefix/footer, payment tracking, and printable/PDF output (`jsPDF`).
  7. **Analytics**: Documented formulas for Eligible Revenue, COGS, Gross Profit, Operating Expenses, Net Profit, Profit Margin, Outstanding Balance, Average Order Value, and Month-over-Month Growth — displaying `Insufficient data` or `Not available` whenever COGS or historical periods are missing.
  8. **Reports**: Filterable operational and financial reports with formula-injection-safe CSV, XLSX, and PDF exports.
  9. **Data Import & Quality**: Multi-step CSV/XLSX upload (up to 5 MB), file signature validation, column auto-detection and mapping, duplicate/missing-value/date/number detection, non-destructive transactional import confirmation, and separate raw staging history.
  10. **Notifications & Reminders**: Business alerts, scheduled customer payment reminders, TRAI/DLT metadata fields, delivery log history, and full Business Action Center with 7 evidence fields and Resolve/Dismiss/Reopen actions.
  11. **Security & Settings**: Business profile, account security & MFA, SMS System Configuration modal (with Test Mode simulation logging to `test_sms_logs`), Private Document Vault, Team & Roles (`owner`, `manager`, `employee`, `accountant`, `staff`) with per-member custom permission overrides, audit logs, workspace export, and password-confirmed account deletion.
- **Separated Demo Workspace**: One-click isolated `DEMO DATA` sandbox with reset and exit controls, permanently blocked from real SMS transmission and isolated from live business data.

---

## Folder Structure

```text
.
├── docs/
│   ├── API.md                              # Complete REST API reference
│   └── RLS_AND_SECURITY.md                 # PostgreSQL RLS policies & security checklist
├── server/
│   ├── app.ts                              # Express app wiring, headers, centralized error handler
│   ├── db.ts                               # SQLite schema & startup migrations (local runtime)
│   ├── middleware.ts                       # Session auth, CSRF guard, RBAC permission checks, audit log
│   ├── security.ts                         # Password hashing (scrypt), TOTP MFA, role/permission matrix
│   ├── securityControls.ts                 # Rate limiters, CORS guard, spreadsheet formula sanitization
│   ├── routes/
│   │   ├── auth.ts                         # Registration, email verify, login, password reset, MFA, sessions
│   │   ├── commerce.ts                     # Customers, Inventory, Sales & Returns
│   │   ├── demo.ts                         # Isolated Demo Workspace enter/exit/reset
│   │   ├── files.ts                        # Private Document Vault upload/download/delete
│   │   ├── finance.ts                      # Receivables, Payments, Expenses, Billing & Invoices
│   │   ├── imports.ts                      # CSV/XLSX staging, validation, cleaning & confirmation
│   │   ├── intelligence.ts                 # Overview, Action Center, Analytics, Reports, Notifications, Settings
│   │   └── reminders.ts                    # SMS payment reminders, test_sms_logs & Global Search
│   └── services/
│       ├── actionCenter.ts                 # 7-field Business Action Center evaluator
│       ├── alerts.ts                       # Operational alerts evaluator
│       └── smsReminders.ts                 # Server-side SMS gateway adapter (Test/Demo Mode default)
├── src/
│   ├── App.tsx                             # Lazy-loaded routes, Auth & Permission guards, ErrorBoundary
│   ├── components/                         # WorkspaceLayout, ActionCenterPanel, ErrorBoundary, FolioLogo, UI kit
│   ├── context/AuthContext.tsx             # Session context & permission helpers
│   ├── lib/                                # api.ts, hooks.ts (debounce/online), types.ts
│   └── pages/
│       ├── AuthPage.tsx                    # Login-first authentication suite
│       └── departments/                    # 11 department views
├── supabase/migrations/
│   ├── 001_initial_schema.sql              # Core schema + tenant RLS policies
│   ├── 002_part2_reminders_files_rbac.sql  # Reminders, private files, profiles & RBAC tables
│   └── 003_part3_imports_actions_demo_rbac.sql # Imports, action center, demo isolation, test_sms_logs, employee role
├── tests/
│   ├── security.test.ts                    # 17 mandatory security & tenant isolation tests
│   └── functional-business.test.ts         # 8 functional & business logic verification tests
├── server.ts                               # Unified Express + Vite (dev) / static dist (prod) entrypoint
├── .env.example                            # Safe environment variable template (no secrets)
└── package.json
```

---

## Installation & Local Development

### Prerequisites

- Node.js 22+ (uses built-in `node:sqlite` for zero-cost local persistence)
- npm 10+

### Setup

```bash
# 1. Install dependencies
npm install

# 2. Copy the environment template (never commit .env with real credentials)
cp .env.example .env

# 3. Start the unified development server (Express API + Vite frontend on port 3000)
npm run dev
```

Open `http://localhost:3000` in your browser. Register a new account — when SMTP is not configured, Folio surfaces a local verification preview code so you can test the complete verified sign-in workflow immediately at ₹0 cost.

---

## Environment Variables

All credentials and sensitive keys are strictly server-side (`process.env`). Never prefix private secrets with `VITE_` or place them in frontend code.

### Required for Supabase Integration (2 variables)

| Variable | Side | Reason |
| --- | --- | --- |
| `SUPABASE_URL` | Server-side | Identifies your existing Folio Supabase project API endpoint (`https://<project-ref>.supabase.co`). |
| `SUPABASE_SERVICE_ROLE_KEY` | Server-side **only** | Authenticates the Express backend with Supabase for PostgreSQL connectivity checks and private Supabase Storage bucket operations without exposing secrets to the browser. |

### Optional Variables

| Variable | Default / Fallback | Reason |
| --- | --- | --- |
| `SUPABASE_ANON_KEY` | Optional | Only required if enabling direct user-JWT / client-side Supabase Auth flows later. |
| `SUPABASE_STORAGE_BUCKET` | `folio-private-files` | Overrides the private Supabase Storage bucket name used for Private Document Vault uploads. |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` | Local preview mode | Optional until configured; verification codes and password recovery fall back to local preview mode. |
| `SMS_PROVIDER`, `SMS_API_KEY`, `SMS_SENDER_ID`, `SMS_DLT_ENTITY_ID`, `SMS_DLT_TEMPLATE_ID`, `SMS_LIVE_APPROVED` | Test/Demo Mode (`false`) | Optional paid service; reminders remain strictly in Test/Demo Mode (0 live credits) until configured and explicitly approved (`SMS_LIVE_APPROVED="true"`). |
| `PORT`, `APP_URL` | `3000` / host-injected | Server listening port and public origin for strict CORS/CSRF validation. |
| `FOLIO_DB_PATH`, `FOLIO_PRIVATE_STORAGE` | `./data/folio.db` / `./data/private_uploads` | Local fallback only — **not required** when Supabase is configured as primary database/storage. |

---

## Testing & Verification

```bash
# Run all automated tests (17 Security + 8 Functional & Business Logic tests)
npm test

# Run security acceptance suite only
npm run test:security

# TypeScript static type check
npm run lint

# Production Vite frontend build
npm run build
```

---

## Database, Migrations & RLS

- **Local Preview Runtime**: Runs on Node's built-in SQLite (`server/db.ts`) with full foreign key enforcement, `CHECK` constraints, transactional writes, and server-side tenant filtering on every query.
- **Supabase / PostgreSQL Migration Path**: Three ordered SQL migrations are provided under `supabase/migrations/`:
  1. `001_initial_schema.sql`
  2. `002_part2_reminders_files_rbac.sql`
  3. `003_part3_imports_actions_demo_rbac.sql`
- See `docs/RLS_AND_SECURITY.md` for full Row Level Security policy details and the pre-production security checklist.
- See `docs/API.md` for complete REST API documentation.

---

## Deployment Instructions (Manual — Do Not Auto-Deploy)

Folio is **not** deployed automatically. When you are ready to deploy with explicit approval:

1. **Provision Database & Storage** (e.g., Supabase free tier):
   - Apply `supabase/migrations/001_initial_schema.sql`, `002_part2_reminders_files_rbac.sql`, and `003_part3_imports_actions_demo_rbac.sql` in order.
   - Verify RLS is enabled on every tenant table and configure a private storage bucket for uploaded files.
   - Adapt the server data access layer (`server/db.ts`) from local SQLite to your PostgreSQL connection pool (`DATABASE_URL` / Supabase Postgres) before multi-instance scaling.
2. **Configure Server Secrets** in your hosting environment (never in Git):
   - Set `APP_URL`, `SMTP_*` (transactional email), and (only when approved and funded) `SMS_*` + `SMS_LIVE_APPROVED="true"`.
3. **Build & Start**:
   ```bash
   npm ci
   npm run build
   NODE_ENV=production npm start
   ```
   `server.ts` automatically serves the compiled `dist/` frontend alongside `/api/*` on `PORT` (default `3000`).
4. **Pre-Launch Verification**:
   - Run `npm test` and `npm run lint`.
   - Perform an independent security review, configure automated database backups, and verify HTTPS + custom domain headers.

---

## Known Limitations

1. **Local SQLite Runtime vs. PostgreSQL**: The active preview server persists to local SQLite (`./data/folio.db`). Although PostgreSQL + RLS migrations (`001`–`003`) are written and maintained in `supabase/migrations/`, migrating to a live hosted Supabase/PostgreSQL backend requires wiring a PostgreSQL driver/adapter in `server/db.ts`.
2. **SMS Delivery (Test/Demo Mode)**: No live SMS provider is active. Payment reminders and the Settings SMS Configuration tester operate strictly in Test/Demo Mode (logging to `sms_delivery_logs` and `test_sms_logs` with zero credits consumed). Connecting a live carrier (e.g., MSG91, Twilio, Gupshup) requires an external account, TRAI/DLT registration in India, and implementing the HTTP call inside `server/services/smsReminders.ts`.
3. **Email Delivery (Local Preview Mode)**: Without `SMTP_*` credentials, verification codes and password recovery tokens are returned in local preview payloads instead of being sent via email.
4. **Rate Limiter Storage**: API rate limiting (`server/securityControls.ts`) uses an in-memory map suitable for single-instance deployment; multi-instance production deployments should back rate limiting with Redis or an API gateway.
5. **Spreadsheet Parser Dependency (`xlsx@0.18.5`)**: `bun audit` flags two advisories in the public npm release `xlsx@0.18.5` (SheetJS moved newer versions off the public npm registry). Folio mitigates upload risk with a 5 MB file limit, ZIP signature check, `sheetRows` row cap (2,000 rows), and prototype-polluting header stripping, and recommends migrating to an actively maintained npm Excel library (such as `exceljs`) or the official SheetJS tarball prior to high-trust production use.
6. **Responsive & Accessibility Manual Audit**: Automated tests validate API, security, RBAC, import, analytics, and business logic rules; manual visual testing across physical mobile/tablet viewports and screen-reader/keyboard WCAG audits remain recommended prior to launch.
