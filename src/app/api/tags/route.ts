import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';

export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('viewer');

    const { data, error } = await supabase
      .from('tags')
      .select('id, name, color, created_at')
      .eq('account_id', accountId)
      .order('name', { ascending: true });

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ tags: data ?? [] });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');
    const body = (await request.json().catch(() => null)) as {
      name?: string;
      color?: string;
    } | null;

    const name = (body?.name ?? '').trim();
    const color = (body?.color ?? '#3b82f6').trim();
    if (!name || name.length > 64) {
      return NextResponse.json(
        { error: 'Tag name is required (1-64 chars).' },
        { status: 400 },
      );
    }

    const { data, error } = await supabase
      .from('tags')
      .insert({
        account_id: accountId,
        user_id: userId,
        name,
        color,
      })
      .select('id, name, color, created_at')
      .single();

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ tag: data }, { status: 201 });
  } catch (error) {
    return toErrorResponse(error);
  }
}
