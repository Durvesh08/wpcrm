import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/ai/admin-client';
import { decrypt } from '@/lib/whatsapp/encryption';
import {
  parsePaymentWebhookEvent,
  settlePaymentLinkPaid,
  verifyRazorpaySignature,
  verifyStripeSignature,
  type PaymentLinkRecord,
} from '@/lib/payments/webhook';

/**
 * POST /api/payments/webhook
 *
 * Unified raw-body HMAC-verified webhook receiver for Stripe and Razorpay
 * payment link completions. Scopes secret lookup strictly to the matched
 * payment link's workspace account before settling the link & CRM deal.
 */
export async function POST(request: Request) {
  let rawBody: string;
  try {
    rawBody = await request.text();
  } catch {
    return NextResponse.json({ error: 'Invalid payload' }, { status: 400 });
  }

  if (!rawBody) {
    return NextResponse.json({ error: 'Empty payload' }, { status: 400 });
  }

  const parsed = parsePaymentWebhookEvent(request.headers, rawBody);
  if (!parsed) {
    return NextResponse.json(
      { error: 'Missing signature header or malformed JSON' },
      { status: 401 }
    );
  }

  const adminDb = supabaseAdmin();

  // Locate the payment_links record to identify the workspace account_id
  let link: PaymentLinkRecord | null = null;

  if (parsed.paymentLinkRowId) {
    const query = adminDb
      .from('payment_links')
      .select('id, account_id, contact_id, conversation_id, deal_id, provider, provider_link_id, amount, currency, description, status')
      .eq('id', parsed.paymentLinkRowId)
      .eq('provider', parsed.provider);
    if (parsed.accountIdHint) {
      query.eq('account_id', parsed.accountIdHint);
    }
    const { data } = await query.maybeSingle();
    if (data) link = data as PaymentLinkRecord;
  }

  if (!link && parsed.providerLinkId) {
    const query = adminDb
      .from('payment_links')
      .select('id, account_id, contact_id, conversation_id, deal_id, provider, provider_link_id, amount, currency, description, status')
      .eq('provider', parsed.provider)
      .eq('provider_link_id', parsed.providerLinkId);
    if (parsed.accountIdHint) {
      query.eq('account_id', parsed.accountIdHint);
    }
    const { data } = await query.maybeSingle();
    if (data) link = data as PaymentLinkRecord;
  }

  const targetAccountId = link?.account_id ?? parsed.accountIdHint;
  if (!targetAccountId) {
    // Unknown event target: cannot verify per-workspace webhook secret safely
    return NextResponse.json({ error: 'Unrecognized payment reference' }, { status: 400 });
  }

  const { data: cfg } = await adminDb
    .from('payment_configs')
    .select('webhook_secret, is_active')
    .eq('account_id', targetAccountId)
    .eq('provider', parsed.provider)
    .eq('is_active', true)
    .maybeSingle();

  if (!cfg?.webhook_secret) {
    return NextResponse.json(
      { error: 'Webhook secret is not configured for this workspace provider' },
      { status: 401 }
    );
  }

  let webhookSecret = '';
  try {
    webhookSecret = decrypt(cfg.webhook_secret);
  } catch {
    return NextResponse.json({ error: 'Invalid stored webhook secret' }, { status: 500 });
  }

  const verified =
    parsed.provider === 'stripe'
      ? verifyStripeSignature(rawBody, parsed.signature, webhookSecret)
      : verifyRazorpaySignature(rawBody, parsed.signature, webhookSecret);

  if (!verified) {
    return NextResponse.json({ error: 'Invalid webhook signature' }, { status: 401 });
  }

  // Acknowledge verified non-paid events (e.g. charge.succeeded pre-checkout)
  if (!parsed.isPaidEvent || !link) {
    return NextResponse.json({ received: true, ignored: true });
  }

  try {
    const result = await settlePaymentLinkPaid(adminDb, parsed, link);
    return NextResponse.json({ received: true, ...result });
  } catch (err) {
    console.error('[payments/webhook] settlement failed:', err);
    return NextResponse.json({ error: 'Settlement failed' }, { status: 500 });
  }
}
