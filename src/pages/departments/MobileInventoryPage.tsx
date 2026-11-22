import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Edit3,
  Package,
  Plus,
  Search,
  Smartphone,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { ApiError, apiRequest, formatDate, formatMoney } from '../../lib/api';
import type { AccessoryRecord, MobileDeviceRecord } from '../../lib/types';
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

type TabId = 'devices' | 'accessories' | 'low_stock';

const ACCESSORY_CATEGORIES = [
  'Chargers & Adapters',
  'Cables & Connectors',
  'Earphones & Audio',
  'Covers & Cases',
  'Screen Guards',
  'Power Banks',
  'Memory Cards',
  'Spare Parts',
  'Other Accessories',
];

const CONDITIONS: Array<MobileDeviceRecord['condition']> = ['New', 'Refurbished', 'Open Box', 'Used'];

export function MobileInventoryPage() {
  const { business } = useAuth();
  const currency = business?.currency || 'INR';

  const [activeTab, setActiveTab] = useState<TabId>('devices');
  const [devices, setDevices] = useState<MobileDeviceRecord[]>([]);
  const [accessories, setAccessories] = useState<AccessoryRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  // Filters
  const [deviceQuery, setDeviceQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [brandFilter, setBrandFilter] = useState('all');
  const [accQuery, setAccQuery] = useState('');
  const [accCategory, setAccCategory] = useState('all');

  // Add Device modal
  const [addDeviceOpen, setAddDeviceOpen] = useState(false);
  const [devForm, setDevForm] = useState({
    productType: 'smartphone' as 'smartphone' | 'feature_phone',
    brand: '',
    model: '',
    variant: '',
    ram: '',
    storage: '',
    color: '',
    condition: 'New' as MobileDeviceRecord['condition'],
    imei1: '',
    imei2: '',
    serialNumber: '',
    purchasePrice: '',
    sellingPrice: '',
    stockLocation: 'Main Counter',
    warrantyMonths: '12',
    minStockLevel: '2',
    hsnCode: '8517',
    gstRatePercent: String(business?.taxRatePercent ?? 18),
    notes: '',
  });
  const [devSubmitting, setDevSubmitting] = useState(false);
  const [devError, setDevError] = useState('');

  // Edit Device modal
  const [editingDevice, setEditingDevice] = useState<MobileDeviceRecord | null>(null);
  const [editForm, setEditForm] = useState({
    purchasePrice: '',
    sellingPrice: '',
    stockLocation: '',
    condition: 'New' as MobileDeviceRecord['condition'],
    warrantyMonths: '12',
    status: 'in_stock' as 'in_stock' | 'reserved' | 'defective' | 'returned',
    notes: '',
  });
  const [editSubmitting, setEditSubmitting] = useState(false);
  const [editError, setEditError] = useState('');

  // Add Accessory modal
  const [addAccOpen, setAddAccOpen] = useState(false);
  const [accForm, setAccForm] = useState({
    name: '',
    sku: '',
    category: 'Chargers & Adapters',
    productType: 'accessory' as 'accessory' | 'spare_part',
    brand: '',
    variant: '',
    color: '',
    purchaseCost: '',
    sellingPrice: '',
    currentStock: '10',
    minStockLevel: '5',
    stockLocation: 'Accessories Rack',
    warrantyMonths: '6',
    hsnCode: '8504',
    gstRatePercent: String(business?.taxRatePercent ?? 18),
    unit: 'pcs',
  });
  const [accSubmitting, setAccSubmitting] = useState(false);
  const [accError, setAccError] = useState('');

  const loadData = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [devRes, accRes] = await Promise.all([
        apiRequest<{ devices: MobileDeviceRecord[] }>('/api/mobile/devices'),
        apiRequest<{ accessories: AccessoryRecord[] }>('/api/mobile/accessories'),
      ]);
      setDevices(devRes.devices || []);
      setAccessories(accRes.accessories || []);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to load mobile shop inventory.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const brands = useMemo(() => {
    const set = new Set(devices.map((d) => d.brand).filter(Boolean));
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [devices]);

  const filteredDevices = useMemo(() => {
    const q = deviceQuery.trim().toLowerCase();
    return devices.filter((d) => {
      if (statusFilter !== 'all' && d.status !== statusFilter) return false;
      if (brandFilter !== 'all' && d.brand !== brandFilter) return false;
      if (!q) return true;
      return [
        d.imei_1,
        d.imei_2,
        d.serial_number,
        d.brand,
        d.model,
        d.variant,
        d.color,
        d.stock_location,
        d.customer_name,
      ].some((f) => String(f || '').toLowerCase().includes(q));
    });
  }, [devices, deviceQuery, statusFilter, brandFilter]);

  const filteredAccessories = useMemo(() => {
    const q = accQuery.trim().toLowerCase();
    return accessories.filter((a) => {
      if (accCategory !== 'all' && a.category !== accCategory) return false;
      if (!q) return true;
      return [a.name, a.sku, a.brand, a.variant, a.category, a.color, a.stock_location].some((f) =>
        String(f || '').toLowerCase().includes(q)
      );
    });
  }, [accessories, accQuery, accCategory]);

  const lowStockAccessories = useMemo(
    () => accessories.filter((a) => a.is_low_stock || a.current_stock <= a.min_stock_level),
    [accessories]
  );

  // Also compute low-stock phone models (models with <= 1 in-stock unit)
  const lowStockPhoneModels = useMemo(() => {
    const map = new Map<string, { label: string; brand: string; model: string; inStock: number; sold: number }>();
    for (const d of devices) {
      const key = `${d.brand}||${d.model}||${d.variant || `${d.ram}/${d.storage}`}`;
      const existing = map.get(key) || {
        label: [d.brand, d.model, d.variant || [d.ram, d.storage].filter(Boolean).join('/')].filter(Boolean).join(' '),
        brand: d.brand,
        model: d.model,
        inStock: 0,
        sold: 0,
      };
      if (d.status === 'in_stock') existing.inStock += 1;
      if (d.status === 'sold') existing.sold += 1;
      map.set(key, existing);
    }
    return Array.from(map.values())
      .filter((m) => m.inStock <= 1)
      .sort((a, b) => a.inStock - b.inStock);
  }, [devices]);

  const stats = useMemo(() => {
    const inStockDevices = devices.filter((d) => d.status === 'in_stock');
    const soldDevices = devices.filter((d) => d.status === 'sold');
    const phoneStockCost = inStockDevices.reduce((s, d) => s + Number(d.purchase_price || 0), 0);
    const accStockCost = accessories.reduce(
      (s, a) => s + Number(a.purchase_cost || 0) * Number(a.current_stock || 0),
      0
    );
    const totalAccUnits = accessories.reduce((s, a) => s + Number(a.current_stock || 0), 0);
    return {
      inStockCount: inStockDevices.length,
      soldCount: soldDevices.length,
      stockValue: phoneStockCost + accStockCost,
      totalAccUnits,
      lowStockTotal: lowStockAccessories.length + lowStockPhoneModels.length,
    };
  }, [devices, accessories, lowStockAccessories.length, lowStockPhoneModels.length]);

  const handleCreateDevice = async (e: React.FormEvent) => {
    e.preventDefault();
    setDevError('');
    setDevSubmitting(true);
    try {
      await apiRequest('/api/mobile/devices', {
        method: 'POST',
        body: {
          productType: devForm.productType,
          brand: devForm.brand.trim(),
          model: devForm.model.trim(),
          variant: devForm.variant.trim(),
          ram: devForm.ram.trim(),
          storage: devForm.storage.trim(),
          color: devForm.color.trim(),
          condition: devForm.condition,
          imei1: devForm.imei1.trim(),
          imei2: devForm.imei2.trim(),
          serialNumber: devForm.serialNumber.trim(),
          purchasePrice: Number(devForm.purchasePrice) || 0,
          sellingPrice: Number(devForm.sellingPrice) || 0,
          stockLocation: devForm.stockLocation.trim() || 'Main Counter',
          warrantyMonths: Number(devForm.warrantyMonths) || 0,
          minStockLevel: Number(devForm.minStockLevel) || 2,
          hsnCode: devForm.hsnCode.trim() || '8517',
          gstRatePercent: devForm.gstRatePercent === '' ? null : Number(devForm.gstRatePercent),
          notes: devForm.notes.trim(),
        },
      });
      setAddDeviceOpen(false);
      setDevForm({
        productType: 'smartphone',
        brand: '',
        model: '',
        variant: '',
        ram: '',
        storage: '',
        color: '',
        condition: 'New',
        imei1: '',
        imei2: '',
        serialNumber: '',
        purchasePrice: '',
        sellingPrice: '',
        stockLocation: 'Main Counter',
        warrantyMonths: '12',
        minStockLevel: '2',
        hsnCode: '8517',
        gstRatePercent: String(business?.taxRatePercent ?? 18),
        notes: '',
      });
      await loadData();
    } catch (err) {
      setDevError(err instanceof ApiError ? err.message : 'Could not save mobile device.');
    } finally {
      setDevSubmitting(false);
    }
  };

  const openEditDevice = (device: MobileDeviceRecord) => {
    setEditingDevice(device);
    setEditError('');
    setEditForm({
      purchasePrice: String(device.purchase_price),
      sellingPrice: String(device.selling_price),
      stockLocation: device.stock_location || 'Main Counter',
      condition: device.condition,
      warrantyMonths: String(device.warranty_months || 0),
      status:
        device.status === 'sold' || device.status === 'exchanged'
          ? 'in_stock'
          : device.status,
      notes: device.notes || '',
    });
  };

  const handleUpdateDevice = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingDevice) return;
    setEditError('');
    setEditSubmitting(true);
    try {
      await apiRequest(`/api/mobile/devices/${editingDevice.id}`, {
        method: 'PUT',
        body: {
          purchasePrice: Number(editForm.purchasePrice) || 0,
          sellingPrice: Number(editForm.sellingPrice) || 0,
          stockLocation: editForm.stockLocation.trim(),
          condition: editForm.condition,
          warrantyMonths: Number(editForm.warrantyMonths) || 0,
          status: editingDevice.status === 'sold' ? undefined : editForm.status,
          notes: editForm.notes.trim(),
        },
      });
      setEditingDevice(null);
      await loadData();
    } catch (err) {
      setEditError(err instanceof ApiError ? err.message : 'Unable to update device.');
    } finally {
      setEditSubmitting(false);
    }
  };

  const handleCreateAccessory = async (e: React.FormEvent) => {
    e.preventDefault();
    setAccError('');
    setAccSubmitting(true);
    try {
      await apiRequest('/api/mobile/accessories', {
        method: 'POST',
        body: {
          name: accForm.name.trim(),
          sku: accForm.sku.trim(),
          category: accForm.category,
          productType: accForm.productType,
          brand: accForm.brand.trim(),
          variant: accForm.variant.trim(),
          color: accForm.color.trim(),
          purchaseCost: Number(accForm.purchaseCost) || 0,
          sellingPrice: Number(accForm.sellingPrice) || 0,
          currentStock: Number(accForm.currentStock) || 0,
          minStockLevel: Number(accForm.minStockLevel) || 0,
          stockLocation: accForm.stockLocation.trim() || 'Accessories Rack',
          warrantyMonths: Number(accForm.warrantyMonths) || 0,
          hsnCode: accForm.hsnCode.trim() || '8504',
          gstRatePercent: accForm.gstRatePercent === '' ? null : Number(accForm.gstRatePercent),
          unit: accForm.unit.trim() || 'pcs',
        },
      });
      setAddAccOpen(false);
      setAccForm({
        name: '',
        sku: '',
        category: 'Chargers & Adapters',
        productType: 'accessory',
        brand: '',
        variant: '',
        color: '',
        purchaseCost: '',
        sellingPrice: '',
        currentStock: '10',
        minStockLevel: '5',
        stockLocation: 'Accessories Rack',
        warrantyMonths: '6',
        hsnCode: '8504',
        gstRatePercent: String(business?.taxRatePercent ?? 18),
        unit: 'pcs',
      });
      await loadData();
    } catch (err) {
      setAccError(err instanceof ApiError ? err.message : 'Could not add accessory.');
    } finally {
      setAccSubmitting(false);
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Mobile Inventory & Accessories"
        subtitle="Track smartphones and feature phones by IMEI 1, IMEI 2, and serial number alongside accessories, spare parts, and stock locations."
        actions={
          <>
            <button
              type="button"
              onClick={() => {
                setAccError('');
                setAddAccOpen(true);
              }}
              className={secondaryBtnClass}
            >
              <Package className="w-4 h-4" />
              Add Accessory
            </button>
            <button
              type="button"
              onClick={() => {
                setDevError('');
                setAddDeviceOpen(true);
              }}
              className={primaryBtnClass}
            >
              <Plus className="w-4 h-4" />
              Add Mobile Device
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
          label="Phones In Stock"
          value={String(stats.inStockCount)}
          subtext={`${stats.soldCount} sold with tracked IMEI`}
          tone="positive"
        />
        <MetricTile
          label="Accessories & Spares"
          value={String(stats.totalAccUnits)}
          subtext={`${accessories.length} active SKUs`}
        />
        <MetricTile
          label="Inventory Cost Value"
          value={formatMoney(stats.stockValue, currency)}
          subtext="Phones in stock + accessories"
        />
        <MetricTile
          label="Low-Stock Alerts"
          value={String(stats.lowStockTotal)}
          subtext={`${lowStockPhoneModels.length} phone models · ${lowStockAccessories.length} accessories`}
          tone={stats.lowStockTotal > 0 ? 'warning' : 'neutral'}
        />
      </div>

      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <SegmentedTabs<TabId>
          active={activeTab}
          onChange={setActiveTab}
          tabs={[
            { id: 'devices', label: `Mobile Devices (${devices.length})` },
            { id: 'accessories', label: `Accessories & Spares (${accessories.length})` },
            { id: 'low_stock', label: `Low-Stock Alerts (${stats.lowStockTotal})` },
          ]}
        />
      </div>

      {activeTab === 'devices' && (
        <div className="space-y-4">
          <div className="bg-white border border-[#E5E0D8] rounded-lg p-4 flex flex-col md:flex-row gap-3">
            <div className="relative flex-1">
              <Search className="w-4 h-4 text-[#8E9397] absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={deviceQuery}
                onChange={(e) => setDeviceQuery(e.target.value)}
                placeholder="Search by IMEI 1, IMEI 2, serial number, brand, model, or location..."
                className={`${inputClass} pl-9`}
              />
            </div>
            <select
              value={brandFilter}
              onChange={(e) => setBrandFilter(e.target.value)}
              className={`${inputClass} md:w-44`}
              aria-label="Filter by brand"
            >
              <option value="all">All brands</option>
              {brands.map((b) => (
                <option key={b} value={b}>
                  {b}
                </option>
              ))}
            </select>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className={`${inputClass} md:w-44`}
              aria-label="Filter by status"
            >
              <option value="all">All statuses</option>
              <option value="in_stock">In Stock</option>
              <option value="sold">Sold</option>
              <option value="reserved">Reserved</option>
              <option value="returned">Returned</option>
              <option value="exchanged">Exchanged</option>
              <option value="defective">Defective</option>
            </select>
          </div>

          {loading ? (
            <div className="bg-white border border-[#E5E0D8] rounded-lg p-8 text-center text-sm text-[#5C6268]">
              Loading mobile devices...
            </div>
          ) : filteredDevices.length === 0 ? (
            <EmptyState
              title="No mobile devices found"
              description="Add smartphones or feature phones with IMEI 1, IMEI 2, or serial numbers to track stock, sales, and warranties."
              action={
                <button
                  type="button"
                  onClick={() => setAddDeviceOpen(true)}
                  className={primaryBtnClass}
                >
                  <Smartphone className="w-4 h-4" />
                  Add First Device
                </button>
              }
            />
          ) : (
            <div className="bg-white border border-[#E5E0D8] rounded-lg overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="bg-[#FAF8F5] border-b border-[#E5E0D8] text-[11px] font-semibold uppercase tracking-wider text-[#5C6268]">
                      <th className="py-3 px-4">Device & Variant</th>
                      <th className="py-3 px-4">IMEI / Serial</th>
                      <th className="py-3 px-4">Condition & Location</th>
                      <th className="py-3 px-4 text-right">Purchase</th>
                      <th className="py-3 px-4 text-right">Selling</th>
                      <th className="py-3 px-4">Warranty</th>
                      <th className="py-3 px-4">Status</th>
                      <th className="py-3 px-4 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#EFECE6] text-sm">
                    {filteredDevices.map((dev) => (
                      <tr key={dev.id} className="hover:bg-[#FAF8F5]/70">
                        <td className="py-3 px-4">
                          <div className="font-medium text-[#1F2421]">
                            {dev.brand} {dev.model}
                          </div>
                          <div className="text-xs text-[#5C6268] mt-0.5">
                            {[dev.ram, dev.storage, dev.color].filter(Boolean).join(' · ') || dev.variant || 'Standard'}
                          </div>
                          {dev.customer_name && (
                            <div className="text-[11px] text-[#3B4B36] mt-0.5">
                              Sold to: {dev.customer_name}
                            </div>
                          )}
                        </td>
                        <td className="py-3 px-4 font-mono text-xs text-[#1F2421]">
                          {dev.imei_1 && <div>IMEI 1: {dev.imei_1}</div>}
                          {dev.imei_2 && <div className="text-[#5C6268]">IMEI 2: {dev.imei_2}</div>}
                          {dev.serial_number && <div className="text-[#5C6268]">SN: {dev.serial_number}</div>}
                        </td>
                        <td className="py-3 px-4 text-xs text-[#373D39]">
                          <div>{dev.condition}</div>
                          <div className="text-[#6A706C] mt-0.5">{dev.stock_location || 'Main Counter'}</div>
                        </td>
                        <td className="py-3 px-4 text-right font-mono text-xs text-[#5C6268]">
                          {formatMoney(dev.purchase_price, currency)}
                        </td>
                        <td className="py-3 px-4 text-right font-mono text-xs font-medium text-[#1F2421]">
                          {formatMoney(dev.selling_price, currency)}
                        </td>
                        <td className="py-3 px-4 text-xs text-[#373D39]">
                          {dev.warranty_months > 0 ? `${dev.warranty_months} mo` : 'None'}
                          {dev.warranty_expiry_date && (
                            <div className="text-[11px] text-[#5C6268]">
                              Exp: {formatDate(dev.warranty_expiry_date)}
                            </div>
                          )}
                        </td>
                        <td className="py-3 px-4">
                          <StatusText status={dev.status === 'in_stock' ? 'active' : dev.status} />
                        </td>
                        <td className="py-3 px-4 text-right">
                          <button
                            type="button"
                            onClick={() => openEditDevice(dev)}
                            className="inline-flex items-center gap-1 text-xs font-medium text-[#4A5D44] hover:text-[#3B4B36] cursor-pointer"
                          >
                            <Edit3 className="w-3.5 h-3.5" />
                            Edit
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {activeTab === 'accessories' && (
        <div className="space-y-4">
          <div className="bg-white border border-[#E5E0D8] rounded-lg p-4 flex flex-col md:flex-row gap-3">
            <div className="relative flex-1">
              <Search className="w-4 h-4 text-[#8E9397] absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={accQuery}
                onChange={(e) => setAccQuery(e.target.value)}
                placeholder="Search accessories & spare parts by name, SKU, brand, or rack..."
                className={`${inputClass} pl-9`}
              />
            </div>
            <select
              value={accCategory}
              onChange={(e) => setAccCategory(e.target.value)}
              className={`${inputClass} md:w-56`}
              aria-label="Filter by accessory category"
            >
              <option value="all">All categories</option>
              {ACCESSORY_CATEGORIES.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </div>

          {loading ? (
            <div className="bg-white border border-[#E5E0D8] rounded-lg p-8 text-center text-sm text-[#5C6268]">
              Loading accessories...
            </div>
          ) : filteredAccessories.length === 0 ? (
            <EmptyState
              title="No accessories or spare parts yet"
              description="Track chargers, cables, earphones, back covers, tempered glass, power banks, memory cards, and repair spare parts."
              action={
                <button
                  type="button"
                  onClick={() => setAddAccOpen(true)}
                  className={primaryBtnClass}
                >
                  <Plus className="w-4 h-4" />
                  Add Accessory
                </button>
              }
            />
          ) : (
            <div className="bg-white border border-[#E5E0D8] rounded-lg overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="bg-[#FAF8F5] border-b border-[#E5E0D8] text-[11px] font-semibold uppercase tracking-wider text-[#5C6268]">
                      <th className="py-3 px-4">Item & SKU</th>
                      <th className="py-3 px-4">Category</th>
                      <th className="py-3 px-4 text-right">Purchase</th>
                      <th className="py-3 px-4 text-right">Selling</th>
                      <th className="py-3 px-4 text-right">Stock</th>
                      <th className="py-3 px-4 text-right">Sold</th>
                      <th className="py-3 px-4 text-right">Sales Value</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#EFECE6] text-sm">
                    {filteredAccessories.map((item) => (
                      <tr key={item.id} className="hover:bg-[#FAF8F5]/70">
                        <td className="py-3 px-4">
                          <div className="font-medium text-[#1F2421]">{item.name}</div>
                          <div className="text-xs text-[#5C6268] font-mono">
                            {item.sku}
                            {item.brand ? ` · ${item.brand}` : ''}
                            {item.variant ? ` · ${item.variant}` : ''}
                          </div>
                        </td>
                        <td className="py-3 px-4 text-xs text-[#373D39]">
                          <div>{item.category}</div>
                          <div className="text-[#6A706C]">
                            {item.product_type === 'spare_part' ? 'Repair Spare Part' : 'Accessory'} · {item.stock_location || 'Rack'}
                          </div>
                        </td>
                        <td className="py-3 px-4 text-right font-mono text-xs text-[#5C6268]">
                          {formatMoney(item.purchase_cost, currency)}
                        </td>
                        <td className="py-3 px-4 text-right font-mono text-xs font-medium text-[#1F2421]">
                          {formatMoney(item.selling_price, currency)}
                        </td>
                        <td className="py-3 px-4 text-right font-mono text-xs">
                          <span className={item.is_low_stock ? 'text-[#C45A28] font-semibold' : 'text-[#1F2421]'}>
                            {item.current_stock} {item.unit}
                          </span>
                          <div className="text-[11px] text-[#6A706C]">Min: {item.min_stock_level}</div>
                        </td>
                        <td className="py-3 px-4 text-right font-mono text-xs text-[#373D39]">
                          {item.units_sold}
                        </td>
                        <td className="py-3 px-4 text-right font-mono text-xs font-medium text-[#3B4B36]">
                          {formatMoney(item.sales_revenue, currency)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {activeTab === 'low_stock' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <div className="bg-white border border-[#E5E0D8] rounded-lg p-5">
            <div className="flex items-center gap-2 pb-3 border-b border-[#EFECE6]">
              <AlertTriangle className="w-4 h-4 text-[#B45309]" />
              <h2 className="font-display text-base font-semibold text-[#1F2421]">
                Low-Stock Phone Models ({lowStockPhoneModels.length})
              </h2>
            </div>
            {lowStockPhoneModels.length === 0 ? (
              <p className="py-6 text-sm text-[#5C6268]">All tracked phone models have healthy stock.</p>
            ) : (
              <div className="divide-y divide-[#EFECE6] mt-2">
                {lowStockPhoneModels.map((m) => (
                  <div key={m.label} className="py-3 flex items-center justify-between text-sm">
                    <div>
                      <p className="font-medium text-[#1F2421]">{m.label}</p>
                      <p className="text-xs text-[#5C6268]">{m.sold} sold previously</p>
                    </div>
                    <span className="font-mono text-xs font-semibold text-[#C45A28]">
                      {m.inStock} in stock
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="bg-white border border-[#E5E0D8] rounded-lg p-5">
            <div className="flex items-center gap-2 pb-3 border-b border-[#EFECE6]">
              <AlertTriangle className="w-4 h-4 text-[#C45A28]" />
              <h2 className="font-display text-base font-semibold text-[#1F2421]">
                Low-Stock Accessories & Spares ({lowStockAccessories.length})
              </h2>
            </div>
            {lowStockAccessories.length === 0 ? (
              <p className="py-6 text-sm text-[#5C6268]">All accessories and spare parts are above minimum stock levels.</p>
            ) : (
              <div className="divide-y divide-[#EFECE6] mt-2">
                {lowStockAccessories.map((a) => (
                  <div key={a.id} className="py-3 flex items-center justify-between text-sm">
                    <div>
                      <p className="font-medium text-[#1F2421]">{a.name}</p>
                      <p className="text-xs text-[#5C6268]">{a.sku} · {a.category}</p>
                    </div>
                    <div className="text-right font-mono text-xs">
                      <p className="font-semibold text-[#C45A28]">
                        {a.current_stock} {a.unit}
                      </p>
                      <p className="text-[#6A706C]">Reorder at {a.min_stock_level}</p>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Add Mobile Device Modal */}
      <Modal
        open={addDeviceOpen}
        onClose={() => setAddDeviceOpen(false)}
        title="Add Mobile Device to Inventory"
        subtitle="Each device is uniquely tracked by IMEI 1 / IMEI 2 or Serial Number. Duplicate IMEIs are blocked automatically."
        maxWidth="max-w-2xl"
      >
        <form onSubmit={handleCreateDevice} className="space-y-4">
          {devError && (
            <div className="rounded-md border border-[#F2C6B6] bg-[#FFF5F2] px-3.5 py-2.5 text-xs text-[#9A3412]">
              {devError}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className={labelClass}>Device Type</label>
              <select
                value={devForm.productType}
                onChange={(e) => setDevForm({ ...devForm, productType: e.target.value as 'smartphone' | 'feature_phone' })}
                className={inputClass}
              >
                <option value="smartphone">Smartphone</option>
                <option value="feature_phone">Feature Phone</option>
              </select>
            </div>
            <div>
              <label className={labelClass}>Brand *</label>
              <input
                type="text"
                required
                value={devForm.brand}
                onChange={(e) => setDevForm({ ...devForm, brand: e.target.value })}
                placeholder="e.g., Samsung, Apple, Vivo"
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>Model *</label>
              <input
                type="text"
                required
                value={devForm.model}
                onChange={(e) => setDevForm({ ...devForm, model: e.target.value })}
                placeholder="e.g., Galaxy S24, iPhone 15"
                className={inputClass}
              />
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div>
              <label className={labelClass}>RAM</label>
              <input
                type="text"
                value={devForm.ram}
                onChange={(e) => setDevForm({ ...devForm, ram: e.target.value })}
                placeholder="8GB"
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>Storage</label>
              <input
                type="text"
                value={devForm.storage}
                onChange={(e) => setDevForm({ ...devForm, storage: e.target.value })}
                placeholder="256GB"
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>Color</label>
              <input
                type="text"
                value={devForm.color}
                onChange={(e) => setDevForm({ ...devForm, color: e.target.value })}
                placeholder="Titanium Black"
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>Condition</label>
              <select
                value={devForm.condition}
                onChange={(e) => setDevForm({ ...devForm, condition: e.target.value as MobileDeviceRecord['condition'] })}
                className={inputClass}
              >
                {CONDITIONS.map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className={labelClass}>IMEI 1 *</label>
              <input
                type="text"
                value={devForm.imei1}
                onChange={(e) => setDevForm({ ...devForm, imei1: e.target.value })}
                placeholder="15-digit IMEI 1"
                className={`${inputClass} font-mono`}
              />
            </div>
            <div>
              <label className={labelClass}>IMEI 2 (Dual SIM)</label>
              <input
                type="text"
                value={devForm.imei2}
                onChange={(e) => setDevForm({ ...devForm, imei2: e.target.value })}
                placeholder="Optional IMEI 2"
                className={`${inputClass} font-mono`}
              />
            </div>
            <div>
              <label className={labelClass}>Serial Number</label>
              <input
                type="text"
                value={devForm.serialNumber}
                onChange={(e) => setDevForm({ ...devForm, serialNumber: e.target.value })}
                placeholder="Optional serial number"
                className={`${inputClass} font-mono`}
              />
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div>
              <label className={labelClass}>Purchase Price *</label>
              <input
                type="number"
                min="0"
                step="0.01"
                required
                value={devForm.purchasePrice}
                onChange={(e) => setDevForm({ ...devForm, purchasePrice: e.target.value })}
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>Selling Price *</label>
              <input
                type="number"
                min="0"
                step="0.01"
                required
                value={devForm.sellingPrice}
                onChange={(e) => setDevForm({ ...devForm, sellingPrice: e.target.value })}
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>Warranty (Months)</label>
              <input
                type="number"
                min="0"
                max="120"
                value={devForm.warrantyMonths}
                onChange={(e) => setDevForm({ ...devForm, warrantyMonths: e.target.value })}
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>GST %</label>
              <input
                type="number"
                min="0"
                max="100"
                step="0.5"
                value={devForm.gstRatePercent}
                onChange={(e) => setDevForm({ ...devForm, gstRatePercent: e.target.value })}
                className={inputClass}
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className={labelClass}>Stock Location</label>
              <input
                type="text"
                value={devForm.stockLocation}
                onChange={(e) => setDevForm({ ...devForm, stockLocation: e.target.value })}
                placeholder="Main Counter / Showcase A / Backroom"
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>HSN Code</label>
              <input
                type="text"
                value={devForm.hsnCode}
                onChange={(e) => setDevForm({ ...devForm, hsnCode: e.target.value })}
                placeholder="8517"
                className={inputClass}
              />
            </div>
          </div>

          <div>
            <label className={labelClass}>Notes</label>
            <input
              type="text"
              value={devForm.notes}
              onChange={(e) => setDevForm({ ...devForm, notes: e.target.value })}
              placeholder="Box seal status, bundle offer, or supplier remark"
              className={inputClass}
            />
          </div>

          <div className="flex justify-end gap-2 pt-2 border-t border-[#EFECE6]">
            <button type="button" onClick={() => setAddDeviceOpen(false)} className={secondaryBtnClass}>
              Cancel
            </button>
            <button type="submit" disabled={devSubmitting} className={primaryBtnClass}>
              {devSubmitting ? 'Saving...' : 'Save Mobile Device'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Edit Device Modal */}
      <Modal
        open={Boolean(editingDevice)}
        onClose={() => setEditingDevice(null)}
        title={editingDevice ? `Edit ${editingDevice.brand} ${editingDevice.model}` : 'Edit Device'}
        subtitle={editingDevice?.imei_1 ? `IMEI 1: ${editingDevice.imei_1}` : undefined}
      >
        <form onSubmit={handleUpdateDevice} className="space-y-4">
          {editError && (
            <div className="rounded-md border border-[#F2C6B6] bg-[#FFF5F2] px-3.5 py-2.5 text-xs text-[#9A3412]">
              {editError}
            </div>
          )}

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className={labelClass}>Purchase Price</label>
              <input
                type="number"
                min="0"
                step="0.01"
                value={editForm.purchasePrice}
                onChange={(e) => setEditForm({ ...editForm, purchasePrice: e.target.value })}
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>Selling Price</label>
              <input
                type="number"
                min="0"
                step="0.01"
                value={editForm.sellingPrice}
                onChange={(e) => setEditForm({ ...editForm, sellingPrice: e.target.value })}
                className={inputClass}
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className={labelClass}>Condition</label>
              <select
                value={editForm.condition}
                onChange={(e) => setEditForm({ ...editForm, condition: e.target.value as MobileDeviceRecord['condition'] })}
                className={inputClass}
              >
                {CONDITIONS.map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </select>
            </div>
            <div>
              <label className={labelClass}>Warranty (Months)</label>
              <input
                type="number"
                min="0"
                max="120"
                value={editForm.warrantyMonths}
                onChange={(e) => setEditForm({ ...editForm, warrantyMonths: e.target.value })}
                className={inputClass}
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className={labelClass}>Stock Location</label>
              <input
                type="text"
                value={editForm.stockLocation}
                onChange={(e) => setEditForm({ ...editForm, stockLocation: e.target.value })}
                className={inputClass}
              />
            </div>
            {editingDevice && editingDevice.status !== 'sold' && (
              <div>
                <label className={labelClass}>Status</label>
                <select
                  value={editForm.status}
                  onChange={(e) =>
                    setEditForm({
                      ...editForm,
                      status: e.target.value as 'in_stock' | 'reserved' | 'defective' | 'returned',
                    })
                  }
                  className={inputClass}
                >
                  <option value="in_stock">In Stock</option>
                  <option value="reserved">Reserved</option>
                  <option value="defective">Defective</option>
                  <option value="returned">Returned</option>
                </select>
              </div>
            )}
          </div>

          <div>
            <label className={labelClass}>Notes</label>
            <input
              type="text"
              value={editForm.notes}
              onChange={(e) => setEditForm({ ...editForm, notes: e.target.value })}
              className={inputClass}
            />
          </div>

          <div className="flex justify-end gap-2 pt-2 border-t border-[#EFECE6]">
            <button type="button" onClick={() => setEditingDevice(null)} className={secondaryBtnClass}>
              Cancel
            </button>
            <button type="submit" disabled={editSubmitting} className={primaryBtnClass}>
              {editSubmitting ? 'Updating...' : 'Save Changes'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Add Accessory Modal */}
      <Modal
        open={addAccOpen}
        onClose={() => setAddAccOpen(false)}
        title="Add Accessory or Spare Part"
        subtitle="Track chargers, cables, cases, tempered glass, audio gear, memory cards, and repair spare parts."
        maxWidth="max-w-2xl"
      >
        <form onSubmit={handleCreateAccessory} className="space-y-4">
          {accError && (
            <div className="rounded-md border border-[#F2C6B6] bg-[#FFF5F2] px-3.5 py-2.5 text-xs text-[#9A3412]">
              {accError}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className={labelClass}>Item Name *</label>
              <input
                type="text"
                required
                value={accForm.name}
                onChange={(e) => setAccForm({ ...accForm, name: e.target.value })}
                placeholder="e.g., 45W USB-C Fast Charger"
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>SKU *</label>
              <input
                type="text"
                required
                value={accForm.sku}
                onChange={(e) => setAccForm({ ...accForm, sku: e.target.value })}
                placeholder="e.g., ACC-CHG-45W"
                className={`${inputClass} font-mono uppercase`}
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className={labelClass}>Type</label>
              <select
                value={accForm.productType}
                onChange={(e) => setAccForm({ ...accForm, productType: e.target.value as 'accessory' | 'spare_part' })}
                className={inputClass}
              >
                <option value="accessory">Accessory</option>
                <option value="spare_part">Repair Spare Part</option>
              </select>
            </div>
            <div>
              <label className={labelClass}>Category</label>
              <select
                value={accForm.category}
                onChange={(e) => setAccForm({ ...accForm, category: e.target.value })}
                className={inputClass}
              >
                {ACCESSORY_CATEGORIES.map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </select>
            </div>
            <div>
              <label className={labelClass}>Brand</label>
              <input
                type="text"
                value={accForm.brand}
                onChange={(e) => setAccForm({ ...accForm, brand: e.target.value })}
                placeholder="e.g., Anker, Samsung"
                className={inputClass}
              />
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div>
              <label className={labelClass}>Purchase Cost *</label>
              <input
                type="number"
                min="0"
                step="0.01"
                required
                value={accForm.purchaseCost}
                onChange={(e) => setAccForm({ ...accForm, purchaseCost: e.target.value })}
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>Selling Price *</label>
              <input
                type="number"
                min="0"
                step="0.01"
                required
                value={accForm.sellingPrice}
                onChange={(e) => setAccForm({ ...accForm, sellingPrice: e.target.value })}
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>Opening Stock</label>
              <input
                type="number"
                min="0"
                value={accForm.currentStock}
                onChange={(e) => setAccForm({ ...accForm, currentStock: e.target.value })}
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>Low-Stock Alert</label>
              <input
                type="number"
                min="0"
                value={accForm.minStockLevel}
                onChange={(e) => setAccForm({ ...accForm, minStockLevel: e.target.value })}
                className={inputClass}
              />
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div>
              <label className={labelClass}>Variant / Spec</label>
              <input
                type="text"
                value={accForm.variant}
                onChange={(e) => setAccForm({ ...accForm, variant: e.target.value })}
                placeholder="1m / 20000mAh"
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>Location</label>
              <input
                type="text"
                value={accForm.stockLocation}
                onChange={(e) => setAccForm({ ...accForm, stockLocation: e.target.value })}
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>HSN Code</label>
              <input
                type="text"
                value={accForm.hsnCode}
                onChange={(e) => setAccForm({ ...accForm, hsnCode: e.target.value })}
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>GST %</label>
              <input
                type="number"
                min="0"
                max="100"
                step="0.5"
                value={accForm.gstRatePercent}
                onChange={(e) => setAccForm({ ...accForm, gstRatePercent: e.target.value })}
                className={inputClass}
              />
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-2 border-t border-[#EFECE6]">
            <button type="button" onClick={() => setAddAccOpen(false)} className={secondaryBtnClass}>
              Cancel
            </button>
            <button type="submit" disabled={accSubmitting} className={primaryBtnClass}>
              {accSubmitting ? 'Saving...' : 'Save Accessory'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
