import React, { useEffect, useRef, useState } from 'react';
import { Check, FileText, Loader2, Upload } from 'lucide-react';
import type { CandidateProfile, WorkMode } from '../types.ts';
import { WORK_MODE_LABELS } from '../utils/formatters.ts';
import { saveProfileCloud } from '../lib/firestoreStore.ts';

interface ProfileViewProps {
  uid: string;
  profile: CandidateProfile;
  onSaved: (updated: CandidateProfile) => void;
}

const ALL_WORK_MODES: WorkMode[] = ['zdalnie', 'hybrydowo', 'stacjonarnie'];
const MAX_PDF_BYTES = 10 * 1024 * 1024;

export const ProfileView: React.FC<ProfileViewProps> = ({ uid, profile, onSaved }) => {
  const [fullName, setFullName] = useState(profile.fullName);
  const [headline, setHeadline] = useState(profile.headline);
  const [defaultCvVersion, setDefaultCvVersion] = useState(profile.defaultCvVersion);
  const [minScoreThreshold, setMinScoreThreshold] = useState(profile.minScoreThreshold);
  const [followUpBusinessDays, setFollowUpBusinessDays] = useState(profile.followUpBusinessDays);
  const [preferredWorkModes, setPreferredWorkModes] = useState<WorkMode[]>(profile.preferredWorkModes);
  const [cvText, setCvText] = useState(profile.cvText);

  const [saving, setSaving] = useState(false);
  const [parsingPdf, setParsingPdf] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [pdfNotice, setPdfNotice] = useState('');
  const [savedNotice, setSavedNotice] = useState(false);
  const [error, setError] = useState('');

  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setFullName(profile.fullName);
    setHeadline(profile.headline);
    setDefaultCvVersion(profile.defaultCvVersion);
    setMinScoreThreshold(profile.minScoreThreshold);
    setFollowUpBusinessDays(profile.followUpBusinessDays);
    setPreferredWorkModes(profile.preferredWorkModes);
    setCvText(profile.cvText);
  }, [profile]);

  const toggleWorkMode = (mode: WorkMode) => {
    setPreferredWorkModes((prev) =>
      prev.includes(mode) ? prev.filter((m) => m !== mode) : [...prev, mode]
    );
  };

  const persistProfile = async (payload: {
    fullName: string;
    headline: string;
    defaultCvVersion: string;
    minScoreThreshold: number;
    followUpBusinessDays: number;
    preferredWorkModes: WorkMode[];
    cvText: string;
  }) => {
    const saved = await saveProfileCloud(uid, payload);
    onSaved(saved);
    return saved;
  };

  const handlePdfUpload = async (file: File) => {
    setError('');
    setPdfNotice('');
    setSavedNotice(false);

    const isPdf =
      file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
    if (!isPdf) {
      setError('Please select a PDF file (.pdf).');
      return;
    }
    if (file.size === 0 || file.size > MAX_PDF_BYTES) {
      setError('PDF file must be non-empty and under 10 MB.');
      return;
    }

    setParsingPdf(true);
    try {
      const parseRes = await fetch('/api/profile/parse-cv-pdf', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/pdf',
          'X-File-Name': encodeURIComponent(file.name),
        },
        body: file,
      });

      const parsed = (await parseRes.json()) as {
        error?: string;
        fileName?: string;
        fullName?: string;
        headline?: string;
        cvText?: string;
        preferredWorkModes?: WorkMode[];
      };

      if (!parseRes.ok) {
        throw new Error(parsed.error || 'Failed to extract information from PDF.');
      }

      const nextFullName = parsed.fullName?.trim() || fullName;
      const nextHeadline = parsed.headline?.trim() || headline;
      const nextCvVersion = parsed.fileName?.trim() || file.name;
      const nextCvText = parsed.cvText?.trim() || cvText;
      const nextWorkModes =
        Array.isArray(parsed.preferredWorkModes) && parsed.preferredWorkModes.length > 0
          ? parsed.preferredWorkModes
          : preferredWorkModes;

      setFullName(nextFullName);
      setHeadline(nextHeadline);
      setDefaultCvVersion(nextCvVersion);
      setCvText(nextCvText);
      setPreferredWorkModes(nextWorkModes);

      await persistProfile({
        fullName: nextFullName,
        headline: nextHeadline,
        defaultCvVersion: nextCvVersion,
        minScoreThreshold: Number(minScoreThreshold),
        followUpBusinessDays: Number(followUpBusinessDays),
        preferredWorkModes: nextWorkModes,
        cvText: nextCvText,
      });

      setPdfNotice(
        `Extracted CV details from "${nextCvVersion}" and saved your profile. Review or adjust any field below.`
      );
      setSavedNotice(true);
      setTimeout(() => setSavedNotice(false), 3000);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to parse PDF CV.');
    } finally {
      setParsingPdf(false);
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setSavedNotice(false);
    setError('');

    try {
      await persistProfile({
        fullName,
        headline,
        defaultCvVersion,
        minScoreThreshold: Number(minScoreThreshold),
        followUpBusinessDays: Number(followUpBusinessDays),
        preferredWorkModes,
        cvText,
      });
      setSavedNotice(true);
      setTimeout(() => setSavedNotice(false), 2500);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save profile.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="p-6 max-w-4xl space-y-6">
      {error && (
        <div className="p-3.5 text-sm text-red-800 bg-red-50 border border-red-200 rounded-md">
          {error}
        </div>
      )}

      {pdfNotice && (
        <div className="p-3.5 text-sm text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-md flex items-center gap-2">
          <Check className="w-4 h-4 shrink-0 text-emerald-600" />
          <span>{pdfNotice}</span>
        </div>
      )}

      <form onSubmit={handleSubmit} className="bg-white border border-slate-200 rounded-lg p-6 space-y-6">
        <div className="space-y-1">
          <h2 className="text-base font-semibold text-slate-900">
            Candidate Profile & CV Scoring Rules
          </h2>
          <p className="text-xs text-slate-600">
            Upload your PDF resume to populate fields automatically, or edit the verified facts manually below.
          </p>
        </div>

        {/* PDF CV Upload Dropzone */}
        <div
          onDragOver={(e) => {
            e.preventDefault();
            if (!parsingPdf) setDragActive(true);
          }}
          onDragLeave={() => setDragActive(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragActive(false);
            if (parsingPdf) return;
            const file = e.dataTransfer.files?.[0];
            if (file) void handlePdfUpload(file);
          }}
          className={`border border-dashed rounded-lg p-4 transition-colors flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 ${
            dragActive
              ? 'border-blue-600 bg-blue-50/50'
              : 'border-slate-300 bg-slate-50/70 hover:border-slate-400'
          }`}
        >
          <div className="flex items-start gap-3">
            <div className="p-2 bg-white border border-slate-200 rounded-md text-slate-600 shrink-0">
              <FileText className="w-4 h-4" />
            </div>
            <div>
              <p className="text-sm font-medium text-slate-900">
                Import CV from PDF
              </p>
              <p className="text-xs text-slate-600">
                Drop your PDF resume here or browse to extract your name, headline, skills, and work history automatically (max 10 MB).
              </p>
            </div>
          </div>

          <div className="shrink-0">
            <input
              ref={fileInputRef}
              type="file"
              accept="application/pdf,.pdf"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void handlePdfUpload(file);
              }}
            />
            <button
              type="button"
              disabled={parsingPdf || saving}
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded-md hover:bg-slate-50 disabled:opacity-60 whitespace-nowrap shrink-0"
            >
              {parsingPdf ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-600" />
                  Extracting PDF...
                </>
              ) : (
                <>
                  <Upload className="w-3.5 h-3.5 text-slate-600" />
                  Upload PDF CV
                </>
              )}
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              Full Name
            </label>
            <input
              type="text"
              required
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
              className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              Default CV File Version
            </label>
            <input
              type="text"
              value={defaultCvVersion}
              onChange={(e) => setDefaultCvVersion(e.target.value)}
              placeholder="e.g. CV_WebOps_2026_v3.pdf"
              className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
            />
          </div>

          <div className="sm:col-span-2">
            <label className="block text-xs font-medium text-slate-700 mb-1">
              Target Role / Specialization
            </label>
            <input
              type="text"
              value={headline}
              onChange={(e) => setHeadline(e.target.value)}
              className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              Strong Match Threshold (0–100)
            </label>
            <input
              type="number"
              min={0}
              max={100}
              value={minScoreThreshold}
              onChange={(e) => setMinScoreThreshold(Number(e.target.value))}
              className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              Follow-up Reminder After (business days)
            </label>
            <input
              type="number"
              min={1}
              max={30}
              value={followUpBusinessDays}
              onChange={(e) => setFollowUpBusinessDays(Number(e.target.value))}
              className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
            />
          </div>
        </div>

        <div>
          <span className="block text-xs font-medium text-slate-700 mb-2">
            Preferred Work Modes
          </span>
          <div className="flex flex-wrap items-center gap-2">
            {ALL_WORK_MODES.map((mode) => {
              const active = preferredWorkModes.includes(mode);
              return (
                <button
                  key={mode}
                  type="button"
                  onClick={() => toggleWorkMode(mode)}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md border transition-colors whitespace-nowrap shrink-0 ${
                    active
                      ? 'bg-slate-900 text-white border-slate-900'
                      : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
                  }`}
                >
                  {WORK_MODE_LABELS[mode]}
                </button>
              );
            })}
          </div>
        </div>

        <div>
          <label className="block text-xs font-medium text-slate-700 mb-1">
            CV Content & Verified Facts (Source of Truth for Scoring)
          </label>
          <textarea
            rows={11}
            required
            value={cvText}
            onChange={(e) => setCvText(e.target.value)}
            className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:border-blue-600 leading-relaxed"
          />
        </div>

        <div className="flex items-center justify-between pt-2 border-t border-slate-200">
          <span className="text-xs text-slate-500">
            {savedNotice ? (
              <span className="inline-flex items-center gap-1 text-emerald-700 font-medium">
                <Check className="w-3.5 h-3.5" />
                Profile & thresholds saved
              </span>
            ) : (
              'Updates apply immediately to future scans and follow-up reminders.'
            )}
          </span>
          <button
            type="submit"
            disabled={saving || parsingPdf}
            className="px-4 py-2 text-sm font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            {saving ? 'Saving...' : 'Save Profile'}
          </button>
        </div>
      </form>
    </div>
  );
};

