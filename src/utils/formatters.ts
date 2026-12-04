import type { JobStage, WorkMode } from '../types.ts';

export const STAGE_LABELS: Record<JobStage, string> = {
  nowa: 'New',
  pominięta: 'Skipped',
  wysłane: 'CV Sent',
  screening: 'Screening / Reply',
  rozmowa_techniczna: 'Technical Interview',
  oferta: 'Offer',
  odmowa: 'Rejected',
  zawieszone: 'On Hold',
};

export const STAGE_OPTIONS: JobStage[] = [
  'nowa',
  'pominięta',
  'wysłane',
  'screening',
  'rozmowa_techniczna',
  'oferta',
  'odmowa',
  'zawieszone',
];

export const WORK_MODE_LABELS: Record<WorkMode, string> = {
  zdalnie: 'Remote',
  hybrydowo: 'Hybrid',
  stacjonarnie: 'On-site',
  nieokreślony: 'Unspecified',
};

export const CHANNEL_OPTIONS = [
  'Portal application form',
  'NoFluffJobs form',
  'Pracuj.pl form',
  'Indeed Apply',
  'LinkedIn Easy Apply',
  'Direct email',
  'Company careers page',
  'Referral',
];

export function formatShortDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toISOString().slice(0, 10);
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return `${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 16)}`;
}

export function isSafeExternalUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function stageTextClass(stage: JobStage): string {
  switch (stage) {
    case 'oferta':
      return 'text-emerald-700 font-semibold';
    case 'screening':
    case 'rozmowa_techniczna':
      return 'text-blue-700 font-medium';
    case 'wysłane':
      return 'text-slate-900 font-medium';
    case 'odmowa':
      return 'text-red-700 font-medium';
    case 'pominięta':
    case 'zawieszone':
      return 'text-slate-500';
    default:
      return 'text-slate-700';
  }
}
