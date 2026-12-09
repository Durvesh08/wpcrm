import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { loadAiConfig } from '@/lib/ai/config'
import { transcribeAudio, transcribeAudioBuffer } from '@/lib/ai/transcribe'
import { decrypt } from '@/lib/whatsapp/encryption'
import { getMediaUrl, downloadMedia } from '@/lib/whatsapp/meta-api'
import { AiError } from '@/lib/ai/types'
import { claimManagedAiCredit, MANAGED_AI_LIMITS } from '@/lib/ai/managed-usage'

/**
 * POST /api/ai/transcribe  (agent+)
 *
 * Body: { message_id }
 * Returns: { transcription, summary }
 *
 * Transcribes an audio message using the account's configured AI provider.
 * Saves the transcription to the message record.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent')

    const userLimit = checkRateLimit(`ai-transcribe:${userId}`, RATE_LIMITS.aiDraft)
    if (!userLimit.success) return rateLimitResponse(userLimit)

    const body = await request.json().catch(() => null)
    const messageId =
      body && typeof body.message_id === 'string' ? body.message_id : ''
    if (!messageId) {
      return NextResponse.json(
        { error: 'message_id is required' },
        { status: 400 },
      )
    }

    // Fetch message & ensure it belongs to caller's workspace
    const { data: message, error: msgErr } = await supabase
      .from('messages')
      .select('id, content_type, media_url, transcription_text, conversation_id, conversations!inner(account_id)')
      .eq('id', messageId)
      .eq('conversations.account_id', accountId)
      .maybeSingle()

    if (msgErr || !message) {
      return NextResponse.json(
        { error: 'Message not found' },
        { status: 404 },
      )
    }

    if (message.content_type !== 'audio') {
      return NextResponse.json(
        { error: 'Message is not an audio message' },
        { status: 400 },
      )
    }

    // Return existing transcription if already done
    if (message.transcription_text) {
      return NextResponse.json({
        transcription: message.transcription_text,
        summary: '',
        cached: true,
      })
    }

    if (!message.media_url) {
      return NextResponse.json(
        { error: 'Audio file URL is not available' },
        { status: 400 },
      )
    }

    const config = await loadAiConfig(supabase, accountId).catch((err) => {
      console.error('[ai/transcribe] loadAiConfig error:', err)
      throw new AiError('Stored API key could not be decrypted.', {
        code: 'key_decrypt_failed',
        status: 400,
      })
    })

    if (!config) {
      return NextResponse.json(
        {
          error: 'AI assistant is not set up. Enable it in Settings → AI Assistant.',
          code: 'ai_not_configured',
        },
        { status: 400 },
      )
    }

    if (config.managedAi) {
      const hasCredit = await claimManagedAiCredit(supabase, accountId, userId, 'copilot')
      if (!hasCredit) {
        return NextResponse.json(
          {
            error: `Your included AI allowance of ${MANAGED_AI_LIMITS.copilot} requests has been used. Add your own API key in AI Agents to continue.`,
            code: 'managed_copilot_limit_reached',
          },
          { status: 429 },
        )
      }
    }

    // Download internal /api/whatsapp/media/:mediaId in-process via Meta API
    // so serverless deployments don't bounce through an unauthenticated localhost hop.
    let transcription = ''
    let summary = ''
    if (message.media_url.startsWith('/api/whatsapp/media/')) {
      const mediaId = message.media_url.split('/').pop()?.split('?')[0] ?? ''
      const { data: waCfg } = await supabase
        .from('whatsapp_config')
        .select('access_token')
        .eq('account_id', accountId)
        .maybeSingle()
      if (!waCfg?.access_token || !mediaId) {
        return NextResponse.json(
          { error: 'WhatsApp credentials are not available to download this audio.' },
          { status: 400 },
        )
      }
      const accessToken = decrypt(waCfg.access_token)
      const { url: downloadUrl } = await getMediaUrl({ mediaId, accessToken })
      const { buffer, contentType } = await downloadMedia({ downloadUrl, accessToken })
      ;({ transcription, summary } = await transcribeAudioBuffer(config, buffer, contentType))
    } else {
      ;({ transcription, summary } = await transcribeAudio(config, message.media_url))
    }

    // Save transcription to the message
    const fullText = summary
      ? `${transcription}\n\n📋 ${summary}`
      : transcription

    await supabase
      .from('messages')
      .update({ transcription_text: fullText })
      .eq('id', messageId)

    return NextResponse.json({ transcription: fullText, summary })
  } catch (err) {
    if (err instanceof AiError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.status },
      )
    }
    return toErrorResponse(err)
  }
}
