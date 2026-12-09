-- ============================================================
-- 048: Routing Atomicity, Capacity/Skill Rules, SLA & Reminder Queues
-- ============================================================

-- 1. Routing configuration extensions (SLA targets, agent capacity,
--    reopen behavior, and tag-to-agent skill rules)
ALTER TABLE public.routing_configs
  ADD COLUMN IF NOT EXISTS last_assigned_user_id UUID,
  ADD COLUMN IF NOT EXISTS sla_first_response_minutes INTEGER NOT NULL DEFAULT 15,
  ADD COLUMN IF NOT EXISTS sla_next_response_minutes INTEGER NOT NULL DEFAULT 60,
  ADD COLUMN IF NOT EXISTS max_open_per_agent INTEGER NOT NULL DEFAULT 25,
  ADD COLUMN IF NOT EXISTS reassign_on_reopen BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS skill_tag_routes JSONB NOT NULL DEFAULT '[]'::jsonb;

-- 2. Atomic round-robin pointer claim RPC (avoids read-modify-write races)
CREATE OR REPLACE FUNCTION public.claim_next_round_robin_agent(
  p_account_id UUID,
  p_candidate_ids UUID[]
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_last UUID;
  v_idx INTEGER;
  v_next UUID;
  v_len INTEGER;
BEGIN
  v_len := COALESCE(array_length(p_candidate_ids, 1), 0);
  IF v_len = 0 THEN
    RETURN NULL;
  END IF;

  SELECT last_assigned_user_id
  INTO v_last
  FROM public.routing_configs
  WHERE account_id = p_account_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN p_candidate_ids[1];
  END IF;

  v_next := p_candidate_ids[1];
  IF v_last IS NOT NULL THEN
    FOR v_idx IN 1..v_len LOOP
      IF p_candidate_ids[v_idx] = v_last THEN
        v_next := p_candidate_ids[(v_idx % v_len) + 1];
        EXIT;
      END IF;
    END LOOP;
  END IF;

  UPDATE public.routing_configs
  SET last_assigned_user_id = v_next,
      updated_at = NOW()
  WHERE account_id = p_account_id;

  RETURN v_next;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_next_round_robin_agent(UUID, UUID[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.claim_next_round_robin_agent(UUID, UUID[]) TO service_role;

-- 3. Reminder due-notification tracking column & partial index
ALTER TABLE public.follow_up_reminders
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'scheduled',
  ADD COLUMN IF NOT EXISTS notified_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_follow_up_reminders_notify_due
  ON public.follow_up_reminders (due_at)
  WHERE status = 'scheduled' AND notified_at IS NULL;

-- 4. SLA & Snooze sweep indexes on conversations
CREATE INDEX IF NOT EXISTS idx_conversations_sla_pending
  ON public.conversations (account_id, sla_next_response_due_at)
  WHERE status IN ('open', 'pending') AND sla_breached_at IS NULL;
