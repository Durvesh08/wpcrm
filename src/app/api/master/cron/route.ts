import { NextResponse } from 'next/server';
import { verifyCronRequest } from '@/lib/auth/cron';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { GET as automationsCron } from '@/app/api/automations/cron/route';
import { GET as flowsCron } from '@/app/api/flows/cron/route';
import { GET as broadcastsCron } from '@/app/api/broadcasts/cron/route';
import { processDueReminders } from '@/lib/reminders/notify';
import { processSlaAndSnooze } from '@/lib/routing/sla';

export async function GET(request: Request) {
  const authError = verifyCronRequest(request);
  if (authError) return authError;

  const admin = supabaseAdmin();
  const results: Record<string, unknown> = {};

  try {
    const autoRes = await automationsCron(request);
    results.automations = await autoRes.json().catch(() => ({ status: autoRes.status }));
  } catch (e) {
    results.automations = { error: e instanceof Error ? e.message : 'failed' };
  }

  try {
    const flowsRes = await flowsCron(request);
    results.flows = await flowsRes.json().catch(() => ({ status: flowsRes.status }));
  } catch (e) {
    results.flows = { error: e instanceof Error ? e.message : 'failed' };
  }

  try {
    const broadcastsRes = await broadcastsCron(request);
    results.broadcasts = await broadcastsRes.json().catch(() => ({ status: broadcastsRes.status }));
  } catch (e) {
    results.broadcasts = { error: e instanceof Error ? e.message : 'failed' };
  }

  try {
    results.reminders = await processDueReminders(admin);
  } catch (e) {
    results.reminders = { error: e instanceof Error ? e.message : 'failed' };
  }

  try {
    results.sla = await processSlaAndSnooze(admin);
  } catch (e) {
    results.sla = { error: e instanceof Error ? e.message : 'failed' };
  }

  return NextResponse.json({ combined: true, results });
}
