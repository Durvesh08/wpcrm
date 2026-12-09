-- ============================================================
-- 050: Payments Hardening (RLS + Webhook Dedup + Decimal)
--      & Workspace Dashboard Analytics RPC
-- ============================================================

-- 1. Repair broken RLS policies in 043_payment_configs.sql
--    Idempotent: drops both 043/046 policy names and our own names before recreating.
DROP POLICY IF EXISTS "payment_configs_account_isolation" ON public.payment_configs;
DROP POLICY IF EXISTS "payment_configs_admin_isolation" ON public.payment_configs;
DROP POLICY IF EXISTS payment_configs_select ON public.payment_configs;
DROP POLICY IF EXISTS payment_configs_insert ON public.payment_configs;
DROP POLICY IF EXISTS payment_configs_update ON public.payment_configs;
DROP POLICY IF EXISTS payment_configs_delete ON public.payment_configs;
CREATE POLICY "payment_configs_admin_isolation" ON public.payment_configs
  FOR ALL TO authenticated
  USING (public.is_account_member(account_id, 'admin'))
  WITH CHECK (public.is_account_member(account_id, 'admin'));

DROP POLICY IF EXISTS "payment_links_account_isolation" ON public.payment_links;
DROP POLICY IF EXISTS "payment_links_read_isolation" ON public.payment_links;
DROP POLICY IF EXISTS "payment_links_write_isolation" ON public.payment_links;
DROP POLICY IF EXISTS "payment_links_update_isolation" ON public.payment_links;
DROP POLICY IF EXISTS "payment_links_delete_isolation" ON public.payment_links;
DROP POLICY IF EXISTS payment_links_select ON public.payment_links;
DROP POLICY IF EXISTS payment_links_insert ON public.payment_links;
DROP POLICY IF EXISTS payment_links_update ON public.payment_links;
DROP POLICY IF EXISTS payment_links_delete ON public.payment_links;
CREATE POLICY "payment_links_read_isolation" ON public.payment_links
  FOR SELECT TO authenticated
  USING (public.is_account_member(account_id, 'viewer'));

CREATE POLICY "payment_links_write_isolation" ON public.payment_links
  FOR INSERT TO authenticated
  WITH CHECK (public.is_account_member(account_id, 'agent'));

CREATE POLICY "payment_links_update_isolation" ON public.payment_links
  FOR UPDATE TO authenticated
  USING (public.is_account_member(account_id, 'agent'))
  WITH CHECK (public.is_account_member(account_id, 'agent'));

CREATE POLICY "payment_links_delete_isolation" ON public.payment_links
  FOR DELETE TO authenticated
  USING (public.is_account_member(account_id, 'admin'));

-- 2. Support decimal amounts (e.g. $19.99) + fast webhook lookup index
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'payment_links'
      AND column_name = 'amount'
      AND data_type <> 'numeric'
  ) THEN
    ALTER TABLE public.payment_links
      ALTER COLUMN amount TYPE NUMERIC(12, 2) USING amount::NUMERIC(12, 2);
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_links_provider_ref
  ON public.payment_links (provider, provider_link_id);

-- 3. Idempotent payment webhook events ledger (service-role written only)
CREATE TABLE IF NOT EXISTS public.payment_webhook_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider TEXT NOT NULL CHECK (provider IN ('razorpay', 'stripe')),
  event_id TEXT NOT NULL,
  event_type TEXT DEFAULT '',
  account_id UUID REFERENCES public.accounts(id) ON DELETE CASCADE,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.payment_webhook_events
  ADD COLUMN IF NOT EXISTS event_type TEXT DEFAULT '';
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'payment_webhook_events'
      AND column_name = 'event_type'
      AND is_nullable = 'NO'
  ) THEN
    ALTER TABLE public.payment_webhook_events ALTER COLUMN event_type DROP NOT NULL;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_webhook_events_dedup
  ON public.payment_webhook_events (provider, event_id);

ALTER TABLE public.payment_webhook_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.payment_webhook_events FROM PUBLIC, anon, authenticated;

-- 4. Composite supporting indexes for dashboard aggregates
CREATE INDEX IF NOT EXISTS idx_deals_account_status_stage
  ON public.deals (account_id, status, stage_id);

CREATE INDEX IF NOT EXISTS idx_messages_account_sender_created
  ON public.messages (account_id, sender_type, created_at DESC);

-- 5. Server-side aggregated Dashboard KPIs & Pipeline Breakdown RPC
--    Avoids PostgREST 1,000-row limits & N+1 client transfers while enforcing
--    workspace tenant isolation.
CREATE OR REPLACE FUNCTION public.get_dashboard_analytics(
  p_account_id UUID,
  p_today_start TIMESTAMPTZ DEFAULT date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_yesterday_start TIMESTAMPTZ := p_today_start - INTERVAL '1 day';
  v_active_conversations INTEGER;
  v_new_conv_today INTEGER;
  v_new_conv_yesterday INTEGER;
  v_new_contacts_today INTEGER;
  v_new_contacts_yesterday INTEGER;
  v_messages_today INTEGER;
  v_messages_yesterday INTEGER;
  v_open_deals_count INTEGER;
  v_open_deals_value NUMERIC(14, 2);
  v_won_deals_count INTEGER;
  v_won_deals_value NUMERIC(14, 2);
  v_unread_conversations INTEGER;
  v_sla_breached INTEGER;
  v_wa_connected BOOLEAN := FALSE;
  v_wa_verified_name TEXT := NULL;
  v_pipeline_stages JSONB := '[]'::jsonb;
  v_pipeline_total NUMERIC(14, 2) := 0;
BEGIN
  IF (SELECT auth.role()) <> 'service_role' AND NOT public.is_account_member(p_account_id) THEN
    RAISE EXCEPTION 'Forbidden' USING ERRCODE = '42501';
  END IF;

  SELECT
    COUNT(*) FILTER (WHERE status = 'open'),
    COUNT(*) FILTER (WHERE status = 'open' AND created_at >= p_today_start),
    COUNT(*) FILTER (WHERE status = 'open' AND created_at >= v_yesterday_start AND created_at < p_today_start),
    COUNT(*) FILTER (WHERE unread_count > 0 AND status <> 'resolved'),
    COUNT(*) FILTER (WHERE status IN ('open', 'pending') AND sla_breached_at IS NOT NULL)
  INTO
    v_active_conversations,
    v_new_conv_today,
    v_new_conv_yesterday,
    v_unread_conversations,
    v_sla_breached
  FROM public.conversations
  WHERE account_id = p_account_id;

  SELECT
    COUNT(*) FILTER (WHERE created_at >= p_today_start),
    COUNT(*) FILTER (WHERE created_at >= v_yesterday_start AND created_at < p_today_start)
  INTO
    v_new_contacts_today,
    v_new_contacts_yesterday
  FROM public.contacts
  WHERE account_id = p_account_id;

  SELECT
    COUNT(*) FILTER (WHERE created_at >= p_today_start),
    COUNT(*) FILTER (WHERE created_at >= v_yesterday_start AND created_at < p_today_start)
  INTO
    v_messages_today,
    v_messages_yesterday
  FROM public.messages
  WHERE account_id = p_account_id
    AND sender_type IN ('agent', 'bot')
    AND content_type <> 'note'
    AND created_at >= v_yesterday_start;

  SELECT
    COUNT(*) FILTER (WHERE status = 'open'),
    COALESCE(SUM(value) FILTER (WHERE status = 'open'), 0),
    COUNT(*) FILTER (WHERE status = 'won'),
    COALESCE(SUM(value) FILTER (WHERE status = 'won'), 0)
  INTO
    v_open_deals_count,
    v_open_deals_value,
    v_won_deals_count,
    v_won_deals_value
  FROM public.deals
  WHERE account_id = p_account_id;

  SELECT
    (status = 'connected'),
    display_phone_number
  INTO
    v_wa_connected,
    v_wa_verified_name
  FROM public.whatsapp_config
  WHERE account_id = p_account_id
  ORDER BY updated_at DESC NULLS LAST
  LIMIT 1;

  WITH stage_agg AS (
    SELECT
      ps.id,
      ps.name,
      COALESCE(ps.color, '#64748b') AS color,
      ps.position,
      COUNT(d.id) AS deal_count,
      COALESCE(SUM(d.value), 0) AS total_value
    FROM public.pipeline_stages ps
    JOIN public.pipelines p ON p.id = ps.pipeline_id
    LEFT JOIN public.deals d
      ON d.stage_id = ps.id
     AND d.account_id = p_account_id
     AND d.status = 'open'
    WHERE p.account_id = p_account_id
    GROUP BY ps.id, ps.name, ps.color, ps.position
    HAVING COUNT(d.id) > 0 OR COALESCE(SUM(d.value), 0) > 0
    ORDER BY ps.position ASC
  )
  SELECT
    COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'id', id,
          'name', name,
          'color', color,
          'dealCount', deal_count,
          'totalValue', total_value
        )
      ),
      '[]'::jsonb
    ),
    COALESCE(SUM(total_value), 0)
  INTO v_pipeline_stages, v_pipeline_total
  FROM stage_agg;

  RETURN jsonb_build_object(
    'metrics', jsonb_build_object(
      'activeConversations', jsonb_build_object(
        'current', COALESCE(v_active_conversations, 0),
        'previous', COALESCE(v_new_conv_today, 0) - COALESCE(v_new_conv_yesterday, 0)
      ),
      'newContactsToday', jsonb_build_object(
        'current', COALESCE(v_new_contacts_today, 0),
        'previous', COALESCE(v_new_contacts_yesterday, 0)
      ),
      'openDealsValue', COALESCE(v_open_deals_value, 0),
      'openDealsCount', COALESCE(v_open_deals_count, 0),
      'wonDealsCount', COALESCE(v_won_deals_count, 0),
      'wonDealsValue', COALESCE(v_won_deals_value, 0),
      'messagesSentToday', jsonb_build_object(
        'current', COALESCE(v_messages_today, 0),
        'previous', COALESCE(v_messages_yesterday, 0)
      )
    ),
    'health', jsonb_build_object(
      'unreadConversations', COALESCE(v_unread_conversations, 0),
      'slaBreachedCount', COALESCE(v_sla_breached, 0),
      'whatsappConnected', COALESCE(v_wa_connected, FALSE),
      'whatsappVerifiedName', v_wa_verified_name
    ),
    'pipelineDonut', jsonb_build_object(
      'stages', v_pipeline_stages,
      'totalValue', COALESCE(v_pipeline_total, 0)
    )
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_dashboard_analytics(UUID, TIMESTAMPTZ) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_dashboard_analytics(UUID, TIMESTAMPTZ) TO authenticated, service_role;
