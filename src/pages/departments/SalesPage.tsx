import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Plus, Search, RotateCcw, Trash2, Eye } from 'lucide-react';
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
} from 'recharts';
import { apiRequest, formatDate, formatMoney, todayIso } from '../../lib/api';
import { useDebounce } from '../../lib/hooks';
import { useAuth } from '../../context/AuthContext';
import type { CustomerRecord, ProductRecord, SaleRecord } from '../../lib/types';
import {
  EmptyState,
  inputClass,
  labelClass,
  Modal,
  PageHeader,
  PaginationBar,
  primaryBtnClass,
  secondaryBtnClass,
  StatusText,
} from '../../components/ui';

const PAGE_SIZE = 15;

interface SaleLineDraft {
  productId: string;
  description: string;
  quantity: number;
  unitPrice: number;
  discountAmount: number;
}

const PAYMENT_METHODS = ['Cash', 'Bank Transfer', 'Card', 'Mobile Money / UPI', 'Cheque', 'Credit'];

function makeIdempotencyKey() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `sale-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function SalesPage() {
  const { business, hasPermission } = useAuth();
  const currency = business?.currency || 'USD';
  const canManage = hasPermission('manage_sales');
  const canViewCustomers = hasPermission('view_customers');

  const [sales, setSales] = useState<SaleRecord[]>([]);
  const [customers, setCustomers] = useState<CustomerRecord[]>([]);
  const [products, setProducts] = useState<ProductRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Filters
  const [search, setSearch] = useState('');
  const debouncedSearch = useDebounce(search, 250);
  const [statusFilter, setStatusFilter] = useState('all');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [page, setPage] = useState(1);

  // Create Sale Modal
  const [createOpen, setCreateOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [idempotencyKey, setIdempotencyKey] = useState<string>(makeIdempotencyKey);
  const [customerId, setCustomerId] = useState('');
  const [saleDate, setSaleDate] = useState(todayIso());
  const [paymentMethod, setPaymentMethod] = useState('Cash');
  const [orderDiscount, setOrderDiscount] = useState(0);
  const [taxRate, setTaxRate] = useState(business?.taxRatePercent || 0);
  const [amountPaidInput, setAmountPaidInput] = useState<string>('');
  const [paidFully, setPaidFully] = useState(true);
  const [dueDate, setDueDate] = useState(
    new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
  );
  const [smsReminderEnabled, setSmsReminderEnabled] = useState(true);
  const [notes, setNotes] = useState('');
  const [lines, setLines] = useState<SaleLineDraft[]>([
    { productId: '', description: '', quantity: 1, unitPrice: 0, discountAmount: 0 },
  ]);

  // Sale detail modal
  const [detailSale, setDetailSale] = useState<{
    sale: SaleRecord;
    items: Array<{ id: string; description: string; quantity: number; unit_price: number; line_total: number }>;
    payments: Array<{ id: string; amount: number; payment_method: string; payment_date: string }>;
  } | null>(null);
  const [returning, setReturning] = useState(false);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams();
      if (debouncedSearch.trim()) qs.set('search', debouncedSearch.trim());
      if (statusFilter !== 'all') qs.set('status', statusFilter);
      if (fromDate) qs.set('from', fromDate);
      if (toDate) qs.set('to', toDate);

      const [salesRes, custRes, prodRes] = await Promise.all([
        apiRequest<{ sales: SaleRecord[] }>(`/api/sales?${qs.toString()}`),
        canViewCustomers
          ? apiRequest<{ customers: CustomerRecord[] }>('/api/customers')
          : Promise.resolve({ customers: [] as CustomerRecord[] }),
        apiRequest<{ products: ProductRecord[] }>('/api/inventory/products'),
      ]);
      setSales(salesRes.sales);
      setCustomers(custRes.customers);
      setProducts(prodRes.products);
      setPage(1);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load sales.');
    } finally {
      setLoading(false);
    }
  }, [debouncedSearch, statusFilter, fromDate, toDate, canViewCustomers]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const subtotal = useMemo(
    () =>
      lines.reduce(
        (sum, l) => sum + Math.max(0, l.quantity * l.unitPrice - (l.discountAmount || 0)),
        0
      ),
    [lines]
  );
  const taxable = Math.max(0, subtotal - orderDiscount);
  const taxAmount = Number(((taxable * taxRate) / 100).toFixed(2));
  const grandTotal = Number((taxable + taxAmount).toFixed(2));

  const chartData = useMemo(() => {
    const map = new Map<string, number>();
    for (const s of sales) {
      if (s.status === 'returned') continue;
      map.set(s.sale_date, Number(((map.get(s.sale_date) || 0) + s.total_amount).toFixed(2)));
    }
    return Array.from(map.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .slice(-14)
      .map(([date, total]) => ({ date, total }));
  }, [sales]);

  const updateLine = (idx: number, patch: Partial<SaleLineDraft>) => {
    setLines((prev) => prev.map((row, i) => (i === idx ? { ...row, ...patch } : row)));
  };

  const handleSelectProduct = (idx: number, prodId: string) => {
    const prod = products.find((p) => p.id === prodId);
    if (prod) {
      updateLine(idx, {
        productId: prod.id,
        description: prod.name,
        unitPrice: prod.selling_price,
      });
    } else {
      updateLine(idx, { productId: '' });
    }
  };

  const resetForm = () => {
    setIdempotencyKey(makeIdempotencyKey());
    setCustomerId('');
    setSaleDate(todayIso());
    setPaymentMethod('Cash');
    setOrderDiscount(0);
    setTaxRate(business?.taxRatePercent || 0);
    setPaidFully(true);
    setAmountPaidInput('');
    setSmsReminderEnabled(true);
    setNotes('');
    setFormError(null);
    setLines([{ productId: '', description: '', quantity: 1, unitPrice: 0, discountAmount: 0 }]);
  };

  const handleCreateSale = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setSaving(true);
    try {
      const amountPaid = paidFully ? grandTotal : Number(amountPaidInput || 0);
      await apiRequest('/api/sales', {
        method: 'POST',
        body: {
          idempotencyKey,
          customerId: customerId || null,
          saleDate,
          paymentMethod,
          amountPaid,
          discountAmount: Number(orderDiscount) || 0,
          taxRatePercent: Number(taxRate) || 0,
          dueDate: amountPaid < grandTotal ? dueDate : undefined,
          smsReminderEnabled: amountPaid < grandTotal ? smsReminderEnabled : false,
          notes,
          items: lines.map((l) => ({
            productId: l.productId || null,
            description: l.description.trim(),
            quantity: Number(l.quantity),
            unitPrice: Number(l.unitPrice),
            discountAmount: Number(l.discountAmount) || 0,
          })),
        },
      });
      setCreateOpen(false);
      resetForm();
      await loadAll();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to record sale.');
    } finally {
      setSaving(false);
    }
  };

  const openDetail = async (id: string) => {
    try {
      const res = await apiRequest<{
        sale: SaleRecord;
        items: Array<{ id: string; description: string; quantity: number; unit_price: number; line_total: number }>;
        payments: Array<{ id: string; amount: number; payment_method: string; payment_date: string }>;
      }>(`/api/sales/${id}`);
      setDetailSale(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load sale details.');
    }
  };

  const handleReturnSale = async (saleId: string) => {
    setReturning(true);
    try {
      await apiRequest(`/api/sales/${saleId}/return`, {
        method: 'POST',
        body: { reason: 'Customer sales return' },
      });
      setDetailSale(null);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to process sales return.');
    } finally {
      setReturning(false);
    }
  };

  const selectedCustomer = customers.find((c) => c.id === customerId);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Sales"
        subtitle="Record sales transactions with automatic inventory updates, customer history, payment ledgers, and credit reminders."
        actions={
          canManage ? (
            <button
              type="button"
              onClick={() => {
                resetForm();
                setCreateOpen(true);
              }}
              className={primaryBtnClass}
            >
              <Plus className="w-4 h-4" />
              <span>Create New Sale</span>
            </button>
          ) : null
        }
      />

      {/* Filters */}
      <div className="bg-white border border-[#E5E0D8] rounded-lg p-4 flex flex-wrap items-center gap-3">
        <div className="relative flex-1 min-w-[200px]">
          <Search className="w-4 h-4 text-[#8E9397] absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search sale number, customer, or payment method..."
            className={`${inputClass} pl-9`}
          />
        </div>
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="rounded-md border border-[#D8D2C8] bg-white px-3 py-2 text-sm text-[#373D39]"
        >
          <option value="all">All payment statuses</option>
          <option value="paid">Paid</option>
          <option value="partial">Partially paid</option>
          <option value="unpaid">Unpaid</option>
        </select>
        <input
          type="date"
          value={fromDate}
          onChange={(e) => setFromDate(e.target.value)}
          aria-label="From date"
          className="rounded-md border border-[#D8D2C8] bg-white px-3 py-2 text-xs font-mono text-[#373D39]"
        />
        <input
          type="date"
          value={toDate}
          onChange={(e) => setToDate(e.target.value)}
          aria-label="To date"
          className="rounded-md border border-[#D8D2C8] bg-white px-3 py-2 text-xs font-mono text-[#373D39]"
        />
      </div>

      {error && (
        <div className="rounded-lg border border-[#C45A28]/30 bg-[#FEF3EE] px-4 py-3 text-xs text-[#9A3E14]">
          {error}
        </div>
      )}

      {/* Sales Performance Chart */}
      {chartData.length > 0 && (
        <div className="bg-white border border-[#E5E0D8] rounded-lg p-6">
          <h2 className="font-display text-sm font-semibold text-[#1F2421] mb-4">
            Daily Sales Volume (Completed Sales)
          </h2>
          <div className="h-48">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={chartData}>
                <CartesianGrid strokeDasharray="3 3" stroke="#E5E0D8" vertical={false} />
                <XAxis dataKey="date" tick={{ fontSize: 11, fill: '#5C6268' }} />
                <YAxis tick={{ fontSize: 11, fill: '#5C6268' }} />
                <Tooltip formatter={(val) => [formatMoney(Number(val ?? 0), currency), 'Sales']} />
                <Bar dataKey="total" fill="#4A5D44" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
      )}

      {/* Sales Table */}
      {loading ? (
        <div className="bg-white border border-[#E5E0D8] rounded-lg p-8 text-center text-sm text-[#5C6268]">
          Loading sales ledger...
        </div>
      ) : sales.length === 0 ? (
        <EmptyState
          title="No sales transactions found"
          description="Record a sale to update stock, customer purchase history, receivables, and analytics simultaneously."
          action={
            canManage ? (
              <button
                type="button"
                onClick={() => {
                  resetForm();
                  setCreateOpen(true);
                }}
                className={primaryBtnClass}
              >
                <Plus className="w-4 h-4" />
                <span>Create New Sale</span>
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
                  <th className="py-3 px-5">Sale #</th>
                  <th className="py-3 px-4">Date</th>
                  <th className="py-3 px-4">Customer</th>
                  <th className="py-3 px-4">Method</th>
                  <th className="py-3 px-4">Payment</th>
                  <th className="py-3 px-4 text-right">Total</th>
                  <th className="py-3 px-4 text-right">Paid</th>
                  <th className="py-3 px-5 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#F0ECE4] text-sm">
                {sales.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map((sale) => (
                  <tr key={sale.id} className="hover:bg-[#FAF8F5]">
                    <td className="py-3 px-5 font-mono text-xs font-medium text-[#1F2421]">
                      {sale.sale_number}
                      {sale.status === 'returned' && (
                        <span className="ml-2 text-[#C45A28] font-sans">(Returned)</span>
                      )}
                    </td>
                    <td className="py-3 px-4 text-xs text-[#5C6268] whitespace-nowrap">
                      {formatDate(sale.sale_date)}
                    </td>
                    <td className="py-3 px-4 text-[#1F2421]">{sale.customer_name || 'Walk-in Customer'}</td>
                    <td className="py-3 px-4 text-xs text-[#5C6268]">{sale.payment_method}</td>
                    <td className="py-3 px-4">
                      <StatusText status={sale.status === 'returned' ? 'returned' : sale.payment_status} />
                    </td>
                    <td className="py-3 px-4 text-right font-mono text-xs font-semibold tabular-nums">
                      {formatMoney(sale.total_amount, currency)}
                    </td>
                    <td className="py-3 px-4 text-right font-mono text-xs tabular-nums text-[#5C6268]">
                      {formatMoney(sale.amount_paid, currency)}
                    </td>
                    <td className="py-3 px-5 text-right">
                      <button
                        type="button"
                        onClick={() => openDetail(sale.id)}
                        className="inline-flex items-center gap-1 text-xs font-medium text-[#4A5D44] hover:underline cursor-pointer"
                      >
                        <Eye className="w-3.5 h-3.5" />
                        <span>Details</span>
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <PaginationBar
            page={page}
            pageSize={PAGE_SIZE}
            total={sales.length}
            onPageChange={setPage}
          />
        </div>
      )}

      {/* Create Sale Modal */}
      <Modal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="Record New Sale"
        subtitle="Automatically updates inventory stock, payment ledger, customer credit, and payment reminders in one atomic transaction."
        maxWidth="max-w-3xl"
      >
        <form onSubmit={handleCreateSale} className="space-y-5">
          {formError && (
            <div className="rounded-md border border-[#C45A28]/30 bg-[#FEF3EE] px-3.5 py-2.5 text-xs text-[#9A3E14]">
              {formError}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <label className={labelClass}>Customer (required for credit)</label>
              <select
                value={customerId}
                onChange={(e) => setCustomerId(e.target.value)}
                className={inputClass}
              >
                <option value="">Walk-in Customer</option>
                {customers.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} ({c.phone})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className={labelClass}>Sale Date</label>
              <input
                type="date"
                required
                value={saleDate}
                onChange={(e) => setSaleDate(e.target.value)}
                className={`${inputClass} font-mono`}
              />
            </div>
            <div>
              <label className={labelClass}>Payment Method</label>
              <select
                value={paymentMethod}
                onChange={(e) => setPaymentMethod(e.target.value)}
                className={inputClass}
              >
                {PAYMENT_METHODS.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Line items */}
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <p className="text-xs font-semibold text-[#1F2421]">Line Items</p>
              <button
                type="button"
                onClick={() =>
                  setLines((prev) => [
                    ...prev,
                    { productId: '', description: '', quantity: 1, unitPrice: 0, discountAmount: 0 },
                  ])
                }
                className="text-xs font-medium text-[#4A5D44] hover:underline cursor-pointer"
              >
                + Add item line
              </button>
            </div>

            <div className="space-y-2.5">
              {lines.map((line, idx) => (
                <div
                  key={idx}
                  className="grid grid-cols-12 gap-2 items-end border border-[#E5E0D8] rounded-md p-3 bg-[#FAF8F5]"
                >
                  <div className="col-span-12 sm:col-span-4">
                    <label className={labelClass}>Inventory Product</label>
                    <select
                      value={line.productId}
                      onChange={(e) => handleSelectProduct(idx, e.target.value)}
                      className={inputClass}
                    >
                      <option value="">Custom item / service</option>
                      {products.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name} ({p.sku} · Stock: {p.current_stock})
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="col-span-12 sm:col-span-3">
                    <label className={labelClass}>Description</label>
                    <input
                      type="text"
                      required
                      value={line.description}
                      onChange={(e) => updateLine(idx, { description: e.target.value })}
                      placeholder="Item name"
                      className={inputClass}
                    />
                  </div>
                  <div className="col-span-4 sm:col-span-2">
                    <label className={labelClass}>Qty</label>
                    <input
                      type="number"
                      min={1}
                      required
                      value={line.quantity}
                      onChange={(e) => updateLine(idx, { quantity: Math.max(1, Number(e.target.value)) })}
                      className={`${inputClass} font-mono`}
                    />
                  </div>
                  <div className="col-span-6 sm:col-span-2">
                    <label className={labelClass}>Unit Price</label>
                    <input
                      type="number"
                      min={0}
                      step="0.01"
                      required
                      value={line.unitPrice}
                      onChange={(e) => updateLine(idx, { unitPrice: Math.max(0, Number(e.target.value)) })}
                      className={`${inputClass} font-mono`}
                    />
                  </div>
                  <div className="col-span-2 sm:col-span-1 flex justify-end">
                    {lines.length > 1 && (
                      <button
                        type="button"
                        onClick={() => setLines((prev) => prev.filter((_, i) => i !== idx))}
                        aria-label="Remove line"
                        className="p-2 text-[#8E9397] hover:text-[#C45A28] cursor-pointer"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Totals & Payment */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 pt-3 border-t border-[#E5E0D8]">
            <div>
              <label className={labelClass}>Order Discount</label>
              <input
                type="number"
                min={0}
                step="0.01"
                value={orderDiscount}
                onChange={(e) => setOrderDiscount(Math.max(0, Number(e.target.value)))}
                className={`${inputClass} font-mono`}
              />
            </div>
            <div>
              <label className={labelClass}>Tax Rate (%)</label>
              <input
                type="number"
                min={0}
                max={100}
                step="0.01"
                value={taxRate}
                onChange={(e) => setTaxRate(Math.max(0, Number(e.target.value)))}
                className={`${inputClass} font-mono`}
              />
            </div>
            <div className="bg-[#FAF8F5] border border-[#E5E0D8] rounded-md p-3 text-xs space-y-1">
              <div className="flex justify-between text-[#5C6268]">
                <span>Subtotal</span>
                <span className="font-mono tabular-nums">{formatMoney(subtotal, currency)}</span>
              </div>
              <div className="flex justify-between text-[#5C6268]">
                <span>Tax</span>
                <span className="font-mono tabular-nums">{formatMoney(taxAmount, currency)}</span>
              </div>
              <div className="flex justify-between font-semibold text-[#1F2421] pt-1 border-t border-[#E5E0D8] text-sm">
                <span>Total</span>
                <span className="font-mono tabular-nums">{formatMoney(grandTotal, currency)}</span>
              </div>
            </div>
          </div>

          <div className="space-y-3 pt-2 border-t border-[#E5E0D8]">
            <label className="flex items-center gap-2 text-xs font-medium text-[#373D39] cursor-pointer">
              <input
                type="checkbox"
                checked={paidFully}
                onChange={(e) => {
                  setPaidFully(e.target.checked);
                  if (!e.target.checked) setAmountPaidInput('0');
                }}
                className="accent-[#4A5D44]"
              />
              <span>Paid in full ({formatMoney(grandTotal, currency)})</span>
            </label>

            {!paidFully && (
              <div className="space-y-3 rounded-md border border-[#E5E0D8] bg-[#FAF8F5] p-3.5">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className={labelClass}>Amount Paid Now (0 for unpaid credit)</label>
                    <input
                      type="number"
                      min={0}
                      max={grandTotal}
                      step="0.01"
                      value={amountPaidInput}
                      onChange={(e) => setAmountPaidInput(e.target.value)}
                      className={`${inputClass} font-mono`}
                    />
                  </div>
                  <div>
                    <label className={labelClass}>Credit Due Date (Udhaar)</label>
                    <input
                      type="date"
                      value={dueDate}
                      onChange={(e) => setDueDate(e.target.value)}
                      className={`${inputClass} font-mono`}
                    />
                  </div>
                </div>
                <label className="flex items-start gap-2 text-xs text-[#373D39] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={smsReminderEnabled}
                    onChange={(e) => setSmsReminderEnabled(e.target.checked)}
                    className="mt-0.5 accent-[#4A5D44]"
                  />
                  <span>
                    Schedule automatic payment reminder SMS on due date (requires customer SMS
                    consent
                    {selectedCustomer && selectedCustomer.sms_consent !== 1
                      ? ' — update consent on customer profile'
                      : ''}
                    )
                  </span>
                </label>
              </div>
            )}

            <div>
              <label className={labelClass}>Transaction Notes</label>
              <input
                type="text"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Optional invoice reference or delivery note"
                className={inputClass}
              />
            </div>
          </div>

          <div className="flex justify-end gap-2.5 pt-3 border-t border-[#E5E0D8]">
            <button type="button" onClick={() => setCreateOpen(false)} className={secondaryBtnClass}>
              Cancel
            </button>
            <button type="submit" disabled={saving} className={primaryBtnClass}>
              {saving ? 'Recording Sale...' : 'Save Sale'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Sale Detail & Return Modal */}
      <Modal
        open={Boolean(detailSale)}
        onClose={() => setDetailSale(null)}
        title={detailSale ? `Sale ${detailSale.sale.sale_number}` : 'Sale Details'}
        subtitle={
          detailSale
            ? `${formatDate(detailSale.sale.sale_date)} · ${detailSale.sale.customer_name || 'Walk-in Customer'}`
            : undefined
        }
      >
        {detailSale && (
          <div className="space-y-5">
            <div className="grid grid-cols-3 gap-3 text-xs border-b border-[#E5E0D8] pb-4">
              <div>
                <p className="text-[#5C6268]">Total Amount</p>
                <p className="mt-1 font-mono text-sm font-semibold tabular-nums">
                  {formatMoney(detailSale.sale.total_amount, currency)}
                </p>
              </div>
              <div>
                <p className="text-[#5C6268]">Amount Paid</p>
                <p className="mt-1 font-mono text-sm font-semibold tabular-nums text-[#3B4B36]">
                  {formatMoney(detailSale.sale.amount_paid, currency)}
                </p>
              </div>
              <div>
                <p className="text-[#5C6268]">Status</p>
                <div className="mt-1">
                  <StatusText
                    status={
                      detailSale.sale.status === 'returned'
                        ? 'returned'
                        : detailSale.sale.payment_status
                    }
                  />
                </div>
              </div>
            </div>

            <div>
              <h3 className="text-xs font-semibold text-[#1F2421] mb-2">Items Sold</h3>
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="border-b border-[#E5E0D8] text-[#5C6268]">
                    <th className="py-2">Description</th>
                    <th className="py-2 text-right">Qty</th>
                    <th className="py-2 text-right">Unit Price</th>
                    <th className="py-2 text-right">Total</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#F0ECE4]">
                  {detailSale.items.map((it) => (
                    <tr key={it.id}>
                      <td className="py-2 text-[#1F2421]">{it.description}</td>
                      <td className="py-2 text-right font-mono tabular-nums">{it.quantity}</td>
                      <td className="py-2 text-right font-mono tabular-nums">
                        {formatMoney(it.unit_price, currency)}
                      </td>
                      <td className="py-2 text-right font-mono font-medium tabular-nums">
                        {formatMoney(it.line_total, currency)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {canManage && detailSale.sale.status !== 'returned' && (
              <div className="pt-4 border-t border-[#E5E0D8] flex items-center justify-between gap-3">
                <p className="text-xs text-[#5C6268]">
                  Processing a return restocks tracked items, logs a refund outflow, and cancels
                  linked payment reminders.
                </p>
                <button
                  type="button"
                  disabled={returning}
                  onClick={() => handleReturnSale(detailSale.sale.id)}
                  className="inline-flex items-center gap-1.5 rounded-md border border-[#C45A28]/35 bg-[#FEF3EE] px-3 py-1.5 text-xs font-medium text-[#C45A28] hover:bg-[#FDE5DA] cursor-pointer whitespace-nowrap shrink-0"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>{returning ? 'Returning...' : 'Process Return'}</span>
                </button>
              </div>
            )}
          </div>
        )}
      </Modal>
    </div>
  );
}
