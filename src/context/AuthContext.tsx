import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { apiRequest, clearStoredToken, getStoredToken, setStoredToken } from '../lib/api';
import type { AuthUser, BusinessProfile } from '../lib/types';

interface AuthContextValue {
  user: AuthUser | null;
  business: BusinessProfile | null;
  loading: boolean;
  isAuthenticated: boolean;
  refreshSession: () => Promise<void>;
  setAuthenticatedSession: (payload: {
    token: string;
    rememberMe: boolean;
    user: AuthUser;
    business: BusinessProfile;
  }) => void;
  logout: () => Promise<void>;
  logoutAll: () => Promise<void>;
  hasPermission: (permission: string) => boolean;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [business, setBusiness] = useState<BusinessProfile | null>(null);
  const [loading, setLoading] = useState(true);

  const refreshSession = useCallback(async () => {
    try {
      const data = await apiRequest<{ user: AuthUser; business: BusinessProfile }>('/api/auth/me');
      setUser(data.user);
      setBusiness(data.business);
    } catch {
      if (getStoredToken()) {
        clearStoredToken();
      }
      setUser(null);
      setBusiness(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshSession();
  }, [refreshSession]);

  const setAuthenticatedSession = useCallback(
    (payload: {
      token: string;
      rememberMe: boolean;
      user: AuthUser;
      business: BusinessProfile;
    }) => {
      setStoredToken(payload.token, payload.rememberMe);
      setUser(payload.user);
      setBusiness(payload.business);
    },
    []
  );

  const logout = useCallback(async () => {
    try {
      await apiRequest('/api/auth/logout', { method: 'POST' });
    } catch {
      // Proceed with local cleanup even if session already expired
    } finally {
      clearStoredToken();
      setUser(null);
      setBusiness(null);
    }
  }, []);

  const logoutAll = useCallback(async () => {
    try {
      await apiRequest('/api/auth/logout-all', { method: 'POST' });
    } finally {
      clearStoredToken();
      setUser(null);
      setBusiness(null);
    }
  }, []);

  const hasPermission = useCallback(
    (permission: string) => {
      if (!user) return false;
      return user.permissions.includes(permission);
    },
    [user]
  );

  return (
    <AuthContext.Provider
      value={{
        user,
        business,
        loading,
        isAuthenticated: Boolean(user && business),
        refreshSession,
        setAuthenticatedSession,
        logout,
        logoutAll,
        hasPermission,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
