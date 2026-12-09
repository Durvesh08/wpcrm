import { describe, expect, it } from 'vitest';
import type { Contact, MessageTemplate } from '@/types';
import {
  extractTemplateVariables,
  resolveBroadcastSendParams,
} from './broadcast-variables';

const contact: Contact = {
  id: 'c-1',
  user_id: 'u-1',
  account_id: 'a-1',
  phone: '+14155550100',
  name: 'Ada Lovelace',
  email: 'ada@example.com',
  company: 'Analytical Engines',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
};

describe('broadcast-variables', () => {
  it('extracts header, body, URL button, and copy-code placeholders cleanly', () => {
    const template: MessageTemplate = {
      id: 't-1',
      user_id: 'u-1',
      name: 'promo',
      category: 'Marketing',
      language: 'en_US',
      header_type: 'text',
      header_content: 'Hello {{1}}',
      body_text: 'Hi {{1}}, your order {{2}} arrives {{10}}.',
      buttons: [
        { type: 'URL', text: 'Track', url: 'https://example.com/{{1}}' },
        { type: 'COPY_CODE', text: 'Copy Code', example: 'SAVE10' },
      ],
      status: 'APPROVED',
      created_at: '2026-01-01T00:00:00Z',
    };

    const vars = extractTemplateVariables(template);
    expect(vars.map((v) => v.key)).toEqual(['header:1', '1', '2', '10', 'btn:0', 'btn:1']);
  });

  it('resolves numeric body order + structured header/media/button params', () => {
    const customValues = new Map([['cf-order', 'ORD-99']]);
    const resolved = resolveBroadcastSendParams(
      {
        '10': { type: 'static', value: 'Friday' },
        '1': { type: 'field', value: 'name' },
        '2': { type: 'custom_field', value: 'cf-order' },
        'header:1': { type: 'field', value: 'company' },
        'btn:0': { type: 'custom_field', value: 'cf-order' },
      },
      contact,
      customValues,
      'https://cdn.example.com/banner.jpg',
    );

    expect(resolved.body).toEqual(['Ada Lovelace', 'ORD-99', 'Friday']);
    expect(resolved.messageParams).toEqual({
      body: ['Ada Lovelace', 'ORD-99', 'Friday'],
      headerText: 'Analytical Engines',
      headerMediaUrl: 'https://cdn.example.com/banner.jpg',
      buttonParams: { 0: 'ORD-99' },
    });
  });
});
