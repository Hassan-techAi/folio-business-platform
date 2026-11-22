import React, { useEffect, useRef, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import {
  LayoutGrid,
  ShoppingBag,
  Users,
  Landmark,
  Package,
  FileText,
  BarChart3,
  FileSpreadsheet,
  Bell,
  Shield,
  PanelLeftClose,
  PanelLeftOpen,
  Menu,
  X,
  LogOut,
  Search,
  ChevronDown,
  UserCheck,
  Upload,
  FlaskConical,
  RotateCcw,
  WifiOff,
  Smartphone,
  ScanBarcode,
  Truck,
  Wrench,
  Calendar,
  Sparkles,
  Building2,
  Plus,
  Check,
  ExternalLink,
} from 'lucide-react';
import { FolioAttribution, FolioLogo } from './FolioLogo';
import { useAuth } from '../context/AuthContext';
import { apiRequest, formatDate, setStoredToken } from '../lib/api';
import {
  BUSINESS_MODE_OPTIONS,
  isMobileShopMode,
  resolveBusinessMode,
  ROLE_LABELS,
  showsPurchasesModule,
} from '../lib/businessMode';
import { useOnlineStatus } from '../lib/hooks';
import type { BusinessMode, NotificationRecord, UserBusinessOption } from '../lib/types';
import { inputClass, labelClass, Modal, primaryBtnClass, secondaryBtnClass } from './ui';

interface NavItem {
  path: string;
  label: string;
  index: string;
  icon: React.ComponentType<{ className?: string }>;
  group: 'Operations' | 'Finance & Intelligence' | 'Governance';
  permission?: string;
}

interface GlobalSearchResult {
  type: string;
  id: string;
  title: string;
  subtitle: string;
  route: string;
}

const NAV_ITEMS: NavItem[] = [
  { path: '/app/overview', label: 'Overview', index: '01', icon: LayoutGrid, group: 'Operations' },
  { path: '/app/sales', label: 'Sales', index: '02', icon: ShoppingBag, group: 'Operations', permission: 'manage_sales' },
  { path: '/app/customers', label: 'Customers', index: '03', icon: Users, group: 'Operations', permission: 'view_customers' },
  { path: '/app/inventory', label: 'Inventory', index: '05', icon: Package, group: 'Operations', permission: 'manage_inventory' },
  { path: '/app/billing', label: 'Billing', index: '06', icon: FileText, group: 'Operations', permission: 'manage_billing' },
  { path: '/app/finance', label: 'Accounts & Finance', index: '04', icon: Landmark, group: 'Finance & Intelligence', permission: 'view_finance' },
  { path: '/app/analytics', label: 'Analytics', index: '07', icon: BarChart3, group: 'Finance & Intelligence', permission: 'view_analytics' },
  { path: '/app/assistant', label: 'Business Assistant', index: '12', icon: Sparkles, group: 'Finance & Intelligence', permission: 'view_analytics' },
  { path: '/app/reports', label: 'Reports', index: '08', icon: FileSpreadsheet, group: 'Finance & Intelligence', permission: 'export_reports' },
  { path: '/app/imports', label: 'Data Import', index: '11', icon: Upload, group: 'Governance', permission: 'manage_imports' },
  { path: '/app/notifications', label: 'Notifications', index: '09', icon: Bell, group: 'Governance' },
  { path: '/app/settings', label: 'Security & Settings', index: '10', icon: Shield, group: 'Governance' },
];

const GROUPS: Array<NavItem['group']> = ['Operations', 'Finance & Intelligence', 'Governance'];

export function WorkspaceLayout() {
  const { user, business, logout, logoutAll, hasPermission, refreshSession } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const isOnline = useOnlineStatus();

  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [demoBusy, setDemoBusy] = useState(false);

  // Global search state
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<GlobalSearchResult[]>([]);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searching, setSearching] = useState(false);

  // Notifications dropdown state
  const [notifOpen, setNotifOpen] = useState(false);
  const [unreadAlerts, setUnreadAlerts] = useState<NotificationRecord[]>([]);

  // User account dropdown state
  const [accountOpen, setAccountOpen] = useState(false);

  // Multi-business switcher & create modal state
  const [bizMenuOpen, setBizMenuOpen] = useState(false);
  const [businesses, setBusinesses] = useState<UserBusinessOption[]>([]);
  const [switchingBiz, setSwitchingBiz] = useState(false);
  const [addBizOpen, setAddBizOpen] = useState(false);
  const [newBizName, setNewBizName] = useState('');
  const [newBizMode, setNewBizMode] = useState<BusinessMode>('mobile_shop');
  const [newBizType, setNewBizType] = useState('Mobile Phone Shop');
  const [newBizCountry, setNewBizCountry] = useState('India');
  const [newBizCurrency, setNewBizCurrency] = useState('INR');
  const [newBizGstin, setNewBizGstin] = useState('');
  const [bizFormErr, setBizFormErr] = useState('');

  const headerRef = useRef<HTMLElement>(null);
  const mobileMode = isMobileShopMode(business);
  const currentMode = resolveBusinessMode(business);
  const showAppointments = mobileMode || currentMode === 'service';
  const purchasesVisible = showsPurchasesModule(business);

  const dynamicNavItems: NavItem[] = [
    NAV_ITEMS[0], // Overview
    ...(mobileMode
      ? [
          {
            path: '/app/mobile-pos',
            label: 'Mobile POS',
            index: 'M1',
            icon: ScanBarcode,
            group: 'Operations' as const,
            permission: 'manage_sales',
          },
          {
            path: '/app/mobile-inventory',
            label: 'Mobile Inventory',
            index: 'M2',
            icon: Smartphone,
            group: 'Operations' as const,
            permission: 'manage_inventory',
          },
          {
            path: '/app/repairs',
            label: 'Mobile Repairs',
            index: 'M3',
            icon: Wrench,
            group: 'Operations' as const,
            permission: 'manage_repairs',
          },
        ]
      : []),
    ...(showAppointments
      ? [
          {
            path: '/app/appointments',
            label: 'Appointments & Video',
            index: 'M5',
            icon: Calendar,
            group: 'Operations' as const,
            permission: 'manage_repairs',
          },
        ]
      : []),
    ...(purchasesVisible
      ? [
          {
            path: '/app/purchases',
            label: 'Purchases & Suppliers',
            index: 'M4',
            icon: Truck,
            group: 'Operations' as const,
            permission: 'manage_purchases',
          },
        ]
      : []),
    ...NAV_ITEMS.slice(1),
  ];

  const activeNav =
    dynamicNavItems.find((n) => location.pathname.startsWith(n.path)) || dynamicNavItems[0];

  // Fetch user's businesses for Multi-Business switcher
  const loadBusinesses = async () => {
    try {
      const res = await apiRequest<{ businesses: UserBusinessOption[] }>('/api/auth/businesses');
      setBusinesses(res.businesses || []);
    } catch {
      // Silent background load
    }
  };

  useEffect(() => {
    void loadBusinesses();
  }, [business?.id]);

  const handleSwitchBusiness = async (targetBusinessId: string) => {
    if (targetBusinessId === business?.id) {
      setBizMenuOpen(false);
      return;
    }
    setSwitchingBiz(true);
    try {
      const res = await apiRequest<{ token?: string }>('/api/auth/switch-business', {
        method: 'POST',
        body: { businessId: targetBusinessId },
      });
      if (res.token) setStoredToken(res.token, true);
      setBizMenuOpen(false);
      await refreshSession();
      navigate('/app/overview');
      window.location.reload();
    } finally {
      setSwitchingBiz(false);
    }
  };

  const handleCreateBusiness = async (e: React.FormEvent) => {
    e.preventDefault();
    setBizFormErr('');
    setSwitchingBiz(true);
    try {
      const res = await apiRequest<{ token?: string }>('/api/auth/businesses', {
        method: 'POST',
        body: {
          businessName: newBizName.trim(),
          businessMode: newBizMode,
          businessType: newBizType.trim() || 'Retail Shop',
          country: newBizCountry.trim() || 'India',
          currency: newBizCurrency.trim().toUpperCase() || 'INR',
          gstin: newBizGstin.trim().toUpperCase(),
        },
      });
      if (res.token) setStoredToken(res.token, true);
      setAddBizOpen(false);
      setNewBizName('');
      setNewBizGstin('');
      await refreshSession();
      navigate('/app/overview');
      window.location.reload();
    } catch (err) {
      setBizFormErr(err instanceof Error ? err.message : 'Unable to create business.');
    } finally {
      setSwitchingBiz(false);
    }
  };

  // Fetch unread notifications periodically & on route change
  useEffect(() => {
    let active = true;
    const fetchUnread = async () => {
      try {
        const res = await apiRequest<{ notifications: NotificationRecord[] }>('/api/notifications');
        if (active) {
          setUnreadAlerts(res.notifications.filter((n) => n.is_read === 0));
        }
      } catch {
        // Silent background fetch
      }
    };
    void fetchUnread();
    return () => {
      active = false;
    };
  }, [location.pathname]);

  // Debounced global search
  useEffect(() => {
    const q = searchQuery.trim();
    if (q.length < 2) {
      setSearchResults([]);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      setSearching(true);
      try {
        const res = await apiRequest<{ results: GlobalSearchResult[] }>(
          `/api/search?q=${encodeURIComponent(q)}`
        );
        if (!cancelled) {
          setSearchResults(res.results);
          setSearchOpen(true);
        }
      } catch {
        if (!cancelled) setSearchResults([]);
      } finally {
        if (!cancelled) setSearching(false);
      }
    }, 200);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [searchQuery]);

  // Close popovers on outside click or Escape
  useEffect(() => {
    const onMouseDown = (e: MouseEvent) => {
      if (headerRef.current && !headerRef.current.contains(e.target as Node)) {
        setSearchOpen(false);
        setNotifOpen(false);
        setAccountOpen(false);
        setBizMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSearchOpen(false);
        setNotifOpen(false);
        setAccountOpen(false);
        setBizMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  const handleLogout = async () => {
    setAccountOpen(false);
    await logout();
    navigate('/login', { replace: true });
  };

  const handleLogoutAll = async () => {
    setAccountOpen(false);
    await logoutAll();
    navigate('/login', { replace: true });
  };

  const handleEnterDemo = async () => {
    setAccountOpen(false);
    setDemoBusy(true);
    try {
      await apiRequest('/api/demo/enter', { method: 'POST' });
      await refreshSession();
      navigate('/app/overview');
    } finally {
      setDemoBusy(false);
    }
  };

  const handleExitDemo = async () => {
    setDemoBusy(true);
    try {
      await apiRequest('/api/demo/exit', { method: 'POST' });
      await refreshSession();
      navigate('/app/overview');
    } finally {
      setDemoBusy(false);
    }
  };

  const handleResetDemo = async () => {
    setDemoBusy(true);
    try {
      await apiRequest('/api/demo/reset', { method: 'POST' });
      await refreshSession();
      window.location.reload();
    } finally {
      setDemoBusy(false);
    }
  };

  const visibleNavItems = dynamicNavItems.filter(
    (item) => !item.permission || hasPermission(item.permission)
  );

  const renderNavLinks = (isCollapsed: boolean) => (
    <nav className="flex-1 overflow-y-auto px-3 py-4 space-y-6" aria-label="Department navigation">
      {GROUPS.map((group) => {
        const items = visibleNavItems.filter((item) => item.group === group);
        if (items.length === 0) return null;
        return (
          <div key={group}>
            {!isCollapsed && (
              <p className="px-3 mb-2 text-[11px] font-medium text-[#8E9397]">{group}</p>
            )}
            <div className="space-y-0.5">
              {items.map((item) => {
                const Icon = item.icon;
                return (
                  <NavLink
                    key={item.path}
                    to={item.path}
                    onClick={() => setMobileOpen(false)}
                    title={isCollapsed ? item.label : undefined}
                    className={({ isActive }) =>
                      `flex items-center gap-3 rounded-md px-3 py-2 text-sm font-medium transition-colors whitespace-nowrap ${
                        isActive
                          ? 'bg-[#4A5D44] text-white'
                          : 'text-[#5C6268] hover:bg-[#F3EFE8] hover:text-[#1F2421]'
                      }`
                    }
                  >
                    <Icon className="w-4 h-4 shrink-0" />
                    {!isCollapsed && <span className="truncate">{item.label}</span>}
                  </NavLink>
                );
              })}
            </div>
          </div>
        );
      })}
    </nav>
  );

  return (
    <div className="min-h-screen flex bg-[#FAF8F5] text-[#1F2421]">
      {/* Desktop Collapsible Sidebar */}
      <aside
        className={`no-print hidden lg:flex flex-col bg-white border-r border-[#E5E0D8] transition-[width] duration-150 shrink-0 sticky top-0 h-screen ${
          collapsed ? 'w-[72px]' : 'w-[256px]'
        }`}
      >
        <div className="h-14 px-4 border-b border-[#E5E0D8] flex items-center justify-between gap-2 shrink-0">
          <Link to="/app/overview" aria-label="Folio Overview" className="inline-flex items-center">
            <FolioLogo compact={collapsed} size="md" />
          </Link>
          <button
            type="button"
            onClick={() => setCollapsed((v) => !v)}
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            className="p-1.5 text-[#5C6268] hover:text-[#1F2421] hover:bg-[#F3EFE8] rounded-md transition-colors cursor-pointer"
          >
            {collapsed ? (
              <PanelLeftOpen className="w-4 h-4" />
            ) : (
              <PanelLeftClose className="w-4 h-4" />
            )}
          </button>
        </div>

        {renderNavLinks(collapsed)}

        <div className="p-4 border-t border-[#E5E0D8] shrink-0">
          {!collapsed ? (
            <div className="space-y-2">
              <div className="min-w-0">
                <p className="text-xs font-semibold text-[#1F2421] truncate">{business?.name}</p>
                <p className="text-[11px] text-[#5C6268] truncate">
                  {business?.currency} · {business?.businessType}
                </p>
              </div>
              <div className="pt-1 border-t border-[#EFECE6] space-y-0.5">
                <p className="text-[11px] font-medium text-[#5C6268]">See clearly. Decide better.</p>
                <FolioAttribution />
              </div>
            </div>
          ) : (
            <div className="text-center font-mono text-[10px] font-semibold text-[#5C6268]">
              {business?.currency}
            </div>
          )}
        </div>
      </aside>

      {/* Mobile Navigation Drawer */}
      {mobileOpen && (
        <div className="no-print fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-[#1F2421]/45"
            onClick={() => setMobileOpen(false)}
            aria-hidden="true"
          />
          <aside className="relative w-72 max-w-[85vw] bg-white h-full flex flex-col border-r border-[#E5E0D8] z-10">
            <div className="h-14 px-4 border-b border-[#E5E0D8] flex items-center justify-between">
              <Link
                to="/app/overview"
                onClick={() => setMobileOpen(false)}
                aria-label="Folio Overview"
                className="inline-flex items-center"
              >
                <FolioLogo size="md" />
              </Link>
              <button
                type="button"
                onClick={() => setMobileOpen(false)}
                aria-label="Close navigation menu"
                className="p-2 text-[#5C6268] hover:text-[#1F2421] rounded-md cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            {renderNavLinks(false)}
            <div className="p-4 border-t border-[#E5E0D8] space-y-2">
              <p className="text-xs font-semibold text-[#1F2421] truncate">{business?.name}</p>
              <div className="pt-1 border-t border-[#EFECE6] space-y-0.5">
                <p className="text-[11px] font-medium text-[#5C6268]">See clearly. Decide better.</p>
                <FolioAttribution />
              </div>
            </div>
          </aside>
        </div>
      )}

      {/* Main Content Column */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Top Workspace Header — 3-Zone Enterprise Bar */}
        <header
          ref={headerRef}
          className="no-print sticky top-0 z-30 h-14 bg-white border-b border-[#E5E0D8] px-4 sm:px-6 lg:px-8 flex items-center justify-between gap-4"
        >
          {/* Zone 1: Context Breadcrumb */}
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileOpen(true)}
              aria-label="Open navigation menu"
              className="lg:hidden p-2 -ml-2 text-[#5C6268] hover:text-[#1F2421] rounded-md cursor-pointer"
            >
              <Menu className="w-5 h-5" />
            </button>
            <Link
              to="/app/overview"
              aria-label="Folio Overview"
              className="lg:hidden inline-flex items-center shrink-0"
            >
              <FolioLogo compact size="sm" />
            </Link>
            <div className="flex items-center gap-2 text-sm min-w-0 relative">
              <button
                type="button"
                onClick={() => {
                  setBizMenuOpen((v) => !v);
                  setAccountOpen(false);
                  setNotifOpen(false);
                }}
                className="inline-flex items-center gap-1.5 rounded-md border border-transparent hover:border-[#E5E0D8] hover:bg-[#FAF8F5] px-2 py-1 text-left transition-colors cursor-pointer min-w-0"
                title="Switch or add business workspace"
              >
                <Building2 className="w-3.5 h-3.5 text-[#4A5D44] shrink-0" />
                <span className="text-[#373D39] font-medium truncate max-w-[130px] sm:max-w-[190px]">
                  {business?.name}
                </span>
                <ChevronDown className="w-3 h-3 text-[#8E9397] shrink-0" />
              </button>

              {bizMenuOpen && (
                <div className="absolute left-0 top-full mt-1.5 w-64 bg-white border border-[#E5E0D8] rounded-lg shadow-lg overflow-hidden z-40">
                  <div className="px-3.5 py-2.5 border-b border-[#E5E0D8]">
                    <p className="text-[11px] font-semibold uppercase tracking-wider text-[#8E9397]">
                      Your Businesses ({businesses.length || 1})
                    </p>
                  </div>
                  <div className="max-h-56 overflow-y-auto divide-y divide-[#F0ECE4]">
                    {businesses.map((b) => (
                      <button
                        key={b.id}
                        type="button"
                        disabled={switchingBiz}
                        onClick={() => void handleSwitchBusiness(b.id)}
                        className="w-full px-3.5 py-2.5 text-left hover:bg-[#FAF8F5] flex items-center justify-between gap-2 cursor-pointer"
                      >
                        <div className="min-w-0">
                          <p className="text-xs font-semibold text-[#1F2421] truncate">{b.name}</p>
                          <p className="text-[11px] text-[#5C6268] truncate">
                            {b.businessType} · {b.currency}
                          </p>
                        </div>
                        {b.id === business?.id && (
                          <Check className="w-3.5 h-3.5 text-[#4A5D44] shrink-0" />
                        )}
                      </button>
                    ))}
                  </div>
                  <div className="p-2 border-t border-[#E5E0D8] bg-[#FAF8F5]">
                    <button
                      type="button"
                      onClick={() => {
                        setBizMenuOpen(false);
                        setBizFormErr('');
                        setAddBizOpen(true);
                      }}
                      className="w-full inline-flex items-center justify-center gap-1.5 rounded-md border border-[#D8D2C8] bg-white px-3 py-1.5 text-xs font-medium text-[#4A5D44] hover:bg-[#F1F5EF] cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>Add Another Business</span>
                    </button>
                  </div>
                </div>
              )}

              <span className="text-[#D8D2C8]" aria-hidden="true">
                /
              </span>
              <span className="font-semibold text-[#1F2421] truncate">{activeNav.label}</span>
            </div>
          </div>

          {/* Zone 2: Tenant-Scoped Global Search */}
          <div className="relative hidden md:block flex-1 max-w-md">
            <Search className="w-3.5 h-3.5 text-[#8E9397] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="search"
              value={searchQuery}
              onFocus={() => {
                if (searchQuery.trim().length >= 2) setSearchOpen(true);
              }}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search customers, products, sales, invoices..."
              aria-label="Global workspace search"
              className="w-full rounded-md border border-[#E5E0D8] bg-[#FAF8F5] pl-8 pr-3 py-1.5 text-xs text-[#1F2421] placeholder:text-[#8E9397] focus:bg-white focus:border-[#4A5D44] focus:outline-none transition-colors"
            />
            {searchOpen && (
              <div className="absolute left-0 right-0 mt-1.5 bg-white border border-[#E5E0D8] rounded-lg shadow-lg overflow-hidden z-40">
                {searching ? (
                  <p className="px-4 py-3 text-xs text-[#5C6268]">Searching workspace...</p>
                ) : searchResults.length === 0 ? (
                  <p className="px-4 py-3 text-xs text-[#5C6268]">
                    No matching records for &ldquo;{searchQuery}&rdquo;.
                  </p>
                ) : (
                  <ul className="divide-y divide-[#F0ECE4] max-h-72 overflow-y-auto">
                    {searchResults.map((item) => (
                      <li key={`${item.type}-${item.id}`}>
                        <button
                          type="button"
                          onClick={() => {
                            setSearchOpen(false);
                            setSearchQuery('');
                            navigate(item.route);
                          }}
                          className="w-full px-4 py-2.5 text-left hover:bg-[#FAF8F5] flex items-center justify-between gap-3 cursor-pointer"
                        >
                          <div className="min-w-0">
                            <p className="text-xs font-medium text-[#1F2421] truncate">{item.title}</p>
                            <p className="text-[11px] text-[#5C6268] truncate">{item.subtitle}</p>
                          </div>
                          <span className="text-[11px] font-medium text-[#4A5D44] shrink-0">
                            {item.type}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>

          {/* Zone 3: Notifications Bell & User Account Menu */}
          <div className="flex items-center gap-2 sm:gap-3 shrink-0">
            {/* Notifications Dropdown */}
            <div className="relative">
              <button
                type="button"
                onClick={() => {
                  setNotifOpen((v) => !v);
                  setAccountOpen(false);
                }}
                aria-label="Open notifications"
                className="relative inline-flex items-center gap-1.5 rounded-md border border-[#E5E0D8] px-2.5 py-1.5 text-xs font-medium text-[#373D39] hover:bg-[#FAF8F5] transition-colors cursor-pointer"
              >
                <Bell className="w-3.5 h-3.5 text-[#5C6268]" />
                {unreadAlerts.length > 0 && (
                  <span className="font-mono text-[11px] font-semibold text-[#C45A28] tabular-nums">
                    {unreadAlerts.length}
                  </span>
                )}
              </button>

              {notifOpen && (
                <div className="absolute right-0 mt-1.5 w-80 bg-white border border-[#E5E0D8] rounded-lg shadow-lg overflow-hidden z-40">
                  <div className="px-4 py-3 border-b border-[#E5E0D8] flex items-center justify-between">
                    <p className="text-xs font-semibold text-[#1F2421]">
                      Unread Alerts ({unreadAlerts.length})
                    </p>
                    <Link
                      to="/app/notifications"
                      onClick={() => setNotifOpen(false)}
                      className="text-xs font-medium text-[#4A5D44] hover:underline"
                    >
                      Open Center
                    </Link>
                  </div>
                  {unreadAlerts.length === 0 ? (
                    <p className="px-4 py-6 text-xs text-[#5C6268] text-center">
                      No unread alerts at this time.
                    </p>
                  ) : (
                    <ul className="divide-y divide-[#F0ECE4] max-h-72 overflow-y-auto">
                      {unreadAlerts.slice(0, 6).map((alert) => (
                        <li key={alert.id} className="px-4 py-3 hover:bg-[#FAF8F5]">
                          <p className="text-xs font-medium text-[#1F2421]">{alert.title}</p>
                          <p className="mt-0.5 text-[11px] text-[#5C6268] leading-relaxed">
                            {alert.message}
                          </p>
                          <p className="mt-1 text-[10px] text-[#8E9397]">{formatDate(alert.created_at)}</p>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>

            {/* User Account Dropdown */}
            <div className="relative">
              <button
                type="button"
                onClick={() => {
                  setAccountOpen((v) => !v);
                  setNotifOpen(false);
                }}
                className="inline-flex items-center gap-2 rounded-md border border-[#E5E0D8] px-3 py-1.5 text-xs font-medium text-[#1F2421] hover:bg-[#FAF8F5] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <span className="max-w-[120px] sm:max-w-[160px] truncate">{user?.fullName}</span>
                <ChevronDown className="w-3.5 h-3.5 text-[#5C6268]" />
              </button>

              {accountOpen && (
                <div className="absolute right-0 mt-1.5 w-60 bg-white border border-[#E5E0D8] rounded-lg shadow-lg overflow-hidden z-40">
                  <div className="px-4 py-3 border-b border-[#E5E0D8]">
                    <p className="text-xs font-semibold text-[#1F2421] truncate">{user?.fullName}</p>
                    <p className="text-[11px] text-[#5C6268] truncate">{user?.email}</p>
                    <p className="mt-1 text-[11px] font-medium text-[#4A5D44]">
                      Role: {user?.role ? ROLE_LABELS[user.role] || user.role : ''}
                    </p>
                  </div>
                  <div className="py-1 text-xs">
                    <Link
                      to="/app/settings"
                      onClick={() => setAccountOpen(false)}
                      className="flex items-center gap-2 px-4 py-2 text-[#373D39] hover:bg-[#FAF8F5]"
                    >
                      <UserCheck className="w-3.5 h-3.5 text-[#5C6268]" />
                      <span>Security &amp; Settings</span>
                    </Link>
                    <Link
                      to="/portal"
                      onClick={() => setAccountOpen(false)}
                      className="flex items-center gap-2 px-4 py-2 text-[#373D39] hover:bg-[#FAF8F5]"
                    >
                      <ExternalLink className="w-3.5 h-3.5 text-[#5C6268]" />
                      <span>Customer Service Portal</span>
                    </Link>
                    {!business?.isDemo ? (
                      <button
                        type="button"
                        disabled={demoBusy}
                        onClick={handleEnterDemo}
                        className="w-full flex items-center gap-2 px-4 py-2 text-left text-[#373D39] hover:bg-[#FAF8F5] cursor-pointer"
                      >
                        <FlaskConical className="w-3.5 h-3.5 text-[#4A5D44]" />
                        <span>Explore Demo Workspace</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={demoBusy}
                        onClick={handleExitDemo}
                        className="w-full flex items-center gap-2 px-4 py-2 text-left text-[#4A5D44] font-medium hover:bg-[#FAF8F5] cursor-pointer"
                      >
                        <FlaskConical className="w-3.5 h-3.5" />
                        <span>Exit to Live Business</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={handleLogout}
                      className="w-full flex items-center gap-2 px-4 py-2 text-left text-[#373D39] hover:bg-[#FAF8F5] cursor-pointer"
                    >
                      <LogOut className="w-3.5 h-3.5 text-[#5C6268]" />
                      <span>Sign Out</span>
                    </button>
                    <button
                      type="button"
                      onClick={handleLogoutAll}
                      className="w-full flex items-center gap-2 px-4 py-2 text-left text-[#C45A28] hover:bg-[#FEF3EE] cursor-pointer border-t border-[#F0ECE4] mt-1 pt-2"
                    >
                      <LogOut className="w-3.5 h-3.5" />
                      <span>Sign Out All Devices</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </header>

        {/* Separated Demo Workspace Banner (Section 15) */}
        {business?.isDemo && (
          <div
            role="status"
            className="no-print bg-[#1F2421] text-[#FAF8F5] px-4 sm:px-6 lg:px-8 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs"
          >
            <div className="flex items-center gap-2 min-w-0">
              <FlaskConical className="w-4 h-4 text-[#E68A5C] shrink-0" />
              <p className="leading-snug">
                <span className="font-mono font-semibold text-[#E68A5C]">DEMO DATA</span>
                <span className="mx-2 text-[#5C6268]">·</span>
                <span>
                  Separated Sample Workspace — Never mixed into your real business records · Live SMS permanently disabled
                </span>
              </p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                disabled={demoBusy}
                onClick={handleResetDemo}
                className="inline-flex items-center gap-1.5 rounded-md border border-[#4A524D] px-2.5 py-1 text-xs font-medium text-[#FAF8F5] hover:bg-[#2F3631] cursor-pointer whitespace-nowrap"
              >
                <RotateCcw className="w-3 h-3" />
                <span>Reset Demo Data</span>
              </button>
              <button
                type="button"
                disabled={demoBusy}
                onClick={handleExitDemo}
                className="inline-flex items-center gap-1.5 rounded-md bg-[#C45A28] px-3 py-1 text-xs font-medium text-white hover:bg-[#A84A1E] cursor-pointer whitespace-nowrap"
              >
                <span>Exit to Live Business</span>
              </button>
            </div>
          </div>
        )}

        {/* Network Offline Recovery Banner (Section 16) */}
        {!isOnline && (
          <div
            role="alert"
            className="no-print bg-[#FEF3EE] border-b border-[#F5C2A8] px-4 sm:px-6 lg:px-8 py-2 text-xs text-[#9A3412] flex items-center justify-between gap-3"
          >
            <div className="flex items-center gap-2">
              <WifiOff className="w-3.5 h-3.5 shrink-0" />
              <span>
                You appear to be offline. Changes cannot be saved until your connection returns.
              </span>
            </div>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="font-medium underline whitespace-nowrap cursor-pointer"
            >
              Retry
            </button>
          </div>
        )}

        <main className="flex-1 px-4 sm:px-6 lg:px-8 py-6 lg:py-8 max-w-[1360px] w-full mx-auto">
          <Outlet />
        </main>
      </div>

      {/* Add Another Business Modal */}
      <Modal
        open={addBizOpen}
        onClose={() => setAddBizOpen(false)}
        title="Add Another Business"
        subtitle="Create a completely isolated business workspace under your existing Folio account."
      >
        <form onSubmit={handleCreateBusiness} className="space-y-4">
          {bizFormErr && (
            <p className="rounded-md border border-[#C45A28]/30 bg-[#FEF3EE] px-3 py-2 text-xs text-[#9A3E14]">
              {bizFormErr}
            </p>
          )}
          <div>
            <label className={labelClass}>Business Name *</label>
            <input
              type="text"
              required
              value={newBizName}
              onChange={(e) => setNewBizName(e.target.value)}
              placeholder="e.g. Hassan Mobile Care — Branch 2"
              className={inputClass}
            />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className={labelClass}>Business Mode</label>
              <select
                value={newBizMode}
                onChange={(e) => {
                  const m = e.target.value as BusinessMode;
                  setNewBizMode(m);
                  const found = BUSINESS_MODE_OPTIONS.find((opt) => opt.mode === m);
                  if (found) setNewBizType(found.label);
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
              <input
                type="text"
                required
                value={newBizType}
                onChange={(e) => setNewBizType(e.target.value)}
                className={inputClass}
              />
            </div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className={labelClass}>Country</label>
              <input
                type="text"
                required
                value={newBizCountry}
                onChange={(e) => setNewBizCountry(e.target.value)}
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>Currency</label>
              <input
                type="text"
                required
                value={newBizCurrency}
                onChange={(e) => setNewBizCurrency(e.target.value.toUpperCase())}
                className={`${inputClass} font-mono uppercase`}
              />
            </div>
            <div>
              <label className={labelClass}>GSTIN (optional)</label>
              <input
                type="text"
                value={newBizGstin}
                onChange={(e) => setNewBizGstin(e.target.value.toUpperCase())}
                className={`${inputClass} font-mono uppercase`}
              />
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-3 border-t border-[#E5E0D8]">
            <button type="button" onClick={() => setAddBizOpen(false)} className={secondaryBtnClass}>
              Cancel
            </button>
            <button type="submit" disabled={switchingBiz} className={primaryBtnClass}>
              {switchingBiz ? 'Creating...' : 'Create & Switch Workspace'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
