import type { SupabaseClient } from '@supabase/supabase-js';

export const MANAGED_AI_LIMITS = {
  auto_reply: 1000,
  copilot: 15,
} as const;

export type ManagedCreditKind = keyof typeof MANAGED_AI_LIMITS;

export interface WorkspaceManagedUsage {
  copilotUsed: number;
  copilotLimit: number;
  autoReplyUsed: number;
  autoReplyLimit: number;
  resetAt: string | null;
}

/**
 * Claim one managed AI credit from the workspace's pooled monthly quota,
 * atomically resetting BOTH `copilot` and `auto_reply` counters when crossing
 * the workspace subscription anniversary cycle.
 */
export async function claimManagedAiCredit(
  db: SupabaseClient,
  accountId: string,
  userId: string,
  kind: ManagedCreditKind,
): Promise<boolean> {
  const limit = MANAGED_AI_LIMITS[kind];

  const { data: rpcRows, error: rpcErr } = await db.rpc('claim_workspace_ai_credit', {
    p_account_id: accountId,
    p_user_id: userId,
    p_credit_kind: kind,
    p_credit_limit: limit,
  });

  if (!rpcErr && rpcRows) {
    const first = Array.isArray(rpcRows) ? rpcRows[0] : rpcRows;
    if (first && typeof first.allowed === 'boolean') {
      return first.allowed;
    }
  }

  // Fallback for older / unmigrated dev DBs
  const { data: legacyAllowed, error: legacyErr } = await db.rpc('claim_managed_ai_credit', {
    target_user_id: userId,
    credit_kind: kind,
    credit_limit: limit,
  });

  if (legacyErr) {
    console.error('[ai credits] failed to claim credit:', rpcErr?.message ?? legacyErr.message);
    return false;
  }

  return legacyAllowed === true;
}

export async function getManagedAiUsage(
  db: SupabaseClient,
  accountId: string,
  userId: string,
): Promise<WorkspaceManagedUsage> {
  const { data: rpcRows, error: rpcErr } = await db.rpc('get_workspace_ai_usage', {
    p_account_id: accountId,
    p_user_id: userId,
  });

  if (!rpcErr && rpcRows) {
    const row = Array.isArray(rpcRows) ? rpcRows[0] : rpcRows;
    if (row) {
      return {
        copilotUsed: Number(row.copilot_used ?? 0),
        copilotLimit: MANAGED_AI_LIMITS.copilot,
        autoReplyUsed: Number(row.auto_reply_used ?? 0),
        autoReplyLimit: MANAGED_AI_LIMITS.auto_reply,
        resetAt: typeof row.reset_at === 'string' ? row.reset_at : null,
      };
    }
  }

  // Graceful fallback to legacy row
  const { data: row } = await db
    .from('ai_usage_credits')
    .select('managed_copilot_count, managed_auto_reply_count, last_reset_cycle')
    .eq('user_id', userId)
    .maybeSingle();

  const lastReset = row?.last_reset_cycle ? new Date(row.last_reset_cycle as string) : null;
  const resetAt =
    lastReset && Number.isFinite(lastReset.getTime())
      ? new Date(Date.UTC(lastReset.getUTCFullYear(), lastReset.getUTCMonth() + 1, lastReset.getUTCDate())).toISOString()
      : null;

  return {
    copilotUsed: Number(row?.managed_copilot_count ?? 0),
    copilotLimit: MANAGED_AI_LIMITS.copilot,
    autoReplyUsed: Number(row?.managed_auto_reply_count ?? 0),
    autoReplyLimit: MANAGED_AI_LIMITS.auto_reply,
    resetAt,
  };
}
