import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { AiConfig } from './types'

// Shared, hoisted mock state so the module mocks can close over it.
const h = vi.hoisted(() => ({
  loadAiConfig: vi.fn(),
  buildConversationContext: vi.fn(),
  retrieveKnowledge: vi.fn(),
  generateReply: vi.fn(),
  engineSendText: vi.fn(),
  state: {
    conv: null as Record<string, unknown> | null,
    autoResponders: [] as { id: string }[],
    claim: true as boolean,
    updatePayload: null as Record<string, unknown> | null,
    contactUpdatePayload: null as Record<string, unknown> | null,
    conversationUpdatePayload: null as Record<string, unknown> | null,
    rpcCalls: [] as { name: string; args: unknown }[],
    reminders: [] as Record<string, unknown>[],
    notifications: [] as Record<string, unknown>[],
    tags: [] as Record<string, unknown>[],
    contactTags: [] as Record<string, unknown>[],
  },
}))

vi.mock('./config', () => ({ loadAiConfig: h.loadAiConfig }))
vi.mock('./context', () => ({ buildConversationContext: h.buildConversationContext }))
vi.mock('./knowledge', () => ({ retrieveKnowledge: h.retrieveKnowledge }))
vi.mock('./generate', () => ({ generateReply: h.generateReply }))
vi.mock('@/lib/flows/meta-send', () => ({ engineSendText: h.engineSendText }))
vi.mock('./admin-client', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      if (table === 'automations') {
        const chain = {
          select: () => chain,
          eq: () => chain,
          in: () => chain,
          limit: () =>
            Promise.resolve({ data: h.state.autoResponders, error: null }),
        }
        return chain
      }
      if (table === 'follow_up_reminders') {
        return {
          insert: (payload: Record<string, unknown>) => {
            h.state.reminders.push(payload)
            return Promise.resolve({ error: null })
          },
        }
      }
      if (table === 'contacts') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: () =>
                Promise.resolve({ data: { name: 'John Doe', phone: '+1234567890' }, error: null }),
            }),
          }),
          update: (payload: Record<string, unknown>) => {
            h.state.updatePayload = payload
            h.state.contactUpdatePayload = payload
            return { eq: () => Promise.resolve({ error: null }) }
          },
        }
      }
      if (table === 'tags') {
        return {
          select: () => ({
            eq: () => ({
              ilike: (_field: string, val: string) => ({
                maybeSingle: () => {
                  const existing = h.state.tags.find((t) => (t.name as string).toLowerCase() === val.toLowerCase())
                  return Promise.resolve({ data: existing || null, error: null })
                },
              }),
            }),
          }),
          insert: (payload: Record<string, unknown>) => {
            const newTag = { id: `tag-${h.state.tags.length + 1}`, ...payload }
            h.state.tags.push(newTag)
            return {
              select: () => ({
                maybeSingle: () => Promise.resolve({ data: newTag, error: null }),
              }),
            }
          },
        }
      }
      if (table === 'contact_tags') {
        return {
          upsert: (payload: Record<string, unknown>) => {
            h.state.contactTags.push(payload)
            return Promise.resolve({ error: null })
          },
        }
      }
      if (table === 'notifications') {
        return {
          insert: (payload: Record<string, unknown>) => {
            h.state.notifications.push(payload)
            return Promise.resolve({ error: null })
          },
        }
      }
      // conversations
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: () =>
              Promise.resolve({ data: h.state.conv, error: null }),
          }),
        }),
        update: (payload: Record<string, unknown>) => {
          h.state.updatePayload = payload
          h.state.conversationUpdatePayload = payload
          return { eq: () => Promise.resolve({ error: null }) }
        },
      }
    },
    rpc: (name: string, args: unknown) => {
      h.state.rpcCalls.push({ name, args })
      return Promise.resolve({ data: h.state.claim, error: null })
    },
  }),
}))

import { dispatchInboundToAiReply } from './auto-reply'

const ARGS = {
  accountId: 'acct-1',
  conversationId: 'conv-1',
  contactId: 'contact-1',
  configOwnerUserId: 'user-1',
}

function aiConfig(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: 'openai',
    model: 'gpt-test',
    apiKey: 'sk-test',
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: true,
    autoReplyMaxPerConversation: 3,
    embeddingsApiKey: null,
    ...overrides,
  }
}

beforeEach(() => {
  h.state.conv = {
    assigned_agent_id: null,
    ai_autoreply_disabled: false,
    ai_reply_count: 0,
  }
  h.state.autoResponders = []
  h.state.claim = true
  h.state.updatePayload = null
  h.state.contactUpdatePayload = null
  h.state.conversationUpdatePayload = null
  h.state.rpcCalls = []
  h.state.reminders = []
  h.state.notifications = []
  h.state.tags = []
  h.state.contactTags = []
  h.loadAiConfig.mockResolvedValue(aiConfig())
  h.buildConversationContext.mockResolvedValue([{ role: 'user', content: 'hi' }])
  h.retrieveKnowledge.mockResolvedValue([])
  h.generateReply.mockResolvedValue({ text: 'Hello!', handoff: false })
  h.engineSendText.mockResolvedValue({ whatsapp_message_id: 'm1' })
})

describe('dispatchInboundToAiReply — eligibility gates', () => {
  it('claims a slot and sends on the happy path', async () => {
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.rpcCalls).toEqual([
      {
        name: 'claim_ai_reply_slot',
        args: { conversation_id: 'conv-1', max_replies: 3 },
      },
    ])
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
  })

  it('grounds the reply in retrieved knowledge', async () => {
    h.retrieveKnowledge.mockResolvedValue(['Returns accepted within 30 days.'])
    await dispatchInboundToAiReply(ARGS)
    expect(h.retrieveKnowledge).toHaveBeenCalled()
    const systemPrompt = h.generateReply.mock.calls[0][0].systemPrompt as string
    expect(systemPrompt).toContain('Returns accepted within 30 days.')
  })

  it('stands down when an active message-level automation exists', async () => {
    h.state.autoResponders = [{ id: 'auto-1' }]
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('does not send when the atomic slot claim loses the race', async () => {
    h.state.claim = false
    await dispatchInboundToAiReply(ARGS)
    // It still attempts the claim, but the send is skipped.
    expect(h.state.rpcCalls).toHaveLength(1)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when AI is off / not configured', async () => {
    h.loadAiConfig.mockResolvedValue(null)
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when auto-reply is disabled for the account', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ autoReplyEnabled: false }))
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when a human agent is assigned', async () => {
    h.state.conv = {
      assigned_agent_id: 'agent-9',
      ai_autoreply_disabled: false,
      ai_reply_count: 0,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when auto-reply was disabled on this conversation', async () => {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: true,
      ai_reply_count: 0,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when the per-conversation cap is reached', async () => {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: false,
      ai_reply_count: 3,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when there is nothing to reply to', async () => {
    h.buildConversationContext.mockResolvedValue([])
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
  })
})

describe('dispatchInboundToAiReply — handoff', () => {
  it('disables auto-reply and does not send on handoff', async () => {
    h.generateReply.mockResolvedValue({ text: '', handoff: true })
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.state.updatePayload).toEqual({
      ai_autoreply_disabled: true,
      status: 'pending',
    })
    expect(h.state.notifications).toHaveLength(1)
    expect(h.state.notifications[0]).toMatchObject({ type: 'handoff_required' })
    expect(h.state.rpcCalls).toHaveLength(0)
  })
})

describe('dispatchInboundToAiReply — automated call booking', () => {
  it('inserts into follow_up_reminders, updates contact, and emits team notification when booking is returned', async () => {
    const bookingTime = '2026-09-08T15:00:00.000Z'
    h.generateReply.mockResolvedValue({
      text: 'Perfect! I booked our call for tomorrow at 3:00 PM.',
      handoff: false,
      booking: {
        datetime: bookingTime,
        title: 'Demo Call with Client',
        kind: 'meeting',
      },
    })

    await dispatchInboundToAiReply(ARGS)

    // Calendar booking inserted
    expect(h.state.reminders).toHaveLength(1)
    expect(h.state.reminders[0]).toMatchObject({
      account_id: 'acct-1',
      contact_id: 'contact-1',
      conversation_id: 'conv-1',
      user_id: 'user-1',
      assigned_user_id: 'user-1',
      kind: 'meeting',
      title: 'Demo Call with Client',
      due_at: bookingTime,
      status: 'scheduled',
    })

    // Contact lead stage updated
    expect(h.state.updatePayload).toMatchObject({
      next_follow_up_at: bookingTime,
      lead_stage: 'sales_ready',
    })

    // Notification created
    expect(h.state.notifications).toHaveLength(1)
    expect(h.state.notifications[0]).toMatchObject({
      account_id: 'acct-1',
      user_id: 'user-1',
      title: '📅 New Call Booked by AI',
    })

    // Clean confirmation message sent to WhatsApp
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conv-1',
        text: 'Perfect! I booked our call for tomorrow at 3:00 PM.',
      }),
    )
  })
})

describe('dispatchInboundToAiReply — automated lead labeling & tagging', () => {
  it('updates contact profile, conversation chat_label, and creates contact_tags when labels are returned', async () => {
    h.generateReply.mockResolvedValue({
      text: 'Welcome! We help healthcare companies with marketing and automation.',
      handoff: false,
      labels: {
        industry: 'Healthcare',
        service: 'Automation',
        tags: ['Healthcare', 'Automation'],
        chatLabel: 'Healthcare',
      },
    })

    await dispatchInboundToAiReply(ARGS)

    // Contact profile updated
    expect(h.state.contactUpdatePayload).toEqual({
      industry: 'Healthcare',
      requirement: 'Automation',
    })

    // Conversation chat_label updated
    expect(h.state.conversationUpdatePayload).toEqual({
      chat_label: 'Healthcare',
    })

    // Tags created and linked
    expect(h.state.tags).toHaveLength(2)
    expect(h.state.tags.map((t) => t.name)).toEqual(['Healthcare', 'Automation'])
    expect(h.state.contactTags).toHaveLength(2)
    expect(h.state.contactTags[0]).toEqual({
      contact_id: 'contact-1',
      tag_id: 'tag-1',
    })
    expect(h.state.contactTags[1]).toEqual({
      contact_id: 'contact-1',
      tag_id: 'tag-2',
    })
  })
})

