import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';

const DEFAULT_QUICK_REPLIES = [
  {
    shortcut: 'hi',
    title: 'Greeting',
    content: 'Hi {{contact.name}}, thanks for reaching out! How can we help you today?',
    category: 'general',
  },
  {
    shortcut: 'pricing',
    title: 'Pricing Info',
    content: 'I would be happy to share our pricing details with you. Which plan or volume are you considering?',
    category: 'sales',
  },
  {
    shortcut: 'followup',
    title: 'Follow Up',
    content: 'Hi {{contact.name}}, just checking in to see if you had a chance to review our previous message.',
    category: 'sales',
  },
  {
    shortcut: 'received',
    title: 'Acknowledge',
    content: 'Got it, thank you! Our team is reviewing this now and will update you shortly.',
    category: 'support',
  },
];

export async function GET() {
  try {
    const { supabase, accountId, userId, role } = await requireRole('viewer');

    const { data: rows, error } = await supabase
      .from('quick_replies')
      .select('id, shortcut, title, content, category, created_at')
      .eq('account_id', accountId)
      .order('shortcut', { ascending: true });

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    // Seed starter quick replies once for newly created workspaces when an agent+ loads them.
    if ((!rows || rows.length === 0) && role !== 'viewer') {
      const seed = DEFAULT_QUICK_REPLIES.map((item) => ({
        account_id: accountId,
        created_by: userId,
        ...item,
      }));
      const { data: inserted } = await supabase
        .from('quick_replies')
        .upsert(seed, { onConflict: 'account_id,shortcut' })
        .select('id, shortcut, title, content, category, created_at')
        .order('shortcut', { ascending: true });

      return NextResponse.json({ quickReplies: inserted ?? [] });
    }

    return NextResponse.json({ quickReplies: rows ?? [] });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');
    const body = (await request.json().catch(() => null)) as {
      shortcut?: string;
      title?: string;
      content?: string;
      category?: string;
    } | null;

    const rawShortcut = (body?.shortcut ?? '').trim().replace(/^\/+/, '').toLowerCase();
    const content = (body?.content ?? '').trim();
    const title = (body?.title ?? '').trim() || rawShortcut;
    const category = (body?.category ?? 'general').trim() || 'general';

    if (!/^[a-z0-9_-]{1,32}$/.test(rawShortcut)) {
      return NextResponse.json(
        { error: 'Shortcut must be 1-32 alphanumeric, dash, or underscore characters.' },
        { status: 400 },
      );
    }
    if (!content || content.length > 2000) {
      return NextResponse.json(
        { error: 'Content is required and must be at most 2000 characters.' },
        { status: 400 },
      );
    }

    const { data, error } = await supabase
      .from('quick_replies')
      .upsert(
        {
          account_id: accountId,
          created_by: userId,
          shortcut: rawShortcut,
          title,
          content,
          category,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'account_id,shortcut' },
      )
      .select('id, shortcut, title, content, category, created_at')
      .single();

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ quickReply: data }, { status: 201 });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function DELETE(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const url = new URL(request.url);
    const id = url.searchParams.get('id');
    if (!id) {
      return NextResponse.json({ error: 'id is required' }, { status: 400 });
    }

    const { error } = await supabase
      .from('quick_replies')
      .delete()
      .eq('id', id)
      .eq('account_id', accountId);

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ deleted: true });
  } catch (error) {
    return toErrorResponse(error);
  }
}
