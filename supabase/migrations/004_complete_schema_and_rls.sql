-- Folio PostgreSQL / Supabase Migration 004
-- Non-destructive completeness migration:
-- Ensures all 24 Folio tables and explicit Row Level Security (RLS) policies exist
-- without dropping tables, deleting data, or resetting any existing records.

-- 1. Ensure remaining tables from the full 24-table Folio schema exist
CREATE TABLE IF NOT EXISTS invoice_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  invoice_id UUID NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  product_id UUID REFERENCES products(id) ON DELETE SET NULL,
  description TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(14,2) NOT NULL,
  line_total NUMERIC(14,2) NOT NULL
);

CREATE TABLE IF NOT EXISTS notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('payment_reminder', 'overdue_payment', 'low_stock', 'sales_alert', 'unusual_expense', 'system')),
  severity TEXT NOT NULL CHECK (severity IN ('info', 'warning', 'critical')),
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  entity_type TEXT NOT NULL DEFAULT '',
  entity_id TEXT NOT NULL DEFAULT '',
  dedupe_key TEXT NOT NULL,
  is_read BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (business_id, dedupe_key)
);

CREATE TABLE IF NOT EXISTS notification_preferences (
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  overdue_alerts BOOLEAN NOT NULL DEFAULT TRUE,
  low_stock_alerts BOOLEAN NOT NULL DEFAULT TRUE,
  sales_alerts BOOLEAN NOT NULL DEFAULT TRUE,
  unusual_expense_alerts BOOLEAN NOT NULL DEFAULT TRUE,
  payment_reminders BOOLEAN NOT NULL DEFAULT TRUE,
  sms_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (business_id, user_id)
);

CREATE TABLE IF NOT EXISTS sms_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  customer_id UUID REFERENCES customers(id) ON DELETE SET NULL,
  phone TEXT NOT NULL,
  message TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'unconfigured',
  status TEXT NOT NULL CHECK (status IN ('not_configured', 'queued', 'sent', 'failed')),
  error_message TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL DEFAULT '',
  details TEXT NOT NULL DEFAULT '{}',
  ip_address TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Helpful non-destructive indexes
CREATE INDEX IF NOT EXISTS idx_invoice_items_invoice ON invoice_items(business_id, invoice_id);
CREATE INDEX IF NOT EXISTS idx_notifications_biz_read ON notifications(business_id, is_read, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sms_logs_biz ON sms_logs(business_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_biz ON audit_logs(business_id, created_at DESC);

-- 3. Enable RLS across all tenant-scoped tables
ALTER TABLE businesses ENABLE ROW LEVEL SECURITY;
ALTER TABLE business_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE sale_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_movements ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoice_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE notification_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE sms_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;

-- 4. Ensure explicit RLS policies exist on every tenant-scoped table (idempotent, non-destructive)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'businesses' AND policyname = 'tenant_isolation_businesses'
  ) THEN
    CREATE POLICY tenant_isolation_businesses ON businesses
      FOR ALL USING (public.is_business_member(id))
      WITH CHECK (public.is_business_member(id));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'business_members' AND policyname = 'tenant_isolation_business_members'
  ) THEN
    CREATE POLICY tenant_isolation_business_members ON business_members
      FOR ALL USING (user_id = auth.uid() OR public.is_business_member(business_id))
      WITH CHECK (public.is_business_member(business_id));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sale_items' AND policyname = 'tenant_isolation_sale_items'
  ) THEN
    CREATE POLICY tenant_isolation_sale_items ON sale_items
      FOR ALL USING (public.is_business_member(business_id))
      WITH CHECK (public.is_business_member(business_id));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'stock_movements' AND policyname = 'tenant_isolation_stock_movements'
  ) THEN
    CREATE POLICY tenant_isolation_stock_movements ON stock_movements
      FOR ALL USING (public.is_business_member(business_id))
      WITH CHECK (public.is_business_member(business_id));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'invoice_items' AND policyname = 'tenant_isolation_invoice_items'
  ) THEN
    CREATE POLICY tenant_isolation_invoice_items ON invoice_items
      FOR ALL USING (public.is_business_member(business_id))
      WITH CHECK (public.is_business_member(business_id));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'notifications' AND policyname = 'tenant_isolation_notifications'
  ) THEN
    CREATE POLICY tenant_isolation_notifications ON notifications
      FOR ALL USING (public.is_business_member(business_id))
      WITH CHECK (public.is_business_member(business_id));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'notification_preferences' AND policyname = 'tenant_isolation_notification_preferences'
  ) THEN
    CREATE POLICY tenant_isolation_notification_preferences ON notification_preferences
      FOR ALL USING (user_id = auth.uid() AND public.is_business_member(business_id))
      WITH CHECK (user_id = auth.uid() AND public.is_business_member(business_id));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sms_logs' AND policyname = 'tenant_isolation_sms_logs'
  ) THEN
    CREATE POLICY tenant_isolation_sms_logs ON sms_logs
      FOR ALL USING (public.is_business_member(business_id))
      WITH CHECK (public.is_business_member(business_id));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'audit_logs' AND policyname = 'tenant_isolation_audit_logs'
  ) THEN
    CREATE POLICY tenant_isolation_audit_logs ON audit_logs
      FOR ALL USING (public.is_business_member(business_id))
      WITH CHECK (public.is_business_member(business_id));
  END IF;

  -- Allow workspace members to view teammate display names in profiles (writes remain restricted to own profile)
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'profiles' AND policyname = 'workspace_teammates_read_profiles'
  ) THEN
    CREATE POLICY workspace_teammates_read_profiles ON profiles
      FOR SELECT USING (
        user_id = auth.uid() OR EXISTS (
          SELECT 1
          FROM business_members bm_self
          INNER JOIN business_members bm_other ON bm_other.business_id = bm_self.business_id
          WHERE bm_self.user_id = auth.uid()
            AND bm_self.status = 'active'
            AND bm_other.user_id = profiles.user_id
        )
      );
  END IF;
END $$;
