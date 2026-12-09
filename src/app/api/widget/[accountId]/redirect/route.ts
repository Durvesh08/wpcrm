import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { verifyPhoneNumber } from '@/lib/whatsapp/meta-api';
import { decrypt } from '@/lib/whatsapp/encryption';

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY!; // unauthenticated read

export async function GET(
  request: Request,
  context: { params: Promise<{ accountId: string }> }
) {
  const { accountId } = await context.params;
  const { searchParams } = new URL(request.url);
  const text = searchParams.get('text') || '';

  const supabase = createClient(supabaseUrl, supabaseKey);

  const { data: config, error } = await supabase
    .from('whatsapp_config')
    .select('phone_number_id, access_token, display_phone_number')
    .eq('account_id', accountId)
    .maybeSingle();

  if (error || !config) {
    return new NextResponse('WhatsApp configuration not found.', { status: 404 });
  }

  try {
    let rawPhone = (config as { display_phone_number?: string | null }).display_phone_number || '';
    if (!rawPhone) {
      const accessToken = decrypt(config.access_token);
      const phoneInfo = await verifyPhoneNumber({
        phoneNumberId: config.phone_number_id,
        accessToken,
      });
      rawPhone = phoneInfo.display_phone_number;
      if (rawPhone) {
        void supabase
          .from('whatsapp_config')
          .update({ display_phone_number: rawPhone })
          .eq('account_id', accountId);
      }
    }

    const phone = rawPhone.replace(/\D/g, '');
    if (!phone) {
      return new NextResponse('WhatsApp display number unavailable.', { status: 503 });
    }

    const waUrl = new URL(`https://wa.me/${phone}`);
    if (text) {
      waUrl.searchParams.set('text', text);
    }

    return NextResponse.redirect(waUrl.toString());
  } catch (err) {
    console.error('Widget redirect error:', err);
    return new NextResponse('Error generating redirect.', { status: 500 });
  }
}
