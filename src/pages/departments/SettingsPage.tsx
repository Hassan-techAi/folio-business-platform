import React, { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Database, Download, FileUp, LogOut, MessageSquare, RotateCcw, ShieldCheck, SlidersHorizontal, Trash2, Upload, UserPlus } from 'lucide-react';
import { apiRequest, formatDate, getStoredToken } from '../../lib/api';
import { BUSINESS_MODE_OPTIONS, resolveBusinessMode, ROLE_LABELS } from '../../lib/businessMode';
import { useAuth } from '../../context/AuthContext';
import type { BackupStatusResponse, BusinessMode, TestSmsLogRecord, UploadedFileRecord, UserRole } from '../../lib/types';
import {
  inputClass,
  labelClass,
  Modal,
  PageHeader,
  PaginationBar,
  primaryBtnClass,
  secondaryBtnClass,
  SegmentedTabs,
  StatusText,
} from '../../components/ui';

type SettingsTab = 'profile' | 'security' | 'team' | 'files' | 'audit' | 'data';

const PERMISSION_LABELS: Record<string, { label: string; group: string }> = {
  view_overview: { label: 'View Business Overview', group: 'Operations' },
  manage_sales: { label: 'Record & Manage Sales / POS', group: 'Operations' },
  manage_inventory: { label: 'Manage Inventory, IMEI & Stock', group: 'Operations' },
  manage_purchases: { label: 'Manage Purchases & Suppliers', group: 'Operations' },
  manage_repairs: { label: 'Manage Mobile Repair Tickets', group: 'Operations' },
  view_customers: { label: 'View Customer Directory & Balances', group: 'Customer Data (Restricted)' },
  manage_customers: { label: 'Add & Edit Customers', group: 'Customer Data (Restricted)' },
  view_finance: { label: 'View Accounts, Receivables & Expenses', group: 'Financial Data (Restricted)' },
  manage_finance: { label: 'Record Payments & Expenses', group: 'Financial Data (Restricted)' },
  manage_billing: { label: 'Create & Manage Invoices', group: 'Financial Data (Restricted)' },
  view_analytics: { label: 'View Business Analytics', group: 'Intelligence' },
  export_reports: { label: 'Generate & Export Reports', group: 'Intelligence' },
  manage_imports: { label: 'Upload & Confirm Spreadsheet Imports', group: 'Governance' },
  manage_notifications: { label: 'Manage Alerts & Payment Reminders', group: 'Governance' },
  manage_files: { label: 'Upload & Manage Private Documents', group: 'Governance' },
  manage_settings: { label: 'Edit Business & SMS Settings', group: 'Governance' },
};

interface SessionRow {
  id: string;
  user_agent: string;
  ip_address: string;
  remember_me: number;
  created_at: string;
  last_active_at: string;
  expires_at: string;
  isCurrent: boolean;
}

interface TeamMember {
  id: string;
  user_id: string;
  full_name: string;
  email: string;
  role: UserRole;
  status: 'active' | 'disabled';
  mfa_enabled: number;
  created_at: string;
  effective_permissions?: string[];
  has_custom_permissions?: boolean;
}

interface SmsGatewayStatus {
  provider: string;
  configured: boolean;
  liveApproved: boolean;
  liveEnabled: boolean;
  mode: 'test_demo' | 'live';
  notice: string;
  isDemoWorkspace?: boolean;
}

interface AuditLogRow {
  id: string;
  action: string;
  entity_type: string;
  entity_id: string;
  actor_name: string | null;
  actor_email: string | null;
  ip_address: string;
  created_at: string;
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function SettingsPage() {
  const { user, business, refreshSession, logoutAll, hasPermission } = useAuth();
  const navigate = useNavigate();

  const canEditSettings = hasPermission('manage_settings');
  const canManageTeam = hasPermission('manage_team');
  const canManageFiles = hasPermission('manage_files');

  const [tab, setTab] = useState<SettingsTab>('profile');
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Account & Business profile
  const [fullName, setFullName] = useState(user?.fullName || '');
  const [bizName, setBizName] = useState(business?.name || '');
  const [bizType, setBizType] = useState(business?.businessType || 'Retail Shop');
  const [businessMode, setBusinessMode] = useState<BusinessMode>(resolveBusinessMode(business));
  const [gstin, setGstin] = useState(business?.gstin || '');
  const [country, setCountry] = useState(business?.country || 'United States');
  const [currency, setCurrency] = useState(business?.currency || 'USD');
  const [timezone, setTimezone] = useState(business?.timezone || 'UTC');
  const [dateFormat, setDateFormat] = useState(business?.dateFormat || 'YYYY-MM-DD');
  const [address, setAddress] = useState(business?.address || '');
  const [phone, setPhone] = useState(business?.phone || '');
  const [email, setEmail] = useState(business?.email || '');
  const [taxLabel, setTaxLabel] = useState(business?.taxLabel || 'Tax');
  const [taxRatePercent, setTaxRatePercent] = useState(String(business?.taxRatePercent ?? 0));
  const [invoicePrefix, setInvoicePrefix] = useState(business?.invoicePrefix || 'INV');
  const [invoiceFooter, setInvoiceFooter] = useState(business?.invoiceFooter || '');

  // Security: password, MFA, sessions
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [mfaSetup, setMfaSetup] = useState<{ secret: string; otpauthUri: string } | null>(null);
  const [mfaVerifyCode, setMfaVerifyCode] = useState('');
  const [disableMfaPassword, setDisableMfaPassword] = useState('');
  const [sessions, setSessions] = useState<SessionRow[]>([]);

  // Team, Files & Audit
  const [team, setTeam] = useState<TeamMember[]>([]);
  const [availablePermissions, setAvailablePermissions] = useState<string[]>([]);
  const [files, setFiles] = useState<UploadedFileRecord[]>([]);
  const [uploadingFile, setUploadingFile] = useState(false);
  const [fileCategory, setFileCategory] = useState<'general' | 'expense' | 'invoice' | 'customer' | 'import'>('general');
  const [auditLogs, setAuditLogs] = useState<AuditLogRow[]>([]);
  const [auditPage, setAuditPage] = useState(1);
  const [addMemberOpen, setAddMemberOpen] = useState(false);
  const [memberName, setMemberName] = useState('');
  const [memberEmail, setMemberEmail] = useState('');
  const [memberPassword, setMemberPassword] = useState('');
  const [memberRole, setMemberRole] = useState<
    'manager' | 'sales_staff' | 'technician' | 'employee' | 'accountant' | 'staff'
  >('sales_staff');

  // Custom permissions modal
  const [permMember, setPermMember] = useState<TeamMember | null>(null);
  const [permSelection, setPermSelection] = useState<string[]>([]);

  // SMS System Configuration modal & Test Mode
  const [smsModalOpen, setSmsModalOpen] = useState(false);
  const [smsLoading, setSmsLoading] = useState(false);
  const [smsGateway, setSmsGateway] = useState<SmsGatewayStatus | null>(null);
  const [testSmsLogs, setTestSmsLogs] = useState<TestSmsLogRecord[]>([]);
  const [testSmsPhone, setTestSmsPhone] = useState('');
  const [testSmsMessage, setTestSmsMessage] = useState(
    'Dear Customer, this is a reminder that your payment of 5,000 is due today. Kindly complete your payment. Thank you.'
  );
  const [sendingTestSms, setSendingTestSms] = useState(false);
  const [testSmsFeedback, setTestSmsFeedback] = useState<string | null>(null);

  // Account deletion
  const [deleteModalOpen, setDeleteModalOpen] = useState(false);
  const [deletePassword, setDeletePassword] = useState('');
  const [saving, setSaving] = useState(false);

  // Verified Backup & Recovery (Owner-only)
  const [backupStatus, setBackupStatus] = useState<BackupStatusResponse | null>(null);
  const [loadingBackup, setLoadingBackup] = useState(false);
  const [exportingBackup, setExportingBackup] = useState(false);
  const [restoreModalOpen, setRestoreModalOpen] = useState(false);
  const [restorePassword, setRestorePassword] = useState('');
  const [restoreFileName, setRestoreFileName] = useState('');
  const [restorePayload, setRestorePayload] = useState<Record<string, unknown> | null>(null);
  const [restoringBackup, setRestoringBackup] = useState(false);

  const loadGovernance = useCallback(async () => {
    try {
      const [sessRes, teamRes, auditRes, filesRes] = await Promise.all([
        apiRequest<{ sessions: SessionRow[] }>('/api/auth/sessions'),
        apiRequest<{ members: TeamMember[]; availablePermissions?: string[] }>('/api/settings/team'),
        apiRequest<{ logs: AuditLogRow[] }>('/api/settings/audit'),
        apiRequest<{ files: UploadedFileRecord[] }>('/api/files'),
      ]);
      setSessions(sessRes.sessions);
      setTeam(teamRes.members);
      if (teamRes.availablePermissions) {
        setAvailablePermissions(teamRes.availablePermissions);
      }
      setAuditLogs(auditRes.logs);
      setFiles(filesRes.files);
    } catch {
      // Handled per-tab when needed
    }
  }, []);

  const loadSmsSystemModal = useCallback(async () => {
    setSmsLoading(true);
    setTestSmsFeedback(null);
    try {
      const res = await apiRequest<{ gateway: SmsGatewayStatus; logs: TestSmsLogRecord[] }>(
        '/api/reminders/test-sms-logs'
      );
      setSmsGateway(res.gateway);
      setTestSmsLogs(res.logs);
      if (!testSmsPhone && business?.phone) {
        setTestSmsPhone(business.phone);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load SMS system status.');
    } finally {
      setSmsLoading(false);
    }
  }, [business?.phone, testSmsPhone]);

  const openSmsModal = () => {
    setSmsModalOpen(true);
    void loadSmsSystemModal();
  };

  const handleSimulateTestSms = async (e: React.FormEvent) => {
    e.preventDefault();
    setSendingTestSms(true);
    setError(null);
    setTestSmsFeedback(null);
    try {
      const res = await apiRequest<{ message: string; log: TestSmsLogRecord }>('/api/reminders/test-sms', {
        method: 'POST',
        body: {
          phone: testSmsPhone.trim(),
          message: testSmsMessage.trim(),
        },
      });
      setTestSmsFeedback(res.message);
      setTestSmsLogs((prev) => [res.log, ...prev]);
      await loadGovernance();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to simulate test reminder.');
    } finally {
      setSendingTestSms(false);
    }
  };

  const loadBackupStatus = useCallback(async () => {
    if (!canEditSettings) return;
    setLoadingBackup(true);
    try {
      const res = await apiRequest<BackupStatusResponse>('/api/backup/status');
      setBackupStatus(res);
    } catch {
      // Non-owner or migration pending
    } finally {
      setLoadingBackup(false);
    }
  }, [canEditSettings]);

  useEffect(() => {
    void loadGovernance();
  }, [loadGovernance]);

  useEffect(() => {
    if (tab === 'data') {
      void loadBackupStatus();
    }
  }, [tab, loadBackupStatus]);

  useEffect(() => {
    if (user) setFullName(user.fullName);
    if (business) {
      setBizName(business.name);
      setBizType(business.businessType);
      setBusinessMode(resolveBusinessMode(business));
      setGstin(business.gstin || '');
      setCountry(business.country);
      setCurrency(business.currency);
      setTimezone(business.timezone || 'UTC');
      setDateFormat(business.dateFormat || 'YYYY-MM-DD');
      setAddress(business.address || '');
      setPhone(business.phone || '');
      setEmail(business.email || '');
      setTaxLabel(business.taxLabel || 'Tax');
      setTaxRatePercent(String(business.taxRatePercent ?? 0));
      setInvoicePrefix(business.invoicePrefix || 'INV');
      setInvoiceFooter(business.invoiceFooter || '');
    }
  }, [user, business]);

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setSaving(true);
    try {
      await apiRequest('/api/settings/account', { method: 'PUT', body: { fullName: fullName.trim() } });
      if (canEditSettings) {
        await apiRequest('/api/settings/business', {
          method: 'PUT',
          body: {
            name: bizName.trim(),
            businessType: bizType.trim(),
            businessMode,
            gstin: gstin.trim().toUpperCase(),
            country: country.trim(),
            currency: currency.trim(),
            timezone: timezone.trim(),
            dateFormat: dateFormat.trim(),
            address: address.trim(),
            phone: phone.trim(),
            email: email.trim(),
            taxLabel: taxLabel.trim() || 'Tax',
            taxRatePercent: Number(taxRatePercent) || 0,
            invoicePrefix: invoicePrefix.trim() || 'INV',
            invoiceFooter: invoiceFooter.trim(),
          },
        });
      }
      await refreshSession();
      setNotice('Account and business profile updated.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save settings.');
    } finally {
      setSaving(false);
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setSaving(true);
    try {
      const res = await apiRequest<{ message: string }>('/api/auth/change-password', {
        method: 'POST',
        body: { currentPassword, newPassword, confirmPassword, revokeOtherSessions: true },
      });
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setNotice(res.message);
      await loadGovernance();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to update password.');
    } finally {
      setSaving(false);
    }
  };

  const handleStartMfa = async () => {
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<{ secret: string; otpauthUri: string }>('/api/auth/mfa/setup', {
        method: 'POST',
      });
      setMfaSetup(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to initialize MFA.');
    }
  };

  const handleEnableMfa = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      await apiRequest('/api/auth/mfa/enable', {
        method: 'POST',
        body: { code: mfaVerifyCode.trim() },
      });
      setMfaSetup(null);
      setMfaVerifyCode('');
      await refreshSession();
      setNotice('Multi-factor authentication enabled for your account.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to enable MFA.');
    }
  };

  const handleDisableMfa = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      await apiRequest('/api/auth/mfa/disable', {
        method: 'POST',
        body: { password: disableMfaPassword },
      });
      setDisableMfaPassword('');
      await refreshSession();
      setNotice('Multi-factor authentication has been disabled.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to disable MFA.');
    }
  };

  const revokeSession = async (id: string) => {
    await apiRequest(`/api/auth/sessions/${id}`, { method: 'DELETE' });
    await loadGovernance();
    setNotice('Session revoked.');
  };

  const handleLogoutAllDevices = async () => {
    await logoutAll();
    navigate('/login', { replace: true });
  };

  const handleAddMember = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSaving(true);
    try {
      await apiRequest('/api/settings/team', {
        method: 'POST',
        body: {
          fullName: memberName.trim(),
          email: memberEmail.trim(),
          temporaryPassword: memberPassword,
          role: memberRole,
        },
      });
      setAddMemberOpen(false);
      setMemberName('');
      setMemberEmail('');
      setMemberPassword('');
      await loadGovernance();
      setNotice('Authorized team member added.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to add team member.');
    } finally {
      setSaving(false);
    }
  };

  const handleUpdateMember = async (
    member: TeamMember,
    role: 'manager' | 'sales_staff' | 'technician' | 'employee' | 'accountant' | 'staff',
    status: 'active' | 'disabled',
    customPermissions?: string[] | null
  ) => {
    await apiRequest(`/api/settings/team/${member.id}`, {
      method: 'PUT',
      body: customPermissions === undefined ? { role, status } : { role, status, customPermissions },
    });
    await loadGovernance();
  };

  const openPermissionsModal = (member: TeamMember) => {
    setPermMember(member);
    setPermSelection(member.effective_permissions || []);
  };

  const handleSaveCustomPermissions = async (resetToDefault = false) => {
    if (!permMember) return;
    setSaving(true);
    setError(null);
    try {
      await handleUpdateMember(
        permMember,
        permMember.role as 'manager' | 'sales_staff' | 'technician' | 'employee' | 'accountant' | 'staff',
        permMember.status,
        resetToDefault ? null : permSelection
      );
      setNotice(
        resetToDefault
          ? `Reset ${permMember.full_name} to default ${permMember.role} permissions.`
          : `Updated assigned permissions for ${permMember.full_name}.`
      );
      setPermMember(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save custom permissions.');
    } finally {
      setSaving(false);
    }
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setError(null);
    setNotice(null);
    if (file.size > 5 * 1024 * 1024) {
      setError('File exceeds the 5 MB security limit.');
      e.target.value = '';
      return;
    }
    setUploadingFile(true);
    try {
      const base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const result = String(reader.result || '');
          const idx = result.indexOf(',');
          resolve(idx >= 0 ? result.slice(idx + 1) : result);
        };
        reader.onerror = () => reject(new Error('Could not read file.'));
        reader.readAsDataURL(file);
      });

      const mimeType =
        file.type ||
        (file.name.toLowerCase().endsWith('.csv')
          ? 'text/csv'
          : file.name.toLowerCase().endsWith('.xlsx')
            ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
            : file.name.toLowerCase().endsWith('.pdf')
              ? 'application/pdf'
              : 'application/octet-stream');

      await apiRequest('/api/files/upload', {
        method: 'POST',
        body: {
          fileName: file.name,
          mimeType,
          contentBase64: base64,
          entityType: fileCategory,
        },
      });
      setNotice(`Uploaded "${file.name}" to your private business vault.`);
      await loadGovernance();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'File upload failed validation.');
    } finally {
      setUploadingFile(false);
      e.target.value = '';
    }
  };

  const handleDownloadFile = async (file: UploadedFileRecord) => {
    setError(null);
    try {
      const token = getStoredToken();
      const headers: Record<string, string> = {};
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetch(`/api/files/${file.id}/download`, {
        headers,
        credentials: 'include',
      });
      if (!res.ok) {
        const payload = await res.json().catch(() => ({}));
        throw new Error(payload?.error || 'Unable to download file.');
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = file.original_name;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to download private file.');
    }
  };

  const handleDeleteFile = async (fileId: string) => {
    setError(null);
    try {
      await apiRequest(`/api/files/${fileId}`, { method: 'DELETE' });
      setNotice('Private file removed.');
      await loadGovernance();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to delete file.');
    }
  };

  const handleDataExport = async () => {
    setError(null);
    try {
      const data = await apiRequest<Record<string, unknown>>('/api/settings/export');
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `Folio-Workspace-Export-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      setNotice('Full workspace data export downloaded.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to export data.');
    }
  };

  const handleVerifiedBackupExport = async () => {
    setError(null);
    setNotice(null);
    setExportingBackup(true);
    try {
      const bundle = await apiRequest<{ checksum: string; createdAt: string; [k: string]: unknown }>(
        '/api/backup/export'
      );
      const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `Folio-Verified-Backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      setNotice(`Verified backup downloaded (SHA-256: ${String(bundle.checksum).slice(0, 16)}...).`);
      await loadBackupStatus();
      await loadGovernance();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to export verified backup.');
    } finally {
      setExportingBackup(false);
    }
  };

  const handleRestoreFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setError(null);
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as Record<string, unknown>;
      if (parsed.schemaVersion !== 'folio-backup-v1' || !parsed.checksum || !parsed.data) {
        setError('Selected file is not a valid Folio v1 verified backup archive.');
        setRestorePayload(null);
        setRestoreFileName('');
        return;
      }
      setRestorePayload(parsed);
      setRestoreFileName(file.name);
    } catch {
      setError('Could not read the selected JSON backup file.');
      setRestorePayload(null);
      setRestoreFileName('');
    }
    e.target.value = '';
  };

  const handleRestoreBackup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!restorePayload) {
      setError('Please select a verified Folio backup file first.');
      return;
    }
    setError(null);
    setNotice(null);
    setRestoringBackup(true);
    try {
      const res = await apiRequest<{ message: string; restoredCounts: Record<string, number> }>(
        '/api/backup/restore',
        {
          method: 'POST',
          body: {
            password: restorePassword,
            backup: restorePayload,
          },
        }
      );
      setNotice(res.message);
      setRestoreModalOpen(false);
      setRestorePassword('');
      setRestorePayload(null);
      setRestoreFileName('');
      await loadBackupStatus();
      await loadGovernance();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Backup restore failed.');
    } finally {
      setRestoringBackup(false);
    }
  };

  const handleDeleteAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSaving(true);
    try {
      await apiRequest('/api/settings/account', {
        method: 'DELETE',
        body: { password: deletePassword },
      });
      navigate('/login', { replace: true });
      window.location.reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to delete account.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Security & Settings"
        subtitle="Configure business profile, SMS System Configuration, regional invoicing defaults, MFA, active sessions, granular team roles, private files, and audit logs."
        actions={
          <button type="button" onClick={openSmsModal} className={secondaryBtnClass}>
            <MessageSquare className="w-4 h-4 text-[#4A5D44]" />
            <span>SMS System Configuration</span>
          </button>
        }
      />

      <SegmentedTabs
        active={tab}
        onChange={setTab}
        tabs={[
          { id: 'profile', label: 'Account & Business' },
          { id: 'security', label: 'Password, MFA & Sessions' },
          { id: 'team', label: 'Team & Roles' },
          { id: 'files', label: `Private Document Vault (${files.length})` },
          { id: 'audit', label: 'Audit History' },
          { id: 'data', label: 'Data & Privacy' },
        ]}
      />

      {error && (
        <div className="rounded-lg border border-[#C45A28]/30 bg-[#FEF3EE] px-4 py-3 text-xs text-[#9A3E14]">
          {error}
        </div>
      )}
      {notice && (
        <div className="rounded-lg border border-[#E5E0D8] bg-white px-4 py-3 text-xs text-[#373D39] flex items-center gap-2">
          <ShieldCheck className="w-4 h-4 text-[#4A5D44]" />
          <span>{notice}</span>
        </div>
      )}

      {/* TAB 1: ACCOUNT & BUSINESS */}
      {tab === 'profile' && (
        <form onSubmit={handleSaveProfile} className="bg-white border border-[#E5E0D8] rounded-lg p-6 max-w-3xl space-y-6">
          <div className="space-y-4">
            <h2 className="font-display text-base font-semibold text-[#1F2421]">Account Details</h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className={labelClass}>Full Name</label>
                <input type="text" required value={fullName} onChange={(e) => setFullName(e.target.value)} className={inputClass} />
              </div>
              <div>
                <label className={labelClass}>Verified Email Address</label>
                <input type="email" disabled value={user?.email || ''} className={`${inputClass} bg-[#FAF8F5] text-[#5C6268]`} />
              </div>
            </div>
          </div>

          <div className="pt-6 border-t border-[#E5E0D8] space-y-4">
            <h2 className="font-display text-base font-semibold text-[#1F2421]">
              Business Profile & Regional Preferences
            </h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className={labelClass}>Business Name</label>
                <input type="text" disabled={!canEditSettings} value={bizName} onChange={(e) => setBizName(e.target.value)} className={inputClass} />
              </div>
              <div>
                <label className={labelClass}>Business Mode</label>
                <select
                  disabled={!canEditSettings}
                  value={businessMode}
                  onChange={(e) => {
                    const next = e.target.value as BusinessMode;
                    setBusinessMode(next);
                    const opt = BUSINESS_MODE_OPTIONS.find((o) => o.mode === next);
                    if (opt) setBizType(opt.label);
                  }}
                  className={inputClass}
                >
                  {BUSINESS_MODE_OPTIONS.map((opt) => (
                    <option key={opt.mode} value={opt.mode}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className={labelClass}>Business Type Label</label>
                <input type="text" disabled={!canEditSettings} value={bizType} onChange={(e) => setBizType(e.target.value)} className={inputClass} />
              </div>
              <div>
                <label className={labelClass}>Business GSTIN / Tax ID</label>
                <input
                  type="text"
                  disabled={!canEditSettings}
                  value={gstin}
                  onChange={(e) => setGstin(e.target.value.toUpperCase())}
                  placeholder="Optional (shown on GST invoices)"
                  className={`${inputClass} font-mono uppercase`}
                />
              </div>
              <div>
                <label className={labelClass}>Country</label>
                <input type="text" disabled={!canEditSettings} value={country} onChange={(e) => setCountry(e.target.value)} className={inputClass} />
              </div>
              <div>
                <label className={labelClass}>Preferred Currency (ISO code)</label>
                <input type="text" disabled={!canEditSettings} value={currency} onChange={(e) => setCurrency(e.target.value.toUpperCase())} className={`${inputClass} font-mono uppercase`} />
              </div>
              <div>
                <label className={labelClass}>Time Zone</label>
                <input type="text" disabled={!canEditSettings} value={timezone} onChange={(e) => setTimezone(e.target.value)} className={inputClass} />
              </div>
              <div>
                <label className={labelClass}>Date Format</label>
                <select disabled={!canEditSettings} value={dateFormat} onChange={(e) => setDateFormat(e.target.value)} className={inputClass}>
                  <option value="YYYY-MM-DD">YYYY-MM-DD</option>
                  <option value="DD/MM/YYYY">DD/MM/YYYY</option>
                  <option value="MM/DD/YYYY">MM/DD/YYYY</option>
                </select>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className={labelClass}>Business Phone</label>
                <input type="text" disabled={!canEditSettings} value={phone} onChange={(e) => setPhone(e.target.value)} className={inputClass} />
              </div>
              <div>
                <label className={labelClass}>Billing Contact Email</label>
                <input type="email" disabled={!canEditSettings} value={email} onChange={(e) => setEmail(e.target.value)} className={inputClass} />
              </div>
            </div>

            <div>
              <label className={labelClass}>Business Address (shown on invoices)</label>
              <input type="text" disabled={!canEditSettings} value={address} onChange={(e) => setAddress(e.target.value)} className={inputClass} />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 pt-2">
              <div>
                <label className={labelClass}>Invoice Number Prefix</label>
                <input type="text" disabled={!canEditSettings} value={invoicePrefix} onChange={(e) => setInvoicePrefix(e.target.value)} className={`${inputClass} font-mono uppercase`} />
              </div>
              <div>
                <label className={labelClass}>Default Tax Label</label>
                <input type="text" disabled={!canEditSettings} value={taxLabel} onChange={(e) => setTaxLabel(e.target.value)} className={inputClass} />
              </div>
              <div>
                <label className={labelClass}>Default Tax Rate (%)</label>
                <input type="number" min="0" max="100" step="0.01" disabled={!canEditSettings} value={taxRatePercent} onChange={(e) => setTaxRatePercent(e.target.value)} className={`${inputClass} font-mono`} />
              </div>
            </div>

            <div>
              <label className={labelClass}>Invoice Footer Text</label>
              <input type="text" disabled={!canEditSettings} value={invoiceFooter} onChange={(e) => setInvoiceFooter(e.target.value)} placeholder="Payment instructions or bank account details" className={inputClass} />
            </div>
          </div>

          <div className="pt-4 border-t border-[#E5E0D8] flex justify-end">
            <button type="submit" disabled={saving} className={primaryBtnClass}>
              {saving ? 'Saving...' : 'Save Changes'}
            </button>
          </div>
        </form>
      )}

      {/* TAB 2: SECURITY, MFA, SESSIONS */}
      {tab === 'security' && (
        <div className="space-y-6 max-w-3xl">
          {/* Change Password */}
          <form onSubmit={handleChangePassword} className="bg-white border border-[#E5E0D8] rounded-lg p-6 space-y-4">
            <h2 className="font-display text-base font-semibold text-[#1F2421]">Password Management</h2>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div>
                <label className={labelClass}>Current Password</label>
                <input type="password" required value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} className={inputClass} />
              </div>
              <div>
                <label className={labelClass}>New Password</label>
                <input type="password" required value={newPassword} onChange={(e) => setNewPassword(e.target.value)} className={inputClass} />
              </div>
              <div>
                <label className={labelClass}>Confirm New Password</label>
                <input type="password" required value={confirmPassword} onChange={(e) => setConfirmPassword(e.target.value)} className={inputClass} />
              </div>
            </div>
            <div className="flex justify-end">
              <button type="submit" disabled={saving} className={primaryBtnClass}>
                Update Password
              </button>
            </div>
          </form>

          {/* Multi-Factor Authentication */}
          <div className="bg-white border border-[#E5E0D8] rounded-lg p-6 space-y-4">
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 className="font-display text-base font-semibold text-[#1F2421]">
                  Multi-Factor Authentication (TOTP)
                </h2>
                <p className="text-xs text-[#5C6268] mt-0.5">
                  Protect sign-in with a time-based 6-digit code from any standard authenticator app.
                </p>
              </div>
              <StatusText status={user?.mfaEnabled ? 'active' : 'disabled'} />
            </div>

            {!user?.mfaEnabled && !mfaSetup && (
              <button type="button" onClick={handleStartMfa} className={secondaryBtnClass}>
                Set Up Authenticator App
              </button>
            )}

            {mfaSetup && (
              <form onSubmit={handleEnableMfa} className="space-y-4 border-t border-[#E5E0D8] pt-4">
                <div className="bg-[#FAF8F5] border border-[#E5E0D8] rounded-md p-4 space-y-2 text-xs">
                  <p className="font-medium text-[#1F2421]">
                    Add this secret key manually in your authenticator app (Google Authenticator, 1Password, Authy):
                  </p>
                  <p className="font-mono text-sm font-semibold tracking-wider text-[#1F2421] break-all">
                    {mfaSetup.secret}
                  </p>
                </div>
                <div className="flex items-end gap-3">
                  <div className="w-56">
                    <label className={labelClass}>Enter 6-digit verification code</label>
                    <input
                      type="text"
                      inputMode="numeric"
                      maxLength={6}
                      required
                      value={mfaVerifyCode}
                      onChange={(e) => setMfaVerifyCode(e.target.value.replace(/\D/g, ''))}
                      placeholder="000000"
                      className={`${inputClass} font-mono tracking-widest`}
                    />
                  </div>
                  <button type="submit" className={primaryBtnClass}>
                    Verify & Enable MFA
                  </button>
                </div>
              </form>
            )}

            {user?.mfaEnabled && (
              <form onSubmit={handleDisableMfa} className="flex flex-wrap items-end gap-3 border-t border-[#E5E0D8] pt-4">
                <div className="w-64">
                  <label className={labelClass}>Confirm password to disable MFA</label>
                  <input type="password" required value={disableMfaPassword} onChange={(e) => setDisableMfaPassword(e.target.value)} className={inputClass} />
                </div>
                <button type="submit" className={secondaryBtnClass}>
                  Disable MFA
                </button>
              </form>
            )}
          </div>

          {/* Active Sessions */}
          <div className="bg-white border border-[#E5E0D8] rounded-lg overflow-hidden">
            <div className="px-6 py-4 border-b border-[#E5E0D8] flex items-center justify-between gap-4">
              <div>
                <h2 className="font-display text-base font-semibold text-[#1F2421]">Active Sessions</h2>
                <p className="text-xs text-[#5C6268]">Revoke individual sessions or sign out everywhere.</p>
              </div>
              <button type="button" onClick={handleLogoutAllDevices} className={secondaryBtnClass}>
                <LogOut className="w-4 h-4" />
                <span>Log Out All Devices</span>
              </button>
            </div>
            <ul className="divide-y divide-[#F0ECE4]">
              {sessions.map((s) => (
                <li key={s.id} className="px-6 py-3.5 flex items-center justify-between gap-4 text-xs">
                  <div className="min-w-0">
                    <p className="font-medium text-[#1F2421] truncate">
                      {s.user_agent} {s.isCurrent ? '(Current session)' : ''}
                    </p>
                    <p className="text-[#5C6268] mt-0.5">
                      IP: {s.ip_address} · Last active: {formatDate(s.last_active_at)} · Expires: {formatDate(s.expires_at)}
                    </p>
                  </div>
                  {!s.isCurrent && (
                    <button
                      type="button"
                      onClick={() => revokeSession(s.id)}
                      className="text-[#C45A28] font-medium hover:underline whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      Revoke
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}

      {/* TAB 3: TEAM & ROLES */}
      {tab === 'team' && (
        <div className="bg-white border border-[#E5E0D8] rounded-lg overflow-hidden max-w-5xl">
          <div className="px-6 py-4 border-b border-[#E5E0D8] flex flex-wrap items-center justify-between gap-4">
            <div>
              <h2 className="font-display text-base font-semibold text-[#1F2421]">
                Authorized Users &amp; Role Permissions
              </h2>
              <p className="text-xs text-[#5C6268] mt-0.5">
                Business Owner has full control · Manager runs daily operations · Employee handles sales &amp; stock only (no financial or customer data unless explicitly authorized).
              </p>
            </div>
            {canManageTeam && (
              <button type="button" onClick={() => setAddMemberOpen(true)} className={primaryBtnClass}>
                <UserPlus className="w-4 h-4" />
                <span>Add User</span>
              </button>
            )}
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-sm">
              <thead>
                <tr className="border-b border-[#E5E0D8] text-xs font-medium text-[#5C6268]">
                  <th className="py-3 px-5">Name &amp; Email</th>
                  <th className="py-3 px-4">Role</th>
                  <th className="py-3 px-4">Assigned Scope</th>
                  <th className="py-3 px-4">MFA</th>
                  <th className="py-3 px-4">Status</th>
                  {canManageTeam && <th className="py-3 px-5 text-right">Access Controls</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-[#F0ECE4]">
                {team.map((m) => (
                  <tr key={m.id} className="hover:bg-[#FAF8F5]">
                    <td className="py-3 px-5">
                      <p className="font-medium text-[#1F2421]">{m.full_name}</p>
                      <p className="text-xs text-[#5C6268]">{m.email}</p>
                    </td>
                    <td className="py-3 px-4 text-xs font-medium text-[#373D39]">
                      {ROLE_LABELS[m.role] || m.role}
                    </td>
                    <td className="py-3 px-4 text-xs text-[#5C6268]">
                      <span className="font-mono tabular-nums text-[#1F2421]">
                        {m.effective_permissions?.length ?? 0}
                      </span>{' '}
                      permissions
                      {m.has_custom_permissions ? ' · Customized' : ' · Default'}
                    </td>
                    <td className="py-3 px-4">
                      <StatusText status={m.mfa_enabled === 1 ? 'active' : 'disabled'} />
                    </td>
                    <td className="py-3 px-4">
                      <StatusText status={m.status} />
                    </td>
                    {canManageTeam && (
                      <td className="py-3 px-5 text-right whitespace-nowrap">
                        {m.role !== 'owner' ? (
                          <div className="inline-flex items-center gap-2.5">
                            <select
                              value={m.role}
                              onChange={(e) =>
                                handleUpdateMember(
                                  m,
                                  e.target.value as
                                    | 'manager'
                                    | 'sales_staff'
                                    | 'technician'
                                    | 'employee'
                                    | 'accountant'
                                    | 'staff',
                                  m.status
                                )
                              }
                              className="rounded border border-[#D8D2C8] bg-white px-2 py-1 text-xs"
                            >
                              <option value="manager">Manager</option>
                              <option value="sales_staff">Sales Staff</option>
                              <option value="technician">Technician</option>
                              <option value="employee">Employee</option>
                              <option value="accountant">Accountant</option>
                              <option value="staff">Staff</option>
                            </select>
                            <button
                              type="button"
                              onClick={() => openPermissionsModal(m)}
                              className="inline-flex items-center gap-1 text-xs font-medium text-[#1F2421] hover:text-[#4A5D44] hover:underline cursor-pointer"
                            >
                              <SlidersHorizontal className="w-3.5 h-3.5" />
                              <span>Permissions</span>
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                handleUpdateMember(
                                  m,
                                  m.role as
                                    | 'manager'
                                    | 'sales_staff'
                                    | 'technician'
                                    | 'employee'
                                    | 'accountant'
                                    | 'staff',
                                  m.status === 'active' ? 'disabled' : 'active'
                                )
                              }
                              className="text-xs font-medium text-[#4A5D44] hover:underline cursor-pointer"
                            >
                              {m.status === 'active' ? 'Disable' : 'Enable'}
                            </button>
                          </div>
                        ) : (
                          <span className="text-xs text-[#8E9397]">Primary Owner</span>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 4: PRIVATE DOCUMENT VAULT */}
      {tab === 'files' && (
        <div className="space-y-6 max-w-4xl">
          <div className="bg-white border border-[#E5E0D8] rounded-lg p-6 space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <h2 className="font-display text-base font-semibold text-[#1F2421]">
                  Private Business Document Vault
                </h2>
                <p className="text-xs text-[#5C6268] mt-0.5">
                  Files are stored privately per business with MIME and binary signature checks
                  (PDF, PNG, JPG, CSV, XLSX — max 5 MB). No public links are ever exposed.
                </p>
              </div>
            </div>

            {canManageFiles && (
              <div className="flex flex-wrap items-end gap-3 pt-2 border-t border-[#E5E0D8]">
                <div>
                  <label className={labelClass}>Document Category</label>
                  <select
                    value={fileCategory}
                    onChange={(e) =>
                      setFileCategory(
                        e.target.value as 'general' | 'expense' | 'invoice' | 'customer' | 'import'
                      )
                    }
                    className={`${inputClass} w-44`}
                  >
                    <option value="general">General Document</option>
                    <option value="expense">Expense Receipt</option>
                    <option value="invoice">Invoice Attachment</option>
                    <option value="customer">Customer Record</option>
                    <option value="import">Spreadsheet Import</option>
                  </select>
                </div>
                <label className={`${primaryBtnClass} cursor-pointer`}>
                  <FileUp className="w-4 h-4" />
                  <span>{uploadingFile ? 'Validating & Uploading...' : 'Upload Private File'}</span>
                  <input
                    type="file"
                    accept=".pdf,.png,.jpg,.jpeg,.csv,.xlsx"
                    disabled={uploadingFile}
                    onChange={handleFileUpload}
                    className="sr-only"
                  />
                </label>
              </div>
            )}
          </div>

          <div className="bg-white border border-[#E5E0D8] rounded-lg overflow-hidden">
            {files.length === 0 ? (
              <p className="p-8 text-xs text-[#5C6268] text-center">
                No private documents uploaded yet. Upload receipts, supplier invoices, or CSV/XLSX
                files above.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-[#E5E0D8] text-[#5C6268]">
                      <th className="py-3 px-5">File Name</th>
                      <th className="py-3 px-4">Category</th>
                      <th className="py-3 px-4">Size</th>
                      <th className="py-3 px-4">Uploaded</th>
                      <th className="py-3 px-5 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#F0ECE4]">
                    {files.map((f) => (
                      <tr key={f.id} className="hover:bg-[#FAF8F5]">
                        <td className="py-3 px-5">
                          <p className="font-medium text-[#1F2421]">{f.original_name}</p>
                          <p className="text-[11px] font-mono text-[#5C6268]">{f.mime_type}</p>
                        </td>
                        <td className="py-3 px-4 capitalize text-[#5C6268]">{f.entity_type}</td>
                        <td className="py-3 px-4 font-mono tabular-nums text-[#5C6268]">
                          {formatFileSize(f.size_bytes)}
                        </td>
                        <td className="py-3 px-4 text-[#5C6268] whitespace-nowrap">
                          {formatDate(f.created_at)}
                        </td>
                        <td className="py-3 px-5 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-3">
                            <button
                              type="button"
                              onClick={() => handleDownloadFile(f)}
                              className="inline-flex items-center gap-1 font-medium text-[#4A5D44] hover:underline cursor-pointer"
                            >
                              <Download className="w-3.5 h-3.5" />
                              <span>Download</span>
                            </button>
                            {canManageFiles && (
                              <button
                                type="button"
                                onClick={() => handleDeleteFile(f.id)}
                                className="inline-flex items-center gap-1 font-medium text-[#C45A28] hover:underline cursor-pointer"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                                <span>Delete</span>
                              </button>
                            )}
                          </div>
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

      {/* TAB 5: AUDIT HISTORY */}
      {tab === 'audit' && (
        <div className="bg-white border border-[#E5E0D8] rounded-lg overflow-hidden">
          <div className="px-6 py-4 border-b border-[#E5E0D8]">
            <h2 className="font-display text-base font-semibold text-[#1F2421]">Audit History</h2>
            <p className="text-xs text-[#5C6268]">
              Immutable record of authentication, financial, inventory, file access, reminder, and
              configuration actions.
            </p>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-[#E5E0D8] text-[#5C6268]">
                  <th className="py-3 px-5">Timestamp</th>
                  <th className="py-3 px-4">Actor</th>
                  <th className="py-3 px-4">Action</th>
                  <th className="py-3 px-4">Entity</th>
                  <th className="py-3 px-5">IP Address</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#F0ECE4]">
                {auditLogs.slice((auditPage - 1) * 15, auditPage * 15).map((log) => (
                  <tr key={log.id} className="hover:bg-[#FAF8F5]">
                    <td className="py-2.5 px-5 font-mono text-[#5C6268] whitespace-nowrap">
                      {new Date(log.created_at).toLocaleString()}
                    </td>
                    <td className="py-2.5 px-4 text-[#1F2421]">
                      {log.actor_name || log.actor_email || 'System'}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-[#1F2421]">{log.action}</td>
                    <td className="py-2.5 px-4 text-[#5C6268]">{log.entity_type}</td>
                    <td className="py-2.5 px-5 font-mono text-[#5C6268]">{log.ip_address}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <PaginationBar
            page={auditPage}
            pageSize={15}
            total={auditLogs.length}
            onPageChange={setAuditPage}
          />
        </div>
      )}

      {/* TAB 6: DATA BACKUP, RECOVERY & ACCOUNT DELETION */}
      {tab === 'data' && (
        <div className="space-y-6 max-w-3xl">
          {/* Owner-Only Verified Backup & Recovery */}
          <div className="bg-white border border-[#E5E0D8] rounded-lg p-6 space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="font-display text-base font-semibold text-[#1F2421] flex items-center gap-2">
                  <Database className="w-4 h-4 text-[#4A5D44]" />
                  <span>Verified Data Backup &amp; Recovery</span>
                </h2>
                <p className="text-xs text-[#5C6268] leading-relaxed mt-1">
                  Export a SHA-256 checksum-verified backup of your entire business workspace (customers,
                  products, sales, expenses, invoices, mobile IMEIs, repairs, and appointments), or safely
                  restore a previous backup using non-destructive merge without deleting live records.
                </p>
              </div>
              {backupStatus && (
                <span className="font-mono text-[11px] text-[#4A5D44] bg-[#F4F8F2] border border-[#D4E2CE] rounded px-2.5 py-1">
                  Runtime: {backupStatus.databaseRuntime}
                </span>
              )}
            </div>

            {loadingBackup ? (
              <p className="text-xs text-[#5C6268]">Loading live backup status...</p>
            ) : backupStatus?.counts ? (
              <div className="grid grid-cols-3 sm:grid-cols-5 gap-2.5">
                {[
                  { label: 'Customers', val: backupStatus.counts.customers },
                  { label: 'Products', val: backupStatus.counts.products },
                  { label: 'Sales', val: backupStatus.counts.sales },
                  { label: 'Invoices', val: backupStatus.counts.invoices },
                  { label: 'Repairs', val: backupStatus.counts.repairJobs },
                ].map((item) => (
                  <div
                    key={item.label}
                    className="rounded-md border border-[#EFECE6] bg-[#FAF8F5] px-3 py-2"
                  >
                    <p className="text-[11px] text-[#5C6268]">{item.label}</p>
                    <p className="font-mono text-sm font-semibold text-[#1F2421] tabular-nums">
                      {item.val}
                    </p>
                  </div>
                ))}
              </div>
            ) : null}

            <div className="flex flex-wrap items-center gap-3 pt-1">
              <button
                type="button"
                disabled={exportingBackup || user?.role !== 'owner'}
                onClick={handleVerifiedBackupExport}
                className={primaryBtnClass}
              >
                <Download className="w-4 h-4" />
                <span>{exportingBackup ? 'Generating Checksum...' : 'Download Verified Backup (.json)'}</span>
              </button>
              <button
                type="button"
                disabled={user?.role !== 'owner'}
                onClick={() => {
                  setError(null);
                  setRestoreModalOpen(true);
                }}
                className={secondaryBtnClass}
              >
                <RotateCcw className="w-4 h-4" />
                <span>Restore From Backup</span>
              </button>
              <button type="button" onClick={handleDataExport} className={secondaryBtnClass}>
                <Download className="w-4 h-4" />
                <span>Portable Archive</span>
              </button>
            </div>

            {user?.role !== 'owner' && (
              <p className="text-xs text-[#8E9397]">
                Only the Business Owner can generate or restore full workspace backups.
              </p>
            )}

            {backupStatus?.logs && backupStatus.logs.length > 0 && (
              <div className="border border-[#E5E0D8] rounded-md overflow-hidden mt-3">
                <div className="px-4 py-2.5 bg-[#FAF8F5] border-b border-[#E5E0D8] text-xs font-semibold text-[#1F2421]">
                  Backup &amp; Restore History ({backupStatus.logs.length})
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="border-b border-[#E5E0D8] text-[#5C6268]">
                        <th className="py-2 px-4">Date</th>
                        <th className="py-2 px-3">Action</th>
                        <th className="py-2 px-3">Records</th>
                        <th className="py-2 px-4">SHA-256 Checksum</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#F0ECE4]">
                      {backupStatus.logs.map((log) => (
                        <tr key={log.id}>
                          <td className="py-2 px-4 font-mono text-[#5C6268] whitespace-nowrap">
                            {new Date(log.created_at).toLocaleString()}
                          </td>
                          <td className="py-2 px-3">
                            <StatusText status={log.action === 'restore' ? 'active' : 'completed'} />
                          </td>
                          <td className="py-2 px-3 font-mono tabular-nums">{log.record_count}</td>
                          <td className="py-2 px-4 font-mono text-[#5C6268]">
                            {log.checksum_sha256 ? `${log.checksum_sha256.slice(0, 18)}...` : '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>

          <div className="bg-white border border-[#C45A28]/35 rounded-lg p-6 space-y-3">
            <h2 className="font-display text-base font-semibold text-[#9A3E14]">Account Deletion</h2>
            <p className="text-xs text-[#5C6268] leading-relaxed">
              Permanently remove your account{user?.role === 'owner' ? ' and all associated business data' : ''}.
              This action cannot be reversed and requires password verification.
            </p>
            <button
              type="button"
              onClick={() => setDeleteModalOpen(true)}
              className="inline-flex items-center gap-2 rounded-md border border-[#C45A28]/40 bg-[#FEF3EE] px-4 py-2 text-xs font-medium text-[#C45A28] hover:bg-[#FDE5DA] cursor-pointer"
            >
              <Trash2 className="w-4 h-4" />
              <span>Delete Account</span>
            </button>
          </div>
        </div>
      )}

      {/* Add Team Member Modal */}
      <Modal open={addMemberOpen} onClose={() => setAddMemberOpen(false)} title="Add Authorized User">
        <form onSubmit={handleAddMember} className="space-y-4">
          <div>
            <label className={labelClass}>Full Name</label>
            <input type="text" required value={memberName} onChange={(e) => setMemberName(e.target.value)} className={inputClass} />
          </div>
          <div>
            <label className={labelClass}>Email Address</label>
            <input type="email" required value={memberEmail} onChange={(e) => setMemberEmail(e.target.value)} className={inputClass} />
          </div>
          <div>
            <label className={labelClass}>Temporary Password (min 8 chars, upper, lower, number)</label>
            <input type="password" required value={memberPassword} onChange={(e) => setMemberPassword(e.target.value)} className={inputClass} />
          </div>
          <div>
            <label className={labelClass}>Role</label>
            <select
              value={memberRole}
              onChange={(e) =>
                setMemberRole(
                  e.target.value as
                    | 'manager'
                    | 'sales_staff'
                    | 'technician'
                    | 'employee'
                    | 'accountant'
                    | 'staff'
                )
              }
              className={inputClass}
            >
              <option value="sales_staff">Sales Staff (POS, Billing, Customers &amp; Repair Intake)</option>
              <option value="technician">Technician (Repair Tickets &amp; Parts Inventory)</option>
              <option value="manager">Manager (Operations, Purchases &amp; Analytics)</option>
              <option value="employee">Employee (Sales &amp; Inventory only by default)</option>
              <option value="accountant">Accountant (Finance &amp; Reports)</option>
              <option value="staff">Staff (Sales &amp; Inventory)</option>
            </select>
          </div>
          <div className="flex justify-end gap-2 pt-3 border-t border-[#E5E0D8]">
            <button type="button" onClick={() => setAddMemberOpen(false)} className={secondaryBtnClass}>Cancel</button>
            <button type="submit" disabled={saving} className={primaryBtnClass}>{saving ? 'Adding...' : 'Add User'}</button>
          </div>
        </form>
      </Modal>

      {/* Customize Assigned Permissions Modal */}
      <Modal
        open={Boolean(permMember)}
        onClose={() => setPermMember(null)}
        title={permMember ? `Assigned Permissions — ${permMember.full_name}` : 'Assigned Permissions'}
        subtitle="Customize exact module permissions. Financial and customer access stay disabled for Employees unless explicitly checked."
        maxWidth="max-w-2xl"
      >
        {permMember && (
          <div className="space-y-5">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {(availablePermissions.length > 0
                ? availablePermissions.filter((p) => p !== 'manage_team')
                : Object.keys(PERMISSION_LABELS)
              ).map((perm) => {
                const meta = PERMISSION_LABELS[perm] || { label: perm, group: 'Other' };
                const checked = permSelection.includes(perm);
                return (
                  <label
                    key={perm}
                    className="flex items-start gap-2.5 rounded-md border border-[#E5E0D8] p-3 hover:bg-[#FAF8F5] cursor-pointer"
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) => {
                        setPermSelection((prev) =>
                          e.target.checked
                            ? Array.from(new Set([...prev, perm]))
                            : prev.filter((item) => item !== perm)
                        );
                      }}
                      className="mt-0.5 rounded border-[#D8D2C8] accent-[#4A5D44]"
                    />
                    <div className="min-w-0">
                      <p className="text-xs font-medium text-[#1F2421]">{meta.label}</p>
                      <p className="text-[11px] text-[#5C6268]">{meta.group}</p>
                    </div>
                  </label>
                );
              })}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-4 border-t border-[#E5E0D8]">
              <button
                type="button"
                disabled={saving}
                onClick={() => handleSaveCustomPermissions(true)}
                className="text-xs font-medium text-[#5C6268] hover:text-[#1F2421] hover:underline cursor-pointer"
              >
                Reset to {permMember.role} defaults
              </button>
              <div className="flex items-center gap-2">
                <button type="button" onClick={() => setPermMember(null)} className={secondaryBtnClass}>
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => handleSaveCustomPermissions(false)}
                  className={primaryBtnClass}
                >
                  {saving ? 'Saving...' : 'Save Permissions'}
                </button>
              </div>
            </div>
          </div>
        )}
      </Modal>

      {/* SMS System Configuration Modal */}
      <Modal
        open={smsModalOpen}
        onClose={() => setSmsModalOpen(false)}
        title="SMS System Configuration"
        subtitle="Inspect server-side SMS gateway readiness and simulate payment reminders in Test Mode without live credits."
        maxWidth="max-w-2xl"
      >
        <div className="space-y-5">
          {smsLoading ? (
            <p className="py-6 text-center text-xs text-[#5C6268]">Checking SMS gateway status...</p>
          ) : smsGateway ? (
            <>
              {/* Gateway Status Summary */}
              <div className="rounded-lg border border-[#E5E0D8] bg-[#FAF8F5] p-4 space-y-2.5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-[#1F2421]">Current SMS Gateway Status</span>
                  <StatusText
                    status={
                      smsGateway.isDemoWorkspace
                        ? 'demo_workspace_blocked'
                        : smsGateway.liveEnabled
                          ? 'active'
                          : 'test_mode'
                    }
                  />
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-1">
                  <div>
                    <p className="text-[#5C6268]">Provider</p>
                    <p className="font-mono font-medium text-[#1F2421] mt-0.5">{smsGateway.provider}</p>
                  </div>
                  <div>
                    <p className="text-[#5C6268]">Credentials</p>
                    <p className="font-medium text-[#1F2421] mt-0.5">
                      {smsGateway.configured ? 'Configured' : 'Not configured'}
                    </p>
                  </div>
                  <div>
                    <p className="text-[#5C6268]">Live Approval</p>
                    <p className="font-medium text-[#1F2421] mt-0.5">
                      {smsGateway.liveApproved ? 'Approved' : 'Not approved'}
                    </p>
                  </div>
                  <div>
                    <p className="text-[#5C6268]">Live Credits Used</p>
                    <p className="font-mono font-medium text-[#3B4B36] mt-0.5">0 (Test Mode)</p>
                  </div>
                </div>
                <p className="text-[#5C6268] leading-relaxed pt-1 border-t border-[#E5E0D8]">
                  {smsGateway.isDemoWorkspace
                    ? 'You are inside a separated DEMO DATA workspace. Live SMS transmission is permanently disabled in demo workspaces.'
                    : smsGateway.notice}
                </p>
              </div>

              {/* Test Mode Simulation Form (shown whenever live gateway is not active) */}
              {(!smsGateway.liveEnabled || smsGateway.isDemoWorkspace) && (
                <form
                  onSubmit={handleSimulateTestSms}
                  className="rounded-lg border border-[#E5E0D8] p-4 space-y-3.5"
                >
                  <div>
                    <h3 className="font-display text-sm font-semibold text-[#1F2421]">
                      Test Mode — Simulate Reminder to Your Mobile Number
                    </h3>
                    <p className="text-xs text-[#5C6268] mt-0.5">
                      Demonstrates the payment reminder workflow without live SMS credits. Every simulation is logged in the <span className="font-mono">test_sms_logs</span> table.
                    </p>
                  </div>

                  {testSmsFeedback && (
                    <div className="rounded-md border border-[#C6D4BE] bg-[#F1F5EE] px-3 py-2 text-xs text-[#3B4B36]">
                      {testSmsFeedback}
                    </div>
                  )}

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className={labelClass}>Business Owner Mobile Number</label>
                      <input
                        type="tel"
                        required
                        value={testSmsPhone}
                        onChange={(e) => setTestSmsPhone(e.target.value)}
                        placeholder="+91 98765 43210"
                        className={`${inputClass} font-mono`}
                      />
                    </div>
                    <div>
                      <label className={labelClass}>Execution Mode</label>
                      <input
                        type="text"
                        disabled
                        value="Test Mode (0 live credits · Logged to test_sms_logs)"
                        className={`${inputClass} bg-[#FAF8F5] text-[#5C6268]`}
                      />
                    </div>
                  </div>

                  <div>
                    <label className={labelClass}>Simulated Payment Reminder Message</label>
                    <textarea
                      rows={3}
                      required
                      value={testSmsMessage}
                      onChange={(e) => setTestSmsMessage(e.target.value)}
                      className={inputClass}
                    />
                  </div>

                  <div className="flex justify-end">
                    <button
                      type="submit"
                      disabled={sendingTestSms || !canEditSettings}
                      className={primaryBtnClass}
                    >
                      {sendingTestSms ? 'Logging Simulation...' : 'Simulate Test Reminder (0 Credits)'}
                    </button>
                  </div>
                </form>
              )}

              {/* test_sms_logs History Table */}
              <div className="border border-[#E5E0D8] rounded-lg overflow-hidden">
                <div className="px-4 py-3 bg-[#FAF8F5] border-b border-[#E5E0D8] flex items-center justify-between">
                  <p className="text-xs font-semibold text-[#1F2421]">
                    Simulated Test Logs (<span className="font-mono">test_sms_logs</span>)
                  </p>
                  <span className="font-mono text-[11px] text-[#5C6268] tabular-nums">
                    {testSmsLogs.length} record{testSmsLogs.length === 1 ? '' : 's'}
                  </span>
                </div>
                {testSmsLogs.length === 0 ? (
                  <p className="px-4 py-6 text-center text-xs text-[#5C6268]">
                    No simulated test reminders logged yet. Run a simulation above to verify the workflow.
                  </p>
                ) : (
                  <div className="overflow-x-auto max-h-56 overflow-y-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-[#E5E0D8] text-[#5C6268]">
                        <tr>
                          <th className="px-4 py-2 font-medium">Timestamp</th>
                          <th className="px-4 py-2 font-medium">Mobile</th>
                          <th className="px-4 py-2 font-medium">Gateway</th>
                          <th className="px-4 py-2 font-medium">Message</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#F0ECE4]">
                        {testSmsLogs.map((row) => (
                          <tr key={row.id}>
                            <td className="px-4 py-2 font-mono text-[#5C6268] whitespace-nowrap">
                              {new Date(row.created_at).toLocaleString()}
                            </td>
                            <td className="px-4 py-2 font-mono text-[#1F2421] whitespace-nowrap">
                              {row.phone}
                            </td>
                            <td className="px-4 py-2 whitespace-nowrap">
                              <StatusText status={row.gateway_status} />
                            </td>
                            <td className="px-4 py-2 text-[#373D39] max-w-xs truncate">
                              {row.message}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </>
          ) : null}
        </div>
      </Modal>

      {/* Restore Verified Backup Modal */}
      <Modal
        open={restoreModalOpen}
        onClose={() => setRestoreModalOpen(false)}
        title="Restore Workspace From Verified Backup"
        subtitle="Non-destructive merge restore: verifies SHA-256 integrity and owner password before restoring missing records without deleting live data."
      >
        <form onSubmit={handleRestoreBackup} className="space-y-4">
          <div>
            <label className={labelClass}>Select Folio Backup File (.json)</label>
            <label className="flex items-center justify-center gap-2 rounded-lg border border-dashed border-[#D8D2C8] bg-[#FAF8F5] px-4 py-4 text-xs text-[#373D39] hover:border-[#4A5D44] cursor-pointer">
              <Upload className="w-4 h-4 text-[#4A5D44]" />
              <span>{restoreFileName || 'Choose a Folio-Verified-Backup JSON file...'}</span>
              <input
                type="file"
                accept=".json,application/json"
                onChange={handleRestoreFileChange}
                className="sr-only"
              />
            </label>
          </div>
          <div>
            <label className={labelClass}>Confirm Owner Password</label>
            <input
              type="password"
              required
              value={restorePassword}
              onChange={(e) => setRestorePassword(e.target.value)}
              placeholder="Enter your owner account password"
              className={inputClass}
            />
          </div>
          <div className="flex justify-end gap-2 pt-3 border-t border-[#E5E0D8]">
            <button type="button" onClick={() => setRestoreModalOpen(false)} className={secondaryBtnClass}>
              Cancel
            </button>
            <button
              type="submit"
              disabled={restoringBackup || !restorePayload}
              className={primaryBtnClass}
            >
              {restoringBackup ? 'Verifying & Restoring...' : 'Verify & Merge Restore'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Delete Account Confirmation Modal */}
      <Modal
        open={deleteModalOpen}
        onClose={() => setDeleteModalOpen(false)}
        title="Confirm Account Deletion"
        subtitle="Enter your current password to permanently delete this account."
      >
        <form onSubmit={handleDeleteAccount} className="space-y-4">
          <div>
            <label className={labelClass}>Current Password</label>
            <input type="password" required value={deletePassword} onChange={(e) => setDeletePassword(e.target.value)} className={inputClass} />
          </div>
          <div className="flex justify-end gap-2 pt-3 border-t border-[#E5E0D8]">
            <button type="button" onClick={() => setDeleteModalOpen(false)} className={secondaryBtnClass}>Cancel</button>
            <button
              type="submit"
              disabled={saving}
              className="rounded-md bg-[#C45A28] px-4 py-2 text-sm font-medium text-white hover:bg-[#A84A1E] cursor-pointer"
            >
              {saving ? 'Deleting...' : 'Permanently Delete'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
