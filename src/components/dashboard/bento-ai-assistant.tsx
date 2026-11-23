'use client';

import Link from 'next/link';
import { ArrowUpRight, Bot } from 'lucide-react';

export function BentoAiAssistant() {
  return (
    <Link
      href="/agents"
      className="bento-card-white p-5 flex items-center justify-between min-h-[155px] relative group cursor-pointer transition-all duration-200 hover:border-foreground/20"
    >
      <div className="flex flex-col justify-between h-full z-10">
        <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-primary/10 text-primary border border-primary/20 transition-colors group-hover:bg-primary group-hover:text-primary-foreground">
          <Bot className="h-4.5 w-4.5" />
        </div>

        <div className="mt-4">
          <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
            <span>Autonomous agents</span>
          </div>
          <h4 className="text-base font-bold tracking-tight text-foreground leading-tight mt-0.5">
            AI Assistant
          </h4>
        </div>
      </div>

      <div className="flex items-center justify-center">
        <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-border/70 bg-card text-muted-foreground group-hover:text-foreground group-hover:border-border transition-colors">
          <ArrowUpRight className="h-4 w-4" />
        </div>
      </div>
    </Link>
  );
}
