import { timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';

/**
 * Constant-time authentication helper for scheduled cron endpoints.
 *
 * Accepts either:
 *   - `Authorization: Bearer <secret>` (Vercel Cron standard)
 *   - `x-cron-secret: <secret>` (external pinger / internal cron calls)
 *
 * Configured secrets can come from `CRON_SECRET` or `AUTOMATION_CRON_SECRET`.
 * Always fails closed (`503`) if no non-empty secret is configured in env.
 */
export function verifyCronRequest(request: Request): NextResponse | null {
  const candidates = [
    process.env.CRON_SECRET?.trim(),
    process.env.AUTOMATION_CRON_SECRET?.trim(),
  ].filter((v): v is string => Boolean(v && v.length > 0));

  if (candidates.length === 0) {
    return NextResponse.json({ error: 'Cron secret not configured' }, { status: 503 });
  }

  const headerSecret = request.headers.get('x-cron-secret')?.trim() ?? '';
  const authHeader = request.headers.get('authorization')?.trim() ?? '';
  const bearerSecret = authHeader.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : '';

  const supplied = headerSecret || bearerSecret;
  if (!supplied) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const suppliedBuf = Buffer.from(supplied);
  const matched = candidates.some((expected) => {
    const expectedBuf = Buffer.from(expected);
    return (
      suppliedBuf.length === expectedBuf.length &&
      timingSafeEqual(suppliedBuf, expectedBuf)
    );
  });

  if (!matched) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  return null;
}
