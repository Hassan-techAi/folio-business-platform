import React, { useCallback, useEffect, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { apiRequest, formatDate, formatMoney, todayIso } from '../../lib/api';
import { useAuth } from '../../context/AuthContext';
import type { CustomerRecord, ExpenseRecord, PaymentRecord, ReceivableRecord } from '../../lib/types';
import {
  EmptyState,
  inputClass,
  labelClass,
  MetricTile,
  Modal,
  PageHeader,
  PaginationBar,
  primaryBtnClass,
  secondaryBtnClass,
  SegmentedTabs,
  StatusText,
} from '../../components/ui';

type FinanceTab = 'receivables' | 'payments' | 'expenses' | 'overview';
const PAGE_SIZE = 15;

interface FinancialSummary {
  accounting: {
    salesCount: number;
    revenue: number;
    cogs: number | null;
    cogsCoverage: { totalLineItems: number; lineItemsWithPurchaseCost: number; complete: boolean };
    expenses: number;
    grossProfit: number | null;
    netProfit: number | null;
    profitMarginPercent: number | null;
    note: string;
  };
  cashFlow: {
    cashInflow: number;
    cashOutflow: number;
    netCashFlow: number;
    outstandingReceivables: number;
    note: string;
  };
}

const EXPENSE_CATEGORIES = [
  'Rent & Utilities',
  'Inventory Procurement',
  'Payroll & Wages',
  'Transport & Logistics',
  'Marketing & Advertising',
  'Packaging & Supplies',
  'Maintenance & Repairs',
  'Software & Subscriptions',
  'Miscellaneous',
];

const PAYMENT_METHODS = ['Cash', 'Bank Transfer', 'Card', 'Mobile Money / UPI', 'Cheque'];

export function FinancePage() {
  const { business, hasPermission } = useAuth();
  const currency = business?.currency || 'USD';
  const canManage = hasPermission('manage_finance');
  const canManageReminders = hasPermission('manage_notifications');
  const canViewCustomers = hasPermission('view_customers');

  const [tab, setTab] = useState<FinanceTab>('receivables');
  const [receivables, setReceivables] = useState<ReceivableRecord[]>([]);
  const [payments, setPayments] = useState<PaymentRecord[]>([]);
  const [expenses, setExpenses] = useState<ExpenseRecord[]>([]);
  const [recPage, setRecPage] = useState(1);
  const [payPage, setPayPage] = useState(1);
  const [expPage, setExpPage] = useState(1);
  const [dailyExpenseTotal, setDailyExpenseTotal] = useState(0);
  const [monthlyExpenseTotal, setMonthlyExpenseTotal] = useState(0);
  const [summary, setSummary] = useState<FinancialSummary | null>(null);
  const [customers, setCustomers] = useState<CustomerRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Modals
  const [creditModal, setCreditModal] = useState(false);
  const [payRecModal, setPayRecModal] = useState<ReceivableRecord | null>(null);
  const [paymentModal, setPaymentModal] = useState(false);
  const [expenseModal, setExpenseModal] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Credit form (with Section 6 Automatic Payment Reminder controls)
  const [crCustomerId, setCrCustomerId] = useState('');
  const [crAmount, setCrAmount] = useState('');
  const [crPaid, setCrPaid] = useState('0');
  const [crDueDate, setCrDueDate] = useState(
    new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
  );
  const [crNotes, setCrNotes] = useState('');
  const [crSmsEnabled, setCrSmsEnabled] = useState(true);
  const [crCustomerConsent, setCrCustomerConsent] = useState(false);
  const [crFollowupDays, setCrFollowupDays] = useState('3');
  const [crMaxFollowups, setCrMaxFollowups] = useState('3');

  // Pay receivable form
  const [prAmount, setPrAmount] = useState('');
  const [prMethod, setPrMethod] = useState('Cash');
  const [prDate, setPrDate] = useState(todayIso());
  const [prRef, setPrRef] = useState('');
  const [prNotes, setPrNotes] = useState('');

  // Direct payment form
  const [pmDirection, setPmDirection] = useState<'inflow' | 'outflow'>('inflow');
  const [pmCustomerId, setPmCustomerId] = useState('');
  const [pmAmount, setPmAmount] = useState('');
  const [pmMethod, setPmMethod] = useState('Bank Transfer');
  const [pmDate, setPmDate] = useState(todayIso());
  const [pmRef, setPmRef] = useState('');
  const [pmNotes, setPmNotes] = useState('');

  // Expense form
  const [exCategory, setExCategory] = useState(EXPENSE_CATEGORIES[0]);
  const [exAmount, setExAmount] = useState('');
  const [exDate, setExDate] = useState(todayIso());
  const [exMethod, setExMethod] = useState('Cash');
  const [exVendor, setExVendor] = useState('');
  const [exNotes, setExNotes] = useState('');

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [recRes, payRes, expRes, sumRes, custRes] = await Promise.all([
        apiRequest<{ receivables: ReceivableRecord[] }>('/api/finance/receivables'),
        apiRequest<{ payments: PaymentRecord[] }>('/api/finance/payments'),
        apiRequest<{ expenses: ExpenseRecord[]; dailyTotal: number; monthlyTotal: number }>(
          '/api/finance/expenses'
        ),
        apiRequest<FinancialSummary>('/api/finance/summary'),
        canViewCustomers
          ? apiRequest<{ customers: CustomerRecord[] }>('/api/customers')
          : Promise.resolve({ customers: [] as CustomerRecord[] }),
      ]);
      setReceivables(recRes.receivables);
      setPayments(payRes.payments);
      setExpenses(expRes.expenses);
      setDailyExpenseTotal(expRes.dailyTotal);
      setMonthlyExpenseTotal(expRes.monthlyTotal);
      setSummary(sumRes);
      setCustomers(custRes.customers);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load financial records.');
    } finally {
      setLoading(false);
    }
  }, [canViewCustomers]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleSelectCreditCustomer = (cid: string) => {
    setCrCustomerId(cid);
    const cust = customers.find((c) => c.id === cid);
    if (cust) {
      setCrCustomerConsent(cust.sms_consent === 1 && cust.sms_opted_out !== 1);
    } else {
      setCrCustomerConsent(false);
    }
  };

  const handleAddCredit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setNotice(null);
    setSubmitting(true);
    try {
      const res = await apiRequest<{
        id: string;
        reminder?: { scheduled: boolean; reason?: string };
      }>('/api/finance/receivables', {
        method: 'POST',
        body: {
          customerId: crCustomerId,
          originalAmount: Number(crAmount),
          amountPaid: Number(crPaid || 0),
          dueDate: crDueDate,
          notes: crNotes,
          smsReminderEnabled: crSmsEnabled,
          customerSmsConsent: crCustomerConsent,
          followupIntervalDays: Number(crFollowupDays) || 3,
          maxFollowups: Number(crMaxFollowups) || 3,
        },
      });
      setCreditModal(false);
      setCrAmount('');
      setCrPaid('0');
      setCrNotes('');
      if (res.reminder?.scheduled) {
        setNotice(`Credit saved and payment reminder scheduled for ${formatDate(crDueDate)}.`);
      } else if (crSmsEnabled && res.reminder?.reason) {
        setNotice(`Credit saved. Reminder not scheduled: ${res.reminder.reason}`);
      }
      await loadAll();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to record credit.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleReminderAction = async (reminderId: string, action: 'pause' | 'resume' | 'cancel') => {
    setError(null);
    setNotice(null);
    try {
      await apiRequest(`/api/reminders/${reminderId}`, {
        method: 'PATCH',
        body: { action },
      });
      setNotice(`Payment reminder ${action === 'pause' ? 'paused' : action === 'resume' ? 'resumed' : 'cancelled'}.`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to update reminder.');
    }
  };

  const handleScheduleReminder = async (receivableId: string) => {
    setError(null);
    setNotice(null);
    try {
      await apiRequest('/api/reminders/schedule', {
        method: 'POST',
        body: { receivableId },
      });
      setNotice('Payment reminder scheduled for due date.');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to schedule reminder.');
    }
  };

  const handlePayReceivable = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!payRecModal) return;
    setFormError(null);
    setNotice(null);
    setSubmitting(true);
    try {
      const res = await apiRequest<{
        remaining: number;
        cancelledReminders?: number;
      }>(`/api/finance/receivables/${payRecModal.id}/pay`, {
        method: 'POST',
        body: {
          amount: Number(prAmount),
          paymentMethod: prMethod,
          paymentDate: prDate,
          referenceNumber: prRef,
          notes: prNotes,
        },
      });
      setPayRecModal(null);
      setPrAmount('');
      setPrRef('');
      setPrNotes('');
      if (res.remaining <= 0.009) {
        setNotice(
          res.cancelledReminders && res.cancelledReminders > 0
            ? 'Balance settled in full. Future payment reminders were automatically cancelled.'
            : 'Balance settled in full.'
        );
      }
      await loadAll();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to record payment.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleAddPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setSubmitting(true);
    try {
      await apiRequest('/api/finance/payments', {
        method: 'POST',
        body: {
          direction: pmDirection,
          customerId: pmCustomerId || null,
          amount: Number(pmAmount),
          paymentMethod: pmMethod,
          paymentDate: pmDate,
          referenceNumber: pmRef,
          notes: pmNotes,
        },
      });
      setPaymentModal(false);
      setPmAmount('');
      setPmRef('');
      setPmNotes('');
      await loadAll();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to record payment.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleAddExpense = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setSubmitting(true);
    try {
      await apiRequest('/api/finance/expenses', {
        method: 'POST',
        body: {
          category: exCategory,
          amount: Number(exAmount),
          expenseDate: exDate,
          paymentMethod: exMethod,
          vendor: exVendor,
          notes: exNotes,
        },
      });
      setExpenseModal(false);
      setExAmount('');
      setExVendor('');
      setExNotes('');
      await loadAll();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to record expense.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeleteExpense = async (id: string) => {
    try {
      await apiRequest(`/api/finance/expenses/${id}`, { method: 'DELETE' });
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to remove expense.');
    }
  };

  const selectedCustomer = customers.find((c) => c.id === crCustomerId);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Accounts & Finance"
        subtitle="Manage customer receivables (Udhaar), automatic payment reminders, payment inflows and outflows, expenses, and financial health."
        actions={
          canManage ? (
            <>
              <button
                type="button"
                onClick={() => {
                  setFormError(null);
                  setCreditModal(true);
                }}
                className={primaryBtnClass}
              >
                <Plus className="w-4 h-4" />
                <span>Record Credit</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setFormError(null);
                  setExpenseModal(true);
                }}
                className={secondaryBtnClass}
              >
                <Plus className="w-4 h-4" />
                <span>Add Expense</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setFormError(null);
                  setPaymentModal(true);
                }}
                className={secondaryBtnClass}
              >
                <span>Record Payment</span>
              </button>
            </>
          ) : null
        }
      />

      <SegmentedTabs
        active={tab}
        onChange={setTab}
        tabs={[
          { id: 'receivables', label: 'Udhaar / Receivables' },
          { id: 'payments', label: 'Payments Ledger' },
          { id: 'expenses', label: 'Expenses' },
          { id: 'overview', label: 'Profit & Cash Flow' },
        ]}
      />

      {error && (
        <div className="rounded-lg border border-[#C45A28]/30 bg-[#FEF3EE] px-4 py-3 text-xs text-[#9A3E14]">
          {error}
        </div>
      )}
      {notice && (
        <div className="rounded-lg border border-[#E5E0D8] bg-white px-4 py-3 text-xs text-[#373D39]">
          {notice}
        </div>
      )}

      {loading ? (
        <div className="bg-white border border-[#E5E0D8] rounded-lg p-8 text-center text-sm text-[#5C6268]">
          Loading financial records...
        </div>
      ) : (
        <>
          {/* TAB A: RECEIVABLES / UDHAAR */}
          {tab === 'receivables' && (
            receivables.length === 0 ? (
              <EmptyState
                title="No customer receivables recorded"
                description="Unpaid or partially paid customer sales appear here automatically, or you can log a standalone credit entry with automatic payment reminders."
                action={
                  canManage ? (
                    <button type="button" onClick={() => setCreditModal(true)} className={primaryBtnClass}>
                      <Plus className="w-4 h-4" />
                      <span>Record Customer Credit</span>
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
                        <th className="py-3 px-5">Customer</th>
                        <th className="py-3 px-4">Due Date</th>
                        <th className="py-3 px-4">Status</th>
                        <th className="py-3 px-4">SMS Reminder</th>
                        <th className="py-3 px-4 text-right">Original</th>
                        <th className="py-3 px-4 text-right">Paid</th>
                        <th className="py-3 px-4 text-right">Remaining</th>
                        <th className="py-3 px-5 text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#F0ECE4] text-sm">
                      {receivables.slice((recPage - 1) * PAGE_SIZE, recPage * PAGE_SIZE).map((rec) => (
                        <tr key={rec.id} className="hover:bg-[#FAF8F5]">
                          <td className="py-3 px-5">
                            <p className="font-medium text-[#1F2421]">{rec.customer_name}</p>
                            <p className="text-xs text-[#5C6268]">
                              <span className="font-mono">{rec.customer_phone}</span>
                              {rec.sale_number ? ` · ${rec.sale_number}` : ''}
                            </p>
                          </td>
                          <td className="py-3 px-4 text-xs text-[#5C6268] whitespace-nowrap">
                            {formatDate(rec.due_date)}
                          </td>
                          <td className="py-3 px-4">
                            <StatusText status={rec.status} />
                          </td>
                          <td className="py-3 px-4 text-xs">
                            {rec.remaining_balance <= 0.009 ? (
                              <span className="text-[#8E9397]">Cancelled (paid)</span>
                            ) : rec.active_reminder ? (
                              <div className="space-y-0.5">
                                <div className="flex items-center gap-2">
                                  <StatusText status={rec.active_reminder.status} />
                                  <span className="text-[#5C6268] font-mono text-[11px]">
                                    {rec.active_reminder.scheduled_date}
                                  </span>
                                </div>
                                {canManageReminders && (
                                  <div className="flex items-center gap-2">
                                    {rec.active_reminder.status === 'scheduled' ? (
                                      <button
                                        type="button"
                                        onClick={() => handleReminderAction(rec.active_reminder!.id, 'pause')}
                                        className="text-[11px] font-medium text-[#5C6268] hover:text-[#1F2421] hover:underline cursor-pointer"
                                      >
                                        Pause
                                      </button>
                                    ) : (
                                      <button
                                        type="button"
                                        onClick={() => handleReminderAction(rec.active_reminder!.id, 'resume')}
                                        className="text-[11px] font-medium text-[#4A5D44] hover:underline cursor-pointer"
                                      >
                                        Resume
                                      </button>
                                    )}
                                  </div>
                                )}
                              </div>
                            ) : rec.sms_opted_out === 1 ? (
                              <span className="text-[#C45A28]">Opted out</span>
                            ) : rec.sms_consent !== 1 ? (
                              <span className="text-[#8E9397]">Consent required</span>
                            ) : canManageReminders ? (
                              <button
                                type="button"
                                onClick={() => handleScheduleReminder(rec.id)}
                                className="text-xs font-medium text-[#4A5D44] hover:underline cursor-pointer"
                              >
                                Schedule SMS
                              </button>
                            ) : (
                              <span className="text-[#8E9397]">Not scheduled</span>
                            )}
                          </td>
                          <td className="py-3 px-4 text-right font-mono text-xs tabular-nums">
                            {formatMoney(rec.original_amount, currency)}
                          </td>
                          <td className="py-3 px-4 text-right font-mono text-xs tabular-nums text-[#3B4B36]">
                            {formatMoney(rec.amount_paid, currency)}
                          </td>
                          <td className="py-3 px-4 text-right font-mono text-xs font-semibold tabular-nums text-[#1F2421]">
                            {formatMoney(rec.remaining_balance, currency)}
                          </td>
                          <td className="py-3 px-5 text-right">
                            {canManage && rec.remaining_balance > 0.009 ? (
                              <button
                                type="button"
                                onClick={() => {
                                  setFormError(null);
                                  setPrAmount(String(rec.remaining_balance));
                                  setPrDate(todayIso());
                                  setPayRecModal(rec);
                                }}
                                className="text-xs font-medium text-[#4A5D44] hover:underline cursor-pointer whitespace-nowrap"
                              >
                                Record Payment
                              </button>
                            ) : (
                              <span className="text-xs text-[#8E9397]">Settled</span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <PaginationBar
                  page={recPage}
                  pageSize={PAGE_SIZE}
                  total={receivables.length}
                  onPageChange={setRecPage}
                />
              </div>
            )
          )}

          {/* TAB B: PAYMENTS LEDGER */}
          {tab === 'payments' && (
            payments.length === 0 ? (
              <EmptyState
                title="No payment transactions yet"
                description="Payments from sales, receivables, invoices, expenses, and manual transfers appear in this unified ledger."
              />
            ) : (
              <div className="bg-white border border-[#E5E0D8] rounded-lg overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-[#E5E0D8] text-xs font-medium text-[#5C6268]">
                        <th className="py-3 px-5">Date</th>
                        <th className="py-3 px-4">Direction</th>
                        <th className="py-3 px-4">Method</th>
                        <th className="py-3 px-4">Counterparty / Notes</th>
                        <th className="py-3 px-4">Reference</th>
                        <th className="py-3 px-5 text-right">Amount</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#F0ECE4] text-sm">
                      {payments.slice((payPage - 1) * PAGE_SIZE, payPage * PAGE_SIZE).map((p) => (
                        <tr key={p.id} className="hover:bg-[#FAF8F5]">
                          <td className="py-3 px-5 text-xs text-[#5C6268] whitespace-nowrap">
                            {formatDate(p.payment_date)}
                          </td>
                          <td className="py-3 px-4">
                            <StatusText status={p.direction} />
                          </td>
                          <td className="py-3 px-4 text-xs text-[#373D39]">{p.payment_method}</td>
                          <td className="py-3 px-4 text-xs text-[#373D39]">
                            {p.customer_name ? `${p.customer_name} — ` : ''}
                            {p.notes || 'Recorded payment'}
                          </td>
                          <td className="py-3 px-4 font-mono text-xs text-[#5C6268]">
                            {p.reference_number || '—'}
                          </td>
                          <td
                            className={`py-3 px-5 text-right font-mono text-xs font-semibold tabular-nums ${
                              p.direction === 'inflow' ? 'text-[#3B4B36]' : 'text-[#C45A28]'
                            }`}
                          >
                            {p.direction === 'inflow' ? '+' : '-'}
                            {formatMoney(p.amount, currency)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <PaginationBar
                  page={payPage}
                  pageSize={PAGE_SIZE}
                  total={payments.length}
                  onPageChange={setPayPage}
                />
              </div>
            )
          )}

          {/* TAB C: EXPENSES */}
          {tab === 'expenses' && (
            <div className="space-y-6">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <MetricTile
                  label="Today's Expenses"
                  value={formatMoney(dailyExpenseTotal, currency)}
                  subtext={`Recorded on ${formatDate(todayIso())}`}
                />
                <MetricTile
                  label="This Month's Expenses"
                  value={formatMoney(monthlyExpenseTotal, currency)}
                  subtext="Current calendar month total"
                />
              </div>

              {expenses.length === 0 ? (
                <EmptyState
                  title="No expenses recorded"
                  description="Track rent, wages, supplies, utilities, and logistics to understand true profitability."
                  action={
                    canManage ? (
                      <button type="button" onClick={() => setExpenseModal(true)} className={primaryBtnClass}>
                        <Plus className="w-4 h-4" />
                        <span>Add First Expense</span>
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
                          <th className="py-3 px-5">Date</th>
                          <th className="py-3 px-4">Category</th>
                          <th className="py-3 px-4">Vendor & Notes</th>
                          <th className="py-3 px-4">Method</th>
                          <th className="py-3 px-4 text-right">Amount</th>
                          {canManage && <th className="py-3 px-5 text-right">Action</th>}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#F0ECE4] text-sm">
                        {expenses.slice((expPage - 1) * PAGE_SIZE, expPage * PAGE_SIZE).map((ex) => (
                          <tr key={ex.id} className="hover:bg-[#FAF8F5]">
                            <td className="py-3 px-5 text-xs text-[#5C6268] whitespace-nowrap">
                              {formatDate(ex.expense_date)}
                            </td>
                            <td className="py-3 px-4 font-medium text-[#1F2421]">{ex.category}</td>
                            <td className="py-3 px-4 text-xs text-[#5C6268]">
                              {ex.vendor ? `${ex.vendor} · ` : ''}
                              {ex.notes || '—'}
                            </td>
                            <td className="py-3 px-4 text-xs text-[#5C6268]">{ex.payment_method}</td>
                            <td className="py-3 px-4 text-right font-mono text-xs font-semibold tabular-nums text-[#1F2421]">
                              {formatMoney(ex.amount, currency)}
                            </td>
                            {canManage && (
                              <td className="py-3 px-5 text-right">
                                <button
                                  type="button"
                                  onClick={() => handleDeleteExpense(ex.id)}
                                  aria-label="Delete expense"
                                  className="p-1 text-[#8E9397] hover:text-[#C45A28] cursor-pointer"
                                >
                                  <Trash2 className="w-4 h-4" />
                                </button>
                              </td>
                            )}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <PaginationBar
                    page={expPage}
                    pageSize={PAGE_SIZE}
                    total={expenses.length}
                    onPageChange={setExpPage}
                  />
                </div>
              )}
            </div>
          )}

          {/* TAB D: PROFIT & CASH FLOW OVERVIEW */}
          {tab === 'overview' && summary && (
            <div className="space-y-8">
              <section className="space-y-4">
                <div>
                  <h2 className="font-display text-base font-semibold text-[#1F2421]">
                    Profitability (Accrual Basis)
                  </h2>
                  <p className="text-xs text-[#5C6268] mt-0.5">{summary.accounting.note}</p>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                  <MetricTile
                    label="Recorded Revenue"
                    value={formatMoney(summary.accounting.revenue, currency)}
                    subtext={`${summary.accounting.salesCount} completed sales`}
                  />
                  <MetricTile
                    label="Cost of Goods Sold (COGS)"
                    value={
                      summary.accounting.cogs !== null
                        ? formatMoney(summary.accounting.cogs, currency)
                        : 'Insufficient data'
                    }
                    subtext={`${summary.accounting.cogsCoverage.lineItemsWithPurchaseCost} of ${summary.accounting.cogsCoverage.totalLineItems} sold lines have recorded purchase cost`}
                  />
                  <MetricTile
                    label="Operating Expenses"
                    value={formatMoney(summary.accounting.expenses, currency)}
                    subtext="Total recorded expenses"
                  />
                  <MetricTile
                    label="Gross Profit"
                    value={
                      summary.accounting.grossProfit !== null
                        ? formatMoney(summary.accounting.grossProfit, currency)
                        : 'Insufficient data'
                    }
                    tone={
                      summary.accounting.grossProfit !== null && summary.accounting.grossProfit >= 0
                        ? 'positive'
                        : 'neutral'
                    }
                    subtext="Revenue minus COGS (requires complete cost basis)"
                  />
                  <MetricTile
                    label="Net Profit"
                    value={
                      summary.accounting.netProfit !== null
                        ? formatMoney(summary.accounting.netProfit, currency)
                        : 'Insufficient data'
                    }
                    tone={
                      summary.accounting.netProfit === null
                        ? 'neutral'
                        : summary.accounting.netProfit >= 0
                          ? 'positive'
                          : 'danger'
                    }
                    subtext="Gross profit minus operating expenses"
                  />
                  <MetricTile
                    label="Net Profit Margin"
                    value={
                      summary.accounting.profitMarginPercent !== null
                        ? `${summary.accounting.profitMarginPercent}%`
                        : 'Not available'
                    }
                    subtext="Net profit divided by revenue"
                  />
                </div>
              </section>

              <section className="space-y-4 pt-6 border-t border-[#E5E0D8]">
                <div>
                  <h2 className="font-display text-base font-semibold text-[#1F2421]">
                    Cash Flow (Payment Ledger Basis)
                  </h2>
                  <p className="text-xs text-[#5C6268] mt-0.5">{summary.cashFlow.note}</p>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                  <MetricTile
                    label="Cash Inflow"
                    value={formatMoney(summary.cashFlow.cashInflow, currency)}
                    tone="positive"
                    subtext="Actual money received"
                  />
                  <MetricTile
                    label="Cash Outflow"
                    value={formatMoney(summary.cashFlow.cashOutflow, currency)}
                    tone="danger"
                    subtext="Expenses, refunds, and payouts"
                  />
                  <MetricTile
                    label="Net Cash Movement"
                    value={formatMoney(summary.cashFlow.netCashFlow, currency)}
                    tone={summary.cashFlow.netCashFlow >= 0 ? 'positive' : 'danger'}
                    subtext="Inflow minus outflow"
                  />
                  <MetricTile
                    label="Uncollected Receivables"
                    value={formatMoney(summary.cashFlow.outstandingReceivables, currency)}
                    tone={summary.cashFlow.outstandingReceivables > 0 ? 'warning' : 'neutral'}
                    subtext="Billed credit not yet collected"
                  />
                </div>
              </section>
            </div>
          )}
        </>
      )}

      {/* Record Credit Modal */}
      <Modal
        open={creditModal}
        onClose={() => setCreditModal(false)}
        title="Record Customer Credit (Udhaar)"
        subtitle="Automatically schedules due-date SMS reminders when customer consent is confirmed."
      >
        <form onSubmit={handleAddCredit} className="space-y-4">
          {formError && (
            <p className="text-xs text-[#9A3E14] bg-[#FEF3EE] border border-[#C45A28]/30 rounded p-2.5">
              {formError}
            </p>
          )}
          <div>
            <label className={labelClass}>Customer</label>
            <select
              required
              value={crCustomerId}
              onChange={(e) => handleSelectCreditCustomer(e.target.value)}
              className={inputClass}
            >
              <option value="">Select a customer</option>
              {customers.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} ({c.phone})
                </option>
              ))}
            </select>
          </div>
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className={labelClass}>Original Credit Amount</label>
              <input
                type="number"
                min="0.01"
                step="0.01"
                required
                value={crAmount}
                onChange={(e) => setCrAmount(e.target.value)}
                className={`${inputClass} font-mono`}
              />
            </div>
            <div>
              <label className={labelClass}>Initial Amount Paid</label>
              <input
                type="number"
                min="0"
                step="0.01"
                value={crPaid}
                onChange={(e) => setCrPaid(e.target.value)}
                className={`${inputClass} font-mono`}
              />
            </div>
          </div>
          <div>
            <label className={labelClass}>Due Date</label>
            <input
              type="date"
              required
              value={crDueDate}
              onChange={(e) => setCrDueDate(e.target.value)}
              className={`${inputClass} font-mono`}
            />
          </div>

          {/* Automatic Payment Reminder Section */}
          <div className="rounded-md border border-[#E5E0D8] bg-[#FAF8F5] p-3.5 space-y-3">
            <label className="flex items-center gap-2 text-xs font-medium text-[#1F2421] cursor-pointer">
              <input
                type="checkbox"
                checked={crSmsEnabled}
                onChange={(e) => setCrSmsEnabled(e.target.checked)}
                className="accent-[#4A5D44]"
              />
              <span>Enable automatic SMS payment reminder on due date</span>
            </label>

            {crSmsEnabled && (
              <>
                <label className="flex items-start gap-2 text-xs text-[#373D39] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={crCustomerConsent}
                    disabled={selectedCustomer?.sms_opted_out === 1}
                    onChange={(e) => setCrCustomerConsent(e.target.checked)}
                    className="mt-0.5 accent-[#4A5D44]"
                  />
                  <span>
                    {selectedCustomer?.sms_opted_out === 1
                      ? 'Customer has opted out of SMS reminders (cannot be scheduled).'
                      : 'Customer has given consent to receive payment reminder SMS messages.'}
                  </span>
                </label>

                <div className="grid grid-cols-2 gap-3 pt-1">
                  <div>
                    <label className={labelClass}>Follow-up Interval (days)</label>
                    <input
                      type="number"
                      min="1"
                      max="30"
                      value={crFollowupDays}
                      onChange={(e) => setCrFollowupDays(e.target.value)}
                      className={`${inputClass} font-mono`}
                    />
                  </div>
                  <div>
                    <label className={labelClass}>Max Follow-ups</label>
                    <input
                      type="number"
                      min="0"
                      max="10"
                      value={crMaxFollowups}
                      onChange={(e) => setCrMaxFollowups(e.target.value)}
                      className={`${inputClass} font-mono`}
                    />
                  </div>
                </div>
              </>
            )}
          </div>

          <div>
            <label className={labelClass}>Payment Notes</label>
            <input
              type="text"
              value={crNotes}
              onChange={(e) => setCrNotes(e.target.value)}
              placeholder="Reference or credit terms"
              className={inputClass}
            />
          </div>
          <div className="flex justify-end gap-2 pt-3 border-t border-[#E5E0D8]">
            <button type="button" onClick={() => setCreditModal(false)} className={secondaryBtnClass}>
              Cancel
            </button>
            <button type="submit" disabled={submitting} className={primaryBtnClass}>
              {submitting ? 'Saving...' : 'Save Credit Entry'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Pay Receivable Modal */}
      <Modal
        open={Boolean(payRecModal)}
        onClose={() => setPayRecModal(null)}
        title="Record Receivable Payment"
        subtitle={
          payRecModal
            ? `${payRecModal.customer_name} · Remaining: ${formatMoney(payRecModal.remaining_balance, currency)}`
            : undefined
        }
      >
        <form onSubmit={handlePayReceivable} className="space-y-4">
          {formError && (
            <p className="text-xs text-[#9A3E14] bg-[#FEF3EE] border border-[#C45A28]/30 rounded p-2.5">
              {formError}
            </p>
          )}
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className={labelClass}>Amount Received</label>
              <input
                type="number"
                min="0.01"
                step="0.01"
                required
                value={prAmount}
                onChange={(e) => setPrAmount(e.target.value)}
                className={`${inputClass} font-mono`}
              />
            </div>
            <div>
              <label className={labelClass}>Payment Date</label>
              <input
                type="date"
                required
                value={prDate}
                onChange={(e) => setPrDate(e.target.value)}
                className={`${inputClass} font-mono`}
              />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className={labelClass}>Payment Method</label>
              <select value={prMethod} onChange={(e) => setPrMethod(e.target.value)} className={inputClass}>
                {PAYMENT_METHODS.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className={labelClass}>Reference Number</label>
              <input
                type="text"
                value={prRef}
                onChange={(e) => setPrRef(e.target.value)}
                placeholder="Optional receipt / bank ref"
                className={inputClass}
              />
            </div>
          </div>
          <div>
            <label className={labelClass}>Notes</label>
            <input
              type="text"
              value={prNotes}
              onChange={(e) => setPrNotes(e.target.value)}
              className={inputClass}
            />
          </div>
          <p className="text-[11px] text-[#5C6268]">
            When full payment is received, any scheduled payment reminders for this receivable are
            automatically cancelled.
          </p>
          <div className="flex justify-end gap-2 pt-3 border-t border-[#E5E0D8]">
            <button type="button" onClick={() => setPayRecModal(null)} className={secondaryBtnClass}>
              Cancel
            </button>
            <button type="submit" disabled={submitting} className={primaryBtnClass}>
              {submitting ? 'Recording...' : 'Record Payment'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Record Standalone Payment Modal */}
      <Modal open={paymentModal} onClose={() => setPaymentModal(false)} title="Record Payment Transaction">
        <form onSubmit={handleAddPayment} className="space-y-4">
          {formError && (
            <p className="text-xs text-[#9A3E14] bg-[#FEF3EE] border border-[#C45A28]/30 rounded p-2.5">
              {formError}
            </p>
          )}
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className={labelClass}>Direction</label>
              <select
                value={pmDirection}
                onChange={(e) => setPmDirection(e.target.value as 'inflow' | 'outflow')}
                className={inputClass}
              >
                <option value="inflow">Received Payment (Inflow)</option>
                <option value="outflow">Outgoing Payment (Outflow)</option>
              </select>
            </div>
            <div>
              <label className={labelClass}>Amount</label>
              <input
                type="number"
                min="0.01"
                step="0.01"
                required
                value={pmAmount}
                onChange={(e) => setPmAmount(e.target.value)}
                className={`${inputClass} font-mono`}
              />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className={labelClass}>Method</label>
              <select value={pmMethod} onChange={(e) => setPmMethod(e.target.value)} className={inputClass}>
                {PAYMENT_METHODS.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className={labelClass}>Date</label>
              <input
                type="date"
                required
                value={pmDate}
                onChange={(e) => setPmDate(e.target.value)}
                className={`${inputClass} font-mono`}
              />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className={labelClass}>Customer (optional)</label>
              <select value={pmCustomerId} onChange={(e) => setPmCustomerId(e.target.value)} className={inputClass}>
                <option value="">None / General</option>
                {customers.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className={labelClass}>Reference #</label>
              <input type="text" value={pmRef} onChange={(e) => setPmRef(e.target.value)} className={inputClass} />
            </div>
          </div>
          <div>
            <label className={labelClass}>Notes</label>
            <input type="text" value={pmNotes} onChange={(e) => setPmNotes(e.target.value)} className={inputClass} />
          </div>
          <div className="flex justify-end gap-2 pt-3 border-t border-[#E5E0D8]">
            <button type="button" onClick={() => setPaymentModal(false)} className={secondaryBtnClass}>
              Cancel
            </button>
            <button type="submit" disabled={submitting} className={primaryBtnClass}>
              {submitting ? 'Saving...' : 'Save Payment'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Add Expense Modal */}
      <Modal open={expenseModal} onClose={() => setExpenseModal(false)} title="Record Business Expense">
        <form onSubmit={handleAddExpense} className="space-y-4">
          {formError && (
            <p className="text-xs text-[#9A3E14] bg-[#FEF3EE] border border-[#C45A28]/30 rounded p-2.5">
              {formError}
            </p>
          )}
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className={labelClass}>Category</label>
              <select value={exCategory} onChange={(e) => setExCategory(e.target.value)} className={inputClass}>
                {EXPENSE_CATEGORIES.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className={labelClass}>Amount</label>
              <input
                type="number"
                min="0.01"
                step="0.01"
                required
                value={exAmount}
                onChange={(e) => setExAmount(e.target.value)}
                className={`${inputClass} font-mono`}
              />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className={labelClass}>Date</label>
              <input
                type="date"
                required
                value={exDate}
                onChange={(e) => setExDate(e.target.value)}
                className={`${inputClass} font-mono`}
              />
            </div>
            <div>
              <label className={labelClass}>Payment Method</label>
              <select value={exMethod} onChange={(e) => setExMethod(e.target.value)} className={inputClass}>
                {PAYMENT_METHODS.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div>
            <label className={labelClass}>Vendor / Payee (optional)</label>
            <input
              type="text"
              value={exVendor}
              onChange={(e) => setExVendor(e.target.value)}
              placeholder="Supplier, landlord, or utility provider"
              className={inputClass}
            />
          </div>
          <div>
            <label className={labelClass}>Notes</label>
            <input
              type="text"
              value={exNotes}
              onChange={(e) => setExNotes(e.target.value)}
              placeholder="Brief description of expense"
              className={inputClass}
            />
          </div>
          <div className="flex justify-end gap-2 pt-3 border-t border-[#E5E0D8]">
            <button type="button" onClick={() => setExpenseModal(false)} className={secondaryBtnClass}>
              Cancel
            </button>
            <button type="submit" disabled={submitting} className={primaryBtnClass}>
              {submitting ? 'Saving...' : 'Save Expense'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
