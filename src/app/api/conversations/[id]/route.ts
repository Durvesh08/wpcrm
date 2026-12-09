import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { sendAccountPushNotification } from '@/lib/mobile/firebase-admin';
import { runAutomationsForTrigger } from '@/lib/automations/engine';

const VALID_STATUSES = new Set(['open', 'pending', 'closed', 'snoozed']);

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');
    const { id: conversationId } = await context.params;
    const body = (await request.json().catch(() => null)) as {
      status?: string;
      snoozed_until?: string | null;
      assigned_agent_id?: string | null;
      is_pinned?: boolean;
      chat_label?: string | null;
    } | null;

    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
    }

    const { data: existing, error: fetchErr } = await supabase
      .from('conversations')
      .select('id, account_id, contact_id, status, assigned_agent_id, snoozed_until, is_pinned, chat_label')
      .eq('id', conversationId)
      .eq('account_id', accountId)
      .maybeSingle();

    if (fetchErr || !existing) {
      return NextResponse.json({ error: 'Conversation not found' }, { status: 404 });
    }

    const update: Record<string, unknown> = {
      updated_at: new Date().toISOString(),
    };
    const events: Array<{ event_type: string; payload: Record<string, unknown> }> = [];

    if (body.status !== undefined) {
      if (!VALID_STATUSES.has(body.status)) {
        return NextResponse.json({ error: 'Invalid status value' }, { status: 400 });
      }
      update.status = body.status;
      if (body.status !== 'snoozed') {
        update.snoozed_until = null;
      }
      if (body.status !== existing.status) {
        events.push({
          event_type: 'status_changed',
          payload: { from: existing.status, to: body.status },
        });
      }
    }

    if (body.snoozed_until !== undefined) {
      if (body.snoozed_until === null) {
        update.snoozed_until = null;
        if (existing.status === 'snoozed' && body.status === undefined) {
          update.status = 'open';
        }
      } else {
        const parsedMs = Date.parse(body.snoozed_until);
        if (!Number.isFinite(parsedMs) || parsedMs <= Date.now()) {
          return NextResponse.json(
            { error: 'snoozed_until must be a valid future ISO timestamp' },
            { status: 400 },
          );
        }
        update.snoozed_until = new Date(parsedMs).toISOString();
        update.status = 'snoozed';
        events.push({
          event_type: 'snoozed',
          payload: { snoozed_until: update.snoozed_until },
        });
      }
    }

    if (body.assigned_agent_id !== undefined) {
      if (body.assigned_agent_id !== null) {
        const { data: member } = await supabase
          .from('profiles')
          .select('user_id')
          .eq('account_id', accountId)
          .eq('user_id', body.assigned_agent_id)
          .maybeSingle();
        if (!member) {
          return NextResponse.json(
            { error: 'Assigned agent does not belong to this workspace' },
            { status: 400 },
          );
        }
      }
      update.assigned_agent_id = body.assigned_agent_id;
      if (body.assigned_agent_id !== existing.assigned_agent_id) {
        events.push({
          event_type: 'conversation_assigned',
          payload: {
            from: existing.assigned_agent_id ?? null,
            to: body.assigned_agent_id,
          },
        });
      }
    }

    if (typeof body.is_pinned === 'boolean') {
      update.is_pinned = body.is_pinned;
    }

    if (body.chat_label !== undefined) {
      update.chat_label = body.chat_label;
      if (body.chat_label !== existing.chat_label) {
        events.push({
          event_type: 'label_updated',
          payload: { from: existing.chat_label ?? null, to: body.chat_label },
        });
      }
    }

    const { data: updated, error: updateErr } = await supabase
      .from('conversations')
      .update(update)
      .eq('id', conversationId)
      .eq('account_id', accountId)
      .select()
      .single();

    if (updateErr) {
      return NextResponse.json({ error: updateErr.message }, { status: 500 });
    }

    if (events.length > 0) {
      await supabase.from('conversation_events').insert(
        events.map((evt) => ({
          account_id: accountId,
          conversation_id: conversationId,
          actor_user_id: userId,
          event_type: evt.event_type,
          payload: evt.payload,
        })),
      );
    }

    if (
      body.assigned_agent_id &&
      body.assigned_agent_id !== existing.assigned_agent_id &&
      body.assigned_agent_id !== userId
    ) {
      const admin = supabaseAdmin();
      await admin.from('notifications').insert({
        account_id: accountId,
        user_id: body.assigned_agent_id,
        type: 'conversation_assigned',
        conversation_id: conversationId,
        contact_id: existing.contact_id,
        actor_user_id: userId,
        title: 'Conversation assigned to you',
        body: 'You were assigned a conversation in Inbox.',
      });
      await sendAccountPushNotification(admin, {
        accountId,
        conversationId,
        title: 'Conversation assigned to you',
        body: 'Open Inbox to view and reply.',
      }).catch(() => {});
    }

    if (
      body.assigned_agent_id &&
      body.assigned_agent_id !== existing.assigned_agent_id
    ) {
      await runAutomationsForTrigger({
        accountId,
        triggerType: 'conversation_assigned',
        contactId: existing.contact_id,
        context: {
          conversation_id: conversationId,
          agent_id: body.assigned_agent_id,
        },
      }).catch((err) => console.error('[automations] conversation_assigned dispatch failed:', err));
    }

    return NextResponse.json({ conversation: updated });
  } catch (error) {
    return toErrorResponse(error);
  }
}
