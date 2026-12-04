import React, { useState } from 'react';
import { X, AlertTriangle, CheckCircle2 } from 'lucide-react';
import type { JobOffer, WorkMode } from '../types.ts';
import { createOrDeduplicateJobCloud, type PreparedOfferInput } from '../lib/firestoreStore.ts';

interface AddOfferModalProps {
  uid: string;
  existingJobs: JobOffer[];
  isOpen: boolean;
  onClose: () => void;
  onCreated: (job: JobOffer) => void;
  onOpenExisting: (job: JobOffer) => void;
}

export const AddOfferModal: React.FC<AddOfferModalProps> = ({
  uid,
  existingJobs,
  isOpen,
  onClose,
  onCreated,
  onOpenExisting,
}) => {
  const [title, setTitle] = useState('');
  const [company, setCompany] = useState('');
  const [source, setSource] = useState('NoFluffJobs');
  const [workMode, setWorkMode] = useState<WorkMode>('zdalnie');
  const [location, setLocation] = useState('Remote');
  const [url, setUrl] = useState('');
  const [salary, setSalary] = useState('');
  const [description, setDescription] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [duplicateInfo, setDuplicateInfo] = useState<{
    reason: string;
    job: JobOffer;
  } | null>(null);

  if (!isOpen) return null;

  const resetForm = () => {
    setTitle('');
    setCompany('');
    setSource('NoFluffJobs');
    setWorkMode('zdalnie');
    setLocation('Remote');
    setUrl('');
    setSalary('');
    setDescription('');
    setError('');
    setDuplicateInfo(null);
  };

  const handleClose = () => {
    resetForm();
    onClose();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setDuplicateInfo(null);
    setSubmitting(true);

    try {
      const res = await fetch('/api/jobs/prepare-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title,
          company,
          source,
          workMode,
          location,
          url,
          salary,
          description,
        }),
      });
      const prep = (await res.json()) as { items?: PreparedOfferInput[]; error?: string };
      if (!res.ok || !prep.items?.length) {
        throw new Error(prep.error || 'Failed to prepare job offer.');
      }

      const outcome = await createOrDeduplicateJobCloud(uid, existingJobs, prep.items[0], false);

      if (outcome.status === 'duplicate') {
        setDuplicateInfo({
          reason: outcome.reason || 'A matching job entry already exists in the database.',
          job: outcome.job,
        });
      } else {
        onCreated(outcome.job);
        handleClose();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'An error occurred while saving.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="add-offer-title"
    >
      <div className="w-full max-w-2xl bg-white border border-slate-200 rounded-lg shadow-lg overflow-hidden">
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200">
          <h2 id="add-offer-title" className="text-base font-semibold text-slate-900">
            Add Job Offer
          </h2>
          <button
            type="button"
            onClick={handleClose}
            className="p-2 text-slate-500 hover:text-slate-900 rounded-md focus-visible:outline-2 focus-visible:outline-blue-600"
            aria-label="Close modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-6 space-y-4 max-h-[80vh] overflow-y-auto">
          {error && (
            <div className="p-3 text-sm text-red-800 bg-red-50 border border-red-200 rounded-md">
              {error}
            </div>
          )}

          {duplicateInfo && (
            <div className="p-4 bg-amber-50 border border-amber-200 rounded-md space-y-2">
              <div className="flex items-start gap-2 text-sm font-medium text-amber-900">
                <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0 text-amber-700" />
                <div>
                  <p>Duplicate detected — no second entry created</p>
                  <p className="text-xs font-normal text-amber-800 mt-1">
                    Reason: {duplicateInfo.reason}. Source was recorded on the existing offer ({duplicateInfo.job.title} · {duplicateInfo.job.company}).
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-3 pt-1">
                <button
                  type="button"
                  onClick={() => {
                    const existing = duplicateInfo.job;
                    handleClose();
                    onOpenExisting(existing);
                  }}
                  className="px-3 py-1.5 text-xs font-medium text-amber-900 bg-white border border-amber-300 rounded-md hover:bg-amber-100 whitespace-nowrap shrink-0"
                >
                  Open Existing Offer
                </button>
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Job Title *
              </label>
              <input
                type="text"
                required
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g. Senior WebOps Specialist"
                className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Company *
              </label>
              <input
                type="text"
                required
                value={company}
                onChange={(e) => setCompany(e.target.value)}
                placeholder="e.g. Acme Cloud"
                className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Source / Portal
              </label>
              <input
                type="text"
                value={source}
                onChange={(e) => setSource(e.target.value)}
                placeholder="e.g. NoFluffJobs, Pracuj.pl, Indeed, LinkedIn"
                className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Work Mode
              </label>
              <select
                value={workMode}
                onChange={(e) => setWorkMode(e.target.value as WorkMode)}
                className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
              >
                <option value="zdalnie">Remote</option>
                <option value="hybrydowo">Hybrid</option>
                <option value="stacjonarnie">On-site</option>
                <option value="nieokreślony">Unspecified</option>
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Location
              </label>
              <input
                type="text"
                value={location}
                onChange={(e) => setLocation(e.target.value)}
                placeholder="e.g. Warsaw / Remote"
                className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Salary Range
              </label>
              <input
                type="text"
                value={salary}
                onChange={(e) => setSalary(e.target.value)}
                placeholder="e.g. 14 000 – 17 000 PLN net"
                className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
              />
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              Job Posting URL
            </label>
            <input
              type="url"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://..."
              className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              Job Description & Requirements
            </label>
            <textarea
              rows={5}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Paste the job description and requirements here for duplicate hashing and CV match scoring..."
              className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
            />
          </div>

          <div className="flex items-center justify-between pt-3 border-t border-slate-200">
            <div className="flex items-center gap-1.5 text-xs text-slate-500">
              <CheckCircle2 className="w-3.5 h-3.5 text-slate-400" />
              <span>Automatic URL & content-hash deduplication</span>
            </div>
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={handleClose}
                className="px-4 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 whitespace-nowrap shrink-0"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="px-4 py-2 text-sm font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                {submitting ? 'Checking...' : 'Save Offer'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};
