import React, { useCallback, useEffect, useState } from 'react';
import {
  X,
  ExternalLink,
  Copy,
  Check,
  Trash2,
  Clock,
  RefreshCw,
} from 'lucide-react';
import type { CandidateProfile, HistoryEntry, JobOffer, JobStage } from '../types.ts';
import {
  CHANNEL_OPTIONS,
  STAGE_LABELS,
  STAGE_OPTIONS,
  WORK_MODE_LABELS,
  formatDateTime,
  formatShortDate,
  isSafeExternalUrl,
  stageTextClass,
} from '../utils/formatters.ts';
import {
  deleteJobCloud,
  fetchJobHistory,
  logJobFollowUpCloud,
  saveJobAnalysisCloud,
  saveJobDraftCloud,
  updateJobStageCloud,
} from '../lib/firestoreStore.ts';

interface JobDetailDrawerProps {
  uid: string;
  job: JobOffer | null;
  profile: CandidateProfile;
  onClose: () => void;
  onUpdated: (updated: JobOffer) => void;
  onDeleted: (deletedId: number) => void;
}

export const JobDetailDrawer: React.FC<JobDetailDrawerProps> = ({
  uid,
  job: incomingJob,
  profile,
  onClose,
  onUpdated,
  onDeleted,
}) => {
  const [job, setJob] = useState<JobOffer | null>(null);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [error, setError] = useState('');

  const [stage, setStage] = useState<JobStage>('nowa');
  const [cvVersion, setCvVersion] = useState('');
  const [channel, setChannel] = useState('');
  const [recruiterContact, setRecruiterContact] = useState('');
  const [stageNote, setStageNote] = useState('');
  const [savingStage, setSavingStage] = useState(false);

  const [followUpLoading, setFollowUpLoading] = useState(false);

  const [analyzing, setAnalyzing] = useState(false);
  const [draftLoading, setDraftLoading] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);
  const [savedDraftNotice, setSavedDraftNotice] = useState(false);
  const [draftText, setDraftText] = useState('');
  const [draftTarget, setDraftTarget] = useState('Recruiter / LinkedIn');
  const [copied, setCopied] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const reloadHistory = useCallback(
    async (docId: string | undefined) => {
      if (!docId) {
        setHistory([]);
        return;
      }
      setLoadingHistory(true);
      try {
        const entries = await fetchJobHistory(uid, docId);
        setHistory(entries);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to load activity history.');
      } finally {
        setLoadingHistory(false);
      }
    },
    [uid]
  );

  useEffect(() => {
    if (!incomingJob) {
      setJob(null);
      setHistory([]);
      return;
    }

    setError('');
    setConfirmDelete(false);
    setJob(incomingJob);
    setStage(incomingJob.stage);
    setCvVersion(incomingJob.cvVersion || profile.defaultCvVersion);
    setChannel(incomingJob.channel || CHANNEL_OPTIONS[0]);
    setRecruiterContact(incomingJob.recruiterContact || '');
    setStageNote('');
    setDraftText(incomingJob.applicationDraft || '');
    setDraftTarget(incomingJob.draftTarget || 'Recruiter / LinkedIn');
    void reloadHistory(incomingJob.docId);
  }, [incomingJob?.docId, incomingJob?.updatedAt, profile.defaultCvVersion, reloadHistory]);

  if (!incomingJob) return null;

  const currentJob = job ?? incomingJob;

  const handleQuickMarkSent = async () => {
    setSavingStage(true);
    setError('');
    try {
      const usedCv = cvVersion || profile.defaultCvVersion;
      const usedChannel = channel || CHANNEL_OPTIONS[0];
      const updated = await updateJobStageCloud(
        uid,
        currentJob,
        {
          stage: 'wysłane',
          cvVersion: usedCv,
          channel: usedChannel,
          recruiterContact,
          note: stageNote || `CV sent via ${usedChannel}`,
        },
        profile.followUpBusinessDays
      );
      setJob(updated);
      setStage(updated.stage);
      setStageNote('');
      onUpdated(updated);
      await reloadHistory(updated.docId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Error updating stage.');
    } finally {
      setSavingStage(false);
    }
  };

  const handleSaveStage = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingStage(true);
    setError('');

    try {
      const updated = await updateJobStageCloud(
        uid,
        currentJob,
        {
          stage,
          cvVersion,
          channel,
          recruiterContact,
          note: stageNote,
        },
        profile.followUpBusinessDays
      );
      setJob(updated);
      setStageNote('');
      onUpdated(updated);
      await reloadHistory(updated.docId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Error updating stage.');
    } finally {
      setSavingStage(false);
    }
  };

  const handleMarkFollowUp = async () => {
    setFollowUpLoading(true);
    setError('');
    try {
      const updated = await logJobFollowUpCloud(
        uid,
        currentJob,
        'Sent a follow-up message.',
        channel,
        profile.followUpBusinessDays
      );
      setJob(updated);
      onUpdated(updated);
      await reloadHistory(updated.docId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to log follow-up.');
    } finally {
      setFollowUpLoading(false);
    }
  };

  const handleAnalyze = async () => {
    setAnalyzing(true);
    setError('');
    try {
      const res = await fetch('/api/jobs/analyze-stateless', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ job: currentJob, profile }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to score CV match.');
      const updated = await saveJobAnalysisCloud(uid, currentJob, data.analysis, false, {
        description: data.enrichedDescription,
        salary: data.enrichedSalary,
      });
      setJob(updated);
      setDraftText(updated.applicationDraft || '');
      onUpdated(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to score CV match.');
    } finally {
      setAnalyzing(false);
    }
  };

  const handleGenerateDraft = async (mode: 'initial' | 'follow_up') => {
    setDraftLoading(true);
    setError('');
    try {
      const res = await fetch('/api/jobs/draft-stateless', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ job: currentJob, profile, target: draftTarget, mode }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to generate draft.');
      const updated = await saveJobDraftCloud(uid, currentJob, data.draft, data.target || draftTarget);
      setJob(updated);
      setDraftText(updated.applicationDraft || '');
      onUpdated(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to generate draft.');
    } finally {
      setDraftLoading(false);
    }
  };

  const handleCopyDraft = async () => {
    if (!draftText.trim()) return;
    try {
      await navigator.clipboard.writeText(draftText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore if clipboard unavailable
    }
  };

  const handleSaveDraft = async () => {
    setSavingDraft(true);
    setSavedDraftNotice(false);
    setError('');
    try {
      const updated = await saveJobDraftCloud(uid, currentJob, draftText, draftTarget);
      setJob(updated);
      onUpdated(updated);
      setSavedDraftNotice(true);
      setTimeout(() => setSavedDraftNotice(false), 2000);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save draft.');
    } finally {
      setSavingDraft(false);
    }
  };

  const handleDelete = async () => {
    try {
      await deleteJobCloud(uid, currentJob);
      onDeleted(currentJob.id);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete job offer.');
    }
  };

  const activeStage =
    job && ['wysłane', 'screening', 'rozmowa_techniczna'].includes(job.stage);

  return (
    <div
      className="fixed inset-0 z-40 flex justify-end bg-slate-900/35"
      role="dialog"
      aria-modal="true"
      aria-label="Job details"
    >
      <div className="w-full max-w-2xl bg-white border-l border-slate-200 h-full flex flex-col shadow-xl">
        {/* Drawer Header */}
        <div className="px-6 py-4 border-b border-slate-200 flex items-start justify-between gap-4 shrink-0">
          <div className="min-w-0">
            {job ? (
              <>
                <h2 className="text-lg font-semibold text-slate-900 text-balance">
                  {job.title}
                </h2>
                <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-500">
                  <span className="font-medium text-slate-700">{job.company}</span>
                  <span aria-hidden="true">·</span>
                  <span>{job.source}</span>
                  <span aria-hidden="true">·</span>
                  <span>{WORK_MODE_LABELS[job.workMode]}</span>
                  <span aria-hidden="true">·</span>
                  <span>{job.location}</span>
                  {job.salary && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums text-slate-700">{job.salary}</span>
                    </>
                  )}
                </div>
              </>
            ) : (
              <div className="h-6 w-48 bg-slate-100 rounded animate-pulse" />
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 text-slate-500 hover:text-slate-900 rounded-md focus-visible:outline-2 focus-visible:outline-blue-600 shrink-0"
            aria-label="Close panel"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Drawer Body */}
        <div className="flex-1 overflow-y-auto px-6 py-5 space-y-8">
          {error && (
            <div className="p-3 text-sm text-red-800 bg-red-50 border border-red-200 rounded-md">
              {error}
            </div>
          )}

          {!job ? (
            <div className="space-y-4">
              <div className="h-24 bg-slate-100 rounded-md animate-pulse" />
              <div className="h-36 bg-slate-100 rounded-md animate-pulse" />
            </div>
          ) : (
            <>
              {/* Quick Actions & Deduplication Metadata */}
              <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-slate-200">
                <div className="flex flex-wrap items-center gap-3 text-xs text-slate-500">
                  <span>
                    Hash: <code className="font-mono text-slate-700">{job.fingerprintHash.slice(0, 12)}</code>
                  </span>
                  {job.duplicateSources.length > 0 && (
                    <span>
                      · Blocked duplicates: <strong className="font-medium text-slate-700">{job.duplicateSources.join(', ')}</strong>
                    </span>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {(job.stage === 'nowa' || job.stage === 'pominięta') && (
                    <button
                      type="button"
                      onClick={handleQuickMarkSent}
                      disabled={savingStage}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 disabled:opacity-50 whitespace-nowrap shrink-0"
                    >
                      <Check className="w-3.5 h-3.5" />
                      <span>{savingStage ? 'Saving...' : 'Mark CV Sent'}</span>
                    </button>
                  )}
                  {isSafeExternalUrl(job.url) && (
                    <a
                      href={job.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 whitespace-nowrap shrink-0"
                    >
                      <span>Open Posting</span>
                      <ExternalLink className="w-3.5 h-3.5" />
                    </a>
                  )}
                  {!confirmDelete ? (
                    <button
                      type="button"
                      onClick={() => setConfirmDelete(true)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-600 bg-white border border-slate-200 rounded-md hover:text-red-700 hover:border-red-200 whitespace-nowrap shrink-0"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>Delete</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={handleDelete}
                      className="px-3 py-1.5 text-xs font-medium text-white bg-red-600 rounded-md hover:bg-red-700 whitespace-nowrap shrink-0"
                    >
                      Confirm Delete
                    </button>
                  )}
                </div>
              </div>

              {/* Section 1: CV Match Score */}
              <section className="space-y-3">
                <div className="flex items-center justify-between gap-4">
                  <div>
                    <h3 className="text-sm font-semibold text-slate-900">
                      CV Match & Interview Likelihood
                    </h3>
                    <p className="text-xs text-slate-500">
                      Target strong-match threshold: {profile.minScoreThreshold}/100
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={handleAnalyze}
                    disabled={analyzing}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded-md hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${analyzing ? 'animate-spin' : ''}`} />
                    <span>
                      {analyzing
                        ? 'Scoring...'
                        : job.matchScore !== null
                        ? 'Re-score'
                        : 'Score Fit'}
                    </span>
                  </button>
                </div>

                {job.matchScore !== null ? (
                  <div className="space-y-3 pt-1">
                    <div className="flex items-baseline gap-3">
                      <span
                        className={`text-2xl font-semibold font-mono tabular-nums ${
                          job.matchScore >= profile.minScoreThreshold
                            ? 'text-emerald-700'
                            : 'text-slate-700'
                        }`}
                      >
                        {job.matchScore}/100
                      </span>
                      <span className="text-xs text-slate-600">
                        {job.matchScore >= profile.minScoreThreshold
                          ? 'Strong fit — worth applying'
                          : `Below ${profile.minScoreThreshold} threshold`}
                      </span>
                    </div>

                    {job.matchSummary && (
                      <p className="text-sm text-slate-700 leading-relaxed">{job.matchSummary}</p>
                    )}

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-1">
                      <div>
                        <h4 className="text-xs font-semibold text-slate-800 mb-1.5">
                          Strengths
                        </h4>
                        {job.strengths.length > 0 ? (
                          <ul className="space-y-1 text-xs text-slate-700 list-disc pl-4">
                            {job.strengths.map((s, idx) => (
                              <li key={idx}>{s}</li>
                            ))}
                          </ul>
                        ) : (
                          <p className="text-xs text-slate-500">None listed</p>
                        )}
                      </div>

                      <div>
                        <h4 className="text-xs font-semibold text-slate-800 mb-1.5">
                          Gaps & Risks
                        </h4>
                        {job.gaps.length > 0 ? (
                          <ul className="space-y-1 text-xs text-slate-700 list-disc pl-4">
                            {job.gaps.map((g, idx) => (
                              <li key={idx}>{g}</li>
                            ))}
                          </ul>
                        ) : (
                          <p className="text-xs text-slate-500">No major gaps</p>
                        )}
                      </div>
                    </div>
                  </div>
                ) : (
                  <p className="text-xs text-slate-500">
                    Not scored yet. Click "Score Fit" to compare this posting against your CV.
                  </p>
                )}
              </section>

              <hr className="border-slate-200" />

              {/* Section 2: Application Draft */}
              <section className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-sm font-semibold text-slate-900">
                      Application Message / Email Draft
                    </h3>
                    <p className="text-xs text-slate-500">
                      Grounded strictly in verified facts from your CV
                    </p>
                  </div>

                  <div className="flex items-center gap-2">
                    <select
                      value={draftTarget}
                      onChange={(e) => setDraftTarget(e.target.value)}
                      className="px-2.5 py-1.5 text-xs bg-white border border-slate-300 rounded-md"
                    >
                      <option value="Recruiter / LinkedIn">Recruiter / LinkedIn</option>
                      <option value="Portal / Email">Portal / Email</option>
                    </select>
                    <button
                      type="button"
                      onClick={() => handleGenerateDraft('initial')}
                      disabled={draftLoading}
                      className="px-3 py-1.5 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded-md hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0"
                    >
                      {draftLoading ? 'Drafting...' : draftText ? 'Regenerate' : 'Generate Draft'}
                    </button>
                  </div>
                </div>

                <div className="space-y-2">
                  <textarea
                    rows={6}
                    value={draftText}
                    onChange={(e) => setDraftText(e.target.value)}
                    placeholder="Drafts are generated only on demand — click 'Generate Draft' above if you decide to apply..."
                    className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:border-blue-600 leading-relaxed"
                  />
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs text-emerald-700">
                      {savedDraftNotice ? 'Draft saved' : ''}
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={handleSaveDraft}
                        disabled={savingDraft}
                        className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 disabled:opacity-40 whitespace-nowrap shrink-0"
                      >
                        {savingDraft ? 'Saving...' : 'Save Draft'}
                      </button>
                      <button
                        type="button"
                        onClick={handleCopyDraft}
                        disabled={!draftText.trim()}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 disabled:opacity-40 whitespace-nowrap shrink-0"
                      >
                        {copied ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                        <span>{copied ? 'Copied' : 'Copy'}</span>
                      </button>
                    </div>
                  </div>
                </div>
              </section>

              <hr className="border-slate-200" />

              {/* Section 3: Stage & Follow-up Tracking */}
              <section className="space-y-4">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-semibold text-slate-900">
                    Application Stage & CV Tracking
                  </h3>
                  <span className={`text-xs ${stageTextClass(job.stage)}`}>
                    Current: {STAGE_LABELS[job.stage]}
                  </span>
                </div>

                {activeStage && (
                  <div
                    className={`p-3.5 rounded-md border flex flex-wrap items-center justify-between gap-3 ${
                      job.needsFollowUp
                        ? 'bg-amber-50 border-amber-200'
                        : 'bg-slate-50 border-slate-200'
                    }`}
                  >
                    <div className="flex items-center gap-2.5 text-xs">
                      <Clock
                        className={`w-4 h-4 shrink-0 ${
                          job.needsFollowUp ? 'text-amber-700' : 'text-slate-500'
                        }`}
                      />
                      <div>
                        <p className="font-medium text-slate-900">
                          {job.needsFollowUp
                            ? `Follow-up due (${job.businessDaysElapsed ?? 0} business days elapsed)`
                            : `${job.businessDaysElapsed ?? 0} business days since last update`}
                        </p>
                        <p className="text-slate-600">
                          Reminder after {profile.followUpBusinessDays} business days
                          {job.sentAt ? ` · CV sent: ${formatShortDate(job.sentAt)}` : ''}
                          {job.lastFollowUpAt ? ` · Last follow-up: ${formatShortDate(job.lastFollowUpAt)}` : ''}
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => handleGenerateDraft('follow_up')}
                        disabled={draftLoading}
                        className="px-3 py-1.5 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded-md hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0"
                      >
                        Draft Follow-up
                      </button>
                      <button
                        type="button"
                        onClick={handleMarkFollowUp}
                        disabled={followUpLoading}
                        className="px-3 py-1.5 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap shrink-0"
                      >
                        {followUpLoading ? 'Saving...' : 'Mark Follow-up Sent'}
                      </button>
                    </div>
                  </div>
                )}

                <form onSubmit={handleSaveStage} className="space-y-3">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        Stage
                      </label>
                      <select
                        value={stage}
                        onChange={(e) => setStage(e.target.value as JobStage)}
                        className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
                      >
                        {STAGE_OPTIONS.map((opt) => (
                          <option key={opt} value={opt}>
                            {STAGE_LABELS[opt]}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        CV Version
                      </label>
                      <input
                        type="text"
                        value={cvVersion}
                        onChange={(e) => setCvVersion(e.target.value)}
                        placeholder={profile.defaultCvVersion}
                        className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
                      />
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        Channel
                      </label>
                      <select
                        value={channel}
                        onChange={(e) => setChannel(e.target.value)}
                        className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
                      >
                        {CHANNEL_OPTIONS.map((ch) => (
                          <option key={ch} value={ch}>
                            {ch}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        Recruiter / Contact
                      </label>
                      <input
                        type="text"
                        value={recruiterContact}
                        onChange={(e) => setRecruiterContact(e.target.value)}
                        placeholder="e.g. Anna Smith / email"
                        className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Stage Note
                    </label>
                    <input
                      type="text"
                      value={stageNote}
                      onChange={(e) => setStageNote(e.target.value)}
                      placeholder="e.g. Submitted via portal / Technical call scheduled for Friday 10:00"
                      className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
                    />
                  </div>

                  <div className="flex justify-end">
                    <button
                      type="submit"
                      disabled={savingStage}
                      className="px-4 py-2 text-xs font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 disabled:opacity-50 whitespace-nowrap shrink-0"
                    >
                      {savingStage ? 'Saving...' : 'Save Stage'}
                    </button>
                  </div>
                </form>
              </section>

              <hr className="border-slate-200" />

              {/* Section 4: History */}
              <section className="space-y-3">
                <h3 className="text-sm font-semibold text-slate-900">
                  Activity History
                </h3>
                {loadingHistory ? (
                  <p className="text-xs text-slate-500">Loading activity history...</p>
                ) : history.length > 0 ? (
                  <div className="divide-y divide-slate-100 border border-slate-200 rounded-md">
                    {history.map((entry) => (
                      <div key={entry.id} className="px-3.5 py-2.5 text-xs space-y-1">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-medium text-slate-900">
                            {entry.eventType === 'created' && 'Offer added'}
                            {entry.eventType === 'cv_sent' && 'CV sent'}
                            {entry.eventType === 'follow_up' && 'Follow-up sent'}
                            {entry.eventType === 'duplicate_merged' && 'Duplicate blocked'}
                            {entry.eventType === 'status_change' &&
                              `Stage changed: ${entry.fromStage ? STAGE_LABELS[entry.fromStage] : '—'} → ${STAGE_LABELS[entry.toStage]}`}
                          </span>
                          <span className="font-mono tabular-nums text-slate-500">
                            {formatDateTime(entry.createdAt)}
                          </span>
                        </div>
                        {(entry.cvVersion || entry.channel) && (
                          <div className="text-slate-500">
                            {[entry.cvVersion, entry.channel].filter(Boolean).join(' · ')}
                          </div>
                        )}
                        {entry.note && <p className="text-slate-700">{entry.note}</p>}
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-xs text-slate-500">No history entries yet.</p>
                )}
              </section>

              <hr className="border-slate-200" />

              {/* Section 5: Offer Description */}
              <section className="space-y-2 pb-6">
                <h3 className="text-sm font-semibold text-slate-900">Full Description</h3>
                <p className="text-xs text-slate-700 whitespace-pre-wrap leading-relaxed">
                  {job.description || 'No description saved.'}
                </p>
              </section>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
