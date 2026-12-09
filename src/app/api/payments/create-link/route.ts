import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { decrypt } from '@/lib/whatsapp/encryption';
import { sendMessageToConversation } from '@/lib/whatsapp/send-message';
import { formatCurrency } from '@/lib/currency';

const ZERO_DECIMAL_CURRENCIES = new Set([
  'BIF', 'CLP', 'DJF', 'GNF', 'JPY', 'KMF', 'KRW',
  'MGA', 'PYG', 'RWF', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF',
]);

function toMinorUnits(amount: number, currency: string): number {
  const multiplier = ZERO_DECIMAL_CURRENCIES.has(currency.toUpperCase()) ? 1 : 100;
  return Math.round(amount * multiplier);
}

/**
 * GET /api/payments/create-link
 *
 * Safe metadata endpoint for agents (no secrets exposed) so the inbox payment
 * dialog knows which payment providers are active and the workspace currency.
 */
export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const [configsRes, accountRes] = await Promise.all([
      supabase
        .from('payment_configs')
        .select('provider, is_active')
        .eq('account_id', accountId)
        .eq('is_active', true),
      supabase
        .from('accounts')
        .select('default_currency')
        .eq('id', accountId)
        .maybeSingle(),
    ]);

    const active = ((configsRes.data ?? []) as Array<{ provider: string }>).map(
      (r) => r.provider
    );
    const availableProviders = active.filter(
      (p): p is 'stripe' | 'razorpay' => p === 'stripe' || p === 'razorpay'
    );
    const defaultCurrency =
      (accountRes.data as { default_currency?: string | null } | null)
        ?.default_currency || 'USD';

    return NextResponse.json({
      availableProviders,
      defaultProvider: availableProviders.includes('razorpay') && defaultCurrency === 'INR'
        ? 'razorpay'
        : availableProviders[0] ?? null,
      defaultCurrency,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
    }

    const {
      amount,
      description,
      contact_id: rawContactId,
      conversation_id,
      deal_id,
      provider: requestedProvider,
      currency: requestedCurrency,
      send_whatsapp,
    } = body as Record<string, unknown>;

    const numericAmount = typeof amount === 'number' ? amount : Number(amount);
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
      return NextResponse.json({ error: 'Valid amount greater than 0 is required' }, { status: 400 });
    }

    const descriptionText =
      typeof description === 'string' && description.trim()
        ? description.trim().slice(0, 200)
        : 'Payment Link';

    // Validate workspace ownership of linked entities & resolve contact/currency
    const [accountRes, convRes, dealRes] = await Promise.all([
      supabase
        .from('accounts')
        .select('default_currency')
        .eq('id', accountId)
        .maybeSingle(),
      typeof conversation_id === 'string' && conversation_id
        ? supabase
            .from('conversations')
            .select('id, contact_id')
            .eq('id', conversation_id)
            .eq('account_id', accountId)
            .maybeSingle()
        : Promise.resolve({ data: null }),
      typeof deal_id === 'string' && deal_id
        ? supabase
            .from('deals')
            .select('id, contact_id, currency')
            .eq('id', deal_id)
            .eq('account_id', accountId)
            .maybeSingle()
        : Promise.resolve({ data: null }),
    ]);

    if (typeof conversation_id === 'string' && conversation_id && !convRes.data) {
      return NextResponse.json({ error: 'Conversation not found in workspace' }, { status: 404 });
    }
    if (typeof deal_id === 'string' && deal_id && !dealRes.data) {
      return NextResponse.json({ error: 'Deal not found in workspace' }, { status: 404 });
    }

    const contactId =
      (typeof rawContactId === 'string' && rawContactId) ||
      (convRes.data as { contact_id?: string | null } | null)?.contact_id ||
      (dealRes.data as { contact_id?: string | null } | null)?.contact_id ||
      null;

    if (contactId) {
      const { data: contactRow } = await supabase
        .from('contacts')
        .select('id, name, phone, email')
        .eq('id', contactId)
        .eq('account_id', accountId)
        .maybeSingle();
      if (!contactRow) {
        return NextResponse.json({ error: 'Contact not found in workspace' }, { status: 404 });
      }
    }

    const currencyCode = (
      (typeof requestedCurrency === 'string' && requestedCurrency.trim()) ||
      (dealRes.data as { currency?: string | null } | null)?.currency ||
      (accountRes.data as { default_currency?: string | null } | null)?.default_currency ||
      'USD'
    )
      .trim()
      .toUpperCase()
      .slice(0, 3);

    // 1. Fetch active payment configs for this workspace
    let configQuery = supabase
      .from('payment_configs')
      .select('*')
      .eq('account_id', accountId)
      .eq('is_active', true);
    if (requestedProvider === 'stripe' || requestedProvider === 'razorpay') {
      configQuery = configQuery.eq('provider', requestedProvider);
    }
    const { data: configs, error: configError } = await configQuery;

    if (configError || !configs || configs.length === 0) {
      return NextResponse.json(
        { error: 'No active payment provider configured. Set up Stripe or Razorpay in Settings.' },
        { status: 400 }
      );
    }

    const config =
      configs.find((c) => c.provider === (currencyCode === 'INR' ? 'razorpay' : 'stripe')) ??
      configs[0];
    const provider = config.provider as 'stripe' | 'razorpay';

    let apiKeyId = '';
    let apiKeySecret = '';
    try {
      apiKeyId = decrypt(config.api_key_id);
      apiKeySecret = decrypt(config.api_key_secret);
    } catch {
      return NextResponse.json({ error: 'Invalid payment API keys in configuration' }, { status: 500 });
    }

    const appUrl =
      process.env.NEXT_PUBLIC_SITE_URL ||
      new URL(request.url).origin ||
      'http://localhost:3000';
    const minorAmount = toMinorUnits(numericAmount, currencyCode);

    let providerLinkId = '';
    let paymentUrl = '';

    // 2. Create payment link with the selected provider
    if (provider === 'razorpay') {
      const authHeader = Buffer.from(`${apiKeyId}:${apiKeySecret}`).toString('base64');
      const rzpBody: Record<string, unknown> = {
        amount: minorAmount,
        currency: currencyCode,
        description: descriptionText,
        callback_url: `${appUrl}/inbox?payment_status=success`,
        callback_method: 'get',
        notes: {
          account_id: accountId,
          ...(typeof conversation_id === 'string' && conversation_id ? { conversation_id } : {}),
          ...(contactId ? { contact_id: contactId } : {}),
          ...(typeof deal_id === 'string' && deal_id ? { deal_id } : {}),
        },
      };

      const rzpRes = await fetch('https://api.razorpay.com/v1/payment_links', {
        method: 'POST',
        headers: {
          Authorization: `Basic ${authHeader}`,
          'Content-Type': 'application/json',
        },
        signal: AbortSignal.timeout(15_000),
        body: JSON.stringify(rzpBody),
      });

      if (!rzpRes.ok) {
        const errorData = await rzpRes.text();
        console.error('[payments/create-link] Razorpay API Error:', errorData);
        return NextResponse.json({ error: 'Failed to create payment link with Razorpay' }, { status: 502 });
      }

      const rzpData = (await rzpRes.json()) as { id?: string; short_url?: string };
      providerLinkId = rzpData.id ?? '';
      paymentUrl = rzpData.short_url ?? '';
    } else {
      const params = new URLSearchParams({
        'line_items[0][price_data][currency]': currencyCode.toLowerCase(),
        'line_items[0][price_data][product_data][name]': descriptionText,
        'line_items[0][price_data][unit_amount]': String(minorAmount),
        'line_items[0][quantity]': '1',
        mode: 'payment',
        success_url: `${appUrl}/inbox?payment_status=success`,
        cancel_url: `${appUrl}/inbox?payment_status=cancelled`,
        'metadata[account_id]': accountId,
      });
      if (typeof conversation_id === 'string' && conversation_id) {
        params.set('metadata[conversation_id]', conversation_id);
      }
      if (contactId) {
        params.set('metadata[contact_id]', contactId);
      }
      if (typeof deal_id === 'string' && deal_id) {
        params.set('metadata[deal_id]', deal_id);
      }

      const response = await fetch('https://api.stripe.com/v1/checkout/sessions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKeySecret}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        signal: AbortSignal.timeout(15_000),
        body: params.toString(),
      });

      if (!response.ok) {
        const errorData = await response.text();
        console.error('[payments/create-link] Stripe API Error:', errorData);
        return NextResponse.json({ error: 'Failed to create payment link with Stripe' }, { status: 502 });
      }

      const session = (await response.json()) as { id?: string; url?: string };
      providerLinkId = session.id ?? '';
      paymentUrl = session.url ?? '';
    }

    if (!providerLinkId || !paymentUrl) {
      return NextResponse.json({ error: 'Payment provider returned an incomplete link' }, { status: 502 });
    }

    // 3. Store in payment_links
    const { data: link, error: insertError } = await supabase
      .from('payment_links')
      .insert({
        account_id: accountId,
        contact_id: contactId,
        conversation_id: typeof conversation_id === 'string' ? conversation_id || null : null,
        deal_id: typeof deal_id === 'string' ? deal_id || null : null,
        provider,
        provider_link_id: providerLinkId,
        amount: numericAmount,
        currency: currencyCode,
        description: descriptionText,
        status: 'created',
        payment_url: paymentUrl,
      })
      .select()
      .single();

    if (insertError) {
      console.error('[payments/create-link] DB Insert Error:', insertError);
      return NextResponse.json({ error: 'Failed to save payment link to database' }, { status: 500 });
    }

    let whatsappSent = false;
    let whatsappError: string | null = null;
    if (send_whatsapp === true && typeof conversation_id === 'string' && conversation_id) {
      try {
        const formatted = formatCurrency(numericAmount, currencyCode);
        await sendMessageToConversation(supabase, accountId, {
          conversationId: conversation_id,
          messageType: 'interactive',
          contentText: `Please complete your payment for ${descriptionText}.`,
          ctaUrl: {
            headerText: `Payment Request • ${formatted}`,
            footerText: provider === 'razorpay' ? 'Powered by Razorpay' : 'Powered by Stripe',
            displayText: 'Pay Now',
            url: paymentUrl,
          },
        });
        whatsappSent = true;
      } catch (err) {
        whatsappError = err instanceof Error ? err.message : 'Could not send WhatsApp CTA button';
      }
    }

    return NextResponse.json({ success: true, link, whatsappSent, whatsappError });
  } catch (err) {
    return toErrorResponse(err);
  }
}
