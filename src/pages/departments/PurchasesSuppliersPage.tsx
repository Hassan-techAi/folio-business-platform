import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Building2,
  CreditCard,
  Plus,
  RotateCcw,
  Trash2,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { ApiError, apiRequest, formatDate, formatMoney, todayIso } from '../../lib/api';
import type { PurchaseInvoiceRecord, SupplierRecord } from '../../lib/types';
import {
  EmptyState,
  MetricTile,
  Modal,
  PageHeader,
  SegmentedTabs,
  StatusText,
  inputClass,
  labelClass,
  primaryBtnClass,
  secondaryBtnClass,
} from '../../components/ui';

type TabId = 'purchases' | 'suppliers' | 'payments';

interface SupplierPaymentRow {
  id: string;
  supplier_id: string;
  supplier_name: string;
  purchase_invoice_id: string | null;
  amount: number;
  payment_method: string;
  payment_date: string;
  reference_number: string;
  notes: string;
}

interface DraftLine {
  id: string;
  itemKind: 'mobile_device' | 'accessory';
  brand: string;
  model: string;
  ram: string;
  storage: string;
  color: string;
  condition: 'New' | 'Refurbished' | 'Open Box' | 'Used';
  description: string;
  quantity: string;
  unitCost: string;
  sellingPrice: string;
  warrantyMonths: string;
  imeiText: string;
}

function createEmptyLine(): DraftLine {
  return {
    id: Math.random().toString(36).slice(2),
    itemKind: 'mobile_device',
    brand: '',
    model: '',
    ram: '',
    storage: '',
    color: '',
    condition: 'New',
    description: '',
    quantity: '1',
    unitCost: '',
    sellingPrice: '',
    warrantyMonths: '12',
    imeiText: '',
  };
}

function parseImeiLines(text: string): Array<{ imei1: string; imei2: string; serialNumber: string }> {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const parts = line.split(/[,\t|]+/).map((p) => p.trim());
      return {
        imei1: parts[0] || '',
        imei2: parts[1] || '',
        serialNumber: parts[2] || '',
      };
    });
}

export function PurchasesSuppliersPage() {
  const { business } = useAuth();
  const currency = business?.currency || 'INR';

  const [activeTab, setActiveTab] = useState<TabId>('purchases');
  const [suppliers, setSuppliers] = useState<SupplierRecord[]>([]);
  const [purchases, setPurchases] = useState<PurchaseInvoiceRecord[]>([]);
  const [payments, setPayments] = useState<SupplierPaymentRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  // Add Supplier modal
  const [supplierModalOpen, setSupplierModalOpen] = useState(false);
  const [supForm, setSupForm] = useState({
    name: '',
    contactPerson: '',
    phone: '',
    email: '',
    gstin: '',
    address: '',
    notes: '',
  });
  const [supSaving, setSupSaving] = useState(false);
  const [supError, setSupError] = useState('');

  // New Purchase Invoice modal
  const [purchaseModalOpen, setPurchaseModalOpen] = useState(false);
  const [purForm, setPurForm] = useState({
    supplierId: '',
    invoiceNumber: '',
    purchaseDate: todayIso(),
    dueDate: '',
    taxAmount: '0',
    amountPaid: '0',
    paymentMethod: 'Bank Transfer',
    notes: '',
  });
  const [draftLines, setDraftLines] = useState<DraftLine[]>([createEmptyLine()]);
  const [purSaving, setPurSaving] = useState(false);
  const [purError, setPurError] = useState('');

  // Supplier Payment modal
  const [payingInvoice, setPayingInvoice] = useState<PurchaseInvoiceRecord | null>(null);
  const [payForm, setPayForm] = useState({
    amount: '',
    paymentMethod: 'Bank Transfer',
    paymentDate: todayIso(),
    referenceNumber: '',
    notes: '',
  });
  const [paySaving, setPaySaving] = useState(false);
  const [payError, setPayError] = useState('');

  // Purchase Return modal
  const [returningInvoice, setReturningInvoice] = useState<PurchaseInvoiceRecord | null>(null);
  const [returnReason, setReturnReason] = useState('');
  const [returnSaving, setReturnSaving] = useState(false);
  const [returnError, setReturnError] = useState('');

  const loadData = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [supRes, purRes] = await Promise.all([
        apiRequest<{ suppliers: SupplierRecord[] }>('/api/mobile/suppliers'),
        apiRequest<{ purchases: PurchaseInvoiceRecord[]; payments: SupplierPaymentRow[] }>('/api/mobile/purchases'),
      ]);
      setSuppliers(supRes.suppliers || []);
      setPurchases(purRes.purchases || []);
      setPayments(purRes.payments || []);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to load purchases and suppliers.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const summary = useMemo(() => {
    const activePurchases = purchases.filter((p) => p.status !== 'returned');
    const totalPurchased = activePurchases.reduce((s, p) => s + Number(p.total_amount || 0), 0);
    const totalPaid = activePurchases.reduce((s, p) => s + Number(p.amount_paid || 0), 0);
    const outstanding = activePurchases.reduce((s, p) => s + Number(p.outstanding_balance || 0), 0);
    return { totalPurchased, totalPaid, outstanding, invoiceCount: activePurchases.length };
  }, [purchases]);

  const draftSubtotal = useMemo(
    () =>
      draftLines.reduce(
        (sum, l) => sum + (Number(l.quantity) || 0) * (Number(l.unitCost) || 0),
        0
      ),
    [draftLines]
  );

  const handleCreateSupplier = async (e: React.FormEvent) => {
    e.preventDefault();
    setSupError('');
    setSupSaving(true);
    try {
      await apiRequest('/api/mobile/suppliers', {
        method: 'POST',
        body: {
          name: supForm.name.trim(),
          contactPerson: supForm.contactPerson.trim(),
          phone: supForm.phone.trim(),
          email: supForm.email.trim(),
          gstin: supForm.gstin.trim(),
          address: supForm.address.trim(),
          notes: supForm.notes.trim(),
        },
      });
      setSupplierModalOpen(false);
      setSupForm({ name: '', contactPerson: '', phone: '', email: '', gstin: '', address: '', notes: '' });
      await loadData();
    } catch (err) {
      setSupError(err instanceof ApiError ? err.message : 'Unable to save supplier.');
    } finally {
      setSupSaving(false);
    }
  };

  const handleCreatePurchase = async (e: React.FormEvent) => {
    e.preventDefault();
    setPurError('');

    const itemsPayload = draftLines.map((line) => {
      const qty = Math.max(1, Number(line.quantity) || 1);
      const imeis = line.itemKind === 'mobile_device' ? parseImeiLines(line.imeiText) : [];
      const fallbackDesc =
        line.itemKind === 'mobile_device'
          ? [line.brand, line.model, line.ram, line.storage, line.color].filter(Boolean).join(' ')
          : line.description;
      return {
        itemKind: line.itemKind,
        description: (line.description.trim() || fallbackDesc || 'Purchase Item').slice(0, 200),
        brand: line.brand.trim(),
        model: line.model.trim(),
        variant: [line.ram.trim(), line.storage.trim()].filter(Boolean).join('/'),
        ram: line.ram.trim(),
        storage: line.storage.trim(),
        color: line.color.trim(),
        condition: line.condition,
        warrantyMonths: Number(line.warrantyMonths) || 0,
        quantity: qty,
        unitCost: Number(line.unitCost) || 0,
        sellingPrice: line.sellingPrice ? Number(line.sellingPrice) : undefined,
        imeis,
      };
    });

    for (const item of itemsPayload) {
      if (item.itemKind === 'mobile_device' && item.imeis.length > 0 && item.imeis.length !== item.quantity) {
        setPurError(
          `IMEI count (${item.imeis.length}) must match quantity (${item.quantity}) for "${item.description}".`
        );
        return;
      }
    }

    setPurSaving(true);
    try {
      await apiRequest('/api/mobile/purchases', {
        method: 'POST',
        body: {
          supplierId: purForm.supplierId,
          invoiceNumber: purForm.invoiceNumber.trim(),
          purchaseDate: purForm.purchaseDate,
          dueDate: purForm.dueDate || null,
          taxAmount: Number(purForm.taxAmount) || 0,
          amountPaid: Number(purForm.amountPaid) || 0,
          paymentMethod: purForm.paymentMethod,
          notes: purForm.notes.trim(),
          items: itemsPayload,
        },
      });
      setPurchaseModalOpen(false);
      setPurForm({
        supplierId: '',
        invoiceNumber: '',
        purchaseDate: todayIso(),
        dueDate: '',
        taxAmount: '0',
        amountPaid: '0',
        paymentMethod: 'Bank Transfer',
        notes: '',
      });
      setDraftLines([createEmptyLine()]);
      await loadData();
    } catch (err) {
      setPurError(err instanceof ApiError ? err.message : 'Unable to record purchase invoice.');
    } finally {
      setPurSaving(false);
    }
  };

  const handleRecordPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!payingInvoice) return;
    setPayError('');
    setPaySaving(true);
    try {
      await apiRequest(`/api/mobile/purchases/${payingInvoice.id}/payments`, {
        method: 'POST',
        body: {
          amount: Number(payForm.amount) || 0,
          paymentMethod: payForm.paymentMethod,
          paymentDate: payForm.paymentDate,
          referenceNumber: payForm.referenceNumber.trim(),
          notes: payForm.notes.trim(),
        },
      });
      setPayingInvoice(null);
      await loadData();
    } catch (err) {
      setPayError(err instanceof ApiError ? err.message : 'Unable to record supplier payment.');
    } finally {
      setPaySaving(false);
    }
  };

  const handleReturnPurchase = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!returningInvoice) return;
    setReturnError('');
    setReturnSaving(true);
    try {
      await apiRequest(`/api/mobile/purchases/${returningInvoice.id}/return`, {
        method: 'POST',
        body: { reason: returnReason.trim() },
      });
      setReturningInvoice(null);
      setReturnReason('');
      await loadData();
    } catch (err) {
      setReturnError(err instanceof ApiError ? err.message : 'Unable to process purchase return.');
    } finally {
      setReturnSaving(false);
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Purchases & Suppliers"
        subtitle="Manage distributor invoices, IMEI-wise batch device intake, supplier balances, outgoing payments, and purchase returns."
        actions={
          <>
            <button
              type="button"
              onClick={() => {
                setSupError('');
                setSupplierModalOpen(true);
              }}
              className={secondaryBtnClass}
            >
              <Building2 className="w-4 h-4" />
              Add Supplier
            </button>
            <button
              type="button"
              onClick={() => {
                setPurError('');
                setPurForm((prev) => ({
                  ...prev,
                  supplierId: prev.supplierId || suppliers[0]?.id || '',
                }));
                setPurchaseModalOpen(true);
              }}
              className={primaryBtnClass}
            >
              <Plus className="w-4 h-4" />
              Record Purchase Invoice
            </button>
          </>
        }
      />

      {error && (
        <div className="rounded-lg border border-[#F2C6B6] bg-[#FFF5F2] px-4 py-3 text-sm text-[#9A3412]">
          {error}
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <MetricTile
          label="Active Suppliers"
          value={String(suppliers.length)}
          subtext="Distributors & wholesalers"
        />
        <MetricTile
          label="Total Purchases"
          value={formatMoney(summary.totalPurchased, currency)}
          subtext={`${summary.invoiceCount} purchase invoices`}
        />
        <MetricTile
          label="Paid to Suppliers"
          value={formatMoney(summary.totalPaid, currency)}
          tone="positive"
        />
        <MetricTile
          label="Supplier Payables Due"
          value={formatMoney(summary.outstanding, currency)}
          tone={summary.outstanding > 0 ? 'warning' : 'neutral'}
        />
      </div>

      <SegmentedTabs<TabId>
        active={activeTab}
        onChange={setActiveTab}
        tabs={[
          { id: 'purchases', label: `Purchase Invoices (${purchases.length})` },
          { id: 'suppliers', label: `Suppliers & Balances (${suppliers.length})` },
          { id: 'payments', label: `Supplier Payments (${payments.length})` },
        ]}
      />

      {loading ? (
        <div className="bg-white border border-[#E5E0D8] rounded-lg p-8 text-center text-sm text-[#5C6268]">
          Loading supplier and purchase records...
        </div>
      ) : activeTab === 'purchases' ? (
        purchases.length === 0 ? (
          <EmptyState
            title="No purchase invoices recorded yet"
            description="Add a supplier and record purchase invoices with IMEI-wise batch entries to automatically stock your mobile inventory."
            action={
              <button
                type="button"
                onClick={() => (suppliers.length === 0 ? setSupplierModalOpen(true) : setPurchaseModalOpen(true))}
                className={primaryBtnClass}
              >
                <Plus className="w-4 h-4" />
                {suppliers.length === 0 ? 'Add First Supplier' : 'Record Purchase Invoice'}
              </button>
            }
          />
        ) : (
          <div className="bg-white border border-[#E5E0D8] rounded-lg overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="bg-[#FAF8F5] border-b border-[#E5E0D8] text-[11px] font-semibold uppercase tracking-wider text-[#5C6268]">
                    <th className="py-3 px-4">Invoice & Supplier</th>
                    <th className="py-3 px-4">Date / Due</th>
                    <th className="py-3 px-4">Items & IMEIs</th>
                    <th className="py-3 px-4 text-right">Total</th>
                    <th className="py-3 px-4 text-right">Balance Due</th>
                    <th className="py-3 px-4">Status</th>
                    <th className="py-3 px-4 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#EFECE6] text-sm">
                  {purchases.map((inv) => {
                    const imeiCount = (inv.items || []).reduce(
                      (c, it) => c + (it.imei_list?.length || 0),
                      0
                    );
                    return (
                      <tr key={inv.id} className="hover:bg-[#FAF8F5]/70">
                        <td className="py-3 px-4">
                          <div className="font-mono text-xs font-semibold text-[#1F2421]">
                            {inv.invoice_number}
                          </div>
                          <div className="text-xs text-[#5C6268] mt-0.5">{inv.supplier_name}</div>
                        </td>
                        <td className="py-3 px-4 text-xs text-[#373D39]">
                          <div>{formatDate(inv.purchase_date)}</div>
                          {inv.due_date && (
                            <div className="text-[#6A706C]">Due {formatDate(inv.due_date)}</div>
                          )}
                        </td>
                        <td className="py-3 px-4 text-xs text-[#373D39]">
                          <div>{inv.items?.length || 0} line(s)</div>
                          {imeiCount > 0 && (
                            <div className="text-[#3B4B36] font-mono">{imeiCount} IMEIs stocked</div>
                          )}
                        </td>
                        <td className="py-3 px-4 text-right font-mono text-xs font-medium text-[#1F2421]">
                          {formatMoney(inv.total_amount, currency)}
                        </td>
                        <td className="py-3 px-4 text-right font-mono text-xs font-semibold text-[#C45A28]">
                          {formatMoney(inv.outstanding_balance, currency)}
                        </td>
                        <td className="py-3 px-4">
                          <StatusText status={inv.status === 'returned' ? 'returned' : inv.payment_status} />
                        </td>
                        <td className="py-3 px-4 text-right">
                          <div className="inline-flex items-center gap-3">
                            {inv.status !== 'returned' && inv.outstanding_balance > 0 && (
                              <button
                                type="button"
                                onClick={() => {
                                  setPayingInvoice(inv);
                                  setPayError('');
                                  setPayForm({
                                    amount: String(inv.outstanding_balance),
                                    paymentMethod: 'Bank Transfer',
                                    paymentDate: todayIso(),
                                    referenceNumber: '',
                                    notes: '',
                                  });
                                }}
                                className="inline-flex items-center gap-1 text-xs font-medium text-[#4A5D44] hover:text-[#3B4B36] cursor-pointer"
                              >
                                <CreditCard className="w-3.5 h-3.5" />
                                Pay
                              </button>
                            )}
                            {inv.status !== 'returned' && (
                              <button
                                type="button"
                                onClick={() => {
                                  setReturningInvoice(inv);
                                  setReturnReason('');
                                  setReturnError('');
                                }}
                                className="inline-flex items-center gap-1 text-xs font-medium text-[#C45A28] hover:text-[#9A3412] cursor-pointer"
                              >
                                <RotateCcw className="w-3.5 h-3.5" />
                                Return
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )
      ) : activeTab === 'suppliers' ? (
        suppliers.length === 0 ? (
          <EmptyState
            title="No suppliers added yet"
            description="Add your phone distributors, brand wholesalers, and accessory vendors to track purchase invoices and balances."
            action={
              <button type="button" onClick={() => setSupplierModalOpen(true)} className={primaryBtnClass}>
                <Plus className="w-4 h-4" />
                Add Supplier
              </button>
            }
          />
        ) : (
          <div className="bg-white border border-[#E5E0D8] rounded-lg overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="bg-[#FAF8F5] border-b border-[#E5E0D8] text-[11px] font-semibold uppercase tracking-wider text-[#5C6268]">
                    <th className="py-3 px-4">Supplier</th>
                    <th className="py-3 px-4">Contact & GSTIN</th>
                    <th className="py-3 px-4 text-right">Invoices</th>
                    <th className="py-3 px-4 text-right">Total Purchased</th>
                    <th className="py-3 px-4 text-right">Total Paid</th>
                    <th className="py-3 px-4 text-right">Outstanding</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#EFECE6] text-sm">
                  {suppliers.map((s) => (
                    <tr key={s.id} className="hover:bg-[#FAF8F5]/70">
                      <td className="py-3 px-4">
                        <div className="font-medium text-[#1F2421]">{s.name}</div>
                        {s.address && <div className="text-xs text-[#6A706C]">{s.address}</div>}
                      </td>
                      <td className="py-3 px-4 text-xs text-[#373D39]">
                        <div>{s.contact_person || '—'} {s.phone ? `· ${s.phone}` : ''}</div>
                        {s.gstin && <div className="font-mono text-[#5C6268]">GSTIN: {s.gstin}</div>}
                      </td>
                      <td className="py-3 px-4 text-right font-mono text-xs">{s.invoice_count}</td>
                      <td className="py-3 px-4 text-right font-mono text-xs">
                        {formatMoney(s.total_purchased, currency)}
                      </td>
                      <td className="py-3 px-4 text-right font-mono text-xs text-[#3B4B36]">
                        {formatMoney(s.total_paid, currency)}
                      </td>
                      <td className="py-3 px-4 text-right font-mono text-xs font-semibold text-[#C45A28]">
                        {formatMoney(s.outstanding_balance, currency)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )
      ) : payments.length === 0 ? (
        <EmptyState
          title="No supplier payments logged yet"
          description="Supplier payouts recorded at purchase intake or later against open balances appear here."
        />
      ) : (
        <div className="bg-white border border-[#E5E0D8] rounded-lg overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-[#FAF8F5] border-b border-[#E5E0D8] text-[11px] font-semibold uppercase tracking-wider text-[#5C6268]">
                  <th className="py-3 px-4">Date</th>
                  <th className="py-3 px-4">Supplier</th>
                  <th className="py-3 px-4">Method & Reference</th>
                  <th className="py-3 px-4">Notes</th>
                  <th className="py-3 px-4 text-right">Amount Paid</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#EFECE6] text-sm">
                {payments.map((p) => (
                  <tr key={p.id} className="hover:bg-[#FAF8F5]/70">
                    <td className="py-3 px-4 text-xs">{formatDate(p.payment_date)}</td>
                    <td className="py-3 px-4 font-medium text-[#1F2421]">{p.supplier_name}</td>
                    <td className="py-3 px-4 text-xs text-[#373D39]">
                      {p.payment_method}
                      {p.reference_number ? ` · ${p.reference_number}` : ''}
                    </td>
                    <td className="py-3 px-4 text-xs text-[#5C6268]">{p.notes || '—'}</td>
                    <td className="py-3 px-4 text-right font-mono text-xs font-semibold text-[#3B4B36]">
                      {formatMoney(p.amount, currency)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Add Supplier Modal */}
      <Modal
        open={supplierModalOpen}
        onClose={() => setSupplierModalOpen(false)}
        title="Add Supplier"
        subtitle="Register a mobile phone distributor, brand dealer, or accessory supplier."
      >
        <form onSubmit={handleCreateSupplier} className="space-y-4">
          {supError && (
            <div className="rounded-md border border-[#F2C6B6] bg-[#FFF5F2] px-3.5 py-2.5 text-xs text-[#9A3412]">
              {supError}
            </div>
          )}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className={labelClass}>Supplier / Company Name *</label>
              <input
                type="text"
                required
                value={supForm.name}
                onChange={(e) => setSupForm({ ...supForm, name: e.target.value })}
                placeholder="e.g., Metro Telecom Distributors"
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>Contact Person</label>
              <input
                type="text"
                value={supForm.contactPerson}
                onChange={(e) => setSupForm({ ...supForm, contactPerson: e.target.value })}
                className={inputClass}
              />
            </div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className={labelClass}>Phone</label>
              <input
                type="text"
                value={supForm.phone}
                onChange={(e) => setSupForm({ ...supForm, phone: e.target.value })}
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>Email</label>
              <input
                type="email"
                value={supForm.email}
                onChange={(e) => setSupForm({ ...supForm, email: e.target.value })}
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>GSTIN</label>
              <input
                type="text"
                value={supForm.gstin}
                onChange={(e) => setSupForm({ ...supForm, gstin: e.target.value.toUpperCase() })}
                className={`${inputClass} font-mono uppercase`}
              />
            </div>
          </div>
          <div>
            <label className={labelClass}>Address</label>
            <input
              type="text"
              value={supForm.address}
              onChange={(e) => setSupForm({ ...supForm, address: e.target.value })}
              className={inputClass}
            />
          </div>
          <div>
            <label className={labelClass}>Notes</label>
            <input
              type="text"
              value={supForm.notes}
              onChange={(e) => setSupForm({ ...supForm, notes: e.target.value })}
              placeholder="Credit terms, brand authorization, etc."
              className={inputClass}
            />
          </div>
          <div className="flex justify-end gap-2 pt-2 border-t border-[#EFECE6]">
            <button type="button" onClick={() => setSupplierModalOpen(false)} className={secondaryBtnClass}>
              Cancel
            </button>
            <button type="submit" disabled={supSaving} className={primaryBtnClass}>
              {supSaving ? 'Saving...' : 'Save Supplier'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Record Purchase Invoice Modal */}
      <Modal
        open={purchaseModalOpen}
        onClose={() => setPurchaseModalOpen(false)}
        title="Record Purchase Invoice (IMEI-Wise Intake)"
        subtitle="Enter one IMEI per line (or IMEI1, IMEI2, Serial) to automatically register every purchased phone into stock."
        maxWidth="max-w-3xl"
      >
        <form onSubmit={handleCreatePurchase} className="space-y-4">
          {purError && (
            <div className="rounded-md border border-[#F2C6B6] bg-[#FFF5F2] px-3.5 py-2.5 text-xs text-[#9A3412]">
              {purError}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
            <div className="sm:col-span-2">
              <label className={labelClass}>Supplier *</label>
              <select
                required
                value={purForm.supplierId}
                onChange={(e) => setPurForm({ ...purForm, supplierId: e.target.value })}
                className={inputClass}
              >
                <option value="">Select supplier...</option>
                {suppliers.map((s) => (
                  <option key={s.id} value={s.id}>{s.name}</option>
                ))}
              </select>
            </div>
            <div>
              <label className={labelClass}>Invoice No. *</label>
              <input
                type="text"
                required
                value={purForm.invoiceNumber}
                onChange={(e) => setPurForm({ ...purForm, invoiceNumber: e.target.value })}
                placeholder="PUR-2026-001"
                className={`${inputClass} font-mono`}
              />
            </div>
            <div>
              <label className={labelClass}>Purchase Date *</label>
              <input
                type="date"
                required
                value={purForm.purchaseDate}
                onChange={(e) => setPurForm({ ...purForm, purchaseDate: e.target.value })}
                className={inputClass}
              />
            </div>
          </div>

          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <p className="text-xs font-semibold uppercase tracking-wider text-[#5C6268]">
                Purchased Items
              </p>
              <button
                type="button"
                onClick={() => setDraftLines((prev) => [...prev, createEmptyLine()])}
                className="text-xs font-medium text-[#4A5D44] hover:text-[#3B4B36] cursor-pointer"
              >
                + Add Line Item
              </button>
            </div>

            {draftLines.map((line, idx) => {
              const parsedImeis = parseImeiLines(line.imeiText);
              const qtyNum = Math.max(1, Number(line.quantity) || 1);
              return (
                <div key={line.id} className="rounded-lg border border-[#E5E0D8] bg-[#FAF8F5] p-3.5 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-semibold text-[#1F2421]">Line {idx + 1}</span>
                      <select
                        value={line.itemKind}
                        onChange={(e) =>
                          setDraftLines((prev) =>
                            prev.map((l) =>
                              l.id === line.id
                                ? { ...l, itemKind: e.target.value as 'mobile_device' | 'accessory' }
                                : l
                            )
                          )
                        }
                        className="rounded border border-[#D8D2C8] bg-white px-2 py-1 text-xs text-[#1F2421]"
                      >
                        <option value="mobile_device">Mobile Phones (IMEI-tracked)</option>
                        <option value="accessory">Accessories / Bulk Stock</option>
                      </select>
                    </div>
                    {draftLines.length > 1 && (
                      <button
                        type="button"
                        onClick={() => setDraftLines((prev) => prev.filter((l) => l.id !== line.id))}
                        className="text-[#C45A28] hover:text-[#9A3412] cursor-pointer"
                        aria-label="Remove line"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    )}
                  </div>

                  {line.itemKind === 'mobile_device' ? (
                    <>
                      <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
                        <input
                          type="text"
                          required
                          placeholder="Brand *"
                          value={line.brand}
                          onChange={(e) =>
                            setDraftLines((prev) =>
                              prev.map((l) => (l.id === line.id ? { ...l, brand: e.target.value } : l))
                            )
                          }
                          className={inputClass}
                        />
                        <input
                          type="text"
                          required
                          placeholder="Model *"
                          value={line.model}
                          onChange={(e) =>
                            setDraftLines((prev) =>
                              prev.map((l) => (l.id === line.id ? { ...l, model: e.target.value } : l))
                            )
                          }
                          className={inputClass}
                        />
                        <input
                          type="text"
                          placeholder="RAM (8GB)"
                          value={line.ram}
                          onChange={(e) =>
                            setDraftLines((prev) =>
                              prev.map((l) => (l.id === line.id ? { ...l, ram: e.target.value } : l))
                            )
                          }
                          className={inputClass}
                        />
                        <input
                          type="text"
                          placeholder="Storage (256GB)"
                          value={line.storage}
                          onChange={(e) =>
                            setDraftLines((prev) =>
                              prev.map((l) => (l.id === line.id ? { ...l, storage: e.target.value } : l))
                            )
                          }
                          className={inputClass}
                        />
                        <input
                          type="text"
                          placeholder="Color"
                          value={line.color}
                          onChange={(e) =>
                            setDraftLines((prev) =>
                              prev.map((l) => (l.id === line.id ? { ...l, color: e.target.value } : l))
                            )
                          }
                          className={inputClass}
                        />
                      </div>

                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                        <div>
                          <label className="block text-[11px] text-[#5C6268] mb-1">Qty *</label>
                          <input
                            type="number"
                            min="1"
                            required
                            value={line.quantity}
                            onChange={(e) =>
                              setDraftLines((prev) =>
                                prev.map((l) => (l.id === line.id ? { ...l, quantity: e.target.value } : l))
                              )
                            }
                            className={inputClass}
                          />
                        </div>
                        <div>
                          <label className="block text-[11px] text-[#5C6268] mb-1">Unit Cost *</label>
                          <input
                            type="number"
                            min="0"
                            step="0.01"
                            required
                            value={line.unitCost}
                            onChange={(e) =>
                              setDraftLines((prev) =>
                                prev.map((l) => (l.id === line.id ? { ...l, unitCost: e.target.value } : l))
                              )
                            }
                            className={inputClass}
                          />
                        </div>
                        <div>
                          <label className="block text-[11px] text-[#5C6268] mb-1">Selling Price</label>
                          <input
                            type="number"
                            min="0"
                            step="0.01"
                            value={line.sellingPrice}
                            onChange={(e) =>
                              setDraftLines((prev) =>
                                prev.map((l) => (l.id === line.id ? { ...l, sellingPrice: e.target.value } : l))
                              )
                            }
                            className={inputClass}
                          />
                        </div>
                        <div>
                          <label className="block text-[11px] text-[#5C6268] mb-1">Warranty (Mo)</label>
                          <input
                            type="number"
                            min="0"
                            value={line.warrantyMonths}
                            onChange={(e) =>
                              setDraftLines((prev) =>
                                prev.map((l) => (l.id === line.id ? { ...l, warrantyMonths: e.target.value } : l))
                              )
                            }
                            className={inputClass}
                          />
                        </div>
                      </div>

                      <div>
                        <div className="flex items-center justify-between mb-1">
                          <label className="text-[11px] font-medium text-[#373D39]">
                            IMEI List (one per line — optional format: IMEI1, IMEI2, Serial)
                          </label>
                          <span
                            className={`text-[11px] font-mono ${
                              parsedImeis.length > 0 && parsedImeis.length !== qtyNum
                                ? 'text-[#C45A28] font-semibold'
                                : 'text-[#3B4B36]'
                            }`}
                          >
                            {parsedImeis.length} / {qtyNum} entered
                          </span>
                        </div>
                        <textarea
                          rows={2}
                          value={line.imeiText}
                          onChange={(e) =>
                            setDraftLines((prev) =>
                              prev.map((l) => (l.id === line.id ? { ...l, imeiText: e.target.value } : l))
                            )
                          }
                          placeholder={'356789012345671\n356789012345672,356789012345673,SN-002'}
                          className={`${inputClass} font-mono text-xs`}
                        />
                      </div>
                    </>
                  ) : (
                    <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
                      <input
                        type="text"
                        required
                        placeholder="Accessory description *"
                        value={line.description}
                        onChange={(e) =>
                          setDraftLines((prev) =>
                            prev.map((l) => (l.id === line.id ? { ...l, description: e.target.value } : l))
                          )
                        }
                        className={`${inputClass} sm:col-span-2`}
                      />
                      <input
                        type="number"
                        min="1"
                        required
                        placeholder="Qty"
                        value={line.quantity}
                        onChange={(e) =>
                          setDraftLines((prev) =>
                            prev.map((l) => (l.id === line.id ? { ...l, quantity: e.target.value } : l))
                          )
                        }
                        className={inputClass}
                      />
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        required
                        placeholder="Unit Cost"
                        value={line.unitCost}
                        onChange={(e) =>
                          setDraftLines((prev) =>
                            prev.map((l) => (l.id === line.id ? { ...l, unitCost: e.target.value } : l))
                          )
                        }
                        className={inputClass}
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-2 border-t border-[#EFECE6]">
            <div>
              <label className={labelClass}>Tax / GST Amount</label>
              <input
                type="number"
                min="0"
                step="0.01"
                value={purForm.taxAmount}
                onChange={(e) => setPurForm({ ...purForm, taxAmount: e.target.value })}
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>Amount Paid Now</label>
              <input
                type="number"
                min="0"
                step="0.01"
                value={purForm.amountPaid}
                onChange={(e) => setPurForm({ ...purForm, amountPaid: e.target.value })}
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>Payment Method</label>
              <select
                value={purForm.paymentMethod}
                onChange={(e) => setPurForm({ ...purForm, paymentMethod: e.target.value })}
                className={inputClass}
              >
                <option value="Bank Transfer">Bank Transfer</option>
                <option value="UPI">UPI</option>
                <option value="Cash">Cash</option>
                <option value="Cheque">Cheque</option>
              </select>
            </div>
            <div>
              <label className={labelClass}>Due Date</label>
              <input
                type="date"
                value={purForm.dueDate}
                onChange={(e) => setPurForm({ ...purForm, dueDate: e.target.value })}
                className={inputClass}
              />
            </div>
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pt-2 border-t border-[#EFECE6]">
            <div className="text-sm text-[#1F2421]">
              Invoice Total:{' '}
              <span className="font-mono font-semibold">
                {formatMoney(draftSubtotal + (Number(purForm.taxAmount) || 0), currency)}
              </span>
            </div>
            <div className="flex gap-2 justify-end">
              <button type="button" onClick={() => setPurchaseModalOpen(false)} className={secondaryBtnClass}>
                Cancel
              </button>
              <button type="submit" disabled={purSaving} className={primaryBtnClass}>
                {purSaving ? 'Recording...' : 'Save Purchase Invoice'}
              </button>
            </div>
          </div>
        </form>
      </Modal>

      {/* Supplier Payment Modal */}
      <Modal
        open={Boolean(payingInvoice)}
        onClose={() => setPayingInvoice(null)}
        title="Record Supplier Payment"
        subtitle={
          payingInvoice
            ? `${payingInvoice.invoice_number} · ${payingInvoice.supplier_name} · Due ${formatMoney(payingInvoice.outstanding_balance, currency)}`
            : undefined
        }
      >
        <form onSubmit={handleRecordPayment} className="space-y-4">
          {payError && (
            <div className="rounded-md border border-[#F2C6B6] bg-[#FFF5F2] px-3.5 py-2.5 text-xs text-[#9A3412]">
              {payError}
            </div>
          )}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className={labelClass}>Payment Amount *</label>
              <input
                type="number"
                min="0.01"
                step="0.01"
                required
                value={payForm.amount}
                onChange={(e) => setPayForm({ ...payForm, amount: e.target.value })}
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>Payment Date *</label>
              <input
                type="date"
                required
                value={payForm.paymentDate}
                onChange={(e) => setPayForm({ ...payForm, paymentDate: e.target.value })}
                className={inputClass}
              />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className={labelClass}>Method</label>
              <select
                value={payForm.paymentMethod}
                onChange={(e) => setPayForm({ ...payForm, paymentMethod: e.target.value })}
                className={inputClass}
              >
                <option value="Bank Transfer">Bank Transfer</option>
                <option value="UPI">UPI</option>
                <option value="Cash">Cash</option>
                <option value="Cheque">Cheque</option>
              </select>
            </div>
            <div>
              <label className={labelClass}>Reference No.</label>
              <input
                type="text"
                value={payForm.referenceNumber}
                onChange={(e) => setPayForm({ ...payForm, referenceNumber: e.target.value })}
                placeholder="UTR / Cheque #"
                className={inputClass}
              />
            </div>
          </div>
          <div>
            <label className={labelClass}>Notes</label>
            <input
              type="text"
              value={payForm.notes}
              onChange={(e) => setPayForm({ ...payForm, notes: e.target.value })}
              className={inputClass}
            />
          </div>
          <div className="flex justify-end gap-2 pt-2 border-t border-[#EFECE6]">
            <button type="button" onClick={() => setPayingInvoice(null)} className={secondaryBtnClass}>
              Cancel
            </button>
            <button type="submit" disabled={paySaving} className={primaryBtnClass}>
              {paySaving ? 'Saving...' : 'Record Payment'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Purchase Return Modal */}
      <Modal
        open={Boolean(returningInvoice)}
        onClose={() => setReturningInvoice(null)}
        title="Process Purchase Return"
        subtitle={
          returningInvoice
            ? `Invoice ${returningInvoice.invoice_number} — In-stock devices from this invoice will be marked Returned.`
            : undefined
        }
      >
        <form onSubmit={handleReturnPurchase} className="space-y-4">
          {returnError && (
            <div className="rounded-md border border-[#F2C6B6] bg-[#FFF5F2] px-3.5 py-2.5 text-xs text-[#9A3412]">
              {returnError}
            </div>
          )}
          <div>
            <label className={labelClass}>Return Reason *</label>
            <input
              type="text"
              required
              minLength={2}
              value={returnReason}
              onChange={(e) => setReturnReason(e.target.value)}
              placeholder="e.g., Sealed box damage / DOA batch returned to distributor"
              className={inputClass}
            />
          </div>
          <div className="flex justify-end gap-2 pt-2 border-t border-[#EFECE6]">
            <button type="button" onClick={() => setReturningInvoice(null)} className={secondaryBtnClass}>
              Cancel
            </button>
            <button type="submit" disabled={returnSaving} className={primaryBtnClass}>
              {returnSaving ? 'Processing...' : 'Confirm Purchase Return'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
