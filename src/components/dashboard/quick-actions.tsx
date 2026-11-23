'use client';

import Link from 'next/link';
import { UserPlus, BriefcaseBusiness, RadioTower, WandSparkles, ArrowUpRight } from 'lucide-react';
import type { ComponentType } from 'react';

interface Action {
  label: string;
  sublabel: string;
  href: string;
  icon: ComponentType<{ className?: string }>;
}

const ACTIONS: Action[] = [
  {
    label: 'New Contact',
    sublabel: 'Add to directory',
    href: '/contacts',
    icon: UserPlus,
  },
  {
    label: 'New Deal',
    sublabel: 'Pipeline stage',
    href: '/pipelines',
    icon: BriefcaseBusiness,
  },
  {
    label: 'New Broadcast',
    sublabel: 'Campaign dispatch',
    href: '/broadcasts/new',
    icon: RadioTower,
  },
  {
    label: 'New Automation',
    sublabel: 'Workflow triggers',
    href: '/automations/new',
    icon: WandSparkles,
  },
];

export function QuickActions() {
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-2 xl:grid-cols-4">
      {ACTIONS.map((a) => {
        const Icon = a.icon;
        return (
          <Link
            key={a.href}
            href={a.href}
            className="group relative flex items-center justify-between rounded-xl border border-border/70 bg-card/60 hover:bg-card p-3.5 transition-all duration-150 hover:border-border"
          >
            <div className="flex items-center gap-3 min-w-0">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-muted text-foreground transition-colors group-hover:text-primary">
                <Icon className="h-4.5 w-4.5" />
              </div>
              <div className="min-w-0 flex-1">
                <p className="truncate text-xs sm:text-sm font-semibold text-foreground group-hover:text-primary transition-colors">
                  {a.label}
                </p>
                <p className="truncate text-xs text-muted-foreground mt-0.5 font-normal">
                  {a.sublabel}
                </p>
              </div>
            </div>
            <ArrowUpRight className="h-4 w-4 text-muted-foreground transition-transform duration-150 group-hover:text-foreground group-hover:translate-x-0.5 group-hover:-translate-y-0.5 shrink-0 ml-1" />
          </Link>
        );
      })}
    </div>
  );
}
