import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Plus,
  Search,
  Download,
  Menu,
  X,
  RefreshCw,
  Trash2,
  LogOut,
} from 'lucide-react';
import type { User } from 'firebase/auth';
import type { CandidateProfile, JobOffer, JobStage, PublicFeedKey, WorkMode } from './types.ts';
import {
  STAGE_LABELS,
  WORK_MODE_LABELS,
  formatShortDate,
  stageTextClass,
} from './utils/formatters.ts';
import {
  buildExistingHashesPayload,
  clearSampleJobsCloud,
  clearUnappliedForeignJobsCloud,
  createOrDeduplicateJobCloud,
  ensureUserWorkspaceInitialized,
  isB2bOnlyOffer,
  isIncompatibleWorkLocation,
  isOfferDismissed,
  isPolishOffer,
  recordImportLogCloud,
  saveJobAnalysisCloud,
  subscribeDismissedOffers,
  subscribeJobs,
  subscribeProfile,
  updateJobStageCloud,
  type DismissedOfferRecord,
  type PreparedOfferInput,
} from './lib/firestoreStore.ts';
import { googleLogout, googleSignIn, subscribeToAuth } from './lib/googleAuth.ts';
import { GoogleSignInButton } from './components/GoogleSignInButton.tsx';
import { AddOfferModal } from './components/AddOfferModal.tsx';
import { JobDetailDrawer } from './components/JobDetailDrawer.tsx';
import { ImportView } from './components/ImportView.tsx';
import { ProfileView } from './components/ProfileView.tsx';

type NavTab = 'offers' | 'import' | 'profile';
type QuickViewFilter = 'all' | 'strong' | 'followup' | 'sent' | JobStage;

const NAV_TITLES: Record<NavTab, string> = {
  offers: 'Jobs & Pipeline',
  import: 'Import Offers',
  profile: 'My CV & Thresholds',
};

const QUICK_FILTERS: Array<{ key: QuickViewFilter; label: string }> = [
  { key: 'all', label: 'All' },
  { key: 'strong', label: 'Strong Match' },
  { key: 'nowa', label: 'New' },
  { key: 'followup', label: 'Follow-ups' },
  { key: 'sent', label: 'Sent & Active' },
  { key: 'pominięta', label: 'Skipped' },
];

function triggerDownload(filename: string, content: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

export default function App() {
  const [authReady, setAuthReady] = useState(false);
  const [user, setUser] = useState<User | null>(null);
  const [gmailToken, setGmailToken] = useState<string | null>(null);
  const [signingIn, setSigningIn] = useState(false);
  const [initializedUid, setInitializedUid] = useState<string | null>(null);
  const [workspaceRetry, setWorkspaceRetry] = useState(0);

  const [activeTab, setActiveTab] = useState<NavTab>('offers');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const [jobs, setJobs] = useState<JobOffer[]>([]);
  const [dismissedOffers, setDismissedOffers] = useState<DismissedOfferRecord[]>([]);
  const [profile, setProfile] = useState<CandidateProfile | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const [searchQuery, setSearchQuery] = useState('');
  const [quickFilter, setQuickFilter] = useState<QuickViewFilter>('all');
  const [workModeFilter, setWorkModeFilter] = useState<'all' | WorkMode>('all');
  const [regionFilter, setRegionFilter] = useState<'all' | 'poland' | 'foreign'>('all');
  const [sortBy, setSortBy] = useState<'score' | 'newest'>('score');
  const [showLowMatches, setShowLowMatches] = useState(false);
  const [hideOtherCityOnsite, setHideOtherCityOnsite] = useState(true);
  const [hideB2bOnly, setHideB2bOnly] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem('jobseeker_hide_b2b_only') !== 'false';
    } catch {
      return true;
    }
  });

  useEffect(() => {
    try {
      window.localStorage.setItem('jobseeker_hide_b2b_only', String(hideB2bOnly));
    } catch {
      // Ignore storage availability errors
    }
  }, [hideB2bOnly]);

  const [scanFeed, setScanFeed] = useState<PublicFeedKey>('poland');
  const [scanQuery, setScanQuery] = useState('');
  const [scanLimit, setScanLimit] = useState<number>(25);
  const [scanning, setScanning] = useState(false);

  const [selectedJobId, setSelectedJobId] = useState<number | null>(null);
  const [addModalOpen, setAddModalOpen] = useState(false);

  const [analyzingId, setAnalyzingId] = useState<number | null>(null);
  const [markingSentId, setMarkingSentId] = useState<number | null>(null);
  const [batchScoring, setBatchScoring] = useState(false);
  const [clearingSamples, setClearingSamples] = useState(false);
  const [clearingForeign, setClearingForeign] = useState(false);

  useEffect(() => {
    const unsub = subscribeToAuth((nextUser, nextToken) => {
      setUser(nextUser);
      if (nextToken) {
        setGmailToken(nextToken);
      } else if (!nextUser) {
        setGmailToken(null);
      }
      setAuthReady(true);
    });
    return () => unsub();
  }, []);

  useEffect(() => {
    if (!user) {
      setInitializedUid(null);
      setProfile(null);
      setJobs([]);
      setSelectedJobId(null);
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setError('');

    ensureUserWorkspaceInitialized(user.uid)
      .then(() => {
        if (!cancelled) {
          setInitializedUid(user.uid);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Failed to initialize cloud workspace.');
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [user?.uid, workspaceRetry]);

  useEffect(() => {
    if (!user || initializedUid !== user.uid) return;
    const unsubProfile = subscribeProfile(
      user.uid,
      (nextProfile) => {
        if (nextProfile) {
          setProfile(nextProfile);
        }
      },
      (err) => setError(err.message)
    );
    return () => unsubProfile();
  }, [user, initializedUid]);

  const followUpDays = profile?.followUpBusinessDays ?? 5;

  useEffect(() => {
    if (!user || initializedUid !== user.uid) return;
    const unsubJobs = subscribeJobs(
      user.uid,
      followUpDays,
      (list) => {
        setJobs(list);
        setLoading(false);
      },
      (err) => {
        setError(err.message);
        setLoading(false);
      }
    );
    return () => unsubJobs();
  }, [user, initializedUid, followUpDays]);

  useEffect(() => {
    if (!user || initializedUid !== user.uid) {
      setDismissedOffers([]);
      return;
    }
    const unsubDismissed = subscribeDismissedOffers(
      user.uid,
      (list) => setDismissedOffers(list),
      (err) => setError(err.message)
    );
    return () => unsubDismissed();
  }, [user, initializedUid]);

  const handleAppSignIn = async () => {
    setSigningIn(true);
    setError('');
    try {
      const { accessToken } = await googleSignIn(true);
      if (accessToken) {
        setGmailToken(accessToken);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Google sign-in failed.');
    } finally {
      setSigningIn(false);
    }
  };

  const handleSignOut = async () => {
    await googleLogout();
    setGmailToken(null);
    setInitializedUid(null);
    setNotice('');
    setError('');
  };

  const handleExportCsv = useCallback(() => {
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
    const escapeCsv = (val: unknown) => `"${String(val ?? '').replace(/"/g, '""')}"`;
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
    triggerDownload('jobseeker-offers.csv', '\uFEFF' + rows, 'text/csv;charset=utf-8');
  }, [jobs]);

  const handleExportJson = useCallback(() => {
    triggerDownload(
      'jobseeker-ssot.json',
      JSON.stringify({ exportedAt: new Date().toISOString(), profile, jobs }, null, 2),
      'application/json;charset=utf-8'
    );
  }, [profile, jobs]);

  const counts = useMemo(() => {
    const threshold = profile?.minScoreThreshold ?? 70;
    const total = jobs.length;
    const isActiveOrApplied = (stage: JobStage) =>
      ['wysłane', 'screening', 'rozmowa_techniczna', 'oferta'].includes(stage);
    const isVisibleUnderToggles = (j: JobOffer) =>
      isActiveOrApplied(j.stage) ||
      ((!hideB2bOnly || !isB2bOnlyOffer(j)) &&
        (!hideOtherCityOnsite || !isIncompatibleWorkLocation(j)));
    const qualified = jobs.filter(
      (j) =>
        isVisibleUnderToggles(j) &&
        (j.matchScore === null || j.matchScore >= 50 || isActiveOrApplied(j.stage))
    ).length;
    const lowMatch = jobs.filter(
      (j) =>
        isVisibleUnderToggles(j) &&
        j.matchScore !== null &&
        j.matchScore < 50 &&
        !isActiveOrApplied(j.stage)
    ).length;
    const aboveThreshold = jobs.filter(
      (j) => isVisibleUnderToggles(j) && j.matchScore !== null && j.matchScore >= threshold
    ).length;
    const sentAndActive = jobs.filter((j) => isActiveOrApplied(j.stage)).length;
    const needsFollowUp = jobs.filter((j) => j.needsFollowUp).length;
    const unscored = jobs.filter(
      (j) =>
        j.matchScore === null &&
        (!hideB2bOnly || !isB2bOnlyOffer(j)) &&
        (!hideOtherCityOnsite || !isIncompatibleWorkLocation(j))
    ).length;
    const sampleCount = jobs.filter(
      (j) => j.source === 'Przykład lokalny' || j.source === 'Local example'
    ).length;
    const unappliedForeign = jobs.filter(
      (j) => !isPolishOffer(j) && (j.stage === 'nowa' || j.stage === 'pominięta')
    ).length;
    const otherCityOnsite = jobs.filter(
      (j) => isIncompatibleWorkLocation(j) && !isActiveOrApplied(j.stage)
    ).length;
    const b2bOnly = jobs.filter(
      (j) => isB2bOnlyOffer(j) && !isActiveOrApplied(j.stage)
    ).length;

    return {
      total,
      qualified,
      lowMatch,
      aboveThreshold,
      sentAndActive,
      needsFollowUp,
      unscored,
      sampleCount,
      unappliedForeign,
      otherCityOnsite,
      b2bOnly,
    };
  }, [jobs, profile, hideB2bOnly, hideOtherCityOnsite]);

  const filteredJobs = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const minScore = profile?.minScoreThreshold ?? 70;
    const list = jobs.filter((job) => {
      const isActivePipeline = ['wysłane', 'screening', 'rozmowa_techniczna', 'oferta'].includes(
        job.stage
      );
      if (
        !showLowMatches &&
        quickFilter !== 'pominięta' &&
        quickFilter !== 'sent' &&
        !isActivePipeline &&
        job.matchScore !== null &&
        job.matchScore < 50
      ) {
        return false;
      }
      if (
        hideOtherCityOnsite &&
        quickFilter !== 'sent' &&
        !isActivePipeline &&
        isIncompatibleWorkLocation(job)
      ) {
        return false;
      }
      if (
        hideB2bOnly &&
        quickFilter !== 'sent' &&
        !isActivePipeline &&
        isB2bOnlyOffer(job)
      ) {
        return false;
      }
      if (quickFilter === 'strong' && (job.matchScore === null || job.matchScore < minScore)) {
        return false;
      }
      if (quickFilter === 'followup' && !job.needsFollowUp) return false;
      if (
        quickFilter === 'sent' &&
        !['wysłane', 'screening', 'rozmowa_techniczna', 'oferta', 'odmowa', 'zawieszone'].includes(
          job.stage
        )
      ) {
        return false;
      }
      if (
        quickFilter !== 'all' &&
        quickFilter !== 'strong' &&
        quickFilter !== 'followup' &&
        quickFilter !== 'sent' &&
        job.stage !== quickFilter
      ) {
        return false;
      }
      if (workModeFilter !== 'all' && job.workMode !== workModeFilter) {
        return false;
      }
      if (regionFilter === 'poland' && !isPolishOffer(job)) {
        return false;
      }
      if (regionFilter === 'foreign' && isPolishOffer(job)) {
        return false;
      }
      if (q) {
        const hay = `${job.title} ${job.company} ${job.source} ${job.location} ${job.cvVersion}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (sortBy === 'newest') {
      return [...list].sort((a, b) => {
        if (a.createdAt !== b.createdAt) return b.createdAt.localeCompare(a.createdAt);
        return b.id - a.id;
      });
    }
    return list;
  }, [
    jobs,
    profile,
    quickFilter,
    workModeFilter,
    regionFilter,
    sortBy,
    searchQuery,
    showLowMatches,
    hideOtherCityOnsite,
    hideB2bOnly,
  ]);

  const selectedJob = useMemo(
    () => (selectedJobId ? jobs.find((j) => j.id === selectedJobId) ?? null : null),
    [jobs, selectedJobId]
  );

  const handleScanAndScore = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || !profile) return;
    setScanning(true);
    setError('');
    setNotice('');

    try {
      const existingHashes = buildExistingHashesPayload(jobs, dismissedOffers);
      const unscoredJobs = jobs.filter(
        (j) =>
          j.matchScore === null &&
          j.docId &&
          (!hideB2bOnly || !isB2bOnlyOffer(j)) &&
          (!hideOtherCityOnsite || !isIncompatibleWorkLocation(j))
      );

      const res = await fetch('/api/jobs/scan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          feed: scanFeed,
          query: scanQuery,
          limit: scanLimit,
          cloudMode: true,
          excludeB2bOnly: hideB2bOnly,
          profile,
          existingHashes,
          unscoredJobs,
        }),
      });
      const data = (await res.json()) as {
        error?: string;
        poolSize?: number;
        totalFetched?: number;
        sourceName?: string;
        scannedOffers?: PreparedOfferInput[];
        unscoredResults?: Array<{
          docId: string;
          id: number;
          analysis: NonNullable<PreparedOfferInput['analysis']>;
          enrichedDescription?: string;
          enrichedSalary?: string;
        }>;
        scoredCount?: number;
        above50Count?: number;
        skippedLowCount?: number;
        aboveThresholdCount?: number;
        enrichedCount?: number;
        scoreError?: string;
      };
      if (!res.ok) throw new Error(data.error || 'Scan failed.');

      const workingJobs = [...jobs];
      let addedCount = 0;
      let duplicateCount = 0;

      for (const offer of data.scannedOffers ?? []) {
        if (isOfferDismissed(offer, dismissedOffers)) {
          duplicateCount += 1;
          continue;
        }
        const outcome = await createOrDeduplicateJobCloud(user.uid, workingJobs, offer, true);
        if (outcome.status === 'created') {
          addedCount += 1;
          workingJobs.push(outcome.job);
        } else {
          duplicateCount += 1;
        }
      }

      for (const uRes of data.unscoredResults ?? []) {
        const targetJob = workingJobs.find((j) => j.docId === uRes.docId);
        if (targetJob) {
          await saveJobAnalysisCloud(user.uid, targetJob, uRes.analysis, true, {
            description: uRes.enrichedDescription,
            salary: uRes.enrichedSalary,
          });
        }
      }

      await recordImportLogCloud(
        user.uid,
        data.sourceName || `Scan (${scanFeed})`,
        data.totalFetched ?? 0,
        addedCount,
        duplicateCount
      );

      if (data.scoreError) {
        if (addedCount > 0) {
          setSortBy('newest');
        }
        setNotice(
          `Added ${addedCount} new offer(s) from ${data.sourceName || scanFeed} (${duplicateCount} duplicates skipped).`
        );
        setError(`CV scoring stopped: ${data.scoreError}`);
      } else {
        const shownCount = data.above50Count ?? data.scoredCount ?? 0;
        const hiddenLow = data.skippedLowCount ?? 0;
        const enrichedInfo = data.enrichedCount ? `, fetched ${data.enrichedCount} full descriptions` : '';
        const currentThreshold = profile.minScoreThreshold ?? 70;
        setNotice(
          `Checked ${data.poolSize ?? data.totalFetched ?? 0} live postings: added ${addedCount} new (${duplicateCount} duplicates skipped${enrichedInfo}), ${shownCount} scored 50+ (${
            data.aboveThresholdCount ?? 0
          } above your ${currentThreshold}+ threshold)${
            hiddenLow > 0 ? `, auto-skipped ${hiddenLow} below 50` : ''
          }.`
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to scan offers.');
    } finally {
      setScanning(false);
    }
  };

  const handleClearSamples = async () => {
    if (!user) return;
    setClearingSamples(true);
    setError('');
    try {
      const removed = await clearSampleJobsCloud(user.uid, jobs);
      setNotice(`Removed ${removed} starter sample entries.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove sample entries.');
    } finally {
      setClearingSamples(false);
    }
  };

  const handleClearForeign = async () => {
    if (!user) return;
    setClearingForeign(true);
    setError('');
    try {
      const removed = await clearUnappliedForeignJobsCloud(user.uid, jobs);
      setNotice(`Removed ${removed} unapplied foreign offer(s). Active applications were preserved.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove foreign offers.');
    } finally {
      setClearingForeign(false);
    }
  };

  const handleAnalyzeSingle = async (e: React.MouseEvent, jobId: number) => {
    e.stopPropagation();
    if (!user || !profile) return;
    const job = jobs.find((j) => j.id === jobId);
    if (!job) return;

    setAnalyzingId(jobId);
    setError('');
    try {
      const res = await fetch('/api/jobs/analyze-stateless', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ job, profile }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to score job.');
      await saveJobAnalysisCloud(user.uid, job, data.analysis, false, {
        description: data.enrichedDescription,
        salary: data.enrichedSalary,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Error scoring job.');
    } finally {
      setAnalyzingId(null);
    }
  };

  const handleQuickMarkSent = async (e: React.MouseEvent, job: JobOffer) => {
    e.stopPropagation();
    if (!user) return;
    setMarkingSentId(job.id);
    setError('');
    setNotice('');
    try {
      await updateJobStageCloud(
        user.uid,
        job,
        {
          stage: 'wysłane',
          cvVersion: job.cvVersion || profile?.defaultCvVersion || 'CV.pdf',
          channel: job.channel || 'Portal application form',
          note: `Marked CV as sent for ${job.title}`,
        },
        profile?.followUpBusinessDays ?? 5
      );
      setNotice(`Marked CV as sent for "${job.title}" @ ${job.company}. Follow-up timer started.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Error updating application.');
    } finally {
      setMarkingSentId(null);
    }
  };

  const handleBatchAnalyzeUnscored = async () => {
    if (!user || !profile) return;
    const unscored = jobs.filter(
      (j) =>
        j.matchScore === null &&
        (!hideB2bOnly || !isB2bOnlyOffer(j)) &&
        (!hideOtherCityOnsite || !isIncompatibleWorkLocation(j))
    );
    if (unscored.length === 0) return;
    setBatchScoring(true);
    setError('');

    try {
      for (let i = 0; i < unscored.length; i += 16) {
        const chunk = unscored.slice(i, i + 16);
        setAnalyzingId(chunk[0]?.id ?? null);
        const res = await fetch('/api/jobs/analyze-batch-stateless', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jobs: chunk, profile }),
        });
        const data = (await res.json()) as {
          error?: string;
          results?: Array<{
            id: number;
            docId?: string;
            analysis: NonNullable<PreparedOfferInput['analysis']>;
            enrichedDescription?: string;
            enrichedSalary?: string;
          }>;
        };
        if (!res.ok) {
          throw new Error(data.error || 'Batch scoring failed.');
        }

        for (const r of data.results ?? []) {
          const targetJob =
            chunk.find((j) => (r.docId ? j.docId === r.docId : j.id === r.id)) ??
            chunk.find((j) => j.id === r.id);
          if (targetJob && r.analysis) {
            await saveJobAnalysisCloud(user.uid, targetJob, r.analysis, false, {
              description: r.enrichedDescription,
              salary: r.enrichedSalary,
            });
          }
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Batch scoring stopped.');
    } finally {
      setAnalyzingId(null);
      setBatchScoring(false);
    }
  };

  const handleSwitchTab = (tab: NavTab) => {
    setActiveTab(tab);
    setMobileMenuOpen(false);
  };

  if (!authReady) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
        <div className="text-sm text-slate-600">Loading JobSeeker workspace...</div>
      </div>
    );
  }

  if (!user) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
        <div className="w-full max-w-md bg-white border border-slate-200 rounded-lg p-7 space-y-5 shadow-xs">
          <div className="space-y-1.5">
            <p className="font-display text-lg font-bold tracking-tight text-slate-900">JobSeeker</p>
            <h1 className="text-base font-semibold text-slate-900">
              Sign in to sync your job pipeline
            </h1>
            <p className="text-xs text-slate-600 leading-relaxed">
              Your CV, scored roles, application stages, and follow-up reminders are stored securely in your private Cloud Firestore workspace so every update persists across sessions and devices.
            </p>
          </div>

          {error && (
            <div className="p-3 text-xs text-red-800 bg-red-50 border border-red-200 rounded-md">
              {error}
            </div>
          )}

          <div className="pt-1">
            <GoogleSignInButton
              onClick={handleAppSignIn}
              disabled={signingIn}
              label={signingIn ? 'Signing in...' : 'Sign in with Google'}
            />
          </div>
        </div>
      </div>
    );
  }

  const threshold = profile?.minScoreThreshold ?? 70;

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex">
      {/* Sidebar */}
      <aside
        className={`fixed inset-y-0 left-0 z-30 w-60 bg-white border-r border-slate-200 flex flex-col transition-transform duration-150 lg:static lg:translate-x-0 ${
          mobileMenuOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        <div className="h-14 px-5 border-b border-slate-200 flex items-center justify-between shrink-0">
          <a
            href="/"
            onClick={(e) => {
              e.preventDefault();
              handleSwitchTab('offers');
              setQuickFilter('all');
            }}
            className="font-display text-base font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0"
          >
            JobSeeker
          </a>
          <button
            type="button"
            onClick={() => setMobileMenuOpen(false)}
            className="p-1.5 text-slate-500 hover:text-slate-900 lg:hidden"
            aria-label="Close navigation"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <nav className="flex-1 p-3 space-y-1 overflow-y-auto" aria-label="Primary navigation">
          <button
            type="button"
            onClick={() => {
              handleSwitchTab('offers');
              setQuickFilter('all');
            }}
            className={`w-full flex items-center justify-between px-3 py-2 text-sm rounded-md transition-colors whitespace-nowrap ${
              activeTab === 'offers' && quickFilter !== 'followup'
                ? 'bg-slate-100 text-slate-900 font-semibold'
                : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900'
            }`}
          >
            <span>Jobs & Pipeline</span>
            <span className="font-mono tabular-nums text-xs text-slate-500">{counts.qualified}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              handleSwitchTab('offers');
              setQuickFilter('followup');
            }}
            className={`w-full flex items-center justify-between px-3 py-2 text-sm rounded-md transition-colors whitespace-nowrap ${
              activeTab === 'offers' && quickFilter === 'followup'
                ? 'bg-slate-100 text-slate-900 font-semibold'
                : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900'
            }`}
          >
            <span>Follow-ups Due</span>
            <span
              className={`font-mono tabular-nums text-xs ${
                counts.needsFollowUp > 0 ? 'text-amber-700 font-semibold' : 'text-slate-500'
              }`}
            >
              {counts.needsFollowUp}
            </span>
          </button>

          <div className="pt-3 mt-3 border-t border-slate-200 space-y-1">
            <button
              type="button"
              onClick={() => handleSwitchTab('import')}
              className={`w-full flex items-center justify-between px-3 py-2 text-sm rounded-md transition-colors whitespace-nowrap ${
                activeTab === 'import'
                  ? 'bg-slate-100 text-slate-900 font-semibold'
                  : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900'
              }`}
            >
              <span>Import & Gmail Alerts</span>
            </button>

            <button
              type="button"
              onClick={() => handleSwitchTab('profile')}
              className={`w-full flex items-center justify-between px-3 py-2 text-sm rounded-md transition-colors whitespace-nowrap ${
                activeTab === 'profile'
                  ? 'bg-slate-100 text-slate-900 font-semibold'
                  : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900'
              }`}
            >
              <span>My CV & Thresholds</span>
            </button>
          </div>
        </nav>

        <div className="p-4 border-t border-slate-200 space-y-2.5 text-xs text-slate-600 shrink-0">
          {profile && (
            <div className="pb-2 border-b border-slate-100">
              <p className="font-medium text-slate-900 truncate">{profile.fullName}</p>
              <p className="text-slate-500 truncate mt-0.5">
                Min score: {profile.minScoreThreshold} · Follow-up: {profile.followUpBusinessDays}d
              </p>
            </div>
          )}

          <div className="flex items-center justify-between gap-2 pb-2 border-b border-slate-100">
            <span className="text-slate-500 truncate">{user.email}</span>
            <button
              type="button"
              onClick={handleSignOut}
              title="Sign out"
              className="inline-flex items-center gap-1 text-slate-600 hover:text-slate-900 shrink-0"
            >
              <LogOut className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="flex items-center gap-3 pt-0.5">
            <button
              type="button"
              onClick={handleExportCsv}
              className="inline-flex items-center gap-1 hover:text-slate-900 whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" />
              <span>CSV</span>
            </button>
            <span aria-hidden="true">·</span>
            <button
              type="button"
              onClick={handleExportJson}
              className="inline-flex items-center gap-1 hover:text-slate-900 whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" />
              <span>JSON</span>
            </button>
          </div>
        </div>
      </aside>

      {/* Mobile overlay */}
      {mobileMenuOpen && (
        <div
          className="fixed inset-0 z-20 bg-slate-900/30 lg:hidden"
          onClick={() => setMobileMenuOpen(false)}
        />
      )}

      {/* Main Content */}
      <div className="flex-1 min-w-0 flex flex-col">
        <header className="h-14 bg-white border-b border-slate-200 px-6 flex items-center justify-between gap-8 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="p-2 -ml-2 text-slate-600 hover:text-slate-900 lg:hidden"
              aria-label="Open navigation"
            >
              <Menu className="w-4 h-4" />
            </button>
            <div className="flex items-center gap-2 text-sm truncate">
              <span className="text-slate-500">JobSeeker</span>
              <span className="text-slate-400" aria-hidden="true">/</span>
              <h1 className="font-semibold text-slate-900 truncate">{NAV_TITLES[activeTab]}</h1>
            </div>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            <button
              type="button"
              onClick={() => setAddModalOpen(true)}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-blue-600"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add Offer</span>
            </button>
          </div>
        </header>

        {error && (
          <div className="mx-6 mt-4 p-3.5 text-sm text-red-800 bg-red-50 border border-red-200 rounded-md flex items-center justify-between gap-4">
            <span className="break-words min-w-0">{error}</span>
            <div className="flex items-center gap-3 shrink-0">
              {user && initializedUid !== user.uid && (
                <button
                  type="button"
                  onClick={() => setWorkspaceRetry((n) => n + 1)}
                  className="px-2.5 py-1 text-xs font-medium text-white bg-red-700 rounded hover:bg-red-800 whitespace-nowrap"
                >
                  Retry Connection
                </button>
              )}
              <button
                type="button"
                onClick={() => setError('')}
                className="text-xs font-medium text-red-900 hover:underline whitespace-nowrap"
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        {notice && (
          <div className="mx-6 mt-4 p-3.5 text-sm text-slate-800 bg-white border border-slate-200 rounded-md flex items-center justify-between gap-4">
            <span>{notice}</span>
            <button
              type="button"
              onClick={() => setNotice('')}
              className="text-xs font-medium text-slate-600 hover:text-slate-900 whitespace-nowrap shrink-0"
            >
              Dismiss
            </button>
          </div>
        )}

        <main className="flex-1 min-w-0">
          {activeTab === 'offers' && (
            <>
              {/* Summary Strip */}
              <div className="bg-white border-b border-slate-200 grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 divide-x divide-slate-200">
                <div className="px-6 py-4">
                  <p className="text-xs text-slate-500">Qualified Offers (50+)</p>
                  <p className="mt-1 text-xl font-semibold font-mono tabular-nums text-slate-900">
                    {counts.qualified}
                  </p>
                </div>

                <div className="px-6 py-4">
                  <p className="text-xs text-slate-500">
                    Strong Matches ({threshold}+)
                  </p>
                  <p className="mt-1 text-xl font-semibold font-mono tabular-nums text-emerald-700">
                    {counts.aboveThreshold}
                  </p>
                </div>

                <div className="px-6 py-4">
                  <p className="text-xs text-slate-500">CV Sent & Active</p>
                  <p className="mt-1 text-xl font-semibold font-mono tabular-nums text-slate-900">
                    {counts.sentAndActive}
                  </p>
                </div>

                <div className="px-6 py-4">
                  <p className="text-xs text-slate-500">
                    Follow-ups Due ({profile?.followUpBusinessDays ?? 5}+ biz days)
                  </p>
                  <p
                    className={`mt-1 text-xl font-semibold font-mono tabular-nums ${
                      counts.needsFollowUp > 0 ? 'text-amber-700' : 'text-slate-900'
                    }`}
                  >
                    {counts.needsFollowUp}
                  </p>
                </div>
              </div>

              {/* 1-Click Scan & Score Bar */}
              <form
                onSubmit={handleScanAndScore}
                className="px-6 py-3 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3"
              >
                <div className="flex flex-wrap items-center gap-2.5 flex-1 min-w-0">
                  <span className="text-xs font-medium text-slate-700 whitespace-nowrap">
                    Find new offers:
                  </span>
                  <select
                    value={scanFeed}
                    onChange={(e) => setScanFeed(e.target.value as PublicFeedKey)}
                    className="px-2.5 py-1.5 text-xs bg-white border border-slate-300 rounded-md text-slate-800"
                  >
                    <option value="poland">All Poland Feeds (9 Portals)</option>
                    <option value="all">All 14 Feeds (PL + EU Free)</option>
                    <option value="solidjobs">Solid.jobs (Poland IT, Marketing, Sales, Finance)</option>
                    <option value="olx">OLX Praca (Poland All Industries)</option>
                    <option value="pracapl">Praca.pl (Poland All Industries)</option>
                    <option value="aplikuj">Aplikuj.pl (Poland Remote, Białystok &amp; Warsaw)</option>
                    <option value="linkedin_pl">LinkedIn Jobs (Poland Remote, Warsaw Hybrid &amp; Białystok)</option>
                    <option value="rocketjobs">RocketJobs.pl (Poland Ops, Marketing, Support)</option>
                    <option value="justjoin">JustJoin.it (Poland Tech, PM, Support)</option>
                    <option value="nofluffjobs">NoFluffJobs (Poland / Remote)</option>
                    <option value="bulldogjob">Bulldogjob (Poland Tech &amp; Ops)</option>
                    <option value="landingjobs">Landing.jobs (Europe Tech &amp; Ops)</option>
                    <option value="devitjobs">DevITjobs.uk (UK &amp; Remote)</option>
                    <option value="germantechjobs">GermanTechJobs (DE &amp; Remote)</option>
                    <option value="swissdevjobs">SwissDevJobs (CH &amp; Remote)</option>
                    <option value="arbeitnow">Arbeitnow (Europe / Remote)</option>
                  </select>
                  <input
                    type="text"
                    value={scanQuery}
                    onChange={(e) => setScanQuery(e.target.value)}
                    placeholder="Keywords optional (blank = auto-match CV)"
                    className="w-60 px-2.5 py-1.5 text-xs bg-white border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
                  />
                  <select
                    value={scanLimit}
                    onChange={(e) => setScanLimit(Number(e.target.value))}
                    aria-label="Offers per scan"
                    className="px-2.5 py-1.5 text-xs bg-white border border-slate-300 rounded-md text-slate-800 font-mono tabular-nums"
                  >
                    <option value={15}>15 / scan</option>
                    <option value={25}>25 / scan</option>
                    <option value={40}>40 / scan</option>
                    <option value={60}>60 / scan</option>
                  </select>
                  <button
                    type="submit"
                    disabled={scanning || !profile}
                    className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap shrink-0"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${scanning ? 'animate-spin' : ''}`} />
                    <span>{scanning ? 'Scanning & scoring...' : 'Scan & score'}</span>
                  </button>
                </div>

                {(counts.unappliedForeign > 0 || counts.sampleCount > 0) && (
                <details className="relative shrink-0">
                  <summary className="cursor-pointer select-none text-xs text-slate-500 hover:text-slate-900">
                    Cleanup
                  </summary>
                  <div className="absolute right-0 top-full mt-2 z-10 flex flex-col gap-2 p-2 bg-white border border-slate-200 rounded-md shadow-xs">
                  {counts.unappliedForeign > 0 && (
                    <button
                      type="button"
                      onClick={handleClearForeign}
                      disabled={clearingForeign}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-100 disabled:opacity-50 whitespace-nowrap shrink-0"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>
                        {clearingForeign
                          ? 'Removing...'
                          : `Remove unapplied foreign (${counts.unappliedForeign})`}
                      </span>
                    </button>
                  )}
                  {counts.sampleCount > 0 && (
                    <button
                      type="button"
                      onClick={handleClearSamples}
                      disabled={clearingSamples}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-100 disabled:opacity-50 whitespace-nowrap shrink-0"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>
                        {clearingSamples
                          ? 'Clearing...'
                          : `Clear sample entries (${counts.sampleCount})`}
                      </span>
                    </button>
                  )}
                </div>
                </details>
                )}
              </form>

              {/* Filter & Search Toolbar */}
              <div className="px-6 py-3.5 bg-white border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-3 flex-1 min-w-0">
                  <div className="relative w-full sm:w-64">
                    <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="search"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="Search title, company, source..."
                      className="w-full pl-9 pr-3 py-1.5 text-sm bg-slate-50 border border-slate-200 rounded-md focus:bg-white focus:outline-none focus:border-blue-600"
                    />
                  </div>

                  <div
                    className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-md"
                    role="group"
                    aria-label="Filter by stage"
                  >
                    {QUICK_FILTERS.map((tab) => (
                      <button
                        key={tab.key}
                        type="button"
                        onClick={() => setQuickFilter(tab.key)}
                        className={`px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                          quickFilter === tab.key
                            ? 'bg-white text-slate-900 shadow-xs'
                            : 'text-slate-600 hover:text-slate-900'
                        }`}
                      >
                        {tab.label}
                      </button>
                    ))}
                  </div>

                  <select
                    value={regionFilter}
                    onChange={(e) => setRegionFilter(e.target.value as 'all' | 'poland' | 'foreign')}
                    aria-label="Region"
                    className="px-2.5 py-1.5 text-xs bg-white border border-slate-200 rounded-md text-slate-700"
                  >
                    <option value="all">All regions</option>
                    <option value="poland">Poland only</option>
                    <option value="foreign">Foreign / Global</option>
                  </select>

                  <select
                    value={workModeFilter}
                    onChange={(e) => setWorkModeFilter(e.target.value as 'all' | WorkMode)}
                    aria-label="Work mode"
                    className="px-2.5 py-1.5 text-xs bg-white border border-slate-200 rounded-md text-slate-700"
                  >
                    <option value="all">All modes</option>
                    <option value="zdalnie">Remote</option>
                    <option value="hybrydowo">Hybrid</option>
                    <option value="stacjonarnie">On-site</option>
                  </select>

                  <select
                    value={sortBy}
                    onChange={(e) => setSortBy(e.target.value as 'score' | 'newest')}
                    aria-label="Sort offers"
                    className="px-2.5 py-1.5 text-xs bg-white border border-slate-200 rounded-md text-slate-700"
                  >
                    <option value="score">Sort: CV Match</option>
                    <option value="newest">Sort: Newest added</option>
                  </select>

                  <div className="basis-full flex flex-wrap items-center gap-x-5 gap-y-2">
                  <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 cursor-pointer select-none whitespace-nowrap">
                    <input
                      type="checkbox"
                      checked={hideOtherCityOnsite}
                      onChange={(e) => setHideOtherCityOnsite(e.target.checked)}
                      className="rounded border-slate-300 text-slate-900 focus:ring-0"
                    />
                    <span>
                      Białystok on-site &amp; Warsaw hybrid only
                      {counts.otherCityOnsite > 0 ? ` (${counts.otherCityOnsite} hidden)` : ''}
                    </span>
                  </label>

                  <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 cursor-pointer select-none whitespace-nowrap">
                    <input
                      type="checkbox"
                      checked={hideB2bOnly}
                      onChange={(e) => setHideB2bOnly(e.target.checked)}
                      className="rounded border-slate-300 text-slate-900 focus:ring-0"
                    />
                    <span>
                      Hide B2B-only
                      {counts.b2bOnly > 0
                        ? hideB2bOnly
                          ? ` (${counts.b2bOnly} hidden)`
                          : ` (${counts.b2bOnly})`
                        : ''}
                    </span>
                  </label>

                  <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 cursor-pointer select-none whitespace-nowrap">
                    <input
                      type="checkbox"
                      checked={showLowMatches}
                      onChange={(e) => setShowLowMatches(e.target.checked)}
                      className="rounded border-slate-300 text-slate-900 focus:ring-0"
                    />
                    <span>
                      Show &lt;50{counts.lowMatch > 0 ? ` (${counts.lowMatch})` : ''}
                    </span>
                  </label>
                  </div>
                </div>

                {counts.unscored > 0 && (
                  <button
                    type="button"
                    onClick={handleBatchAnalyzeUnscored}
                    disabled={batchScoring || !profile}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded-md hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${batchScoring ? 'animate-spin' : ''}`} />
                    <span>
                      {batchScoring
                        ? 'Scoring...'
                        : `Score unscored (${counts.unscored})`}
                    </span>
                  </button>
                )}
              </div>

              {/* Data Table */}
              <div className="p-6">
                <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                  {loading ? (
                    <div className="divide-y divide-slate-100">
                      {Array.from({ length: 5 }).map((_, i) => (
                        <div key={i} className="px-6 py-3.5 flex items-center justify-between gap-4">
                          <div className="space-y-1.5 flex-1">
                            <div className="h-4 w-64 bg-slate-100 rounded animate-pulse" />
                            <div className="h-3 w-44 bg-slate-100 rounded animate-pulse" />
                          </div>
                          <div className="h-4 w-16 bg-slate-100 rounded animate-pulse" />
                        </div>
                      ))}
                    </div>
                  ) : filteredJobs.length === 0 ? (
                    <div className="px-6 py-12 text-center space-y-3">
                      <p className="text-sm font-medium text-slate-900">
                        {quickFilter === 'followup'
                          ? 'No applications currently need a follow-up.'
                          : 'No job offers in this view yet.'}
                      </p>
                      <p className="text-xs text-slate-500 max-w-md mx-auto">
                        {quickFilter === 'followup'
                          ? `Reminders appear automatically after ${profile?.followUpBusinessDays ?? 5} business days with no response.`
                          : 'Use "Scan & score" above to pull live roles matched to your profile, or add an offer manually.'}
                      </p>
                      <div className="pt-1 flex items-center justify-center gap-3">
                        {searchQuery || quickFilter !== 'all' || workModeFilter !== 'all' || regionFilter !== 'all' || showLowMatches || !hideOtherCityOnsite || !hideB2bOnly ? (
                          <button
                            type="button"
                            onClick={() => {
                              setSearchQuery('');
                              setQuickFilter('all');
                              setWorkModeFilter('all');
                              setRegionFilter('all');
                              setShowLowMatches(false);
                              setHideOtherCityOnsite(true);
                              setHideB2bOnly(true);
                            }}
                            className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50"
                          >
                            Reset Filters
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setAddModalOpen(true)}
                            className="px-3.5 py-2 text-xs font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700"
                          >
                            Add First Offer
                          </button>
                        )}
                      </div>
                    </div>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full text-left border-collapse">
                        <thead>
                          <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
                            <th className="py-2.5 px-5">Role & Company</th>
                            <th className="py-2.5 px-4 text-right whitespace-nowrap">CV Match</th>
                            <th className="py-2.5 px-4 whitespace-nowrap">Stage</th>
                            <th className="py-2.5 px-4 whitespace-nowrap">CV Sent</th>
                            <th className="py-2.5 px-5 text-right whitespace-nowrap">Follow-up</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 text-sm">
                          {filteredJobs.map((job) => {
                            const isScoring = analyzingId === job.id;
                            const isActiveStage = ['wysłane', 'screening', 'rozmowa_techniczna'].includes(
                              job.stage
                            );

                            return (
                              <tr
                                key={job.docId ?? job.id}
                                onClick={() => setSelectedJobId(job.id)}
                                className="hover:bg-slate-50/90 cursor-pointer transition-colors"
                              >
                                <td className="py-2.5 px-5 min-w-[260px]">
                                  <div className="font-medium text-slate-900 leading-snug">
                                    {job.title}
                                  </div>
                                  <div className="mt-0.5 text-xs text-slate-500 flex flex-wrap items-center gap-x-1.5">
                                    <span className="text-slate-700">{job.company}</span>
                                    <span aria-hidden="true">·</span>
                                    <span>{job.source}</span>
                                    <span aria-hidden="true">·</span>
                                    <span>{WORK_MODE_LABELS[job.workMode]}</span>
                                    <span aria-hidden="true">·</span>
                                    <span>{job.location}</span>
                                    {job.duplicateSources.length > 0 && (
                                      <>
                                        <span aria-hidden="true">·</span>
                                        <span className="text-slate-600">
                                          +{job.duplicateSources.length} duplicate
                                        </span>
                                      </>
                                    )}
                                  </div>
                                </td>

                                <td className="py-2.5 px-4 text-right whitespace-nowrap">
                                  {job.matchScore !== null ? (
                                    <div>
                                      <span
                                        className={`font-mono tabular-nums font-semibold ${
                                          job.matchScore >= threshold
                                            ? 'text-emerald-700'
                                            : 'text-slate-600'
                                        }`}
                                      >
                                        {job.matchScore}/100
                                      </span>
                                      <div className="text-xs text-slate-500">
                                        {job.matchScore >= threshold ? 'Strong fit' : 'Below threshold'}
                                      </div>
                                    </div>
                                  ) : (
                                    <button
                                      type="button"
                                      disabled={isScoring}
                                      onClick={(e) => handleAnalyzeSingle(e, job.id)}
                                      className="px-2.5 py-1 text-xs font-medium text-blue-700 bg-blue-50 border border-blue-200 rounded hover:bg-blue-100 disabled:opacity-50 whitespace-nowrap"
                                    >
                                      {isScoring ? 'Scoring...' : 'Score CV'}
                                    </button>
                                  )}
                                </td>

                                <td className="py-2.5 px-4 whitespace-nowrap">
                                  <span className={`text-xs ${stageTextClass(job.stage)}`}>
                                    {STAGE_LABELS[job.stage]}
                                  </span>
                                  <div className="text-xs font-mono tabular-nums text-slate-400">
                                    {formatShortDate(job.lastStageChangeAt)}
                                  </div>
                                </td>

                                <td className="py-2.5 px-4 whitespace-nowrap">
                                  {job.sentAt ? (
                                    <div className="text-xs">
                                      <span className="font-mono tabular-nums text-slate-800">
                                        {formatShortDate(job.sentAt)}
                                      </span>
                                      <div className="text-slate-500 truncate max-w-[200px]">
                                        {[job.cvVersion, job.channel].filter(Boolean).join(' · ') || 'Sent'}
                                      </div>
                                    </div>
                                  ) : job.stage === 'nowa' || job.stage === 'pominięta' ? (
                                    <button
                                      type="button"
                                      disabled={markingSentId === job.id}
                                      onClick={(e) => handleQuickMarkSent(e, job)}
                                      className="px-2.5 py-1 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded hover:bg-slate-100 disabled:opacity-50 whitespace-nowrap"
                                    >
                                      {markingSentId === job.id ? 'Saving...' : 'Mark CV Sent'}
                                    </button>
                                  ) : (
                                    <span className="text-xs text-slate-400">—</span>
                                  )}
                                </td>

                                <td className="py-2.5 px-5 text-right whitespace-nowrap">
                                  {isActiveStage ? (
                                    job.needsFollowUp ? (
                                      <div className="text-xs">
                                        <span className="font-semibold text-amber-700 font-mono tabular-nums">
                                          {job.businessDaysElapsed} biz days
                                        </span>
                                        <div className="text-amber-700 font-medium">
                                          Follow-up due
                                        </div>
                                      </div>
                                    ) : (
                                      <span className="text-xs font-mono tabular-nums text-slate-500">
                                        {job.businessDaysElapsed ?? 0} biz days
                                      </span>
                                    )
                                  ) : (
                                    <span className="text-xs text-slate-400">—</span>
                                  )}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              </div>
            </>
          )}

          {activeTab === 'import' && (
            <ImportView
              uid={user.uid}
              userEmail={user.email}
              gmailToken={gmailToken}
              onGmailTokenUpdated={(token) => setGmailToken(token)}
              profile={profile}
              existingJobs={jobs}
              dismissedOffers={dismissedOffers}
              onOpenJobId={(id) => setSelectedJobId(id)}
              onGmailImportComplete={(noticeText, warningText) => {
                setActiveTab('offers');
                setQuickFilter('all');
                setNotice(noticeText);
                setError(warningText ?? '');
              }}
              onExportJson={handleExportJson}
              excludeB2bOnly={hideB2bOnly}
            />
          )}

          {activeTab === 'profile' && profile && (
            <ProfileView
              uid={user.uid}
              profile={profile}
              onSaved={(updated) => setProfile(updated)}
            />
          )}
        </main>
      </div>

      {/* Add Offer Modal */}
      <AddOfferModal
        uid={user.uid}
        existingJobs={jobs}
        isOpen={addModalOpen}
        onClose={() => setAddModalOpen(false)}
        onCreated={(newJob) => {
          setSelectedJobId(newJob.id);
        }}
        onOpenExisting={(existingJob) => {
          setSelectedJobId(existingJob.id);
        }}
      />

      {/* Detail Inspector Drawer */}
      {profile && (
        <JobDetailDrawer
          uid={user.uid}
          job={selectedJob}
          profile={profile}
          onClose={() => setSelectedJobId(null)}
          onUpdated={() => {
            // Firestore onSnapshot refreshes jobs automatically
          }}
          onDeleted={(deletedId) => {
            if (selectedJobId === deletedId) {
              setSelectedJobId(null);
            }
          }}
        />
      )}
    </div>
  );
}
