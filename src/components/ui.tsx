import React, { useEffect } from 'react';
import { X } from 'lucide-react';
import { FolioLogo } from './FolioLogo';

export function PageHeader({
  title,
  subtitle,
  actions,
}: {
  title: string;
  subtitle?: string;
  actions?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between pb-6 border-b border-[#E5E0D8]">
      <div className="min-w-0">
        <h1 className="font-display text-2xl font-bold tracking-tight text-[#1F2421]">
          {title}
        </h1>
        {subtitle && (
          <p className="mt-1 text-sm text-[#5C6268] max-w-2xl">{subtitle}</p>
        )}
      </div>
      {actions && (
        <div className="flex items-center gap-2.5 shrink-0 flex-wrap">{actions}</div>
      )}
    </div>
  );
}

export function MetricTile({
  label,
  value,
  subtext,
  tone = 'neutral',
}: {
  label: string;
  value: string;
  subtext?: string;
  tone?: 'neutral' | 'positive' | 'warning' | 'danger';
}) {
  const toneClass =
    tone === 'positive'
      ? 'text-[#3B4B36]'
      : tone === 'warning'
        ? 'text-[#B45309]'
        : tone === 'danger'
          ? 'text-[#C45A28]'
          : 'text-[#1F2421]';

  return (
    <div className="bg-white border border-[#E5E0D8] rounded-lg p-5">
      <p className="text-xs font-medium text-[#5C6268]">{label}</p>
      <p className={`mt-2 font-mono text-2xl font-semibold tabular-nums tracking-tight ${toneClass}`}>
        {value}
      </p>
      {subtext && <p className="mt-1.5 text-xs text-[#6A706C] leading-relaxed">{subtext}</p>}
    </div>
  );
}

export function KpiCard({
  label,
  value,
  delta,
}: {
  label: string;
  value: string;
  delta?: string;
}) {
  return <MetricTile label={label} value={value} subtext={delta} />;
}

export function ErrorBanner({
  message,
  onDismiss,
}: {
  message?: string | null;
  onDismiss?: () => void;
}) {
  if (!message) return null;
  return (
    <div
      role="alert"
      className="rounded-lg border border-[#C45A28]/35 bg-[#FEF3EE] px-4 py-3 text-xs text-[#9A3E14] flex items-center justify-between gap-3"
    >
      <span>{message}</span>
      {onDismiss && (
        <button
          type="button"
          onClick={onDismiss}
          className="text-[#9A3E14] hover:underline font-medium shrink-0 cursor-pointer"
        >
          Dismiss
        </button>
      )}
    </div>
  );
}

export function SuccessBanner({
  message,
  onDismiss,
}: {
  message?: string | null;
  onDismiss?: () => void;
}) {
  if (!message) return null;
  return (
    <div
      role="status"
      className="rounded-lg border border-[#4A5D44]/30 bg-[#F1F5EF] px-4 py-3 text-xs text-[#3B4B36] flex items-center justify-between gap-3"
    >
      <span>{message}</span>
      {onDismiss && (
        <button
          type="button"
          onClick={onDismiss}
          className="text-[#3B4B36] hover:underline font-medium shrink-0 cursor-pointer"
        >
          Dismiss
        </button>
      )}
    </div>
  );
}

export function StatusText({ status }: { status: string }) {
  const normalized = status.toLowerCase();
  let cls = 'text-[#5C6268]';
  let label = status.replace(/_/g, ' ');
  label = label.charAt(0).toUpperCase() + label.slice(1);

  if (['paid', 'settled', 'completed', 'active', 'inflow', 'verified', 'sent', 'delivered', 'confirmed', 'resolved'].includes(normalized)) {
    cls = 'text-[#3B4B36] font-medium';
  } else if (['partial', 'open', 'warning', 'queued', 'adjustment', 'low', 'scheduled', 'paused', 'test_mode', 'test_mode_logged', 'previewed', 'validated'].includes(normalized)) {
    cls = 'text-[#B45309] font-medium';
    if (normalized === 'test_mode') label = 'Test / Demo Mode';
    if (normalized === 'test_mode_logged') label = 'Test Mode Logged';
  } else if (['unpaid', 'overdue', 'critical', 'returned', 'outflow', 'disabled', 'failed', 'cancelled'].includes(normalized)) {
    cls = 'text-[#C45A28] font-medium';
  } else if (['not_configured', 'dismissed', 'demo_workspace_blocked'].includes(normalized)) {
    cls = 'text-[#5C6268] font-medium';
    if (normalized === 'not_configured') label = 'Not configured';
    if (normalized === 'demo_workspace_blocked') label = 'Demo Mode (Live SMS Blocked)';
  }

  return <span className={`text-xs whitespace-nowrap ${cls}`}>{label}</span>;
}

export function PaginationBar({
  page,
  pageSize,
  total,
  onPageChange,
}: {
  page: number;
  pageSize: number;
  total: number;
  onPageChange: (nextPage: number) => void;
}) {
  if (total <= pageSize) return null;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(Math.max(1, page), totalPages);
  const start = (safePage - 1) * pageSize + 1;
  const end = Math.min(total, safePage * pageSize);

  return (
    <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 px-4 py-3 border-t border-[#E5E0D8] bg-[#FAF8F5] text-xs text-[#5C6268]">
      <span className="font-mono tabular-nums">
        Showing {start}–{end} of {total}
      </span>
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => onPageChange(safePage - 1)}
          disabled={safePage <= 1}
          className="px-3 py-1 rounded-md border border-[#D8D2C8] bg-white text-[#373D39] hover:bg-[#FAF8F5] disabled:opacity-40 cursor-pointer whitespace-nowrap"
        >
          Previous
        </button>
        <span className="font-mono tabular-nums px-1">
          Page {safePage} / {totalPages}
        </span>
        <button
          type="button"
          onClick={() => onPageChange(safePage + 1)}
          disabled={safePage >= totalPages}
          className="px-3 py-1 rounded-md border border-[#D8D2C8] bg-white text-[#373D39] hover:bg-[#FAF8F5] disabled:opacity-40 cursor-pointer whitespace-nowrap"
        >
          Next
        </button>
      </div>
    </div>
  );
}

export function EmptyState({
  title,
  description,
  action,
}: {
  title: string;
  description: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="bg-white border border-[#E5E0D8] rounded-lg px-6 py-12 text-center">
      <div className="flex justify-center mb-3">
        <FolioLogo compact size="sm" />
      </div>
      <h3 className="font-display text-base font-semibold text-[#1F2421]">{title}</h3>
      <p className="mt-1.5 text-sm text-[#5C6268] max-w-md mx-auto">{description}</p>
      {action && <div className="mt-5 flex justify-center">{action}</div>}
    </div>
  );
}

export function SegmentedTabs<T extends string>({
  tabs,
  active,
  onChange,
}: {
  tabs: Array<{ id: T; label: string }>;
  active: T;
  onChange: (id: T) => void;
}) {
  return (
    <div className="inline-flex items-center gap-1 p-1 bg-[#F3EFE8] border border-[#E5E0D8] rounded-lg overflow-x-auto max-w-full">
      {tabs.map((tab) => (
        <button
          key={tab.id}
          type="button"
          onClick={() => onChange(tab.id)}
          className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
            active === tab.id
              ? 'bg-white text-[#1F2421] shadow-xs'
              : 'text-[#5C6268] hover:text-[#1F2421]'
          }`}
        >
          {tab.label}
        </button>
      ))}
    </div>
  );
}

export function Modal({
  open,
  onClose,
  title,
  subtitle,
  children,
  maxWidth = 'max-w-xl',
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  children: React.ReactNode;
  maxWidth?: string;
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#1F2421]/45 p-4 overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-labelledby="modal-title"
    >
      <div className={`bg-white border border-[#E5E0D8] rounded-xl w-full ${maxWidth} max-h-[90vh] flex flex-col shadow-xl`}>
        <div className="flex items-start justify-between gap-4 px-6 py-4 border-b border-[#E5E0D8] shrink-0">
          <div>
            <h2 id="modal-title" className="font-display text-lg font-semibold text-[#1F2421]">
              {title}
            </h2>
            {subtitle && <p className="mt-0.5 text-xs text-[#5C6268]">{subtitle}</p>}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close dialog"
            className="p-1.5 text-[#5C6268] hover:text-[#1F2421] hover:bg-[#F3EFE8] rounded-md transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="p-6 overflow-y-auto">{children}</div>
      </div>
    </div>
  );
}

export const inputClass =
  'w-full rounded-md border border-[#D8D2C8] bg-white px-3 py-2 text-sm text-[#1F2421] placeholder:text-[#8E9397] focus:border-[#4A5D44] focus:outline-none focus:ring-2 focus:ring-[#4A5D44]/15 transition-colors';

export const labelClass = 'block text-xs font-medium text-[#373D39] mb-1.5';

export const primaryBtnClass =
  'inline-flex items-center justify-center gap-2 rounded-md bg-[#4A5D44] px-4 py-2 text-sm font-medium text-white hover:bg-[#3B4B36] disabled:opacity-50 disabled:cursor-not-allowed transition-colors whitespace-nowrap shrink-0 cursor-pointer';

export const accentBtnClass =
  'inline-flex items-center justify-center gap-2 rounded-md bg-[#C45A28] px-4 py-2 text-sm font-medium text-white hover:bg-[#A84A1E] disabled:opacity-50 disabled:cursor-not-allowed transition-colors whitespace-nowrap shrink-0 cursor-pointer';

export const secondaryBtnClass =
  'inline-flex items-center justify-center gap-2 rounded-md border border-[#D8D2C8] bg-white px-4 py-2 text-sm font-medium text-[#373D39] hover:bg-[#FAF8F5] hover:text-[#1F2421] disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer';
