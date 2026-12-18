import * as cheerio from 'cheerio';

export function detectAtsPlatform(url = '') {
  const lower = String(url).toLowerCase();
  if (lower.includes('greenhouse.io') || lower.includes('boards.greenhouse')) return 'greenhouse';
  if (lower.includes('jobs.lever.co') || lower.includes('lever.co')) return 'lever';
  if (lower.includes('jobs.ashbyhq.com') || lower.includes('ashbyhq.com')) return 'ashby';
  if (lower.includes('myworkdayjobs.com') || lower.includes('workday')) return 'workday';
  if (lower.includes('linkedin.com/jobs')) return 'linkedin';
  return 'generic';
}

/**
 * Extracts clean title, company, and job description text from raw HTML.
 */
export function parseJobHtml(html, url = '') {
  const $ = cheerio.load(html);
  $('script, style, noscript, svg, nav, footer').remove();

  const title =
    $('h1').first().text().trim() ||
    $('meta[property="og:title"]').attr('content')?.trim() ||
    $('title').text().trim() ||
    'Unknown Role';

  const ogSite = $('meta[property="og:site_name"]').attr('content')?.trim() || '';
  const urlCompany = inferCompanyFromUrl(url);
  const company = ogSite || urlCompany || 'Target Company';

  // Prefer main job description containers used by common ATS boards
  const selectors = [
    '#content',
    '.job-post-content',
    '[data-qa="job-description"]',
    '.posting-page',
    'main',
    'article',
    'body',
  ];

  let jdText = '';
  for (const sel of selectors) {
    const el = $(sel).first();
    if (el.length) {
      const txt = el.text().replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
      if (txt.length > 250) {
        jdText = txt;
        break;
      }
    }
  }

  return {
    url,
    platform: detectAtsPlatform(url),
    title: cleanWhitespace(title),
    company: cleanWhitespace(company),
    jdText: jdText || cleanWhitespace($('body').text()),
  };
}

function inferCompanyFromUrl(url) {
  try {
    const u = new URL(url);
    const parts = u.pathname.split('/').filter(Boolean);
    if (u.hostname.includes('greenhouse.io') && parts[0]) return toTitleCase(parts[0]);
    if (u.hostname.includes('lever.co') && parts[0]) return toTitleCase(parts[0]);
    if (u.hostname.includes('ashbyhq.com') && parts[0]) return toTitleCase(parts[0]);
    const hostParts = u.hostname.replace(/^www\./, '').split('.');
    if (hostParts.length >= 2) return toTitleCase(hostParts[0]);
  } catch {
    return '';
  }
  return '';
}

function toTitleCase(str) {
  return String(str || '')
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

function cleanWhitespace(str) {
  return String(str || '').replace(/\s+/g, ' ').trim();
}

export async function fetchJobFromUrl(url) {
  const res = await fetch(url, {
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
      Accept: 'text/html,application/xhtml+xml',
    },
  });

  if (!res.ok) {
    throw new Error(`Failed to fetch job URL (${res.status} ${res.statusText}). You can paste the JD text directly instead.`);
  }

  const html = await res.text();
  return parseJobHtml(html, url);
}
