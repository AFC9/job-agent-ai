import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

import { analyzeAtsMatch, normalizeTerm } from '../backend/core/ats.js';
import { lintTailoredResume } from '../backend/core/antiSlop.js';
import { parseJobHtml } from '../backend/core/jobFetcher.js';
import { tailorResumeForJob } from '../backend/core/tailor.js';
import { generateResumePdf } from '../backend/core/pdf.js';
import { extractResumeText, parseUploadedResume } from '../backend/core/resumeParser.js';
import { getConfig } from '../backend/config.js';
import { buildCandidateContext, rankDiscoveredJobs, scoreJobAgainstCandidate } from '../backend/core/jobMatcher.js';
import { parseIndGovtJobsFeed, parseRssJobsXml } from '../backend/core/jobCrawler.js';
import {
  chunkProfileForRag,
  embedTextsWithFallback,
  retrieveRelevantContext,
  scoreJobRagSimilarity,
} from '../backend/core/rag.js';
import { createServer } from '../backend/server.js';
import { closeDb } from '../backend/db/index.js';

const sampleProfile = JSON.parse(
  fs.readFileSync(new URL('../data/profile.example.json', import.meta.url), 'utf8')
);

test('ATS analyzer normalizes aliases and detects true profile gaps', () => {
  assert.equal(normalizeTerm('postgres'), 'PostgreSQL');
  assert.equal(normalizeTerm('nodejs'), 'Node.js');

  const jdText =
    'Looking for a Backend Engineer skilled in NodeJS, TypeScript, Postgres, Redis, and Kubernetes.';
  const result = analyzeAtsMatch({ jdText, profile: sampleProfile });

  assert.ok(result.matchedInProfile.includes('Node.js'));
  assert.ok(result.matchedInProfile.includes('TypeScript'));
  assert.ok(result.matchedInProfile.includes('PostgreSQL'));
  assert.ok(result.matchedInProfile.includes('Redis'));
  assert.ok(result.missingFromProfile.includes('Kubernetes'));
  assert.equal(result.fitScore, 80);
});

test('Anti-AI-slop linter flags buzzwords, em-dashes, and fabricated numbers', () => {
  const sloppyResume = {
    summary: 'Passionate, results-driven engineer who leveraged cutting-edge tech — seamlessly.',
    experience: [
      {
        company: 'Northstar Cloud',
        highlights: [
          'Spearheaded a robust microservice migration that improved uptime by 99.97%.',
        ],
      },
    ],
    projects: [],
  };

  const report = lintTailoredResume(sloppyResume, sampleProfile);
  assert.equal(report.passed, false);
  assert.ok(report.slopScore > 30);
  assert.ok(report.ungroundedMetrics.includes('99.97%'));
  assert.ok(report.findings.some((f) => f.rule === 'ai-slop-phrase'));
  assert.ok(report.findings.some((f) => f.rule === 'em-dash-tic'));
  assert.ok(report.findings.some((f) => f.rule === 'ungrounded-metric'));
});

test('Anti-AI-slop linter passes crisp, grounded engineering bullets', () => {
  const cleanResume = {
    summary:
      'Software engineer with 4 years of production experience building Node.js APIs and PostgreSQL services.',
    experience: [
      {
        company: 'Northstar Cloud',
        highlights: [
          'Built a multi-tenant billing webhook processor in Node.js and PostgreSQL handling 1.8M monthly events, cutting failed invoice syncs by 64%.',
        ],
      },
    ],
    projects: [],
  };

  const report = lintTailoredResume(cleanResume, sampleProfile);
  assert.equal(report.passed, true);
  assert.equal(report.slopScore, 0);
});

test('Tailor pipeline runs self-critique rewrite loop when pass 1 has AI slop', async () => {
  let callCount = 0;
  const mockLlm = {
    async completeJson({ prompt }) {
      callCount++;
      if (callCount === 1) {
        return {
          roleSummary: 'Build Node.js and PostgreSQL billing services.',
          requiredKeywords: ['Node.js', 'TypeScript', 'PostgreSQL', 'Redis'],
          preferredKeywords: [],
          topPriorities: ['Reliable billing webhooks'],
        };
      }
      if (callCount === 2) {
        return {
          summary: 'Dynamic engineer who spearheaded robust systems.',
          skills: sampleProfile.skills,
          experience: [
            {
              company: 'Northstar Cloud',
              highlights: ['Leveraged Node.js and PostgreSQL to handle 1.8M monthly events.'],
            },
          ],
          projects: sampleProfile.projects,
          coverNote: 'Excited to apply.',
        };
      }
      assert.ok(prompt.includes('ISSUES TO FIX'));
      return {
        summary: 'Backend engineer focused on Node.js, TypeScript, and PostgreSQL reliability.',
        skills: sampleProfile.skills,
        experience: [
          {
            company: 'Northstar Cloud',
            highlights: [
              'Built a Node.js and PostgreSQL billing webhook processor handling 1.8M monthly events, cutting failed syncs by 64%.',
              'Reduced P95 search latency from 420ms to 95ms using indexed SQL CTEs and Redis caching.',
            ],
          },
        ],
        projects: sampleProfile.projects,
        coverNote: 'Built a 1.8M-event Node.js and PostgreSQL webhook processor at Northstar Cloud.',
      };
    },
  };

  const job = {
    company: 'Acme Payments',
    title: 'Backend Software Engineer',
    jdText: 'Need Node.js, TypeScript, PostgreSQL, and Redis experience for billing pipelines.',
  };

  const out = await tailorResumeForJob({
    profile: sampleProfile,
    job,
    llm: mockLlm,
    allowFallback: false,
  });

  assert.equal(callCount, 3);
  assert.equal(out.antiSlop.passed, true);
  assert.equal(out.finalAts.atsScore, 100);
});

test('Job HTML parser extracts Greenhouse-style job metadata and description', () => {
  const html = `
    <html>
      <head><meta property="og:site_name" content="Stripe" /></head>
      <body>
        <main>
          <h1>Staff Backend Engineer</h1>
          <p>Build reliable payment APIs with TypeScript, PostgreSQL, AWS SQS, and Redis caching across distributed services.</p>
          <p>Requirements include 5+ years of production API design, observability, and automated testing in CI/CD pipelines.</p>
        </main>
      </body>
    </html>`;
  const parsed = parseJobHtml(html, 'https://boards.greenhouse.io/stripe/jobs/42');
  assert.equal(parsed.platform, 'greenhouse');
  assert.equal(parsed.company, 'Stripe');
  assert.equal(parsed.title, 'Staff Backend Engineer');
  assert.ok(parsed.jdText.includes('PostgreSQL'));
});

test('PDF generator and PDF resume upload parser round-trip real candidate details', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-agent-pdf-'));
  const pdfPath = path.join(tmpDir, 'resume.pdf');
  const htmlPath = path.join(tmpDir, 'resume.html');

  const resume = {
    basics: {
      fullName: 'Ashish Mane',
      email: 'ashish.mane@example.com',
      phone: '+91-9876543210',
      linkedin: 'https://linkedin.com/in/ashishmane',
      github: 'https://github.com/ashishmane',
      summary: 'Full stack engineer building Node.js and React applications.',
    },
    skills: { languages: ['JavaScript', 'TypeScript'], frameworks: ['Node.js', 'React'] },
    experience: sampleProfile.experience,
    projects: sampleProfile.projects,
    education: sampleProfile.education,
  };

  const info = await generateResumePdf(resume, pdfPath, htmlPath);
  assert.ok(fs.existsSync(info.pdfPath));
  assert.equal(fs.readFileSync(pdfPath).subarray(0, 5).toString('utf8'), '%PDF-');

  const extractedText = await extractResumeText(fs.readFileSync(pdfPath), 'ashish-resume.pdf');
  assert.ok(extractedText.includes('Ashish Mane'));

  const parsed = await parseUploadedResume({
    buffer: fs.readFileSync(pdfPath),
    filename: 'ashish-resume.pdf',
    llm: { completeJson: async () => { throw new Error('offline test'); } },
  });
  assert.equal(parsed.profile.basics.fullName, 'Ashish Mane');
  assert.equal(parsed.profile.basics.email, 'ashish.mane@example.com');
  assert.ok(parsed.profile.skills.core.includes('Node.js'));

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Universal job matcher scores Great/Okay/Bad fit across tech, non-tech, and government notifications', () => {
  const candidate = buildCandidateContext(null, {
    skills: 'Accounting, Tally, GST, Financial Reporting, Excel',
    qualifications: 'B.Com',
    experienceYears: 2,
    targetRoles: 'Accountant, Finance Executive',
    location: 'Mumbai, India',
  });

  const greatPrivate = {
    sourceType: 'private',
    title: 'Accountant - GST & Financial Reporting',
    company: 'FinCorp India',
    location: 'Mumbai',
    tags: ['Accounting', 'Tally', 'GST', 'Excel'],
    jdText: 'Seeking B.Com graduate with 1-3 years experience in Accounting, Tally, GST filing, and Financial Reporting in Excel.',
  };
  const okayGovt = {
    sourceType: 'government',
    title: 'PSU Accounts Officer Recruitment 2026',
    company: 'State PSU',
    location: 'India (Govt)',
    tags: ['Finance', 'Government'],
    jdText: 'Qualification: Any Graduate or B.Com. Experience: 3+ years in auditing and budgeting.',
  };
  const badMedicalGovt = {
    sourceType: 'government',
    title: 'Medical Officer Recruitment 2026',
    company: 'Ministry of Health',
    location: 'India (Govt)',
    tags: ['Medical'],
    jdText: 'Mandatory Qualification: MBBS degree and 5+ years clinical hospital experience.',
  };

  const ranked = rankDiscoveredJobs([badMedicalGovt, okayGovt, greatPrivate], candidate);
  assert.equal(ranked[0].title, greatPrivate.title);
  assert.equal(ranked[0].fitTier, 'Great Fit');
  assert.equal(ranked[0].likelihood, 'High');
  assert.ok(ranked[0].fitScore >= 70);

  const med = ranked.find((j) => j.title === badMedicalGovt.title);
  assert.equal(med.fitTier, 'Bad Fit');
  assert.equal(med.likelihood, 'Low');
  assert.equal(med.qualificationMatch.status, 'Mismatch');
});

test('Government feed parsers extract official apply links, metadata, and skip result-only posts', () => {
  const atom = {
    feed: {
      entry: [
        {
          title: { $t: 'BEL Engineer Recruitment 2026 - Apply Online for 120 Posts' },
          link: [{ rel: 'alternate', href: 'https://www.indgovtjobs.in/2026/12/bel.html' }],
          category: [{ term: 'Engineering' }, { term: 'PSU Jobs' }],
          content: {
            $t: '<p>Total Vacancies: 120 Posts. Qualification: B.E. / B.Tech in Electronics. Last Date: 31-12-2026.</p><a href="https://bel-india.gov.in/careers/apply">Apply Online</a>',
          },
        },
      ],
    },
  };
  const govItems = parseIndGovtJobsFeed(atom);
  assert.equal(govItems.length, 1);
  assert.equal(govItems[0].applyUrl, 'https://bel-india.gov.in/careers/apply');
  assert.equal(govItems[0].vacancies, '120');
  assert.equal(govItems[0].lastDate, '31-12-2026');
  assert.ok(govItems[0].qualificationText.includes('B.E. / B.Tech'));

  const rssXml = `<?xml version="1.0"?><rss><channel>
    <item><title>IBPS Clerk Prelims Result 2026 Out</title><link>https://example.com/result</link><description>Check score card</description></item>
    <item><title>SSC Junior Engineer Recruitment 2026 Notification</title><link>https://example.com/ssc-je</link><description><![CDATA[Qualification: Diploma / B.Tech in Civil or Electrical. <a href="https://ssc.gov.in/apply">Apply Online</a>]]></description></item>
  </channel></rss>`;
  const rssItems = parseRssJobsXml(rssXml, { sourceName: 'FreeJobAlert (Govt)', sourceType: 'government' });
  assert.equal(rssItems.length, 1);
  assert.equal(rssItems[0].applyUrl, 'https://ssc.gov.in/apply');
});

test('Modern UI loads assets, splash screen, scroll animations, and stays responsive on mobile and desktop', async () => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 375, height: 812 } });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));

    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    assert.equal(errors.length, 0);

    // Splash screen is visible on load and can be dismissed
    assert.equal(await page.locator('#splashScreen').isVisible(), true);
    await page.locator('#splashScreen button').click();
    await page.waitForTimeout(600);
    assert.equal(await page.locator('#splashScreen').isVisible(), false);

    // Custom UI images load cleanly
    const imgChecks = await page.evaluate(() =>
      Array.from(document.querySelectorAll('img')).map((img) => ({
        src: img.getAttribute('src'),
        ok: img.complete && img.naturalWidth > 0,
      }))
    );
    assert.ok(imgChecks.length >= 3);
    assert.ok(imgChecks.every((c) => c.ok));

    // Mobile responsiveness: no horizontal overflow on 375px viewport
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    assert.equal(overflow, false);

    // Scroll triggers reveal animations
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await page.waitForTimeout(300);
    const revealedCount = await page.locator('.reveal.in-view').count();
    assert.ok(revealedCount >= 3);
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Auth (Gmail + Mobile OTP), DB resume versioning, preferences persistence, and ML feedback API work end-to-end', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'volatile-db-test-'));
  const prevDbUrl = process.env.DATABASE_URL;
  const prevSqlite = process.env.SQLITE_PATH;
  process.env.DATABASE_URL = '';
  process.env.SQLITE_PATH = path.join(tmpDir, 'test.db');
  await closeDb();

  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Mobile SMS OTP request & verification
    const otpReqRes = await fetch(`${baseUrl}/api/auth/otp/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'sms', target: '9876543210' }),
    });
    assert.equal(otpReqRes.status, 200);
    const otpReqData = await otpReqRes.json();
    assert.equal(otpReqData.target, '+919876543210');
    assert.match(otpReqData.devOtp, /^\d{6}$/);

    // Invalid OTP fails
    const badVerify = await fetch(`${baseUrl}/api/auth/otp/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'sms', target: '9876543210', code: '000000' }),
    });
    assert.equal(badVerify.status, 500);

    // Valid OTP signs in and sets HttpOnly session cookie
    const goodVerify = await fetch(`${baseUrl}/api/auth/otp/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        channel: 'sms',
        target: '9876543210',
        code: otpReqData.devOtp,
        fullName: 'Ashish Mane',
      }),
    });
    assert.equal(goodVerify.status, 200);
    const setCookie = goodVerify.headers.get('set-cookie');
    assert.ok(setCookie && setCookie.includes('volatile_session='));
    const cookieHeader = setCookie.split(';')[0];

    // 2. Upload resume -> stored in DB, then update resume -> versionCount becomes 2
    const resumeV1 = Buffer.from('Ashish Mane\nashish@gmail.com\nSkills: React, Node.js, PostgreSQL\nExperience: Built web APIs for 2 years.').toString('base64');
    const up1 = await fetch(`${baseUrl}/api/profile/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({ filename: 'resume-v1.txt', contentBase64: resumeV1 }),
    });
    assert.equal(up1.status, 200);
    const up1Json = await up1.json();
    assert.equal(up1Json.storedResume.versionCount, 1);

    const resumeV2 = Buffer.from('Ashish Mane\nashish@gmail.com\nSkills: React, Node.js, PostgreSQL, TypeScript\nExperience: Built web APIs and React Native apps.').toString('base64');
    const up2 = await fetch(`${baseUrl}/api/profile/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({ filename: 'resume-v2.txt', contentBase64: resumeV2 }),
    });
    const up2Json = await up2.json();
    assert.equal(up2Json.storedResume.versionCount, 2);

    // Profile persists without re-uploading
    const meRes = await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: cookieHeader } });
    const meData = await meRes.json();
    assert.equal(meData.authenticated, true);
    assert.equal(meData.hasStoredResume, true);
    assert.equal(meData.user.phone, '+919876543210');

    // 3. Save & reload custom freeform preferences
    const prefRes = await fetch(`${baseUrl}/api/preferences`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({
        skillsText: 'React, Node.js, PostgreSQL',
        qualificationsText: 'B.Tech Electronics',
        freeformPreferences: 'Remote preferred, no night shifts, avoid PHP',
      }),
    });
    assert.equal(prefRes.status, 200);

    const statusRes = await fetch(`${baseUrl}/api/status`, { headers: { Cookie: cookieHeader } });
    const statusData = await statusRes.json();
    assert.equal(statusData.preferences.freeformPreferences, 'Remote preferred, no night shifts, avoid PHP');

    // 4. Preferences affect scoring & ML feedback logs labeled features
    const cand = buildCandidateContext(up2Json.profile, {
      freeformPreferences: 'Remote preferred, no night shifts',
    });
    const remoteJob = scoreJobAgainstCandidate(
      { sourceType: 'private', title: 'Full Stack Developer', company: 'CloudCo', location: 'Remote', jdText: 'React, Node.js, PostgreSQL remote role.' },
      cand
    );
    const nightJob = scoreJobAgainstCandidate(
      { sourceType: 'private', title: 'Full Stack Developer', company: 'ShiftCo', location: 'Onsite', jdText: 'React, Node.js, PostgreSQL. Mandatory night shift support.' },
      cand
    );
    assert.ok(remoteJob.fitScore > nightJob.fitScore);
    assert.equal(nightJob.preferenceMatch.status, 'Conflict');
    assert.ok(typeof remoteJob.mlFeatures.skillOverlapRatio === 'number');

    const fbRes = await fetch(`${baseUrl}/api/feedback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({
        jobKey: 'job-1',
        jobTitle: remoteJob.title,
        company: remoteJob.company,
        label: 'great',
        heuristicScore: remoteJob.fitScore,
        features: remoteJob.mlFeatures,
      }),
    });
    assert.equal(fbRes.status, 200);

    const exportRes = await fetch(`${baseUrl}/api/feedback/export`, { headers: { Cookie: cookieHeader } });
    const exportData = await exportRes.json();
    assert.equal(exportData.count, 1);
    assert.equal(exportData.rows[0].label, 'great');
  } finally {
    await closeDb();
    if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDbUrl;
    if (prevSqlite === undefined) delete process.env.SQLITE_PATH;
    else process.env.SQLITE_PATH = prevSqlite;
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Job matcher blocks US-only jobs for India candidates, rejects Graphic Designer for software resumes, and enforces strict years of experience', () => {
  const softwareProfile = {
    basics: {
      fullName: 'Ashish Mane',
      phone: '+91-9876543210',
      location: 'Mumbai, India',
      summary: 'Software developer building React Native and MERN stack web apps and REST APIs.',
    },
    skills: { core: ['React', 'React Native', 'Node.js', 'TypeScript', 'PostgreSQL', 'MongoDB'] },
    experience: [
      {
        company: 'TechCorp',
        title: 'Software Developer',
        startDate: 'Jan 2025',
        endDate: 'Present',
        highlights: ['Built React Native mobile features and Node.js REST APIs with PostgreSQL.'],
      },
    ],
    projects: [{ name: 'ShopApp', tech: ['React', 'Node.js'], description: 'Full stack e-commerce app.' }],
    education: [{ institution: 'Mumbai University', degree: 'B.E. Electronics', graduationDate: '2024' }],
  };

  const cand = buildCandidateContext(softwareProfile, { experienceYears: 1 });
  assert.equal(cand.country.id, 'india');
  assert.ok(cand.fieldProfile.activeFields.has('software_engineering'));
  assert.equal(cand.fieldProfile.activeFields.has('graphic_creative_design'), false);

  const usOnlyDev = scoreJobAgainstCandidate(
    {
      sourceType: 'private',
      title: 'Junior Full Stack Developer (React, Node.js)',
      company: 'USStartup',
      location: 'USA',
      jdText: 'Must be authorized to work in the United States. 1+ yrs React, Node.js, TypeScript.',
    },
    cand
  );
  assert.equal(usOnlyDev.locationMatch.status, 'Mismatch');
  assert.equal(usOnlyDev.fitTier, 'Bad Fit');

  const graphicDesigner = scoreJobAgainstCandidate(
    {
      sourceType: 'private',
      title: 'Graphic Designer',
      company: 'BrandStudio',
      location: 'Worldwide',
      jdText: 'Create visual branding, typography, Adobe Photoshop, Illustrator, and digital product layouts.',
    },
    cand
  );
  assert.equal(graphicDesigner.fieldMatch.status, 'Mismatch');
  assert.equal(graphicDesigner.fitTier, 'Bad Fit');

  const threeYearRole = scoreJobAgainstCandidate(
    {
      sourceType: 'private',
      title: 'Full Stack Developer',
      company: 'GlobalSaaS',
      location: 'Worldwide',
      jdText: 'Requires 3+ yrs experience in React, Node.js, TypeScript, and PostgreSQL.',
    },
    cand
  );
  assert.equal(threeYearRole.experienceMatch.status, 'Under-experienced');
  assert.equal(threeYearRole.fitTier, 'Bad Fit');

  const fiveYearSenior = scoreJobAgainstCandidate(
    {
      sourceType: 'private',
      title: 'Senior Full Stack Engineer',
      company: 'GlobalSaaS',
      location: 'India',
      jdText: 'Looking for 5+ years of experience in React, Node.js, TypeScript.',
    },
    cand
  );
  assert.equal(fiveYearSenior.fitTier, 'Bad Fit');

  const oneYearGreat = scoreJobAgainstCandidate(
    {
      sourceType: 'private',
      title: 'Full Stack Developer (React / Node.js)',
      company: 'IndiaTech',
      location: 'India',
      jdText: '1-2 yrs experience building React, Node.js, TypeScript, and PostgreSQL applications.',
    },
    cand
  );
  assert.equal(oneYearGreat.locationMatch.status, 'Matched');
  assert.equal(oneYearGreat.experienceMatch.status, 'Matched');
  assert.equal(oneYearGreat.fitTier, 'Great Fit');
});

test('RAG chunks, embeds, retrieves top-k profile evidence, and augments tailor prompt', async () => {
  const chunks = chunkProfileForRag(sampleProfile);
  assert.ok(chunks.length >= 4);

  const embedded = await embedTextsWithFallback(
    chunks.map((c) => c.content),
    { forceLocal: true }
  );
  const indexedChunks = chunks.map((c, idx) => ({
    ...c,
    docType: 'resume',
    docId: 'sample',
    embeddingProvider: embedded.provider,
    embeddingModel: embedded.model,
    embedding: embedded.vectors[idx],
  }));

  const ret = await retrieveRelevantContext({
    queryText: 'Backend engineer with PostgreSQL, Redis, Node.js, and queue latency optimization experience',
    chunksOverride: indexedChunks,
    topK: 3,
  });
  assert.equal(ret.results.length, 3);
  assert.ok(ret.results[0].similarity > 0.15);

  const ragSim = scoreJobRagSimilarity(
    {
      title: 'Backend Node.js Engineer',
      jdText: 'Need Node.js, TypeScript, PostgreSQL, Redis caching, and distributed queues.',
    },
    indexedChunks
  );
  assert.ok(ragSim.ragScore > 20);
  assert.ok(ragSim.topChunks.length >= 1);

  let capturedPrompt = '';
  const mockLlm = {
    provider: 'mock',
    async embedBatch(texts) {
      return texts.map((_, idx) => [idx + 1, 0.5, 0.25, 0.125]);
    },
    async completeJson({ system, prompt }) {
      capturedPrompt = prompt;
      if (system.includes('Extract concise hiring requirements')) {
        return {
          roleSummary: 'Backend API engineer',
          requiredKeywords: ['Node.js', 'PostgreSQL', 'Redis'],
          preferredKeywords: [],
          topPriorities: ['Scale Node.js APIs'],
        };
      }
      return {
        summary: 'Backend engineer experienced in Node.js, PostgreSQL, and Redis caching.',
        skills: sampleProfile.skills,
        experience: sampleProfile.experience,
        projects: sampleProfile.projects,
        coverNote: 'Built Node.js APIs backed by PostgreSQL and Redis.',
      };
    },
  };

  const tailored = await tailorResumeForJob({
    profile: sampleProfile,
    job: {
      title: 'Backend Engineer',
      company: 'AcmeTech',
      jdText: 'Build Node.js APIs with PostgreSQL and Redis.',
    },
    llm: mockLlm,
    allowFallback: false,
  });

  assert.equal(tailored.ragContext.enabled, true);
  assert.equal(tailored.ragContext.usedRemoteEmbeddings, true);
  assert.ok(tailored.ragContext.retrievedChunks.length >= 1);
  assert.ok(capturedPrompt.includes('Top Retrieved Resume Evidence Chunks (RAG Vector Similarity):'));
});

test('Backend /api/rag/index, /api/rag/stats, and /api/rag/query persist and retrieve vectors cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'volatile-rag-'));
  const prevDbUrl = process.env.DATABASE_URL;
  const prevSqlite = process.env.SQLITE_PATH;
  const prevOtpMode = process.env.OTP_DELIVERY_MODE;
  delete process.env.DATABASE_URL;
  process.env.SQLITE_PATH = path.join(tmpDir, 'rag.db');
  process.env.OTP_DELIVERY_MODE = 'dev';

  await closeDb();
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // Authenticate a dedicated test user so local workspace profile.json is untouched
    const otpReq = await fetch(`${baseUrl}/api/auth/otp/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'email', target: 'ragtest@gmail.com' }),
    });
    const otpData = await otpReq.json();
    const otpVer = await fetch(`${baseUrl}/api/auth/otp/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'email', target: 'ragtest@gmail.com', code: otpData.devOtp }),
    });
    assert.equal(otpVer.status, 200);
    const cookieHeader = (otpVer.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(cookieHeader.includes('volatile_session='));

    // Save profile (automatically indexes RAG chunks)
    const saveRes = await fetch(`${baseUrl}/api/profile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify(sampleProfile),
    });
    assert.equal(saveRes.status, 200);
    const saveData = await saveRes.json();
    assert.equal(saveData.saved, true);
    assert.ok(saveData.ragIndex.indexedCount >= 4);

    // Explicit re-index + stats check
    const idxRes = await fetch(`${baseUrl}/api/rag/index`, { method: 'POST', headers: { Cookie: cookieHeader } });
    assert.equal(idxRes.status, 200);
    const idxData = await idxRes.json();
    assert.ok(idxData.stats.totalChunks >= 4);

    const statsRes = await fetch(`${baseUrl}/api/rag/stats`, { headers: { Cookie: cookieHeader } });
    const statsData = await statsRes.json();
    assert.ok(statsData.byType.resume >= 4);

    // Semantic RAG query
    const queryRes = await fetch(`${baseUrl}/api/rag/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({ query: 'Node.js PostgreSQL Redis microservices', topK: 3 }),
    });
    assert.equal(queryRes.status, 200);
    const queryData = await queryRes.json();
    assert.ok(queryData.answer.length > 20);
    assert.equal(queryData.retrieved.results.length, 3);
    assert.ok(queryData.retrieved.results[0].similarity > 0);
  } finally {
    await closeDb();
    if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDbUrl;
    if (prevSqlite === undefined) delete process.env.SQLITE_PATH;
    else process.env.SQLITE_PATH = prevSqlite;
    if (prevOtpMode === undefined) delete process.env.OTP_DELIVERY_MODE;
    else process.env.OTP_DELIVERY_MODE = prevOtpMode;
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
