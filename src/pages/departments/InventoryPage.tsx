import React, { useCallback, useEffect, useState } from 'react';
import { Plus, Search, ArrowUpDown, Pencil, ScanBarcode, ArrowRightLeft } from 'lucide-react';
import { apiRequest, formatDate, formatMoney } from '../../lib/api';
import { useDebounce } from '../../lib/hooks';
import { useAuth } from '../../context/AuthContext';
import type { ProductRecord, StockMovementRecord } from '../../lib/types';
import { BarcodeScannerModal } from '../../components/BarcodeScannerModal';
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

type InventoryTab = 'products' | 'movements' | 'insights';

interface ReorderInsight {
  productId: string;
  name: string;
  sku: string;
  currentStock: number;
  minStockLevel: number;
  unitsSold30d: number;
  dailyVelocity: number | null;
  daysOfStockRemaining: number | null;
  suggestedReorderQty: number;
  basis: string;
}

export function InventoryPage() {
  const { business, hasPermission } = useAuth();
  const currency = business?.currency || 'USD';
  const canManage = hasPermission('manage_inventory');

  const [tab, setTab] = useState<InventoryTab>('products');
  const [products, setProducts] = useState<ProductRecord[]>([]);
  const [movements, setMovements] = useState<StockMovementRecord[]>([]);
  const [insights, setInsights] = useState<{
    lowStock: ProductRecord[];
    slowMoving: ProductRecord[];
    reorderEstimates: ReorderInsight[];
  } | null>(null);
  const [search, setSearch] = useState('');
  const debouncedSearch = useDebounce(search, 250);
  const [prodPage, setProdPage] = useState(1);
  const [movePage, setMovePage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Add/Edit Product Modal
  const [prodModal, setProdModal] = useState(false);
  const [editingProd, setEditingProd] = useState<ProductRecord | null>(null);
  const [name, setName] = useState('');
  const [sku, setSku] = useState('');
  const [category, setCategory] = useState('General');
  const [purchaseCost, setPurchaseCost] = useState('');
  const [sellingPrice, setSellingPrice] = useState('');
  const [currentStock, setCurrentStock] = useState('0');
  const [minStockLevel, setMinStockLevel] = useState('5');
  const [trackStock, setTrackStock] = useState(true);
  const [unit, setUnit] = useState('pcs');
  const [expiryDate, setExpiryDate] = useState('');

  // Stock Adjustment Modal
  const [adjustProd, setAdjustProd] = useState<ProductRecord | null>(null);
  const [moveType, setMoveType] = useState<'in' | 'out' | 'adjustment'>('in');
  const [adjDirection, setAdjDirection] = useState<'increase' | 'decrease'>('increase');
  const [adjQty, setAdjQty] = useState('1');
  const [adjReason, setAdjReason] = useState('');

  // Stock Location Transfer Modal
  const [transferProd, setTransferProd] = useState<ProductRecord | null>(null);
  const [transferLocation, setTransferLocation] = useState('');
  const [transferQty, setTransferQty] = useState('1');
  const [transferReason, setTransferReason] = useState('');

  // Barcode / QR Scanner Modal
  const [scannerTarget, setScannerTarget] = useState<'search' | 'sku' | null>(null);

  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams();
      if (debouncedSearch.trim()) qs.set('search', debouncedSearch.trim());
      const [prodRes, moveRes, insRes] = await Promise.all([
        apiRequest<{ products: ProductRecord[] }>(`/api/inventory/products?${qs.toString()}`),
        apiRequest<{ movements: StockMovementRecord[] }>('/api/inventory/movements'),
        apiRequest<{
          lowStock: ProductRecord[];
          slowMoving: ProductRecord[];
          reorderEstimates: ReorderInsight[];
        }>('/api/inventory/insights'),
      ]);
      setProducts(prodRes.products);
      setMovements(moveRes.movements);
      setInsights(insRes);
      setProdPage(1);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load inventory.');
    } finally {
      setLoading(false);
    }
  }, [debouncedSearch]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const openCreate = () => {
    setEditingProd(null);
    setName('');
    setSku('');
    setCategory('General');
    setPurchaseCost('');
    setSellingPrice('');
    setCurrentStock('0');
    setMinStockLevel('5');
    setTrackStock(true);
    setUnit('pcs');
    setExpiryDate('');
    setFormError(null);
    setProdModal(true);
  };

  const openEdit = (p: ProductRecord) => {
    setEditingProd(p);
    setName(p.name);
    setSku(p.sku);
    setCategory(p.category);
    setPurchaseCost(p.purchase_cost !== null ? String(p.purchase_cost) : '');
    setSellingPrice(String(p.selling_price));
    setCurrentStock(String(p.current_stock));
    setMinStockLevel(String(p.min_stock_level));
    setTrackStock(p.track_stock === 1);
    setUnit(p.unit);
    setExpiryDate(p.expiry_date || '');
    setFormError(null);
    setProdModal(true);
  };

  const handleSaveProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setSaving(true);
    try {
      const payload = {
        name: name.trim(),
        sku: sku.trim(),
        category: category.trim() || 'General',
        purchaseCost: purchaseCost.trim() === '' ? null : Number(purchaseCost),
        sellingPrice: Number(sellingPrice),
        currentStock: Number(currentStock),
        minStockLevel: Number(minStockLevel),
        trackStock,
        unit: unit.trim() || 'pcs',
        expiryDate: expiryDate.trim() || null,
      };
      if (editingProd) {
        await apiRequest(`/api/inventory/products/${editingProd.id}`, { method: 'PUT', body: payload });
      } else {
        await apiRequest('/api/inventory/products', { method: 'POST', body: payload });
      }
      setProdModal(false);
      await loadAll();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to save product.');
    } finally {
      setSaving(false);
    }
  };

  const handleAdjustStock = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adjustProd) return;
    setFormError(null);
    setSaving(true);
    try {
      await apiRequest('/api/inventory/adjust', {
        method: 'POST',
        body: {
          productId: adjustProd.id,
          movementType: moveType,
          quantity: Number(adjQty),
          reason: adjReason.trim(),
          adjustmentDirection: moveType === 'adjustment' ? adjDirection : undefined,
        },
      });
      setAdjustProd(null);
      setAdjReason('');
      setAdjQty('1');
      await loadAll();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to adjust stock.');
    } finally {
      setSaving(false);
    }
  };

  const handleTransferStock = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!transferProd) return;
    setFormError(null);
    setSaving(true);
    try {
      await apiRequest('/api/inventory/transfer', {
        method: 'POST',
        body: {
          productId: transferProd.id,
          toLocation: transferLocation.trim(),
          quantity: Number(transferQty),
          reason: transferReason.trim() || 'Stock location transfer',
        },
      });
      setTransferProd(null);
      setTransferLocation('');
      setTransferQty('1');
      setTransferReason('');
      await loadAll();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to transfer stock location.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Inventory"
        subtitle="Track product catalog, validated stock levels, immutable movement ledger, and sales-based reorder estimates."
        actions={
          canManage ? (
            <button type="button" onClick={openCreate} className={primaryBtnClass}>
              <Plus className="w-4 h-4" />
              <span>Add Product</span>
            </button>
          ) : null
        }
      />

      <div className="flex flex-wrap items-center justify-between gap-3">
        <SegmentedTabs
          active={tab}
          onChange={setTab}
          tabs={[
            { id: 'products', label: 'Product Catalog' },
            { id: 'movements', label: 'Stock Movement Ledger' },
            { id: 'insights', label: 'Low Stock & Reorder' },
          ]}
        />
        {tab === 'products' && (
          <div className="flex items-center gap-2">
            <div className="relative min-w-[240px]">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search name, SKU, or category..."
                className={`${inputClass} pl-9`}
              />
            </div>
            <button
              type="button"
              onClick={() => setScannerTarget('search')}
              className={secondaryBtnClass}
              title="Scan Barcode / QR Code"
            >
              <ScanBarcode className="w-4 h-4" />
              <span>Scan</span>
            </button>
          </div>
        )}
      </div>

      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-xs text-red-800">
          {error}
        </div>
      )}

      {loading ? (
        <div className="bg-white border border-[#E5E0D8] rounded-lg p-8 text-center text-sm text-[#5C6268]">
          Loading inventory...
        </div>
      ) : (
        <>
          {tab === 'products' && (
            products.length === 0 ? (
              <EmptyState
                title="No products in catalog"
                description="Add your products with SKU, purchase cost, selling price, and minimum stock threshold."
                action={
                  canManage ? (
                    <button type="button" onClick={openCreate} className={primaryBtnClass}>
                      <Plus className="w-4 h-4" />
                      <span>Add First Product</span>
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
                        <th className="py-3 px-5">Product / SKU</th>
                        <th className="py-3 px-4">Category</th>
                        <th className="py-3 px-4 text-right">Purchase Cost</th>
                        <th className="py-3 px-4 text-right">Selling Price</th>
                        <th className="py-3 px-4 text-right">Current Stock</th>
                        <th className="py-3 px-4 text-right">Min Level</th>
                        {canManage && <th className="py-3 px-5 text-right">Actions</th>}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#F0ECE4] text-sm">
                      {products.slice((prodPage - 1) * PAGE_SIZE, prodPage * PAGE_SIZE).map((p) => {
                        const isLow = p.track_stock === 1 && p.current_stock <= p.min_stock_level;
                        return (
                          <tr key={p.id} className="hover:bg-[#FAF8F5]">
                            <td className="py-3 px-5">
                              <p className="font-medium text-[#1F2421]">{p.name}</p>
                              <p className="font-mono text-xs text-[#5C6268]">
                                {p.sku}
                                {p.expiry_date && (
                                  <span className="ml-2 font-sans text-[11px] text-[#C45A28]">
                                    Exp: {formatDate(p.expiry_date)}
                                  </span>
                                )}
                              </p>
                            </td>
                            <td className="py-3 px-4 text-xs text-slate-600">{p.category}</td>
                            <td className="py-3 px-4 text-right font-mono text-xs tabular-nums text-slate-600">
                              {p.purchase_cost !== null ? formatMoney(p.purchase_cost, currency) : '—'}
                            </td>
                            <td className="py-3 px-4 text-right font-mono text-xs font-medium tabular-nums text-[#1F2421]">
                              {formatMoney(p.selling_price, currency)}
                            </td>
                            <td
                              className={`py-3 px-4 text-right font-mono text-xs font-semibold tabular-nums ${
                                isLow ? 'text-[#C45A28]' : 'text-[#1F2421]'
                              }`}
                            >
                              {p.track_stock === 1 ? `${p.current_stock} ${p.unit}` : 'Untracked'}
                            </td>
                            <td className="py-3 px-4 text-right font-mono text-xs tabular-nums text-[#5C6268]">
                              {p.track_stock === 1 ? `${p.min_stock_level} ${p.unit}` : '—'}
                            </td>
                            {canManage && (
                              <td className="py-3 px-5 text-right">
                                <div className="inline-flex items-center gap-3">
                                  {p.track_stock === 1 && (
                                    <>
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setFormError(null);
                                          setMoveType('in');
                                          setAdjQty('1');
                                          setAdjReason('');
                                          setAdjustProd(p);
                                        }}
                                        className="inline-flex items-center gap-1 text-xs font-medium text-[#4A5D44] hover:underline cursor-pointer"
                                      >
                                        <ArrowUpDown className="w-3.5 h-3.5" />
                                        <span>Adjust</span>
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setFormError(null);
                                          setTransferLocation('');
                                          setTransferQty(String(Math.min(1, p.current_stock || 1)));
                                          setTransferReason('');
                                          setTransferProd(p);
                                        }}
                                        className="inline-flex items-center gap-1 text-xs font-medium text-[#5C6268] hover:text-[#1F2421] cursor-pointer"
                                      >
                                        <ArrowRightLeft className="w-3.5 h-3.5" />
                                        <span>Transfer</span>
                                      </button>
                                    </>
                                  )}
                                  <button
                                    type="button"
                                    onClick={() => openEdit(p)}
                                    className="inline-flex items-center gap-1 text-xs font-medium text-slate-600 hover:text-[#1F2421] cursor-pointer"
                                  >
                                    <Pencil className="w-3.5 h-3.5" />
                                    <span>Edit</span>
                                  </button>
                                </div>
                              </td>
                            )}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <PaginationBar
                  page={prodPage}
                  pageSize={PAGE_SIZE}
                  total={products.length}
                  onPageChange={setProdPage}
                />
              </div>
            )
          )}

          {tab === 'movements' && (
            movements.length === 0 ? (
              <EmptyState
                title="No stock movements recorded yet"
                description="Every opening stock entry, manual stock in/out adjustment, sale deduction, and sales return is logged here permanently."
              />
            ) : (
              <div className="bg-white border border-[#E5E0D8] rounded-lg overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-[#E5E0D8] text-xs font-medium text-[#5C6268]">
                        <th className="py-3 px-5">Date</th>
                        <th className="py-3 px-4">Product</th>
                        <th className="py-3 px-4">Movement</th>
                        <th className="py-3 px-4 text-right">Delta</th>
                        <th className="py-3 px-4 text-right">Balance After</th>
                        <th className="py-3 px-4">Reason</th>
                        <th className="py-3 px-5">Recorded By</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#F0ECE4] text-sm">
                      {movements.slice((movePage - 1) * PAGE_SIZE, movePage * PAGE_SIZE).map((m) => (
                        <tr key={m.id} className="hover:bg-[#FAF8F5]">
                          <td className="py-3 px-5 text-xs text-slate-600 whitespace-nowrap">
                            {formatDate(m.created_at)}
                          </td>
                          <td className="py-3 px-4">
                            <p className="font-medium text-[#1F2421]">{m.product_name}</p>
                            <p className="font-mono text-[11px] text-[#5C6268]">{m.sku}</p>
                          </td>
                          <td className="py-3 px-4">
                            <StatusText status={m.movement_type} />
                          </td>
                          <td
                            className={`py-3 px-4 text-right font-mono text-xs font-semibold tabular-nums ${
                              m.quantity_delta >= 0 ? 'text-[#3B4B36]' : 'text-[#C45A28]'
                            }`}
                          >
                            {m.quantity_delta > 0 ? `+${m.quantity_delta}` : m.quantity_delta} {m.unit}
                          </td>
                          <td className="py-3 px-4 text-right font-mono text-xs tabular-nums text-[#1F2421]">
                            {m.balance_after} {m.unit}
                          </td>
                          <td className="py-3 px-4 text-xs text-slate-600">{m.reason}</td>
                          <td className="py-3 px-5 text-xs text-slate-600">
                            {m.performed_by_name || 'System'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <PaginationBar
                  page={movePage}
                  pageSize={PAGE_SIZE}
                  total={movements.length}
                  onPageChange={setMovePage}
                />
              </div>
            )
          )}

          {tab === 'insights' && insights && (
            <div className="space-y-6">
              <div className="bg-white border border-[#E5E0D8] rounded-lg overflow-hidden">
                <div className="px-6 py-4 border-b border-[#E5E0D8]">
                  <h2 className="font-display text-base font-semibold text-[#1F2421]">
                    Reorder Estimates (Based on Actual 30-Day Sales History)
                  </h2>
                  <p className="text-xs text-[#5C6268] mt-0.5">
                    Calculated strictly from observed sales velocity and configured minimum levels. Supplier lead times are not assumed.
                  </p>
                </div>
                {insights.reorderEstimates.length === 0 ? (
                  <p className="p-6 text-xs text-[#5C6268] text-center">No stock-tracked products found.</p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse">
                      <thead>
                        <tr className="border-b border-[#E5E0D8] text-xs font-medium text-[#5C6268]">
                          <th className="py-3 px-5">Product</th>
                          <th className="py-3 px-4 text-right">On Hand</th>
                          <th className="py-3 px-4 text-right">30d Sold</th>
                          <th className="py-3 px-4 text-right">Est. Coverage</th>
                          <th className="py-3 px-4 text-right">Suggested Reorder</th>
                          <th className="py-3 px-5">Calculation Basis</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#F0ECE4] text-sm">
                        {insights.reorderEstimates.map((item) => (
                          <tr key={item.productId} className="hover:bg-[#FAF8F5]">
                            <td className="py-3 px-5">
                              <p className="font-medium text-[#1F2421]">{item.name}</p>
                              <p className="font-mono text-[11px] text-[#5C6268]">{item.sku}</p>
                            </td>
                            <td className="py-3 px-4 text-right font-mono text-xs tabular-nums">
                              {item.currentStock}
                            </td>
                            <td className="py-3 px-4 text-right font-mono text-xs tabular-nums">
                              {item.unitsSold30d}
                            </td>
                            <td className="py-3 px-4 text-right font-mono text-xs tabular-nums text-slate-600">
                              {item.daysOfStockRemaining !== null ? `${item.daysOfStockRemaining} days` : '—'}
                            </td>
                            <td className="py-3 px-4 text-right font-mono text-xs font-semibold tabular-nums text-[#4A5D44]">
                              {item.suggestedReorderQty > 0 ? `+${item.suggestedReorderQty}` : '0'}
                            </td>
                            <td className="py-3 px-5 text-xs text-[#5C6268]">{item.basis}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              <div className="bg-white border border-[#E5E0D8] rounded-lg p-6">
                <h2 className="font-display text-base font-semibold text-[#1F2421]">
                  Slow-Moving Stock (Zero Sales in Last 30 Days)
                </h2>
                {insights.slowMoving.length === 0 ? (
                  <p className="mt-2 text-xs text-[#5C6268]">
                    No slow-moving stock identified with positive inventory balance.
                  </p>
                ) : (
                  <ul className="mt-4 divide-y divide-[#F0ECE4] text-sm">
                    {insights.slowMoving.map((p) => (
                      <li key={p.id} className="py-2.5 flex items-center justify-between">
                        <div>
                          <span className="font-medium text-[#1F2421]">{p.name}</span>
                          <span className="ml-2 font-mono text-xs text-[#5C6268]">{p.sku}</span>
                        </div>
                        <span className="font-mono text-xs tabular-nums text-amber-700">
                          {p.current_stock} {p.unit} on hand
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          )}
        </>
      )}

      {/* Add/Edit Product Modal */}
      <Modal
        open={prodModal}
        onClose={() => setProdModal(false)}
        title={editingProd ? 'Edit Product' : 'Add Product'}
        subtitle="Stock levels for existing products are updated exclusively through the Stock Movement Ledger."
      >
        <form onSubmit={handleSaveProduct} className="space-y-4">
          {formError && <p className="text-xs text-[#C45A28] bg-red-50 border border-red-200 rounded p-2.5">{formError}</p>}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className={labelClass}>Product Name</label>
              <input type="text" required value={name} onChange={(e) => setName(e.target.value)} className={inputClass} />
            </div>
            <div>
              <label className={labelClass}>SKU / Barcode</label>
              <div className="flex gap-2">
                <input
                  type="text"
                  required
                  value={sku}
                  onChange={(e) => setSku(e.target.value)}
                  placeholder="e.g. SKU-1042"
                  className={`${inputClass} font-mono uppercase`}
                />
                <button
                  type="button"
                  onClick={() => setScannerTarget('sku')}
                  className={`${secondaryBtnClass} shrink-0 px-2.5`}
                  title="Scan Barcode"
                >
                  <ScanBarcode className="w-4 h-4" />
                </button>
              </div>
            </div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <label className={labelClass}>Category</label>
              <input type="text" value={category} onChange={(e) => setCategory(e.target.value)} className={inputClass} />
            </div>
            <div>
              <label className={labelClass}>Unit</label>
              <input type="text" value={unit} onChange={(e) => setUnit(e.target.value)} placeholder="pcs, kg, box" className={inputClass} />
            </div>
            <div>
              <label className={labelClass}>Expiry Date (optional)</label>
              <input type="date" value={expiryDate} onChange={(e) => setExpiryDate(e.target.value)} className={inputClass} />
            </div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className={labelClass}>Purchase Cost (optional, required for profit)</label>
              <input type="number" min="0" step="0.01" value={purchaseCost} onChange={(e) => setPurchaseCost(e.target.value)} className={`${inputClass} font-mono`} />
            </div>
            <div>
              <label className={labelClass}>Selling Price</label>
              <input type="number" min="0" step="0.01" required value={sellingPrice} onChange={(e) => setSellingPrice(e.target.value)} className={`${inputClass} font-mono`} />
            </div>
          </div>
          <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
            <input type="checkbox" checked={trackStock} onChange={(e) => setTrackStock(e.target.checked)} />
            <span>Enable inventory stock tracking for this product</span>
          </label>
          {trackStock && (
            <div className="grid grid-cols-2 gap-4">
              {!editingProd && (
                <div>
                  <label className={labelClass}>Opening Stock</label>
                  <input type="number" min="0" step="1" required value={currentStock} onChange={(e) => setCurrentStock(e.target.value)} className={`${inputClass} font-mono`} />
                </div>
              )}
              <div>
                <label className={labelClass}>Minimum Stock Alert Level</label>
                <input type="number" min="0" step="1" required value={minStockLevel} onChange={(e) => setMinStockLevel(e.target.value)} className={`${inputClass} font-mono`} />
              </div>
            </div>
          )}
          <div className="flex justify-end gap-2 pt-3 border-t border-[#E5E0D8]">
            <button type="button" onClick={() => setProdModal(false)} className={secondaryBtnClass}>Cancel</button>
            <button type="submit" disabled={saving} className={primaryBtnClass}>{saving ? 'Saving...' : editingProd ? 'Update Product' : 'Add Product'}</button>
          </div>
        </form>
      </Modal>

      {/* Stock Adjustment Modal */}
      <Modal
        open={Boolean(adjustProd)}
        onClose={() => setAdjustProd(null)}
        title={adjustProd ? `Adjust Stock — ${adjustProd.name}` : 'Adjust Stock'}
        subtitle={adjustProd ? `Current balance: ${adjustProd.current_stock} ${adjustProd.unit} (${adjustProd.sku})` : undefined}
      >
        <form onSubmit={handleAdjustStock} className="space-y-4">
          {formError && <p className="text-xs text-[#C45A28] bg-red-50 border border-red-200 rounded p-2.5">{formError}</p>}
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className={labelClass}>Movement Type</label>
              <select value={moveType} onChange={(e) => setMoveType(e.target.value as 'in' | 'out' | 'adjustment')} className={inputClass}>
                <option value="in">Stock In (Restock)</option>
                <option value="out">Stock Out (Damaged / Dispatch)</option>
                <option value="adjustment">Manual Stock Adjustment</option>
              </select>
            </div>
            <div>
              <label className={labelClass}>Quantity</label>
              <input type="number" min="1" step="1" required value={adjQty} onChange={(e) => setAdjQty(e.target.value)} className={`${inputClass} font-mono`} />
            </div>
          </div>
          {moveType === 'adjustment' && (
            <div>
              <label className={labelClass}>Adjustment Direction</label>
              <select value={adjDirection} onChange={(e) => setAdjDirection(e.target.value as 'increase' | 'decrease')} className={inputClass}>
                <option value="increase">Increase stock count (+)</option>
                <option value="decrease">Decrease stock count (-)</option>
              </select>
            </div>
          )}
          <div>
            <label className={labelClass}>Audit Reason</label>
            <input type="text" required value={adjReason} onChange={(e) => setAdjReason(e.target.value)} placeholder="e.g. Supplier delivery #402 or physical stock count correction" className={inputClass} />
          </div>
          <div className="flex justify-end gap-2 pt-3 border-t border-[#E5E0D8]">
            <button type="button" onClick={() => setAdjustProd(null)} className={secondaryBtnClass}>Cancel</button>
            <button type="submit" disabled={saving} className={primaryBtnClass}>{saving ? 'Recording...' : 'Record Stock Movement'}</button>
          </div>
        </form>
      </Modal>

      {/* Stock Location Transfer Modal */}
      <Modal
        open={Boolean(transferProd)}
        onClose={() => setTransferProd(null)}
        title={transferProd ? `Transfer Stock — ${transferProd.name}` : 'Transfer Stock'}
        subtitle={
          transferProd
            ? `Available: ${transferProd.current_stock} ${transferProd.unit} (${transferProd.sku})`
            : undefined
        }
      >
        <form onSubmit={handleTransferStock} className="space-y-4">
          {formError && (
            <p className="text-xs text-[#C45A28] bg-red-50 border border-red-200 rounded p-2.5">{formError}</p>
          )}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className={labelClass}>Destination Store / Location</label>
              <input
                type="text"
                required
                value={transferLocation}
                onChange={(e) => setTransferLocation(e.target.value)}
                placeholder="e.g. Branch 2 / Display Counter"
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>Quantity to Transfer</label>
              <input
                type="number"
                min="1"
                max={transferProd?.current_stock || 1}
                step="1"
                required
                value={transferQty}
                onChange={(e) => setTransferQty(e.target.value)}
                className={`${inputClass} font-mono`}
              />
            </div>
          </div>
          <div>
            <label className={labelClass}>Transfer Note</label>
            <input
              type="text"
              value={transferReason}
              onChange={(e) => setTransferReason(e.target.value)}
              placeholder="e.g. Moving stock to front counter or secondary branch"
              className={inputClass}
            />
          </div>
          <div className="flex justify-end gap-2 pt-3 border-t border-[#E5E0D8]">
            <button type="button" onClick={() => setTransferProd(null)} className={secondaryBtnClass}>
              Cancel
            </button>
            <button type="submit" disabled={saving} className={primaryBtnClass}>
              {saving ? 'Transferring...' : 'Record Transfer'}
            </button>
          </div>
        </form>
      </Modal>

      <BarcodeScannerModal
        open={scannerTarget !== null}
        onClose={() => setScannerTarget(null)}
        title={scannerTarget === 'sku' ? 'Scan Product Barcode / SKU' : 'Scan Barcode to Search Inventory'}
        onDetected={(code) => {
          if (scannerTarget === 'sku') {
            setSku(code.toUpperCase());
          } else {
            setSearch(code);
          }
        }}
      />
    </div>
  );
}
