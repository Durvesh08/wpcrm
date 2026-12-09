'use client';

import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';
import { maskPhoneNumber, formatContactIdentifier } from '@/lib/auth/phone-mask';
import { usePresence } from '@/hooks/use-presence';
import { PresenceDot } from '@/components/presence/presence-dot';
import { presenceLabel } from '@/lib/presence';
import { cn } from '@/lib/utils';
import type {
  Conversation,
  Message,
  MessageReaction,
  Contact,
  ConversationStatus,
  MessageTemplate,
  Profile,
} from '@/types';
import {
  MessageSquare,
  ChevronDown,
  UserPlus,
  Check,
  Clock,
  ArrowLeft,
  RefreshCw,
  PanelRightOpen,
  PanelRightClose,
  Pin,
  Tag,
  MoreVertical,
  Phone,
  AlarmClock,
  Users,
} from 'lucide-react';
import { format, isToday, isYesterday } from 'date-fns';
import { computeSessionWindow } from '@/lib/whatsapp/compliance';
import { Badge } from '@/components/ui/badge';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { MessageBubble } from './message-bubble';
import type { TranslationSettings } from './message-bubble';
import { MessageActions } from './message-actions';
import {
  MessageComposer,
  CHAT_MEDIA_BUCKET,
  type SendMediaPayload,
} from './message-composer';
import { deleteAccountMedia } from '@/lib/storage/upload-media';
import { TemplatePicker } from './template-picker';
import { buildReplyPreview } from './reply-quote';
import { toast } from 'sonner';

interface ReplyDraft {
  id: string;
  authorLabel: string;
  preview: string;
}

function renderTemplateBody(body: string, params: string[]): string {
  return body.replace(/\{\{(\d+)\}\}/g, (_, raw) => {
    const idx = Number(raw) - 1;
    return params[idx] ?? `{{${raw}}}`;
  });
}

interface MessageThreadProps {
  conversation: Conversation | null;
  contact: Contact | null;
  messages: Message[];
  onMessagesLoaded: (messages: Message[]) => void;
  onNewMessage: (message: Message) => void;
  onUpdateMessage: (id: string, updates: Partial<Message>) => void;
  onStatusChange: (conversationId: string, status: ConversationStatus) => void;
  onAssignChange: (
    conversationId: string,
    assignedAgentId: string | null
  ) => void;
  onConversationPatch?: (
    conversationId: string,
    patch: Partial<Conversation>
  ) => void;
  /**
   * On mobile, the thread is shown full-screen with the conversation list
   * hidden. This callback lets the page deselect the active conversation
   * and reveal the list again. Rendered as a back-arrow in the header on
   * mobile only.
   */
  onBack?: () => void;
  /**
   * Increment to force the messages + reactions fetch effects to refire.
   * Parent bumps this on realtime reconnect / tab visibility → visible
   * so the open thread catches up on any events sent while the WS was
   * disconnected or the tab was throttled. Optional so existing callers
   * keep working.
   */
  resyncToken?: number;
  /**
   * Fired by the manual-refresh button in the thread header. The parent
   * typically bumps the same `resyncToken` it controls — this gives the
   * user a way to force a refetch when they suspect realtime missed an
   * event (or they're impatient). Optional so existing callers keep
   * working; the button is only rendered when this is provided.
   */
  onRefresh?: () => void;
  /**
   * Desktop-only contact-panel toggle. The page owns the open/closed
   * state (it's the one that renders the sidebar), so the thread just
   * reflects it and asks the page to flip it. Both optional so existing
   * callers keep working; the toggle button only renders when
   * `onToggleContactPanel` is wired up.
   */
  contactPanelOpen?: boolean;
  onToggleContactPanel?: () => void;
}

function formatDateSeparator(dateStr: string): string {
  const date = new Date(dateStr);
  if (isToday(date)) return 'Today';
  if (isYesterday(date)) return 'Yesterday';
  return format(date, 'MMMM d, yyyy');
}

function groupMessagesByDate(messages: Message[]) {
  const groups: { date: string; messages: Message[] }[] = [];
  let currentDate = '';

  for (const msg of messages) {
    const day = format(new Date(msg.created_at), 'yyyy-MM-dd');
    if (day !== currentDate) {
      currentDate = day;
      groups.push({ date: msg.created_at, messages: [msg] });
    } else {
      groups[groups.length - 1].messages.push(msg);
    }
  }

  return groups;
}

const STATUS_OPTIONS: {
  label: string;
  value: ConversationStatus;
  color: string;
}[] = [
  { label: 'Open', value: 'open', color: 'text-primary' },
  { label: 'Pending', value: 'pending', color: 'text-amber-400' },
  { label: 'Snoozed', value: 'snoozed', color: 'text-sky-400' },
  { label: 'Closed', value: 'closed', color: 'text-muted-foreground' },
];

const CHAT_LABELS = [
  'Hot Lead',
  'Follow up',
  'Important',
  'Payment',
  'Support',
];

/**
 * WhatsApp-style doodle background applied to the chat area (both the
 * active thread and the empty state). The SVG tile lives at
 * `/public/inbox-doodle.svg`; the slate-950 colour sits underneath so
 * the doodles read as a subtle pattern rather than a stark grid.
 *
 * Defined once at module scope so the two render paths can't drift —
 * if we ever switch the asset, both spots update together.
 */
const DOODLE_BG_CLASSES = 'zovaix-whatsapp-chat-surface';

function hiddenMessagesKey(userId: string | undefined, conversationId: string) {
  return `zovaix:hidden-messages:${userId ?? 'anonymous'}:${conversationId}`;
}

function AssignDropdownContent({ 
  profiles, 
  assignedAgentId, 
  userId, 
  onAssign 
}: { 
  profiles: Profile[]; 
  assignedAgentId: string | null; 
  userId: string | undefined;
  onAssign: (agentId: string | null) => void;
}) {
  const { getPresence, getRow, now } = usePresence();
  return (
    <>
      {profiles.length === 0 ? (
        <DropdownMenuItem
          disabled
          className="text-muted-foreground text-sm"
        >
          No teammates available
        </DropdownMenuItem>
      ) : (
        profiles.map((p) => {
          const isSelected = p.user_id === assignedAgentId;
          const presence = getPresence(p.user_id);
          return (
            <DropdownMenuItem
              key={p.id}
              onClick={() => onAssign(p.user_id)}
              className={cn(
                'text-sm',
                isSelected ? 'text-primary' : 'text-popover-foreground'
              )}
            >
              <PresenceDot
                status={presence}
                label={presenceLabel(
                  presence,
                  getRow(p.user_id)?.last_seen_at ?? null,
                  now
                )}
                className="mr-2"
              />
              <span className="flex-1">
                {p.full_name}
                {p.user_id === userId ? ' (me)' : ''}
              </span>
              {isSelected && <Check className="ml-2 h-3 w-3" />}
            </DropdownMenuItem>
          );
        })
      )}
      {assignedAgentId && (
        <>
          <DropdownMenuSeparator className="bg-border" />
          <DropdownMenuItem
            onClick={() => onAssign(null)}
            className="text-muted-foreground text-sm"
          >
            Unassign
          </DropdownMenuItem>
        </>
      )}
    </>
  );
}

export function MessageThread({
  conversation,
  contact,
  messages,
  onMessagesLoaded,
  onNewMessage,
  onUpdateMessage,
  onStatusChange,
  onAssignChange,
  onConversationPatch,
  onBack,
  resyncToken = 0,
  onRefresh,
  contactPanelOpen,
  onToggleContactPanel,
}: MessageThreadProps) {
  const { user, canViewRawPhoneNumbers } = useAuth();
  const [loading, setLoading] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [templateModalOpen, setTemplateModalOpen] = useState(false);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [reactions, setReactions] = useState<MessageReaction[]>([]);
  const [translation, setTranslation] = useState<TranslationSettings>({
    enabled: false,
    targetLanguage: 'English',
  });
  // Purely visual spin state for the manual-refresh button. The actual
  // refetch is fire-and-forget through `onRefresh` (which bumps the
  // parent's resyncToken); the 700ms spin is just feedback so the click
  // doesn't feel like a no-op. Cleared via the timer ref on unmount.
  const [isRefreshing, setIsRefreshing] = useState(false);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (refreshTimerRef.current !== null) {
        clearTimeout(refreshTimerRef.current);
      }
    };
  }, []);
  const handleRefreshClick = useCallback(() => {
    if (isRefreshing || !onRefresh) return;
    setIsRefreshing(true);
    onRefresh();
    refreshTimerRef.current = setTimeout(() => {
      setIsRefreshing(false);
      refreshTimerRef.current = null;
    }, 700);
  }, [isRefreshing, onRefresh]);
  const [replyTo, setReplyTo] = useState<ReplyDraft | null>(null);
  const [hiddenMessageIds, setHiddenMessageIds] = useState<Set<string>>(
    () => new Set()
  );

  // Profiles are bounded by RLS to rows the current user is allowed to
  // see — today that's just the current user, but the dropdown keeps the
  // shape ready for shared-team workspaces without a refactor.
  useEffect(() => {
    let cancelled = false;
    const supabase = createClient();
    supabase
      .from('profiles')
      .select('*')
      .order('full_name')
      .then(({ data, error }) => {
        if (cancelled) return;
        if (error) {
          console.error('Failed to fetch profiles:', error);
          return;
        }
        setProfiles((data as Profile[]) ?? []);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/translation/config')
      .then(async (res) => {
        const data = await res.json().catch(() => null);
        if (!res.ok || data?.available === false) return null;
        return data as {
          enabled?: boolean;
          target_language?: string;
        };
      })
      .then((data) => {
        if (cancelled || !data) return;
        setTranslation({
          enabled: Boolean(data.enabled),
          targetLanguage: data.target_language || 'English',
        });
      })
      .catch(() => {
        if (!cancelled) {
          setTranslation({ enabled: false, targetLanguage: 'English' });
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Live tick every 30s so the 24h CSW badge updates accurately without reload.
  const [windowNowMs, setWindowNowMs] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setWindowNowMs(Date.now()), 30_000);
    return () => clearInterval(id);
  }, []);

  // 24-hour customer service window (+ 72h Free Entry Point)
  const sessionInfo = useMemo(() => {
    const lastCustomerMsg = [...messages]
      .reverse()
      .find((m) => m.sender_type === 'customer' && m.content_type !== 'note');
    return computeSessionWindow(
      conversation,
      lastCustomerMsg?.created_at ?? null,
      windowNowMs,
    );
  }, [conversation, messages, windowNowMs]);

  // Store latest callback in a ref so fetchMessages doesn't need to
  // depend on `onMessagesLoaded` — otherwise parent re-renders cause
  // fetchMessages to change → useEffect re-fires → refetch → realtime
  // UPDATE on conversations.unread_count → parent re-renders → LOOP.
  // The ref is written inside an effect so the mutation doesn't happen
  // during render (React 19 refs rule); consumers only read `.current`
  // inside the async fetch completion, which runs after the render.
  const onMessagesLoadedRef = useRef(onMessagesLoaded);
  useEffect(() => {
    onMessagesLoadedRef.current = onMessagesLoaded;
  });

  const conversationId = conversation?.id;
  const hasUnread = (conversation?.unread_count ?? 0) > 0;
  const [hasMoreOlder, setHasMoreOlder] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [otherViewers, setOtherViewers] = useState<string[]>([]);

  useEffect(() => {
    if (!conversationId) return;

    const supabase = createClient();
    let cancelled = false;

    (async () => {
      setLoading(true);
      setHasMoreOlder(false);

      const { data, error } = await supabase
        .from('messages')
        .select('*')
        .eq('conversation_id', conversationId)
        .order('created_at', { ascending: false })
        .limit(100);

      if (cancelled) return;

      if (error) {
        console.error('Failed to fetch messages:', error);
      } else {
        const rows = (data ?? []) as Message[];
        setHasMoreOlder(rows.length === 100);
        onMessagesLoadedRef.current(rows.slice().reverse());
      }

      if (!cancelled) setLoading(false);
    })();

    return () => {
      cancelled = true;
    };
  }, [conversationId, resyncToken]);

  const handleLoadOlder = useCallback(async () => {
    if (!conversationId || loadingOlder || !hasMoreOlder || messages.length === 0) return;
    const oldest = messages[0];
    if (!oldest?.created_at) return;

    setLoadingOlder(true);
    try {
      const supabase = createClient();
      const { data, error } = await supabase
        .from('messages')
        .select('*')
        .eq('conversation_id', conversationId)
        .lt('created_at', oldest.created_at)
        .order('created_at', { ascending: false })
        .limit(100);

      if (error) {
        toast.error('Failed to load older messages');
        return;
      }
      const olderRows = ((data ?? []) as Message[]).slice().reverse();
      setHasMoreOlder((data ?? []).length === 100);
      if (olderRows.length > 0) {
        const seen = new Set(messages.map((m) => m.id));
        const merged = [...olderRows.filter((m) => !seen.has(m.id)), ...messages];
        onMessagesLoadedRef.current(merged);
      }
    } finally {
      setLoadingOlder(false);
    }
  }, [conversationId, loadingOlder, hasMoreOlder, messages]);

  // Live teammate collision presence: shows who else currently has this thread open.
  useEffect(() => {
    if (!conversationId || !user?.id) {
      setOtherViewers([]);
      return;
    }
    const supabase = createClient();
    const myProfile = profiles.find((p) => p.user_id === user.id);
    const myName = myProfile?.full_name || 'Teammate';
    const channel = supabase.channel(`thread-view:${conversationId}`, {
      config: { presence: { key: user.id } },
    });

    channel
      .on('presence', { event: 'sync' }, () => {
        const state = channel.presenceState<{ user_id: string; name: string }>();
        const viewers: string[] = [];
        for (const [key, presences] of Object.entries(state)) {
          if (key === user.id) continue;
          const label = presences[0]?.name;
          if (label) viewers.push(label);
        }
        setOtherViewers(viewers);
      })
      .subscribe(async (status) => {
        if (status === 'SUBSCRIBED') {
          await channel.track({ user_id: user.id, name: myName });
        }
      });

    return () => {
      setOtherViewers([]);
      supabase.removeChannel(channel);
    };
  }, [conversationId, user?.id, profiles]);

  // Reactions fetch — pulls the current state from the DB. Kept separate
  // from the channel subscription below so a `resyncToken` bump just
  // refetches the rows without also tearing down and rebuilding the
  // realtime channel.
  useEffect(() => {
    if (!conversationId) {
      setReactions([]);
      return;
    }
    const supabase = createClient();
    let cancelled = false;

    (async () => {
      const { data, error } = await supabase
        .from('message_reactions')
        .select('*')
        .eq('conversation_id', conversationId);
      if (cancelled) return;
      if (error) {
        console.error('Failed to fetch reactions:', error);
        return;
      }
      setReactions((data as MessageReaction[]) ?? []);
    })();

    return () => {
      cancelled = true;
    };
  }, [conversationId, resyncToken]);

  // Reactions realtime subscription per conversation. Subscribing here
  // (not at the page level) keeps the channel scoped to the visible
  // conversation and avoids cross-conversation chatter on a busy inbox.
  useEffect(() => {
    if (!conversationId) return;
    const supabase = createClient();

    const channel = supabase
      .channel(`reactions:${conversationId}`)
      .on(
        'postgres_changes',
        {
          event: 'INSERT',
          schema: 'public',
          table: 'message_reactions',
          filter: `conversation_id=eq.${conversationId}`,
        },
        (payload) => {
          const row = payload.new as MessageReaction;
          setReactions((prev) => {
            if (prev.some((r) => r.id === row.id)) return prev;
            // Swap any matching optimistic temp row for the real one so
            // the pill doesn't double up after a successful POST.
            const tempIdx = prev.findIndex(
              (r) =>
                r.id.startsWith('temp-') &&
                r.message_id === row.message_id &&
                r.actor_type === row.actor_type &&
                r.actor_id === row.actor_id
            );
            if (tempIdx >= 0) {
              const copy = prev.slice();
              copy[tempIdx] = row;
              return copy;
            }
            return [...prev, row];
          });
        }
      )
      .on(
        'postgres_changes',
        {
          event: 'UPDATE',
          schema: 'public',
          table: 'message_reactions',
          filter: `conversation_id=eq.${conversationId}`,
        },
        (payload) => {
          const row = payload.new as MessageReaction;
          setReactions((prev) => prev.map((r) => (r.id === row.id ? row : r)));
        }
      )
      .on(
        'postgres_changes',
        {
          event: 'DELETE',
          schema: 'public',
          table: 'message_reactions',
          filter: `conversation_id=eq.${conversationId}`,
        },
        (payload) => {
          const old = payload.old as Partial<MessageReaction>;
          if (!old?.id) return;
          setReactions((prev) => prev.filter((r) => r.id !== old.id));
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [conversationId]);

  // Clear any in-progress reply draft when the active conversation changes —
  // a quote pulled from conversation A shouldn't bleed into conversation B.
  useEffect(() => {
    setReplyTo(null);
  }, [conversationId]);

  useEffect(() => {
    if (!conversationId) {
      setHiddenMessageIds(new Set());
      return;
    }
    try {
      const raw = localStorage.getItem(
        hiddenMessagesKey(user?.id, conversationId)
      );
      setHiddenMessageIds(new Set(raw ? JSON.parse(raw) : []));
    } catch {
      setHiddenMessageIds(new Set());
    }
  }, [conversationId, user?.id]);

  // Reset the server-side unread_count to 0 whenever an unread count
  // surfaces on the active conversation — covers both (a) opening a
  // conversation that had unread messages and (b) new messages arriving
  // while the user is already viewing the thread (webhook server-bumps
  // unread_count to N+1; the realtime UPDATE propagates it into the
  // client, which re-runs this effect and flips it back to 0).
  //
  // Guarding on hasUnread prevents the eq-update loop: once unread_count
  // is 0 the condition is false, so no further UPDATE is issued.
  useEffect(() => {
    if (!conversationId || !hasUnread) return;
    const supabase = createClient();
    supabase
      .from('conversations')
      .update({ unread_count: 0 })
      .eq('id', conversationId)
      .then(({ error }) => {
        if (error) console.error('Failed to reset unread_count:', error);
      });
  }, [conversationId, hasUnread]);

  // Auto-scroll to bottom when the latest message changes (avoids jumping when loading older history).
  const latestMessageId = messages[messages.length - 1]?.id ?? null;
  useEffect(() => {
    if (scrollRef.current && latestMessageId) {
      const el = scrollRef.current;
      el.scrollTop = el.scrollHeight;
    }
  }, [latestMessageId, conversationId]);

  const handleSend = useCallback(
    async (text: string, replyToId?: string, isInternalNote?: boolean) => {
      if (!conversation) return;

      const tempId = `temp-${Date.now()}`;

      // Optimistic update — shows the message immediately with "sending" status
      const optimisticMsg: Message = {
        id: tempId,
        conversation_id: conversation.id,
        sender_type: 'agent',
        content_type: isInternalNote ? 'note' : 'text',
        content_text: text,
        status: 'sending',
        created_at: new Date().toISOString(),
        reply_to_message_id: replyToId,
      };
      onNewMessage(optimisticMsg);
      setReplyTo(null);

      try {
        const res = await fetch('/api/whatsapp/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            conversation_id: conversation.id,
            message_type: isInternalNote ? 'note' : 'text',
            content_text: text,
            reply_to_message_id: replyToId,
          }),
        });

        const payload = await res.json().catch(() => ({}));

        if (!res.ok) {
          const reason = payload?.error || `HTTP ${res.status}`;
          console.error('Failed to send message:', reason);
          toast.error(`Failed to send: ${reason}`);
          // Mark the optimistic bubble as failed so the user sees what happened
          onUpdateMessage(tempId, { status: 'failed' });
          return;
        }

        // Success — the realtime INSERT event will replace the temp bubble
        // with the real DB row. If realtime hasn't arrived yet, at least
        // flip status to 'sent' so the UI stops showing "sending".
        onUpdateMessage(tempId, { status: 'sent' });
      } catch (err) {
        console.error('Failed to send message:', err);
        const reason = err instanceof Error ? err.message : 'network error';
        toast.error(`Failed to send: ${reason}`);
        onUpdateMessage(tempId, { status: 'failed' });
      }
    },
    [conversation, onNewMessage, onUpdateMessage]
  );

  const handleSendMedia = useCallback(
    async (payload: SendMediaPayload) => {
      if (!conversation) return;

      // Documents show their filename in our own bubble (and to the
      // recipient as the Meta caption when no caption was typed); other
      // kinds use the caption as-is. Audio carries no caption.
      const contentText =
        payload.kind === 'document'
          ? payload.caption || payload.filename || 'Document'
          : payload.caption;

      const tempId = `temp-${Date.now()}`;
      const optimisticMsg: Message = {
        id: tempId,
        conversation_id: conversation.id,
        sender_type: 'agent',
        content_type: payload.kind,
        content_text: contentText,
        media_url: payload.mediaUrl,
        status: 'sending',
        created_at: new Date().toISOString(),
        reply_to_message_id: payload.replyToId,
      };
      onNewMessage(optimisticMsg);
      setReplyTo(null);

      try {
        const res = await fetch('/api/whatsapp/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            conversation_id: conversation.id,
            message_type: payload.kind,
            media_url: payload.mediaUrl,
            content_text: contentText,
            filename: payload.filename,
            reply_to_message_id: payload.replyToId,
          }),
        });

        const data = await res.json().catch(() => ({}));

        if (!res.ok) {
          const reason = data?.error || `HTTP ${res.status}`;
          console.error('Failed to send media:', reason);
          toast.error(`Failed to send: ${reason}`);
          onUpdateMessage(tempId, { status: 'failed' });
          // The upload never reached the recipient — GC the orphaned
          // object rather than leaving it in the public bucket forever.
          void deleteAccountMedia(CHAT_MEDIA_BUCKET, payload.path).catch(
            () => {}
          );
          return;
        }

        onUpdateMessage(tempId, { status: 'sent' });
      } catch (err) {
        console.error('Failed to send media:', err);
        const reason = err instanceof Error ? err.message : 'network error';
        toast.error(`Failed to send: ${reason}`);
        onUpdateMessage(tempId, { status: 'failed' });
        void deleteAccountMedia(CHAT_MEDIA_BUCKET, payload.path).catch(
          () => {}
        );
      }
    },
    [conversation, onNewMessage, onUpdateMessage]
  );

  const handleStatusChange = useCallback(
    async (status: ConversationStatus) => {
      if (!conversation) return;
      const previous = conversation.status;
      onStatusChange(conversation.id, status);
      const res = await fetch(`/api/conversations/${conversation.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status }),
      });
      if (!res.ok) {
        onStatusChange(conversation.id, previous);
        toast.error('Failed to update status');
      }
    },
    [conversation, onStatusChange]
  );

  const handleSnooze = useCallback(
    async (snoozedUntil: string | null) => {
      if (!conversation) return;
      const res = await fetch(`/api/conversations/${conversation.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          snoozedUntil
            ? { status: 'snoozed', snoozed_until: snoozedUntil }
            : { status: 'open', snoozed_until: null },
        ),
      });
      if (!res.ok) {
        toast.error('Failed to snooze conversation');
        return;
      }
      const nextStatus: ConversationStatus = snoozedUntil ? 'snoozed' : 'open';
      onStatusChange(conversation.id, nextStatus);
      onConversationPatch?.(conversation.id, {
        status: nextStatus,
        snoozed_until: snoozedUntil,
      });
      toast.success(snoozedUntil ? 'Conversation snoozed' : 'Conversation unsnoozed');
    },
    [conversation, onStatusChange, onConversationPatch]
  );

  const handleOpenTemplates = useCallback(() => {
    setTemplateModalOpen(true);
  }, []);

  const handleSendTemplate = useCallback(
    async (
      template: MessageTemplate,
      values: {
        body: string[];
        headerText?: string;
        buttonParams?: Record<number, string>;
      }
    ) => {
      if (!conversation) return;

      const renderedBody = renderTemplateBody(template.body_text, values.body);
      const tempId = `temp-${Date.now()}`;

      const optimisticMsg: Message = {
        id: tempId,
        conversation_id: conversation.id,
        sender_type: 'agent',
        content_type: 'template',
        content_text: renderedBody,
        template_name: template.name,
        status: 'sending',
        created_at: new Date().toISOString(),
      };
      onNewMessage(optimisticMsg);

      try {
        const res = await fetch('/api/whatsapp/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            conversation_id: conversation.id,
            message_type: 'template',
            template_name: template.name,
            template_language: template.language,
            // Structured params drive the new send-builder path
            // (header media + URL button substitution). Body values
            // are mirrored under both shapes so the route can fall
            // back if the template row isn't found locally.
            template_message_params: {
              body: values.body,
              headerText: values.headerText,
              buttonParams: values.buttonParams,
            },
            template_params: values.body,
            content_text: renderedBody,
          }),
        });

        const payload = await res.json().catch(() => ({}));

        if (!res.ok) {
          const reason = payload?.error || `HTTP ${res.status}`;
          console.error('Failed to send template:', reason);
          toast.error(`Failed to send template: ${reason}`);
          onUpdateMessage(tempId, { status: 'failed' });
          return;
        }

        onUpdateMessage(tempId, { status: 'sent' });
      } catch (err) {
        console.error('Failed to send template:', err);
        const reason = err instanceof Error ? err.message : 'network error';
        toast.error(`Failed to send template: ${reason}`);
        onUpdateMessage(tempId, { status: 'failed' });
      }
    },
    [conversation, onNewMessage, onUpdateMessage]
  );

  // Build a quick id → Message map so reply quotes can be rendered without
  // an extra fetch — the thread already holds the full conversation.
  const messagesById = useMemo(() => {
    const map = new Map<string, Message>();
    for (const m of messages) map.set(m.id, m);
    return map;
  }, [messages]);

  // Bucket reactions by their target message_id for O(1) per-bubble lookup.
  const reactionsByMessageId = useMemo(() => {
    const map = new Map<string, MessageReaction[]>();
    for (const r of reactions) {
      const bucket = map.get(r.message_id);
      if (bucket) bucket.push(r);
      else map.set(r.message_id, [r]);
    }
    return map;
  }, [reactions]);

  const contactDisplayName = contact?.name || contact?.phone || 'Customer';

  // Author label for a quoted message: "You" when we sent the parent,
  // contact name when the customer sent it.
  const authorLabelFor = useCallback(
    (m: Message): string => {
      const isAgentMsg = m.sender_type === 'agent' || m.sender_type === 'bot';
      return isAgentMsg ? 'You' : contactDisplayName;
    },
    [contactDisplayName]
  );

  const handleStartReply = useCallback(
    (msg: Message) => {
      setReplyTo({
        id: msg.id,
        authorLabel: authorLabelFor(msg),
        preview: buildReplyPreview(msg),
      });
    },
    [authorLabelFor]
  );

  const handleDeleteForMe = useCallback(
    (messageId: string) => {
      if (!conversationId) return;
      setHiddenMessageIds((prev) => {
        const next = new Set(prev);
        next.add(messageId);
        try {
          localStorage.setItem(
            hiddenMessagesKey(user?.id, conversationId),
            JSON.stringify([...next])
          );
        } catch {
          // Local hide still works for this render even if persistence fails.
        }
        return next;
      });
      if (replyTo?.id === messageId) setReplyTo(null);
      toast.success('Message deleted for you');
    },
    [conversationId, user?.id, replyTo?.id]
  );

  // Single reaction-set primitive. emoji === "" removes; otherwise adds/swaps.
  // The "toggle" semantic (pill click) is computed at the call site where the
  // current reactions for the bubble are already in scope — keeps this
  // function dependency-free w.r.t. the reaction list.
  const postReaction = useCallback(
    async (messageId: string, emoji: string) => {
      if (!user?.id || !conversation) {
        console.warn('[reactions] missing user or conversation');
        return;
      }
      if (messageId.startsWith('temp-')) {
        toast.error('Wait for the message to finish sending');
        return;
      }

      const convId = conversation.id;
      const userId = user.id;
      let snapshot: MessageReaction[] = [];

      // Functional updater — captures the freshest reactions list, never a
      // stale closure. Snapshot stored for rollback on POST failure.
      setReactions((prev) => {
        snapshot = prev;
        const own = prev.find(
          (r) =>
            r.message_id === messageId &&
            r.actor_type === 'agent' &&
            r.actor_id === userId
        );
        if (emoji === '') return own ? prev.filter((r) => r !== own) : prev;
        if (own) return prev.map((r) => (r === own ? { ...own, emoji } : r));
        return [
          ...prev,
          {
            id: `temp-${Date.now()}`,
            message_id: messageId,
            conversation_id: convId,
            actor_type: 'agent',
            actor_id: userId,
            emoji,
            created_at: new Date().toISOString(),
          },
        ];
      });

      try {
        const res = await fetch('/api/whatsapp/react', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message_id: messageId, emoji }),
        });
        if (!res.ok) {
          const payload = await res.json().catch(() => ({}));
          throw new Error(payload?.error || `HTTP ${res.status}`);
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : 'network error';
        toast.error(`Reaction failed: ${reason}`);
        setReactions(snapshot);
      }
    },
    [conversation, user?.id]
  );

  const handleAssignChange = useCallback(
    async (agentId: string | null) => {
      if (!conversation) return;

      const res = await fetch(`/api/conversations/${conversation.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assigned_agent_id: agentId }),
      });

      if (!res.ok) {
        console.error('Failed to update assignment:', res.status);
        toast.error('Failed to update assignment');
        return;
      }

      onAssignChange(conversation.id, agentId);
    },
    [conversation, onAssignChange]
  );

  const patchConversation = useCallback(
    async (patch: Partial<Conversation>) => {
      if (!conversation) return;
      onConversationPatch?.(conversation.id, patch);

      const res = await fetch(`/api/conversations/${conversation.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });

      if (!res.ok) {
        toast.error('Failed to update chat');
        onConversationPatch?.(conversation.id, {
          is_pinned: conversation.is_pinned,
          chat_label: conversation.chat_label,
        });
      }
    },
    [conversation, onConversationPatch]
  );

  // Empty state — same WhatsApp-style doodle background as the active
  // thread below, so swapping between empty/selected doesn't change the
  // pattern under the user's eye.
  const visibleMessages = useMemo(
    () => messages.filter((msg) => !hiddenMessageIds.has(msg.id)),
    [messages, hiddenMessageIds]
  );
  const messageGroups = useMemo(
    () => groupMessagesByDate(visibleMessages),
    [visibleMessages]
  );

  if (!conversation || !contact) {
    return (
      <div
        className={cn(
          'flex flex-1 flex-col items-center justify-center',
          DOODLE_BG_CLASSES
        )}
      >
        <div className="bg-muted flex h-16 w-16 items-center justify-center rounded-full">
          <MessageSquare className="text-muted-foreground h-8 w-8" />
        </div>
        <h3 className="text-muted-foreground mt-4 text-sm font-medium">
          Select a conversation
        </h3>
        <p className="text-muted-foreground mt-1 text-xs">
          Choose a conversation from the left to start messaging
        </p>
      </div>
    );
  }

  const displayName = formatContactIdentifier(contact.name, contact.phone, canViewRawPhoneNumbers);
  const currentStatus = STATUS_OPTIONS.find(
    (s) => s.value === conversation.status
  );
  const assignedAgentId = conversation.assigned_agent_id ?? null;
  const currentAssignee = profiles.find((p) => p.user_id === assignedAgentId);
  const assignLabel = assignedAgentId
    ? (currentAssignee?.full_name ?? 'Assigned')
    : 'Assign';

  return (
    // `min-w-0` is load-bearing: the page already puts min-w-0 on the
    // thread's flex *wrapper* (issue #165), but this root keeps the
    // default `min-width: auto`, so a single wide message (long unbroken
    // URL/word) expands the whole thread past its flex share and the chat
    // paints on top of the contact sidebar at lg+ — outgoing bubbles get
    // clipped and the hover toolbar overlaps the Tags panel. Letting the
    // root shrink lets the bubbles' break-words / max-w caps apply.
    // Issue #257.
    <div className={cn('flex min-w-0 flex-1 flex-col', DOODLE_BG_CLASSES)}>
      {/* Header — solid card surface sits on top of the doodle so the
          name/avatar/dropdowns stay legible. */}
      <div className="border-border/70 bg-card/85 backdrop-blur-md flex items-center justify-between gap-2 border-b px-3.5 py-3 sm:px-5">
        <div className="flex min-w-0 items-center gap-2 sm:gap-3">
          {/* Back-to-list button — mobile only. Hidden on lg+ where the
              conversation list is always visible next to the thread. */}
          {onBack && (
            <button
              type="button"
              onClick={onBack}
              aria-label="Back to conversations"
              className="text-muted-foreground hover:bg-muted hover:text-foreground flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-full lg:hidden"
            >
              <ArrowLeft className="h-5 w-5" />
            </button>
          )}
          <div className="bg-muted/80 text-foreground flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-[16px] border border-border/70 text-sm font-bold shadow-xs">
            {displayName.charAt(0).toUpperCase()}
          </div>
          <div className="min-w-0">
            <h2 className="text-foreground truncate text-sm font-semibold">
              {displayName}
            </h2>
            <p className="text-muted-foreground truncate text-xs font-mono">
              {maskPhoneNumber(contact.phone, canViewRawPhoneNumbers)}
            </p>
          </div>
          {/* Session timer badge — hidden on the narrowest phones so
              the name + back arrow keep their room. */}
          <Badge
            variant="outline"
            className={cn(
              'ml-1 hidden gap-1 text-[10px] rounded-full px-2.5 py-0.5 sm:ml-2 sm:inline-flex font-semibold',
              sessionInfo.expired
                ? 'border-red-500/30 bg-red-500/10 text-red-400'
                : sessionInfo.mode === 'fep'
                  ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-500 dark:text-emerald-400'
                  : 'border-[#D7FA00]/40 bg-[#D7FA00]/15 text-primary'
            )}
          >
            <Clock className="h-3 w-3" />
            {sessionInfo.remaining}
          </Badge>
          {otherViewers.length > 0 && (
            <Badge
              variant="outline"
              title={`Also viewing: ${otherViewers.join(', ')}`}
              className="hidden md:inline-flex gap-1 text-[10px] rounded-full px-2 py-0.5 border-sky-500/30 bg-sky-500/10 text-sky-600 dark:text-sky-400 font-medium"
            >
              <Users className="h-3 w-3" />
              {otherViewers.length === 1 ? `${otherViewers[0]} viewing` : `${otherViewers.length} viewing`}
            </Badge>
          )}
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2">
          {/* Quick Call Action — Super Admin only */}
          {canViewRawPhoneNumbers && (
            <a
              href={`tel:${contact.phone}`}
              className="text-muted-foreground hover:text-foreground inline-flex h-7 w-7 items-center justify-center rounded-md hover:bg-muted transition-colors"
              title="Call"
            >
              <Phone className="h-3.5 w-3.5" />
            </a>
          )}

          {/* Status dropdown — always accessible */}
          <DropdownMenu>
            <DropdownMenuTrigger
              className={cn(
                'hover:bg-muted inline-flex h-7 items-center justify-center gap-1 rounded-md px-2 text-xs',
                currentStatus?.color ?? 'text-muted-foreground'
              )}
            >
              {currentStatus?.label ?? 'Status'}
              <ChevronDown className="h-3 w-3" />
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              className="border-border bg-popover"
            >
              {STATUS_OPTIONS.map((opt) => (
                <DropdownMenuItem
                  key={opt.value}
                  onClick={() => handleStatusChange(opt.value)}
                  className={cn('text-sm', opt.color)}
                >
                  {opt.label}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>

          {/* Snooze preset menu */}
          <DropdownMenu>
            <DropdownMenuTrigger
              title={
                conversation.snoozed_until
                  ? `Snoozed until ${format(new Date(conversation.snoozed_until), 'MMM d, HH:mm')}`
                  : 'Snooze conversation'
              }
              className={cn(
                'hover:bg-muted hidden sm:inline-flex h-7 items-center justify-center gap-1 rounded-md px-2 text-xs',
                conversation.status === 'snoozed' ? 'text-sky-400' : 'text-muted-foreground'
              )}
            >
              <AlarmClock className="h-3.5 w-3.5" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="border-border bg-popover">
              <DropdownMenuItem
                onClick={() =>
                  void handleSnooze(new Date(Date.now() + 2 * 3600_000).toISOString())
                }
              >
                In 2 hours
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => {
                  const d = new Date();
                  d.setDate(d.getDate() + 1);
                  d.setHours(9, 0, 0, 0);
                  void handleSnooze(d.toISOString());
                }}
              >
                Tomorrow 9:00 AM
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => {
                  const d = new Date();
                  d.setDate(d.getDate() + 7);
                  d.setHours(9, 0, 0, 0);
                  void handleSnooze(d.toISOString());
                }}
              >
                Next week
              </DropdownMenuItem>
              {conversation.status === 'snoozed' && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={() => void handleSnooze(null)}>
                    Unsnooze & Reopen
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>

          {/* Desktop Only Actions */}
          <div className="hidden sm:flex items-center gap-1.5">
            {/* Contact-panel toggle */}
            {onToggleContactPanel && (
              <button
                type="button"
                onClick={onToggleContactPanel}
                aria-label={
                  contactPanelOpen ? 'Hide contact panel' : 'Show contact panel'
                }
                aria-pressed={contactPanelOpen}
                title={contactPanelOpen ? 'Hide contact' : 'Show contact'}
                className={cn(
                  'hover:bg-muted hover:text-foreground hidden h-7 w-7 items-center justify-center rounded-md transition-colors lg:inline-flex',
                  contactPanelOpen ? 'text-primary' : 'text-muted-foreground'
                )}
              >
                {contactPanelOpen ? (
                  <PanelRightClose className="h-4 w-4" />
                ) : (
                  <PanelRightOpen className="h-4 w-4" />
                )}
              </button>
            )}

            {/* Manual refresh */}
            {onRefresh && (
              <button
                type="button"
                onClick={handleRefreshClick}
                disabled={isRefreshing}
                aria-label="Refresh conversation"
                title="Refresh"
                className="text-muted-foreground hover:bg-muted hover:text-foreground inline-flex h-7 w-7 items-center justify-center rounded-md transition-colors disabled:opacity-60"
              >
                <RefreshCw
                  className={cn('h-3.5 w-3.5', isRefreshing && 'animate-spin')}
                />
              </button>
            )}

            {/* Pin Chat */}
            <button
              type="button"
              onClick={() =>
                void patchConversation({ is_pinned: !conversation.is_pinned })
              }
              aria-label={conversation.is_pinned ? 'Unpin chat' : 'Pin chat'}
              title={conversation.is_pinned ? 'Unpin chat' : 'Pin chat'}
              className={cn(
                'hover:bg-muted hover:text-foreground inline-flex h-7 w-7 items-center justify-center rounded-md transition-colors',
                conversation.is_pinned ? 'text-primary' : 'text-muted-foreground'
              )}
            >
              <Pin
                className={cn(
                  'h-3.5 w-3.5',
                  conversation.is_pinned && 'fill-current'
                )}
              />
            </button>

            {/* Label dropdown */}
            <DropdownMenu>
              <DropdownMenuTrigger
                className={cn(
                  'hover:bg-muted inline-flex h-7 items-center justify-center gap-1 rounded-md px-2 text-xs',
                  conversation.chat_label
                    ? 'text-primary'
                    : 'text-muted-foreground'
                )}
              >
                <Tag className="h-3 w-3" />
                <span>{conversation.chat_label ?? 'Label'}</span>
                <ChevronDown className="h-3 w-3" />
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                className="border-border bg-popover"
              >
                {CHAT_LABELS.map((label) => (
                  <DropdownMenuItem
                    key={label}
                    onClick={() => void patchConversation({ chat_label: label })}
                    className={cn(
                      'text-sm',
                      conversation.chat_label === label
                        ? 'text-primary'
                        : 'text-popover-foreground'
                    )}
                  >
                    {label}
                  </DropdownMenuItem>
                ))}
                {conversation.chat_label && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      onClick={() => void patchConversation({ chat_label: null })}
                      className="text-muted-foreground text-sm"
                    >
                      Clear label
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>

            {/* Assign dropdown */}
            <DropdownMenu>
              <DropdownMenuTrigger
                className={cn(
                  'hover:bg-muted inline-flex h-7 items-center justify-center gap-1 rounded-md px-2 text-xs',
                  assignedAgentId ? 'text-primary' : 'text-muted-foreground'
                )}
              >
                <UserPlus className="h-3 w-3" />
                <span>{assignLabel}</span>
                <ChevronDown className="h-3 w-3" />
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                className="border-border bg-popover"
              >
                <AssignDropdownContent
                  profiles={profiles}
                  assignedAgentId={assignedAgentId}
                  userId={user?.id}
                  onAssign={handleAssignChange}
                />
              </DropdownMenuContent>
            </DropdownMenu>
          </div>

          {/* Mobile Secondary Menu (<sm) */}
          <div className="flex sm:hidden">
            <DropdownMenu>
              <DropdownMenuTrigger
                className="text-muted-foreground hover:bg-muted hover:text-foreground inline-flex h-7 w-7 items-center justify-center rounded-md transition-colors"
                aria-label="More conversation actions"
              >
                <MoreVertical className="h-4 w-4" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="border-border bg-popover w-48">
                {onRefresh && (
                  <DropdownMenuItem onClick={handleRefreshClick}>
                    <RefreshCw className="mr-2 h-3.5 w-3.5" />
                    Refresh messages
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem
                  onClick={() =>
                    void patchConversation({ is_pinned: !conversation.is_pinned })
                  }
                >
                  <Pin className="mr-2 h-3.5 w-3.5" />
                  {conversation.is_pinned ? 'Unpin chat' : 'Pin chat'}
                </DropdownMenuItem>
                <DropdownMenuSeparator className="bg-border" />
                <div className="px-2 py-1 text-[10px] font-semibold text-muted-foreground uppercase tracking-wider">
                  Labels
                </div>
                {CHAT_LABELS.map((label) => (
                  <DropdownMenuItem
                    key={label}
                    onClick={() => void patchConversation({ chat_label: label })}
                    className={cn(
                      'text-sm',
                      conversation.chat_label === label && 'text-primary font-medium'
                    )}
                  >
                    <Tag className="mr-2 h-3.5 w-3.5" />
                    {label}
                  </DropdownMenuItem>
                ))}
                {conversation.chat_label && (
                  <DropdownMenuItem
                    onClick={() => void patchConversation({ chat_label: null })}
                    className="text-muted-foreground text-xs"
                  >
                    Clear label
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
      </div>

      {/* Messages Area */}
      <div ref={scrollRef} className="flex-1 overflow-y-auto px-4 py-4">
        {loading ? (
          <div className="flex items-center justify-center py-12">
            <div className="border-primary h-5 w-5 animate-spin rounded-full border-2 border-t-transparent" />
          </div>
        ) : visibleMessages.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-12">
            <p className="text-muted-foreground text-sm">No messages yet</p>
            <p className="text-muted-foreground text-xs">
              Send a template to start the conversation
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            {hasMoreOlder && (
              <div className="flex justify-center">
                <button
                  type="button"
                  onClick={() => void handleLoadOlder()}
                  disabled={loadingOlder}
                  className="rounded-full border border-border bg-card/90 px-3.5 py-1 text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-muted transition-colors disabled:opacity-50"
                >
                  {loadingOlder ? 'Loading older messages…' : 'Load older messages'}
                </button>
              </div>
            )}
            {messageGroups.map((group) => (
              <div key={group.date}>
                {/* Date separator */}
                <div className="mb-4 flex items-center justify-center">
                  <span className="bg-muted text-muted-foreground rounded-full px-3 py-1 text-[10px] font-medium">
                    {formatDateSeparator(group.date)}
                  </span>
                </div>
                {/* Messages */}
                <div className="space-y-2">
                  {group.messages.map((msg) => {
                    const parent = msg.reply_to_message_id
                      ? messagesById.get(msg.reply_to_message_id)
                      : null;
                    const reply = parent
                      ? {
                          authorLabel: authorLabelFor(parent),
                          preview: buildReplyPreview(parent),
                        }
                      : null;
                    const msgReactions = reactionsByMessageId.get(msg.id);
                    // Toggle is computed at the call site — `msgReactions`
                    // and `user?.id` are already in scope, no extra hook.
                    const handlePillToggle = (emoji: string) => {
                      const own = msgReactions?.find(
                        (r) =>
                          r.actor_type === 'agent' && r.actor_id === user?.id
                      );
                      const next = own?.emoji === emoji ? '' : emoji;
                      void postReaction(msg.id, next);
                    };
                    return (
                      <MessageActions
                        key={msg.id}
                        message={msg}
                        onReply={() => handleStartReply(msg)}
                        onReact={(emoji) => {
                          if (emoji) void postReaction(msg.id, emoji);
                        }}
                        onDeleteForMe={() => handleDeleteForMe(msg.id)}
                        translation={translation}
                      >
                        <MessageBubble
                          message={msg}
                          reply={reply}
                          reactions={msgReactions}
                          currentUserId={user?.id}
                          onToggleReaction={handlePillToggle}
                          translation={translation}
                        />
                      </MessageActions>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Composer */}
      <MessageComposer
        conversationId={conversation.id}
        contactName={contact.name}
        contactPhone={contact.phone}
        sessionExpired={sessionInfo.expired}
        onSend={handleSend}
        onSendMedia={handleSendMedia}
        onOpenTemplates={handleOpenTemplates}
        replyTo={replyTo}
        onClearReply={() => setReplyTo(null)}
      />

      <TemplatePicker
        open={templateModalOpen}
        onOpenChange={setTemplateModalOpen}
        onSelect={handleSendTemplate}
      />
    </div>
  );
}
