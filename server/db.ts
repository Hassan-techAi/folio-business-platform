import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const dbPath = path.resolve(process.cwd(), process.env.FOLIO_DB_PATH || './data/folio.db');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

export const db = new DatabaseSync(dbPath);

db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');
db.exec('PRAGMA busy_timeout = 5000;');

function ensureColumn(table: string, column: string, definition: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

export function initializeDatabase(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS businesses (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      business_type TEXT NOT NULL,
      country TEXT NOT NULL,
      currency TEXT NOT NULL DEFAULT 'USD',
      timezone TEXT NOT NULL DEFAULT 'UTC',
      date_format TEXT NOT NULL DEFAULT 'YYYY-MM-DD',
      address TEXT NOT NULL DEFAULT '',
      phone TEXT NOT NULL DEFAULT '',
      email TEXT NOT NULL DEFAULT '',
      tax_label TEXT NOT NULL DEFAULT 'Tax',
      tax_rate_percent REAL NOT NULL DEFAULT 0,
      invoice_prefix TEXT NOT NULL DEFAULT 'INV',
      invoice_footer TEXT NOT NULL DEFAULT '',
      sms_sender_id TEXT NOT NULL DEFAULT '',
      dlt_entity_id TEXT NOT NULL DEFAULT '',
      dlt_template_id TEXT NOT NULL DEFAULT '',
      reminder_followup_days INTEGER NOT NULL DEFAULT 3,
      reminder_max_followups INTEGER NOT NULL DEFAULT 3,
      is_demo INTEGER NOT NULL DEFAULT 0,
      demo_parent_business_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL,
      password_salt TEXT NOT NULL,
      full_name TEXT NOT NULL,
      email_verified INTEGER NOT NULL DEFAULT 0,
      mfa_enabled INTEGER NOT NULL DEFAULT 0,
      mfa_secret TEXT,
      terms_accepted_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS profiles (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      full_name TEXT NOT NULL,
      phone TEXT NOT NULL DEFAULT '',
      job_title TEXT NOT NULL DEFAULT '',
      locale TEXT NOT NULL DEFAULT 'en',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS roles (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      description TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS permissions (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      description TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS role_permissions (
      role_id TEXT NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
      permission_id TEXT NOT NULL REFERENCES permissions(id) ON DELETE CASCADE,
      PRIMARY KEY (role_id, permission_id)
    );

    CREATE TABLE IF NOT EXISTS business_members (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK (role IN ('owner', 'manager', 'employee', 'accountant', 'staff')),
      custom_permissions TEXT,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
      created_at TEXT NOT NULL,
      UNIQUE (business_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      user_agent TEXT NOT NULL DEFAULT '',
      ip_address TEXT NOT NULL DEFAULT '',
      remember_me INTEGER NOT NULL DEFAULT 0,
      expires_at TEXT NOT NULL,
      revoked_at TEXT,
      created_at TEXT NOT NULL,
      last_active_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS email_verifications (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      code_hash TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS password_resets (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS customers (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      phone TEXT NOT NULL,
      phone_verified INTEGER NOT NULL DEFAULT 0,
      sms_consent INTEGER NOT NULL DEFAULT 0,
      sms_consent_updated_at TEXT,
      sms_opted_out INTEGER NOT NULL DEFAULT 0,
      email TEXT NOT NULL DEFAULT '',
      address TEXT NOT NULL DEFAULT '',
      region TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS products (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      sku TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'General',
      purchase_cost REAL,
      selling_price REAL NOT NULL CHECK (selling_price >= 0),
      current_stock INTEGER NOT NULL DEFAULT 0 CHECK (current_stock >= 0),
      min_stock_level INTEGER NOT NULL DEFAULT 5 CHECK (min_stock_level >= 0),
      track_stock INTEGER NOT NULL DEFAULT 1,
      unit TEXT NOT NULL DEFAULT 'pcs',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (business_id, sku)
    );

    CREATE TABLE IF NOT EXISTS stock_movements (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
      movement_type TEXT NOT NULL CHECK (movement_type IN ('in', 'out', 'adjustment', 'sale', 'return')),
      quantity_delta INTEGER NOT NULL,
      balance_after INTEGER NOT NULL CHECK (balance_after >= 0),
      reference_type TEXT NOT NULL DEFAULT '',
      reference_id TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '',
      performed_by TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      created_at TEXT NOT NULL
    );

    CREATE VIEW IF NOT EXISTS inventory_movements AS SELECT * FROM stock_movements;

    CREATE TABLE IF NOT EXISTS sales (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      sale_number TEXT NOT NULL,
      idempotency_key TEXT,
      customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL,
      sale_date TEXT NOT NULL,
      subtotal REAL NOT NULL,
      discount_amount REAL NOT NULL DEFAULT 0,
      tax_amount REAL NOT NULL DEFAULT 0,
      total_amount REAL NOT NULL,
      amount_paid REAL NOT NULL DEFAULT 0,
      payment_method TEXT NOT NULL,
      payment_status TEXT NOT NULL CHECK (payment_status IN ('paid', 'partial', 'unpaid')),
      status TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('completed', 'returned', 'partially_returned')),
      notes TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      created_at TEXT NOT NULL,
      UNIQUE (business_id, sale_number)
    );

    CREATE TABLE IF NOT EXISTS sale_items (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      sale_id TEXT NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
      product_id TEXT REFERENCES products(id) ON DELETE SET NULL,
      description TEXT NOT NULL,
      quantity INTEGER NOT NULL CHECK (quantity > 0),
      unit_price REAL NOT NULL,
      unit_cost REAL,
      discount_amount REAL NOT NULL DEFAULT 0,
      line_total REAL NOT NULL
    );

    CREATE TABLE IF NOT EXISTS receivables (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      sale_id TEXT REFERENCES sales(id) ON DELETE SET NULL,
      original_amount REAL NOT NULL CHECK (original_amount > 0),
      amount_paid REAL NOT NULL DEFAULT 0 CHECK (amount_paid >= 0),
      due_date TEXT NOT NULL,
      sms_reminder_enabled INTEGER NOT NULL DEFAULT 0,
      reminder_paused INTEGER NOT NULL DEFAULT 0,
      followup_interval_days INTEGER NOT NULL DEFAULT 3,
      max_followups INTEGER NOT NULL DEFAULT 3,
      notes TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS expenses (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      category TEXT NOT NULL,
      amount REAL NOT NULL CHECK (amount > 0),
      expense_date TEXT NOT NULL,
      payment_method TEXT NOT NULL,
      vendor TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      recorded_by TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS invoices (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      invoice_number TEXT NOT NULL,
      customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL,
      sale_id TEXT REFERENCES sales(id) ON DELETE SET NULL,
      invoice_date TEXT NOT NULL,
      due_date TEXT NOT NULL,
      subtotal REAL NOT NULL,
      discount_amount REAL NOT NULL DEFAULT 0,
      tax_label TEXT NOT NULL DEFAULT 'Tax',
      tax_rate REAL NOT NULL DEFAULT 0,
      tax_amount REAL NOT NULL DEFAULT 0,
      total_amount REAL NOT NULL,
      amount_paid REAL NOT NULL DEFAULT 0,
      payment_status TEXT NOT NULL CHECK (payment_status IN ('paid', 'partial', 'unpaid')),
      notes TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      created_at TEXT NOT NULL,
      UNIQUE (business_id, invoice_number)
    );

    CREATE TABLE IF NOT EXISTS invoice_items (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
      product_id TEXT REFERENCES products(id) ON DELETE SET NULL,
      description TEXT NOT NULL,
      quantity INTEGER NOT NULL CHECK (quantity > 0),
      unit_price REAL NOT NULL,
      line_total REAL NOT NULL
    );

    CREATE TABLE IF NOT EXISTS payments (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      direction TEXT NOT NULL CHECK (direction IN ('inflow', 'outflow')),
      customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL,
      sale_id TEXT REFERENCES sales(id) ON DELETE SET NULL,
      receivable_id TEXT REFERENCES receivables(id) ON DELETE SET NULL,
      invoice_id TEXT REFERENCES invoices(id) ON DELETE SET NULL,
      expense_id TEXT REFERENCES expenses(id) ON DELETE SET NULL,
      amount REAL NOT NULL CHECK (amount > 0),
      payment_method TEXT NOT NULL,
      payment_date TEXT NOT NULL,
      reference_number TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      recorded_by TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      type TEXT NOT NULL CHECK (type IN ('payment_reminder', 'overdue_payment', 'low_stock', 'sales_alert', 'unusual_expense', 'system')),
      severity TEXT NOT NULL CHECK (severity IN ('info', 'warning', 'critical')),
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      entity_type TEXT NOT NULL DEFAULT '',
      entity_id TEXT NOT NULL DEFAULT '',
      dedupe_key TEXT NOT NULL,
      is_read INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      UNIQUE (business_id, dedupe_key)
    );

    CREATE TABLE IF NOT EXISTS notification_preferences (
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      overdue_alerts INTEGER NOT NULL DEFAULT 1,
      low_stock_alerts INTEGER NOT NULL DEFAULT 1,
      sales_alerts INTEGER NOT NULL DEFAULT 1,
      unusual_expense_alerts INTEGER NOT NULL DEFAULT 1,
      payment_reminders INTEGER NOT NULL DEFAULT 1,
      sms_enabled INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (business_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS user_preferences (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      sidebar_collapsed INTEGER NOT NULL DEFAULT 0,
      default_date_range TEXT NOT NULL DEFAULT '30d',
      updated_at TEXT NOT NULL,
      PRIMARY KEY (user_id, business_id)
    );

    CREATE TABLE IF NOT EXISTS sms_reminders (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      receivable_id TEXT NOT NULL REFERENCES receivables(id) ON DELETE CASCADE,
      phone TEXT NOT NULL,
      scheduled_date TEXT NOT NULL,
      reminder_type TEXT NOT NULL CHECK (reminder_type IN ('due_date', 'followup', 'manual')),
      followup_number INTEGER NOT NULL DEFAULT 0,
      dlt_template_id TEXT NOT NULL DEFAULT '',
      message_body TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('scheduled', 'paused', 'sent', 'test_mode', 'cancelled', 'failed')),
      retry_count INTEGER NOT NULL DEFAULT 0,
      max_retries INTEGER NOT NULL DEFAULT 3,
      dedupe_key TEXT NOT NULL,
      cancelled_reason TEXT NOT NULL DEFAULT '',
      last_attempt_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (business_id, dedupe_key)
    );

    CREATE TABLE IF NOT EXISTS sms_delivery_logs (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      reminder_id TEXT REFERENCES sms_reminders(id) ON DELETE SET NULL,
      customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL,
      phone TEXT NOT NULL,
      message TEXT NOT NULL,
      provider TEXT NOT NULL DEFAULT 'test_demo_adapter',
      mode TEXT NOT NULL DEFAULT 'test_demo' CHECK (mode IN ('test_demo', 'live')),
      sender_id TEXT NOT NULL DEFAULT '',
      dlt_template_id TEXT NOT NULL DEFAULT '',
      provider_message_id TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK (status IN ('queued', 'sent', 'delivered', 'failed', 'test_mode_logged', 'not_configured')),
      error_message TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sms_logs (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL,
      phone TEXT NOT NULL,
      message TEXT NOT NULL,
      provider TEXT NOT NULL DEFAULT 'unconfigured',
      status TEXT NOT NULL CHECK (status IN ('not_configured', 'queued', 'sent', 'failed')),
      error_message TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS uploaded_files (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      uploaded_by TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      original_name TEXT NOT NULL,
      stored_name TEXT NOT NULL UNIQUE,
      mime_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
      sha256_hash TEXT NOT NULL,
      entity_type TEXT NOT NULL DEFAULT 'general',
      entity_id TEXT NOT NULL DEFAULT '',
      deleted_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS test_sms_logs (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      phone TEXT NOT NULL,
      message TEXT NOT NULL,
      gateway_status TEXT NOT NULL DEFAULT 'not_configured',
      mode TEXT NOT NULL DEFAULT 'test_mode',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS data_imports (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      uploaded_by TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      file_name TEXT NOT NULL,
      file_type TEXT NOT NULL CHECK (file_type IN ('csv', 'xlsx')),
      target_entity TEXT NOT NULL CHECK (target_entity IN ('customers', 'products', 'expenses', 'sales')),
      status TEXT NOT NULL CHECK (status IN ('previewed', 'validated', 'confirmed', 'cancelled')),
      total_rows INTEGER NOT NULL DEFAULT 0,
      valid_rows INTEGER NOT NULL DEFAULT 0,
      imported_rows INTEGER NOT NULL DEFAULT 0,
      duplicate_rows INTEGER NOT NULL DEFAULT 0,
      skipped_rows INTEGER NOT NULL DEFAULT 0,
      invalid_rows INTEGER NOT NULL DEFAULT 0,
      column_mapping TEXT NOT NULL DEFAULT '{}',
      cleaning_options TEXT NOT NULL DEFAULT '{}',
      raw_payload_json TEXT NOT NULL DEFAULT '[]',
      validation_summary_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      confirmed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS business_actions (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      action_key TEXT NOT NULL,
      category TEXT NOT NULL CHECK (category IN ('sales_decline', 'overdue_payment', 'low_stock', 'expense_spike', 'outstanding_balance')),
      severity TEXT NOT NULL CHECK (severity IN ('info', 'warning', 'critical')),
      title TEXT NOT NULL,
      what_happened TEXT NOT NULL,
      supporting_metric TEXT NOT NULL,
      date_range TEXT NOT NULL,
      supporting_records_json TEXT NOT NULL DEFAULT '[]',
      why_it_matters TEXT NOT NULL,
      suggested_action TEXT NOT NULL,
      data_limitations TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
      resolved_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      resolved_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (business_id, action_key)
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      action TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL DEFAULT '',
      details TEXT NOT NULL DEFAULT '{}',
      ip_address TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_sales_business_date ON sales(business_id, sale_date);
    CREATE INDEX IF NOT EXISTS idx_customers_business ON customers(business_id);
    CREATE INDEX IF NOT EXISTS idx_products_business ON products(business_id);
    CREATE INDEX IF NOT EXISTS idx_payments_business_date ON payments(business_id, payment_date);
    CREATE INDEX IF NOT EXISTS idx_expenses_business_date ON expenses(business_id, expense_date);
    CREATE INDEX IF NOT EXISTS idx_receivables_business ON receivables(business_id, due_date);
    CREATE INDEX IF NOT EXISTS idx_notifications_business ON notifications(business_id, is_read);
    CREATE INDEX IF NOT EXISTS idx_sms_reminders_schedule ON sms_reminders(business_id, status, scheduled_date);
    CREATE INDEX IF NOT EXISTS idx_sms_delivery_logs_biz ON sms_delivery_logs(business_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_test_sms_logs_biz ON test_sms_logs(business_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_data_imports_biz ON data_imports(business_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_business_actions_biz ON business_actions(business_id, status, updated_at);
    CREATE INDEX IF NOT EXISTS idx_uploaded_files_biz ON uploaded_files(business_id, deleted_at);
    CREATE INDEX IF NOT EXISTS idx_audit_business ON audit_logs(business_id, created_at);
  `);

  // Safe non-destructive schema upgrades for existing Part 1 databases
  ensureColumn('businesses', 'sms_sender_id', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('businesses', 'dlt_entity_id', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('businesses', 'dlt_template_id', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('businesses', 'reminder_followup_days', 'INTEGER NOT NULL DEFAULT 3');
  ensureColumn('businesses', 'reminder_max_followups', 'INTEGER NOT NULL DEFAULT 3');

  ensureColumn('customers', 'sms_consent', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('customers', 'sms_consent_updated_at', 'TEXT');
  ensureColumn('customers', 'sms_opted_out', 'INTEGER NOT NULL DEFAULT 0');

  ensureColumn('sales', 'idempotency_key', 'TEXT');
  db.exec(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_sales_idempotency ON sales(business_id, idempotency_key) WHERE idempotency_key IS NOT NULL;'
  );

  ensureColumn('receivables', 'sms_reminder_enabled', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('receivables', 'reminder_paused', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('receivables', 'followup_interval_days', 'INTEGER NOT NULL DEFAULT 3');
  ensureColumn('receivables', 'max_followups', 'INTEGER NOT NULL DEFAULT 3');

  ensureColumn('businesses', 'is_demo', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('businesses', 'demo_parent_business_id', 'TEXT');
  ensureColumn('businesses', 'business_mode', "TEXT NOT NULL DEFAULT 'general'");
  ensureColumn('businesses', 'gstin', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('business_members', 'custom_permissions', 'TEXT');

  ensureColumn('customers', 'gstin', "TEXT NOT NULL DEFAULT ''");

  ensureColumn('products', 'product_type', "TEXT NOT NULL DEFAULT 'general'");
  ensureColumn('products', 'brand', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('products', 'model', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('products', 'variant', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('products', 'ram', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('products', 'storage', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('products', 'color', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('products', 'device_condition', "TEXT NOT NULL DEFAULT 'New'");
  ensureColumn('products', 'stock_location', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('products', 'warranty_months', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('products', 'hsn_code', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('products', 'gst_rate_percent', 'REAL');

  ensureColumn('sales', 'gstin', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('sales', 'invoice_id', 'TEXT');
  ensureColumn('sales', 'exchange_credit', 'REAL NOT NULL DEFAULT 0');
  ensureColumn('sales', 'refund_amount', 'REAL NOT NULL DEFAULT 0');

  ensureColumn('sale_items', 'device_id', 'TEXT');
  ensureColumn('sale_items', 'imei_1', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('sale_items', 'imei_2', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('sale_items', 'serial_number', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('sale_items', 'warranty_months', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('sale_items', 'warranty_expiry_date', 'TEXT');
  ensureColumn('sale_items', 'tax_rate', 'REAL NOT NULL DEFAULT 0');
  ensureColumn('sale_items', 'tax_amount', 'REAL NOT NULL DEFAULT 0');

  ensureColumn('invoices', 'business_gstin', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('invoices', 'customer_gstin', "TEXT NOT NULL DEFAULT ''");

  db.exec(`
    CREATE TABLE IF NOT EXISTS suppliers (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      contact_person TEXT NOT NULL DEFAULT '',
      phone TEXT NOT NULL DEFAULT '',
      email TEXT NOT NULL DEFAULT '',
      gstin TEXT NOT NULL DEFAULT '',
      address TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS purchase_invoices (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      supplier_id TEXT NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
      invoice_number TEXT NOT NULL,
      purchase_date TEXT NOT NULL,
      due_date TEXT,
      subtotal REAL NOT NULL DEFAULT 0,
      tax_amount REAL NOT NULL DEFAULT 0,
      total_amount REAL NOT NULL DEFAULT 0,
      amount_paid REAL NOT NULL DEFAULT 0,
      payment_status TEXT NOT NULL CHECK (payment_status IN ('paid', 'partial', 'unpaid')),
      status TEXT NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'returned', 'partially_returned')),
      notes TEXT NOT NULL DEFAULT '',
      created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (business_id, invoice_number)
    );

    CREATE TABLE IF NOT EXISTS purchase_items (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      purchase_invoice_id TEXT NOT NULL REFERENCES purchase_invoices(id) ON DELETE CASCADE,
      product_id TEXT REFERENCES products(id) ON DELETE SET NULL,
      description TEXT NOT NULL,
      quantity INTEGER NOT NULL CHECK (quantity > 0),
      unit_cost REAL NOT NULL CHECK (unit_cost >= 0),
      line_total REAL NOT NULL,
      imei_list_json TEXT NOT NULL DEFAULT '[]'
    );

    CREATE TABLE IF NOT EXISTS supplier_payments (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      supplier_id TEXT NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
      purchase_invoice_id TEXT REFERENCES purchase_invoices(id) ON DELETE SET NULL,
      amount REAL NOT NULL CHECK (amount > 0),
      payment_method TEXT NOT NULL,
      payment_date TEXT NOT NULL,
      reference_number TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      recorded_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS mobile_devices (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      product_id TEXT REFERENCES products(id) ON DELETE SET NULL,
      supplier_id TEXT REFERENCES suppliers(id) ON DELETE SET NULL,
      purchase_invoice_id TEXT REFERENCES purchase_invoices(id) ON DELETE SET NULL,
      brand TEXT NOT NULL,
      model TEXT NOT NULL,
      variant TEXT NOT NULL DEFAULT '',
      ram TEXT NOT NULL DEFAULT '',
      storage TEXT NOT NULL DEFAULT '',
      color TEXT NOT NULL DEFAULT '',
      condition TEXT NOT NULL DEFAULT 'New' CHECK (condition IN ('New', 'Refurbished', 'Open Box', 'Used')),
      imei_1 TEXT NOT NULL DEFAULT '',
      imei_2 TEXT NOT NULL DEFAULT '',
      serial_number TEXT NOT NULL DEFAULT '',
      purchase_price REAL NOT NULL DEFAULT 0 CHECK (purchase_price >= 0),
      selling_price REAL NOT NULL DEFAULT 0 CHECK (selling_price >= 0),
      stock_location TEXT NOT NULL DEFAULT '',
      warranty_months INTEGER NOT NULL DEFAULT 12 CHECK (warranty_months >= 0),
      warranty_start_date TEXT,
      warranty_expiry_date TEXT,
      status TEXT NOT NULL DEFAULT 'in_stock' CHECK (status IN ('in_stock', 'sold', 'returned', 'exchanged', 'reserved', 'defective')),
      sale_id TEXT REFERENCES sales(id) ON DELETE SET NULL,
      customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL,
      sold_at TEXT,
      notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_mobile_devices_unique_imei1
      ON mobile_devices(business_id, imei_1) WHERE imei_1 <> '';
    CREATE UNIQUE INDEX IF NOT EXISTS idx_mobile_devices_unique_imei2
      ON mobile_devices(business_id, imei_2) WHERE imei_2 <> '';

    CREATE TABLE IF NOT EXISTS repair_jobs (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      ticket_number TEXT NOT NULL,
      customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL,
      customer_name TEXT NOT NULL,
      customer_phone TEXT NOT NULL,
      device_brand TEXT NOT NULL,
      device_model TEXT NOT NULL,
      device_imei TEXT NOT NULL DEFAULT '',
      device_serial TEXT NOT NULL DEFAULT '',
      problem_description TEXT NOT NULL,
      device_condition TEXT NOT NULL DEFAULT '',
      accessories_submitted TEXT NOT NULL DEFAULT '',
      assigned_technician_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      assigned_technician_name TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'diagnosing', 'waiting_for_parts', 'in_progress', 'ready', 'delivered', 'cancelled')),
      parts_cost REAL NOT NULL DEFAULT 0 CHECK (parts_cost >= 0),
      labor_charge REAL NOT NULL DEFAULT 0 CHECK (labor_charge >= 0),
      total_charge REAL NOT NULL DEFAULT 0 CHECK (total_charge >= 0),
      amount_paid REAL NOT NULL DEFAULT 0 CHECK (amount_paid >= 0),
      payment_status TEXT NOT NULL DEFAULT 'unpaid' CHECK (payment_status IN ('paid', 'partial', 'unpaid')),
      estimated_delivery_date TEXT,
      delivered_at TEXT,
      warranty_days INTEGER NOT NULL DEFAULT 30 CHECK (warranty_days >= 0),
      warranty_expiry_date TEXT,
      notes TEXT NOT NULL DEFAULT '',
      created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (business_id, ticket_number)
    );

    CREATE TABLE IF NOT EXISTS repair_status_logs (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      repair_job_id TEXT NOT NULL REFERENCES repair_jobs(id) ON DELETE CASCADE,
      status TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      notified_customer INTEGER NOT NULL DEFAULT 0,
      updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_suppliers_biz ON suppliers(business_id);
    CREATE INDEX IF NOT EXISTS idx_purchase_invoices_biz ON purchase_invoices(business_id, purchase_date);
    CREATE INDEX IF NOT EXISTS idx_supplier_payments_biz ON supplier_payments(business_id, supplier_id);
    CREATE INDEX IF NOT EXISTS idx_mobile_devices_biz ON mobile_devices(business_id, status);
    CREATE INDEX IF NOT EXISTS idx_repair_jobs_biz ON repair_jobs(business_id, status);

    CREATE TABLE IF NOT EXISTS shop_booking_settings (
      business_id TEXT PRIMARY KEY REFERENCES businesses(id) ON DELETE CASCADE,
      public_slug TEXT NOT NULL UNIQUE,
      portal_enabled INTEGER NOT NULL DEFAULT 1,
      slot_duration_minutes INTEGER NOT NULL DEFAULT 30,
      max_concurrent_bookings INTEGER NOT NULL DEFAULT 1,
      working_hours_json TEXT NOT NULL DEFAULT '{"mon":{"open":"10:00","close":"19:00","enabled":true},"tue":{"open":"10:00","close":"19:00","enabled":true},"wed":{"open":"10:00","close":"19:00","enabled":true},"thu":{"open":"10:00","close":"19:00","enabled":true},"fri":{"open":"10:00","close":"19:00","enabled":true},"sat":{"open":"10:00","close":"18:00","enabled":true},"sun":{"open":"11:00","close":"15:00","enabled":false}}',
      blocked_slots_json TEXT NOT NULL DEFAULT '[]',
      contact_phone TEXT NOT NULL DEFAULT '',
      contact_whatsapp TEXT NOT NULL DEFAULT '',
      contact_address TEXT NOT NULL DEFAULT '',
      welcome_message TEXT NOT NULL DEFAULT 'Book a repair, schedule a live video checkup, or track your device status.',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS customer_portal_accounts (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL,
      name TEXT NOT NULL,
      phone TEXT NOT NULL,
      pin_hash TEXT NOT NULL,
      pin_salt TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (business_id, phone)
    );

    CREATE TABLE IF NOT EXISTS service_appointments (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      appointment_code TEXT NOT NULL,
      appointment_type TEXT NOT NULL CHECK (appointment_type IN ('repair', 'video_consultation')),
      portal_account_id TEXT REFERENCES customer_portal_accounts(id) ON DELETE SET NULL,
      customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL,
      customer_name TEXT NOT NULL,
      customer_phone TEXT NOT NULL,
      device_brand TEXT NOT NULL,
      device_model TEXT NOT NULL,
      device_imei TEXT NOT NULL DEFAULT '',
      problem_category TEXT NOT NULL DEFAULT 'Other',
      problem_description TEXT NOT NULL,
      appointment_date TEXT NOT NULL,
      time_slot TEXT NOT NULL,
      duration_minutes INTEGER NOT NULL DEFAULT 30,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'rescheduled', 'in_progress', 'completed', 'cancelled', 'rejected')),
      assigned_technician_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      assigned_technician_name TEXT NOT NULL DEFAULT '',
      attachment_file_ids_json TEXT NOT NULL DEFAULT '[]',
      diagnosis_notes TEXT NOT NULL DEFAULT '',
      estimated_cost REAL NOT NULL DEFAULT 0 CHECK (estimated_cost >= 0),
      estimate_status TEXT NOT NULL DEFAULT 'none' CHECK (estimate_status IN ('none', 'pending_approval', 'approved', 'rejected')),
      estimate_responded_at TEXT,
      recommendation TEXT NOT NULL DEFAULT '' CHECK (recommendation IN ('', 'home_troubleshooting', 'physical_shop_repair')),
      converted_repair_job_id TEXT REFERENCES repair_jobs(id) ON DELETE SET NULL,
      meeting_room_id TEXT NOT NULL DEFAULT '',
      meeting_access_hash TEXT NOT NULL DEFAULT '',
      recording_consent INTEGER NOT NULL DEFAULT 0,
      customer_notes TEXT NOT NULL DEFAULT '',
      owner_notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (business_id, appointment_code)
    );

    CREATE TABLE IF NOT EXISTS video_call_messages (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      appointment_id TEXT NOT NULL REFERENCES service_appointments(id) ON DELETE CASCADE,
      sender_role TEXT NOT NULL CHECK (sender_role IN ('customer', 'technician')),
      sender_name TEXT NOT NULL,
      message TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS backup_logs (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      action TEXT NOT NULL CHECK (action IN ('export', 'restore')),
      status TEXT NOT NULL CHECK (status IN ('completed', 'failed')),
      record_counts_json TEXT NOT NULL DEFAULT '{}',
      checksum TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      performed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_customer_portal_accounts_biz ON customer_portal_accounts(business_id, phone);
    CREATE INDEX IF NOT EXISTS idx_service_appointments_biz_slot ON service_appointments(business_id, appointment_date, time_slot);
    CREATE INDEX IF NOT EXISTS idx_service_appointments_biz_status ON service_appointments(business_id, status, appointment_date);
    CREATE INDEX IF NOT EXISTS idx_video_call_messages_appt ON video_call_messages(business_id, appointment_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_backup_logs_biz ON backup_logs(business_id, created_at);
  `);

  // Non-destructive upgrades for advanced Customer, Product & 8-stage Repair fields
  ensureColumn('customers', 'segment', "TEXT NOT NULL DEFAULT 'Regular'");
  ensureColumn('customers', 'loyalty_points', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('customers', 'communication_pref', "TEXT NOT NULL DEFAULT 'sms'");
  ensureColumn('customers', 'feedback_rating', 'INTEGER');
  ensureColumn('customers', 'feedback_notes', "TEXT NOT NULL DEFAULT ''");

  ensureColumn('products', 'expiry_date', 'TEXT');

  ensureColumn('repair_jobs', 'appointment_id', 'TEXT');
  ensureColumn('repair_jobs', 'problem_category', "TEXT NOT NULL DEFAULT 'Other'");
  ensureColumn('repair_jobs', 'diagnosis', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('repair_jobs', 'estimated_cost', 'REAL NOT NULL DEFAULT 0');
  ensureColumn('repair_jobs', 'estimate_status', "TEXT NOT NULL DEFAULT 'none'");
  ensureColumn('repair_jobs', 'estimate_approved_at', 'TEXT');
  ensureColumn('repair_jobs', 'parts_used_json', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn('repair_jobs', 'attachment_file_ids_json', "TEXT NOT NULL DEFAULT '[]'");

  // Upgrade legacy repair_jobs status CHECK to include 'appointment_booked'
  const rjSql = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'repair_jobs'")
    .get() as { sql?: string } | undefined;
  if (rjSql?.sql && !rjSql.sql.includes("'appointment_booked'")) {
    db.exec('PRAGMA foreign_keys = OFF;');
    try {
      db.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE repair_jobs_new (
          id TEXT PRIMARY KEY,
          business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
          ticket_number TEXT NOT NULL,
          customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL,
          customer_name TEXT NOT NULL,
          customer_phone TEXT NOT NULL,
          device_brand TEXT NOT NULL,
          device_model TEXT NOT NULL,
          device_imei TEXT NOT NULL DEFAULT '',
          device_serial TEXT NOT NULL DEFAULT '',
          problem_description TEXT NOT NULL,
          device_condition TEXT NOT NULL DEFAULT '',
          accessories_submitted TEXT NOT NULL DEFAULT '',
          assigned_technician_id TEXT REFERENCES users(id) ON DELETE SET NULL,
          assigned_technician_name TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'received' CHECK (status IN ('appointment_booked', 'received', 'diagnosing', 'waiting_for_parts', 'in_progress', 'ready', 'delivered', 'cancelled')),
          parts_cost REAL NOT NULL DEFAULT 0 CHECK (parts_cost >= 0),
          labor_charge REAL NOT NULL DEFAULT 0 CHECK (labor_charge >= 0),
          total_charge REAL NOT NULL DEFAULT 0 CHECK (total_charge >= 0),
          amount_paid REAL NOT NULL DEFAULT 0 CHECK (amount_paid >= 0),
          payment_status TEXT NOT NULL DEFAULT 'unpaid' CHECK (payment_status IN ('paid', 'partial', 'unpaid')),
          estimated_delivery_date TEXT,
          delivered_at TEXT,
          warranty_days INTEGER NOT NULL DEFAULT 30 CHECK (warranty_days >= 0),
          warranty_expiry_date TEXT,
          notes TEXT NOT NULL DEFAULT '',
          created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          appointment_id TEXT,
          problem_category TEXT NOT NULL DEFAULT 'Other',
          diagnosis TEXT NOT NULL DEFAULT '',
          estimated_cost REAL NOT NULL DEFAULT 0,
          estimate_status TEXT NOT NULL DEFAULT 'none',
          estimate_approved_at TEXT,
          parts_used_json TEXT NOT NULL DEFAULT '[]',
          attachment_file_ids_json TEXT NOT NULL DEFAULT '[]',
          UNIQUE (business_id, ticket_number)
        );
        INSERT INTO repair_jobs_new (
          id, business_id, ticket_number, customer_id, customer_name, customer_phone,
          device_brand, device_model, device_imei, device_serial, problem_description,
          device_condition, accessories_submitted, assigned_technician_id, assigned_technician_name,
          status, parts_cost, labor_charge, total_charge, amount_paid, payment_status,
          estimated_delivery_date, delivered_at, warranty_days, warranty_expiry_date,
          notes, created_by, created_at, updated_at,
          appointment_id, problem_category, diagnosis, estimated_cost, estimate_status,
          estimate_approved_at, parts_used_json, attachment_file_ids_json
        )
        SELECT
          id, business_id, ticket_number, customer_id, customer_name, customer_phone,
          device_brand, device_model, device_imei, device_serial, problem_description,
          device_condition, accessories_submitted, assigned_technician_id, assigned_technician_name,
          status, parts_cost, labor_charge, total_charge, amount_paid, payment_status,
          estimated_delivery_date, delivered_at, warranty_days, warranty_expiry_date,
          notes, created_by, created_at, updated_at,
          appointment_id, problem_category, diagnosis, estimated_cost, estimate_status,
          estimate_approved_at, parts_used_json, attachment_file_ids_json
        FROM repair_jobs;
        DROP TABLE repair_jobs;
        ALTER TABLE repair_jobs_new RENAME TO repair_jobs;
        CREATE INDEX IF NOT EXISTS idx_repair_jobs_biz ON repair_jobs(business_id, status);
        COMMIT;
      `);
    } catch {
      try {
        db.exec('ROLLBACK;');
      } catch {
        // ignore
      }
    } finally {
      db.exec('PRAGMA foreign_keys = ON;');
    }
  }

  // Upgrade legacy notifications.type CHECK constraint to support appointments, video calls & repairs
  const notifSql = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'notifications'")
    .get() as { sql?: string } | undefined;
  if (notifSql?.sql && !notifSql.sql.includes("'appointment'")) {
    db.exec('PRAGMA foreign_keys = OFF;');
    try {
      db.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE notifications_new (
          id TEXT PRIMARY KEY,
          business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
          type TEXT NOT NULL CHECK (type IN ('payment_reminder', 'overdue_payment', 'low_stock', 'sales_alert', 'unusual_expense', 'appointment', 'video_call', 'repair_update', 'payment_received', 'system')),
          severity TEXT NOT NULL CHECK (severity IN ('info', 'warning', 'critical')),
          title TEXT NOT NULL,
          message TEXT NOT NULL,
          entity_type TEXT NOT NULL DEFAULT '',
          entity_id TEXT NOT NULL DEFAULT '',
          dedupe_key TEXT NOT NULL,
          is_read INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          UNIQUE (business_id, dedupe_key)
        );
        INSERT INTO notifications_new SELECT * FROM notifications;
        DROP TABLE notifications;
        ALTER TABLE notifications_new RENAME TO notifications;
        CREATE INDEX IF NOT EXISTS idx_notifications_business ON notifications(business_id, is_read);
        COMMIT;
      `);
    } catch {
      try {
        db.exec('ROLLBACK;');
      } catch {
        // ignore
      }
    } finally {
      db.exec('PRAGMA foreign_keys = ON;');
    }
  }

  // Upgrade legacy business_members CHECK constraint to allow 'sales_staff' and 'technician' roles if needed
  const bmTableSql = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'business_members'")
    .get() as { sql?: string } | undefined;
  if (bmTableSql?.sql && (!bmTableSql.sql.includes("'sales_staff'") || !bmTableSql.sql.includes("'technician'"))) {
    db.exec('PRAGMA foreign_keys = OFF;');
    try {
      db.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE business_members_new (
          id TEXT PRIMARY KEY,
          business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          role TEXT NOT NULL CHECK (role IN ('owner', 'manager', 'sales_staff', 'technician', 'employee', 'accountant', 'staff')),
          custom_permissions TEXT,
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
          created_at TEXT NOT NULL,
          UNIQUE (business_id, user_id)
        );
        INSERT INTO business_members_new (id, business_id, user_id, role, custom_permissions, status, created_at)
        SELECT id, business_id, user_id, role, custom_permissions, status, created_at FROM business_members;
        DROP TABLE business_members;
        ALTER TABLE business_members_new RENAME TO business_members;
        COMMIT;
      `);
    } catch {
      try {
        db.exec('ROLLBACK;');
      } catch {
        // ignore
      }
    } finally {
      db.exec('PRAGMA foreign_keys = ON;');
    }
  }

  seedRolesAndPermissions();
}

function seedRolesAndPermissions(): void {
  const roleSeeds = [
    { id: 'owner', name: 'owner', description: 'Full business ownership, security, team, and financial authority' },
    { id: 'manager', name: 'manager', description: 'Access to operational, inventory, purchase, repair, finance, and reporting permissions' },
    { id: 'sales_staff', name: 'sales_staff', description: 'POS billing, customer management, IMEI sales, and repair intake' },
    { id: 'technician', name: 'technician', description: 'Mobile repair diagnostics, status updates, parts tracking, and service delivery' },
    { id: 'employee', name: 'employee', description: 'Limited access to assigned departments; no finance or customer access unless granted' },
    { id: 'accountant', name: 'accountant', description: 'Finance, receivables, expenses, purchases, billing, analytics, and reports' },
    { id: 'staff', name: 'staff', description: 'Daily sales, customer records, inventory adjustments, and billing' },
  ];
  for (const r of roleSeeds) {
    db.prepare('INSERT OR IGNORE INTO roles (id, name, description) VALUES (?, ?, ?)').run(
      r.id,
      r.name,
      r.description
    );
  }

  const permSeeds = [
    ['view_overview', 'View executive business overview'],
    ['manage_sales', 'Create sales, mobile POS bills, and process returns'],
    ['view_customers', 'View customer directory, device warranties, and ledgers'],
    ['manage_customers', 'Create and edit customer records'],
    ['view_finance', 'View receivables, payments, expenses, and financial summary'],
    ['manage_finance', 'Manage receivables, payments, and expenses'],
    ['manage_inventory', 'Manage products, mobile IMEI devices, accessories, and stock'],
    ['manage_billing', 'Create GST invoices and record invoice payments'],
    ['manage_purchases', 'Manage suppliers, purchase invoices, IMEI purchases, and supplier payments'],
    ['manage_repairs', 'Register and manage mobile repair jobs and technician workflows'],
    ['view_analytics', 'View business analytics'],
    ['export_reports', 'Generate and export business reports'],
    ['manage_notifications', 'Manage reminders, alerts, and SMS logs'],
    ['manage_imports', 'Upload, preview, clean, and import CSV/XLSX business data'],
    ['manage_settings', 'Edit business profile, GSTIN, business mode, and compliance settings'],
    ['manage_team', 'Add users and modify role permissions'],
    ['manage_files', 'Upload, view, and delete private business files'],
  ];

  for (const [code, desc] of permSeeds) {
    db.prepare('INSERT OR IGNORE INTO permissions (id, code, description) VALUES (?, ?, ?)').run(
      code,
      code,
      desc
    );
  }
}

export function runTransaction<T>(fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Ignore rollback errors if transaction already aborted
    }
    throw err;
  }
}

initializeDatabase();
