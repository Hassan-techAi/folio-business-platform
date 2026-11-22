import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Plus, Download, Printer, Eye, Trash2 } from 'lucide-react';
import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import { apiRequest, formatDate, formatMoney, todayIso } from '../../lib/api';
import { useAuth } from '../../context/AuthContext';
import type { CustomerRecord, InvoiceRecord, ProductRecord } from '../../lib/types';
import {
  EmptyState,
  inputClass,
  labelClass,
  Modal,
  PageHeader,
  primaryBtnClass,
  secondaryBtnClass,
  StatusText,
} from '../../components/ui';

interface InvoiceDetail {
  invoice: InvoiceRecord;
  items: Array<{ id: string; description: string; quantity: number; unit_price: number; line_total: number }>;
  business: {
    name: string;
    address: string;
    phone: string;
    email: string;
    currency: string;
    invoice_footer: string;
  };
  payments: Array<{ id: string; amount: number; payment_method: string; payment_date: string; reference_number: string }>;
}

export function BillingPage() {
  const { business, hasPermission } = useAuth();
  const currency = business?.currency || 'USD';
  const canManage = hasPermission('manage_billing');

  const [invoices, setInvoices] = useState<InvoiceRecord[]>([]);
  const [customers, setCustomers] = useState<CustomerRecord[]>([]);
  const [products, setProducts] = useState<ProductRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Create modal
  const [createOpen, setCreateOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [customerId, setCustomerId] = useState('');
  const [invoiceDate, setInvoiceDate] = useState(todayIso());
  const [dueDate, setDueDate] = useState(
    new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
  );
  const [discountAmount, setDiscountAmount] = useState(0);
  const [taxLabel, setTaxLabel] = useState(business?.taxLabel || 'Tax');
  const [taxRate, setTaxRate] = useState(business?.taxRatePercent || 0);
  const [amountPaid, setAmountPaid] = useState('0');
  const [notes, setNotes] = useState('');
  const [items, setItems] = useState<
    Array<{ productId: string; description: string; quantity: number; unitPrice: number }>
  >([{ productId: '', description: '', quantity: 1, unitPrice: 0 }]);

  // Preview & Receipt modal
  const [preview, setPreview] = useState<InvoiceDetail | null>(null);
  const [payAmount, setPayAmount] = useState('');
  const [payMethod, setPayMethod] = useState('Bank Transfer');
  const [paySubmitting, setPaySubmitting] = useState(false);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [invRes, custRes, prodRes] = await Promise.all([
        apiRequest<{ invoices: InvoiceRecord[] }>('/api/billing/invoices'),
        apiRequest<{ customers: CustomerRecord[] }>('/api/customers'),
        apiRequest<{ products: ProductRecord[] }>('/api/inventory/products'),
      ]);
      setInvoices(invRes.invoices);
      setCustomers(custRes.customers);
      setProducts(prodRes.products);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load invoices.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const subtotal = useMemo(
    () => items.reduce((s, it) => s + it.quantity * it.unitPrice, 0),
    [items]
  );
  const taxable = Math.max(0, subtotal - discountAmount);
  const taxAmt = Number(((taxable * taxRate) / 100).toFixed(2));
  const total = Number((taxable + taxAmt).toFixed(2));

  const openInvoiceDetail = async (id: string) => {
    try {
      const detail = await apiRequest<InvoiceDetail>(`/api/billing/invoices/${id}`);
      setPreview(detail);
      const remaining = Math.max(0, Number((detail.invoice.total_amount - detail.invoice.amount_paid).toFixed(2)));
      setPayAmount(String(remaining));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to open invoice.');
    }
  };

  const handleCreateInvoice = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setSaving(true);
    try {
      await apiRequest('/api/billing/invoices', {
        method: 'POST',
        body: {
          customerId: customerId || null,
          invoiceDate,
          dueDate,
          discountAmount: Number(discountAmount) || 0,
          taxLabel: taxLabel.trim() || 'Tax',
          taxRate: Number(taxRate) || 0,
          amountPaid: Number(amountPaid) || 0,
          notes,
          items: items.map((it) => ({
            productId: it.productId || null,
            description: it.description.trim(),
            quantity: Number(it.quantity),
            unitPrice: Number(it.unitPrice),
          })),
        },
      });
      setCreateOpen(false);
      setItems([{ productId: '', description: '', quantity: 1, unitPrice: 0 }]);
      setNotes('');
      await loadAll();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to create invoice.');
    } finally {
      setSaving(false);
    }
  };

  const handleRecordPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!preview) return;
    setPaySubmitting(true);
    try {
      await apiRequest(`/api/billing/invoices/${preview.invoice.id}/payment`, {
        method: 'POST',
        body: {
          amount: Number(payAmount),
          paymentMethod: payMethod,
          paymentDate: todayIso(),
          referenceNumber: preview.invoice.invoice_number,
          notes: `Payment for ${preview.invoice.invoice_number}`,
        },
      });
      await openInvoiceDetail(preview.invoice.id);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to record invoice payment.');
    } finally {
      setPaySubmitting(false);
    }
  };

  const downloadPdf = (detail: InvoiceDetail, isReceipt = false) => {
    const doc = new jsPDF();
    const cur = detail.business.currency || currency;
    doc.setFontSize(18);
    doc.text(detail.business.name, 14, 20);
    doc.setFontSize(10);
    doc.setTextColor(100);
    if (detail.business.address) doc.text(detail.business.address, 14, 26);
    if (detail.business.phone || detail.business.email) {
      doc.text([detail.business.phone, detail.business.email].filter(Boolean).join(' · '), 14, 31);
    }

    doc.setFontSize(14);
    doc.setTextColor(15, 23, 42);
    doc.text(isReceipt ? 'PAYMENT RECEIPT' : 'INVOICE', 196, 20, { align: 'right' });
    doc.setFontSize(10);
    doc.text(`Number: ${detail.invoice.invoice_number}`, 196, 27, { align: 'right' });
    doc.text(`Date: ${detail.invoice.invoice_date}`, 196, 32, { align: 'right' });
    doc.text(`Due: ${detail.invoice.due_date}`, 196, 37, { align: 'right' });

    doc.setTextColor(15, 23, 42);
    doc.text('Bill To:', 14, 46);
    doc.text(detail.invoice.customer_name || 'Direct Customer', 14, 52);
    if (detail.invoice.customer_phone) doc.text(detail.invoice.customer_phone, 14, 57);
    if (detail.invoice.customer_address) doc.text(detail.invoice.customer_address, 14, 62);

    autoTable(doc, {
      startY: 70,
      head: [['Description', 'Qty', 'Unit Price', 'Line Total']],
      body: detail.items.map((it) => [
        it.description,
        String(it.quantity),
        formatMoney(it.unit_price, cur),
        formatMoney(it.line_total, cur),
      ]),
      styles: { fontSize: 9 },
      headStyles: { fillColor: [74, 93, 68] },
    });

    const finalY = (doc as unknown as { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY || 110;
    const remaining = Math.max(0, detail.invoice.total_amount - detail.invoice.amount_paid);

    doc.setFontSize(10);
    doc.text(`Subtotal: ${formatMoney(detail.invoice.subtotal, cur)}`, 196, finalY + 10, { align: 'right' });
    if (detail.invoice.discount_amount > 0) {
      doc.text(`Discount: -${formatMoney(detail.invoice.discount_amount, cur)}`, 196, finalY + 16, { align: 'right' });
    }
    if (detail.invoice.tax_amount > 0) {
      doc.text(
        `${detail.invoice.tax_label} (${detail.invoice.tax_rate}%): ${formatMoney(detail.invoice.tax_amount, cur)}`,
        196,
        finalY + 22,
        { align: 'right' }
      );
    }
    doc.setFontSize(11);
    doc.text(`Total: ${formatMoney(detail.invoice.total_amount, cur)}`, 196, finalY + 30, { align: 'right' });
    doc.text(`Amount Paid: ${formatMoney(detail.invoice.amount_paid, cur)}`, 196, finalY + 36, { align: 'right' });
    doc.text(`Balance Due: ${formatMoney(remaining, cur)}`, 196, finalY + 42, { align: 'right' });

    if (detail.business.invoice_footer) {
      doc.setFontSize(8);
      doc.setTextColor(110);
      doc.text(detail.business.invoice_footer, 14, finalY + 56);
    }

    doc.save(`${isReceipt ? 'Receipt' : 'Invoice'}-${detail.invoice.invoice_number}.pdf`);
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Billing & Invoicing"
        subtitle="Create numbered commercial invoices with configurable tax fields, PDF export, print view, and payment receipts."
        actions={
          canManage ? (
            <button
              type="button"
              onClick={() => {
                setFormError(null);
                setTaxLabel(business?.taxLabel || 'Tax');
                setTaxRate(business?.taxRatePercent || 0);
                setCreateOpen(true);
              }}
              className={primaryBtnClass}
            >
              <Plus className="w-4 h-4" />
              <span>Create Invoice</span>
            </button>
          ) : null
        }
      />

      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-xs text-red-800">
          {error}
        </div>
      )}

      {loading ? (
        <div className="bg-white border border-[#E5E0D8] rounded-lg p-8 text-center text-sm text-[#5C6268]">
          Loading invoices...
        </div>
      ) : invoices.length === 0 ? (
        <EmptyState
          title="No invoices created yet"
          description="Generate clean, uniquely numbered invoices and downloadable PDF receipts for your customers."
          action={
            canManage ? (
              <button type="button" onClick={() => setCreateOpen(true)} className={primaryBtnClass}>
                <Plus className="w-4 h-4" />
                <span>Create First Invoice</span>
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
                  <th className="py-3 px-5">Invoice #</th>
                  <th className="py-3 px-4">Customer</th>
                  <th className="py-3 px-4">Issued</th>
                  <th className="py-3 px-4">Due</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4 text-right">Total</th>
                  <th className="py-3 px-4 text-right">Remaining</th>
                  <th className="py-3 px-5 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#F0ECE4] text-sm">
                {invoices.map((inv) => {
                  const remaining = Math.max(0, Number((inv.total_amount - inv.amount_paid).toFixed(2)));
                  return (
                    <tr key={inv.id} className="hover:bg-[#FAF8F5]">
                      <td className="py-3 px-5 font-mono text-xs font-medium text-[#1F2421]">
                        {inv.invoice_number}
                      </td>
                      <td className="py-3 px-4 text-slate-800">{inv.customer_name || 'Direct Customer'}</td>
                      <td className="py-3 px-4 text-xs text-slate-600 whitespace-nowrap">
                        {formatDate(inv.invoice_date)}
                      </td>
                      <td className="py-3 px-4 text-xs text-slate-600 whitespace-nowrap">
                        {formatDate(inv.due_date)}
                      </td>
                      <td className="py-3 px-4">
                        <StatusText status={inv.payment_status} />
                      </td>
                      <td className="py-3 px-4 text-right font-mono text-xs font-semibold tabular-nums">
                        {formatMoney(inv.total_amount, currency)}
                      </td>
                      <td className="py-3 px-4 text-right font-mono text-xs tabular-nums text-slate-600">
                        {formatMoney(remaining, currency)}
                      </td>
                      <td className="py-3 px-5 text-right">
                        <button
                          type="button"
                          onClick={() => openInvoiceDetail(inv.id)}
                          className="inline-flex items-center gap-1 text-xs font-medium text-[#4A5D44] hover:underline cursor-pointer"
                        >
                          <Eye className="w-3.5 h-3.5" />
                          <span>View & PDF</span>
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Create Invoice Modal */}
      <Modal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="Create Invoice"
        subtitle="Configure line items, optional tax fields, and payment status. Configure default business invoice details in Security & Settings."
        maxWidth="max-w-3xl"
      >
        <form onSubmit={handleCreateInvoice} className="space-y-4">
          {formError && <p className="text-xs text-red-700 bg-red-50 border border-red-200 rounded p-2.5">{formError}</p>}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <label className={labelClass}>Customer</label>
              <select value={customerId} onChange={(e) => setCustomerId(e.target.value)} className={inputClass}>
                <option value="">Direct Customer</option>
                {customers.map((c) => (
                  <option key={c.id} value={c.id}>{c.name}</option>
                ))}
              </select>
            </div>
            <div>
              <label className={labelClass}>Invoice Date</label>
              <input type="date" required value={invoiceDate} onChange={(e) => setInvoiceDate(e.target.value)} className={`${inputClass} font-mono`} />
            </div>
            <div>
              <label className={labelClass}>Due Date</label>
              <input type="date" required value={dueDate} onChange={(e) => setDueDate(e.target.value)} className={`${inputClass} font-mono`} />
            </div>
          </div>

          <div className="space-y-2.5">
            <div className="flex items-center justify-between">
              <p className="text-xs font-semibold text-slate-800">Invoice Lines</p>
              <button
                type="button"
                onClick={() => setItems((prev) => [...prev, { productId: '', description: '', quantity: 1, unitPrice: 0 }])}
                className="text-xs font-medium text-[#4A5D44] hover:underline cursor-pointer"
              >
                + Add line
              </button>
            </div>
            {items.map((it, idx) => (
              <div key={idx} className="grid grid-cols-12 gap-2 items-end border border-[#E5E0D8] rounded-md p-3 bg-[#FAF8F5]">
                <div className="col-span-12 sm:col-span-4">
                  <label className={labelClass}>Product (optional)</label>
                  <select
                    value={it.productId}
                    onChange={(e) => {
                      const prod = products.find((p) => p.id === e.target.value);
                      setItems((prev) =>
                        prev.map((row, i) =>
                          i === idx
                            ? prod
                              ? { ...row, productId: prod.id, description: prod.name, unitPrice: prod.selling_price }
                              : { ...row, productId: '' }
                            : row
                        )
                      );
                    }}
                    className={inputClass}
                  >
                    <option value="">Custom service / item</option>
                    {products.map((p) => (
                      <option key={p.id} value={p.id}>{p.name} ({p.sku})</option>
                    ))}
                  </select>
                </div>
                <div className="col-span-12 sm:col-span-3">
                  <label className={labelClass}>Description</label>
                  <input
                    type="text"
                    required
                    value={it.description}
                    onChange={(e) =>
                      setItems((prev) => prev.map((r, i) => (i === idx ? { ...r, description: e.target.value } : r)))
                    }
                    className={inputClass}
                  />
                </div>
                <div className="col-span-5 sm:col-span-2">
                  <label className={labelClass}>Qty</label>
                  <input
                    type="number"
                    min="1"
                    required
                    value={it.quantity}
                    onChange={(e) =>
                      setItems((prev) => prev.map((r, i) => (i === idx ? { ...r, quantity: Math.max(1, Number(e.target.value)) } : r)))
                    }
                    className={`${inputClass} font-mono`}
                  />
                </div>
                <div className="col-span-5 sm:col-span-2">
                  <label className={labelClass}>Unit Price</label>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    required
                    value={it.unitPrice}
                    onChange={(e) =>
                      setItems((prev) => prev.map((r, i) => (i === idx ? { ...r, unitPrice: Math.max(0, Number(e.target.value)) } : r)))
                    }
                    className={`${inputClass} font-mono`}
                  />
                </div>
                <div className="col-span-2 sm:col-span-1 flex justify-end">
                  {items.length > 1 && (
                    <button type="button" onClick={() => setItems((prev) => prev.filter((_, i) => i !== idx))} className="p-2 text-slate-400 hover:text-red-700 cursor-pointer">
                      <Trash2 className="w-4 h-4" />
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 pt-2 border-t border-[#E5E0D8]">
            <div>
              <label className={labelClass}>Discount</label>
              <input type="number" min="0" step="0.01" value={discountAmount} onChange={(e) => setDiscountAmount(Math.max(0, Number(e.target.value)))} className={`${inputClass} font-mono`} />
            </div>
            <div>
              <label className={labelClass}>Tax Label (optional)</label>
              <input type="text" value={taxLabel} onChange={(e) => setTaxLabel(e.target.value)} placeholder="Tax / VAT" className={inputClass} />
            </div>
            <div>
              <label className={labelClass}>Tax Rate (%)</label>
              <input type="number" min="0" max="100" step="0.01" value={taxRate} onChange={(e) => setTaxRate(Math.max(0, Number(e.target.value)))} className={`${inputClass} font-mono`} />
            </div>
            <div>
              <label className={labelClass}>Amount Paid Now</label>
              <input type="number" min="0" max={total} step="0.01" value={amountPaid} onChange={(e) => setAmountPaid(e.target.value)} className={`${inputClass} font-mono`} />
            </div>
          </div>

          <div className="bg-[#FAF8F5] border border-[#E5E0D8] rounded-md p-3 flex items-center justify-between text-sm">
            <span className="text-[#5C6268]">Invoice Total ({taxLabel}: {formatMoney(taxAmt, currency)})</span>
            <span className="font-mono font-semibold tabular-nums text-[#1F2421]">{formatMoney(total, currency)}</span>
          </div>

          <div>
            <label className={labelClass}>Invoice Notes</label>
            <input type="text" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Bank details or payment instructions" className={inputClass} />
          </div>

          <div className="flex justify-end gap-2 pt-3 border-t border-[#E5E0D8]">
            <button type="button" onClick={() => setCreateOpen(false)} className={secondaryBtnClass}>Cancel</button>
            <button type="submit" disabled={saving} className={primaryBtnClass}>{saving ? 'Generating...' : 'Create Invoice'}</button>
          </div>
        </form>
      </Modal>

      {/* Invoice Preview / PDF / Payment Receipt Modal */}
      <Modal
        open={Boolean(preview)}
        onClose={() => setPreview(null)}
        title={preview ? `Invoice ${preview.invoice.invoice_number}` : 'Invoice'}
        maxWidth="max-w-3xl"
      >
        {preview && (
          <div className="space-y-6">
            <div className="no-print flex flex-wrap items-center gap-2 pb-4 border-b border-[#E5E0D8]">
              <button type="button" onClick={() => downloadPdf(preview, false)} className={primaryBtnClass}>
                <Download className="w-4 h-4" />
                <span>Download Invoice PDF</span>
              </button>
              <button type="button" onClick={() => downloadPdf(preview, true)} className={secondaryBtnClass}>
                <Download className="w-4 h-4" />
                <span>Download Receipt PDF</span>
              </button>
              <button type="button" onClick={() => window.print()} className={secondaryBtnClass}>
                <Printer className="w-4 h-4" />
                <span>Print</span>
              </button>
            </div>

            {/* Printable Invoice Document */}
            <div className="border border-[#E5E0D8] rounded-lg p-6 bg-white space-y-6">
              <div className="flex flex-col sm:flex-row sm:justify-between gap-4">
                <div>
                  <h3 className="font-display text-lg font-bold text-[#1F2421]">{preview.business.name}</h3>
                  {preview.business.address && <p className="text-xs text-slate-600 mt-1">{preview.business.address}</p>}
                  <p className="text-xs text-[#5C6268]">
                    {[preview.business.phone, preview.business.email].filter(Boolean).join(' · ')}
                  </p>
                </div>
                <div className="sm:text-right text-xs space-y-1">
                  <p className="font-mono text-sm font-semibold text-[#1F2421]">{preview.invoice.invoice_number}</p>
                  <p className="text-slate-600">Issued: {formatDate(preview.invoice.invoice_date)}</p>
                  <p className="text-slate-600">Due: {formatDate(preview.invoice.due_date)}</p>
                  <StatusText status={preview.invoice.payment_status} />
                </div>
              </div>

              <div className="border-t border-[#E5E0D8] pt-4 text-xs">
                <p className="font-medium text-[#5C6268]">Billed To</p>
                <p className="mt-1 text-sm font-semibold text-[#1F2421]">
                  {preview.invoice.customer_name || 'Direct Customer'}
                </p>
                {preview.invoice.customer_phone && <p className="text-slate-600">{preview.invoice.customer_phone}</p>}
                {preview.invoice.customer_address && <p className="text-slate-600">{preview.invoice.customer_address}</p>}
              </div>

              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="border-y border-[#E5E0D8] text-[#5C6268]">
                    <th className="py-2.5">Description</th>
                    <th className="py-2.5 text-right">Qty</th>
                    <th className="py-2.5 text-right">Unit Price</th>
                    <th className="py-2.5 text-right">Total</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#F0ECE4]">
                  {preview.items.map((it) => (
                    <tr key={it.id}>
                      <td className="py-2.5 text-slate-800">{it.description}</td>
                      <td className="py-2.5 text-right font-mono tabular-nums">{it.quantity}</td>
                      <td className="py-2.5 text-right font-mono tabular-nums">{formatMoney(it.unit_price, currency)}</td>
                      <td className="py-2.5 text-right font-mono font-medium tabular-nums">{formatMoney(it.line_total, currency)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>

              <div className="flex justify-end">
                <div className="w-64 space-y-1.5 text-xs">
                  <div className="flex justify-between text-slate-600">
                    <span>Subtotal</span>
                    <span className="font-mono tabular-nums">{formatMoney(preview.invoice.subtotal, currency)}</span>
                  </div>
                  {preview.invoice.discount_amount > 0 && (
                    <div className="flex justify-between text-slate-600">
                      <span>Discount</span>
                      <span className="font-mono tabular-nums">-{formatMoney(preview.invoice.discount_amount, currency)}</span>
                    </div>
                  )}
                  {preview.invoice.tax_amount > 0 && (
                    <div className="flex justify-between text-slate-600">
                      <span>{preview.invoice.tax_label} ({preview.invoice.tax_rate}%)</span>
                      <span className="font-mono tabular-nums">{formatMoney(preview.invoice.tax_amount, currency)}</span>
                    </div>
                  )}
                  <div className="flex justify-between font-semibold text-[#1F2421] pt-2 border-t border-[#E5E0D8] text-sm">
                    <span>Total</span>
                    <span className="font-mono tabular-nums">{formatMoney(preview.invoice.total_amount, currency)}</span>
                  </div>
                  <div className="flex justify-between text-[#3B4B36]">
                    <span>Amount Paid</span>
                    <span className="font-mono tabular-nums">{formatMoney(preview.invoice.amount_paid, currency)}</span>
                  </div>
                  <div className="flex justify-between font-semibold text-[#1F2421]">
                    <span>Remaining Balance</span>
                    <span className="font-mono tabular-nums">
                      {formatMoney(Math.max(0, preview.invoice.total_amount - preview.invoice.amount_paid), currency)}
                    </span>
                  </div>
                </div>
              </div>

              {preview.business.invoice_footer && (
                <p className="text-[11px] text-[#5C6268] pt-3 border-t border-slate-100">
                  {preview.business.invoice_footer}
                </p>
              )}
            </div>

            {/* Record payment on invoice */}
            {canManage && preview.invoice.total_amount - preview.invoice.amount_paid > 0.009 && (
              <form onSubmit={handleRecordPayment} className="no-print border-t border-[#E5E0D8] pt-4 flex flex-wrap items-end gap-3">
                <div>
                  <label className={labelClass}>Record Payment</label>
                  <input type="number" min="0.01" step="0.01" required value={payAmount} onChange={(e) => setPayAmount(e.target.value)} className={`${inputClass} font-mono w-36`} />
                </div>
                <div>
                  <label className={labelClass}>Method</label>
                  <select value={payMethod} onChange={(e) => setPayMethod(e.target.value)} className={`${inputClass} w-44`}>
                    <option value="Bank Transfer">Bank Transfer</option>
                    <option value="Cash">Cash</option>
                    <option value="Card">Card</option>
                    <option value="Mobile Money / UPI">Mobile Money / UPI</option>
                    <option value="Cheque">Cheque</option>
                  </select>
                </div>
                <button type="submit" disabled={paySubmitting} className={primaryBtnClass}>
                  {paySubmitting ? 'Saving...' : 'Apply Payment'}
                </button>
              </form>
            )}
          </div>
        )}
      </Modal>
    </div>
  );
}
