'use client';

import { Clock, TrendingUp } from 'lucide-react';
import { formatCurrency } from '@/lib/currency';

interface BentoVolumeCardProps {
  pipelineValue?: number;
  currency?: string;
}

export function BentoVolumeCard({
  pipelineValue = 0,
  currency = 'INR',
}: BentoVolumeCardProps) {
  return (
    <div className="bento-card-olive p-5.5 flex flex-col justify-between min-h-[155px] relative transition-all duration-200">
      <div className="flex items-center gap-2.5 z-10">
        <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-white/10 text-white">
          <Clock className="h-3.5 w-3.5" />
        </div>
        <span className="text-xs font-medium text-white/80">
          Total pipeline value
        </span>
      </div>

      <div className="my-2 z-10">
        <h3 className="text-3xl sm:text-4xl font-extrabold tracking-tight text-white tabular-nums leading-none">
          {formatCurrency(pipelineValue, currency)}
        </h3>
        <p className="text-xs font-medium text-white/70 mt-1.5 flex items-center gap-1.5">
          <TrendingUp className="h-3.5 w-3.5 text-primary" />
          <span>Active deal volume</span>
        </p>
      </div>
    </div>
  );
}
