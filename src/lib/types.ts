export type BusinessMode = 'mobile_shop' | 'retail' | 'wholesale' | 'service' | 'general';

export type UserRole =
  | 'owner'
  | 'manager'
  | 'sales_staff'
  | 'technician'
  | 'employee'
  | 'accountant'
  | 'staff';

export interface AuthUser {
  id: string;
  email: string;
  fullName: string;
  role: UserRole;
  mfaEnabled: boolean;
  permissions: string[];
}

export interface BusinessProfile {
  id: string;
  name: string;
  businessType: string;
  businessMode?: BusinessMode;
  gstin?: string;
  country: string;
  currency: string;
  isDemo?: boolean;
  timezone?: string;
  dateFormat?: string;
  address?: string;
  phone?: string;
  email?: string;
  taxLabel?: string;
  taxRatePercent?: number;
  invoicePrefix?: string;
  invoiceFooter?: string;
}

export interface MobileDeviceRecord {
  id: string;
  product_id: string | null;
  supplier_id: string | null;
  purchase_invoice_id: string | null;
  brand: string;
  model: string;
  variant: string;
  ram: string;
  storage: string;
  color: string;
  condition: 'New' | 'Refurbished' | 'Open Box' | 'Used';
  imei_1: string;
  imei_2: string;
  serial_number: string;
  purchase_price: number;
  selling_price: number;
  stock_location: string;
  warranty_months: number;
  warranty_start_date: string | null;
  warranty_expiry_date: string | null;
  warranty_status?: 'active' | 'expired' | 'none';
  status: 'in_stock' | 'sold' | 'returned' | 'exchanged' | 'reserved' | 'defective';
  sale_id: string | null;
  customer_id: string | null;
  customer_name?: string | null;
  customer_phone?: string | null;
  sold_at: string | null;
  notes: string;
  created_at: string;
}

export interface AccessoryRecord {
  id: string;
  name: string;
  sku: string;
  category: string;
  product_type: 'accessory' | 'spare_part';
  brand: string;
  variant: string;
  color: string;
  purchase_cost: number | null;
  selling_price: number;
  current_stock: number;
  min_stock_level: number;
  stock_location: string;
  warranty_months: number;
  hsn_code: string;
  gst_rate_percent: number | null;
  unit: string;
  units_sold: number;
  sales_revenue: number;
  is_low_stock: boolean;
}

export interface SupplierRecord {
  id: string;
  name: string;
  contact_person: string;
  phone: string;
  email: string;
  gstin: string;
  address: string;
  notes: string;
  total_purchased: number;
  total_paid: number;
  outstanding_balance: number;
  invoice_count: number;
  created_at: string;
}

export interface PurchaseInvoiceRecord {
  id: string;
  supplier_id: string;
  supplier_name: string;
  supplier_phone?: string;
  invoice_number: string;
  purchase_date: string;
  due_date: string | null;
  subtotal: number;
  tax_amount: number;
  total_amount: number;
  amount_paid: number;
  outstanding_balance: number;
  payment_status: 'paid' | 'partial' | 'unpaid';
  status: 'received' | 'returned' | 'partially_returned';
  notes: string;
  items: Array<{
    id: string;
    description: string;
    quantity: number;
    unit_cost: number;
    line_total: number;
    imei_list?: Array<{ imei1: string; imei2?: string; serialNumber?: string }>;
  }>;
  created_at: string;
}

export interface RepairJobRecord {
  id: string;
  ticket_number: string;
  customer_id: string | null;
  customer_name: string;
  customer_phone: string;
  device_brand: string;
  device_model: string;
  device_imei: string;
  device_serial: string;
  problem_category?: string;
  problem_description: string;
  diagnosis?: string;
  parts_used?: string;
  device_condition: string;
  accessories_submitted: string;
  assigned_technician_id: string | null;
  assigned_technician_name: string;
  status:
    | 'appointment_booked'
    | 'received'
    | 'diagnosing'
    | 'waiting_for_parts'
    | 'in_progress'
    | 'ready'
    | 'delivered'
    | 'cancelled';
  estimated_cost?: number | null;
  estimate_approval_status?: 'not_sent' | 'pending' | 'approved' | 'rejected';
  estimate_approved_at?: string | null;
  appointment_id?: string | null;
  parts_cost: number;
  labor_charge: number;
  total_charge: number;
  amount_paid: number;
  payment_status: 'paid' | 'partial' | 'unpaid';
  estimated_delivery_date: string | null;
  delivered_at: string | null;
  warranty_days: number;
  warranty_expiry_date: string | null;
  notes: string;
  history?: Array<{
    id: string;
    status: string;
    note: string;
    notified_customer: number;
    created_at: string;
  }>;
  created_at: string;
}

export interface MobileDashboardData {
  kpis: {
    todaySales: number;
    monthlyRevenue: number;
    grossProfit: number;
    totalPhonesSold: number;
    accessoriesSold: number;
    pendingRepairJobs: number;
    devicesInStock: number;
    lowStockCount: number;
    customerOutstanding: number;
    supplierOutstanding: number;
  };
  lowStockProducts: Array<{
    id: string;
    name: string;
    sku: string;
    product_type: string;
    current_stock: number;
    min_stock_level: number;
  }>;
  bestSellingBrands: Array<{ brand: string; units: number; revenue: number }>;
  bestSellingModels: Array<{ label: string; brand: string; model: string; units: number; revenue: number }>;
}

export interface CustomerRecord {
  id: string;
  name: string;
  phone: string;
  phone_verified: number;
  sms_consent?: number;
  sms_opted_out?: number;
  email: string;
  address: string;
  region: string;
  notes: string;
  segment?: 'regular' | 'vip' | 'wholesale' | 'credit' | 'new';
  loyalty_points?: number;
  communication_pref?: 'sms' | 'whatsapp' | 'email' | 'phone' | 'none';
  feedback_rating?: number | null;
  feedback_notes?: string;
  total_purchases?: number;
  sales_count?: number;
  total_payments?: number;
  outstanding_balance?: number;
  created_at: string;
}

export interface ProductRecord {
  id: string;
  name: string;
  sku: string;
  category: string;
  purchase_cost: number | null;
  selling_price: number;
  current_stock: number;
  min_stock_level: number;
  track_stock: number;
  unit: string;
  stock_location?: string;
  expiry_date?: string | null;
  created_at: string;
}

export interface StockMovementRecord {
  id: string;
  product_id: string;
  product_name: string;
  sku: string;
  unit: string;
  movement_type: 'in' | 'out' | 'adjustment' | 'sale' | 'return';
  quantity_delta: number;
  balance_after: number;
  reference_type: string;
  reason: string;
  performed_by_name: string | null;
  created_at: string;
}

export interface SaleRecord {
  id: string;
  sale_number: string;
  customer_id: string | null;
  customer_name: string | null;
  sale_date: string;
  subtotal: number;
  discount_amount: number;
  tax_amount: number;
  total_amount: number;
  amount_paid: number;
  payment_method: string;
  payment_status: 'paid' | 'partial' | 'unpaid';
  status: 'completed' | 'returned' | 'partially_returned';
  notes: string;
  created_by_name?: string;
  created_at: string;
}

export interface ReceivableRecord {
  id: string;
  customer_id: string;
  customer_name: string;
  customer_phone: string;
  sms_consent?: number;
  sms_opted_out?: number;
  sms_reminder_enabled?: number;
  reminder_paused?: number;
  sale_id: string | null;
  sale_number: string | null;
  original_amount: number;
  amount_paid: number;
  remaining_balance: number;
  due_date: string;
  status: 'open' | 'overdue' | 'settled';
  notes: string;
  active_reminder?: {
    id: string;
    status: string;
    scheduled_date: string;
    followup_number: number;
  } | null;
  payment_history: Array<{
    id: string;
    amount: number;
    payment_method: string;
    payment_date: string;
    reference_number: string;
    notes: string;
  }>;
}

export interface SmsReminderRecord {
  id: string;
  customer_id: string;
  customer_name: string;
  receivable_id: string;
  phone: string;
  scheduled_date: string;
  reminder_type: 'due_date' | 'followup' | 'manual';
  followup_number: number;
  dlt_template_id: string;
  message_body: string;
  status: 'scheduled' | 'paused' | 'sent' | 'test_mode' | 'cancelled' | 'failed';
  retry_count: number;
  max_retries: number;
  cancelled_reason: string;
  remaining_balance: number;
  sms_consent: number;
  sms_opted_out: number;
  last_attempt_at: string | null;
  created_at: string;
}

export interface UploadedFileRecord {
  id: string;
  original_name: string;
  mime_type: string;
  size_bytes: number;
  entity_type: string;
  entity_id: string;
  uploaded_by_name: string | null;
  created_at: string;
}

export interface PaymentRecord {
  id: string;
  direction: 'inflow' | 'outflow';
  customer_name: string | null;
  amount: number;
  payment_method: string;
  payment_date: string;
  reference_number: string;
  notes: string;
  recorded_by_name: string | null;
  created_at: string;
}

export interface ExpenseRecord {
  id: string;
  category: string;
  amount: number;
  expense_date: string;
  payment_method: string;
  vendor: string;
  notes: string;
  recorded_by_name: string | null;
  created_at: string;
}

export interface InvoiceRecord {
  id: string;
  invoice_number: string;
  customer_id: string | null;
  customer_name: string | null;
  customer_phone?: string | null;
  customer_email?: string | null;
  customer_address?: string | null;
  invoice_date: string;
  due_date: string;
  subtotal: number;
  discount_amount: number;
  tax_label: string;
  tax_rate: number;
  tax_amount: number;
  total_amount: number;
  amount_paid: number;
  payment_status: 'paid' | 'partial' | 'unpaid';
  notes: string;
  created_at: string;
}

export interface NotificationRecord {
  id: string;
  type:
    | 'payment_reminder'
    | 'overdue_payment'
    | 'low_stock'
    | 'sales_alert'
    | 'unusual_expense'
    | 'appointment'
    | 'appointment_booking'
    | 'video_call'
    | 'video_consultation'
    | 'repair_update'
    | 'system';
  severity: 'info' | 'warning' | 'critical';
  title: string;
  message: string;
  is_read: number;
  created_at: string;
}

export interface BusinessActionItem {
  id: string;
  business_id: string;
  action_key: string;
  category: 'sales_decline' | 'overdue_payment' | 'low_stock' | 'expense_spike' | 'outstanding_balance';
  severity: 'info' | 'warning' | 'critical';
  title: string;
  what_happened: string;
  supporting_metric: string;
  date_range: string;
  supporting_records: Array<Record<string, unknown>>;
  why_it_matters: string;
  suggested_action: string;
  data_limitations: string;
  status: 'open' | 'resolved' | 'dismissed';
  resolved_by: string | null;
  resolved_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface TestSmsLogRecord {
  id: string;
  business_id: string;
  user_id: string;
  sent_by_name?: string | null;
  phone: string;
  message: string;
  gateway_status: string;
  mode: string;
  created_at: string;
}

export interface ImportFieldSpec {
  key: string;
  label: string;
  required: boolean;
  type: 'string' | 'number' | 'integer' | 'date' | 'phone' | 'email';
  aliases: string[];
}

export interface DataImportRecord {
  id: string;
  file_name: string;
  file_type: 'csv' | 'xlsx';
  target_entity: 'customers' | 'products' | 'expenses' | 'sales';
  status: 'previewed' | 'validated' | 'confirmed' | 'cancelled';
  total_rows: number;
  valid_rows: number;
  imported_rows: number;
  duplicate_rows: number;
  skipped_rows: number;
  invalid_rows: number;
  uploaded_by_name?: string | null;
  created_at: string;
  confirmed_at: string | null;
}

export interface ImportValidationIssue {
  rowNumber: number;
  type: 'missing_value' | 'duplicate' | 'invalid_date' | 'invalid_number' | 'invalid_format';
  field: string;
  message: string;
}

export interface ImportValidationReport {
  importId: string;
  targetEntity: 'customers' | 'products' | 'expenses' | 'sales';
  totalRows: number;
  validRows: number;
  invalidRows: number;
  duplicateRows: number;
  missingValueCount: number;
  invalidDateCount: number;
  invalidNumberCount: number;
  issues: ImportValidationIssue[];
  cleanedPreview: Array<Record<string, unknown>>;
}

export interface UserBusinessOption {
  id: string;
  name: string;
  businessType: string;
  businessMode: BusinessMode;
  currency: string;
  country: string;
  gstin: string;
  role: string;
  isActive: boolean;
}

export interface ShopBookingSettings {
  business_id: string;
  portal_slug: string;
  portal_enabled: number;
  working_days: string[];
  open_time: string;
  close_time: string;
  slot_duration_minutes: number;
  blocked_dates: string[];
  blocked_slots: Array<{ date: string; time: string; reason?: string }>;
  video_consultation_enabled: number;
  recording_enabled: number;
  contact_phone: string;
  contact_address: string;
  contact_hours_note: string;
}

export interface ServiceAppointmentRecord {
  id: string;
  business_id: string;
  reference_code: string;
  appointment_type: 'repair' | 'video_consultation';
  customer_account_id?: string | null;
  customer_id?: string | null;
  customer_name: string;
  customer_phone: string;
  device_brand: string;
  device_model: string;
  device_imei?: string;
  problem_category: string;
  problem_description: string;
  appointment_date: string;
  appointment_time: string;
  duration_minutes: number;
  status: 'pending' | 'requested' | 'confirmed' | 'in_progress' | 'completed' | 'cancelled' | 'rejected' | 'rescheduled';
  assigned_technician_id?: string | null;
  assigned_technician_name: string;
  video_room_id?: string | null;
  video_session_status?: 'not_applicable' | 'scheduled' | 'active' | 'ended';
  consultation_notes: string;
  diagnosis: string;
  estimated_cost: number | null;
  estimate_approval_status: 'not_sent' | 'pending' | 'approved' | 'rejected';
  estimate_approved_at?: string | null;
  recommendation: '' | 'home_troubleshooting' | 'physical_shop_repair';
  repair_job_id?: string | null;
  converted_repair_job_id?: string | null;
  attachment_file_ids: string[];
  cancellation_reason: string;
  created_at: string;
  updated_at: string;
}

export interface VideoJoinPayload {
  roomId: string;
  ticket: string;
  wsPath: string;
  role: 'customer' | 'technician';
  displayName: string;
  recordingEnabled: boolean;
  iceServers: Array<{ urls: string | string[]; username?: string; credential?: string }>;
  turnConfigured: boolean;
  appointment: {
    id: string;
    referenceCode: string;
    customerName: string;
    device: string;
    date: string;
    time: string;
  };
  chatHistory: Array<{
    id: string;
    sender_role: 'customer' | 'technician';
    sender_name: string;
    message: string;
    created_at: string;
  }>;
}

export interface AssistantInsightResponse {
  aiMode: 'gemini_grounded' | 'deterministic_grounded';
  currency: string;
  period: string;
  summary: {
    totalRevenue: number;
    last30Revenue: number;
    prev30Revenue: number;
    revenueTrendPct: number | null;
    totalExpenses: number;
    netProfit: number;
    outstandingReceivables: number;
    overdueCount: number;
    lowStockCount: number;
    pendingRepairs: number;
    devicesInStock: number;
    activeAppointments: number;
    forecast30DaySales: number | null;
    forecastBasis: string;
  };
  topProducts: Array<{ name: string; units: number; revenue: number }>;
  unusualTransactions: Array<{
    type: string;
    date: string;
    reference: string;
    amount: number;
    reason: string;
  }>;
  recommendations: Array<{
    priority: 'high' | 'medium' | 'info';
    title: string;
    detail: string;
    actionPath: string;
  }>;
  suggestedQuestions: string[];
}

export interface AssistantAnswerResponse {
  question: string;
  answer: string;
  period: string;
  aiMode: 'gemini_grounded' | 'deterministic_grounded';
  supportingMetrics: Array<{ label: string; value: string }>;
  dataSources: string[];
  disclaimer: string;
}

export interface BackupStatusResponse {
  databaseRuntime: string;
  businessName: string;
  counts: {
    customers: number;
    products: number;
    sales: number;
    expenses: number;
    receivables: number;
    invoices: number;
    mobileDevices: number;
    repairJobs: number;
    appointments: number;
  };
  logs: Array<{
    id: string;
    action: 'export' | 'restore';
    status: 'completed' | 'failed';
    record_count: number;
    size_bytes: number;
    checksum_sha256: string;
    notes: string;
    created_at: string;
  }>;
}


