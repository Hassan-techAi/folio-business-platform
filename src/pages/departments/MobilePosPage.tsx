import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  Download,
  Package,
  Plus,
  Printer,
  RotateCcw,
  ScanBarcode,
  ShoppingCart,
  Smartphone,
  Trash2,
} from 'lucide-react';
import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import { useAuth } from '../../context/AuthContext';
import { ApiError, apiRequest, formatDate, formatMoney, todayIso } from '../../lib/api';
import type { MobileDeviceRecord } from '../../lib/types';
import { BarcodeScannerModal } from '../../components/BarcodeScannerModal';
import {
  EmptyState,
  Modal,
  PageHeader,
  SegmentedTabs,
  StatusText,
  inputClass,
  labelClass,
  primaryBtnClass,
  secondaryBtnClass,
} from '../../components/ui';

interface PosProduct {
  id: string;
  name: string;
  sku: string;
  category: string;
  product_type: string;
  brand: string;
  variant: string;
  selling_price: number;
  current_stock: number;
  gst_rate_percent: number | null;
  warranty_months?: number;
}

interface PosCustomer {
  id: string;
  name: string;
  phone: string;
  email: string;
  address: string;
  gstin?: string;
}

interface PosRecentSale {
  id: string;
  sale_number: string;
  sale_date: string;
  customer_name: string;
  total_amount: number;
  amount_paid: number;
  tax_amount: number;
  discount_amount: number;
  payment_method: string;
  payment_status: string;
  status: string;
  items: Array<{
    id: string;
    description: string;
    quantity: number;
    unit_price: number;
    line_total: number;
    imei_1?: string;
    imei_2?: string;
    warranty_expiry_date?: string | null;
  }>;
}

interface CartItem {
  key: string;
  kind: 'device' | 'product';
  deviceId?: string;
  productId?: string;
  description: string;
  subtitle?: string;
  imei1?: string;
  imei2?: string;
  quantity: number;
  maxQty: number;
  unitPrice: number;
  discountAmount: number;
  warrantyMonths: number;
  taxRate?: number;
}

interface CompletedInvoice {
  saleId: string;
  saleNumber: string;
  invoiceId: string;
  invoiceNumber: string;
  saleDate: string;
  customerName: string;
  customerPhone: string;
  customerGstin: string;
  paymentMethod: string;
  subtotal: number;
  discountAmount: number;
  exchangeCredit: number;
  taxAmount: number;
  totalAmount: number;
  amountPaid: number;
  balanceDue: number;
  paymentStatus: string;
  businessGstin: string;
  items: Array<{
    description: string;
    quantity: number;
    unitPrice: number;
    discountAmount: number;
    taxRate: number;
    taxAmount: number;
    lineTotal: number;
    imei1: string;
    imei2: string;
    warrantyMonths: number;
    warrantyExpiryDate: string | null;
  }>;
}

type PosTab = 'billing' | 'history';

export function MobilePosPage() {
  const { business } = useAuth();
  const currency = business?.currency || 'INR';

  const [tab, setTab] = useState<PosTab>('billing');
  const [devices, setDevices] = useState<MobileDeviceRecord[]>([]);
  const [products, setProducts] = useState<PosProduct[]>([]);
  const [customers, setCustomers] = useState<PosCustomer[]>([]);
  const [recentSales, setRecentSales] = useState<PosRecentSale[]>([]);
  const [bizMeta, setBizMeta] = useState<{
    name?: string;
    gstin?: string;
    tax_label?: string;
    tax_rate_percent?: number;
    address?: string;
    phone?: string;
    invoice_footer?: string;
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  // Search / Scan
  const [scanQuery, setScanQuery] = useState('');
  const [scannerOpen, setScannerOpen] = useState(false);
  const [catalogMode, setCatalogMode] = useState<'devices' | 'accessories'>('devices');

  // Cart & Checkout
  const [cart, setCart] = useState<CartItem[]>([]);
  const [customerId, setCustomerId] = useState('');
  const [quickName, setQuickName] = useState('');
  const [quickPhone, setQuickPhone] = useState('');
  const [customerGstin, setCustomerGstin] = useState('');
  const [saleDate, setSaleDate] = useState(todayIso());
  const [dueDate, setDueDate] = useState('');
  const [paymentMethod, setPaymentMethod] = useState<'Cash' | 'UPI' | 'Card' | 'Bank Transfer' | 'Mixed'>('UPI');
  const [gstEnabled, setGstEnabled] = useState(true);
  const [gstRate, setGstRate] = useState(String(business?.taxRatePercent ?? 18));
  const [billDiscount, setBillDiscount] = useState('0');
  const [exchangeCredit, setExchangeCredit] = useState('0');
  const [amountPaid, setAmountPaid] = useState('');
  const [paidManuallyEdited, setPaidManuallyEdited] = useState(false);
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [checkoutError, setCheckoutError] = useState('');

  // Completed GST Invoice modal
  const [completedInvoice, setCompletedInvoice] = useState<CompletedInvoice | null>(null);

  // Return / Exchange modal
  const [returnSale, setReturnSale] = useState<PosRecentSale | null>(null);
  const [returnForm, setReturnForm] = useState({
    action: 'return' as 'return' | 'exchange' | 'refund',
    refundAmount: '',
    refundMethod: 'Cash',
    restockDevices: true,
    reason: '',
  });
  const [returnBusy, setReturnBusy] = useState(false);
  const [returnError, setReturnError] = useState('');

  const loadCatalog = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await apiRequest<{
        business: typeof bizMeta;
        devices: MobileDeviceRecord[];
        products: PosProduct[];
        customers: PosCustomer[];
        recentSales: PosRecentSale[];
      }>('/api/mobile/pos/catalog');
      setBizMeta(res.business || null);
      if (res.business?.tax_rate_percent !== undefined) {
        setGstRate(String(res.business.tax_rate_percent));
      }
      setDevices(res.devices || []);
      setProducts(res.products || []);
      setCustomers(res.customers || []);
      setRecentSales(res.recentSales || []);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to load POS catalog.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadCatalog();
  }, [loadCatalog]);

  const addDeviceToCart = useCallback((dev: MobileDeviceRecord) => {
    setCart((prev) => {
      if (prev.some((c) => c.kind === 'device' && c.deviceId === dev.id)) {
        return prev;
      }
      return [
        ...prev,
        {
          key: `dev-${dev.id}`,
          kind: 'device',
          deviceId: dev.id,
          productId: dev.product_id || undefined,
          description: `${dev.brand} ${dev.model}${dev.variant ? ` (${dev.variant})` : ''}`,
          subtitle: `IMEI: ${dev.imei_1 || dev.serial_number}`,
          imei1: dev.imei_1,
          imei2: dev.imei_2,
          quantity: 1,
          maxQty: 1,
          unitPrice: Number(dev.selling_price || 0),
          discountAmount: 0,
          warrantyMonths: Number(dev.warranty_months || 12),
        },
      ];
    });
  }, []);

  const addProductToCart = useCallback((prod: PosProduct) => {
    setCart((prev) => {
      const existing = prev.find((c) => c.kind === 'product' && c.productId === prod.id);
      if (existing) {
        if (existing.quantity >= prod.current_stock) return prev;
        return prev.map((c) =>
          c.key === existing.key ? { ...c, quantity: c.quantity + 1 } : c
        );
      }
      return [
        ...prev,
        {
          key: `prod-${prod.id}`,
          kind: 'product',
          productId: prod.id,
          description: prod.name,
          subtitle: `${prod.sku} · Stock: ${prod.current_stock}`,
          quantity: 1,
          maxQty: prod.current_stock,
          unitPrice: Number(prod.selling_price || 0),
          discountAmount: 0,
          warrantyMonths: Number(prod.warranty_months || 0),
          taxRate: prod.gst_rate_percent ?? undefined,
        },
      ];
    });
  }, []);

  // Barcode / IMEI Enter key quick-add
  const handleScanKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter') return;
    const raw = scanQuery.trim().toLowerCase();
    if (!raw) return;

    const exactDev = devices.find(
      (d) =>
        d.imei_1.toLowerCase() === raw ||
        d.imei_2.toLowerCase() === raw ||
        d.serial_number.toLowerCase() === raw
    );
    if (exactDev) {
      e.preventDefault();
      addDeviceToCart(exactDev);
      setScanQuery('');
      return;
    }

    const exactProd = products.find((p) => p.sku.toLowerCase() === raw);
    if (exactProd) {
      e.preventDefault();
      addProductToCart(exactProd);
      setScanQuery('');
    }
  };

  const filteredDevices = useMemo(() => {
    const q = scanQuery.trim().toLowerCase();
    const inCartIds = new Set(cart.filter((c) => c.deviceId).map((c) => c.deviceId));
    return devices
      .filter((d) => !inCartIds.has(d.id))
      .filter((d) => {
        if (!q) return true;
        return [d.imei_1, d.imei_2, d.serial_number, d.brand, d.model, d.variant, d.color].some((f) =>
          String(f || '').toLowerCase().includes(q)
        );
      });
  }, [devices, scanQuery, cart]);

  const filteredProducts = useMemo(() => {
    const q = scanQuery.trim().toLowerCase();
    return products.filter((p) => {
      if (!q) return true;
      return [p.name, p.sku, p.brand, p.category, p.variant].some((f) =>
        String(f || '').toLowerCase().includes(q)
      );
    });
  }, [products, scanQuery]);

  const totals = useMemo(() => {
    const rate = gstEnabled ? Math.max(0, Number(gstRate) || 0) : 0;
    let subtotal = 0;
    let lineDiscounts = 0;
    let totalTax = 0;

    for (const item of cart) {
      const gross = item.unitPrice * item.quantity;
      const lineDisc = Math.min(gross, Math.max(0, item.discountAmount));
      const taxable = Math.max(0, gross - lineDisc);
      const effectiveRate = gstEnabled ? item.taxRate ?? rate : 0;
      const tax = (taxable * effectiveRate) / 100;
      subtotal += gross;
      lineDiscounts += lineDisc;
      totalTax += tax;
    }

    const billDisc = Math.max(0, Number(billDiscount) || 0);
    const exchange = Math.max(0, Number(exchangeCredit) || 0);
    const grandTotal = Math.max(0, Math.round((subtotal - lineDiscounts - billDisc - exchange + totalTax) * 100) / 100);
    return {
      subtotal: Math.round(subtotal * 100) / 100,
      totalDiscount: Math.round((lineDiscounts + billDisc) * 100) / 100,
      exchangeCredit: Math.round(exchange * 100) / 100,
      totalTax: Math.round(totalTax * 100) / 100,
      grandTotal,
    };
  }, [cart, gstEnabled, gstRate, billDiscount, exchangeCredit]);

  useEffect(() => {
    if (!paidManuallyEdited) {
      setAmountPaid(totals.grandTotal > 0 ? String(totals.grandTotal) : '0');
    }
  }, [totals.grandTotal, paidManuallyEdited]);

  const paidNum = Math.min(totals.grandTotal, Math.max(0, Number(amountPaid) || 0));
  const balanceDue = Math.max(0, Math.round((totals.grandTotal - paidNum) * 100) / 100);

  const handleCheckout = async (e: React.FormEvent) => {
    e.preventDefault();
    setCheckoutError('');
    if (cart.length === 0) {
      setCheckoutError('Add at least one phone or accessory to the bill.');
      return;
    }
    if (balanceDue > 0 && !customerId && (!quickName.trim() || !quickPhone.trim())) {
      setCheckoutError('Select an existing customer or enter walk-in customer name & phone to track an unpaid balance.');
      return;
    }

    setSubmitting(true);
    try {
      const selectedCust = customers.find((c) => c.id === customerId);
      const res = await apiRequest<Omit<CompletedInvoice, 'saleDate' | 'customerName' | 'customerPhone' | 'customerGstin' | 'paymentMethod'>>(
        '/api/mobile/pos/checkout',
        {
          method: 'POST',
          body: {
            customerId: customerId || null,
            customerName: customerId ? undefined : quickName.trim() || undefined,
            customerPhone: customerId ? undefined : quickPhone.trim() || undefined,
            customerGstin: customerGstin.trim(),
            saleDate,
            dueDate: dueDate || undefined,
            paymentMethod,
            amountPaid: paidNum,
            discountAmount: Math.max(0, Number(billDiscount) || 0),
            exchangeCredit: Math.max(0, Number(exchangeCredit) || 0),
            taxRatePercent: gstEnabled ? Number(gstRate) || 0 : 0,
            gstEnabled,
            notes: notes.trim(),
            items: cart.map((item) => ({
              kind: item.kind,
              deviceId: item.deviceId || null,
              productId: item.productId || null,
              description: item.description,
              quantity: item.quantity,
              unitPrice: item.unitPrice,
              discountAmount: item.discountAmount,
              taxRate: gstEnabled ? item.taxRate ?? (Number(gstRate) || 0) : 0,
              warrantyMonths: item.warrantyMonths,
            })),
          },
        }
      );

      setCompletedInvoice({
        ...res,
        saleDate,
        customerName: selectedCust?.name || quickName.trim() || 'Walk-in Customer',
        customerPhone: selectedCust?.phone || quickPhone.trim() || '',
        customerGstin: customerGstin.trim() || selectedCust?.gstin || '',
        paymentMethod,
      });

      // Reset cart
      setCart([]);
      setBillDiscount('0');
      setExchangeCredit('0');
      setPaidManuallyEdited(false);
      setAmountPaid('0');
      setNotes('');
      setQuickName('');
      setQuickPhone('');
      setCustomerGstin('');
      await loadCatalog();
    } catch (err) {
      setCheckoutError(err instanceof ApiError ? err.message : 'Unable to complete POS bill.');
    } finally {
      setSubmitting(false);
    }
  };

  const downloadGstPdf = (inv: CompletedInvoice) => {
    const doc = new jsPDF();
    const shopName = bizMeta?.name || business?.name || 'Folio Mobile Shop';
    doc.setFontSize(16);
    doc.text(shopName, 14, 18);
    doc.setFontSize(9);
    doc.setTextColor(90);
    let y = 24;
    if (bizMeta?.address) {
      doc.text(bizMeta.address, 14, y);
      y += 5;
    }
    if (inv.businessGstin || bizMeta?.gstin) {
      doc.text(`GSTIN: ${inv.businessGstin || bizMeta?.gstin}`, 14, y);
      y += 5;
    }
    if (bizMeta?.phone) {
      doc.text(`Phone: ${bizMeta.phone}`, 14, y);
      y += 5;
    }

    doc.setFontSize(12);
    doc.setTextColor(31, 36, 33);
    doc.text('TAX INVOICE', 150, 18);
    doc.setFontSize(9);
    doc.text(`Invoice #: ${inv.invoiceNumber}`, 150, 24);
    doc.text(`Bill #: ${inv.saleNumber}`, 150, 29);
    doc.text(`Date: ${inv.saleDate}`, 150, 34);
    doc.text(`Payment: ${inv.paymentMethod}`, 150, 39);

    const custY = Math.max(y + 4, 46);
    doc.setFontSize(10);
    doc.text(`Billed To: ${inv.customerName}`, 14, custY);
    doc.setFontSize(9);
    doc.setTextColor(90);
    if (inv.customerPhone) doc.text(`Phone: ${inv.customerPhone}`, 14, custY + 5);
    if (inv.customerGstin) doc.text(`Customer GSTIN: ${inv.customerGstin}`, 14, custY + 10);

    autoTable(doc, {
      startY: custY + 16,
      head: [['Item / IMEI & Warranty', 'Qty', 'Rate', 'Tax', 'Amount']],
      body: inv.items.map((it) => {
        const extra = [
          it.imei1 ? `IMEI 1: ${it.imei1}` : '',
          it.imei2 ? `IMEI 2: ${it.imei2}` : '',
          it.warrantyExpiryDate ? `Warranty until ${it.warrantyExpiryDate}` : '',
        ]
          .filter(Boolean)
          .join(' | ');
        return [
          extra ? `${it.description}\n${extra}` : it.description,
          String(it.quantity),
          formatMoney(it.unitPrice, currency),
          formatMoney(it.taxAmount, currency),
          formatMoney(it.lineTotal, currency),
        ];
      }),
      styles: { fontSize: 8.5 },
      headStyles: { fillColor: [74, 93, 68] },
    });

    const finalY = (doc as unknown as { lastAutoTable?: { finalY?: number } }).lastAutoTable?.finalY || 120;
    const rightX = 135;
    doc.setFontSize(9.5);
    doc.setTextColor(31, 36, 33);
    doc.text(`Subtotal: ${formatMoney(inv.subtotal, currency)}`, rightX, finalY + 10);
    if (inv.discountAmount > 0) {
      doc.text(`Discount: -${formatMoney(inv.discountAmount, currency)}`, rightX, finalY + 16);
    }
    if (inv.exchangeCredit > 0) {
      doc.text(`Exchange Credit: -${formatMoney(inv.exchangeCredit, currency)}`, rightX, finalY + 22);
    }
    doc.text(
      `GST (CGST ${formatMoney(inv.taxAmount / 2, currency)} + SGST ${formatMoney(inv.taxAmount / 2, currency)}): ${formatMoney(inv.taxAmount, currency)}`,
      14,
      finalY + 10
    );
    doc.setFontSize(11);
    doc.text(`Grand Total: ${formatMoney(inv.totalAmount, currency)}`, rightX, finalY + 28);
    doc.setFontSize(9.5);
    doc.text(`Amount Paid: ${formatMoney(inv.amountPaid, currency)}`, rightX, finalY + 34);
    if (inv.balanceDue > 0) {
      doc.text(`Balance Due: ${formatMoney(inv.balanceDue, currency)}`, rightX, finalY + 40);
    }

    doc.save(`${inv.invoiceNumber}.pdf`);
  };

  const handleReturnSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!returnSale) return;
    setReturnError('');
    setReturnBusy(true);
    try {
      await apiRequest(`/api/mobile/pos/sales/${returnSale.id}/return`, {
        method: 'POST',
        body: {
          action: returnForm.action,
          refundAmount: returnForm.refundAmount === '' ? undefined : Number(returnForm.refundAmount),
          refundMethod: returnForm.refundMethod,
          restockDevices: returnForm.restockDevices,
          reason: returnForm.reason.trim(),
        },
      });
      setReturnSale(null);
      await loadCatalog();
    } catch (err) {
      setReturnError(err instanceof ApiError ? err.message : 'Unable to process return.');
    } finally {
      setReturnBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Fast Mobile POS & GST Billing"
        subtitle="Scan or search IMEI numbers and accessories, generate GST invoices with IMEI & warranty details, collect split or partial payments, and handle returns or exchanges."
        actions={
          <SegmentedTabs<PosTab>
            active={tab}
            onChange={setTab}
            tabs={[
              { id: 'billing', label: 'POS Counter' },
              { id: 'history', label: `Recent Bills (${recentSales.length})` },
            ]}
          />
        }
      />

      {error && (
        <div className="rounded-lg border border-[#F2C6B6] bg-[#FFF5F2] px-4 py-3 text-sm text-[#9A3412]">
          {error}
        </div>
      )}

      {tab === 'billing' ? (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Left 7 columns: Fast Search / IMEI Scanner + Catalog */}
          <div className="lg:col-span-7 space-y-4">
            <div className="bg-white border border-[#E5E0D8] rounded-lg p-4 space-y-3">
              <div className="flex flex-col sm:flex-row gap-3">
                <div className="relative flex-1 flex gap-2">
                  <div className="relative flex-1">
                    <ScanBarcode className="w-4 h-4 text-[#4A5D44] absolute left-3 top-1/2 -translate-y-1/2" />
                    <input
                      type="text"
                      value={scanQuery}
                      onChange={(e) => setScanQuery(e.target.value)}
                      onKeyDown={handleScanKeyDown}
                      placeholder="Scan IMEI / Barcode or search phone model, brand, or accessory SKU (Press Enter to quick-add)..."
                      className={`${inputClass} pl-9`}
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => setScannerOpen(true)}
                    className={`${secondaryBtnClass} shrink-0`}
                    title="Scan IMEI or Barcode with Camera"
                  >
                    <ScanBarcode className="w-4 h-4" />
                    <span className="hidden sm:inline">Scan</span>
                  </button>
                </div>
                <div className="inline-flex rounded-md border border-[#E5E0D8] bg-[#F3EFE8] p-1 shrink-0">
                  <button
                    type="button"
                    onClick={() => setCatalogMode('devices')}
                    className={`px-3 py-1 text-xs font-medium rounded cursor-pointer ${
                      catalogMode === 'devices' ? 'bg-white text-[#1F2421]' : 'text-[#5C6268]'
                    }`}
                  >
                    Phones ({filteredDevices.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setCatalogMode('accessories')}
                    className={`px-3 py-1 text-xs font-medium rounded cursor-pointer ${
                      catalogMode === 'accessories' ? 'bg-white text-[#1F2421]' : 'text-[#5C6268]'
                    }`}
                  >
                    Accessories ({filteredProducts.length})
                  </button>
                </div>
              </div>
            </div>

            {loading ? (
              <div className="bg-white border border-[#E5E0D8] rounded-lg p-8 text-center text-sm text-[#5C6268]">
                Loading in-stock devices and accessories...
              </div>
            ) : catalogMode === 'devices' ? (
              filteredDevices.length === 0 ? (
                <EmptyState
                  title="No matching in-stock mobile devices"
                  description="Add devices in Mobile Inventory or Purchases & Suppliers to bill them here with IMEI and warranty tracking."
                />
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {filteredDevices.map((dev) => (
                    <button
                      key={dev.id}
                      type="button"
                      onClick={() => addDeviceToCart(dev)}
                      className="text-left bg-white border border-[#E5E0D8] hover:border-[#4A5D44] rounded-lg p-4 transition-colors cursor-pointer group"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="font-medium text-sm text-[#1F2421] truncate flex items-center gap-1.5">
                            <Smartphone className="w-3.5 h-3.5 text-[#4A5D44] shrink-0" />
                            {dev.brand} {dev.model}
                          </p>
                          <p className="text-xs text-[#5C6268] mt-0.5">
                            {[dev.ram, dev.storage, dev.color, dev.condition].filter(Boolean).join(' · ')}
                          </p>
                        </div>
                        <span className="font-mono text-sm font-semibold text-[#1F2421] shrink-0">
                          {formatMoney(dev.selling_price, currency)}
                        </span>
                      </div>
                      <div className="mt-2.5 pt-2 border-t border-[#F0ECE4] flex items-center justify-between text-[11px] font-mono text-[#5C6268]">
                        <span className="truncate">IMEI: {dev.imei_1 || dev.serial_number}</span>
                        <span className="text-[#4A5D44] font-sans font-medium group-hover:underline shrink-0 ml-2">
                          + Add
                        </span>
                      </div>
                    </button>
                  ))}
                </div>
              )
            ) : filteredProducts.length === 0 ? (
              <EmptyState
                title="No in-stock accessories found"
                description="Add accessories or spare parts in Mobile Inventory to include them on customer bills."
              />
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {filteredProducts.map((prod) => (
                  <button
                    key={prod.id}
                    type="button"
                    onClick={() => addProductToCart(prod)}
                    className="text-left bg-white border border-[#E5E0D8] hover:border-[#4A5D44] rounded-lg p-4 transition-colors cursor-pointer group"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="font-medium text-sm text-[#1F2421] truncate flex items-center gap-1.5">
                          <Package className="w-3.5 h-3.5 text-[#4A5D44] shrink-0" />
                          {prod.name}
                        </p>
                        <p className="text-xs text-[#5C6268] mt-0.5">
                          {prod.category} · {prod.sku}
                        </p>
                      </div>
                      <span className="font-mono text-sm font-semibold text-[#1F2421] shrink-0">
                        {formatMoney(prod.selling_price, currency)}
                      </span>
                    </div>
                    <div className="mt-2.5 pt-2 border-t border-[#F0ECE4] flex items-center justify-between text-[11px] text-[#5C6268]">
                      <span className="font-mono">Stock: {prod.current_stock}</span>
                      <span className="text-[#4A5D44] font-medium group-hover:underline">+ Add</span>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Right 5 columns: Active POS Cart & Checkout */}
          <form
            onSubmit={handleCheckout}
            className="lg:col-span-5 bg-white border border-[#E5E0D8] rounded-xl p-5 space-y-4 sticky top-20"
          >
            <div className="flex items-center justify-between pb-3 border-b border-[#EFECE6]">
              <div className="flex items-center gap-2">
                <ShoppingCart className="w-4 h-4 text-[#4A5D44]" />
                <h2 className="font-display text-base font-semibold text-[#1F2421]">
                  Current Bill ({cart.length})
                </h2>
              </div>
              {cart.length > 0 && (
                <button
                  type="button"
                  onClick={() => setCart([])}
                  className="text-xs text-[#C45A28] hover:underline cursor-pointer"
                >
                  Clear
                </button>
              )}
            </div>

            {checkoutError && (
              <div className="rounded-md border border-[#F2C6B6] bg-[#FFF5F2] px-3 py-2 text-xs text-[#9A3412]">
                {checkoutError}
              </div>
            )}

            {/* Cart Items */}
            {cart.length === 0 ? (
              <div className="py-8 text-center text-xs text-[#6A706C] border border-dashed border-[#E5E0D8] rounded-lg">
                Click any phone or accessory on the left — or scan an IMEI and press Enter.
              </div>
            ) : (
              <div className="space-y-2.5 max-h-60 overflow-y-auto pr-1">
                {cart.map((item) => (
                  <div
                    key={item.key}
                    className="rounded-lg border border-[#EFECE6] bg-[#FAF8F5] p-3 space-y-2"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-xs font-semibold text-[#1F2421] truncate">{item.description}</p>
                        {item.subtitle && (
                          <p className="text-[11px] font-mono text-[#5C6268] truncate">{item.subtitle}</p>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => setCart((prev) => prev.filter((c) => c.key !== item.key))}
                        className="text-[#8E9397] hover:text-[#C45A28] cursor-pointer"
                        aria-label="Remove item"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                    <div className="grid grid-cols-3 gap-2 items-center">
                      <div>
                        <label className="block text-[10px] text-[#6A706C]">Qty</label>
                        <input
                          type="number"
                          min="1"
                          max={item.maxQty}
                          disabled={item.kind === 'device'}
                          value={item.quantity}
                          onChange={(e) => {
                            const val = Math.min(item.maxQty, Math.max(1, Number(e.target.value) || 1));
                            setCart((prev) =>
                              prev.map((c) => (c.key === item.key ? { ...c, quantity: val } : c))
                            );
                          }}
                          className="w-full rounded border border-[#D8D2C8] bg-white px-2 py-1 text-xs font-mono disabled:bg-[#F3EFE8]"
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] text-[#6A706C]">Price</label>
                        <input
                          type="number"
                          min="0"
                          step="0.01"
                          value={item.unitPrice}
                          onChange={(e) => {
                            const val = Math.max(0, Number(e.target.value) || 0);
                            setCart((prev) =>
                              prev.map((c) => (c.key === item.key ? { ...c, unitPrice: val } : c))
                            );
                          }}
                          className="w-full rounded border border-[#D8D2C8] bg-white px-2 py-1 text-xs font-mono"
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] text-[#6A706C]">Item Disc.</label>
                        <input
                          type="number"
                          min="0"
                          step="0.01"
                          value={item.discountAmount}
                          onChange={(e) => {
                            const val = Math.max(0, Number(e.target.value) || 0);
                            setCart((prev) =>
                              prev.map((c) => (c.key === item.key ? { ...c, discountAmount: val } : c))
                            );
                          }}
                          className="w-full rounded border border-[#D8D2C8] bg-white px-2 py-1 text-xs font-mono"
                        />
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {/* Customer Selection */}
            <div className="space-y-2.5 pt-2 border-t border-[#EFECE6]">
              <div>
                <label className={labelClass}>Customer</label>
                <select
                  value={customerId}
                  onChange={(e) => {
                    const id = e.target.value;
                    setCustomerId(id);
                    const found = customers.find((c) => c.id === id);
                    if (found?.gstin) setCustomerGstin(found.gstin);
                  }}
                  className={inputClass}
                >
                  <option value="">Walk-in / Quick New Customer</option>
                  {customers.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} {c.phone ? `(${c.phone})` : ''}
                    </option>
                  ))}
                </select>
              </div>
              {!customerId && (
                <div className="grid grid-cols-2 gap-2">
                  <input
                    type="text"
                    value={quickName}
                    onChange={(e) => setQuickName(e.target.value)}
                    placeholder="Customer Name"
                    className={inputClass}
                  />
                  <input
                    type="text"
                    value={quickPhone}
                    onChange={(e) => setQuickPhone(e.target.value)}
                    placeholder="Mobile Number"
                    className={inputClass}
                  />
                </div>
              )}
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className={labelClass}>Customer GSTIN (Optional)</label>
                  <input
                    type="text"
                    value={customerGstin}
                    onChange={(e) => setCustomerGstin(e.target.value.toUpperCase())}
                    placeholder="22AAAAA0000A1Z5"
                    className={`${inputClass} font-mono uppercase`}
                  />
                </div>
                <div>
                  <label className={labelClass}>Bill Date</label>
                  <input
                    type="date"
                    value={saleDate}
                    onChange={(e) => setSaleDate(e.target.value)}
                    className={inputClass}
                  />
                </div>
              </div>
            </div>

            {/* GST, Discounts & Trade-in */}
            <div className="grid grid-cols-3 gap-2 pt-2 border-t border-[#EFECE6]">
              <div>
                <label className={labelClass}>Bill Discount</label>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={billDiscount}
                  onChange={(e) => setBillDiscount(e.target.value)}
                  className={`${inputClass} font-mono`}
                />
              </div>
              <div>
                <label className={labelClass}>Exchange Credit</label>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={exchangeCredit}
                  onChange={(e) => setExchangeCredit(e.target.value)}
                  className={`${inputClass} font-mono`}
                />
              </div>
              <div>
                <label className="flex items-center justify-between text-xs font-medium text-[#373D39] mb-1.5">
                  <span>GST %</span>
                  <input
                    type="checkbox"
                    checked={gstEnabled}
                    onChange={(e) => setGstEnabled(e.target.checked)}
                    className="accent-[#4A5D44]"
                    aria-label="Enable GST"
                  />
                </label>
                <input
                  type="number"
                  min="0"
                  max="100"
                  step="0.5"
                  disabled={!gstEnabled}
                  value={gstRate}
                  onChange={(e) => setGstRate(e.target.value)}
                  className={`${inputClass} font-mono disabled:bg-[#F3EFE8]`}
                />
              </div>
            </div>

            {/* Payment Details */}
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className={labelClass}>Payment Method</label>
                <select
                  value={paymentMethod}
                  onChange={(e) =>
                    setPaymentMethod(
                      e.target.value as 'Cash' | 'UPI' | 'Card' | 'Bank Transfer' | 'Mixed'
                    )
                  }
                  className={inputClass}
                >
                  <option value="UPI">UPI</option>
                  <option value="Cash">Cash</option>
                  <option value="Card">Card</option>
                  <option value="Bank Transfer">Bank Transfer</option>
                  <option value="Mixed">Mixed (Split)</option>
                </select>
              </div>
              <div>
                <label className={labelClass}>Amount Paid Now</label>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={amountPaid}
                  onChange={(e) => {
                    setPaidManuallyEdited(true);
                    setAmountPaid(e.target.value);
                  }}
                  className={`${inputClass} font-mono`}
                />
              </div>
            </div>

            {balanceDue > 0 && (
              <div>
                <label className={labelClass}>Balance Due Date (Auto-creates Receivable)</label>
                <input
                  type="date"
                  value={dueDate}
                  onChange={(e) => setDueDate(e.target.value)}
                  className={inputClass}
                />
              </div>
            )}

            {/* Totals Breakdown */}
            <div className="rounded-lg bg-[#FAF8F5] border border-[#E5E0D8] p-3.5 space-y-1.5 text-xs">
              <div className="flex justify-between text-[#5C6268]">
                <span>Subtotal</span>
                <span className="font-mono">{formatMoney(totals.subtotal, currency)}</span>
              </div>
              {totals.totalDiscount > 0 && (
                <div className="flex justify-between text-[#5C6268]">
                  <span>Discount</span>
                  <span className="font-mono">-{formatMoney(totals.totalDiscount, currency)}</span>
                </div>
              )}
              {totals.exchangeCredit > 0 && (
                <div className="flex justify-between text-[#5C6268]">
                  <span>Old Phone Exchange Credit</span>
                  <span className="font-mono">-{formatMoney(totals.exchangeCredit, currency)}</span>
                </div>
              )}
              <div className="flex justify-between text-[#5C6268]">
                <span>{bizMeta?.tax_label || 'GST'}</span>
                <span className="font-mono">{formatMoney(totals.totalTax, currency)}</span>
              </div>
              <div className="flex justify-between text-sm font-semibold text-[#1F2421] pt-1.5 border-t border-[#E5E0D8]">
                <span>Grand Total</span>
                <span className="font-mono">{formatMoney(totals.grandTotal, currency)}</span>
              </div>
              {balanceDue > 0 && (
                <div className="flex justify-between text-xs font-medium text-[#C45A28]">
                  <span>Outstanding Balance</span>
                  <span className="font-mono">{formatMoney(balanceDue, currency)}</span>
                </div>
              )}
            </div>

            <button
              type="submit"
              disabled={submitting || cart.length === 0}
              className={`${primaryBtnClass} w-full py-2.5`}
            >
              <Plus className="w-4 h-4" />
              {submitting ? 'Generating GST Invoice...' : 'Complete Sale & Generate GST Invoice'}
            </button>
          </form>
        </div>
      ) : (
        <div className="bg-white border border-[#E5E0D8] rounded-lg overflow-hidden">
          {recentSales.length === 0 ? (
            <EmptyState
              title="No POS bills yet"
              description="Complete a sale from the POS Counter tab to generate IMEI-backed GST invoices."
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="bg-[#FAF8F5] border-b border-[#E5E0D8] text-[11px] font-semibold uppercase tracking-wider text-[#5C6268]">
                    <th className="py-3 px-4">Bill # & Date</th>
                    <th className="py-3 px-4">Customer</th>
                    <th className="py-3 px-4">Items & IMEIs</th>
                    <th className="py-3 px-4 text-right">Total</th>
                    <th className="py-3 px-4 text-right">Paid</th>
                    <th className="py-3 px-4">Status</th>
                    <th className="py-3 px-4 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#EFECE6] text-sm">
                  {recentSales.map((s) => (
                    <tr key={s.id} className="hover:bg-[#FAF8F5]/70">
                      <td className="py-3 px-4">
                        <div className="font-mono text-xs font-semibold text-[#1F2421]">{s.sale_number}</div>
                        <div className="text-[11px] text-[#6A706C]">{formatDate(s.sale_date)}</div>
                      </td>
                      <td className="py-3 px-4 text-xs text-[#373D39]">{s.customer_name}</td>
                      <td className="py-3 px-4 text-xs text-[#373D39]">
                        {(s.items || []).map((it) => (
                          <div key={it.id} className="truncate max-w-xs">
                            {it.quantity}× {it.description}
                            {it.imei_1 ? ` (${it.imei_1})` : ''}
                          </div>
                        ))}
                      </td>
                      <td className="py-3 px-4 text-right font-mono text-xs font-medium text-[#1F2421]">
                        {formatMoney(s.total_amount, currency)}
                      </td>
                      <td className="py-3 px-4 text-right font-mono text-xs text-[#3B4B36]">
                        {formatMoney(s.amount_paid, currency)}
                      </td>
                      <td className="py-3 px-4">
                        <StatusText status={s.status === 'returned' ? 'returned' : s.payment_status} />
                      </td>
                      <td className="py-3 px-4 text-right">
                        {s.status !== 'returned' && (
                          <button
                            type="button"
                            onClick={() => {
                              setReturnSale(s);
                              setReturnError('');
                              setReturnForm({
                                action: 'return',
                                refundAmount: String(s.amount_paid),
                                refundMethod: s.payment_method || 'Cash',
                                restockDevices: true,
                                reason: '',
                              });
                            }}
                            className="inline-flex items-center gap-1 text-xs font-medium text-[#C45A28] hover:text-[#9A3412] cursor-pointer"
                          >
                            <RotateCcw className="w-3.5 h-3.5" />
                            Return / Exchange
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Printable & Downloadable GST Invoice Modal */}
      <Modal
        open={Boolean(completedInvoice)}
        onClose={() => setCompletedInvoice(null)}
        title="GST Invoice Generated"
        subtitle={
          completedInvoice
            ? `Invoice ${completedInvoice.invoiceNumber} · Bill ${completedInvoice.saleNumber}`
            : undefined
        }
        maxWidth="max-w-2xl"
      >
        {completedInvoice && (
          <div className="space-y-5">
            <div className="flex items-center gap-2.5 rounded-lg border border-[#D4E2CE] bg-[#F4F8F2] px-4 py-3 text-xs text-[#3B4B36]">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>
                Sale completed. Sold devices are marked out of stock with IMEI warranty dates recorded.
              </span>
            </div>

            <div className="rounded-lg border border-[#E5E0D8] p-4 space-y-4 text-xs">
              <div className="flex flex-wrap justify-between gap-4 border-b border-[#EFECE6] pb-3">
                <div>
                  <p className="font-display text-base font-bold text-[#1F2421]">
                    {bizMeta?.name || business?.name}
                  </p>
                  {(completedInvoice.businessGstin || bizMeta?.gstin) && (
                    <p className="font-mono text-[#5C6268]">
                      GSTIN: {completedInvoice.businessGstin || bizMeta?.gstin}
                    </p>
                  )}
                </div>
                <div className="text-right">
                  <p className="font-mono font-semibold text-[#1F2421]">{completedInvoice.invoiceNumber}</p>
                  <p className="text-[#5C6268]">Date: {formatDate(completedInvoice.saleDate)}</p>
                  <p className="text-[#5C6268]">Customer: {completedInvoice.customerName}</p>
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-[#E5E0D8] text-[11px] text-[#5C6268]">
                      <th className="py-2">Description / IMEI / Warranty</th>
                      <th className="py-2 text-right">Qty</th>
                      <th className="py-2 text-right">Tax</th>
                      <th className="py-2 text-right">Total</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#F0ECE4]">
                    {completedInvoice.items.map((it, i) => (
                      <tr key={i}>
                        <td className="py-2 pr-3">
                          <div className="font-medium text-[#1F2421]">{it.description}</div>
                          {it.imei1 && (
                            <div className="font-mono text-[11px] text-[#5C6268]">
                              IMEI 1: {it.imei1}
                              {it.imei2 ? ` · IMEI 2: ${it.imei2}` : ''}
                            </div>
                          )}
                          {it.warrantyExpiryDate && (
                            <div className="text-[11px] text-[#3B4B36]">
                              Warranty valid until {formatDate(it.warrantyExpiryDate)} ({it.warrantyMonths} mo)
                            </div>
                          )}
                        </td>
                        <td className="py-2 text-right font-mono">{it.quantity}</td>
                        <td className="py-2 text-right font-mono">{formatMoney(it.taxAmount, currency)}</td>
                        <td className="py-2 text-right font-mono font-medium">
                          {formatMoney(it.lineTotal, currency)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="border-t border-[#EFECE6] pt-3 space-y-1 text-right">
                <p className="text-[#5C6268]">
                  CGST: <span className="font-mono">{formatMoney(completedInvoice.taxAmount / 2, currency)}</span> ·
                  SGST: <span className="font-mono">{formatMoney(completedInvoice.taxAmount / 2, currency)}</span>
                </p>
                <p className="text-sm font-semibold text-[#1F2421]">
                  Grand Total:{' '}
                  <span className="font-mono">{formatMoney(completedInvoice.totalAmount, currency)}</span>
                </p>
                <p className="text-[#3B4B36]">
                  Paid ({completedInvoice.paymentMethod}):{' '}
                  <span className="font-mono">{formatMoney(completedInvoice.amountPaid, currency)}</span>
                </p>
                {completedInvoice.balanceDue > 0 && (
                  <p className="text-[#C45A28] font-medium">
                    Balance Due:{' '}
                    <span className="font-mono">{formatMoney(completedInvoice.balanceDue, currency)}</span>
                  </p>
                )}
              </div>
            </div>

            <div className="flex flex-wrap justify-end gap-2">
              <button
                type="button"
                onClick={() => window.print()}
                className={secondaryBtnClass}
              >
                <Printer className="w-4 h-4" />
                Print Invoice
              </button>
              <button
                type="button"
                onClick={() => downloadGstPdf(completedInvoice)}
                className={primaryBtnClass}
              >
                <Download className="w-4 h-4" />
                Download GST PDF
              </button>
            </div>
          </div>
        )}
      </Modal>

      {/* Sales Return / Exchange / Refund Modal */}
      <Modal
        open={Boolean(returnSale)}
        onClose={() => setReturnSale(null)}
        title="Process Sales Return, Exchange, or Refund"
        subtitle={
          returnSale
            ? `Bill ${returnSale.sale_number} · Paid ${formatMoney(returnSale.amount_paid, currency)}`
            : undefined
        }
      >
        <form onSubmit={handleReturnSubmit} className="space-y-4">
          {returnError && (
            <div className="rounded-md border border-[#F2C6B6] bg-[#FFF5F2] px-3.5 py-2.5 text-xs text-[#9A3412]">
              {returnError}
            </div>
          )}

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className={labelClass}>Action Type</label>
              <select
                value={returnForm.action}
                onChange={(e) =>
                  setReturnForm({
                    ...returnForm,
                    action: e.target.value as 'return' | 'exchange' | 'refund',
                  })
                }
                className={inputClass}
              >
                <option value="return">Sales Return</option>
                <option value="exchange">Device Exchange</option>
                <option value="refund">Customer Refund</option>
              </select>
            </div>
            <div>
              <label className={labelClass}>Refund Amount</label>
              <input
                type="number"
                min="0"
                step="0.01"
                value={returnForm.refundAmount}
                onChange={(e) => setReturnForm({ ...returnForm, refundAmount: e.target.value })}
                className={inputClass}
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className={labelClass}>Refund Method</label>
              <select
                value={returnForm.refundMethod}
                onChange={(e) => setReturnForm({ ...returnForm, refundMethod: e.target.value })}
                className={inputClass}
              >
                <option value="Cash">Cash</option>
                <option value="UPI">UPI</option>
                <option value="Bank Transfer">Bank Transfer</option>
                <option value="Card">Card</option>
              </select>
            </div>
            <label className="flex items-center gap-2 text-xs text-[#373D39] pt-5 cursor-pointer">
              <input
                type="checkbox"
                checked={returnForm.restockDevices}
                onChange={(e) => setReturnForm({ ...returnForm, restockDevices: e.target.checked })}
                className="accent-[#4A5D44]"
              />
              Restock IMEI devices & accessories into inventory
            </label>
          </div>

          <div>
            <label className={labelClass}>Reason *</label>
            <input
              type="text"
              required
              minLength={2}
              value={returnForm.reason}
              onChange={(e) => setReturnForm({ ...returnForm, reason: e.target.value })}
              placeholder="e.g., Upgraded to 256GB variant / Sealed box return"
              className={inputClass}
            />
          </div>

          <div className="flex justify-end gap-2 pt-2 border-t border-[#EFECE6]">
            <button type="button" onClick={() => setReturnSale(null)} className={secondaryBtnClass}>
              Cancel
            </button>
            <button type="submit" disabled={returnBusy} className={primaryBtnClass}>
              {returnBusy ? 'Processing...' : 'Confirm Return'}
            </button>
          </div>
        </form>
      </Modal>

      <BarcodeScannerModal
        open={scannerOpen}
        onClose={() => setScannerOpen(false)}
        onDetected={(code) => {
          setScanQuery(code);
          setScannerOpen(false);
          const clean = code.trim().toLowerCase();
          const dev = devices.find(
            (d) =>
              d.imei_1.toLowerCase() === clean ||
              d.imei_2.toLowerCase() === clean ||
              d.serial_number.toLowerCase() === clean
          );
          if (dev) {
            addDeviceToCart(dev);
            setScanQuery('');
            return;
          }
          const prod = products.find((p) => p.sku.toLowerCase() === clean);
          if (prod) {
            addProductToCart(prod);
            setScanQuery('');
          }
        }}
      />
    </div>
  );
}
export default MobilePosPage;
