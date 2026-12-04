import type { CandidateProfile, JobOffer } from '../src/types.ts';
import type { CreateOfferInput } from './db.ts';
import { sanitizeHttpUrl } from './dedup.ts';

export class OpenAiApiError extends Error {
  statusCode: number;
  constructor(message: string, statusCode = 500) {
    super(message);
    this.name = 'OpenAiApiError';
    this.statusCode = statusCode;
  }
}

export function getOpenAiApiKey(): string {
  const raw = process.env.OPENAI_API_KEY?.trim() ?? '';
  if (!raw || raw === 'MY_OPENAI_API_KEY') return '';
  return raw;
}

export function hasOpenAiKey(): boolean {
  return getOpenAiApiKey().length > 0;
}

interface OpenAiChatResponse {
  choices?: Array<{
    message?: {
      content?: string | null;
    };
  }>;
  error?: {
    message?: string;
    type?: string;
    code?: string;
  };
}

interface OpenAiResponsesApiResult {
  output_text?: string;
  output?: Array<{
    type?: string;
    content?: Array<{
      type?: string;
      text?: string;
    }>;
  }>;
  error?: {
    message?: string;
    type?: string;
    code?: string;
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatOpenAiError(status: number, bodyText: string): OpenAiApiError {
  let msg = bodyText;
  let code = '';
  try {
    const parsed = JSON.parse(bodyText) as {
      error?: { message?: string; code?: string; type?: string };
    };
    if (parsed?.error?.message) msg = parsed.error.message;
    if (parsed?.error?.code) code = parsed.error.code;
  } catch {
    // Keep raw text
  }

  if (status === 401 || code === 'invalid_api_key') {
    return new OpenAiApiError(
      'OpenAI API key is invalid or unauthorized (401). Please verify OPENAI_API_KEY in .env.',
      401
    );
  }
  if (status === 429 && (code === 'insufficient_quota' || msg.toLowerCase().includes('quota'))) {
    return new OpenAiApiError(
      `OpenAI API quota exceeded or billing inactive (429): ${msg.slice(0, 180)}`,
      429
    );
  }
  if (status === 429) {
    return new OpenAiApiError(
      `OpenAI rate limit reached (429): ${msg.slice(0, 180)}. Please wait a moment and try again.`,
      429
    );
  }
  return new OpenAiApiError(`OpenAI API error (${status}): ${msg.slice(0, 220)}`, status >= 400 ? status : 500);
}

async function callOpenAiChat(params: {
  model: string;
  system: string;
  user: string;
  jsonMode?: boolean;
}): Promise<string> {
  const apiKey = getOpenAiApiKey();
  if (!apiKey) {
    throw new OpenAiApiError('Missing OPENAI_API_KEY in .env.', 500);
  }

  let lastErr: unknown;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: params.model,
          messages: [
            { role: 'system', content: params.system },
            { role: 'user', content: params.user },
          ],
          ...(params.jsonMode ? { response_format: { type: 'json_object' } } : {}),
        }),
        signal: AbortSignal.timeout(45000),
      });

      const rawText = await response.text();
      if (!response.ok) {
        const formatted = formatOpenAiError(response.status, rawText);
        const isInsufficientQuota =
          response.status === 429 && rawText.toLowerCase().includes('insufficient_quota');
        const retryable = !isInsufficientQuota && [429, 500, 502, 503, 504].includes(response.status);
        if (!retryable || attempt === 3) {
          throw formatted;
        }
        await sleep(1200 * attempt);
        continue;
      }

      const data = JSON.parse(rawText) as OpenAiChatResponse;
      const content = data.choices?.[0]?.message?.content?.trim() ?? '';
      if (!content) {
        throw new OpenAiApiError('OpenAI returned an empty response.', 502);
      }
      return content;
    } catch (err) {
      lastErr = err;
      if (err instanceof OpenAiApiError && err.statusCode < 500 && err.statusCode !== 429) {
        throw err;
      }
      if (attempt === 3) {
        if (err instanceof OpenAiApiError) throw err;
        throw new OpenAiApiError(
          err instanceof Error ? err.message : 'OpenAI request failed.',
          502
        );
      }
      await sleep(1200 * attempt);
    }
  }

  throw lastErr instanceof Error ? lastErr : new OpenAiApiError('OpenAI request failed.', 502);
}

export function compactCvForAi(cvText: string, maxChars = 5000): string {
  const cleaned = cvText
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars).trimEnd()}...`;
}

export function compactJobDescriptionForAi(description: string, maxChars = 2200): string {
  if (!description) return '';
  let cleaned = description
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  // Strip trailing GDPR/RODO/EOE legal boilerplate only when substantial posting text precedes it
  const legalMatch = cleaned.match(
    /(?:^|\n)\s*(?:klauzula|informujemy,?\s*że administratorem|administratorem twoich danych|wysyłając zgłoszenie|prosimy o dopisanie|wyrażam zgodę na przetwarzanie|equal opportunity employer|we are an equal opportunity|privacy notice for candidates)/i
  );
  if (legalMatch?.index && legalMatch.index >= 350) {
    cleaned = cleaned.slice(0, legalMatch.index).trim();
  }

  if (cleaned.length <= maxChars) return cleaned;
  // Keep both intro/role summary (head) and requirements/skills section before legal footer (tail)
  const headLen = Math.floor(maxChars * 0.6);
  const tailLen = Math.max(200, maxChars - headLen - 7);
  return `${cleaned.slice(0, headLen).trimEnd()}\n...\n${cleaned.slice(-tailLen).trimStart()}`;
}

export interface OpenAiMatchResult {
  matchScore: number;
  matchSummary: string;
  strengths: string[];
  gaps: string[];
  applicationDraft: string;
}

export async function analyzeJobAgainstProfileOpenAi(
  job: JobOffer,
  profile: CandidateProfile,
  options?: { includeDraft?: boolean }
): Promise<OpenAiMatchResult> {
  const includeDraft = options?.includeDraft === true;
  const compactedCv = compactCvForAi(profile.cvText);
  const compactedDesc = compactJobDescriptionForAi(job.description || '', 2200);

  const draftField = includeDraft
    ? `,\n  "applicationDraft": "4-5 sentence tailored application draft strictly grounded in CV facts (in English unless the posting is in Polish). MUST be empty string \\"\\" if matchScore < ${profile.minScoreThreshold}"`
    : '';

  const prompt = `
Evaluate the job posting against the candidate's CV to estimate realistic interview invite likelihood.

SCORING RUBRIC:
- 85-100: Near-exact match across core role, domain, tools, languages, and seniority.
- 70-84: Strong match — candidate covers the primary responsibilities and most core tools even if 1-2 nice-to-haves are missing (realistic interview chance).
- 50-69: Partial/adjacent match — transferable experience but noticeable domain, tool, or seniority gaps.
- 0-49: Weak fit — different core profession, required tech stack mismatch, or incompatible seniority/language.

=== CANDIDATE PROFILE ===
Name: ${profile.fullName}
Headline: ${profile.headline}
Preferred work modes: ${profile.preferredWorkModes.join(', ')}
CV (ONLY ALLOWED SOURCE OF FACTS):
${compactedCv}

=== JOB POSTING ===
Title: ${job.title}
Company: ${job.company}
Location: ${job.location}
Work mode: ${job.workMode}
Source: ${job.source}
Description:
${compactedDesc || '(no detailed description — evaluate based on title, company, and work mode)'}

Return valid JSON with EXACTLY these keys:
{
  "matchScore": integer from 0 to 100,
  "matchSummary": "concise 1-2 sentence rationale in English explaining interview chances",
  "strengths": ["2-3 concrete matching strengths in English"],
  "gaps": ["1-3 missing requirements or risks in English"]${draftField}
}
`.trim();

  const rawText = await callOpenAiChat({
    model: 'gpt-4.1-mini',
    system:
      'You are a precise recruiting analyst. Evaluate realistically, never fabricate experience outside the CV, and output valid JSON only.',
    user: prompt,
    jsonMode: true,
  });

  const parsed = JSON.parse(rawText) as {
    matchScore?: number;
    matchSummary?: string;
    strengths?: unknown[];
    gaps?: unknown[];
    applicationDraft?: string;
  };
  const clampedScore = Math.min(100, Math.max(0, Math.round(Number(parsed.matchScore) || 0)));

  return {
    matchScore: clampedScore,
    matchSummary: String(parsed.matchSummary ?? ''),
    strengths: Array.isArray(parsed.strengths) ? parsed.strengths.map(String).slice(0, 4) : [],
    gaps: Array.isArray(parsed.gaps) ? parsed.gaps.map(String).slice(0, 4) : [],
    applicationDraft:
      includeDraft && clampedScore >= profile.minScoreThreshold
        ? String(parsed.applicationDraft ?? '').trim()
        : '',
  };
}

export async function analyzeJobsBatchOpenAi(
  jobs: JobOffer[],
  profile: CandidateProfile
): Promise<OpenAiMatchResult[]> {
  if (jobs.length === 0) return [];
  if (jobs.length === 1) {
    return [await analyzeJobAgainstProfileOpenAi(jobs[0], profile, { includeDraft: false })];
  }

  const compactedCv = compactCvForAi(profile.cvText);
  const jobsBlock = jobs
    .map((job, idx) => {
      const desc = compactJobDescriptionForAi(job.description || '', 2200);
      return [
        `[JOB ${idx}]`,
        `Title: ${job.title}`,
        `Company: ${job.company}`,
        `Location: ${job.location} | Work mode: ${job.workMode} | Source: ${job.source}`,
        `Description: ${desc || '(title/location only)'}`,
      ].join('\n');
    })
    .join('\n\n');

  const prompt = `
Evaluate each of the ${jobs.length} job postings below independently against the candidate's CV using this scoring rubric:
- 85-100: Near-exact match across core role, domain, tools, and seniority.
- 70-84: Strong match — candidate covers primary responsibilities and core tools even if 1-2 secondary requirements are missing (worth applying).
- 50-69: Partial/adjacent match — transferable skills but clear gaps.
- 0-49: Weak fit — different profession, incompatible tech stack, or wrong seniority.

=== CANDIDATE PROFILE ===
Name: ${profile.fullName}
Headline: ${profile.headline}
Preferred work modes: ${profile.preferredWorkModes.join(', ')}
CV (ONLY ALLOWED SOURCE OF FACTS):
${compactedCv}

=== JOB POSTINGS ===
${jobsBlock}

Return valid JSON ONLY with this exact shape (one entry for every index 0..${jobs.length - 1}):
{
  "results": [
    {
      "index": 0,
      "matchScore": 0,
      "matchSummary": "concise 1 sentence rationale in English",
      "strengths": ["up to 3 short strengths in English"],
      "gaps": ["up to 2 short missing requirements or risks in English"]
    }
  ]
}
`.trim();

  const rawText = await callOpenAiChat({
    model: 'gpt-4.1-mini',
    system:
      'You are a precise recruiting analyst. Evaluate every listed job realistically against the CV, keep explanations concise, never fabricate CV facts, and output valid JSON only.',
    user: prompt,
    jsonMode: true,
  });

  const parsed = JSON.parse(rawText) as {
    results?: Array<{
      index?: number;
      matchScore?: number;
      matchSummary?: string;
      strengths?: unknown[];
      gaps?: unknown[];
    }>;
  };

  const byIndex = new Map<number, OpenAiMatchResult>();
  for (const entry of Array.isArray(parsed.results) ? parsed.results : []) {
    const idx = Number(entry?.index);
    if (!Number.isInteger(idx) || idx < 0 || idx >= jobs.length || byIndex.has(idx)) continue;
    const clampedScore = Math.min(100, Math.max(0, Math.round(Number(entry.matchScore) || 0)));
    byIndex.set(idx, {
      matchScore: clampedScore,
      matchSummary: String(entry.matchSummary ?? ''),
      strengths: Array.isArray(entry.strengths) ? entry.strengths.map(String).slice(0, 3) : [],
      gaps: Array.isArray(entry.gaps) ? entry.gaps.map(String).slice(0, 3) : [],
      applicationDraft: '',
    });
  }

  const output: OpenAiMatchResult[] = [];
  for (let i = 0; i < jobs.length; i += 1) {
    const found = byIndex.get(i);
    if (found) {
      output.push(found);
    } else {
      output.push(await analyzeJobAgainstProfileOpenAi(jobs[i], profile, { includeDraft: false }));
    }
  }
  return output;
}

export async function generateCustomDraftOpenAi(
  job: JobOffer,
  profile: CandidateProfile,
  target: string,
  mode: 'initial' | 'follow_up'
): Promise<string> {
  const instruction =
    mode === 'follow_up'
      ? `Write a polite, concise follow-up message (3-4 sentences) after sending a CV (${job.sentAt ? job.sentAt.slice(0, 10) : 'a few days ago'}) for the ${job.title} role at ${job.company}. Highlight 1 concrete relevant strength from the CV and ask about next steps.`
      : `Write a concise, tailored application message (4-6 sentences) formatted for "${target}" for the ${job.title} role at ${job.company}.`;

  const prompt = `
${instruction}

CRITICAL RULE: Use ONLY facts, tools, and experience explicitly present in the CV below. Never invent anything outside the CV. Write in English (or match Polish if the job description is in Polish).

=== CANDIDATE CV ===
${profile.fullName}
${compactCvForAi(profile.cvText)}

=== JOB POSTING ===
Title: ${job.title}
Company: ${job.company}
Description: ${compactJobDescriptionForAi(job.description || job.title, 2600)}
`.trim();

  return await callOpenAiChat({
    model: 'gpt-4.1-mini',
    system:
      'You write crisp, natural recruiting messages with zero fluff. Never fabricate facts outside the CV.',
    user: prompt,
    jsonMode: false,
  });
}

export async function parseCvPdfOpenAi(pdfBuffer: Buffer, fileName: string) {
  const apiKey = getOpenAiApiKey();
  if (!apiKey) {
    throw new OpenAiApiError('Missing OPENAI_API_KEY in .env.', 500);
  }

  const prompt = `
Extract structured candidate information from the attached PDF CV (${fileName}) so it can serve as the exact Source of Truth for job-match scoring and application outreach.

RULES:
1. Extract ONLY facts explicitly written in the PDF. Never invent, extrapolate, or exaggerate job titles, companies, years of experience, tools, or language levels.
2. Return valid JSON ONLY with keys: fullName, headline, cvText, preferredWorkModes.
3. fullName: Candidate full name from the PDF ("" if omitted).
4. headline: Concise 1-line role & specialization summary.
5. cvText: Comprehensive, cleanly organized plain-text summary covering role summary, work experience, technical skills/tools, languages, and education using clean headings and "- " bullets.
6. preferredWorkModes: Array containing only matching values from ["zdalnie", "hybrydowo", "stacjonarnie"] if explicitly stated, otherwise [].
`.trim();

  const response = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: 'gpt-4.1-mini',
      input: [
        {
          role: 'user',
          content: [
            { type: 'input_text', text: prompt },
            {
              type: 'input_file',
              filename: fileName || 'CV.pdf',
              file_data: `data:application/pdf;base64,${pdfBuffer.toString('base64')}`,
            },
          ],
        },
      ],
      text: {
        format: {
          type: 'json_object',
        },
      },
    }),
    signal: AbortSignal.timeout(60000),
  });

  const rawBody = await response.text();
  if (!response.ok) {
    throw formatOpenAiError(response.status, rawBody);
  }

  const parsedResponse = JSON.parse(rawBody) as OpenAiResponsesApiResult;
  const textOut =
    parsedResponse.output_text?.trim() ||
    parsedResponse.output
      ?.flatMap((o) => o.content ?? [])
      .map((c) => c.text ?? '')
      .join('\n')
      .trim() ||
    '';

  if (!textOut) {
    throw new OpenAiApiError('OpenAI returned an empty response while parsing the PDF.', 502);
  }

  const parsed = JSON.parse(textOut) as {
    fullName?: string;
    headline?: string;
    cvText?: string;
    preferredWorkModes?: unknown[];
  };
  const allowedModes = new Set(['zdalnie', 'hybrydowo', 'stacjonarnie']);
  const preferredWorkModes = Array.isArray(parsed.preferredWorkModes)
    ? parsed.preferredWorkModes
        .map(String)
        .filter((m): m is 'zdalnie' | 'hybrydowo' | 'stacjonarnie' => allowedModes.has(m))
    : [];

  return {
    fullName: String(parsed.fullName ?? '').trim(),
    headline: String(parsed.headline ?? '').trim(),
    cvText: String(parsed.cvText ?? '').trim(),
    preferredWorkModes,
  };
}

export async function parseAlertEmailWithOpenAi(params: {
  subject: string;
  from: string;
  plainText: string;
  links: Array<{ url: string; label: string }>;
  detectSource: (from: string, url: string) => string;
}): Promise<CreateOfferInput[]> {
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
${params.plainText.slice(0, 4500)}

Return a JSON object with this exact shape:
{
  "offers": [
    {
      "title": "string",
      "company": "string (or 'Not specified in alert' if missing)",
      "location": "string",
      "workMode": "string",
      "url": "verbatim URL from links above or email body",
      "salary": "string",
      "description": "string"
    }
  ]
}

RULES:
- The "url" field MUST come verbatim from the links above or email body (never invent URLs).
- Skip footer links (unsubscribe, preferences, privacy, help).
`.trim();

  const rawText = await callOpenAiChat({
    model: 'gpt-4.1-mini',
    system: 'You extract structured job postings from job alert emails and return valid JSON only.',
    user: prompt,
    jsonMode: true,
  });

  const parsed = JSON.parse(rawText) as { offers?: Array<Record<string, unknown>> };
  const list = Array.isArray(parsed?.offers) ? parsed.offers : [];

  return list
    .map((item) => {
      const url = sanitizeHttpUrl(String(item.url ?? ''));
      return {
        title: String(item.title ?? '').trim(),
        company: String(item.company ?? '').trim() || 'Not specified in alert',
        location: String(item.location ?? 'Unspecified').trim(),
        workMode: String(item.workMode ?? ''),
        source: params.detectSource(params.from, url),
        url,
        salary: String(item.salary ?? '').trim(),
        description: String(item.description ?? `From alert: ${params.subject}`).trim(),
      };
    })
    .filter((item) => item.title.length >= 3 && item.url.length > 0);
}
