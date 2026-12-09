import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  deliverable: true,
  fetchMock: vi.fn(),
}));

vi.mock('@/lib/webhooks/ssrf', () => ({
  isDeliverableUrl: vi.fn(async () => h.deliverable),
}));

import {
  claimManagedAiCredit,
  getManagedAiUsage,
  MANAGED_AI_LIMITS,
} from './managed-usage';
import {
  resolveAudioFormat,
  transcribeAudio,
  transcribeAudioBuffer,
} from './transcribe';
import { buildSystemPrompt } from './defaults';
import type { AiConfig } from './types';

function makeRpcSupabase(result: { data: unknown; error: unknown }) {
  const rpc = vi.fn(async () => result);
  const eq = vi.fn(() => ({ maybeSingle: vi.fn(async () => ({ data: null, error: null })) }));
  const select = vi.fn(() => ({ eq }));
  const from = vi.fn(() => ({ select }));
  return { rpc, from } as unknown as Parameters<typeof claimManagedAiCredit>[0] & {
    rpc: ReturnType<typeof vi.fn>;
  };
}

describe('managed workspace AI credits', () => {
  it('enforces 15 copilot and 1000 auto_reply limits', () => {
    expect(MANAGED_AI_LIMITS.copilot).toBe(15);
    expect(MANAGED_AI_LIMITS.auto_reply).toBe(1000);
  });

  it('pools copilot credit claims by accountId via claim_workspace_ai_credit RPC', async () => {
    const db = makeRpcSupabase({
      data: [{ allowed: true, copilot_used: 3, auto_reply_used: 12, reset_at: '2027-01-01T00:00:00Z' }],
      error: null,
    });

    const allowed = await claimManagedAiCredit(db, 'acc-1', 'user-2', 'copilot');
    expect(allowed).toBe(true);
    expect(db.rpc).toHaveBeenCalledWith('claim_workspace_ai_credit', {
      p_account_id: 'acc-1',
      p_user_id: 'user-2',
      p_credit_kind: 'copilot',
      p_credit_limit: 15,
    });
  });

  it('denies copilot request when pooled workspace quota reaches 15', async () => {
    const db = makeRpcSupabase({
      data: [{ allowed: false, copilot_used: 15, auto_reply_used: 100, reset_at: '2027-01-01T00:00:00Z' }],
      error: null,
    });

    const allowed = await claimManagedAiCredit(db, 'acc-1', 'user-9', 'copilot');
    expect(allowed).toBe(false);
  });

  it('returns workspace usage and resetAt from get_workspace_ai_usage RPC', async () => {
    const db = makeRpcSupabase({
      data: [{ copilot_used: 0, auto_reply_used: 0, reset_at: '2027-02-01T00:00:00.000Z' }],
      error: null,
    });

    const usage = await getManagedAiUsage(db, 'acc-1', 'user-1');
    expect(usage).toEqual({
      copilotUsed: 0,
      copilotLimit: 15,
      autoReplyUsed: 0,
      autoReplyLimit: 1000,
      resetAt: '2027-02-01T00:00:00.000Z',
    });
  });
});

describe('voice note transcription MIME and SSRF handling', () => {
  beforeEach(() => {
    h.deliverable = true;
    h.fetchMock.mockReset();
    vi.stubGlobal('fetch', h.fetchMock);
  });

  const geminiCfg: AiConfig = {
    provider: 'gemini',
    model: 'gemini-3.6-flash',
    apiKey: 'test-gemini-key',
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: false,
    autoReplyMaxPerConversation: 3,
    embeddingsApiKey: null,
  };

  it('normalizes audio MIME types and extensions cleanly', () => {
    expect(resolveAudioFormat('audio/ogg; codecs=opus')).toEqual({
      mime: 'audio/ogg',
      ext: 'ogg',
    });
    expect(resolveAudioFormat('audio/mpeg')).toEqual({
      mime: 'audio/mpeg',
      ext: 'mp3',
    });
    expect(resolveAudioFormat('audio/mp4')).toEqual({
      mime: 'audio/mp4',
      ext: 'm4a',
    });
  });

  it('passes real audio MIME type and header auth to Gemini transcription', async () => {
    h.fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'Hello from voice note' }] } }],
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'Customer greeted us.' }] } }],
          }),
          { status: 200 }
        )
      );

    const out = await transcribeAudioBuffer(
      geminiCfg,
      Buffer.from('fake-mp3-bytes'),
      'audio/mpeg'
    );
    expect(out.transcription).toBe('Hello from voice note');
    expect(out.summary).toBe('Customer greeted us.');

    const [url, init] = h.fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('/models/gemini-2.5-flash:generateContent');
    expect(url).not.toContain('key=');
    expect((init.headers as Record<string, string>)['x-goog-api-key']).toBe('test-gemini-key');
    expect(String(init.body)).toContain('"mime_type":"audio/mpeg"');
  });

  it('rejects private or non-deliverable audio URLs before fetching', async () => {
    h.deliverable = false;
    await expect(
      transcribeAudio(geminiCfg, 'http://127.0.0.1/secret.ogg')
    ).rejects.toMatchObject({ code: 'invalid_audio_url', status: 400 });
    expect(h.fetchMock).not.toHaveBeenCalled();
  });

  it('supports custom workspace timezone in buildSystemPrompt without breaking IST default', () => {
    const nyPrompt = buildSystemPrompt({
      userPrompt: null,
      mode: 'auto_reply',
      referenceTime: '2026-09-14T14:00:00.000Z',
      workspaceTimezone: 'America/New_York',
      preferredLanguage: 'Spanish',
    });
    expect(nyPrompt).toContain('Current reference time (America/New_York)');
    expect(nyPrompt).not.toContain('Indian Standard Time');
    expect(nyPrompt).toContain('Default reply language: Spanish');
  });
});
