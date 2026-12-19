import * as cheerio from 'cheerio';
import { parseJobHtml } from './jobFetcher.js';
import { buildCandidateContext, buildSearchQueries, rankDiscoveredJobs } from './jobMatcher.js';
import { loadProfile, saveDiscoveredJobs } from './store.js';

const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';

export function htmlToCleanText(html = '') {
  if (!html) return '';
  const $ = cheerio.load(String(html));
  $('script, style, noscript').remove();
  return $.text().replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

async function fetchWithTimeout(url, { timeoutMs = 8000, asJson = false } = {}) {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      'User-Agent': USER_AGENT,
      Accept: asJson ? 'application/json' : 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    },
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} from ${url}`);
  }
  return asJson ? res.json() : res.text();
}

function inferGovOfficialApplyUrl($, fallbackUrl) {
  const anchors = $('a[href]')
    .toArray()
    .map((el) => ({
      href: String($(el).attr('href') || '').trim(),
      text: String($(el).text() || '').replace(/\s+/g, ' ').trim(),
    }))
    .filter((a) => /^https?:\/\//i.test(a.href));

  const nonAggregator = anchors.filter(
    (a) =>
      !/indgovtjobs\.in|freejobalert\.com|sarkariresult\.com|blogger\.com|facebook\.com|twitter\.com|t\.me|whatsapp|youtube\.com|play\.google\.com/i.test(
        a.href
      )
  );

  const applyHit = nonAggregator.find((a) =>
    /apply\s*online|registration|official\s*(?:website|portal|link)|career|recruitment/i.test(a.text)
  );
  if (applyHit) return applyHit.href;

  const govDomainHit = nonAggregator.find((a) => /\.gov\.in|\.nic\.in|\.org\.in|\.ac\.in|\.gov\b/i.test(a.href));
  if (govDomainHit) return govDomainHit.href;

  const pdfHit = nonAggregator.find((a) => /\.pdf(?:$|\?)/i.test(a.href));
  return pdfHit?.href || nonAggregator[0]?.href || fallbackUrl;
}

function extractGovMetadata(text = '') {
  const lastDate =
    text.match(/(?:last\s*date|closing\s*date|apply\s*(?:till|before|by)|deadline)\s*[:\-–]?\s*([0-3]?\d[-/. ][0-1]?\d[-/. ]\d{2,4}|[A-Za-z]+\s+\d{1,2},?\s*\d{4}|\d{1,2}\s+[A-Za-z]+\s+\d{4})/i)?.[1]?.trim() ||
    '';
  const vacancies =
    text.match(/\b(\d{1,6})\s*(?:posts?|vacancies|openings)\b/i)?.[1] ||
    text.match(/(?:total\s*vacancies|no\.?\s*of\s*posts?)\s*[:\-–]?\s*(\d{1,6})/i)?.[1] ||
    '';
  const qualLine =
    text.match(/(?:qualification|eligibility|educational\s*qualification)\s*[:\-–]\s*([^\n]{5,180})/i)?.[1]?.trim() ||
    '';
  return { lastDate, vacancies, qualLine };
}

/**
 * Parses Blogger Atom JSON feed entries (used by IndGovtJobs).
 */
export function parseIndGovtJobsFeed(feedJson) {
  const entries = feedJson?.feed?.entry || [];
  return entries
    .map((entry) => {
      const title = String(entry?.title?.$t || '').trim();
      const postUrl = entry?.link?.find((l) => l.rel === 'alternate')?.href || '';
      const rawHtml = entry?.content?.$t || entry?.summary?.$t || '';
      const $ = cheerio.load(rawHtml);
      const jdText = htmlToCleanText(rawHtml);
      const officialApplyUrl = inferGovOfficialApplyUrl($, postUrl);
      const meta = extractGovMetadata(jdText);
      const categories = (entry?.category || []).map((c) => c.term).filter(Boolean);

      return {
        id: `indgovt-${Buffer.from(postUrl || title).toString('base64url').slice(0, 20)}`,
        source: 'IndGovtJobs (Govt)',
        sourceType: 'government',
        title,
        company: title.split(/\s+Recruitment|\s+Jobs|\s+Vacancy|\s+Notification/i)[0]?.trim() || 'Government Notification',
        category: categories.join(', ') || 'Government',
        tags: categories,
        location: 'India (Govt / PSU)',
        salary: '',
        lastDate: meta.lastDate,
        vacancies: meta.vacancies,
        qualificationText: meta.qualLine,
        jdUrl: postUrl,
        applyUrl: officialApplyUrl,
        notificationUrl: postUrl,
        publishedAt: entry?.published?.$t || '',
        jdText: jdText.slice(0, 8000),
      };
    })
    .filter((j) => j.title && (j.jdUrl || j.applyUrl));
}

/**
 * Parses RSS 2.0 XML feeds (FreeJobAlert, WeWorkRemotely, etc.).
 */
export function parseRssJobsXml(xml, { sourceName, sourceType }) {
  const $ = cheerio.load(String(xml || ''), { xmlMode: true });
  const items = [];
  $('item').each((_, el) => {
    const title = $(el).find('title').first().text().trim();
    const link = $(el).find('link').first().text().trim();
    const pubDate = $(el).find('pubDate').first().text().trim();
    const descRaw = $(el).find('content\\:encoded').text() || $(el).find('description').text() || '';
    const categories = $(el)
      .find('category')
      .toArray()
      .map((c) => $(c).text().trim())
      .filter(Boolean);

    if (!title || !link) return;

    if (sourceType === 'government') {
      // Skip pure exam result / admit card / answer key posts when looking for open job notifications
      if (/\b(?:result|admit\s*card|answer\s*key|hall\s*ticket|score\s*card|cut\s*off|merit\s*list)\b/i.test(title) && !/\brecruitment|vacancy|apply|notification|post\b/i.test(title)) {
        return;
      }
    }

    const $html = cheerio.load(descRaw);
    const jdText = htmlToCleanText(descRaw);
    const meta = sourceType === 'government' ? extractGovMetadata(jdText) : {};
    const applyUrl = sourceType === 'government' ? inferGovOfficialApplyUrl($html, link) : link;

    let company = sourceType === 'government' ? title.split(/\s+Recruitment|\s+Notification|\s+Jobs/i)[0]?.trim() || 'Government Portal' : sourceName;
    let cleanTitle = title;
    if (sourceType === 'private' && title.includes(':')) {
      const idx = title.indexOf(':');
      company = title.slice(0, idx).trim();
      cleanTitle = title.slice(idx + 1).trim();
    }

    items.push({
      id: `${sourceName.toLowerCase().replace(/[^a-z0-9]/g, '')}-${Buffer.from(link).toString('base64url').slice(0, 20)}`,
      source: sourceName,
      sourceType,
      title: cleanTitle,
      company,
      category: categories.join(', ') || (sourceType === 'government' ? 'Government' : 'General'),
      tags: categories,
      location: sourceType === 'government' ? 'India (Govt / PSU)' : 'Remote / Global',
      salary: '',
      lastDate: meta.lastDate || '',
      vacancies: meta.vacancies || '',
      qualificationText: meta.qualLine || '',
      jdUrl: link,
      applyUrl,
      notificationUrl: link,
      publishedAt: pubDate,
      jdText: jdText.slice(0, 8000),
    });
  });
  return items;
}

async function fetchRemotiveJobs(queries) {
  const urls = ['https://remotive.com/api/remote-jobs?limit=60'];
  for (const q of queries.slice(0, 2)) {
    urls.push(`https://remotive.com/api/remote-jobs?search=${encodeURIComponent(q)}&limit=30`);
  }
  const results = await Promise.allSettled(urls.map((u) => fetchWithTimeout(u, { asJson: true })));
  const jobs = [];
  for (const r of results) {
    if (r.status !== 'fulfilled') continue;
    for (const j of r.value?.jobs || []) {
      jobs.push({
        id: `remotive-${j.id}`,
        source: 'Remotive',
        sourceType: 'private',
        title: j.title || '',
        company: j.company_name || 'Company',
        category: j.category || '',
        tags: Array.isArray(j.tags) ? j.tags : [],
        location: j.candidate_required_location || 'Remote',
        salary: j.salary || '',
        jdUrl: j.url,
        applyUrl: j.url,
        publishedAt: j.publication_date || '',
        jdText: htmlToCleanText(j.description).slice(0, 8000),
      });
    }
  }
  return jobs;
}

async function fetchArbeitnowJobs() {
  const data = await fetchWithTimeout('https://www.arbeitnow.com/api/job-board-api', { asJson: true });
  return (data?.data || []).slice(0, 60).map((j) => ({
    id: `arbeitnow-${j.slug}`,
    source: 'Arbeitnow',
    sourceType: 'private',
    title: j.title || '',
    company: j.company_name || 'Company',
    category: (j.job_types || []).join(', '),
    tags: Array.isArray(j.tags) ? j.tags : [],
    location: j.location || (j.remote ? 'Remote' : ''),
    salary: '',
    jdUrl: j.url,
    applyUrl: j.url,
    publishedAt: j.created_at ? new Date(j.created_at * 1000).toISOString() : '',
    jdText: htmlToCleanText(j.description).slice(0, 8000),
  }));
}

async function fetchJobicyJobs(queries, candidate) {
  const urls = [
    'https://jobicy.com/api/v2/remote-jobs?count=40&geo=anywhere',
    'https://jobicy.com/api/v2/remote-jobs?count=30',
  ];
  if (candidate?.country?.id === 'india') {
    urls.push('https://jobicy.com/api/v2/remote-jobs?count=30&geo=apac');
  }
  if (queries[0]) {
    urls.push(`https://jobicy.com/api/v2/remote-jobs?count=25&tag=${encodeURIComponent(queries[0])}`);
  }
  const results = await Promise.allSettled(urls.map((u) => fetchWithTimeout(u, { asJson: true })));
  const jobs = [];
  for (const r of results) {
    if (r.status !== 'fulfilled') continue;
    for (const j of r.value?.jobs || []) {
      jobs.push({
        id: `jobicy-${j.id}`,
        source: 'Jobicy',
        sourceType: 'private',
        title: j.jobTitle || '',
        company: j.companyName || 'Company',
        category: Array.isArray(j.jobIndustry) ? j.jobIndustry.join(', ') : String(j.jobIndustry || ''),
        tags: [...(Array.isArray(j.jobIndustry) ? j.jobIndustry : []), j.jobLevel].filter(Boolean),
        location: j.jobGeo || 'Remote',
        salary: '',
        jdUrl: j.url,
        applyUrl: j.url,
        publishedAt: j.pubDate || '',
        jdText: htmlToCleanText(j.jobDescription || j.jobExcerpt).slice(0, 8000),
      });
    }
  }
  return jobs;
}

async function fetchHimalayasJobs() {
  const data = await fetchWithTimeout('https://himalayas.app/jobs/api?limit=80', { asJson: true });
  return (data?.jobs || []).map((j) => ({
    id: `himalayas-${Buffer.from(j.guid || j.applicationLink || j.title || '').toString('base64url').slice(0, 20)}`,
    source: 'Himalayas',
    sourceType: 'private',
    title: j.title || '',
    company: j.companyName || 'Company',
    category: (j.categories || []).join(', '),
    tags: [...(j.categories || []), ...(j.seniority || [])].filter(Boolean),
    location: (j.locationRestrictions || []).join(', ') || 'Remote',
    salary: j.minSalary && j.maxSalary ? `${j.currency || ''} ${j.minSalary}-${j.maxSalary}` : '',
    jdUrl: j.applicationLink || j.guid,
    applyUrl: j.applicationLink || j.guid,
    publishedAt: j.pubDate ? new Date(j.pubDate * 1000).toISOString() : '',
    jdText: htmlToCleanText(j.description || j.excerpt).slice(0, 8000),
  }));
}

async function fetchRemoteOkJobs() {
  const data = await fetchWithTimeout('https://remoteok.com/api', { asJson: true });
  return (Array.isArray(data) ? data : [])
    .filter((j) => j && j.position && j.url)
    .slice(0, 45)
    .map((j) => ({
      id: `remoteok-${j.id}`,
      source: 'RemoteOK',
      sourceType: 'private',
      title: j.position || '',
      company: j.company || 'Company',
      category: (j.tags || []).slice(0, 3).join(', '),
      tags: Array.isArray(j.tags) ? j.tags : [],
      location: j.location || 'Remote',
      salary: j.salary_min && j.salary_max ? `$${j.salary_min}-$${j.salary_max}` : '',
      jdUrl: j.url,
      applyUrl: j.apply_url || j.url,
      publishedAt: j.date || '',
      jdText: htmlToCleanText(j.description).slice(0, 8000),
    }));
}

async function fetchWeWorkRemotelyJobs() {
  const xml = await fetchWithTimeout('https://weworkremotely.com/remote-jobs.rss');
  return parseRssJobsXml(xml, { sourceName: 'WeWorkRemotely', sourceType: 'private' }).slice(0, 40);
}

async function fetchIndGovtJobs(queries) {
  const urls = ['https://www.indgovtjobs.in/feeds/posts/default?alt=json&max-results=35'];
  for (const q of queries.slice(0, 2)) {
    urls.push(`https://www.indgovtjobs.in/feeds/posts/default?alt=json&q=${encodeURIComponent(q)}&max-results=15`);
  }
  const results = await Promise.allSettled(urls.map((u) => fetchWithTimeout(u, { asJson: true })));
  const items = [];
  for (const r of results) {
    if (r.status === 'fulfilled') {
      items.push(...parseIndGovtJobsFeed(r.value));
    }
  }
  return items;
}

async function fetchFreeJobAlertFeed() {
  const xml = await fetchWithTimeout('https://www.freejobalert.com/feed/');
  return parseRssJobsXml(xml, { sourceName: 'FreeJobAlert (Govt)', sourceType: 'government' }).slice(0, 35);
}

async function fetchSarkariResultJobs() {
  const html = await fetchWithTimeout('https://www.sarkariresult.com/latestjob/');
  const $ = cheerio.load(html);
  const links = [];
  $('#post ul li a, .post ul li a')
    .slice(0, 25)
    .each((_, el) => {
      const title = $(el).text().replace(/\s+/g, ' ').trim();
      const href = $(el).attr('href');
      if (title && href && /^https?:\/\//i.test(href)) {
        links.push({ title, href });
      }
    });

  // Fetch details for the top 8 latest notifications in parallel
  const detailResults = await Promise.allSettled(
    links.slice(0, 8).map(async (item) => {
      const pageHtml = await fetchWithTimeout(item.href, { timeoutMs: 6000 });
      const $p = cheerio.load(pageHtml);
      const jdText = htmlToCleanText(pageHtml);
      const meta = extractGovMetadata(jdText);
      const officialApplyUrl = inferGovOfficialApplyUrl($p, item.href);
      return {
        id: `sarkari-${Buffer.from(item.href).toString('base64url').slice(0, 20)}`,
        source: 'SarkariResult (Govt)',
        sourceType: 'government',
        title: item.title,
        company: item.title.split(/\s+Online|\s+Recruitment|\s+Vacancy|\s+Apply/i)[0]?.trim() || 'Government Notification',
        category: 'Government',
        tags: ['Government', 'India'],
        location: 'India (Govt)',
        salary: '',
        lastDate: meta.lastDate,
        vacancies: meta.vacancies,
        qualificationText: meta.qualLine,
        jdUrl: item.href,
        applyUrl: officialApplyUrl,
        notificationUrl: item.href,
        publishedAt: '',
        jdText: jdText.slice(0, 8000),
      };
    })
  );

  return detailResults.filter((r) => r.status === 'fulfilled').map((r) => r.value);
}

/**
 * Crawls a custom company career page or ATS board (Greenhouse, Lever, Ashby, or generic HTML)
 * and extracts individual job openings with full JD text and direct apply links.
 */
export async function crawlCareerBoardUrl(boardUrl, { maxJobs = 20 } = {}) {
  const cleanUrl = String(boardUrl || '').trim();
  if (!cleanUrl) return [];

  const u = new URL(cleanUrl);
  const parts = u.pathname.split('/').filter(Boolean);

  // Greenhouse board API
  if (u.hostname.includes('greenhouse.io') && parts[0]) {
    const slug = parts[0];
    const data = await fetchWithTimeout(`https://boards-api.greenhouse.io/v1/boards/${slug}/jobs?content=true`, {
      asJson: true,
    });
    return (data?.jobs || []).slice(0, maxJobs).map((j) => ({
      id: `gh-${slug}-${j.id}`,
      source: `Greenhouse (${slug})`,
      sourceType: 'private',
      title: j.title || '',
      company: slug,
      category: (j.departments || []).map((d) => d.name).join(', '),
      tags: (j.departments || []).map((d) => d.name),
      location: j.location?.name || '',
      salary: '',
      jdUrl: j.absolute_url,
      applyUrl: j.absolute_url,
      publishedAt: j.updated_at || '',
      jdText: htmlToCleanText(j.content).slice(0, 8000),
    }));
  }

  // Lever board API
  if (u.hostname.includes('lever.co') && parts[0]) {
    const slug = parts[0];
    const data = await fetchWithTimeout(`https://api.lever.co/v0/postings/${slug}?mode=json`, { asJson: true });
    return (Array.isArray(data) ? data : []).slice(0, maxJobs).map((j) => ({
      id: `lever-${slug}-${j.id}`,
      source: `Lever (${slug})`,
      sourceType: 'private',
      title: j.text || '',
      company: slug,
      category: j.categories?.team || j.categories?.department || '',
      tags: [j.categories?.team, j.categories?.department, j.categories?.commitment].filter(Boolean),
      location: j.categories?.location || '',
      salary: '',
      jdUrl: j.hostedUrl,
      applyUrl: j.applyUrl || j.hostedUrl,
      publishedAt: j.createdAt ? new Date(j.createdAt).toISOString() : '',
      jdText: `${j.descriptionPlain || ''}\n${(j.lists || []).map((l) => `${l.text}: ${htmlToCleanText(l.content)}`).join('\n')}`.slice(
        0,
        8000
      ),
    }));
  }

  // Ashby board API
  if (u.hostname.includes('ashbyhq.com') && parts[0]) {
    const slug = parts[0];
    const data = await fetchWithTimeout(`https://api.ashbyhq.com/posting-api/job-board/${slug}`, { asJson: true });
    return (data?.jobs || []).slice(0, maxJobs).map((j) => ({
      id: `ashby-${slug}-${j.id}`,
      source: `Ashby (${slug})`,
      sourceType: 'private',
      title: j.title || '',
      company: slug,
      category: j.department || '',
      tags: [j.department, j.team, j.employmentType].filter(Boolean),
      location: j.location || '',
      salary: '',
      jdUrl: j.jobUrl,
      applyUrl: j.applyUrl || j.jobUrl,
      publishedAt: j.publishedAt || '',
      jdText: htmlToCleanText(j.descriptionHtml || j.descriptionPlain).slice(0, 8000),
    }));
  }

  // Generic HTML career page fallback: find job-like anchor links and fetch them
  const html = await fetchWithTimeout(cleanUrl);
  const $ = cheerio.load(html);
  const candidateLinks = [];
  const seen = new Set();

  $('a[href]').each((_, el) => {
    const href = $(el).attr('href');
    const text = $(el).text().replace(/\s+/g, ' ').trim();
    if (!href || text.length < 4 || text.length > 140) return;
    try {
      const abs = new URL(href, cleanUrl).toString();
      if (!/^https?:\/\//i.test(abs) || seen.has(abs)) return;
      if (/job|career|position|opening|role|apply|vacancy|recruitment|greenhouse|lever|ashby/i.test(abs)) {
        seen.add(abs);
        candidateLinks.push({ url: abs, text });
      }
    } catch {
      // Ignore malformed URLs
    }
  });

  const fetched = await Promise.allSettled(
    candidateLinks.slice(0, Math.min(maxJobs, 10)).map(async (link) => {
      const pageHtml = await fetchWithTimeout(link.url, { timeoutMs: 6000 });
      const parsed = parseJobHtml(pageHtml, link.url);
      return {
        id: `board-${Buffer.from(link.url).toString('base64url').slice(0, 20)}`,
        source: u.hostname.replace(/^www\./, ''),
        sourceType: /\.gov\.|\.nic\.in/i.test(u.hostname) ? 'government' : 'private',
        title: parsed.title !== 'Unknown Role' ? parsed.title : link.text,
        company: parsed.company,
        category: 'Career Page',
        tags: [],
        location: '',
        salary: '',
        jdUrl: link.url,
        applyUrl: link.url,
        publishedAt: '',
        jdText: parsed.jdText.slice(0, 8000),
      };
    })
  );

  return fetched.filter((r) => r.status === 'fulfilled').map((r) => r.value);
}

function deduplicateJobs(jobs) {
  const seen = new Set();
  const out = [];
  for (const job of jobs) {
    if (!job.title) continue;
    const key = `${job.title.toLowerCase().replace(/[^a-z0-9]/g, '')}::${(job.company || '').toLowerCase().replace(/[^a-z0-9]/g, '')}`;
    const urlKey = (job.applyUrl || job.jdUrl || '').replace(/\/+$/, '').toLowerCase();
    if (seen.has(key) || (urlKey && seen.has(urlKey))) continue;
    seen.add(key);
    if (urlKey) seen.add(urlKey);
    out.push(job);
  }
  return out;
}

/**
 * Crawls live private-sector job feeds, government job notification feeds, and optional custom career boards,
 * then scores and ranks every opening against the user's resume or entered skills/experience/qualifications.
 */
export async function crawlAndMatchJobs({
  includePrivate = true,
  includeGovernment = true,
  skills = '',
  experienceYears = '',
  experienceSummary = '',
  qualifications = '',
  targetRoles = '',
  location = '',
  freeformPreferences = '',
  query = '',
  boardUrls = [],
  minFit = 0,
  includeForeignOnly = false,
  includeUnrelatedFields = false,
  profilePath = null,
  profileOverride = null,
} = {}) {
  let profile = profileOverride || null;
  if (!profile) {
    try {
      profile = loadProfile(profilePath);
    } catch {
      profile = null;
    }
  }

  const candidate = buildCandidateContext(profile, {
    skills,
    experienceYears,
    experienceSummary,
    qualifications,
    targetRoles: targetRoles || query,
    location,
    freeformPreferences,
  });

  if (
    !candidate.skills.length &&
    !candidate.targetRoles.length &&
    !candidate.qualifications.keys.length &&
    !candidate.corpusLower.trim()
  ) {
    throw new Error(
      'Upload your resume OR enter at least one skill, target field/role, or qualification before crawling jobs.'
    );
  }

  const queries = buildSearchQueries(candidate);
  if (query && !queries.includes(query)) queries.unshift(query);

  const tasks = [];

  if (includePrivate) {
    tasks.push(
      { name: 'Remotive', type: 'private', run: () => fetchRemotiveJobs(queries) },
      { name: 'Arbeitnow', type: 'private', run: () => fetchArbeitnowJobs() },
      { name: 'Jobicy', type: 'private', run: () => fetchJobicyJobs(queries, candidate) },
      { name: 'Himalayas', type: 'private', run: () => fetchHimalayasJobs() },
      { name: 'RemoteOK', type: 'private', run: () => fetchRemoteOkJobs() },
      { name: 'WeWorkRemotely', type: 'private', run: () => fetchWeWorkRemotelyJobs() }
    );
  }

  if (includeGovernment) {
    tasks.push(
      { name: 'IndGovtJobs', type: 'government', run: () => fetchIndGovtJobs(queries) },
      { name: 'FreeJobAlert', type: 'government', run: () => fetchFreeJobAlertFeed() },
      { name: 'SarkariResult', type: 'government', run: () => fetchSarkariResultJobs() }
    );
  }

  for (const bUrl of (Array.isArray(boardUrls) ? boardUrls : [boardUrls]).filter(Boolean)) {
    tasks.push({ name: `Board: ${bUrl}`, type: 'custom', run: () => crawlCareerBoardUrl(bUrl) });
  }

  const settled = await Promise.allSettled(tasks.map((t) => t.run()));
  const rawJobs = [];
  const sourceStatus = [];

  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i];
    const res = settled[i];
    if (res.status === 'fulfilled') {
      rawJobs.push(...res.value);
      sourceStatus.push({ name: task.name, type: task.type, ok: true, count: res.value.length });
    } else {
      sourceStatus.push({ name: task.name, type: task.type, ok: false, count: 0, error: res.reason?.message });
    }
  }

  const uniqueJobs = deduplicateJobs(rawJobs);
  const allRanked = rankDiscoveredJobs(uniqueJobs, candidate);

  let filteredByLocation = 0;
  let filteredByField = 0;

  const ranked = allRanked.filter((j) => {
    if (!includeForeignOnly && j.locationMatch?.status === 'Mismatch') {
      filteredByLocation++;
      return false;
    }
    if (!includeUnrelatedFields && j.fieldMatch?.status === 'Mismatch') {
      filteredByField++;
      return false;
    }
    return j.fitScore >= Number(minFit || 0);
  });

  const counts = {
    total: ranked.length,
    greatFit: ranked.filter((j) => j.fitTier === 'Great Fit').length,
    okayFit: ranked.filter((j) => j.fitTier === 'Okay Fit').length,
    badFit: ranked.filter((j) => j.fitTier === 'Bad Fit').length,
    privateJobs: ranked.filter((j) => j.sourceType === 'private').length,
    governmentJobs: ranked.filter((j) => j.sourceType === 'government').length,
    filteredByLocation,
    filteredByField,
  };

  const payload = {
    updatedAt: new Date().toISOString(),
    candidateSummary: {
      name: profile?.basics?.fullName || 'Candidate',
      skills: candidate.skills.slice(0, 20),
      targetRoles: candidate.targetRoles,
      qualifications: candidate.qualifications.keys,
      disciplines: candidate.qualifications.disciplines,
      yearsExperience: candidate.yearsExperience,
      location: candidate.location,
      country: candidate.country?.label || '',
      fields: candidate.fieldProfile?.activeFieldLabels || [],
    },
    counts,
    sources: sourceStatus,
    jobs: ranked.slice(0, 150),
  };

  saveDiscoveredJobs(payload);
  return payload;
}
