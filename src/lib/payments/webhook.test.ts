import { createHmac } from 'crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  parsePaymentWebhookEvent,
  settlePaymentLinkPaid,
  verifyRazorpaySignature,
  verifyStripeSignature,
} from './webhook';

describe('payment webhook signature verification', () => {
  it('verifies valid Stripe HMAC-SHA256 signatures and rejects stale timestamps', () => {
    const secret = 'whsec_test_123';
    const body = JSON.stringify({ id: 'evt_1', type: 'checkout.session.completed' });
    const now = 1_700_000_000;
    const sig = createHmac('sha256', secret).update(`${now}.${body}`).digest('hex');

    expect(verifyStripeSignature(body, `t=${now},v1=${sig}`, secret, now)).toBe(true);
    expect(verifyStripeSignature(body, `t=${now - 500},v1=${sig}`, secret, now)).toBe(false);
    expect(verifyStripeSignature(body, `t=${now},v1=deadbeef`, secret, now)).toBe(false);
  });

  it('verifies valid Razorpay raw-body HMAC-SHA256 signatures', () => {
    const secret = 'rzp_wh_secret';
    const body = JSON.stringify({ event: 'payment_link.paid' });
    const sig = createHmac('sha256', secret).update(body).digest('hex');

    expect(verifyRazorpaySignature(body, sig, secret)).toBe(true);
    expect(verifyRazorpaySignature(body + ' ', sig, secret)).toBe(false);
  });

  it('parses Stripe checkout.session.completed & Razorpay payment_link.paid payloads', () => {
    const stripeReq = new Headers({ 'stripe-signature': 't=123,v1=abc' });
    const parsedStripe = parsePaymentWebhookEvent(
      stripeReq,
      JSON.stringify({
        id: 'evt_stripe_1',
        type: 'checkout.session.completed',
        data: {
          object: {
            id: 'cs_live_99',
            payment_status: 'paid',
            amount_total: 49900,
            metadata: { account_id: 'acc-1', deal_id: 'deal-1' },
          },
        },
      })
    );
    expect(parsedStripe).toMatchObject({
      provider: 'stripe',
      eventId: 'evt_stripe_1',
      isPaidEvent: true,
      providerLinkId: 'cs_live_99',
      accountIdHint: 'acc-1',
    });

    const rzpReq = new Headers({
      'x-razorpay-signature': 'sig123',
      'x-razorpay-event-id': 'evt_rzp_1',
    });
    const parsedRzp = parsePaymentWebhookEvent(
      rzpReq,
      JSON.stringify({
        event: 'payment_link.paid',
        payload: {
          payment_link: {
            entity: {
              id: 'plink_abc',
              amount_paid: 150000,
              notes: { account_id: 'acc-2' },
            },
          },
        },
      })
    );
    expect(parsedRzp).toMatchObject({
      provider: 'razorpay',
      eventId: 'evt_rzp_1',
      isPaidEvent: true,
      providerLinkId: 'plink_abc',
      accountIdHint: 'acc-2',
    });
  });

  it('settles link as paid, marks linked deal won, inserts note & notification idempotently', async () => {
    const updates: Array<{ table: string; payload: Record<string, unknown> }> = [];
    const inserts: Array<{ table: string; payload: Record<string, unknown> }> = [];

    const makeDb = (duplicateEvent = false) =>
      ({
        from: (table: string) => {
          if (table === 'payment_webhook_events') {
            return {
              insert: vi.fn(async () =>
                duplicateEvent ? { error: { code: '23505' } } : { error: null }
              ),
            };
          }
          if (table === 'payment_links') {
            return {
              update: (payload: Record<string, unknown>) => {
                updates.push({ table, payload });
                return {
                  eq: () => ({
                    neq: () => ({
                      select: () => ({
                        maybeSingle: async () => ({ data: { id: 'pl-1' }, error: null }),
                      }),
                    }),
                  }),
                };
              },
            };
          }
          if (table === 'deals') {
            return {
              select: () => ({
                eq: () => ({
                  eq: () => ({
                    maybeSingle: async () => ({
                      data: { id: 'deal-1', pipeline_id: 'pipe-1' },
                      error: null,
                    }),
                  }),
                }),
              }),
              update: (payload: Record<string, unknown>) => {
                updates.push({ table, payload });
                return { eq: () => ({ eq: async () => ({ error: null }) }) };
              },
            };
          }
          if (table === 'pipeline_stages') {
            return {
              select: () => ({
                eq: () => ({
                  order: async () => ({
                    data: [
                      { id: 'stage-open', name: 'Negotiation', position: 2 },
                      { id: 'stage-won', name: 'Won', position: 4 },
                    ],
                    error: null,
                  }),
                }),
              }),
            };
          }
          if (table === 'conversations') {
            return {
              select: () => ({
                eq: () => ({
                  eq: () => ({
                    maybeSingle: async () => ({
                      data: { assigned_agent_id: 'agent-1' },
                      error: null,
                    }),
                  }),
                }),
              }),
            };
          }
          return {
            insert: vi.fn(async (payload: Record<string, unknown>) => {
              inserts.push({ table, payload });
              return { error: null };
            }),
          };
        },
      }) as unknown as Parameters<typeof settlePaymentLinkPaid>[0];

    const res = await settlePaymentLinkPaid(
      makeDb(false),
      {
        provider: 'razorpay',
        signature: 'sig',
        eventId: 'evt-1',
        eventType: 'payment_link.paid',
        isPaidEvent: true,
        providerLinkId: 'plink_1',
        paymentLinkRowId: 'pl-1',
        accountIdHint: 'acc-1',
        amountPaidMinor: 50000,
      },
      {
        id: 'pl-1',
        account_id: 'acc-1',
        contact_id: 'c-1',
        conversation_id: 'conv-1',
        deal_id: 'deal-1',
        provider: 'razorpay',
        provider_link_id: 'plink_1',
        amount: 500,
        currency: 'INR',
        description: 'Plan Upgrade',
        status: 'created',
      }
    );

    expect(res).toEqual({ settled: true, duplicate: false });
    expect(updates.find((u) => u.table === 'deals')?.payload).toMatchObject({
      status: 'won',
      stage_id: 'stage-won',
    });
    expect(inserts.find((i) => i.table === 'messages')?.payload).toMatchObject({
      content_type: 'note',
      conversation_id: 'conv-1',
    });
    expect(inserts.find((i) => i.table === 'notifications')?.payload).toMatchObject({
      type: 'payment_received',
      user_id: 'agent-1',
    });

    const dup = await settlePaymentLinkPaid(
      makeDb(true),
      {
        provider: 'razorpay',
        signature: 'sig',
        eventId: 'evt-1',
        eventType: 'payment_link.paid',
        isPaidEvent: true,
        providerLinkId: 'plink_1',
        paymentLinkRowId: 'pl-1',
        accountIdHint: 'acc-1',
        amountPaidMinor: 50000,
      },
      {
        id: 'pl-1',
        account_id: 'acc-1',
        contact_id: 'c-1',
        conversation_id: 'conv-1',
        deal_id: 'deal-1',
        provider: 'razorpay',
        provider_link_id: 'plink_1',
        amount: 500,
        currency: 'INR',
        description: 'Plan Upgrade',
        status: 'created',
      }
    );
    expect(dup).toEqual({ settled: false, duplicate: true });
  });
});
