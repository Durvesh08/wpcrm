-- ============================================================
-- 046_security_and_rls_hardening.sql
--
-- Fixes broken RLS policies introduced in migrations 035, 042, 043,
-- and 044 (which checked `profiles.id = auth.uid()` instead of
-- `profiles.user_id = auth.uid()` or omitted split write checks),
-- caches auth.uid() via scalar subquery initplan inside is_account_member,
-- hardens notifications types, adds idempotent payment webhook event
-- tracking + decimal payment amounts, and provides an atomic DB-backed
-- rate-limit bucket RPC for serverless horizontal scaling.
-- ============================================================

-- 1) Optimize is_account_member with scalar initplan auth.uid() caching
CREATE OR REPLACE FUNCTION public.is_account_member(
  target_account_id UUID,
  min_role account_role_enum DEFAULT 'viewer'
) RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles p
    WHERE p.user_id = (SELECT auth.uid())
      AND p.account_id = target_account_id
      AND CASE p.account_role
            WHEN 'owner'  THEN 4
            WHEN 'admin'  THEN 3
            WHEN 'agent'  THEN 2
            WHEN 'viewer' THEN 1
          END
        >=
          CASE min_role
            WHEN 'owner'  THEN 4
            WHEN 'admin'  THEN 3
            WHEN 'agent'  THEN 2
            WHEN 'viewer' THEN 1
          END
  );
$$;

-- 2) Ensure optional tables (042/043/044/035/027) exist before tightening RLS
CREATE TABLE IF NOT EXISTS public.widget_configs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  greeting_text TEXT DEFAULT 'Hi! How can we help you?',
  prefilled_message TEXT DEFAULT 'Hi, I''m interested in your services',
  position TEXT DEFAULT 'bottom-right' CHECK (position IN ('bottom-right', 'bottom-left')),
  primary_color TEXT DEFAULT '#25D366',
  show_on_mobile BOOLEAN DEFAULT true,
  enabled BOOLEAN DEFAULT true,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now(),
  UNIQUE(account_id)
);

CREATE TABLE IF NOT EXISTS public.payment_configs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('razorpay', 'stripe')),
  api_key_id TEXT NOT NULL,
  api_key_secret TEXT NOT NULL,
  webhook_secret TEXT,
  is_active BOOLEAN DEFAULT true,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now(),
  UNIQUE(account_id, provider)
);

CREATE TABLE IF NOT EXISTS public.payment_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  contact_id UUID REFERENCES public.contacts(id) ON DELETE SET NULL,
  conversation_id UUID REFERENCES public.conversations(id) ON DELETE SET NULL,
  deal_id UUID REFERENCES public.deals(id) ON DELETE SET NULL,
  provider TEXT NOT NULL CHECK (provider IN ('razorpay', 'stripe')),
  provider_link_id TEXT NOT NULL,
  amount NUMERIC(12, 2) NOT NULL,
  currency TEXT NOT NULL DEFAULT 'INR',
  description TEXT,
  status TEXT NOT NULL DEFAULT 'created' CHECK (status IN ('created', 'paid', 'expired', 'cancelled')),
  payment_url TEXT NOT NULL,
  paid_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.routing_configs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  mode TEXT NOT NULL DEFAULT 'manual' CHECK (mode IN ('manual', 'round_robin', 'load_balance')),
  skip_offline BOOLEAN DEFAULT true,
  reassign_on_reopen BOOLEAN DEFAULT false,
  enabled BOOLEAN DEFAULT true,
  last_assigned_user_id UUID,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now(),
  UNIQUE(account_id)
);

CREATE TABLE IF NOT EXISTS public.follow_up_reminders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  conversation_id UUID REFERENCES public.conversations(id) ON DELETE SET NULL,
  kind TEXT NOT NULL DEFAULT 'follow_up',
  title TEXT NOT NULL,
  due_at TIMESTAMPTZ NOT NULL,
  completed_at TIMESTAMPTZ,
  notified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Fix 042_widget_configs RLS (profiles.id -> is_account_member)
ALTER TABLE public.widget_configs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "widget_configs_account_isolation" ON public.widget_configs;
DROP POLICY IF EXISTS widget_configs_select ON public.widget_configs;
DROP POLICY IF EXISTS widget_configs_insert ON public.widget_configs;
DROP POLICY IF EXISTS widget_configs_update ON public.widget_configs;
DROP POLICY IF EXISTS widget_configs_delete ON public.widget_configs;

CREATE POLICY widget_configs_select ON public.widget_configs
  FOR SELECT TO authenticated
  USING (public.is_account_member(account_id, 'viewer'));

CREATE POLICY widget_configs_insert ON public.widget_configs
  FOR INSERT TO authenticated
  WITH CHECK (public.is_account_member(account_id, 'admin'));

CREATE POLICY widget_configs_update ON public.widget_configs
  FOR UPDATE TO authenticated
  USING (public.is_account_member(account_id, 'admin'))
  WITH CHECK (public.is_account_member(account_id, 'admin'));

CREATE POLICY widget_configs_delete ON public.widget_configs
  FOR DELETE TO authenticated
  USING (public.is_account_member(account_id, 'admin'));

-- 3) Fix 043_payment_configs & payment_links RLS + decimal amount schema
ALTER TABLE public.payment_configs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "payment_configs_account_isolation" ON public.payment_configs;
DROP POLICY IF EXISTS payment_configs_select ON public.payment_configs;
DROP POLICY IF EXISTS payment_configs_insert ON public.payment_configs;
DROP POLICY IF EXISTS payment_configs_update ON public.payment_configs;
DROP POLICY IF EXISTS payment_configs_delete ON public.payment_configs;

-- Payment credentials are admin-only even for SELECT (server uses admin when agent creates a link)
CREATE POLICY payment_configs_select ON public.payment_configs
  FOR SELECT TO authenticated
  USING (public.is_account_member(account_id, 'admin'));

CREATE POLICY payment_configs_insert ON public.payment_configs
  FOR INSERT TO authenticated
  WITH CHECK (public.is_account_member(account_id, 'admin'));

CREATE POLICY payment_configs_update ON public.payment_configs
  FOR UPDATE TO authenticated
  USING (public.is_account_member(account_id, 'admin'))
  WITH CHECK (public.is_account_member(account_id, 'admin'));

CREATE POLICY payment_configs_delete ON public.payment_configs
  FOR DELETE TO authenticated
  USING (public.is_account_member(account_id, 'admin'));

ALTER TABLE public.payment_links ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "payment_links_account_isolation" ON public.payment_links;
DROP POLICY IF EXISTS payment_links_select ON public.payment_links;
DROP POLICY IF EXISTS payment_links_insert ON public.payment_links;
DROP POLICY IF EXISTS payment_links_update ON public.payment_links;
DROP POLICY IF EXISTS payment_links_delete ON public.payment_links;

CREATE POLICY payment_links_select ON public.payment_links
  FOR SELECT TO authenticated
  USING (public.is_account_member(account_id, 'viewer'));

CREATE POLICY payment_links_insert ON public.payment_links
  FOR INSERT TO authenticated
  WITH CHECK (public.is_account_member(account_id, 'agent'));

CREATE POLICY payment_links_update ON public.payment_links
  FOR UPDATE TO authenticated
  USING (public.is_account_member(account_id, 'agent'))
  WITH CHECK (public.is_account_member(account_id, 'agent'));

CREATE POLICY payment_links_delete ON public.payment_links
  FOR DELETE TO authenticated
  USING (public.is_account_member(account_id, 'admin'));

-- Support decimal major units (e.g. 99.50 USD / 499.00 INR) + minor units + provider payment ID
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

ALTER TABLE public.payment_links
  ADD COLUMN IF NOT EXISTS amount_minor BIGINT,
  ADD COLUMN IF NOT EXISTS provider_payment_id TEXT,
  ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE INDEX IF NOT EXISTS idx_payment_links_provider_link
  ON public.payment_links(provider, provider_link_id);

-- Idempotent log for Stripe / Razorpay webhook deliveries (service-role only)
CREATE TABLE IF NOT EXISTS public.payment_webhook_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID REFERENCES public.accounts(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('stripe', 'razorpay')),
  event_id TEXT NOT NULL,
  event_type TEXT DEFAULT '',
  payload JSONB,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(provider, event_id)
);

ALTER TABLE public.payment_webhook_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.payment_webhook_events FROM PUBLIC, anon, authenticated;

-- 4) Fix 044_routing_configs RLS + extend with capacity/SLA columns
ALTER TABLE public.routing_configs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "routing_configs_account_isolation" ON public.routing_configs;
DROP POLICY IF EXISTS routing_configs_select ON public.routing_configs;
DROP POLICY IF EXISTS routing_configs_insert ON public.routing_configs;
DROP POLICY IF EXISTS routing_configs_update ON public.routing_configs;
DROP POLICY IF EXISTS routing_configs_delete ON public.routing_configs;

CREATE POLICY routing_configs_select ON public.routing_configs
  FOR SELECT TO authenticated
  USING (public.is_account_member(account_id, 'viewer'));

CREATE POLICY routing_configs_insert ON public.routing_configs
  FOR INSERT TO authenticated
  WITH CHECK (public.is_account_member(account_id, 'admin'));

CREATE POLICY routing_configs_update ON public.routing_configs
  FOR UPDATE TO authenticated
  USING (public.is_account_member(account_id, 'admin'))
  WITH CHECK (public.is_account_member(account_id, 'admin'));

CREATE POLICY routing_configs_delete ON public.routing_configs
  FOR DELETE TO authenticated
  USING (public.is_account_member(account_id, 'admin'));

-- 5) Tighten follow_up_reminders RLS (prevent viewer DELETE)
DROP POLICY IF EXISTS follow_up_reminders_member_access ON public.follow_up_reminders;
DROP POLICY IF EXISTS follow_up_reminders_select ON public.follow_up_reminders;
DROP POLICY IF EXISTS follow_up_reminders_insert ON public.follow_up_reminders;
DROP POLICY IF EXISTS follow_up_reminders_update ON public.follow_up_reminders;
DROP POLICY IF EXISTS follow_up_reminders_delete ON public.follow_up_reminders;

CREATE POLICY follow_up_reminders_select ON public.follow_up_reminders
  FOR SELECT TO authenticated
  USING (public.is_account_member(account_id, 'viewer'));

CREATE POLICY follow_up_reminders_insert ON public.follow_up_reminders
  FOR INSERT TO authenticated
  WITH CHECK (public.is_account_member(account_id, 'agent'));

CREATE POLICY follow_up_reminders_update ON public.follow_up_reminders
  FOR UPDATE TO authenticated
  USING (public.is_account_member(account_id, 'agent'))
  WITH CHECK (public.is_account_member(account_id, 'agent'));

CREATE POLICY follow_up_reminders_delete ON public.follow_up_reminders
  FOR DELETE TO authenticated
  USING (public.is_account_member(account_id, 'agent'));

-- 6) Expand notifications type check for enterprise inbox + payment events
CREATE TABLE IF NOT EXISTS public.notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  type TEXT NOT NULL DEFAULT 'conversation_assigned',
  conversation_id UUID REFERENCES public.conversations(id) ON DELETE CASCADE,
  contact_id UUID REFERENCES public.contacts(id) ON DELETE SET NULL,
  actor_user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  body TEXT,
  read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

UPDATE public.notifications
SET type = 'conversation_assigned'
WHERE type IS NULL OR type NOT IN (
  'conversation_assigned',
  'follow_up_due',
  'sla_breach',
  'mention',
  'payment_received',
  'handoff_required'
);

ALTER TABLE public.notifications DROP CONSTRAINT IF EXISTS notifications_type_check;
ALTER TABLE public.notifications ADD CONSTRAINT notifications_type_check
  CHECK (type IN (
    'conversation_assigned',
    'follow_up_due',
    'sla_breach',
    'mention',
    'payment_received',
    'handoff_required'
  ));

-- 7) Postgres-backed fixed-window rate limiter for multi-instance serverless
CREATE TABLE IF NOT EXISTS public.rate_limit_buckets (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 1,
  reset_at TIMESTAMPTZ NOT NULL
);

ALTER TABLE public.rate_limit_buckets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.rate_limit_buckets FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.check_rate_limit_bucket(
  p_key TEXT,
  p_limit INTEGER,
  p_window_ms INTEGER
) RETURNS TABLE (
  allowed BOOLEAN,
  remaining INTEGER,
  reset_at_ms BIGINT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := clock_timestamp();
  v_new_reset TIMESTAMPTZ := v_now + (p_window_ms::TEXT || ' milliseconds')::INTERVAL;
  v_count INTEGER;
  v_reset TIMESTAMPTZ;
BEGIN
  IF random() < 0.01 THEN
    DELETE FROM public.rate_limit_buckets WHERE reset_at < v_now - INTERVAL '5 minutes';
  END IF;

  INSERT INTO public.rate_limit_buckets (key, count, reset_at)
  VALUES (p_key, 1, v_new_reset)
  ON CONFLICT (key) DO UPDATE
    SET
      count = CASE
        WHEN rate_limit_buckets.reset_at <= v_now THEN 1
        ELSE LEAST(p_limit + 1, rate_limit_buckets.count + 1)
      END,
      reset_at = CASE
        WHEN rate_limit_buckets.reset_at <= v_now THEN v_new_reset
        ELSE rate_limit_buckets.reset_at
      END
  RETURNING rate_limit_buckets.count, rate_limit_buckets.reset_at
  INTO v_count, v_reset;

  IF v_count > p_limit THEN
    RETURN QUERY SELECT false, 0, (EXTRACT(EPOCH FROM v_reset) * 1000)::BIGINT;
    RETURN;
  END IF;

  RETURN QUERY SELECT true, GREATEST(0, p_limit - v_count), (EXTRACT(EPOCH FROM v_reset) * 1000)::BIGINT;
END;
$$;

ALTER FUNCTION public.check_rate_limit_bucket(TEXT, INTEGER, INTEGER) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.check_rate_limit_bucket(TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_rate_limit_bucket(TEXT, INTEGER, INTEGER) TO service_role;
