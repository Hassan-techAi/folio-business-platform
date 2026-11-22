-- Folio Part 2 PostgreSQL + Row Level Security (RLS) Migration
-- Adds normalized profiles, roles, permissions, SMS payment reminder scheduling,
-- delivery logs, private file metadata, user preferences, and strict tenant RLS.

ALTER TABLE businesses
  ADD COLUMN IF NOT EXISTS sms_sender_id TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS dlt_entity_id TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS dlt_template_id TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS reminder_followup_days INTEGER NOT NULL DEFAULT 3,
  ADD COLUMN IF NOT EXISTS reminder_max_followups INTEGER NOT NULL DEFAULT 3;

ALTER TABLE customers
  ADD COLUMN IF NOT EXISTS sms_consent BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS sms_consent_updated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS sms_opted_out BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE sales
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_sales_idempotency
  ON sales(business_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

ALTER TABLE receivables
  ADD COLUMN IF NOT EXISTS sms_reminder_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS reminder_paused BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS followup_interval_days INTEGER NOT NULL DEFAULT 3,
  ADD COLUMN IF NOT EXISTS max_followups INTEGER NOT NULL DEFAULT 3;

CREATE TABLE IF NOT EXISTS profiles (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  full_name TEXT NOT NULL,
  phone TEXT NOT NULL DEFAULT '',
  job_title TEXT NOT NULL DEFAULT '',
  locale TEXT NOT NULL DEFAULT 'en',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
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

CREATE TABLE IF NOT EXISTS user_preferences (
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  sidebar_collapsed BOOLEAN NOT NULL DEFAULT FALSE,
  default_date_range TEXT NOT NULL DEFAULT '30d',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, business_id)
);

CREATE TABLE IF NOT EXISTS sms_reminders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  customer_id UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  receivable_id UUID NOT NULL REFERENCES receivables(id) ON DELETE CASCADE,
  phone TEXT NOT NULL,
  scheduled_date DATE NOT NULL,
  reminder_type TEXT NOT NULL CHECK (reminder_type IN ('due_date', 'followup', 'manual')),
  followup_number INTEGER NOT NULL DEFAULT 0,
  dlt_template_id TEXT NOT NULL DEFAULT '',
  message_body TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('scheduled', 'paused', 'sent', 'test_mode', 'cancelled', 'failed')),
  retry_count INTEGER NOT NULL DEFAULT 0,
  max_retries INTEGER NOT NULL DEFAULT 3,
  dedupe_key TEXT NOT NULL,
  cancelled_reason TEXT NOT NULL DEFAULT '',
  last_attempt_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (business_id, dedupe_key)
);

CREATE TABLE IF NOT EXISTS sms_delivery_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  reminder_id UUID REFERENCES sms_reminders(id) ON DELETE SET NULL,
  customer_id UUID REFERENCES customers(id) ON DELETE SET NULL,
  phone TEXT NOT NULL,
  message TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'test_demo_adapter',
  mode TEXT NOT NULL DEFAULT 'test_demo' CHECK (mode IN ('test_demo', 'live')),
  sender_id TEXT NOT NULL DEFAULT '',
  dlt_template_id TEXT NOT NULL DEFAULT '',
  provider_message_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('queued', 'sent', 'delivered', 'failed', 'test_mode_logged', 'not_configured')),
  error_message TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS uploaded_files (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  uploaded_by UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  original_name TEXT NOT NULL,
  stored_name TEXT NOT NULL UNIQUE,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  sha256_hash TEXT NOT NULL,
  entity_type TEXT NOT NULL DEFAULT 'general',
  entity_id TEXT NOT NULL DEFAULT '',
  deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE sms_reminders ENABLE ROW LEVEL SECURITY;
ALTER TABLE sms_delivery_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE uploaded_files ENABLE ROW LEVEL SECURITY;

CREATE POLICY own_profile_only ON profiles
  USING (user_id = auth.uid())
  WITH CHECK (user_id = auth.uid());

CREATE POLICY own_preferences_only ON user_preferences
  USING (user_id = auth.uid() AND public.is_business_member(business_id))
  WITH CHECK (user_id = auth.uid() AND public.is_business_member(business_id));

CREATE POLICY tenant_isolation_sms_reminders ON sms_reminders
  USING (public.is_business_member(business_id))
  WITH CHECK (public.is_business_member(business_id));

CREATE POLICY tenant_isolation_sms_delivery_logs ON sms_delivery_logs
  USING (public.is_business_member(business_id))
  WITH CHECK (public.is_business_member(business_id));

CREATE POLICY tenant_isolation_uploaded_files ON uploaded_files
  USING (public.is_business_member(business_id))
  WITH CHECK (public.is_business_member(business_id));
