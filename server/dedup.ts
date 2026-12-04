import crypto from 'node:crypto';
import type { WorkMode } from '../src/types.ts';

const TRACKING_PARAMS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'fbclid',
  'gclid',
  'ref',
  'referrer',
  'source',
  'trk',
  'trackingId',
]);

const STOPWORDS = new Set([
  'i', 'w', 'z', 'na', 'do', 'od', 'po', 'dla', 'oraz', 'lub', 'czy', 'jak',
  'the', 'and', 'for', 'with', 'you', 'are', 'our', 'this', 'that', 'will',
  'from', 'your', 'have', 'not', 'but', 'all', 'can', 'who', 'job', 'role',
  'work', 'team', 'praca', 'stanowisko', 'zespol', 'firma', 'oferujemy',
  'wymagania', 'obowiazki', 'experience', 'years', 'lat', 'doswiadczenie',
]);

export function sanitizeHttpUrl(rawUrl: string | undefined | null): string {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    return parsed.toString();
  } catch {
    return '';
  }
}

export function canonicalizeUrl(rawUrl: string | undefined | null): string {
  const safe = sanitizeHttpUrl(rawUrl);
  if (!safe) return '';
  try {
    const parsed = new URL(safe);
    parsed.hostname = parsed.hostname.toLowerCase().replace(/^www\./, '');
    parsed.hash = '';
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (TRACKING_PARAMS.has(key.toLowerCase()) || key.toLowerCase().startsWith('utm_')) {
        parsed.searchParams.delete(key);
      }
    }
    parsed.searchParams.sort();
    let result = parsed.toString();
    if (result.endsWith('/') && parsed.pathname !== '/') {
      result = result.slice(0, -1);
    }
    return result;
  } catch {
    return '';
  }
}

export function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .replace(/ą/g, 'a')
    .replace(/ć/g, 'c')
    .replace(/ę/g, 'e')
    .replace(/ł/g, 'l')
    .replace(/ń/g, 'n')
    .replace(/ó/g, 'o')
    .replace(/ś/g, 's')
    .replace(/[źż]/g, 'z')
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeWorkMode(raw: string | undefined | null, textContext = ''): WorkMode {
  const rawNorm = normalizeText(raw ?? '');
  if (rawNorm === 'hybrydowo' || rawNorm === 'hybrid') return 'hybrydowo';
  if (rawNorm === 'zdalnie' || rawNorm === 'remote') return 'zdalnie';
  if (rawNorm === 'stacjonarnie' || rawNorm === 'onsite' || rawNorm === 'on site') {
    return 'stacjonarnie';
  }

  const combined = normalizeText(`${raw ?? ''} ${textContext}`);
  if (combined.includes('hybryd') || combined.includes('hybrid')) return 'hybrydowo';
  if (combined.includes('zdaln') || combined.includes('remote') || combined.includes('home office')) {
    return 'zdalnie';
  }
  if (combined.includes('stacjonar') || combined.includes('onsite') || combined.includes('on site') || combined.includes('biuro')) {
    return 'stacjonarnie';
  }
  return 'nieokreślony';
}

export function extractKeyPhrases(title: string, description: string): string[] {
  const normDesc = normalizeText(`${title} ${description}`);
  const tokens = normDesc.split(' ').filter((t) => t.length >= 3 && !STOPWORDS.has(t));
  const counts = new Map<string, number>();
  for (const token of tokens) {
    counts.set(token, (counts.get(token) ?? 0) + 1);
  }
  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 8)
    .map(([token]) => token)
    .sort();
}

export function sha256(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function computeOfferHashes(input: {
  title: string;
  company: string;
  url?: string;
  description?: string;
}) {
  const canonicalUrl = canonicalizeUrl(input.url);
  const urlHash = canonicalUrl ? sha256(canonicalUrl) : '';
  const normCompany = normalizeText(input.company);
  const normTitle = normalizeText(input.title);
  const keyPhrases = extractKeyPhrases(input.title, input.description ?? '');
  const fingerprintSeed = `${normCompany}::${normTitle}::${keyPhrases.slice(0, 5).join(',')}`;
  const fingerprintHash = sha256(fingerprintSeed);
  const titleCompanyHash = sha256(`${normCompany}::${normTitle}`);

  return {
    canonicalUrl,
    urlHash,
    fingerprintHash,
    titleCompanyHash,
  };
}

export function computeBusinessDaysBetween(startIso: string | null, endDate = new Date()): number {
  if (!startIso) return 0;
  const start = new Date(startIso);
  if (Number.isNaN(start.getTime())) return 0;

  const cursor = new Date(start.getFullYear(), start.getMonth(), start.getDate());
  const target = new Date(endDate.getFullYear(), endDate.getMonth(), endDate.getDate());
  if (cursor >= target) return 0;

  let businessDays = 0;
  while (cursor < target) {
    cursor.setDate(cursor.getDate() + 1);
    const day = cursor.getDay();
    if (day !== 0 && day !== 6) {
      businessDays += 1;
    }
  }
  return businessDays;
}
