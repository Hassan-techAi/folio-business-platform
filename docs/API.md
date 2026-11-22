# Folio REST API Reference

Base prefix: `/api`  
Content type: `application/json`

## Authentication & CSRF Rules

- Protected routes require a valid session via either:
  - `Authorization: Bearer <token>` header, **or**
  - `folio_session` `HttpOnly; Secure; SameSite=None; Partitioned` cookie.
- Mutating requests (`POST`, `PUT`, `PATCH`, `DELETE`) authenticated via cookie must include `X-Requested-With: XMLHttpRequest` or a matching trusted `Origin` header.
- All tenant queries are strictly scoped server-side to `req.auth.businessId`. Cross-tenant IDs return `404` or `403`.

---

## 1. Health

| Method | Endpoint | Auth | Description |
| --- | --- | --- | --- |
| `GET` | `/api/health` | Public | Returns `{ "status": "ok", "product": "Folio" }`. |

## 2. Authentication & Sessions (`/api/auth`)

| Method | Endpoint | Auth | Description |
| --- | --- | --- | --- |
| `POST` | `/api/auth/register` | Public (Rate-limited) | Creates user + private business workspace + 6-digit email verification code. Rejects duplicate emails (`409`). |
| `POST` | `/api/auth/verify-email` | Public (Rate-limited) | Verifies email address using the 6-digit code. |
| `POST` | `/api/auth/resend-verification` | Public | Issues a fresh 6-digit verification code for unverified accounts. |
| `POST` | `/api/auth/login` | Public (Rate-limited) | Authenticates verified user (with optional TOTP `mfaCode`), sets `HttpOnly; Secure; SameSite=None; Partitioned` cookie, and returns session token, user permissions, and business profile. |
| `POST` | `/api/auth/forgot-password` | Public (Rate-limited) | Issues a single-use password recovery token (non-enumerating response). |
| `POST` | `/api/auth/reset-password` | Public (Rate-limited) | Updates password with recovery token and revokes all active sessions. |
| `GET` | `/api/auth/me` | Required | Returns current user, effective permissions, and active business workspace (`isDemo`). |
| `POST` | `/api/auth/logout` | Required | Revokes current session and clears session cookie. |
| `POST` | `/api/auth/logout-all` | Required | Revokes all active sessions for the current user. |
| `GET` | `/api/auth/sessions` | Required | Lists active sessions for the signed-in user. |
| `DELETE` | `/api/auth/sessions/:id` | Required | Revokes a specific session belonging to the signed-in user. |
| `POST` | `/api/auth/change-password` | Required | Verifies current password, updates hash, and optionally revokes other sessions. |
| `POST` | `/api/auth/mfa/setup` | Required | Generates a Base32 TOTP secret and `otpauth://` URI. |
| `POST` | `/api/auth/mfa/enable` | Required | Verifies a 6-digit TOTP code and enables MFA. |
| `POST` | `/api/auth/mfa/disable` | Required | Verifies password and disables MFA. |

## 3. Overview & Business Action Center

| Method | Endpoint | Permission | Description |
| --- | --- | --- | --- |
| `GET` | `/api/overview?range=30d&from=&to=` | Authenticated | Returns period KPIs (financial KPIs masked to `null` when lacking `view_finance`), low-stock products, overdue receivables, recent sales, trends, unread alerts, and open action items. |
| `GET` | `/api/actions?status=all\|open\|resolved\|dismissed` | Authenticated | Evaluates and returns Business Action Center items with all 7 evidence fields (filtered by `view_finance`). |
| `PATCH` | `/api/actions/:id` | Authenticated | Marks an action item as `open`, `resolved`, or `dismissed`. |

## 4. Customers, Inventory & Sales

| Method | Endpoint | Permission | Description |
| --- | --- | --- | --- |
| `GET` | `/api/customers?search=&filter=` | `view_customers` | Lists customers with aggregated purchase totals, payment totals, and outstanding balances. |
| `POST` | `/api/customers` | `manage_customers` | Creates a customer with SMS consent / opt-out preferences. |
| `GET` | `/api/customers/:id` | `view_customers` | Returns customer profile, sales, payments, and receivables. |
| `PUT` | `/api/customers/:id` | `manage_customers` | Updates customer details; revoking consent or opting out immediately cancels scheduled reminders. |
| `GET` | `/api/inventory/products?search=&category=` | Authenticated | Lists products for the active workspace. |
| `POST` | `/api/inventory/products` | `manage_inventory` | Creates a product (unique SKU per workspace) and opening stock movement. |
| `PUT` | `/api/inventory/products/:id` | `manage_inventory` | Updates product metadata, pricing, and minimum stock threshold. |
| `POST` | `/api/inventory/adjust` | `manage_inventory` | Records `in`, `out`, or `adjustment` stock movement (prevents negative stock). |
| `GET` | `/api/inventory/movements` | Authenticated | Lists stock movement audit history. |
| `GET` | `/api/inventory/insights` | Authenticated | Computes low-stock, slow-moving, and 30-day velocity reorder estimates. |
| `GET` | `/api/sales?search=&from=&to=&status=` | Authenticated | Lists sales transactions. |
| `GET` | `/api/sales/:id` | Authenticated | Returns sale details, line items, and linked payments. |
| `POST` | `/api/sales` | `manage_sales` | Records sale atomically with `idempotencyKey` replay protection, stock deduction, payment ledger inflow, and credit receivable + SMS reminder scheduling. |
| `POST` | `/api/sales/:id/return` | `manage_sales` | Marks sale returned, restores stock, settles linked receivable, records refund outflow, and cancels pending SMS reminders. |

## 5. Accounts, Finance & Billing

| Method | Endpoint | Permission | Description |
| --- | --- | --- | --- |
| `GET` | `/api/finance/receivables` | `view_finance` | Lists customer credit (Udhaar) balances and overdue status. |
| `POST` | `/api/finance/receivables` | `manage_finance` | Creates a customer credit receivable and optionally schedules due-date SMS reminders. |
| `POST` | `/api/finance/receivables/:id/pay` | `manage_finance` | Records partial or full customer payment; auto-cancels future reminders when remaining balance reaches `0`. |
| `GET` | `/api/finance/payments?direction=` | `view_finance` | Lists unified inflow/outflow payment ledger. |
| `POST` | `/api/finance/payments` | `manage_finance` | Records a direct payment inflow or outflow. |
| `GET` | `/api/finance/expenses` | `view_finance` | Lists expenses with daily and monthly totals. |
| `POST` | `/api/finance/expenses` | `manage_finance` | Records an operating expense and corresponding payment outflow. |
| `DELETE` | `/api/finance/expenses/:id` | `manage_finance` | Deletes an expense within the tenant workspace. |
| `GET` | `/api/finance/summary?from=&to=` | `view_finance` | Returns cash flow summary and profit/COGS availability separately. |
| `GET` | `/api/billing/invoices` | Authenticated | Lists invoices. |
| `GET` | `/api/billing/invoices/:id` | Authenticated | Returns full invoice with items, business details, and payments. |
| `POST` | `/api/billing/invoices` | `manage_billing` | Creates numbered invoice with tax/discount calculation. |
| `POST` | `/api/billing/invoices/:id/pay` | `manage_billing` | Records payment against an invoice. |

## 6. Analytics, Reports & Data Import

| Method | Endpoint | Permission | Description |
| --- | --- | --- | --- |
| `GET` | `/api/analytics?range=30d&from=&to=` | `view_analytics` | Returns documented revenue, refund, COGS, gross/net profit, margin, AOV, outstanding balance, product/customer/regional breakdowns, and explicit `Insufficient data` notes when COGS/history is incomplete. |
| `GET` | `/api/reports/:type?from=&to=` | `export_reports` | Generates formula-sanitized report rows (`daily-sales`, `weekly-sales`, `monthly-sales`, `expenses`, `profit`, `customers`, `outstanding`, `inventory`, `stock-movements`, `invoices`). |
| `GET` | `/api/imports` | `manage_imports` | Lists import staging history and field specifications. |
| `POST` | `/api/imports/upload-preview` | `manage_imports` | Validates CSV/XLSX signature & size (<= 5 MB), stores raw staging payload in `data_imports`, detects columns, and suggests field mappings. |
| `POST` | `/api/imports/:id/validate` | `manage_imports` | Validates mapped rows for missing values, existing/in-file duplicates, invalid dates, and invalid numbers. |
| `POST` | `/api/imports/:id/confirm` | `manage_imports` | Transactionally inserts cleaned valid rows into live records without overwriting existing business data. |

## 7. Notifications, Reminders & Global Search

| Method | Endpoint | Permission | Description |
| --- | --- | --- | --- |
| `GET` | `/api/notifications` | Authenticated | Returns alerts, user notification preferences, SMS logs, and gateway status. |
| `PATCH` | `/api/notifications/:id/read` | Authenticated | Marks an alert as read. |
| `POST` | `/api/notifications/mark-all-read` | Authenticated | Marks all workspace alerts as read. |
| `PUT` | `/api/notifications/preferences` | Authenticated | Updates per-user alert preferences. |
| `GET` | `/api/reminders` | Authenticated | Lists scheduled/historical SMS payment reminders, delivery logs, and TRAI/DLT settings. |
| `POST` | `/api/reminders/schedule` | `manage_notifications` | Schedules a due-date reminder for an eligible consented receivable (deduplicated). |
| `PATCH` | `/api/reminders/:id` | `manage_notifications` | Pauses, resumes, or cancels a reminder. |
| `POST` | `/api/reminders/process-due` | `manage_notifications` | Runs due-date reminder processor (strictly Test/Demo Mode unless live carrier approved; permanently Test Mode in Demo Workspaces). |
| `PUT` | `/api/reminders/config` | `manage_settings` | Saves Sender ID, DLT Entity ID, DLT Template ID, and follow-up cadence. |
| `GET` | `/api/reminders/test-sms-logs` | Authenticated | Returns SMS gateway status and `test_sms_logs` simulation history. |
| `POST` | `/api/reminders/test-sms` | `manage_settings` | Simulates sending a payment reminder to the owner's mobile number, logging to `test_sms_logs` with `liveCreditsUsed: 0`. |
| `GET` | `/api/search?q=` | Authenticated | Tenant-scoped global search filtered by caller's RBAC permissions. |

## 8. Settings, Private Files & Demo Workspace

| Method | Endpoint | Permission | Description |
| --- | --- | --- | --- |
| `PUT` | `/api/settings/business` | `manage_settings` | Updates business profile, currency, tax defaults, and invoice settings. |
| `PUT` | `/api/settings/account` | Authenticated | Updates the signed-in user's full name. |
| `GET` | `/api/settings/team` | Authenticated | Lists workspace members, roles, effective permissions, and available permissions. |
| `POST` | `/api/settings/team` | `manage_team` | Creates a workspace team member (`manager`, `employee`, `accountant`, `staff`) with optional `customPermissions`. |
| `PUT` | `/api/settings/team/:memberId` | `manage_team` | Updates member role, active/disabled status, or custom assigned permissions. |
| `GET` | `/api/settings/audit` | Authenticated | Lists workspace security and activity audit logs. |
| `GET` | `/api/settings/export` | `export_reports` | Exports complete tenant business records as JSON. |
| `DELETE` | `/api/settings/account` | Authenticated | Password-confirmed account (and owned workspace) deletion with immediate cookie/session revocation. |
| `GET` | `/api/files` | Authenticated | Lists private uploaded documents for the tenant. |
| `POST` | `/api/files/upload` | `manage_files` | Validates MIME, extension, magic bytes, and <= 5 MB size; stores file inside tenant-isolated private directory. |
| `GET` | `/api/files/:id/download` | Authenticated | Streams tenant-owned private file with strict path boundary verification and `nosniff`. |
| `DELETE` | `/api/files/:id` | `manage_files` | Soft-deletes metadata and removes stored file payload. |
| `POST` | `/api/demo/enter` | Authenticated | Provisions/switches session to the user's isolated `DEMO DATA` workspace. |
| `POST` | `/api/demo/exit` | Authenticated | Switches session back to the user's live business workspace. |
| `POST` | `/api/demo/reset` | Authenticated | Resets sample records strictly inside a Demo Workspace (`400` on live workspaces). |
