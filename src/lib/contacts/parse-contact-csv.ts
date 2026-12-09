/**
 * RFC 4180 CSV parsing for the contacts import modal. Shared + unit-tested so
 * quoted fields, escaped quotes, newlines inside quotes, and tag-column
 * handling stay aligned across client import preview and batch inserts.
 */

export interface ParsedContactRow {
  phone: string;
  name?: string;
  email?: string;
  company?: string;
  /** Tag names from the optional `tags` column (comma/semicolon separated). */
  tagNames: string[];
}

/** Split a CSV cell into unique tag names (case-insensitive de-dupe). */
export function parseTagCell(value: string | undefined): string[] {
  if (!value?.trim()) return [];

  const seen = new Set<string>();
  const names: string[] = [];

  for (const part of value.split(/[,;]/)) {
    const name = part.trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    names.push(name);
  }

  return names;
}

export interface ParseContactCsvResult {
  rows: ParsedContactRow[];
  /** True when the CSV header includes a `tags` column. */
  hasTagsColumn: boolean;
  /** True when the CSV header includes a `company` column. */
  hasCompanyColumn: boolean;
}

/**
 * RFC 4180 CSV record parser supporting quoted newlines (`"a\nb"`) and
 * escaped double quotes (`""`) without mutating apostrophes (`O'Connor`).
 */
export function parseCsvRecords(input: string): string[][] {
  const text = input.replace(/^\ufeff/, '').trim();
  if (!text) return [];

  const records: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i++;
      row.push(field.trim());
      if (row.some((c) => c.length > 0)) records.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field.trim());
      if (row.some((c) => c.length > 0)) records.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  row.push(field.trim());
  if (row.some((c) => c.length > 0)) {
    records.push(row);
  }

  return records;
}

export function parseContactCsv(text: string): ParseContactCsvResult {
  const records = parseCsvRecords(text);
  if (records.length < 2) {
    return { rows: [], hasTagsColumn: false, hasCompanyColumn: false };
  }

  const headers = records[0].map((h) => h.trim().toLowerCase());

  const phoneIdx = headers.indexOf('phone');
  if (phoneIdx === -1) {
    return { rows: [], hasTagsColumn: false, hasCompanyColumn: false };
  }

  const nameIdx = headers.indexOf('name');
  const emailIdx = headers.indexOf('email');
  const companyIdx = headers.indexOf('company');
  const tagsIdx = headers.indexOf('tags');

  const rows: ParsedContactRow[] = [];

  for (let i = 1; i < records.length; i++) {
    const values = records[i];
    const phone = (values[phoneIdx] ?? '').trim();
    if (!phone) continue;

    rows.push({
      phone,
      name: nameIdx >= 0 ? (values[nameIdx] ?? '').trim() || undefined : undefined,
      email: emailIdx >= 0 ? (values[emailIdx] ?? '').trim() || undefined : undefined,
      company:
        companyIdx >= 0 ? (values[companyIdx] ?? '').trim() || undefined : undefined,
      tagNames: tagsIdx >= 0 ? parseTagCell(values[tagsIdx]) : [],
    });
  }

  return {
    rows,
    hasTagsColumn: tagsIdx >= 0,
    hasCompanyColumn: companyIdx >= 0,
  };
}
