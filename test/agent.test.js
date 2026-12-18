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
import { fillApplicationFormOnPage, getCdpPort, scanAndClickApplyButton } from '../backend/browser/applicator.js';
import { getConfig } from '../backend/config.js';
import { buildCandidateContext, rankDiscoveredJobs, scoreJobAgainstCandidate } from '../backend/core/jobMatcher.js';
import { parseIndGovtJobsFeed, parseRssJobsXml } from '../backend/core/jobCrawler.js';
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

test('Playwright scans Apply button on JD page and fills application form + resume upload', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-agent-form-'));
  const pdfPath = path.join(tmpDir, 'tailored.pdf');
  fs.writeFileSync(pdfPath, '%PDF-1.4\n%%EOF\n');

  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();

    // JD page with an "Apply Now" button that reveals/navigates to the application form
    await page.setContent(`
      <html>
        <body>
          <h1>Backend Engineer</h1>
          <p>Great job description here.</p>
          <button id="applyBtn" onclick="document.getElementById('appForm').style.display='block'">Apply Now</button>
          <form id="appForm" style="display:none">
            <label for="fname">Full Name</label>
            <input id="fname" name="name" type="text" />
            <label for="femail">Email</label>
            <input id="femail" name="email" type="email" />
            <label for="fresume">Resume</label>
            <input id="fresume" name="resume" type="file" style="opacity:0" />
            <label for="fsponsor">Will you require visa sponsorship?</label>
            <select id="fsponsor"><option value="">Select</option><option value="Yes">Yes</option><option value="No">No</option></select>
            <label for="fwhy">Why do you want to work here?</label>
            <textarea id="fwhy"></textarea>
          </form>
        </body>
      </html>
    `);

    const scan = await scanAndClickApplyButton(page, context);
    assert.equal(scan.clickedApply, 'Apply Now');

    const filled = await fillApplicationFormOnPage(scan.page, {
      profile: {
        basics: { fullName: 'Ashish Mane', email: 'ashish@example.com' },
        applicationAnswers: { requireSponsorship: 'No', whyThisCompany: 'Strong engineering culture.' },
      },
      resumePdfPath: pdfPath,
      coverNote: 'Built scalable Node.js APIs.',
      job: { company: 'TestCo', title: 'Backend Engineer' },
      llm: { complete: async () => '' },
    });

    assert.equal(await page.locator('#fname').inputValue(), 'Ashish Mane');
    assert.equal(await page.locator('#femail').inputValue(), 'ashish@example.com');
    assert.equal(await page.locator('#fsponsor').inputValue(), 'No');
    assert.equal(await page.locator('#fwhy').inputValue(), 'Built scalable Node.js APIs.');
    const fileCount = await page.locator('#fresume').evaluate((el) => el.files.length);
    assert.equal(fileCount, 1);
    assert.ok(filled.length >= 4);
  } finally {
    await browser.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Browser config unifies Chrome CDP port and supports custom CHROME_USER_DATA_DIR', () => {
  assert.equal(getCdpPort('http://127.0.0.1:9222'), 9222);
  assert.equal(getCdpPort('http://localhost:9333/'), 9333);
  assert.equal(getCdpPort('invalid-url'), 9222);

  const prevDir = process.env.CHROME_USER_DATA_DIR;
  const prevProfile = process.env.CHROME_PROFILE_DIRECTORY;
  try {
    process.env.CHROME_USER_DATA_DIR = '~/Library/Application Support/Google/Chrome';
    process.env.CHROME_PROFILE_DIRECTORY = 'Profile 1';
    const cfg = getConfig();
    assert.equal(cfg.browserProfileDir, path.join(os.homedir(), 'Library/Application Support/Google/Chrome'));
    assert.equal(cfg.browser.profileDirectory, 'Profile 1');
  } finally {
    if (prevDir === undefined) delete process.env.CHROME_USER_DATA_DIR;
    else process.env.CHROME_USER_DATA_DIR = prevDir;
    if (prevProfile === undefined) delete process.env.CHROME_PROFILE_DIRECTORY;
    else process.env.CHROME_PROFILE_DIRECTORY = prevProfile;
  }
});

test('Playwright fills Google Forms style DOM with aria-labelledby and ARIA radio/checkbox controls', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();

    await page.setContent(`
      <html>
        <body>
          <form>
            <div role="listitem">
              <div id="c1">Record ashish@example.com as the email to be included with my response</div>
              <div id="cbEmail" role="checkbox" aria-checked="false" aria-labelledby="c1" style="width:20px;height:20px;"
                   onclick="this.setAttribute('aria-checked', this.getAttribute('aria-checked')==='true'?'false':'true')"></div>
            </div>
            <div role="listitem">
              <div id="qName" role="heading"><span>Name</span><span> *</span></div>
              <div class="input-wrapper"><input id="inName" type="text" aria-labelledby="qName" /></div>
            </div>
            <div role="listitem">
              <div id="qPhone" role="heading">Contact Number *</div>
              <div class="input-wrapper"><input id="inPhone" type="text" aria-labelledby="qPhone" /></div>
            </div>
            <div role="listitem">
              <div id="qLinkedin" role="heading">LinkedIn Profile</div>
              <div class="input-wrapper"><input id="inLinkedin" type="text" aria-labelledby="qLinkedin" /></div>
            </div>
            <div role="listitem">
              <div id="qNotice" role="heading">Notice Period</div>
              <div class="input-wrapper"><input id="inNotice" type="text" aria-labelledby="qNotice" /></div>
            </div>
            <div role="listitem">
              <div id="qSponsor" role="heading">Will you require visa sponsorship?</div>
              <div role="radiogroup" aria-labelledby="qSponsor">
                <div id="rYes" role="radio" aria-label="Yes" aria-checked="false" style="width:20px;height:20px;"
                     onclick="this.setAttribute('aria-checked','true')">Yes</div>
                <div id="rNo" role="radio" aria-label="No" aria-checked="false" style="width:20px;height:20px;"
                     onclick="this.setAttribute('aria-checked','true')">No</div>
              </div>
            </div>
          </form>
        </body>
      </html>
    `);

    const filled = await fillApplicationFormOnPage(page, {
      profile: {
        basics: {
          fullName: 'Ashish Mane',
          email: 'ashish@example.com',
          phone: '+91-9876543210',
          linkedin: 'https://linkedin.com/in/ashishmane',
        },
        applicationAnswers: {
          requireSponsorship: 'No',
          noticePeriod: 'Immediate / 15 days',
        },
      },
      resumePdfPath: '',
      coverNote: 'Built React Native and Node.js apps.',
      job: { company: 'Cognitionteam', title: 'Fullstack Developer' },
      llm: { complete: async () => '' },
    });

    assert.equal(await page.locator('#inName').inputValue(), 'Ashish Mane');
    assert.equal(await page.locator('#inPhone').inputValue(), '+91-9876543210');
    assert.equal(await page.locator('#inLinkedin').inputValue(), 'https://linkedin.com/in/ashishmane');
    assert.equal(await page.locator('#inNotice').inputValue(), 'Immediate / 15 days');
    assert.equal(await page.locator('#cbEmail').getAttribute('aria-checked'), 'true');
    assert.equal(await page.locator('#rNo').getAttribute('aria-checked'), 'true');
    assert.ok(filled.length >= 6);
  } finally {
    await browser.close();
  }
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
