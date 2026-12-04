import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
  writeBatch,
  type Unsubscribe,
} from 'firebase/firestore';
import type {
  CandidateProfile,
  HistoryEntry,
  ImportLog,
  JobOffer,
  JobStage,
  WorkMode,
} from '../types.ts';
import { db, handleFirestoreError, OperationType } from './firebase.ts';

function isTransientFirestoreError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err ?? '')).toLowerCase();
  return (
    msg.includes('client is offline') ||
    msg.includes('unavailable') ||
    msg.includes('could not reach cloud firestore') ||
    msg.includes('deadline-exceeded')
  );
}

async function withFirestoreRetry<T>(fn: () => Promise<T>, maxAttempts = 4): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!isTransientFirestoreError(err) || attempt === maxAttempts) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 600 * attempt));
    }
  }
  throw lastErr;
}

const VALID_WORK_MODES = new Set<WorkMode>([
  'zdalnie',
  'hybrydowo',
  'stacjonarnie',
  'nieokreślony',
]);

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

function clampStr(val: unknown, maxLen: number, fallback = ''): string {
  const raw = typeof val === 'string' ? val : val === null || val === undefined ? '' : String(val);
  const effective = raw.trim() ? raw : fallback;
  return effective.slice(0, maxLen);
}

function clampStrArray(arr: unknown, maxItems: number, maxItemLen = 500): string[] {
  if (!Array.isArray(arr)) return [];
  return arr
    .map((x) => clampStr(x, maxItemLen).trim())
    .filter(Boolean)
    .slice(0, maxItems);
}

function toIsoString(val: unknown): string {
  if (val instanceof Timestamp) {
    return val.toDate().toISOString();
  }
  if (typeof val === 'string' && val.trim()) {
    return val;
  }
  return new Date().toISOString();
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

export function enrichJobWithFollowUp(
  job: JobOffer,
  followUpBusinessDays: number
): JobOffer {
  const activeStage = ['wysłane', 'screening', 'rozmowa_techniczna'].includes(job.stage);
  const referenceDate = job.lastFollowUpAt ?? job.sentAt ?? job.lastStageChangeAt;
  const businessDaysElapsed = activeStage ? computeBusinessDaysBetween(referenceDate) : 0;
  const needsFollowUp = activeStage && businessDaysElapsed >= followUpBusinessDays;
  return {
    ...job,
    businessDaysElapsed,
    needsFollowUp,
  };
}

let localDocSeq = 0;

function makeDocId(prefix: string, seed?: string): string {
  const cleanSeed = (seed ?? '')
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 24);
  if (cleanSeed) {
    return `${prefix}_${cleanSeed}`;
  }
  localDocSeq = (localDocSeq + 1) % 10000;
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now()}_${localDocSeq}_${rand}`;
}

export function sanitizeJobDocId(fingerprintHash: string, fallbackKey = ''): string {
  const hashClean = fingerprintHash.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
  if (hashClean) return `j_${hashClean}`;
  return makeDocId('j', fallbackKey);
}

function mapProfileDoc(data: Record<string, unknown>): CandidateProfile {
  const rawModes = Array.isArray(data.preferredWorkModes) ? data.preferredWorkModes : ['zdalnie'];
  const preferredWorkModes = rawModes
    .map((m) => String(m) as WorkMode)
    .filter((m) => VALID_WORK_MODES.has(m))
    .slice(0, 4);

  return {
    fullName: clampStr(data.fullName, 160),
    headline: clampStr(data.headline, 240),
    cvText: clampStr(data.cvText, 30000),
    defaultCvVersion: clampStr(data.defaultCvVersion, 160, 'CV.pdf'),
    preferredWorkModes: preferredWorkModes.length > 0 ? preferredWorkModes : ['zdalnie'],
    minScoreThreshold: Math.min(100, Math.max(0, Number(data.minScoreThreshold ?? 70))),
    followUpBusinessDays: Math.min(30, Math.max(1, Number(data.followUpBusinessDays ?? 5))),
    updatedAt: toIsoString(data.updatedAt),
  };
}

function mapJobDoc(docId: string, data: Record<string, unknown>, followUpBusinessDays = 5): JobOffer {
  const rawWorkMode = String(data.workMode ?? 'nieokreślony') as WorkMode;
  const rawStage = String(data.stage ?? 'nowa') as JobStage;
  const matchScore =
    data.matchScore === null || data.matchScore === undefined
      ? null
      : Math.min(100, Math.max(0, Math.round(Number(data.matchScore))));

  const base: JobOffer = {
    id: Number(data.numericId) || 1,
    docId,
    title: clampStr(data.title, 300),
    company: clampStr(data.company, 200),
    location: clampStr(data.location, 240, 'Unspecified'),
    workMode: VALID_WORK_MODES.has(rawWorkMode) ? rawWorkMode : 'nieokreślony',
    source: clampStr(data.source, 120, 'Manual'),
    url: clampStr(data.url, 2000),
    canonicalUrl: clampStr(data.canonicalUrl, 2000),
    urlHash: clampStr(data.urlHash, 128),
    fingerprintHash: clampStr(data.fingerprintHash, 128),
    titleCompanyHash: clampStr(data.titleCompanyHash, 128),
    description: clampStr(data.description, 15000),
    salary: clampStr(data.salary, 200),
    stage: VALID_STAGES.has(rawStage) ? rawStage : 'nowa',
    matchScore,
    matchSummary: clampStr(data.matchSummary, 2000),
    strengths: clampStrArray(data.strengths, 20),
    gaps: clampStrArray(data.gaps, 20),
    applicationDraft: clampStr(data.applicationDraft, 8000),
    draftTarget: clampStr(data.draftTarget, 160, 'Recruiter / LinkedIn'),
    cvVersion: clampStr(data.cvVersion, 160),
    channel: clampStr(data.channel, 160),
    recruiterContact: clampStr(data.recruiterContact, 240),
    sentAt: data.sentAt ? clampStr(data.sentAt, 64) : null,
    lastFollowUpAt: data.lastFollowUpAt ? clampStr(data.lastFollowUpAt, 64) : null,
    lastStageChangeAt: clampStr(data.lastStageChangeAt, 64, new Date().toISOString()),
    duplicateSources: clampStrArray(data.duplicateSources, 30),
    createdAt: toIsoString(data.createdAt),
    updatedAt: toIsoString(data.updatedAt),
  };

  return enrichJobWithFollowUp(base, followUpBusinessDays);
}

export const DEFAULT_EMPTY_PROFILE: CandidateProfile = {
  fullName: 'Your Name',
  headline: 'Target Role / Specialization',
  cvText: '',
  defaultCvVersion: 'CV.pdf',
  preferredWorkModes: ['zdalnie', 'hybrydowo'],
  minScoreThreshold: 70,
  followUpBusinessDays: 5,
  updatedAt: new Date().toISOString(),
};

export async function ensureUserWorkspaceInitialized(uid: string): Promise<void> {
  const profilePath = `users/${uid}/profile/main`;
  const profileRef = doc(db, 'users', uid, 'profile', 'main');

  let snap;
  try {
    snap = await withFirestoreRetry(() => getDoc(profileRef));
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, profilePath);
  }

  if (snap.exists()) {
    return;
  }

  // First time signing in to Firestore: attempt one-time migration from local container SQLite if present
  let bootstrapProfile: CandidateProfile = DEFAULT_EMPTY_PROFILE;
  let bootstrapJobs: JobOffer[] = [];
  let bootstrapLogs: ImportLog[] = [];

  try {
    const res = await fetch('/api/bootstrap-local');
    if (res.ok) {
      const data = (await res.json()) as {
        profile?: CandidateProfile;
        jobs?: JobOffer[];
        importLogs?: ImportLog[];
      };
      if (data.profile) bootstrapProfile = data.profile;
      if (Array.isArray(data.jobs)) bootstrapJobs = data.jobs;
      if (Array.isArray(data.importLogs)) bootstrapLogs = data.importLogs;
    }
  } catch {
    // Non-blocking fallback to clean profile
  }

  try {
    const modes = bootstrapProfile.preferredWorkModes
      .filter((m) => VALID_WORK_MODES.has(m))
      .slice(0, 4);

    await withFirestoreRetry(() =>
      setDoc(profileRef, {
        ownerId: uid,
        fullName: clampStr(bootstrapProfile.fullName, 160, 'Your Name'),
        headline: clampStr(bootstrapProfile.headline, 240, 'Target Role'),
        cvText: clampStr(bootstrapProfile.cvText, 30000),
        defaultCvVersion: clampStr(bootstrapProfile.defaultCvVersion, 160, 'CV.pdf'),
        preferredWorkModes: modes.length > 0 ? modes : ['zdalnie'],
        minScoreThreshold: Math.min(100, Math.max(0, Math.round(bootstrapProfile.minScoreThreshold || 70))),
        followUpBusinessDays: Math.min(30, Math.max(1, Math.round(bootstrapProfile.followUpBusinessDays || 5))),
        updatedAt: serverTimestamp(),
      })
    );
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, profilePath);
  }

  if (bootstrapJobs.length > 0 || bootstrapLogs.length > 0) {
    try {
      let batch = writeBatch(db);
      let opCount = 0;

      const commitIfFull = async () => {
        if (opCount >= 380) {
          await batch.commit();
          batch = writeBatch(db);
          opCount = 0;
        }
      };

      for (let idx = 0; idx < bootstrapJobs.length; idx += 1) {
        const j = bootstrapJobs[idx];
        const fp = clampStr(j.fingerprintHash || `legacy_${j.id}`, 128, `legacy_${j.id}`);
        const tc = clampStr(j.titleCompanyHash || `tc_${j.id}`, 128, `tc_${j.id}`);
        const jobDocId = sanitizeJobDocId(fp, String(j.id));
        const jobRef = doc(db, 'users', uid, 'jobs', jobDocId);

        batch.set(jobRef, {
          ownerId: uid,
          numericId: Math.max(1, Number(j.id) || idx + 1),
          title: clampStr(j.title, 300, 'Untitled Role'),
          company: clampStr(j.company, 200, 'Unknown Company'),
          location: clampStr(j.location, 240, 'Unspecified'),
          workMode: VALID_WORK_MODES.has(j.workMode) ? j.workMode : 'nieokreślony',
          source: clampStr(j.source, 120, 'Imported'),
          url: clampStr(j.url, 2000),
          canonicalUrl: clampStr(j.canonicalUrl, 2000),
          urlHash: clampStr(j.urlHash, 128),
          fingerprintHash: fp,
          titleCompanyHash: tc,
          description: clampStr(j.description, 15000),
          salary: clampStr(j.salary, 200),
          stage: VALID_STAGES.has(j.stage) ? j.stage : 'nowa',
          matchScore:
            j.matchScore === null || j.matchScore === undefined
              ? null
              : Math.min(100, Math.max(0, Math.round(Number(j.matchScore)))),
          matchSummary: clampStr(j.matchSummary, 2000),
          strengths: clampStrArray(j.strengths, 20),
          gaps: clampStrArray(j.gaps, 20),
          applicationDraft: clampStr(j.applicationDraft, 8000),
          draftTarget: clampStr(j.draftTarget, 160, 'Recruiter / LinkedIn'),
          cvVersion: clampStr(j.cvVersion, 160),
          channel: clampStr(j.channel, 160),
          recruiterContact: clampStr(j.recruiterContact, 240),
          sentAt: j.sentAt ? clampStr(j.sentAt, 64) : null,
          lastFollowUpAt: j.lastFollowUpAt ? clampStr(j.lastFollowUpAt, 64) : null,
          lastStageChangeAt: clampStr(j.lastStageChangeAt, 64, new Date().toISOString()),
          duplicateSources: clampStrArray(j.duplicateSources, 30),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        opCount += 1;

        const historyEntries = Array.isArray(j.history) ? j.history : [];
        for (let hIdx = 0; hIdx < historyEntries.length; hIdx += 1) {
          const h = historyEntries[hIdx];
          const histId = `h_mig_${j.id}_${h.id ?? hIdx}`;
          const histRef = doc(db, 'users', uid, 'jobs', jobDocId, 'history', histId);
          batch.set(histRef, {
            ownerId: uid,
            jobDocId,
            fromStage: h.fromStage && VALID_STAGES.has(h.fromStage) ? h.fromStage : null,
            toStage: VALID_STAGES.has(h.toStage) ? h.toStage : 'nowa',
            note: clampStr(h.note, 1000),
            cvVersion: clampStr(h.cvVersion, 160),
            channel: clampStr(h.channel, 160),
            eventType: h.eventType || 'created',
            createdAt: serverTimestamp(),
          });
          opCount += 1;
        }

        await commitIfFull();
      }

      for (let lIdx = 0; lIdx < bootstrapLogs.length; lIdx += 1) {
        const l = bootstrapLogs[lIdx];
        const logId = `log_mig_${l.id ?? lIdx}`;
        const logRef = doc(db, 'users', uid, 'importLogs', logId);
        batch.set(logRef, {
          ownerId: uid,
          sourceName: clampStr(l.sourceName, 160, 'Import'),
          totalFetched: Math.max(0, Number(l.totalFetched) || 0),
          addedCount: Math.max(0, Number(l.addedCount) || 0),
          duplicateCount: Math.max(0, Number(l.duplicateCount) || 0),
          createdAt: serverTimestamp(),
        });
        opCount += 1;
        await commitIfFull();
      }

      if (opCount > 0) {
        await batch.commit();
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `users/${uid}/jobs`);
    }
  }
}

export function subscribeProfile(
  uid: string,
  onData: (profile: CandidateProfile | null) => void,
  onError?: (err: Error) => void
): Unsubscribe {
  const path = `users/${uid}/profile/main`;
  const ref = doc(db, 'users', uid, 'profile', 'main');
  return onSnapshot(
    ref,
    (snap) => {
      if (!snap.exists()) {
        onData(null);
        return;
      }
      onData(mapProfileDoc(snap.data() as Record<string, unknown>));
    },
    (err) => {
      try {
        handleFirestoreError(err, OperationType.GET, path);
      } catch (wrapped) {
        onError?.(wrapped as Error);
      }
    }
  );
}

export function subscribeJobs(
  uid: string,
  followUpBusinessDays: number,
  onData: (jobs: JobOffer[]) => void,
  onError?: (err: Error) => void
): Unsubscribe {
  const path = `users/${uid}/jobs`;
  const q = query(collection(db, 'users', uid, 'jobs'), where('ownerId', '==', uid));
  return onSnapshot(
    q,
    (snap) => {
      const list = snap.docs.map((d) =>
        mapJobDoc(d.id, d.data() as Record<string, unknown>, followUpBusinessDays)
      );
      list.sort((a, b) => {
        const sA = a.matchScore ?? -1;
        const sB = b.matchScore ?? -1;
        if (sA !== sB) return sB - sA;
        if (a.lastStageChangeAt !== b.lastStageChangeAt) {
          return b.lastStageChangeAt.localeCompare(a.lastStageChangeAt);
        }
        return b.id - a.id;
      });
      onData(list);
    },
    (err) => {
      try {
        handleFirestoreError(err, OperationType.LIST, path);
      } catch (wrapped) {
        onError?.(wrapped as Error);
      }
    }
  );
}

export function subscribeImportLogs(
  uid: string,
  onData: (logs: ImportLog[]) => void,
  onError?: (err: Error) => void
): Unsubscribe {
  const path = `users/${uid}/importLogs`;
  const q = query(collection(db, 'users', uid, 'importLogs'), where('ownerId', '==', uid));
  return onSnapshot(
    q,
    (snap) => {
      const list: ImportLog[] = snap.docs.map((d, i) => {
        const data = d.data() as Record<string, unknown>;
        return {
          id: i + 1,
          sourceName: clampStr(data.sourceName, 160),
          totalFetched: Number(data.totalFetched) || 0,
          addedCount: Number(data.addedCount) || 0,
          duplicateCount: Number(data.duplicateCount) || 0,
          createdAt: toIsoString(data.createdAt),
        };
      });
      list.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      onData(list.slice(0, 50));
    },
    (err) => {
      try {
        handleFirestoreError(err, OperationType.LIST, path);
      } catch (wrapped) {
        onError?.(wrapped as Error);
      }
    }
  );
}

export interface DismissedOfferRecord {
  docId: string;
  urlHash: string;
  fingerprintHash: string;
  titleCompanyHash: string;
}

export function subscribeDismissedOffers(
  uid: string,
  onData: (items: DismissedOfferRecord[]) => void,
  onError?: (err: Error) => void
): Unsubscribe {
  const path = `users/${uid}/dismissedOffers`;
  const q = query(collection(db, 'users', uid, 'dismissedOffers'), where('ownerId', '==', uid));
  return onSnapshot(
    q,
    (snap) => {
      const items: DismissedOfferRecord[] = snap.docs.map((d) => {
        const data = d.data() as Record<string, unknown>;
        return {
          docId: d.id,
          urlHash: clampStr(data.urlHash, 128),
          fingerprintHash: clampStr(data.fingerprintHash, 128),
          titleCompanyHash: clampStr(data.titleCompanyHash, 128),
        };
      });
      onData(items);
    },
    (err) => {
      try {
        handleFirestoreError(err, OperationType.LIST, path);
      } catch (wrapped) {
        onError?.(wrapped as Error);
      }
    }
  );
}

export function buildExistingHashesPayload(
  jobs: JobOffer[],
  dismissedOffers: DismissedOfferRecord[] = []
): {
  urlHashes: string[];
  fingerprintHashes: string[];
  titleCompanyHashes: string[];
} {
  const urlHashes = new Set<string>();
  const fingerprintHashes = new Set<string>();
  const titleCompanyHashes = new Set<string>();

  for (const j of jobs) {
    if (j.urlHash) urlHashes.add(j.urlHash);
    if (j.fingerprintHash) fingerprintHashes.add(j.fingerprintHash);
    if (j.titleCompanyHash) titleCompanyHashes.add(j.titleCompanyHash);
  }
  for (const d of dismissedOffers) {
    if (d.urlHash) urlHashes.add(d.urlHash);
    if (d.fingerprintHash) fingerprintHashes.add(d.fingerprintHash);
    if (d.titleCompanyHash) titleCompanyHashes.add(d.titleCompanyHash);
  }

  return {
    urlHashes: Array.from(urlHashes),
    fingerprintHashes: Array.from(fingerprintHashes),
    titleCompanyHashes: Array.from(titleCompanyHashes),
  };
}

export function isOfferDismissed(
  item: Pick<PreparedOfferInput, 'urlHash' | 'fingerprintHash' | 'titleCompanyHash'>,
  dismissedOffers: DismissedOfferRecord[]
): boolean {
  if (dismissedOffers.length === 0) return false;
  return dismissedOffers.some(
    (d) =>
      (Boolean(item.urlHash) && Boolean(d.urlHash) && d.urlHash === item.urlHash) ||
      (Boolean(item.fingerprintHash) && d.fingerprintHash === item.fingerprintHash) ||
      (Boolean(item.titleCompanyHash) &&
        Boolean(d.titleCompanyHash) &&
        d.titleCompanyHash === item.titleCompanyHash)
  );
}

export async function fetchJobHistory(uid: string, jobDocId: string): Promise<HistoryEntry[]> {
  const path = `users/${uid}/jobs/${jobDocId}/history`;
  try {
    const q = query(
      collection(db, 'users', uid, 'jobs', jobDocId, 'history'),
      where('ownerId', '==', uid)
    );
    const snap = await withFirestoreRetry(() => getDocs(q));
    const entries: HistoryEntry[] = snap.docs.map((d, idx) => {
      const data = d.data() as Record<string, unknown>;
      return {
        id: idx + 1,
        jobId: 0,
        fromStage: (data.fromStage as JobStage | null) ?? null,
        toStage: (String(data.toStage) as JobStage) || 'nowa',
        note: clampStr(data.note, 1000),
        cvVersion: clampStr(data.cvVersion, 160),
        channel: clampStr(data.channel, 160),
        eventType: (String(data.eventType) as HistoryEntry['eventType']) || 'status_change',
        createdAt: toIsoString(data.createdAt),
      };
    });
    entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return entries;
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function saveProfileCloud(
  uid: string,
  payload: Omit<CandidateProfile, 'updatedAt'>
): Promise<CandidateProfile> {
  const path = `users/${uid}/profile/main`;
  const ref = doc(db, 'users', uid, 'profile', 'main');
  const modes = payload.preferredWorkModes.filter((m) => VALID_WORK_MODES.has(m)).slice(0, 4);

  const fields = {
    fullName: clampStr(payload.fullName, 160, 'Your Name'),
    headline: clampStr(payload.headline, 240),
    cvText: clampStr(payload.cvText, 30000),
    defaultCvVersion: clampStr(payload.defaultCvVersion, 160, 'CV.pdf'),
    preferredWorkModes: modes.length > 0 ? modes : (['zdalnie'] as WorkMode[]),
    minScoreThreshold: Math.min(100, Math.max(0, Math.round(Number(payload.minScoreThreshold) || 70))),
    followUpBusinessDays: Math.min(
      30,
      Math.max(1, Math.round(Number(payload.followUpBusinessDays) || 5))
    ),
    updatedAt: serverTimestamp(),
  };

  try {
    const snap = await withFirestoreRetry(() => getDoc(ref));
    if (snap.exists()) {
      await withFirestoreRetry(() => updateDoc(ref, fields));
    } else {
      await withFirestoreRetry(() => setDoc(ref, { ownerId: uid, ...fields }));
    }
    return {
      ...fields,
      updatedAt: new Date().toISOString(),
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export interface PreparedOfferInput {
  title: string;
  company: string;
  location: string;
  workMode: WorkMode;
  source: string;
  url: string;
  canonicalUrl: string;
  urlHash: string;
  fingerprintHash: string;
  titleCompanyHash: string;
  description: string;
  salary: string;
  analysis?: {
    matchScore: number;
    matchSummary: string;
    strengths: string[];
    gaps: string[];
    applicationDraft: string;
    draftTarget?: string;
  };
}

export async function createOrDeduplicateJobCloud(
  uid: string,
  existingJobs: JobOffer[],
  item: PreparedOfferInput,
  autoSkipBelow50 = false
): Promise<{ status: 'created' | 'duplicate'; reason?: string; job: JobOffer }> {
  const match = existingJobs.find(
    (j) =>
      (item.urlHash && j.urlHash && j.urlHash === item.urlHash) ||
      j.fingerprintHash === item.fingerprintHash ||
      (item.titleCompanyHash && j.titleCompanyHash && j.titleCompanyHash === item.titleCompanyHash)
  );

  const nowIso = new Date().toISOString();

  if (match && match.docId) {
    const reason =
      item.urlHash && match.urlHash === item.urlHash
        ? 'Matching canonical job URL'
        : 'Matching content hash (company + title + key terms)';
    const dupLabel = item.url ? `${item.source} (${item.url})` : item.source;
    if (!match.duplicateSources.includes(dupLabel) && match.duplicateSources.length < 30) {
      const nextDups = [...match.duplicateSources, clampStr(dupLabel, 400)].slice(0, 30);
      const jobRef = doc(db, 'users', uid, 'jobs', match.docId);
      const histId = makeDocId('h');
      const histRef = doc(db, 'users', uid, 'jobs', match.docId, 'history', histId);
      try {
        const batch = writeBatch(db);
        batch.update(jobRef, {
          duplicateSources: nextDups,
          updatedAt: serverTimestamp(),
        });
        batch.set(histRef, {
          ownerId: uid,
          jobDocId: match.docId,
          fromStage: match.stage,
          toStage: match.stage,
          note: clampStr(`Blocked duplicate from ${item.source}: ${reason}`, 1000),
          cvVersion: '',
          channel: clampStr(item.source, 160),
          eventType: 'duplicate_merged',
          createdAt: serverTimestamp(),
        });
        await batch.commit();
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `users/${uid}/jobs/${match.docId}`);
      }
      return {
        status: 'duplicate',
        reason,
        job: { ...match, duplicateSources: nextDups },
      };
    }
    return { status: 'duplicate', reason, job: match };
  }

  const maxId = existingJobs.reduce((acc, j) => Math.max(acc, j.id), 0);
  const numericId = maxId + 1;
  const jobDocId = sanitizeJobDocId(item.fingerprintHash, String(numericId));
  const jobRef = doc(db, 'users', uid, 'jobs', jobDocId);

  try {
    const existingSnap = await getDoc(jobRef);
    if (existingSnap.exists()) {
      const existingJob = mapJobDoc(
        existingSnap.id,
        existingSnap.data() as Record<string, unknown>
      );
      const reason = 'Matching offer already stored in your cloud workspace';
      const dupLabel = item.url ? `${item.source} (${item.url})` : item.source;
      if (
        !existingJob.duplicateSources.includes(dupLabel) &&
        existingJob.duplicateSources.length < 30
      ) {
        const nextDups = [...existingJob.duplicateSources, clampStr(dupLabel, 400)].slice(0, 30);
        const histRef = doc(db, 'users', uid, 'jobs', existingSnap.id, 'history', makeDocId('h'));
        const batch = writeBatch(db);
        batch.update(jobRef, {
          duplicateSources: nextDups,
          updatedAt: serverTimestamp(),
        });
        batch.set(histRef, {
          ownerId: uid,
          jobDocId: existingSnap.id,
          fromStage: existingJob.stage,
          toStage: existingJob.stage,
          note: clampStr(`Blocked duplicate from ${item.source}: ${reason}`, 1000),
          cvVersion: '',
          channel: clampStr(item.source, 160),
          eventType: 'duplicate_merged',
          createdAt: serverTimestamp(),
        });
        await batch.commit();
        return {
          status: 'duplicate',
          reason,
          job: { ...existingJob, duplicateSources: nextDups },
        };
      }
      return { status: 'duplicate', reason, job: existingJob };
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, `users/${uid}/jobs/${jobDocId}`);
  }

  const hasAnalysis = Boolean(item.analysis);
  const matchScore = hasAnalysis
    ? Math.min(100, Math.max(0, Math.round(item.analysis!.matchScore)))
    : null;
  const shouldAutoSkip = autoSkipBelow50 && matchScore !== null && matchScore < 50;
  const initialStage: JobStage = shouldAutoSkip ? 'pominięta' : 'nowa';

  const jobPayload = {
    ownerId: uid,
    numericId,
    title: clampStr(item.title, 300, 'Untitled Role'),
    company: clampStr(item.company, 200, 'Unknown Company'),
    location: clampStr(item.location, 240, 'Unspecified'),
    workMode: VALID_WORK_MODES.has(item.workMode) ? item.workMode : 'nieokreślony',
    source: clampStr(item.source, 120, 'Manual'),
    url: clampStr(item.url, 2000),
    canonicalUrl: clampStr(item.canonicalUrl, 2000),
    urlHash: clampStr(item.urlHash, 128),
    fingerprintHash: clampStr(item.fingerprintHash, 128),
    titleCompanyHash: clampStr(item.titleCompanyHash, 128),
    description: clampStr(item.description, 15000),
    salary: clampStr(item.salary, 200),
    stage: initialStage,
    matchScore,
    matchSummary: hasAnalysis ? clampStr(item.analysis!.matchSummary, 2000) : '',
    strengths: hasAnalysis ? clampStrArray(item.analysis!.strengths, 20) : [],
    gaps: hasAnalysis ? clampStrArray(item.analysis!.gaps, 20) : [],
    applicationDraft: hasAnalysis ? clampStr(item.analysis!.applicationDraft, 8000) : '',
    draftTarget: hasAnalysis
      ? clampStr(item.analysis!.draftTarget, 160, 'Recruiter / LinkedIn')
      : 'Recruiter / LinkedIn',
    cvVersion: '',
    channel: '',
    recruiterContact: '',
    sentAt: null,
    lastFollowUpAt: null,
    lastStageChangeAt: nowIso,
    duplicateSources: [],
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };

  try {
    const batch = writeBatch(db);
    batch.set(jobRef, jobPayload);

    const createdHistRef = doc(db, 'users', uid, 'jobs', jobDocId, 'history', makeDocId('h'));
    batch.set(createdHistRef, {
      ownerId: uid,
      jobDocId,
      fromStage: null,
      toStage: 'nowa',
      note: clampStr(`Added from ${item.source}`, 1000),
      cvVersion: '',
      channel: clampStr(item.source, 160),
      eventType: 'created',
      createdAt: serverTimestamp(),
    });

    if (shouldAutoSkip) {
      const skipHistRef = doc(db, 'users', uid, 'jobs', jobDocId, 'history', makeDocId('h'));
      batch.set(skipHistRef, {
        ownerId: uid,
        jobDocId,
        fromStage: 'nowa',
        toStage: 'pominięta',
        note: 'Auto-skipped (match below 50/100)',
        cvVersion: '',
        channel: '',
        eventType: 'status_change',
        createdAt: serverTimestamp(),
      });
    }

    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `users/${uid}/jobs/${jobDocId}`);
  }

  return {
    status: 'created',
    job: mapJobDoc(jobDocId, { ...jobPayload, createdAt: nowIso, updatedAt: nowIso }),
  };
}

export async function saveJobAnalysisCloud(
  uid: string,
  job: JobOffer,
  analysis: {
    matchScore: number;
    matchSummary: string;
    strengths: string[];
    gaps: string[];
    applicationDraft: string;
    draftTarget?: string;
  },
  autoSkipIfLow = false,
  enriched?: {
    description?: string;
    salary?: string;
  }
): Promise<JobOffer> {
  if (!job.docId) throw new Error('Missing Firestore document ID.');
  const path = `users/${uid}/jobs/${job.docId}`;
  const jobRef = doc(db, 'users', uid, 'jobs', job.docId);

  const matchScore = Math.min(100, Math.max(0, Math.round(analysis.matchScore)));
  const shouldAutoSkip = autoSkipIfLow && matchScore < 50 && job.stage === 'nowa';
  const nowIso = new Date().toISOString();

  const nextDescription =
    enriched?.description && enriched.description.trim().length > job.description.trim().length
      ? clampStr(enriched.description.trim(), 15000)
      : undefined;
  const nextSalary =
    !job.salary.trim() && enriched?.salary && enriched.salary.trim()
      ? clampStr(enriched.salary.trim(), 200)
      : undefined;

  const updateFields: Record<string, unknown> = {
    matchScore,
    matchSummary: clampStr(analysis.matchSummary, 2000),
    strengths: clampStrArray(analysis.strengths, 20),
    gaps: clampStrArray(analysis.gaps, 20),
    applicationDraft: clampStr(analysis.applicationDraft, 8000),
    draftTarget: clampStr(analysis.draftTarget ?? job.draftTarget, 160, 'Recruiter / LinkedIn'),
    updatedAt: serverTimestamp(),
  };

  if (nextDescription !== undefined) {
    updateFields.description = nextDescription;
  }
  if (nextSalary !== undefined) {
    updateFields.salary = nextSalary;
  }

  if (shouldAutoSkip) {
    updateFields.stage = 'pominięta';
    updateFields.lastStageChangeAt = nowIso;
  }

  try {
    if (shouldAutoSkip) {
      const batch = writeBatch(db);
      batch.update(jobRef, updateFields);
      batch.set(doc(db, 'users', uid, 'jobs', job.docId, 'history', makeDocId('h')), {
        ownerId: uid,
        jobDocId: job.docId,
        fromStage: job.stage,
        toStage: 'pominięta',
        note: 'Auto-skipped (match below 50/100)',
        cvVersion: '',
        channel: '',
        eventType: 'status_change',
        createdAt: serverTimestamp(),
      });
      await batch.commit();
    } else {
      await updateDoc(jobRef, updateFields);
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }

  return {
    ...job,
    description: nextDescription ?? job.description,
    salary: nextSalary ?? job.salary,
    matchScore,
    matchSummary: String(updateFields.matchSummary),
    strengths: updateFields.strengths as string[],
    gaps: updateFields.gaps as string[],
    applicationDraft: String(updateFields.applicationDraft),
    draftTarget: String(updateFields.draftTarget),
    stage: shouldAutoSkip ? 'pominięta' : job.stage,
    lastStageChangeAt: shouldAutoSkip ? nowIso : job.lastStageChangeAt,
    updatedAt: nowIso,
  };
}

export async function saveJobDraftCloud(
  uid: string,
  job: JobOffer,
  applicationDraft: string,
  draftTarget: string
): Promise<JobOffer> {
  if (!job.docId) throw new Error('Missing Firestore document ID.');
  const path = `users/${uid}/jobs/${job.docId}`;
  const jobRef = doc(db, 'users', uid, 'jobs', job.docId);
  const cleanDraft = clampStr(applicationDraft, 8000);
  const cleanTarget = clampStr(draftTarget, 160, 'Portal / Email');

  try {
    await updateDoc(jobRef, {
      applicationDraft: cleanDraft,
      draftTarget: cleanTarget,
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }

  return {
    ...job,
    applicationDraft: cleanDraft,
    draftTarget: cleanTarget,
    updatedAt: new Date().toISOString(),
  };
}

export async function updateJobStageCloud(
  uid: string,
  job: JobOffer,
  payload: {
    stage: JobStage;
    note?: string;
    cvVersion?: string;
    channel?: string;
    recruiterContact?: string;
  },
  followUpBusinessDays: number
): Promise<JobOffer> {
  if (!job.docId) throw new Error('Missing Firestore document ID.');
  const path = `users/${uid}/jobs/${job.docId}`;
  const jobRef = doc(db, 'users', uid, 'jobs', job.docId);
  const nowIso = new Date().toISOString();

  const nextCvVersion = clampStr(
    payload.cvVersion !== undefined ? payload.cvVersion.trim() : job.cvVersion,
    160
  );
  const nextChannel = clampStr(
    payload.channel !== undefined ? payload.channel.trim() : job.channel,
    160
  );
  const nextContact = clampStr(
    payload.recruiterContact !== undefined ? payload.recruiterContact.trim() : job.recruiterContact,
    240
  );
  const sentAt = payload.stage === 'wysłane' && !job.sentAt ? nowIso : job.sentAt;
  const eventType: HistoryEntry['eventType'] =
    payload.stage === 'wysłane' && job.stage !== 'wysłane' ? 'cv_sent' : 'status_change';

  try {
    const batch = writeBatch(db);
    batch.update(jobRef, {
      stage: payload.stage,
      cvVersion: nextCvVersion,
      channel: nextChannel,
      recruiterContact: nextContact,
      sentAt,
      lastFollowUpAt: job.lastFollowUpAt,
      lastStageChangeAt: nowIso,
      updatedAt: serverTimestamp(),
    });
    batch.set(doc(db, 'users', uid, 'jobs', job.docId, 'history', makeDocId('h')), {
      ownerId: uid,
      jobDocId: job.docId,
      fromStage: job.stage,
      toStage: payload.stage,
      note: clampStr((payload.note ?? '').trim(), 1000),
      cvVersion: nextCvVersion,
      channel: nextChannel,
      eventType,
      createdAt: serverTimestamp(),
    });
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }

  return enrichJobWithFollowUp(
    {
      ...job,
      stage: payload.stage,
      cvVersion: nextCvVersion,
      channel: nextChannel,
      recruiterContact: nextContact,
      sentAt,
      lastStageChangeAt: nowIso,
      updatedAt: nowIso,
    },
    followUpBusinessDays
  );
}

export async function logJobFollowUpCloud(
  uid: string,
  job: JobOffer,
  note: string,
  channel: string | undefined,
  followUpBusinessDays: number
): Promise<JobOffer> {
  if (!job.docId) throw new Error('Missing Firestore document ID.');
  const path = `users/${uid}/jobs/${job.docId}`;
  const jobRef = doc(db, 'users', uid, 'jobs', job.docId);
  const nowIso = new Date().toISOString();
  const usedChannel = clampStr((channel ?? job.channel) || 'Email / LinkedIn', 160);

  try {
    const batch = writeBatch(db);
    batch.update(jobRef, {
      stage: job.stage,
      cvVersion: job.cvVersion,
      channel: usedChannel,
      recruiterContact: job.recruiterContact,
      sentAt: job.sentAt,
      lastFollowUpAt: nowIso,
      lastStageChangeAt: job.lastStageChangeAt,
      updatedAt: serverTimestamp(),
    });
    batch.set(doc(db, 'users', uid, 'jobs', job.docId, 'history', makeDocId('h')), {
      ownerId: uid,
      jobDocId: job.docId,
      fromStage: job.stage,
      toStage: job.stage,
      note: clampStr(note.trim() || 'Follow-up message sent', 1000),
      cvVersion: job.cvVersion,
      channel: usedChannel,
      eventType: 'follow_up',
      createdAt: serverTimestamp(),
    });
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }

  return enrichJobWithFollowUp(
    {
      ...job,
      channel: usedChannel,
      lastFollowUpAt: nowIso,
      updatedAt: nowIso,
    },
    followUpBusinessDays
  );
}

export async function deleteJobCloud(uid: string, job: JobOffer): Promise<void> {
  if (!job.docId) return;
  const path = `users/${uid}/jobs/${job.docId}`;
  const dismissId = makeDocId('d');
  try {
    const batch = writeBatch(db);
    batch.delete(doc(db, 'users', uid, 'jobs', job.docId));
    batch.set(doc(db, 'users', uid, 'dismissedOffers', dismissId), {
      ownerId: uid,
      urlHash: clampStr(job.urlHash, 128),
      fingerprintHash: clampStr(job.fingerprintHash, 128, `del_fp_${job.docId}`),
      titleCompanyHash: clampStr(job.titleCompanyHash, 128, `del_tc_${job.docId}`),
      createdAt: serverTimestamp(),
    });
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

const POLISH_LOCATION_OR_SOURCE_TERMS = [
  'poland',
  'polska',
  'solid.jobs',
  'olx praca',
  'praca.pl',
  'aplikuj.pl',
  'linkedin poland',
  'pl.linkedin.com',
  'nofluffjobs',
  'rocketjobs',
  'justjoin',
  'bulldogjob',
  'pracuj.pl',
  'theprotocol',
  'warszawa',
  'warsaw',
  'kraków',
  'krakow',
  'wrocław',
  'wroclaw',
  'poznań',
  'poznan',
  'gdańsk',
  'gdansk',
  'łódź',
  'lodz',
  'katowice',
  'lublin',
  'szczecin',
  'bydgoszcz',
  'gdynia',
  'sopot',
  'białystok',
  'rzeszów',
  'toruń',
  'mazowieckie',
  'małopolskie',
  'dolnośląskie',
  'wielkopolskie',
  'pomorskie',
  'śląskie',
  'zachodniopomorskie',
];

export function isPolishOffer(job: Pick<JobOffer, 'source' | 'location' | 'url'>): boolean {
  const hay = `${job.source ?? ''} ${job.location ?? ''} ${job.url ?? ''}`.toLowerCase();
  if (POLISH_LOCATION_OR_SOURCE_TERMS.some((term) => hay.includes(term))) {
    return true;
  }
  return /\.(pl)(\/|$)/i.test(job.url ?? '');
}

function normalizeCityCheckText(value: string): string {
  return value
    .toLowerCase()
    .replace(/ł/g, 'l')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

export function isNonBialystokOnsite(
  job: Pick<JobOffer, 'workMode' | 'location' | 'title'>
): boolean {
  if (job.workMode !== 'stacjonarnie') return false;
  const normalized = normalizeCityCheckText(`${job.location ?? ''} ${job.title ?? ''}`);
  return !normalized.includes('bialystok');
}

export function isNonWarsawHybrid(
  job: Pick<JobOffer, 'workMode' | 'location' | 'title'>
): boolean {
  if (job.workMode !== 'hybrydowo') return false;
  const normalized = normalizeCityCheckText(`${job.location ?? ''} ${job.title ?? ''}`);
  return !normalized.includes('warszaw') && !normalized.includes('warsaw');
}

export function isIncompatibleWorkLocation(
  job: Pick<JobOffer, 'workMode' | 'location' | 'title'>
): boolean {
  return isNonBialystokOnsite(job) || isNonWarsawHybrid(job);
}

const EXPLICIT_B2B_ONLY_RE =
  /\b(tylko|wyłącznie|jedynie)\s*(na\s*)?(kontrakt\s*|umow[aęy]\s*)?(b2b|jdg)\b|\b(b2b|jdg)\s*(only|exclusively|wyłącznie|tylko)\b|\b(brak|nie\s+oferujemy|bez)\s+(uop|umow[yę]\s+o\s+prac[ęe]|etatu)\b|(?<!nie\s+)\b(wymagana|konieczna|wymagamy)\s+(własna\s+|własnej\s+)?(działalnoś|jdg)\b/i;

const NON_B2B_CONTRACT_RE =
  /\buop\b|umow[aęy]\s+o\s+prac[ęe]|contract\s+of\s+employment|employment\s+contract|\bpermanent\b|\bfull[-\s]?time\s+employment\b|\buz\b|umow[aęy]\s+zleceni[ea]|mandate[_\s-]?contract|civil[_\s-]?law|\bzlecenie\b|umow[aęy]\s+o\s+dzieło|specific[-\s]?task|\binternship\b|\bstaż\b|współprac[ay]\s+etatow|na\s+etat\b|\b(?:uop|uz|uod)\s*[/,|]\s*b2b\b|\bb2b\s*[/,|]\s*(?:uop|uz|uod)\b/i;

const B2B_SIGNAL_RE =
  /\bb2b\b|business[-\s]?to[-\s]?business|\bjdg\b|jednoosobow[aąe]\w*\s+działalnoś|własn[aąe]\s+działalnoś|faktur[aęy]\s+vat|wystawian\w+\s+faktur|(?:kontrakt|umow[aęy])\s+b2b|\b(?:netto|net)\s*\+\s*vat\b/i;

export function isB2bOnlyOffer(
  job: Pick<JobOffer, 'salary' | 'title' | 'description'>
): boolean {
  const combined = `${job.salary ?? ''} ${job.title ?? ''} ${job.description ?? ''}`;
  if (!combined.trim()) return false;
  if (EXPLICIT_B2B_ONLY_RE.test(combined)) return true;
  if (NON_B2B_CONTRACT_RE.test(combined)) return false;
  return B2B_SIGNAL_RE.test(combined);
}

export async function clearSampleJobsCloud(uid: string, jobs: JobOffer[]): Promise<number> {
  const samples = jobs.filter(
    (j) =>
      j.docId &&
      (j.source === 'Przykład lokalny' || j.source === 'Local example')
  );
  if (samples.length === 0) return 0;
  try {
    const batch = writeBatch(db);
    for (const s of samples) {
      batch.delete(doc(db, 'users', uid, 'jobs', s.docId!));
    }
    await batch.commit();
    return samples.length;
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `users/${uid}/jobs`);
  }
}

export async function clearUnappliedForeignJobsCloud(uid: string, jobs: JobOffer[]): Promise<number> {
  const targets = jobs.filter(
    (j) =>
      j.docId &&
      !isPolishOffer(j) &&
      (j.stage === 'nowa' || j.stage === 'pominięta')
  );
  if (targets.length === 0) return 0;
  try {
    for (let i = 0; i < targets.length; i += 180) {
      const chunk = targets.slice(i, i + 180);
      const batch = writeBatch(db);
      for (const item of chunk) {
        batch.delete(doc(db, 'users', uid, 'jobs', item.docId!));
        batch.set(doc(db, 'users', uid, 'dismissedOffers', makeDocId('d')), {
          ownerId: uid,
          urlHash: clampStr(item.urlHash, 128),
          fingerprintHash: clampStr(item.fingerprintHash, 128, `del_fp_${item.docId}`),
          titleCompanyHash: clampStr(item.titleCompanyHash, 128, `del_tc_${item.docId}`),
          createdAt: serverTimestamp(),
        });
      }
      await batch.commit();
    }
    return targets.length;
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `users/${uid}/jobs`);
  }
}

export async function recordImportLogCloud(
  uid: string,
  sourceName: string,
  totalFetched: number,
  addedCount: number,
  duplicateCount: number
): Promise<void> {
  const logId = makeDocId('log');
  const path = `users/${uid}/importLogs/${logId}`;
  try {
    await setDoc(doc(db, 'users', uid, 'importLogs', logId), {
      ownerId: uid,
      sourceName: clampStr(sourceName, 160, 'Import'),
      totalFetched: Math.max(0, Math.round(totalFetched)),
      addedCount: Math.max(0, Math.round(addedCount)),
      duplicateCount: Math.max(0, Math.round(duplicateCount)),
      createdAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}
