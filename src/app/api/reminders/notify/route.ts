import { NextResponse } from 'next/server';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { processDueReminders } from '@/lib/reminders/notify';

export async function POST() {
  try {
    const ctx = await getCurrentAccount();
    const result = await processDueReminders(supabaseAdmin(), {
      accountId: ctx.accountId,
      userId: ctx.userId,
    });
    return NextResponse.json(result);
  } catch (error) {
    return toErrorResponse(error);
  }
}
