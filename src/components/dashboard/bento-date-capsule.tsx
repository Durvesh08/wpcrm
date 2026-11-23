'use client';

export function BentoDateCapsule() {
  const today = new Date();
  const dayNumber = today.getDate();
  const dayName = today.toLocaleDateString('en-US', { weekday: 'short' });
  const monthName = today.toLocaleDateString('en-US', { month: 'long' });

  return (
    <div className="bento-card-white p-4.5 flex items-center gap-3.5 rounded-2xl transition-colors">
      <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-muted text-foreground font-bold text-base border border-border/60">
        {dayNumber}
      </div>

      <div className="min-w-0">
        <h4 className="text-sm font-semibold text-foreground leading-tight">
          {dayName}
        </h4>
        <p className="text-xs font-normal text-muted-foreground leading-tight mt-0.5">
          {monthName}
        </p>
      </div>
    </div>
  );
}
