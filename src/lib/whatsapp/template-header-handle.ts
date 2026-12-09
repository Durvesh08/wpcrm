import { uploadResumableMedia } from '@/lib/whatsapp/meta-api'
import { isDeliverableUrl } from '@/lib/webhooks/ssrf'
import type { TemplatePayload } from '@/lib/whatsapp/template-validators'

/**
 * Meta requires an `example.header_handle` (from the Resumable Upload API) to
 * create/edit a template with a media HEADER (`image`, `video`, or `document`)
 * — a plain URL is not accepted at creation time.
 */

interface MediaHeaderSpec {
  label: string
  maxBytes: number
  allowedTypes: string[]
  fallbackMime: string
  extByMime: Record<string, string>
  errorHint: string
}

const MEDIA_HEADER_SPECS: Record<'image' | 'video' | 'document', MediaHeaderSpec> = {
  image: {
    label: 'image',
    maxBytes: 5 * 1024 * 1024,
    allowedTypes: ['image/jpeg', 'image/png'],
    fallbackMime: 'image/jpeg',
    extByMime: { 'image/jpeg': 'header.jpg', 'image/png': 'header.png' },
    errorHint: 'JPEG or PNG',
  },
  video: {
    label: 'video',
    maxBytes: 16 * 1024 * 1024,
    allowedTypes: ['video/mp4', 'video/3gpp'],
    fallbackMime: 'video/mp4',
    extByMime: { 'video/mp4': 'header.mp4', 'video/3gpp': 'header.3gp' },
    errorHint: 'MP4 or 3GPP',
  },
  document: {
    label: 'document',
    maxBytes: 100 * 1024 * 1024,
    allowedTypes: ['application/pdf'],
    fallbackMime: 'application/pdf',
    extByMime: { 'application/pdf': 'header.pdf' },
    errorHint: 'PDF',
  },
}

export async function ensureMediaHeaderHandle(
  payload: TemplatePayload,
  accessToken: string,
): Promise<void> {
  const kind = payload.header_type
  if (kind !== 'image' && kind !== 'video' && kind !== 'document') return
  if (payload.header_handle) return
  if (!payload.header_media_url) return

  const spec = MEDIA_HEADER_SPECS[kind]
  const appId = process.env.META_APP_ID
  if (!appId) {
    throw new Error(
      `${spec.label[0].toUpperCase()}${spec.label.slice(1)}-header templates need META_APP_ID set (used for Meta’s Resumable Upload). Add it to your environment, or remove the media header.`,
    )
  }

  let parsedUrl: URL
  try {
    parsedUrl = new URL(payload.header_media_url)
  } catch {
    throw new Error(`Invalid header ${spec.label} URL.`)
  }
  if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
    throw new Error(`Header ${spec.label} URL must use HTTP(S).`)
  }
  if (!(await isDeliverableUrl(payload.header_media_url))) {
    throw new Error(`Header ${spec.label} URL points to a blocked or unreachable host.`)
  }

  let res: Response
  try {
    res = await fetch(payload.header_media_url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    })
  } catch {
    throw new Error(`Could not fetch the header ${spec.label} URL. Make sure it is publicly reachable.`)
  }
  if (!res.ok) {
    throw new Error(`Header ${spec.label} URL returned ${res.status}. It must be publicly reachable.`)
  }

  const contentType = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()
  if (contentType && !spec.allowedTypes.includes(contentType)) {
    throw new Error(`Header ${spec.label} must be ${spec.errorHint} (got ${contentType}).`)
  }

  const bytes = new Uint8Array(await res.arrayBuffer())
  if (bytes.byteLength === 0) {
    throw new Error(`Header ${spec.label} is empty.`)
  }
  if (bytes.byteLength > spec.maxBytes) {
    const limitMb = Math.round(spec.maxBytes / 1024 / 1024)
    throw new Error(
      `Header ${spec.label} is ${(bytes.byteLength / 1024 / 1024).toFixed(1)} MB — Meta's limit is ${limitMb} MB.`,
    )
  }

  const mimeType = spec.allowedTypes.includes(contentType) ? contentType : spec.fallbackMime
  const fileName = spec.extByMime[mimeType] ?? `header.${mimeType.split('/')[1] || 'bin'}`

  const { handle } = await uploadResumableMedia({
    appId,
    accessToken,
    fileName,
    mimeType,
    bytes,
  })
  payload.header_handle = handle
}

// Backwards-compatible alias kept for existing callers and tests.
export const ensureImageHeaderHandle = ensureMediaHeaderHandle
