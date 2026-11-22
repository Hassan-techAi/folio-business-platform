import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ResponsiveContainer,
  AreaChart,
  Area,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
} from 'recharts';
import { ArrowUpRight, Calendar, FlaskConical, Plus, ScanBarcode, Smartphone, Wrench } from 'lucide-react';
import { apiRequest, formatDate, formatMoney, todayIso } from '../../lib/api';
import { isMobileShopMode } from '../../lib/businessMode';
import { useAuth } from '../../context/AuthContext';
import type { BusinessActionItem, MobileDashboardData } from '../../lib/types';
import { ActionCenterPanel } from '../../components/ActionCenterPanel';
import { EmptyState, MetricTile, PageHeader, primaryBtnClass, secondaryBtnClass, StatusText } from '../../components/ui';

interface ServiceDeskKpis {
  todaysAppointments: number;
  newRepairRequests: number;
  videoConsultationRequests: number;
  confirmedAppointments: number;
  ongoingRepairs: number;
  waitingForParts: number;
  readyForDelivery: number;
  completedRepairs: number;
}

type DateRangePreset = 'today' | 'yesterday' | '7d' | '30d' | 'this_month' | 'prev_month' | 'custom';

interface OverviewResponse {
  period: { range: string; from: string; to: string };
  kpis: {
    totalRevenue: number;
    totalExpenses: number | null;
    grossProfit: number | null;
    netProfit: number | null;
    profitMargin: number | null;
    hasCompleteCostData: boolean;
    totalSales: number;
    outstandingPayments: number | null;
    paymentsReceived: number | null;
    lowStockCount: number;
  };
  lowStockProducts: Array<{
    id: string;
    name: string;
    sku: string;
    current_stock: number;
    min_stock_level: number;
    unit: string;
  }>;
  overdueReceivables?: Array<{
    id: string;
    customer_name: string;
    customer_phone: string;
    due_date: string;
    remaining_balance: number;
  }>;
  recentTransactions: Array<{
    id: string;
    sale_number: string;
    sale_date: string;
    total_amount: number;
    amount_paid: number;
    payment_status: string;
    payment_method: string;
    customer_name: string;
  }>;
  salesSeries: Array<{ date: string; revenue: number; orders: number }>;
  monthlyTrends: Array<{ month: string; revenue: number; expenses: number }>;
  alerts: Array<{ id: string; type: string; severity: string; title: string; message: string; created_at: string }>;
  actions?: BusinessActionItem[];
}

const RANGE_OPTIONS: Array<{ id: DateRangePreset; label: string }> = [
  { id: 'today', label: 'Today' },
  { id: 'yesterday', label: 'Yesterday' },
  { id: '7d', label: 'Last 7 days' },
  { id: '30d', label: 'Last 30 days' },
  { id: 'this_month', label: 'This month' },
  { id: 'prev_month', label: 'Previous month' },
  { id: 'custom', label: 'Custom range' },
];

export function OverviewPage() {
  const { business, refreshSession } = useAuth();
  const currency = business?.currency || 'USD';

  const [range, setRange] = useState<DateRangePreset>('30d');
  const [customFrom, setCustomFrom] = useState(todayIso());
  const [customTo, setCustomTo] = useState(todayIso());
  const [data, setData] = useState<OverviewResponse | null>(null);
  const [mobileDash, setMobileDash] = useState<MobileDashboardData | null>(null);
  const [serviceKpis, setServiceKpis] = useState<ServiceDeskKpis | null>(null);
  const [loading, setLoading] = useState(true);
  const [enteringDemo, setEnteringDemo] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mobileMode = isMobileShopMode(business);

  const handleEnterDemo = async () => {
    setEnteringDemo(true);
    setError(null);
    try {
      await apiRequest('/api/demo/enter', { method: 'POST' });
      await refreshSession();
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to launch demo workspace.');
    } finally {
      setEnteringDemo(false);
    }
  };

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams({ range });
      if (range === 'custom') {
        qs.set('from', customFrom);
        qs.set('to', customTo);
      }
      const res = await apiRequest<OverviewResponse>(`/api/overview?${qs.toString()}`);
      setData(res);
      if (mobileMode) {
        try {
          const mRes = await apiRequest<MobileDashboardData>('/api/mobile/dashboard');
          setMobileDash(mRes);
        } catch {
          setMobileDash(null);
        }
      } else {
        setMobileDash(null);
      }
      try {
        const apptRes = await apiRequest<{ kpis: ServiceDeskKpis }>('/api/appointments/dashboard');
        setServiceKpis(apptRes.kpis || null);
      } catch {
        setServiceKpis(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load overview metrics.');
    } finally {
      setLoading(false);
    }
  }, [range, customFrom, customTo, mobileMode]);

  useEffect(() => {
    void load();
  }, [load]);

  const overdueList = data?.overdueReceivables || [];

  return (
    <div className="space-y-8">
      <PageHeader
        title="Business Overview"
        subtitle={
          data
            ? `Showing verified records from ${formatDate(data.period.from)} to ${formatDate(data.period.to)}.`
            : 'Real-time operational health across sales, receivables, expenses, and inventory.'
        }
        actions={
          <>
            {mobileMode && (
              <Link to="/app/mobile-pos" className={primaryBtnClass}>
                <ScanBarcode className="w-4 h-4" />
                <span>Open Mobile POS</span>
              </Link>
            )}
            <Link to="/app/sales" className={mobileMode ? secondaryBtnClass : primaryBtnClass}>
              <Plus className="w-4 h-4" />
              <span>New Sale</span>
            </Link>
            <Link to={mobileMode ? '/app/repairs' : '/app/billing'} className={secondaryBtnClass}>
              <span>{mobileMode ? 'Repair Desk' : 'Create Invoice'}</span>
            </Link>
          </>
        }
      />

      {/* Date Filter Bar */}
      <div className="flex flex-wrap items-center gap-3 justify-between">
        <div className="inline-flex items-center gap-1 p-1 bg-[#F3EFE8] border border-[#E5E0D8] rounded-lg overflow-x-auto max-w-full">
          {RANGE_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              onClick={() => setRange(opt.id)}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                range === opt.id ? 'bg-white text-[#1F2421] shadow-xs' : 'text-[#5C6268] hover:text-[#1F2421]'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>

        {range === 'custom' && (
          <div className="flex items-center gap-2 text-xs">
            <input
              type="date"
              value={customFrom}
              onChange={(e) => setCustomFrom(e.target.value)}
              className="rounded-md border border-[#D8D2C8] bg-white px-2.5 py-1.5 font-mono text-xs text-[#1F2421]"
            />
            <span className="text-[#8E9397]">to</span>
            <input
              type="date"
              value={customTo}
              onChange={(e) => setCustomTo(e.target.value)}
              className="rounded-md border border-[#D8D2C8] bg-white px-2.5 py-1.5 font-mono text-xs text-[#1F2421]"
            />
          </div>
        )}
      </div>

      {error && (
        <div className="rounded-lg border border-[#C45A28]/30 bg-[#FEF3EE] px-4 py-3 text-xs text-[#9A3E14]">
          {error}
        </div>
      )}

      {loading && !data ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          {Array.from({ length: 8 }).map((_, idx) => (
            <div key={idx} className="bg-white border border-[#E5E0D8] rounded-lg p-5 h-28 animate-pulse" />
          ))}
        </div>
      ) : data ? (
        <>
          {/* Separated Demo Workspace CTA on fresh empty live accounts */}
          {!business?.isDemo && data.kpis.totalSales === 0 && (
            <div className="bg-white border border-[#E5E0D8] rounded-lg px-5 py-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
              <div>
                <p className="text-sm font-semibold text-[#1F2421]">
                  Want to explore Folio with realistic sample records first?
                </p>
                <p className="text-xs text-[#5C6268] mt-0.5">
                  Launch a strictly separated Demo Workspace clearly labelled DEMO DATA. Demo records never mix into your live business and real SMS is permanently disabled.
                </p>
              </div>
              <button
                type="button"
                disabled={enteringDemo}
                onClick={handleEnterDemo}
                className={secondaryBtnClass}
              >
                <FlaskConical className="w-4 h-4 text-[#4A5D44]" />
                <span>{enteringDemo ? 'Opening Demo...' : 'Explore Demo Workspace'}</span>
              </button>
            </div>
          )}

          {/* Appointments & Repair Service Pipeline (Owner Dashboard) */}
          {serviceKpis && (
            <section aria-label="Appointments and service desk pipeline" className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="font-display text-base font-semibold text-[#1F2421] flex items-center gap-2">
                    <Calendar className="w-4 h-4 text-[#4A5D44]" />
                    <span>Appointments &amp; Repair Service Pipeline</span>
                  </h2>
                  <p className="text-xs text-[#5C6268]">
                    Live customer repair requests, video consultations, and workshop repair stages.
                  </p>
                </div>
                <div className="flex items-center gap-3 text-xs font-medium">
                  <Link to="/app/appointments" className="text-[#4A5D44] hover:underline">
                    Manage Appointments
                  </Link>
                  <Link to="/app/repairs" className="text-[#4A5D44] hover:underline">
                    Repair Tickets
                  </Link>
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
                <MetricTile label="Today's Appointments" value={String(serviceKpis.todaysAppointments)} />
                <MetricTile
                  label="New Repair Requests"
                  value={String(serviceKpis.newRepairRequests)}
                  tone={serviceKpis.newRepairRequests > 0 ? 'warning' : 'neutral'}
                />
                <MetricTile
                  label="Video Consultations"
                  value={String(serviceKpis.videoConsultationRequests)}
                  tone={serviceKpis.videoConsultationRequests > 0 ? 'warning' : 'neutral'}
                />
                <MetricTile
                  label="Confirmed Appointments"
                  value={String(serviceKpis.confirmedAppointments)}
                  tone="positive"
                />
                <MetricTile label="Ongoing Repairs" value={String(serviceKpis.ongoingRepairs)} />
                <MetricTile
                  label="Waiting for Parts"
                  value={String(serviceKpis.waitingForParts)}
                  tone={serviceKpis.waitingForParts > 0 ? 'warning' : 'neutral'}
                />
                <MetricTile
                  label="Ready for Delivery"
                  value={String(serviceKpis.readyForDelivery)}
                  tone={serviceKpis.readyForDelivery > 0 ? 'positive' : 'neutral'}
                />
                <MetricTile label="Completed Repairs" value={String(serviceKpis.completedRepairs)} />
              </div>
            </section>
          )}

          {/* Mobile Phone Shop Operations Dashboard */}
          {mobileMode && mobileDash && (
            <section aria-label="Mobile phone shop dashboard" className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="font-display text-base font-semibold text-[#1F2421] flex items-center gap-2">
                    <Smartphone className="w-4 h-4 text-[#4A5D44]" />
                    <span>Mobile Phone Shop Snapshot</span>
                  </h2>
                  <p className="text-xs text-[#5C6268]">
                    Live IMEI inventory, phone &amp; accessory sales, pending repair jobs, and supplier payables.
                  </p>
                </div>
                <div className="flex items-center gap-3 text-xs font-medium">
                  <Link to="/app/mobile-inventory" className="text-[#4A5D44] hover:underline">
                    IMEI Stock
                  </Link>
                  <Link to="/app/purchases" className="text-[#4A5D44] hover:underline">
                    Suppliers
                  </Link>
                  <Link to="/app/repairs" className="text-[#4A5D44] hover:underline inline-flex items-center gap-1">
                    <Wrench className="w-3.5 h-3.5" />
                    Repairs
                  </Link>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
                <MetricTile
                  label="Today's Sales"
                  value={formatMoney(mobileDash.kpis.todaySales, currency)}
                  subtext={`This month: ${formatMoney(mobileDash.kpis.monthlyRevenue, currency)}`}
                />
                <MetricTile
                  label="Phones Sold"
                  value={String(mobileDash.kpis.totalPhonesSold)}
                  subtext={`Accessories sold: ${mobileDash.kpis.accessoriesSold} units`}
                  tone="positive"
                />
                <MetricTile
                  label="Devices In Stock"
                  value={String(mobileDash.kpis.devicesInStock)}
                  subtext={`${mobileDash.kpis.lowStockCount} low-stock alerts`}
                />
                <MetricTile
                  label="Pending Repair Jobs"
                  value={String(mobileDash.kpis.pendingRepairJobs)}
                  tone={mobileDash.kpis.pendingRepairJobs > 0 ? 'warning' : 'neutral'}
                  subtext="Active repair tickets"
                />
                <MetricTile
                  label="Supplier Payables"
                  value={formatMoney(mobileDash.kpis.supplierOutstanding, currency)}
                  tone={mobileDash.kpis.supplierOutstanding > 0 ? 'warning' : 'neutral'}
                  subtext={`Customer due: ${formatMoney(mobileDash.kpis.customerOutstanding, currency)}`}
                />
              </div>

              {(mobileDash.bestSellingBrands.length > 0 || mobileDash.bestSellingModels.length > 0) && (
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                  <div className="bg-white border border-[#E5E0D8] rounded-lg p-5">
                    <h3 className="font-display text-sm font-semibold text-[#1F2421] mb-3">
                      Best-Selling Mobile Brands
                    </h3>
                    {mobileDash.bestSellingBrands.length === 0 ? (
                      <p className="text-xs text-[#5C6268]">No phone sales recorded yet.</p>
                    ) : (
                      <div className="divide-y divide-[#F0ECE4] text-xs">
                        {mobileDash.bestSellingBrands.slice(0, 5).map((b) => (
                          <div key={b.brand} className="py-2 flex items-center justify-between">
                            <span className="font-medium text-[#1F2421]">{b.brand}</span>
                            <span className="font-mono text-[#373D39]">
                              {b.units} sold · {formatMoney(b.revenue, currency)}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                  <div className="bg-white border border-[#E5E0D8] rounded-lg p-5">
                    <h3 className="font-display text-sm font-semibold text-[#1F2421] mb-3">
                      Best-Selling Phone Models
                    </h3>
                    {mobileDash.bestSellingModels.length === 0 ? (
                      <p className="text-xs text-[#5C6268]">No phone sales recorded yet.</p>
                    ) : (
                      <div className="divide-y divide-[#F0ECE4] text-xs">
                        {mobileDash.bestSellingModels.slice(0, 5).map((m) => (
                          <div key={m.label} className="py-2 flex items-center justify-between">
                            <span className="font-medium text-[#1F2421]">{m.label}</span>
                            <span className="font-mono text-[#373D39]">
                              {m.units} sold · {formatMoney(m.revenue, currency)}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </section>
          )}

          {/* KPI Strip */}
          <section aria-label="Key business metrics" className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <MetricTile
              label="Total Revenue"
              value={formatMoney(data.kpis.totalRevenue, currency)}
              subtext={`${data.kpis.totalSales} completed ${data.kpis.totalSales === 1 ? 'sale' : 'sales'} in period`}
            />
            <MetricTile
              label="Total Expenses"
              value={
                data.kpis.totalExpenses !== null
                  ? formatMoney(data.kpis.totalExpenses, currency)
                  : 'Restricted'
              }
              subtext={
                data.kpis.totalExpenses !== null
                  ? 'Recorded operating expenses'
                  : 'Requires financial access permission'
              }
            />
            <MetricTile
              label="Gross Profit"
              value={
                data.kpis.totalExpenses === null
                  ? 'Restricted'
                  : data.kpis.grossProfit !== null
                    ? formatMoney(data.kpis.grossProfit, currency)
                    : 'Insufficient data'
              }
              tone={data.kpis.grossProfit !== null && data.kpis.grossProfit >= 0 ? 'positive' : 'neutral'}
              subtext={
                data.kpis.totalExpenses === null
                  ? 'Requires financial access permission'
                  : data.kpis.grossProfit !== null
                    ? 'Revenue minus recorded item cost'
                    : 'Requires purchase cost on sold items'
              }
            />
            <MetricTile
              label="Net Profit & Margin"
              value={
                data.kpis.totalExpenses === null
                  ? 'Restricted'
                  : data.kpis.netProfit !== null
                    ? formatMoney(data.kpis.netProfit, currency)
                    : 'Insufficient data'
              }
              tone={
                data.kpis.netProfit === null
                  ? 'neutral'
                  : data.kpis.netProfit >= 0
                    ? 'positive'
                    : 'danger'
              }
              subtext={
                data.kpis.totalExpenses === null
                  ? 'Requires financial access permission'
                  : data.kpis.profitMargin !== null
                    ? `Net margin: ${data.kpis.profitMargin}%`
                    : 'Shown only when complete cost data exists'
              }
            />
            <MetricTile
              label="Payments Received"
              value={
                data.kpis.paymentsReceived !== null
                  ? formatMoney(data.kpis.paymentsReceived, currency)
                  : 'Restricted'
              }
              tone={data.kpis.paymentsReceived !== null ? 'positive' : 'neutral'}
              subtext={
                data.kpis.paymentsReceived !== null
                  ? 'Actual cash inflow recorded in period'
                  : 'Requires financial access permission'
              }
            />
            <MetricTile
              label="Outstanding Receivables"
              value={
                data.kpis.outstandingPayments !== null
                  ? formatMoney(data.kpis.outstandingPayments, currency)
                  : 'Restricted'
              }
              tone={
                data.kpis.outstandingPayments !== null && data.kpis.outstandingPayments > 0
                  ? 'warning'
                  : 'neutral'
              }
              subtext={
                data.kpis.outstandingPayments !== null
                  ? 'Unpaid customer credit (Udhaar)'
                  : 'Requires financial access permission'
              }
            />
            <MetricTile
              label="Total Sales Count"
              value={String(data.kpis.totalSales)}
              subtext="Non-returned sales transactions"
            />
            <MetricTile
              label="Low-Stock Products"
              value={String(data.kpis.lowStockCount)}
              tone={data.kpis.lowStockCount > 0 ? 'danger' : 'neutral'}
              subtext="Tracked items at or below minimum stock"
            />
          </section>

          {/* Business Action Center (Section 13) */}
          <section aria-label="Business Action Center" className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h2 className="font-display text-base font-semibold text-[#1F2421]">
                  Business Action Center
                </h2>
                <p className="text-xs text-[#5C6268]">
                  Evidence-backed operational recommendations with supporting metrics, date ranges, and data limitations.
                </p>
              </div>
              <Link
                to="/app/notifications"
                className="inline-flex items-center gap-1 text-xs font-medium text-[#4A5D44] hover:underline whitespace-nowrap"
              >
                <span>Open Full Action Center</span>
                <ArrowUpRight className="w-3.5 h-3.5" />
              </Link>
            </div>
            <ActionCenterPanel actions={data.actions || []} onUpdated={load} compact />
          </section>

          {/* Charts Row */}
          <section className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            <div className="lg:col-span-7 bg-white border border-[#E5E0D8] rounded-lg p-6">
              <div className="flex items-center justify-between gap-2 mb-5">
                <div>
                  <h2 className="font-display text-base font-semibold text-[#1F2421]">
                    Sales Performance
                  </h2>
                  <p className="text-xs text-[#5C6268]">Daily revenue across selected period</p>
                </div>
                <Link
                  to="/app/analytics"
                  className="inline-flex items-center gap-1 text-xs font-medium text-[#4A5D44] hover:underline"
                >
                  <span>Full Analytics</span>
                  <ArrowUpRight className="w-3.5 h-3.5" />
                </Link>
              </div>
              {data.salesSeries.length === 0 ? (
                <div className="h-60 flex items-center justify-center text-xs text-[#5C6268] border border-dashed border-[#E5E0D8] rounded-md">
                  No sales recorded in the selected date range.
                </div>
              ) : (
                <div className="h-60">
                  <ResponsiveContainer width="100%" height="100%">
                    <AreaChart data={data.salesSeries}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#E5E0D8" vertical={false} />
                      <XAxis dataKey="date" tick={{ fontSize: 11, fill: '#5C6268' }} />
                      <YAxis tick={{ fontSize: 11, fill: '#5C6268' }} />
                      <Tooltip
                        formatter={(val) => [formatMoney(Number(val ?? 0), currency), 'Revenue']}
                        contentStyle={{
                          borderRadius: '8px',
                          border: '1px solid #E5E0D8',
                          fontSize: '12px',
                        }}
                      />
                      <Area
                        type="monotone"
                        dataKey="revenue"
                        stroke="#4A5D44"
                        strokeWidth={2}
                        fill="#4A5D44"
                        fillOpacity={0.1}
                      />
                    </AreaChart>
                  </ResponsiveContainer>
                </div>
              )}
            </div>

            <div className="lg:col-span-5 bg-white border border-[#E5E0D8] rounded-lg p-6">
              <div className="mb-5">
                <h2 className="font-display text-base font-semibold text-[#1F2421]">
                  Monthly Business Trends
                </h2>
                <p className="text-xs text-[#5C6268]">Recorded revenue versus operating expenses</p>
              </div>
              {data.monthlyTrends.length === 0 ? (
                <div className="h-60 flex items-center justify-center text-xs text-[#5C6268] border border-dashed border-[#E5E0D8] rounded-md">
                  Monthly comparisons appear once transactions are logged.
                </div>
              ) : (
                <div className="h-60">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={data.monthlyTrends}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#E5E0D8" vertical={false} />
                      <XAxis dataKey="month" tick={{ fontSize: 11, fill: '#5C6268' }} />
                      <YAxis tick={{ fontSize: 11, fill: '#5C6268' }} />
                      <Tooltip
                        formatter={(val) => formatMoney(Number(val ?? 0), currency)}
                        contentStyle={{
                          borderRadius: '8px',
                          border: '1px solid #E5E0D8',
                          fontSize: '12px',
                        }}
                      />
                      <Bar dataKey="revenue" name="Revenue" fill="#4A5D44" radius={[4, 4, 0, 0]} />
                      <Bar dataKey="expenses" name="Expenses" fill="#C45A28" radius={[4, 4, 0, 0]} />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              )}
            </div>
          </section>

          {/* Operational Tables, Overdue Payments & Alerts */}
          <section className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            <div className="lg:col-span-7 space-y-6">
              {/* Recent Transactions */}
              <div className="bg-white border border-[#E5E0D8] rounded-lg overflow-hidden">
                <div className="px-6 py-4 border-b border-[#E5E0D8] flex items-center justify-between">
                  <h2 className="font-display text-base font-semibold text-[#1F2421]">
                    Recent Transactions
                  </h2>
                  <Link to="/app/sales" className="text-xs font-medium text-[#4A5D44] hover:underline">
                    View all sales
                  </Link>
                </div>
                {data.recentTransactions.length === 0 ? (
                  <div className="p-6">
                    <EmptyState
                      title="No sales recorded yet"
                      description="Create your first sale to start tracking revenue, stock movements, and payment ledgers."
                      action={
                        <Link to="/app/sales" className={primaryBtnClass}>
                          Record First Sale
                        </Link>
                      }
                    />
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse">
                      <thead>
                        <tr className="border-b border-[#E5E0D8] text-xs font-medium text-[#5C6268]">
                          <th className="py-3 px-6">Sale #</th>
                          <th className="py-3 px-4">Customer</th>
                          <th className="py-3 px-4">Date</th>
                          <th className="py-3 px-4">Status</th>
                          <th className="py-3 px-6 text-right">Total</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#F0ECE4] text-sm">
                        {data.recentTransactions.map((tx) => (
                          <tr key={tx.id} className="hover:bg-[#FAF8F5]">
                            <td className="py-3 px-6 font-mono text-xs font-medium text-[#1F2421]">
                              {tx.sale_number}
                            </td>
                            <td className="py-3 px-4 text-[#373D39]">{tx.customer_name}</td>
                            <td className="py-3 px-4 text-xs text-[#5C6268] whitespace-nowrap">
                              {formatDate(tx.sale_date)}
                            </td>
                            <td className="py-3 px-4">
                              <StatusText status={tx.payment_status} />
                            </td>
                            <td className="py-3 px-6 text-right font-mono text-xs font-semibold tabular-nums text-[#1F2421]">
                              {formatMoney(tx.total_amount, currency)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              {/* Overdue Payments Panel */}
              <div className="bg-white border border-[#E5E0D8] rounded-lg overflow-hidden">
                <div className="px-6 py-4 border-b border-[#E5E0D8] flex items-center justify-between">
                  <h2 className="font-display text-base font-semibold text-[#1F2421]">
                    Overdue Payments
                  </h2>
                  <Link to="/app/finance" className="text-xs font-medium text-[#4A5D44] hover:underline">
                    Manage Receivables
                  </Link>
                </div>
                {overdueList.length === 0 ? (
                  <p className="px-6 py-8 text-xs text-[#5C6268] text-center">
                    No overdue customer credit balances right now.
                  </p>
                ) : (
                  <ul className="divide-y divide-[#F0ECE4]">
                    {overdueList.map((rec) => (
                      <li key={rec.id} className="px-6 py-3.5 flex items-center justify-between gap-4">
                        <div className="min-w-0">
                          <p className="text-sm font-medium text-[#1F2421] truncate">{rec.customer_name}</p>
                          <p className="text-xs text-[#5C6268]">
                            <span className="font-mono">{rec.customer_phone}</span> · Due {formatDate(rec.due_date)}
                          </p>
                        </div>
                        <p className="font-mono text-xs font-semibold tabular-nums text-[#C45A28] shrink-0">
                          {formatMoney(rec.remaining_balance, currency)}
                        </p>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>

            <div className="lg:col-span-5 space-y-6">
              {/* Important Alerts */}
              <div className="bg-white border border-[#E5E0D8] rounded-lg overflow-hidden">
                <div className="px-6 py-4 border-b border-[#E5E0D8] flex items-center justify-between">
                  <h2 className="font-display text-base font-semibold text-[#1F2421]">
                    Important Alerts
                  </h2>
                  <Link
                    to="/app/notifications"
                    className="text-xs font-medium text-[#4A5D44] hover:underline"
                  >
                    Notifications Center
                  </Link>
                </div>
                {data.alerts.length === 0 ? (
                  <p className="px-6 py-8 text-xs text-[#5C6268] text-center">
                    No active unread alerts. Overdue receivables, low stock, and unusual expenses
                    will appear here automatically.
                  </p>
                ) : (
                  <ul className="divide-y divide-[#F0ECE4]">
                    {data.alerts.map((alert) => (
                      <li key={alert.id} className="px-6 py-3.5">
                        <div className="flex items-center justify-between gap-2">
                          <p className="text-sm font-medium text-[#1F2421]">{alert.title}</p>
                          <StatusText status={alert.severity} />
                        </div>
                        <p className="mt-1 text-xs text-[#5C6268]">{alert.message}</p>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              {/* Low-stock list */}
              <div className="bg-white border border-[#E5E0D8] rounded-lg overflow-hidden">
                <div className="px-6 py-4 border-b border-[#E5E0D8] flex items-center justify-between">
                  <h2 className="font-display text-base font-semibold text-[#1F2421]">
                    Low-Stock Products
                  </h2>
                  <Link
                    to="/app/inventory"
                    className="text-xs font-medium text-[#4A5D44] hover:underline"
                  >
                    Manage Inventory
                  </Link>
                </div>
                {data.lowStockProducts.length === 0 ? (
                  <p className="px-6 py-8 text-xs text-[#5C6268] text-center">
                    No products are currently below their minimum stock threshold.
                  </p>
                ) : (
                  <ul className="divide-y divide-[#F0ECE4]">
                    {data.lowStockProducts.map((p) => (
                      <li key={p.id} className="px-6 py-3 flex items-center justify-between gap-3">
                        <div className="min-w-0">
                          <p className="text-sm font-medium text-[#1F2421] truncate">{p.name}</p>
                          <p className="text-xs font-mono text-[#5C6268]">{p.sku}</p>
                        </div>
                        <div className="text-right shrink-0">
                          <p className="font-mono text-xs font-semibold tabular-nums text-[#C45A28]">
                            {p.current_stock} {p.unit}
                          </p>
                          <p className="text-[11px] text-[#5C6268]">Min {p.min_stock_level}</p>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          </section>
        </>
      ) : null}
    </div>
  );
}
