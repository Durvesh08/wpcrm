import { NextResponse } from 'next/server';
import { verifyCronRequest } from '@/lib/auth/cron';
import { supabaseAdmin } from '@/lib/automations/admin-client';
import { processBroadcastQueue } from '@/lib/whatsapp/broadcast-queue';

export async function GET(request: Request) {
  const authError = verifyCronRequest(request);
  if (authError) return authError;

  try {
    const admin = supabaseAdmin();
    const summary = await processBroadcastQueue(admin);
    return NextResponse.json(summary);
  } catch (err) {
    console.error('[broadcasts/cron] failed:', err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Broadcast cron failed' },
      { status: 500 },
    );
  }
}
