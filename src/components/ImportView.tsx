import React, { useEffect, useState } from 'react';
import { Download, Layers, Mail, RefreshCw, LogOut } from 'lucide-react';
import type { BatchImportResult, CandidateProfile, ImportLog, JobOffer, PublicFeedKey } from '../types.ts';
import { formatDateTime } from '../utils/formatters.ts';
import { getAccessToken, googleSignIn } from '../lib/googleAuth.ts';
import {
  buildExistingHashesPayload,
  createOrDeduplicateJobCloud,
  isOfferDismissed,
  recordImportLogCloud,
  subscribeImportLogs,
  type DismissedOfferRecord,
  type PreparedOfferInput,
} from '../lib/firestoreStore.ts';
import { GoogleSignInButton } from './GoogleSignInButton.tsx';

interface ImportViewProps {
  uid: string;
  userEmail: string | null;
  gmailToken: string | null;
  onGmailTokenUpdated: (token: string | null) => void;
  profile: CandidateProfile | null;
  existingJobs: JobOffer[];
  dismissedOffers?: DismissedOfferRecord[];
  onOpenJobId: (jobId: number) => void;
  onGmailImportComplete?: (noticeText: string, warningText?: string) => void;
  onExportJson: () => void;
  excludeB2bOnly?: boolean;
}

const DEFAULT_GMAIL_QUERY =
  'newer_than:14d (from:pracuj.pl OR from:indeed.com OR from:nofluffjobs.com OR from:justjoin.it OR from:linkedin.com OR subject:(job alert OR oferta pracy OR recommended jobs))';

const SAMPLE_BATCH_TEXT = `[
  {
    "title": "Digital Accessibility & CMS Specialist",
    "company": "Helvetia Digital AG",
    "location": "Remote (EU)",
    "workMode": "remote",
    "source": "NoFluffJobs",
    "url": "https://nofluffjobs.com/pl/job/helvetia-accessibility-cms",
    "salary": "15 000 - 18 000 PLN net B2B",
    "description": "WCAG 2.2 AA audits, Sanity & Contentful CMS workflows, Playwright + Axe automated testing."
  }
]`;

export const ImportView: React.FC<ImportViewProps> = ({
  uid,
  userEmail,
  gmailToken,
  onGmailTokenUpdated,
  profile,
  existingJobs,
  dismissedOffers = [],
  onOpenJobId,
  onGmailImportComplete,
  onExportJson,
  excludeB2bOnly = true,
}) => {
  const [feed, setFeed] = useState<PublicFeedKey>('poland');
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(40);
  const [fetchingFeed, setFetchingFeed] = useState(false);

  const [gmailQuery, setGmailQuery] = useState(DEFAULT_GMAIL_QUERY);
  const [gmailMaxEmails, setGmailMaxEmails] = useState(5);
  const [gmailLoading, setGmailLoading] = useState(false);
  const [gmailAuthLoading, setGmailAuthLoading] = useState(false);
  const [emailsScannedInfo, setEmailsScannedInfo] = useState<number | null>(null);

  const [rawBatch, setRawBatch] = useState('');
  const [batchSource, setBatchSource] = useState('Manual Batch Import');
  const [importingBatch, setImportingBatch] = useState(false);

  const [lastResult, setLastResult] = useState<BatchImportResult | null>(null);
  const [logs, setLogs] = useState<ImportLog[]>([]);
  const [error, setError] = useState('');

  useEffect(() => {
    const unsub = subscribeImportLogs(
      uid,
      (list) => setLogs(list),
      (err) => setError(err.message)
    );
    return () => unsub();
  }, [uid]);

  const getHashesPayload = () => buildExistingHashesPayload(existingJobs, dismissedOffers);

  const persistPreparedItems = async (
    items: PreparedOfferInput[],
    sourceName: string,
    recordWhenEmpty: boolean,
    skipDismissed = true
  ): Promise<BatchImportResult> => {
    const workingJobs = [...existingJobs];
    const summary: BatchImportResult = {
      totalProcessed: items.length,
      addedCount: 0,
      duplicateCount: 0,
      results: [],
    };

    for (const item of items) {
      if (skipDismissed && isOfferDismissed(item, dismissedOffers)) {
        summary.duplicateCount += 1;
        summary.results.push({
          title: item.title,
          company: item.company,
          status: 'duplicate',
          reason: 'Previously deleted / dismissed',
        });
        continue;
      }
      const outcome = await createOrDeduplicateJobCloud(uid, workingJobs, item, false);
      if (outcome.status === 'created') {
        summary.addedCount += 1;
        workingJobs.push(outcome.job);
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

    if (recordWhenEmpty || summary.totalProcessed > 0) {
      await recordImportLogCloud(
        uid,
        sourceName,
        summary.totalProcessed,
        summary.addedCount,
        summary.duplicateCount
      );
    }

    return summary;
  };

  const handleConnectGmail = async () => {
    setGmailAuthLoading(true);
    setError('');
    try {
      const { accessToken } = await googleSignIn(true);
      onGmailTokenUpdated(accessToken);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Google sign-in failed.');
    } finally {
      setGmailAuthLoading(false);
    }
  };

  const handleDisconnectGmail = () => {
    onGmailTokenUpdated(null);
  };

  const handleImportFromGmail = async (e: React.FormEvent) => {
    e.preventDefault();
    const token = gmailToken || getAccessToken();
    if (!token) {
      setError('Click "Connect Gmail Alerts" first to grant read-only access to Gmail.');
      return;
    }

    setGmailLoading(true);
    setError('');
    setLastResult(null);
    setEmailsScannedInfo(null);

    try {
      const res = await fetch('/api/jobs/import-gmail', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          query: gmailQuery,
          maxEmails: gmailMaxEmails,
          cloudMode: true,
          autoScore: true,
          excludeB2bOnly,
          profile,
          existingHashes: getHashesPayload(),
        }),
      });
      const data = (await res.json()) as {
        error?: string;
        emailsScanned?: number;
        items?: PreparedOfferInput[];
        scoredCount?: number;
        above50Count?: number;
        below50Count?: number;
        aboveThresholdCount?: number;
        scoreError?: string;
      };
      if (res.status === 401) {
        onGmailTokenUpdated(null);
      }
      if (!res.ok) throw new Error(data.error || 'Failed to import alerts from Gmail.');

      const scannedEmails = data.emailsScanned ?? 0;
      setEmailsScannedInfo(scannedEmails);
      const summary = await persistPreparedItems(data.items ?? [], 'Gmail Alerts', false);
      setLastResult(summary);

      const threshold = profile?.minScoreThreshold ?? 70;
      const scored = data.scoredCount ?? 0;
      const strong = data.aboveThresholdCount ?? 0;
      const below50 = data.below50Count ?? 0;
      const noticeText =
        summary.addedCount > 0
          ? `Gmail scan checked ${scannedEmails} email(s): added ${summary.addedCount} new offer(s) to Jobs & Pipeline (${scored} scored against your CV, ${strong} strong ${threshold}+ matches${
              below50 > 0 ? `, ${below50} below 50 under Show <50` : ''
            }).`
          : `Gmail scan checked ${scannedEmails} email(s): ${summary.totalProcessed} offer(s) found (${summary.duplicateCount} already in your pipeline).`;

      const warningText = data.scoreError
        ? `Imported ${summary.addedCount} offer(s), but CV scoring stopped: ${data.scoreError}`
        : undefined;

      if (onGmailImportComplete) {
        onGmailImportComplete(noticeText, warningText);
      } else if (warningText) {
        setError(warningText);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gmail import error.');
    } finally {
      setGmailLoading(false);
    }
  };

  const handleFetchPublicFeed = async (e: React.FormEvent) => {
    e.preventDefault();
    setFetchingFeed(true);
    setError('');
    setLastResult(null);
    setEmailsScannedInfo(null);

    try {
      const res = await fetch('/api/jobs/fetch-public-feed', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          feed,
          query,
          limit,
          cloudMode: true,
          excludeB2bOnly,
          profile,
          existingHashes: getHashesPayload(),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to fetch offers.');
      const summary = await persistPreparedItems(
        data.items ?? [],
        data.sourceName || `Feed (${feed})`,
        true
      );
      setLastResult(summary);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'API fetch error.');
    } finally {
      setFetchingFeed(false);
    }
  };

  const handleBatchImport = async (e: React.FormEvent) => {
    e.preventDefault();
    setImportingBatch(true);
    setError('');
    setLastResult(null);
    setEmailsScannedInfo(null);

    try {
      const res = await fetch('/api/jobs/prepare-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ raw: rawBatch, source: batchSource }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Batch import failed.');
      const summary = await persistPreparedItems(
        data.items ?? [],
        batchSource.trim() || 'Manual Batch Import',
        true,
        false
      );
      setLastResult(summary);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Batch import error.');
    } finally {
      setImportingBatch(false);
    }
  };

  return (
    <div className="p-6 max-w-6xl space-y-8">
      {error && (
        <div className="p-3.5 text-sm text-red-800 bg-red-50 border border-red-200 rounded-md">
          {error}
        </div>
      )}

      {/* Gmail Alerts Importer */}
      <section className="bg-white border border-slate-200 rounded-lg p-6 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1">
            <h2 className="text-base font-semibold text-slate-900">
              Gmail Job Alerts (Pracuj.pl, Indeed, LinkedIn, NoFluffJobs)
            </h2>
            <p className="text-xs text-slate-600 max-w-2xl">
              Enable free daily email alerts on Pracuj.pl or Indeed — JobSeeker reads your alert emails (read-only), extracts and deduplicates offers, scores them against your CV, and adds them directly to Jobs &amp; Pipeline.
            </p>
          </div>

          {gmailToken ? (
            <div className="flex items-center gap-3 text-xs">
              <span className="text-slate-700 font-medium">{userEmail ?? 'Google connected'}</span>
              <button
                type="button"
                onClick={handleDisconnectGmail}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-slate-600 bg-white border border-slate-300 rounded-md hover:text-slate-900 whitespace-nowrap shrink-0"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span>Disconnect Gmail</span>
              </button>
            </div>
          ) : (
            <GoogleSignInButton
              onClick={handleConnectGmail}
              disabled={gmailAuthLoading}
              label={gmailAuthLoading ? 'Authorizing Gmail...' : 'Connect Gmail Alerts'}
            />
          )}
        </div>

        {gmailToken && (
          <form onSubmit={handleImportFromGmail} className="pt-2 border-t border-slate-100 space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
              <div className="sm:col-span-3">
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Gmail Search Filter
                </label>
                <input
                  type="text"
                  value={gmailQuery}
                  onChange={(e) => setGmailQuery(e.target.value)}
                  className="w-full px-3 py-2 text-xs font-mono bg-white border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Max Emails
                </label>
                <select
                  value={gmailMaxEmails}
                  onChange={(e) => setGmailMaxEmails(Number(e.target.value))}
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
                >
                  <option value={3}>3 emails</option>
                  <option value={5}>5 emails</option>
                  <option value={10}>10 emails</option>
                </select>
              </div>
            </div>

            <button
              type="submit"
              disabled={gmailLoading}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              <Mail className="w-4 h-4" />
              <span>{gmailLoading ? 'Scanning & scoring Gmail alerts...' : 'Import & Score from Gmail'}</span>
            </button>
          </form>
        )}
      </section>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Live Public API Importer */}
        <section className="bg-white border border-slate-200 rounded-lg p-6 space-y-4">
          <div className="space-y-1">
            <h2 className="text-base font-semibold text-slate-900">
              Fetch Live Offers (Public APIs)
            </h2>
            <p className="text-xs text-slate-600">
              Pulls active job postings directly from job boards, normalizes fields, and removes duplicates.
            </p>
          </div>

          <form onSubmit={handleFetchPublicFeed} className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Source
                </label>
                <select
                  value={feed}
                  onChange={(e) => setFeed(e.target.value as PublicFeedKey)}
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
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
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Offer Limit
                </label>
                <select
                  value={limit}
                  onChange={(e) => setLimit(Number(e.target.value))}
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
                >
                  <option value={15}>15 offers</option>
                  <option value={25}>25 offers</option>
                  <option value={40}>40 offers</option>
                  <option value={60}>60 offers</option>
                  <option value={100}>100 offers</option>
                </select>
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Keywords (optional)
              </label>
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Leave blank to auto-match your CV, or type e.g. CMS, localization, webops"
                className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
              />
            </div>

            <button
              type="submit"
              disabled={fetchingFeed}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`w-4 h-4 ${fetchingFeed ? 'animate-spin' : ''}`} />
              <span>{fetchingFeed ? 'Fetching & deduplicating...' : 'Fetch & Deduplicate'}</span>
            </button>
          </form>
        </section>

        {/* Batch JSON / Text Importer */}
        <section className="bg-white border border-slate-200 rounded-lg p-6 space-y-4">
          <div className="flex items-start justify-between gap-4">
            <div className="space-y-1">
              <h2 className="text-base font-semibold text-slate-900">
                Batch Import (JSON or Text Lines)
              </h2>
              <p className="text-xs text-slate-600">
                Paste a JSON array or lines formatted as: Title | Company | Location | Mode | URL | Source | Description
              </p>
            </div>
            <button
              type="button"
              onClick={() => setRawBatch(SAMPLE_BATCH_TEXT)}
              className="px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-slate-50 border border-slate-300 rounded-md hover:bg-slate-100 whitespace-nowrap shrink-0"
            >
              Insert Example
            </button>
          </div>

          <form onSubmit={handleBatchImport} className="space-y-3">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Default Source Name
              </label>
              <input
                type="text"
                value={batchSource}
                onChange={(e) => setBatchSource(e.target.value)}
                className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
              />
            </div>

            <div>
              <textarea
                rows={5}
                value={rawBatch}
                onChange={(e) => setRawBatch(e.target.value)}
                placeholder='[{"title": "...", "company": "...", "url": "..."}] or pipe-separated lines'
                className="w-full px-3 py-2 text-xs font-mono bg-white border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
              />
            </div>

            <button
              type="submit"
              disabled={importingBatch || !rawBatch.trim()}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              <Layers className="w-4 h-4" />
              <span>{importingBatch ? 'Importing...' : 'Normalize & Import'}</span>
            </button>
          </form>
        </section>
      </div>

      {/* Last Import Result */}
      {lastResult && (
        <section className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="px-6 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-4">
            <h3 className="text-sm font-semibold text-slate-900">
              Last Import Result
              {emailsScannedInfo !== null && (
                <span className="font-normal text-slate-500 ml-2">
                  (scanned {emailsScannedInfo} emails)
                </span>
              )}
            </h3>
            <div className="flex items-center gap-4 text-xs font-mono tabular-nums text-slate-700">
              <span>Processed: {lastResult.totalProcessed}</span>
              <span aria-hidden="true">·</span>
              <span className="text-emerald-700 font-semibold">Added: {lastResult.addedCount}</span>
              <span aria-hidden="true">·</span>
              <span className="text-amber-700 font-semibold">Duplicates: {lastResult.duplicateCount}</span>
            </div>
          </div>

          {lastResult.results.length === 0 ? (
            <p className="px-6 py-4 text-xs text-slate-500">
              No matching offers found in this run.
            </p>
          ) : (
            <div className="divide-y divide-slate-100">
              {lastResult.results.map((item, idx) => (
                <div key={idx} className="px-6 py-2.5 flex items-center justify-between gap-4 text-xs">
                  <div className="min-w-0">
                    <span className="font-medium text-slate-900">{item.title}</span>
                    <span className="text-slate-500"> · {item.company}</span>
                    {item.reason && (
                      <span className="text-amber-700"> · {item.reason}</span>
                    )}
                  </div>
                  <div className="flex items-center gap-3 shrink-0">
                    <span
                      className={
                        item.status === 'created'
                          ? 'text-emerald-700 font-medium'
                          : 'text-amber-700 font-medium'
                      }
                    >
                      {item.status === 'created' ? 'Added' : 'Duplicate skipped'}
                    </span>
                    {item.jobId && (
                      <button
                        type="button"
                        onClick={() => onOpenJobId(item.jobId!)}
                        className="text-blue-600 hover:underline whitespace-nowrap"
                      >
                        Open
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* Import History Logs */}
      <section className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-slate-900">Import History</h3>
          <button
            type="button"
            onClick={onExportJson}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-700 hover:text-slate-900"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Download Full JSON</span>
          </button>
        </div>
        {logs.length === 0 ? (
          <p className="px-6 py-6 text-xs text-slate-500">
            No batch imports run yet.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-slate-500 bg-slate-50">
                  <th className="py-2.5 px-6 font-medium">Date</th>
                  <th className="py-2.5 px-4 font-medium">Source</th>
                  <th className="py-2.5 px-4 font-medium text-right">Fetched</th>
                  <th className="py-2.5 px-4 font-medium text-right">Added</th>
                  <th className="py-2.5 px-6 font-medium text-right">Duplicates Blocked</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {logs.map((log) => (
                  <tr key={log.id} className="hover:bg-slate-50/70">
                    <td className="py-2.5 px-6 font-mono tabular-nums text-slate-500">
                      {formatDateTime(log.createdAt)}
                    </td>
                    <td className="py-2.5 px-4 font-medium text-slate-900">{log.sourceName}</td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums">{log.totalFetched}</td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums text-emerald-700">
                      {log.addedCount}
                    </td>
                    <td className="py-2.5 px-6 text-right font-mono tabular-nums text-amber-700">
                      {log.duplicateCount}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
};
