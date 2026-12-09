'use client';

import React, { useEffect, useState } from 'react';
import { ZovaixMotionLogo } from '@/components/ui/zovaix-motion-logo';

const STORAGE_KEY = 'zovaix_dashboard_entrance_played';

export function DashboardEntranceLoader() {
  const [visible, setVisible] = useState(false);
  const [fading, setFading] = useState(false);

  useEffect(() => {
    // Only play once per browser session
    let cancelled = false;
    let fadeTimer: ReturnType<typeof setTimeout> | undefined;
    let removeTimer: ReturnType<typeof setTimeout> | undefined;

    try {
      const alreadyPlayed = sessionStorage.getItem(STORAGE_KEY);
      if (alreadyPlayed) {
        return;
      }

      queueMicrotask(() => {
        if (!cancelled) setVisible(true);
      });

      // Ribbon reveal takes ~1.8s. Start smooth fade at 2.1s
      fadeTimer = setTimeout(() => {
        setFading(true);
      }, 2100);

      // Unmount from DOM after fade completes
      removeTimer = setTimeout(() => {
        setVisible(false);
        try {
          sessionStorage.setItem(STORAGE_KEY, 'true');
        } catch {
          // ignore storage errors
        }
      }, 2800);

      return () => {
        cancelled = true;
        if (fadeTimer) clearTimeout(fadeTimer);
        if (removeTimer) clearTimeout(removeTimer);
      };
    } catch {
      return undefined;
    }
  }, []);

  if (!visible) return null;

  return (
    <div
      className={`fixed inset-0 z-[999] flex flex-col items-center justify-center bg-[#070B0E] transition-opacity duration-700 ease-in-out ${
        fading ? 'opacity-0 pointer-events-none' : 'opacity-100'
      }`}
      aria-live="polite"
      aria-label="Loading workspace"
    >
      <div className="relative flex flex-col items-center gap-5">
        <div className="relative w-36 sm:w-44 h-auto">
          <ZovaixMotionLogo mode="once" className="w-full h-auto" />
        </div>

        <div className="flex flex-col items-center gap-1 text-center">
          <h2 className="text-white text-sm font-semibold tracking-tight">
            ZOVAIX
          </h2>
          <p className="text-white/50 text-xs font-normal">
            Loading workspace
          </p>
        </div>
      </div>
    </div>
  );
}
