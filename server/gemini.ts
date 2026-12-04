import { GoogleGenAI, Type, type GenerateContentParameters, type GenerateContentResponse } from '@google/genai';
import type { CandidateProfile, JobOffer } from '../src/types.ts';
import {
  analyzeJobAgainstProfileOpenAi,
  analyzeJobsBatchOpenAi,
  compactCvForAi,
  compactJobDescriptionForAi,
  generateCustomDraftOpenAi,
  hasOpenAiKey,
  OpenAiApiError,
  parseCvPdfOpenAi,
} from './openai.ts';

export class GeminiApiError extends Error {
  statusCode: number;
  constructor(message: string, statusCode = 500) {
    super(message);
    this.name = 'GeminiApiError';
    this.statusCode = statusCode;
  }
}

export function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new GeminiApiError(
      'Missing GEMINI_API_KEY on the server. Configure it in .env to run CV parsing, scoring, and draft generation.',
      500
    );
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'jobseeker',
      },
    },
  });
}

function extractGeminiErrorDetails(err: unknown): { code: number; status: string; message: string } {
  const rawMsg = err instanceof Error ? err.message : String(err ?? 'Unknown Gemini error');
  const statusProp =
    err && typeof err === 'object' && 'status' in err && typeof (err as { status?: unknown }).status === 'number'
      ? Number((err as { status: number }).status)
      : 0;

  try {
    const jsonStart = rawMsg.indexOf('{');
    if (jsonStart !== -1) {
      const parsed = JSON.parse(rawMsg.slice(jsonStart)) as {
        error?: { code?: number; message?: string; status?: string };
      };
      if (parsed?.error) {
        return {
          code: Number(parsed.error.code) || statusProp || 500,
          status: String(parsed.error.status ?? ''),
          message: String(parsed.error.message ?? rawMsg),
        };
      }
    }
  } catch {
    // Ignore JSON parse errors and inspect string directly
  }

  let code = statusProp || 500;
  if (rawMsg.includes('503') || rawMsg.includes('UNAVAILABLE')) code = 503;
  else if (rawMsg.includes('429') || rawMsg.includes('RESOURCE_EXHAUSTED')) code = 429;
  else if (rawMsg.includes('403') || rawMsg.includes('PERMISSION_DENIED')) code = 403;
  else if (rawMsg.includes('400') || rawMsg.includes('API_KEY_INVALID')) code = 400;

  return { code, status: '', message: rawMsg };
}

function isTransientError(details: { code: number; status: string; message: string }): boolean {
  const hay = `${details.status} ${details.message}`.toLowerCase();
  if (
    hay.includes('prepayment credits') ||
    hay.includes('credits are depleted') ||
    hay.includes('quota exceeded for quota metric')
  ) {
    return false;
  }
  if ([429, 500, 502, 503, 504].includes(details.code)) return true;
  return (
    hay.includes('unavailable') ||
    hay.includes('high demand') ||
    hay.includes('overloaded') ||
    hay.includes('resource_exhausted') ||
    hay.includes('econnreset') ||
    hay.includes('etimedout') ||
    hay.includes('fetch failed')
  );
}

function formatReadableGeminiError(err: unknown): GeminiApiError {
  if (err instanceof GeminiApiError) return err;
  const details = extractGeminiErrorDetails(err);

  if (details.code === 503 || details.status === 'UNAVAILABLE') {
    return new GeminiApiError(
      'The AI service is temporarily experiencing high demand (503). Automatic retries were unsuccessful — please try again in a few seconds.',
      503
    );
  }
  if (details.code === 429 || details.status === 'RESOURCE_EXHAUSTED') {
    const lower = details.message.toLowerCase();
    if (lower.includes('prepayment credits') || lower.includes('credits are depleted')) {
      return new GeminiApiError(
        'Gemini API credits are depleted on your current key (429 RESOURCE_EXHAUSTED). Check billing for your Gemini API key or switch GEMINI_API_KEY in .env.',
        429
      );
    }
    const isDailyQuota =
      lower.includes('per_day') ||
      lower.includes('per day') ||
      lower.includes('daily') ||
      lower.includes('requests_per_day');
    const detailSnippet = details.message.replace(/\s+/g, ' ').trim().slice(0, 180);
    return new GeminiApiError(
      isDailyQuota
        ? `Gemini API daily free-tier request limit reached (429 RESOURCE_EXHAUSTED: ${detailSnippet}). Wait until the daily quota resets or select a billing-enabled GEMINI_API_KEY in .env.`
        : `Gemini API rate limit or quota reached (429 RESOURCE_EXHAUSTED: ${detailSnippet}). Please wait 30–60s and try again, or select a billing-enabled GEMINI_API_KEY in .env.`,
      429
    );
  }
  if (details.code === 403 || details.code === 400) {
    if (details.message.toLowerCase().includes('api key') || details.status === 'PERMISSION_DENIED') {
      return new GeminiApiError(
        'Gemini API key is invalid or lacks permission. Please verify your key in .env.',
        details.code
      );
    }
  }
  return new GeminiApiError(details.message, details.code >= 400 ? details.code : 500);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function generateWithRetry(
  params: Omit<GenerateContentParameters, 'model'>,
  models: string[] = ['gemini-4-hydrogen', 'gemini-3.1-flash-lite']
): Promise<GenerateContentResponse> {
  const ai = getGeminiClient();
  let lastError: unknown;

  for (let mIdx = 0; mIdx < models.length; mIdx += 1) {
    const model = models[mIdx];
    const maxAttempts = mIdx === 0 ? 3 : 2;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        return await ai.models.generateContent({
          ...params,
          model,
        });
      } catch (err) {
        lastError = err;
        const details = extractGeminiErrorDetails(err);
        if (!isTransientError(details)) {
          throw formatReadableGeminiError(err);
        }

        const isLastAttemptOnModel = attempt === maxAttempts;
        if (!isLastAttemptOnModel) {
          const jitter = Math.floor(Math.random() * 350);
          const delayMs = 1500 * attempt + jitter;
          await sleep(delayMs);
        }
      }
    }
  }

  throw formatReadableGeminiError(lastError);
}

export interface MatchAnalysisResult {
  matchScore: number;
  matchSummary: string;
  strengths: string[];
  gaps: string[];
  applicationDraft: string;
}

export async function analyzeJobAgainstProfile(
  job: JobOffer,
  profile: CandidateProfile,
  options?: { includeDraft?: boolean }
): Promise<MatchAnalysisResult> {
  if (hasOpenAiKey()) {
    try {
      return await analyzeJobAgainstProfileOpenAi(job, profile, options);
    } catch (err) {
      if (err instanceof OpenAiApiError) {
        throw new GeminiApiError(err.message, err.statusCode);
      }
      throw err;
    }
  }

  const includeDraft = options?.includeDraft === true;
  const compactedCv = compactCvForAi(profile.cvText);
  const compactedDesc = compactJobDescriptionForAi(job.description || '', 2200);

  const prompt = `
Evaluate the following job posting against the candidate's CV profile to estimate the realistic likelihood of getting an interview invite.

SCORING RUBRIC:
- 85-100: Near-exact match across core role, domain, tools, languages, and seniority.
- 70-84: Strong match — candidate covers primary responsibilities and core tools even if 1-2 nice-to-haves are missing (realistic interview chance).
- 50-69: Partial/adjacent match — transferable experience but noticeable domain, tool, or seniority gaps.
- 0-49: Weak fit — different core profession, required tech stack mismatch, or incompatible seniority/language.

=== CANDIDATE PROFILE ===
Name: ${profile.fullName}
Headline: ${profile.headline}
Preferred work modes: ${profile.preferredWorkModes.join(', ')}
CV Content (THE ONLY ALLOWED SOURCE OF FACTS):
${compactedCv}

=== JOB POSTING ===
Title: ${job.title}
Company: ${job.company}
Location: ${job.location}
Work mode: ${job.workMode}
Source: ${job.source}
Description:
${compactedDesc || '(no detailed description — evaluate based on title, company, and work mode)'}

TASKS:
1. Score the fit from 0 to 100 (matchScore) using the rubric above.
2. Write a concise 1-2 sentence rationale (matchSummary) in English explaining why the candidate does or does not have a strong chance for an interview.
3. List 2-3 concrete matching strengths (strengths) in English.
4. List 1-3 missing requirements or risks (gaps) in English.${
    includeDraft
      ? `\n5. IMPORTANT: ONLY if matchScore >= ${profile.minScoreThreshold}, write a concise, tailored application message/email draft (applicationDraft, 4-5 sentences, in English unless the job posting is written in Polish) grounded STRICTLY in facts from the CV above. NEVER invent unverified experience, tools, or years of work. If matchScore < ${profile.minScoreThreshold}, return an empty string "" for applicationDraft.`
      : ''
  }
`.trim();

  const baseProperties: Record<string, { type: Type; description?: string; items?: { type: Type } }> = {
    matchScore: {
      type: Type.INTEGER,
      description: 'Fit score from 0 to 100.',
    },
    matchSummary: {
      type: Type.STRING,
      description: 'Short 1-2 sentence evaluation summary in English.',
    },
    strengths: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: '2-3 key strengths matching the job.',
    },
    gaps: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: '1-3 missing skills or risks.',
    },
  };
  const requiredFields = ['matchScore', 'matchSummary', 'strengths', 'gaps'];
  if (includeDraft) {
    baseProperties.applicationDraft = {
      type: Type.STRING,
      description:
        'Concise application message grounded strictly in CV facts (empty string if below threshold).',
    };
    requiredFields.push('applicationDraft');
  }

  const response = await generateWithRetry({
    contents: prompt,
    config: {
      systemInstruction:
        'You are a precise recruiting analyst and CV matching assistant. Always evaluate realistically and never fabricate any experience not explicitly stated in the CV.',
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: baseProperties,
        required: requiredFields,
      },
    },
  });

  const rawText = (response.text ?? '').trim();
  if (!rawText) {
    throw new GeminiApiError('The model returned an empty response.', 502);
  }

  const parsed = JSON.parse(rawText) as MatchAnalysisResult;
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

export async function analyzeJobsBatch(
  jobs: JobOffer[],
  profile: CandidateProfile
): Promise<MatchAnalysisResult[]> {
  if (jobs.length === 0) return [];
  if (jobs.length === 1) {
    return [await analyzeJobAgainstProfile(jobs[0], profile, { includeDraft: false })];
  }

  if (hasOpenAiKey()) {
    try {
      return await analyzeJobsBatchOpenAi(jobs, profile);
    } catch (err) {
      if (err instanceof OpenAiApiError) {
        throw new GeminiApiError(err.message, err.statusCode);
      }
      throw err;
    }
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
CV Content (ONLY ALLOWED SOURCE OF FACTS):
${compactedCv}

=== JOB POSTINGS ===
${jobsBlock}

Return one entry for every job index 0..${jobs.length - 1}. Keep rationale to 1 concise sentence.
`.trim();

  const response = await generateWithRetry({
    contents: prompt,
    config: {
      systemInstruction:
        'You are a precise recruiting analyst. Evaluate every listed job realistically against the CV, keep explanations concise, never fabricate CV facts, and output valid JSON only.',
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            index: { type: Type.INTEGER },
            matchScore: { type: Type.INTEGER },
            matchSummary: { type: Type.STRING },
            strengths: { type: Type.ARRAY, items: { type: Type.STRING } },
            gaps: { type: Type.ARRAY, items: { type: Type.STRING } },
          },
          required: ['index', 'matchScore', 'matchSummary', 'strengths', 'gaps'],
        },
      },
    },
  });

  const rawText = (response.text ?? '').trim();
  if (!rawText) {
    throw new GeminiApiError('The model returned an empty response.', 502);
  }

  const parsed = JSON.parse(rawText) as Array<{
    index?: number;
    matchScore?: number;
    matchSummary?: string;
    strengths?: unknown[];
    gaps?: unknown[];
  }>;

  const byIndex = new Map<number, MatchAnalysisResult>();
  for (const entry of Array.isArray(parsed) ? parsed : []) {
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

  const output: MatchAnalysisResult[] = [];
  for (let i = 0; i < jobs.length; i += 1) {
    const found = byIndex.get(i);
    if (found) {
      output.push(found);
    } else {
      output.push(await analyzeJobAgainstProfile(jobs[i], profile, { includeDraft: false }));
    }
  }
  return output;
}

export async function generateCustomDraft(
  job: JobOffer,
  profile: CandidateProfile,
  target: string,
  mode: 'initial' | 'follow_up'
): Promise<string> {
  if (hasOpenAiKey()) {
    try {
      return await generateCustomDraftOpenAi(job, profile, target, mode);
    } catch (err) {
      if (err instanceof OpenAiApiError) {
        throw new GeminiApiError(err.message, err.statusCode);
      }
      throw err;
    }
  }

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

  const response = await generateWithRetry({
    contents: prompt,
    config: {
      systemInstruction:
        'You write crisp, natural recruiting messages with zero fluff. Never fabricate facts outside the CV.',
    },
  });

  return (response.text ?? '').trim();
}

export interface ParsedCvPdfResult {
  fullName: string;
  headline: string;
  cvText: string;
  preferredWorkModes: Array<'zdalnie' | 'hybrydowo' | 'stacjonarnie'>;
}

export async function parseCvPdf(pdfBuffer: Buffer, fileName: string): Promise<ParsedCvPdfResult> {
  if (hasOpenAiKey()) {
    try {
      return await parseCvPdfOpenAi(pdfBuffer, fileName);
    } catch (err) {
      if (err instanceof OpenAiApiError) {
        throw new GeminiApiError(err.message, err.statusCode);
      }
      throw err;
    }
  }

  const pdfPart = {
    inlineData: {
      mimeType: 'application/pdf',
      data: pdfBuffer.toString('base64'),
    },
  };

  const textPart = {
    text: `
Extract structured candidate information from the attached PDF CV (${fileName}) so it can serve as the exact Source of Truth for job-match scoring and application outreach.

RULES:
1. Extract ONLY facts explicitly written in the PDF. Never invent, extrapolate, or exaggerate job titles, companies, years of experience, tools, or language levels.
2. fullName: The candidate's full name as shown on the CV (empty string "" if omitted).
3. headline: A concise 1-line target role & core specialization summary based strictly on the CV (e.g., "Senior Product Manager · B2B SaaS · Growth").
4. cvText: Comprehensive, cleanly organized plain-text summary covering:
   - Role summary & total relevant years of experience (only if clear from dates/text)
   - Work experience (role, company, timeframe, key responsibilities and measurable outcomes)
   - Technical skills, tools, frameworks, and methodologies
   - Languages & proficiency levels
   - Education & certifications (if listed)
   Use clean plain-text headings and "- " bullet points so it is easy to read and edit.
5. preferredWorkModes: Only include values from ["zdalnie", "hybrydowo", "stacjonarnie"] if the CV explicitly mentions remote/hybrid/onsite preference ("zdalnie"=remote, "hybrydowo"=hybrid, "stacjonarnie"=onsite); otherwise return [].
`.trim(),
  };

  const response = await generateWithRetry({
    contents: { parts: [pdfPart, textPart] },
    config: {
      systemInstruction:
        'You are a precise resume parser. Extract only verifiable facts directly present in the PDF document and never fabricate missing details.',
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          fullName: {
            type: Type.STRING,
            description: 'Candidate full name from the PDF CV, or empty string if absent.',
          },
          headline: {
            type: Type.STRING,
            description: 'Concise 1-line role and specialization summary.',
          },
          cvText: {
            type: Type.STRING,
            description: 'Structured plain-text extraction of all verified CV facts.',
          },
          preferredWorkModes: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description: 'Any explicitly stated work mode preferences mapped to zdalnie, hybrydowo, stacjonarnie.',
          },
        },
        required: ['fullName', 'headline', 'cvText', 'preferredWorkModes'],
      },
    },
  });

  const rawText = (response.text ?? '').trim();
  if (!rawText) {
    throw new GeminiApiError('The model returned an empty response while parsing the PDF.', 502);
  }

  const parsed = JSON.parse(rawText) as ParsedCvPdfResult;
  const allowedModes = new Set(['zdalnie', 'hybrydowo', 'stacjonarnie']);
  const preferredWorkModes = Array.isArray(parsed.preferredWorkModes)
    ? parsed.preferredWorkModes.filter((m): m is 'zdalnie' | 'hybrydowo' | 'stacjonarnie' =>
        allowedModes.has(String(m))
      )
    : [];

  return {
    fullName: String(parsed.fullName ?? '').trim(),
    headline: String(parsed.headline ?? '').trim(),
    cvText: String(parsed.cvText ?? '').trim(),
    preferredWorkModes,
  };
}


