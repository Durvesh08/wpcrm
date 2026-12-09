import type { SupabaseClient } from '@supabase/supabase-js';
import { sendAccountPushNotification } from '@/lib/mobile/firebase-admin';

export interface SlaAndSnoozeResult {
  unsnoozed: number;
  slaBreaches: number;
}

/**
 * Re-open snoozed conversations whose snooze timestamp has elapsed and
 * alert assigned agents/admins when open conversations breach their SLA deadline.
 */
export async function processSlaAndSnooze(
  admin: SupabaseClient,
): Promise<SlaAndSnoozeResult> {
  const nowIso = new Date().toISOString();
  let unsnoozed = 0;
  let slaBreaches = 0;

  // 1. Re-open due snoozed threads
  const { data: dueSnoozed } = await admin
    .from('conversations')
    .select('id, account_id, contact_id, assigned_agent_id')
    .eq('status', 'snoozed')
    .lte('snoozed_until', nowIso)
    .limit(50);

  for (const conv of dueSnoozed ?? []) {
    const { data: reopened } = await admin
      .from('conversations')
      .update({
        status: 'open',
        snoozed_until: null,
        updated_at: nowIso,
      })
      .eq('id', conv.id)
      .eq('status', 'snoozed')
      .select('id')
      .maybeSingle();

    if (!reopened) continue;
    unsnoozed++;

    await admin.from('conversation_events').insert({
      account_id: conv.account_id,
      conversation_id: conv.id,
      event_type: 'unsnoozed',
      payload: { reopened_at: nowIso },
    });

    if (conv.assigned_agent_id) {
      await sendAccountPushNotification(admin, {
        accountId: conv.account_id as string,
        conversationId: conv.id as string,
        title: 'Snoozed conversation reopened',
        body: 'A snoozed conversation is due for follow-up.',
      }).catch(() => {});
    }
  }

  // 2. Detect SLA breaches on unresponded conversations
  const { data: overdue } = await admin
    .from('conversations')
    .select(
      'id, account_id, contact_id, assigned_agent_id, first_responded_at, sla_first_response_due_at, sla_next_response_due_at',
    )
    .in('status', ['open', 'pending'])
    .is('sla_breached_at', null)
    .or(`and(first_responded_at.is.null,sla_first_response_due_at.lte.${nowIso}),sla_next_response_due_at.lte.${nowIso}`)
    .limit(50);

  for (const conv of overdue ?? []) {
    const { data: marked } = await admin
      .from('conversations')
      .update({ sla_breached_at: nowIso, updated_at: nowIso })
      .eq('id', conv.id)
      .is('sla_breached_at', null)
      .select('id')
      .maybeSingle();

    if (!marked) continue;
    slaBreaches++;

    let recipientUserId = conv.assigned_agent_id as string | null;
    if (!recipientUserId) {
      const { data: owner } = await admin
        .from('accounts')
        .select('owner_user_id')
        .eq('id', conv.account_id)
        .maybeSingle();
      recipientUserId = (owner?.owner_user_id as string | null) ?? null;
    }

    await admin.from('conversation_events').insert({
      account_id: conv.account_id,
      conversation_id: conv.id,
      event_type: 'sla_breach',
      payload: { breached_at: nowIso },
    });

    if (recipientUserId) {
      await admin.from('notifications').insert({
        account_id: conv.account_id,
        user_id: recipientUserId,
        type: 'sla_breach',
        conversation_id: conv.id,
        contact_id: conv.contact_id,
        title: 'Response SLA breached',
        body: 'A waiting customer conversation exceeded its response SLA deadline.',
      });

      await sendAccountPushNotification(admin, {
        accountId: conv.account_id as string,
        conversationId: conv.id as string,
        title: 'SLA Breach Alert',
        body: 'A customer conversation has exceeded its response time target.',
      }).catch(() => {});
    }
  }

  return { unsnoozed, slaBreaches };
}
