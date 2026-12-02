import fs from 'node:fs';
import readline from 'node:readline/promises';
import { chromium } from 'playwright';
import { getConfig } from '../config.js';
import { LlmClient } from '../llm/client.js';
import { ensureDir } from '../core/store.js';

let activePersistentContext = null;

function splitName(fullName = '') {
  const parts = String(fullName).trim().split(/\s+/);
  return {
    firstName: parts[0] || '',
    lastName: parts.slice(1).join(' ') || '',
  };
}

/**
 * Checks whether an existing Google Chrome instance has CDP listening (default http://127.0.0.1:9222).
 */
export async function isChromeCdpAvailable(cdpUrl) {
  const cfg = getConfig();
  const target = (cdpUrl || cfg.browser.cdpUrl || 'http://127.0.0.1:9222').replace(/\/+$/, '');
  try {
    const res = await fetch(`${target}/json/version`, { signal: AbortSignal.timeout(800) });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Opens a NEW TAB inside the user's real Chrome window (via CDP if available),
 * or falls back to launching Google Chrome with a persistent profile that stays logged in.
 */
async function openNewTabInBrowser(cfg) {
  const cdpUrl = cfg.browser.cdpUrl;
  if (cdpUrl && (await isChromeCdpAvailable(cdpUrl))) {
    const browser = await chromium.connectOverCDP(cdpUrl);
    const context = browser.contexts()[0] || (await browser.newContext());
    const page = await context.newPage();
    return { mode: 'chrome-cdp-new-tab', browser, context, page, shouldCloseContext: false };
  }

  if (activePersistentContext) {
    try {
      activePersistentContext.pages();
      const page = await activePersistentContext.newPage();
      return {
        mode: 'persistent-chrome-new-tab',
        context: activePersistentContext,
        page,
        shouldCloseContext: false,
      };
    } catch {
      activePersistentContext = null;
    }
  }

  const chromePath =
    cfg.browser.executablePath && fs.existsSync(cfg.browser.executablePath)
      ? cfg.browser.executablePath
      : fs.existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
        ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
        : undefined;

  try {
    const context = await chromium.launchPersistentContext(cfg.browserProfileDir, {
      headless: cfg.browser.headless,
      executablePath: chromePath,
      viewport: null,
      args: ['--no-first-run', '--no-default-browser-check'],
    });
    activePersistentContext = context;
    context.on('close', () => {
      if (activePersistentContext === context) activePersistentContext = null;
    });
    const existingPages = context.pages();
    const page =
      existingPages.length === 1 && existingPages[0].url() === 'about:blank'
        ? existingPages[0]
        : await context.newPage();
    return { mode: 'persistent-chrome', context, page, shouldCloseContext: true };
  } catch (err) {
    const msg = String(err?.message || '');
    if (!msg.includes('existing browser session') && !msg.includes('ProcessSingleton')) {
      throw err;
    }
    const browser = await chromium.launch({
      headless: cfg.browser.headless,
      executablePath: chromePath,
    });
    const context = await browser.newContext({ viewport: null });
    const page = await context.newPage();
    return { mode: 'temporary-chrome', browser, context, page, shouldCloseContext: true };
  }
}

/**
 * Scans a JD page for an "Apply" / "Apply Now" / "Apply for this job" button or link
 * and navigates (including new-tab popups or inline reveals) to the actual application form.
 */
export async function scanAndClickApplyButton(page, context) {
  const applySelectors = [
    'a:has-text("Apply for this job")',
    'button:has-text("Apply for this job")',
    'a:has-text("Apply Now")',
    'button:has-text("Apply Now")',
    'a:has-text("Easy Apply")',
    'button:has-text("Easy Apply")',
    '.jobs-apply-button',
    '#indeedApplyButton',
    'a[href*="/application"]',
    'a[href*="apply"]',
    'button:has-text("Apply")',
    'a:has-text("Apply")',
    '[role="button"]:has-text("Apply")',
  ];

  for (const sel of applySelectors) {
    const loc = page.locator(sel).first();
    const count = await loc.count().catch(() => 0);
    if (!count) continue;

    const visible = await loc.isVisible().catch(() => false);
    if (!visible) continue;

    const label = (await loc.innerText().catch(() => '')).trim();
    if (/applied|sign in to apply/i.test(label) && label.toLowerCase() === 'applied') continue;

    const href = await loc.getAttribute('href').catch(() => null);

    // Wait for either a new tab opening or same-tab navigation / DOM change
    const popupPromise = context.waitForEvent('page', { timeout: 4500 }).catch(() => null);
    await loc.scrollIntoViewIfNeeded().catch(() => {});
    await loc.click({ timeout: 5000 }).catch(async () => {
      if (href && !href.startsWith('#') && !href.startsWith('javascript:')) {
        await page.goto(new URL(href, page.url()).toString(), { waitUntil: 'domcontentloaded' });
      }
    });

    const newTab = await popupPromise;
    if (newTab) {
      await newTab.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
      await newTab.waitForTimeout(1500);
      return { page: newTab, clickedApply: label || sel, navigated: true };
    }

    await page.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {});
    await page.waitForTimeout(1500);
    return { page, clickedApply: label || sel, navigated: true };
  }

  return { page, clickedApply: null, navigated: false };
}

/**
 * Inspects all frames (main page + iframes) for visible inputs & file uploads,
 * fills standard contact details, uploads the tailored resume PDF, fills dropdowns,
 * and drafts answers to custom screening questions.
 */
export async function fillApplicationFormOnPage(activePage, { profile, resumePdfPath, coverNote, job, llm }) {
  const { firstName, lastName } = splitName(profile.basics?.fullName);
  const basics = profile.basics || {};

  const standardFieldMap = [
    { match: /\bfull.?name\b|\byour name\b|\bcandidate.?name\b/i, value: basics.fullName, label: 'Full Name' },
    { match: /first.?name|given.?name|\bfname\b/i, value: firstName, label: 'First Name' },
    { match: /last.?name|family.?name|surname|\blname\b/i, value: lastName, label: 'Last Name' },
    { match: /(?:^|\|\s*)name(?:\s*\||$)/i, value: basics.fullName, label: 'Full Name' },
    { match: /e-?mail/i, value: basics.email, label: 'Email' },
    { match: /phone|mobile|\btel\b/i, value: basics.phone, label: 'Phone' },
    { match: /linkedin/i, value: basics.linkedin, label: 'LinkedIn' },
    { match: /github/i, value: basics.github, label: 'GitHub' },
    { match: /portfolio|website|personal.?url|blog/i, value: basics.portfolio, label: 'Website' },
    { match: /location|\bcity\b|address/i, value: basics.location, label: 'Location' },
  ];

  const filledFields = [];
  const frames = [activePage.mainFrame(), ...activePage.frames().filter((f) => f !== activePage.mainFrame())];

  for (const frame of frames) {
    // 1. Upload tailored resume PDF (works even on hidden input[type="file"] behind dropzones!)
    if (resumePdfPath && fs.existsSync(resumePdfPath)) {
      const fileInputs = await frame.locator('input[type="file"]').all().catch(() => []);
      for (const fi of fileInputs) {
        try {
          const meta = await fi.evaluate((el) =>
            `${el.name} ${el.id} ${el.getAttribute('aria-label') || ''} ${el.closest('div,section,label')?.textContent || ''}`
              .toLowerCase()
              .slice(0, 200)
          );
          if (!meta.includes('cover') || meta.includes('resume') || meta.includes('cv') || fileInputs.length === 1) {
            await fi.setInputFiles(resumePdfPath);
            filledFields.push({ label: 'Resume Upload (PDF)', value: resumePdfPath });
          }
        } catch {
          // Ignore non-attachable file inputs
        }
      }
    }

    // 2. Discover visible text inputs, textareas, and selects with rich label context
    const fields = await frame
      .evaluate(() => {
        const els = Array.from(document.querySelectorAll('input, textarea, select'));
        return els
          .filter((el) => {
            const type = (el.getAttribute('type') || 'text').toLowerCase();
            if (['hidden', 'submit', 'button', 'checkbox', 'radio', 'file', 'search'].includes(type)) return false;
            const rect = el.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0 && !el.disabled && !el.readOnly;
          })
          .map((el, idx) => {
            let labelText = '';
            if (el.id) {
              const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
              if (lbl) labelText = lbl.textContent || '';
            }
            if (!labelText) {
              const parentLabel = el.closest('label');
              if (parentLabel) labelText = parentLabel.textContent || '';
            }
            if (!labelText) {
              const container = el.closest('.field, .application-field, [role="group"], fieldset, .form-group, li, div');
              const containerLabel = container?.querySelector('label, legend, p, span');
              if (containerLabel) labelText = containerLabel.textContent || '';
            }

            const descriptor = [
              labelText,
              el.getAttribute('aria-label'),
              el.getAttribute('placeholder'),
              el.getAttribute('name'),
              el.id,
            ]
              .filter(Boolean)
              .join(' | ')
              .replace(/\s+/g, ' ')
              .trim();

            const attrName = 'data-agent-field-idx';
            el.setAttribute(attrName, `${window.location.pathname.length}-${idx}`);
            const marker = `${window.location.pathname.length}-${idx}`;

            const options =
              el.tagName.toLowerCase() === 'select'
                ? Array.from(el.options).map((o) => ({ value: o.value, text: (o.textContent || '').trim() }))
                : [];

            return {
              marker,
              tag: el.tagName.toLowerCase(),
              type: (el.getAttribute('type') || 'text').toLowerCase(),
              descriptor,
              currentValue: el.value || '',
              options,
            };
          });
      })
      .catch(() => []);

    const customQuestions = [];

    for (const field of fields) {
      if (field.tag === 'select') {
        const picked = pickSelectOption(field.descriptor, field.options, profile);
        if (picked) {
          await frame
            .locator(`[data-agent-field-idx="${field.marker}"]`)
            .selectOption(picked.value)
            .catch(() => {});
          filledFields.push({ label: field.descriptor.slice(0, 50), value: picked.text });
        }
        continue;
      }

      if (field.currentValue) continue;

      let matchedStandard = false;
      for (const rule of standardFieldMap) {
        if (rule.value && rule.match.test(field.descriptor)) {
          const loc = frame.locator(`[data-agent-field-idx="${field.marker}"]`);
          await loc.fill(rule.value).catch(() => {});
          await loc.dispatchEvent('change').catch(() => {});
          filledFields.push({ label: rule.label, value: rule.value });
          matchedStandard = true;
          break;
        }
      }

      if (!matchedStandard && field.descriptor) {
        customQuestions.push(field);
      }
    }

    // 3. Draft concise answers for custom questions
    for (const q of customQuestions.slice(0, 8)) {
      const lower = q.descriptor.toLowerCase();
      let answer = '';
      if (lower.includes('cover') || lower.includes('why') || lower.includes('additional')) {
        answer = coverNote || profile.applicationAnswers?.whyThisCompany || '';
      } else if (lower.includes('salary') || lower.includes('compensation')) {
        answer = profile.applicationAnswers?.salaryExpectation || '';
      } else if (lower.includes('notice') || lower.includes('start date')) {
        answer = profile.applicationAnswers?.noticePeriod || '';
      } else if (lower.includes('sponsor') || lower.includes('authorized')) {
        answer = profile.basics?.workAuthorization || profile.applicationAnswers?.requireSponsorship || '';
      } else if (q.tag === 'textarea' || lower.includes('?')) {
        answer = await draftQuestionAnswer({ question: q.descriptor, profile, job, llm });
      }

      if (answer) {
        const loc = frame.locator(`[data-agent-field-idx="${q.marker}"]`);
        await loc.fill(answer).catch(() => {});
        await loc.dispatchEvent('change').catch(() => {});
        filledFields.push({ label: q.descriptor.slice(0, 60), value: answer });
      }
    }
  }

  return filledFields;
}

function pickSelectOption(descriptor, options, profile) {
  const lower = descriptor.toLowerCase();
  if (lower.includes('sponsor')) {
    const want = (profile.applicationAnswers?.requireSponsorship || 'No').toLowerCase();
    return options.find((o) => o.text.toLowerCase().startsWith(want.slice(0, 2)));
  }
  if (lower.includes('authorized') || lower.includes('eligible to work')) {
    return options.find((o) => /^yes\b/i.test(o.text));
  }
  return null;
}

/**
 * Full assisted application runner:
 * 1. Opens a new tab in your real Chrome (via CDP) or persistent Google Chrome window.
 * 2. If applyUrl is separate, navigates directly there; otherwise opens jdUrl and scans/clicks Apply!
 * 3. Pre-fills all detected fields + uploads tailored PDF across main page and iframes.
 */
export async function launchAssistedApplication({
  jdUrl = '',
  applyUrl = '',
  profile,
  resumePdfPath,
  coverNote,
  job,
  llm = new LlmClient(),
  interactiveWait = true,
}) {
  const cfg = getConfig();
  ensureDir(cfg.browserProfileDir);

  const session = await openNewTabInBrowser(cfg);
  let activePage = session.page;
  const targetUrl = applyUrl || jdUrl;

  if (!targetUrl) {
    throw new Error('Provide either an Application Form URL or a Job Description URL.');
  }

  await activePage.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await activePage.waitForTimeout(1800);

  let clickedApply = null;
  // If user didn't provide a separate applyUrl, check if an Apply button needs to be clicked first
  if (!applyUrl && jdUrl) {
    const initialInputCount = await activePage.locator('input:visible, textarea:visible, input[type="file"]').count().catch(() => 0);
    if (initialInputCount < 2) {
      const scanResult = await scanAndClickApplyButton(activePage, session.context);
      activePage = scanResult.page;
      clickedApply = scanResult.clickedApply;
    }
  }

  const hasCaptcha = await activePage.evaluate(() => {
    const html = document.body?.innerHTML?.toLowerCase() || '';
    return (
      html.includes('g-recaptcha') ||
      html.includes('h-captcha') ||
      html.includes('cf-turnstile') ||
      html.includes('verify you are human')
    );
  });

  const filledFields = await fillApplicationFormOnPage(activePage, {
    profile,
    resumePdfPath,
    coverNote,
    job,
    llm,
  });

  const summary = {
    browserMode: session.mode,
    openedUrl: activePage.url(),
    clickedApply,
    hasCaptcha,
    filledFields,
    note:
      filledFields.length > 0
        ? `Filled ${filledFields.length} fields in Chrome. Review everything and click Submit manually.`
        : 'Opened the page in a new Chrome tab, but no auto-fillable form fields were detected on this view (you may need to log in or click into the form first).',
  };

  if (interactiveWait) {
    console.log('\n--- Human-in-the-Loop Review ---');
    console.log(`Browser Mode : ${session.mode}`);
    console.log(`Opened URL   : ${summary.openedUrl}`);
    if (clickedApply) console.log(`Clicked Apply: ${clickedApply}`);
    console.log(`Filled Fields: ${filledFields.length}`);
    if (hasCaptcha) {
      console.log('Notice: CAPTCHA/verification detected. Complete it directly in Chrome.');
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const status = await rl.question(
      'After reviewing (and optionally submitting) in Chrome, type status [applied / drafted / skipped] and press Enter: '
    );
    rl.close();
    if (session.shouldCloseContext) {
      await session.context.close().catch(() => {});
      if (session.browser) await session.browser.close().catch(() => {});
    }
    return { ...summary, status: (status || 'drafted').trim().toLowerCase() };
  }

  return summary;
}

async function draftQuestionAnswer({ question, profile, job, llm }) {
  try {
    const text = await llm.complete({
      system:
        'Answer a job application question concisely in 2-3 sentences using ONLY facts from the candidate profile. Plain human English, zero buzzwords.',
      prompt: `Role: ${job.title} at ${job.company}\nQuestion: ${question}\nCandidate profile:\n${JSON.stringify({
        basics: profile.basics,
        experience: profile.experience,
        projects: profile.projects,
        applicationAnswers: profile.applicationAnswers,
      })}`,
      temperature: 0.2,
    });
    return text.trim();
  } catch {
    return '';
  }
}
