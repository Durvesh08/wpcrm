export type ExtractedLeadProfile = {
  name?: string | null;
  company?: string | null;
  industry?: string | null;
  business_type?: string | null;
  requirement?: string | null;
  problem?: string | null;
  desired_outcome?: string | null;
  budget?: string | null;
  timeline?: string | null;
  location?: string | null;
  decision_maker?: string | null;
  lead_source?: string | null;
  next_follow_up_at?: string | null;
  conversation_summary?: string | null;
};

export const TEXT_FIELDS: Array<keyof ExtractedLeadProfile> = [
  'name',
  'company',
  'industry',
  'business_type',
  'requirement',
  'problem',
  'desired_outcome',
  'budget',
  'timeline',
  'location',
  'decision_maker',
  'lead_source',
  'conversation_summary',
];

function escapeNewlinesInsideStrings(jsonStr: string): string {
  let result = '';
  let inString = false;
  let isEscaped = false;

  for (let i = 0; i < jsonStr.length; i++) {
    const char = jsonStr[i];

    if (char === '"' && !isEscaped) {
      inString = !inString;
      result += char;
    } else if (inString) {
      if (char === '\n') {
        result += '\\n';
      } else if (char === '\r') {
        result += '\\r';
      } else if (char === '\t') {
        result += '\\t';
      } else {
        result += char;
      }
    } else {
      result += char;
    }

    if (char === '\\' && !isEscaped) {
      isEscaped = true;
    } else {
      isEscaped = false;
    }
  }

  return result;
}

export function extractJsonObject(text: string): Record<string, unknown> | null {
  if (!text || typeof text !== 'string') return null;

  // 1. Try matching markdown code fence
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1];
  let candidate = (fenced ?? text).trim();

  // 2. Find outermost JSON object
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start >= 0 && end > start) {
    candidate = candidate.slice(start, end + 1);
  } else if (start >= 0) {
    candidate = candidate.slice(start);
  } else {
    const rawStart = text.indexOf('{');
    const rawEnd = text.lastIndexOf('}');
    if (rawStart >= 0 && rawEnd > rawStart) {
      candidate = text.slice(rawStart, rawEnd + 1);
    }
  }

  // 3. Direct JSON.parse
  try {
    const parsed = JSON.parse(candidate);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (parsed.profile && typeof parsed.profile === 'object' && !Array.isArray(parsed.profile)) {
        return parsed.profile as Record<string, unknown>;
      }
      if (parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data)) {
        return parsed.data as Record<string, unknown>;
      }
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Proceed to repair
  }

  // 4. Repair common LLM syntax flaws
  let repaired = candidate;

  repaired = repaired
    .replace(/:\s*None\b/g, ': null')
    .replace(/:\s*True\b/g, ': true')
    .replace(/:\s*False\b/g, ': false')
    .replace(/:\s*undefined\b/g, ': null');

  repaired = repaired.replace(/,\s*([}\]])/g, '$1');
  repaired = escapeNewlinesInsideStrings(repaired);

  if (repaired.includes("'")) {
    repaired = repaired.replace(/'([^'\\]*(?:\\.[^'\\]*)*)'/g, (_m, content) => {
      return `"${content.replace(/"/g, '\\"')}"`;
    });
  }

  const openBraces = (repaired.match(/\{/g) || []).length;
  const closeBraces = (repaired.match(/\}/g) || []).length;
  if (openBraces > closeBraces) {
    const quotes = (repaired.match(/"/g) || []).length;
    if (quotes % 2 !== 0) {
      repaired += '"';
    }
    repaired += '}'.repeat(openBraces - closeBraces);
  }

  try {
    const parsed = JSON.parse(repaired);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (parsed.profile && typeof parsed.profile === 'object' && !Array.isArray(parsed.profile)) {
        return parsed.profile as Record<string, unknown>;
      }
      if (parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data)) {
        return parsed.data as Record<string, unknown>;
      }
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Proceed to regex fallback
  }

  // 5. Fallback: regex field extraction for known CRM fields
  const fallbackResult: Record<string, unknown> = {};
  let foundAny = false;

  const ALL_PROFILE_FIELDS: Array<keyof ExtractedLeadProfile> = [
    ...TEXT_FIELDS,
    'next_follow_up_at',
  ];

  for (const field of ALL_PROFILE_FIELDS) {
    const re = new RegExp(
      `["']?${field}["']?\\s*:\\s*(?:"([^"\\\\]*(?:\\\\.[^"\\\\]*)*)"|'([^'\\\\]*(?:\\\\.[^'\\\\]*)*)'|null|None|([^,}\\n]+))`,
      'i'
    );
    const m = text.match(re);
    if (m) {
      foundAny = true;
      const val =
        m[1] ??
        m[2] ??
        (m[3]?.trim().toLowerCase() === 'null' || m[3]?.trim().toLowerCase() === 'none'
          ? null
          : m[3]?.trim());
      fallbackResult[field] = val || null;
    }
  }

  if (foundAny) {
    return fallbackResult;
  }

  return null;
}
