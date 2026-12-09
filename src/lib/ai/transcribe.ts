import { isDeliverableUrl } from '@/lib/webhooks/ssrf'
import { AiError, type AiConfig } from './types'

const SUPPORTED_AUDIO_MIME: Record<string, { mime: string; ext: string }> = {
  'audio/ogg': { mime: 'audio/ogg', ext: 'ogg' },
  'application/ogg': { mime: 'audio/ogg', ext: 'ogg' },
  'audio/opus': { mime: 'audio/ogg', ext: 'ogg' },
  'audio/mpeg': { mime: 'audio/mpeg', ext: 'mp3' },
  'audio/mp3': { mime: 'audio/mpeg', ext: 'mp3' },
  'audio/mp4': { mime: 'audio/mp4', ext: 'm4a' },
  'audio/m4a': { mime: 'audio/mp4', ext: 'm4a' },
  'audio/aac': { mime: 'audio/aac', ext: 'aac' },
  'audio/wav': { mime: 'audio/wav', ext: 'wav' },
  'audio/x-wav': { mime: 'audio/wav', ext: 'wav' },
  'audio/webm': { mime: 'audio/webm', ext: 'webm' },
  'audio/amr': { mime: 'audio/amr', ext: 'amr' },
}

export function resolveAudioFormat(contentType?: string | null): { mime: string; ext: string } {
  const clean = (contentType ?? '').split(';')[0]?.trim().toLowerCase()
  return SUPPORTED_AUDIO_MIME[clean] ?? { mime: 'audio/ogg', ext: 'ogg' }
}

function resolveGeminiModel(model?: string | null): string {
  const trimmed = (model ?? '').trim()
  if (!trimmed || trimmed === 'gemini-3.6-flash' || !trimmed.startsWith('gemini-')) {
    return 'gemini-2.5-flash'
  }
  return trimmed
}

/**
 * Transcribe audio from a raw buffer using the workspace's configured AI provider.
 */
export async function transcribeAudioBuffer(
  config: AiConfig,
  audioInput: Buffer | Uint8Array,
  contentType?: string | null,
): Promise<{ transcription: string; summary: string }> {
  const { mime, ext } = resolveAudioFormat(contentType)
  const audioBytes =
    audioInput instanceof Uint8Array ? audioInput : new Uint8Array(audioInput)

  let transcription: string

  switch (config.provider) {
    case 'openai': {
      transcription = await transcribeWithOpenAi(config.apiKey, audioBytes, mime, ext)
      break
    }
    case 'gemini': {
      transcription = await transcribeWithGemini(
        config.apiKey,
        audioBytes,
        mime,
        resolveGeminiModel(config.model),
      )
      break
    }
    case 'anthropic':
      throw new AiError(
        'Anthropic does not support audio transcription. Please configure OpenAI or Gemini for voice note transcription.',
        { code: 'unsupported_provider', status: 400 }
      )
    default:
      throw new AiError(`Unsupported provider for transcription: ${config.provider}`, {
        code: 'unsupported_provider',
        status: 400,
      })
  }

  // Generate a 1-sentence summary using the same provider
  const summary = await generateSummary(config, transcription)

  return { transcription, summary }
}

/**
 * Transcribe audio from a URL using the account's configured AI provider.
 * OpenAI uses the Whisper API; Gemini uses multimodal audio input.
 * Anthropic does not support audio transcription.
 */
export async function transcribeAudio(
  config: AiConfig,
  audioUrl: string,
): Promise<{ transcription: string; summary: string }> {
  if (!(await isDeliverableUrl(audioUrl))) {
    throw new AiError('Audio URL rejected by SSRF policy', {
      code: 'invalid_audio_url',
      status: 400,
    })
  }

  // Download the audio file
  const audioResponse = await fetch(audioUrl, {
    redirect: 'manual',
    signal: AbortSignal.timeout(15_000),
  })
  if (!audioResponse.ok) {
    throw new AiError('Failed to download audio file for transcription', {
      code: 'audio_download_failed',
      status: 500,
    })
  }
  const contentType = audioResponse.headers.get('content-type')
  const audioBuffer = Buffer.from(await audioResponse.arrayBuffer())
  return transcribeAudioBuffer(config, audioBuffer, contentType)
}

async function transcribeWithOpenAi(
  apiKey: string,
  audioBytes: Uint8Array,
  mimeType: string,
  ext: string,
): Promise<string> {
  const formData = new FormData()
  formData.append(
    'file',
    new Blob([audioBytes as unknown as BlobPart], { type: mimeType }),
    `voice_note.${ext}`
  )
  formData.append('model', 'whisper-1')
  formData.append('response_format', 'text')

  const response = await fetch('https://api.openai.com/v1/audio/transcriptions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    body: formData,
    signal: AbortSignal.timeout(30_000),
  })

  if (!response.ok) {
    const err = await response.text().catch(() => 'Unknown error')
    throw new AiError(`Whisper transcription failed: ${err}`, {
      code: 'transcription_failed',
      status: 502,
    })
  }

  return (await response.text()).trim()
}

async function transcribeWithGemini(
  apiKey: string,
  audioBytes: Uint8Array,
  mimeType: string,
  model: string,
): Promise<string> {
  const base64Audio = Buffer.from(audioBytes).toString('base64')

  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      signal: AbortSignal.timeout(30_000),
      body: JSON.stringify({
        contents: [
          {
            parts: [
              {
                inline_data: {
                  mime_type: mimeType,
                  data: base64Audio,
                },
              },
              {
                text: 'Transcribe this audio message accurately. Return ONLY the transcription text, nothing else. If the audio is in a non-English language, transcribe it in that language.',
              },
            ],
          },
        ],
      }),
    }
  )

  if (!response.ok) {
    const err = await response.text().catch(() => 'Unknown error')
    throw new AiError(`Gemini transcription failed: ${err}`, {
      code: 'transcription_failed',
      status: 502,
    })
  }

  const data = await response.json()
  const text =
    data?.candidates?.[0]?.content?.parts?.[0]?.text ?? ''
  return text.trim()
}

async function generateSummary(
  config: AiConfig,
  transcription: string,
): Promise<string> {
  if (!transcription.trim()) return ''

  // Use a minimal prompt to generate a 1-sentence action summary
  const prompt = `Summarize this voice message in exactly 1 short sentence (max 15 words) focusing on what the person wants or needs:\n\n"${transcription}"`

  try {
    if (config.provider === 'openai') {
      const res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          'Content-Type': 'application/json',
        },
        signal: AbortSignal.timeout(15_000),
        body: JSON.stringify({
          model: config.model || 'gpt-4o-mini',
          messages: [{ role: 'user', content: prompt }],
          max_tokens: 50,
        }),
      })
      if (!res.ok) return ''
      const data = await res.json()
      return (data?.choices?.[0]?.message?.content ?? '').trim()
    }

    if (config.provider === 'gemini') {
      const model = resolveGeminiModel(config.model)
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKeyForSummary(config.apiKey),
          },
          signal: AbortSignal.timeout(15_000),
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
          }),
        }
      )
      if (!res.ok) return ''
      const data = await res.json()
      return (data?.candidates?.[0]?.content?.parts?.[0]?.text ?? '').trim()
    }

    return ''
  } catch {
    return ''
  }
}

function apiKeyForSummary(apiKey: string): string {
  return apiKey
}
