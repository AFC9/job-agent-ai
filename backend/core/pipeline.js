import fs from 'node:fs';
import path from 'node:path';
import { getConfig } from '../config.js';
import { LlmClient } from '../llm/client.js';
import { fetchJobFromUrl } from './jobFetcher.js';
import { tailorResumeForJob, tailoredResumeToMarkdown } from './tailor.js';
import { generateResumePdf } from './pdf.js';
import { ensureDir, loadProfile, saveApplicationRecord, writeJson } from './store.js';
import { indexJobPostingRag } from './rag.js';

export function slugify(text) {
  return String(text || 'job')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

/**
 * Full end-to-end tailor pipeline for a single job (separate jdUrl & applyUrl supported).
 */
export async function runTailorPipeline({
  url = '',
  jdUrl = '',
  applyUrl = '',
  jdText = '',
  company = '',
  title = '',
  profilePath = null,
  profileOverride = null,
  userId = null,
  llmOverrides = {},
  allowFallback = true,
}) {
  const cfg = getConfig();
  const profile = profileOverride || loadProfile(profilePath);
  const llm = new LlmClient(llmOverrides);

  const effectiveJdUrl = jdUrl || url;
  let job = {
    url: effectiveJdUrl,
    jdUrl: effectiveJdUrl,
    applyUrl: applyUrl || '',
    jdText,
    company,
    title,
    platform: 'generic',
  };

  if (effectiveJdUrl && !jdText) {
    const fetched = await fetchJobFromUrl(effectiveJdUrl);
    job = {
      ...fetched,
      jdUrl: effectiveJdUrl,
      applyUrl: applyUrl || '',
      company: company || fetched.company,
      title: title || fetched.title,
    };
  }

  if (!job.jdText || job.jdText.trim().length < 30) {
    throw new Error('Job description text is empty or too short. Provide a JD URL or paste the job description.');
  }

  job.company = job.company || 'Target Company';
  job.title = job.title || 'Software Engineer';

  const result = await tailorResumeForJob({ profile, job, userId, llm, allowFallback });

  const stamp = new Date().toISOString().slice(0, 10);
  const slug = `${stamp}-${slugify(job.company)}-${slugify(job.title)}`;
  const outDir = path.join(cfg.outputDir, slug);
  ensureDir(outDir);

  if (userId) {
    await indexJobPostingRag({
      userId,
      job: { ...job, jobId: slug },
      llm,
    }).catch(() => {});
  }

  const mdPath = path.join(outDir, 'resume.md');
  const htmlPath = path.join(outDir, 'resume.html');
  const pdfPath = path.join(outDir, 'resume.pdf');
  const reportPath = path.join(outDir, 'report.json');

  fs.writeFileSync(mdPath, tailoredResumeToMarkdown(result.tailoredResume), 'utf8');
  const pdfInfo = await generateResumePdf(result.tailoredResume, pdfPath, htmlPath);

  const report = {
    jobId: slug,
    createdAt: new Date().toISOString(),
    job: {
      company: job.company,
      title: job.title,
      url: job.jdUrl || job.applyUrl,
      jdUrl: job.jdUrl,
      applyUrl: job.applyUrl,
      platform: job.platform,
    },
    candidateName: profile.basics?.fullName || 'Candidate',
    usedLlm: result.usedLlm,
    baselineAts: result.baselineAts,
    finalAts: result.finalAts,
    antiSlop: result.antiSlop,
    ragContext: result.ragContext,
    coverNote: result.coverNote,
    tailoredResume: result.tailoredResume,
    files: {
      outDir,
      mdPath,
      htmlPath,
      pdfPath,
      reportPath,
      pdfEngine: pdfInfo.engine,
    },
  };

  writeJson(reportPath, report);
  saveApplicationRecord({
    jobId: slug,
    company: job.company,
    title: job.title,
    url: job.applyUrl || job.jdUrl,
    jdUrl: job.jdUrl,
    applyUrl: job.applyUrl,
    atsScore: result.finalAts.atsScore,
    fitScore: result.finalAts.fitScore,
    slopScore: result.antiSlop.slopScore,
    pdfPath,
    status: 'tailored',
  });

  return report;
}
