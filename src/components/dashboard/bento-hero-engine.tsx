'use client';

import { useState } from 'react';
import Link from 'next/link';
import { Bell, ArrowUpRight } from 'lucide-react';
import type { DashboardHealthSummary, MetricsBundle } from '@/lib/dashboard/types';

interface BentoHeroEngineProps {
  profile: { full_name?: string | null; email?: string | null; avatar_url?: string | null } | null;
  account: { id?: string; name?: string | null } | null;
  metrics: MetricsBundle | null;
  health?: DashboardHealthSummary | null;
  roleLabel: string;
}

export function BentoHeroEngine({
  profile,
  account,
  metrics,
  health,
  roleLabel,
}: BentoHeroEngineProps) {
  const [selectedReport, setSelectedReport] = useState('/pipelines');

  const fullName = profile?.full_name || 'Revenue Lead';
  const initials = fullName
    .split(' ')
    .map((n) => n[0])
    .slice(0, 2)
    .join('')
    .toUpperCase() || 'WP';

  const openDealsCount = metrics?.openDealsCount ?? 0;
  const wonDealsCount = metrics?.wonDealsCount ?? 0;
  const totalTrackedDeals = openDealsCount + wonDealsCount;
  const winRateProgress =
    totalTrackedDeals > 0
      ? Math.round((wonDealsCount / totalTrackedDeals) * 100)
      : 0;
  const waConnected = health ? health.whatsappConnected : null;

  return (
    <div className="bento-card-lime p-6 sm:p-7 flex flex-col justify-between relative overflow-hidden min-h-[340px] group transition-all duration-300">
      {/* Top Header: User Profile Capsule & Floating Actions */}
      <div className="flex items-center justify-between gap-3 z-10">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#0D120D] text-xs font-bold text-white">
            {initials}
          </div>
          <div className="min-w-0">
            <h4 className="text-sm font-bold text-[#0D120D] leading-tight truncate">
              {fullName}
            </h4>
            <p className="text-xs font-medium text-[#0D120D]/75">
              {roleLabel} • {account?.name ?? 'Workspace'}
            </p>
          </div>
        </div>

        {/* Action buttons */}
        <div className="flex items-center gap-2">
          <Link
            href="/notifications"
            className="flex h-9 w-9 items-center justify-center rounded-xl bg-white/80 hover:bg-white text-[#0D120D] transition-colors"
            title="Notifications"
          >
            <Bell className="h-4 w-4" />
          </Link>
          <Link
            href="/settings"
            className="flex h-9 w-9 items-center justify-center rounded-xl bg-white/80 hover:bg-white text-[#0D120D] transition-colors text-xs font-bold"
            title="Settings"
          >
            ⓘ
          </Link>
        </div>
      </div>

      {/* Center Display: Workspace Title & Status */}
      <div className="my-5 z-10">
        <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight text-[#0D120D] leading-tight">
          {account?.name ? `${account.name} Metrics` : 'Overview'}
        </h1>
        <p className="text-xs font-medium text-[#0D120D]/75 mt-1 flex items-center gap-1.5">
          <span
            className={`h-2 w-2 rounded-full ${
              waConnected === false ? 'bg-amber-700' : 'bg-[#0D120D]'
            }`}
          />
          {waConnected === false
            ? 'WhatsApp Disconnected — Connect in Settings'
            : health?.whatsappVerifiedName
              ? `WhatsApp Connected (${health.whatsappVerifiedName})`
              : waConnected === true
                ? 'WhatsApp Engine Connected'
                : 'Workspace Metrics'}
        </p>

        {/* Real Win-Rate Track */}
        <div className="mt-5 space-y-1.5">
          <div className="flex items-center justify-between text-xs font-bold text-[#0D120D]">
            <span>
              Deal win rate ({wonDealsCount}/{totalTrackedDeals || 0} won)
            </span>
            <span className="tabular-nums font-bold">{winRateProgress}%</span>
          </div>
          <div className="h-2 w-full rounded-full bg-black/15 overflow-hidden">
            <div
              className="h-full rounded-full bg-[#0D120D] transition-all duration-500 ease-out"
              style={{ width: `${winRateProgress}%` }}
            />
          </div>
        </div>
      </div>

      {/* Bottom Row: Selector & Action Arrow */}
      <div className="flex items-center gap-2 z-10 pt-2">
        <div className="relative flex-1">
          <select
            value={selectedReport}
            onChange={(e) => setSelectedReport(e.target.value)}
            className="w-full h-10 rounded-xl bg-white/90 hover:bg-white text-[#0D120D] text-xs font-semibold pl-3.5 pr-8 appearance-none border border-black/5 cursor-pointer focus:outline-none transition-colors"
          >
            <option value="/pipelines">Revenue Pipeline</option>
            <option value="/inbox">WhatsApp Conversations</option>
            <option value="/contacts">Contacts & Leads</option>
            <option value="/calendar">Calendar & Follow-ups</option>
          </select>
          <div className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[#0D120D]/60 text-xs">
            ▼
          </div>
        </div>

        <Link
          href={selectedReport}
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#0D120D] text-[#D7FA00] hover:bg-black transition-colors"
          title="Open selected workspace view"
        >
          <ArrowUpRight className="h-4.5 w-4.5" />
        </Link>
      </div>
    </div>
  );
}
