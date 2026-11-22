import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Clock,
  Download,
  Plus,
  Search,
  ShieldCheck,
  Wrench,
} from 'lucide-react';
import { jsPDF } from 'jspdf';
import { useAuth } from '../../context/AuthContext';
import { ApiError, apiRequest, formatDate, formatMoney } from '../../lib/api';
import type { RepairJobRecord } from '../../lib/types';
import {
  EmptyState,
  MetricTile,
  Modal,
  PageHeader,
  StatusText,
  inputClass,
  labelClass,
  primaryBtnClass,
  secondaryBtnClass,
} from '../../components/ui';

interface TechnicianOption {
  userId: string;
  role: string;
  fullName: string;
}

const REPAIR_STAGES: Array<{ id: RepairJobRecord['status']; label: string }> = [
  { id: 'appointment_booked', label: 'Booked' },
  { id: 'received', label: 'Received' },
  { id: 'diagnosing', label: 'Diagnosing' },
  { id: 'waiting_for_parts', label: 'Waiting for Parts' },
  { id: 'in_progress', label: 'In Progress' },
  { id: 'ready', label: 'Ready' },
  { id: 'delivered', label: 'Delivered' },
];

export function MobileRepairsPage() {
  const { business } = useAuth();
  const currency = business?.currency || 'INR';

  const [jobs, setJobs] = useState<RepairJobRecord[]>([]);
  const [technicians, setTechnicians] = useState<TechnicianOption[]>([]);
  const [smsMode, setSmsMode] = useState<string>('test_demo');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState('');

  // Create repair ticket modal
  const [createOpen, setCreateOpen] = useState(false);
  const [createForm, setCreateForm] = useState({
    customerName: '',
    customerPhone: '',
    deviceBrand: '',
    deviceModel: '',
    deviceImei: '',
    deviceSerial: '',
    problemDescription: '',
    deviceCondition: '',
    accessoriesSubmitted: '',
    assignedTechnicianId: '',
    partsCost: '0',
    laborCharge: '0',
    amountPaid: '0',
    estimatedDeliveryDate: '',
    warrantyDays: '30',
    notes: '',
  });
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState('');

  // Manage repair ticket modal
  const [activeJob, setActiveJob] = useState<RepairJobRecord | null>(null);
  const [manageForm, setManageForm] = useState({
    status: 'received' as RepairJobRecord['status'],
    assignedTechnicianId: '',
    diagnosis: '',
    partsUsed: '',
    estimatedCost: '',
    sendEstimateForApproval: false,
    partsCost: '0',
    laborCharge: '0',
    amountPaid: '0',
    estimatedDeliveryDate: '',
    warrantyDays: '30',
    statusNote: '',
    logCustomerNotification: false,
  });
  const [updating, setUpdating] = useState(false);
  const [updateError, setUpdateError] = useState('');
  const [updateFeedback, setUpdateFeedback] = useState('');

  const loadRepairs = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await apiRequest<{
        jobs: RepairJobRecord[];
        technicians: TechnicianOption[];
        smsMode?: string;
      }>('/api/mobile/repairs');
      setJobs(res.jobs || []);
      setTechnicians(res.technicians || []);
      setSmsMode(res.smsMode || 'test_demo');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to load repair jobs.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadRepairs();
  }, [loadRepairs]);

  const stageCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const s of REPAIR_STAGES) counts[s.id] = 0;
    for (const j of jobs) {
      counts[j.status] = (counts[j.status] || 0) + 1;
    }
    return counts;
  }, [jobs]);

  const filteredJobs = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return jobs.filter((j) => {
      if (statusFilter !== 'all' && j.status !== statusFilter) return false;
      if (!q) return true;
      return [
        j.ticket_number,
        j.customer_name,
        j.customer_phone,
        j.device_brand,
        j.device_model,
        j.device_imei,
        j.assigned_technician_name,
        j.problem_description,
      ].some((f) => String(f || '').toLowerCase().includes(q));
    });
  }, [jobs, statusFilter, searchQuery]);

  const summary = useMemo(() => {
    const pending = jobs.filter((j) => !['delivered', 'cancelled'].includes(j.status)).length;
    const ready = jobs.filter((j) => j.status === 'ready').length;
    const totalIncome = jobs
      .filter((j) => j.status !== 'cancelled')
      .reduce((s, j) => s + Number(j.total_charge || 0), 0);
    const totalParts = jobs
      .filter((j) => j.status !== 'cancelled')
      .reduce((s, j) => s + Number(j.parts_cost || 0), 0);
    return { pending, ready, totalIncome, totalParts };
  }, [jobs]);

  const handleCreateTicket = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreateError('');
    setCreating(true);
    try {
      const tech = technicians.find((t) => t.userId === createForm.assignedTechnicianId);
      await apiRequest('/api/mobile/repairs', {
        method: 'POST',
        body: {
          customerName: createForm.customerName.trim(),
          customerPhone: createForm.customerPhone.trim(),
          deviceBrand: createForm.deviceBrand.trim(),
          deviceModel: createForm.deviceModel.trim(),
          deviceImei: createForm.deviceImei.trim(),
          deviceSerial: createForm.deviceSerial.trim(),
          problemDescription: createForm.problemDescription.trim(),
          deviceCondition: createForm.deviceCondition.trim(),
          accessoriesSubmitted: createForm.accessoriesSubmitted.trim(),
          assignedTechnicianId: createForm.assignedTechnicianId || null,
          assignedTechnicianName: tech?.fullName || '',
          partsCost: Number(createForm.partsCost) || 0,
          laborCharge: Number(createForm.laborCharge) || 0,
          amountPaid: Number(createForm.amountPaid) || 0,
          estimatedDeliveryDate: createForm.estimatedDeliveryDate || null,
          warrantyDays: Number(createForm.warrantyDays) || 0,
          notes: createForm.notes.trim(),
        },
      });
      setCreateOpen(false);
      setCreateForm({
        customerName: '',
        customerPhone: '',
        deviceBrand: '',
        deviceModel: '',
        deviceImei: '',
        deviceSerial: '',
        problemDescription: '',
        deviceCondition: '',
        accessoriesSubmitted: '',
        assignedTechnicianId: '',
        partsCost: '0',
        laborCharge: '0',
        amountPaid: '0',
        estimatedDeliveryDate: '',
        warrantyDays: '30',
        notes: '',
      });
      await loadRepairs();
    } catch (err) {
      setCreateError(err instanceof ApiError ? err.message : 'Unable to create repair job.');
    } finally {
      setCreating(false);
    }
  };

  const openManageJob = (job: RepairJobRecord) => {
    setActiveJob(job);
    setUpdateError('');
    setUpdateFeedback('');
    setManageForm({
      status: job.status,
      assignedTechnicianId: job.assigned_technician_id || '',
      diagnosis: job.diagnosis || '',
      partsUsed: job.parts_used || '',
      estimatedCost: job.estimated_cost !== null && job.estimated_cost !== undefined ? String(job.estimated_cost) : '',
      sendEstimateForApproval: false,
      partsCost: String(job.parts_cost ?? 0),
      laborCharge: String(job.labor_charge ?? 0),
      amountPaid: String(job.amount_paid ?? 0),
      estimatedDeliveryDate: job.estimated_delivery_date || '',
      warrantyDays: String(job.warranty_days ?? 30),
      statusNote: '',
      logCustomerNotification: false,
    });
  };

  const downloadRepairReceipt = (job: RepairJobRecord) => {
    const doc = new jsPDF({ unit: 'pt', format: 'a4' });
    const left = 48;
    let y = 52;

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(18);
    doc.setTextColor(31, 36, 33);
    doc.text(business?.name || 'Folio Repair Service', left, y);

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9);
    doc.setTextColor(92, 98, 104);
    y += 16;
    const contactLine = [business?.phone, business?.address].filter(Boolean).join(' · ');
    if (contactLine) {
      doc.text(contactLine, left, y);
      y += 14;
    }

    doc.setDrawColor(229, 224, 216);
    doc.line(left, y + 4, 547, y + 4);
    y += 26;

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(13);
    doc.setTextColor(74, 93, 68);
    doc.text(`REPAIR SERVICE RECEIPT — ${job.ticket_number}`, left, y);
    y += 22;

    const addRow = (label: string, val: string) => {
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(9.5);
      doc.setTextColor(92, 98, 104);
      doc.text(label, left, y);
      doc.setFont('helvetica', 'normal');
      doc.setTextColor(31, 36, 33);
      const lines = doc.splitTextToSize(val || '—', 340);
      doc.text(lines, left + 145, y);
      y += Math.max(18, lines.length * 14 + 4);
    };

    addRow('Date Created:', formatDate(job.created_at));
    addRow('Current Stage:', job.status.replace(/_/g, ' ').toUpperCase());
    addRow('Customer Name:', job.customer_name);
    addRow('Customer Phone:', job.customer_phone);
    addRow('Device:', `${job.device_brand} ${job.device_model}`);
    if (job.device_imei) addRow('IMEI:', job.device_imei);
    if (job.device_serial) addRow('Serial Number:', job.device_serial);
    addRow('Reported Issue:', job.problem_description);
    if (job.diagnosis) addRow('Technician Diagnosis:', job.diagnosis);
    if (job.parts_used) addRow('Parts Used:', job.parts_used);
    if (job.assigned_technician_name) addRow('Technician:', job.assigned_technician_name);

    y += 10;
    doc.line(left, y, 547, y);
    y += 22;

    const balance = Math.max(0, Number(job.total_charge || 0) - Number(job.amount_paid || 0));
    addRow('Parts Cost:', formatMoney(job.parts_cost, currency));
    addRow('Labor Charge:', formatMoney(job.labor_charge, currency));
    addRow('Total Service Charge:', formatMoney(job.total_charge, currency));
    addRow('Amount Paid:', formatMoney(job.amount_paid, currency));
    addRow('Balance Due:', formatMoney(balance, currency));
    if (job.warranty_days > 0) {
      addRow(
        'Repair Warranty:',
        `${job.warranty_days} days${job.warranty_expiry_date ? ` (valid until ${formatDate(job.warranty_expiry_date)})` : ''}`
      );
    }

    y += 28;
    doc.setFontSize(8.5);
    doc.setTextColor(120, 126, 122);
    doc.text('Folio — See clearly. Decide better. · POWERED BY MOHAMMED HASSAN', left, Math.min(780, y));

    doc.save(`Folio-Repair-Receipt-${job.ticket_number}.pdf`);
  };

  const handleUpdateJob = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeJob) return;
    setUpdateError('');
    setUpdateFeedback('');
    setUpdating(true);
    try {
      const tech = technicians.find((t) => t.userId === manageForm.assignedTechnicianId);
      const res = await apiRequest<{ job: RepairJobRecord; notificationOutcome?: string }>(
        `/api/mobile/repairs/${activeJob.id}`,
        {
          method: 'PATCH',
          body: {
            status: manageForm.status,
            assignedTechnicianId: manageForm.assignedTechnicianId || null,
            assignedTechnicianName: tech?.fullName || activeJob.assigned_technician_name || '',
            diagnosis: manageForm.diagnosis.trim(),
            partsUsed: manageForm.partsUsed.trim(),
            estimatedCost: manageForm.estimatedCost.trim() === '' ? undefined : Number(manageForm.estimatedCost),
            sendEstimateForApproval: manageForm.sendEstimateForApproval,
            partsCost: Number(manageForm.partsCost) || 0,
            laborCharge: Number(manageForm.laborCharge) || 0,
            amountPaid: Number(manageForm.amountPaid) || 0,
            estimatedDeliveryDate: manageForm.estimatedDeliveryDate || null,
            warrantyDays: Number(manageForm.warrantyDays) || 0,
            statusNote: manageForm.statusNote.trim() || undefined,
            logCustomerNotification: manageForm.logCustomerNotification,
          },
        }
      );
      if (res.notificationOutcome) {
        setUpdateFeedback(res.notificationOutcome);
      }
      await loadRepairs();
      if (!res.notificationOutcome) {
        setActiveJob(null);
      } else {
        setActiveJob((prev) => (prev ? { ...prev, ...res.job } : null));
      }
    } catch (err) {
      setUpdateError(err instanceof ApiError ? err.message : 'Unable to update repair job.');
    } finally {
      setUpdating(false);
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Mobile Repair Management"
        subtitle="Manage customer repair check-ins, technician assignments, full 8-stage repair workflow, estimate approvals, parts & labor charges, PDF receipts, and service warranties."
        actions={
          <button
            type="button"
            onClick={() => {
              setCreateError('');
              setCreateOpen(true);
            }}
            className={primaryBtnClass}
          >
            <Plus className="w-4 h-4" />
            New Repair Ticket
          </button>
        }
      />

      {error && (
        <div className="rounded-lg border border-[#F2C6B6] bg-[#FFF5F2] px-4 py-3 text-sm text-[#9A3412]">
          {error}
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <MetricTile
          label="Pending Repair Jobs"
          value={String(summary.pending)}
          subtext={`${summary.ready} ready for customer pickup`}
          tone={summary.pending > 0 ? 'warning' : 'neutral'}
        />
        <MetricTile
          label="Ready for Delivery"
          value={String(summary.ready)}
          tone="positive"
        />
        <MetricTile
          label="Total Repair Billing"
          value={formatMoney(summary.totalIncome, currency)}
          subtext={`Parts cost: ${formatMoney(summary.totalParts, currency)}`}
        />
        <MetricTile
          label="Net Repair Margin"
          value={formatMoney(Math.max(0, summary.totalIncome - summary.totalParts), currency)}
          tone="positive"
        />
      </div>

      {/* 8-Stage Pipeline Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-2">
        <button
          type="button"
          onClick={() => setStatusFilter('all')}
          className={`rounded-lg border px-3 py-2.5 text-left transition-colors cursor-pointer ${
            statusFilter === 'all'
              ? 'border-[#4A5D44] bg-[#4A5D44] text-white'
              : 'border-[#E5E0D8] bg-white text-[#1F2421] hover:bg-[#FAF8F5]'
          }`}
        >
          <p className="text-[11px] opacity-80">All Tickets</p>
          <p className="font-mono text-lg font-semibold mt-0.5">{jobs.length}</p>
        </button>
        {REPAIR_STAGES.map((stage) => (
          <button
            key={stage.id}
            type="button"
            onClick={() => setStatusFilter(stage.id)}
            className={`rounded-lg border px-3 py-2.5 text-left transition-colors cursor-pointer ${
              statusFilter === stage.id
                ? 'border-[#4A5D44] bg-[#4A5D44] text-white'
                : 'border-[#E5E0D8] bg-white text-[#1F2421] hover:bg-[#FAF8F5]'
            }`}
          >
            <p className="text-[11px] opacity-80 truncate">{stage.label}</p>
            <p className="font-mono text-lg font-semibold mt-0.5">{stageCounts[stage.id] || 0}</p>
          </button>
        ))}
      </div>

      <div className="bg-white border border-[#E5E0D8] rounded-lg p-4">
        <div className="relative">
          <Search className="w-4 h-4 text-[#8E9397] absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search by ticket number, customer name, phone, device model, IMEI, or technician..."
            className={`${inputClass} pl-9`}
          />
        </div>
      </div>

      {loading ? (
        <div className="bg-white border border-[#E5E0D8] rounded-lg p-8 text-center text-sm text-[#5C6268]">
          Loading repair jobs...
        </div>
      ) : filteredJobs.length === 0 ? (
        <EmptyState
          title="No repair tickets found"
          description="Check in a customer device to track diagnostics, spare parts cost, technician assignment, and repair warranty."
          action={
            <button type="button" onClick={() => setCreateOpen(true)} className={primaryBtnClass}>
              <Wrench className="w-4 h-4" />
              Create Repair Ticket
            </button>
          }
        />
      ) : (
        <div className="bg-white border border-[#E5E0D8] rounded-lg overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-[#FAF8F5] border-b border-[#E5E0D8] text-[11px] font-semibold uppercase tracking-wider text-[#5C6268]">
                  <th className="py-3 px-4">Ticket & Customer</th>
                  <th className="py-3 px-4">Device & Issue</th>
                  <th className="py-3 px-4">Technician</th>
                  <th className="py-3 px-4">Stage & Est. Delivery</th>
                  <th className="py-3 px-4 text-right">Total / Paid</th>
                  <th className="py-3 px-4 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#EFECE6] text-sm">
                {filteredJobs.map((job) => (
                  <tr key={job.id} className="hover:bg-[#FAF8F5]/70">
                    <td className="py-3 px-4">
                      <div className="font-mono text-xs font-semibold text-[#1F2421]">
                        {job.ticket_number}
                      </div>
                      <div className="text-xs text-[#373D39] mt-0.5">{job.customer_name}</div>
                      <div className="text-[11px] text-[#6A706C]">{job.customer_phone}</div>
                    </td>
                    <td className="py-3 px-4">
                      <div className="font-medium text-[#1F2421]">
                        {job.device_brand} {job.device_model}
                      </div>
                      <div className="text-xs text-[#5C6268] line-clamp-1">{job.problem_description}</div>
                      {job.device_imei && (
                        <div className="text-[11px] font-mono text-[#6A706C]">IMEI: {job.device_imei}</div>
                      )}
                    </td>
                    <td className="py-3 px-4 text-xs text-[#373D39]">
                      {job.assigned_technician_name || 'Unassigned'}
                    </td>
                    <td className="py-3 px-4">
                      <StatusText status={job.status} />
                      {job.estimated_delivery_date && (
                        <div className="text-[11px] text-[#6A706C] mt-0.5">
                          Est: {formatDate(job.estimated_delivery_date)}
                        </div>
                      )}
                      {job.warranty_expiry_date && (
                        <div className="text-[11px] text-[#3B4B36] mt-0.5">
                          Warranty til {formatDate(job.warranty_expiry_date)}
                        </div>
                      )}
                    </td>
                    <td className="py-3 px-4 text-right font-mono text-xs">
                      <div className="font-medium text-[#1F2421]">
                        {formatMoney(job.total_charge, currency)}
                      </div>
                      <div className="text-[#5C6268]">
                        Paid: {formatMoney(job.amount_paid, currency)}
                      </div>
                    </td>
                    <td className="py-3 px-4 text-right">
                      <div className="inline-flex items-center gap-3">
                        <button
                          type="button"
                          onClick={() => downloadRepairReceipt(job)}
                          className="inline-flex items-center gap-1 text-xs font-medium text-[#5C6268] hover:text-[#1F2421] cursor-pointer"
                          title="Download Repair Receipt PDF"
                        >
                          <Download className="w-3.5 h-3.5" />
                          <span>PDF</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => openManageJob(job)}
                          className="text-xs font-medium text-[#4A5D44] hover:text-[#3B4B36] cursor-pointer"
                        >
                          Manage
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* New Repair Ticket Modal */}
      <Modal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="New Mobile Repair Intake"
        subtitle="Record customer device details, physical condition, accessories submitted, and estimated repair charges."
        maxWidth="max-w-2xl"
      >
        <form onSubmit={handleCreateTicket} className="space-y-4">
          {createError && (
            <div className="rounded-md border border-[#F2C6B6] bg-[#FFF5F2] px-3.5 py-2.5 text-xs text-[#9A3412]">
              {createError}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className={labelClass}>Customer Name *</label>
              <input
                type="text"
                required
                value={createForm.customerName}
                onChange={(e) => setCreateForm({ ...createForm, customerName: e.target.value })}
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>Customer Phone *</label>
              <input
                type="text"
                required
                value={createForm.customerPhone}
                onChange={(e) => setCreateForm({ ...createForm, customerPhone: e.target.value })}
                className={inputClass}
              />
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div>
              <label className={labelClass}>Device Brand *</label>
              <input
                type="text"
                required
                value={createForm.deviceBrand}
                onChange={(e) => setCreateForm({ ...createForm, deviceBrand: e.target.value })}
                placeholder="Apple / Samsung"
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>Device Model *</label>
              <input
                type="text"
                required
                value={createForm.deviceModel}
                onChange={(e) => setCreateForm({ ...createForm, deviceModel: e.target.value })}
                placeholder="iPhone 14 Pro"
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>IMEI</label>
              <input
                type="text"
                value={createForm.deviceImei}
                onChange={(e) => setCreateForm({ ...createForm, deviceImei: e.target.value })}
                className={`${inputClass} font-mono`}
              />
            </div>
            <div>
              <label className={labelClass}>Serial No.</label>
              <input
                type="text"
                value={createForm.deviceSerial}
                onChange={(e) => setCreateForm({ ...createForm, deviceSerial: e.target.value })}
                className={`${inputClass} font-mono`}
              />
            </div>
          </div>

          <div>
            <label className={labelClass}>Problem Description *</label>
            <textarea
              rows={2}
              required
              value={createForm.problemDescription}
              onChange={(e) => setCreateForm({ ...createForm, problemDescription: e.target.value })}
              placeholder="e.g., Cracked OLED display, battery draining rapidly, charging port loose"
              className={inputClass}
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className={labelClass}>Device Condition at Check-In</label>
              <input
                type="text"
                value={createForm.deviceCondition}
                onChange={(e) => setCreateForm({ ...createForm, deviceCondition: e.target.value })}
                placeholder="Back glass scratched, powers on"
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>Accessories Submitted</label>
              <input
                type="text"
                value={createForm.accessoriesSubmitted}
                onChange={(e) => setCreateForm({ ...createForm, accessoriesSubmitted: e.target.value })}
                placeholder="SIM tray only / Charger / Cover"
                className={inputClass}
              />
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div>
              <label className={labelClass}>Parts Cost</label>
              <input
                type="number"
                min="0"
                step="0.01"
                value={createForm.partsCost}
                onChange={(e) => setCreateForm({ ...createForm, partsCost: e.target.value })}
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>Labor Charge</label>
              <input
                type="number"
                min="0"
                step="0.01"
                value={createForm.laborCharge}
                onChange={(e) => setCreateForm({ ...createForm, laborCharge: e.target.value })}
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>Advance Paid</label>
              <input
                type="number"
                min="0"
                step="0.01"
                value={createForm.amountPaid}
                onChange={(e) => setCreateForm({ ...createForm, amountPaid: e.target.value })}
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>Warranty (Days)</label>
              <input
                type="number"
                min="0"
                max="730"
                value={createForm.warrantyDays}
                onChange={(e) => setCreateForm({ ...createForm, warrantyDays: e.target.value })}
                className={inputClass}
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className={labelClass}>Assign Technician</label>
              <select
                value={createForm.assignedTechnicianId}
                onChange={(e) => setCreateForm({ ...createForm, assignedTechnicianId: e.target.value })}
                className={inputClass}
              >
                <option value="">Unassigned</option>
                {technicians.map((t) => (
                  <option key={t.userId} value={t.userId}>
                    {t.fullName} ({t.role.replace('_', ' ')})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className={labelClass}>Estimated Delivery Date</label>
              <input
                type="date"
                value={createForm.estimatedDeliveryDate}
                onChange={(e) => setCreateForm({ ...createForm, estimatedDeliveryDate: e.target.value })}
                className={inputClass}
              />
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-2 border-t border-[#EFECE6]">
            <button type="button" onClick={() => setCreateOpen(false)} className={secondaryBtnClass}>
              Cancel
            </button>
            <button type="submit" disabled={creating} className={primaryBtnClass}>
              {creating ? 'Creating Ticket...' : 'Create Repair Ticket'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Manage Repair Ticket Modal */}
      <Modal
        open={Boolean(activeJob)}
        onClose={() => setActiveJob(null)}
        title={activeJob ? `Repair Ticket ${activeJob.ticket_number}` : 'Manage Repair'}
        subtitle={
          activeJob
            ? `${activeJob.device_brand} ${activeJob.device_model} · ${activeJob.customer_name} (${activeJob.customer_phone})`
            : undefined
        }
        maxWidth="max-w-2xl"
      >
        {activeJob && (
          <div className="space-y-5">
            <div className="rounded-lg bg-[#FAF8F5] border border-[#E5E0D8] p-3.5 text-xs space-y-1">
              <p className="text-[#1F2421]">
                <span className="font-semibold">Reported Issue:</span> {activeJob.problem_description}
              </p>
              {activeJob.device_condition && (
                <p className="text-[#5C6268]">
                  <span className="font-medium">Condition:</span> {activeJob.device_condition}
                </p>
              )}
              {activeJob.accessories_submitted && (
                <p className="text-[#5C6268]">
                  <span className="font-medium">Accessories Submitted:</span> {activeJob.accessories_submitted}
                </p>
              )}
              {activeJob.warranty_expiry_date && (
                <p className="text-[#3B4B36] font-medium flex items-center gap-1 pt-1">
                  <ShieldCheck className="w-3.5 h-3.5" />
                  Repair Warranty active until {formatDate(activeJob.warranty_expiry_date)} ({activeJob.warranty_days} days)
                </p>
              )}
            </div>

            <form onSubmit={handleUpdateJob} className="space-y-4">
              {updateError && (
                <div className="rounded-md border border-[#F2C6B6] bg-[#FFF5F2] px-3.5 py-2.5 text-xs text-[#9A3412]">
                  {updateError}
                </div>
              )}
              {updateFeedback && (
                <div className="rounded-md border border-[#D4E2CE] bg-[#F4F8F2] px-3.5 py-2.5 text-xs text-[#3B4B36]">
                  {updateFeedback}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className={labelClass}>Repair Stage</label>
                  <select
                    value={manageForm.status}
                    onChange={(e) =>
                      setManageForm({ ...manageForm, status: e.target.value as RepairJobRecord['status'] })
                    }
                    className={inputClass}
                  >
                    {REPAIR_STAGES.map((s) => (
                      <option key={s.id} value={s.id}>{s.label}</option>
                    ))}
                    <option value="cancelled">Cancelled</option>
                  </select>
                </div>
                <div>
                  <label className={labelClass}>Assigned Technician</label>
                  <select
                    value={manageForm.assignedTechnicianId}
                    onChange={(e) => setManageForm({ ...manageForm, assignedTechnicianId: e.target.value })}
                    className={inputClass}
                  >
                    <option value="">Unassigned</option>
                    {technicians.map((t) => (
                      <option key={t.userId} value={t.userId}>
                        {t.fullName} ({t.role.replace('_', ' ')})
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div>
                  <label className={labelClass}>Parts Cost</label>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={manageForm.partsCost}
                    onChange={(e) => setManageForm({ ...manageForm, partsCost: e.target.value })}
                    className={inputClass}
                  />
                </div>
                <div>
                  <label className={labelClass}>Labor Charge</label>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={manageForm.laborCharge}
                    onChange={(e) => setManageForm({ ...manageForm, laborCharge: e.target.value })}
                    className={inputClass}
                  />
                </div>
                <div>
                  <label className={labelClass}>Amount Paid</label>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={manageForm.amountPaid}
                    onChange={(e) => setManageForm({ ...manageForm, amountPaid: e.target.value })}
                    className={inputClass}
                  />
                </div>
                <div>
                  <label className={labelClass}>Warranty (Days)</label>
                  <input
                    type="number"
                    min="0"
                    max="730"
                    value={manageForm.warrantyDays}
                    onChange={(e) => setManageForm({ ...manageForm, warrantyDays: e.target.value })}
                    className={inputClass}
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className={labelClass}>Technician Diagnosis</label>
                  <input
                    type="text"
                    value={manageForm.diagnosis}
                    onChange={(e) => setManageForm({ ...manageForm, diagnosis: e.target.value })}
                    placeholder="e.g., Damaged OLED panel + weak battery cell"
                    className={inputClass}
                  />
                </div>
                <div>
                  <label className={labelClass}>Spare Parts Used</label>
                  <input
                    type="text"
                    value={manageForm.partsUsed}
                    onChange={(e) => setManageForm({ ...manageForm, partsUsed: e.target.value })}
                    placeholder="e.g., OEM Display Assembly, Adhesive Seal"
                    className={inputClass}
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className={labelClass}>Customer Repair Estimate ({currency})</label>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={manageForm.estimatedCost}
                    onChange={(e) => setManageForm({ ...manageForm, estimatedCost: e.target.value })}
                    placeholder="Estimated repair cost"
                    className={`${inputClass} font-mono`}
                  />
                </div>
                <div className="flex items-end pb-1">
                  <label className="flex items-start gap-2 text-xs text-[#373D39] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={manageForm.sendEstimateForApproval}
                      onChange={(e) =>
                        setManageForm({ ...manageForm, sendEstimateForApproval: e.target.checked })
                      }
                      className="mt-0.5 rounded border-[#D8D2C8] accent-[#4A5D44]"
                    />
                    <span>
                      Send estimate to Customer Service Portal for approval
                      {activeJob.estimate_approval_status && activeJob.estimate_approval_status !== 'not_sent' && (
                        <strong className="ml-1 text-[#4A5D44]">
                          (Current: {activeJob.estimate_approval_status})
                        </strong>
                      )}
                    </span>
                  </label>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className={labelClass}>Estimated Delivery</label>
                  <input
                    type="date"
                    value={manageForm.estimatedDeliveryDate}
                    onChange={(e) => setManageForm({ ...manageForm, estimatedDeliveryDate: e.target.value })}
                    className={inputClass}
                  />
                </div>
                <div>
                  <label className={labelClass}>Progress Note</label>
                  <input
                    type="text"
                    value={manageForm.statusNote}
                    onChange={(e) => setManageForm({ ...manageForm, statusNote: e.target.value })}
                    placeholder="e.g., Original screen installed and tested"
                    className={inputClass}
                  />
                </div>
              </div>

              <label className="flex items-start gap-2.5 text-xs text-[#373D39] cursor-pointer">
                <input
                  type="checkbox"
                  checked={manageForm.logCustomerNotification}
                  onChange={(e) => setManageForm({ ...manageForm, logCustomerNotification: e.target.checked })}
                  className="mt-0.5 rounded border-[#D8D2C8] accent-[#4A5D44]"
                />
                <span>
                  Log customer status update notification (requires customer SMS consent; currently in{' '}
                  <strong>{smsMode === 'test_demo' ? 'Test Mode' : 'Configured'}</strong>).
                </span>
              </label>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[#EFECE6]">
                <button
                  type="button"
                  onClick={() => downloadRepairReceipt(activeJob)}
                  className={secondaryBtnClass}
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Download Receipt PDF</span>
                </button>
                <div className="flex items-center gap-2">
                  <button type="button" onClick={() => setActiveJob(null)} className={secondaryBtnClass}>
                    Close
                  </button>
                  <button type="submit" disabled={updating} className={primaryBtnClass}>
                    {updating ? 'Updating...' : 'Update Repair Ticket'}
                  </button>
                </div>
              </div>
            </form>

            {activeJob.history && activeJob.history.length > 0 && (
              <div className="pt-3 border-t border-[#EFECE6]">
                <p className="text-xs font-semibold uppercase tracking-wider text-[#5C6268] mb-2.5 flex items-center gap-1.5">
                  <Clock className="w-3.5 h-3.5" />
                  Repair Status Timeline
                </p>
                <div className="space-y-2 max-h-40 overflow-y-auto">
                  {activeJob.history.map((h) => (
                    <div key={h.id} className="flex items-start justify-between gap-3 text-xs border-l-2 border-[#4A5D44] pl-3 py-0.5">
                      <div>
                        <StatusText status={h.status} />
                        <p className="text-[#5C6268] mt-0.5">{h.note}</p>
                      </div>
                      <span className="text-[11px] text-[#8E9397] whitespace-nowrap">
                        {formatDate(h.created_at)}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </Modal>
    </div>
  );
}
