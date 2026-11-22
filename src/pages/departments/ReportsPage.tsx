import React, { useCallback, useEffect, useState } from 'react';
import { Download, Printer, FileSpreadsheet } from 'lucide-react';
import * as XLSX from 'xlsx';
import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import { apiRequest, todayIso } from '../../lib/api';
import { useAuth } from '../../context/AuthContext';
import { EmptyState, PageHeader, primaryBtnClass, secondaryBtnClass } from '../../components/ui';

import { isMobileShopMode, showsPurchasesModule } from '../../lib/businessMode';

interface ReportTypeOption {
  id: string;
  label: string;
  endpoint: 'general' | 'mobile' | 'extra';
}

const REPORT_TYPES: ReportTypeOption[] = [
  { id: 'daily-sales', label: 'Daily Sales Report', endpoint: 'general' },
  { id: 'weekly-sales', label: 'Weekly Sales Report', endpoint: 'general' },
  { id: 'monthly-sales', label: 'Monthly Sales Report', endpoint: 'general' },
  { id: 'expenses', label: 'Expense Report', endpoint: 'general' },
  { id: 'profit', label: 'Profit Report', endpoint: 'general' },
  { id: 'business-performance', label: 'Business Performance Summary', endpoint: 'extra' },
  { id: 'customers', label: 'Customer Report', endpoint: 'general' },
  { id: 'outstanding', label: 'Outstanding Payments Report', endpoint: 'general' },
  { id: 'inventory', label: 'Inventory Report', endpoint: 'general' },
  { id: 'stock-movements', label: 'Stock Movement Report', endpoint: 'general' },
  { id: 'invoices', label: 'Invoice Report', endpoint: 'general' },
  { id: 'appointments', label: 'Appointments Report', endpoint: 'extra' },
  { id: 'video-consultations', label: 'Video Consultations Report', endpoint: 'extra' },
];

const MOBILE_REPORT_TYPES: ReportTypeOption[] = [
  { id: 'imei-sales', label: 'IMEI-Wise Sales History', endpoint: 'mobile' },
  { id: 'brand-sales', label: 'Brand-Wise Sales Report', endpoint: 'mobile' },
  { id: 'product-profit', label: 'Product-Wise Profit Report', endpoint: 'mobile' },
  { id: 'accessory-sales', label: 'Accessories Sales Report', endpoint: 'mobile' },
  { id: 'purchases', label: 'Purchases & Supplier Report', endpoint: 'mobile' },
  { id: 'repair-financials', label: 'Repair Income & Parts Cost', endpoint: 'mobile' },
  { id: 'inventory-valuation', label: 'Inventory Valuation Report', endpoint: 'mobile' },
  { id: 'gst-summary', label: 'GST Tax Summary Report', endpoint: 'mobile' },
];

interface ReportPayload {
  type: string;
  title: string;
  from: string;
  to: string;
  columns: string[];
  rows: Array<Record<string, unknown>>;
  generatedAt: string;
}

/**
 * Defense-in-depth spreadsheet formula injection neutralizer (Section 9F).
 * Neutralizes cells starting with =, +, -, @, tab, or carriage return.
 */
function sanitizeSpreadsheetCell(value: unknown): string | number {
  if (typeof value === 'number') return value;
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (/^[=+\-@\t\r]/.test(str)) {
    return `'${str}`;
  }
  return str;
}

export function ReportsPage() {
  const { business, hasPermission } = useAuth();
  const canExport = hasPermission('export_reports');

  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const [selectedType, setSelectedType] = useState(REPORT_TYPES[0].id);
  const [from, setFrom] = useState(thirtyDaysAgo);
  const [to, setTo] = useState(todayIso());
  const [report, setReport] = useState<ReportPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const allReportTypes = [...REPORT_TYPES, ...MOBILE_REPORT_TYPES];
  const mobileMode = isMobileShopMode(business);
  const showPurchaseReport = showsPurchasesModule(business);

  const loadReport = useCallback(async () => {
    if (!canExport) return;
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams({ from, to });
      const selected = allReportTypes.find((r) => r.id === selectedType);
      const basePath =
        selected?.endpoint === 'mobile'
          ? '/api/mobile/reports'
          : selected?.endpoint === 'extra'
            ? '/api/reports-extra'
            : '/api/reports';
      const res = await apiRequest<ReportPayload>(`${basePath}/${selectedType}?${qs.toString()}`);
      setReport(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to generate report.');
    } finally {
      setLoading(false);
    }
  }, [selectedType, from, to, canExport]);

  useEffect(() => {
    void loadReport();
  }, [loadReport]);

  const exportCsv = () => {
    if (!report) return;
    const header = report.columns.join(',');
    const body = report.rows.map((row) =>
      report.columns
        .map((col) => {
          const safe = String(sanitizeSpreadsheetCell(row[col]));
          return `"${safe.replace(/"/g, '""')}"`;
        })
        .join(',')
    );
    const blob = new Blob([[header, ...body].join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `Folio-${report.type}-${from}-to-${to}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const exportExcel = () => {
    if (!report) return;
    const safeRows = report.rows.map((row) => {
      const clean: Record<string, string | number> = {};
      for (const col of report.columns) {
        clean[col] = sanitizeSpreadsheetCell(row[col]);
      }
      return clean;
    });
    const worksheet = XLSX.utils.json_to_sheet(safeRows);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, report.title.slice(0, 31));
    XLSX.writeFile(workbook, `Folio-${report.type}-${from}-to-${to}.xlsx`);
  };

  const exportPdf = () => {
    if (!report) return;
    const doc = new jsPDF({ orientation: report.columns.length > 6 ? 'landscape' : 'portrait' });
    doc.setFontSize(15);
    doc.text(`${business?.name || 'Folio'} — ${report.title}`, 14, 18);
    doc.setFontSize(9);
    doc.setTextColor(100);
    doc.text(
      `Period: ${from} to ${to} · Generated ${new Date(report.generatedAt).toLocaleString()}`,
      14,
      24
    );

    autoTable(doc, {
      startY: 30,
      head: [report.columns.map((c) => c.replace(/_/g, ' '))],
      body: report.rows.map((row) => report.columns.map((c) => String(row[c] ?? '—'))),
      styles: { fontSize: 8 },
      headStyles: { fillColor: [74, 93, 68] },
    });

    doc.save(`Folio-${report.type}-${from}-to-${to}.pdf`);
  };

  if (!canExport) {
    return (
      <div className="space-y-6">
        <PageHeader title="Reports" subtitle="Export business reports in PDF, Excel, and CSV formats." />
        <EmptyState
          title="Report access restricted"
          description="Your current workspace role does not include permission to generate or export business reports."
        />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Reports"
        subtitle="Generate audit-ready operational and financial reports with formula-safe CSV, Excel, PDF export, and print support."
        actions={
          report && report.rows.length > 0 ? (
            <>
              <button type="button" onClick={exportPdf} className={primaryBtnClass}>
                <Download className="w-4 h-4" />
                <span>Export PDF</span>
              </button>
              <button type="button" onClick={exportExcel} className={secondaryBtnClass}>
                <FileSpreadsheet className="w-4 h-4" />
                <span>Excel (.xlsx)</span>
              </button>
              <button type="button" onClick={exportCsv} className={secondaryBtnClass}>
                <span>CSV</span>
              </button>
              <button type="button" onClick={() => window.print()} className={secondaryBtnClass}>
                <Printer className="w-4 h-4" />
                <span>Print</span>
              </button>
            </>
          ) : null
        }
      />

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Report Selector Sidebar */}
        <aside className="no-print lg:col-span-3 bg-white border border-[#E5E0D8] rounded-lg p-3 h-fit space-y-1">
          <p className="px-3 pt-1 pb-1.5 text-[10px] font-semibold uppercase tracking-wider text-[#8E9397]">
            Core Business Reports
          </p>
          {REPORT_TYPES.map((rt) => (
            <button
              key={rt.id}
              type="button"
              onClick={() => setSelectedType(rt.id)}
              className={`w-full text-left px-3 py-2 rounded-md text-xs font-medium transition-colors cursor-pointer ${
                selectedType === rt.id
                  ? 'bg-[#4A5D44] text-white'
                  : 'text-[#373D39] hover:bg-[#F3EFE8]'
              }`}
            >
              {rt.label}
            </button>
          ))}
          {(mobileMode || showPurchaseReport) && (
            <>
              <p className="px-3 pt-3 pb-1.5 text-[10px] font-semibold uppercase tracking-wider text-[#8E9397] border-t border-[#EFECE6] mt-2">
                {mobileMode ? 'Mobile Shop & GST Reports' : 'Purchases, Valuation & GST'}
              </p>
              {MOBILE_REPORT_TYPES.filter((rt) =>
                mobileMode
                  ? true
                  : ['purchases', 'inventory-valuation', 'gst-summary', 'product-profit'].includes(rt.id)
              ).map((rt) => (
                <button
                  key={rt.id}
                  type="button"
                  onClick={() => setSelectedType(rt.id)}
                  className={`w-full text-left px-3 py-2 rounded-md text-xs font-medium transition-colors cursor-pointer ${
                    selectedType === rt.id
                      ? 'bg-[#4A5D44] text-white'
                      : 'text-[#373D39] hover:bg-[#F3EFE8]'
                  }`}
                >
                  {rt.label}
                </button>
              ))}
            </>
          )}
        </aside>

        {/* Report Viewer */}
        <div className="lg:col-span-9 space-y-4">
          <div className="no-print bg-white border border-[#E5E0D8] rounded-lg p-4 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="font-display text-sm font-semibold text-[#1F2421]">
                {report?.title || 'Select Report'}
              </h2>
              <p className="text-xs text-[#5C6268]">
                {report ? `${report.rows.length} matching records` : 'Filter report period'}
              </p>
            </div>
            <div className="flex items-center gap-2 text-xs">
              <input
                type="date"
                value={from}
                onChange={(e) => setFrom(e.target.value)}
                className="rounded-md border border-[#D8D2C8] bg-white px-2.5 py-1.5 font-mono text-xs text-[#1F2421]"
              />
              <span className="text-[#8E9397]">to</span>
              <input
                type="date"
                value={to}
                onChange={(e) => setTo(e.target.value)}
                className="rounded-md border border-[#D8D2C8] bg-white px-2.5 py-1.5 font-mono text-xs text-[#1F2421]"
              />
            </div>
          </div>

          {error && (
            <div className="rounded-lg border border-[#C45A28]/30 bg-[#FEF3EE] px-4 py-3 text-xs text-[#9A3E14]">
              {error}
            </div>
          )}

          {loading ? (
            <div className="bg-white border border-[#E5E0D8] rounded-lg p-8 text-center text-sm text-[#5C6268]">
              Generating report...
            </div>
          ) : !report || report.rows.length === 0 ? (
            <EmptyState
              title="No records for this report period"
              description="Adjust the date filter or record transactions in the corresponding department to populate this report."
            />
          ) : (
            <div className="bg-white border border-[#E5E0D8] rounded-lg overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-[#E5E0D8] text-xs font-medium text-[#5C6268]">
                      {report.columns.map((col) => (
                        <th key={col} className="py-3 px-4 capitalize whitespace-nowrap">
                          {col.replace(/_/g, ' ')}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#F0ECE4] text-xs">
                    {report.rows.map((row, idx) => (
                      <tr key={idx} className="hover:bg-[#FAF8F5]">
                        {report.columns.map((col) => {
                          const val = row[col];
                          const isNumeric = typeof val === 'number';
                          return (
                            <td
                              key={col}
                              className={`py-2.5 px-4 ${
                                isNumeric ? 'font-mono tabular-nums text-[#1F2421]' : 'text-[#373D39]'
                              }`}
                            >
                              {val === null || val === undefined || val === '' ? '—' : String(val)}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
