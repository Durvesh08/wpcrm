import { NextResponse } from 'next/server'
import { verifyCronRequest } from '@/lib/auth/cron'
import { supabaseAdmin } from '@/lib/automations/admin-client'
import {
  resumePendingExecution,
  runAutomationsForTrigger,
  type AutomationContext,
} from '@/lib/automations/engine'
import { isTimeBasedAutomationDue } from '@/lib/automations/schedule'

/**
 * Drain due `automation_pending_executions` wait rows AND trigger due
 * `time_based` automations. Accepts `Authorization: Bearer <CRON_SECRET>`
 * or `x-cron-secret`.
 */
export async function GET(request: Request) {
  const authError = verifyCronRequest(request)
  if (authError) return authError

  const admin = supabaseAdmin()
  const now = new Date()
  const nowIso = now.toISOString()

  // Recover orphaned `running` rows whose run_at is >15 minutes past
  // (e.g. from a crashed serverless invocation).
  const staleBefore = new Date(now.getTime() - 15 * 60_000).toISOString()
  await admin
    .from('automation_pending_executions')
    .update({ status: 'pending' })
    .eq('status', 'running')
    .lte('run_at', staleBefore)

  const { data: due, error } = await admin
    .from('automation_pending_executions')
    .select('*')
    .eq('status', 'pending')
    .lte('run_at', nowIso)
    .order('run_at', { ascending: true })
    .limit(50)

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  let processed = 0
  for (const row of due ?? []) {
    const { data: claim } = await admin
      .from('automation_pending_executions')
      .update({ status: 'running' })
      .eq('id', row.id)
      .eq('status', 'pending')
      .select('id')
      .maybeSingle()
    if (!claim) continue

    await resumePendingExecution({
      id: row.id as string,
      automation_id: row.automation_id as string,
      account_id: row.account_id as string,
      user_id: row.user_id as string,
      contact_id: (row.contact_id as string | null) ?? null,
      log_id: (row.log_id as string | null) ?? null,
      parent_step_id: (row.parent_step_id as string | null) ?? null,
      branch: (row.branch as 'yes' | 'no' | null) ?? null,
      next_step_position: row.next_step_position as number,
      context: (row.context as AutomationContext) ?? {},
    })
    processed++
  }

  // Evaluate active time_based scheduled automations
  let timeBasedTriggered = 0
  const { data: scheduledAutomations } = await admin
    .from('automations')
    .select('id, account_id, trigger_config, last_executed_at')
    .eq('trigger_type', 'time_based')
    .eq('is_active', true)
    .limit(25)

  for (const auto of scheduledAutomations ?? []) {
    const cfg = (auto.trigger_config ?? {}) as { schedule?: string; timezone?: string }
    const tz = cfg.timezone || 'UTC'
    if (!isTimeBasedAutomationDue(cfg.schedule, auto.last_executed_at as string | null, now, tz)) {
      continue
    }
    // Claim execution timestamp first to avoid overlapping cron triggers
    await admin
      .from('automations')
      .update({ last_executed_at: nowIso })
      .eq('id', auto.id)

    await runAutomationsForTrigger({
      accountId: auto.account_id as string,
      triggerType: 'time_based',
      context: { vars: { timezone: tz, scheduled_at: nowIso } },
    })
    timeBasedTriggered++
  }

  return NextResponse.json({ processed, timeBasedTriggered })
}
