import fs from 'node:fs';
import { spawn } from 'node:child_process';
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
 * Resolves the local Google Chrome executable path if available.
 */
export function resolveChromeExecutable(cfg = getConfig()) {
  if (cfg.browser.executablePath && fs.existsSync(cfg.browser.executablePath)) {
    return cfg.browser.executablePath;
  }
  const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  return fs.existsSync(macChrome) ? macChrome : undefined;
}

/**
 * Extracts the numeric CDP port from a CDP URL (defaults to 9222).
 */
export function getCdpPort(cdpUrl = 'http://127.0.0.1:9222') {
  try {
    const parsed = new URL(cdpUrl);
    return Number(parsed.port) || 9222;
  } catch {
    return 9222;
  }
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
 * Launches Google Chrome with remote debugging enabled and the unified persistent profile,
 * waiting briefly until CDP is ready so tabs stay in the same signed-in Chrome profile.
 */
export async function launchChromeWithCdp(cfg = getConfig()) {
  const cdpUrl = cfg.browser.cdpUrl || 'http://127.0.0.1:9222';
  if (await isChromeCdpAvailable(cdpUrl)) {
    return { alreadyRunning: true, cdpUrl, userDataDir: cfg.browserProfileDir };
  }

  const chromeBin = resolveChromeExecutable(cfg);
  if (!chromeBin) {
    throw new Error('Google Chrome executable not found. Set BROWSER_EXECUTABLE_PATH in .env.');
  }

  ensureDir(cfg.browserProfileDir);
  const args = [
    `--remote-debugging-port=${getCdpPort(cdpUrl)}`,
    `--user-data-dir=${cfg.browserProfileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
  ];
  if (cfg.browser.profileDirectory) {
    args.push(`--profile-directory=${cfg.browser.profileDirectory}`);
  }

  const child = spawn(chromeBin, args, { detached: true, stdio: 'ignore' });
  child.unref();

  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    if (await isChromeCdpAvailable(cdpUrl)) {
      return { launched: true, cdpUrl, userDataDir: cfg.browserProfileDir };
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  throw new Error(
    `Chrome did not expose CDP at ${cdpUrl}. If Chrome is already running with "${cfg.browserProfileDir}" without remote debugging, quit that Chrome window and retry.`
  );
}

async function connectToCdpNewTab(cdpUrl) {
  const browser = await chromium.connectOverCDP(cdpUrl, { noDefaults: true });
  const context = browser.contexts()[0];
  if (!context) {
    throw new Error('Connected to Chrome over CDP, but no non-incognito Chrome window context is open.');
  }
  const page = await context.newPage();
  return { mode: 'chrome-cdp-new-tab', browser, context, page, shouldCloseContext: false };
}

/**
 * Opens a NEW TAB inside the same Chrome profile (via CDP when available, or launching
 * Chrome with CDP and the unified persistent profile). Never opens an incognito window.
 */
async function openNewTabInBrowser(cfg) {
  const cdpUrl = cfg.browser.cdpUrl;
  if (cdpUrl && (await isChromeCdpAvailable(cdpUrl))) {
    return connectToCdpNewTab(cdpUrl);
  }

  const chromePath = resolveChromeExecutable(cfg);

  if (!cfg.browser.headless && chromePath && cdpUrl) {
    await launchChromeWithCdp(cfg);
    return connectToCdpNewTab(cdpUrl);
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

  try {
    const context = await chromium.launchPersistentContext(cfg.browserProfileDir, {
      headless: cfg.browser.headless,
      executablePath: chromePath,
      viewport: null,
      args: [
        '--no-first-run',
        '--no-default-browser-check',
        ...(cfg.browser.profileDirectory ? [`--profile-directory=${cfg.browser.profileDirectory}`] : []),
      ],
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
    if (msg.includes('existing browser session') || msg.includes('ProcessSingleton')) {
      throw new Error(
        `Chrome profile "${cfg.browserProfileDir}" is already open without CDP on ${cdpUrl}. Quit that Chrome window or enable remote debugging instead of opening an incognito window.`
      );
    }
    throw err;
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

function normalizeLabelForMatch(descriptor = '') {
  return String(descriptor)
    .split('|')[0]
    .replace(/\*+/g, ' ')
    .replace(/\(required\)|\(optional\)/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function matchStandardField(descriptor, standardFieldMap) {
  const primary = normalizeLabelForMatch(descriptor);
  const candidates = [primary, descriptor].filter(Boolean);
  for (const rule of standardFieldMap) {
    if (!rule.value) continue;
    if (rule.exclude && candidates.some((text) => rule.exclude.test(text))) continue;
    if (candidates.some((text) => rule.match.test(text))) {
      return rule;
    }
  }
  return null;
}

/**
 * Inspects all frames (main page + iframes) for visible inputs & file uploads,
 * fills standard contact details, uploads the tailored resume PDF, fills dropdowns/radios,
 * and drafts answers to custom screening questions (including Google Forms).
 */
export async function fillApplicationFormOnPage(activePage, { profile, resumePdfPath, coverNote, job, llm }) {
  const { firstName, lastName } = splitName(profile.basics?.fullName);
  const basics = profile.basics || {};

  const standardFieldMap = [
    { match: /\bfull.?name\b|\byour name\b|\bcandidate.?name\b/i, value: basics.fullName, label: 'Full Name' },
    { match: /first.?name|given.?name|\bfname\b/i, value: firstName, label: 'First Name' },
    { match: /last.?name|family.?name|surname|\blname\b/i, value: lastName, label: 'Last Name' },
    {
      match: /^(?:your\s+)?name$/i,
      value: basics.fullName,
      label: 'Full Name',
    },
    {
      match: /\bname\b/i,
      exclude: /\b(company|organization|employer|school|college|university|project|file|user|middle|last|first|sur|given|manager|referr)\b/i,
      value: basics.fullName,
      label: 'Full Name',
    },
    { match: /e-?mail/i, value: basics.email, label: 'Email' },
    { match: /phone|mobile|\btel\b|contact.?no|contact.?number|whatsapp/i, value: basics.phone, label: 'Phone' },
    { match: /linkedin/i, value: basics.linkedin, label: 'LinkedIn' },
    { match: /github/i, value: basics.github, label: 'GitHub' },
    { match: /portfolio|website|personal.?url|blog/i, value: basics.portfolio, label: 'Website' },
    { match: /location|\bcity\b|address|where are you based/i, value: basics.location, label: 'Location' },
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

    // 2. Discover visible text inputs, textareas, and selects with rich label context (including aria-labelledby for Google Forms)
    const fields = await frame
      .evaluate(() => {
        function resolveAriaLabelledBy(el) {
          const raw = el.getAttribute('aria-labelledby');
          if (!raw) return '';
          return raw
            .split(/\s+/)
            .map((id) => {
              const target = document.getElementById(id);
              return target ? (target.innerText || target.textContent || '').trim() : '';
            })
            .filter(Boolean)
            .join(' ')
            .trim();
        }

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
              labelText = resolveAriaLabelledBy(el);
            }
            if (!labelText) {
              const container = el.closest(
                '[role="listitem"], [role="group"], fieldset, .field, .application-field, .form-group, .Qr7Oae, li'
              );
              const containerLabel = container?.querySelector(
                '[role="heading"], legend, label, .M7eMe, h1, h2, h3, h4, p, span'
              );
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
            const marker = `${window.location.pathname.length}-${idx}`;
            el.setAttribute(attrName, marker);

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

      const matchedRule = matchStandardField(field.descriptor, standardFieldMap);
      if (matchedRule) {
        const loc = frame.locator(`[data-agent-field-idx="${field.marker}"]`);
        await loc.fill(matchedRule.value).catch(() => {});
        await loc.dispatchEvent('input').catch(() => {});
        await loc.dispatchEvent('change').catch(() => {});
        filledFields.push({ label: matchedRule.label, value: matchedRule.value });
      } else if (field.descriptor) {
        customQuestions.push(field);
      }
    }

    // 3. Handle ARIA / Google Forms checkboxes (e.g. "Record <email>"), radio groups, and listboxes
    const ariaControls = await frame
      .evaluate(() => {
        function resolveAriaLabelledBy(el) {
          const raw = el.getAttribute('aria-labelledby');
          if (!raw) return '';
          return raw
            .split(/\s+/)
            .map((id) => {
              const target = document.getElementById(id);
              return target ? (target.innerText || target.textContent || '').trim() : '';
            })
            .filter(Boolean)
            .join(' ')
            .trim();
        }

        const items = [];
        let idx = 0;

        // Google Forms email consent checkbox
        for (const cb of document.querySelectorAll('[role="checkbox"]')) {
          const rect = cb.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          const label =
            cb.getAttribute('aria-label') ||
            resolveAriaLabelledBy(cb) ||
            cb.closest('[role="listitem"], label, div')?.textContent ||
            '';
          const marker = `aria-cb-${idx++}`;
          cb.setAttribute('data-agent-aria-idx', marker);
          items.push({
            kind: 'checkbox',
            marker,
            label: label.replace(/\s+/g, ' ').trim(),
            checked: cb.getAttribute('aria-checked') === 'true',
          });
        }

        // ARIA radiogroups (Google Forms multiple choice)
        for (const rg of document.querySelectorAll('[role="radiogroup"]')) {
          const rect = rg.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          const listItem = rg.closest('[role="listitem"], fieldset, .Qr7Oae');
          const question =
            resolveAriaLabelledBy(rg) ||
            listItem?.querySelector('[role="heading"], .M7eMe, legend, label')?.textContent ||
            rg.getAttribute('aria-label') ||
            '';
          const radios = Array.from(rg.querySelectorAll('[role="radio"]')).map((r, rIdx) => {
            const rMarker = `aria-r-${idx}-${rIdx}`;
            r.setAttribute('data-agent-aria-idx', rMarker);
            return {
              marker: rMarker,
              text: (r.getAttribute('aria-label') || r.getAttribute('data-value') || r.textContent || '')
                .replace(/\s+/g, ' ')
                .trim(),
              checked: r.getAttribute('aria-checked') === 'true',
            };
          });
          idx++;
          if (question && radios.length) {
            items.push({ kind: 'radiogroup', question: question.replace(/\s+/g, ' ').trim(), options: radios });
          }
        }

        return items;
      })
      .catch(() => []);

    for (const ctrl of ariaControls) {
      if (ctrl.kind === 'checkbox' && !ctrl.checked) {
        const lower = ctrl.label.toLowerCase();
        if (lower.includes('record') && lower.includes('email')) {
          await frame.locator(`[data-agent-aria-idx="${ctrl.marker}"]`).click().catch(() => {});
          filledFields.push({ label: 'Record Email Consent', value: 'Checked' });
        }
      } else if (ctrl.kind === 'radiogroup') {
        if (ctrl.options.some((o) => o.checked)) continue;
        const picked = pickSelectOption(
          ctrl.question,
          ctrl.options.map((o) => ({ value: o.marker, text: o.text })),
          profile
        );
        if (picked) {
          await frame.locator(`[data-agent-aria-idx="${picked.value}"]`).click().catch(() => {});
          filledFields.push({ label: ctrl.question.slice(0, 50), value: picked.text });
        }
      }
    }

    // 4. Draft concise answers for custom questions
    for (const q of customQuestions.slice(0, 8)) {
      const lower = q.descriptor.toLowerCase();
      let answer = '';
      if (lower.includes('cover') || lower.includes('why') || lower.includes('additional') || lower.includes('about yourself')) {
        answer = coverNote || profile.applicationAnswers?.whyThisCompany || '';
      } else if (lower.includes('salary') || lower.includes('ctc') || lower.includes('compensation')) {
        answer = profile.applicationAnswers?.salaryExpectation || '';
      } else if (lower.includes('notice') || lower.includes('start date') || lower.includes('availability')) {
        answer = profile.applicationAnswers?.noticePeriod || '';
      } else if (lower.includes('sponsor') || lower.includes('authorized') || lower.includes('visa')) {
        answer = profile.basics?.workAuthorization || profile.applicationAnswers?.requireSponsorship || '';
      } else if (lower.includes('experience') || lower.includes('years')) {
        answer =
          profile.applicationAnswers?.yearsOfExperience ||
          (await draftQuestionAnswer({ question: q.descriptor, profile, job, llm }));
      } else if (q.tag === 'textarea' || lower.includes('?') || q.tag === 'input') {
        answer = await draftQuestionAnswer({ question: q.descriptor, profile, job, llm });
      }

      if (answer) {
        const loc = frame.locator(`[data-agent-field-idx="${q.marker}"]`);
        await loc.fill(answer).catch(() => {});
        await loc.dispatchEvent('input').catch(() => {});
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
  await activePage
    .locator('input:visible, textarea:visible, select:visible, [role="radio"]:visible, [role="checkbox"]:visible')
    .first()
    .waitFor({ state: 'visible', timeout: 4000 })
    .catch(() => {});
  await activePage.waitForTimeout(800);

  let clickedApply = null;
  // If user didn't provide a separate applyUrl, check if an Apply button needs to be clicked first
  if (!applyUrl && jdUrl) {
    const initialInputCount = await activePage
      .locator('input:visible, textarea:visible, input[type="file"], [role="radio"]:visible')
      .count()
      .catch(() => 0);
    if (initialInputCount < 2) {
      const scanResult = await scanAndClickApplyButton(activePage, session.context);
      activePage = scanResult.page;
      clickedApply = scanResult.clickedApply;
    }
  }

  const pageSignals = await activePage.evaluate(() => {
    const html = document.body?.innerHTML?.toLowerCase() || '';
    const text = document.body?.innerText?.toLowerCase() || '';
    return {
      hasCaptcha:
        html.includes('g-recaptcha') ||
        html.includes('h-captcha') ||
        html.includes('cf-turnstile') ||
        html.includes('verify you are human'),
      needsGoogleLogin:
        window.location.hostname.includes('accounts.google.com') ||
        text.includes('sign in to continue') ||
        text.includes('you must sign in to view this form'),
      hasGoogleDriveUpload:
        window.location.hostname.includes('docs.google.com') &&
        Array.from(document.querySelectorAll('[role="button"]')).some((b) =>
          /add file/i.test(b.textContent || '')
        ),
    };
  });
  const hasCaptcha = pageSignals.hasCaptcha;

  const filledFields = await fillApplicationFormOnPage(activePage, {
    profile,
    resumePdfPath,
    coverNote,
    job,
    llm,
  });

  let note;
  if (pageSignals.needsGoogleLogin && filledFields.length === 0) {
    note =
      'Google Sign-In is required to view this form. Sign in once in this Chrome window, then click "Open New Chrome Tab & Auto-Fill" again.';
  } else if (filledFields.length > 0) {
    note = `Filled ${filledFields.length} fields in Chrome.${pageSignals.hasGoogleDriveUpload ? ' Upload your resume PDF via the Google Form "Add file" button.' : ''} Review everything and click Submit manually.`;
  } else {
    note =
      'Opened the page in a new Chrome tab, but no auto-fillable form fields were detected on this view (you may need to log in or click into the form first).';
  }

  const summary = {
    browserMode: session.mode,
    openedUrl: activePage.url(),
    clickedApply,
    hasCaptcha,
    filledFields,
    note,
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
