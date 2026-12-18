import fs from 'node:fs';
import path from 'node:path';
import { getConfig } from './config.js';
import { runTailorPipeline } from './core/pipeline.js';
import { crawlAndMatchJobs } from './core/jobCrawler.js';
import { parseUploadedResume } from './core/resumeParser.js';
import { ensureDir, loadApplications, loadProfile, readJson, saveApplicationRecord, writeJson } from './core/store.js';
import { launchAssistedApplication, launchChromeWithCdp } from './browser/applicator.js';

function parseArgs(argv) {
  const [command = 'help', ...rest] = argv;
  const flags = {};
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = rest[i + 1];
      if (!next || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      positional.push(arg);
    }
  }
  return { command, flags, positional };
}

function printHelp() {
  console.log(`
Volatile — Local AI Job Apply Agent (CLI)

Commands:
  init                                  Create .env config file
  import-resume <resume.pdf|docx|txt>   Parse your real resume into data/profile.json
  launch-chrome                         Launch Google Chrome with CDP (port 9222) so the agent opens new tabs in your logged-in Chrome window
  discover [--type all|private|govt] [--skills "React,Python"] [--qual "B.Tech"] [--exp 2] [--query "engineer"] [--board <url>]
                                        Crawl private job boards & govt notifications, rank Great/Okay/Bad Fit with apply links
  tailor --jd-url <url> [--apply-url <url>]
                                        Fetch JD, tailor anti-slop resume for YOU, check ATS, generate PDF
  tailor --file <jd.txt> --company <c> --title <t> [--apply-url <url>]
                                        Tailor from a local JD text file
  apply [--jd-url <url>] [--apply-url <url>] [--file <jd.txt>] [--company <c>] [--title <t>]
                                        Tailor resume + open new Chrome tab, scan/click Apply if needed, and pre-fill form
  batch --file <jobs.json> [--min-fit 50]
                                        Tailor & rank multiple jobs from a JSON array
  status                                Show all tailored/applied jobs from data/applications.json
`);
}

async function cmdInit() {
  const cfg = getConfig();
  ensureDir(cfg.dataDir);
  ensureDir(cfg.outputDir);

  const envPath = path.join(cfg.rootDir, '.env');
  const envExamplePath = path.join(cfg.rootDir, '.env.example');
  if (!fs.existsSync(envPath) && fs.existsSync(envExamplePath)) {
    fs.copyFileSync(envExamplePath, envPath);
    console.log(`Created ${envPath}`);
  } else {
    console.log(`.env already exists at ${envPath}`);
  }

  if (!fs.existsSync(cfg.profilePath)) {
    console.log('No profile yet. Next step: upload your resume in the Web UI (npm run ui) or run:');
    console.log('  npm start -- import-resume /path/to/your-resume.pdf');
  } else {
    console.log(`Profile already exists at ${cfg.profilePath}`);
  }
}

async function cmdImportResume(flags, positional) {
  const filePath = flags.file || positional[0];
  if (!filePath) {
    throw new Error('Provide a resume file path: npm start -- import-resume /path/to/resume.pdf');
  }
  const absPath = path.resolve(filePath);
  const buffer = fs.readFileSync(absPath);
  const result = await parseUploadedResume({ buffer, filename: path.basename(absPath) });
  const cfg = getConfig();
  writeJson(cfg.profilePath, result.profile);
  console.log(`Imported resume for: ${result.profile.basics?.fullName || 'Candidate'}`);
  console.log(`Email: ${result.profile.basics?.email || '-'}`);
  console.log(`Skills detected: ${Object.values(result.profile.skills || {}).flat().join(', ')}`);
  console.log(`Saved to ${cfg.profilePath}`);
}

async function cmdLaunchChrome() {
  const cfg = getConfig();
  const result = await launchChromeWithCdp(cfg);
  if (result.alreadyRunning) {
    console.log(`Google Chrome CDP is already active on ${result.cdpUrl}.`);
  } else {
    console.log(`Launched Google Chrome (${result.userDataDir}) with remote debugging on ${result.cdpUrl}`);
    console.log('Sign in to Google/LinkedIn once in that Chrome window—all applications will open as new tabs there.');
  }
}

async function cmdTailor(flags) {
  const jdText = flags.file ? fs.readFileSync(path.resolve(flags.file), 'utf8') : '';
  const report = await runTailorPipeline({
    jdUrl: flags['jd-url'] || flags.url || '',
    applyUrl: flags['apply-url'] || '',
    jdText,
    company: flags.company || '',
    title: flags.title || '',
  });

  printReportSummary(report);
  return report;
}

async function cmdApply(flags) {
  const jdUrl = flags['jd-url'] || flags.url || '';
  const applyUrl = flags['apply-url'] || '';

  if (!jdUrl && !applyUrl && !flags.report) {
    throw new Error('Provide --jd-url <url>, --apply-url <url>, or --report <path/to/report.json>.');
  }

  let report;
  if (flags.report) {
    report = readJson(path.resolve(flags.report));
  } else {
    const jdText = flags.file ? fs.readFileSync(path.resolve(flags.file), 'utf8') : '';
    report = await runTailorPipeline({
      jdUrl,
      applyUrl,
      jdText,
      company: flags.company || '',
      title: flags.title || '',
    });
    printReportSummary(report);
  }

  const profile = loadProfile();
  const outcome = await launchAssistedApplication({
    jdUrl: jdUrl || report.job?.jdUrl || '',
    applyUrl: applyUrl || report.job?.applyUrl || '',
    profile,
    resumePdfPath: report.files.pdfPath,
    coverNote: report.coverNote,
    job: report.job,
    interactiveWait: true,
  });

  saveApplicationRecord({
    jobId: report.jobId,
    status: outcome.status || 'drafted',
    appliedAt: outcome.status === 'applied' ? new Date().toISOString() : undefined,
  });

  console.log(`Saved application status "${outcome.status}" for ${report.job.company} (${report.job.title}).`);
}

async function cmdBatch(flags) {
  if (!flags.file) throw new Error('Provide --file <jobs.json>');
  const jobs = readJson(path.resolve(flags.file), []);
  const minFit = Number(flags['min-fit'] || 0);
  const results = [];

  for (const job of jobs) {
    console.log(`\nProcessing: ${job.company || ''} - ${job.title || job.jdUrl || job.url}`);
    try {
      const report = await runTailorPipeline({
        jdUrl: job.jdUrl || job.url || '',
        applyUrl: job.applyUrl || '',
        jdText: job.jdText || '',
        company: job.company || '',
        title: job.title || '',
      });
      if (report.finalAts.fitScore >= minFit) {
        results.push(report);
        printReportSummary(report);
      } else {
        console.log(`Skipped (${report.finalAts.fitScore}% fit < ${minFit}% threshold).`);
      }
    } catch (err) {
      console.error(`Failed on ${job.company || job.url}: ${err.message}`);
    }
  }

  results.sort((a, b) => b.finalAts.atsScore - a.finalAts.atsScore);
  console.log(`\nBatch complete. Tailored ${results.length} jobs.`);
}

function cmdStatus() {
  const apps = loadApplications();
  if (!apps.length) {
    console.log('No applications recorded yet.');
    return;
  }
  console.table(
    apps.map((a) => ({
      JobId: a.jobId,
      Company: a.company,
      Title: a.title,
      ATS: `${a.atsScore ?? '-'}%`,
      Fit: `${a.fitScore ?? '-'}%`,
      Slop: a.slopScore ?? '-',
      Status: a.status,
    }))
  );
}

function printReportSummary(report) {
  console.log(`\n=== Tailored Bundle for ${report.candidateName}: ${report.job.company} — ${report.job.title} ===`);
  console.log(`LLM Tailoring : ${report.usedLlm ? 'Yes (LLM + Anti-Slop Loop)' : 'Deterministic Fallback (configure .env for LLM)'}`);
  console.log(`Fit Score     : ${report.finalAts.fitScore}% (real profile match)`);
  console.log(`ATS Score     : ${report.finalAts.atsScore}% (baseline ${report.baselineAts.atsScore}%)`);
  console.log(`Anti-Slop     : ${report.antiSlop.passed ? 'PASS' : 'NEEDS REVIEW'} (slop score: ${report.antiSlop.slopScore})`);
  console.log(`Matched Terms : ${report.finalAts.matchedInResume.join(', ') || 'none'}`);
  console.log(`True Gaps     : ${report.finalAts.missingFromProfile.join(', ') || 'none'}`);
  if (report.antiSlop.findings.length) {
    console.log('Anti-Slop Findings:');
    for (const f of report.antiSlop.findings) {
      console.log(`  - [${f.severity}] ${f.location}: ${f.message}`);
    }
  }
  console.log(`PDF Saved     : ${report.files.pdfPath} (${report.files.pdfEngine})`);
  console.log(`Markdown Saved: ${report.files.mdPath}`);
}

async function cmdDiscover(flags) {
  const mode = String(flags.type || 'all').toLowerCase();
  const result = await crawlAndMatchJobs({
    includePrivate: mode === 'all' || mode === 'private',
    includeGovernment: mode === 'all' || mode === 'government' || mode === 'govt',
    skills: flags.skills || '',
    experienceYears: flags.exp ?? '',
    qualifications: flags.qual || '',
    targetRoles: flags.role || flags.query || '',
    location: flags.location || '',
    query: flags.query || '',
    boardUrls: flags.board ? [flags.board] : [],
    minFit: Number(flags['min-fit'] || 0),
  });

  console.log(`\nCrawled ${result.counts.total} jobs (Great Fit: ${result.counts.greatFit}, Okay Fit: ${result.counts.okayFit}, Bad Fit: ${result.counts.badFit})`);
  console.log(`Sources: ${result.sources.map((s) => `${s.name}:${s.ok ? s.count : 'err'}`).join(', ')}\n`);

  console.table(
    result.jobs.slice(0, 25).map((j) => ({
      Tier: j.fitTier,
      Fit: `${j.fitScore}% (${j.likelihood})`,
      Type: j.sourceType === 'government' ? 'GOVT' : 'PRIVATE',
      Title: j.title.slice(0, 40),
      Company: (j.company || '').slice(0, 24),
      ApplyLink: j.applyUrl || j.jdUrl,
    }))
  );
}

async function main() {
  const { command, flags, positional } = parseArgs(process.argv.slice(2));
  try {
    if (command === 'init') await cmdInit();
    else if (command === 'import-resume') await cmdImportResume(flags, positional);
    else if (command === 'launch-chrome') await cmdLaunchChrome();
    else if (command === 'discover') await cmdDiscover(flags);
    else if (command === 'tailor') await cmdTailor(flags);
    else if (command === 'apply') await cmdApply(flags);
    else if (command === 'batch') await cmdBatch(flags);
    else if (command === 'status') cmdStatus();
    else printHelp();
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exitCode = 1;
  }
}

main();
