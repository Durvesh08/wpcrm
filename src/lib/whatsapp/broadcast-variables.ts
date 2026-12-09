import type { Contact, MessageTemplate } from '@/types';
import type { SendTimeParams } from './template-send-builder';

export type VariableType = 'static' | 'field' | 'custom_field';

export interface VariableMapping {
  type: VariableType;
  value: string;
}

export interface TemplateVariableDescriptor {
  key: string;
  label: string;
  section: 'header' | 'body' | 'button';
  placeholder: string;
}

export function extractTemplateVariables(template: MessageTemplate): TemplateVariableDescriptor[] {
  const result: TemplateVariableDescriptor[] = [];

  if (template.header_type === 'text' && template.header_content) {
    const matches = template.header_content.match(/\{\{(\d+)\}\}/g);
    if (matches && matches.length > 0) {
      result.push({
        key: 'header:1',
        label: 'Header variable {{1}}',
        section: 'header',
        placeholder: matches[0],
      });
    }
  }

  const bodyMatches = template.body_text.match(/\{\{(\d+)\}\}/g);
  if (bodyMatches) {
    const unique = [...new Set(bodyMatches)].sort((a, b) => {
      const an = Number(a.replace(/\D/g, ''));
      const bn = Number(b.replace(/\D/g, ''));
      return an - bn;
    });
    for (const token of unique) {
      const num = token.replace(/^\{\{|\}\}$/g, '');
      result.push({
        key: num,
        label: `Body variable ${token}`,
        section: 'body',
        placeholder: token,
      });
    }
  }

  if (Array.isArray(template.buttons)) {
    template.buttons.forEach((btn, idx) => {
      if (btn.type === 'URL' && /\{\{\d+\}\}/.test(btn.url)) {
        result.push({
          key: `btn:${idx}`,
          label: `URL button "${btn.text}" suffix`,
          section: 'button',
          placeholder: '{{1}}',
        });
      } else if (btn.type === 'COPY_CODE') {
        result.push({
          key: `btn:${idx}`,
          label: `Coupon code "${btn.text}"`,
          section: 'button',
          placeholder: '{{code}}',
        });
      }
    });
  }

  return result;
}

function resolveSingleMapping(
  mapping: VariableMapping | undefined,
  contact: Contact,
  customValues?: Map<string, string>,
): string {
  if (!mapping) return '';
  if (mapping.type === 'static') return mapping.value ?? '';
  if (mapping.type === 'field') {
    const fieldMap: Record<string, string | undefined> = {
      name: contact.name ?? undefined,
      phone: contact.phone,
      email: contact.email ?? undefined,
      company: contact.company ?? undefined,
    };
    return fieldMap[mapping.value] ?? '';
  }
  return customValues?.get(mapping.value) ?? '';
}

export function resolveBodyVariables(
  variables: Record<string, VariableMapping>,
  contact: Contact,
  customValues?: Map<string, string>,
): string[] {
  const numericKeys = Object.keys(variables)
    .filter((k) => /^\d+$/.test(k))
    .sort((a, b) => Number(a) - Number(b));

  return numericKeys.map((key) =>
    resolveSingleMapping(variables[key], contact, customValues),
  );
}

export function resolveBroadcastSendParams(
  variables: Record<string, VariableMapping>,
  contact: Contact,
  customValues?: Map<string, string>,
  headerMediaUrl?: string,
): { body: string[]; messageParams?: SendTimeParams } {
  const body = resolveBodyVariables(variables, contact, customValues);
  const headerText = variables['header:1']
    ? resolveSingleMapping(variables['header:1'], contact, customValues)
    : undefined;

  const storedMediaUrl =
    headerMediaUrl?.trim() || variables._header_media_url?.value?.trim() || undefined;

  const buttonParams: Record<number, string> = {};
  for (const key of Object.keys(variables)) {
    if (key.startsWith('btn:')) {
      const idx = Number(key.slice(4));
      if (Number.isInteger(idx)) {
        const val = resolveSingleMapping(variables[key], contact, customValues);
        if (val) buttonParams[idx] = val;
      }
    }
  }

  const hasStructured =
    Boolean(headerText) ||
    Boolean(storedMediaUrl) ||
    Object.keys(buttonParams).length > 0;

  return {
    body,
    messageParams: hasStructured
      ? {
          body,
          ...(headerText ? { headerText } : {}),
          ...(storedMediaUrl ? { headerMediaUrl: storedMediaUrl } : {}),
          ...(Object.keys(buttonParams).length > 0 ? { buttonParams } : {}),
        }
      : undefined,
  };
}
