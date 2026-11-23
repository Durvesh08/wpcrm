import type { SupabaseClient } from '@supabase/supabase-js';

const AUTO_REPLY_LIMIT = 1000;
const COPILOT_LIMIT = 15;

export type ManagedAiCreditKind = 'auto_reply' | 'copilot';

export async function claimManagedAiCredit(
  db: SupabaseClient,
  userId: string,
  kind: ManagedAiCreditKind,
): Promise<boolean> {
  const limit =
    kind === 'auto_reply'
      ? AUTO_REPLY_LIMIT
      : COPILOT_LIMIT;

  // 1. Check if the user's monthly subscription cycle has rolled over
  try {
    const { data: usageRow } = await db
      .from('ai_usage_credits')
      .select('managed_copilot_count, period_start, period_end, created_at')
      .eq('user_id', userId)
      .maybeSingle();

    if (usageRow) {
      const now = new Date();
      let periodEnd = usageRow.period_end
        ? new Date(usageRow.period_end)
        : new Date(new Date(usageRow.created_at || now).setMonth(new Date(usageRow.created_at || now).getMonth() + 1));

      if (now >= periodEnd) {
        // Advance period to current month cycle and reset copilot count
        let periodStart = new Date(periodEnd);
        while (periodEnd <= now) {
          periodStart = new Date(periodEnd);
          periodEnd.setMonth(periodEnd.getMonth() + 1);
        }

        await db
          .from('ai_usage_credits')
          .update({
            managed_copilot_count: 0,
            period_start: periodStart.toISOString(),
            period_end: periodEnd.toISOString(),
            updated_at: now.toISOString(),
          })
          .eq('user_id', userId);
      }
    }
  } catch (err) {
    console.warn('[managed-ai] billing cycle rollover check skipped:', err);
  }

  // 2. Call the database RPC to atomically claim the credit
  let { data, error } = await db.rpc('claim_managed_ai_credit', {
    target_user_id: userId,
    credit_kind: kind,
    credit_limit: limit,
  });

  // If the database has an older RPC migration expecting 50, retry with 50 while checking <= 15
  if (error && error.message?.includes('Invalid managed AI credit claim') && kind === 'copilot') {
    const { data: currentUsage } = await db
      .from('ai_usage_credits')
      .select('managed_copilot_count')
      .eq('user_id', userId)
      .maybeSingle();

    const used = currentUsage?.managed_copilot_count ?? 0;
    if (used >= COPILOT_LIMIT) {
      return false;
    }

    const retry = await db.rpc('claim_managed_ai_credit', {
      target_user_id: userId,
      credit_kind: kind,
      credit_limit: 50,
    });
    if (!retry.error && retry.data === true) {
      return true;
    }
  }

  if (error) {
    console.error('[managed-ai] credit claim failed:', error);
    return false;
  }
  return data === true;
}

export const MANAGED_AI_LIMITS = {
  autoReply: AUTO_REPLY_LIMIT,
  copilot: COPILOT_LIMIT,
};
