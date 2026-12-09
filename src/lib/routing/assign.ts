import type { SupabaseClient } from '@supabase/supabase-js';
import { sendAccountPushNotification } from '@/lib/mobile/firebase-admin';

export interface AssignOptions {
  accountId: string;
  conversationId: string;
  contactId?: string;
  isReopen?: boolean;
}

interface RoutingConfigRow {
  id: string;
  account_id: string;
  mode: 'manual' | 'round_robin' | 'load_balance';
  skip_offline: boolean;
  reassign_on_reopen: boolean;
  enabled: boolean;
  last_assigned_user_id: string | null;
  sla_first_response_minutes?: number | null;
  sla_next_response_minutes?: number | null;
  max_open_per_agent?: number | null;
  skill_tag_routes?: Array<{ tag_id: string; agent_id: string }> | null;
}

interface PresenceRow {
  user_id: string;
  status: string;
  last_seen_at: string;
}

/**
 * Assigns a conversation according to the workspace's routing config
 * (skill tag priority, online presence, agent capacity cap, atomic
 * round-robin or load balancing) and stamps SLA due timestamps.
 */
export async function assignConversation(
  db: SupabaseClient,
  { accountId, conversationId, contactId, isReopen = false }: AssignOptions,
): Promise<void> {
  const { data: conv } = await db
    .from('conversations')
    .select('id, contact_id, assigned_agent_id, first_responded_at, sla_first_response_due_at')
    .eq('id', conversationId)
    .eq('account_id', accountId)
    .maybeSingle();

  if (!conv) return;

  const { data: rawConfig } = await db
    .from('routing_configs')
    .select('*')
    .eq('account_id', accountId)
    .maybeSingle();

  const config = (rawConfig ?? null) as RoutingConfigRow | null;
  const nowMs = Date.now();
  const firstSlaMins = config?.sla_first_response_minutes ?? 15;
  const nextSlaMins = config?.sla_next_response_minutes ?? 60;

  // Stamp SLA response deadlines regardless of auto-assign mode.
  const slaUpdate: Record<string, unknown> = {
    sla_next_response_due_at: new Date(nowMs + nextSlaMins * 60_000).toISOString(),
    sla_breached_at: null,
  };
  if (!conv.first_responded_at && !conv.sla_first_response_due_at) {
    slaUpdate.sla_first_response_due_at = new Date(nowMs + firstSlaMins * 60_000).toISOString();
  }
  await db
    .from('conversations')
    .update(slaUpdate)
    .eq('id', conversationId)
    .eq('account_id', accountId);

  if (!config || !config.enabled || config.mode === 'manual') {
    return;
  }

  // Respect existing assignment unless reassign_on_reopen is enabled.
  if (conv.assigned_agent_id) {
    if (!isReopen || !config.reassign_on_reopen) {
      return;
    }
  }

  // Fetch eligible team members using `account_role` (NOT legacy `role`).
  const { data: agents } = await db
    .from('profiles')
    .select('user_id, account_role')
    .eq('account_id', accountId)
    .in('account_role', ['owner', 'admin', 'agent']);

  if (!agents || agents.length === 0) return;

  let eligibleIds = agents.map((a) => a.user_id as string);

  // Filter by online presence when skip_offline is enabled.
  if (config.skip_offline) {
    const { data: presence } = await db
      .from('member_presence')
      .select('user_id, status, last_seen_at')
      .eq('account_id', accountId)
      .eq('status', 'online');

    if (!presence || presence.length === 0) return;
    const cutoffMs = nowMs - 2 * 60_000;
    const onlineSet = new Set(
      (presence as PresenceRow[])
        .filter((p) => Date.parse(p.last_seen_at) >= cutoffMs)
        .map((p) => p.user_id),
    );
    eligibleIds = eligibleIds.filter((id) => onlineSet.has(id));
    if (eligibleIds.length === 0) return;
  }

  // Load open conversation counts for capacity enforcement + load balancing.
  const { data: openConvs } = await db
    .from('conversations')
    .select('assigned_agent_id')
    .eq('account_id', accountId)
    .eq('status', 'open')
    .in('assigned_agent_id', eligibleIds);

  const counts: Record<string, number> = {};
  for (const id of eligibleIds) counts[id] = 0;
  for (const row of openConvs ?? []) {
    const agentId = row.assigned_agent_id as string | null;
    if (agentId && counts[agentId] !== undefined) {
      counts[agentId] += 1;
    }
  }

  const maxOpen = config.max_open_per_agent ?? 25;
  const underCapIds = eligibleIds.filter((id) => counts[id] < maxOpen);
  if (underCapIds.length === 0) return;
  eligibleIds = underCapIds;

  let assignedUserId: string | null = null;

  // Priority 1: skill-tag match if contact has a mapped tag and that agent is eligible.
  const resolvedContactId = contactId ?? (conv.contact_id as string | undefined);
  const skillRoutes = Array.isArray(config.skill_tag_routes) ? config.skill_tag_routes : [];
  if (resolvedContactId && skillRoutes.length > 0) {
    const { data: cTags } = await db
      .from('contact_tags')
      .select('tag_id')
      .eq('contact_id', resolvedContactId);
    const contactTagSet = new Set((cTags ?? []).map((t) => t.tag_id as string));
    const eligibleSet = new Set(eligibleIds);
    const matchedRoute = skillRoutes.find(
      (r) => contactTagSet.has(r.tag_id) && eligibleSet.has(r.agent_id),
    );
    if (matchedRoute) {
      assignedUserId = matchedRoute.agent_id;
    }
  }

  // Priority 2: atomic round-robin or least-loaded selection.
  if (!assignedUserId && config.mode === 'round_robin') {
    const sorted = [...eligibleIds].sort((a, b) => a.localeCompare(b));
    const { data: rpcId, error: rpcErr } = await db.rpc('claim_next_round_robin_agent', {
      p_account_id: accountId,
      p_candidate_ids: sorted,
    });
    if (!rpcErr && typeof rpcId === 'string') {
      assignedUserId = rpcId;
    } else {
      // Fallback for mocked/unmigrated DBs
      const idx = config.last_assigned_user_id
        ? sorted.indexOf(config.last_assigned_user_id)
        : -1;
      assignedUserId = sorted[(idx + 1) % sorted.length];
      await db
        .from('routing_configs')
        .update({ last_assigned_user_id: assignedUserId, updated_at: new Date().toISOString() })
        .eq('id', config.id);
    }
  } else if (!assignedUserId && config.mode === 'load_balance') {
    let minCount = Infinity;
    for (const id of eligibleIds) {
      if (counts[id] < minCount) {
        minCount = counts[id];
        assignedUserId = id;
      }
    }
  }

  if (!assignedUserId) return;

  const nowIso = new Date().toISOString();
  const { error: updateErr } = await db
    .from('conversations')
    .update({
      assigned_agent_id: assignedUserId,
      updated_at: nowIso,
    })
    .eq('id', conversationId)
    .eq('account_id', accountId);

  if (updateErr) {
    console.error('[routing/assign] failed to stamp assigned_agent_id:', updateErr.message);
    return;
  }

  await db.from('conversation_events').insert({
    account_id: accountId,
    conversation_id: conversationId,
    event_type: 'conversation_assigned',
    payload: { to: assignedUserId, mode: config.mode, via: 'auto_routing' },
  });

  await db.from('notifications').insert({
    account_id: accountId,
    user_id: assignedUserId,
    type: 'conversation_assigned',
    conversation_id: conversationId,
    contact_id: resolvedContactId ?? null,
    title: 'New conversation assigned',
    body: `Auto-routed via ${config.mode.replace('_', ' ')}`,
  });

  await sendAccountPushNotification(db, {
    accountId,
    conversationId,
    title: 'New conversation assigned',
    body: 'A conversation was assigned to you automatically.',
  }).catch(() => {});
}
