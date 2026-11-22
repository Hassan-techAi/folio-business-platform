-- Folio PostgreSQL / Supabase Migration 005
-- Non-destructive upgrade: Multi-Business Mode, Mobile Phone Shop Suite,
-- Suppliers & Purchases, IMEI Device Tracking, Mobile Repairs, GSTIN, and Shop Roles
-- Safe to run multiple times without dropping tables or losing existing data.

-- 1. Extend businesses for business mode & GSTIN
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS business_mode TEXT NOT NULL DEFAULT 'general';
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS gstin TEXT NOT NULL DEFAULT '';

-- 2. Extend customers for GSTIN
ALTER TABLE customers ADD COLUMN IF NOT EXISTS gstin TEXT NOT NULL DEFAULT '';

-- 3. Extend products for Mobile Phone & Accessories metadata
ALTER TABLE products ADD COLUMN IF NOT EXISTS product_type TEXT NOT NULL DEFAULT 'general';
ALTER TABLE products ADD COLUMN IF NOT EXISTS brand TEXT NOT NULL DEFAULT '';
ALTER TABLE products ADD COLUMN IF NOT EXISTS model TEXT NOT NULL DEFAULT '';
ALTER TABLE products ADD COLUMN IF NOT EXISTS variant TEXT NOT NULL DEFAULT '';
ALTER TABLE products ADD COLUMN IF NOT EXISTS ram TEXT NOT NULL DEFAULT '';
ALTER TABLE products ADD COLUMN IF NOT EXISTS storage TEXT NOT NULL DEFAULT '';
ALTER TABLE products ADD COLUMN IF NOT EXISTS color TEXT NOT NULL DEFAULT '';
ALTER TABLE products ADD COLUMN IF NOT EXISTS device_condition TEXT NOT NULL DEFAULT 'New';
ALTER TABLE products ADD COLUMN IF NOT EXISTS stock_location TEXT NOT NULL DEFAULT '';
ALTER TABLE products ADD COLUMN IF NOT EXISTS warranty_months INTEGER NOT NULL DEFAULT 0;
ALTER TABLE products ADD COLUMN IF NOT EXISTS hsn_code TEXT NOT NULL DEFAULT '';
ALTER TABLE products ADD COLUMN IF NOT EXISTS gst_rate_percent NUMERIC(5,2);

-- 4. Extend sales, sale_items, and invoices for IMEI, Warranty, Exchange/Refund & GSTIN
ALTER TABLE sales ADD COLUMN IF NOT EXISTS gstin TEXT NOT NULL DEFAULT '';
ALTER TABLE sales ADD COLUMN IF NOT EXISTS invoice_id UUID REFERENCES invoices(id) ON DELETE SET NULL;
ALTER TABLE sales ADD COLUMN IF NOT EXISTS exchange_credit NUMERIC(14,2) NOT NULL DEFAULT 0;
ALTER TABLE sales ADD COLUMN IF NOT EXISTS refund_amount NUMERIC(14,2) NOT NULL DEFAULT 0;

ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS device_id UUID;
ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS imei_1 TEXT NOT NULL DEFAULT '';
ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS imei_2 TEXT NOT NULL DEFAULT '';
ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS serial_number TEXT NOT NULL DEFAULT '';
ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS warranty_months INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS warranty_expiry_date DATE;
ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS tax_rate NUMERIC(5,2) NOT NULL DEFAULT 0;
ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS tax_amount NUMERIC(14,2) NOT NULL DEFAULT 0;

ALTER TABLE invoices ADD COLUMN IF NOT EXISTS business_gstin TEXT NOT NULL DEFAULT '';
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS customer_gstin TEXT NOT NULL DEFAULT '';

-- 5. Expand business_members role CHECK constraint to include sales_staff and technician
DO $$
DECLARE
  constraint_name TEXT;
BEGIN
  SELECT conname INTO constraint_name
  FROM pg_constraint
  WHERE conrelid = 'public.business_members'::regclass
    AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%role%';

  IF constraint_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.business_members DROP CONSTRAINT %I', constraint_name);
  END IF;

  ALTER TABLE public.business_members
    ADD CONSTRAINT business_members_role_check
    CHECK (role IN ('owner', 'manager', 'sales_staff', 'technician', 'employee', 'accountant', 'staff'));
EXCEPTION WHEN OTHERS THEN
  -- Non-destructive safety guard
  NULL;
END $$;

-- 6. Suppliers table
CREATE TABLE IF NOT EXISTS suppliers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  contact_person TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  gstin TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 7. Purchase Invoices table
CREATE TABLE IF NOT EXISTS purchase_invoices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  supplier_id UUID NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
  invoice_number TEXT NOT NULL,
  purchase_date DATE NOT NULL,
  due_date DATE,
  subtotal NUMERIC(14,2) NOT NULL DEFAULT 0,
  tax_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  total_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  amount_paid NUMERIC(14,2) NOT NULL DEFAULT 0,
  payment_status TEXT NOT NULL CHECK (payment_status IN ('paid', 'partial', 'unpaid')),
  status TEXT NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'returned', 'partially_returned')),
  notes TEXT NOT NULL DEFAULT '',
  created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (business_id, invoice_number)
);

-- 8. Purchase Items table
CREATE TABLE IF NOT EXISTS purchase_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  purchase_invoice_id UUID NOT NULL REFERENCES purchase_invoices(id) ON DELETE CASCADE,
  product_id UUID REFERENCES products(id) ON DELETE SET NULL,
  description TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_cost NUMERIC(14,2) NOT NULL CHECK (unit_cost >= 0),
  line_total NUMERIC(14,2) NOT NULL,
  imei_list_json JSONB NOT NULL DEFAULT '[]'::jsonb
);

-- 9. Supplier Payments table
CREATE TABLE IF NOT EXISTS supplier_payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  supplier_id UUID NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
  purchase_invoice_id UUID REFERENCES purchase_invoices(id) ON DELETE SET NULL,
  amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  payment_method TEXT NOT NULL,
  payment_date DATE NOT NULL,
  reference_number TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  recorded_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 10. Individual Mobile Devices (IMEI 1 / IMEI 2 / Serial / Warranty tracking)
CREATE TABLE IF NOT EXISTS mobile_devices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  product_id UUID REFERENCES products(id) ON DELETE SET NULL,
  supplier_id UUID REFERENCES suppliers(id) ON DELETE SET NULL,
  purchase_invoice_id UUID REFERENCES purchase_invoices(id) ON DELETE SET NULL,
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
  purchase_price NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (purchase_price >= 0),
  selling_price NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (selling_price >= 0),
  stock_location TEXT NOT NULL DEFAULT '',
  warranty_months INTEGER NOT NULL DEFAULT 12 CHECK (warranty_months >= 0),
  warranty_start_date DATE,
  warranty_expiry_date DATE,
  status TEXT NOT NULL DEFAULT 'in_stock' CHECK (status IN ('in_stock', 'sold', 'returned', 'exchanged', 'reserved', 'defective')),
  sale_id UUID REFERENCES sales(id) ON DELETE SET NULL,
  customer_id UUID REFERENCES customers(id) ON DELETE SET NULL,
  sold_at TIMESTAMPTZ,
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Prevent duplicate IMEI 1 or IMEI 2 within the same business
CREATE UNIQUE INDEX IF NOT EXISTS idx_mobile_devices_unique_imei1
  ON mobile_devices(business_id, imei_1)
  WHERE imei_1 <> '';

CREATE UNIQUE INDEX IF NOT EXISTS idx_mobile_devices_unique_imei2
  ON mobile_devices(business_id, imei_2)
  WHERE imei_2 <> '';

-- 11. Mobile Repair Jobs table
CREATE TABLE IF NOT EXISTS repair_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  ticket_number TEXT NOT NULL,
  customer_id UUID REFERENCES customers(id) ON DELETE SET NULL,
  customer_name TEXT NOT NULL,
  customer_phone TEXT NOT NULL,
  device_brand TEXT NOT NULL,
  device_model TEXT NOT NULL,
  device_imei TEXT NOT NULL DEFAULT '',
  device_serial TEXT NOT NULL DEFAULT '',
  problem_description TEXT NOT NULL,
  device_condition TEXT NOT NULL DEFAULT '',
  accessories_submitted TEXT NOT NULL DEFAULT '',
  assigned_technician_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  assigned_technician_name TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'diagnosing', 'waiting_for_parts', 'in_progress', 'ready', 'delivered', 'cancelled')),
  parts_cost NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (parts_cost >= 0),
  labor_charge NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (labor_charge >= 0),
  total_charge NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (total_charge >= 0),
  amount_paid NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (amount_paid >= 0),
  payment_status TEXT NOT NULL DEFAULT 'unpaid' CHECK (payment_status IN ('paid', 'partial', 'unpaid')),
  estimated_delivery_date DATE,
  delivered_at TIMESTAMPTZ,
  warranty_days INTEGER NOT NULL DEFAULT 30 CHECK (warranty_days >= 0),
  warranty_expiry_date DATE,
  notes TEXT NOT NULL DEFAULT '',
  created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (business_id, ticket_number)
);

-- 12. Repair Status History & Customer Notification Logs
CREATE TABLE IF NOT EXISTS repair_status_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  repair_job_id UUID NOT NULL REFERENCES repair_jobs(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  notified_customer BOOLEAN NOT NULL DEFAULT FALSE,
  updated_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 13. Performance Indexes
CREATE INDEX IF NOT EXISTS idx_suppliers_business ON suppliers(business_id);
CREATE INDEX IF NOT EXISTS idx_purchase_invoices_biz_date ON purchase_invoices(business_id, purchase_date DESC);
CREATE INDEX IF NOT EXISTS idx_purchase_items_invoice ON purchase_items(business_id, purchase_invoice_id);
CREATE INDEX IF NOT EXISTS idx_supplier_payments_biz ON supplier_payments(business_id, supplier_id, payment_date DESC);
CREATE INDEX IF NOT EXISTS idx_mobile_devices_biz_status ON mobile_devices(business_id, status);
CREATE INDEX IF NOT EXISTS idx_mobile_devices_biz_customer ON mobile_devices(business_id, customer_id);
CREATE INDEX IF NOT EXISTS idx_repair_jobs_biz_status ON repair_jobs(business_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_repair_status_logs_job ON repair_status_logs(business_id, repair_job_id, created_at DESC);

-- 14. Enable Row Level Security (RLS)
ALTER TABLE suppliers ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE supplier_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE mobile_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE repair_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE repair_status_logs ENABLE ROW LEVEL SECURITY;

-- 15. Idempotent Tenant Isolation RLS Policies
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'suppliers' AND policyname = 'tenant_isolation_suppliers') THEN
    CREATE POLICY tenant_isolation_suppliers ON suppliers
      FOR ALL USING (public.is_business_member(business_id))
      WITH CHECK (public.is_business_member(business_id));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'purchase_invoices' AND policyname = 'tenant_isolation_purchase_invoices') THEN
    CREATE POLICY tenant_isolation_purchase_invoices ON purchase_invoices
      FOR ALL USING (public.is_business_member(business_id))
      WITH CHECK (public.is_business_member(business_id));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'purchase_items' AND policyname = 'tenant_isolation_purchase_items') THEN
    CREATE POLICY tenant_isolation_purchase_items ON purchase_items
      FOR ALL USING (public.is_business_member(business_id))
      WITH CHECK (public.is_business_member(business_id));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'supplier_payments' AND policyname = 'tenant_isolation_supplier_payments') THEN
    CREATE POLICY tenant_isolation_supplier_payments ON supplier_payments
      FOR ALL USING (public.is_business_member(business_id))
      WITH CHECK (public.is_business_member(business_id));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'mobile_devices' AND policyname = 'tenant_isolation_mobile_devices') THEN
    CREATE POLICY tenant_isolation_mobile_devices ON mobile_devices
      FOR ALL USING (public.is_business_member(business_id))
      WITH CHECK (public.is_business_member(business_id));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'repair_jobs' AND policyname = 'tenant_isolation_repair_jobs') THEN
    CREATE POLICY tenant_isolation_repair_jobs ON repair_jobs
      FOR ALL USING (public.is_business_member(business_id))
      WITH CHECK (public.is_business_member(business_id));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'repair_status_logs' AND policyname = 'tenant_isolation_repair_status_logs') THEN
    CREATE POLICY tenant_isolation_repair_status_logs ON repair_status_logs
      FOR ALL USING (public.is_business_member(business_id))
      WITH CHECK (public.is_business_member(business_id));
  END IF;
END $$;

-- Reload PostgREST schema cache automatically after applying
NOTIFY pgrst, 'reload schema';
