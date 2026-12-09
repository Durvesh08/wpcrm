import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';

const VALID_MODES = ['manual', 'round_robin', 'load_balance'] as const;

export async function GET() {
  try {
    const { accountId, supabase } = await requireRole('agent');

    const { data: config, error } = await supabase
      .from('routing_configs')
      .select('*')
      .eq('account_id', accountId)
      .maybeSingle();

    if (error) {
      console.error('[GET /api/routing/config] error:', error);
      return NextResponse.json(
        { error: 'Failed to fetch routing config' },
        { status: 500 }
      );
    }

    if (!config) {
      return NextResponse.json({
        mode: 'manual',
        skip_offline: true,
        reassign_on_reopen: false,
        enabled: true,
        sla_first_response_minutes: 15,
        sla_next_response_minutes: 60,
        max_open_per_agent: 25,
        skill_tag_routes: [],
      });
    }

    return NextResponse.json(config);
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PUT(req: Request) {
  try {
    const { accountId, supabase } = await requireRole('admin');
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
    }

    const {
      mode,
      skip_offline,
      reassign_on_reopen,
      enabled,
      sla_first_response_minutes,
      sla_next_response_minutes,
      max_open_per_agent,
      skill_tag_routes,
    } = body as Record<string, unknown>;
    const normalizedMode = typeof mode === 'string' ? mode : 'manual';

    if (!VALID_MODES.includes(normalizedMode as (typeof VALID_MODES)[number])) {
      return NextResponse.json(
        { error: `Invalid routing mode. Allowed: ${VALID_MODES.join(', ')}` },
        { status: 400 }
      );
    }

    const firstSla =
      typeof sla_first_response_minutes === 'number' && Number.isFinite(sla_first_response_minutes)
        ? Math.max(1, Math.min(10080, Math.round(sla_first_response_minutes)))
        : 15;
    const nextSla =
      typeof sla_next_response_minutes === 'number' && Number.isFinite(sla_next_response_minutes)
        ? Math.max(1, Math.min(10080, Math.round(sla_next_response_minutes)))
        : 60;
    const maxOpen =
      typeof max_open_per_agent === 'number' && Number.isFinite(max_open_per_agent)
        ? Math.max(1, Math.min(500, Math.round(max_open_per_agent)))
        : 25;
    const cleanSkillRoutes = Array.isArray(skill_tag_routes)
      ? skill_tag_routes.filter(
          (r): r is { tag_id: string; agent_id: string } =>
            Boolean(r && typeof r === 'object' && typeof (r as { tag_id?: unknown }).tag_id === 'string' && typeof (r as { agent_id?: unknown }).agent_id === 'string'),
        )
      : [];

    const { data: config, error } = await supabase
      .from('routing_configs')
      .upsert(
        {
          account_id: accountId,
          mode: normalizedMode,
          skip_offline: typeof skip_offline === 'boolean' ? skip_offline : true,
          reassign_on_reopen: typeof reassign_on_reopen === 'boolean' ? reassign_on_reopen : false,
          enabled: typeof enabled === 'boolean' ? enabled : true,
          sla_first_response_minutes: firstSla,
          sla_next_response_minutes: nextSla,
          max_open_per_agent: maxOpen,
          skill_tag_routes: cleanSkillRoutes,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'account_id' }
      )
      .select('*')
      .single();

    if (error) {
      console.error('[PUT /api/routing/config] error:', error);
      return NextResponse.json(
        { error: 'Failed to update routing config' },
        { status: 500 }
      );
    }

    return NextResponse.json(config);
  } catch (error) {
    return toErrorResponse(error);
  }
}
