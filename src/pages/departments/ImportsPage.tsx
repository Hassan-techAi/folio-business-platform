import React, { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, FileSpreadsheet, Upload, AlertCircle, RefreshCw } from 'lucide-react';
import { apiRequest, formatDate } from '../../lib/api';
import type {
  DataImportRecord,
  ImportFieldSpec,
  ImportValidationReport,
} from '../../lib/types';
import {
  EmptyState,
  MetricTile,
  PageHeader,
  PaginationBar,
  StatusText,
  inputClass,
  labelClass,
  primaryBtnClass,
  secondaryBtnClass,
} from '../../components/ui';

type TargetEntity = 'customers' | 'products' | 'expenses' | 'sales';

interface PreviewState {
  importId: string;
  fileName: string;
  fileType: 'csv' | 'xlsx';
  targetEntity: TargetEntity;
  totalRows: number;
  detectedColumns: string[];
  fieldSpecs: ImportFieldSpec[];
  previewRows: Array<Record<string, string>>;
}

const TARGET_OPTIONS: Array<{ id: TargetEntity; label: string; description: string }> = [
  { id: 'customers', label: 'Customers', description: 'Names, mobile numbers, emails, regions, and addresses' },
  { id: 'products', label: 'Products & Stock', description: 'SKUs, product names, purchase cost, selling price, opening stock' },
  { id: 'expenses', label: 'Expenses', description: 'Expense dates, categories, amounts, vendors, payment methods' },
  { id: 'sales', label: 'Sales', description: 'Historical sales dates, item descriptions, quantities, unit prices' },
];

const MAX_CLIENT_BYTES = 5 * 1024 * 1024;
const PAGE_SIZE = 10;

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const idx = result.indexOf(',');
      resolve(idx >= 0 ? result.slice(idx + 1) : result);
    };
    reader.onerror = () => reject(new Error('Could not read the selected file.'));
    reader.readAsDataURL(file);
  });
}

export function ImportsPage() {
  const [history, setHistory] = useState<DataImportRecord[]>([]);
  const [historyPage, setHistoryPage] = useState(1);
  const [loadingHistory, setLoadingHistory] = useState(true);

  const [targetEntity, setTargetEntity] = useState<TargetEntity>('customers');
  const [uploading, setUploading] = useState(false);
  const [validating, setValidating] = useState(false);
  const [confirming, setConfirming] = useState(false);

  const [preview, setPreview] = useState<PreviewState | null>(null);
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [cleaningOptions, setCleaningOptions] = useState({
    trimWhitespace: true,
    skipDuplicates: true,
    skipInvalidRows: true,
    defaultPaymentMethod: 'Cash',
    defaultCategory: 'General',
  });
  const [validation, setValidation] = useState<ImportValidationReport | null>(null);
  const [issuesPage, setIssuesPage] = useState(1);

  const [error, setError] = useState('');
  const [successMsg, setSuccessMsg] = useState('');

  const loadHistory = useCallback(async () => {
    setLoadingHistory(true);
    try {
      const res = await apiRequest<{ imports: DataImportRecord[] }>('/api/imports');
      setHistory(res.imports);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load import history.');
    } finally {
      setLoadingHistory(false);
    }
  }, []);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  const handleFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    setError('');
    setSuccessMsg('');
    setValidation(null);

    const ext = file.name.toLowerCase().split('.').pop() || '';
    if (ext !== 'csv' && ext !== 'xlsx') {
      setError('Only CSV (.csv) and Excel (.xlsx) files are supported.');
      return;
    }
    if (file.size === 0 || file.size > MAX_CLIENT_BYTES) {
      setError('Import file must be non-empty and under 5 MB.');
      return;
    }

    setUploading(true);
    try {
      const contentBase64 = await readFileAsBase64(file);
      const res = await apiRequest<PreviewState & { suggestedMapping: Record<string, string> }>(
        '/api/imports/upload-preview',
        {
          method: 'POST',
          body: {
            fileName: file.name,
            targetEntity,
            contentBase64,
          },
        }
      );
      setPreview({
        importId: res.importId,
        fileName: res.fileName,
        fileType: res.fileType,
        targetEntity: res.targetEntity,
        totalRows: res.totalRows,
        detectedColumns: res.detectedColumns,
        fieldSpecs: res.fieldSpecs,
        previewRows: res.previewRows,
      });
      setMapping(res.suggestedMapping || {});
      void loadHistory();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'File upload failed.');
    } finally {
      setUploading(false);
    }
  };

  const handleRunValidation = async () => {
    if (!preview) return;
    setError('');
    setSuccessMsg('');
    setValidating(true);
    try {
      const report = await apiRequest<ImportValidationReport>(
        `/api/imports/${preview.importId}/validate`,
        {
          method: 'POST',
          body: {
            columnMapping: mapping,
            cleaningOptions,
          },
        }
      );
      setValidation(report);
      setIssuesPage(1);
      void loadHistory();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Validation failed.');
    } finally {
      setValidating(false);
    }
  };

  const handleConfirmImport = async () => {
    if (!preview || !validation) return;
    setError('');
    setSuccessMsg('');
    setConfirming(true);
    try {
      const res = await apiRequest<{
        confirmed: boolean;
        importedRows: number;
        skippedRows: number;
        duplicateRows: number;
        invalidRows: number;
      }>(`/api/imports/${preview.importId}/confirm`, {
        method: 'POST',
      });
      setSuccessMsg(
        `Import confirmed: ${res.importedRows} cleaned row(s) added to ${preview.targetEntity}. ${res.skippedRows} row(s) skipped (${res.duplicateRows} duplicate, ${res.invalidRows} invalid). Raw file payload preserved separately in import history.`
      );
      setPreview(null);
      setValidation(null);
      await loadHistory();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not confirm import.');
    } finally {
      setConfirming(false);
    }
  };

  const resetWizard = () => {
    setPreview(null);
    setValidation(null);
    setMapping({});
    setError('');
    setSuccessMsg('');
  };

  const pagedIssues = validation
    ? validation.issues.slice((issuesPage - 1) * PAGE_SIZE, issuesPage * PAGE_SIZE)
    : [];
  const pagedHistory = history.slice((historyPage - 1) * PAGE_SIZE, historyPage * PAGE_SIZE);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Data Import & Quality"
        subtitle="Upload CSV or Excel (.xlsx) spreadsheets, map columns, inspect missing values, duplicates, and invalid dates or numbers, and confirm cleaned imports without silently overwriting existing records."
        actions={
          preview ? (
            <button type="button" onClick={resetWizard} className={secondaryBtnClass}>
              <RefreshCw className="w-4 h-4" />
              <span>Start New Import</span>
            </button>
          ) : undefined
        }
      />

      {error && (
        <div className="rounded-lg border border-[#F5C2A8] bg-[#FEF3EE] px-4 py-3 text-sm text-[#9A3412] flex items-start gap-2.5">
          <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {successMsg && (
        <div className="rounded-lg border border-[#C6D4BE] bg-[#F1F5EE] px-4 py-3 text-sm text-[#3B4B36] flex items-start gap-2.5">
          <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" />
          <span>{successMsg}</span>
        </div>
      )}

      {/* Step 1: Select destination & upload CSV/XLSX */}
      {!preview && (
        <section className="bg-white border border-[#E5E0D8] rounded-xl p-6 space-y-5">
          <div>
            <h2 className="font-display text-base font-semibold text-[#1F2421]">
              Step 1 · Choose Destination &amp; Upload Spreadsheet
            </h2>
            <p className="mt-1 text-xs text-[#5C6268]">
              Raw uploads are staged separately from live records. Existing customers and SKUs are never silently overwritten.
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            {TARGET_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setTargetEntity(opt.id)}
                className={`text-left rounded-lg border p-4 transition-colors cursor-pointer ${
                  targetEntity === opt.id
                    ? 'border-[#4A5D44] bg-[#F4F7F2]'
                    : 'border-[#E5E0D8] bg-white hover:bg-[#FAF8F5]'
                }`}
              >
                <p className="text-sm font-semibold text-[#1F2421]">{opt.label}</p>
                <p className="mt-1 text-xs text-[#5C6268] leading-relaxed">{opt.description}</p>
              </button>
            ))}
          </div>

          <div className="rounded-lg border border-dashed border-[#C9C2B6] bg-[#FAF8F5] p-6 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
            <div className="flex items-start gap-3">
              <FileSpreadsheet className="w-5 h-5 text-[#4A5D44] mt-0.5 shrink-0" />
              <div>
                <p className="text-sm font-medium text-[#1F2421]">
                  Upload a .csv or .xlsx file for {TARGET_OPTIONS.find((t) => t.id === targetEntity)?.label}
                </p>
                <p className="mt-0.5 text-xs text-[#5C6268]">
                  Maximum file size: 5 MB · Up to 2,000 rows per batch · File signature validated server-side
                </p>
              </div>
            </div>
            <label className={`${primaryBtnClass} ${uploading ? 'opacity-60 pointer-events-none' : ''}`}>
              <Upload className="w-4 h-4" />
              <span>{uploading ? 'Parsing file...' : 'Select CSV / XLSX'}</span>
              <input
                type="file"
                accept=".csv,.xlsx"
                onChange={handleFileSelect}
                className="sr-only"
                disabled={uploading}
              />
            </label>
          </div>
        </section>
      )}

      {/* Step 2 & 3: Column Mapping, Raw Preview & Cleaning Options */}
      {preview && (
        <div className="space-y-6">
          <section className="bg-white border border-[#E5E0D8] rounded-xl p-6 space-y-5">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 pb-4 border-b border-[#E5E0D8]">
              <div>
                <h2 className="font-display text-base font-semibold text-[#1F2421]">
                  Step 2 · Map Detected Columns &amp; Configure Cleaning Rules
                </h2>
                <p className="mt-0.5 text-xs text-[#5C6268]">
                  File: <span className="font-medium text-[#1F2421]">{preview.fileName}</span> ·{' '}
                  {preview.fileType.toUpperCase()} · {preview.totalRows} data row(s) ·{' '}
                  {preview.detectedColumns.length} detected column(s)
                </p>
              </div>
              <span className="text-xs font-medium text-[#4A5D44] capitalize">
                Target: {preview.targetEntity}
              </span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              {preview.fieldSpecs.map((spec) => (
                <div key={spec.key}>
                  <label className={labelClass}>
                    {spec.label}
                    {spec.required && <span className="text-[#C45A28] ml-1">*</span>}
                  </label>
                  <select
                    value={mapping[spec.key] || ''}
                    onChange={(e) => {
                      setMapping((prev) => ({ ...prev, [spec.key]: e.target.value }));
                      setValidation(null);
                    }}
                    className={inputClass}
                  >
                    <option value="">— Do not map —</option>
                    {preview.detectedColumns.map((col) => (
                      <option key={col} value={col}>
                        {col}
                      </option>
                    ))}
                  </select>
                </div>
              ))}
            </div>

            <div className="pt-4 border-t border-[#F0ECE4] grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="space-y-2.5">
                <p className="text-xs font-semibold text-[#1F2421]">Reviewable Cleaning Options</p>
                <label className="flex items-start gap-2.5 text-xs text-[#373D39] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={cleaningOptions.trimWhitespace}
                    onChange={(e) => {
                      setCleaningOptions((o) => ({ ...o, trimWhitespace: e.target.checked }));
                      setValidation(null);
                    }}
                    className="mt-0.5 rounded border-[#D8D2C8]"
                  />
                  <span>Trim leading and trailing whitespace from cell values</span>
                </label>
                <label className="flex items-start gap-2.5 text-xs text-[#373D39] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={cleaningOptions.skipDuplicates}
                    onChange={(e) => {
                      setCleaningOptions((o) => ({ ...o, skipDuplicates: e.target.checked }));
                      setValidation(null);
                    }}
                    className="mt-0.5 rounded border-[#D8D2C8]"
                  />
                  <span>Skip duplicate rows (preserves existing business records without overwriting)</span>
                </label>
                <label className="flex items-start gap-2.5 text-xs text-[#373D39] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={cleaningOptions.skipInvalidRows}
                    onChange={(e) => {
                      setCleaningOptions((o) => ({ ...o, skipInvalidRows: e.target.checked }));
                      setValidation(null);
                    }}
                    className="mt-0.5 rounded border-[#D8D2C8]"
                  />
                  <span>Skip rows with validation errors and import only clean rows</span>
                </label>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className={labelClass}>Default Category (when blank)</label>
                  <input
                    type="text"
                    value={cleaningOptions.defaultCategory}
                    onChange={(e) => {
                      setCleaningOptions((o) => ({ ...o, defaultCategory: e.target.value }));
                      setValidation(null);
                    }}
                    className={inputClass}
                  />
                </div>
                <div>
                  <label className={labelClass}>Default Payment Method</label>
                  <select
                    value={cleaningOptions.defaultPaymentMethod}
                    onChange={(e) => {
                      setCleaningOptions((o) => ({ ...o, defaultPaymentMethod: e.target.value }));
                      setValidation(null);
                    }}
                    className={inputClass}
                  >
                    <option value="Cash">Cash</option>
                    <option value="Bank Transfer">Bank Transfer</option>
                    <option value="UPI">UPI</option>
                    <option value="Card">Card</option>
                    <option value="Cheque">Cheque</option>
                  </select>
                </div>
              </div>
            </div>

            <div className="flex items-center justify-between gap-3 pt-2">
              <p className="text-xs text-[#5C6268]">
                Run quality validation before confirming import to inspect duplicates, missing values, and invalid dates or numbers.
              </p>
              <button
                type="button"
                onClick={handleRunValidation}
                disabled={validating}
                className={primaryBtnClass}
              >
                {validating ? 'Validating...' : 'Run Quality Check'}
              </button>
            </div>
          </section>

          {/* Raw Uploaded Data Preview */}
          <section className="bg-white border border-[#E5E0D8] rounded-xl overflow-hidden">
            <div className="px-6 py-4 border-b border-[#E5E0D8] flex items-center justify-between">
              <div>
                <h3 className="font-display text-sm font-semibold text-[#1F2421]">
                  Raw File Preview (First {preview.previewRows.length} of {preview.totalRows} rows)
                </h3>
                <p className="text-xs text-[#5C6268]">
                  Stored separately in staging — untouched by cleaning rules.
                </p>
              </div>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-[#FAF8F5] border-b border-[#E5E0D8] text-[#5C6268]">
                  <tr>
                    <th className="px-4 py-2.5 font-medium">#</th>
                    {preview.detectedColumns.map((col) => (
                      <th key={col} className="px-4 py-2.5 font-medium whitespace-nowrap">
                        {col}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#F0ECE4]">
                  {preview.previewRows.slice(0, 8).map((row, idx) => (
                    <tr key={idx} className="hover:bg-[#FAF8F5]">
                      <td className="px-4 py-2 font-mono text-[#8E9397]">{idx + 2}</td>
                      {preview.detectedColumns.map((col) => (
                        <td key={col} className="px-4 py-2 text-[#1F2421] max-w-[200px] truncate">
                          {row[col] || <span className="text-[#B5AEA2]">empty</span>}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {/* Step 3: Validation Report & Confirm */}
          {validation && (
            <section className="bg-white border border-[#E5E0D8] rounded-xl p-6 space-y-5">
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                <div>
                  <h2 className="font-display text-base font-semibold text-[#1F2421]">
                    Step 3 · Data Quality Report &amp; Confirmation
                  </h2>
                  <p className="mt-0.5 text-xs text-[#5C6268]">
                    Review detected anomalies before writing cleaned rows into live business records.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleConfirmImport}
                  disabled={
                    confirming ||
                    validation.validRows === 0 ||
                    (!cleaningOptions.skipInvalidRows && validation.invalidRows > 0)
                  }
                  className={primaryBtnClass}
                >
                  {confirming
                    ? 'Importing...'
                    : `Confirm Import (${validation.validRows} Clean Row${validation.validRows === 1 ? '' : 's'})`}
                </button>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
                <MetricTile label="Total Rows" value={String(validation.totalRows)} />
                <MetricTile label="Ready to Import" value={String(validation.validRows)} tone="positive" />
                <MetricTile
                  label="Missing Values"
                  value={String(validation.missingValueCount)}
                  tone={validation.missingValueCount > 0 ? 'warning' : 'neutral'}
                />
                <MetricTile
                  label="Duplicates"
                  value={String(validation.duplicateRows)}
                  tone={validation.duplicateRows > 0 ? 'warning' : 'neutral'}
                />
                <MetricTile
                  label="Invalid Dates"
                  value={String(validation.invalidDateCount)}
                  tone={validation.invalidDateCount > 0 ? 'danger' : 'neutral'}
                />
                <MetricTile
                  label="Invalid Numbers"
                  value={String(validation.invalidNumberCount)}
                  tone={validation.invalidNumberCount > 0 ? 'danger' : 'neutral'}
                />
              </div>

              {validation.issues.length > 0 ? (
                <div className="border border-[#E5E0D8] rounded-lg overflow-hidden">
                  <div className="px-4 py-3 bg-[#FAF8F5] border-b border-[#E5E0D8]">
                    <p className="text-xs font-semibold text-[#1F2421]">
                      Validation Findings ({validation.issues.length})
                    </p>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-[#E5E0D8] text-[#5C6268]">
                        <tr>
                          <th className="px-4 py-2 font-medium">Row</th>
                          <th className="px-4 py-2 font-medium">Issue Type</th>
                          <th className="px-4 py-2 font-medium">Field</th>
                          <th className="px-4 py-2 font-medium">Detail</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#F0ECE4]">
                        {pagedIssues.map((issue, idx) => (
                          <tr key={`${issue.rowNumber}-${idx}`}>
                            <td className="px-4 py-2 font-mono tabular-nums text-[#5C6268]">
                              Row {issue.rowNumber}
                            </td>
                            <td className="px-4 py-2 capitalize text-[#C45A28] font-medium whitespace-nowrap">
                              {issue.type.replace(/_/g, ' ')}
                            </td>
                            <td className="px-4 py-2 text-[#1F2421] whitespace-nowrap">{issue.field}</td>
                            <td className="px-4 py-2 text-[#373D39]">{issue.message}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <PaginationBar
                    page={issuesPage}
                    pageSize={PAGE_SIZE}
                    total={validation.issues.length}
                    onPageChange={setIssuesPage}
                  />
                </div>
              ) : (
                <div className="rounded-lg border border-[#C6D4BE] bg-[#F1F5EE] px-4 py-3 text-xs text-[#3B4B36]">
                  All {validation.validRows} row(s) passed validation with zero missing values, duplicates, or format errors.
                </div>
              )}
            </section>
          )}
        </div>
      )}

      {/* Import History */}
      <section className="bg-white border border-[#E5E0D8] rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-[#E5E0D8]">
          <h2 className="font-display text-base font-semibold text-[#1F2421]">Import History</h2>
          <p className="mt-0.5 text-xs text-[#5C6268]">
            Audit log of staged and confirmed spreadsheet imports. Original raw payloads remain stored separately from live business tables.
          </p>
        </div>

        {loadingHistory ? (
          <div className="p-8 text-center text-xs text-[#5C6268]">Loading import history...</div>
        ) : history.length === 0 ? (
          <div className="p-6">
            <EmptyState
              title="No spreadsheet imports yet"
              description="Upload a CSV or XLSX file above to preview columns, validate quality, and import clean business records."
            />
          </div>
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-[#FAF8F5] border-b border-[#E5E0D8] text-[#5C6268]">
                  <tr>
                    <th className="px-4 py-3 font-medium">File</th>
                    <th className="px-4 py-3 font-medium">Destination</th>
                    <th className="px-4 py-3 font-medium">Status</th>
                    <th className="px-4 py-3 font-medium text-right">Rows</th>
                    <th className="px-4 py-3 font-medium text-right">Imported</th>
                    <th className="px-4 py-3 font-medium text-right">Duplicates</th>
                    <th className="px-4 py-3 font-medium text-right">Invalid</th>
                    <th className="px-4 py-3 font-medium">Date</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#F0ECE4]">
                  {pagedHistory.map((item) => (
                    <tr key={item.id} className="hover:bg-[#FAF8F5]">
                      <td className="px-4 py-3 font-medium text-[#1F2421]">
                        {item.file_name}
                        <span className="ml-1.5 text-[11px] uppercase text-[#8E9397]">
                          {item.file_type}
                        </span>
                      </td>
                      <td className="px-4 py-3 capitalize text-[#373D39]">{item.target_entity}</td>
                      <td className="px-4 py-3">
                        <StatusText status={item.status} />
                      </td>
                      <td className="px-4 py-3 text-right font-mono tabular-nums">{item.total_rows}</td>
                      <td className="px-4 py-3 text-right font-mono tabular-nums text-[#3B4B36]">
                        {item.imported_rows}
                      </td>
                      <td className="px-4 py-3 text-right font-mono tabular-nums text-[#B45309]">
                        {item.duplicate_rows}
                      </td>
                      <td className="px-4 py-3 text-right font-mono tabular-nums text-[#C45A28]">
                        {item.invalid_rows}
                      </td>
                      <td className="px-4 py-3 text-[#5C6268] whitespace-nowrap">
                        {formatDate(item.confirmed_at || item.created_at)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <PaginationBar
              page={historyPage}
              pageSize={PAGE_SIZE}
              total={history.length}
              onPageChange={setHistoryPage}
            />
          </>
        )}
      </section>
    </div>
  );
}
