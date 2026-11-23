'use client';

import { useState } from 'react';
import Link from 'next/link';
import { Bell, Sparkles, ArrowUpRight, CheckCircle2 } from 'lucide-react';
import type { Profile, Account } from '@/types';
import type { MetricsBundle } from '@/lib/dashboard/types';

interface BentoHeroEngineProps {
  profile: { full_name?: string | null; email?: string | null; avatar_url?: string | null } | null;
  account: { id?: string; name?: string | null } | null;
  metrics: MetricsBundle | null;
  roleLabel: string;
}

export function BentoHeroEngine({
  profile,
  account,
  metrics,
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

  // Deal goal progress (dynamic based on real open deals)
  const openDealsCount = metrics?.openDealsCount ?? 0;
  const targetProgress = openDealsCount > 0 ? Math.min(100, Math.max(10, openDealsCount * 12)) : 0;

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
          <span className="h-2 w-2 rounded-full bg-[#0D120D]" />
          WhatsApp Engine Active
        </p>

        {/* Progress Track & Percentage */}
        <div className="mt-5 space-y-1.5">
          <div className="flex items-center justify-between text-xs font-bold text-[#0D120D]">
            <span>Pipeline progress</span>
            <span className="tabular-nums font-bold">{targetProgress}%</span>
          </div>
          <div className="h-2 w-full rounded-full bg-black/15 overflow-hidden">
            <div
              className="h-full rounded-full bg-[#0D120D] transition-all duration-500 ease-out"
              style={{ width: `${targetProgress}%` }}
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
            <option value="Revenue Overview">Revenue Overview</option>
            <option value="WhatsApp Conversations">WhatsApp Conversations</option>
            <option value="Lead Conversion Funnel">Lead Conversion Funnel</option>
            <option value="Response SLA Breakdown">Response SLA Breakdown</option>
          </select>
          <div className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[#0D120D]/60 text-xs">
            ▼
          </div>
        </div>

        <Link
          href="/inbox"
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#0D120D] text-[#D7FA00] hover:bg-black transition-colors"
          title="Jump to Conversations"
        >
          <ArrowUpRight className="h-4.5 w-4.5" />
        </Link>
      </div>
    </div>
  );
}
