import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { getConfig } from '../config.js';
import { ensureDir } from './store.js';

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatGroupName(key) {
  return key.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase()).trim();
}

/**
 * Generates clean, single-column, ATS-parseable HTML for the tailored resume.
 */
export function renderResumeHtml(resume) {
  const b = resume.basics || {};
  const contactItems = [b.location, b.email, b.phone, b.linkedin, b.github, b.portfolio]
    .filter(Boolean)
    .map((item) => escapeHtml(item))
    .join(' &bull; ');

  const skillsHtml = Object.entries(resume.skills || {})
    .filter(([, arr]) => Array.isArray(arr) && arr.length > 0)
    .map(
      ([group, arr]) =>
        `<p class="skill-line"><strong>${escapeHtml(formatGroupName(group))}:</strong> ${escapeHtml(arr.join(', '))}</p>`
    )
    .join('\n');

  const expHtml = (resume.experience || [])
    .map(
      (exp) => `
      <div class="job">
        <div class="job-header">
          <span class="job-title">${escapeHtml(exp.title)} &mdash; ${escapeHtml(exp.company)}</span>
          <span class="job-dates">${escapeHtml(exp.startDate)} - ${escapeHtml(exp.endDate)}${exp.location ? ` | ${escapeHtml(exp.location)}` : ''}</span>
        </div>
        <ul>
          ${(exp.highlights || []).map((h) => `<li>${escapeHtml(h)}</li>`).join('\n')}
        </ul>
      </div>`
    )
    .join('\n');

  const projHtml = (resume.projects || []).length
    ? `
    <section>
      <h2>Projects</h2>
      ${resume.projects
        .map(
          (p) =>
            `<p class="project-line"><strong>${escapeHtml(p.name)}</strong> (${escapeHtml((p.tech || []).join(', '))}): ${escapeHtml(p.description)}</p>`
        )
        .join('\n')}
    </section>`
    : '';

  const eduHtml = (resume.education || []).length
    ? `
    <section>
      <h2>Education</h2>
      ${resume.education
        .map(
          (ed) =>
            `<div class="job-header"><span><strong>${escapeHtml(ed.degree)}</strong>, ${escapeHtml(ed.institution)}</span><span>${escapeHtml(ed.graduationDate)}</span></div>`
        )
        .join('\n')}
    </section>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>${escapeHtml(b.fullName || 'Resume')}</title>
  <style>
    @page { size: letter; margin: 0.55in 0.6in; }
    * { box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      color: #111827;
      font-size: 10.2pt;
      line-height: 1.38;
      margin: 0;
      padding: 0;
    }
    header { border-bottom: 1.5px solid #111827; padding-bottom: 8px; margin-bottom: 12px; }
    h1 { font-size: 19pt; margin: 0 0 4px 0; letter-spacing: -0.01em; }
    .contact { font-size: 9pt; color: #374151; }
    section { margin-bottom: 11px; }
    h2 {
      font-size: 10.5pt;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      border-bottom: 1px solid #d1d5db;
      padding-bottom: 2px;
      margin: 0 0 6px 0;
      color: #111827;
    }
    p { margin: 0 0 5px 0; }
    .skill-line, .project-line { margin-bottom: 3px; }
    .job { margin-bottom: 8px; }
    .job-header { display: flex; justify-content: space-between; align-items: baseline; font-size: 10pt; margin-bottom: 3px; }
    .job-title { font-weight: 700; }
    .job-dates { font-size: 9.2pt; color: #374151; }
    ul { margin: 2px 0 0 16px; padding: 0; }
    li { margin-bottom: 2.5px; }
  </style>
</head>
<body>
  <header>
    <h1>${escapeHtml(b.fullName || 'Candidate')}</h1>
    <div class="contact">${contactItems}</div>
  </header>

  ${resume.summary ? `<section><h2>Summary</h2><p>${escapeHtml(resume.summary)}</p></section>` : ''}
  <section><h2>Skills</h2>${skillsHtml}</section>
  <section><h2>Experience</h2>${expHtml}</section>
  ${projHtml}
  ${eduHtml}
</body>
</html>`;
}

/**
 * Generates an ATS-readable PDF via Playwright Chromium, with a pure-JS PDF 1.4 fallback
 * if Chromium hasn't been installed yet.
 */
export async function generateResumePdf(resume, outputPdfPath, outputHtmlPath) {
  ensureDir(path.dirname(outputPdfPath));
  const html = renderResumeHtml(resume);
  if (outputHtmlPath) {
    fs.writeFileSync(outputHtmlPath, html, 'utf8');
  }

  const cfg = getConfig();
  try {
    const browser = await chromium.launch({
      headless: true,
      executablePath: cfg.browser.executablePath,
    });
    try {
      const page = await browser.newPage();
      await page.setContent(html, { waitUntil: 'load' });
      await page.pdf({
        path: outputPdfPath,
        format: 'Letter',
        printBackground: true,
        margin: { top: '0.5in', right: '0.55in', bottom: '0.5in', left: '0.55in' },
      });
      return { engine: 'playwright-chromium', pdfPath: outputPdfPath, htmlPath: outputHtmlPath };
    } finally {
      await browser.close();
    }
  } catch {
    // Fallback pure-JS PDF 1.4 text generator so offline/no-browser runs still produce a valid PDF
    const lines = buildPlainResumeLines(resume);
    const pdfBytes = buildMinimalTextPdf(lines);
    fs.writeFileSync(outputPdfPath, pdfBytes);
    return { engine: 'minimal-pdf-fallback', pdfPath: outputPdfPath, htmlPath: outputHtmlPath };
  }
}

function buildPlainResumeLines(resume) {
  const lines = [];
  const b = resume.basics || {};
  lines.push(b.fullName || 'Candidate');
  lines.push([b.location, b.email, b.phone, b.linkedin, b.github].filter(Boolean).join(' | '));
  lines.push('');

  if (resume.summary) {
    lines.push('SUMMARY');
    lines.push(...wrapText(resume.summary, 90));
    lines.push('');
  }

  lines.push('SKILLS');
  for (const [group, arr] of Object.entries(resume.skills || {})) {
    if (Array.isArray(arr) && arr.length) {
      lines.push(...wrapText(`${formatGroupName(group)}: ${arr.join(', ')}`, 90));
    }
  }
  lines.push('');

  lines.push('EXPERIENCE');
  for (const exp of resume.experience || []) {
    lines.push(`${exp.title} - ${exp.company} (${exp.startDate} - ${exp.endDate})`);
    for (const h of exp.highlights || []) {
      lines.push(...wrapText(`* ${h}`, 88));
    }
    lines.push('');
  }

  if (resume.projects?.length) {
    lines.push('PROJECTS');
    for (const p of resume.projects) {
      lines.push(...wrapText(`${p.name} (${(p.tech || []).join(', ')}): ${p.description}`, 90));
    }
    lines.push('');
  }

  if (resume.education?.length) {
    lines.push('EDUCATION');
    for (const ed of resume.education) {
      lines.push(`${ed.degree}, ${ed.institution} (${ed.graduationDate})`);
    }
  }
  return lines;
}

function wrapText(text, maxLen) {
  const words = String(text || '').split(/\s+/);
  const out = [];
  let line = '';
  for (const w of words) {
    if (!line) {
      line = w;
    } else if (line.length + 1 + w.length <= maxLen) {
      line += ' ' + w;
    } else {
      out.push(line);
      line = w;
    }
  }
  if (line) out.push(line);
  return out;
}

function escapePdfText(str) {
  return String(str || '')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function buildMinimalTextPdf(lines) {
  const maxLinesPerPage = 54;
  const pages = [];
  for (let i = 0; i < lines.length; i += maxLinesPerPage) {
    pages.push(lines.slice(i, i + maxLinesPerPage));
  }
  if (pages.length === 0) pages.push(['Resume']);

  const objects = [];
  // 1: Catalog, 2: Pages, 3: Font
  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj');
  const pageObjNums = [];
  let nextObj = 4;

  const pageEntries = pages.map((pageLines) => {
    const contentNum = nextObj++;
    const pageNum = nextObj++;
    pageObjNums.push(pageNum);

    const streamOps = ['BT', '/F1 10 Tf', '50 745 Td', '13 TL'];
    for (const ln of pageLines) {
      streamOps.push(`(${escapePdfText(ln)}) Tj T*`);
    }
    streamOps.push('ET');
    const stream = streamOps.join('\n');

    return {
      contentNum,
      pageNum,
      contentObj: `${contentNum} 0 obj\n<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}\nendstream\nendobj`,
      pageObj: `${pageNum} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentNum} 0 R >>\nendobj`,
    };
  });

  objects.push(`2 0 obj\n<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(' ')}] /Count ${pageObjNums.length} >>\nendobj`);
  objects.push('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj');
  for (const entry of pageEntries) {
    objects.push(entry.contentObj);
    objects.push(entry.pageObj);
  }

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += obj + '\n';
  }
  const xrefPos = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf8');
}
