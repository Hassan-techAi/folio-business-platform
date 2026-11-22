import React, { useCallback, useEffect, useState } from 'react';
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
} from 'recharts';
import { apiRequest, formatDate, formatMoney } from '../../lib/api';
import { useAuth } from '../../context/AuthContext';
import { EmptyState, MetricTile, PageHeader, SegmentedTabs } from '../../components/ui';

interface AnalyticsResponse {
  period: { range: string; from: string; to: string };
  summary: {
    grossSales: number;
    refundsTotal: number;
    totalRevenue: number;
    eligibleRevenue: number;
    totalOrders: number;
    cogs: number | null;
    cogsCoverage: {
      totalItems: number;
      costedItems: number;
      complete: boolean;
    };
    grossProfit: number | null;
    operatingExpenses: number;
    netProfit: number | null;
    profitMarginPercent: number | null;
    outstandingBalance: number;
    averageOrderValue: number | null;
    salesGrowthPercent: number | null;
    growthBasis: string;
    profitAvailabilityNote: string;
    refundTreatment: string;
    cashFlowNote: string;
    formulas: {
      revenue: string;
      grossProfit: string;
      netProfit: string;
      profitMargin: string;
      outstandingBalance: string;
      averageOrderValue: string;
      salesGrowthPercent: string;
      productGrossProfit: string;
    };
  };
  expenseBreakdown: Array<{ category: string; total: number; count: number }>;
  productPerformance: Array<{
    id: string;
    name: string;
    sku: string;
    units_sold: number;
    revenue: number;
    gross_profit: number | null;
  }>;
  customerPerformance: Array<{
    id: string;
    name: string;
    region: string;
    orders: number;
    revenue: number;
    last_purchase_date: string;
  }>;
  regionalAnalysis: Array<{ region: string; orders: number; revenue: number }>;
  monthlyComparison: Array<{ month: string; revenue: number; expenses: number; orders: number }>;
}

export function AnalyticsPage() {
  const { business } = useAuth();
  const currency = business?.currency || 'USD';

  const [range, setRange] = useState<'7d' | '30d' | 'this_month' | 'prev_month'>('30d');
  const [data, setData] = useState<AnalyticsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiRequest<AnalyticsResponse>(`/api/analytics?range=${range}`);
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load analytics.');
    } finally {
      setLoading(false);
    }
  }, [range]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="space-y-8">
      <PageHeader
        title="Business Analytics"
        subtitle="Documented financial and operational calculations derived strictly from recorded sales, refunds, costs, payments, and expenses."
        actions={
          <SegmentedTabs
            active={range}
            onChange={setRange}
            tabs={[
              { id: '7d', label: 'Last 7 days' },
              { id: '30d', label: 'Last 30 days' },
              { id: 'this_month', label: 'This month' },
              { id: 'prev_month', label: 'Previous month' },
            ]}
          />
        }
      />

      {error && (
        <div className="rounded-lg border border-[#C45A28]/30 bg-[#FEF3EE] px-4 py-3 text-xs text-[#9A3E14]">
          {error}
        </div>
      )}

      {loading && !data ? (
        <div className="bg-white border border-[#E5E0D8] rounded-lg p-8 text-center text-sm text-[#5C6268]">
          Computing analytics from recorded transactions...
        </div>
      ) : data ? (
        <>
          {/* Section 12 — Full Documented Financial & Operational KPIs */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <MetricTile
              label="Eligible Revenue"
              value={formatMoney(data.summary.eligibleRevenue, currency)}
              subtext={`Gross ${formatMoney(data.summary.grossSales, currency)} − Refunds ${formatMoney(data.summary.refundsTotal, currency)} (${formatDate(data.period.from)} to ${formatDate(data.period.to)})`}
            />
            <MetricTile
              label="Gross Profit"
              value={
                data.summary.grossProfit !== null
                  ? formatMoney(data.summary.grossProfit, currency)
                  : 'Insufficient data'
              }
              tone={
                data.summary.grossProfit === null
                  ? 'neutral'
                  : data.summary.grossProfit >= 0
                    ? 'positive'
                    : 'danger'
              }
              subtext={
                data.summary.cogs !== null
                  ? `COGS: ${formatMoney(data.summary.cogs, currency)} (${data.summary.cogsCoverage.costedItems}/${data.summary.cogsCoverage.totalItems} items costed)`
                  : data.summary.profitAvailabilityNote
              }
            />
            <MetricTile
              label="Operating Expenses"
              value={formatMoney(data.summary.operatingExpenses, currency)}
              subtext="Recorded operating expenses in period"
            />
            <MetricTile
              label="Net Profit"
              value={
                data.summary.netProfit !== null
                  ? formatMoney(data.summary.netProfit, currency)
                  : 'Insufficient data'
              }
              tone={
                data.summary.netProfit === null
                  ? 'neutral'
                  : data.summary.netProfit >= 0
                    ? 'positive'
                    : 'danger'
              }
              subtext={
                data.summary.netProfit !== null
                  ? 'Gross profit minus operating expenses'
                  : 'Not substituted with revenue or cash flow'
              }
            />
            <MetricTile
              label="Profit Margin"
              value={
                data.summary.profitMarginPercent !== null
                  ? `${data.summary.profitMarginPercent}%`
                  : 'Not available'
              }
              tone={
                data.summary.profitMarginPercent === null
                  ? 'neutral'
                  : data.summary.profitMarginPercent >= 0
                    ? 'positive'
                    : 'danger'
              }
              subtext={
                data.summary.profitMarginPercent !== null
                  ? 'Net profit divided by eligible revenue'
                  : 'Requires non-zero revenue and complete COGS'
              }
            />
            <MetricTile
              label="Outstanding Balance"
              value={formatMoney(data.summary.outstandingBalance, currency)}
              tone={data.summary.outstandingBalance > 0 ? 'warning' : 'neutral'}
              subtext="Recorded amount due minus recorded payments"
            />
            <MetricTile
              label="Average Order Value"
              value={
                data.summary.averageOrderValue !== null
                  ? formatMoney(data.summary.averageOrderValue, currency)
                  : 'Not available'
              }
              subtext={`${data.summary.totalOrders} eligible order${data.summary.totalOrders === 1 ? '' : 's'} in period`}
            />
            <MetricTile
              label="Month-over-Month Growth"
              value={
                data.summary.salesGrowthPercent !== null
                  ? `${data.summary.salesGrowthPercent > 0 ? '+' : ''}${data.summary.salesGrowthPercent}%`
                  : 'Insufficient data'
              }
              tone={
                data.summary.salesGrowthPercent === null
                  ? 'neutral'
                  : data.summary.salesGrowthPercent >= 0
                    ? 'positive'
                    : 'danger'
              }
              subtext={data.summary.growthBasis}
            />
          </div>

          {/* Monthly Revenue vs Expenses & Expense Categories */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            <div className="lg:col-span-7 bg-white border border-[#E5E0D8] rounded-lg p-6">
              <h2 className="font-display text-base font-semibold text-[#1F2421]">
                Monthly Revenue &amp; Expense Comparison
              </h2>
              <p className="text-xs text-[#5C6268] mb-5">
                Up to 12 most recent months with recorded activity (excludes returned sales)
              </p>
              {data.monthlyComparison.length === 0 ? (
                <div className="h-60 flex items-center justify-center text-xs text-[#5C6268] border border-dashed border-[#E5E0D8] rounded-md">
                  Insufficient data — no monthly transaction history recorded yet.
                </div>
              ) : (
                <div className="h-60">
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart data={data.monthlyComparison}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#E5E0D8" vertical={false} />
                      <XAxis dataKey="month" tick={{ fontSize: 11, fill: '#5C6268' }} />
                      <YAxis tick={{ fontSize: 11, fill: '#5C6268' }} />
                      <Tooltip formatter={(val) => formatMoney(Number(val ?? 0), currency)} />
                      <Line type="monotone" dataKey="revenue" name="Eligible Revenue" stroke="#4A5D44" strokeWidth={2} />
                      <Line type="monotone" dataKey="expenses" name="Operating Expenses" stroke="#C45A28" strokeWidth={2} />
                    </LineChart>
                  </ResponsiveContainer>
                </div>
              )}
            </div>

            <div className="lg:col-span-5 bg-white border border-[#E5E0D8] rounded-lg p-6">
              <h2 className="font-display text-base font-semibold text-[#1F2421]">
                Expense Analysis by Category
              </h2>
              <p className="text-xs text-[#5C6268] mb-5">Recorded expenses in selected period</p>
              {data.expenseBreakdown.length === 0 ? (
                <div className="h-60 flex items-center justify-center text-xs text-[#5C6268] border border-dashed border-[#E5E0D8] rounded-md">
                  No expenses recorded in this period.
                </div>
              ) : (
                <div className="h-60">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={data.expenseBreakdown} layout="vertical">
                      <CartesianGrid strokeDasharray="3 3" stroke="#E5E0D8" horizontal={false} />
                      <XAxis type="number" tick={{ fontSize: 11, fill: '#5C6268' }} />
                      <YAxis dataKey="category" type="category" width={115} tick={{ fontSize: 11, fill: '#373D39' }} />
                      <Tooltip formatter={(val) => [formatMoney(Number(val ?? 0), currency), 'Total']} />
                      <Bar dataKey="total" fill="#4A5D44" radius={[0, 4, 4, 0]} />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              )}
            </div>
          </div>

          {/* Product Performance & Customer Performance */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            <div className="lg:col-span-6 bg-white border border-[#E5E0D8] rounded-lg overflow-hidden">
              <div className="px-6 py-4 border-b border-[#E5E0D8]">
                <h2 className="font-display text-base font-semibold text-[#1F2421]">
                  Product Performance
                </h2>
                <p className="text-xs text-[#5C6268]">
                  Ranked by eligible revenue (gross profit shown only when purchase cost is recorded)
                </p>
              </div>
              {data.productPerformance.length === 0 ? (
                <div className="p-6">
                  <EmptyState
                    title="No product sales in period"
                    description="Record sales with product line items to inspect best-selling and low-performing products."
                  />
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-[#E5E0D8] text-xs font-medium text-[#5C6268]">
                        <th className="py-3 px-5">Product</th>
                        <th className="py-3 px-4 text-right">Units</th>
                        <th className="py-3 px-4 text-right">Revenue</th>
                        <th className="py-3 px-5 text-right">Gross Profit</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#F0ECE4] text-sm">
                      {data.productPerformance.map((p) => (
                        <tr key={p.id}>
                          <td className="py-3 px-5">
                            <p className="font-medium text-[#1F2421]">{p.name}</p>
                            <p className="font-mono text-[11px] text-[#5C6268]">{p.sku}</p>
                          </td>
                          <td className="py-3 px-4 text-right font-mono text-xs tabular-nums">{p.units_sold}</td>
                          <td className="py-3 px-4 text-right font-mono text-xs font-medium tabular-nums">
                            {formatMoney(p.revenue, currency)}
                          </td>
                          <td className="py-3 px-5 text-right font-mono text-xs tabular-nums text-[#3B4B36]">
                            {p.gross_profit !== null ? (
                              formatMoney(p.gross_profit, currency)
                            ) : (
                              <span className="font-sans text-[#8E9397]">Insufficient data</span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className="lg:col-span-6 space-y-6">
              <div className="bg-white border border-[#E5E0D8] rounded-lg overflow-hidden">
                <div className="px-6 py-4 border-b border-[#E5E0D8]">
                  <h2 className="font-display text-base font-semibold text-[#1F2421]">
                    Customer Purchase Patterns
                  </h2>
                  <p className="text-xs text-[#5C6268]">Top customers by order volume and revenue</p>
                </div>
                {data.customerPerformance.length === 0 ? (
                  <p className="p-6 text-xs text-[#5C6268] text-center">
                    No customer-attributed sales in this period.
                  </p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse">
                      <thead>
                        <tr className="border-b border-[#E5E0D8] text-xs font-medium text-[#5C6268]">
                          <th className="py-3 px-5">Customer</th>
                          <th className="py-3 px-4 text-right">Orders</th>
                          <th className="py-3 px-4">Last Purchase</th>
                          <th className="py-3 px-5 text-right">Revenue</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#F0ECE4] text-sm">
                        {data.customerPerformance.map((c) => (
                          <tr key={c.id}>
                            <td className="py-3 px-5 font-medium text-[#1F2421]">{c.name}</td>
                            <td className="py-3 px-4 text-right font-mono text-xs tabular-nums">{c.orders}</td>
                            <td className="py-3 px-4 text-xs text-[#5C6268]">{formatDate(c.last_purchase_date)}</td>
                            <td className="py-3 px-5 text-right font-mono text-xs font-medium tabular-nums">
                              {formatMoney(c.revenue, currency)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              <div className="bg-white border border-[#E5E0D8] rounded-lg overflow-hidden">
                <div className="px-6 py-4 border-b border-[#E5E0D8]">
                  <h2 className="font-display text-base font-semibold text-[#1F2421]">
                    Regional Analysis
                  </h2>
                  <p className="text-xs text-[#5C6268]">
                    Displayed strictly from customers with recorded city or region data
                  </p>
                </div>
                {data.regionalAnalysis.length === 0 ? (
                  <p className="p-6 text-xs text-[#5C6268] text-center">
                    Add City / Region to customer profiles to activate regional revenue breakdown.
                  </p>
                ) : (
                  <ul className="divide-y divide-[#F0ECE4] px-6">
                    {data.regionalAnalysis.map((r) => (
                      <li key={r.region} className="py-3 flex items-center justify-between text-sm">
                        <span className="font-medium text-[#1F2421]">
                          {r.region}{' '}
                          <span className="text-xs font-normal text-[#5C6268]">· {r.orders} orders</span>
                        </span>
                        <span className="font-mono text-xs font-semibold tabular-nums text-[#1F2421]">
                          {formatMoney(r.revenue, currency)}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          </div>

          {/* Section 12 — Calculation Rules, Date Range & Refund Treatment Disclosure */}
          <div className="bg-white border border-[#E5E0D8] rounded-lg p-6 text-xs text-[#5C6268] space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[#F0ECE4]">
              <p className="font-display text-sm font-semibold text-[#1F2421]">
                Documented Calculation Rules &amp; Accounting Methodology
              </p>
              <span className="font-mono text-[11px] text-[#373D39]">
                Date Range: {data.period.from} to {data.period.to}
              </span>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-x-8 gap-y-2 leading-relaxed">
              <p>
                <span className="font-medium text-[#1F2421]">Revenue:</span> {data.summary.formulas.revenue}
              </p>
              <p>
                <span className="font-medium text-[#1F2421]">Gross Profit:</span> {data.summary.formulas.grossProfit}
              </p>
              <p>
                <span className="font-medium text-[#1F2421]">Net Profit:</span> {data.summary.formulas.netProfit}
              </p>
              <p>
                <span className="font-medium text-[#1F2421]">Profit Margin:</span> {data.summary.formulas.profitMargin}
              </p>
              <p>
                <span className="font-medium text-[#1F2421]">Outstanding Balance:</span> {data.summary.formulas.outstandingBalance}
              </p>
              <p>
                <span className="font-medium text-[#1F2421]">Average Order Value:</span> {data.summary.formulas.averageOrderValue}
              </p>
            </div>
            <div className="pt-2 border-t border-[#F0ECE4] space-y-1 text-[11px] text-[#6A706C]">
              <p>
                <span className="font-medium text-[#373D39]">Refund treatment:</span> {data.summary.refundTreatment}
              </p>
              <p>
                <span className="font-medium text-[#373D39]">Cash flow vs. profit:</span> {data.summary.cashFlowNote}
              </p>
            </div>
          </div>
        </>
      ) : null}
    </div>
  );
}
