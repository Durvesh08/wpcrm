import type { SupabaseClient } from '@supabase/supabase-js';
import { sendAccountPushNotification } from '@/lib/mobile/firebase-admin';

export interface ProcessRemindersResult {
  delivered: number;
}

/**
 * Scan scheduled reminders whose alert lead time (`due_at - reminder_minutes_before`)
 * has arrived and dispatch both in-app `notifications` and push notifications
 * to the assigned teammate (or creator). Safe to run both globally via cron
 * and scoped to a single workspace/user.
 */
export async function processDueReminders(
  admin: SupabaseClient,
  scope?: { accountId?: string; userId?: string },
): Promise<ProcessRemindersResult> {
  const now = new Date();
  const nowIso = now.toISOString();
  // Prefetch up to 24h ahead to respect custom `reminder_minutes_before` lead times cleanly.
  const lookaheadIso = new Date(now.getTime() + 24 * 60 * 60_000).toISOString();

  let query = admin
    .from('follow_up_reminders')
    .select(
      'id, account_id, user_id, assigned_user_id, contact_id, conversation_id, title, due_at, reminder_minutes_before, contacts(name, phone)',
    )
    .eq('status', 'scheduled')
    .is('notified_at', null)
    .lte('due_at', lookaheadIso)
    .order('due_at', { ascending: true })
    .limit(50);

  if (scope?.accountId) query = query.eq('account_id', scope.accountId);
  if (scope?.userId) {
    query = query.or(`assigned_user_id.eq.${scope.userId},user_id.eq.${scope.userId}`);
  }

  const { data: candidates, error } = await query;
  if (error) throw error;

  let delivered = 0;

  for (const reminder of candidates ?? []) {
    const dueMs = Date.parse(reminder.due_at as string);
    if (!Number.isFinite(dueMs)) continue;
    const leadMins = Number(reminder.reminder_minutes_before ?? 0);
    const alertAtMs = dueMs - Math.max(0, leadMins) * 60_000;
    if (alertAtMs > now.getTime()) continue;

    // Atomically claim `notified_at` to prevent duplicate notifications across concurrent ticks.
    const { data: claimed } = await admin
      .from('follow_up_reminders')
      .update({ notified_at: nowIso })
      .eq('id', reminder.id)
      .is('notified_at', null)
      .select('id')
      .maybeSingle();

    if (!claimed) continue;

    const recipientId = (reminder.assigned_user_id as string | null) ?? (reminder.user_id as string);
    const rawContact = reminder.contacts as
      | { name?: string | null; phone?: string | null }
      | { name?: string | null; phone?: string | null }[]
      | null;
    const contact = Array.isArray(rawContact) ? rawContact[0] : rawContact;
    const contactLabel = contact?.name || contact?.phone;
    const body = `${reminder.title}${contactLabel ? ` · ${contactLabel}` : ''}`;

    const { error: notifErr } = await admin.from('notifications').insert({
      account_id: reminder.account_id,
      user_id: recipientId,
      type: 'follow_up_due',
      conversation_id: reminder.conversation_id,
      contact_id: reminder.contact_id,
      title: 'Follow-up reminder due',
      body,
    });

    if (notifErr) {
      console.error('[reminders/notify] failed inserting notification:', notifErr.message);
      continue;
    }

    await sendAccountPushNotification(admin, {
      accountId: reminder.account_id as string,
      conversationId: (reminder.conversation_id as string | null) ?? undefined,
      title: 'Follow-up reminder due',
      body,
    }).catch(() => {});

    delivered++;
  }

  return { delivered };
}
