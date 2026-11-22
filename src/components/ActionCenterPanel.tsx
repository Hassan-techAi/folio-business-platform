import React, { useState } from 'react';
import { Check, RotateCcw, X } from 'lucide-react';
import { apiRequest } from '../lib/api';
import type { BusinessActionItem } from '../lib/types';
import { StatusText, secondaryBtnClass } from './ui';

interface ActionCenterPanelProps {
  actions: BusinessActionItem[];
  onUpdated?: () => void;
  compact?: boolean;
  emptyMessage?: string;
}

const CATEGORY_LABELS: Record<BusinessActionItem['category'], string> = {
  sales_decline: 'Sales Trend',
  overdue_payment: 'Overdue Payment',
  low_stock: 'Low Stock',
  expense_spike: 'Expense Variance',
  outstanding_balance: 'Customer Credit',
};

export function ActionCenterPanel({
  actions,
  onUpdated,
  compact = false,
  emptyMessage = 'No open action items right now. Folio evaluates sales trends, overdue payments, stock thresholds, expense changes, and customer balances from your recorded data.',
}: ActionCenterPanelProps) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState('');

  const updateStatus = async (id: string, status: 'open' | 'resolved' | 'dismissed') => {
    setError('');
    setBusyId(id);
    try {
      await apiRequest(`/api/actions/${id}`, {
        method: 'PATCH',
        body: { status },
      });
      onUpdated?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to update action item.');
    } finally {
      setBusyId(null);
    }
  };

  if (actions.length === 0) {
    return (
      <div className="bg-white border border-[#E5E0D8] rounded-lg px-6 py-8 text-center">
        <p className="text-sm font-medium text-[#1F2421]">Action Center Clear</p>
        <p className="mt-1 text-xs text-[#5C6268] max-w-lg mx-auto leading-relaxed">
          {emptyMessage}
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {error && (
        <div className="rounded-lg border border-[#F5C2A8] bg-[#FEF3EE] px-4 py-2.5 text-xs text-[#9A3412]">
          {error}
        </div>
      )}

      {actions.map((action) => {
        const isBusy = busyId === action.id;
        return (
          <article
            key={action.id}
            className="bg-white border border-[#E5E0D8] rounded-lg p-5 space-y-4"
          >
            <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3 pb-3 border-b border-[#F0ECE4]">
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-2 text-xs text-[#5C6268] flex-wrap">
                  <span className="font-medium text-[#373D39]">
                    {CATEGORY_LABELS[action.category]}
                  </span>
                  <span aria-hidden="true">·</span>
                  <StatusText status={action.severity} />
                  <span aria-hidden="true">·</span>
                  <StatusText status={action.status} />
                </div>
                <h3 className="font-display text-base font-semibold text-[#1F2421]">
                  {action.title}
                </h3>
              </div>

              <div className="flex items-center gap-2 shrink-0 flex-wrap">
                {action.status === 'open' ? (
                  <>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => updateStatus(action.id, 'resolved')}
                      className="inline-flex items-center gap-1.5 rounded-md bg-[#4A5D44] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#3B4B36] disabled:opacity-50 whitespace-nowrap cursor-pointer"
                    >
                      <Check className="w-3.5 h-3.5" />
                      <span>Mark Resolved</span>
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => updateStatus(action.id, 'dismissed')}
                      className={`${secondaryBtnClass} !px-3 !py-1.5 !text-xs`}
                    >
                      <X className="w-3.5 h-3.5" />
                      <span>Dismiss</span>
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => updateStatus(action.id, 'open')}
                    className={`${secondaryBtnClass} !px-3 !py-1.5 !text-xs`}
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>Reopen</span>
                  </button>
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
              <div>
                <p className="font-medium text-[#5C6268]">What happened</p>
                <p className="mt-1 text-[#1F2421] leading-relaxed">{action.what_happened}</p>
              </div>
              <div>
                <p className="font-medium text-[#5C6268]">Supporting metric &amp; date range</p>
                <p className="mt-1 font-mono font-semibold text-[#1F2421] tabular-nums">
                  {action.supporting_metric}
                </p>
                <p className="mt-0.5 text-[#5C6268]">{action.date_range}</p>
              </div>
              <div>
                <p className="font-medium text-[#5C6268]">Why it matters</p>
                <p className="mt-1 text-[#373D39] leading-relaxed">{action.why_it_matters}</p>
              </div>
              <div>
                <p className="font-medium text-[#5C6268]">Suggested next action</p>
                <p className="mt-1 text-[#1F2421] leading-relaxed">{action.suggested_action}</p>
              </div>
            </div>

            {!compact && action.supporting_records.length > 0 && (
              <div className="pt-3 border-t border-[#F0ECE4]">
                <p className="text-xs font-medium text-[#5C6268] mb-2">
                  Supporting records &amp; calculation inputs
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                  {action.supporting_records.map((rec, idx) => (
                    <div
                      key={idx}
                      className="rounded-md border border-[#E5E0D8] bg-[#FAF8F5] px-3 py-2 text-[11px] text-[#373D39] space-y-0.5"
                    >
                      {Object.entries(rec).map(([k, v]) => (
                        <div key={k} className="flex items-center justify-between gap-2">
                          <span className="text-[#5C6268] capitalize">
                            {k.replace(/([A-Z])/g, ' $1').trim()}
                          </span>
                          <span className="font-mono tabular-nums text-[#1F2421] truncate max-w-[160px]">
                            {String(v ?? '—')}
                          </span>
                        </div>
                      ))}
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="pt-2 border-t border-[#F0ECE4] text-[11px] text-[#6A706C]">
              <span className="font-medium text-[#5C6268]">Data limitations: </span>
              {action.data_limitations}
            </div>
          </article>
        );
      })}
    </div>
  );
}
