import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  CandidateProfile,
  HistoryEntry,
  ImportLog,
  JobOffer,
  JobStage,
  WorkMode,
} from '../src/types.ts';
import {
  computeBusinessDaysBetween,
  computeOfferHashes,
  normalizeWorkMode,
  sanitizeHttpUrl,
} from './dedup.ts';

const DATA_DIR = path.resolve(process.cwd(), 'data');
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

const DB_PATH = path.join(DATA_DIR, 'job_tracker.db');
const db = new DatabaseSync(DB_PATH);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS profile (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    full_name TEXT NOT NULL,
    headline TEXT NOT NULL,
    cv_text TEXT NOT NULL,
    default_cv_version TEXT NOT NULL,
    preferred_work_modes TEXT NOT NULL,
    min_score_threshold INTEGER NOT NULL DEFAULT 70,
    follow_up_business_days INTEGER NOT NULL DEFAULT 5,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    company TEXT NOT NULL,
    location TEXT NOT NULL,
    work_mode TEXT NOT NULL,
    source TEXT NOT NULL,
    url TEXT NOT NULL,
    canonical_url TEXT NOT NULL,
    url_hash TEXT NOT NULL,
    fingerprint_hash TEXT NOT NULL,
    title_company_hash TEXT NOT NULL,
    description TEXT NOT NULL,
    salary TEXT NOT NULL DEFAULT '',
    stage TEXT NOT NULL DEFAULT 'nowa',
    match_score INTEGER,
    match_summary TEXT NOT NULL DEFAULT '',
    strengths_json TEXT NOT NULL DEFAULT '[]',
    gaps_json TEXT NOT NULL DEFAULT '[]',
    application_draft TEXT NOT NULL DEFAULT '',
    draft_target TEXT NOT NULL DEFAULT 'Rekruter / LinkedIn',
    cv_version TEXT NOT NULL DEFAULT '',
    channel TEXT NOT NULL DEFAULT '',
    recruiter_contact TEXT NOT NULL DEFAULT '',
    sent_at TEXT,
    last_follow_up_at TEXT,
    last_stage_change_at TEXT NOT NULL,
    duplicate_sources_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_jobs_url_hash ON jobs(url_hash);
  CREATE INDEX IF NOT EXISTS idx_jobs_fingerprint_hash ON jobs(fingerprint_hash);
  CREATE INDEX IF NOT EXISTS idx_jobs_title_company_hash ON jobs(title_company_hash);
  CREATE INDEX IF NOT EXISTS idx_jobs_stage ON jobs(stage);

  CREATE TABLE IF NOT EXISTS job_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id INTEGER NOT NULL,
    from_stage TEXT,
    to_stage TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    cv_version TEXT NOT NULL DEFAULT '',
    channel TEXT NOT NULL DEFAULT '',
    event_type TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS import_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source_name TEXT NOT NULL,
    total_fetched INTEGER NOT NULL,
    added_count INTEGER NOT NULL,
    duplicate_count INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS dismissed_offers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    url_hash TEXT NOT NULL,
    fingerprint_hash TEXT NOT NULL,
    title_company_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
`);

function daysAgoIso(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return d.toISOString();
}

function seedInitialData() {
  const profileCount = db.prepare('SELECT COUNT(*) as cnt FROM profile').get() as { cnt: number };
  if (profileCount.cnt === 0) {
    const now = new Date().toISOString();
    const defaultCv = 'Paste your CV here (or upload a PDF in the CV settings).';

    db.prepare(`
      INSERT INTO profile (
        id, full_name, headline, cv_text, default_cv_version,
        preferred_work_modes, min_score_threshold, follow_up_business_days, updated_at
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'Your Name',
      'Your headline',
      defaultCv,
      'CV.pdf',
      JSON.stringify(['zdalnie', 'hybrydowo']),
      70,
      5,
      now
    );
  }
}

seedInitialData();

function safeJsonParse<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function mapJobRow(row: Record<string, unknown>, followUpDays: number): JobOffer {
  const stage = String(row.stage) as JobStage;
  const referenceDate =
    (row.last_follow_up_at as string | null) ||
    (row.last_stage_change_at as string) ||
    (row.sent_at as string | null);

  const activeStages = new Set<JobStage>(['wysłane', 'screening', 'rozmowa_techniczna']);
  const businessDaysElapsed = activeStages.has(stage)
    ? computeBusinessDaysBetween(referenceDate)
    : 0;
  const needsFollowUp = activeStages.has(stage) && businessDaysElapsed >= followUpDays;

  return {
    id: Number(row.id),
    title: String(row.title),
    company: String(row.company),
    location: String(row.location),
    workMode: String(row.work_mode) as WorkMode,
    source: String(row.source),
    url: String(row.url),
    canonicalUrl: String(row.canonical_url),
    urlHash: String(row.url_hash),
    fingerprintHash: String(row.fingerprint_hash),
    description: String(row.description),
    salary: String(row.salary ?? ''),
    stage,
    matchScore: row.match_score !== null && row.match_score !== undefined ? Number(row.match_score) : null,
    matchSummary: String(row.match_summary ?? ''),
    strengths: safeJsonParse<string[]>(String(row.strengths_json ?? '[]'), []),
    gaps: safeJsonParse<string[]>(String(row.gaps_json ?? '[]'), []),
    applicationDraft: String(row.application_draft ?? ''),
    draftTarget: String(row.draft_target ?? 'Recruiter / LinkedIn'),
    cvVersion: String(row.cv_version ?? ''),
    channel: String(row.channel ?? ''),
    recruiterContact: String(row.recruiter_contact ?? ''),
    sentAt: (row.sent_at as string | null) ?? null,
    lastFollowUpAt: (row.last_follow_up_at as string | null) ?? null,
    lastStageChangeAt: String(row.last_stage_change_at),
    duplicateSources: safeJsonParse<string[]>(String(row.duplicate_sources_json ?? '[]'), []),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    businessDaysElapsed,
    needsFollowUp,
  };
}

export function getProfile(): CandidateProfile {
  const row = db.prepare('SELECT * FROM profile WHERE id = 1').get() as Record<string, unknown>;
  return {
    fullName: String(row.full_name),
    headline: String(row.headline),
    cvText: String(row.cv_text),
    defaultCvVersion: String(row.default_cv_version),
    preferredWorkModes: safeJsonParse<WorkMode[]>(String(row.preferred_work_modes), ['zdalnie']),
    minScoreThreshold: Number(row.min_score_threshold),
    followUpBusinessDays: Number(row.follow_up_business_days),
    updatedAt: String(row.updated_at),
  };
}

export function updateProfile(input: Partial<CandidateProfile>): CandidateProfile {
  const current = getProfile();
  const now = new Date().toISOString();
  const next: CandidateProfile = {
    fullName: (input.fullName ?? current.fullName).trim() || current.fullName,
    headline: (input.headline ?? current.headline).trim(),
    cvText: (input.cvText ?? current.cvText).trim(),
    defaultCvVersion: (input.defaultCvVersion ?? current.defaultCvVersion).trim() || 'CV_2026.pdf',
    preferredWorkModes: Array.isArray(input.preferredWorkModes)
      ? input.preferredWorkModes
      : current.preferredWorkModes,
    minScoreThreshold:
      typeof input.minScoreThreshold === 'number'
        ? Math.min(100, Math.max(0, Math.round(input.minScoreThreshold)))
        : current.minScoreThreshold,
    followUpBusinessDays:
      typeof input.followUpBusinessDays === 'number'
        ? Math.min(30, Math.max(1, Math.round(input.followUpBusinessDays)))
        : current.followUpBusinessDays,
    updatedAt: now,
  };

  db.prepare(`
    UPDATE profile SET
      full_name = ?,
      headline = ?,
      cv_text = ?,
      default_cv_version = ?,
      preferred_work_modes = ?,
      min_score_threshold = ?,
      follow_up_business_days = ?,
      updated_at = ?
    WHERE id = 1
  `).run(
    next.fullName,
    next.headline,
    next.cvText,
    next.defaultCvVersion,
    JSON.stringify(next.preferredWorkModes),
    next.minScoreThreshold,
    next.followUpBusinessDays,
    next.updatedAt
  );

  return next;
}

export function listJobs(): JobOffer[] {
  const profile = getProfile();
  const rows = db
    .prepare('SELECT * FROM jobs ORDER BY COALESCE(match_score, -1) DESC, last_stage_change_at DESC, id DESC')
    .all() as Array<Record<string, unknown>>;
  return rows.map((row) => mapJobRow(row, profile.followUpBusinessDays));
}

export function getExistingHashSets(): {
  urlHashes: Set<string>;
  fingerprintHashes: Set<string>;
  titleCompanyHashes: Set<string>;
} {
  const rows = db
    .prepare('SELECT url_hash, fingerprint_hash, title_company_hash FROM jobs')
    .all() as Array<Record<string, unknown>>;
  const dismissedRows = db
    .prepare('SELECT url_hash, fingerprint_hash, title_company_hash FROM dismissed_offers')
    .all() as Array<Record<string, unknown>>;

  const urlHashes = new Set<string>();
  const fingerprintHashes = new Set<string>();
  const titleCompanyHashes = new Set<string>();

  for (const r of [...rows, ...dismissedRows]) {
    const u = String(r.url_hash ?? '');
    const f = String(r.fingerprint_hash ?? '');
    const tc = String(r.title_company_hash ?? '');
    if (u) urlHashes.add(u);
    if (f) fingerprintHashes.add(f);
    if (tc) titleCompanyHashes.add(tc);
  }

  return { urlHashes, fingerprintHashes, titleCompanyHashes };
}

export function getJobById(id: number): JobOffer | null {
  const profile = getProfile();
  const row = db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  if (!row) return null;

  const historyRows = db
    .prepare('SELECT * FROM job_history WHERE job_id = ? ORDER BY created_at DESC, id DESC')
    .all(id) as Array<Record<string, unknown>>;

  const job = mapJobRow(row, profile.followUpBusinessDays);
  job.history = historyRows.map((h) => ({
    id: Number(h.id),
    jobId: Number(h.job_id),
    fromStage: (h.from_stage as JobStage | null) ?? null,
    toStage: String(h.to_stage) as JobStage,
    note: String(h.note ?? ''),
    cvVersion: String(h.cv_version ?? ''),
    channel: String(h.channel ?? ''),
    eventType: String(h.event_type) as HistoryEntry['eventType'],
    createdAt: String(h.created_at),
  }));
  return job;
}

export interface CreateOfferInput {
  title: string;
  company: string;
  location?: string;
  workMode?: string;
  source?: string;
  url?: string;
  description?: string;
  salary?: string;
}

export function createOrDeduplicateJob(input: CreateOfferInput): {
  status: 'created' | 'duplicate';
  reason?: string;
  job: JobOffer;
} {
  const title = input.title.trim();
  const company = input.company.trim();
  const description = (input.description ?? '').trim();
  const location = (input.location ?? 'Unspecified').trim() || 'Unspecified';
  const source = (input.source ?? 'Manual').trim() || 'Manual';
  const safeUrl = sanitizeHttpUrl(input.url);
  const workMode = normalizeWorkMode(input.workMode, `${location} ${description} ${title}`);
  const salary = (input.salary ?? '').trim();

  const hashes = computeOfferHashes({
    title,
    company,
    url: safeUrl,
    description,
  });

  // Check duplicate by URL hash OR fingerprint hash OR exact normalized company+title
  let existingRow: Record<string, unknown> | undefined;
  let duplicateReason = '';

  if (hashes.urlHash) {
    existingRow = db
      .prepare('SELECT * FROM jobs WHERE url_hash = ? LIMIT 1')
      .get(hashes.urlHash) as Record<string, unknown> | undefined;
    if (existingRow) {
      duplicateReason = 'Matching canonical job URL';
    }
  }

  if (!existingRow) {
    existingRow = db
      .prepare('SELECT * FROM jobs WHERE fingerprint_hash = ? OR title_company_hash = ? LIMIT 1')
      .get(hashes.fingerprintHash, hashes.titleCompanyHash) as Record<string, unknown> | undefined;
    if (existingRow) {
      duplicateReason = 'Matching content hash (company + title + key terms)';
    }
  }

  const now = new Date().toISOString();

  if (existingRow) {
    const existingId = Number(existingRow.id);
    const prevDups = safeJsonParse<string[]>(String(existingRow.duplicate_sources_json ?? '[]'), []);
    const dupLabel = safeUrl ? `${source} (${safeUrl})` : source;
    if (!prevDups.includes(dupLabel)) {
      prevDups.push(dupLabel);
      db.prepare('UPDATE jobs SET duplicate_sources_json = ?, updated_at = ? WHERE id = ?').run(
        JSON.stringify(prevDups),
        now,
        existingId
      );
      db.prepare(`
        INSERT INTO job_history (job_id, from_stage, to_stage, note, cv_version, channel, event_type, created_at)
        VALUES (?, ?, ?, ?, '', ?, 'duplicate_merged', ?)
      `).run(
        existingId,
        String(existingRow.stage),
        String(existingRow.stage),
        `Blocked duplicate from ${source}: ${duplicateReason}`,
        source,
        now
      );
    }

    return {
      status: 'duplicate',
      reason: duplicateReason,
      job: getJobById(existingId)!,
    };
  }

  const res = db
    .prepare(`
      INSERT INTO jobs (
        title, company, location, work_mode, source, url, canonical_url,
        url_hash, fingerprint_hash, title_company_hash, description, salary,
        stage, last_stage_change_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'nowa', ?, ?, ?)
    `)
    .run(
      title,
      company,
      location,
      workMode,
      source,
      safeUrl,
      hashes.canonicalUrl,
      hashes.urlHash,
      hashes.fingerprintHash,
      hashes.titleCompanyHash,
      description,
      salary,
      now,
      now,
      now
    );

  const newId = Number(res.lastInsertRowid);
  db.prepare(`
    INSERT INTO job_history (job_id, from_stage, to_stage, note, cv_version, channel, event_type, created_at)
    VALUES (?, NULL, 'nowa', ?, '', ?, 'created', ?)
  `).run(newId, `Added from ${source}`, source, now);

  return {
    status: 'created',
    job: getJobById(newId)!,
  };
}

export function saveJobAnalysis(
  id: number,
  analysis: {
    matchScore: number;
    matchSummary: string;
    strengths: string[];
    gaps: string[];
    applicationDraft: string;
    draftTarget?: string;
  }
): JobOffer | null {
  const existing = getJobById(id);
  if (!existing) return null;

  const now = new Date().toISOString();
  db.prepare(`
    UPDATE jobs SET
      match_score = ?,
      match_summary = ?,
      strengths_json = ?,
      gaps_json = ?,
      application_draft = ?,
      draft_target = ?,
      updated_at = ?
    WHERE id = ?
  `).run(
    Math.min(100, Math.max(0, Math.round(analysis.matchScore))),
    analysis.matchSummary,
    JSON.stringify(analysis.strengths),
    JSON.stringify(analysis.gaps),
    analysis.applicationDraft,
    analysis.draftTarget ?? existing.draftTarget,
    now,
    id
  );

  return getJobById(id);
}

export function saveJobDescription(id: number, description: string, salary?: string): JobOffer | null {
  const existing = getJobById(id);
  if (!existing) return null;
  const nextDesc =
    description.trim().length > existing.description.trim().length
      ? description.trim()
      : existing.description;
  const nextSalary = !existing.salary.trim() && salary?.trim() ? salary.trim() : existing.salary;
  const now = new Date().toISOString();
  db.prepare(`
    UPDATE jobs SET description = ?, salary = ?, updated_at = ? WHERE id = ?
  `).run(nextDesc, nextSalary, now, id);
  return getJobById(id);
}

export function saveJobDraft(id: number, applicationDraft: string, draftTarget: string): JobOffer | null {
  const existing = getJobById(id);
  if (!existing) return null;
  const now = new Date().toISOString();
  db.prepare(`
    UPDATE jobs SET application_draft = ?, draft_target = ?, updated_at = ? WHERE id = ?
  `).run(applicationDraft, draftTarget, now, id);
  return getJobById(id);
}

export function updateJobStage(
  id: number,
  payload: {
    stage: JobStage;
    note?: string;
    cvVersion?: string;
    channel?: string;
    recruiterContact?: string;
  }
): JobOffer | null {
  const existing = getJobById(id);
  if (!existing) return null;

  const now = new Date().toISOString();
  const nextCvVersion = payload.cvVersion !== undefined ? payload.cvVersion.trim() : existing.cvVersion;
  const nextChannel = payload.channel !== undefined ? payload.channel.trim() : existing.channel;
  const nextContact =
    payload.recruiterContact !== undefined ? payload.recruiterContact.trim() : existing.recruiterContact;

  const sentAt =
    payload.stage === 'wysłane' && !existing.sentAt
      ? now
      : existing.sentAt;

  const isCvSendTransition = payload.stage === 'wysłane' && existing.stage !== 'wysłane';
  const eventType = isCvSendTransition ? 'cv_sent' : 'status_change';

  db.prepare(`
    UPDATE jobs SET
      stage = ?,
      cv_version = ?,
      channel = ?,
      recruiter_contact = ?,
      sent_at = ?,
      last_stage_change_at = ?,
      updated_at = ?
    WHERE id = ?
  `).run(payload.stage, nextCvVersion, nextChannel, nextContact, sentAt, now, now, id);

  db.prepare(`
    INSERT INTO job_history (job_id, from_stage, to_stage, note, cv_version, channel, event_type, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    existing.stage,
    payload.stage,
    (payload.note ?? '').trim(),
    nextCvVersion,
    nextChannel,
    eventType,
    now
  );

  return getJobById(id);
}

export function logJobFollowUp(id: number, note: string, channel?: string): JobOffer | null {
  const existing = getJobById(id);
  if (!existing) return null;
  const now = new Date().toISOString();
  const usedChannel = (channel ?? existing.channel) || 'Email / LinkedIn';

  db.prepare(`
    UPDATE jobs SET last_follow_up_at = ?, updated_at = ? WHERE id = ?
  `).run(now, now, id);

  db.prepare(`
    INSERT INTO job_history (job_id, from_stage, to_stage, note, cv_version, channel, event_type, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 'follow_up', ?)
  `).run(
    id,
    existing.stage,
    existing.stage,
    note.trim() || 'Sent a polite follow-up regarding the application.',
    existing.cvVersion,
    usedChannel,
    now
  );

  return getJobById(id);
}

export function deleteJob(id: number): boolean {
  const row = db
    .prepare('SELECT url_hash, fingerprint_hash, title_company_hash FROM jobs WHERE id = ?')
    .get(id) as Record<string, unknown> | undefined;
  const res = db.prepare('DELETE FROM jobs WHERE id = ?').run(id);
  if (res.changes > 0 && row) {
    db.prepare(`
      INSERT INTO dismissed_offers (url_hash, fingerprint_hash, title_company_hash, created_at)
      VALUES (?, ?, ?, ?)
    `).run(
      String(row.url_hash ?? ''),
      String(row.fingerprint_hash ?? ''),
      String(row.title_company_hash ?? ''),
      new Date().toISOString()
    );
  }
  return res.changes > 0;
}

export function clearSampleJobs(): number {
  const res = db
    .prepare("DELETE FROM jobs WHERE source IN ('Przykład lokalny', 'Local example')")
    .run();
  return Number(res.changes);
}

export function recordImportLog(sourceName: string, totalFetched: number, addedCount: number, duplicateCount: number) {
  db.prepare(`
    INSERT INTO import_logs (source_name, total_fetched, added_count, duplicate_count, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(sourceName, totalFetched, addedCount, duplicateCount, new Date().toISOString());
}

export function listImportLogs(): ImportLog[] {
  const rows = db
    .prepare('SELECT * FROM import_logs ORDER BY id DESC LIMIT 20')
    .all() as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    id: Number(r.id),
    sourceName: String(r.source_name),
    totalFetched: Number(r.total_fetched),
    addedCount: Number(r.added_count),
    duplicateCount: Number(r.duplicate_count),
    createdAt: String(r.created_at),
  }));
}
