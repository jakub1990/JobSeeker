import 'dotenv/config';
import {
  clearSampleJobs,
  createOrDeduplicateJob,
  getJobById,
  getProfile,
  listJobs,
  logJobFollowUp,
  recordImportLog,
  saveJobAnalysis,
  updateJobStage,
} from './server/db.ts';
import { analyzeJobAgainstProfile } from './server/gemini.ts';
import type { JobStage } from './src/types.ts';

function stripHtmlTags(input: string): string {
  return input
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

function printHelp() {
  console.log(`
JobSeeker CLI (zero-server mode using local SQLite: data/job_tracker.db)

Usage:
  npx tsx cli.ts scan "query" [limit]    Fetch fresh offers, deduplicate, and score against your CV
  npx tsx cli.ts status                  Summary & pending follow-up reminders
  npx tsx cli.ts list [stage]            List offers (optional filter: nowa, wysłane, screening...)
  npx tsx cli.ts followups               List applications needing a follow-up
  npx tsx cli.ts fetch "query" [limit] [remotive]  Fetch & deduplicate offers (NoFluffJobs or Remotive)
  npx tsx cli.ts add "Title" "Company" [URL] [Description]
  npx tsx cli.ts score [id]              Score one offer ID or all unscored offers against CV
  npx tsx cli.ts draft <id>              Print saved application draft for an offer
  npx tsx cli.ts send <id> [channel] [cv] Mark CV as sent with today's date
  npx tsx cli.ts stage <id> <stage> [note]
  npx tsx cli.ts followup-done <id> [note]
  npx tsx cli.ts clear-samples           Remove starter sample rows
`);
}

async function fetchNoFluffJobs(query: string, limit: number) {
  const response = await fetch('https://nofluffjobs.com/api/posting', {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) {
    throw new Error(`NoFluffJobs API HTTP ${response.status}`);
  }
  const data = (await response.json()) as {
    postings?: Array<{
      title?: string;
      name?: string;
      url?: string;
      category?: string;
      technology?: string;
      fullyRemote?: boolean;
      location?: {
        fullyRemote?: boolean;
        type?: string;
        places?: Array<{ city?: string }>;
      };
      tiles?: { values?: Array<{ value?: string }> };
    }>;
  };
  const postings = Array.isArray(data.postings) ? data.postings : [];
  const qTokens = query
    .toLowerCase()
    .split(/[\s,]+/)
    .filter(Boolean);
  const matched =
    qTokens.length > 0
      ? postings.filter((p) => {
          const reqs = (p.tiles?.values ?? []).map((v) => v.value ?? '').join(' ');
          return qTokens.some((tok) =>
            `${p.title ?? ''} ${p.name ?? ''} ${p.category ?? ''} ${p.technology ?? ''} ${reqs}`
              .toLowerCase()
              .includes(tok)
          );
        })
      : postings;

  const selected = matched.slice(0, limit);
  let added = 0;
  let dupes = 0;
  const createdIds: number[] = [];

  for (const p of selected) {
    const title = String(p.title ?? '').trim();
    const company = String(p.name ?? '').trim();
    if (!title || !company || !p.url) continue;
    const cities = (p.location?.places ?? []).map((pl) => pl.city).filter(Boolean).join(', ');
    const isRemote = Boolean(p.fullyRemote || p.location?.fullyRemote);
    const outcome = createOrDeduplicateJob({
      title,
      company,
      location: isRemote ? (cities ? `${cities} / Remote` : 'Remote') : cities || 'Poland',
      workMode: isRemote ? 'zdalnie' : p.location?.type === 'hybrid' ? 'hybrydowo' : 'stacjonarnie',
      source: 'NoFluffJobs',
      url: `https://nofluffjobs.com/pl/job/${p.url}`,
      description: (p.tiles?.values ?? []).map((v) => v.value).filter(Boolean).join(', '),
    });
    if (outcome.status === 'created') {
      added += 1;
      createdIds.push(outcome.job.id);
      console.log(`+ #${outcome.job.id} ${title} @ ${company}`);
    } else {
      dupes += 1;
      console.log(`= duplicate skipped: ${title} @ ${company}`);
    }
  }
  recordImportLog('NoFluffJobs CLI', selected.length, added, dupes);
  return { total: selected.length, added, dupes, createdIds };
}

async function main() {
  const [, , command = 'status', ...args] = process.argv;
  const profile = getProfile();

  switch (command) {
    case 'help':
    case '--help':
    case '-h': {
      printHelp();
      break;
    }

    case 'clear-samples': {
      const removed = clearSampleJobs();
      console.log(`Removed ${removed} sample row(s).`);
      break;
    }

    case 'scan': {
      const query = args[0] ?? 'frontend';
      const limit = Math.min(20, Math.max(1, Number(args[1]) || 8));
      console.log(`Scanning NoFluffJobs for "${query}" (limit ${limit})...`);
      const fetched = await fetchNoFluffJobs(query, limit);
      console.log(`Fetched ${fetched.total}: ${fetched.added} new, ${fetched.dupes} duplicates skipped.`);

      const unscored = listJobs().filter((j) => j.matchScore === null);
      if (unscored.length === 0) {
        console.log('No unscored jobs remaining.');
        break;
      }

      console.log(`Scoring ${unscored.length} unscored job(s) against CV...`);
      for (const job of unscored) {
        const analysis = await analyzeJobAgainstProfile(job, profile);
        saveJobAnalysis(job.id, analysis);
        const tag = analysis.matchScore >= profile.minScoreThreshold ? 'INTERVIEW MATCH' : 'below threshold';
        console.log(`  #${job.id} [${analysis.matchScore}/100 - ${tag}] ${job.title} @ ${job.company}`);
      }
      break;
    }

    case 'status': {
      const jobs = listJobs();
      const followUps = jobs.filter((j) => j.needsFollowUp);
      const sent = jobs.filter((j) =>
        ['wysłane', 'screening', 'rozmowa_techniczna', 'oferta'].includes(j.stage)
      );
      const aboveThreshold = jobs.filter(
        (j) => j.matchScore !== null && j.matchScore >= profile.minScoreThreshold
      );
      const unscored = jobs.filter((j) => j.matchScore === null);

      console.log(`Profile: ${profile.fullName} (threshold: ${profile.minScoreThreshold}/100, follow-up after ${profile.followUpBusinessDays} business days)`);
      console.log(`Total jobs: ${jobs.length} | Above threshold: ${aboveThreshold.length} | Sent/Active: ${sent.length} | Unscored: ${unscored.length}`);
      console.log('');
      if (followUps.length === 0) {
        console.log('No applications currently need a follow-up.');
      } else {
        console.log(`Needs follow-up (${followUps.length}):`);
        for (const j of followUps) {
          console.log(`  #${j.id} [${j.stage}] ${j.title} — ${j.company} (${j.businessDaysElapsed} business days)`);
        }
      }
      break;
    }

    case 'list': {
      const stageFilter = args[0]?.trim();
      const jobs = listJobs().filter((j) => !stageFilter || j.stage === stageFilter);
      if (jobs.length === 0) {
        console.log('No jobs found.');
        break;
      }
      for (const j of jobs) {
        const score = j.matchScore !== null ? `${j.matchScore}/100` : 'unscored';
        const fu = j.needsFollowUp ? ` [FOLLOW-UP: ${j.businessDaysElapsed}d]` : '';
        console.log(`#${j.id} | ${j.stage.padEnd(18)} | ${score.padEnd(9)} | ${j.title} @ ${j.company} (${j.source})${fu}`);
      }
      break;
    }

    case 'followups': {
      const jobs = listJobs().filter((j) => j.needsFollowUp);
      if (jobs.length === 0) {
        console.log('All caught up — no overdue follow-ups.');
        break;
      }
      for (const j of jobs) {
        console.log(`#${j.id} | ${j.businessDaysElapsed} business days | ${j.title} @ ${j.company} | sent: ${j.sentAt?.slice(0, 10) ?? '—'} | contact: ${j.recruiterContact || j.channel || '—'}`);
      }
      break;
    }

    case 'add': {
      const [title, company, url = '', description = ''] = args;
      if (!title || !company) {
        console.error('Provide at least Title and Company: npx tsx cli.ts add "Title" "Company" [URL] [Description]');
        process.exit(1);
      }
      const res = createOrDeduplicateJob({
        title,
        company,
        url,
        description,
        source: 'CLI',
      });
      if (res.status === 'duplicate') {
        console.log(`DUPLICATE blocked (#${res.job.id}): ${res.reason}`);
      } else {
        console.log(`Added new job #${res.job.id}: ${res.job.title} @ ${res.job.company}`);
      }
      break;
    }

    case 'fetch': {
      const query = args[0] ?? 'frontend';
      const limit = Math.min(25, Math.max(1, Number(args[1]) || 8));
      const useRemotive = args[2] === 'remotive';

      if (useRemotive) {
        const url = new URL('https://remotive.com/api/remote-jobs');
        if (query) url.searchParams.set('search', query);
        url.searchParams.set('limit', String(limit));

        const response = await fetch(url.toString(), {
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(10000),
        });
        if (!response.ok) {
          throw new Error(`Remotive API HTTP ${response.status}`);
        }
        const data = (await response.json()) as { jobs?: Array<Record<string, unknown>> };
        const items = (data.jobs ?? []).slice(0, limit);
        let added = 0;
        let dupes = 0;

        for (const j of items) {
          const title = String(j.title ?? '').trim();
          const company = String(j.company_name ?? '').trim();
          if (!title || !company) continue;
          const outcome = createOrDeduplicateJob({
            title,
            company,
            location: String(j.candidate_required_location ?? 'Remote').trim(),
            workMode: 'zdalnie',
            source: 'Remotive API',
            url: String(j.url ?? '').trim(),
            salary: String(j.salary ?? '').trim(),
            description: stripHtmlTags(String(j.description ?? '')).slice(0, 2200),
          });
          if (outcome.status === 'created') {
            added += 1;
            console.log(`+ #${outcome.job.id} ${title} @ ${company}`);
          } else {
            dupes += 1;
            console.log(`= duplicate skipped: ${title} @ ${company}`);
          }
        }
        recordImportLog('Remotive CLI', items.length, added, dupes);
        console.log(`Done. Processed: ${items.length}, added: ${added}, duplicates: ${dupes}.`);
        break;
      }

      const res = await fetchNoFluffJobs(query, limit);
      console.log(`Done. Processed: ${res.total}, added: ${res.added}, duplicates: ${res.dupes}.`);
      break;
    }

    case 'score': {
      const targetId = args[0] ? Number(args[0]) : null;
      const targets = targetId
        ? [getJobById(targetId)].filter((j): j is NonNullable<typeof j> => Boolean(j))
        : listJobs().filter((j) => j.matchScore === null);

      if (targets.length === 0) {
        console.log('No jobs to score.');
        break;
      }

      for (const job of targets) {
        const analysis = await analyzeJobAgainstProfile(job, profile);
        saveJobAnalysis(job.id, analysis);
        console.log(`#${job.id} ${job.title} @ ${job.company}: ${analysis.matchScore}/100`);
        console.log(`  Summary: ${analysis.matchSummary}`);
        if (analysis.applicationDraft) {
          console.log(`  Draft generated (above threshold). Run: npx tsx cli.ts draft ${job.id}`);
        } else {
          console.log(`  Draft skipped (below ${profile.minScoreThreshold}/100 threshold).`);
        }
      }
      break;
    }

    case 'draft': {
      const id = Number(args[0]);
      const job = getJobById(id);
      if (!job) {
        console.error('Job ID not found.');
        process.exit(1);
      }
      console.log(`Job #${job.id}: ${job.title} @ ${job.company} (score: ${job.matchScore ?? 'unscored'}/100)`);
      console.log('---');
      console.log(job.applicationDraft || '(no draft — run score on a job above threshold first)');
      break;
    }

    case 'send': {
      const id = Number(args[0]);
      const channel = args[1] || 'Portal application form';
      const cvVersion = args[2] || profile.defaultCvVersion;
      const updated = updateJobStage(id, {
        stage: 'wysłane',
        channel,
        cvVersion,
        note: `Sent CV (${cvVersion}) via ${channel}`,
      });
      if (!updated) {
        console.error('Job not found.');
        process.exit(1);
      }
      console.log(`Recorded CV sent for #${updated.id} (${updated.title}) — version: ${updated.cvVersion}, channel: ${updated.channel}`);
      break;
    }

    case 'stage': {
      const id = Number(args[0]);
      const stage = args[1] as JobStage;
      const note = args.slice(2).join(' ');
      const updated = updateJobStage(id, { stage, note });
      if (!updated) {
        console.error('Job not found or invalid stage.');
        process.exit(1);
      }
      console.log(`Updated #${updated.id} stage to "${updated.stage}".`);
      break;
    }

    case 'followup-done': {
      const id = Number(args[0]);
      const note = args.slice(1).join(' ') || 'Follow-up sent';
      const updated = logJobFollowUp(id, note);
      if (!updated) {
        console.error('Job not found.');
        process.exit(1);
      }
      console.log(`Recorded follow-up for #${updated.id}.`);
      break;
    }

    default:
      printHelp();
      break;
  }
}

main().catch((err) => {
  console.error('Error:', err instanceof Error ? err.message : err);
  process.exit(1);
});
