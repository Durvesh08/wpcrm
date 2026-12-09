import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { loadAiConfig } from '@/lib/ai/config';
import { generateReply } from '@/lib/ai/generate';
import { AiError } from '@/lib/ai/types';
import { claimManagedAiCredit, MANAGED_AI_LIMITS } from '@/lib/ai/managed-usage';
import { calculateLeadScore } from '@/lib/contacts/lead-scoring';
import { parseBookingDateTime } from '@/lib/ai/booking-parser';
import {
  extractJsonObject,
  TEXT_FIELDS,
  type ExtractedLeadProfile,
} from '@/lib/contacts/extract-json';

function cleanText(value: unknown, max = 800) {
  return typeof value === 'string' ? value.trim().slice(0, max) || null : null;
}

function normalizeProfile(raw: Record<string, unknown>, contextMessages?: string): ExtractedLeadProfile {
  const profile: ExtractedLeadProfile = {};
  for (const field of TEXT_FIELDS) {
    profile[field] = cleanText(raw[field]);
  }

  const followUp = cleanText(raw.next_follow_up_at, 120);
  if (followUp) {
    const parsed = parseBookingDateTime(followUp);
    if (parsed) {
      profile.next_follow_up_at = parsed;
    } else {
      const date = new Date(followUp);
      profile.next_follow_up_at = Number.isNaN(date.getTime()) ? null : date.toISOString();
    }
  }

  // Ensure "Meta Ads" isn't generic "Ads Agency", and "Trading" / "Share Market" are accurately captured
  const combinedContext = `${contextMessages || ''} ${String(raw.conversation_summary || '')} ${String(raw.requirement || '')} ${String(raw.industry || '')}`;
  if (/\b(meta ads?|facebook ads?|fb ads?|insta(?:gram)? ads?)\b/i.test(combinedContext)) {
    if (profile.requirement === 'Ads Agency' || !profile.requirement) {
      profile.requirement = 'Meta Ads';
    }
  }
  if (/\b(share\s*market|trading|stocks?|forex|crypto)\b/i.test(combinedContext)) {
    if (profile.industry === 'Finance' || !profile.industry) {
      profile.industry = 'Trading';
    }
  }

  return profile;
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');
    const { id } = await params;

    const limit = checkRateLimit(`contact-extract:${userId}`, RATE_LIMITS.aiDraft);
    if (!limit.success) return rateLimitResponse(limit);

    const { data: contact, error: contactError } = await supabase
      .from('contacts')
      .select('id, name, phone, email, company, lead_source, industry, business_type, requirement, problem, desired_outcome, budget, timeline, location, decision_maker, next_follow_up_at, conversation_summary')
      .eq('id', id)
      .eq('account_id', accountId)
      .maybeSingle();
    if (contactError) throw contactError;
    if (!contact) return NextResponse.json({ error: 'Contact not found' }, { status: 404 });

    const { data: conversations, error: conversationError } = await supabase
      .from('conversations')
      .select('id')
      .eq('contact_id', id)
      .eq('account_id', accountId)
      .order('last_message_at', { ascending: false })
      .limit(3);
    if (conversationError) throw conversationError;

    const conversationIds = (conversations ?? []).map((row) => row.id as string);
    if (conversationIds.length === 0) {
      return NextResponse.json(
        { error: 'No conversation history found for this contact.' },
        { status: 400 }
      );
    }

    const { data: messageRows, error: messageError } = await supabase
      .from('messages')
      .select('sender_type, content_type, content_text, created_at')
      .in('conversation_id', conversationIds)
      .order('created_at', { ascending: false })
      .limit(50);
    if (messageError) throw messageError;

    const messages = (messageRows ?? [])
      .reverse()
      .map((message) => {
        const text =
          typeof message.content_text === 'string' && message.content_text.trim()
            ? message.content_text.trim().slice(0, 1200)
            : `[${message.content_type}]`;
        return `${message.sender_type}: ${text}`;
      })
      .join('\n');

    if (!messages.trim()) {
      return NextResponse.json(
        { error: 'No readable messages found for this contact.' },
        { status: 400 }
      );
    }

    const config = await loadAiConfig(supabase, accountId, {
      requireActive: false,
    }).catch((error) => {
      console.error('[contacts/extract] loadAiConfig error:', error);
      throw new AiError('Stored API key could not be decrypted. Re-enter it in AI Setup.', {
        code: 'key_decrypt_failed',
        status: 400,
      });
    });
    if (!config) {
      return NextResponse.json(
        { error: 'Set up an AI provider key in AI Agents before extracting lead data.' },
        { status: 400 }
      );
    }
    if (config.managedAi) {
      const hasCredit = await claimManagedAiCredit(supabase, accountId, userId, 'copilot');
      if (!hasCredit) {
        return NextResponse.json(
          {
            error: `Your included AI Copilot allowance of ${MANAGED_AI_LIMITS.copilot} requests has been used. Add your own API key in AI Agents to continue.`,
            code: 'managed_copilot_limit_reached',
          },
          { status: 429 }
        );
      }
    }

    const nowIso = new Date().toISOString();
    const { data: aiRow } = await supabase
      .from('ai_configs')
      .select('workspace_timezone, preferred_language')
      .eq('account_id', accountId)
      .maybeSingle();
    const workspaceTz = (aiRow?.workspace_timezone as string | undefined) || 'UTC';
    const localTime = (() => {
      try {
        return new Date().toLocaleString('en-US', { timeZone: workspaceTz, hour12: false });
      } catch {
        return nowIso;
      }
    })();

    const systemPrompt = [
      'Extract sales CRM facts from the WhatsApp conversation. Return JSON only. No markdown, no explanation.',
      'Only use the supplied contact and message data. If a value is unknown, return null.',
      `Current reference time: ${nowIso} (Workspace ${workspaceTz}: ${localTime}).`,
      'Use this exact JSON shape: {"name": string|null, "company": string|null, "industry": string|null, "business_type": string|null, "requirement": string|null, "problem": string|null, "desired_outcome": string|null, "budget": string|null, "timeline": string|null, "location": string|null, "decision_maker": string|null, "lead_source": string|null, "next_follow_up_at": string|null, "conversation_summary": string|null}.',
      'Rules:',
      '- Infer industry and requirement accurately from whatever domain the customer describes (SaaS, Real Estate, Healthcare, E-commerce, Agency, Finance, Trading, Retail, Services, etc.).',
      '- For next_follow_up_at, return a valid UTC ISO-8601 timestamp if a future call or follow-up was confirmed. Otherwise null.',
      '- Preserve any confirmed details without inventing unstated facts.',
      '- Keep conversation_summary under 90 words on a single line without raw unescaped newlines.',
      `Existing contact data:\n${JSON.stringify(contact)}`,
      `Recent conversation, oldest first:\n${messages}`,
    ].join('\n\n');

    const { text } = await generateReply({
      config,
      systemPrompt,
      messages: [{ role: 'user', content: 'Extract the CRM profile JSON now.' }],
    });

    let parsed = extractJsonObject(text);
    if (!parsed) {
      console.warn('[contacts/extract] Direct JSON parsing failed, running intelligent message fallback.');
      parsed = {
        conversation_summary: cleanText(messages.split('\n').slice(-4).join(' ').slice(0, 300)),
        next_follow_up_at: parseBookingDateTime(messages),
      };
    }

    const extracted = normalizeProfile(parsed, messages);
    const merged: ExtractedLeadProfile = { ...extracted };
    // Non-destructive merge: keep curated existing CRM values when extraction didn't improve or returned null.
    for (const field of TEXT_FIELDS) {
      const existingVal = (contact as Record<string, unknown>)[field];
      if (!merged[field] && typeof existingVal === 'string' && existingVal.trim()) {
        merged[field] = existingVal;
      }
    }
    if (!merged.next_follow_up_at && contact.next_follow_up_at) {
      merged.next_follow_up_at = contact.next_follow_up_at as string;
    }

    const priority = calculateLeadScore(merged);
    const updates = {
      ...merged,
      lead_score: priority.score,
      lead_stage: priority.stage,
      updated_at: new Date().toISOString(),
    };

    const { data: updated, error: updateError } = await supabase
      .from('contacts')
      .update(updates)
      .eq('id', id)
      .eq('account_id', accountId)
      .select('*')
      .single();
    if (updateError) throw updateError;

    // Auto-create a Calendar reminder if an upcoming follow-up timestamp was newly extracted.
    if (
      extracted.next_follow_up_at &&
      extracted.next_follow_up_at !== contact.next_follow_up_at &&
      Date.parse(extracted.next_follow_up_at) > Date.now()
    ) {
      const { count: existingUpcoming } = await supabase
        .from('follow_up_reminders')
        .select('id', { count: 'exact', head: true })
        .eq('account_id', accountId)
        .eq('contact_id', id)
        .eq('status', 'scheduled');
      if ((existingUpcoming ?? 0) === 0) {
        await supabase.from('follow_up_reminders').insert({
          account_id: accountId,
          contact_id: id,
          conversation_id: conversationIds[0] ?? null,
          user_id: userId,
          assigned_user_id: userId,
          kind: 'follow_up',
          title: merged.requirement
            ? `Follow-up: ${merged.requirement}`
            : `Follow-up with ${merged.name || 'lead'}`,
          due_at: extracted.next_follow_up_at,
          status: 'scheduled',
          reminder_minutes_before: 30,
        });
      }
    }

    return NextResponse.json({ contact: updated, extracted: merged, lead_score: priority.score, lead_stage: priority.stage });
  } catch (error) {
    if (error instanceof AiError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.status }
      );
    }
    return toErrorResponse(error);
  }
}
