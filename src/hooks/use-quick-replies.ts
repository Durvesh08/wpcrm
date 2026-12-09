import { useState, useEffect, useCallback } from 'react';

export interface QuickReply {
  id: string;
  shortcut: string;
  title?: string;
  content: string;
  category?: string;
}

const FALLBACK_REPLIES: QuickReply[] = [
  { id: '1', shortcut: 'hi', title: 'Greeting', content: 'Hi {{contact.name}}, thanks for reaching out! How can we help you today?' },
  { id: '2', shortcut: 'pricing', title: 'Pricing Info', content: 'I would be happy to share our pricing details with you.' },
  { id: '3', shortcut: 'followup', title: 'Follow Up', content: 'Hi {{contact.name}}, just checking in to see if you had a chance to review our previous message.' },
  { id: '4', shortcut: 'received', title: 'Acknowledge', content: 'Got it, thank you! Our team is reviewing this now.' },
];

export function interpolateQuickReply(
  content: string,
  vars?: { contactName?: string | null; contactPhone?: string | null },
): string {
  const safeName = vars?.contactName?.trim() || 'there';
  const safePhone = vars?.contactPhone?.trim() || '';
  return content
    .replace(/\{\{\s*contact\.name\s*\}\}/gi, safeName)
    .replace(/\{\{\s*name\s*\}\}/gi, safeName)
    .replace(/\{\{\s*contact\.phone\s*\}\}/gi, safePhone);
}

export function useQuickReplies() {
  const [replies, setReplies] = useState<QuickReply[]>(FALLBACK_REPLIES);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/quick-replies')
      .then(async (res) => {
        if (!res.ok) return null;
        return (await res.json()) as { quickReplies?: QuickReply[] };
      })
      .then((data) => {
        if (!cancelled && Array.isArray(data?.quickReplies) && data.quickReplies.length > 0) {
          setReplies(data.quickReplies);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const addReply = useCallback(async (shortcut: string, content: string, title?: string) => {
    const cleanShortcut = shortcut.trim().replace(/^\/+/, '').toLowerCase();
    const res = await fetch('/api/quick-replies', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ shortcut: cleanShortcut, content, title }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error ?? 'Failed to save quick reply');
    }
    const created = data.quickReply as QuickReply;
    setReplies((prev) => {
      const next = prev.filter((r) => r.shortcut !== created.shortcut);
      return [...next, created].sort((a, b) => a.shortcut.localeCompare(b.shortcut));
    });
    return created;
  }, []);

  const deleteReply = useCallback(async (id: string) => {
    setReplies((prev) => prev.filter((r) => r.id !== id));
    await fetch(`/api/quick-replies?id=${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {});
  }, []);

  return { replies, loading, addReply, deleteReply };
}
