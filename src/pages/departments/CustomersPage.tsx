import React, { useCallback, useEffect, useState } from 'react';
import { Plus, Search, Pencil, Eye } from 'lucide-react';
import { apiRequest, formatDate, formatMoney } from '../../lib/api';
import { useDebounce } from '../../lib/hooks';
import { useAuth } from '../../context/AuthContext';
import type { CustomerRecord, MobileDeviceRecord, RepairJobRecord } from '../../lib/types';
import {
  EmptyState,
  inputClass,
  labelClass,
  Modal,
  PageHeader,
  PaginationBar,
  primaryBtnClass,
  secondaryBtnClass,
  SegmentedTabs,
  StatusText,
} from '../../components/ui';

const PAGE_SIZE = 15;

export function CustomersPage() {
  const { business, hasPermission } = useAuth();
  const currency = business?.currency || 'USD';
  const canManage = hasPermission('manage_customers');

  const [customers, setCustomers] = useState<CustomerRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const debouncedSearch = useDebounce(search, 250);
  const [filter, setFilter] = useState<'all' | 'outstanding' | 'verified'>('all');
  const [page, setPage] = useState(1);

  // Add/Edit modal
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<CustomerRecord | null>(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [phoneVerified, setPhoneVerified] = useState(false);
  const [smsConsent, setSmsConsent] = useState(false);
  const [smsOptedOut, setSmsOptedOut] = useState(false);
  const [email, setEmail] = useState('');
  const [address, setAddress] = useState('');
  const [region, setRegion] = useState('');
  const [notes, setNotes] = useState('');
  const [segment, setSegment] = useState<'regular' | 'vip' | 'wholesale' | 'credit' | 'new'>('regular');
  const [loyaltyPoints, setLoyaltyPoints] = useState('0');
  const [communicationPref, setCommunicationPref] = useState<'sms' | 'whatsapp' | 'email' | 'phone' | 'none'>('sms');
  const [feedbackRating, setFeedbackRating] = useState('');
  const [feedbackNotes, setFeedbackNotes] = useState('');

  // Customer ledger detail modal
  const [detail, setDetail] = useState<{
    customer: CustomerRecord;
    sales: Array<{ id: string; sale_number: string; sale_date: string; total_amount: number; payment_status: string }>;
    payments: Array<{ id: string; amount: number; payment_method: string; payment_date: string; direction: string }>;
    receivables: Array<{ id: string; original_amount: number; amount_paid: number; due_date: string }>;
    devices?: MobileDeviceRecord[];
    repairs?: RepairJobRecord[];
  } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams({ filter });
      if (debouncedSearch.trim()) qs.set('search', debouncedSearch.trim());
      const res = await apiRequest<{ customers: CustomerRecord[] }>(`/api/customers?${qs.toString()}`);
      setCustomers(res.customers);
      setPage(1);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load customers.');
    } finally {
      setLoading(false);
    }
  }, [debouncedSearch, filter]);

  useEffect(() => {
    void load();
  }, [load]);

  const openCreate = () => {
    setEditing(null);
    setName('');
    setPhone('');
    setPhoneVerified(false);
    setSmsConsent(false);
    setSmsOptedOut(false);
    setEmail('');
    setAddress('');
    setRegion('');
    setNotes('');
    setSegment('regular');
    setLoyaltyPoints('0');
    setCommunicationPref('sms');
    setFeedbackRating('');
    setFeedbackNotes('');
    setFormError(null);
    setFormOpen(true);
  };

  const openEdit = (c: CustomerRecord) => {
    setEditing(c);
    setName(c.name);
    setPhone(c.phone);
    setPhoneVerified(c.phone_verified === 1);
    setSmsConsent(c.sms_consent === 1);
    setSmsOptedOut(c.sms_opted_out === 1);
    setEmail(c.email || '');
    setAddress(c.address || '');
    setRegion(c.region || '');
    setNotes(c.notes || '');
    setSegment(c.segment || 'regular');
    setLoyaltyPoints(String(c.loyalty_points ?? 0));
    setCommunicationPref(c.communication_pref || 'sms');
    setFeedbackRating(c.feedback_rating ? String(c.feedback_rating) : '');
    setFeedbackNotes(c.feedback_notes || '');
    setFormError(null);
    setFormOpen(true);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setSaving(true);
    try {
      const payload = {
        name: name.trim(),
        phone: phone.trim(),
        phoneVerified,
        smsConsent: smsOptedOut ? false : smsConsent,
        smsOptedOut,
        email: email.trim(),
        address: address.trim(),
        region: region.trim(),
        notes: notes.trim(),
        segment,
        loyaltyPoints: Math.max(0, Number(loyaltyPoints) || 0),
        communicationPref,
        feedbackRating: feedbackRating ? Number(feedbackRating) : null,
        feedbackNotes: feedbackNotes.trim(),
      };
      if (editing) {
        await apiRequest(`/api/customers/${editing.id}`, { method: 'PUT', body: payload });
      } else {
        await apiRequest('/api/customers', { method: 'POST', body: payload });
      }
      setFormOpen(false);
      await load();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to save customer.');
    } finally {
      setSaving(false);
    }
  };

  const openDetail = async (id: string) => {
    try {
      const [res, mobileHistory] = await Promise.all([
        apiRequest<{
          customer: CustomerRecord;
          sales: Array<{ id: string; sale_number: string; sale_date: string; total_amount: number; payment_status: string }>;
          payments: Array<{ id: string; amount: number; payment_method: string; payment_date: string; direction: string }>;
          receivables: Array<{ id: string; original_amount: number; amount_paid: number; due_date: string }>;
        }>(`/api/customers/${id}`),
        apiRequest<{ devices: MobileDeviceRecord[]; repairs: RepairJobRecord[] }>(
          `/api/mobile/customers/${id}/history`
        ).catch(() => ({ devices: [], repairs: [] })),
      ]);
      setDetail({
        ...res,
        devices: mobileHistory.devices || [],
        repairs: mobileHistory.repairs || [],
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load customer profile.');
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Customers"
        subtitle="Private customer directory with validated contact details, SMS reminder consent, purchase ledgers, and outstanding balances."
        actions={
          canManage ? (
            <button type="button" onClick={openCreate} className={primaryBtnClass}>
              <Plus className="w-4 h-4" />
              <span>Add Customer</span>
            </button>
          ) : null
        }
      />

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="relative flex-1 min-w-[240px] max-w-md">
          <Search className="w-4 h-4 text-[#8E9397] absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search by name, phone, email, or region..."
            className={`${inputClass} pl-9`}
          />
        </div>
        <SegmentedTabs
          active={filter}
          onChange={setFilter}
          tabs={[
            { id: 'all', label: 'All Customers' },
            { id: 'outstanding', label: 'With Balance Due' },
            { id: 'verified', label: 'Verified Phone' },
          ]}
        />
      </div>

      {error && (
        <div className="rounded-lg border border-[#C45A28]/30 bg-[#FEF3EE] px-4 py-3 text-xs text-[#9A3E14]">
          {error}
        </div>
      )}

      {loading ? (
        <div className="bg-white border border-[#E5E0D8] rounded-lg p-8 text-center text-sm text-[#5C6268]">
          Loading customer directory...
        </div>
      ) : customers.length === 0 ? (
        <EmptyState
          title="No customer records found"
          description="Add your customers to track purchase history, payments, credit balances, SMS reminder consent, and regional performance."
          action={
            canManage ? (
              <button type="button" onClick={openCreate} className={primaryBtnClass}>
                <Plus className="w-4 h-4" />
                <span>Add First Customer</span>
              </button>
            ) : undefined
          }
        />
      ) : (
        <div className="bg-white border border-[#E5E0D8] rounded-lg overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#E5E0D8] text-xs font-medium text-[#5C6268]">
                  <th className="py-3 px-5">Customer</th>
                  <th className="py-3 px-4">Mobile / Phone</th>
                  <th className="py-3 px-4">SMS Consent</th>
                  <th className="py-3 px-4">Region</th>
                  <th className="py-3 px-4 text-right">Total Purchases</th>
                  <th className="py-3 px-4 text-right">Total Payments</th>
                  <th className="py-3 px-4 text-right">Outstanding</th>
                  <th className="py-3 px-5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#F0ECE4] text-sm">
                {customers.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map((c) => (
                  <tr key={c.id} className="hover:bg-[#FAF8F5]">
                    <td className="py-3 px-5">
                      <p className="font-medium text-[#1F2421]">{c.name}</p>
                      <p className="text-xs text-[#5C6268]">
                        {[
                          c.segment ? c.segment.toUpperCase() : null,
                          c.loyalty_points ? `${c.loyalty_points} pts` : null,
                          c.email || null,
                        ]
                          .filter(Boolean)
                          .join(' · ') || '—'}
                      </p>
                    </td>
                    <td className="py-3 px-4 font-mono text-xs text-[#373D39]">
                      <span>{c.phone}</span>
                      {c.phone_verified === 1 && (
                        <span className="ml-2 font-sans text-[#3B4B36] font-medium">Verified</span>
                      )}
                    </td>
                    <td className="py-3 px-4 text-xs whitespace-nowrap">
                      {c.sms_opted_out === 1 ? (
                        <span className="text-[#C45A28] font-medium">Opted out</span>
                      ) : c.sms_consent === 1 ? (
                        <span className="text-[#3B4B36] font-medium">Consented</span>
                      ) : (
                        <span className="text-[#8E9397]">Not recorded</span>
                      )}
                    </td>
                    <td className="py-3 px-4 text-xs text-[#5C6268]">{c.region || '—'}</td>
                    <td className="py-3 px-4 text-right font-mono text-xs tabular-nums text-[#1F2421]">
                      {formatMoney(c.total_purchases || 0, currency)}
                    </td>
                    <td className="py-3 px-4 text-right font-mono text-xs tabular-nums text-[#3B4B36]">
                      {formatMoney(c.total_payments || 0, currency)}
                    </td>
                    <td
                      className={`py-3 px-4 text-right font-mono text-xs font-semibold tabular-nums ${
                        (c.outstanding_balance || 0) > 0 ? 'text-[#C45A28]' : 'text-[#5C6268]'
                      }`}
                    >
                      {formatMoney(c.outstanding_balance || 0, currency)}
                    </td>
                    <td className="py-3 px-5 text-right">
                      <div className="inline-flex items-center gap-3">
                        <button
                          type="button"
                          onClick={() => openDetail(c.id)}
                          className="inline-flex items-center gap-1 text-xs font-medium text-[#4A5D44] hover:underline cursor-pointer"
                        >
                          <Eye className="w-3.5 h-3.5" />
                          <span>Ledger</span>
                        </button>
                        {canManage && (
                          <button
                            type="button"
                            onClick={() => openEdit(c)}
                            className="inline-flex items-center gap-1 text-xs font-medium text-[#5C6268] hover:text-[#1F2421] cursor-pointer"
                          >
                            <Pencil className="w-3.5 h-3.5" />
                            <span>Edit</span>
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <PaginationBar
            page={page}
            pageSize={PAGE_SIZE}
            total={customers.length}
            onPageChange={setPage}
          />
        </div>
      )}

      {/* Add/Edit Modal */}
      <Modal
        open={formOpen}
        onClose={() => setFormOpen(false)}
        title={editing ? 'Edit Customer' : 'Add Customer'}
        subtitle="Customer contact details and SMS consent preferences remain strictly isolated to your business workspace."
      >
        <form onSubmit={handleSave} className="space-y-4">
          {formError && (
            <div className="rounded-md border border-[#C45A28]/30 bg-[#FEF3EE] px-3.5 py-2.5 text-xs text-[#9A3E14]">
              {formError}
            </div>
          )}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className={labelClass}>Customer Name</label>
              <input
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Full name or company"
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>Mobile / Phone Number</label>
              <input
                type="tel"
                required
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                placeholder="+91 98765 43210"
                className={`${inputClass} font-mono`}
              />
            </div>
          </div>

          <div className="space-y-2.5 rounded-md border border-[#E5E0D8] bg-[#FAF8F5] p-3.5">
            <label className="flex items-center gap-2 text-xs text-[#373D39] cursor-pointer">
              <input
                type="checkbox"
                checked={phoneVerified}
                onChange={(e) => setPhoneVerified(e.target.checked)}
                className="accent-[#4A5D44]"
              />
              <span>Mark mobile number as verified by staff</span>
            </label>

            <label className="flex items-start gap-2 text-xs text-[#373D39] cursor-pointer">
              <input
                type="checkbox"
                checked={smsConsent && !smsOptedOut}
                disabled={smsOptedOut}
                onChange={(e) => setSmsConsent(e.target.checked)}
                className="mt-0.5 accent-[#4A5D44]"
              />
              <span>
                Customer consented to receive payment reminder SMS messages on due dates and
                scheduled follow-ups
              </span>
            </label>

            <label className="flex items-start gap-2 text-xs text-[#9A3E14] cursor-pointer">
              <input
                type="checkbox"
                checked={smsOptedOut}
                onChange={(e) => {
                  const opted = e.target.checked;
                  setSmsOptedOut(opted);
                  if (opted) setSmsConsent(false);
                }}
                className="mt-0.5 accent-[#C45A28]"
              />
              <span>
                Customer opted out of SMS reminders (automatically cancels all future scheduled
                reminders)
              </span>
            </label>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className={labelClass}>Email (optional)</label>
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="customer@example.com"
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>City / Region (optional)</label>
              <input
                type="text"
                value={region}
                onChange={(e) => setRegion(e.target.value)}
                placeholder="Used for regional analytics"
                className={inputClass}
              />
            </div>
          </div>

          <div>
            <label className={labelClass}>Address (optional)</label>
            <input
              type="text"
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              placeholder="Street, city, postal code"
              className={inputClass}
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <label className={labelClass}>Customer Segment</label>
              <select
                value={segment}
                onChange={(e) =>
                  setSegment(e.target.value as 'regular' | 'vip' | 'wholesale' | 'credit' | 'new')
                }
                className={inputClass}
              >
                <option value="regular">Regular</option>
                <option value="vip">VIP</option>
                <option value="wholesale">Wholesale</option>
                <option value="credit">Credit / Udhaar</option>
                <option value="new">New</option>
              </select>
            </div>
            <div>
              <label className={labelClass}>Loyalty Points</label>
              <input
                type="number"
                min="0"
                step="1"
                value={loyaltyPoints}
                onChange={(e) => setLoyaltyPoints(e.target.value)}
                className={`${inputClass} font-mono`}
              />
            </div>
            <div>
              <label className={labelClass}>Preferred Contact</label>
              <select
                value={communicationPref}
                onChange={(e) =>
                  setCommunicationPref(e.target.value as 'sms' | 'whatsapp' | 'email' | 'phone' | 'none')
                }
                className={inputClass}
              >
                <option value="sms">SMS</option>
                <option value="whatsapp">WhatsApp</option>
                <option value="phone">Phone Call</option>
                <option value="email">Email</option>
                <option value="none">Do Not Contact</option>
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <label className={labelClass}>Feedback Rating (1-5)</label>
              <select
                value={feedbackRating}
                onChange={(e) => setFeedbackRating(e.target.value)}
                className={inputClass}
              >
                <option value="">Not recorded</option>
                <option value="5">5 — Excellent</option>
                <option value="4">4 — Good</option>
                <option value="3">3 — Average</option>
                <option value="2">2 — Needs Improvement</option>
                <option value="1">1 — Poor</option>
              </select>
            </div>
            <div className="sm:col-span-2">
              <label className={labelClass}>Customer Feedback Notes</label>
              <input
                type="text"
                value={feedbackNotes}
                onChange={(e) => setFeedbackNotes(e.target.value)}
                placeholder="Optional service or product feedback"
                className={inputClass}
              />
            </div>
          </div>

          <div>
            <label className={labelClass}>Customer Notes</label>
            <textarea
              rows={2}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Payment terms, delivery preferences, or account notes"
              className={inputClass}
            />
          </div>

          <div className="flex justify-end gap-2.5 pt-3 border-t border-[#E5E0D8]">
            <button type="button" onClick={() => setFormOpen(false)} className={secondaryBtnClass}>
              Cancel
            </button>
            <button type="submit" disabled={saving} className={primaryBtnClass}>
              {saving ? 'Saving...' : editing ? 'Save Changes' : 'Add Customer'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Customer Ledger Modal */}
      <Modal
        open={Boolean(detail)}
        onClose={() => setDetail(null)}
        title={detail?.customer.name || 'Customer Ledger'}
        subtitle={
          detail
            ? `${detail.customer.phone}${detail.customer.email ? ` · ${detail.customer.email}` : ''}`
            : undefined
        }
        maxWidth="max-w-2xl"
      >
        {detail && (
          <div className="space-y-6">
            <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-xs text-[#5C6268] pb-3 border-b border-[#E5E0D8]">
              <span>
                Segment:{' '}
                <strong className="text-[#1F2421] font-medium uppercase">
                  {detail.customer.segment || 'regular'}
                </strong>
              </span>
              <span>
                Loyalty Points:{' '}
                <strong className="text-[#1F2421] font-mono font-medium">
                  {detail.customer.loyalty_points ?? 0}
                </strong>
              </span>
              <span>
                Preferred Contact:{' '}
                <strong className="text-[#1F2421] font-medium uppercase">
                  {detail.customer.communication_pref || 'sms'}
                </strong>
              </span>
              {detail.customer.feedback_rating && (
                <span>
                  Rating:{' '}
                  <strong className="text-[#4A5D44] font-mono font-medium">
                    {detail.customer.feedback_rating}/5
                  </strong>
                </span>
              )}
              <span>
                SMS Payment Reminders:{' '}
                <strong className="text-[#1F2421] font-medium">
                  {detail.customer.sms_opted_out === 1
                    ? 'Opted Out'
                    : detail.customer.sms_consent === 1
                      ? 'Consented'
                      : 'Consent Not Recorded'}
                </strong>
              </span>
              {detail.customer.address && <span>Address: {detail.customer.address}</span>}
            </div>
            {detail.customer.feedback_notes && (
              <p className="text-xs text-[#3B4B36] bg-[#F4F8F2] border border-[#D4E2CE] rounded-md p-3">
                <strong className="font-semibold">Customer Feedback:</strong> {detail.customer.feedback_notes}
              </p>
            )}
            {detail.customer.notes && (
              <p className="text-xs text-[#5C6268] bg-[#FAF8F5] border border-[#E5E0D8] rounded-md p-3">
                {detail.customer.notes}
              </p>
            )}

            <div>
              <h3 className="text-xs font-semibold text-[#1F2421] mb-2">
                Purchase History ({detail.sales.length})
              </h3>
              {detail.sales.length === 0 ? (
                <p className="text-xs text-[#5C6268]">No sales recorded for this customer yet.</p>
              ) : (
                <table className="w-full text-left text-xs border-collapse">
                  <thead>
                    <tr className="border-b border-[#E5E0D8] text-[#5C6268]">
                      <th className="py-2">Sale #</th>
                      <th className="py-2">Date</th>
                      <th className="py-2">Status</th>
                      <th className="py-2 text-right">Total</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#F0ECE4]">
                    {detail.sales.map((s) => (
                      <tr key={s.id}>
                        <td className="py-2 font-mono">{s.sale_number}</td>
                        <td className="py-2 text-[#5C6268]">{formatDate(s.sale_date)}</td>
                        <td className="py-2">
                          <StatusText status={s.payment_status} />
                        </td>
                        <td className="py-2 text-right font-mono tabular-nums">
                          {formatMoney(s.total_amount, currency)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>

            <div>
              <h3 className="text-xs font-semibold text-[#1F2421] mb-2">
                Payment History ({detail.payments.length})
              </h3>
              {detail.payments.length === 0 ? (
                <p className="text-xs text-[#5C6268]">No payments recorded yet.</p>
              ) : (
                <table className="w-full text-left text-xs border-collapse">
                  <thead>
                    <tr className="border-b border-[#E5E0D8] text-[#5C6268]">
                      <th className="py-2">Date</th>
                      <th className="py-2">Method</th>
                      <th className="py-2">Type</th>
                      <th className="py-2 text-right">Amount</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#F0ECE4]">
                    {detail.payments.map((p) => (
                      <tr key={p.id}>
                        <td className="py-2 text-[#5C6268]">{formatDate(p.payment_date)}</td>
                        <td className="py-2">{p.payment_method}</td>
                        <td className="py-2">
                          <StatusText status={p.direction} />
                        </td>
                        <td className="py-2 text-right font-mono tabular-nums">
                          {formatMoney(p.amount, currency)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>

            {detail.devices && detail.devices.length > 0 && (
              <div>
                <h3 className="text-xs font-semibold text-[#1F2421] mb-2">
                  Purchased Devices &amp; Warranty ({detail.devices.length})
                </h3>
                <table className="w-full text-left text-xs border-collapse">
                  <thead>
                    <tr className="border-b border-[#E5E0D8] text-[#5C6268]">
                      <th className="py-2">Device</th>
                      <th className="py-2">IMEI</th>
                      <th className="py-2">Warranty Expiry</th>
                      <th className="py-2 text-right">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#F0ECE4]">
                    {detail.devices.map((dev) => (
                      <tr key={dev.id}>
                        <td className="py-2 font-medium text-[#1F2421]">
                          {dev.brand} {dev.model}
                        </td>
                        <td className="py-2 font-mono text-[#5C6268]">
                          {dev.imei_1 || dev.serial_number || '—'}
                        </td>
                        <td className="py-2 text-[#5C6268]">
                          {dev.warranty_expiry_date ? formatDate(dev.warranty_expiry_date) : 'No warranty'}
                        </td>
                        <td className="py-2 text-right">
                          <StatusText
                            status={
                              dev.warranty_status === 'active'
                                ? 'active'
                                : dev.warranty_status === 'expired'
                                  ? 'overdue'
                                  : 'disabled'
                            }
                          />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {detail.repairs && detail.repairs.length > 0 && (
              <div>
                <h3 className="text-xs font-semibold text-[#1F2421] mb-2">
                  Repair History ({detail.repairs.length})
                </h3>
                <table className="w-full text-left text-xs border-collapse">
                  <thead>
                    <tr className="border-b border-[#E5E0D8] text-[#5C6268]">
                      <th className="py-2">Ticket</th>
                      <th className="py-2">Device &amp; Issue</th>
                      <th className="py-2">Stage</th>
                      <th className="py-2 text-right">Total</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#F0ECE4]">
                    {detail.repairs.map((r) => (
                      <tr key={r.id}>
                        <td className="py-2 font-mono">{r.ticket_number}</td>
                        <td className="py-2 text-[#373D39]">
                          {r.device_brand} {r.device_model} — {r.problem_description}
                        </td>
                        <td className="py-2">
                          <StatusText status={r.status} />
                        </td>
                        <td className="py-2 text-right font-mono tabular-nums">
                          {formatMoney(r.total_charge, currency)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </Modal>
    </div>
  );
}
