import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Calendar,
  CheckCircle2,
  Clock,
  Copy,
  ExternalLink,
  Image as ImageIcon,
  Settings,
  Video,
  Wrench,
  XCircle,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { apiRequest, formatDate, formatMoney, getStoredToken } from '../../lib/api';
import type {
  ServiceAppointmentRecord,
  ShopBookingSettings,
  VideoJoinPayload,
} from '../../lib/types';
import { VideoCallRoom } from '../../components/VideoCallRoom';
import {
  ErrorBanner,
  KpiCard,
  PageHeader,
  SuccessBanner,
  inputClass,
  primaryBtnClass,
  secondaryBtnClass,
} from '../../components/ui';

interface AppointmentsDashboardKpis {
  todaysAppointments: number;
  newRepairRequests: number;
  videoConsultationRequests: number;
  confirmedAppointments: number;
  ongoingRepairs: number;
  waitingForParts: number;
  readyForDelivery: number;
  completedRepairs: number;
}

interface StaffOption {
  userId: string;
  role: string;
  fullName: string;
}

export function AppointmentsPage() {
  const { business } = useAuth();
  const currency = business?.currency || 'INR';

  const [tab, setTab] = useState<'queue' | 'settings'>('queue');
  const [filterType, setFilterType] = useState<'all' | 'repair' | 'video_consultation'>('all');
  const [kpis, setKpis] = useState<AppointmentsDashboardKpis | null>(null);
  const [appointments, setAppointments] = useState<ServiceAppointmentRecord[]>([]);
  const [technicians, setTechnicians] = useState<StaffOption[]>([]);
  const [settings, setSettings] = useState<ShopBookingSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');

  // Active inspection / diagnosis modal
  const [selected, setSelected] = useState<ServiceAppointmentRecord | null>(null);
  const [editForm, setEditForm] = useState({
    status: 'confirmed',
    assignedTechnicianId: '',
    assignedTechnicianName: '',
    appointmentDate: '',
    appointmentTime: '',
    diagnosis: '',
    consultationNotes: '',
    estimatedCost: '',
    sendEstimateForApproval: false,
    recommendation: '' as '' | 'home_troubleshooting' | 'physical_shop_repair',
  });

  // Live video session
  const [videoSession, setVideoSession] = useState<VideoJoinPayload | null>(null);

  // Blocked date helper
  const [newBlockedDate, setNewBlockedDate] = useState('');

  const loadData = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [dashRes, listRes, setRes] = await Promise.all([
        apiRequest<{ kpis: AppointmentsDashboardKpis; settings: ShopBookingSettings }>(
          '/api/appointments/dashboard'
        ),
        apiRequest<{ appointments: ServiceAppointmentRecord[]; technicians: StaffOption[] }>(
          '/api/appointments'
        ),
        apiRequest<{ settings: ShopBookingSettings }>('/api/appointments/settings'),
      ]);
      setKpis(dashRes.kpis);
      setAppointments(listRes.appointments || []);
      setTechnicians(listRes.technicians || []);
      setSettings(setRes.settings || dashRes.settings);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load appointments workspace.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const openManageModal = (a: ServiceAppointmentRecord) => {
    setSelected(a);
    setEditForm({
      status: a.status,
      assignedTechnicianId: a.assigned_technician_id || '',
      assignedTechnicianName: a.assigned_technician_name || '',
      appointmentDate: a.appointment_date,
      appointmentTime: a.appointment_time,
      diagnosis: a.diagnosis || '',
      consultationNotes: a.consultation_notes || '',
      estimatedCost: a.estimated_cost !== null ? String(a.estimated_cost) : '',
      sendEstimateForApproval: false,
      recommendation: a.recommendation || '',
    });
  };

  const handleQuickAction = async (
    a: ServiceAppointmentRecord,
    status: 'confirmed' | 'rejected' | 'completed'
  ) => {
    setBusy(true);
    setError('');
    try {
      await apiRequest(`/api/appointments/${a.id}`, {
        method: 'PATCH',
        body: { status },
      });
      setSuccess(`Appointment ${a.reference_code} updated to ${status}.`);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Update failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleSaveManage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selected) return;
    setBusy(true);
    setError('');
    try {
      const tech = technicians.find((t) => t.userId === editForm.assignedTechnicianId);
      await apiRequest(`/api/appointments/${selected.id}`, {
        method: 'PATCH',
        body: {
          status: editForm.status,
          assignedTechnicianId: editForm.assignedTechnicianId || null,
          assignedTechnicianName: tech ? tech.fullName : editForm.assignedTechnicianName,
          appointmentDate: editForm.appointmentDate,
          appointmentTime: editForm.appointmentTime,
          diagnosis: editForm.diagnosis,
          consultationNotes: editForm.consultationNotes,
          estimatedCost: editForm.estimatedCost ? Number(editForm.estimatedCost) : null,
          sendEstimateForApproval: editForm.sendEstimateForApproval,
          recommendation: editForm.recommendation,
        },
      });
      setSuccess(`Saved updates for ${selected.reference_code}.`);
      setSelected(null);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save appointment changes.');
    } finally {
      setBusy(false);
    }
  };

  const handleConvertToRepair = async (a: ServiceAppointmentRecord) => {
    setBusy(true);
    setError('');
    try {
      const res = await apiRequest<{ repairJob: { ticket_number: string } }>(
        `/api/appointments/${a.id}/convert-to-repair`,
        { method: 'POST', body: {} }
      );
      setSuccess(
        `Converted ${a.reference_code} into Repair Ticket ${res.repairJob.ticket_number}.`
      );
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to convert to repair job.');
    } finally {
      setBusy(false);
    }
  };

  const handleJoinVideo = async (a: ServiceAppointmentRecord) => {
    setBusy(true);
    setError('');
    try {
      const payload = await apiRequest<VideoJoinPayload>(
        `/api/appointments/${a.id}/video/join`,
        { method: 'POST' }
      );
      setVideoSession(payload);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to start video call.');
    } finally {
      setBusy(false);
    }
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!settings) return;
    setBusy(true);
    setError('');
    try {
      const res = await apiRequest<{ settings: ShopBookingSettings }>('/api/appointments/settings', {
        method: 'PATCH',
        body: {
          portalEnabled: settings.portal_enabled === 1,
          workingDays: settings.working_days,
          openTime: settings.open_time,
          closeTime: settings.close_time,
          slotDurationMinutes: settings.slot_duration_minutes,
          blockedDates: settings.blocked_dates,
          videoConsultationEnabled: settings.video_consultation_enabled === 1,
          contactPhone: settings.contact_phone,
          contactAddress: settings.contact_address,
          contactHoursNote: settings.contact_hours_note,
        },
      });
      setSettings(res.settings);
      setSuccess('Booking hours and Customer Service Portal settings updated.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to update booking settings.');
    } finally {
      setBusy(false);
    }
  };

  const portalPath = settings ? `/portal/${settings.portal_slug}` : '/portal';
  const portalUrl = `${window.location.origin}${portalPath}`;

  const copyPortalUrl = () => {
    navigator.clipboard?.writeText(portalUrl);
    setSuccess('Customer Service Portal link copied to clipboard.');
  };

  const openAttachment = async (fileId: string) => {
    setError('');
    try {
      const token = getStoredToken();
      const res = await fetch(`/api/appointments/attachments/${encodeURIComponent(fileId)}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        credentials: 'include',
      });
      if (!res.ok) throw new Error('Unable to open attachment.');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.target = '_blank';
      a.rel = 'noreferrer';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to open customer attachment.');
    }
  };

  const filteredAppointments = appointments.filter(
    (a) => filterType === 'all' || a.appointment_type === filterType
  );

  return (
    <div className="space-y-6">
      <PageHeader
        title="Appointments & Video Consultations"
        subtitle="Manage customer repair bookings, live WebRTC video troubleshooting calls, technician assignments, and booking slots."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" onClick={copyPortalUrl} className={secondaryBtnClass}>
              <Copy className="w-3.5 h-3.5 mr-1.5 inline" />
              Copy Customer Portal Link
            </button>
            <Link
              to={portalPath}
              className={primaryBtnClass}
            >
              <ExternalLink className="w-3.5 h-3.5 mr-1.5 inline" />
              Open Portal
            </Link>
          </div>
        }
      />

      <ErrorBanner message={error} onDismiss={() => setError('')} />
      <SuccessBanner message={success} onDismiss={() => setSuccess('')} />

      {/* Live Video Call Room (when active) */}
      {videoSession && (
        <VideoCallRoom
          session={videoSession}
          onEndCall={() => {
            setVideoSession(null);
            void loadData();
          }}
        />
      )}

      {/* 8-Card Owner & Technician Repair/Appointment KPI Grid */}
      {kpis && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          <KpiCard label="Today's Appointments" value={String(kpis.todaysAppointments)} />
          <KpiCard label="New Repair Requests" value={String(kpis.newRepairRequests)} />
          <KpiCard
            label="Video Consultation Requests"
            value={String(kpis.videoConsultationRequests)}
          />
          <KpiCard label="Confirmed Appointments" value={String(kpis.confirmedAppointments)} />
          <KpiCard label="Ongoing Repairs" value={String(kpis.ongoingRepairs)} />
          <KpiCard label="Waiting for Parts" value={String(kpis.waitingForParts)} />
          <KpiCard label="Ready for Delivery" value={String(kpis.readyForDelivery)} />
          <KpiCard label="Completed Repairs" value={String(kpis.completedRepairs)} />
        </div>
      )}

      {/* Sub-navigation Tabs */}
      <div className="flex items-center justify-between flex-wrap gap-3 border-b border-[#E5E0D8]">
        <div className="flex gap-5 text-sm font-medium">
          <button
            type="button"
            onClick={() => setTab('queue')}
            className={`pb-3 border-b-2 cursor-pointer flex items-center gap-2 ${
              tab === 'queue'
                ? 'border-[#4A5D44] text-[#1F2421]'
                : 'border-transparent text-[#5C6268]'
            }`}
          >
            <Calendar className="w-4 h-4" />
            <span>Appointments &amp; Video Queue ({appointments.length})</span>
          </button>
          <button
            type="button"
            onClick={() => setTab('settings')}
            className={`pb-3 border-b-2 cursor-pointer flex items-center gap-2 ${
              tab === 'settings'
                ? 'border-[#4A5D44] text-[#1F2421]'
                : 'border-transparent text-[#5C6268]'
            }`}
          >
            <Settings className="w-4 h-4" />
            <span>Working Hours, Slots &amp; Portal Link</span>
          </button>
        </div>

        {tab === 'queue' && (
          <div className="flex gap-2 pb-2">
            {(['all', 'repair', 'video_consultation'] as const).map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => setFilterType(t)}
                className={`rounded-md px-3 py-1.5 text-xs font-medium cursor-pointer ${
                  filterType === t
                    ? 'bg-[#4A5D44] text-white'
                    : 'bg-white border border-[#E5E0D8] text-[#5C6268]'
                }`}
              >
                {t === 'all' ? 'All' : t === 'repair' ? 'Shop Repairs' : 'Video Calls'}
              </button>
            ))}
          </div>
        )}
      </div>

      {loading ? (
        <div className="bg-white border border-[#E5E0D8] rounded-xl p-10 text-center text-xs text-[#5C6268]">
          Loading appointments and schedule...
        </div>
      ) : tab === 'queue' ? (
        filteredAppointments.length === 0 ? (
          <div className="bg-white border border-[#E5E0D8] rounded-xl p-10 text-center space-y-2">
            <Calendar className="w-8 h-8 text-[#8E9397] mx-auto" />
            <p className="text-sm font-medium text-[#1F2421]">No appointments in this queue yet.</p>
            <p className="text-xs text-[#5C6268]">
              Share your Customer Service Portal link so customers can book repair slots and video consultations.
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {filteredAppointments.map((a) => (
              <div
                key={a.id}
                className="bg-white border border-[#E5E0D8] rounded-xl p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4"
              >
                <div className="space-y-1.5 min-w-0">
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="font-mono font-semibold text-[#4A5D44]">
                      {a.reference_code}
                    </span>
                    <span className="text-[#D8D2C8]">·</span>
                    <span className="font-medium text-[#1F2421]">
                      {a.appointment_type === 'video_consultation'
                        ? 'Video Consultation'
                        : 'Shop Repair'}
                    </span>
                    <span className="text-[#D8D2C8]">·</span>
                    <span className="capitalize font-semibold text-[#C45A28]">
                      {a.status.replace(/_/g, ' ')}
                    </span>
                    {a.estimate_approval_status !== 'not_sent' && (
                      <>
                        <span className="text-[#D8D2C8]">·</span>
                        <span className="text-[#4A5D44] capitalize">
                          Estimate {a.estimate_approval_status}
                          {a.estimated_cost ? ` (${formatMoney(a.estimated_cost, currency)})` : ''}
                        </span>
                      </>
                    )}
                  </div>

                  <p className="font-display text-base font-semibold text-[#1F2421]">
                    {a.customer_name}{' '}
                    <span className="font-normal text-xs text-[#5C6268]">({a.customer_phone})</span>
                    {' — '}
                    {a.device_brand} {a.device_model}
                  </p>

                  <p className="text-xs text-[#373D39]">
                    <span className="font-medium">{a.problem_category}:</span> {a.problem_description}
                  </p>

                  <div className="flex flex-wrap items-center gap-3 text-[11px] text-[#5C6268] pt-0.5">
                    <span className="inline-flex items-center gap-1">
                      <Clock className="w-3.5 h-3.5" />
                      {formatDate(a.appointment_date)} at {a.appointment_time}
                    </span>
                    {a.assigned_technician_name && (
                      <span>Technician: {a.assigned_technician_name}</span>
                    )}
                    {a.attachment_file_ids?.length > 0 && (
                      <span className="inline-flex items-center gap-1 text-[#4A5D44]">
                        <ImageIcon className="w-3.5 h-3.5" />
                        {a.attachment_file_ids.length} media file(s)
                      </span>
                    )}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  {a.status === 'pending' && (
                    <>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => handleQuickAction(a, 'confirmed')}
                        className={primaryBtnClass}
                      >
                        <CheckCircle2 className="w-3.5 h-3.5 mr-1 inline" />
                        Confirm
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => handleQuickAction(a, 'rejected')}
                        className="rounded-md border border-[#F5C2A8] px-3 py-2 text-xs font-medium text-[#C45A28] hover:bg-[#FEF3EE] cursor-pointer"
                      >
                        <XCircle className="w-3.5 h-3.5 mr-1 inline" />
                        Reject
                      </button>
                    </>
                  )}

                  {a.appointment_type === 'video_consultation' &&
                    ['confirmed', 'in_progress'].includes(a.status) && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => handleJoinVideo(a)}
                        className="inline-flex items-center gap-1.5 rounded-md bg-[#C45A28] px-3.5 py-2 text-xs font-medium text-white hover:bg-[#A84A1E] cursor-pointer"
                      >
                        <Video className="w-3.5 h-3.5" />
                        <span>Start / Join Video</span>
                      </button>
                    )}

                  {!a.repair_job_id && !['cancelled', 'rejected'].includes(a.status) && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => handleConvertToRepair(a)}
                      className={secondaryBtnClass}
                    >
                      <Wrench className="w-3.5 h-3.5 mr-1 inline" />
                      Convert to Repair Job
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => openManageModal(a)}
                    className={secondaryBtnClass}
                  >
                    Manage &amp; Diagnose
                  </button>
                </div>
              </div>
            ))}
          </div>
        )
      ) : (
        /* Shop Working Hours, Slots & Portal Settings */
        settings && (
          <form
            onSubmit={handleSaveSettings}
            className="bg-white border border-[#E5E0D8] rounded-xl p-6 space-y-5 max-w-2xl"
          >
            <div>
              <h3 className="font-display text-base font-semibold text-[#1F2421]">
                Customer Service Portal Link
              </h3>
              <p className="text-xs text-[#5C6268] mt-0.5">
                Share this URL on WhatsApp, receipts, or your shop counter so customers can book appointments and join video consultations.
              </p>
              <div className="mt-2 flex gap-2">
                <input type="text" readOnly value={portalUrl} className={`${inputClass} font-mono`} />
                <button type="button" onClick={copyPortalUrl} className={secondaryBtnClass}>
                  Copy
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <label className="flex items-center gap-2.5 text-xs font-medium text-[#1F2421]">
                <input
                  type="checkbox"
                  checked={settings.portal_enabled === 1}
                  onChange={(e) =>
                    setSettings({ ...settings, portal_enabled: e.target.checked ? 1 : 0 })
                  }
                />
                <span>Enable Customer Service Portal</span>
              </label>
              <label className="flex items-center gap-2.5 text-xs font-medium text-[#1F2421]">
                <input
                  type="checkbox"
                  checked={settings.video_consultation_enabled === 1}
                  onChange={(e) =>
                    setSettings({
                      ...settings,
                      video_consultation_enabled: e.target.checked ? 1 : 0,
                    })
                  }
                />
                <span>Enable Live Video Consultations (Recording OFF)</span>
              </label>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div>
                <label className="block text-xs font-medium text-[#373D39] mb-1">Opening Time</label>
                <input
                  type="time"
                  value={settings.open_time}
                  onChange={(e) => setSettings({ ...settings, open_time: e.target.value })}
                  className={inputClass}
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[#373D39] mb-1">Closing Time</label>
                <input
                  type="time"
                  value={settings.close_time}
                  onChange={(e) => setSettings({ ...settings, close_time: e.target.value })}
                  className={inputClass}
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[#373D39] mb-1">
                  Slot Duration (minutes)
                </label>
                <select
                  value={settings.slot_duration_minutes}
                  onChange={(e) =>
                    setSettings({ ...settings, slot_duration_minutes: Number(e.target.value) })
                  }
                  className={inputClass}
                >
                  <option value={15}>15 minutes</option>
                  <option value={30}>30 minutes</option>
                  <option value={45}>45 minutes</option>
                  <option value={60}>60 minutes</option>
                </select>
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-[#373D39] mb-2">Working Days</label>
              <div className="flex flex-wrap gap-2">
                {['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((day) => {
                  const active = settings.working_days.includes(day);
                  return (
                    <button
                      key={day}
                      type="button"
                      onClick={() => {
                        const next = active
                          ? settings.working_days.filter((d) => d !== day)
                          : [...settings.working_days, day];
                        setSettings({ ...settings, working_days: next });
                      }}
                      className={`rounded-md border px-3 py-1.5 text-xs uppercase font-medium cursor-pointer ${
                        active
                          ? 'bg-[#4A5D44] border-[#4A5D44] text-white'
                          : 'bg-white border-[#E5E0D8] text-[#5C6268]'
                      }`}
                    >
                      {day}
                    </button>
                  );
                })}
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-[#373D39] mb-1">
                Blocked Holiday / Closed Dates
              </label>
              <div className="flex gap-2 mb-2">
                <input
                  type="date"
                  value={newBlockedDate}
                  onChange={(e) => setNewBlockedDate(e.target.value)}
                  className={inputClass}
                />
                <button
                  type="button"
                  onClick={() => {
                    if (newBlockedDate && !settings.blocked_dates.includes(newBlockedDate)) {
                      setSettings({
                        ...settings,
                        blocked_dates: [...settings.blocked_dates, newBlockedDate],
                      });
                      setNewBlockedDate('');
                    }
                  }}
                  className={secondaryBtnClass}
                >
                  Block Date
                </button>
              </div>
              {settings.blocked_dates.length > 0 && (
                <div className="flex flex-wrap gap-2">
                  {settings.blocked_dates.map((d) => (
                    <span
                      key={d}
                      className="inline-flex items-center gap-1.5 rounded border border-[#E5E0D8] bg-[#FAF8F5] px-2.5 py-1 text-xs font-mono"
                    >
                      {d}
                      <button
                        type="button"
                        onClick={() =>
                          setSettings({
                            ...settings,
                            blocked_dates: settings.blocked_dates.filter((x) => x !== d),
                          })
                        }
                        className="text-[#C45A28] cursor-pointer"
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium text-[#373D39] mb-1">
                  Public Contact Phone
                </label>
                <input
                  type="text"
                  value={settings.contact_phone}
                  onChange={(e) => setSettings({ ...settings, contact_phone: e.target.value })}
                  className={inputClass}
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[#373D39] mb-1">
                  Display Hours Note
                </label>
                <input
                  type="text"
                  value={settings.contact_hours_note}
                  onChange={(e) => setSettings({ ...settings, contact_hours_note: e.target.value })}
                  placeholder="Mon–Sat 10:00 AM – 7:00 PM"
                  className={inputClass}
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-[#373D39] mb-1">
                Public Shop Address
              </label>
              <input
                type="text"
                value={settings.contact_address}
                onChange={(e) => setSettings({ ...settings, contact_address: e.target.value })}
                className={inputClass}
              />
            </div>

            <div className="pt-2">
              <button type="submit" disabled={busy} className={primaryBtnClass}>
                {busy ? 'Saving...' : 'Save Booking Settings'}
              </button>
            </div>
          </form>
        )
      )}

      {/* Manage & Diagnose Modal */}
      {selected && (
        <div className="fixed inset-0 z-50 bg-[#1F2421]/50 flex items-center justify-center p-4 overflow-y-auto">
          <form
            onSubmit={handleSaveManage}
            className="bg-white border border-[#E5E0D8] rounded-xl p-6 max-w-lg w-full space-y-4 shadow-xl my-8"
          >
            <div className="flex items-start justify-between gap-2">
              <div>
                <p className="font-mono text-xs font-semibold text-[#4A5D44]">
                  {selected.reference_code}
                </p>
                <h3 className="font-display text-lg font-semibold text-[#1F2421]">
                  {selected.customer_name} · {selected.device_brand} {selected.device_model}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setSelected(null)}
                className="text-xs text-[#5C6268] hover:text-[#1F2421] cursor-pointer"
              >
                Close
              </button>
            </div>

            {selected.attachment_file_ids?.length > 0 && (
              <div className="bg-[#FAF8F5] border border-[#E5E0D8] rounded-lg p-3 space-y-1.5">
                <p className="text-xs font-medium text-[#1F2421]">Customer Uploaded Media</p>
                <div className="flex flex-wrap gap-2">
                  {selected.attachment_file_ids.map((fid, idx) => (
                    <button
                      key={fid}
                      type="button"
                      onClick={() => openAttachment(fid)}
                      className="text-xs text-[#4A5D44] underline cursor-pointer"
                    >
                      View Attachment #{idx + 1}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-[#373D39] mb-1">Status</label>
                <select
                  value={editForm.status}
                  onChange={(e) => setEditForm({ ...editForm, status: e.target.value })}
                  className={inputClass}
                >
                  <option value="pending">Pending Approval</option>
                  <option value="confirmed">Confirmed</option>
                  <option value="in_progress">In Progress</option>
                  <option value="rescheduled">Rescheduled</option>
                  <option value="completed">Completed</option>
                  <option value="rejected">Rejected</option>
                  <option value="cancelled">Cancelled</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-[#373D39] mb-1">
                  Assign Technician
                </label>
                <select
                  value={editForm.assignedTechnicianId}
                  onChange={(e) => setEditForm({ ...editForm, assignedTechnicianId: e.target.value })}
                  className={inputClass}
                >
                  <option value="">Unassigned</option>
                  {technicians.map((t) => (
                    <option key={t.userId} value={t.userId}>
                      {t.fullName} ({t.role})
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-[#373D39] mb-1">Date</label>
                <input
                  type="date"
                  value={editForm.appointmentDate}
                  onChange={(e) => setEditForm({ ...editForm, appointmentDate: e.target.value })}
                  className={inputClass}
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[#373D39] mb-1">Time (HH:MM)</label>
                <input
                  type="time"
                  value={editForm.appointmentTime}
                  onChange={(e) => setEditForm({ ...editForm, appointmentTime: e.target.value })}
                  className={inputClass}
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-[#373D39] mb-1">
                Technician Diagnosis
              </label>
              <textarea
                rows={2}
                value={editForm.diagnosis}
                onChange={(e) => setEditForm({ ...editForm, diagnosis: e.target.value })}
                placeholder="e.g. OLED display cracked, touch digitizer damaged; battery healthy."
                className={inputClass}
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-[#373D39] mb-1">
                Consultation Notes
              </label>
              <textarea
                rows={2}
                value={editForm.consultationNotes}
                onChange={(e) => setEditForm({ ...editForm, consultationNotes: e.target.value })}
                placeholder="Notes from phone/video inspection..."
                className={inputClass}
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-[#373D39] mb-1">
                  Estimated Repair Cost ({currency})
                </label>
                <input
                  type="number"
                  min={0}
                  step="0.01"
                  value={editForm.estimatedCost}
                  onChange={(e) => setEditForm({ ...editForm, estimatedCost: e.target.value })}
                  className={inputClass}
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[#373D39] mb-1">
                  Recommendation
                </label>
                <select
                  value={editForm.recommendation}
                  onChange={(e) =>
                    setEditForm({
                      ...editForm,
                      recommendation: e.target.value as
                        | ''
                        | 'home_troubleshooting'
                        | 'physical_shop_repair',
                    })
                  }
                  className={inputClass}
                >
                  <option value="">None yet</option>
                  <option value="home_troubleshooting">Home Troubleshooting</option>
                  <option value="physical_shop_repair">Physical Shop Repair</option>
                </select>
              </div>
            </div>

            <label className="flex items-center gap-2 text-xs text-[#1F2421]">
              <input
                type="checkbox"
                checked={editForm.sendEstimateForApproval}
                onChange={(e) =>
                  setEditForm({ ...editForm, sendEstimateForApproval: e.target.checked })
                }
              />
              <span>Send estimate to customer portal for approval</span>
            </label>

            <div className="flex justify-end gap-2 pt-2 border-t border-[#EFECE6]">
              <button
                type="button"
                onClick={() => setSelected(null)}
                className={secondaryBtnClass}
              >
                Cancel
              </button>
              <button type="submit" disabled={busy} className={primaryBtnClass}>
                {busy ? 'Saving...' : 'Save Changes'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
