/**
 * WhatsApp Business Platform compliance helpers:
 * - 24-hour Customer Service Window (CSW) & 72h/7d Free Entry Point (FEP) calculation
 * - STOP / UNSUBSCRIBE / START keyword detection for marketing opt-out/opt-in
 * - Inbound media MIME-to-extension mapping for durable storage re-hosting
 */

export const CSW_WINDOW_MS = 24 * 60 * 60 * 1000;
export const FEP_DURATION_MS = 72 * 60 * 60 * 1000;

const OPT_OUT_WORDS = new Set([
  'stop',
  'stopall',
  'unsubscribe',
  'cancel',
  'optout',
  'opt-out',
  'opt out',
  'quit',
  'end',
]);

const OPT_IN_WORDS = new Set(['start', 'unstop', 'subscribe', 'optin', 'opt-in', 'opt in', 'resume']);

export function parseOptComplianceCommand(text: string | null | undefined): 'opt_out' | 'opt_in' | null {
  if (!text) return null;
  const normalized = text
    .trim()
    .toLowerCase()
    .replace(/[.!,?]+$/g, '')
    .replace(/\s+/g, ' ');
  if (!normalized || normalized.length > 32) return null;
  if (OPT_OUT_WORDS.has(normalized)) return 'opt_out';
  if (OPT_IN_WORDS.has(normalized)) return 'opt_in';
  return null;
}

export interface SessionWindowInput {
  last_customer_message_at?: string | null;
  free_entry_point_expires_at?: string | null;
}

export interface SessionWindowStatus {
  expired: boolean;
  mode: 'csw' | 'fep' | 'expired';
  expiresAt: string | null;
  remainingMs: number;
  remaining: string;
}

function formatRemainingDuration(ms: number): string {
  const totalMinutes = Math.max(1, Math.floor(ms / 60_000));
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  if (days >= 1) return `${days}d ${hours}h left (Free)`;
  if (hours >= 1) return `${hours}h ${minutes}m left`;
  return `${minutes}m left`;
}

/**
 * Compute whether the WhatsApp messaging window is currently open.
 * Uses `conversation.last_customer_message_at` (or fallback latest customer message timestamp)
 * plus optional `free_entry_point_expires_at` (CTWA Click-to-WhatsApp Ad window).
 */
export function computeSessionWindow(
  conversation: SessionWindowInput | null | undefined,
  fallbackCustomerTimestamp?: string | null,
  nowMs: number = Date.now(),
): SessionWindowStatus {
  const customerTsStr = conversation?.last_customer_message_at ?? fallbackCustomerTimestamp ?? null;
  const cswExpiryMs = customerTsStr ? Date.parse(customerTsStr) + CSW_WINDOW_MS : NaN;
  const fepExpiryMs = conversation?.free_entry_point_expires_at
    ? Date.parse(conversation.free_entry_point_expires_at)
    : NaN;

  const cswOpen = Number.isFinite(cswExpiryMs) && cswExpiryMs > nowMs;
  const fepOpen = Number.isFinite(fepExpiryMs) && fepExpiryMs > nowMs;

  if (cswOpen) {
    const remainingMs = cswExpiryMs - nowMs;
    return {
      expired: false,
      mode: 'csw',
      expiresAt: new Date(cswExpiryMs).toISOString(),
      remainingMs,
      remaining: formatRemainingDuration(remainingMs),
    };
  }

  if (fepOpen) {
    const remainingMs = fepExpiryMs - nowMs;
    return {
      expired: false,
      mode: 'fep',
      expiresAt: new Date(fepExpiryMs).toISOString(),
      remainingMs,
      remaining: formatRemainingDuration(remainingMs),
    };
  }

  return {
    expired: true,
    mode: 'expired',
    expiresAt: null,
    remainingMs: 0,
    remaining: 'Session expired',
  };
}

const MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'video/mp4': 'mp4',
  'video/3gpp': '3gp',
  'audio/ogg': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/amr': 'amr',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
};

export function extensionForMediaMime(mimeType: string): string {
  const clean = mimeType.split(';')[0].trim().toLowerCase();
  return MIME_TO_EXT[clean] ?? 'bin';
}
