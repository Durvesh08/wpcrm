'use client';

import Link from 'next/link';
import { Plus, GitBranch, ArrowRight } from 'lucide-react';
import type { PipelineDonutData } from '@/lib/dashboard/types';

interface BentoPipelineRoadmapProps {
  pipeline: PipelineDonutData | null;
}

export function BentoPipelineRoadmap({ pipeline }: BentoPipelineRoadmapProps) {
  const totalDeals =
    pipeline?.stages.reduce((sum, s) => sum + s.dealCount, 0) ?? 0;

  // Real database stages sorted by deal count or natural order
  const realStages = pipeline?.stages ?? [];

  return (
    <div className="bento-card-white p-6 sm:p-7 flex flex-col justify-between min-h-[300px] relative overflow-hidden transition-all duration-300">
      {/* Header: Title & "+ Add deal" Pill CTA */}
      <div className="flex items-center justify-between gap-3">
        <div>
          <h2 className="text-xl sm:text-2xl font-extrabold tracking-[-0.03em] text-foreground leading-tight">
            Pipeline Roadmap
          </h2>
          <p className="text-xs text-muted-foreground mt-0.5">
            {totalDeals > 0
              ? `${totalDeals} active deal${totalDeals === 1 ? '' : 's'} across ${realStages.length} stage${realStages.length === 1 ? '' : 's'}`
              : 'Real stage velocity & live pipeline status'}
          </p>
        </div>

        <Link
          href="/pipelines"
          className="rounded-lg bg-foreground text-background hover:opacity-90 px-3.5 py-1.5 text-xs font-semibold flex items-center gap-1.5 transition-opacity"
        >
          <Plus className="h-3.5 w-3.5" />
          <span>Add deal</span>
        </Link>
      </div>

      {/* Center: Stage Bars */}
      <div className="my-5 relative">
        {totalDeals === 0 ? (
          <div className="rounded-xl border border-border/60 p-6 text-center bg-muted/20 flex flex-col items-center justify-center">
            <GitBranch className="h-6 w-6 text-muted-foreground mb-2" />
            <p className="text-xs font-semibold text-foreground">No active deals in pipeline</p>
            <p className="text-xs text-muted-foreground mt-0.5">
              Move leads through stages by creating your first deal.
            </p>
            <Link
              href="/pipelines"
              className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-primary text-primary-foreground px-3 py-1.5 text-xs font-semibold hover:opacity-95 transition-opacity"
            >
              <Plus className="h-3.5 w-3.5" /> Create deal
            </Link>
          </div>
        ) : (
          <div className="space-y-3">
            {realStages.map((stage) => {
              const pct = totalDeals > 0 ? Math.round((stage.dealCount / totalDeals) * 100) : 0;
              const fillWidth = Math.max(8, pct);

              return (
                <div key={stage.id} className="space-y-1.5">
                  <div className="flex items-center justify-between text-xs font-medium text-foreground">
                    <span className="flex items-center gap-1.5">
                      <span
                        className="h-2 w-2 rounded-full shrink-0"
                        style={{ backgroundColor: stage.color || '#D7FA00' }}
                      />
                      <span className="truncate">{stage.name}</span>
                    </span>
                    <span className="text-muted-foreground text-xs tabular-nums">
                      {stage.dealCount} deal{stage.dealCount === 1 ? '' : 's'} ({pct}%)
                    </span>
                  </div>
                  <div className="relative h-2 w-full rounded-full bg-muted overflow-hidden">
                    <div
                      className="h-full rounded-full transition-all duration-500"
                      style={{
                        width: `${fillWidth}%`,
                        backgroundColor: stage.color || '#D7FA00',
                      }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Bottom Summary Link */}
      <div className="pt-2 border-t border-border/40 flex items-center justify-between">
        <span className="text-xs text-muted-foreground font-medium">
          Automated deal stage tracking
        </span>
        <Link
          href="/pipelines"
          className="inline-flex items-center gap-1 text-xs font-bold text-primary hover:underline"
        >
          Open Kanban Board <ArrowRight className="h-3.5 w-3.5" />
        </Link>
      </div>
    </div>
  );
}
