-- Folio PostgreSQL / Supabase Migration 006
-- Non-destructive pre-publishing upgrade:
-- 1. Customer Service Portal Accounts & Shop Booking Settings
-- 2. Service Appointments (Repair & Video Consultations) with Double-Booking Protection
-- 3. 8-Stage Repair Workflow, Estimates, Diagnosis & Customer Approvals
-- 4. Video Consultation In-Call Chat & Privacy Defaults (Recording OFF by default)
-- 5. Advanced Customer Segmentation / Loyalty / Feedback & Product Expiry
-- 6. Data Backup & Recovery Audit Logs
-- Safe to run multiple times without dropping tables or deleting existing business data.

-- 1. Advanced Customer Management fields (non-destructive)
ALTER TABLE customers ADD COLUMN IF NOT EXISTS segment TEXT NOT NULL DEFAULT 'Regular';
ALTER TABLE customers ADD COLUMN IF NOT EXISTS loyalty_points INTEGER NOT NULL DEFAULT 0;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS communication_pref TEXT NOT NULL DEFAULT 'sms';
ALTER TABLE customers ADD COLUMN IF NOT EXISTS feedback_rating INTEGER;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS feedback_notes TEXT NOT NULL DEFAULT '';

-- 2. Advanced Inventory expiry tracking (non-destructive)
ALTER TABLE products ADD COLUMN IF NOT EXISTS expiry_date DATE;

-- 3. Upgrade repair_jobs for 8-stage workflow, diagnosis, estimates, approvals & attachments
ALTER TABLE repair_jobs ADD COLUMN IF NOT EXISTS appointment_id UUID;
ALTER TABLE repair_jobs ADD COLUMN IF NOT EXISTS problem_category TEXT NOT NULL DEFAULT 'Other';
ALTER TABLE repair_jobs ADD COLUMN IF NOT EXISTS diagnosis TEXT NOT NULL DEFAULT '';
ALTER TABLE repair_jobs ADD COLUMN IF NOT EXISTS estimated_cost NUMERIC(14,2) NOT NULL DEFAULT 0;
ALTER TABLE repair_jobs ADD COLUMN IF NOT EXISTS estimate_status TEXT NOT NULL DEFAULT 'none';
ALTER TABLE repair_jobs ADD COLUMN IF NOT EXISTS estimate_approved_at TIMESTAMPTZ;
ALTER TABLE repair_jobs ADD COLUMN IF NOT EXISTS parts_used_json JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE repair_jobs ADD COLUMN IF NOT EXISTS attachment_file_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb;

DO $$
DECLARE
  constraint_name TEXT;
BEGIN
  SELECT conname INTO constraint_name
  FROM pg_constraint
  WHERE conrelid = 'public.repair_jobs'::regclass
    AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%status%'
    AND pg_get_constraintdef(oid) NOT LIKE '%payment_status%';

  IF constraint_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.repair_jobs DROP CONSTRAINT %I', constraint_name);
  END IF;

  ALTER TABLE public.repair_jobs
    ADD CONSTRAINT repair_jobs_status_check
    CHECK (status IN (
      'appointment_booked',
      'received',
      'diagnosing',
      'waiting_for_parts',
      'in_progress',
      'ready',
      'delivered',
      'cancelled'
    ));
EXCEPTION WHEN OTHERS THEN
  NULL;
END $$;

-- 4. Expand notifications.type CHECK constraint for appointments, video calls, repairs & payments
DO $$
DECLARE
  constraint_name TEXT;
BEGIN
  SELECT conname INTO constraint_name
  FROM pg_constraint
  WHERE conrelid = 'public.notifications'::regclass
    AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%type%';

  IF constraint_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.notifications DROP CONSTRAINT %I', constraint_name);
  END IF;

  ALTER TABLE public.notifications
    ADD CONSTRAINT notifications_type_check
    CHECK (type IN (
      'payment_reminder',
      'overdue_payment',
      'low_stock',
      'sales_alert',
      'unusual_expense',
      'appointment',
      'video_call',
      'repair_update',
      'payment_received',
      'system'
    ));
EXCEPTION WHEN OTHERS THEN
  NULL;
END $$;

-- 5. Shop Booking & Customer Service Portal Settings
CREATE TABLE IF NOT EXISTS shop_booking_settings (
  business_id UUID PRIMARY KEY REFERENCES businesses(id) ON DELETE CASCADE,
  public_slug TEXT NOT NULL UNIQUE,
  portal_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  slot_duration_minutes INTEGER NOT NULL DEFAULT 30 CHECK (slot_duration_minutes IN (15, 30, 45, 60)),
  max_concurrent_bookings INTEGER NOT NULL DEFAULT 1 CHECK (max_concurrent_bookings >= 1 AND max_concurrent_bookings <= 10),
  working_hours_json JSONB NOT NULL DEFAULT '{"mon":{"open":"10:00","close":"19:00","enabled":true},"tue":{"open":"10:00","close":"19:00","enabled":true},"wed":{"open":"10:00","close":"19:00","enabled":true},"thu":{"open":"10:00","close":"19:00","enabled":true},"fri":{"open":"10:00","close":"19:00","enabled":true},"sat":{"open":"10:00","close":"18:00","enabled":true},"sun":{"open":"11:00","close":"15:00","enabled":false}}'::jsonb,
  blocked_slots_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  contact_phone TEXT NOT NULL DEFAULT '',
  contact_whatsapp TEXT NOT NULL DEFAULT '',
  contact_address TEXT NOT NULL DEFAULT '',
  welcome_message TEXT NOT NULL DEFAULT 'Book a repair, schedule a live video checkup, or track your device status.',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 6. Customer Service Portal Accounts (simple Name + Mobile + PIN per business)
CREATE TABLE IF NOT EXISTS customer_portal_accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  customer_id UUID REFERENCES customers(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  phone TEXT NOT NULL,
  pin_hash TEXT NOT NULL,
  pin_salt TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (business_id, phone)
);

-- 7. Service Appointments (Repair Appointments + Video Consultations)
CREATE TABLE IF NOT EXISTS service_appointments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  appointment_code TEXT NOT NULL,
  appointment_type TEXT NOT NULL CHECK (appointment_type IN ('repair', 'video_consultation')),
  portal_account_id UUID REFERENCES customer_portal_accounts(id) ON DELETE SET NULL,
  customer_id UUID REFERENCES customers(id) ON DELETE SET NULL,
  customer_name TEXT NOT NULL,
  customer_phone TEXT NOT NULL,
  device_brand TEXT NOT NULL,
  device_model TEXT NOT NULL,
  device_imei TEXT NOT NULL DEFAULT '',
  problem_category TEXT NOT NULL DEFAULT 'Other',
  problem_description TEXT NOT NULL,
  appointment_date DATE NOT NULL,
  time_slot TEXT NOT NULL,
  duration_minutes INTEGER NOT NULL DEFAULT 30,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN (
    'pending',
    'confirmed',
    'rescheduled',
    'in_progress',
    'completed',
    'cancelled',
    'rejected'
  )),
  assigned_technician_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  assigned_technician_name TEXT NOT NULL DEFAULT '',
  attachment_file_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  diagnosis_notes TEXT NOT NULL DEFAULT '',
  estimated_cost NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (estimated_cost >= 0),
  estimate_status TEXT NOT NULL DEFAULT 'none' CHECK (estimate_status IN ('none', 'pending_approval', 'approved', 'rejected')),
  estimate_responded_at TIMESTAMPTZ,
  recommendation TEXT NOT NULL DEFAULT '' CHECK (recommendation IN ('', 'home_troubleshooting', 'physical_shop_repair')),
  converted_repair_job_id UUID REFERENCES repair_jobs(id) ON DELETE SET NULL,
  meeting_room_id TEXT NOT NULL DEFAULT '',
  meeting_access_hash TEXT NOT NULL DEFAULT '',
  recording_consent BOOLEAN NOT NULL DEFAULT FALSE,
  customer_notes TEXT NOT NULL DEFAULT '',
  owner_notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (business_id, appointment_code)
);

-- 8. In-Call Video Consultation Chat Messages
CREATE TABLE IF NOT EXISTS video_call_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  appointment_id UUID NOT NULL REFERENCES service_appointments(id) ON DELETE CASCADE,
  sender_role TEXT NOT NULL CHECK (sender_role IN ('customer', 'technician')),
  sender_name TEXT NOT NULL,
  message TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 9. Backup & Recovery Audit History
CREATE TABLE IF NOT EXISTS backup_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK (action IN ('export', 'restore')),
  status TEXT NOT NULL CHECK (status IN ('completed', 'failed')),
  record_counts_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  checksum TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  performed_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 10. Performance Indexes
CREATE INDEX IF NOT EXISTS idx_customer_portal_accounts_biz_phone
  ON customer_portal_accounts(business_id, phone);
CREATE INDEX IF NOT EXISTS idx_service_appointments_biz_date_slot
  ON service_appointments(business_id, appointment_date, time_slot);
CREATE INDEX IF NOT EXISTS idx_service_appointments_biz_status
  ON service_appointments(business_id, status, appointment_date);
CREATE INDEX IF NOT EXISTS idx_service_appointments_portal_acct
  ON service_appointments(business_id, portal_account_id);
CREATE INDEX IF NOT EXISTS idx_video_call_messages_appt
  ON video_call_messages(business_id, appointment_id, created_at);
CREATE INDEX IF NOT EXISTS idx_backup_logs_biz
  ON backup_logs(business_id, created_at DESC);

-- 11. Enable Row Level Security (RLS)
ALTER TABLE shop_booking_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE customer_portal_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE service_appointments ENABLE ROW LEVEL SECURITY;
ALTER TABLE video_call_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE backup_logs ENABLE ROW LEVEL SECURITY;

-- 12. Idempotent Tenant Isolation RLS Policies
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'shop_booking_settings' AND policyname = 'tenant_isolation_shop_booking_settings') THEN
    CREATE POLICY tenant_isolation_shop_booking_settings ON shop_booking_settings
      FOR ALL USING (public.is_business_member(business_id))
      WITH CHECK (public.is_business_member(business_id));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'customer_portal_accounts' AND policyname = 'tenant_isolation_customer_portal_accounts') THEN
    CREATE POLICY tenant_isolation_customer_portal_accounts ON customer_portal_accounts
      FOR ALL USING (public.is_business_member(business_id))
      WITH CHECK (public.is_business_member(business_id));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'service_appointments' AND policyname = 'tenant_isolation_service_appointments') THEN
    CREATE POLICY tenant_isolation_service_appointments ON service_appointments
      FOR ALL USING (public.is_business_member(business_id))
      WITH CHECK (public.is_business_member(business_id));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'video_call_messages' AND policyname = 'tenant_isolation_video_call_messages') THEN
    CREATE POLICY tenant_isolation_video_call_messages ON video_call_messages
      FOR ALL USING (public.is_business_member(business_id))
      WITH CHECK (public.is_business_member(business_id));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'backup_logs' AND policyname = 'tenant_isolation_backup_logs') THEN
    CREATE POLICY tenant_isolation_backup_logs ON backup_logs
      FOR ALL USING (public.is_business_member(business_id))
      WITH CHECK (public.is_business_member(business_id));
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
