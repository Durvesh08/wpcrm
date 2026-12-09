import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

vi.mock('./meta-api', () => ({
  sendTextMessage: vi.fn(async () => ({ messageId: 'wamid.text1' })),
  sendTemplateMessage: vi.fn(async () => ({ messageId: 'wamid.tpl1' })),
  sendMediaMessage: vi.fn(async () => ({ messageId: 'wamid.media1' })),
  MetaApiError: class extends Error {
    status = 502;
  },
  isOutsideWindowMetaError: vi.fn(() => false),
  isMarketingCooldownMetaError: vi.fn(() => false),
}));

vi.mock('./encryption', () => ({
  decrypt: vi.fn((v: string) => v),
  encrypt: vi.fn((v: string) => v),
  isLegacyFormat: vi.fn(() => false),
}));

vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: vi.fn(() => ({
    from: vi.fn(() => ({
      update: vi.fn(() => ({
        eq: vi.fn().mockReturnThis(),
        then: undefined,
      })),
    })),
  })),
}));

import { sendMessageToConversation, SendMessageError } from './send-message';
import { sendTextMessage, sendTemplateMessage } from './meta-api';

function buildMockDb(opts: {
  conversation: Record<string, unknown>;
  templateCategory?: string;
  onMessageInsert?: (payload: Record<string, unknown>) => void;
  onConversationUpdate?: (payload: Record<string, unknown>) => void;
}): SupabaseClient {
  return {
    from(table: string) {
      if (table === 'conversations') {
        return {
          select() {
            return {
              eq() { return this; },
              single: async () => ({ data: opts.conversation, error: null }),
            };
          },
          update(payload: Record<string, unknown>) {
            opts.onConversationUpdate?.(payload);
            return {
              eq: async () => ({ error: null }),
            };
          },
        };
      }
      if (table === 'whatsapp_config') {
        return {
          select() {
            return {
              eq() { return this; },
              single: async () => ({
                data: { id: 'cfg-1', phone_number_id: 'pn-1', access_token: 'tok-1' },
                error: null,
              }),
            };
          },
        };
      }
      if (table === 'message_templates') {
        return {
          select() {
            return {
              eq() { return this; },
              limit() { return this; },
              maybeSingle: async () => ({
                data: {
                  id: 'tpl-1',
                  user_id: 'u-1',
                  name: 'promo_offer',
                  category: opts.templateCategory ?? 'Marketing',
                  language: 'en_US',
                  body_text: 'Hello',
                },
                error: null,
              }),
            };
          },
        };
      }
      if (table === 'messages') {
        return {
          insert(payload: Record<string, unknown>) {
            opts.onMessageInsert?.(payload);
            return {
              select() {
                return {
                  single: async () => ({ data: { id: 'msg-1', ...payload }, error: null }),
                };
              },
            };
          },
        };
      }
      throw new Error(`Unexpected table ${table}`);
    },
  } as unknown as SupabaseClient;
}

describe('sendMessageToConversation — compliance & internal notes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('allows internal note even when 24h CSW has expired without calling Meta', async () => {
    let insertedMsg: Record<string, unknown> | null = null;
    let updatedConv: Record<string, unknown> | null = null;
    const db = buildMockDb({
      conversation: {
        id: 'conv-1',
        last_customer_message_at: '2025-01-01T00:00:00.000Z',
        contact: { id: 'ct-1', phone: '+14155550123' },
      },
      onMessageInsert: (p) => { insertedMsg = p; },
      onConversationUpdate: (p) => { updatedConv = p; },
    });

    const result = await sendMessageToConversation(db, 'acct-1', {
      conversationId: 'conv-1',
      messageType: 'note',
      contentText: 'Private rep handoff note',
    });

    expect(sendTextMessage).not.toHaveBeenCalled();
    expect(result.whatsappMessageId).toMatch(/^note-/);
    expect(insertedMsg?.['content_type']).toBe('note');
    expect(insertedMsg?.['account_id']).toBe('acct-1');
    expect(updatedConv).not.toHaveProperty('last_message_text');
  });

  it('rejects plain text when 24h CSW is expired', async () => {
    const db = buildMockDb({
      conversation: {
        id: 'conv-1',
        last_customer_message_at: '2025-01-01T00:00:00.000Z',
        contact: { id: 'ct-1', phone: '+14155550123' },
      },
    });

    await expect(
      sendMessageToConversation(db, 'acct-1', {
        conversationId: 'conv-1',
        messageType: 'text',
        contentText: 'Following up outside 24h window',
      }),
    ).rejects.toMatchObject({ status: 422 } satisfies Partial<SendMessageError>);
    expect(sendTextMessage).not.toHaveBeenCalled();
  });

  it('blocks Marketing templates for opted-out contacts while allowing Utility templates', async () => {
    const dbMarketing = buildMockDb({
      conversation: {
        id: 'conv-1',
        last_customer_message_at: '2025-01-01T00:00:00.000Z',
        contact: {
          id: 'ct-1',
          phone: '+14155550123',
          marketing_opt_in_status: 'opted_out',
        },
      },
      templateCategory: 'Marketing',
    });

    await expect(
      sendMessageToConversation(dbMarketing, 'acct-1', {
        conversationId: 'conv-1',
        messageType: 'template',
        templateName: 'promo_offer',
      }),
    ).rejects.toMatchObject({ status: 422 });
    expect(sendTemplateMessage).not.toHaveBeenCalled();

    const dbUtility = buildMockDb({
      conversation: {
        id: 'conv-1',
        last_customer_message_at: '2025-01-01T00:00:00.000Z',
        contact: {
          id: 'ct-1',
          phone: '+14155550123',
          marketing_opt_in_status: 'opted_out',
        },
      },
      templateCategory: 'Utility',
    });

    const ok = await sendMessageToConversation(dbUtility, 'acct-1', {
      conversationId: 'conv-1',
      messageType: 'template',
      templateName: 'order_receipt',
    });
    expect(ok.whatsappMessageId).toBe('wamid.tpl1');
  });
});
