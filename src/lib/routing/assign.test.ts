import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

vi.mock('@/lib/mobile/firebase-admin', () => ({
  sendAccountPushNotification: vi.fn(async () => {}),
}));

import { assignConversation } from './assign';

function createRoutingDb(opts: {
  conv: Record<string, unknown>;
  config: Record<string, unknown>;
  agents: Array<{ user_id: string; account_role: string }>;
  openConvs?: Array<{ assigned_agent_id: string | null }>;
  contactTags?: Array<{ tag_id: string }>;
  onConvUpdate?: (payload: Record<string, unknown>) => void;
}) {
  const selectColumns: Array<{ table: string; cols: string }> = [];
  const db = {
    rpc: vi.fn(async () => ({ data: null, error: new Error('no rpc') })),
    from(table: string) {
      let mode = 'select';
      let updatePayload: Record<string, unknown> = {};
      const chain: Record<string, unknown> = {
        select(cols: string) {
          selectColumns.push({ table, cols });
          return chain;
        },
        update(payload: Record<string, unknown>) {
          mode = 'update';
          updatePayload = payload;
          return chain;
        },
        insert: async () => ({ error: null }),
        eq() { return chain; },
        in() { return chain; },
        maybeSingle: async () => {
          if (table === 'conversations') return { data: opts.conv, error: null };
          if (table === 'routing_configs') return { data: opts.config, error: null };
          return { data: null, error: null };
        },
        then(onF: (v: unknown) => unknown, onR?: (e: unknown) => unknown) {
          if (mode === 'update' && table === 'conversations') {
            opts.onConvUpdate?.(updatePayload);
            return Promise.resolve({ error: null }).then(onF, onR);
          }
          if (table === 'profiles') {
            return Promise.resolve({ data: opts.agents, error: null }).then(onF, onR);
          }
          if (table === 'conversations') {
            return Promise.resolve({ data: opts.openConvs ?? [], error: null }).then(onF, onR);
          }
          if (table === 'contact_tags') {
            return Promise.resolve({ data: opts.contactTags ?? [], error: null }).then(onF, onR);
          }
          return Promise.resolve({ data: [], error: null }).then(onF, onR);
        },
      };
      return chain;
    },
  } as unknown as SupabaseClient;

  return { db, selectColumns };
}

describe('assignConversation', () => {
  it('uses account_role + assigned_agent_id, respects capacity cap, and picks least loaded agent', async () => {
    const updates: Record<string, unknown>[] = [];
    const { db, selectColumns } = createRoutingDb({
      conv: { id: 'cv-1', contact_id: 'ct-1', assigned_agent_id: null },
      config: {
        id: 'rc-1',
        account_id: 'acc-1',
        mode: 'load_balance',
        skip_offline: false,
        reassign_on_reopen: false,
        enabled: true,
        max_open_per_agent: 3,
      },
      agents: [
        { user_id: 'agent-a', account_role: 'agent' },
        { user_id: 'agent-b', account_role: 'admin' },
      ],
      openConvs: [
        { assigned_agent_id: 'agent-a' },
        { assigned_agent_id: 'agent-a' },
        { assigned_agent_id: 'agent-a' },
        { assigned_agent_id: 'agent-b' },
      ],
      onConvUpdate: (u) => updates.push(u),
    });

    await assignConversation(db, { accountId: 'acc-1', conversationId: 'cv-1' });

    const profileCols = selectColumns.find((s) => s.table === 'profiles')?.cols;
    expect(profileCols).toContain('account_role');
    expect(profileCols).not.toMatch(/\brole\b(?!_)/);

    const assignUpdate = updates.find((u) => 'assigned_agent_id' in u);
    expect(assignUpdate?.assigned_agent_id).toBe('agent-b');
  });

  it('prefers skill-matched agent when contact has matching tag', async () => {
    const updates: Record<string, unknown>[] = [];
    const { db } = createRoutingDb({
      conv: { id: 'cv-1', contact_id: 'ct-1', assigned_agent_id: null },
      config: {
        id: 'rc-1',
        account_id: 'acc-1',
        mode: 'round_robin',
        skip_offline: false,
        reassign_on_reopen: false,
        enabled: true,
        skill_tag_routes: [{ tag_id: 'tag-vip', agent_id: 'agent-vip' }],
      },
      agents: [
        { user_id: 'agent-1', account_role: 'agent' },
        { user_id: 'agent-vip', account_role: 'agent' },
      ],
      contactTags: [{ tag_id: 'tag-vip' }],
      onConvUpdate: (u) => updates.push(u),
    });

    await assignConversation(db, { accountId: 'acc-1', conversationId: 'cv-1', contactId: 'ct-1' });

    const assignUpdate = updates.find((u) => 'assigned_agent_id' in u);
    expect(assignUpdate?.assigned_agent_id).toBe('agent-vip');
  });
});
