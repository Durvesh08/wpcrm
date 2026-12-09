import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { loadDashboardAnalytics } from './queries';

describe('loadDashboardAnalytics', () => {
  it('prefers get_dashboard_analytics RPC when available for account', async () => {
    const rpc = vi.fn(async () => ({
      data: {
        metrics: {
          activeConversations: { current: 42, previous: 5 },
          newContactsToday: { current: 12, previous: 8 },
          openDealsValue: 25000,
          openDealsCount: 7,
          wonDealsCount: 3,
          wonDealsValue: 18000,
          messagesSentToday: { current: 140, previous: 90 },
        },
        pipelineDonut: {
          stages: [
            { id: 's1', name: 'Qualified', color: '#eab308', dealCount: 4, totalValue: 15000 },
          ],
          totalValue: 15000,
        },
        health: {
          unreadConversations: 6,
          slaBreachedCount: 1,
          whatsappConnected: true,
          whatsappVerifiedName: 'ZOVAIX Official',
        },
      },
      error: null,
    }));

    const from = vi.fn();
    const db = { rpc, from } as unknown as SupabaseClient;

    const bundle = await loadDashboardAnalytics(db, 'acc-123');
    expect(rpc).toHaveBeenCalledWith(
      'get_dashboard_analytics',
      expect.objectContaining({ p_account_id: 'acc-123' })
    );
    expect(from).not.toHaveBeenCalled();
    expect(bundle.metrics.openDealsCount).toBe(7);
    expect(bundle.metrics.wonDealsCount).toBe(3);
    expect(bundle.health.whatsappVerifiedName).toBe('ZOVAIX Official');
    expect(bundle.pipelineDonut.stages).toHaveLength(1);
  });

  it('falls back gracefully to client queries when RPC is absent', async () => {
    const rpc = vi.fn(async () => ({
      data: null,
      error: { code: '42883', message: 'function does not exist' },
    }));

    const chain = (res: unknown) => {
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        gte: () => builder,
        lt: () => builder,
        order: () => builder,
        maybeSingle: () => Promise.resolve({ data: { status: 'disconnected', display_phone_number: null }, error: null }),
        then: (resolve: (val: unknown) => unknown) => Promise.resolve(res).then(resolve),
      };
      return builder;
    };

    const db = {
      rpc,
      from: (table: string) => {
        if (table === 'deals') return chain({ data: [{ stage_id: 's1', value: 500, status: 'open' }], error: null });
        if (table === 'pipeline_stages') return chain({ data: [{ id: 's1', name: 'New', color: '#3b82f6' }], error: null });
        return chain({ data: [], count: 0, error: null });
      },
    } as unknown as SupabaseClient;

    const bundle = await loadDashboardAnalytics(db, 'acc-fallback');
    expect(bundle.metrics.openDealsValue).toBe(500);
    expect(bundle.health.whatsappConnected).toBe(false);
    expect(bundle.pipelineDonut.totalValue).toBe(500);
  });
});
