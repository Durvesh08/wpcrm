-- ============================================================
-- 049: Workspace-Pooled AI Credits, Dual Cycle Reset, Hybrid RAG & Gaps
--
-- Fixes & enhancements:
--   1. Pool ai_usage_credits by workspace (`account_id`) so all team members
--      share the 15 Copilot + 1,000 Auto-Reply monthly quota cleanly.
--   2. Atomically reset BOTH `managed_copilot_count` AND
--      `managed_auto_reply_count` when crossing the workspace subscription
--      anniversary date via SECURITY DEFINER RPC.
--   3. Add workspace AI localization settings (workspace_timezone,
--      preferred_language) to `ai_configs`.
--   4. Add Hybrid RRF knowledge retrieval RPC (`match_ai_knowledge_hybrid`).
--   5. Add `ai_knowledge_gaps` table so ungrounded queries & handoffs
--      surface actionable KB coaching suggestions for admins.
-- ============================================================

-- 1. Workspace-pooled ai_usage_credits + dual monthly reset RPC
CREATE TABLE IF NOT EXISTS public.ai_usage_credits (
  id UUID DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE,
  managed_auto_reply_count INTEGER NOT NULL DEFAULT 0 CHECK (managed_auto_reply_count >= 0),
  managed_copilot_count INTEGER NOT NULL DEFAULT 0 CHECK (managed_copilot_count >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Replace legacy user_id PRIMARY KEY only if `id` is not already PK
ALTER TABLE public.ai_usage_credits
  ADD COLUMN IF NOT EXISTS id UUID DEFAULT gen_random_uuid(),
  ADD COLUMN IF NOT EXISTS account_id UUID REFERENCES public.accounts(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS subscription_anchor_date DATE NOT NULL DEFAULT CURRENT_DATE,
  ADD COLUMN IF NOT EXISTS last_reset_cycle TIMESTAMPTZ NOT NULL DEFAULT NOW();
UPDATE public.ai_usage_credits SET id = gen_random_uuid() WHERE id IS NULL;
DO $$
DECLARE
  v_pk_name TEXT;
  v_pk_col TEXT;
BEGIN
  SELECT tc.constraint_name, kcu.column_name
  INTO v_pk_name, v_pk_col
  FROM information_schema.table_constraints tc
  JOIN information_schema.key_column_usage kcu
    ON tc.constraint_name = kcu.constraint_name
   AND tc.table_schema = kcu.table_schema
  WHERE tc.table_schema = 'public'
    AND tc.table_name = 'ai_usage_credits'
    AND tc.constraint_type = 'PRIMARY KEY'
  LIMIT 1;

  IF v_pk_name IS NOT NULL AND v_pk_col <> 'id' THEN
    EXECUTE format('ALTER TABLE public.ai_usage_credits DROP CONSTRAINT %I', v_pk_name);
    ALTER TABLE public.ai_usage_credits ADD PRIMARY KEY (id);
  ELSIF v_pk_name IS NULL THEN
    ALTER TABLE public.ai_usage_credits ADD PRIMARY KEY (id);
  END IF;
END $$;
ALTER TABLE public.ai_usage_credits ALTER COLUMN user_id DROP NOT NULL;

UPDATE public.ai_usage_credits c
SET account_id = p.account_id
FROM public.profiles p
WHERE c.user_id = p.user_id
  AND c.account_id IS NULL;

-- Consolidate duplicate rows per workspace cleanly by surrogate `id`
-- before creating the unique index on `account_id`.
WITH aggregated AS (
  SELECT
    account_id,
    (array_agg(id ORDER BY created_at ASC NULLS LAST, id ASC))[1] AS keeper_id,
    COALESCE(SUM(managed_auto_reply_count), 0) AS total_auto_reply,
    COALESCE(SUM(managed_copilot_count), 0) AS total_copilot,
    MIN(subscription_anchor_date) AS anchor_date,
    MAX(last_reset_cycle) AS last_reset
  FROM public.ai_usage_credits
  WHERE account_id IS NOT NULL
  GROUP BY account_id
)
UPDATE public.ai_usage_credits c
SET managed_auto_reply_count = a.total_auto_reply,
    managed_copilot_count = a.total_copilot,
    subscription_anchor_date = COALESCE(a.anchor_date, CURRENT_DATE),
    last_reset_cycle = COALESCE(a.last_reset, NOW())
FROM aggregated a
WHERE c.id = a.keeper_id;

WITH ranked AS (
  SELECT id,
         ROW_NUMBER() OVER (
           PARTITION BY account_id
           ORDER BY created_at ASC NULLS LAST, id ASC
         ) AS rn
  FROM public.ai_usage_credits
  WHERE account_id IS NOT NULL
)
DELETE FROM public.ai_usage_credits c
USING ranked r
WHERE c.id = r.id
  AND r.rn > 1;

CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_usage_credits_account_unique
  ON public.ai_usage_credits (account_id)
  WHERE account_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public._compute_cycle_start(p_anchor DATE, p_now TIMESTAMPTZ DEFAULT NOW())
RETURNS TIMESTAMPTZ
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_today DATE := (p_now AT TIME ZONE 'UTC')::DATE;
  v_anchor_day INTEGER := EXTRACT(DAY FROM p_anchor)::INTEGER;
  v_month_start DATE := date_trunc('month', v_today)::DATE;
  v_this_month_last_day INTEGER;
  v_candidate DATE;
  v_prev_month_start DATE;
  v_prev_month_last_day INTEGER;
BEGIN
  v_this_month_last_day := EXTRACT(DAY FROM (v_month_start + INTERVAL '1 month - 1 day'))::INTEGER;
  v_candidate := v_month_start + (LEAST(v_anchor_day, v_this_month_last_day) - 1);
  IF v_candidate > v_today THEN
    v_prev_month_start := (v_month_start - INTERVAL '1 month')::DATE;
    v_prev_month_last_day := EXTRACT(DAY FROM (v_month_start - INTERVAL '1 day'))::INTEGER;
    v_candidate := v_prev_month_start + (LEAST(v_anchor_day, v_prev_month_last_day) - 1);
  END IF;
  RETURN (v_candidate::TIMESTAMP AT TIME ZONE 'UTC');
END;
$$;

CREATE OR REPLACE FUNCTION public._compute_next_cycle_start(p_anchor DATE, p_cycle_start TIMESTAMPTZ)
RETURNS TIMESTAMPTZ
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_next_month_start DATE := (date_trunc('month', (p_cycle_start AT TIME ZONE 'UTC')::DATE) + INTERVAL '1 month')::DATE;
  v_next_month_last_day INTEGER;
  v_anchor_day INTEGER := EXTRACT(DAY FROM p_anchor)::INTEGER;
BEGIN
  v_next_month_last_day := EXTRACT(DAY FROM (v_next_month_start + INTERVAL '1 month - 1 day'))::INTEGER;
  RETURN ((v_next_month_start + (LEAST(v_anchor_day, v_next_month_last_day) - 1))::TIMESTAMP AT TIME ZONE 'UTC');
END;
$$;

CREATE OR REPLACE FUNCTION public.claim_workspace_ai_credit(
  p_account_id UUID,
  p_user_id UUID,
  p_credit_kind TEXT,
  p_credit_limit INTEGER
)
RETURNS TABLE(
  allowed BOOLEAN,
  copilot_used INTEGER,
  auto_reply_used INTEGER,
  reset_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row public.ai_usage_credits%ROWTYPE;
  v_anchor DATE;
  v_cycle_start TIMESTAMPTZ;
  v_next_reset TIMESTAMPTZ;
BEGIN
  IF (SELECT auth.role()) <> 'service_role' AND NOT public.is_account_member(p_account_id) THEN
    RAISE EXCEPTION 'Forbidden' USING ERRCODE = '42501';
  END IF;

  SELECT created_at::DATE INTO v_anchor FROM public.accounts WHERE id = p_account_id;
  v_anchor := COALESCE(v_anchor, CURRENT_DATE);

  -- Adopt legacy un-linked user row first only if account has no row yet
  IF NOT EXISTS (SELECT 1 FROM public.ai_usage_credits WHERE account_id = p_account_id) THEN
    UPDATE public.ai_usage_credits
    SET account_id = p_account_id
    WHERE user_id = p_user_id
      AND account_id IS NULL;
  END IF;

  -- Ensure a workspace-pooled credit row exists
  INSERT INTO public.ai_usage_credits (user_id, account_id, subscription_anchor_date, last_reset_cycle)
  VALUES (p_user_id, p_account_id, v_anchor, public._compute_cycle_start(v_anchor, NOW()))
  ON CONFLICT (account_id) WHERE account_id IS NOT NULL DO NOTHING;

  SELECT *
  INTO v_row
  FROM public.ai_usage_credits
  WHERE account_id = p_account_id
  FOR UPDATE;

  v_cycle_start := public._compute_cycle_start(COALESCE(v_row.subscription_anchor_date, v_anchor), NOW());
  v_next_reset := public._compute_next_cycle_start(COALESCE(v_row.subscription_anchor_date, v_anchor), v_cycle_start);

  IF v_row.last_reset_cycle IS NULL OR v_row.last_reset_cycle < v_cycle_start THEN
    v_row.managed_copilot_count := 0;
    v_row.managed_auto_reply_count := 0;
    v_row.last_reset_cycle := v_cycle_start;

    UPDATE public.ai_usage_credits
    SET managed_copilot_count = 0,
        managed_auto_reply_count = 0,
        last_reset_cycle = v_cycle_start,
        updated_at = NOW()
    WHERE account_id = p_account_id;
  END IF;

  IF p_credit_kind = 'auto_reply' THEN
    IF v_row.managed_auto_reply_count >= p_credit_limit THEN
      allowed := FALSE;
    ELSE
      v_row.managed_auto_reply_count := v_row.managed_auto_reply_count + 1;
      UPDATE public.ai_usage_credits
      SET managed_auto_reply_count = v_row.managed_auto_reply_count, updated_at = NOW()
      WHERE account_id = p_account_id;
      allowed := TRUE;
    END IF;
  ELSE
    IF v_row.managed_copilot_count >= p_credit_limit THEN
      allowed := FALSE;
    ELSE
      v_row.managed_copilot_count := v_row.managed_copilot_count + 1;
      UPDATE public.ai_usage_credits
      SET managed_copilot_count = v_row.managed_copilot_count, updated_at = NOW()
      WHERE account_id = p_account_id;
      allowed := TRUE;
    END IF;
  END IF;

  copilot_used := v_row.managed_copilot_count;
  auto_reply_used := v_row.managed_auto_reply_count;
  reset_at := v_next_reset;
  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_workspace_ai_credit(UUID, UUID, TEXT, INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.claim_workspace_ai_credit(UUID, UUID, TEXT, INTEGER) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.get_workspace_ai_usage(
  p_account_id UUID,
  p_user_id UUID
)
RETURNS TABLE(
  copilot_used INTEGER,
  auto_reply_used INTEGER,
  reset_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row public.ai_usage_credits%ROWTYPE;
  v_anchor DATE;
  v_cycle_start TIMESTAMPTZ;
BEGIN
  IF (SELECT auth.role()) <> 'service_role' AND NOT public.is_account_member(p_account_id) THEN
    RAISE EXCEPTION 'Forbidden' USING ERRCODE = '42501';
  END IF;

  SELECT created_at::DATE INTO v_anchor FROM public.accounts WHERE id = p_account_id;
  v_anchor := COALESCE(v_anchor, CURRENT_DATE);

  IF NOT EXISTS (SELECT 1 FROM public.ai_usage_credits WHERE account_id = p_account_id) THEN
    UPDATE public.ai_usage_credits
    SET account_id = p_account_id
    WHERE user_id = p_user_id
      AND account_id IS NULL;
  END IF;

  INSERT INTO public.ai_usage_credits (user_id, account_id, subscription_anchor_date, last_reset_cycle)
  VALUES (p_user_id, p_account_id, v_anchor, public._compute_cycle_start(v_anchor, NOW()))
  ON CONFLICT (account_id) WHERE account_id IS NOT NULL DO NOTHING;

  SELECT * INTO v_row FROM public.ai_usage_credits WHERE account_id = p_account_id;
  v_cycle_start := public._compute_cycle_start(COALESCE(v_row.subscription_anchor_date, v_anchor), NOW());

  IF v_row.last_reset_cycle IS NULL OR v_row.last_reset_cycle < v_cycle_start THEN
    copilot_used := 0;
    auto_reply_used := 0;
  ELSE
    copilot_used := COALESCE(v_row.managed_copilot_count, 0);
    auto_reply_used := COALESCE(v_row.managed_auto_reply_count, 0);
  END IF;

  reset_at := public._compute_next_cycle_start(
    COALESCE(v_row.subscription_anchor_date, v_anchor),
    v_cycle_start
  );
  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION public.get_workspace_ai_usage(UUID, UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_workspace_ai_usage(UUID, UUID) TO authenticated, service_role;

-- 2. Workspace AI localization & customization columns
ALTER TABLE public.ai_configs
  ADD COLUMN IF NOT EXISTS workspace_timezone TEXT NOT NULL DEFAULT 'UTC',
  ADD COLUMN IF NOT EXISTS preferred_language TEXT NOT NULL DEFAULT 'English';

-- 3. Hybrid Reciprocal Rank Fusion (RRF) RAG RPC
CREATE OR REPLACE FUNCTION public.match_ai_knowledge_hybrid(
  p_account_id UUID,
  p_query TEXT,
  p_query_embedding TEXT DEFAULT NULL,
  p_match_count INTEGER DEFAULT 5,
  p_rrf_k INTEGER DEFAULT 60
)
RETURNS TABLE (id UUID, content TEXT, rrf_score DOUBLE PRECISION)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, extensions
AS $$
  WITH fts_hits AS (
    SELECT
      c.id,
      c.content,
      ROW_NUMBER() OVER (ORDER BY ts_rank(c.fts, plainto_tsquery('simple', p_query)) DESC) AS rnk
    FROM public.ai_knowledge_chunks c
    WHERE c.account_id = p_account_id
      AND ((SELECT auth.role()) = 'service_role' OR public.is_account_member(p_account_id))
      AND c.fts @@ plainto_tsquery('simple', p_query)
    LIMIT GREATEST(p_match_count * 3, 10)
  ),
  sem_hits AS (
    SELECT
      c.id,
      c.content,
      ROW_NUMBER() OVER (ORDER BY c.embedding <=> p_query_embedding::vector(1536) ASC) AS rnk
    FROM public.ai_knowledge_chunks c
    WHERE p_query_embedding IS NOT NULL
      AND c.account_id = p_account_id
      AND ((SELECT auth.role()) = 'service_role' OR public.is_account_member(p_account_id))
      AND c.embedding IS NOT NULL
    LIMIT GREATEST(p_match_count * 3, 10)
  ),
  combined AS (
    SELECT id, content, 1.0 / (p_rrf_k + rnk) AS score FROM fts_hits
    UNION ALL
    SELECT id, content, 1.0 / (p_rrf_k + rnk) AS score FROM sem_hits
  )
  SELECT
    id,
    MIN(content) AS content,
    SUM(score)::DOUBLE PRECISION AS rrf_score
  FROM combined
  GROUP BY id
  ORDER BY rrf_score DESC
  LIMIT GREATEST(p_match_count, 0);
$$;

REVOKE ALL ON FUNCTION public.match_ai_knowledge_hybrid(UUID, TEXT, TEXT, INTEGER, INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.match_ai_knowledge_hybrid(UUID, TEXT, TEXT, INTEGER, INTEGER) TO authenticated, service_role;

-- 4. AI Coaching Gaps table (captures ungrounded questions & handoffs)
CREATE TABLE IF NOT EXISTS public.ai_knowledge_gaps (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  conversation_id UUID REFERENCES public.conversations(id) ON DELETE SET NULL,
  question TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT 'ungrounded' CHECK (reason IN ('ungrounded', 'handoff')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ai_knowledge_gaps_account
  ON public.ai_knowledge_gaps (account_id, status, created_at DESC);

ALTER TABLE public.ai_knowledge_gaps ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Members read ai knowledge gaps" ON public.ai_knowledge_gaps;
DROP POLICY IF EXISTS "Admins manage ai knowledge gaps" ON public.ai_knowledge_gaps;
CREATE POLICY "Members read ai knowledge gaps"
  ON public.ai_knowledge_gaps FOR SELECT TO authenticated
  USING (is_account_member(account_id, 'viewer'));
CREATE POLICY "Admins manage ai knowledge gaps"
  ON public.ai_knowledge_gaps FOR ALL TO authenticated
  USING (is_account_member(account_id, 'admin'))
  WITH CHECK (is_account_member(account_id, 'admin'));
