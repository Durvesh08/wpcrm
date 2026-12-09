import type { SupabaseClient } from '@supabase/supabase-js';
import { decrypt } from '@/lib/whatsapp/encryption';
import {
  isMarketingCooldownMetaError,
  isMetaRateLimitError,
  sendTemplateMessage,
} from '@/lib/whatsapp/meta-api';
import {
  isRecipientNotAllowedError,
  isValidE164,
  phoneVariants,
  sanitizePhoneForMeta,
} from '@/lib/whatsapp/phone-utils';
import { isMessageTemplate } from '@/lib/whatsapp/template-row-guard';
import {
  resolveBroadcastSendParams,
  type VariableMapping,
} from '@/lib/whatsapp/broadcast-variables';
import type { Contact } from '@/types';

const CHUNK_SIZE = 25;

export interface BroadcastQueueResult {
  promotedScheduled: number;
  processedBroadcasts: number;
  sent: number;
  failed: number;
  rateLimited: boolean;
}

/**
 * Promote due `scheduled` broadcasts into `sending`, materialize missing
 * recipients if needed, and drain `pending` recipients in Hobby-safe chunks.
 */
export async function processBroadcastQueue(
  admin: SupabaseClient,
): Promise<BroadcastQueueResult> {
  const nowIso = new Date().toISOString();
  const result: BroadcastQueueResult = {
    promotedScheduled: 0,
    processedBroadcasts: 0,
    sent: 0,
    failed: 0,
    rateLimited: false,
  };

  // 1. Promote due scheduled broadcasts
  const { data: due } = await admin
    .from('broadcasts')
    .select('*')
    .eq('status', 'scheduled')
    .lte('scheduled_at', nowIso)
    .limit(5);

  for (const broadcast of due ?? []) {
    const { data: claimed } = await admin
      .from('broadcasts')
      .update({ status: 'sending', updated_at: nowIso })
      .eq('id', broadcast.id)
      .eq('status', 'scheduled')
      .select('id')
      .maybeSingle();

    if (!claimed) continue;
    result.promotedScheduled++;

    // Legacy scheduled broadcasts may have no recipient rows yet — materialize them safely.
    const { count: existingRecCount } = await admin
      .from('broadcast_recipients')
      .select('id', { count: 'exact', head: true })
      .eq('broadcast_id', broadcast.id);

    if ((existingRecCount ?? 0) === 0) {
      const contacts = await resolveBroadcastAudienceFallback(
        admin,
        broadcast.account_id,
        (broadcast.audience_filter ?? {}) as Record<string, unknown>,
      );
      if (contacts.length > 0) {
        const rows = contacts.map((c) => ({
          broadcast_id: broadcast.id,
          contact_id: c.id,
          status: 'pending',
        }));
        for (let i = 0; i < rows.length; i += 200) {
          await admin.from('broadcast_recipients').insert(rows.slice(i, i + 200));
        }
        await admin
          .from('broadcasts')
          .update({ total_recipients: contacts.length })
          .eq('id', broadcast.id);
      }
    }
  }

  // 2. Process active `sending` broadcasts in bounded chunks
  const { data: active } = await admin
    .from('broadcasts')
    .select('*')
    .eq('status', 'sending')
    .order('created_at', { ascending: true })
    .limit(3);

  for (const broadcast of active ?? []) {
    result.processedBroadcasts++;

    const { data: config } = await admin
      .from('whatsapp_config')
      .select('*')
      .eq('account_id', broadcast.account_id)
      .maybeSingle();

    const { data: rawTemplate } = await admin
      .from('message_templates')
      .select('*')
      .eq('account_id', broadcast.account_id)
      .eq('name', broadcast.template_name)
      .eq('language', broadcast.template_language || 'en_US')
      .maybeSingle();

    const template = rawTemplate && isMessageTemplate(rawTemplate) ? rawTemplate : null;

    if (!config || !template) {
      await markRemainingFailed(
        admin,
        broadcast.id,
        !config ? 'WhatsApp is not configured' : 'Template not found locally',
      );
      continue;
    }

    if (
      template.status === 'PAUSED' ||
      template.status === 'DISABLED' ||
      template.quality_score === 'RED'
    ) {
      await markRemainingFailed(
        admin,
        broadcast.id,
        `Template "${template.name}" is ${template.status} / quality ${template.quality_score ?? 'RED'}`,
      );
      continue;
    }

    const { data: pendingRows } = await admin
      .from('broadcast_recipients')
      .select('*, contact:contacts(*)')
      .eq('broadcast_id', broadcast.id)
      .eq('status', 'pending')
      .order('created_at', { ascending: true })
      .limit(CHUNK_SIZE);

    if (!pendingRows || pendingRows.length === 0) {
      await finalizeBroadcastStatus(admin, broadcast.id);
      continue;
    }

    const accessToken = decrypt(config.access_token);
    const variables = (broadcast.template_variables ?? {}) as Record<string, VariableMapping>;

    const contactIds = pendingRows
      .map((r) => (r.contact as Contact | null)?.id)
      .filter((id): id is string => Boolean(id));
    const customIndex = await fetchCustomValuesServer(admin, contactIds);

    for (const recipient of pendingRows) {
      const contact = recipient.contact as Contact | null;
      if (!contact?.phone) {
        result.failed++;
        await admin
          .from('broadcast_recipients')
          .update({ status: 'failed', error_message: 'Missing contact phone' })
          .eq('id', recipient.id);
        continue;
      }

      if (template.category === 'Marketing' && contact.marketing_opt_in_status === 'opted_out') {
        result.failed++;
        await admin
          .from('broadcast_recipients')
          .update({ status: 'failed', error_message: 'Contact opted out (STOP)' })
          .eq('id', recipient.id);
        continue;
      }

      const sanitized = sanitizePhoneForMeta(contact.phone);
      if (!isValidE164(sanitized)) {
        result.failed++;
        await admin
          .from('broadcast_recipients')
          .update({ status: 'failed', error_message: 'Invalid E.164 phone' })
          .eq('id', recipient.id);
        continue;
      }

      const { body, messageParams } = resolveBroadcastSendParams(
        variables,
        contact,
        customIndex.get(contact.id),
      );

      let sentMessageId: string | null = null;
      let lastError: string | null = null;
      let hitRateLimit = false;

      for (const variant of phoneVariants(sanitized)) {
        try {
          const sent = await sendTemplateMessage({
            phoneNumberId: config.phone_number_id,
            accessToken,
            to: variant,
            templateName: broadcast.template_name,
            language: broadcast.template_language || 'en_US',
            template,
            messageParams,
            params: body,
          });
          sentMessageId = sent.messageId;
          lastError = null;
          break;
        } catch (err) {
          if (isMetaRateLimitError(err)) {
            hitRateLimit = true;
            result.rateLimited = true;
            break;
          }
          if (isMarketingCooldownMetaError(err)) {
            lastError = 'Meta frequency cap / 24h marketing cooldown (131049)';
            break;
          }
          const msg = err instanceof Error ? err.message : 'Unknown error';
          lastError = msg;
          if (!isRecipientNotAllowedError(msg)) break;
        }
      }

      if (hitRateLimit) {
        // Leave remaining rows in `pending` so the next cron tick resumes safely.
        break;
      }

      if (sentMessageId) {
        result.sent++;
        await admin
          .from('broadcast_recipients')
          .update({
            status: 'sent',
            sent_at: new Date().toISOString(),
            whatsapp_message_id: sentMessageId,
            error_message: null,
          })
          .eq('id', recipient.id);
      } else {
        result.failed++;
        await admin
          .from('broadcast_recipients')
          .update({
            status: 'failed',
            error_message: lastError ?? 'Unknown send failure',
          })
          .eq('id', recipient.id);
      }
    }

    if (!result.rateLimited) {
      await finalizeBroadcastStatus(admin, broadcast.id);
    }
  }

  return result;
}

async function markRemainingFailed(
  admin: SupabaseClient,
  broadcastId: string,
  reason: string,
) {
  await admin
    .from('broadcast_recipients')
    .update({ status: 'failed', error_message: reason })
    .eq('broadcast_id', broadcastId)
    .eq('status', 'pending');

  await finalizeBroadcastStatus(admin, broadcastId);
}

async function finalizeBroadcastStatus(admin: SupabaseClient, broadcastId: string) {
  const { count: remainingPending } = await admin
    .from('broadcast_recipients')
    .select('id', { count: 'exact', head: true })
    .eq('broadcast_id', broadcastId)
    .eq('status', 'pending');

  if ((remainingPending ?? 0) > 0) return;

  const { count: sentOrBetter } = await admin
    .from('broadcast_recipients')
    .select('id', { count: 'exact', head: true })
    .eq('broadcast_id', broadcastId)
    .in('status', ['sent', 'delivered', 'read', 'replied']);

  await admin
    .from('broadcasts')
    .update({
      status: (sentOrBetter ?? 0) > 0 ? 'sent' : 'failed',
      updated_at: new Date().toISOString(),
    })
    .eq('id', broadcastId);
}

async function fetchCustomValuesServer(
  admin: SupabaseClient,
  contactIds: string[],
): Promise<Map<string, Map<string, string>>> {
  const index = new Map<string, Map<string, string>>();
  if (contactIds.length === 0) return index;

  const { data } = await admin
    .from('contact_custom_values')
    .select('contact_id, custom_field_id, value')
    .in('contact_id', contactIds);

  for (const row of data ?? []) {
    const m = index.get(row.contact_id) ?? new Map<string, string>();
    m.set(row.custom_field_id, row.value ?? '');
    index.set(row.contact_id, m);
  }
  return index;
}

async function resolveBroadcastAudienceFallback(
  admin: SupabaseClient,
  accountId: string,
  filter: Record<string, unknown>,
): Promise<{ id: string }[]> {
  const type = String(filter.type || 'all');
  const excludeTagIds = Array.isArray(filter.excludeTagIds)
    ? (filter.excludeTagIds as string[])
    : [];

  let contacts: { id: string }[] = [];
  if (type === 'tags' && Array.isArray(filter.tagIds) && filter.tagIds.length > 0) {
    const { data: tagRows } = await admin
      .from('contact_tags')
      .select('contact_id')
      .in('tag_id', filter.tagIds as string[]);
    const ids = [...new Set((tagRows ?? []).map((r) => r.contact_id as string))];
    if (ids.length > 0) {
      const { data } = await admin
        .from('contacts')
        .select('id')
        .eq('account_id', accountId)
        .in('id', ids);
      contacts = (data ?? []) as { id: string }[];
    }
  } else {
    const { data } = await admin
      .from('contacts')
      .select('id')
      .eq('account_id', accountId);
    contacts = (data ?? []) as { id: string }[];
  }

  if (excludeTagIds.length > 0 && contacts.length > 0) {
    const { data: ex } = await admin
      .from('contact_tags')
      .select('contact_id')
      .in('tag_id', excludeTagIds);
    const exSet = new Set((ex ?? []).map((r) => r.contact_id as string));
    contacts = contacts.filter((c) => !exSet.has(c.id));
  }
  return contacts;
}
