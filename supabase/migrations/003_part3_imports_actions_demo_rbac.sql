-- Folio PostgreSQL / Supabase Migration 003
-- Part 3: Data Import & Quality, Business Action Center, Demo Workspace Isolation,
--         Test SMS Simulation Logs, and Granular Role Permissions (Owner / Manager / Employee)

ALTER TABLE businesses
  ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS demo_parent_business_id UUID REFERENCES businesses(id) ON DELETE CASCADE;

ALTER TABLE business_members
  ADD COLUMN IF NOT EXISTS custom_permissions JSONB;

-- Expand allowed roles to include employee alongside owner, manager, accountant, staff
ALTER TABLE business_members DROP CONSTRAINT IF EXISTS business_members_role_check;
ALTER TABLE business_members
  ADD CONSTRAINT business_members_role_check
  CHECK (role IN ('owner', 'manager', 'employee', 'accountant', 'staff'));

CREATE TABLE IF NOT EXISTS test_sms_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  phone TEXT NOT NULL,
  message TEXT NOT NULL,
  gateway_status TEXT NOT NULL DEFAULT 'not_configured',
  mode TEXT NOT NULL DEFAULT 'test_mode',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS data_imports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  uploaded_by UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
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
  column_mapping JSONB NOT NULL DEFAULT '{}'::jsonb,
  cleaning_options JSONB NOT NULL DEFAULT '{}'::jsonb,
  raw_payload_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  validation_summary_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  confirmed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS business_actions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  action_key TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('sales_decline', 'overdue_payment', 'low_stock', 'expense_spike', 'outstanding_balance')),
  severity TEXT NOT NULL CHECK (severity IN ('info', 'warning', 'critical')),
  title TEXT NOT NULL,
  what_happened TEXT NOT NULL,
  supporting_metric TEXT NOT NULL,
  date_range TEXT NOT NULL,
  supporting_records_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  why_it_matters TEXT NOT NULL,
  suggested_action TEXT NOT NULL,
  data_limitations TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
  resolved_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (business_id, action_key)
);

CREATE INDEX IF NOT EXISTS idx_test_sms_logs_biz ON test_sms_logs(business_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_data_imports_biz ON data_imports(business_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_business_actions_biz ON business_actions(business_id, status, updated_at DESC);

ALTER TABLE test_sms_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE data_imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE business_actions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS test_sms_logs_tenant_isolation ON test_sms_logs;
CREATE POLICY test_sms_logs_tenant_isolation ON test_sms_logs
  FOR ALL USING (is_business_member(business_id))
  WITH CHECK (is_business_member(business_id));

DROP POLICY IF EXISTS data_imports_tenant_isolation ON data_imports;
CREATE POLICY data_imports_tenant_isolation ON data_imports
  FOR ALL USING (is_business_member(business_id))
  WITH CHECK (is_business_member(business_id));

DROP POLICY IF EXISTS business_actions_tenant_isolation ON business_actions;
CREATE POLICY business_actions_tenant_isolation ON business_actions
  FOR ALL USING (is_business_member(business_id))
  WITH CHECK (is_business_member(business_id));
