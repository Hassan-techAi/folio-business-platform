import React, { Suspense, lazy } from 'react';
import { BrowserRouter, Link, Navigate, Route, Routes } from 'react-router-dom';
import { AuthProvider, useAuth } from './context/AuthContext';
import { AuthPage } from './pages/AuthPage';
import { WorkspaceLayout } from './components/WorkspaceLayout';
import { ErrorBoundary } from './components/ErrorBoundary';
import { FolioLogo } from './components/FolioLogo';
import { secondaryBtnClass } from './components/ui';

// Lazy-loaded department routes for faster initial load (Section 16)
const OverviewPage = lazy(() =>
  import('./pages/departments/OverviewPage').then((m) => ({ default: m.OverviewPage }))
);
const SalesPage = lazy(() =>
  import('./pages/departments/SalesPage').then((m) => ({ default: m.SalesPage }))
);
const CustomersPage = lazy(() =>
  import('./pages/departments/CustomersPage').then((m) => ({ default: m.CustomersPage }))
);
const FinancePage = lazy(() =>
  import('./pages/departments/FinancePage').then((m) => ({ default: m.FinancePage }))
);
const InventoryPage = lazy(() =>
  import('./pages/departments/InventoryPage').then((m) => ({ default: m.InventoryPage }))
);
const BillingPage = lazy(() =>
  import('./pages/departments/BillingPage').then((m) => ({ default: m.BillingPage }))
);
const AnalyticsPage = lazy(() =>
  import('./pages/departments/AnalyticsPage').then((m) => ({ default: m.AnalyticsPage }))
);
const ReportsPage = lazy(() =>
  import('./pages/departments/ReportsPage').then((m) => ({ default: m.ReportsPage }))
);
const ImportsPage = lazy(() =>
  import('./pages/departments/ImportsPage').then((m) => ({ default: m.ImportsPage }))
);
const NotificationsPage = lazy(() =>
  import('./pages/departments/NotificationsPage').then((m) => ({ default: m.NotificationsPage }))
);
const SettingsPage = lazy(() =>
  import('./pages/departments/SettingsPage').then((m) => ({ default: m.SettingsPage }))
);
const MobileInventoryPage = lazy(() =>
  import('./pages/departments/MobileInventoryPage').then((m) => ({ default: m.MobileInventoryPage }))
);
const MobilePosPage = lazy(() =>
  import('./pages/departments/MobilePosPage').then((m) => ({ default: m.MobilePosPage }))
);
const PurchasesSuppliersPage = lazy(() =>
  import('./pages/departments/PurchasesSuppliersPage').then((m) => ({ default: m.PurchasesSuppliersPage }))
);
const MobileRepairsPage = lazy(() =>
  import('./pages/departments/MobileRepairsPage').then((m) => ({ default: m.MobileRepairsPage }))
);
const AppointmentsPage = lazy(() =>
  import('./pages/departments/AppointmentsPage').then((m) => ({ default: m.AppointmentsPage }))
);
const AssistantPage = lazy(() =>
  import('./pages/departments/AssistantPage').then((m) => ({ default: m.AssistantPage }))
);
const CustomerPortalPage = lazy(() =>
  import('./pages/CustomerPortalPage').then((m) => ({ default: m.CustomerPortalPage }))
);

function RouteLoadingFallback() {
  return (
    <div className="bg-white border border-[#E5E0D8] rounded-lg p-8 flex flex-col items-center justify-center gap-3 text-center">
      <FolioLogo size="sm" />
      <p className="text-xs text-[#5C6268]">Loading department workspace...</p>
    </div>
  );
}

function ProtectedWorkspace({ children }: { children: React.ReactNode }) {
  const { isAuthenticated, loading } = useAuth();

  if (loading) {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center gap-3 bg-[#FAF8F5] px-4 text-center">
        <FolioLogo size="lg" />
        <p className="text-xs font-medium text-[#5C6268]">Verifying session...</p>
        <p className="text-[11px] text-[#8E9397]">See clearly. Decide better.</p>
      </div>
    );
  }

  if (!isAuthenticated) {
    return <Navigate to="/login" replace />;
  }

  return <>{children}</>;
}

function PermissionGate({
  permission,
  children,
}: {
  permission: string;
  children: React.ReactNode;
}) {
  const { hasPermission } = useAuth();
  if (!hasPermission(permission)) {
    return (
      <div className="bg-white border border-[#E5E0D8] rounded-xl p-8 max-w-lg mx-auto text-center space-y-3">
        <h2 className="font-display text-lg font-semibold text-[#1F2421]">Access Restricted</h2>
        <p className="text-sm text-[#5C6268] leading-relaxed">
          Your current role does not include permission to view this department. Ask your Business
          Owner to grant access under Security &amp; Settings → Team &amp; Roles.
        </p>
        <div className="pt-2">
          <Link to="/app/overview" className={secondaryBtnClass}>
            Return to Overview
          </Link>
        </div>
      </div>
    );
  }
  return <>{children}</>;
}

function PublicAuthRoute() {
  const { isAuthenticated, loading } = useAuth();

  if (loading) {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center gap-3 bg-[#FAF8F5] px-4 text-center">
        <FolioLogo size="lg" />
        <p className="text-xs font-medium text-[#5C6268]">Loading Folio...</p>
        <p className="text-[11px] text-[#8E9397]">See clearly. Decide better.</p>
      </div>
    );
  }

  if (isAuthenticated) {
    return <Navigate to="/app/overview" replace />;
  }

  return <AuthPage />;
}

export default function App() {
  return (
    <ErrorBoundary fallbackTitle="Folio encountered an unexpected error">
      <AuthProvider>
        <BrowserRouter>
          <Routes>
            <Route path="/login" element={<PublicAuthRoute />} />
            <Route path="/reset-password" element={<AuthPage initialMode="reset" />} />
            <Route
              path="/portal"
              element={
                <ErrorBoundary fallbackTitle="Service Portal Error">
                  <Suspense fallback={<RouteLoadingFallback />}>
                    <CustomerPortalPage />
                  </Suspense>
                </ErrorBoundary>
              }
            />
            <Route
              path="/portal/:slug"
              element={
                <ErrorBoundary fallbackTitle="Service Portal Error">
                  <Suspense fallback={<RouteLoadingFallback />}>
                    <CustomerPortalPage />
                  </Suspense>
                </ErrorBoundary>
              }
            />
            <Route path="/" element={<Navigate to="/login" replace />} />

            <Route
              path="/app"
              element={
                <ProtectedWorkspace>
                  <WorkspaceLayout />
                </ProtectedWorkspace>
              }
            >
              <Route index element={<Navigate to="/app/overview" replace />} />
              <Route
                path="overview"
                element={
                  <ErrorBoundary>
                    <Suspense fallback={<RouteLoadingFallback />}>
                      <OverviewPage />
                    </Suspense>
                  </ErrorBoundary>
                }
              />
              <Route
                path="mobile-pos"
                element={
                  <ErrorBoundary>
                    <PermissionGate permission="manage_sales">
                      <Suspense fallback={<RouteLoadingFallback />}>
                        <MobilePosPage />
                      </Suspense>
                    </PermissionGate>
                  </ErrorBoundary>
                }
              />
              <Route
                path="mobile-inventory"
                element={
                  <ErrorBoundary>
                    <PermissionGate permission="manage_inventory">
                      <Suspense fallback={<RouteLoadingFallback />}>
                        <MobileInventoryPage />
                      </Suspense>
                    </PermissionGate>
                  </ErrorBoundary>
                }
              />
              <Route
                path="purchases"
                element={
                  <ErrorBoundary>
                    <PermissionGate permission="manage_purchases">
                      <Suspense fallback={<RouteLoadingFallback />}>
                        <PurchasesSuppliersPage />
                      </Suspense>
                    </PermissionGate>
                  </ErrorBoundary>
                }
              />
              <Route
                path="repairs"
                element={
                  <ErrorBoundary>
                    <PermissionGate permission="manage_repairs">
                      <Suspense fallback={<RouteLoadingFallback />}>
                        <MobileRepairsPage />
                      </Suspense>
                    </PermissionGate>
                  </ErrorBoundary>
                }
              />
              <Route
                path="appointments"
                element={
                  <ErrorBoundary>
                    <PermissionGate permission="manage_repairs">
                      <Suspense fallback={<RouteLoadingFallback />}>
                        <AppointmentsPage />
                      </Suspense>
                    </PermissionGate>
                  </ErrorBoundary>
                }
              />
              <Route
                path="assistant"
                element={
                  <ErrorBoundary>
                    <PermissionGate permission="view_analytics">
                      <Suspense fallback={<RouteLoadingFallback />}>
                        <AssistantPage />
                      </Suspense>
                    </PermissionGate>
                  </ErrorBoundary>
                }
              />
              <Route
                path="sales"
                element={
                  <ErrorBoundary>
                    <PermissionGate permission="manage_sales">
                      <Suspense fallback={<RouteLoadingFallback />}>
                        <SalesPage />
                      </Suspense>
                    </PermissionGate>
                  </ErrorBoundary>
                }
              />
              <Route
                path="customers"
                element={
                  <ErrorBoundary>
                    <PermissionGate permission="view_customers">
                      <Suspense fallback={<RouteLoadingFallback />}>
                        <CustomersPage />
                      </Suspense>
                    </PermissionGate>
                  </ErrorBoundary>
                }
              />
              <Route
                path="finance"
                element={
                  <ErrorBoundary>
                    <PermissionGate permission="view_finance">
                      <Suspense fallback={<RouteLoadingFallback />}>
                        <FinancePage />
                      </Suspense>
                    </PermissionGate>
                  </ErrorBoundary>
                }
              />
              <Route
                path="inventory"
                element={
                  <ErrorBoundary>
                    <PermissionGate permission="manage_inventory">
                      <Suspense fallback={<RouteLoadingFallback />}>
                        <InventoryPage />
                      </Suspense>
                    </PermissionGate>
                  </ErrorBoundary>
                }
              />
              <Route
                path="billing"
                element={
                  <ErrorBoundary>
                    <PermissionGate permission="manage_billing">
                      <Suspense fallback={<RouteLoadingFallback />}>
                        <BillingPage />
                      </Suspense>
                    </PermissionGate>
                  </ErrorBoundary>
                }
              />
              <Route
                path="analytics"
                element={
                  <ErrorBoundary>
                    <PermissionGate permission="view_analytics">
                      <Suspense fallback={<RouteLoadingFallback />}>
                        <AnalyticsPage />
                      </Suspense>
                    </PermissionGate>
                  </ErrorBoundary>
                }
              />
              <Route
                path="reports"
                element={
                  <ErrorBoundary>
                    <PermissionGate permission="export_reports">
                      <Suspense fallback={<RouteLoadingFallback />}>
                        <ReportsPage />
                      </Suspense>
                    </PermissionGate>
                  </ErrorBoundary>
                }
              />
              <Route
                path="imports"
                element={
                  <ErrorBoundary>
                    <PermissionGate permission="manage_imports">
                      <Suspense fallback={<RouteLoadingFallback />}>
                        <ImportsPage />
                      </Suspense>
                    </PermissionGate>
                  </ErrorBoundary>
                }
              />
              <Route
                path="notifications"
                element={
                  <ErrorBoundary>
                    <Suspense fallback={<RouteLoadingFallback />}>
                      <NotificationsPage />
                    </Suspense>
                  </ErrorBoundary>
                }
              />
              <Route
                path="settings"
                element={
                  <ErrorBoundary>
                    <Suspense fallback={<RouteLoadingFallback />}>
                      <SettingsPage />
                    </Suspense>
                  </ErrorBoundary>
                }
              />
            </Route>

            <Route path="*" element={<Navigate to="/login" replace />} />
          </Routes>
        </BrowserRouter>
      </AuthProvider>
    </ErrorBoundary>
  );
}
