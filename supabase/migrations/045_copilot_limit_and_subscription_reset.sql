-- 045_copilot_limit_and_subscription_reset.sql
-- Reduce included Copilot allowance to 15 requests and automatically reset each subscription cycle

-- Add subscription period tracking columns if not already present
ALTER TABLE public.ai_usage_credits
  ADD COLUMN IF NOT EXISTS period_start timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS period_end timestamptz NOT NULL DEFAULT (now() + interval '1 month'),
  ADD COLUMN IF NOT EXISTS subscription_date timestamptz DEFAULT now();

-- Update claim_managed_ai_credit RPC function
CREATE OR REPLACE FUNCTION public.claim_managed_ai_credit(
  target_user_id uuid,
  credit_kind text,
  credit_limit integer
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  claim_succeeded boolean := false;
  expected_limit integer;
  cur_period_start timestamptz;
  cur_period_end timestamptz;
BEGIN
  expected_limit := CASE credit_kind
    WHEN 'auto_reply' THEN 1000
    WHEN 'copilot' THEN 15
    ELSE NULL
  END;

  IF auth.role() <> 'service_role' AND target_user_id <> auth.uid() THEN
    RAISE EXCEPTION 'Cannot claim credits for another user';
  END IF;

  -- Allow calling with either new limit 15 or previous limit 50 during client transition
  IF expected_limit IS NULL OR (credit_limit <> expected_limit AND NOT (credit_kind = 'copilot' AND credit_limit IN (15, 50))) THEN
    RAISE EXCEPTION 'Invalid managed AI credit claim';
  END IF;

  INSERT INTO public.ai_usage_credits (user_id, period_start, period_end, subscription_date)
  VALUES (target_user_id, now(), now() + interval '1 month', now())
  ON CONFLICT (user_id) DO NOTHING;

  -- Check if current time has passed the period_end (monthly subscription billing date)
  SELECT period_start, period_end INTO cur_period_start, cur_period_end
  FROM public.ai_usage_credits
  WHERE user_id = target_user_id;

  IF cur_period_end IS NOT NULL AND now() >= cur_period_end THEN
    -- Advance period to current cycle and reset copilot counter to 0
    WHILE cur_period_end <= now() LOOP
      cur_period_start := cur_period_end;
      cur_period_end := cur_period_end + interval '1 month';
    END LOOP;

    UPDATE public.ai_usage_credits
      SET managed_copilot_count = 0,
          period_start = cur_period_start,
          period_end = cur_period_end,
          updated_at = now()
      WHERE user_id = target_user_id;
  END IF;

  IF credit_kind = 'auto_reply' THEN
    UPDATE public.ai_usage_credits
      SET managed_auto_reply_count = managed_auto_reply_count + 1, updated_at = now()
      WHERE user_id = target_user_id AND managed_auto_reply_count < 1000
      RETURNING true INTO claim_succeeded;
  ELSE
    -- Copilot allowance is 15 requests per subscription cycle
    UPDATE public.ai_usage_credits
      SET managed_copilot_count = managed_copilot_count + 1, updated_at = now()
      WHERE user_id = target_user_id AND managed_copilot_count < 15
      RETURNING true INTO claim_succeeded;
  END IF;

  RETURN COALESCE(claim_succeeded, false);
END;
$$;

ALTER FUNCTION public.claim_managed_ai_credit(uuid, text, integer) OWNER TO postgres;
GRANT EXECUTE ON FUNCTION public.claim_managed_ai_credit(uuid, text, integer) TO authenticated, service_role;
