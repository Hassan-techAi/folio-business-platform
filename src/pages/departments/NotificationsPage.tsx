import React, { useCallback, useEffect, useState } from 'react';
import { CheckCheck, Play, Send, ShieldAlert } from 'lucide-react';
import { apiRequest, formatDate, formatMoney } from '../../lib/api';
import { useAuth } from '../../context/AuthContext';
import type {
  BusinessActionItem,
  CustomerRecord,
  NotificationRecord,
  SmsReminderRecord,
} from '../../lib/types';
import { ActionCenterPanel } from '../../components/ActionCenterPanel';
import {
  EmptyState,
  inputClass,
  labelClass,
  PageHeader,
  primaryBtnClass,
  secondaryBtnClass,
  SegmentedTabs,
  StatusText,
} from '../../components/ui';

type NotifTab = 'actions' | 'alerts' | 'reminders' | 'manual' | 'preferences';

interface PreferencesState {
  overdue_alerts: number;
  low_stock_alerts: number;
  sales_alerts: number;
  unusual_expense_alerts: number;
  payment_reminders: number;
  sms_enabled: number;
}

interface SmsDeliveryLogRow {
  id: string;
  customer_name: string | null;
  phone: string;
  message_body: string;
  provider: string;
  mode: 'test_demo' | 'live';
  status: string;
  error_message: string;
  created_at: string;
}

interface SmsGatewayInfo {
  provider: string;
  configured: boolean;
  liveApproved: boolean;
  mode: 'test_demo' | 'live';
  notice: string;
}

interface BusinessSmsConfig {
  sms_sender_id: string;
  dlt_entity_id: string;
  dlt_template_id: string;
  reminder_followup_days: number;
  reminder_max_followups: number;
}

export function NotificationsPage() {
  const { business, hasPermission } = useAuth();
  const currency = business?.currency || 'USD';
  const canManage = hasPermission('manage_notifications');
  const canManageSettings = hasPermission('manage_settings');

  const canViewCustomers = hasPermission('view_customers');

  const [tab, setTab] = useState<NotifTab>('actions');
  const [actions, setActions] = useState<BusinessActionItem[]>([]);
  const [actionFilter, setActionFilter] = useState<'open' | 'resolved' | 'dismissed' | 'all'>('open');
  const [notifications, setNotifications] = useState<NotificationRecord[]>([]);
  const [reminders, setReminders] = useState<SmsReminderRecord[]>([]);
  const [deliveryLogs, setDeliveryLogs] = useState<SmsDeliveryLogRow[]>([]);
  const [gateway, setGateway] = useState<SmsGatewayInfo>({
    provider: 'test_demo_adapter',
    configured: false,
    liveApproved: false,
    mode: 'test_demo',
    notice:
      'SMS Payment Reminders are running in Demo / Test Mode. No live paid SMS is transmitted until an approved server-side gateway is configured.',
  });
  const [prefs, setPrefs] = useState<PreferencesState>({
    overdue_alerts: 1,
    low_stock_alerts: 1,
    sales_alerts: 1,
    unusual_expense_alerts: 1,
    payment_reminders: 1,
    sms_enabled: 0,
  });
  const [customers, setCustomers] = useState<CustomerRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // TRAI / DLT & follow-up settings
  const [senderId, setSenderId] = useState('');
  const [dltEntityId, setDltEntityId] = useState('');
  const [dltTemplateId, setDltTemplateId] = useState('');
  const [followupDays, setFollowupDays] = useState('3');
  const [maxFollowups, setMaxFollowups] = useState('3');
  const [savingConfig, setSavingConfig] = useState(false);
  const [runningBatch, setRunningBatch] = useState(false);

  // Manual reminder composer
  const [selectedCustomerId, setSelectedCustomerId] = useState('');
  const [phone, setPhone] = useState('');
  const [message, setMessage] = useState('');
  const [sending, setSending] = useState(false);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [actionsRes, notifRes, remRes, custRes] = await Promise.all([
        apiRequest<{ actions: BusinessActionItem[] }>('/api/actions?status=all'),
        apiRequest<{
          notifications: NotificationRecord[];
          preferences: PreferencesState | null;
        }>('/api/notifications'),
        apiRequest<{
          gateway: SmsGatewayInfo;
          businessSmsConfig: BusinessSmsConfig | null;
          reminders: SmsReminderRecord[];
          deliveryLogs: SmsDeliveryLogRow[];
        }>('/api/reminders'),
        canViewCustomers
          ? apiRequest<{ customers: CustomerRecord[] }>('/api/customers')
          : Promise.resolve({ customers: [] as CustomerRecord[] }),
      ]);
      setActions(actionsRes.actions);
      setNotifications(notifRes.notifications);
      if (notifRes.preferences) setPrefs(notifRes.preferences);
      setGateway(remRes.gateway);
      setReminders(remRes.reminders);
      setDeliveryLogs(remRes.deliveryLogs);
      if (remRes.businessSmsConfig) {
        setSenderId(remRes.businessSmsConfig.sms_sender_id || '');
        setDltEntityId(remRes.businessSmsConfig.dlt_entity_id || '');
        setDltTemplateId(remRes.businessSmsConfig.dlt_template_id || '');
        setFollowupDays(String(remRes.businessSmsConfig.reminder_followup_days ?? 3));
        setMaxFollowups(String(remRes.businessSmsConfig.reminder_max_followups ?? 3));
      }
      setCustomers(custRes.customers);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load notifications.');
    } finally {
      setLoading(false);
    }
  }, [canViewCustomers]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const markRead = async (id: string) => {
    await apiRequest(`/api/notifications/${id}/read`, { method: 'PATCH' });
    await loadAll();
  };

  const markAllRead = async () => {
    await apiRequest('/api/notifications/mark-all-read', { method: 'POST' });
    await loadAll();
  };

  const handleRunDueBatch = async () => {
    setRunningBatch(true);
    setError(null);
    setStatusMsg(null);
    try {
      const res = await apiRequest<{
        mode: string;
        processed: number;
        testModeLogged: number;
        sent: number;
        cancelled: number;
        skipped: number;
      }>('/api/reminders/process-due', { method: 'POST', body: {} });
      setStatusMsg(
        `Due reminders check completed (${res.mode === 'test_demo' ? 'Test / Demo Mode' : 'Live Mode'}): ${res.processed} evaluated, ${res.testModeLogged} logged in test mode, ${res.sent} sent, ${res.cancelled} auto-cancelled.`
      );
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to run due reminders check.');
    } finally {
      setRunningBatch(false);
    }
  };

  const handleReminderAction = async (id: string, action: 'pause' | 'resume' | 'cancel') => {
    setError(null);
    setStatusMsg(null);
    try {
      await apiRequest(`/api/reminders/${id}`, { method: 'PATCH', body: { action } });
      setStatusMsg(
        `Reminder ${action === 'pause' ? 'paused' : action === 'resume' ? 'resumed' : 'cancelled'}.`
      );
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to update reminder.');
    }
  };

  const handleSaveSmsConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingConfig(true);
    setError(null);
    setStatusMsg(null);
    try {
      await apiRequest('/api/reminders/config', {
        method: 'PUT',
        body: {
          smsSenderId: senderId.trim(),
          dltEntityId: dltEntityId.trim(),
          dltTemplateId: dltTemplateId.trim(),
          reminderFollowupDays: Number(followupDays) || 3,
          reminderMaxFollowups: Number(maxFollowups) || 3,
        },
      });
      setStatusMsg('SMS compliance and follow-up schedule settings saved.');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save SMS configuration.');
    } finally {
      setSavingConfig(false);
    }
  };

  const savePreferences = async (next: PreferencesState) => {
    setPrefs(next);
    setStatusMsg(null);
    try {
      await apiRequest('/api/notifications/preferences', {
        method: 'PUT',
        body: {
          overdueAlerts: next.overdue_alerts === 1,
          lowStockAlerts: next.low_stock_alerts === 1,
          salesAlerts: next.sales_alerts === 1,
          unusualExpenseAlerts: next.unusual_expense_alerts === 1,
          paymentReminders: next.payment_reminders === 1,
          smsEnabled: next.sms_enabled === 1,
        },
      });
      setStatusMsg('Notification preferences saved.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save preferences.');
    }
  };

  const handleSendManualReminder = async (e: React.FormEvent) => {
    e.preventDefault();
    setSending(true);
    setError(null);
    setStatusMsg(null);
    try {
      const res = await apiRequest<{ status: string; detail: string }>('/api/notifications/send-reminder', {
        method: 'POST',
        body: {
          customerId: selectedCustomerId || null,
          phone: phone.trim(),
          message: message.trim(),
        },
      });
      setStatusMsg(res.detail);
      setMessage('');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to dispatch reminder.');
    } finally {
      setSending(false);
    }
  };

  const activeScheduledCount = reminders.filter(
    (r) => r.status === 'scheduled' || r.status === 'paused'
  ).length;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Notifications Center"
        subtitle="Operational alerts, automatic due-date customer payment reminders, TRAI/DLT compliance settings, and SMS delivery logs."
        actions={
          <>
            {tab === 'reminders' && canManage && (
              <button
                type="button"
                disabled={runningBatch}
                onClick={handleRunDueBatch}
                className={primaryBtnClass}
              >
                <Play className="w-3.5 h-3.5" />
                <span>
                  {runningBatch
                    ? 'Processing...'
                    : gateway.mode === 'test_demo'
                      ? 'Run Due Reminders (Test / Demo Mode)'
                      : 'Run Due Reminders'}
                </span>
              </button>
            )}
            {tab === 'alerts' && notifications.some((n) => n.is_read === 0) && (
              <button type="button" onClick={markAllRead} className={secondaryBtnClass}>
                <CheckCheck className="w-4 h-4" />
                <span>Mark All Read</span>
              </button>
            )}
          </>
        }
      />

      <SegmentedTabs
        active={tab}
        onChange={setTab}
        tabs={[
          { id: 'actions', label: `Action Center (${actions.filter((a) => a.status === 'open').length})` },
          { id: 'alerts', label: `Business Alerts (${notifications.filter((n) => n.is_read === 0).length})` },
          { id: 'reminders', label: `Automatic Payment Reminders (${activeScheduledCount})` },
          { id: 'manual', label: 'Manual Reminder & Delivery Log' },
          { id: 'preferences', label: 'Preferences' },
        ]}
      />

      {error && (
        <div className="rounded-lg border border-[#C45A28]/30 bg-[#FEF3EE] px-4 py-3 text-xs text-[#9A3E14]">
          {error}
        </div>
      )}
      {statusMsg && (
        <div className="rounded-lg border border-[#E5E0D8] bg-white px-4 py-3 text-xs text-[#373D39]">
          {statusMsg}
        </div>
      )}

      {loading ? (
        <div className="bg-white border border-[#E5E0D8] rounded-lg p-8 text-center text-sm text-[#5C6268]">
          Loading notifications and reminder schedules...
        </div>
      ) : (
        <>
          {/* TAB 0: BUSINESS ACTION CENTER (Section 13) */}
          {tab === 'actions' && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-xs text-[#5C6268]">
                  Every action lists what happened, the supporting metric, date range, underlying records, why it matters, next step, and data limitations.
                </p>
                <SegmentedTabs
                  active={actionFilter}
                  onChange={setActionFilter}
                  tabs={[
                    { id: 'open', label: `Open (${actions.filter((a) => a.status === 'open').length})` },
                    { id: 'resolved', label: `Resolved (${actions.filter((a) => a.status === 'resolved').length})` },
                    { id: 'dismissed', label: `Dismissed (${actions.filter((a) => a.status === 'dismissed').length})` },
                    { id: 'all', label: `All (${actions.length})` },
                  ]}
                />
              </div>
              <ActionCenterPanel
                actions={
                  actionFilter === 'all'
                    ? actions
                    : actions.filter((a) => a.status === actionFilter)
                }
                onUpdated={loadAll}
              />
            </div>
          )}

          {/* TAB 1: BUSINESS ALERTS */}
          {tab === 'alerts' && (
            notifications.length === 0 ? (
              <EmptyState
                title="No notifications yet"
                description="Overdue payment alerts, low-stock warnings, and unusual expense notices are generated automatically without duplicates."
              />
            ) : (
              <div className="bg-white border border-[#E5E0D8] rounded-lg divide-y divide-[#F0ECE4]">
                {notifications.map((n) => (
                  <div
                    key={n.id}
                    className={`px-6 py-4 flex items-start justify-between gap-4 ${
                      n.is_read === 0 ? 'bg-[#FAF8F5]' : 'bg-white'
                    }`}
                  >
                    <div className="space-y-1">
                      <div className="flex items-center gap-2 text-xs">
                        <StatusText status={n.severity} />
                        <span className="text-[#D8D2C8]">·</span>
                        <span className="text-[#5C6268]">{formatDate(n.created_at)}</span>
                      </div>
                      <p className="text-sm font-medium text-[#1F2421]">{n.title}</p>
                      <p className="text-xs text-[#5C6268]">{n.message}</p>
                    </div>
                    {n.is_read === 0 && (
                      <button
                        type="button"
                        onClick={() => markRead(n.id)}
                        className="text-xs font-medium text-[#4A5D44] hover:underline whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        Mark read
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )
          )}

          {/* TAB 2: AUTOMATIC PAYMENT REMINDERS */}
          {tab === 'reminders' && (
            <div className="space-y-6">
              {/* Honest Gateway / Test Mode Banner */}
              <div className="rounded-lg border border-[#C45A28]/30 bg-[#FEF8F2] p-4 flex items-start gap-3">
                <ShieldAlert className="w-4 h-4 text-[#C45A28] shrink-0 mt-0.5" />
                <div className="text-xs space-y-1">
                  <p className="font-semibold text-[#1F2421]">
                    SMS Gateway Mode:{' '}
                    {gateway.mode === 'live'
                      ? `Live (${gateway.provider})`
                      : 'Demo / Test Mode (No Paid SMS Sent)'}
                  </p>
                  <p className="text-[#5C6268] leading-relaxed">{gateway.notice}</p>
                </div>
              </div>

              {/* Scheduled & Historical Reminders Table */}
              <div className="bg-white border border-[#E5E0D8] rounded-lg overflow-hidden">
                <div className="px-6 py-4 border-b border-[#E5E0D8] flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="font-display text-base font-semibold text-[#1F2421]">
                      Scheduled Payment Reminders
                    </h2>
                    <p className="text-xs text-[#5C6268]">
                      Automatically scheduled on credit due dates when customer consent is active;
                      cancelled automatically upon full payment or opt-out.
                    </p>
                  </div>
                </div>
                {reminders.length === 0 ? (
                  <p className="p-8 text-xs text-[#5C6268] text-center">
                    No automatic payment reminders scheduled yet. Record customer credit in Accounts
                    & Finance with SMS consent enabled to schedule a reminder.
                  </p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse text-xs">
                      <thead>
                        <tr className="border-b border-[#E5E0D8] text-[#5C6268]">
                          <th className="py-3 px-5">Customer & Mobile</th>
                          <th className="py-3 px-4">Scheduled Date</th>
                          <th className="py-3 px-4">Stage</th>
                          <th className="py-3 px-4 text-right">Remaining Due</th>
                          <th className="py-3 px-4">Status</th>
                          <th className="py-3 px-4">Message Preview</th>
                          {canManage && <th className="py-3 px-5 text-right">Controls</th>}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#F0ECE4]">
                        {reminders.map((r) => (
                          <tr key={r.id} className="hover:bg-[#FAF8F5]">
                            <td className="py-3 px-5">
                              <p className="font-medium text-[#1F2421]">{r.customer_name}</p>
                              <p className="font-mono text-[11px] text-[#5C6268]">{r.phone}</p>
                            </td>
                            <td className="py-3 px-4 font-mono text-[#373D39] whitespace-nowrap">
                              {formatDate(r.scheduled_date)}
                            </td>
                            <td className="py-3 px-4 text-[#5C6268] whitespace-nowrap">
                              {r.reminder_type === 'due_date'
                                ? 'Due date'
                                : `Follow-up #${r.followup_number}`}
                            </td>
                            <td className="py-3 px-4 text-right font-mono font-semibold tabular-nums text-[#1F2421]">
                              {formatMoney(r.remaining_balance, currency)}
                            </td>
                            <td className="py-3 px-4">
                              <StatusText status={r.status} />
                              {r.cancelled_reason && (
                                <p className="text-[11px] text-[#5C6268] mt-0.5">{r.cancelled_reason}</p>
                              )}
                            </td>
                            <td className="py-3 px-4 text-[#5C6268] max-w-xs">{r.message_body}</td>
                            {canManage && (
                              <td className="py-3 px-5 text-right whitespace-nowrap">
                                <div className="inline-flex items-center gap-3">
                                  {r.status === 'scheduled' && (
                                    <button
                                      type="button"
                                      onClick={() => handleReminderAction(r.id, 'pause')}
                                      className="font-medium text-[#5C6268] hover:text-[#1F2421] hover:underline cursor-pointer"
                                    >
                                      Pause
                                    </button>
                                  )}
                                  {r.status === 'paused' && (
                                    <button
                                      type="button"
                                      onClick={() => handleReminderAction(r.id, 'resume')}
                                      className="font-medium text-[#4A5D44] hover:underline cursor-pointer"
                                    >
                                      Resume
                                    </button>
                                  )}
                                  {(r.status === 'scheduled' || r.status === 'paused') && (
                                    <button
                                      type="button"
                                      onClick={() => handleReminderAction(r.id, 'cancel')}
                                      className="font-medium text-[#C45A28] hover:underline cursor-pointer"
                                    >
                                      Cancel
                                    </button>
                                  )}
                                  {r.status !== 'scheduled' && r.status !== 'paused' && (
                                    <span className="text-[#8E9397]">—</span>
                                  )}
                                </div>
                              </td>
                            )}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              {/* TRAI / DLT Compliance & Follow-up Policy */}
              <form
                onSubmit={handleSaveSmsConfig}
                className="bg-white border border-[#E5E0D8] rounded-lg p-6 max-w-3xl space-y-4"
              >
                <div>
                  <h2 className="font-display text-base font-semibold text-[#1F2421]">
                    SMS Compliance (TRAI / DLT) & Follow-up Policy
                  </h2>
                  <p className="text-xs text-[#5C6268] mt-0.5">
                    Configure approved Sender ID and DLT template identifiers for Indian regulatory
                    compliance and default follow-up spacing. Provider API keys remain strictly
                    server-side.
                  </p>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                  <div>
                    <label className={labelClass}>Approved Sender ID</label>
                    <input
                      type="text"
                      maxLength={11}
                      disabled={!canManageSettings}
                      value={senderId}
                      onChange={(e) => setSenderId(e.target.value.toUpperCase())}
                      placeholder="e.g. FOLIOB"
                      className={`${inputClass} font-mono uppercase`}
                    />
                  </div>
                  <div>
                    <label className={labelClass}>TRAI DLT Entity ID</label>
                    <input
                      type="text"
                      maxLength={40}
                      disabled={!canManageSettings}
                      value={dltEntityId}
                      onChange={(e) => setDltEntityId(e.target.value)}
                      placeholder="Registered Entity ID"
                      className={`${inputClass} font-mono`}
                    />
                  </div>
                  <div>
                    <label className={labelClass}>Approved DLT Template ID</label>
                    <input
                      type="text"
                      maxLength={40}
                      disabled={!canManageSettings}
                      value={dltTemplateId}
                      onChange={(e) => setDltTemplateId(e.target.value)}
                      placeholder="Approved Template ID"
                      className={`${inputClass} font-mono`}
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className={labelClass}>Default Follow-up Interval (days)</label>
                    <input
                      type="number"
                      min="1"
                      max="30"
                      disabled={!canManageSettings}
                      value={followupDays}
                      onChange={(e) => setFollowupDays(e.target.value)}
                      className={`${inputClass} font-mono`}
                    />
                  </div>
                  <div>
                    <label className={labelClass}>Maximum Follow-up Reminders</label>
                    <input
                      type="number"
                      min="0"
                      max="10"
                      disabled={!canManageSettings}
                      value={maxFollowups}
                      onChange={(e) => setMaxFollowups(e.target.value)}
                      className={`${inputClass} font-mono`}
                    />
                  </div>
                </div>

                {canManageSettings && (
                  <div className="flex justify-end pt-2 border-t border-[#E5E0D8]">
                    <button type="submit" disabled={savingConfig} className={primaryBtnClass}>
                      {savingConfig ? 'Saving...' : 'Save Compliance Settings'}
                    </button>
                  </div>
                )}
              </form>
            </div>
          )}

          {/* TAB 3: MANUAL REMINDER & DELIVERY LOG */}
          {tab === 'manual' && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
              <div className="lg:col-span-5 bg-white border border-[#E5E0D8] rounded-lg p-6 space-y-4">
                <div>
                  <h2 className="font-display text-base font-semibold text-[#1F2421]">
                    Send Manual Payment Reminder
                  </h2>
                  <p className="text-xs text-[#5C6268] mt-1">
                    Current mode:{' '}
                    <span className="font-medium text-[#1F2421]">
                      {gateway.mode === 'live' ? `Live (${gateway.provider})` : 'Demo / Test Mode'}
                    </span>
                  </p>
                </div>

                {gateway.mode !== 'live' && (
                  <div className="rounded-md border border-[#C45A28]/30 bg-[#FEF8F2] p-3 text-xs text-[#8A3B17]">
                    No live paid SMS provider is active. Manual reminders are recorded honestly as
                    unconfigured or test-mode attempts rather than faking delivery.
                  </div>
                )}

                <form onSubmit={handleSendManualReminder} className="space-y-3">
                  <div>
                    <label className={labelClass}>Customer (optional)</label>
                    <select
                      value={selectedCustomerId}
                      onChange={(e) => {
                        const cid = e.target.value;
                        setSelectedCustomerId(cid);
                        const c = customers.find((x) => x.id === cid);
                        if (c) setPhone(c.phone);
                      }}
                      className={inputClass}
                    >
                      <option value="">Select customer</option>
                      {customers.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name} ({c.phone})
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className={labelClass}>Recipient Mobile Number</label>
                    <input
                      type="tel"
                      required
                      value={phone}
                      onChange={(e) => setPhone(e.target.value)}
                      placeholder="+91 98765 43210"
                      className={`${inputClass} font-mono`}
                    />
                  </div>
                  <div>
                    <label className={labelClass}>Reminder Message</label>
                    <textarea
                      rows={3}
                      required
                      value={message}
                      onChange={(e) => setMessage(e.target.value)}
                      placeholder="Dear Customer, this is a reminder that your payment is due today. Kindly complete your payment. Thank you."
                      className={inputClass}
                    />
                  </div>
                  <button type="submit" disabled={sending} className={primaryBtnClass}>
                    <Send className="w-4 h-4" />
                    <span>{sending ? 'Recording...' : 'Dispatch Reminder'}</span>
                  </button>
                </form>
              </div>

              <div className="lg:col-span-7 bg-white border border-[#E5E0D8] rounded-lg overflow-hidden">
                <div className="px-6 py-4 border-b border-[#E5E0D8]">
                  <h2 className="font-display text-base font-semibold text-[#1F2421]">
                    SMS Delivery Audit Log
                  </h2>
                  <p className="text-xs text-[#5C6268]">
                    Messages are never marked delivered without confirmed provider acknowledgement.
                  </p>
                </div>
                {deliveryLogs.length === 0 ? (
                  <p className="p-6 text-xs text-[#5C6268] text-center">
                    No SMS reminder attempts recorded yet.
                  </p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse text-xs">
                      <thead>
                        <tr className="border-b border-[#E5E0D8] text-[#5C6268]">
                          <th className="py-3 px-4">Date</th>
                          <th className="py-3 px-4">Recipient</th>
                          <th className="py-3 px-4">Mode</th>
                          <th className="py-3 px-4">Status</th>
                          <th className="py-3 px-4">Message / Gateway Note</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#F0ECE4]">
                        {deliveryLogs.map((log) => (
                          <tr key={log.id} className="hover:bg-[#FAF8F5]">
                            <td className="py-3 px-4 text-[#5C6268] whitespace-nowrap">
                              {formatDate(log.created_at)}
                            </td>
                            <td className="py-3 px-4">
                              <p className="font-mono text-[#1F2421]">{log.phone}</p>
                              {log.customer_name && (
                                <p className="text-[11px] text-[#5C6268]">{log.customer_name}</p>
                              )}
                            </td>
                            <td className="py-3 px-4 whitespace-nowrap text-[#5C6268]">
                              {log.mode === 'live' ? 'Live' : 'Test / Demo'}
                            </td>
                            <td className="py-3 px-4">
                              <StatusText status={log.status} />
                            </td>
                            <td className="py-3 px-4 text-[#5C6268]">
                              <p className="text-[#1F2421]">{log.message_body}</p>
                              {log.error_message && (
                                <p className="text-[11px] text-[#9A3E14] mt-0.5">{log.error_message}</p>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* TAB 4: PREFERENCES */}
          {tab === 'preferences' && (
            <div className="bg-white border border-[#E5E0D8] rounded-lg p-6 max-w-2xl space-y-4">
              <h2 className="font-display text-base font-semibold text-[#1F2421]">
                Alert & Reminder Preferences
              </h2>
              {[
                {
                  key: 'overdue_alerts',
                  label: 'Overdue payment alerts',
                  desc: 'Alert when customer credit passes its due date.',
                },
                {
                  key: 'low_stock_alerts',
                  label: 'Low-stock alerts',
                  desc: 'Alert when tracked inventory reaches or falls below minimum level.',
                },
                {
                  key: 'unusual_expense_alerts',
                  label: 'Unusual expense alerts',
                  desc: 'Alert when an expense exceeds 2x your historical average.',
                },
                {
                  key: 'sales_alerts',
                  label: 'Sales performance alerts',
                  desc: 'Track key daily and weekly sales milestones.',
                },
                {
                  key: 'payment_reminders',
                  label: 'Customer payment reminders',
                  desc: 'Enable scheduled due-date and follow-up reminders for open receivables.',
                },
                {
                  key: 'sms_enabled',
                  label: 'SMS delivery channel',
                  desc: 'Operates in Test / Demo Mode until approved live provider credentials are configured.',
                },
              ].map((item) => {
                const k = item.key as keyof PreferencesState;
                const enabled = prefs[k] === 1;
                return (
                  <label
                    key={item.key}
                    className="flex items-start justify-between gap-4 py-3 border-b border-[#F0ECE4] last:border-b-0 cursor-pointer"
                  >
                    <div>
                      <p className="text-sm font-medium text-[#1F2421]">{item.label}</p>
                      <p className="text-xs text-[#5C6268]">{item.desc}</p>
                    </div>
                    <input
                      type="checkbox"
                      checked={enabled}
                      onChange={(e) => savePreferences({ ...prefs, [k]: e.target.checked ? 1 : 0 })}
                      className="mt-1 rounded border-[#D8D2C8] accent-[#4A5D44]"
                    />
                  </label>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}
