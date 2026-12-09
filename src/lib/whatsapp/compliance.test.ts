import { describe, expect, it } from 'vitest';
import {
  computeSessionWindow,
  CSW_WINDOW_MS,
  extensionForMediaMime,
  parseOptComplianceCommand,
} from './compliance';

describe('parseOptComplianceCommand', () => {
  it('recognizes standard STOP / UNSUBSCRIBE phrases', () => {
    expect(parseOptComplianceCommand('STOP')).toBe('opt_out');
    expect(parseOptComplianceCommand(' stop!! ')).toBe('opt_out');
    expect(parseOptComplianceCommand('Unsubscribe.')).toBe('opt_out');
    expect(parseOptComplianceCommand('opt out')).toBe('opt_out');
  });

  it('recognizes START / SUBSCRIBE re-opt-in phrases', () => {
    expect(parseOptComplianceCommand('START')).toBe('opt_in');
    expect(parseOptComplianceCommand('Subscribe!')).toBe('opt_in');
  });

  it('ignores normal conversational sentences', () => {
    expect(parseOptComplianceCommand('Please do not stop sending quotes')).toBeNull();
    expect(parseOptComplianceCommand('Hello there')).toBeNull();
    expect(parseOptComplianceCommand(null)).toBeNull();
  });
});

describe('computeSessionWindow', () => {
  const now = Date.parse('2026-12-09T12:00:00.000Z');

  it('returns active CSW with minute precision under 1h', () => {
    const customerAt = new Date(now - (CSW_WINDOW_MS - 35 * 60_000)).toISOString();
    const res = computeSessionWindow({ last_customer_message_at: customerAt }, null, now);
    expect(res.expired).toBe(false);
    expect(res.mode).toBe('csw');
    expect(res.remaining).toBe('35m left');
  });

  it('returns active CSW with hour+minute precision', () => {
    const customerAt = new Date(now - 2 * 3600_000).toISOString();
    const res = computeSessionWindow({ last_customer_message_at: customerAt }, null, now);
    expect(res.expired).toBe(false);
    expect(res.mode).toBe('csw');
    expect(res.remaining).toBe('22h 0m left');
  });

  it('respects active Free Entry Point after CSW expires', () => {
    const oldCustomerAt = new Date(now - 30 * 3600_000).toISOString();
    const fepExpires = new Date(now + 36 * 3600_000).toISOString();
    const res = computeSessionWindow(
      { last_customer_message_at: oldCustomerAt, free_entry_point_expires_at: fepExpires },
      null,
      now,
    );
    expect(res.expired).toBe(false);
    expect(res.mode).toBe('fep');
    expect(res.remaining).toContain('Free');
  });

  it('returns expired when both windows are closed', () => {
    const oldCustomerAt = new Date(now - 25 * 3600_000).toISOString();
    const res = computeSessionWindow({ last_customer_message_at: oldCustomerAt }, null, now);
    expect(res.expired).toBe(true);
    expect(res.mode).toBe('expired');
    expect(res.remaining).toBe('Session expired');
  });
});

describe('extensionForMediaMime', () => {
  it('strips codec parameters and maps mime types cleanly', () => {
    expect(extensionForMediaMime('audio/ogg; codecs=opus')).toBe('ogg');
    expect(extensionForMediaMime('IMAGE/PNG')).toBe('png');
    expect(extensionForMediaMime('application/octet-stream')).toBe('bin');
  });
});
