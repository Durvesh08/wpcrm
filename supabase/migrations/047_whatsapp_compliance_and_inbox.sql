-- ============================================================
-- 047: WhatsApp Cloud API Compliance, Inbox Durability & Audit Events
--
-- Fixes & enhancements:
--   1. Allow 'note' on messages.content_type for internal agent notes.
--   2. Add account_id, error_code, error_message on messages + partial
--      unique index on (account_id, message_id) for inbound/outbound
--      wamid idempotency + fast conversation timeline index.
--   3. Add atomic monotonic advance_message_status() &
--      increment_conversation_unread() RPCs (service_role only).
--   4. Add contacts Meta compliance fields (bsuid, marketing/utility
--      opt-in status, opted_out_at, timezone).
--   5. Add conversations 24h CSW (last_customer_message_at), 7-day
--      Free Entry Point (free_entry_point_expires_at), snoozed_until
--      + 'snoozed' status, and SLA tracking columns + backfill.
--   6. Add whatsapp_config.display_phone_number and workspace-scoped
--      unique constraint on message_templates(account_id, name, language).
--   7. Add shared workspace quick_replies & conversation_events tables.
-- ============================================================

-- 1. Messages: allow internal notes ('note'), add tenancy + error columns
UPDATE messages
SET content_type = 'text'
WHERE content_type IS NULL OR content_type NOT IN (
  'text', 'image', 'document', 'audio', 'video',
  'location', 'template', 'interactive', 'note'
);

ALTER TABLE messages DROP CONSTRAINT IF EXISTS messages_content_type_check;
ALTER TABLE messages
  ADD CONSTRAINT messages_content_type_check
  CHECK (content_type IN (
    'text', 'image', 'document', 'audio', 'video',
    'location', 'template', 'interactive', 'note'
  ));

ALTER TABLE messages
  ADD COLUMN IF NOT EXISTS account_id UUID REFERENCES accounts(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS error_code TEXT,
  ADD COLUMN IF NOT EXISTS error_message TEXT;

UPDATE messages m
SET account_id = c.account_id
FROM conversations c
WHERE m.conversation_id = c.id
  AND m.account_id IS NULL;

-- Deduplicate any pre-existing duplicate (account_id, message_id) rows
-- before creating the partial unique index (keeps the oldest row).
WITH ranked AS (
  SELECT id,
         ROW_NUMBER() OVER (
           PARTITION BY account_id, message_id
           ORDER BY created_at ASC, id ASC
         ) AS rn
  FROM messages
  WHERE message_id IS NOT NULL
    AND account_id IS NOT NULL
)
DELETE FROM messages m
USING ranked r
WHERE m.id = r.id
  AND r.rn > 1;

CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_account_wamid_unique
  ON messages (account_id, message_id)
  WHERE message_id IS NOT NULL AND account_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_messages_conv_created
  ON messages (conversation_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_messages_account_created
  ON messages (account_id, created_at DESC);

-- 2. Atomic RPCs for webhook ingestion & delivery receipts (service_role only)
CREATE OR REPLACE FUNCTION public.advance_message_status(
  p_account_id UUID,
  p_wamid TEXT,
  p_status TEXT,
  p_error_code TEXT DEFAULT NULL,
  p_error_message TEXT DEFAULT NULL
)
RETURNS TABLE(updated BOOLEAN, conversation_id UUID, internal_id UUID)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_new_rank INTEGER;
  v_row RECORD;
BEGIN
  v_new_rank := CASE p_status
    WHEN 'sending' THEN 0
    WHEN 'sent' THEN 1
    WHEN 'delivered' THEN 2
    WHEN 'read' THEN 3
    WHEN 'failed' THEN 1
    ELSE -1
  END;

  IF v_new_rank < 0 THEN
    RETURN;
  END IF;

  SELECT m.id, m.conversation_id, m.status
  INTO v_row
  FROM public.messages m
  LEFT JOIN public.conversations c ON c.id = m.conversation_id
  WHERE m.message_id = p_wamid
    AND COALESCE(m.account_id, c.account_id) = p_account_id
  ORDER BY m.created_at ASC
  LIMIT 1
  FOR UPDATE OF m;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  -- Never regress delivered/read -> sent/failed, or overwrite identical status.
  IF (
    (v_row.status = 'sending' AND p_status IN ('sent', 'delivered', 'read', 'failed')) OR
    (v_row.status = 'sent' AND p_status IN ('delivered', 'read', 'failed')) OR
    (v_row.status = 'delivered' AND p_status = 'read')
  ) THEN
    UPDATE public.messages
    SET status = p_status,
        error_code = CASE WHEN p_status = 'failed' THEN COALESCE(p_error_code, error_code) ELSE error_code END,
        error_message = CASE WHEN p_status = 'failed' THEN COALESCE(p_error_message, error_message) ELSE error_message END
    WHERE id = v_row.id;

    updated := TRUE;
  ELSE
    updated := FALSE;
  END IF;

  conversation_id := v_row.conversation_id;
  internal_id := v_row.id;
  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION public.advance_message_status(UUID, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.advance_message_status(UUID, TEXT, TEXT, TEXT, TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.increment_conversation_unread(p_conversation_id UUID)
RETURNS INTEGER
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  UPDATE public.conversations
  SET unread_count = COALESCE(unread_count, 0) + 1,
      updated_at = NOW()
  WHERE id = p_conversation_id
  RETURNING unread_count;
$$;

REVOKE ALL ON FUNCTION public.increment_conversation_unread(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.increment_conversation_unread(UUID) TO service_role;

-- 3. Contacts compliance & Meta Business-Scoped User ID (BSUID)
ALTER TABLE contacts
  ADD COLUMN IF NOT EXISTS bsuid TEXT,
  ADD COLUMN IF NOT EXISTS marketing_opt_in_status TEXT NOT NULL DEFAULT 'opted_in',
  ADD COLUMN IF NOT EXISTS utility_opt_in_status TEXT NOT NULL DEFAULT 'opted_in',
  ADD COLUMN IF NOT EXISTS opted_out_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS timezone TEXT;

ALTER TABLE contacts DROP CONSTRAINT IF EXISTS contacts_marketing_opt_in_status_check;
ALTER TABLE contacts
  ADD CONSTRAINT contacts_marketing_opt_in_status_check
  CHECK (marketing_opt_in_status IN ('opted_in', 'opted_out', 'pending'));

ALTER TABLE contacts DROP CONSTRAINT IF EXISTS contacts_utility_opt_in_status_check;
ALTER TABLE contacts
  ADD CONSTRAINT contacts_utility_opt_in_status_check
  CHECK (utility_opt_in_status IN ('opted_in', 'opted_out', 'pending'));

CREATE UNIQUE INDEX IF NOT EXISTS idx_contacts_account_bsuid
  ON contacts (account_id, bsuid)
  WHERE bsuid IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_contacts_account_opt_in
  ON contacts (account_id, marketing_opt_in_status);

-- 4. Conversations CSW, FEP, Snooze & SLA timestamps
UPDATE conversations
SET status = 'closed'
WHERE status IS NULL OR status NOT IN ('open', 'pending', 'closed', 'snoozed');

ALTER TABLE conversations DROP CONSTRAINT IF EXISTS conversations_status_check;
ALTER TABLE conversations
  ADD CONSTRAINT conversations_status_check
  CHECK (status IN ('open', 'pending', 'closed', 'snoozed'));

ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS is_pinned BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS last_customer_message_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS free_entry_point_expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS snoozed_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS sla_first_response_due_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS sla_next_response_due_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS sla_breached_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS first_responded_at TIMESTAMPTZ;

UPDATE conversations c
SET last_customer_message_at = sub.max_ts
FROM (
  SELECT conversation_id, MAX(created_at) AS max_ts
  FROM messages
  WHERE sender_type = 'customer'
    AND content_type <> 'note'
  GROUP BY conversation_id
) sub
WHERE c.id = sub.conversation_id
  AND c.last_customer_message_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_conversations_account_snoozed
  ON conversations (account_id, snoozed_until)
  WHERE snoozed_until IS NOT NULL AND status = 'snoozed';

CREATE INDEX IF NOT EXISTS idx_conversations_account_last_msg
  ON conversations (account_id, is_pinned DESC, last_message_at DESC);

-- 5. WhatsApp config cached display phone + workspace-scoped message_templates index
ALTER TABLE whatsapp_config
  ADD COLUMN IF NOT EXISTS display_phone_number TEXT;

DROP INDEX IF EXISTS message_templates_user_name_language_key;

WITH ranked_tpl AS (
  SELECT id,
         ROW_NUMBER() OVER (
           PARTITION BY account_id, name, language
           ORDER BY updated_at DESC NULLS LAST, created_at DESC NULLS LAST, id DESC
         ) AS rn
  FROM message_templates
  WHERE account_id IS NOT NULL
)
DELETE FROM message_templates mt
USING ranked_tpl r
WHERE mt.id = r.id
  AND r.rn > 1;

CREATE UNIQUE INDEX IF NOT EXISTS message_templates_account_name_language_key
  ON message_templates (account_id, name, language)
  WHERE account_id IS NOT NULL;

-- 6. Shared workspace quick replies (replaces browser-only localStorage)
CREATE TABLE IF NOT EXISTS quick_replies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  shortcut TEXT NOT NULL,
  title TEXT,
  content TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'general',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (account_id, shortcut)
);

CREATE INDEX IF NOT EXISTS idx_quick_replies_account
  ON quick_replies (account_id, shortcut);

ALTER TABLE quick_replies ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Members view quick replies" ON quick_replies;
DROP POLICY IF EXISTS "Agents manage quick replies" ON quick_replies;
CREATE POLICY "Members view quick replies"
  ON quick_replies FOR SELECT TO authenticated
  USING (is_account_member(account_id, 'viewer'));
CREATE POLICY "Agents manage quick replies"
  ON quick_replies FOR ALL TO authenticated
  USING (is_account_member(account_id, 'agent'))
  WITH CHECK (is_account_member(account_id, 'agent'));

-- 7. Conversation audit timeline events
CREATE TABLE IF NOT EXISTS conversation_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  actor_user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  event_type TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_conversation_events_conv
  ON conversation_events (conversation_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_conversation_events_account
  ON conversation_events (account_id, created_at DESC);

ALTER TABLE conversation_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Members view conversation events" ON conversation_events;
DROP POLICY IF EXISTS "Agents insert conversation events" ON conversation_events;
CREATE POLICY "Members view conversation events"
  ON conversation_events FOR SELECT TO authenticated
  USING (is_account_member(account_id, 'viewer'));
CREATE POLICY "Agents insert conversation events"
  ON conversation_events FOR INSERT TO authenticated
  WITH CHECK (is_account_member(account_id, 'agent'));
