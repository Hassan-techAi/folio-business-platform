import React, { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { Eye, EyeOff, ArrowRight, Check, ShieldCheck, AlertCircle, Mail, RefreshCw, Smartphone } from 'lucide-react';
import { FolioAttribution, FolioLogo } from '../components/FolioLogo';
import { apiRequest, ApiError } from '../lib/api';
import { useAuth } from '../context/AuthContext';
import { BUSINESS_MODE_OPTIONS } from '../lib/businessMode';
import type { AuthUser, BusinessMode, BusinessProfile } from '../lib/types';
import { inputClass, labelClass, primaryBtnClass, secondaryBtnClass } from '../components/ui';

type AuthMode = 'login' | 'register' | 'verify' | 'forgot' | 'reset';

const COUNTRIES = [
  { name: 'India', currency: 'INR' },
  { name: 'United States', currency: 'USD' },
  { name: 'United Arab Emirates', currency: 'AED' },
  { name: 'Pakistan', currency: 'PKR' },
  { name: 'United Kingdom', currency: 'GBP' },
  { name: 'Saudi Arabia', currency: 'SAR' },
  { name: 'European Union', currency: 'EUR' },
  { name: 'Canada', currency: 'CAD' },
  { name: 'Australia', currency: 'AUD' },
  { name: 'Kenya', currency: 'KES' },
  { name: 'Nigeria', currency: 'NGN' },
  { name: 'South Africa', currency: 'ZAR' },
  { name: 'Singapore', currency: 'SGD' },
];

const CURRENCIES = ['INR', 'USD', 'AED', 'PKR', 'GBP', 'EUR', 'SAR', 'CAD', 'AUD', 'KES', 'NGN', 'ZAR', 'SGD'];

export function AuthPage({ initialMode = 'login' }: { initialMode?: AuthMode }) {
  const navigate = useNavigate();
  const location = useLocation();
  const { setAuthenticatedSession } = useAuth();

  const [mode, setMode] = useState<AuthMode>(initialMode);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [infoMessage, setInfoMessage] = useState<string | null>(null);

  // Login state
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [showLoginPassword, setShowLoginPassword] = useState(false);
  const [rememberMe, setRememberMe] = useState(true);
  const [requiresMfa, setRequiresMfa] = useState(false);
  const [mfaCode, setMfaCode] = useState('');

  // Registration state
  const [fullName, setFullName] = useState('');
  const [regEmail, setRegEmail] = useState('');
  const [regPassword, setRegPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showRegPassword, setShowRegPassword] = useState(false);
  const [businessName, setBusinessName] = useState('');
  const [businessMode, setBusinessMode] = useState<BusinessMode>('mobile_shop');
  const [country, setCountry] = useState(COUNTRIES[0].name);
  const [currency, setCurrency] = useState(COUNTRIES[0].currency);
  const [gstin, setGstin] = useState('');
  const [termsAccepted, setTermsAccepted] = useState(false);

  // Verification state
  const [verifyEmailAddr, setVerifyEmailAddr] = useState('');
  const [verifyCode, setVerifyCode] = useState('');
  const [localVerifyHint, setLocalVerifyHint] = useState<{ code: string; notice: string } | null>(null);

  // Simple Password Recovery state (zero manual token entry!)
  const [forgotEmail, setForgotEmail] = useState('');
  const [forgotSentState, setForgotSentState] = useState<{
    emailDelivered: boolean;
    message: string;
    localPreviewLink?: string;
  } | null>(null);
  const [recoveryChecking, setRecoveryChecking] = useState(false);
  const [recoveryValid, setRecoveryValid] = useState(false);
  const [recoveryEmail, setRecoveryEmail] = useState('');
  const [recoveryExpiredMessage, setRecoveryExpiredMessage] = useState<string | null>(null);
  // Handled strictly in background memory — never displayed or entered by user
  const [bgRecoveryCredential, setBgRecoveryCredential] = useState<{
    token?: string;
    accessToken?: string;
  } | null>(null);
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [showNewPassword, setShowNewPassword] = useState(false);

  const selectedModeOption =
    BUSINESS_MODE_OPTIONS.find((opt) => opt.mode === businessMode) || BUSINESS_MODE_OPTIONS[0];

  // Automatically detect and validate clicked email recovery links in the background
  useEffect(() => {
    const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    const queryParams = new URLSearchParams(location.search);

    const hashError = hashParams.get('error_description') || hashParams.get('error');
    const hashAccessToken = hashParams.get('access_token');
    const hashType = hashParams.get('type');
    const queryTokenHash = queryParams.get('token_hash');
    const queryToken = queryParams.get('token');
    const queryType = queryParams.get('type');

    const isRecoveryRoute =
      initialMode === 'reset' ||
      location.pathname === '/reset-password' ||
      hashType === 'recovery' ||
      (queryType === 'recovery' && Boolean(queryTokenHash)) ||
      Boolean(queryToken);

    if (!isRecoveryRoute) return;

    setMode('reset');
    setError(null);
    setInfoMessage(null);

    // Scrub sensitive recovery parameters from browser URL immediately
    if (window.location.hash || window.location.search) {
      window.history.replaceState(null, '', '/reset-password');
    }

    if (hashError) {
      setRecoveryValid(false);
      setRecoveryChecking(false);
      setRecoveryExpiredMessage(
        'This password reset link has expired or has already been used. Please request a new reset link.'
      );
      return;
    }

    if (!hashAccessToken && !queryTokenHash && !queryToken) {
      setRecoveryValid(false);
      setRecoveryChecking(false);
      setRecoveryExpiredMessage(
        'This password reset link is incomplete or has expired. Please request a new reset link below.'
      );
      return;
    }

    let cancelled = false;
    setRecoveryChecking(true);
    setRecoveryExpiredMessage(null);

    void (async () => {
      try {
        const res = await apiRequest<{
          valid: boolean;
          email?: string;
          accessToken?: string;
        }>('/api/auth/recovery/validate', {
          method: 'POST',
          body: {
            accessToken: hashAccessToken || undefined,
            tokenHash: queryTokenHash || undefined,
            token: queryToken || undefined,
          },
        });
        if (cancelled) return;
        if (res.valid) {
          setRecoveryValid(true);
          setRecoveryEmail(res.email || '');
          setBgRecoveryCredential({
            accessToken: res.accessToken || hashAccessToken || undefined,
            token: queryToken || undefined,
          });
        } else {
          setRecoveryValid(false);
          setRecoveryExpiredMessage(
            'This password reset link has expired or has already been used. Request a new link to continue.'
          );
        }
      } catch (err) {
        if (cancelled) return;
        setRecoveryValid(false);
        setRecoveryExpiredMessage(
          err instanceof Error
            ? err.message
            : 'This password reset link has expired or has already been used. Request a new link to continue.'
        );
      } finally {
        if (!cancelled) setRecoveryChecking(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [initialMode, location.pathname, location.search]);

  const switchMode = (next: AuthMode) => {
    setMode(next);
    setError(null);
    setInfoMessage(null);
    setRequiresMfa(false);
    setMfaCode('');
    if (next !== 'forgot') {
      setForgotSentState(null);
    }
    if (next === 'login' && location.pathname === '/reset-password') {
      navigate('/login', { replace: true });
    }
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setInfoMessage(null);
    setSubmitting(true);
    try {
      const res = await apiRequest<{
        requiresMfa?: boolean;
        message?: string;
        token?: string;
        rememberMe?: boolean;
        user?: AuthUser;
        business?: BusinessProfile;
      }>('/api/auth/login', {
        method: 'POST',
        body: {
          email: loginEmail.trim(),
          password: loginPassword,
          rememberMe,
          mfaCode: requiresMfa ? mfaCode.trim() : undefined,
        },
      });

      if (res.requiresMfa) {
        setRequiresMfa(true);
        setInfoMessage(res.message || 'Enter your 6-digit authenticator code.');
        return;
      }

      if (res.token && res.user && res.business) {
        setAuthenticatedSession({
          token: res.token,
          rememberMe: Boolean(res.rememberMe),
          user: res.user,
          business: res.business,
        });
        navigate('/app/overview', { replace: true });
      }
    } catch (err) {
      if (err instanceof ApiError && err.code === 'EMAIL_NOT_VERIFIED') {
        setVerifyEmailAddr(loginEmail.trim().toLowerCase());
        setMode('verify');
        setError(err.message);
      } else {
        setError(err instanceof Error ? err.message : 'Unable to sign in.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setInfoMessage(null);
    setSubmitting(true);
    try {
      const res = await apiRequest<{
        requiresVerification: boolean;
        email: string;
        message: string;
        localVerificationPreview?: { code: string; notice: string };
      }>('/api/auth/register', {
        method: 'POST',
        body: {
          fullName: fullName.trim(),
          email: regEmail.trim(),
          password: regPassword,
          confirmPassword,
          businessName: businessName.trim(),
          businessType: selectedModeOption.label,
          businessMode,
          gstin: gstin.trim().toUpperCase(),
          country,
          currency,
          termsAccepted,
        },
      });

      setVerifyEmailAddr(res.email);
      setLoginEmail(res.email);
      setLocalVerifyHint(res.localVerificationPreview || null);
      setInfoMessage(res.message);
      setMode('verify');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to create account.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleVerifyEmail = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setInfoMessage(null);
    setSubmitting(true);
    try {
      const res = await apiRequest<{ verified: boolean; message: string }>('/api/auth/verify-email', {
        method: 'POST',
        body: {
          email: verifyEmailAddr.trim(),
          code: verifyCode.trim(),
        },
      });
      setLoginEmail(verifyEmailAddr.trim());
      setLocalVerifyHint(null);
      setVerifyCode('');
      setMode('login');
      setInfoMessage(res.message);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Verification failed.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleResendCode = async () => {
    setError(null);
    setInfoMessage(null);
    setSubmitting(true);
    try {
      const res = await apiRequest<{
        message: string;
        localVerificationPreview?: { code: string; notice: string };
      }>('/api/auth/resend-verification', {
        method: 'POST',
        body: { email: verifyEmailAddr.trim() },
      });
      setLocalVerifyHint(res.localVerificationPreview || null);
      setInfoMessage(res.message);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not resend code.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleForgotPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setInfoMessage(null);
    setSubmitting(true);
    try {
      const res = await apiRequest<{
        emailDelivered: boolean;
        message: string;
        localRecoveryPreview?: { resetPath?: string; notice: string };
      }>('/api/auth/forgot-password', {
        method: 'POST',
        body: { email: forgotEmail.trim() },
      });
      setForgotSentState({
        emailDelivered: Boolean(res.emailDelivered),
        message: res.message,
        localPreviewLink: res.localRecoveryPreview?.resetPath,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to send password reset link.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setInfoMessage(null);
    if (!bgRecoveryCredential?.accessToken && !bgRecoveryCredential?.token) {
      setRecoveryValid(false);
      setRecoveryExpiredMessage('Your recovery session expired. Please request a new password reset link.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await apiRequest<{ message: string }>('/api/auth/reset-password', {
        method: 'POST',
        body: {
          accessToken: bgRecoveryCredential.accessToken,
          token: bgRecoveryCredential.token,
          password: newPassword,
          confirmPassword: confirmNewPassword,
        },
      });
      setBgRecoveryCredential(null);
      setRecoveryValid(false);
      setNewPassword('');
      setConfirmNewPassword('');
      if (recoveryEmail) setLoginEmail(recoveryEmail);
      setMode('login');
      setInfoMessage(res.message);
      navigate('/login', { replace: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to update password.';
      if (/expired|invalid|already been used/i.test(msg)) {
        setRecoveryValid(false);
        setRecoveryExpiredMessage(msg);
      } else {
        setError(msg);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const activePassword = mode === 'reset' ? newPassword : regPassword;
  const passwordChecks = [
    { ok: activePassword.length >= 8, label: 'At least 8 characters' },
    { ok: /[A-Z]/.test(activePassword), label: 'One uppercase letter' },
    { ok: /[a-z]/.test(activePassword), label: 'One lowercase letter' },
    { ok: /[0-9]/.test(activePassword), label: 'One number' },
  ];

  return (
    <div className="min-h-screen grid lg:grid-cols-12 bg-[#FAF8F5]">
      {/* Left Brand Architectural Panel */}
      <aside className="lg:col-span-5 bg-[#1F2421] text-white p-8 lg:p-12 flex flex-col justify-between">
        <div>
          <FolioLogo variant="light" size="lg" />
          <div className="mt-14 max-w-md">
            <h1 className="font-display text-3xl lg:text-4xl font-bold tracking-tight text-[#FAF8F5] leading-[1.15] [text-wrap:balance]">
              See clearly. Decide better.
            </h1>
            <p className="mt-4 text-sm text-[#D0CEC8] leading-relaxed">
              Folio unifies sales, GST billing, IMEI mobile inventory, repair workflows, supplier
              purchases, customer credit, expenses, and financial reporting in one disciplined workspace.
            </p>
          </div>

          <dl className="mt-12 space-y-6 border-t border-[#323834] pt-8 max-w-md">
            <div>
              <dt className="text-xs font-medium text-[#FAF8F5]">01. Tailored business modes</dt>
              <dd className="mt-1 text-xs text-[#A8AAA4] leading-relaxed">
                Dedicated Mobile Phone Shop mode with IMEI 1 &amp; 2 tracking, fast POS, repairs, and
                warranties — alongside Retail, Wholesale, Service, and General business modes.
              </dd>
            </div>
            <div>
              <dt className="text-xs font-medium text-[#FAF8F5]">02. Accounting &amp; GST discipline</dt>
              <dd className="mt-1 text-xs text-[#A8AAA4] leading-relaxed">
                Every bill, supplier purchase, partial payment, and repair charge flows cleanly into
                verifiable financial and tax reports.
              </dd>
            </div>
            <div>
              <dt className="text-xs font-medium text-[#FAF8F5]">03. Isolated multi-role workspace</dt>
              <dd className="mt-1 text-xs text-[#A8AAA4] leading-relaxed">
                Role-based access for Owner, Manager, Sales Staff, and Technician with strict
                per-business data isolation.
              </dd>
            </div>
          </dl>
        </div>

        <div className="mt-12 pt-6 border-t border-[#323834] flex items-center justify-between gap-4">
          <FolioAttribution variant="light" />
          <span className="text-[11px] text-[#8E9397]">Business Management Platform</span>
        </div>
      </aside>

      {/* Right Authentication Workspace */}
      <main className="lg:col-span-7 flex flex-col justify-center px-6 py-10 sm:px-12 lg:px-16">
        <div className="w-full max-w-lg mx-auto">
          {(mode === 'login' || mode === 'register') && (
            <div className="flex items-start justify-between gap-4 pb-6 mb-6 border-b border-[#E5E0D8]">
              <div>
                <h2 className="font-display text-2xl font-bold text-[#1F2421] tracking-tight">
                  {mode === 'login' ? 'Sign in to Folio' : 'Create your business account'}
                </h2>
                <p className="mt-1 text-sm text-[#5C6268]">
                  {mode === 'login'
                    ? 'Enter your credentials to open your private business workspace.'
                    : 'Choose your business mode and set up your verified owner workspace.'}
                </p>
              </div>
              <FolioLogo size="sm" className="hidden sm:inline-flex mt-0.5" />
            </div>
          )}

          {error && (
            <div
              role="alert"
              className="mb-5 flex items-start gap-2.5 rounded-lg border border-[#C45A28]/30 bg-[#FEF3EE] px-4 py-3 text-xs text-[#9A3E14]"
            >
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-[#C45A28]" />
              <span>{error}</span>
            </div>
          )}

          {infoMessage && (
            <div className="mb-5 flex items-start gap-2.5 rounded-lg border border-[#E5E0D8] bg-white px-4 py-3 text-xs text-[#373D39]">
              <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5 text-[#4A5D44]" />
              <span>{infoMessage}</span>
            </div>
          )}

          {/* SIGN IN FORM */}
          {mode === 'login' && (
            <form onSubmit={handleLogin} className="space-y-4">
              <div>
                <label htmlFor="login-email" className={labelClass}>
                  Email address
                </label>
                <input
                  id="login-email"
                  type="email"
                  required
                  autoComplete="email"
                  value={loginEmail}
                  onChange={(e) => setLoginEmail(e.target.value)}
                  placeholder="name@company.com"
                  className={inputClass}
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label htmlFor="login-password" className="text-xs font-medium text-[#373D39]">
                    Password
                  </label>
                  <button
                    type="button"
                    onClick={() => {
                      setForgotEmail(loginEmail);
                      setForgotSentState(null);
                      switchMode('forgot');
                    }}
                    className="text-xs font-medium text-[#4A5D44] hover:underline cursor-pointer"
                  >
                    Forgot password?
                  </button>
                </div>
                <div className="relative">
                  <input
                    id="login-password"
                    type={showLoginPassword ? 'text' : 'password'}
                    required
                    autoComplete="current-password"
                    value={loginPassword}
                    onChange={(e) => setLoginPassword(e.target.value)}
                    placeholder="Enter your password"
                    className={`${inputClass} pr-10`}
                  />
                  <button
                    type="button"
                    onClick={() => setShowLoginPassword((v) => !v)}
                    aria-label={showLoginPassword ? 'Hide password' : 'Show password'}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-[#5C6268] hover:text-[#1F2421] cursor-pointer"
                  >
                    {showLoginPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              {requiresMfa && (
                <div>
                  <label htmlFor="mfa-code" className={labelClass}>
                    Authenticator code (6 digits)
                  </label>
                  <input
                    id="mfa-code"
                    type="text"
                    inputMode="numeric"
                    maxLength={6}
                    required
                    value={mfaCode}
                    onChange={(e) => setMfaCode(e.target.value.replace(/\D/g, ''))}
                    placeholder="000000"
                    className={`${inputClass} font-mono tracking-widest`}
                  />
                </div>
              )}

              <label className="flex items-center gap-2 text-xs text-[#5C6268] cursor-pointer select-none pt-1">
                <input
                  type="checkbox"
                  checked={rememberMe}
                  onChange={(e) => setRememberMe(e.target.checked)}
                  className="rounded border-[#D8D2C8] accent-[#4A5D44]"
                />
                <span>Remember this session on this device (30 days)</span>
              </label>

              <button type="submit" disabled={submitting} className={`${primaryBtnClass} w-full py-2.5 mt-2`}>
                <span>{submitting ? 'Signing in...' : requiresMfa ? 'Verify & Sign In' : 'Sign In'}</span>
                <ArrowRight className="w-4 h-4" />
              </button>

              <div className="pt-5 border-t border-[#E5E0D8] flex items-center justify-between text-xs text-[#5C6268]">
                <span>New to Folio?</span>
                <button
                  type="button"
                  onClick={() => switchMode('register')}
                  className="font-semibold text-[#4A5D44] hover:underline cursor-pointer"
                >
                  Create Account
                </button>
              </div>
              <div className="pt-3 flex items-center justify-between gap-2 text-xs text-[#5C6268]">
                <span>Looking to book a repair or track your device?</span>
                <Link
                  to="/portal"
                  className="font-medium text-[#C45A28] hover:underline whitespace-nowrap"
                >
                  Customer Service Portal →
                </Link>
              </div>
            </form>
          )}

          {/* REGISTRATION FORM WITH BUSINESS MODE SELECTION */}
          {mode === 'register' && (
            <form onSubmit={handleRegister} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label htmlFor="reg-name" className={labelClass}>
                    Full name
                  </label>
                  <input
                    id="reg-name"
                    type="text"
                    required
                    value={fullName}
                    onChange={(e) => setFullName(e.target.value)}
                    placeholder="Your full name"
                    className={inputClass}
                  />
                </div>
                <div>
                  <label htmlFor="reg-email" className={labelClass}>
                    Work email address
                  </label>
                  <input
                    id="reg-email"
                    type="email"
                    required
                    autoComplete="email"
                    value={regEmail}
                    onChange={(e) => setRegEmail(e.target.value)}
                    placeholder="owner@business.com"
                    className={inputClass}
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label htmlFor="reg-password" className={labelClass}>
                    Password
                  </label>
                  <div className="relative">
                    <input
                      id="reg-password"
                      type={showRegPassword ? 'text' : 'password'}
                      required
                      autoComplete="new-password"
                      value={regPassword}
                      onChange={(e) => setRegPassword(e.target.value)}
                      placeholder="Create a strong password"
                      className={`${inputClass} pr-10`}
                    />
                    <button
                      type="button"
                      onClick={() => setShowRegPassword((v) => !v)}
                      aria-label={showRegPassword ? 'Hide password' : 'Show password'}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-[#5C6268] hover:text-[#1F2421] cursor-pointer"
                    >
                      {showRegPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>
                <div>
                  <label htmlFor="reg-confirm" className={labelClass}>
                    Confirm password
                  </label>
                  <input
                    id="reg-confirm"
                    type={showRegPassword ? 'text' : 'password'}
                    required
                    autoComplete="new-password"
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="Repeat password"
                    className={inputClass}
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-[11px] text-[#5C6268]">
                {passwordChecks.map((rule) => (
                  <div key={rule.label} className="flex items-center gap-1.5">
                    <Check
                      className={`w-3.5 h-3.5 ${rule.ok ? 'text-[#4A5D44]' : 'text-[#C8C3B9]'}`}
                    />
                    <span className={rule.ok ? 'text-[#1F2421]' : ''}>{rule.label}</span>
                  </div>
                ))}
              </div>

              <div className="pt-2 border-t border-[#E5E0D8] grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label htmlFor="reg-business" className={labelClass}>
                    Business name
                  </label>
                  <input
                    id="reg-business"
                    type="text"
                    required
                    value={businessName}
                    onChange={(e) => setBusinessName(e.target.value)}
                    placeholder="e.g. Prime Mobile World"
                    className={inputClass}
                  />
                </div>
                <div>
                  <label htmlFor="reg-type" className={labelClass}>
                    Business mode / type
                  </label>
                  <select
                    id="reg-type"
                    value={businessMode}
                    onChange={(e) => setBusinessMode(e.target.value as BusinessMode)}
                    className={inputClass}
                  >
                    {BUSINESS_MODE_OPTIONS.map((opt) => (
                      <option key={opt.mode} value={opt.mode}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="rounded-lg border border-[#E5E0D8] bg-white px-3.5 py-2.5 text-xs text-[#5C6268] flex items-start gap-2.5">
                <Smartphone className="w-4 h-4 text-[#4A5D44] shrink-0 mt-0.5" />
                <div>
                  <p className="font-medium text-[#1F2421]">{selectedModeOption.label} Mode</p>
                  <p className="mt-0.5 leading-relaxed">{selectedModeOption.highlights}</p>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label htmlFor="reg-country" className={labelClass}>
                    Country
                  </label>
                  <select
                    id="reg-country"
                    value={country}
                    onChange={(e) => {
                      const next = e.target.value;
                      setCountry(next);
                      const found = COUNTRIES.find((c) => c.name === next);
                      if (found) setCurrency(found.currency);
                    }}
                    className={inputClass}
                  >
                    {COUNTRIES.map((c) => (
                      <option key={c.name} value={c.name}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="reg-currency" className={labelClass}>
                    Currency
                  </label>
                  <select
                    id="reg-currency"
                    value={currency}
                    onChange={(e) => setCurrency(e.target.value)}
                    className={inputClass}
                  >
                    {CURRENCIES.map((cur) => (
                      <option key={cur} value={cur}>
                        {cur}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="reg-gstin" className={labelClass}>
                    GSTIN (optional)
                  </label>
                  <input
                    id="reg-gstin"
                    type="text"
                    value={gstin}
                    onChange={(e) => setGstin(e.target.value.toUpperCase())}
                    placeholder="22AAAAA0000A1Z5"
                    className={`${inputClass} font-mono text-xs uppercase`}
                  />
                </div>
              </div>

              <label className="flex items-start gap-2.5 text-xs text-[#5C6268] cursor-pointer pt-1">
                <input
                  type="checkbox"
                  checked={termsAccepted}
                  onChange={(e) => setTermsAccepted(e.target.checked)}
                  className="mt-0.5 rounded border-[#D8D2C8] accent-[#4A5D44]"
                />
                <span>
                  I accept the Folio Terms of Service and Privacy Policy, and confirm this email
                  belongs solely to my account.
                </span>
              </label>

              <button type="submit" disabled={submitting} className={`${primaryBtnClass} w-full py-2.5`}>
                <span>{submitting ? 'Creating workspace...' : 'Create Account'}</span>
                <ArrowRight className="w-4 h-4" />
              </button>

              <div className="pt-4 border-t border-[#E5E0D8] flex items-center justify-between text-xs text-[#5C6268]">
                <span>Already have a Folio account?</span>
                <button
                  type="button"
                  onClick={() => switchMode('login')}
                  className="font-semibold text-[#4A5D44] hover:underline cursor-pointer"
                >
                  Sign In
                </button>
              </div>
              <div className="pt-2 flex items-center justify-between gap-2 text-xs text-[#5C6268]">
                <span>Are you a customer tracking a repair?</span>
                <Link
                  to="/portal"
                  className="font-medium text-[#C45A28] hover:underline whitespace-nowrap"
                >
                  Customer Service Portal →
                </Link>
              </div>
            </form>
          )}

          {/* EMAIL VERIFICATION */}
          {mode === 'verify' && (
            <div className="space-y-5">
              <div>
                <h2 className="font-display text-2xl font-bold text-[#1F2421]">
                  Verify your email address
                </h2>
                <p className="mt-1 text-sm text-[#5C6268]">
                  Email verification is required before opening your Folio workspace.
                </p>
              </div>

              {localVerifyHint && (
                <div className="rounded-lg border border-[#C45A28]/30 bg-[#FEF8F2] p-4 text-xs text-[#8A3B17] space-y-1.5">
                  <p className="font-medium">Local Environment Verification Notice</p>
                  <p>{localVerifyHint.notice}</p>
                  <p className="font-mono text-base font-semibold tracking-[0.2em] text-[#1F2421] pt-1">
                    {localVerifyHint.code}
                  </p>
                </div>
              )}

              <form onSubmit={handleVerifyEmail} className="space-y-4">
                <div>
                  <label htmlFor="verify-email" className={labelClass}>
                    Email address
                  </label>
                  <input
                    id="verify-email"
                    type="email"
                    required
                    value={verifyEmailAddr}
                    onChange={(e) => setVerifyEmailAddr(e.target.value)}
                    className={inputClass}
                  />
                </div>
                <div>
                  <label htmlFor="verify-code" className={labelClass}>
                    6-digit verification code
                  </label>
                  <input
                    id="verify-code"
                    type="text"
                    inputMode="numeric"
                    maxLength={6}
                    required
                    value={verifyCode}
                    onChange={(e) => setVerifyCode(e.target.value.replace(/\D/g, ''))}
                    placeholder="123456"
                    className={`${inputClass} font-mono text-base tracking-[0.25em]`}
                  />
                </div>
                <div className="flex items-center gap-3">
                  <button type="submit" disabled={submitting} className={`${primaryBtnClass} flex-1 py-2.5`}>
                    {submitting ? 'Verifying...' : 'Verify Email'}
                  </button>
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={handleResendCode}
                    className={`${secondaryBtnClass} py-2.5`}
                  >
                    Resend Code
                  </button>
                </div>
              </form>

              <button
                type="button"
                onClick={() => switchMode('login')}
                className="text-xs font-medium text-[#4A5D44] hover:underline cursor-pointer"
              >
                Back to Sign In
              </button>
            </div>
          )}

          {/* SIMPLE EMAIL-BASED FORGOT PASSWORD */}
          {mode === 'forgot' && (
            <div className="space-y-5">
              <div>
                <h2 className="font-display text-2xl font-bold text-[#1F2421]">
                  Reset your password
                </h2>
                <p className="mt-1 text-sm text-[#5C6268]">
                  Enter your registered email address and we will send you a secure password reset link.
                </p>
              </div>

              {forgotSentState ? (
                <div className="rounded-lg border border-[#E5E0D8] bg-white p-5 space-y-4">
                  <div className="flex items-start gap-3">
                    <Mail
                      className={`w-5 h-5 shrink-0 mt-0.5 ${
                        forgotSentState.emailDelivered ? 'text-[#4A5D44]' : 'text-[#C45A28]'
                      }`}
                    />
                    <div className="space-y-1">
                      <p className="text-sm font-semibold text-[#1F2421]">
                        {forgotSentState.emailDelivered
                          ? 'Check your email inbox'
                          : 'Email delivery is not configured'}
                      </p>
                      <p className="text-xs text-[#5C6268] leading-relaxed">
                        {forgotSentState.message}
                      </p>
                      {forgotSentState.emailDelivered && (
                        <p className="text-xs text-[#5C6268] pt-1">
                          Click the link in the email sent to{' '}
                          <span className="font-medium text-[#1F2421]">{forgotEmail}</span> to set a
                          new password automatically.
                        </p>
                      )}
                    </div>
                  </div>

                  {!forgotSentState.emailDelivered && forgotSentState.localPreviewLink && (
                    <div className="pt-2 border-t border-[#EFECE6]">
                      <button
                        type="button"
                        onClick={() => navigate(forgotSentState.localPreviewLink!)}
                        className={`${primaryBtnClass} w-full py-2.5`}
                      >
                        <span>Open Local Reset Link</span>
                        <ArrowRight className="w-4 h-4" />
                      </button>
                    </div>
                  )}

                  <div className="flex items-center justify-between gap-3 pt-2 border-t border-[#EFECE6]">
                    <button
                      type="button"
                      disabled={submitting}
                      onClick={(e) => void handleForgotPassword(e)}
                      className="inline-flex items-center gap-1.5 text-xs font-medium text-[#4A5D44] hover:underline cursor-pointer"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      <span>{submitting ? 'Resending...' : 'Resend reset link'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setForgotSentState(null);
                      }}
                      className="text-xs text-[#5C6268] hover:text-[#1F2421] cursor-pointer"
                    >
                      Use a different email
                    </button>
                  </div>
                </div>
              ) : (
                <form onSubmit={handleForgotPassword} className="space-y-4">
                  <div>
                    <label htmlFor="forgot-email" className={labelClass}>
                      Registered email address
                    </label>
                    <input
                      id="forgot-email"
                      type="email"
                      required
                      autoComplete="email"
                      value={forgotEmail}
                      onChange={(e) => setForgotEmail(e.target.value)}
                      placeholder="name@company.com"
                      className={inputClass}
                    />
                  </div>
                  <button type="submit" disabled={submitting} className={`${primaryBtnClass} w-full py-2.5`}>
                    <span>{submitting ? 'Sending reset link...' : 'Send Reset Link'}</span>
                    <ArrowRight className="w-4 h-4" />
                  </button>
                </form>
              )}

              <button
                type="button"
                onClick={() => switchMode('login')}
                className="text-xs font-medium text-[#4A5D44] hover:underline cursor-pointer"
              >
                Back to Sign In
              </button>
            </div>
          )}

          {/* AUTOMATIC LINK-VALIDATED RESET PASSWORD (ZERO MANUAL TOKEN INPUT) */}
          {mode === 'reset' && (
            <div className="space-y-5">
              <div>
                <h2 className="font-display text-2xl font-bold text-[#1F2421]">
                  Choose a new password
                </h2>
                <p className="mt-1 text-sm text-[#5C6268]">
                  {recoveryEmail
                    ? `Updating password for ${recoveryEmail}. All previous sessions will be signed out.`
                    : 'Your recovery link is verified automatically in the background.'}
                </p>
              </div>

              {recoveryChecking ? (
                <div className="rounded-lg border border-[#E5E0D8] bg-white p-6 text-center space-y-2">
                  <p className="text-sm font-medium text-[#1F2421]">Validating your reset link...</p>
                  <p className="text-xs text-[#5C6268]">
                    Please wait a moment while we verify your secure recovery session.
                  </p>
                </div>
              ) : !recoveryValid ? (
                <div className="rounded-lg border border-[#C45A28]/30 bg-[#FEF3EE] p-5 space-y-4">
                  <div className="flex items-start gap-2.5 text-xs text-[#9A3E14]">
                    <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-[#C45A28]" />
                    <div className="space-y-1">
                      <p className="font-semibold text-[#1F2421]">Reset link expired or invalid</p>
                      <p className="leading-relaxed">
                        {recoveryExpiredMessage ||
                          'This password reset link is no longer valid. Request a fresh link to reset your password.'}
                      </p>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-3">
                    <button
                      type="button"
                      onClick={() => {
                        setForgotSentState(null);
                        switchMode('forgot');
                      }}
                      className={primaryBtnClass}
                    >
                      Request New Reset Link
                    </button>
                    <button
                      type="button"
                      onClick={() => switchMode('login')}
                      className={secondaryBtnClass}
                    >
                      Back to Sign In
                    </button>
                  </div>
                </div>
              ) : (
                <form onSubmit={handleResetPassword} className="space-y-4">
                  <div>
                    <label htmlFor="reset-password" className={labelClass}>
                      New password
                    </label>
                    <div className="relative">
                      <input
                        id="reset-password"
                        type={showNewPassword ? 'text' : 'password'}
                        required
                        autoComplete="new-password"
                        value={newPassword}
                        onChange={(e) => setNewPassword(e.target.value)}
                        placeholder="Create a strong new password"
                        className={`${inputClass} pr-10`}
                      />
                      <button
                        type="button"
                        onClick={() => setShowNewPassword((v) => !v)}
                        aria-label={showNewPassword ? 'Hide password' : 'Show password'}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-[#5C6268] hover:text-[#1F2421] cursor-pointer"
                      >
                        {showNewPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                      </button>
                    </div>
                  </div>
                  <div>
                    <label htmlFor="reset-confirm" className={labelClass}>
                      Confirm new password
                    </label>
                    <input
                      id="reset-confirm"
                      type={showNewPassword ? 'text' : 'password'}
                      required
                      autoComplete="new-password"
                      value={confirmNewPassword}
                      onChange={(e) => setConfirmNewPassword(e.target.value)}
                      placeholder="Re-enter your new password"
                      className={inputClass}
                    />
                  </div>

                  <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-[11px] text-[#5C6268]">
                    {passwordChecks.map((rule) => (
                      <div key={rule.label} className="flex items-center gap-1.5">
                        <Check
                          className={`w-3.5 h-3.5 ${rule.ok ? 'text-[#4A5D44]' : 'text-[#C8C3B9]'}`}
                        />
                        <span className={rule.ok ? 'text-[#1F2421]' : ''}>{rule.label}</span>
                      </div>
                    ))}
                  </div>

                  <button type="submit" disabled={submitting} className={`${primaryBtnClass} w-full py-2.5`}>
                    {submitting ? 'Updating password...' : 'Update Password'}
                  </button>
                </form>
              )}

              {recoveryValid && (
                <button
                  type="button"
                  onClick={() => switchMode('login')}
                  className="text-xs font-medium text-[#4A5D44] hover:underline cursor-pointer"
                >
                  Back to Sign In
                </button>
              )}
            </div>
          )}
        </div>
      </main>
    </div>
  );
}
