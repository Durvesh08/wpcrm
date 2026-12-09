import { afterEach, describe, expect, it } from 'vitest';
import { verifyCronRequest } from './cron';

describe('verifyCronRequest', () => {
  const origCron = process.env.CRON_SECRET;
  const origAuto = process.env.AUTOMATION_CRON_SECRET;

  afterEach(() => {
    if (origCron === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = origCron;

    if (origAuto === undefined) delete process.env.AUTOMATION_CRON_SECRET;
    else process.env.AUTOMATION_CRON_SECRET = origAuto;
  });

  it('fails closed with 503 when no secret is configured', () => {
    delete process.env.CRON_SECRET;
    delete process.env.AUTOMATION_CRON_SECRET;
    const req = new Request('https://example.com/api/master/cron', {
      headers: { 'x-cron-secret': '' },
    });
    const res = verifyCronRequest(req);
    expect(res?.status).toBe(503);
  });

  it('rejects empty header even when secret is whitespace', () => {
    process.env.CRON_SECRET = '   ';
    delete process.env.AUTOMATION_CRON_SECRET;
    const req = new Request('https://example.com/api/master/cron');
    const res = verifyCronRequest(req);
    expect(res?.status).toBe(503);
  });

  it('accepts matching x-cron-secret against AUTOMATION_CRON_SECRET', () => {
    delete process.env.CRON_SECRET;
    process.env.AUTOMATION_CRON_SECRET = 'super-secret-token-123';
    const req = new Request('https://example.com/api/master/cron', {
      headers: { 'x-cron-secret': 'super-secret-token-123' },
    });
    expect(verifyCronRequest(req)).toBeNull();
  });

  it('accepts matching Bearer authorization against CRON_SECRET', () => {
    process.env.CRON_SECRET = 'vercel-cron-secret-xyz';
    delete process.env.AUTOMATION_CRON_SECRET;
    const req = new Request('https://example.com/api/master/cron', {
      headers: { authorization: 'Bearer vercel-cron-secret-xyz' },
    });
    expect(verifyCronRequest(req)).toBeNull();
  });

  it('rejects mismatched secret with 401', () => {
    process.env.CRON_SECRET = 'correct-secret';
    const req = new Request('https://example.com/api/master/cron', {
      headers: { 'x-cron-secret': 'wrong-secret' },
    });
    const res = verifyCronRequest(req);
    expect(res?.status).toBe(401);
  });
});
