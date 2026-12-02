import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

import { analyzeAtsMatch, normalizeTerm } from '../src/core/ats.js';
import { lintTailoredResume } from '../src/core/antiSlop.js';
import { parseJobHtml } from '../src/core/jobFetcher.js';
import { tailorResumeForJob } from '../src/core/tailor.js';
import { generateResumePdf } from '../src/core/pdf.js';
import { extractResumeText, parseUploadedResume } from '../src/core/resumeParser.js';
import { fillApplicationFormOnPage, scanAndClickApplyButton } from '../src/browser/applicator.js';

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
