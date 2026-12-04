import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { createServer as createViteServer } from 'vite';
import {
  clearSampleJobs,
  createOrDeduplicateJob,
  deleteJob,
  getExistingHashSets,
  getJobById,
  getProfile,
  listImportLogs,
  listJobs,
  logJobFollowUp,
  recordImportLog,
  saveJobAnalysis,
  saveJobDescription,
  saveJobDraft,
  updateJobStage,
  updateProfile,
} from './server/db.ts';
import { computeOfferHashes, normalizeText, normalizeWorkMode } from './server/dedup.ts';
import { enrichItemsInBatches, enrichPostingIfShallow } from './server/enrich.ts';
import {
  analyzeJobAgainstProfile,
  analyzeJobsBatch,
  GeminiApiError,
  generateCustomDraft,
  parseCvPdf,
} from './server/gemini.ts';
import { fetchAndParseGmailJobAlerts } from './server/gmail.ts';
import type { BatchImportResult, CandidateProfile, JobOffer, JobStage, PublicFeedKey } from './src/types.ts';

const VALID_STAGES = new Set<JobStage>([
  'nowa',
  'pominięta',
  'wysłane',
  'screening',
  'rozmowa_techniczna',
  'oferta',
  'odmowa',
  'zawieszone',
]);

function stripHtmlTags(input: string): string {
  return input
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseBatchTextOrJson(rawInput: string, defaultSource: string) {
  const trimmed = rawInput.trim();
  if (!trimmed) return [];

  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    const parsed = JSON.parse(trimmed);
    const arr = Array.isArray(parsed) ? parsed : [parsed];
    return arr
      .filter((item) => item && typeof item === 'object')
      .map((item: Record<string, unknown>) => ({
        title: String(item.title ?? item.stanowisko ?? '').trim(),
        company: String(item.company ?? item.firma ?? '').trim(),
        location: String(item.location ?? item.lokalizacja ?? 'Remote').trim(),
        workMode: String(item.workMode ?? item.tryb ?? ''),
        source: String(item.source ?? item.portal ?? defaultSource).trim(),
        url: String(item.url ?? item.link ?? '').trim(),
        salary: String(item.salary ?? item.wynagrodzenie ?? '').trim(),
        description: String(item.description ?? item.opis ?? '').trim(),
      }))
      .filter((item) => item.title && item.company);
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  return lines
    .map((line) => {
      const parts = line.split('|').map((p) => p.trim());
      if (parts.length < 2) return null;
      return {
        title: parts[0] ?? '',
        company: parts[1] ?? '',
        location: parts[2] || 'Unspecified',
        workMode: parts[3] || '',
        url: parts[4] || '',
        source: parts[5] || defaultSource,
        description: parts.slice(6).join(' | '),
      };
    })
    .filter((item): item is NonNullable<typeof item> => Boolean(item && item.title && item.company));
}

const FEED_LABELS: Record<PublicFeedKey, string> = {
  poland: 'All Poland Feeds (9 Portals)',
  all: 'All 14 Feeds (PL + EU Free)',
  solidjobs: 'Solid.jobs (Poland IT, Marketing, Sales, Finance)',
  olx: 'OLX Praca (Poland All Industries)',
  pracapl: 'Praca.pl (Poland All Industries)',
  aplikuj: 'Aplikuj.pl (Poland Remote, Białystok & Warsaw)',
  linkedin_pl: 'LinkedIn Jobs (Poland Remote, Warsaw Hybrid & Białystok)',
  nofluffjobs: 'NoFluffJobs (Poland / Remote)',
  rocketjobs: 'RocketJobs.pl (Poland Ops, Marketing, Support)',
  justjoin: 'JustJoin.it (Poland Tech, PM, Support)',
  bulldogjob: 'Bulldogjob (Poland Tech & Ops)',
  landingjobs: 'Landing.jobs (Europe Tech & Ops)',
  devitjobs: 'DevITjobs.uk (UK & Remote)',
  germantechjobs: 'GermanTechJobs (DE & Remote)',
  swissdevjobs: 'SwissDevJobs (CH & Remote)',
  arbeitnow: 'Arbeitnow (Europe / Remote)',
};

const POLAND_FEEDS: Array<Exclude<PublicFeedKey, 'all' | 'poland'>> = [
  'solidjobs',
  'olx',
  'pracapl',
  'aplikuj',
  'linkedin_pl',
  'nofluffjobs',
  'rocketjobs',
  'justjoin',
  'bulldogjob',
];

const INDIVIDUAL_FEEDS: Array<Exclude<PublicFeedKey, 'all' | 'poland'>> = [
  ...POLAND_FEEDS,
  'landingjobs',
  'devitjobs',
  'germantechjobs',
  'swissdevjobs',
  'arbeitnow',
];

const VALID_FEED_KEYS = new Set<PublicFeedKey>(['poland', 'all', ...INDIVIDUAL_FEEDS]);

function normalizeFeedKey(raw: unknown): PublicFeedKey {
  if (typeof raw === 'string' && VALID_FEED_KEYS.has(raw as PublicFeedKey)) {
    return raw as PublicFeedKey;
  }
  return 'poland';
}

function tokenizeQuery(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[\s,]+/)
    .map((t: string) => t.trim())
    .filter(Boolean);
}

const CV_STOP_WORDS = new Set([
  'and', 'the', 'with', 'for', 'from', 'that', 'this', 'across', 'using', 'experience',
  'summary', 'skills', 'work', 'team', 'years', 'year', 'role', 'have', 'into', 'more',
  'than', 'also', 'such', 'including', 'based', 'well', 'both', 'over', 'between',
  'within', 'under', 'about', 'through', 'other', 'their', 'your', 'you', 'are', 'was',
  'were', 'been', 'being', 'has', 'had', 'will', 'can', 'may', 'not', 'all', 'any',
  'per', 'etc', 'polish', 'english', 'native', 'fluent', 'built', 'used', 'ran',
  'updated', 'managed', 'resolved', 'previously', 'public', 'sector', 'corporate',
  'international', 'technical', 'issues', 'clients', 'location', 'mode', 'designs',
  'education', 'languages', 'projects', 'tools', 'working', 'remote', 'hybrid', 'onsite',
  'oraz', 'lub', 'dla', 'praca', 'pracy', 'stanowisko', 'doświadczenie', 'znajomość',
  'obsługa', 'język', 'polski', 'angielski', 'zdalna', 'zdalnie', 'hybrydowa', 'hybrydowo',
  'stacjonarna', 'stacjonarnie', 'warszawa', 'polska', 'biuro', 'umowa',
]);

function extractCvTokens(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}0-9+#]{2,}/gu) ?? []).filter(
    (w) => w.length >= 2 && !CV_STOP_WORDS.has(w) && !/^\d+$/.test(w)
  );
}

interface NormalizedFeedCandidate {
  title: string;
  company: string;
  location: string;
  workMode: string;
  source: string;
  url: string;
  salary: string;
  description: string;
}

const EXEC_TITLE_MISMATCHES = [
  'head of',
  'vice president',
  'vp ',
  'director',
  'chief ',
  'cto',
  'cio',
  'cmo',
  'cfo',
  'principal',
  'staff ',
  'architect',
];

const HEAVY_DOMAIN_MISMATCH_PATTERNS: Array<{ re: RegExp; checkCv: RegExp }> = [
  { re: /\bjava\b/i, checkCv: /\bjava\b/i },
  { re: /\bc#|\.net\b/i, checkCv: /\bc#|\.net\b/i },
  { re: /\bgolang\b|\brust\b|\bc\+\+/i, checkCv: /\bgolang\b|\brust\b|\bc\+\+/i },
  { re: /\bios\b|\bandroid\b/i, checkCv: /\bios\b|\bandroid\b/i },
  { re: /\bsap\b/i, checkCv: /\bsap\b/i },
  { re: /\bdevops\b|\bkubernetes\b/i, checkCv: /\bdevops\b|\bkubernetes\b/i },
  { re: /\bembedded\b|\bfirmware\b|\bsolidity\b/i, checkCv: /\bembedded\b|\bfirmware\b|\bsolidity\b/i },
  {
    re: /\bqa\b|\bquality assurance\b|\bsdet\b|\btester\b|\btest automation\b|\bautomation tester\b|\bplaywright\b|\bselenium\b|\bcypress\b/i,
    checkCv: /\bqa\b|\bquality assurance\b|\bsdet\b|\btester\b|\btest automation\b|\bplaywright\b|\bselenium\b|\bcypress\b/i,
  },
  {
    re: /\bperformance marketing\b|\bpaid ads\b|\bmeta ads\b|\bgoogle ads\b/i,
    checkCv: /\bperformance marketing\b|\bpaid ads\b|\bmeta ads\b|\bgoogle ads\b/i,
  },
  { re: /\bpayroll\b|\baccountant\b|\bksięgow|\btax\b/i, checkCv: /\bpayroll\b|\baccountant\b|\bksięgow|\btax\b/i },
  { re: /\b24\/7\b|\bl2\b|\bsafety operations\b/i, checkCv: /\b24\/7\b|\bl2\b|\bsafety operations\b/i },
  { re: /\bplc\b|\bscada\b|\bautocad\b|\bsolidworks\b|\bmechatron/i, checkCv: /\bplc\b|\bscada\b|\bautocad\b|\bsolidworks\b|\bmechatron/i },
];

const GENERIC_ROLE_FILLERS = new Set([
  'specialist', 'specjalista', 'manager', 'menedżer', 'director', 'dyrektor',
  'coordinator', 'koordynator', 'lead', 'leader', 'senior', 'junior', 'mid',
  'regular', 'expert', 'ekspert', 'engineer', 'inżynier', 'developer', 'programista',
  'assistant', 'asystent', 'associate', 'consultant', 'konsultant', 'intern', 'stażysta',
  'head', 'chief', 'officer', 'administrator', 'admin', 'staff', 'principal',
]);

const BROAD_SEARCH_TOKENS = new Set([
  'operations', 'operacje', 'automation', 'automatyzacja', 'marketing', 'sales',
  'sprzedaż', 'support', 'wsparcie', 'management', 'zarządzanie', 'services', 'usługi',
  'business', 'biznes', 'digital', 'online', 'web', 'website', 'websites', 'tech',
  'technology', 'software', 'data', 'product', 'project', 'design', 'strategy',
]);

const ROLE_SYNONYM_GROUPS: Array<{ triggers: string[]; related: string[] }> = [
  {
    triggers: [
      'cms', 'wordpress', 'webflow', 'wix', 'drupal', 'joomla', 'squarespace',
      'contentful', 'strapi', 'sanity', 'website', 'websites', 'webmaster', 'html', 'css',
    ],
    related: [
      'cms', 'wordpress', 'webflow', 'shopify', 'drupal', 'prestashop', 'magento',
      'webmaster', 'website', 'websites', 'redaktor', 'publishing', 'content',
      'editorial', 'ecommerce', 'e-commerce', 'seo',
    ],
  },
  {
    triggers: [
      'localization', 'localisation', 'lokalizacja', 'lqa', 'translation',
      'translator', 'tłumacz', 'linguist', 'multilingual',
    ],
    related: [
      'localization', 'localisation', 'lokalizacja', 'lqa', 'translation',
      'translator', 'tłumacz', 'linguist', 'content', 'copywriter',
      'proofreading', 'editorial', 'redaktor',
    ],
  },
  {
    triggers: [
      'ecommerce', 'e-commerce', 'shopify', 'woocommerce', 'magento',
      'prestashop', 'allegro', 'baselinker', 'merchandising',
    ],
    related: [
      'ecommerce', 'e-commerce', 'shopify', 'woocommerce', 'wordpress',
      'cms', 'catalog', 'marketplace', 'allegro', 'baselinker',
    ],
  },
  {
    triggers: [
      'automation', 'automations', 'automatyzacja', 'zapier', 'make', 'integromat',
      'n8n', 'airtable', 'notion', 'hubspot', 'salesforce', 'revops', 'nocode', 'no-code',
    ],
    related: [
      'automation', 'automatyzacja', 'zapier', 'make', 'n8n', 'airtable',
      'notion', 'hubspot', 'crm', 'workflow', 'workflows', 'operations',
      'operacyjny', 'backoffice', 'implementation', 'wdrożenia',
    ],
  },
  {
    triggers: [
      'helpdesk', 'onboarding', 'implementation', 'wdrożenia', 'support',
      'zendesk', 'intercom', 'freshdesk',
    ],
    related: [
      'support', 'helpdesk', 'onboarding', 'implementation', 'wdrożenia',
      'zendesk', 'intercom', 'ticketing', 'troubleshooting',
    ],
  },
  {
    triggers: ['qa', 'tester', 'testing', 'testy', 'playwright', 'selenium', 'cypress'],
    related: ['qa', 'tester', 'testing', 'testy', 'playwright', 'selenium', 'cypress', 'quality', 'jira'],
  },
  {
    triggers: ['seo', 'sem', 'copywriter', 'copywriting', 'ga4', 'analytics'],
    related: ['seo', 'content', 'copywriter', 'copywriting', 'editorial', 'cms', 'wordpress', 'ga4', 'analytics'],
  },
  {
    triggers: ['scrum', 'agile', 'jira', 'confluence', 'pmo', 'koordynator', 'coordinator'],
    related: ['pmo', 'scrum', 'agile', 'jira', 'confluence', 'coordinator', 'koordynator', 'operations', 'delivery'],
  },
];

function expandRelatedCvTerms(
  headlineTerms: string[],
  cvTerms: string[],
  candidateText: string
): string[] {
  const known = new Set([...headlineTerms, ...cvTerms]);
  const related = new Set<string>();

  for (const group of ROLE_SYNONYM_GROUPS) {
    if (!group.triggers.some((t) => known.has(t))) continue;
    for (const term of group.related) {
      if (known.has(term)) continue;
      const blockedByDomainMismatch = HEAVY_DOMAIN_MISMATCH_PATTERNS.some(
        (entry) => entry.re.test(` ${term} `) && !entry.checkCv.test(candidateText)
      );
      if (!blockedByDomainMismatch) {
        related.add(term);
      }
    }
  }

  return Array.from(related);
}

function deriveAutoSearchTerms(profile: CandidateProfile): string[] {
  const rawChunks = (profile.headline ?? '')
    .split(/[|/•·,;–—&]+/)
    .map((c) => c.trim().replace(/^[^\p{L}0-9]+|[^\p{L}0-9+#]+$/gu, ''))
    .filter(Boolean);

  const specificSingle: string[] = [];
  const multiWord: string[] = [];
  const broadSingle: string[] = [];

  for (const chunk of rawChunks) {
    const words = chunk.split(/\s+/).filter(Boolean);
    const meaningfulWords = words.filter(
      (w) => !GENERIC_ROLE_FILLERS.has(w.toLowerCase()) && !CV_STOP_WORDS.has(w.toLowerCase())
    );
    if (meaningfulWords.length === 0) continue;

    const cleanPhrase = meaningfulWords.slice(0, 3).join(' ');
    const lower = cleanPhrase.toLowerCase();
    if (meaningfulWords.length === 1) {
      if (lower.length < 2) continue;
      if (BROAD_SEARCH_TOKENS.has(lower)) {
        broadSingle.push(cleanPhrase);
      } else {
        specificSingle.push(cleanPhrase);
      }
    } else {
      multiWord.push(cleanPhrase);
    }
  }

  // Fallback / supplement from top recurring non-generic tokens in CV text
  const cvTokenCounts = new Map<string, number>();
  for (const tok of extractCvTokens(profile.cvText ?? '')) {
    if (tok.length < 3 || GENERIC_ROLE_FILLERS.has(tok) || BROAD_SEARCH_TOKENS.has(tok)) continue;
    cvTokenCounts.set(tok, (cvTokenCounts.get(tok) ?? 0) + 1);
  }
  const topCvTokens = Array.from(cvTokenCounts.entries())
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1])
    .map(([tok]) => tok)
    .slice(0, 6);

  const ordered = [...specificSingle, ...multiWord, ...broadSingle, ...topCvTokens];
  const seen = new Set<string>();
  const result: string[] = [];

  for (const candidate of ordered) {
    const norm = candidate.toLowerCase();
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    result.push(candidate);
    if (result.length >= 3) break;
  }

  return result;
}

function scoreCandidateForProfile(
  item: NormalizedFeedCandidate,
  headlineTerms: string[],
  cvTerms: string[],
  relatedTerms: string[],
  profile: CandidateProfile
): number {
  const titleWords = new Set(extractCvTokens(item.title));
  const bodyWords = new Set(extractCvTokens(`${item.description} ${item.location}`));
  let titleScore = 0;
  let bodyScore = 0;

  for (const term of headlineTerms) {
    if (titleWords.has(term)) titleScore += 15;
    else if (bodyWords.has(term)) bodyScore += 4;
  }
  for (const term of cvTerms) {
    if (titleWords.has(term)) titleScore += 7;
    else if (bodyWords.has(term)) bodyScore += 1.5;
  }
  for (const term of relatedTerms) {
    if (titleWords.has(term)) titleScore += 8;
    else if (bodyWords.has(term)) bodyScore += 2;
  }

  // Cap body-text score so 2,000-char boilerplate HTML doesn't drown out crisp title matches
  let score = titleScore + Math.min(12, bodyScore);

  const titleLower = ` ${item.title.toLowerCase()} `;
  const locationLower = item.location.toLowerCase();
  const headlineLower = profile.headline.toLowerCase();
  const cvLower = profile.cvText.toLowerCase();
  const candidateText = `${headlineLower} ${cvLower}`;

  for (const term of EXEC_TITLE_MISMATCHES) {
    if (titleLower.includes(term) && !headlineLower.includes(term) && !cvLower.includes(term)) {
      score -= 22;
      break;
    }
  }

  if (
    (titleLower.includes(' senior ') || titleLower.includes(' sr.') || titleLower.includes(' lead ')) &&
    !headlineLower.includes('senior') &&
    !headlineLower.includes('lead')
  ) {
    score -= 9;
  }

  for (const entry of HEAVY_DOMAIN_MISMATCH_PATTERNS) {
    if (entry.re.test(titleLower) && !entry.checkCv.test(candidateText)) {
      score -= 24;
      break;
    }
  }

  const candidateInEurope =
    cvLower.includes('poland') ||
    cvLower.includes('polska') ||
    cvLower.includes('europe') ||
    cvLower.includes('eu');

  if (candidateInEurope) {
    if (
      locationLower.includes('us only') ||
      locationLower.includes('usa only') ||
      locationLower.includes('united states only') ||
      locationLower.includes('north america only')
    ) {
      score -= 15;
    } else if (
      locationLower.includes('poland') ||
      locationLower.includes('polska') ||
      locationLower.includes('europe') ||
      locationLower.includes('emea') ||
      locationLower.includes('worldwide')
    ) {
      score += 2;
    }
  }

  const mode = normalizeWorkMode(item.workMode, `${item.location} ${item.description} ${item.title}`);
  if (profile.preferredWorkModes.includes(mode)) {
    score += 2;
  }

  return score;
}

function extractNextRscOffers(html: string): Array<Record<string, unknown>> {
  const chunks = html.match(/self\.__next_f\.push\(\[1,"([\s\S]*?)"\]\)<\/script>/g) ?? [];
  const collected: Array<Record<string, unknown>> = [];
  for (const chunk of chunks) {
    if (!chunk.includes('multilocation')) continue;
    const inner = chunk
      .replace(/^self\.__next_f\.push\(\[1,"/, '')
      .replace(/"\]\)<\/script>$/, '');
    try {
      const unescaped = JSON.parse(`"${inner}"`) as string;
      let searchFrom = 0;
      while (searchFrom < unescaped.length) {
        const idx = unescaped.indexOf('[{"applyUrl"', searchFrom);
        if (idx === -1) break;
        let depth = 0;
        let end = idx;
        for (let i = idx; i < unescaped.length; i += 1) {
          const ch = unescaped[i];
          if (ch === '[') depth += 1;
          else if (ch === ']') {
            depth -= 1;
            if (depth === 0) {
              end = i + 1;
              break;
            }
          }
        }
        if (end > idx) {
          const arr = JSON.parse(unescaped.slice(idx, end)) as Array<Record<string, unknown>>;
          if (Array.isArray(arr)) collected.push(...arr);
        }
        searchFrom = end > idx ? end : idx + 1;
      }
    } catch {
      // Ignore malformed RSC chunk
    }
  }
  return collected;
}

function mapNextRscBoardOffers(
  rawOffers: Array<Record<string, unknown>>,
  sourceName: string,
  offerUrlPrefix: string,
  qTokens: string[]
): NormalizedFeedCandidate[] {
  const seenSlugs = new Set<string>();
  const uniqueOffers = rawOffers.filter((j) => {
    const slug = String(j.slug ?? '').trim();
    if (!slug || seenSlugs.has(slug)) return false;
    seenSlugs.add(slug);
    return true;
  });

  const filtered =
    qTokens.length > 0
      ? uniqueOffers.filter((j) => {
          const skills = Array.isArray(j.requiredSkills) ? j.requiredSkills.join(' ') : '';
          const hay = `${j.title ?? ''} ${j.companyName ?? ''} ${skills} ${j.city ?? ''} ${j.body ?? ''}`.toLowerCase();
          return qTokens.some((tok) => hay.includes(tok));
        })
      : uniqueOffers;

  return filtered
    .map((j) => {
      const slug = String(j.slug ?? '').trim();
      const city = String(j.city ?? '').trim();
      const workplace = String(j.workplaceType ?? '').toLowerCase();
      const workMode =
        workplace === 'remote'
          ? 'zdalnie'
          : workplace === 'hybrid'
          ? 'hybrydowo'
          : workplace === 'office'
          ? 'stacjonarnie'
          : 'nieokreślony';

      const reqSkills = Array.isArray(j.requiredSkills) ? j.requiredSkills.map(String).filter(Boolean) : [];
      const niceSkills = Array.isArray(j.niceToHaveSkills) ? j.niceToHaveSkills.map(String).filter(Boolean) : [];
      const empTypes = Array.isArray(j.employmentTypes)
        ? (j.employmentTypes as Array<{
            from?: number | null;
            to?: number | null;
            currency?: string;
            currencySource?: string;
            type?: string;
            unit?: string;
          }>)
        : [];
      const contractTypes = Array.from(
        new Set(empTypes.map((e) => String(e.type ?? '').trim().toLowerCase()).filter(Boolean))
      );
      const salaried =
        empTypes.find(
          (e) => e.from && e.to && (e.currencySource === 'original' || e.currency === 'PLN')
        ) ?? empTypes.find((e) => e.from && e.to);
      const contractLabel =
        contractTypes.length > 0 ? contractTypes.join(' / ') : salaried?.type ?? '';
      const salaryStr = salaried
        ? `${salaried.from}–${salaried.to} ${salaried.currency ?? 'PLN'} (${contractLabel}${
            salaried.unit ? `/${salaried.unit}` : '/month'
          })`
        : '';

      const descParts = [
        j.experienceLevel ? `Level: ${String(j.experienceLevel)}` : '',
        contractTypes.length ? `Contracts: ${contractTypes.join(', ')}` : '',
        reqSkills.length ? `Skills: ${reqSkills.join(', ')}` : '',
        niceSkills.length ? `Nice to have: ${niceSkills.join(', ')}` : '',
        stripHtmlTags(String(j.body ?? '')),
      ].filter(Boolean);

      return {
        title: String(j.title ?? '').trim(),
        company: String(j.companyName ?? '').trim(),
        location:
          workplace === 'remote'
            ? city
              ? `${city} / Remote`
              : 'Remote (Poland)'
            : city || 'Poland',
        workMode,
        source: sourceName,
        url: slug ? `${offerUrlPrefix}${slug}` : '',
        salary: salaryStr,
        description: descParts.join(' · ').slice(0, 2200),
      };
    })
    .filter((item) => item.title && item.company && item.url);
}

async function fetchDevItJobsBoard(params: {
  apiUrl: string;
  offerUrlPrefix: string;
  sourceName: string;
  defaultCurrency: string;
  defaultCountry: string;
  qTokens: string[];
}): Promise<NormalizedFeedCandidate[]> {
  const response = await fetch(params.apiUrl, {
    headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0 (compatible; JobSeeker/1.0)' },
    signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) {
    throw new Error(`${params.sourceName} API returned HTTP ${response.status}`);
  }
  const raw = (await response.json()) as Array<Record<string, unknown>>;
  const active = Array.isArray(raw) ? raw.filter((j) => !j.isPaused) : [];

  const filtered =
    params.qTokens.length > 0
      ? active.filter((j) => {
          const techs = Array.isArray(j.technologies) ? j.technologies.join(' ') : '';
          const tags = Array.isArray(j.filterTags) ? j.filterTags.join(' ') : '';
          const hay = `${j.name ?? ''} ${j.company ?? ''} ${techs} ${tags} ${j.metaCategory ?? ''} ${j.actualCity ?? ''}`.toLowerCase();
          return params.qTokens.some((tok) => hay.includes(tok));
        })
      : active;

  return filtered
    .map((j) => {
      const workplace = String(j.workplace ?? '').toLowerCase();
      const workMode =
        workplace === 'remote'
          ? 'zdalnie'
          : workplace === 'hybrid'
          ? 'hybrydowo'
          : 'stacjonarnie';
      const city = String(j.actualCity ?? j.cityCategory ?? '').trim();
      const sFrom = Number(j.annualSalaryFrom) || 0;
      const sTo = Number(j.annualSalaryTo) || 0;
      const salary = sFrom > 0 && sTo > 0 ? `${sFrom}–${sTo} ${params.defaultCurrency}/yr` : '';
      const techs = Array.isArray(j.technologies) ? j.technologies.map(String).filter(Boolean) : [];
      const tags = Array.isArray(j.filterTags) ? j.filterTags.map(String).filter(Boolean) : [];

      return {
        title: String(j.name ?? '').trim(),
        company: String(j.company ?? '').trim(),
        location:
          workplace === 'remote'
            ? city
              ? `${city} / Remote`
              : `Remote (${params.defaultCountry})`
            : city || params.defaultCountry,
        workMode,
        source: params.sourceName,
        url: j.jobUrl ? `${params.offerUrlPrefix}${String(j.jobUrl).trim()}` : '',
        salary,
        description: [
          j.expLevel ? `Level: ${String(j.expLevel)}` : '',
          j.metaCategory ? `Category: ${String(j.metaCategory)}` : '',
          techs.length ? `Skills: ${techs.join(', ')}` : '',
          tags.length ? `Tags: ${tags.join(', ')}` : '',
        ]
          .filter(Boolean)
          .join(' · ')
          .slice(0, 2200),
      };
    })
    .filter((item) => item.title && item.company && item.url);
}

interface ExistingHashSets {
  urlHashes: Set<string>;
  fingerprintHashes: Set<string>;
  titleCompanyHashes: Set<string>;
}

function parseExistingHashes(raw: unknown): ExistingHashSets | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const toSet = (val: unknown) =>
    new Set(Array.isArray(val) ? val.map(String).filter(Boolean) : []);
  return {
    urlHashes: toSet(obj.urlHashes),
    fingerprintHashes: toSet(obj.fingerprintHashes),
    titleCompanyHashes: toSet(obj.titleCompanyHashes),
  };
}

function buildPreparedOffer(item: {
  title: string;
  company: string;
  location?: string;
  workMode?: string;
  source?: string;
  url?: string;
  description?: string;
  salary?: string;
}) {
  const cleanTitle = item.title.trim();
  const cleanCompany = item.company.trim();
  const cleanDesc = (item.description ?? '').trim();
  const cleanLocation = (item.location ?? '').trim() || 'Unspecified';
  const workMode = normalizeWorkMode(item.workMode, `${cleanLocation} ${cleanDesc}`);
  const hashes = computeOfferHashes({
    title: cleanTitle,
    company: cleanCompany,
    url: item.url ?? '',
    description: cleanDesc,
  });
  return {
    title: cleanTitle,
    company: cleanCompany,
    location: cleanLocation,
    workMode,
    source: (item.source ?? '').trim() || 'Manual',
    url: (item.url ?? '').trim(),
    canonicalUrl: hashes.canonicalUrl,
    urlHash: hashes.urlHash,
    fingerprintHash: hashes.fingerprintHash,
    titleCompanyHash: hashes.titleCompanyHash,
    description: cleanDesc,
    salary: (item.salary ?? '').trim(),
  };
}

function detectCandidateHomeCity(profile: CandidateProfile): string {
  const cvText = profile.cvText ?? '';
  const locMatch = cvText.match(/location[^:\n]*:\s*([^\n,(/]+)/i);
  if (locMatch?.[1]) {
    const cityNorm = normalizeText(locMatch[1]);
    if (cityNorm && cityNorm !== 'poland' && cityNorm !== 'polska' && cityNorm !== 'remote') {
      return cityNorm;
    }
  }
  const cvNorm = normalizeText(`${cvText} ${profile.headline ?? ''}`);
  if (cvNorm.includes('bialystok')) return 'bialystok';
  return '';
}

function isLocationDisallowedByWorkMode(
  item: { workMode?: string; location?: string; title?: string; description?: string },
  homeCity: string
): boolean {
  const resolvedMode = normalizeWorkMode(
    item.workMode,
    `${item.location ?? ''} ${item.description ?? ''} ${item.title ?? ''}`
  );
  const locNorm = normalizeText(`${item.location ?? ''} ${item.title ?? ''}`);

  if (resolvedMode === 'stacjonarnie') {
    if (!homeCity) return false;
    return !locNorm.includes(homeCity);
  }

  if (resolvedMode === 'hybrydowo') {
    // Hybrid work is allowed only in Warszawa / Warsaw
    return !locNorm.includes('warszaw') && !locNorm.includes('warsaw');
  }

  return false;
}

const EXPLICIT_B2B_ONLY_RE =
  /\b(tylko|wyłącznie|jedynie)\s*(na\s*)?(kontrakt\s*|umow[aęy]\s*)?(b2b|jdg)\b|\b(b2b|jdg)\s*(only|exclusively|wyłącznie|tylko)\b|\b(brak|nie\s+oferujemy|bez)\s+(uop|umow[yę]\s+o\s+prac[ęe]|etatu)\b|(?<!nie\s+)\b(wymagana|konieczna|wymagamy)\s+(własna\s+|własnej\s+)?(działalnoś|jdg)\b/i;

const NON_B2B_CONTRACT_RE =
  /\buop\b|umow[aęy]\s+o\s+prac[ęe]|contract\s+of\s+employment|employment\s+contract|\bpermanent\b|\bfull[-\s]?time\s+employment\b|\buz\b|umow[aęy]\s+zleceni[ea]|mandate[_\s-]?contract|civil[_\s-]?law|\bzlecenie\b|umow[aęy]\s+o\s+dzieło|specific[-\s]?task|\binternship\b|\bstaż\b|współprac[ay]\s+etatow|na\s+etat\b|\b(?:uop|uz|uod)\s*[/,|]\s*b2b\b|\bb2b\s*[/,|]\s*(?:uop|uz|uod)\b/i;

const B2B_SIGNAL_RE =
  /\bb2b\b|business[-\s]?to[-\s]?business|\bjdg\b|jednoosobow[aąe]\w*\s+działalnoś|własn[aąe]\s+działalnoś|faktur[aęy]\s+vat|wystawian\w+\s+faktur|(?:kontrakt|umow[aęy])\s+b2b|\b(?:netto|net)\s*\+\s*vat\b/i;

function isB2bOnlyOffer(item: { salary?: string; title?: string; description?: string }): boolean {
  const combined = `${item.salary ?? ''} ${item.title ?? ''} ${item.description ?? ''}`;
  if (!combined.trim()) return false;
  if (EXPLICIT_B2B_ONLY_RE.test(combined)) return true;
  if (NON_B2B_CONTRACT_RE.test(combined)) return false;
  return B2B_SIGNAL_RE.test(combined);
}

function selectRankedFreshCandidates(params: {
  items: NormalizedFeedCandidate[];
  profile: CandidateProfile;
  query: string;
  limit: number;
  existingHashes?: ExistingHashSets;
  isMultiFeed?: boolean;
  excludeB2bOnly?: boolean;
}): NormalizedFeedCandidate[] {
  const existing = params.existingHashes ?? getExistingHashSets();
  const homeCity = detectCandidateHomeCity(params.profile);
  const seenUrl = new Set<string>();
  const seenTitleCompany = new Set<string>();

  const freshUnique: NormalizedFeedCandidate[] = [];
  for (const item of params.items) {
    if (isLocationDisallowedByWorkMode(item, homeCity)) {
      continue;
    }
    if (params.excludeB2bOnly && isB2bOnlyOffer(item)) {
      continue;
    }
    const hashes = computeOfferHashes({
      title: item.title,
      company: item.company,
      url: item.url,
      description: item.description,
    });

    if (hashes.urlHash && (existing.urlHashes.has(hashes.urlHash) || seenUrl.has(hashes.urlHash))) {
      continue;
    }
    if (existing.fingerprintHashes.has(hashes.fingerprintHash)) {
      continue;
    }
    if (
      existing.titleCompanyHashes.has(hashes.titleCompanyHash) ||
      seenTitleCompany.has(hashes.titleCompanyHash)
    ) {
      continue;
    }

    if (hashes.urlHash) seenUrl.add(hashes.urlHash);
    seenTitleCompany.add(hashes.titleCompanyHash);
    freshUnique.push(item);
  }

  const headlineTerms = Array.from(new Set(extractCvTokens(params.profile.headline)));
  const cvTerms = Array.from(new Set(extractCvTokens(params.profile.cvText))).filter(
    (t) => !headlineTerms.includes(t)
  );
  const candidateText = `${params.profile.headline} ${params.profile.cvText}`.toLowerCase();
  const relatedTerms = expandRelatedCvTerms(headlineTerms, cvTerms, candidateText);

  const ranked = freshUnique
    .map((item) => ({
      item,
      cvScore: scoreCandidateForProfile(item, headlineTerms, cvTerms, relatedTerms, params.profile),
    }))
    .sort((a, b) => b.cvScore - a.cvScore);

  const hasExplicitQuery = params.query.trim().length > 0;
  const hasCvSignal = headlineTerms.length > 0 || cvTerms.length > 0;
  const relevant =
    hasExplicitQuery || !hasCvSignal
      ? ranked
      : ranked.filter((r) => r.cvScore >= 6);

  const chosen = relevant;
  const maxPerSource = params.isMultiFeed
    ? Math.max(3, Math.floor(params.limit / 6))
    : Math.max(5, Math.ceil(params.limit * 0.35));
  const picked: NormalizedFeedCandidate[] = [];
  const overflow: NormalizedFeedCandidate[] = [];
  const countBySource = new Map<string, number>();

  for (const entry of chosen) {
    const src = entry.item.source;
    const count = countBySource.get(src) ?? 0;
    if (count < maxPerSource) {
      countBySource.set(src, count + 1);
      picked.push(entry.item);
      if (picked.length >= params.limit) break;
    } else {
      overflow.push(entry.item);
    }
  }

  for (const item of overflow) {
    if (picked.length >= params.limit) break;
    picked.push(item);
  }

  return picked;
}

async function fetchSingleFeedRaw(
  feed: Exclude<PublicFeedKey, 'all' | 'poland'>,
  query: string,
  autoSearchTerms: string[] = []
): Promise<NormalizedFeedCandidate[]> {
  let normalizedItems: NormalizedFeedCandidate[] = [];
  const qTokens = tokenizeQuery(query);

  if (feed === 'solidjobs') {
    const divisions = ['IT', 'Marketing', 'Sales', 'HR', 'Finances', 'Engineering', 'Logistics', 'Other'];
    const responses = await Promise.allSettled(
      divisions.map((div) =>
        fetch(`https://solid.jobs/public-api/offers/${div}?campaign=jobseeker`, {
          headers: { Accept: 'application/json', 'User-Agent': 'JobSeeker/1.0' },
          signal: AbortSignal.timeout(12000),
        }).then((r) => (r.ok ? (r.json() as Promise<{ jobs?: Array<Record<string, unknown>> }>) : { jobs: [] }))
      )
    );

    const seenKeys = new Set<string>();
    const allJobs: Array<Record<string, unknown>> = [];
    for (const res of responses) {
      if (res.status !== 'fulfilled' || !Array.isArray(res.value?.jobs)) continue;
      for (const job of res.value.jobs) {
        const key = String(job.jobOfferKey ?? job.url ?? '').trim();
        if (!key || seenKeys.has(key)) continue;
        seenKeys.add(key);
        allJobs.push(job);
      }
    }

    const filtered =
      qTokens.length > 0
        ? allJobs.filter((j) => {
            const skills = Array.isArray(j.skills)
              ? (j.skills as Array<{ name?: string }>).map((s) => s.name ?? '').join(' ')
              : '';
            const locs = Array.isArray(j.locations) ? j.locations.join(' ') : '';
            const hay = `${j.title ?? ''} ${j.company ?? ''} ${j.division ?? ''} ${j.category ?? ''} ${skills} ${locs} ${j.description ?? ''}`.toLowerCase();
            return qTokens.some((tok) => hay.includes(tok));
          })
        : allJobs;

    normalizedItems = filtered
      .map((j) => {
        const locs = Array.isArray(j.locations) ? j.locations.map(String).filter(Boolean) : [];
        const isRemote = Boolean(j.isRemote);
        const isHybrid = Boolean(j.isHybrid);
        const workMode = isRemote ? 'zdalnie' : isHybrid ? 'hybrydowo' : 'stacjonarnie';
        const sal = j.salary as {
          from?: number;
          to?: number;
          currency?: string;
          period?: string;
          employmentType?: string;
        } | undefined;
        const salaryStr =
          sal?.from && sal?.to
            ? `${sal.from}–${sal.to} ${sal.currency ?? 'PLN'} (${sal.employmentType ?? ''}${
                sal.period ? `/${sal.period}` : ''
              })`
            : '';
        const skills = Array.isArray(j.skills)
          ? (j.skills as Array<{ name?: string }>).map((s) => s.name).filter(Boolean)
          : [];
        const langs = Array.isArray(j.languages)
          ? (j.languages as Array<{ name?: string; level?: string }>)
              .map((l) => [l.name, l.level].filter(Boolean).join(' '))
              .filter(Boolean)
          : [];
        const rawUrl = String(j.url ?? '').trim();
        const cleanUrl = rawUrl.endsWith('/jobseeker') ? rawUrl.slice(0, -10) : rawUrl;

        const descParts = [
          j.division ? `Division: ${String(j.division)}` : '',
          j.experienceLevel ? `Level: ${String(j.experienceLevel)}` : '',
          sal?.employmentType ? `Contract: ${String(sal.employmentType)}` : '',
          skills.length ? `Skills: ${skills.join(', ')}` : '',
          langs.length ? `Languages: ${langs.join(', ')}` : '',
          stripHtmlTags(String(j.description ?? '')),
        ].filter(Boolean);

        return {
          title: String(j.title ?? '').trim(),
          company: String(j.company ?? '').trim(),
          location: isRemote
            ? locs.length
              ? `${locs.join(', ')} / Remote`
              : 'Remote (Poland)'
            : locs.join(', ') || 'Poland',
          workMode,
          source: 'Solid.jobs',
          url: cleanUrl,
          salary: salaryStr,
          description: descParts.join(' · ').slice(0, 2200),
        };
      })
      .filter((item) => item.title && item.company && item.url);
  } else if (feed === 'olx') {
    const urls = [
      'https://www.olx.pl/praca/bialystok/',
      'https://www.olx.pl/praca/bialystok/?page=2',
      'https://www.olx.pl/praca/bialystok/?page=3',
      'https://www.olx.pl/praca/',
      'https://www.olx.pl/praca/informatyka/',
      'https://www.olx.pl/praca/informatyka/?page=2',
      'https://www.olx.pl/praca/marketing-pr/',
      'https://www.olx.pl/praca/marketing-pr/?page=2',
      'https://www.olx.pl/praca/administracja-biurowa/',
      'https://www.olx.pl/praca/administracja-biurowa/?page=2',
      'https://www.olx.pl/praca/obsluga-klienta/',
    ];
    const olxSearchTerms = query.trim() ? [query.trim()] : autoSearchTerms.slice(0, 3);
    for (const term of olxSearchTerms) {
      const slug = term
        .trim()
        .toLowerCase()
        .replace(/\s+/g, '-')
        .replace(/[^a-z0-9ąćęłńóśźż-]/g, '');
      if (slug) {
        urls.unshift(`https://www.olx.pl/praca/q-${encodeURIComponent(slug)}/`);
        if (query.trim()) {
          urls.unshift(`https://www.olx.pl/praca/q-${encodeURIComponent(slug)}/?page=2`);
        }
      }
    }

    const pages = await Promise.allSettled(
      urls.map((u) =>
        fetch(u, {
          headers: { 'User-Agent': 'Mozilla/5.0 (compatible; JobSeeker/1.0)' },
          signal: AbortSignal.timeout(12000),
        }).then((r) => (r.ok ? r.text() : ''))
      )
    );

    const seenAdIds = new Set<string>();
    const rawAds: Array<Record<string, unknown>> = [];
    for (const p of pages) {
      if (p.status !== 'fulfilled' || !p.value) continue;
      const m =
        p.value.match(/window\.__PRERENDERED_STATE__\s*=\s*"([\s\S]*?)";\s*(?:window\.|<\/script>)/) ??
        p.value.match(/window\.__PRERENDERED_STATE__\s*=\s*"([\s\S]*?)";/);
      if (!m?.[1]) continue;
      try {
        const stateStr = JSON.parse(`"${m[1]}"`) as string;
        const parsed = JSON.parse(stateStr) as {
          listing?: { listing?: { ads?: Array<Record<string, unknown>> } };
        };
        const ads = parsed?.listing?.listing?.ads ?? [];
        for (const ad of ads) {
          const adKey = String(ad.id ?? ad.url ?? '').trim();
          if (!adKey || seenAdIds.has(adKey)) continue;
          seenAdIds.add(adKey);
          rawAds.push(ad);
        }
      } catch {
        // Ignore malformed OLX state
      }
    }

    const filtered =
      qTokens.length > 0
        ? rawAds.filter((ad) => {
            const locObj = ad.location as { cityName?: string; regionName?: string } | undefined;
            const hay = `${ad.title ?? ''} ${locObj?.cityName ?? ''} ${stripHtmlTags(
              String(ad.description ?? '')
            )}`.toLowerCase();
            return qTokens.some((tok) => hay.includes(tok));
          })
        : rawAds;

    normalizedItems = filtered
      .map((ad) => {
        const userObj = ad.user as { company_name?: string; name?: string } | undefined;
        const company =
          String(userObj?.company_name || userObj?.name || '').trim() || 'Pracodawca OLX';
        const locObj = ad.location as { cityName?: string; regionName?: string } | undefined;
        const locStr = [locObj?.cityName, locObj?.regionName].filter(Boolean).join(', ') || 'Poland';
        const salObj = ad.salary as { from?: number; to?: number; currencyCode?: string } | undefined;
        const salary =
          salObj?.from && salObj?.to
            ? `${salObj.from}–${salObj.to} ${salObj.currencyCode ?? 'PLN'}`
            : salObj?.from
            ? `od ${salObj.from} ${salObj.currencyCode ?? 'PLN'}`
            : '';
        const paramsList = Array.isArray(ad.params)
          ? (ad.params as Array<{ name?: string; value?: string }>)
              .map((pr) => (pr.name && pr.value ? `${pr.name}: ${pr.value}` : ''))
              .filter(Boolean)
          : [];
        const cleanDesc = stripHtmlTags(String(ad.description ?? ''));
        const modeHay = `${ad.title ?? ''} ${paramsList.join(' ')} ${cleanDesc}`.toLowerCase();
        const workMode =
          modeHay.includes('zdaln') || modeHay.includes('remote') || modeHay.includes('home office')
            ? 'zdalnie'
            : modeHay.includes('hybryd')
            ? 'hybrydowo'
            : 'stacjonarnie';

        return {
          title: String(ad.title ?? '').trim(),
          company,
          location: locStr,
          workMode,
          source: 'OLX Praca',
          url: String(ad.url ?? '').trim(),
          salary,
          description: [paramsList.join(' · '), cleanDesc].filter(Boolean).join(' · ').slice(0, 2200),
        };
      })
      .filter((item) => item.title && item.company && item.url);
  } else if (feed === 'pracapl') {
    const pageUrls = [
      'https://www.praca.pl/oferty-pracy.html',
      'https://www.praca.pl/oferty-pracy_2.html',
      'https://www.praca.pl/oferty-pracy_3.html',
      'https://www.praca.pl/oferty-pracy_4.html',
      'https://www.praca.pl/oferty-pracy_5.html',
      'https://www.praca.pl/oferty-pracy_6.html',
    ];
    const pages = await Promise.allSettled(
      pageUrls.map((u) =>
        fetch(u, {
          headers: { 'User-Agent': 'Mozilla/5.0 (compatible; JobSeeker/1.0)' },
          signal: AbortSignal.timeout(12000),
        }).then((r) => (r.ok ? r.text() : ''))
      )
    );

    const seenUrls = new Set<string>();
    const parsed: NormalizedFeedCandidate[] = [];
    for (const p of pages) {
      if (p.status !== 'fulfilled' || !p.value) continue;
      const chunks = p.value.split('<li class="listing-v2__item').slice(1);
      for (const chunk of chunks) {
        const titleMatch = chunk.match(
          /<a\s+class="listing-v2__title"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i
        );
        if (!titleMatch) continue;
        const jobUrl = titleMatch[1].trim();
        const title = stripHtmlTags(titleMatch[2]);
        if (!jobUrl || !title || seenUrls.has(jobUrl)) continue;
        seenUrls.add(jobUrl);

        const companyMatch = chunk.match(
          /<a\s+class="listing-v2__employer"[^>]*>([\s\S]*?)<\/a>/i
        );
        const company = companyMatch ? stripHtmlTags(companyMatch[1]) : 'Pracodawca Praca.pl';

        const locTitleMatch = chunk.match(
          /class="listing-v2__location"[^>]*title="([^"]+)"/i
        );
        const locInnerMatch = chunk.match(
          /<span\s+class="listing-v2__location"[^>]*>([\s\S]*?)<\/span>/i
        );
        const location = stripHtmlTags(locTitleMatch?.[1] || locInnerMatch?.[1] || 'Poland') || 'Poland';

        const salaryMatch = chunk.match(
          /listing-v2__tag--salary[\s\S]*?listing-v2__tag-text[^>]*>([\s\S]*?)<\/span>/i
        );
        const salary = salaryMatch ? stripHtmlTags(salaryMatch[1]) : '';

        const modeMatch = chunk.match(
          /listing-v2__tag--mode[\s\S]*?listing-v2__tag-text[^>]*>([\s\S]*?)<\/span>/i
        );
        const modeText = modeMatch ? stripHtmlTags(modeMatch[1]) : '';

        const neutralMatches = Array.from(
          chunk.matchAll(/listing-v2__tag--neutral[\s\S]*?listing-v2__tag-text[^>]*>([\s\S]*?)<\/span>/gi)
        ).map((m) => stripHtmlTags(m[1]));

        const modeLower = `${modeText} ${title}`.toLowerCase();
        const workMode = modeLower.includes('zdaln')
          ? 'zdalnie'
          : modeLower.includes('hybryd')
          ? 'hybrydowo'
          : 'stacjonarnie';

        const descParts = [
          modeText ? `Work mode: ${modeText}` : '',
          neutralMatches.length ? neutralMatches.join(' · ') : '',
          `Location: ${location}`,
        ].filter(Boolean);

        parsed.push({
          title,
          company,
          location,
          workMode,
          source: 'Praca.pl',
          url: jobUrl,
          salary,
          description: descParts.join(' · '),
        });
      }
    }

    normalizedItems =
      qTokens.length > 0
        ? parsed.filter((item) => {
            const hay = `${item.title} ${item.company} ${item.location} ${item.description}`.toLowerCase();
            return qTokens.some((tok) => hay.includes(tok));
          })
        : parsed;
  } else if (feed === 'aplikuj') {
    const pageDefs: Array<{ url: string; assumedRemote: boolean }> = [
      { url: 'https://www.aplikuj.pl/praca/praca-zdalna', assumedRemote: true },
      { url: 'https://www.aplikuj.pl/praca/praca-zdalna/strona-2', assumedRemote: true },
      { url: 'https://www.aplikuj.pl/praca/praca-zdalna/strona-3', assumedRemote: true },
      { url: 'https://www.aplikuj.pl/praca/bialystok', assumedRemote: false },
      { url: 'https://www.aplikuj.pl/praca/bialystok/strona-2', assumedRemote: false },
      { url: 'https://www.aplikuj.pl/praca/warszawa', assumedRemote: false },
      { url: 'https://www.aplikuj.pl/praca/warszawa/strona-2', assumedRemote: false },
    ];
    const pages = await Promise.allSettled(
      pageDefs.map((def) =>
        fetch(def.url, {
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            'Accept-Language': 'pl-PL,pl;q=0.9,en;q=0.8',
          },
          signal: AbortSignal.timeout(12000),
        }).then(async (r) => ({ html: r.ok ? await r.text() : '', assumedRemote: def.assumedRemote }))
      )
    );

    const seenUrls = new Set<string>();
    const parsed: NormalizedFeedCandidate[] = [];
    for (const p of pages) {
      if (p.status !== 'fulfilled' || !p.value.html) continue;
      const { html, assumedRemote } = p.value;
      const chunks = html.split('<div class="offer-card-main-wrapper">').slice(1);
      for (const chunk of chunks) {
        const titleMatch = chunk.match(
          /<a\s+href="(https:\/\/www\.aplikuj\.pl\/oferta\/[^"]+)"[^>]*class="offer-title[^"]*"[^>]*>([\s\S]*?)<\/a>/i
        );
        if (!titleMatch) continue;
        const jobUrl = titleMatch[1].trim();
        const title = stripHtmlTags(titleMatch[2]);
        if (!jobUrl || !title || seenUrls.has(jobUrl)) continue;
        seenUrls.add(jobUrl);

        const companyMatch = chunk.match(
          /<div class="text-sm flex items-center">([\s\S]*?)<\/div>/i
        );
        const company = companyMatch ? stripHtmlTags(companyMatch[1]) || 'Pracodawca Aplikuj.pl' : 'Pracodawca Aplikuj.pl';

        const salaryMatch = chunk.match(
          /offer-card-labels-list-item--salary">([\s\S]*?)<\/li>/i
        );
        const salary = salaryMatch ? stripHtmlTags(salaryMatch[1]) : '';

        const locMatch = chunk.match(
          /offer-card-labels-list-item--workPlace">([\s\S]*?)<\/li>/i
        );
        const locationRaw = locMatch ? stripHtmlTags(locMatch[1]) : 'Poland';

        const empMatch = chunk.match(
          /offer-card-labels-list-item--employmentType">([\s\S]*?)<\/li>/i
        );
        const employmentType = empMatch ? stripHtmlTags(empMatch[1]) : '';

        const hasHybridBadge =
          chunk.includes('offer-card-labels-list-item--hybridWork') ||
          title.toLowerCase().includes('hybryd');
        const hasRemoteBadge =
          chunk.includes('offer-card-labels-list-item--remoteWork') ||
          assumedRemote ||
          /\bzdaln[ae]\b/i.test(title);

        const workMode = hasHybridBadge
          ? 'hybrydowo'
          : hasRemoteBadge
          ? 'zdalnie'
          : 'stacjonarnie';

        const modeLabel =
          workMode === 'zdalnie'
            ? 'Praca zdalna'
            : workMode === 'hybrydowo'
            ? 'Praca hybrydowa'
            : 'Praca stacjonarna';

        const descParts = [
          modeLabel,
          employmentType ? `Umowa: ${employmentType}` : '',
          `Location: ${locationRaw}`,
        ].filter(Boolean);

        parsed.push({
          title,
          company,
          location:
            workMode === 'zdalnie' && !locationRaw.toLowerCase().includes('zdaln') && !locationRaw.toLowerCase().includes('remote')
              ? `${locationRaw} / Remote`
              : locationRaw,
          workMode,
          source: 'Aplikuj.pl',
          url: jobUrl,
          salary,
          description: descParts.join(' · '),
        });
      }
    }

    normalizedItems =
      qTokens.length > 0
        ? parsed.filter((item) => {
            const hay = `${item.title} ${item.company} ${item.location} ${item.description}`.toLowerCase();
            return qTokens.some((tok) => hay.includes(tok));
          })
        : parsed;
  } else if (feed === 'linkedin_pl') {
    const liQueries: Array<{ url: string; workMode: string; locSuffix: string }> = [];
    if (query.trim()) {
      liQueries.push(
        {
          url: `https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search?keywords=${encodeURIComponent(query)}&location=Poland&f_WT=2&start=0`,
          workMode: 'zdalnie',
          locSuffix: 'Remote (Poland)',
        },
        {
          url: `https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search?keywords=${encodeURIComponent(query)}&location=Warsaw%2C%20Poland&f_WT=3&start=0`,
          workMode: 'hybrydowo',
          locSuffix: 'Warsaw (Hybrid)',
        },
        {
          url: `https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search?keywords=${encodeURIComponent(query)}&location=Bia%C5%82ystok%2C%20Poland&start=0`,
          workMode: 'stacjonarnie',
          locSuffix: 'Białystok, Poland',
        }
      );
    } else if (autoSearchTerms.length > 0) {
      for (const term of autoSearchTerms.slice(0, 2)) {
        liQueries.push(
          {
            url: `https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search?keywords=${encodeURIComponent(term)}&location=Poland&f_WT=2&start=0`,
            workMode: 'zdalnie',
            locSuffix: 'Remote (Poland)',
          },
          {
            url: `https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search?keywords=${encodeURIComponent(term)}&location=Warsaw%2C%20Poland&f_WT=3&start=0`,
            workMode: 'hybrydowo',
            locSuffix: 'Warsaw (Hybrid)',
          }
        );
      }
      liQueries.push({
        url: `https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search?keywords=&location=Bia%C5%82ystok%2C%20Poland&start=0`,
        workMode: 'stacjonarnie',
        locSuffix: 'Białystok, Poland',
      });
    } else {
      liQueries.push(
        {
          url: `https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search?keywords=&location=Poland&f_WT=2&start=0`,
          workMode: 'zdalnie',
          locSuffix: 'Remote (Poland)',
        },
        {
          url: `https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search?keywords=&location=Warsaw%2C%20Poland&f_WT=3&start=0`,
          workMode: 'hybrydowo',
          locSuffix: 'Warsaw (Hybrid)',
        },
        {
          url: `https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search?keywords=&location=Bia%C5%82ystok%2C%20Poland&start=0`,
          workMode: 'stacjonarnie',
          locSuffix: 'Białystok, Poland',
        }
      );
    }

    const seenUrls = new Set<string>();
    const parsed: NormalizedFeedCandidate[] = [];
    let rateLimitedHits = 0;

    // Fetch sequentially with a small delay to minimize LinkedIn guest 429 rate-limiting
    for (let i = 0; i < liQueries.length; i += 1) {
      const def = liQueries[i];
      if (i > 0) {
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
      let html = '';
      try {
        const res = await fetch(def.url, {
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            'Accept-Language': 'pl-PL,pl;q=0.9,en;q=0.8',
          },
          signal: AbortSignal.timeout(10000),
        });
        if (res.status === 429) {
          rateLimitedHits += 1;
          continue;
        }
        if (res.ok) {
          html = await res.text();
        }
      } catch {
        continue;
      }
      if (!html) continue;

      const cards = html.split(/<li>/).slice(1);
      for (const card of cards) {
        const linkMatch = card.match(
          /<a[^>]*class="[^"]*base-card__full-link[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i
        );
        if (!linkMatch) continue;
        const cleanUrl = linkMatch[1].replace(/&amp;/g, '&').split('?')[0].trim();
        if (!cleanUrl || seenUrls.has(cleanUrl)) continue;
        seenUrls.add(cleanUrl);

        const titleMatch = card.match(/<h3[^>]*base-search-card__title[^>]*>([\s\S]*?)<\/h3>/i);
        const title = stripHtmlTags(titleMatch?.[1] ?? linkMatch[2]);
        if (!title) continue;

        const compMatch = card.match(/<h4[^>]*base-search-card__subtitle[^>]*>([\s\S]*?)<\/h4>/i);
        const company = stripHtmlTags(compMatch?.[1] ?? '') || 'LinkedIn Employer';

        const locMatch = card.match(/<span[^>]*job-search-card__location[^>]*>([\s\S]*?)<\/span>/i);
        const rawLoc = stripHtmlTags(locMatch?.[1] ?? '') || def.locSuffix;

        const dateMatch = card.match(/<time[^>]*datetime="([^"]+)"/i);
        const postedDate = dateMatch?.[1] ?? '';

        const modeFromTitle = title.toLowerCase();
        const effectiveMode =
          modeFromTitle.includes('remote') || modeFromTitle.includes('zdaln')
            ? 'zdalnie'
            : modeFromTitle.includes('hybrid') || modeFromTitle.includes('hybryd')
            ? 'hybrydowo'
            : def.workMode;

        const location =
          effectiveMode === 'zdalnie' && !rawLoc.toLowerCase().includes('remote')
            ? `${rawLoc} / Remote`
            : effectiveMode === 'hybrydowo' && !rawLoc.toLowerCase().includes('hybrid')
            ? `${rawLoc} (Hybrid)`
            : rawLoc;

        parsed.push({
          title,
          company,
          location,
          workMode: effectiveMode,
          source: 'LinkedIn Poland',
          url: cleanUrl,
          salary: '',
          description: [
            `Work mode: ${effectiveMode}`,
            `Location: ${location}`,
            postedDate ? `Posted: ${postedDate}` : '',
          ]
            .filter(Boolean)
            .join(' · '),
        });
      }
    }

    if (parsed.length === 0 && rateLimitedHits === liQueries.length) {
      throw new Error(
        'LinkedIn temporarily rate-limited guest search (HTTP 429). Try again in a minute or use Gmail Job Alerts.'
      );
    }

    normalizedItems =
      qTokens.length > 0
        ? parsed.filter((item) => {
            const hay = `${item.title} ${item.company} ${item.location}`.toLowerCase();
            return qTokens.some((tok) => hay.includes(tok));
          })
        : parsed;
  } else if (feed === 'nofluffjobs') {
    const response = await fetch('https://nofluffjobs.com/api/posting', {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(12000),
    });
    if (!response.ok) {
      throw new Error(`NoFluffJobs API returned HTTP ${response.status}`);
    }
    const data = (await response.json()) as {
      postings?: Array<{
        title?: string;
        name?: string;
        url?: string;
        category?: string;
        technology?: string;
        seniority?: string[];
        fullyRemote?: boolean;
        location?: {
          fullyRemote?: boolean;
          type?: string;
          places?: Array<{ city?: string }>;
        };
        salary?: {
          from?: number;
          to?: number;
          currency?: string;
          type?: string;
        };
        tiles?: {
          values?: Array<{ value?: string }>;
        };
      }>;
    };

    const postings = Array.isArray(data.postings) ? data.postings : [];
    const filtered =
      qTokens.length > 0
        ? postings.filter((p) => {
            const reqs = (p.tiles?.values ?? []).map((v) => v.value ?? '').join(' ');
            const hay = `${p.title ?? ''} ${p.name ?? ''} ${p.category ?? ''} ${p.technology ?? ''} ${reqs}`.toLowerCase();
            return qTokens.some((tok: string) => hay.includes(tok));
          })
        : postings;

    normalizedItems = filtered
      .map((p) => {
        const cities = (p.location?.places ?? [])
          .map((pl) => pl.city)
          .filter(Boolean)
          .join(', ');
        const isRemote = Boolean(p.fullyRemote || p.location?.fullyRemote);
        const locType = p.location?.type ?? '';
        const workMode = isRemote
          ? 'zdalnie'
          : locType === 'hybrid'
          ? 'hybrydowo'
          : locType === 'onsite'
          ? 'stacjonarnie'
          : 'nieokreślony';

        const reqList = (p.tiles?.values ?? []).map((v) => v.value).filter(Boolean);
        const salaryStr =
          p.salary?.from && p.salary?.to
            ? `${p.salary.from}–${p.salary.to} ${p.salary.currency ?? 'PLN'} (${p.salary.type ?? ''})`
            : '';

        const descParts = [
          p.category ? `Category: ${p.category}` : '',
          p.seniority?.length ? `Seniority: ${p.seniority.join(', ')}` : '',
          p.salary?.type ? `Contract: ${p.salary.type}` : '',
          p.technology ? `Primary tech: ${p.technology}` : '',
          reqList.length ? `Requirements / tags: ${reqList.join(', ')}` : '',
        ].filter(Boolean);

        return {
          title: String(p.title ?? '').trim(),
          company: String(p.name ?? '').trim(),
          location: isRemote ? (cities ? `${cities} / Remote` : 'Remote') : cities || 'Poland',
          workMode,
          source: 'NoFluffJobs',
          url: p.url ? `https://nofluffjobs.com/pl/job/${p.url}` : '',
          salary: salaryStr,
          description: descParts.join(' · '),
        };
      })
      .filter((item) => item.title && item.company && item.url);
  } else if (feed === 'rocketjobs') {
    const rjSearchTerms = query.trim() ? [query.trim()] : autoSearchTerms.slice(0, 3);
    const rocketUrls = [
      'https://rocketjobs.pl/oferty-pracy/wszystkie-lokalizacje?workplace=remote',
      'https://rocketjobs.pl/oferty-pracy/warszawa',
      'https://rocketjobs.pl/oferty-pracy/bialystok',
      'https://rocketjobs.pl/oferty-pracy/wszystkie-lokalizacje/marketing',
      'https://rocketjobs.pl/oferty-pracy/wszystkie-lokalizacje/support',
      'https://rocketjobs.pl/oferty-pracy/wszystkie-lokalizacje/pm',
      'https://rocketjobs.pl/oferty-pracy/wszystkie-lokalizacje/design',
      'https://rocketjobs.pl/oferty-pracy/wszystkie-lokalizacje/praca-biurowa',
      ...rjSearchTerms.flatMap((term) => [
        `https://rocketjobs.pl/oferty-pracy/wszystkie-lokalizacje?keyword=${encodeURIComponent(term)}&workplace=remote`,
        `https://rocketjobs.pl/oferty-pracy/warszawa?keyword=${encodeURIComponent(term)}`,
      ]),
    ];
    const pages = await Promise.allSettled(
      rocketUrls.map((u) =>
        fetch(u, {
          headers: { 'User-Agent': 'Mozilla/5.0 (compatible; JobSeeker/1.0)' },
          signal: AbortSignal.timeout(10000),
        }).then((r) => (r.ok ? r.text() : ''))
      )
    );
    const rawOffers: Array<Record<string, unknown>> = [];
    for (const p of pages) {
      if (p.status === 'fulfilled' && p.value) {
        rawOffers.push(...extractNextRscOffers(p.value));
      }
    }
    normalizedItems = mapNextRscBoardOffers(
      rawOffers,
      'RocketJobs.pl',
      'https://rocketjobs.pl/oferta-pracy/',
      qTokens
    );
  } else if (feed === 'justjoin') {
    const jjSearchTerms = query.trim() ? [query.trim()] : autoSearchTerms.slice(0, 3);
    const justJoinUrls = [
      'https://justjoin.it/job-offers/all-locations?remote=true',
      'https://justjoin.it/job-offers/warszawa?workplace=hybrid',
      'https://justjoin.it/job-offers/bialystok',
      'https://justjoin.it/job-offers/all-locations/support?remote=true',
      'https://justjoin.it/job-offers/all-locations/pm?remote=true',
      'https://justjoin.it/job-offers/all-locations/other?remote=true',
      'https://justjoin.it/job-offers/all-locations/ux?remote=true',
      'https://justjoin.it/job-offers/all-locations/analytics?remote=true',
      'https://justjoin.it/job-offers/all-locations/data?remote=true',
      'https://justjoin.it/job-offers/all-locations/admin?remote=true',
      'https://justjoin.it/job-offers/all-locations/erp?remote=true',
      'https://justjoin.it/job-offers/all-locations/testing?remote=true',
      ...jjSearchTerms.flatMap((term) => [
        `https://justjoin.it/job-offers/all-locations?keyword=${encodeURIComponent(term)}&remote=true`,
        `https://justjoin.it/job-offers/warszawa?keyword=${encodeURIComponent(term)}&workplace=hybrid`,
      ]),
    ];
    const pages = await Promise.allSettled(
      justJoinUrls.map((u) =>
        fetch(u, {
          headers: { 'User-Agent': 'Mozilla/5.0 (compatible; JobSeeker/1.0)' },
          signal: AbortSignal.timeout(10000),
        }).then((r) => (r.ok ? r.text() : ''))
      )
    );
    const rawOffers: Array<Record<string, unknown>> = [];
    for (const p of pages) {
      if (p.status === 'fulfilled' && p.value) {
        rawOffers.push(...extractNextRscOffers(p.value));
      }
    }
    normalizedItems = mapNextRscBoardOffers(
      rawOffers,
      'JustJoin.it',
      'https://justjoin.it/job-offer/',
      qTokens
    );
  } else if (feed === 'landingjobs') {
    const response = await fetch('https://landing.jobs/api/v1/jobs.json', {
      headers: { Accept: 'application/json', 'User-Agent': 'JobSeeker/1.0' },
      signal: AbortSignal.timeout(12000),
    });
    if (!response.ok) {
      throw new Error(`Landing.jobs API returned HTTP ${response.status}`);
    }
    const jobs = (await response.json()) as Array<Record<string, unknown>>;
    const list = Array.isArray(jobs) ? jobs : [];
    const filtered =
      qTokens.length > 0
        ? list.filter((j) => {
            const tags = Array.isArray(j.tags) ? j.tags.join(' ') : '';
            const hay = `${j.title ?? ''} ${j.url ?? ''} ${tags} ${j.role_description ?? ''} ${j.main_requirements ?? ''}`.toLowerCase();
            return qTokens.some((tok) => hay.includes(tok));
          })
        : list;

    normalizedItems = filtered
      .map((j) => {
        const jobUrl = String(j.url ?? '').trim();
        const companySlugMatch = jobUrl.match(/\/at\/([^/]+)\//);
        const rawSlug = companySlugMatch?.[1] ?? 'European Tech Company';
        const company = rawSlug
          .split('-')
          .map((part) => (part ? part[0].toUpperCase() + part.slice(1) : ''))
          .join(' ');
        const locs = Array.isArray(j.locations)
          ? (j.locations as Array<{ city?: string; country_code?: string }>)
              .map((l) => [l.city, l.country_code].filter(Boolean).join(', '))
              .filter(Boolean)
          : [];
        const tags = Array.isArray(j.tags) ? j.tags.map(String).filter(Boolean) : [];
        const sLow = Number(j.gross_salary_low) || 0;
        const sHigh = Number(j.gross_salary_high) || 0;
        const salary =
          sLow > 0 && sHigh > 0 ? `${sLow}–${sHigh} ${String(j.currency_code ?? 'EUR')}` : '';

        return {
          title: String(j.title ?? '').trim(),
          company,
          location: j.remote
            ? locs.length
              ? `${locs.join('; ')} / Remote`
              : 'Remote (Europe)'
            : locs.join('; ') || 'Europe',
          workMode: j.remote ? 'zdalnie' : 'hybrydowo',
          source: 'Landing.jobs',
          url: jobUrl,
          salary,
          description: [
            tags.length ? `Tags: ${tags.join(', ')}` : '',
            stripHtmlTags(String(j.role_description ?? '')),
            stripHtmlTags(String(j.main_requirements ?? '')),
          ]
            .filter(Boolean)
            .join(' · ')
            .slice(0, 2200),
        };
      })
      .filter((item) => item.title && item.company && item.url);
  } else if (feed === 'devitjobs') {
    normalizedItems = await fetchDevItJobsBoard({
      apiUrl: 'https://devitjobs.uk/api/jobsLight',
      offerUrlPrefix: 'https://devitjobs.uk/jobs/',
      sourceName: 'DevITjobs.uk',
      defaultCurrency: 'GBP',
      defaultCountry: 'UK',
      qTokens,
    });
  } else if (feed === 'germantechjobs') {
    normalizedItems = await fetchDevItJobsBoard({
      apiUrl: 'https://germantechjobs.de/api/jobsLight',
      offerUrlPrefix: 'https://germantechjobs.de/jobs/',
      sourceName: 'GermanTechJobs',
      defaultCurrency: 'EUR',
      defaultCountry: 'Germany',
      qTokens,
    });
  } else if (feed === 'swissdevjobs') {
    normalizedItems = await fetchDevItJobsBoard({
      apiUrl: 'https://swissdevjobs.ch/api/jobsLight',
      offerUrlPrefix: 'https://swissdevjobs.ch/jobs/',
      sourceName: 'SwissDevJobs',
      defaultCurrency: 'CHF',
      defaultCountry: 'Switzerland',
      qTokens,
    });
  } else if (feed === 'bulldogjob') {
    const pages = await Promise.allSettled([
      fetch('https://bulldogjob.pl/companies/jobs/s/role,frontend,qa,pm,marketing,support,analyst', {
        headers: { 'User-Agent': 'JobSeeker/1.0' },
        signal: AbortSignal.timeout(10000),
      }).then((r) => (r.ok ? r.text() : '')),
      fetch('https://bulldogjob.pl/companies/jobs/s/remote,true', {
        headers: { 'User-Agent': 'JobSeeker/1.0' },
        signal: AbortSignal.timeout(10000),
      }).then((r) => (r.ok ? r.text() : '')),
    ]);

    const rawJobs: Array<Record<string, unknown>> = [];
    for (const pRes of pages) {
      if (pRes.status !== 'fulfilled' || !pRes.value) continue;
      const match = pRes.value.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
      if (!match?.[1]) continue;
      try {
        const parsed = JSON.parse(match[1]) as {
          props?: { pageProps?: { jobs?: Array<Record<string, unknown>> } };
        };
        const jobs = parsed.props?.pageProps?.jobs;
        if (Array.isArray(jobs)) rawJobs.push(...jobs);
      } catch {
        // Ignore malformed page JSON
      }
    }

    const filtered =
      qTokens.length > 0
        ? rawJobs.filter((j) => {
            const tags = Array.isArray(j.technologyTags) ? j.technologyTags.join(' ') : '';
            const comp = (j.company as { name?: string } | undefined)?.name ?? '';
            const hay = `${j.position ?? ''} ${comp} ${tags} ${j.city ?? ''}`.toLowerCase();
            return qTokens.some((tok: string) => hay.includes(tok));
          })
        : rawJobs;

    normalizedItems = filtered
      .map((j) => {
        const idSlug = String(j.id ?? '').trim();
        const title = String(j.position ?? '').trim();
        const companyObj = j.company as { name?: string } | string | undefined;
        const company =
          typeof companyObj === 'string' ? companyObj.trim() : String(companyObj?.name ?? '').trim();
        const tags = Array.isArray(j.technologyTags) ? j.technologyTags.map(String).filter(Boolean) : [];
        const city = String(j.city ?? '').trim();
        const env = j.environment as { remotePossible?: number } | undefined;
        const isRemote = Boolean(j.remote || (env?.remotePossible ?? 0) >= 80);
        const salObj = j.denominatedSalaryLong as { money?: string; currency?: string } | undefined;
        const salary = salObj?.money ? `${salObj.money} ${salObj.currency ?? 'PLN'}` : '';

        const bdContracts: string[] = [];
        if (j.contractEmployment) bdContracts.push('UoP');
        if (j.contractB2b) bdContracts.push('B2B');
        if (j.contractOther) bdContracts.push('UZ/Other');

        return {
          title,
          company,
          location: isRemote ? (city ? `${city} / Remote` : 'Remote (Poland)') : city || 'Poland',
          workMode: isRemote ? 'zdalnie' : 'hybrydowo',
          source: 'Bulldogjob',
          url: idSlug ? `https://bulldogjob.pl/companies/jobs/${idSlug}` : '',
          salary,
          description: [
            j.experienceLevel ? `Level: ${String(j.experienceLevel)}` : '',
            bdContracts.length ? `Contracts: ${bdContracts.join(', ')}` : '',
            tags.length ? `Tags: ${tags.join(', ')}` : '',
          ]
            .filter(Boolean)
            .join(' · '),
        };
      })
      .filter((item) => item.title && item.company && item.url);
  } else {
    const pages = await Promise.allSettled(
      [1, 2, 3].map((page) =>
        fetch(`https://www.arbeitnow.com/api/job-board-api?page=${page}`, {
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(10000),
        }).then((r) => (r.ok ? (r.json() as Promise<{ data?: Array<Record<string, unknown>> }>) : { data: [] }))
      )
    );
    const allJobs: Array<Record<string, unknown>> = [];
    for (const p of pages) {
      if (p.status === 'fulfilled' && Array.isArray(p.value?.data)) {
        allJobs.push(...p.value.data);
      }
    }

    const filtered =
      qTokens.length > 0
        ? allJobs.filter((j) => {
            const hay = `${j.title ?? ''} ${j.company_name ?? ''} ${j.description ?? ''}`.toLowerCase();
            return qTokens.some((tok: string) => hay.includes(tok));
          })
        : allJobs;

    normalizedItems = filtered
      .map((j) => ({
        title: String(j.title ?? '').trim(),
        company: String(j.company_name ?? '').trim(),
        location: String(j.location ?? 'Europe / Remote').trim(),
        workMode: j.remote ? 'zdalnie' : 'hybrydowo',
        source: 'Arbeitnow API',
        url: String(j.url ?? '').trim(),
        salary: '',
        description: stripHtmlTags(String(j.description ?? '')).slice(0, 2200),
      }))
      .filter((item) => item.title && item.company);
  }

  return normalizedItems;
}

async function fetchLiveFeedOffers(
  feed: PublicFeedKey,
  query: string,
  limit: number,
  profile: CandidateProfile,
  existingHashes?: ExistingHashSets,
  excludeB2bOnly = false
): Promise<{ poolSize: number; selected: NormalizedFeedCandidate[] }> {
  let rawPool: NormalizedFeedCandidate[] = [];
  const autoSearchTerms = query.trim() ? [] : deriveAutoSearchTerms(profile);

  if (feed === 'all' || feed === 'poland') {
    const targetFeeds = feed === 'poland' ? POLAND_FEEDS : INDIVIDUAL_FEEDS;
    const settled = await Promise.allSettled(
      targetFeeds.map((f) => fetchSingleFeedRaw(f, query, autoSearchTerms))
    );
    for (const res of settled) {
      if (res.status === 'fulfilled') {
        rawPool.push(...res.value);
      }
    }
    if (rawPool.length === 0) {
      const firstErr = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
      throw new Error(
        firstErr?.reason instanceof Error ? firstErr.reason.message : 'All external job feeds failed.'
      );
    }
  } else {
    rawPool = await fetchSingleFeedRaw(feed, query, autoSearchTerms);
  }

  const selected = selectRankedFreshCandidates({
    items: rawPool,
    profile,
    query,
    limit,
    existingHashes,
    isMultiFeed: feed === 'all' || feed === 'poland',
    excludeB2bOnly,
  });

  return { poolSize: rawPool.length, selected };
}

async function startServer() {
  const app = express();
  const PORT = Number(process.env.PORT) || 3000;

  app.use(express.json({ limit: '5mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  app.get('/api/bootstrap-local', (_req, res) => {
    const jobs = listJobs()
      .map((j) => getJobById(j.id))
      .filter((j): j is NonNullable<typeof j> => Boolean(j));
    res.json({
      profile: getProfile(),
      jobs,
      importLogs: listImportLogs(),
    });
  });

  app.get('/api/profile', (_req, res) => {
    res.json(getProfile());
  });

  app.put('/api/profile', (req, res) => {
    const updated = updateProfile(req.body ?? {});
    res.json(updated);
  });

  app.post(
    '/api/profile/parse-cv-pdf',
    express.raw({ type: 'application/pdf', limit: '10mb' }),
    async (req, res) => {
      if (!Buffer.isBuffer(req.body) || req.body.length < 100) {
        res.status(400).json({ error: 'Please upload a valid PDF file (Content-Type: application/pdf).' });
        return;
      }

      const headerSample = req.body.subarray(0, 16).toString('latin1');
      if (!headerSample.includes('%PDF-')) {
        res.status(400).json({ error: 'Invalid file format. The uploaded file does not appear to be a real PDF.' });
        return;
      }

      const rawHeaderName = typeof req.headers['x-file-name'] === 'string' ? req.headers['x-file-name'] : '';
      let decodedName = 'CV.pdf';
      try {
        if (rawHeaderName) {
          decodedName = path.basename(decodeURIComponent(rawHeaderName));
        }
      } catch {
        decodedName = 'CV.pdf';
      }
      const safeFileName = decodedName.replace(/[\r\n\0<>:"/\\|?*]+/g, '_').slice(0, 120) || 'CV.pdf';

      try {
        const extracted = await parseCvPdf(req.body, safeFileName);
        if (!extracted.cvText) {
          res.status(422).json({
            error: 'Could not extract readable CV text from this PDF. If it is a scanned image without text, try a text-based PDF.',
          });
          return;
        }
        res.json({
          fileName: safeFileName,
          ...extracted,
        });
      } catch (err) {
        const status = err instanceof GeminiApiError ? err.statusCode : 500;
        res.status(status).json({
          error: err instanceof Error ? err.message : 'Failed to parse PDF CV with Gemini.',
        });
      }
    }
  );

  app.get('/api/jobs', (_req, res) => {
    res.json(listJobs());
  });

  app.post('/api/jobs/clear-samples', (_req, res) => {
    const removed = clearSampleJobs();
    res.json({ removed });
  });

  app.get('/api/jobs/:id', (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid job ID.' });
      return;
    }
    const job = getJobById(id);
    if (!job) {
      res.status(404).json({ error: 'Job offer not found.' });
      return;
    }
    res.json(job);
  });

  app.post('/api/jobs', (req, res) => {
    const body = req.body ?? {};
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    const company = typeof body.company === 'string' ? body.company.trim() : '';
    if (!title || !company) {
      res.status(400).json({ error: 'Both Job Title and Company are required.' });
      return;
    }

    const result = createOrDeduplicateJob({
      title,
      company,
      location: typeof body.location === 'string' ? body.location : undefined,
      workMode: typeof body.workMode === 'string' ? body.workMode : undefined,
      source: typeof body.source === 'string' ? body.source : undefined,
      url: typeof body.url === 'string' ? body.url : undefined,
      description: typeof body.description === 'string' ? body.description : undefined,
      salary: typeof body.salary === 'string' ? body.salary : undefined,
    });

    res.status(result.status === 'created' ? 201 : 200).json(result);
  });

  app.post('/api/jobs/import-batch', (req, res) => {
    try {
      const body = req.body ?? {};
      const defaultSource =
        typeof body.source === 'string' && body.source.trim()
          ? body.source.trim()
          : 'Manual Batch Import';

      let items: ReturnType<typeof parseBatchTextOrJson> = [];
      if (Array.isArray(body.items)) {
        items = body.items
          .filter((i: unknown) => i && typeof i === 'object')
          .map((item: Record<string, unknown>) => ({
            title: String(item.title ?? '').trim(),
            company: String(item.company ?? '').trim(),
            location: String(item.location ?? 'Unspecified').trim(),
            workMode: String(item.workMode ?? ''),
            source: String(item.source ?? defaultSource).trim(),
            url: String(item.url ?? '').trim(),
            salary: String(item.salary ?? '').trim(),
            description: String(item.description ?? '').trim(),
          }))
          .filter((i: { title: string; company: string }) => i.title && i.company);
      } else if (typeof body.raw === 'string') {
        items = parseBatchTextOrJson(body.raw, defaultSource);
      }

      if (items.length === 0) {
        res.status(400).json({ error: 'No valid job entries found (Title and Company are required).' });
        return;
      }

      const summary: BatchImportResult = {
        totalProcessed: items.length,
        addedCount: 0,
        duplicateCount: 0,
        results: [],
      };

      for (const item of items) {
        const outcome = createOrDeduplicateJob(item);
        if (outcome.status === 'created') {
          summary.addedCount += 1;
        } else {
          summary.duplicateCount += 1;
        }
        summary.results.push({
          title: item.title,
          company: item.company,
          status: outcome.status,
          reason: outcome.reason,
          jobId: outcome.job.id,
        });
      }

      recordImportLog(defaultSource, summary.totalProcessed, summary.addedCount, summary.duplicateCount);
      res.json(summary);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to parse input data.',
      });
    }
  });

  app.post('/api/jobs/prepare-batch', async (req, res) => {
    try {
      const body = req.body ?? {};
      const defaultSource =
        typeof body.source === 'string' && body.source.trim()
          ? body.source.trim()
          : 'Manual Batch Import';

      let rawItems: Array<{
        title: string;
        company: string;
        location?: string;
        workMode?: string;
        source?: string;
        url?: string;
        salary?: string;
        description?: string;
      }> = [];

      if (Array.isArray(body.items)) {
        rawItems = body.items
          .filter((i: unknown) => i && typeof i === 'object')
          .map((item: Record<string, unknown>) => ({
            title: String(item.title ?? '').trim(),
            company: String(item.company ?? '').trim(),
            location: String(item.location ?? 'Unspecified').trim(),
            workMode: String(item.workMode ?? ''),
            source: String(item.source ?? defaultSource).trim(),
            url: String(item.url ?? '').trim(),
            salary: String(item.salary ?? '').trim(),
            description: String(item.description ?? '').trim(),
          }))
          .filter((i: { title: string; company: string }) => i.title && i.company);
      } else if (typeof body.raw === 'string') {
        rawItems = parseBatchTextOrJson(body.raw, defaultSource);
      } else if (typeof body.title === 'string' && typeof body.company === 'string') {
        const title = body.title.trim();
        const company = body.company.trim();
        if (title && company) {
          rawItems = [
            {
              title,
              company,
              location: typeof body.location === 'string' ? body.location : undefined,
              workMode: typeof body.workMode === 'string' ? body.workMode : undefined,
              source: typeof body.source === 'string' ? body.source : 'Manual',
              url: typeof body.url === 'string' ? body.url : undefined,
              description: typeof body.description === 'string' ? body.description : undefined,
              salary: typeof body.salary === 'string' ? body.salary : undefined,
            },
          ];
        }
      }

      if (rawItems.length === 0) {
        res.status(400).json({ error: 'No valid job entries found (Title and Company are required).' });
        return;
      }

      await enrichItemsInBatches(rawItems.slice(0, 25), 5);
      const items = rawItems.map(buildPreparedOffer);
      res.json({ items });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to parse input data.',
      });
    }
  });

  app.post('/api/jobs/analyze-stateless', async (req, res) => {
    const body = req.body ?? {};
    const job = body.job as JobOffer | undefined;
    const profile = (body.profile as CandidateProfile | undefined) ?? getProfile();
    if (!job || !job.title || !job.company) {
      res.status(400).json({ error: 'Job payload (title and company) is required.' });
      return;
    }

    try {
      const enriched = await enrichPostingIfShallow({
        url: job.url,
        description: job.description,
        salary: job.salary,
      });
      const targetJob: JobOffer = enriched.enriched
        ? {
            ...job,
            description: enriched.description,
            salary: job.salary || enriched.salary || '',
          }
        : job;

      const analysis = await analyzeJobAgainstProfile(targetJob, profile);
      res.json({
        analysis,
        enrichedDescription: enriched.enriched ? targetJob.description : undefined,
        enrichedSalary: enriched.enriched && !job.salary && targetJob.salary ? targetJob.salary : undefined,
      });
    } catch (err) {
      const status = err instanceof GeminiApiError ? err.statusCode : 500;
      res.status(status).json({
        error: err instanceof Error ? err.message : 'Failed to score job against CV.',
      });
    }
  });

  app.post('/api/jobs/analyze-batch-stateless', async (req, res) => {
    const body = req.body ?? {};
    const rawJobs = Array.isArray(body.jobs) ? (body.jobs as JobOffer[]) : [];
    const profile = (body.profile as CandidateProfile | undefined) ?? getProfile();
    const validJobs = rawJobs
      .filter((j) => j && j.title && j.company)
      .slice(0, 32)
      .map((j) => ({ ...j }));

    if (validJobs.length === 0) {
      res.status(400).json({ error: 'Jobs array is required.' });
      return;
    }

    try {
      await enrichItemsInBatches(validJobs, 5);
      const analyses: Awaited<ReturnType<typeof analyzeJobsBatch>> = [];
      for (let i = 0; i < validJobs.length; i += 8) {
        const batch = validJobs.slice(i, i + 8);
        const batchRes = await analyzeJobsBatch(batch, profile);
        analyses.push(...batchRes);
      }

      res.json({
        results: validJobs.map((job, idx) => ({
          id: job.id,
          docId: job.docId,
          analysis: analyses[idx],
          enrichedDescription: job.description,
          enrichedSalary: job.salary,
        })),
      });
    } catch (err) {
      const status = err instanceof GeminiApiError ? err.statusCode : 500;
      res.status(status).json({
        error: err instanceof Error ? err.message : 'Failed to score jobs against CV.',
      });
    }
  });

  app.post('/api/jobs/draft-stateless', async (req, res) => {
    const body = req.body ?? {};
    const job = body.job as JobOffer | undefined;
    const profile = (body.profile as CandidateProfile | undefined) ?? getProfile();
    if (!job || !job.title || !job.company) {
      res.status(400).json({ error: 'Job payload (title and company) is required.' });
      return;
    }

    const target =
      typeof body.target === 'string' && body.target.trim()
        ? body.target.trim()
        : job.draftTarget || 'Recruiter / LinkedIn';
    const mode = body.mode === 'follow_up' ? 'follow_up' : 'initial';

    try {
      const enriched = await enrichPostingIfShallow({
        url: job.url,
        description: job.description,
        salary: job.salary,
      });
      const targetJob: JobOffer = enriched.enriched
        ? {
            ...job,
            description: enriched.description,
            salary: job.salary || enriched.salary || '',
          }
        : job;

      const draft = await generateCustomDraft(targetJob, profile, target, mode);
      res.json({
        draft,
        target,
        enrichedDescription: enriched.enriched ? targetJob.description : undefined,
        enrichedSalary: enriched.enriched && !job.salary && targetJob.salary ? targetJob.salary : undefined,
      });
    } catch (err) {
      const status = err instanceof GeminiApiError ? err.statusCode : 500;
      res.status(status).json({
        error: err instanceof Error ? err.message : 'Failed to generate message draft.',
      });
    }
  });

  app.post('/api/jobs/fetch-public-feed', async (req, res) => {
    const body = req.body ?? {};
    const feed = normalizeFeedKey(body.feed);
    const query = typeof body.query === 'string' ? body.query.trim() : '';
    const limit = Math.min(100, Math.max(1, Number(body.limit) || 25));
    const cloudMode = body.cloudMode === true;
    const excludeB2bOnly = body.excludeB2bOnly === true;

    try {
      const profile = (body.profile as CandidateProfile | undefined) ?? getProfile();
      const existingHashes = cloudMode ? parseExistingHashes(body.existingHashes) : undefined;
      const { selected } = await fetchLiveFeedOffers(
        feed,
        query,
        limit,
        profile,
        existingHashes,
        excludeB2bOnly
      );
      await enrichItemsInBatches(selected, 5);
      const filteredSelected = excludeB2bOnly
        ? selected.filter((item) => !isB2bOnlyOffer(item))
        : selected;

      if (cloudMode) {
        res.json({
          totalFetched: filteredSelected.length,
          sourceName: FEED_LABELS[feed],
          items: filteredSelected.map(buildPreparedOffer),
        });
        return;
      }

      const summary: BatchImportResult = {
        totalProcessed: filteredSelected.length,
        addedCount: 0,
        duplicateCount: 0,
        results: [],
      };

      for (const item of filteredSelected) {
        const outcome = createOrDeduplicateJob(item);
        if (outcome.status === 'created') {
          summary.addedCount += 1;
        } else {
          summary.duplicateCount += 1;
        }
        summary.results.push({
          title: item.title,
          company: item.company,
          status: outcome.status,
          reason: outcome.reason,
          jobId: outcome.job.id,
        });
      }

      recordImportLog(FEED_LABELS[feed], summary.totalProcessed, summary.addedCount, summary.duplicateCount);
      res.json(summary);
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Failed to fetch offers from external feed.',
      });
    }
  });

  app.post('/api/jobs/scan', async (req, res) => {
    const body = req.body ?? {};
    const feed = normalizeFeedKey(body.feed);
    const query = typeof body.query === 'string' ? body.query.trim() : '';
    const limit = Math.min(60, Math.max(1, Number(body.limit) || 25));
    const cloudMode = body.cloudMode === true;
    const excludeB2bOnly = body.excludeB2bOnly === true;

    try {
      const profile = (body.profile as CandidateProfile | undefined) ?? getProfile();
      const existingHashes = cloudMode ? parseExistingHashes(body.existingHashes) : undefined;
      const { poolSize, selected } = await fetchLiveFeedOffers(
        feed,
        query,
        limit,
        profile,
        existingHashes,
        excludeB2bOnly
      );

      const enrichedNewCount = await enrichItemsInBatches(selected, 5);
      const nonB2bSelected = excludeB2bOnly
        ? selected.filter((item) => !isB2bOnlyOffer(item))
        : selected;

      if (cloudMode) {
        const prepared = nonB2bSelected.map(buildPreparedOffer);
        const unscoredJobs = Array.isArray(body.unscoredJobs)
          ? (body.unscoredJobs as JobOffer[])
              .filter(
                (j) =>
                  j &&
                  j.docId &&
                  j.matchScore === null &&
                  (!excludeB2bOnly || !isB2bOnlyOffer(j))
              )
              .slice(0, 5)
              .map((j) => ({ ...j }))
          : [];
        const enrichedUnscoredCount = await enrichItemsInBatches(unscoredJobs, 5);

        const scannedOffers = prepared.map((p) => ({
          ...p,
          analysis: undefined as
            | {
                matchScore: number;
                matchSummary: string;
                strengths: string[];
                gaps: string[];
                applicationDraft: string;
                draftTarget?: string;
              }
            | undefined,
        }));
        const unscoredResults: Array<{
          docId: string;
          id: number;
          analysis: NonNullable<(typeof scannedOffers)[number]['analysis']>;
          enrichedDescription?: string;
          enrichedSalary?: string;
        }> = [];

        type ScoreTask =
          | { kind: 'new'; index: number; jobLike: JobOffer }
          | { kind: 'existing'; job: JobOffer };

        const tasks: ScoreTask[] = [
          ...scannedOffers.map((p, idx) => ({
            kind: 'new' as const,
            index: idx,
            jobLike: {
              id: idx + 1,
              title: p.title,
              company: p.company,
              location: p.location,
              workMode: p.workMode,
              source: p.source,
              url: p.url,
              canonicalUrl: p.canonicalUrl,
              urlHash: p.urlHash,
              fingerprintHash: p.fingerprintHash,
              description: p.description,
              salary: p.salary,
              stage: 'nowa' as const,
              matchScore: null,
              matchSummary: '',
              strengths: [],
              gaps: [],
              applicationDraft: '',
              draftTarget: 'Recruiter / LinkedIn',
              cvVersion: '',
              channel: '',
              recruiterContact: '',
              sentAt: null,
              lastFollowUpAt: null,
              lastStageChangeAt: new Date().toISOString(),
              duplicateSources: [],
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            },
          })),
          ...unscoredJobs.map((j) => ({ kind: 'existing' as const, job: j })),
        ].slice(0, 60);

        let scoredCount = 0;
        let above50Count = 0;
        let skippedLowCount = 0;
        let aboveThresholdCount = 0;
        let scoreError = '';

        for (let i = 0; i < tasks.length; i += 8) {
          const chunk = tasks.slice(i, i + 8);
          try {
            const analyses = await analyzeJobsBatch(
              chunk.map((t) => (t.kind === 'new' ? t.jobLike : t.job)),
              profile
            );
            for (let j = 0; j < chunk.length; j += 1) {
              const task = chunk[j];
              const analysis = analyses[j];
              if (!analysis) continue;
              scoredCount += 1;
              if (analysis.matchScore >= 50) above50Count += 1;
              else skippedLowCount += 1;
              if (analysis.matchScore >= profile.minScoreThreshold) aboveThresholdCount += 1;

              if (task.kind === 'new') {
                scannedOffers[task.index].analysis = analysis;
              } else if (task.job.docId) {
                unscoredResults.push({
                  docId: task.job.docId,
                  id: task.job.id,
                  analysis,
                  enrichedDescription: task.job.description,
                  enrichedSalary: task.job.salary,
                });
              }
            }
          } catch (err) {
            scoreError = err instanceof Error ? err.message : 'AI scoring error';
            break;
          }
          if (i + 8 < tasks.length) {
            await new Promise((resolve) => setTimeout(resolve, 200));
          }
        }

        res.json({
          poolSize,
          totalFetched: scannedOffers.length,
          sourceName: `Scan (${feed})`,
          scannedOffers,
          unscoredResults,
          scoredCount,
          above50Count,
          skippedLowCount,
          aboveThresholdCount,
          enrichedCount: enrichedNewCount + enrichedUnscoredCount,
          scoreError: scoreError || undefined,
        });
        return;
      }

      let addedCount = 0;
      let duplicateCount = 0;
      const newIds: number[] = [];

      for (const item of nonB2bSelected) {
        const outcome = createOrDeduplicateJob(item);
        if (outcome.status === 'created') {
          addedCount += 1;
          newIds.push(outcome.job.id);
        } else {
          duplicateCount += 1;
        }
      }

      const unscoredIds = listJobs()
        .filter((j) => j.matchScore === null)
        .map((j) => j.id)
        .slice(0, 5);
      const toScoreIds = Array.from(new Set([...newIds, ...unscoredIds])).slice(0, 60);

      let scoredCount = 0;
      let above50Count = 0;
      let skippedLowCount = 0;
      let aboveThresholdCount = 0;
      let scoreError = '';

      for (let i = 0; i < toScoreIds.length; i += 8) {
        const chunkIds = toScoreIds.slice(i, i + 8);
        const loadedJobs: JobOffer[] = [];
        for (const jobId of chunkIds) {
          let job = getJobById(jobId);
          if (!job) continue;
          const enriched = await enrichPostingIfShallow({
            url: job.url,
            description: job.description,
            salary: job.salary,
          });
          if (enriched.enriched) {
            job = saveJobDescription(jobId, enriched.description, enriched.salary) ?? job;
          }
          loadedJobs.push(job);
        }
        if (loadedJobs.length === 0) continue;

        try {
          const analyses = await analyzeJobsBatch(loadedJobs, profile);
          for (let j = 0; j < loadedJobs.length; j += 1) {
            const job = loadedJobs[j];
            const analysis = analyses[j];
            if (!analysis) continue;
            saveJobAnalysis(job.id, analysis);
            if (analysis.matchScore < 50 && job.stage === 'nowa') {
              updateJobStage(job.id, {
                stage: 'pominięta',
                note: 'Auto-skipped (match below 50/100)',
              });
            }
            scoredCount += 1;
            if (analysis.matchScore >= 50) {
              above50Count += 1;
            } else {
              skippedLowCount += 1;
            }
            if (analysis.matchScore >= profile.minScoreThreshold) {
              aboveThresholdCount += 1;
            }
          }
        } catch (err) {
          scoreError = err instanceof Error ? err.message : 'AI scoring error';
          break;
        }
        if (i + 8 < toScoreIds.length) {
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
      }

      recordImportLog(
        `Scan (${feed})`,
        selected.length,
        addedCount,
        duplicateCount
      );

      res.json({
        poolSize,
        totalFetched: selected.length,
        addedCount,
        duplicateCount,
        scoredCount,
        above50Count,
        skippedLowCount,
        aboveThresholdCount,
        scoreError: scoreError || undefined,
      });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Scan failed.',
      });
    }
  });

  app.post('/api/jobs/import-gmail', async (req, res) => {
    const authHeader = req.headers.authorization ?? '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!token) {
      res.status(401).json({ error: 'Google sign-in required (missing access token).' });
      return;
    }

    const body = req.body ?? {};
    const cloudMode = body.cloudMode === true;
    const autoScore = body.autoScore !== false;
    const excludeB2bOnly = body.excludeB2bOnly === true;
    const defaultQuery =
      'newer_than:14d (from:pracuj.pl OR from:indeed.com OR from:nofluffjobs.com OR from:justjoin.it OR from:linkedin.com OR subject:(job alert OR oferta pracy OR recommended jobs))';
    const query =
      typeof body.query === 'string' && body.query.trim() ? body.query.trim() : defaultQuery;
    const maxEmails = Math.min(15, Math.max(1, Number(body.maxEmails) || 5));

    try {
      const profile = (body.profile as CandidateProfile | undefined) ?? getProfile();
      const homeCity = detectCandidateHomeCity(profile);
      const existingHashes = cloudMode ? parseExistingHashes(body.existingHashes) : undefined;
      const parsed = await fetchAndParseGmailJobAlerts({
        accessToken: token,
        query,
        maxEmails,
      });
      const eligibleOffers = parsed.offers.filter(
        (offer) =>
          !isLocationDisallowedByWorkMode(offer, homeCity) &&
          (!excludeB2bOnly || !isB2bOnlyOffer(offer))
      );

      if (cloudMode) {
        const prepared = eligibleOffers.map(buildPreparedOffer);
        const itemsWithAnalysis = prepared.map((p) => ({
          ...p,
          analysis: undefined as
            | {
                matchScore: number;
                matchSummary: string;
                strengths: string[];
                gaps: string[];
                applicationDraft: string;
                draftTarget?: string;
              }
            | undefined,
        }));

        const seenBatchUrl = new Set<string>();
        const seenBatchFp = new Set<string>();
        const seenBatchTc = new Set<string>();
        const freshIndices: number[] = [];

        for (let idx = 0; idx < itemsWithAnalysis.length; idx += 1) {
          const item = itemsWithAnalysis[idx];
          const isKnownExisting =
            existingHashes &&
            ((item.urlHash && existingHashes.urlHashes.has(item.urlHash)) ||
              existingHashes.fingerprintHashes.has(item.fingerprintHash) ||
              (item.titleCompanyHash && existingHashes.titleCompanyHashes.has(item.titleCompanyHash)));
          const isBatchDup =
            (item.urlHash && seenBatchUrl.has(item.urlHash)) ||
            seenBatchFp.has(item.fingerprintHash) ||
            (item.titleCompanyHash && seenBatchTc.has(item.titleCompanyHash));

          if (item.urlHash) seenBatchUrl.add(item.urlHash);
          seenBatchFp.add(item.fingerprintHash);
          if (item.titleCompanyHash) seenBatchTc.add(item.titleCompanyHash);

          if (!isKnownExisting && !isBatchDup) {
            freshIndices.push(idx);
          }
        }

        const freshTargets = freshIndices.slice(0, 30).map((idx) => itemsWithAnalysis[idx]);
        await enrichItemsInBatches(freshTargets, 5);

        let scoredCount = 0;
        let above50Count = 0;
        let below50Count = 0;
        let aboveThresholdCount = 0;
        let scoreError = '';

        if (autoScore && profile.cvText.trim()) {
          const indicesToScore = freshIndices.slice(0, 30);
          for (let i = 0; i < indicesToScore.length; i += 8) {
            const chunk = indicesToScore.slice(i, i + 8);
            const batchJobs: JobOffer[] = chunk.map((itemIdx) => {
              const p = itemsWithAnalysis[itemIdx];
              return {
                id: itemIdx + 1,
                title: p.title,
                company: p.company,
                location: p.location,
                workMode: p.workMode,
                source: p.source,
                url: p.url,
                canonicalUrl: p.canonicalUrl,
                urlHash: p.urlHash,
                fingerprintHash: p.fingerprintHash,
                titleCompanyHash: p.titleCompanyHash,
                description: p.description,
                salary: p.salary,
                stage: 'nowa',
                matchScore: null,
                matchSummary: '',
                strengths: [],
                gaps: [],
                applicationDraft: '',
                draftTarget: 'Recruiter / LinkedIn',
                cvVersion: '',
                channel: '',
                recruiterContact: '',
                sentAt: null,
                lastFollowUpAt: null,
                lastStageChangeAt: new Date().toISOString(),
                duplicateSources: [],
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
              };
            });

            try {
              const analyses = await analyzeJobsBatch(batchJobs, profile);
              for (let j = 0; j < chunk.length; j += 1) {
                const itemIdx = chunk[j];
                const analysis = analyses[j];
                if (!analysis) continue;
                itemsWithAnalysis[itemIdx].analysis = analysis;
                scoredCount += 1;
                if (analysis.matchScore >= 50) above50Count += 1;
                else below50Count += 1;
                if (analysis.matchScore >= (profile.minScoreThreshold ?? 70)) {
                  aboveThresholdCount += 1;
                }
              }
            } catch (err) {
              scoreError = err instanceof Error ? err.message : 'AI scoring error';
              break;
            }

            if (i + 8 < indicesToScore.length) {
              await new Promise((resolve) => setTimeout(resolve, 200));
            }
          }
        }

        res.json({
          emailsScanned: parsed.emailsScanned,
          totalProcessed: itemsWithAnalysis.length,
          items: itemsWithAnalysis,
          scoredCount,
          above50Count,
          below50Count,
          aboveThresholdCount,
          scoreError: scoreError || undefined,
        });
        return;
      }

      const summary: BatchImportResult & {
        emailsScanned: number;
        scoredCount: number;
        scoreError?: string;
      } = {
        emailsScanned: parsed.emailsScanned,
        totalProcessed: eligibleOffers.length,
        addedCount: 0,
        duplicateCount: 0,
        scoredCount: 0,
        results: [],
      };

      const newIds: number[] = [];
      for (const offer of eligibleOffers) {
        const outcome = createOrDeduplicateJob(offer);
        if (outcome.status === 'created') {
          summary.addedCount += 1;
          newIds.push(outcome.job.id);
        } else {
          summary.duplicateCount += 1;
        }
        summary.results.push({
          title: offer.title,
          company: offer.company,
          status: outcome.status,
          reason: outcome.reason,
          jobId: outcome.job.id,
        });
      }

      if (autoScore && profile.cvText.trim() && newIds.length > 0) {
        for (let i = 0; i < newIds.length; i += 8) {
          const chunkIds = newIds.slice(i, i + 8);
          const loadedJobs = chunkIds
            .map((jobId) => getJobById(jobId))
            .filter((j): j is NonNullable<typeof j> => Boolean(j));
          if (loadedJobs.length === 0) continue;
          try {
            const analyses = await analyzeJobsBatch(loadedJobs, profile);
            for (let j = 0; j < loadedJobs.length; j += 1) {
              const analysis = analyses[j];
              if (!analysis) continue;
              saveJobAnalysis(loadedJobs[j].id, analysis);
              summary.scoredCount += 1;
            }
          } catch (err) {
            summary.scoreError = err instanceof Error ? err.message : 'AI scoring error';
            break;
          }
          if (i + 8 < newIds.length) {
            await new Promise((resolve) => setTimeout(resolve, 200));
          }
        }
      }

      if (summary.totalProcessed > 0) {
        recordImportLog('Gmail Alerts', summary.totalProcessed, summary.addedCount, summary.duplicateCount);
      }

      res.json(summary);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to import alerts from Gmail.';
      const status = message.includes('expired') ? 401 : 500;
      res.status(status).json({ error: message });
    }
  });

  app.post('/api/jobs/:id/analyze', async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid job ID.' });
      return;
    }
    let job = getJobById(id);
    if (!job) {
      res.status(404).json({ error: 'Job offer not found.' });
      return;
    }

    try {
      const profile = getProfile();
      const enriched = await enrichPostingIfShallow({
        url: job.url,
        description: job.description,
        salary: job.salary,
      });
      if (enriched.enriched) {
        job = saveJobDescription(id, enriched.description, enriched.salary) ?? job;
      }
      const analysis = await analyzeJobAgainstProfile(job, profile);
      const updated = saveJobAnalysis(id, analysis);
      res.json(updated);
    } catch (err) {
      const status = err instanceof GeminiApiError ? err.statusCode : 500;
      res.status(status).json({
        error: err instanceof Error ? err.message : 'Failed to score job against CV.',
      });
    }
  });

  app.post('/api/jobs/:id/draft', async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid job ID.' });
      return;
    }
    let job = getJobById(id);
    if (!job) {
      res.status(404).json({ error: 'Job offer not found.' });
      return;
    }

    const body = req.body ?? {};
    const target =
      typeof body.target === 'string' && body.target.trim()
        ? body.target.trim()
        : job.draftTarget || 'Recruiter / LinkedIn';
    const mode = body.mode === 'follow_up' ? 'follow_up' : 'initial';

    try {
      const profile = getProfile();
      const enriched = await enrichPostingIfShallow({
        url: job.url,
        description: job.description,
        salary: job.salary,
      });
      if (enriched.enriched) {
        job = saveJobDescription(id, enriched.description, enriched.salary) ?? job;
      }
      const draft = await generateCustomDraft(job, profile, target, mode);
      const updated = saveJobDraft(id, draft, target);
      res.json(updated);
    } catch (err) {
      const status = err instanceof GeminiApiError ? err.statusCode : 500;
      res.status(status).json({
        error: err instanceof Error ? err.message : 'Failed to generate message draft.',
      });
    }
  });

  app.patch('/api/jobs/:id/draft', (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid job ID.' });
      return;
    }
    const body = req.body ?? {};
    const draft = typeof body.applicationDraft === 'string' ? body.applicationDraft : '';
    const target =
      typeof body.draftTarget === 'string' && body.draftTarget.trim()
        ? body.draftTarget.trim()
        : 'Portal / Email';
    const updated = saveJobDraft(id, draft, target);
    if (!updated) {
      res.status(404).json({ error: 'Job offer not found.' });
      return;
    }
    res.json(updated);
  });

  app.patch('/api/jobs/:id/stage', (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid job ID.' });
      return;
    }
    const body = req.body ?? {};
    const stage = body.stage as JobStage;
    if (!VALID_STAGES.has(stage)) {
      res.status(400).json({ error: 'Invalid recruitment stage.' });
      return;
    }

    const updated = updateJobStage(id, {
      stage,
      note: typeof body.note === 'string' ? body.note : undefined,
      cvVersion: typeof body.cvVersion === 'string' ? body.cvVersion : undefined,
      channel: typeof body.channel === 'string' ? body.channel : undefined,
      recruiterContact: typeof body.recruiterContact === 'string' ? body.recruiterContact : undefined,
    });

    if (!updated) {
      res.status(404).json({ error: 'Job offer not found.' });
      return;
    }
    res.json(updated);
  });

  app.post('/api/jobs/:id/follow-up', (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid job ID.' });
      return;
    }
    const body = req.body ?? {};
    const updated = logJobFollowUp(
      id,
      typeof body.note === 'string' ? body.note : '',
      typeof body.channel === 'string' ? body.channel : undefined
    );
    if (!updated) {
      res.status(404).json({ error: 'Job offer not found.' });
      return;
    }
    res.json(updated);
  });

  app.delete('/api/jobs/:id', (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid job ID.' });
      return;
    }
    const deleted = deleteJob(id);
    if (!deleted) {
      res.status(404).json({ error: 'Job offer not found.' });
      return;
    }
    res.json({ ok: true });
  });

  app.get('/api/import-logs', (_req, res) => {
    res.json(listImportLogs());
  });

  app.get('/api/export', (req, res) => {
    const jobs = listJobs();
    const format = req.query.format === 'csv' ? 'csv' : 'json';

    if (format === 'csv') {
      const headers = [
        'id',
        'title',
        'company',
        'location',
        'workMode',
        'source',
        'stage',
        'matchScore',
        'cvVersion',
        'channel',
        'sentAt',
        'lastStageChangeAt',
        'businessDaysElapsed',
        'needsFollowUp',
        'url',
      ];
      const escapeCsv = (val: unknown) => {
        const s = String(val ?? '');
        return `"${s.replace(/"/g, '""')}"`;
      };
      const rows = [
        headers.join(','),
        ...jobs.map((j) =>
          [
            j.id,
            j.title,
            j.company,
            j.location,
            j.workMode,
            j.source,
            j.stage,
            j.matchScore ?? '',
            j.cvVersion,
            j.channel,
            j.sentAt ?? '',
            j.lastStageChangeAt,
            j.businessDaysElapsed ?? 0,
            j.needsFollowUp ? 'YES' : 'NO',
            j.url,
          ]
            .map(escapeCsv)
            .join(',')
        ),
      ].join('\n');

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="jobseeker-offers.csv"');
      res.send('\uFEFF' + rows);
      return;
    }

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="jobseeker-ssot.json"');
    res.send(JSON.stringify({ exportedAt: new Date().toISOString(), profile: getProfile(), jobs }, null, 2));
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexPath = path.join(distDir, 'index.html');
      if (fs.existsSync(indexPath)) {
        res.sendFile(indexPath);
      } else {
        res.status(404).send('Build not found');
      }
    });
  }

  app.use((err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err && typeof err === 'object' && 'type' in err && (err as { type?: string }).type === 'entity.too.large') {
      res.status(413).json({ error: 'Uploaded file exceeds the 10 MB size limit.' });
      return;
    }
    next(err);
  });

  const HOST = process.env.HOST || '127.0.0.1';
  app.listen(PORT, HOST, () => {
    console.log(`Server listening on http://${HOST}:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
