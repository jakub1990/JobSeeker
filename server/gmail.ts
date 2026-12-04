import { Type } from '@google/genai';
import type { CreateOfferInput } from './db.ts';
import { sanitizeHttpUrl } from './dedup.ts';
import { generateWithRetry } from './gemini.ts';
import { hasOpenAiKey, parseAlertEmailWithOpenAi } from './openai.ts';

interface GmailPart {
  mimeType?: string;
  body?: { data?: string };
  parts?: GmailPart[];
}

interface GmailMessage {
  id: string;
  snippet?: string;
  payload?: {
    headers?: Array<{ name?: string; value?: string }>;
    mimeType?: string;
    body?: { data?: string };
    parts?: GmailPart[];
  };
}

function decodeBase64Url(encoded: string): string {
  const normalized = encoded.replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(normalized, 'base64').toString('utf-8');
}

function collectBodies(part: GmailPart | undefined, acc: { plain: string[]; html: string[] }) {
  if (!part) return;
  if (part.body?.data) {
    const decoded = decodeBase64Url(part.body.data);
    if (part.mimeType === 'text/plain') acc.plain.push(decoded);
    else if (part.mimeType === 'text/html') acc.html.push(decoded);
  }
  if (Array.isArray(part.parts)) {
    for (const child of part.parts) {
      collectBodies(child, acc);
    }
  }
}

function stripHtml(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function detectSourceFromSender(fromHeader: string, url: string): string {
  const hay = `${fromHeader} ${url}`.toLowerCase();
  if (hay.includes('pracuj.pl')) return 'Pracuj.pl (Gmail)';
  if (hay.includes('indeed')) return 'Indeed (Gmail)';
  if (hay.includes('nofluffjobs')) return 'NoFluffJobs (Gmail)';
  if (hay.includes('justjoin')) return 'JustJoinIT (Gmail)';
  if (hay.includes('linkedin')) return 'LinkedIn (Gmail)';
  return 'Gmail Alert';
}

function extractCandidateLinksFromHtml(html: string): Array<{ url: string; label: string }> {
  const results: Array<{ url: string; label: string }> = [];
  const seen = new Set<string>();
  const anchorRe = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;

  let match: RegExpExecArray | null;
  while ((match = anchorRe.exec(html)) !== null) {
    const rawUrl = match[1] ?? '';
    const safeUrl = sanitizeHttpUrl(rawUrl.replace(/&amp;/g, '&'));
    if (!safeUrl) continue;
    const lower = safeUrl.toLowerCase();
    if (
      lower.includes('unsubscribe') ||
      lower.includes('wypisz') ||
      lower.includes('privacy') ||
      lower.includes('polityka') ||
      lower.includes('facebook.com') ||
      lower.includes('instagram.com') ||
      lower.includes('youtube.com')
    ) {
      continue;
    }

    const looksLikeJobUrl =
      lower.includes('/praca/') ||
      lower.includes('pracuj.pl') ||
      lower.includes('indeed.') ||
      lower.includes('viewjob') ||
      lower.includes('rc/clk') ||
      lower.includes('nofluffjobs.com') ||
      lower.includes('justjoin.it') ||
      lower.includes('linkedin.com/jobs') ||
      lower.includes('linkedin.com/comm/jobs');

    if (!looksLikeJobUrl) continue;

    const label = stripHtml(match[2] ?? '').slice(0, 140);
    if (!label || label.length < 4 || seen.has(safeUrl)) continue;
    seen.add(safeUrl);
    results.push({ url: safeUrl, label });
  }

  return results;
}

async function parseAlertEmailWithGemini(params: {
  subject: string;
  from: string;
  plainText: string;
  links: Array<{ url: string; label: string }>;
}): Promise<CreateOfferInput[]> {
  if (hasOpenAiKey()) {
    return await parseAlertEmailWithOpenAi({
      ...params,
      detectSource: detectSourceFromSender,
    });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    return params.links.slice(0, 12).map((link) => ({
      title: link.label,
      company: 'From email alert',
      location: 'Remote / Poland',
      source: detectSourceFromSender(params.from, link.url),
      url: link.url,
      description: `Imported from alert: ${params.subject}`,
    }));
  }

  const linksSummary = params.links
    .slice(0, 25)
    .map((l, idx) => `${idx + 1}. [${l.label}] -> ${l.url}`)
    .join('\n');

  const prompt = `
Extract all concrete job postings from the following job alert email (e.g., Pracuj.pl, Indeed, LinkedIn, NoFluffJobs).

From: ${params.from}
Subject: ${params.subject}

Links found in email:
${linksSummary || '(no HTML links)'}

Email body excerpt:
${params.plainText.slice(0, 6000)}

RULES:
- Return an array of job postings found in this email.
- The "url" field MUST come verbatim from the links above or email body (never invent URLs).
- If company name is missing, put "Not specified in alert".
- Skip footer links (unsubscribe, preferences, privacy, help).
`.trim();

  const response = await generateWithRetry({
    contents: prompt,
    config: {
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            title: { type: Type.STRING },
            company: { type: Type.STRING },
            location: { type: Type.STRING },
            workMode: { type: Type.STRING },
            url: { type: Type.STRING },
            salary: { type: Type.STRING },
            description: { type: Type.STRING },
          },
          required: ['title', 'company', 'url'],
        },
      },
    },
  });

  const raw = (response.text ?? '[]').trim();
  const parsed = JSON.parse(raw) as Array<Record<string, unknown>>;
  if (!Array.isArray(parsed)) return [];

  return parsed
    .map((item) => {
      const url = sanitizeHttpUrl(String(item.url ?? ''));
      return {
        title: String(item.title ?? '').trim(),
        company: String(item.company ?? '').trim() || 'Not specified in alert',
        location: String(item.location ?? 'Unspecified').trim(),
        workMode: String(item.workMode ?? ''),
        source: detectSourceFromSender(params.from, url),
        url,
        salary: String(item.salary ?? '').trim(),
        description: String(item.description ?? `From alert: ${params.subject}`).trim(),
      };
    })
    .filter((item) => item.title.length >= 3 && item.url.length > 0);
}

export async function fetchAndParseGmailJobAlerts(params: {
  accessToken: string;
  query: string;
  maxEmails: number;
}): Promise<{ emailsScanned: number; offers: CreateOfferInput[] }> {
  const listUrl = new URL('https://gmail.googleapis.com/gmail/v1/users/me/messages');
  listUrl.searchParams.set('q', params.query);
  listUrl.searchParams.set('maxResults', String(Math.min(15, Math.max(1, params.maxEmails))));

  const listRes = await fetch(listUrl.toString(), {
    headers: { Authorization: `Bearer ${params.accessToken}` },
    signal: AbortSignal.timeout(10000),
  });

  if (listRes.status === 401 || listRes.status === 403) {
    throw new Error('Gmail session expired or missing permissions. Please sign in with Google again.');
  }
  if (!listRes.ok) {
    throw new Error(`Gmail API returned HTTP ${listRes.status}`);
  }

  const listData = (await listRes.json()) as { messages?: Array<{ id: string }> };
  const messageRefs = Array.isArray(listData.messages) ? listData.messages : [];
  if (messageRefs.length === 0) {
    return { emailsScanned: 0, offers: [] };
  }

  const extractedOffers: CreateOfferInput[] = [];

  for (const ref of messageRefs) {
    const msgUrl = `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(
      ref.id
    )}?format=full`;
    const msgRes = await fetch(msgUrl, {
      headers: { Authorization: `Bearer ${params.accessToken}` },
      signal: AbortSignal.timeout(10000),
    });
    if (!msgRes.ok) continue;

    const msg = (await msgRes.json()) as GmailMessage;
    const headers = msg.payload?.headers ?? [];
    const subject =
      headers.find((h) => h.name?.toLowerCase() === 'subject')?.value ?? 'Job Alert';
    const from = headers.find((h) => h.name?.toLowerCase() === 'from')?.value ?? '';

    const bodies = { plain: [] as string[], html: [] as string[] };
    collectBodies(msg.payload, bodies);

    const htmlJoined = bodies.html.join('\n');
    const plainJoined = bodies.plain.join('\n') || stripHtml(htmlJoined) || (msg.snippet ?? '');
    const links = extractCandidateLinksFromHtml(htmlJoined);

    if (!plainJoined && links.length === 0) continue;

    const offersFromEmail = await parseAlertEmailWithGemini({
      subject,
      from,
      plainText: plainJoined,
      links,
    });
    extractedOffers.push(...offersFromEmail);
  }

  return {
    emailsScanned: messageRefs.length,
    offers: extractedOffers,
  };
}
