import React, { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  ArrowLeft,
  Calendar,
  CheckCircle2,
  Clock,
  Download,
  Home,
  LayoutDashboard,
  LogOut,
  MapPin,
  Phone,
  Search,
  ShieldCheck,
  Smartphone,
  Upload,
  User,
  Video,
  Wrench,
  XCircle,
} from 'lucide-react';
import jsPDF from 'jspdf';
import { FolioAttribution, FolioLogo } from '../components/FolioLogo';
import { VideoCallRoom } from '../components/VideoCallRoom';
import { ErrorBanner, SuccessBanner, inputClass, primaryBtnClass, secondaryBtnClass } from '../components/ui';
import { useAuth } from '../context/AuthContext';
import { formatDate, formatMoney, todayIso } from '../lib/api';
import type { RepairJobRecord, ServiceAppointmentRecord, VideoJoinPayload } from '../lib/types';

interface PortalShopSummary {
  businessId: string;
  businessName: string;
  businessType: string;
  currency: string;
  portalSlug: string;
  videoConsultationEnabled: boolean;
  contactPhone: string;
  contactAddress: string;
  contactHoursNote: string;
  workingDays?: string[];
  openTime?: string;
  closeTime?: string;
  slotDurationMinutes?: number;
}

interface PortalCustomerAccount {
  id: string;
  businessId: string;
  name: string;
  phone: string;
  email: string;
}

interface SlotOption {
  time: string;
  available: boolean;
  reason?: string;
}

const PROBLEM_CATEGORIES = [
  'Display',
  'Battery',
  'Charging',
  'Speaker',
  'Microphone',
  'Camera',
  'Network',
  'Software',
  'Water damage',
  'Other',
];

const REPAIR_STAGES: Array<{ key: string; label: string }> = [
  { key: 'appointment_booked', label: 'Booked' },
  { key: 'received', label: 'Received' },
  { key: 'diagnosing', label: 'Diagnosing' },
  { key: 'waiting_for_parts', label: 'Waiting Parts' },
  { key: 'in_progress', label: 'Repairing' },
  { key: 'ready', label: 'Ready' },
  { key: 'delivered', label: 'Delivered' },
];

const PORTAL_TOKEN_KEY = 'folio_customer_portal_token';

async function portalFetch<T>(
  path: string,
  options: { method?: string; body?: unknown; token?: string | null } = {}
): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  const res = await fetch(path, {
    method: options.method || 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error || 'Request could not be completed.');
  }
  return data as T;
}

export function CustomerPortalPage() {
  const { slug } = useParams<{ slug?: string }>();
  const navigate = useNavigate();
  const { isAuthenticated: ownerAuthenticated, business: ownerBusiness } = useAuth();

  const [shops, setShops] = useState<PortalShopSummary[]>([]);
  const [shop, setShop] = useState<PortalShopSummary | null>(null);
  const [loadingShop, setLoadingShop] = useState(true);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');

  // Portal customer session
  const [portalToken, setPortalToken] = useState<string | null>(() => {
    try {
      return window.sessionStorage.getItem(PORTAL_TOKEN_KEY);
    } catch {
      return null;
    }
  });
  const [account, setAccount] = useState<PortalCustomerAccount | null>(null);
  const [myAppointments, setMyAppointments] = useState<ServiceAppointmentRecord[]>([]);
  const [myRepairs, setMyRepairs] = useState<RepairJobRecord[]>([]);

  // Active customer view
  const [view, setView] = useState<
    'home' | 'auth' | 'book_repair' | 'book_video' | 'track' | 'contact' | 'my_bookings'
  >('home');
  const [postAuthTarget, setPostAuthTarget] = useState<'book_repair' | 'book_video' | 'my_bookings'>(
    'my_bookings'
  );
  const [authMode, setAuthMode] = useState<'login' | 'register'>('register');
  const [authForm, setAuthForm] = useState({ name: '', phone: '', pin: '', email: '' });
  const [busy, setBusy] = useState(false);

  // Booking form state
  const [bookForm, setBookForm] = useState({
    deviceBrand: '',
    deviceModel: '',
    deviceImei: '',
    problemCategory: PROBLEM_CATEGORIES[0],
    problemDescription: '',
    appointmentDate: todayIso(),
    appointmentTime: '',
  });
  const [slots, setSlots] = useState<SlotOption[]>([]);
  const [slotsNote, setSlotsNote] = useState('');
  const [loadingSlots, setLoadingSlots] = useState(false);
  const [attachments, setAttachments] = useState<
    Array<{ originalName: string; mimeType: string; dataUrl: string }>
  >([]);

  // Reschedule modal
  const [rescheduleTarget, setRescheduleTarget] = useState<ServiceAppointmentRecord | null>(null);
  const [rescheduleDate, setRescheduleDate] = useState(todayIso());
  const [rescheduleTime, setRescheduleTime] = useState('');
  const [rescheduleSlots, setRescheduleSlots] = useState<SlotOption[]>([]);

  // Public tracker state
  const [trackCode, setTrackCode] = useState('');
  const [trackPhone, setTrackPhone] = useState('');
  const [trackResult, setTrackResult] = useState<{
    appointment: ServiceAppointmentRecord | null;
    repairJob: RepairJobRecord | null;
  } | null>(null);

  // Active live video session
  const [videoSession, setVideoSession] = useState<VideoJoinPayload | null>(null);

  // Load shop or shop directory
  useEffect(() => {
    let active = true;
    async function load() {
      setLoadingShop(true);
      setError('');
      try {
        if (slug) {
          const res = await portalFetch<{ shop: PortalShopSummary }>(
            `/api/portal/shop/${encodeURIComponent(slug)}`
          );
          if (active) setShop(res.shop);
        } else {
          const res = await portalFetch<{ shops: PortalShopSummary[] }>('/api/portal/shops');
          if (active) {
            setShops(res.shops);
            if (res.shops.length === 1) {
              setShop(res.shops[0]);
            }
          }
        }
      } catch (err) {
        if (active) setError(err instanceof Error ? err.message : 'Unable to load service portal.');
      } finally {
        if (active) setLoadingShop(false);
      }
    }
    void load();
    return () => {
      active = false;
    };
  }, [slug]);

  const loadMyPortalData = useCallback(async (token: string) => {
    try {
      const res = await portalFetch<{
        account: PortalCustomerAccount;
        appointments: ServiceAppointmentRecord[];
        repairs: RepairJobRecord[];
      }>('/api/portal/me', { token });
      setAccount(res.account);
      setMyAppointments(res.appointments || []);
      setMyRepairs(res.repairs || []);
    } catch {
      setPortalToken(null);
      setAccount(null);
      try {
        window.sessionStorage.removeItem(PORTAL_TOKEN_KEY);
      } catch {
        // ignore
      }
    }
  }, []);

  useEffect(() => {
    if (portalToken) {
      void loadMyPortalData(portalToken);
    }
  }, [portalToken, loadMyPortalData]);

  // Fetch available time slots when date or shop changes
  const fetchSlotsForDate = useCallback(
    async (dateStr: string, target: 'book' | 'reschedule') => {
      if (!shop) return;
      if (target === 'book') setLoadingSlots(true);
      try {
        const res = await portalFetch<{ slots: SlotOption[]; note?: string }>(
          `/api/portal/shop/${encodeURIComponent(shop.portalSlug)}/slots?date=${encodeURIComponent(dateStr)}`
        );
        if (target === 'book') {
          setSlots(res.slots || []);
          setSlotsNote(res.note || '');
          const firstAvail = (res.slots || []).find((s) => s.available);
          setBookForm((prev) => ({ ...prev, appointmentTime: firstAvail ? firstAvail.time : '' }));
        } else {
          setRescheduleSlots(res.slots || []);
          const firstAvail = (res.slots || []).find((s) => s.available);
          setRescheduleTime(firstAvail ? firstAvail.time : '');
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to load available slots.');
      } finally {
        if (target === 'book') setLoadingSlots(false);
      }
    },
    [shop]
  );

  useEffect(() => {
    if ((view === 'book_repair' || view === 'book_video') && shop) {
      void fetchSlotsForDate(bookForm.appointmentDate, 'book');
    }
  }, [view, shop, bookForm.appointmentDate, fetchSlotsForDate]);

  useEffect(() => {
    if (rescheduleTarget && shop) {
      void fetchSlotsForDate(rescheduleDate, 'reschedule');
    }
  }, [rescheduleTarget, rescheduleDate, shop, fetchSlotsForDate]);

  const startAuthenticatedFlow = (target: 'book_repair' | 'book_video' | 'my_bookings') => {
    setError('');
    setSuccess('');
    if (account && portalToken && shop && account.businessId === shop.businessId) {
      setView(target);
      return;
    }
    setPostAuthTarget(target);
    setView('auth');
  };

  const handlePortalAuth = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!shop) return;
    setError('');
    setBusy(true);
    try {
      const endpoint =
        authMode === 'register' ? '/api/portal/auth/register' : '/api/portal/auth/login';
      const payload =
        authMode === 'register'
          ? {
              slug: shop.portalSlug,
              name: authForm.name,
              phone: authForm.phone,
              pin: authForm.pin,
              email: authForm.email,
            }
          : {
              slug: shop.portalSlug,
              phone: authForm.phone,
              pin: authForm.pin,
            };
      const res = await portalFetch<{ token: string; account: PortalCustomerAccount }>(endpoint, {
        method: 'POST',
        body: payload,
      });
      setPortalToken(res.token);
      setAccount(res.account);
      try {
        window.sessionStorage.setItem(PORTAL_TOKEN_KEY, res.token);
      } catch {
        // ignore
      }
      await loadMyPortalData(res.token);
      setView(postAuthTarget);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-in failed. Please check your details.');
    } finally {
      setBusy(false);
    }
  };

  const handlePortalLogout = () => {
    setPortalToken(null);
    setAccount(null);
    setMyAppointments([]);
    setMyRepairs([]);
    setVideoSession(null);
    try {
      window.sessionStorage.removeItem(PORTAL_TOKEN_KEY);
    } catch {
      // ignore
    }
    setView('home');
  };

  const handleAttachmentSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []).slice(0, 3);
    for (const file of files) {
      if (file.size > 4 * 1024 * 1024) {
        setError(`"${file.name}" exceeds the 4 MB upload limit.`);
        continue;
      }
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result === 'string') {
          setAttachments((prev) =>
            [
              ...prev,
              {
                originalName: file.name,
                mimeType: file.type || 'image/jpeg',
                dataUrl: reader.result as string,
              },
            ].slice(0, 3)
          );
        }
      };
      reader.readAsDataURL(file);
    }
    e.target.value = '';
  };

  const handleSubmitBooking = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!portalToken) {
      setView('auth');
      return;
    }
    if (!bookForm.appointmentTime) {
      setError('Please pick an available appointment time slot.');
      return;
    }
    setError('');
    setSuccess('');
    setBusy(true);
    try {
      const appointmentType = view === 'book_video' ? 'video_consultation' : 'repair';
      const res = await portalFetch<{ appointment: ServiceAppointmentRecord }>(
        '/api/portal/appointments',
        {
          method: 'POST',
          token: portalToken,
          body: {
            appointmentType,
            deviceBrand: bookForm.deviceBrand,
            deviceModel: bookForm.deviceModel,
            deviceImei: bookForm.deviceImei.trim(),
            problemCategory: bookForm.problemCategory,
            problemDescription: bookForm.problemDescription,
            appointmentDate: bookForm.appointmentDate,
            appointmentTime: bookForm.appointmentTime,
            attachments,
          },
        }
      );
      setSuccess(
        `${
          appointmentType === 'video_consultation'
            ? 'Video consultation'
            : 'Repair appointment'
        } booked! Your reference code is ${res.appointment.reference_code}.`
      );
      setBookForm({
        deviceBrand: '',
        deviceModel: '',
        deviceImei: '',
        problemCategory: PROBLEM_CATEGORIES[0],
        problemDescription: '',
        appointmentDate: todayIso(),
        appointmentTime: '',
      });
      setAttachments([]);
      await loadMyPortalData(portalToken);
      setView('my_bookings');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to book appointment.');
    } finally {
      setBusy(false);
    }
  };

  const handleCancelAppointment = async (appt: ServiceAppointmentRecord) => {
    if (!portalToken) return;
    setBusy(true);
    setError('');
    try {
      await portalFetch(`/api/portal/appointments/${appt.id}/cancel`, {
        method: 'PATCH',
        token: portalToken,
        body: { reason: 'Cancelled by customer via Service Portal' },
      });
      setSuccess(`Appointment ${appt.reference_code} has been cancelled.`);
      await loadMyPortalData(portalToken);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to cancel appointment.');
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmReschedule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!portalToken || !rescheduleTarget || !rescheduleTime) return;
    setBusy(true);
    setError('');
    try {
      await portalFetch(`/api/portal/appointments/${rescheduleTarget.id}/reschedule`, {
        method: 'PATCH',
        token: portalToken,
        body: {
          appointmentDate: rescheduleDate,
          appointmentTime: rescheduleTime,
        },
      });
      setSuccess(
        `Appointment ${rescheduleTarget.reference_code} rescheduled to ${rescheduleDate} at ${rescheduleTime}.`
      );
      setRescheduleTarget(null);
      await loadMyPortalData(portalToken);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to reschedule appointment.');
    } finally {
      setBusy(false);
    }
  };

  const downloadRepairReceipt = (r: RepairJobRecord) => {
    if (!shop) return;
    const doc = new jsPDF();
    doc.setFontSize(16);
    doc.text(shop.businessName, 14, 18);
    doc.setFontSize(10);
    doc.setTextColor(92, 98, 104);
    doc.text('Service & Repair Receipt', 14, 24);
    if (shop.contactPhone || shop.contactAddress) {
      doc.text([shop.contactPhone, shop.contactAddress].filter(Boolean).join(' · '), 14, 30);
    }
    doc.setTextColor(31, 36, 33);
    doc.setFontSize(11);
    doc.text(`Repair Ticket: ${r.ticket_number}`, 14, 42);
    doc.text(`Customer: ${r.customer_name} (${r.customer_phone})`, 14, 49);
    doc.text(`Device: ${r.device_brand} ${r.device_model}${r.device_imei ? ` · IMEI: ${r.device_imei}` : ''}`, 14, 56);
    doc.text(`Status: ${r.status.replace(/_/g, ' ').toUpperCase()}`, 14, 63);
    doc.text(`Reported Issue: ${r.problem_description || '—'}`, 14, 72, { maxWidth: 180 });
    if (r.diagnosis) {
      doc.text(`Technician Diagnosis: ${r.diagnosis}`, 14, 84, { maxWidth: 180 });
    }
    doc.text(`Parts Cost: ${formatMoney(Number(r.parts_cost || 0), shop.currency)}`, 14, 100);
    doc.text(`Labour Charge: ${formatMoney(Number(r.labor_charge || 0), shop.currency)}`, 14, 107);
    doc.setFontSize(12);
    doc.text(`Total Charge: ${formatMoney(Number(r.total_charge || r.estimated_cost || 0), shop.currency)}`, 14, 117);
    doc.text(`Amount Paid: ${formatMoney(Number(r.amount_paid || 0), shop.currency)} (${r.payment_status})`, 14, 124);
    if (r.warranty_days > 0) {
      doc.setFontSize(10);
      doc.text(
        `Repair Warranty: ${r.warranty_days} days${r.warranty_expiry_date ? ` (Valid until ${formatDate(r.warranty_expiry_date)})` : ''}`,
        14,
        134
      );
    }
    doc.setFontSize(8);
    doc.setTextColor(120);
    doc.text('Folio · See clearly. Decide better. · POWERED BY MOHAMMED HASSAN', 14, 282);
    doc.save(`Folio-Service-Receipt-${r.ticket_number}.pdf`);
  };

  const handleEstimateDecision = async (
    kind: 'appointment' | 'repair',
    id: string,
    decision: 'approved' | 'rejected'
  ) => {
    if (!portalToken) return;
    setBusy(true);
    setError('');
    try {
      await portalFetch(`/api/portal/estimates/${kind}/${id}/respond`, {
        method: 'POST',
        token: portalToken,
        body: { decision },
      });
      setSuccess(
        decision === 'approved'
          ? 'Thank you! Your repair estimate approval has been sent to the shop.'
          : 'You have declined the repair estimate. The shop has been notified.'
      );
      await loadMyPortalData(portalToken);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to submit estimate response.');
    } finally {
      setBusy(false);
    }
  };

  const handleJoinVideo = async (appt: ServiceAppointmentRecord) => {
    if (!portalToken) return;
    setBusy(true);
    setError('');
    try {
      const payload = await portalFetch<VideoJoinPayload>(
        `/api/portal/video/${appt.id}/join`,
        { method: 'POST', token: portalToken }
      );
      setVideoSession(payload);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to join video consultation.');
    } finally {
      setBusy(false);
    }
  };

  const handlePublicTrack = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setTrackResult(null);
    setBusy(true);
    try {
      const res = await portalFetch<{
        appointment: ServiceAppointmentRecord | null;
        repairJob: RepairJobRecord | null;
      }>(
        `/api/portal/track?code=${encodeURIComponent(trackCode.trim())}&phone=${encodeURIComponent(
          trackPhone.trim()
        )}`
      );
      setTrackResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No matching repair or booking found.');
    } finally {
      setBusy(false);
    }
  };

  const renderStageStepper = (currentStatus: string) => {
    if (currentStatus === 'cancelled') {
      return (
        <div className="flex items-center gap-2 text-xs font-medium text-[#C45A28]">
          <XCircle className="w-4 h-4" />
          <span>Repair Cancelled</span>
        </div>
      );
    }
    const activeIdx = Math.max(
      0,
      REPAIR_STAGES.findIndex((s) => s.key === currentStatus)
    );
    return (
      <div className="grid grid-cols-4 sm:grid-cols-7 gap-2 pt-2">
        {REPAIR_STAGES.map((stage, idx) => {
          const done = idx <= activeIdx;
          return (
            <div key={stage.key} className="space-y-1">
              <div
                className={`h-1.5 rounded-full ${
                  done ? 'bg-[#4A5D44]' : 'bg-[#E5E0D8]'
                }`}
              />
              <p
                className={`text-[10px] leading-tight ${
                  idx === activeIdx
                    ? 'font-semibold text-[#1F2421]'
                    : done
                      ? 'text-[#4A5D44]'
                      : 'text-[#8E9397]'
                }`}
              >
                {stage.label}
              </p>
            </div>
          );
        })}
      </div>
    );
  };

  const activeAccount =
    account && shop && account.businessId === shop.businessId ? account : null;

  const goToPortalHome = () => {
    setVideoSession(null);
    setError('');
    setView('home');
  };

  return (
    <div className="min-h-screen bg-[#FAF8F5] text-[#1F2421] flex flex-col">
      {/* Authenticated Owner/Staff Return Bar — strictly hidden from unauthenticated visitors & customer accounts */}
      {ownerAuthenticated && (
        <div className="bg-[#1F2421] text-[#FAF8F5] px-4 sm:px-8 py-2 flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="text-[#D0CEC8] truncate">
            Signed in as Folio Staff · <strong className="text-white font-medium">{ownerBusiness?.name}</strong>
          </span>
          <Link
            to="/app/overview"
            className="inline-flex items-center gap-1.5 rounded-md bg-[#4A5D44] hover:bg-[#3E4F39] px-3 py-1 text-xs font-medium text-white transition-colors whitespace-nowrap"
          >
            <LayoutDashboard className="w-3.5 h-3.5" />
            <span>Return to Owner Dashboard</span>
          </Link>
        </div>
      )}

      {/* Simple Customer Top Header */}
      <header className="bg-white border-b border-[#E5E0D8] px-4 sm:px-8 py-2.5 min-h-16 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <button
            type="button"
            onClick={goToPortalHome}
            className="flex items-center gap-2.5 text-left cursor-pointer min-w-0"
            title="Return to Customer Portal Home"
          >
            <FolioLogo size="sm" />
            <div className="min-w-0">
              <p className="font-display text-sm sm:text-base font-semibold text-[#1F2421] truncate">
                {shop ? shop.businessName : 'Folio Customer Service Portal'}
              </p>
              <p className="hidden sm:block text-[11px] text-[#5C6268] truncate">
                Repair Booking · Live Video Support · Order Tracking
              </p>
            </div>
          </button>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {shop && (view !== 'home' || videoSession) && (
            <button
              type="button"
              onClick={goToPortalHome}
              className="inline-flex items-center gap-1.5 rounded-md border border-[#E5E0D8] px-2.5 sm:px-3 py-2 text-xs font-medium text-[#373D39] hover:bg-[#FAF8F5] whitespace-nowrap cursor-pointer"
            >
              <Home className="w-3.5 h-3.5 text-[#4A5D44]" />
              <span>Portal Home</span>
            </button>
          )}
          {activeAccount ? (
            <>
              <button
                type="button"
                onClick={() => {
                  setVideoSession(null);
                  setView('my_bookings');
                }}
                className={`${secondaryBtnClass} whitespace-nowrap`}
              >
                My Bookings ({myAppointments.length + myRepairs.length})
              </button>
              <button
                type="button"
                onClick={handlePortalLogout}
                aria-label="Customer Sign Out"
                className="inline-flex items-center gap-1.5 rounded-md border border-[#E5E0D8] px-2.5 sm:px-3 py-2 text-xs font-medium text-[#5C6268] hover:text-[#1F2421] whitespace-nowrap cursor-pointer"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Sign Out</span>
              </button>
            </>
          ) : (
            shop && (
              <button
                type="button"
                onClick={() => {
                  setPostAuthTarget('my_bookings');
                  setAuthMode('login');
                  setView('auth');
                }}
                className={`${secondaryBtnClass} whitespace-nowrap`}
              >
                Customer Sign In
              </button>
            )
          )}
        </div>
      </header>

      <main className="flex-1 max-w-4xl w-full mx-auto px-4 sm:px-6 py-8 space-y-6">
        <ErrorBanner message={error} onDismiss={() => setError('')} />
        <SuccessBanner message={success} onDismiss={() => setSuccess('')} />

        {loadingShop ? (
          <div className="bg-white border border-[#E5E0D8] rounded-xl p-10 flex flex-col items-center justify-center gap-3 text-center">
            <FolioLogo size="md" />
            <p className="text-sm text-[#5C6268]">Loading service portal...</p>
          </div>
        ) : !shop ? (
          /* Shop Selector when visiting /portal without slug */
          <div className="space-y-5">
            <div>
              <h1 className="font-display text-2xl font-semibold text-[#1F2421]">
                Choose a Service Shop
              </h1>
              <p className="mt-1 text-sm text-[#5C6268]">
                Select the mobile shop or service center you want to book a repair or video consultation with.
              </p>
            </div>

            {shops.length === 0 ? (
              <div className="bg-white border border-[#E5E0D8] rounded-xl p-8 text-center space-y-3">
                <div className="flex justify-center">
                  <FolioLogo size="md" />
                </div>
                <p className="text-sm font-medium text-[#1F2421]">
                  No public service portals are currently available.
                </p>
                <p className="text-xs text-[#5C6268] max-w-md mx-auto">
                  If you are a shop owner, sign in to Folio and open Appointments &amp; Video to enable your customer portal link.
                </p>
                <div className="pt-2">
                  <Link to="/login" className={primaryBtnClass}>
                    Shop Owner Sign In
                  </Link>
                </div>
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                {shops.map((s) => (
                  <button
                    key={s.businessId}
                    type="button"
                    onClick={() => {
                      setShop(s);
                      navigate(`/portal/${s.portalSlug}`);
                    }}
                    className="bg-white border border-[#E5E0D8] hover:border-[#4A5D44] rounded-xl p-5 text-left transition-colors cursor-pointer space-y-2"
                  >
                    <p className="font-display text-base font-semibold text-[#1F2421]">
                      {s.businessName}
                    </p>
                    <p className="text-xs text-[#5C6268]">{s.businessType}</p>
                    {s.contactAddress && (
                      <p className="text-xs text-[#5C6268] flex items-center gap-1.5">
                        <MapPin className="w-3.5 h-3.5 shrink-0" />
                        <span className="truncate">{s.contactAddress}</span>
                      </p>
                    )}
                    <p className="text-xs font-medium text-[#4A5D44] pt-1">
                      Open Service Portal →
                    </p>
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : videoSession ? (
          /* Live Video Consultation Room */
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setVideoSession(null)}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-[#5C6268] hover:text-[#1F2421] cursor-pointer"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                <span>Back to My Bookings</span>
              </button>
              <button
                type="button"
                onClick={goToPortalHome}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-[#4A5D44] hover:underline cursor-pointer"
              >
                <Home className="w-3.5 h-3.5" />
                <span>Back to Portal Home</span>
              </button>
            </div>
            <VideoCallRoom session={videoSession} onEndCall={() => setVideoSession(null)} />
          </div>
        ) : view === 'home' ? (
          /* ULTRA-SIMPLE CUSTOMER HOME */
          <div className="space-y-8">
            <div className="text-center max-w-xl mx-auto space-y-3 pt-2">
              <div className="flex justify-center">
                <FolioLogo size="md" />
              </div>
              <h1 className="font-display text-2xl sm:text-3xl font-semibold text-[#1F2421] tracking-tight">
                How can we help your device today?
              </h1>
              <p className="text-sm text-[#5C6268]">
                Simple, fast service at {shop.businessName}. Pick one of the options below to get started.
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <button
                type="button"
                onClick={() => startAuthenticatedFlow('book_repair')}
                className="bg-white border border-[#E5E0D8] hover:border-[#4A5D44] rounded-xl p-6 text-left transition-all cursor-pointer group space-y-3"
              >
                <div className="w-11 h-11 rounded-lg bg-[#F1F5EF] text-[#4A5D44] flex items-center justify-center">
                  <Wrench className="w-5 h-5" />
                </div>
                <div>
                  <h2 className="font-display text-lg font-semibold text-[#1F2421] group-hover:text-[#4A5D44]">
                    Book Repair Appointment
                  </h2>
                  <p className="mt-1 text-sm text-[#5C6268] leading-relaxed">
                    Choose your phone problem, pick an available time slot, and reserve your drop-off visit.
                  </p>
                </div>
              </button>

              <button
                type="button"
                disabled={!shop.videoConsultationEnabled}
                onClick={() => startAuthenticatedFlow('book_video')}
                className="bg-white border border-[#E5E0D8] hover:border-[#4A5D44] disabled:opacity-50 rounded-xl p-6 text-left transition-all cursor-pointer group space-y-3"
              >
                <div className="w-11 h-11 rounded-lg bg-[#FEF3EE] text-[#C45A28] flex items-center justify-center">
                  <Video className="w-5 h-5" />
                </div>
                <div>
                  <h2 className="font-display text-lg font-semibold text-[#1F2421] group-hover:text-[#C45A28]">
                    Book Video Consultation
                  </h2>
                  <p className="mt-1 text-sm text-[#5C6268] leading-relaxed">
                    {shop.videoConsultationEnabled
                      ? 'Show your phone issue live on camera to a technician and get an instant estimate.'
                      : 'Video consultations are currently paused by this shop.'}
                  </p>
                </div>
              </button>

              <button
                type="button"
                onClick={() => {
                  setError('');
                  setView('track');
                }}
                className="bg-white border border-[#E5E0D8] hover:border-[#4A5D44] rounded-xl p-6 text-left transition-all cursor-pointer group space-y-3"
              >
                <div className="w-11 h-11 rounded-lg bg-[#F3EFE8] text-[#1F2421] flex items-center justify-center">
                  <Search className="w-5 h-5" />
                </div>
                <div>
                  <h2 className="font-display text-lg font-semibold text-[#1F2421] group-hover:text-[#4A5D44]">
                    Track My Repair
                  </h2>
                  <p className="mt-1 text-sm text-[#5C6268] leading-relaxed">
                    Check live repair stage, technician diagnosis, and estimated delivery date using your code.
                  </p>
                </div>
              </button>

              <button
                type="button"
                onClick={() => startAuthenticatedFlow('my_bookings')}
                className="bg-white border border-[#E5E0D8] hover:border-[#4A5D44] rounded-xl p-6 text-left transition-all cursor-pointer group space-y-3"
              >
                <div className="w-11 h-11 rounded-lg bg-[#F1F5EF] text-[#4A5D44] flex items-center justify-center">
                  <User className="w-5 h-5" />
                </div>
                <div>
                  <h2 className="font-display text-lg font-semibold text-[#1F2421] group-hover:text-[#4A5D44]">
                    My Account
                  </h2>
                  <p className="mt-1 text-sm text-[#5C6268] leading-relaxed">
                    View bookings, approve repair estimates, join video calls, and download service receipts.
                  </p>
                </div>
              </button>

              <button
                type="button"
                onClick={() => {
                  setError('');
                  setView('contact');
                }}
                className="bg-white border border-[#E5E0D8] hover:border-[#4A5D44] rounded-xl p-5 text-left transition-all cursor-pointer group sm:col-span-2 flex items-center gap-4"
              >
                <div className="w-11 h-11 rounded-lg bg-[#F3EFE8] text-[#1F2421] flex items-center justify-center shrink-0">
                  <Phone className="w-5 h-5" />
                </div>
                <div>
                  <h2 className="font-display text-base font-semibold text-[#1F2421] group-hover:text-[#4A5D44]">
                    Contact Shop
                  </h2>
                  <p className="mt-0.5 text-sm text-[#5C6268] leading-relaxed">
                    View shop phone number, store address, and daily repair counter working hours.
                  </p>
                </div>
              </button>
            </div>

            {activeAccount && (
              <div className="bg-white border border-[#E5E0D8] rounded-xl p-4 flex flex-wrap items-center justify-between gap-3">
                <p className="text-sm text-[#373D39]">
                  Signed in as <span className="font-semibold text-[#1F2421]">{activeAccount.name}</span> ({activeAccount.phone})
                </p>
                <button
                  type="button"
                  onClick={() => setView('my_bookings')}
                  className={primaryBtnClass}
                >
                  View My Appointments &amp; Estimates
                </button>
              </div>
            )}
          </div>
        ) : view === 'auth' ? (
          /* Simple Name + Mobile + 4-Digit PIN Auth */
          <div className="max-w-md mx-auto bg-white border border-[#E5E0D8] rounded-xl p-6 space-y-5">
            <div className="flex items-center justify-between gap-3">
              <button
                type="button"
                onClick={goToPortalHome}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-[#5C6268] hover:text-[#1F2421] cursor-pointer"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                <span>Back to Portal Home</span>
              </button>
              <FolioLogo size="sm" />
            </div>

            <div>
              <h2 className="font-display text-xl font-semibold text-[#1F2421]">
                {authMode === 'register' ? 'Quick Customer Registration' : 'Customer Sign In'}
              </h2>
              <p className="mt-1 text-xs text-[#5C6268]">
                Just your mobile number and a 4-digit PIN — keeps your bookings and video calls private.
              </p>
            </div>

            <div className="flex border-b border-[#E5E0D8] text-xs font-medium">
              <button
                type="button"
                onClick={() => setAuthMode('register')}
                className={`flex-1 py-2.5 border-b-2 cursor-pointer ${
                  authMode === 'register'
                    ? 'border-[#4A5D44] text-[#1F2421]'
                    : 'border-transparent text-[#5C6268]'
                }`}
              >
                New Customer
              </button>
              <button
                type="button"
                onClick={() => setAuthMode('login')}
                className={`flex-1 py-2.5 border-b-2 cursor-pointer ${
                  authMode === 'login'
                    ? 'border-[#4A5D44] text-[#1F2421]'
                    : 'border-transparent text-[#5C6268]'
                }`}
              >
                Returning Customer
              </button>
            </div>

            <form onSubmit={handlePortalAuth} className="space-y-4">
              {authMode === 'register' && (
                <div>
                  <label className="block text-xs font-medium text-[#373D39] mb-1">Full Name *</label>
                  <input
                    type="text"
                    required
                    value={authForm.name}
                    onChange={(e) => setAuthForm({ ...authForm, name: e.target.value })}
                    placeholder="e.g. Aarav Sharma"
                    className={inputClass}
                  />
                </div>
              )}

              <div>
                <label className="block text-xs font-medium text-[#373D39] mb-1">Mobile Number *</label>
                <input
                  type="tel"
                  required
                  value={authForm.phone}
                  onChange={(e) => setAuthForm({ ...authForm, phone: e.target.value })}
                  placeholder="e.g. +91 98765 43210"
                  className={inputClass}
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-[#373D39] mb-1">
                  4 to 6 Digit Private PIN *
                </label>
                <input
                  type="password"
                  required
                  minLength={4}
                  maxLength={6}
                  inputMode="numeric"
                  value={authForm.pin}
                  onChange={(e) => setAuthForm({ ...authForm, pin: e.target.value.replace(/\D/g, '') })}
                  placeholder="e.g. 1234"
                  className={inputClass}
                />
              </div>

              <button type="submit" disabled={busy} className={`${primaryBtnClass} w-full py-2.5`}>
                {busy
                  ? 'Please wait...'
                  : authMode === 'register'
                    ? 'Continue to Booking'
                    : 'Sign In'}
              </button>
            </form>
          </div>
        ) : view === 'book_repair' || view === 'book_video' ? (
          /* Repair or Video Consultation Booking Form */
          <div className="bg-white border border-[#E5E0D8] rounded-xl p-6 space-y-5">
            <div className="flex items-center justify-between gap-3">
              <button
                type="button"
                onClick={goToPortalHome}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-[#5C6268] hover:text-[#1F2421] cursor-pointer"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                <span>Back to Portal Home</span>
              </button>
              <span className="text-xs text-[#5C6268]">
                {activeAccount?.name} · {activeAccount?.phone}
              </span>
            </div>

            <div>
              <h2 className="font-display text-xl font-semibold text-[#1F2421]">
                {view === 'book_video'
                  ? 'Book a Live Video Consultation'
                  : 'Book a Repair Appointment'}
              </h2>
              <p className="mt-1 text-xs text-[#5C6268]">
                {view === 'book_video'
                  ? 'Connect face-to-face with a technician via secure browser video call. Recording is OFF by default.'
                  : 'Tell us about your mobile device and choose an open time slot.'}
              </p>
            </div>

            <form onSubmit={handleSubmitBooking} className="space-y-5">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div>
                  <label className="block text-xs font-medium text-[#373D39] mb-1">Phone Brand *</label>
                  <input
                    type="text"
                    required
                    value={bookForm.deviceBrand}
                    onChange={(e) => setBookForm({ ...bookForm, deviceBrand: e.target.value })}
                    placeholder="e.g. Apple, Samsung, OnePlus"
                    className={inputClass}
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[#373D39] mb-1">Phone Model *</label>
                  <input
                    type="text"
                    required
                    value={bookForm.deviceModel}
                    onChange={(e) => setBookForm({ ...bookForm, deviceModel: e.target.value })}
                    placeholder="e.g. iPhone 15, Galaxy S24"
                    className={inputClass}
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[#373D39] mb-1">IMEI (Optional)</label>
                  <input
                    type="text"
                    maxLength={20}
                    value={bookForm.deviceImei}
                    onChange={(e) => setBookForm({ ...bookForm, deviceImei: e.target.value })}
                    placeholder="Dial *#06# if known"
                    className={inputClass}
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-[#373D39] mb-2">
                  What is the problem? *
                </label>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                  {PROBLEM_CATEGORIES.map((cat) => (
                    <button
                      key={cat}
                      type="button"
                      onClick={() => setBookForm({ ...bookForm, problemCategory: cat })}
                      className={`rounded-md border px-3 py-2 text-xs font-medium text-left transition-colors cursor-pointer ${
                        bookForm.problemCategory === cat
                          ? 'bg-[#4A5D44] border-[#4A5D44] text-white'
                          : 'bg-white border-[#E5E0D8] text-[#373D39] hover:bg-[#FAF8F5]'
                      }`}
                    >
                      {cat}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-[#373D39] mb-1">
                  Describe the issue *
                </label>
                <textarea
                  required
                  rows={3}
                  value={bookForm.problemDescription}
                  onChange={(e) => setBookForm({ ...bookForm, problemDescription: e.target.value })}
                  placeholder="Tell us what happened (e.g. screen cracked after drop, battery drains quickly, speaker muffled)..."
                  className={inputClass}
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-[#373D39] mb-1">
                    Preferred Date *
                  </label>
                  <input
                    type="date"
                    required
                    min={todayIso()}
                    value={bookForm.appointmentDate}
                    onChange={(e) => setBookForm({ ...bookForm, appointmentDate: e.target.value })}
                    className={inputClass}
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[#373D39] mb-1">
                    Optional Photo or Short Video (max 3 files, 4 MB each)
                  </label>
                  <label className="inline-flex items-center gap-2 rounded-md border border-[#E5E0D8] bg-[#FAF8F5] px-3 py-2 text-xs font-medium text-[#373D39] hover:bg-[#F3EFE8] cursor-pointer w-full justify-center">
                    <Upload className="w-3.5 h-3.5" />
                    <span>
                      {attachments.length > 0
                        ? `${attachments.length} file(s) attached — Add more`
                        : 'Attach Photo / Video'}
                    </span>
                    <input
                      type="file"
                      accept="image/*,video/mp4,video/webm"
                      multiple
                      onChange={handleAttachmentSelect}
                      className="hidden"
                    />
                  </label>
                </div>
              </div>

              {/* Live Time Slot Selector */}
              <div>
                <label className="block text-xs font-medium text-[#373D39] mb-2">
                  Select an Available Time Slot *
                </label>
                {loadingSlots ? (
                  <p className="text-xs text-[#5C6268]">Checking live availability...</p>
                ) : slotsNote ? (
                  <p className="text-xs text-[#C45A28]">{slotsNote}</p>
                ) : slots.length === 0 ? (
                  <p className="text-xs text-[#5C6268]">No slots available on this date.</p>
                ) : (
                  <div className="grid grid-cols-3 sm:grid-cols-5 gap-2">
                    {slots.map((s) => (
                      <button
                        key={s.time}
                        type="button"
                        disabled={!s.available}
                        onClick={() => setBookForm({ ...bookForm, appointmentTime: s.time })}
                        className={`rounded-md border px-2.5 py-2 text-xs font-mono transition-colors ${
                          !s.available
                            ? 'bg-[#F5F2EC] border-[#EAE5DC] text-[#A8A39B] line-through cursor-not-allowed'
                            : bookForm.appointmentTime === s.time
                              ? 'bg-[#4A5D44] border-[#4A5D44] text-white font-semibold cursor-pointer'
                              : 'bg-white border-[#E5E0D8] text-[#1F2421] hover:border-[#4A5D44] cursor-pointer'
                        }`}
                      >
                        {s.time}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div className="flex items-center justify-end gap-3 pt-2 border-t border-[#EFECE6]">
                <button type="button" onClick={() => setView('home')} className={secondaryBtnClass}>
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={busy || !bookForm.appointmentTime}
                  className={primaryBtnClass}
                >
                  {busy
                    ? 'Booking...'
                    : view === 'book_video'
                      ? 'Confirm Video Consultation'
                      : 'Confirm Repair Appointment'}
                </button>
              </div>
            </form>
          </div>
        ) : view === 'my_bookings' ? (
          /* Customer Appointments, Estimates & Repair Progress */
          <div className="space-y-6">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <button
                  type="button"
                  onClick={goToPortalHome}
                  className="inline-flex items-center gap-1.5 text-xs font-medium text-[#5C6268] hover:text-[#1F2421] cursor-pointer mb-1"
                >
                  <ArrowLeft className="w-3.5 h-3.5" />
                  <span>Back to Portal Home</span>
                </button>
                <h2 className="font-display text-xl font-semibold text-[#1F2421]">
                  My Appointments &amp; Repairs
                </h2>
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setView('book_repair')}
                  className={primaryBtnClass}
                >
                  + Book Repair
                </button>
                {shop.videoConsultationEnabled && (
                  <button
                    type="button"
                    onClick={() => setView('book_video')}
                    className={secondaryBtnClass}
                  >
                    + Video Consultation
                  </button>
                )}
              </div>
            </div>

            {/* Appointments List */}
            <section className="space-y-3">
              <h3 className="text-sm font-semibold text-[#1F2421]">Booked Appointments &amp; Video Calls</h3>
              {myAppointments.length === 0 ? (
                <div className="bg-white border border-[#E5E0D8] rounded-xl p-6 text-center text-xs text-[#5C6268]">
                  You have no appointments yet.
                </div>
              ) : (
                myAppointments.map((a) => (
                  <div
                    key={a.id}
                    className="bg-white border border-[#E5E0D8] rounded-xl p-5 space-y-3"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div>
                        <p className="font-mono text-xs font-semibold text-[#4A5D44]">
                          {a.reference_code} ·{' '}
                          {a.appointment_type === 'video_consultation'
                            ? 'Video Consultation'
                            : 'Shop Repair Appointment'}
                        </p>
                        <h4 className="font-display text-base font-semibold text-[#1F2421] mt-0.5">
                          {a.device_brand} {a.device_model} — {a.problem_category}
                        </h4>
                        <p className="text-xs text-[#5C6268] mt-1">
                          {formatDate(a.appointment_date)} at <span className="font-mono">{a.appointment_time}</span> · Status:{' '}
                          <span className="font-semibold text-[#1F2421] capitalize">
                            {a.status.replace(/_/g, ' ')}
                          </span>
                        </p>
                      </div>

                      <div className="flex flex-wrap gap-2">
                        {a.appointment_type === 'video_consultation' &&
                          ['confirmed', 'in_progress'].includes(a.status) && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => handleJoinVideo(a)}
                              className={primaryBtnClass}
                            >
                              <Video className="w-3.5 h-3.5 mr-1.5 inline" />
                              Join Live Video Call
                            </button>
                          )}
                        {['pending', 'requested', 'confirmed', 'rescheduled'].includes(a.status) && (
                          <>
                            <button
                              type="button"
                              onClick={() => {
                                setRescheduleTarget(a);
                                setRescheduleDate(a.appointment_date);
                              }}
                              className={secondaryBtnClass}
                            >
                              Reschedule
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => handleCancelAppointment(a)}
                              className="rounded-md border border-[#F5C2A8] px-3 py-2 text-xs font-medium text-[#C45A28] hover:bg-[#FEF3EE] cursor-pointer"
                            >
                              Cancel
                            </button>
                          </>
                        )}
                      </div>
                    </div>

                    {a.diagnosis && (
                      <div className="bg-[#FAF8F5] border border-[#EFECE6] rounded-lg p-3 text-xs space-y-1">
                        <p className="font-semibold text-[#1F2421]">Technician Diagnosis</p>
                        <p className="text-[#373D39]">{a.diagnosis}</p>
                        {a.recommendation && (
                          <p className="text-[#4A5D44] font-medium">
                            Recommendation:{' '}
                            {a.recommendation === 'home_troubleshooting'
                              ? 'Home Troubleshooting Guided'
                              : 'Physical Shop Repair Recommended'}
                          </p>
                        )}
                      </div>
                    )}

                    {/* Estimate Approval Box */}
                    {a.estimated_cost !== null && a.estimated_cost > 0 && (
                      <div className="border border-[#E5E0D8] rounded-lg p-3.5 flex flex-wrap items-center justify-between gap-3 bg-[#FFFDF9]">
                        <div>
                          <p className="text-xs font-semibold text-[#1F2421]">
                            Estimated Repair Cost: {formatMoney(a.estimated_cost, shop.currency)}
                          </p>
                          <p className="text-[11px] text-[#5C6268] capitalize">
                            Estimate Status: {a.estimate_approval_status.replace(/_/g, ' ')}
                          </p>
                        </div>
                        {a.estimate_approval_status === 'pending' && (
                          <div className="flex gap-2">
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => handleEstimateDecision('appointment', a.id, 'approved')}
                              className={primaryBtnClass}
                            >
                              Approve Estimate
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => handleEstimateDecision('appointment', a.id, 'rejected')}
                              className={secondaryBtnClass}
                            >
                              Decline
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                ))
              )}
            </section>

            {/* Active & Past Repair Jobs */}
            <section className="space-y-3">
              <h3 className="text-sm font-semibold text-[#1F2421]">Repair Progress &amp; History</h3>
              {myRepairs.length === 0 ? (
                <div className="bg-white border border-[#E5E0D8] rounded-xl p-6 text-center text-xs text-[#5C6268]">
                  No active repair tickets found for your mobile number.
                </div>
              ) : (
                myRepairs.map((r) => (
                  <div
                    key={r.id}
                    className="bg-white border border-[#E5E0D8] rounded-xl p-5 space-y-3"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div>
                        <p className="font-mono text-xs font-semibold text-[#4A5D44]">{r.ticket_number}</p>
                        <h4 className="font-display text-base font-semibold text-[#1F2421]">
                          {r.device_brand} {r.device_model}
                        </h4>
                        <p className="text-xs text-[#5C6268] mt-0.5">{r.problem_description}</p>
                      </div>
                      <div className="text-right text-xs">
                        <p className="font-semibold text-[#1F2421] tabular-nums">
                          {formatMoney(r.total_charge || r.estimated_cost || 0, shop.currency)}
                        </p>
                        <p className="text-[#5C6268]">
                          Est. Delivery: {formatDate(r.estimated_delivery_date)}
                        </p>
                      </div>
                    </div>

                    {renderStageStepper(r.status)}

                    {r.diagnosis && (
                      <div className="bg-[#FAF8F5] border border-[#EFECE6] rounded-lg p-3 text-xs text-[#373D39]">
                        <span className="font-semibold text-[#1F2421]">Diagnosis:</span> {r.diagnosis}
                      </div>
                    )}

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                      <span className="text-[11px] text-[#5C6268]">
                        Payment: <span className="font-medium capitalize text-[#1F2421]">{r.payment_status}</span>
                        {r.warranty_days > 0 ? ` · ${r.warranty_days}-day warranty` : ''}
                      </span>
                      <button
                        type="button"
                        onClick={() => downloadRepairReceipt(r)}
                        className="inline-flex items-center gap-1.5 rounded-md border border-[#E5E0D8] px-3 py-1.5 text-xs font-medium text-[#1F2421] hover:bg-[#FAF8F5] cursor-pointer"
                      >
                        <Download className="w-3.5 h-3.5 text-[#4A5D44]" />
                        <span>Download Service Receipt</span>
                      </button>
                    </div>

                    {r.estimate_approval_status === 'pending' && r.estimated_cost && r.estimated_cost > 0 && (
                      <div className="border border-[#E5E0D8] rounded-lg p-3 flex flex-wrap items-center justify-between gap-3 bg-[#FFFDF9]">
                        <p className="text-xs font-medium text-[#1F2421]">
                          Repair Estimate Pending Approval: {formatMoney(r.estimated_cost, shop.currency)}
                        </p>
                        <div className="flex gap-2">
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => handleEstimateDecision('repair', r.id, 'approved')}
                            className={primaryBtnClass}
                          >
                            Approve
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => handleEstimateDecision('repair', r.id, 'rejected')}
                            className={secondaryBtnClass}
                          >
                            Decline
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                ))
              )}
            </section>
          </div>
        ) : view === 'track' ? (
          /* Public Repair / Booking Tracker */
          <div className="max-w-xl mx-auto bg-white border border-[#E5E0D8] rounded-xl p-6 space-y-5">
            <button
              type="button"
              onClick={goToPortalHome}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-[#5C6268] hover:text-[#1F2421] cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Back to Portal Home</span>
            </button>

            <div>
              <h2 className="font-display text-xl font-semibold text-[#1F2421]">Track My Repair</h2>
              <p className="mt-1 text-xs text-[#5C6268]">
                Enter your repair ticket number (REP-...) or booking code (APT-...) and mobile number.
              </p>
            </div>

            <form onSubmit={handlePublicTrack} className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <input
                  type="text"
                  required
                  value={trackCode}
                  onChange={(e) => setTrackCode(e.target.value)}
                  placeholder="Ticket / Booking Code"
                  className={inputClass}
                />
                <input
                  type="tel"
                  required
                  value={trackPhone}
                  onChange={(e) => setTrackPhone(e.target.value)}
                  placeholder="Registered Mobile Number"
                  className={inputClass}
                />
              </div>
              <button type="submit" disabled={busy} className={primaryBtnClass}>
                {busy ? 'Checking...' : 'Check Status'}
              </button>
            </form>

            {trackResult && (
              <div className="border-t border-[#EFECE6] pt-4 space-y-4">
                {trackResult.repairJob && (
                  <div className="space-y-2">
                    <p className="font-mono text-xs font-semibold text-[#4A5D44]">
                      Repair Ticket {trackResult.repairJob.ticket_number}
                    </p>
                    <p className="text-sm font-semibold text-[#1F2421]">
                      {trackResult.repairJob.device_brand} {trackResult.repairJob.device_model}
                    </p>
                    {renderStageStepper(trackResult.repairJob.status)}
                    {trackResult.repairJob.diagnosis && (
                      <p className="text-xs text-[#373D39] pt-1">
                        Diagnosis: {trackResult.repairJob.diagnosis}
                      </p>
                    )}
                  </div>
                )}
                {trackResult.appointment && (
                  <div className="bg-[#FAF8F5] border border-[#E5E0D8] rounded-lg p-3.5 text-xs space-y-1">
                    <p className="font-mono font-semibold text-[#4A5D44]">
                      Booking {trackResult.appointment.reference_code}
                    </p>
                    <p className="text-[#1F2421] font-medium">
                      {trackResult.appointment.device_brand} {trackResult.appointment.device_model} ·{' '}
                      {trackResult.appointment.problem_category}
                    </p>
                    <p className="text-[#5C6268]">
                      Scheduled: {formatDate(trackResult.appointment.appointment_date)} at{' '}
                      {trackResult.appointment.appointment_time} · Status:{' '}
                      <span className="font-semibold text-[#1F2421] capitalize">
                        {trackResult.appointment.status.replace(/_/g, ' ')}
                      </span>
                    </p>
                  </div>
                )}
              </div>
            )}
          </div>
        ) : (
          /* Contact Shop View */
          <div className="max-w-xl mx-auto bg-white border border-[#E5E0D8] rounded-xl p-6 space-y-5">
            <button
              type="button"
              onClick={goToPortalHome}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-[#5C6268] hover:text-[#1F2421] cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Back to Portal Home</span>
            </button>

            <h2 className="font-display text-xl font-semibold text-[#1F2421]">
              Contact {shop.businessName}
            </h2>

            <div className="space-y-3 text-sm text-[#373D39]">
              <div className="flex items-start gap-3">
                <Phone className="w-4 h-4 text-[#4A5D44] mt-0.5 shrink-0" />
                <div>
                  <p className="text-xs text-[#5C6268]">Phone</p>
                  <p className="font-medium text-[#1F2421]">
                    {shop.contactPhone || 'Contact number not yet listed by shop'}
                  </p>
                </div>
              </div>
              <div className="flex items-start gap-3">
                <MapPin className="w-4 h-4 text-[#4A5D44] mt-0.5 shrink-0" />
                <div>
                  <p className="text-xs text-[#5C6268]">Shop Address</p>
                  <p className="font-medium text-[#1F2421]">
                    {shop.contactAddress || 'Address not yet listed by shop'}
                  </p>
                </div>
              </div>
              <div className="flex items-start gap-3">
                <Clock className="w-4 h-4 text-[#4A5D44] mt-0.5 shrink-0" />
                <div>
                  <p className="text-xs text-[#5C6268]">Service Hours</p>
                  <p className="font-medium text-[#1F2421]">
                    {shop.contactHoursNote ||
                      `${shop.openTime || '10:00'} – ${shop.closeTime || '19:00'}`}
                  </p>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Reschedule Modal */}
        {rescheduleTarget && (
          <div className="fixed inset-0 z-50 bg-[#1F2421]/50 flex items-center justify-center p-4">
            <form
              onSubmit={handleConfirmReschedule}
              className="bg-white border border-[#E5E0D8] rounded-xl p-6 max-w-md w-full space-y-4 shadow-xl"
            >
              <div className="flex items-center gap-2">
                <Calendar className="w-4 h-4 text-[#4A5D44]" />
                <h3 className="font-display text-base font-semibold text-[#1F2421]">
                  Reschedule {rescheduleTarget.reference_code}
                </h3>
              </div>
              <div>
                <label className="block text-xs font-medium text-[#373D39] mb-1">New Date</label>
                <input
                  type="date"
                  min={todayIso()}
                  required
                  value={rescheduleDate}
                  onChange={(e) => setRescheduleDate(e.target.value)}
                  className={inputClass}
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[#373D39] mb-1">
                  Available Time Slots
                </label>
                <div className="grid grid-cols-3 gap-2 max-h-40 overflow-y-auto">
                  {rescheduleSlots.map((s) => (
                    <button
                      key={s.time}
                      type="button"
                      disabled={!s.available}
                      onClick={() => setRescheduleTime(s.time)}
                      className={`rounded-md border px-2 py-1.5 text-xs font-mono ${
                        !s.available
                          ? 'bg-[#F5F2EC] text-[#A8A39B] line-through'
                          : rescheduleTime === s.time
                            ? 'bg-[#4A5D44] border-[#4A5D44] text-white'
                            : 'bg-white border-[#E5E0D8] text-[#1F2421] cursor-pointer'
                      }`}
                    >
                      {s.time}
                    </button>
                  ))}
                </div>
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setRescheduleTarget(null)}
                  className={secondaryBtnClass}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={busy || !rescheduleTime}
                  className={primaryBtnClass}
                >
                  Save New Time
                </button>
              </div>
            </form>
          </div>
        )}
      </main>

      <footer className="border-t border-[#E5E0D8] bg-white px-4 py-4 text-center space-y-1">
        <div className="flex flex-wrap items-center justify-center gap-2 text-[11px] text-[#5C6268]">
          <ShieldCheck className="w-3.5 h-3.5 text-[#4A5D44]" />
          <span>Secure Customer Service Portal · Video Recording OFF by Default</span>
          <span>·</span>
          {ownerAuthenticated ? (
            <Link to="/app/overview" className="text-[#4A5D44] hover:underline font-medium">
              Return to Owner Dashboard
            </Link>
          ) : (
            <Link to="/login" className="text-[#4A5D44] hover:underline font-medium">
              Business Owner Login
            </Link>
          )}
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <CheckCircle2 className="w-3 h-3 text-[#4A5D44]" />
          <span className="text-[11px] text-[#5C6268]">Folio · See clearly. Decide better.</span>
          <span className="text-[#D8D2C8]">·</span>
          <FolioAttribution />
        </div>
      </footer>
    </div>
  );
}
