import type { ReactNode } from 'react';
import { LogOut, RefreshCw, Search, Package } from 'lucide-react';
import { useState } from 'react';
import type { PortalUser } from '../types/portal';
import { ROLE_LABELS } from '../auth/roles';
import './PortalLayout.css';

export interface PortalNavTab<T extends string> {
  key: T;
  label: string;
  count: number;
  icon: ReactNode;
}

export interface PortalKpiCard {
  label: string;
  value: string | number;
  hint?: string;
  icon: ReactNode;
  tone?: 'blue' | 'amber' | 'green' | 'red';
}

interface PortalLayoutProps<T extends string> {
  portalLabel: string;
  navHeading: string;
  tabs: PortalNavTab<T>[];
  activeTab: T;
  onTabChange: (key: T) => void;
  noteTitle: string;
  noteBody: string;
  kicker: string;
  title: string;
  subtitle: string;
  searchPlaceholder: string;
  searchValue: string;
  onSearchChange: (val: string) => void;
  onRefresh: () => void;
  loading: boolean;
  kpis: PortalKpiCard[];
  user: PortalUser | null;
  onLogout: () => void;
  children: ReactNode;
}

export function PortalProductCell({
  name,
  subtitle,
  imageUrl,
}: {
  name: string;
  subtitle?: string;
  imageUrl?: string | null;
}) {
  const [failed, setFailed] = useState(false);
  return (
    <div className="pl-product">
      {imageUrl && !failed ? (
        <img
          src={imageUrl}
          alt=""
          className="pl-product-img"
          onError={() => setFailed(true)}
        />
      ) : (
        <div className="pl-product-fallback" aria-hidden="true">
          <Package size={16} />
        </div>
      )}
      <div>
        <p className="pl-product-name">{name}</p>
        {subtitle && <p className="pl-product-sub">{subtitle}</p>}
      </div>
    </div>
  );
}

export function PortalLayout<T extends string>({
  portalLabel,
  navHeading,
  tabs,
  activeTab,
  onTabChange,
  noteTitle,
  noteBody,
  kicker,
  title,
  subtitle,
  searchPlaceholder,
  searchValue,
  onSearchChange,
  onRefresh,
  loading,
  kpis,
  user,
  onLogout,
  children,
}: PortalLayoutProps<T>) {
  const displayName = user?.name || user?.email?.split('@')[0] || portalLabel;
  const initial = displayName.charAt(0).toUpperCase();

  return (
    <div className="pl-shell">
      <aside className="pl-sidebar" aria-label={`${portalLabel} navigation`}>
        <div className="pl-brand">
          <img src="/sns-square-logo.png" alt="SNS Square" className="pl-logo" />
          <div>
            <p className="pl-brand-name">SNS Square</p>
            <p className="pl-brand-sub">{portalLabel}</p>
          </div>
        </div>

        <p className="pl-nav-label">{navHeading}</p>
        <div className="pl-tabs" role="tablist" aria-orientation="vertical">
          {tabs.map((tab) => (
            <button
              key={tab.key}
              type="button"
              role="tab"
              aria-selected={activeTab === tab.key}
              className="pl-tab"
              onClick={() => onTabChange(tab.key)}
            >
              {tab.icon}
              <span>{tab.label}</span>
              <span className="pl-tab-count">{tab.count}</span>
            </button>
          ))}
        </div>

        <div className="pl-sidebar-note">
          <p className="pl-note-title">{noteTitle}</p>
          <p>{noteBody}</p>
        </div>

        <div className="pl-user-card">
          <div className="pl-avatar" aria-hidden="true">{initial}</div>
          <div className="pl-user-meta">
            <p className="pl-user-name">{displayName}</p>
            <p className="pl-email">{user?.email}</p>
            <span className="pl-role-badge">{user ? ROLE_LABELS[user.role] : portalLabel}</span>
          </div>
          <button type="button" className="pl-logout-btn" onClick={onLogout}>
            <LogOut size={14} />
            Logout
          </button>
        </div>
      </aside>

      <div className="pl-body">
        <main className="pl-main">
          <header className="pl-page-head">
            <div>
              <p className="pl-kicker">{kicker}</p>
              <h1 className="pl-title">{title}</h1>
              <p className="pl-subtitle">{subtitle}</p>
            </div>
            <div className="pl-toolbar">
              <label className="pl-search-wrap">
                <Search size={16} />
                <span className="sr-only">{searchPlaceholder}</span>
                <input
                  type="search"
                  className="pl-search-input"
                  placeholder={searchPlaceholder}
                  value={searchValue}
                  onChange={(e) => onSearchChange(e.target.value)}
                />
              </label>
              <button
                type="button"
                className="pl-refresh-btn"
                onClick={onRefresh}
                disabled={loading}
              >
                <RefreshCw size={14} />
                Refresh
              </button>
            </div>
          </header>

          <section className="pl-kpi-grid" aria-label="Queue summary">
            {kpis.map((kpi) => {
              const toneClass =
                kpi.tone === 'amber'
                  ? 'pl-kpi-icon pl-kpi-icon-amber'
                  : kpi.tone === 'green'
                    ? 'pl-kpi-icon pl-kpi-icon-green'
                    : kpi.tone === 'red'
                      ? 'pl-kpi-icon pl-kpi-icon-red'
                      : 'pl-kpi-icon';
              return (
                <div key={kpi.label} className="pl-kpi-card">
                  <div>
                    <div className="pl-kpi-label">{kpi.label}</div>
                    <div className="pl-kpi-value">{kpi.value}</div>
                    {kpi.hint && <div className="pl-kpi-hint">{kpi.hint}</div>}
                  </div>
                  <div className={toneClass} aria-hidden="true">
                    {kpi.icon}
                  </div>
                </div>
              );
            })}
          </section>

          {children}
        </main>
      </div>
    </div>
  );
}
