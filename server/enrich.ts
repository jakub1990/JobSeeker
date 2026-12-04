import dns from 'node:dns/promises';
import net from 'node:net';
import { sanitizeHttpUrl } from './dedup.ts';

const DETAIL_FETCH_TIMEOUT_MS = 6000;
const MAX_RESPONSE_BYTES = 1_500_000;
const MAX_DESCRIPTION_CHARS = 6500;
const SHALLOW_DESCRIPTION_THRESHOLD = 480;
const CACHE_TTL_MS = 30 * 60 * 1000;
const MAX_CACHE_ENTRIES = 500;

export interface EnrichedPostingResult {
  description: string;
  salary?: string;
  enriched: boolean;
}

interface CachedEnrichment {
  description: string;
  salary: string;
  fetchedAt: number;
}

const enrichmentCache = new Map<string, CachedEnrichment>();

function getCached(url: string): CachedEnrichment | null {
  const entry = enrichmentCache.get(url);
  if (!entry) return null;
  if (Date.now() - entry.fetchedAt > CACHE_TTL_MS) {
    enrichmentCache.delete(url);
    return null;
  }
  return entry;
}

function setCached(url: string, value: CachedEnrichment): void {
  if (enrichmentCache.size >= MAX_CACHE_ENTRIES) {
    const firstKey = enrichmentCache.keys().next().value;
    if (firstKey) enrichmentCache.delete(firstKey);
  }
  enrichmentCache.set(url, value);
}

function isPrivateIpAddress(ip: string): boolean {
  const cleaned = ip.toLowerCase().trim();
  if (!cleaned) return true;

  if (cleaned.startsWith('::ffff:')) {
    return isPrivateIpAddress(cleaned.slice(7));
  }

  const version = net.isIP(cleaned);
  if (version === 4) {
    const parts = cleaned.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
      return true;
    }
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }

  if (version === 6) {
    if (cleaned === '::' || cleaned === '::1') return true;
    if (cleaned.startsWith('fe80:') || cleaned.startsWith('fc') || cleaned.startsWith('fd')) {
      return true;
    }
    return false;
  }

  return true;
}

async function assertSafePublicUrl(rawUrl: string): Promise<URL | null> {
  const safe = sanitizeHttpUrl(rawUrl);
  if (!safe) return null;

  let parsed: URL;
  try {
    parsed = new URL(safe);
  } catch {
    return null;
  }

  if (parsed.username || parsed.password) return null;
  if (parsed.port && parsed.port !== '80' && parsed.port !== '443') return null;

  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost')
  ) {
    return null;
  }

  if (net.isIP(host) !== 0) {
    return isPrivateIpAddress(host) ? null : parsed;
  }

  try {
    const resolved = await dns.lookup(host, { all: true });
    if (!resolved.length) return null;
    if (resolved.some((entry) => isPrivateIpAddress(entry.address))) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

async function safeFetchText(rawUrl: string, acceptHeader: string): Promise<{ finalUrl: string; text: string } | null> {
  let currentUrl = rawUrl;

  for (let hop = 0; hop <= 2; hop += 1) {
    const validated = await assertSafePublicUrl(currentUrl);
    if (!validated) return null;

    let response: Response;
    try {
      response = await fetch(validated.toString(), {
        method: 'GET',
        redirect: 'manual',
        headers: {
          Accept: acceptHeader,
          'Accept-Language': 'pl-PL,pl;q=0.9,en-US;q=0.8,en;q=0.7',
          'User-Agent':
            'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        },
        signal: AbortSignal.timeout(DETAIL_FETCH_TIMEOUT_MS),
      });
    } catch {
      return null;
    }

    if (response.status >= 300 && response.status < 400) {
      const loc = response.headers.get('location');
      if (!loc) return null;
      try {
        currentUrl = new URL(loc, validated).toString();
        continue;
      } catch {
        return null;
      }
    }

    if (!response.ok) return null;

    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    if (
      contentType &&
      !contentType.includes('text/') &&
      !contentType.includes('application/json') &&
      !contentType.includes('application/ld+json') &&
      !contentType.includes('application/xhtml+xml')
    ) {
      return null;
    }

    const contentLen = Number(response.headers.get('content-length') ?? 0);
    if (contentLen > MAX_RESPONSE_BYTES) return null;

    try {
      const reader = response.body?.getReader();
      if (!reader) {
        const text = await response.text();
        return { finalUrl: validated.toString(), text: text.slice(0, MAX_RESPONSE_BYTES) };
      }

      const chunks: Uint8Array[] = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > MAX_RESPONSE_BYTES) {
            const allowed = value.subarray(0, Math.max(0, MAX_RESPONSE_BYTES - (total - value.byteLength)));
            if (allowed.byteLength > 0) chunks.push(allowed);
            await reader.cancel().catch(() => {});
            break;
          }
          chunks.push(value);
        }
      }

      const text = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf-8');
      return { finalUrl: validated.toString(), text };
    } catch {
      return null;
    }
  }

  return null;
}

export function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&ndash;/gi, '–')
    .replace(/&mdash;/gi, '—')
    .replace(/&bull;/gi, '•')
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
    });
}

export function htmlToReadableText(rawHtml: string): string {
  if (!rawHtml) return '';

  // Decode escaped HTML entities first if the source stored &lt;p&gt; inside JSON-LD
  const unescaped = rawHtml.includes('&lt;') && !rawHtml.includes('<p') ? decodeHtmlEntities(rawHtml) : rawHtml;

  const withBreaks = unescaped
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li[^>]*>/gi, '\n• ')
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article|ul|ol)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  const decoded = decodeHtmlEntities(withBreaks);

  return decoded
    .replace(/\r/g, '')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line, idx, arr) => line.length > 0 || (idx > 0 && arr[idx - 1].length > 0))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function looksLikeGateOrErrorPage(text: string): boolean {
  const lower = text.toLowerCase();
  const blockMarkers = [
    'enable javascript',
    'please verify you are a human',
    'checking your browser',
    'just a moment',
    'access denied',
    '403 forbidden',
    'captcha',
    'cloudflare',
    'zaloguj się, aby zobaczyć',
    'sign in to view this job',
    'join linkedin',
  ];
  const hits = blockMarkers.filter((m) => lower.includes(m)).length;
  return hits >= 1 && text.length < 900;
}

function findJobPostingNodes(node: unknown, out: Array<Record<string, unknown>> = []): Array<Record<string, unknown>> {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) findJobPostingNodes(item, out);
    return out;
  }

  const obj = node as Record<string, unknown>;
  const rawType = obj['@type'];
  const types = Array.isArray(rawType) ? rawType.map(String) : rawType ? [String(rawType)] : [];
  if (types.some((t) => t.toLowerCase() === 'jobposting')) {
    out.push(obj);
  }
  if (obj['@graph']) {
    findJobPostingNodes(obj['@graph'], out);
  }
  return out;
}

function extractSalaryFromJsonLd(posting: Record<string, unknown>): string {
  const baseSalary = posting.baseSalary as Record<string, unknown> | undefined;
  if (!baseSalary || typeof baseSalary !== 'object') return '';
  const currency = typeof baseSalary.currency === 'string' ? baseSalary.currency : '';
  const value = baseSalary.value as Record<string, unknown> | number | string | undefined;
  if (value && typeof value === 'object') {
    const min = Number(value.minValue);
    const max = Number(value.maxValue);
    const unit = typeof value.unitText === 'string' ? value.unitText.toLowerCase() : '';
    if (Number.isFinite(min) && Number.isFinite(max) && min > 0 && max > 0) {
      return `${min}–${max} ${currency}${unit ? `/${unit}` : ''}`.trim();
    }
    const single = Number(value.value);
    if (Number.isFinite(single) && single > 0) {
      return `${single} ${currency}${unit ? `/${unit}` : ''}`.trim();
    }
  }
  return '';
}

function extractFromJsonLd(html: string): { text: string; salary: string } {
  const matches = Array.from(
    html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)
  );
  for (const m of matches) {
    const rawJson = m[1]?.trim();
    if (!rawJson) continue;
    try {
      const parsed = JSON.parse(rawJson);
      const postings = findJobPostingNodes(parsed);
      for (const posting of postings) {
        const parts: string[] = [];

        if (typeof posting.employmentType === 'string' && posting.employmentType.trim()) {
          parts.push(`Employment: ${posting.employmentType.trim()}`);
        } else if (Array.isArray(posting.employmentType) && posting.employmentType.length > 0) {
          parts.push(`Employment: ${posting.employmentType.map(String).join(', ')}`);
        }

        const fieldPairs: Array<[string, unknown]> = [
          ['Description', posting.description],
          ['Responsibilities', posting.responsibilities],
          ['Qualifications', posting.qualifications],
          ['Skills', posting.skills],
          ['Experience', posting.experienceRequirements],
          ['Education', posting.educationRequirements],
          ['Benefits', posting.jobBenefits],
        ];

        for (const [label, val] of fieldPairs) {
          if (!val) continue;
          const strVal = Array.isArray(val) ? val.map(String).join(', ') : String(val);
          const readable = htmlToReadableText(strVal);
          if (readable.length >= 4) {
            parts.push(label === 'Description' ? readable : `${label}: ${readable}`);
          }
        }

        const combined = parts.join('\n\n').trim();
        if (combined.length >= 160 && !looksLikeGateOrErrorPage(combined)) {
          return {
            text: combined,
            salary: extractSalaryFromJsonLd(posting),
          };
        }
      }
    } catch {
      // Try next JSON-LD block
    }
  }
  return { text: '', salary: '' };
}

function extractReadableMainHtml(html: string): string {
  const strippedNoise = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<nav[\s\S]*?<\/nav>/gi, ' ')
    .replace(/<header[\s\S]*?<\/header>/gi, ' ')
    .replace(/<footer[\s\S]*?<\/footer>/gi, ' ')
    .replace(/<aside[\s\S]*?<\/aside>/gi, ' ');

  const mainMatch =
    strippedNoise.match(/<main[^>]*>([\s\S]*?)<\/main>/i) ??
    strippedNoise.match(/<article[^>]*>([\s\S]*?)<\/article>/i) ??
    strippedNoise.match(/<body[^>]*>([\s\S]*?)<\/body>/i);

  const regionHtml = mainMatch?.[1] ?? strippedNoise;
  const text = htmlToReadableText(regionHtml);
  if (text.length < 220 || looksLikeGateOrErrorPage(text)) {
    return '';
  }
  return text;
}

async function fetchNoFluffDetail(urlStr: string): Promise<CachedEnrichment | null> {
  const match = urlStr.match(/nofluffjobs\.com\/(?:[a-z]{2}\/)?job\/([^/?#]+)/i);
  if (!match?.[1]) return null;

  const apiUrl = `https://nofluffjobs.com/api/posting/${encodeURIComponent(match[1])}`;
  const res = await safeFetchText(apiUrl, 'application/json');
  if (!res?.text) return null;

  try {
    const data = JSON.parse(res.text) as {
      basics?: { category?: string; seniority?: string[] };
      specs?: { dailyTasks?: string[] };
      requirements?: {
        musts?: Array<{ value?: string }>;
        nices?: Array<{ value?: string }>;
        description?: string;
        languages?: Array<{ code?: string; level?: string }>;
      };
      details?: { description?: string };
      benefits?: { benefits?: string[] };
      essentials?: {
        salary?: {
          types?: Record<string, { range?: [number, number] }>;
          currency?: string;
        };
      };
    };

    const parts: string[] = [];
    if (data.basics?.category || data.basics?.seniority?.length) {
      parts.push(
        [
          data.basics.category ? `Category: ${data.basics.category}` : '',
          data.basics.seniority?.length ? `Seniority: ${data.basics.seniority.join(', ')}` : '',
        ]
          .filter(Boolean)
          .join(' · ')
      );
    }

    const musts = (data.requirements?.musts ?? []).map((m) => m.value).filter(Boolean);
    if (musts.length > 0) parts.push(`Must have: ${musts.join(', ')}`);

    const nices = (data.requirements?.nices ?? []).map((n) => n.value).filter(Boolean);
    if (nices.length > 0) parts.push(`Nice to have: ${nices.join(', ')}`);

    const langs = (data.requirements?.languages ?? [])
      .map((l) => [l.code, l.level].filter(Boolean).join(' '))
      .filter(Boolean);
    if (langs.length > 0) parts.push(`Languages: ${langs.join(', ')}`);

    if (Array.isArray(data.specs?.dailyTasks) && data.specs.dailyTasks.length > 0) {
      parts.push(`Daily tasks:\n${data.specs.dailyTasks.map((t) => `• ${t}`).join('\n')}`);
    }

    const reqDesc = htmlToReadableText(data.requirements?.description ?? '');
    if (reqDesc) parts.push(`Requirements details:\n${reqDesc}`);

    const mainDesc = htmlToReadableText(data.details?.description ?? '');
    if (mainDesc) parts.push(`Role description:\n${mainDesc}`);

    if (Array.isArray(data.benefits?.benefits) && data.benefits.benefits.length > 0) {
      parts.push(`Benefits: ${data.benefits.benefits.join(', ')}`);
    }

    let salary = '';
    const salTypes = data.essentials?.salary?.types;
    if (salTypes && typeof salTypes === 'object') {
      const firstEntry = Object.entries(salTypes).find(([, val]) => Array.isArray(val?.range) && val.range.length === 2);
      if (firstEntry) {
        const [empType, val] = firstEntry;
        salary = `${val.range![0]}–${val.range![1]} ${data.essentials?.salary?.currency ?? 'PLN'} (${empType})`;
      }
    }

    const combined = parts.join('\n\n').trim().slice(0, MAX_DESCRIPTION_CHARS);
    if (combined.length < 120) return null;

    return { description: combined, salary, fetchedAt: Date.now() };
  } catch {
    return null;
  }
}

async function fetchLinkedInGuestDetail(urlStr: string): Promise<CachedEnrichment | null> {
  const idMatch =
    urlStr.match(/linkedin\.com\/jobs\/view\/(?:[^/?#]*-)?(\d{6,})(?:[/?#]|$)/i) ??
    urlStr.match(/linkedin\.com\/jobs-guest\/jobs\/api\/jobPosting\/(\d{6,})/i);
  const jobId = idMatch?.[1];
  if (!jobId) return null;

  const guestUrl = `https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/${jobId}`;
  const res = await safeFetchText(guestUrl, 'text/html,application/xhtml+xml');
  if (!res?.text) return null;

  const parts: string[] = [];

  const criteriaItems = Array.from(
    res.text.matchAll(
      /<li[^>]*description__job-criteria-item[^>]*>[\s\S]*?<h3[^>]*>([\s\S]*?)<\/h3>[\s\S]*?<span[^>]*>([\s\S]*?)<\/span>[\s\S]*?<\/li>/gi
    )
  )
    .map((m) => {
      const k = htmlToReadableText(m[1]).replace(/\s+/g, ' ').trim();
      const v = htmlToReadableText(m[2]).replace(/\s+/g, ' ').trim();
      return k && v ? `${k}: ${v}` : '';
    })
    .filter(Boolean);

  if (criteriaItems.length > 0) {
    parts.push(criteriaItems.join(' · '));
  }

  const descMatch =
    res.text.match(/<div[^>]*show-more-less-html__markup[^>]*>([\s\S]*?)<\/div>/i) ??
    res.text.match(/<section[^>]*description[^>]*>([\s\S]*?)<\/section>/i);

  const descText = htmlToReadableText(descMatch?.[1] ?? '');
  if (descText.length >= 100 && !looksLikeGateOrErrorPage(descText)) {
    parts.push(descText);
  }

  const combined = parts.join('\n\n').trim().slice(0, MAX_DESCRIPTION_CHARS);
  if (combined.length < 120) return null;

  return {
    description: combined,
    salary: '',
    fetchedAt: Date.now(),
  };
}

export async function fetchPostingDetailFromUrl(urlStr: string): Promise<CachedEnrichment | null> {
  const safeUrl = sanitizeHttpUrl(urlStr);
  if (!safeUrl) return null;

  const cached = getCached(safeUrl);
  if (cached) return cached;

  let result: CachedEnrichment | null = null;

  if (/nofluffjobs\.com\//i.test(safeUrl)) {
    result = await fetchNoFluffDetail(safeUrl);
  } else if (/linkedin\.com\/jobs/i.test(safeUrl)) {
    result = await fetchLinkedInGuestDetail(safeUrl);
  }

  if (!result) {
    const fetched = await safeFetchText(safeUrl, 'text/html,application/xhtml+xml');
    if (fetched?.text) {
      const ld = extractFromJsonLd(fetched.text);
      if (ld.text) {
        result = {
          description: ld.text.slice(0, MAX_DESCRIPTION_CHARS),
          salary: ld.salary,
          fetchedAt: Date.now(),
        };
      } else {
        const readable = extractReadableMainHtml(fetched.text);
        if (readable) {
          result = {
            description: readable.slice(0, MAX_DESCRIPTION_CHARS),
            salary: '',
            fetchedAt: Date.now(),
          };
        }
      }
    }
  }

  if (result) {
    setCached(safeUrl, result);
  }
  return result;
}

function mergeDescriptions(existingDescription: string, fetchedDescription: string): string {
  const cleanExisting = existingDescription.trim();
  const cleanFetched = fetchedDescription.trim();
  if (!cleanFetched) return cleanExisting;
  if (!cleanExisting) return cleanFetched.slice(0, MAX_DESCRIPTION_CHARS);

  // If the existing text is already essentially a prefix of fetched text, use fetched
  const normExisting = cleanExisting.slice(0, 80).toLowerCase();
  if (cleanFetched.toLowerCase().includes(normExisting)) {
    return cleanFetched.slice(0, MAX_DESCRIPTION_CHARS);
  }

  // Keep concise structured header (tags/skills/level/location) and append full posting body
  if (cleanExisting.length < 480) {
    return `${cleanExisting}\n\n--- Full Posting Details ---\n${cleanFetched}`.slice(0, MAX_DESCRIPTION_CHARS);
  }

  return cleanExisting.length >= cleanFetched.length ? cleanExisting : cleanFetched.slice(0, MAX_DESCRIPTION_CHARS);
}

export async function enrichPostingIfShallow(input: {
  url?: string;
  description?: string;
  salary?: string;
}): Promise<EnrichedPostingResult> {
  const existingDesc = (input.description ?? '').trim();
  const existingSalary = (input.salary ?? '').trim();

  if (existingDesc.length >= SHALLOW_DESCRIPTION_THRESHOLD || !input.url) {
    return {
      description: existingDesc,
      salary: existingSalary,
      enriched: false,
    };
  }

  const detail = await fetchPostingDetailFromUrl(input.url);
  if (!detail || !detail.description) {
    return {
      description: existingDesc,
      salary: existingSalary,
      enriched: false,
    };
  }

  const merged = mergeDescriptions(existingDesc, detail.description);
  const improved = merged.length > existingDesc.length + 60;

  return {
    description: improved ? merged : existingDesc,
    salary: existingSalary || detail.salary || '',
    enriched: improved,
  };
}

export async function enrichItemsInBatches<
  T extends { url?: string; description?: string; salary?: string }
>(items: T[], concurrency = 5): Promise<number> {
  let enrichedCount = 0;
  const targets = items.filter(
    (item) => Boolean(item.url) && (item.description ?? '').trim().length < SHALLOW_DESCRIPTION_THRESHOLD
  );

  for (let i = 0; i < targets.length; i += concurrency) {
    const chunk = targets.slice(i, i + concurrency);
    const settled = await Promise.allSettled(
      chunk.map(async (item) => {
        const res = await enrichPostingIfShallow({
          url: item.url,
          description: item.description,
          salary: item.salary,
        });
        if (res.enriched) {
          item.description = res.description;
          if (!item.salary && res.salary) {
            item.salary = res.salary;
          }
          enrichedCount += 1;
        }
      })
    );
    void settled;
  }

  return enrichedCount;
}
