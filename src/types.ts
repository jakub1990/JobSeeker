export type WorkMode = 'zdalnie' | 'hybrydowo' | 'stacjonarnie' | 'nieokreślony';

export type PublicFeedKey =
  | 'poland'
  | 'all'
  | 'solidjobs'
  | 'olx'
  | 'pracapl'
  | 'aplikuj'
  | 'linkedin_pl'
  | 'nofluffjobs'
  | 'rocketjobs'
  | 'justjoin'
  | 'bulldogjob'
  | 'landingjobs'
  | 'devitjobs'
  | 'germantechjobs'
  | 'swissdevjobs'
  | 'arbeitnow';

export type JobStage =
  | 'nowa'
  | 'pominięta'
  | 'wysłane'
  | 'screening'
  | 'rozmowa_techniczna'
  | 'oferta'
  | 'odmowa'
  | 'zawieszone';

export interface HistoryEntry {
  id: number;
  jobId: number;
  fromStage: JobStage | null;
  toStage: JobStage;
  note: string;
  cvVersion: string;
  channel: string;
  eventType: 'created' | 'status_change' | 'cv_sent' | 'follow_up' | 'duplicate_merged';
  createdAt: string;
}

export interface JobOffer {
  id: number;
  docId?: string;
  title: string;
  company: string;
  location: string;
  workMode: WorkMode;
  source: string;
  url: string;
  canonicalUrl: string;
  urlHash: string;
  fingerprintHash: string;
  titleCompanyHash?: string;
  description: string;
  salary: string;
  stage: JobStage;
  matchScore: number | null;
  matchSummary: string;
  strengths: string[];
  gaps: string[];
  applicationDraft: string;
  draftTarget: string;
  cvVersion: string;
  channel: string;
  recruiterContact: string;
  sentAt: string | null;
  lastFollowUpAt: string | null;
  lastStageChangeAt: string;
  duplicateSources: string[];
  createdAt: string;
  updatedAt: string;
  businessDaysElapsed?: number;
  needsFollowUp?: boolean;
  history?: HistoryEntry[];
}

export interface CandidateProfile {
  fullName: string;
  headline: string;
  cvText: string;
  defaultCvVersion: string;
  preferredWorkModes: WorkMode[];
  minScoreThreshold: number;
  followUpBusinessDays: number;
  updatedAt: string;
}

export interface ImportLog {
  id: number;
  sourceName: string;
  totalFetched: number;
  addedCount: number;
  duplicateCount: number;
  createdAt: string;
}

export interface BatchImportResult {
  totalProcessed: number;
  addedCount: number;
  duplicateCount: number;
  results: Array<{
    title: string;
    company: string;
    status: 'created' | 'duplicate' | 'error';
    reason?: string;
    jobId?: number;
  }>;
}
