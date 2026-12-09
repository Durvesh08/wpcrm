import { createHmac, timingSafeEqual } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { formatCurrency } from '@/lib/currency';
import { sendAccountPushNotification } from '@/lib/mobile/firebase-admin';

export type PaymentProvider = 'stripe' | 'razorpay';

export interface ParsedWebhookMeta {
  provider: PaymentProvider;
  signature: string;
  eventId: string;
  eventType: string;
  isPaidEvent: boolean;
  providerLinkId: string | null;
  paymentLinkRowId: string | null;
  accountIdHint: string | null;
  amountPaidMinor: number | null;
}

const DEFAULT_STRIPE_TOLERANCE_SEC = 300;

function timingSafeHexEqual(expectedHex: string, candidateHex: string): boolean {
  const a = expectedHex.trim().toLowerCase();
  const b = candidateHex.trim().toLowerCase();
  if (!a || a.length !== b.length || a.length % 2 !== 0) return false;
  if (!/^[0-9a-f]+$/.test(a) || !/^[0-9a-f]+$/.test(b)) return false;
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

export function verifyStripeSignature(
  rawBody: string,
  signatureHeader: string | null,
  webhookSecret: string,
  nowSec = Math.floor(Date.now() / 1000),
  toleranceSec = DEFAULT_STRIPE_TOLERANCE_SEC
): boolean {
  if (!signatureHeader || !webhookSecret) return false;

  let timestamp: number | null = null;
  const v1Sigs: string[] = [];

  for (const part of signatureHeader.split(',')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key === 't') {
      const parsed = Number(val);
      if (Number.isFinite(parsed) && parsed > 0) timestamp = parsed;
    } else if (key === 'v1' && val) {
      v1Sigs.push(val);
    }
  }

  if (!timestamp || v1Sigs.length === 0) return false;
  if (Math.abs(nowSec - timestamp) > toleranceSec) return false;

  const signedPayload = `${timestamp}.${rawBody}`;
  const expected = createHmac('sha256', webhookSecret)
    .update(signedPayload, 'utf8')
    .digest('hex');

  return v1Sigs.some((sig) => timingSafeHexEqual(expected, sig));
}

export function verifyRazorpaySignature(
  rawBody: string,
  signatureHeader: string | null,
  webhookSecret: string
): boolean {
  if (!signatureHeader || !webhookSecret) return false;
  const expected = createHmac('sha256', webhookSecret)
    .update(rawBody, 'utf8')
    .digest('hex');
  return timingSafeHexEqual(expected, signatureHeader);
}

export function parsePaymentWebhookEvent(
  headers: Headers,
  rawBody: string
): ParsedWebhookMeta | null {
  const stripeSig = headers.get('stripe-signature');
  const razorpaySig = headers.get('x-razorpay-signature');

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object') return null;

  if (stripeSig) {
    const eventType = typeof payload.type === 'string' ? payload.type : '';
    const eventId = typeof payload.id === 'string' ? payload.id : '';
    const data = payload.data as { object?: Record<string, unknown> } | undefined;
    const obj = data?.object ?? {};
    const metadata = (obj.metadata ?? {}) as Record<string, unknown>;
    const paymentStatus = typeof obj.payment_status === 'string' ? obj.payment_status : '';

    const isPaidEvent =
      (eventType === 'checkout.session.completed' && paymentStatus === 'paid') ||
      eventType === 'checkout.session.async_payment_succeeded' ||
      eventType === 'payment_intent.succeeded';

    const providerLinkId =
      typeof obj.id === 'string' && obj.id.startsWith('cs_')
        ? obj.id
        : typeof obj.payment_link === 'string'
          ? obj.payment_link
          : null;

    return {
      provider: 'stripe',
      signature: stripeSig,
      eventId,
      eventType,
      isPaidEvent,
      providerLinkId,
      paymentLinkRowId:
        typeof metadata.payment_link_row_id === 'string'
          ? metadata.payment_link_row_id
          : null,
      accountIdHint:
        typeof metadata.account_id === 'string' ? metadata.account_id : null,
      amountPaidMinor:
        typeof obj.amount_total === 'number' ? obj.amount_total : null,
    };
  }

  if (razorpaySig) {
    const eventType = typeof payload.event === 'string' ? payload.event : '';
    const rzpPayload = (payload.payload ?? {}) as {
      payment_link?: { entity?: Record<string, unknown> };
      payment?: { entity?: Record<string, unknown> };
      order?: { entity?: Record<string, unknown> };
    };
    const linkEntity = rzpPayload.payment_link?.entity ?? {};
    const paymentEntity = rzpPayload.payment?.entity ?? {};
    const linkNotes = (linkEntity.notes ?? {}) as Record<string, unknown>;
    const payNotes = (paymentEntity.notes ?? {}) as Record<string, unknown>;

    const headerEventId = headers.get('x-razorpay-event-id');
    const fallbackId = `${eventType}:${String(linkEntity.id ?? paymentEntity.id ?? payload.created_at ?? '')}`;
    const eventId = headerEventId?.trim() || fallbackId;

    const isPaidEvent =
      eventType === 'payment_link.paid' ||
      eventType === 'payment.captured' ||
      eventType === 'order.paid';

    const providerLinkId =
      typeof linkEntity.id === 'string'
        ? linkEntity.id
        : typeof payNotes.razorpay_payment_link_id === 'string'
          ? payNotes.razorpay_payment_link_id
          : null;

    const rowIdRaw = payNotes.payment_link_row_id ?? linkNotes.payment_link_row_id;
    const accRaw = payNotes.account_id ?? linkNotes.account_id;

    return {
      provider: 'razorpay',
      signature: razorpaySig,
      eventId,
      eventType,
      isPaidEvent,
      providerLinkId,
      paymentLinkRowId: typeof rowIdRaw === 'string' ? rowIdRaw : null,
      accountIdHint: typeof accRaw === 'string' ? accRaw : null,
      amountPaidMinor:
        typeof paymentEntity.amount === 'number'
          ? paymentEntity.amount
          : typeof linkEntity.amount_paid === 'number'
            ? linkEntity.amount_paid
            : null,
    };
  }

  return null;
}

export interface PaymentLinkRecord {
  id: string;
  account_id: string;
  contact_id: string | null;
  conversation_id: string | null;
  deal_id: string | null;
  provider: PaymentProvider;
  provider_link_id: string;
  amount: number;
  currency: string;
  description: string | null;
  status: string;
}

export async function settlePaymentLinkPaid(
  adminDb: SupabaseClient,
  meta: ParsedWebhookMeta,
  link: PaymentLinkRecord
): Promise<{ settled: boolean; duplicate: boolean }> {
  // Record webhook event first for idempotency across retries
  if (meta.eventId) {
    const { error: dedupErr } = await adminDb
      .from('payment_webhook_events')
      .insert({
        provider: meta.provider,
        event_id: meta.eventId,
        event_type: meta.eventType || 'payment',
        account_id: link.account_id,
      });
    if (dedupErr && (dedupErr as { code?: string }).code === '23505') {
      return { settled: false, duplicate: true };
    }
  }

  const nowIso = new Date().toISOString();
  const { data: updatedLink, error: linkErr } = await adminDb
    .from('payment_links')
    .update({
      status: 'paid',
      paid_at: nowIso,
      updated_at: nowIso,
    })
    .eq('id', link.id)
    .neq('status', 'paid')
    .select('id')
    .maybeSingle();

  if (linkErr) {
    throw new Error(`Failed to mark payment link paid: ${linkErr.message}`);
  }
  if (!updatedLink) {
    return { settled: false, duplicate: true };
  }

  // Sync linked CRM deal -> 'won' and advance to Won stage if present
  if (link.deal_id) {
    const { data: deal } = await adminDb
      .from('deals')
      .select('id, pipeline_id')
      .eq('id', link.deal_id)
      .eq('account_id', link.account_id)
      .maybeSingle();

    if (deal) {
      let wonStageId: string | undefined;
      if (deal.pipeline_id) {
        const { data: stages } = await adminDb
          .from('pipeline_stages')
          .select('id, name, position')
          .eq('pipeline_id', deal.pipeline_id)
          .order('position', { ascending: false });
        const matched = (stages ?? []).find((s) => /\bwon\b/i.test(String(s.name ?? '')));
        wonStageId = matched?.id;
      }

      const dealUpdate: Record<string, unknown> = {
        status: 'won',
        updated_at: nowIso,
      };
      if (wonStageId) {
        dealUpdate.stage_id = wonStageId;
      }

      await adminDb
        .from('deals')
        .update(dealUpdate)
        .eq('id', deal.id)
        .eq('account_id', link.account_id);
    }
  }

  const formattedAmount = formatCurrency(Number(link.amount || 0), link.currency || 'INR');
  const providerLabel = meta.provider === 'razorpay' ? 'Razorpay' : 'Stripe';

  // Insert an internal audit note into the conversation timeline (never sent to customer)
  if (link.conversation_id) {
    await adminDb.from('messages').insert({
      account_id: link.account_id,
      conversation_id: link.conversation_id,
      sender_type: 'agent',
      content_type: 'note',
      content_text: `💳 Payment received (${formattedAmount}) via ${providerLabel}${link.description ? ` — ${link.description}` : ''}.`,
      message_id: `payment-${link.id}`,
      status: 'sent',
    });
  }

  // Notify assigned agent or workspace owner
  let recipientUserId: string | null = null;
  if (link.conversation_id) {
    const { data: conv } = await adminDb
      .from('conversations')
      .select('assigned_agent_id')
      .eq('id', link.conversation_id)
      .eq('account_id', link.account_id)
      .maybeSingle();
    recipientUserId = (conv?.assigned_agent_id as string | null) ?? null;
  }

  if (!recipientUserId) {
    const { data: owner } = await adminDb
      .from('profiles')
      .select('user_id')
      .eq('account_id', link.account_id)
      .in('account_role', ['owner', 'admin'])
      .limit(1)
      .maybeSingle();
    recipientUserId = (owner?.user_id as string | null) ?? null;
  }

  if (recipientUserId) {
    await adminDb.from('notifications').insert({
      account_id: link.account_id,
      user_id: recipientUserId,
      type: 'payment_received',
      conversation_id: link.conversation_id,
      contact_id: link.contact_id,
      title: `Payment received (${formattedAmount})`,
      body: `${providerLabel} payment completed${link.description ? ` for ${link.description}` : ''}.`,
    });

    try {
      await sendAccountPushNotification(adminDb, {
        accountId: link.account_id,
        userId: recipientUserId,
        conversationId: link.conversation_id ?? undefined,
        title: `Payment received (${formattedAmount})`,
        body: `${providerLabel} payment completed${link.description ? ` for ${link.description}` : ''}.`,
      });
    } catch {
      // Push delivery is best-effort
    }
  }

  return { settled: true, duplicate: false };
}
