/**
 * Universal multi-domain & government job matching engine.
 * Works across ANY field (tech, finance, healthcare, design, marketing, engineering, operations, govt)
 * using uploaded resumes OR manually entered skills, experience, and qualifications.
 */

import { analyzeAtsMatch, flattenProfileText, normalizeTerm } from './ats.js';

const STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for', 'of', 'with', 'by', 'from', 'as',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'have', 'has', 'had', 'do', 'does', 'did', 'will',
  'would', 'should', 'could', 'can', 'may', 'might', 'must', 'this', 'that', 'these', 'those', 'we', 'you',
  'your', 'our', 'their', 'they', 'it', 'its', 'who', 'what', 'which', 'when', 'where', 'how', 'all', 'any',
  'both', 'each', 'more', 'most', 'other', 'some', 'such', 'no', 'not', 'only', 'own', 'same', 'so', 'than',
  'too', 'very', 'about', 'above', 'after', 'again', 'against', 'between', 'into', 'through', 'during',
  'before', 'under', 'over', 'out', 'up', 'down', 'off', 'just', 'now', 'also', 'well', 'per', 'via',
  'job', 'role', 'position', 'company', 'team', 'work', 'working', 'remote', 'hybrid', 'onsite', 'full',
  'time', 'part', 'contract', 'apply', 'click', 'here', 'looking', 'seeking', 'candidate', 'candidates',
  'experience', 'years', 'year', 'skills', 'skill', 'required', 'preferred', 'responsibilities',
  'requirements', 'qualifications', 'benefits', 'salary', 'location', 'description', 'including', 'within',
  'using', 'strong', 'good', 'great', 'ability', 'knowledge', 'understanding', 'please', 'note', 'new',
  'day', 'days', 'month', 'months', 'date', 'last', 'online', 'post', 'posts', 'vacancies', 'vacancy',
  'recruitment', 'notification', 'official', 'website', 'details', 'check', 'read', 'below', 'link',
]);

/**
 * Qualification hierarchy & canonical tags so govt notifications and regulated jobs
 * can accurately check whether the candidate's studies/degrees qualify.
 */
const QUALIFICATION_RULES = [
  { key: '10th', level: 1, patterns: [/\b10th\b/i, /\bmatric(?:ulation)?\b/i, /\bssc\b(?!\s*(?:cgl|chsl|gd|mts|je))/i] },
  { key: '12th', level: 2, patterns: [/\b12th\b/i, /\b10\+2\b/i, /\bintermediate\b/i, /\bhsc\b/i, /\bsenior secondary\b/i] },
  { key: 'iti', level: 2, patterns: [/\biti\b/i, /\bncvt\b/i, /\bscvt\b/i] },
  { key: 'diploma', level: 3, patterns: [/\bdiploma\b/i, /\bpolytechnic\b/i] },
  {
    key: 'any_graduate',
    level: 4,
    patterns: [/\bany\s+(?:graduate|degree|graduation)\b/i, /\bbachelor'?s?\s+degree\b/i, /\bgraduate\b/i, /\bgraduation\b/i, /\bundergraduate\b/i],
  },
  { key: 'btech_be', level: 4, patterns: [/\bb\.?\s*tech\b/i, /\bb\.?\s*e\.?\b/i, /\bbachelor\s+of\s+(?:engineering|technology)\b/i, /\bengineering\s+graduate\b/i] },
  { key: 'bsc', level: 4, patterns: [/\bb\.?\s*sc\b/i, /\bbachelor\s+of\s+science\b/i] },
  { key: 'bcom', level: 4, patterns: [/\bb\.?\s*com\b/i, /\bbachelor\s+of\s+commerce\b/i] },
  { key: 'ba', level: 4, patterns: [/\bb\.?\s*a\.?\b/i, /\bbachelor\s+of\s+arts\b/i] },
  { key: 'bca', level: 4, patterns: [/\bbca\b/i, /\bbachelor\s+of\s+computer\s+applications\b/i] },
  { key: 'bba', level: 4, patterns: [/\bbba\b/i, /\bbachelor\s+of\s+business\s+administration\b/i] },
  { key: 'llb', level: 4, patterns: [/\bllb\b/i, /\blaw\s+graduate\b/i, /\bbachelor\s+of\s+law\b/i] },
  { key: 'mbbs', level: 5, patterns: [/\bmbbs\b/i, /\bbds\b/i, /\bbams\b/i, /\bbhms\b/i, /\bnursing\b/i, /\bb\.?\s*pharm\b/i, /\bd\.?\s*pharm\b/i] },
  { key: 'ca_cma', level: 5, patterns: [/\bchartered\s+accountant\b/i, /\bcma\b/i, /\bicwa\b/i, /\bicai\b/i] },
  { key: 'bed', level: 5, patterns: [/\bb\.?\s*ed\b/i, /\bctet\b/i, /\btet\b/i, /\bd\.?\s*el\.?\s*ed\b/i] },
  { key: 'postgraduate', level: 5, patterns: [/\bpost\s*graduate\b/i, /\bmaster'?s?\s+degree\b/i, /\bm\.?\s*tech\b/i, /\bm\.?\s*e\.?\b/i, /\bm\.?\s*sc\b/i, /\bmba\b/i, /\bmca\b/i, /\bm\.?\s*com\b/i, /\bm\.?\s*a\.?\b/i] },
  { key: 'phd', level: 6, patterns: [/\bph\.?\s*d\b/i, /\bdoctorate\b/i] },
  { key: 'gate', level: 4, patterns: [/\bgate\b/i] },
];

const DISCIPLINE_TERMS = [
  'computer science', 'information technology', 'electronics', 'ece', 'electrical', 'mechanical', 'civil',
  'chemical', 'biotechnology', 'agriculture', 'commerce', 'accounting', 'finance', 'economics', 'marketing',
  'human resources', 'hr', 'law', 'legal', 'nursing', 'pharmacy', 'medical', 'teaching', 'education',
  'mathematics', 'physics', 'chemistry', 'statistics', 'data science', 'design', 'architecture', 'operations',
  'supply chain', 'logistics', 'sales', 'journalism', 'english',
];

function splitListInput(val) {
  if (Array.isArray(val)) return val.map((s) => String(s).trim()).filter(Boolean);
  return String(val || '')
    .split(/[,;\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Extracts meaningful domain terms from arbitrary text across any profession/field.
 */
export function extractDomainTokens(text) {
  const cleaned = String(text || '')
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[^a-z0-9+#./-]+/g, ' ');
  const rawWords = cleaned.split(/\s+/).filter((w) => w.length >= 2 && !/^\d+$/.test(w));
  const tokens = new Set();

  for (let i = 0; i < rawWords.length; i++) {
    const w = rawWords[i].replace(/^[./-]+|[./-]+$/g, '');
    if (w.length >= 2 && !STOPWORDS.has(w)) {
      tokens.add(w);
    }
    if (i + 1 < rawWords.length) {
      const w2 = rawWords[i + 1].replace(/^[./-]+|[./-]+$/g, '');
      if (w && w2 && !STOPWORDS.has(w) && !STOPWORDS.has(w2)) {
        tokens.add(`${w} ${w2}`);
      }
    }
  }
  return Array.from(tokens);
}

export function extractQualifications(text) {
  const str = String(text || '');
  const matched = [];
  let maxLevel = 0;
  for (const rule of QUALIFICATION_RULES) {
    if (rule.patterns.some((re) => re.test(str))) {
      matched.push(rule.key);
      if (rule.level > maxLevel) maxLevel = rule.level;
    }
  }
  const disciplines = DISCIPLINE_TERMS.filter((d) =>
    new RegExp(`(?<![a-z])${d.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z])`, 'i').test(str)
  );
  return { keys: Array.from(new Set(matched)), maxLevel, disciplines };
}

export function extractExperienceRange(text) {
  const str = String(text || '');
  if (/\bfresher\b|\bentry[- ]level\b|\b0\s*(?:to|-|–)\s*[12]\s*years?\b/i.test(str)) {
    const range = str.match(/\b(\d{1,2})\s*(?:to|-|–)\s*(\d{1,2})\s*\+?\s*years?\b/i);
    if (range) return { min: Number(range[1]), max: Number(range[2]), label: `${range[1]}-${range[2]} yrs` };
    return { min: 0, max: 1, label: 'Fresher / 0-1 yrs' };
  }
  const rangeMatch = str.match(/\b(\d{1,2})\s*(?:to|-|–)\s*(\d{1,2})\s*\+?\s*years?(?:\s+of\s+(?:relevant\s+)?experience)?\b/i);
  if (rangeMatch) {
    return { min: Number(rangeMatch[1]), max: Number(rangeMatch[2]), label: `${rangeMatch[1]}-${rangeMatch[2]} yrs` };
  }
  const minMatch = str.match(/\b(\d{1,2})\s*\+\s*years?\b|\bat\s*least\s+(\d{1,2})\s+years?\b|\bminimum\s+(\d{1,2})\s+years?\b/i);
  if (minMatch) {
    const min = Number(minMatch[1] || minMatch[2] || minMatch[3]);
    return { min, max: null, label: `${min}+ yrs` };
  }
  const plainMatch = str.match(/\b(\d{1,2})\s+years?\s+(?:of\s+)?experience\b/i);
  if (plainMatch) {
    const min = Number(plainMatch[1]);
    return { min, max: null, label: `${min}+ yrs` };
  }
  return null;
}

function estimateYearsFromProfile(profile) {
  let totalMonths = 0;
  for (const exp of profile?.experience || []) {
    const startYear = String(exp.startDate || '').match(/\b(19|20)\d{2}\b/)?.[0];
    if (!startYear) continue;
    const endRaw = String(exp.endDate || '');
    const endYear = /present|current|now/i.test(endRaw)
      ? new Date().getFullYear()
      : Number(endRaw.match(/\b(19|20)\d{2}\b/)?.[0] || startYear);
    const diff = Math.max(0, endYear - Number(startYear));
    totalMonths += Math.max(6, diff * 12);
  }
  if (totalMonths > 0) return Math.round((totalMonths / 12) * 10) / 10;

  const text = `${profile?.basics?.summary || ''} ${profile?.rawResumeText || ''}`;
  const m = text.match(/\b(\d{1,2}(?:\.\d)?)\s*\+?\s*years?\s+(?:of\s+)?experience\b/i);
  return m ? Number(m[1]) : null;
}

/**
 * Builds a unified candidate profile for job crawling & matching from:
 * 1) uploaded/parsed resume profile.json (optional)
 * 2) manual UI/CLI overrides (skills, experienceYears, experienceSummary, qualifications, targetRoles, location)
 */
export function buildCandidateContext(profile = null, overrides = {}) {
  const base = profile || {
    basics: {},
    skills: {},
    experience: [],
    projects: [],
    education: [],
  };

  const manualSkills = splitListInput(overrides.skills);
  const manualRoles = splitListInput(overrides.targetRoles || overrides.fields);
  const manualQualifications = splitListInput(overrides.qualifications || overrides.studies);

  const profileSkills = Object.values(base.skills || {}).flat().map((s) => String(s).trim()).filter(Boolean);
  const allSkills = Array.from(new Set([...manualSkills, ...profileSkills].map((s) => normalizeTerm(s))));

  const profileRoles = [
    ...(base.basics?.targetTitles || []),
    ...(base.experience || []).map((e) => e.title).filter((t) => t && !/^experience$/i.test(t)),
  ];
  const targetRoles = Array.from(new Set([...manualRoles, ...profileRoles].map((s) => s.trim()).filter(Boolean)));

  const educationCorpus = [
    ...manualQualifications,
    ...(base.education || []).map((e) => `${e.degree || ''} ${e.institution || ''}`),
    base.basics?.summary || '',
    base.rawResumeText || '',
  ]
    .filter(Boolean)
    .join('\n');
  const qualifications = extractQualifications(educationCorpus);

  const yearsExperience =
    overrides.experienceYears !== undefined && overrides.experienceYears !== '' && overrides.experienceYears !== null
      ? Number(overrides.experienceYears)
      : estimateYearsFromProfile(base);

  const location = String(overrides.location || base.basics?.location || '').trim();
  const freeformPreferences = String(overrides.freeformPreferences || '').trim();
  const parsedPreferences = parseFreeformPreferences(freeformPreferences);

  const mergedProfile = {
    basics: {
      ...base.basics,
      location: location || base.basics?.location || '',
      targetTitles: targetRoles,
      summary: [overrides.experienceSummary, base.basics?.summary].filter(Boolean).join(' '),
    },
    skills: {
      ...base.skills,
      manual: manualSkills,
    },
    experience: base.experience || [],
    projects: base.projects || [],
    education: [
      ...(base.education || []),
      ...manualQualifications.map((q) => ({ degree: q, institution: '', graduationDate: '' })),
    ],
  };

  const corpusText = [
    flattenProfileText(mergedProfile),
    allSkills.join(' '),
    targetRoles.join(' '),
    manualQualifications.join(' '),
    overrides.experienceSummary || '',
    base.rawResumeText || '',
  ]
    .filter(Boolean)
    .join('\n');

  const corpusLower = corpusText.toLowerCase();
  const domainTokens = new Set(extractDomainTokens(corpusText));

  return {
    profile: mergedProfile,
    skills: allSkills,
    targetRoles,
    qualifications,
    manualQualifications,
    yearsExperience: Number.isFinite(yearsExperience) ? yearsExperience : null,
    location,
    freeformPreferences,
    parsedPreferences,
    corpusLower,
    domainTokens,
  };
}

/**
 * Parses a candidate's freeform preferences text into structured positive signals and dealbreakers.
 */
export function parseFreeformPreferences(text = '') {
  const raw = String(text || '').trim();
  const lower = raw.toLowerCase();
  if (!raw) {
    return { preferRemote: false, preferHybrid: false, preferGovt: false, excludedTerms: [], positiveTerms: [] };
  }

  const excludedTerms = [];
  for (const m of lower.matchAll(/\b(?:no|avoid|exclude|not|without)\s+([a-z0-9+#./-]+(?:\s+[a-z0-9+#./-]+)?)/g)) {
    const phrase = m[1].trim();
    if (phrase && phrase.length >= 2 && !['problem', 'issue', 'gaps'].includes(phrase)) {
      excludedTerms.push(phrase);
      if (phrase.length > 4 && phrase.endsWith('s') && !phrase.endsWith('ss')) {
        excludedTerms.push(phrase.slice(0, -1));
      }
    }
  }

  const preferRemote = /\bremote\b|\bwfh\b|\bwork from home\b/i.test(lower) && !/\bno remote\b/i.test(lower);
  const preferHybrid = /\bhybrid\b/i.test(lower);
  const preferGovt = /\bgovt\b|\bgovernment\b|\bpsu\b|\bsarkari\b|\bupsc\b|\bssc\b/i.test(lower);

  const positiveTerms = extractDomainTokens(
    raw.replace(/\b(?:no|avoid|exclude|without)\s+[a-z0-9+#./-]+(?:\s+[a-z0-9+#./-]+)?/gi, ' ')
  ).slice(0, 20);

  return {
    preferRemote,
    preferHybrid,
    preferGovt,
    excludedTerms: Array.from(new Set(excludedTerms)),
    positiveTerms,
  };
}

/**
 * Generates concise search queries from the candidate's skills, roles, and studies.
 */
export function buildSearchQueries(candidate) {
  const queries = new Set();
  for (const role of candidate.targetRoles.slice(0, 3)) {
    if (role.length >= 3) queries.add(role);
  }
  for (const skill of candidate.skills.slice(0, 4)) {
    if (skill.length >= 2) queries.add(skill);
  }
  for (const q of candidate.manualQualifications.slice(0, 2)) {
    if (q.length >= 2) queries.add(q);
  }
  for (const d of candidate.qualifications.disciplines.slice(0, 2)) {
    queries.add(d);
  }
  return Array.from(queries);
}

/**
 * Evaluates a single private job or government job notification against the candidate context,
 * returning accurate match percentage, match likelihood, Great/Okay/Bad Fit tier, and exact reasons.
 */
export function scoreJobAgainstCandidate(job, candidate) {
  const title = String(job.title || '');
  const company = String(job.company || '');
  const tags = Array.isArray(job.tags) ? job.tags : [];
  const category = String(job.category || '');
  const jdText = String(job.jdText || job.summary || '');
  const fullJobText = [title, company, category, tags.join(' '), jdText].filter(Boolean).join('\n');
  const jobLower = fullJobText.toLowerCase();

  // 1. Technical / Explicit Skill Matching (via existing ATS analyzer + candidate's explicit skills)
  const ats = analyzeAtsMatch({
    jdText: fullJobText,
    profile: candidate.profile,
  });

  const candidateSkillHits = [];
  for (const skill of candidate.skills) {
    const low = skill.toLowerCase();
    const escaped = low.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, 'i');
    if (re.test(jobLower)) {
      candidateSkillHits.push(skill);
    }
  }

  // Merge ATS matched + candidate skill hits cleanly
  const matchedSet = new Map();
  for (const s of [...ats.matchedInProfile, ...candidateSkillHits]) {
    matchedSet.set(s.toLowerCase(), s);
  }
  const matchedSkills = Array.from(matchedSet.values());
  const missingSkills = ats.missingFromProfile.filter((m) => !matchedSet.has(m.toLowerCase()));

  // Universal domain token overlap (handles non-tech fields & government notifications)
  const jobDomainTokens = extractDomainTokens(`${title} ${tags.join(' ')} ${category} ${jdText.slice(0, 2500)}`);
  const matchedDomainTokens = jobDomainTokens.filter((t) => candidate.domainTokens.has(t));

  let skillScore = 50;
  if (ats.jdKeywords.length > 0) {
    const atsRatio = matchedSkills.length / Math.max(1, ats.jdKeywords.length + Math.max(0, candidateSkillHits.length - ats.matchedInProfile.length));
    const domainRatio = jobDomainTokens.length > 0 ? Math.min(1, matchedDomainTokens.length / Math.min(12, jobDomainTokens.length)) : 0;
    skillScore = Math.round(Math.min(100, atsRatio * 75 + domainRatio * 25));
  } else if (jobDomainTokens.length > 0) {
    // Non-tech or government posting without software keywords: score using candidate skill hits + domain overlap
    const skillBoost = candidate.skills.length > 0 ? Math.min(50, (candidateSkillHits.length / Math.min(4, candidate.skills.length)) * 50) : 15;
    const domainRatio = Math.min(1, matchedDomainTokens.length / Math.min(10, jobDomainTokens.length));
    skillScore = Math.round(Math.min(100, skillBoost + domainRatio * 55));
  }

  // 2. Role / Field Alignment (0-100)
  let roleScore = 50;
  const titleAndCat = `${title} ${category}`.toLowerCase();
  if (candidate.targetRoles.length > 0) {
    const roleHits = candidate.targetRoles.filter((r) => {
      const words = r.toLowerCase().split(/\s+/).filter((w) => w.length >= 3 && !STOPWORDS.has(w));
      return words.some((w) => titleAndCat.includes(w));
    });
    const partialBodyHits =
      roleHits.length === 0 &&
      candidate.targetRoles.some((r) =>
        r
          .toLowerCase()
          .split(/\s+/)
          .filter((w) => w.length >= 4 && !STOPWORDS.has(w))
          .some((w) => jobLower.includes(w))
      );
    roleScore = roleHits.length > 0 ? Math.min(100, 70 + roleHits.length * 15) : partialBodyHits ? 45 : 20;
  } else if (matchedDomainTokens.some((t) => titleAndCat.includes(t))) {
    roleScore = 80;
  }

  // 3. Experience Compatibility (0-100)
  let reqExp = extractExperienceRange(fullJobText);
  if (!reqExp && /\b(?:director|vp|vice president|principal|head of|chief)\b/i.test(title)) {
    reqExp = { min: 7, max: null, label: 'Leadership (7+ yrs inferred)' };
  } else if (!reqExp && /\b(?:senior|sr\.?|staff|lead)\b/i.test(title)) {
    reqExp = { min: 5, max: null, label: 'Senior (5+ yrs inferred)' };
  }
  let expStatus = 'Not Specified';
  let expScore = 75;
  let expReason = 'Experience level not explicitly restricted in listing.';

  if (reqExp) {
    if (candidate.yearsExperience === null) {
      expStatus = 'Check Required';
      expScore = 65;
      expReason = `Requires ${reqExp.label} (add your years of experience for exact check).`;
    } else if (candidate.yearsExperience + 0.5 >= reqExp.min && (reqExp.max === null || candidate.yearsExperience <= reqExp.max + 3)) {
      expStatus = 'Matched';
      expScore = 100;
      expReason = `Your ~${candidate.yearsExperience} yrs fits requirement (${reqExp.label}).`;
    } else if (candidate.yearsExperience + 0.5 < reqExp.min) {
      const gap = Math.round((reqExp.min - candidate.yearsExperience) * 10) / 10;
      expStatus = 'Under-experienced';
      expScore = gap <= 1.5 ? 55 : 20;
      expReason = `Requires ${reqExp.label}; you show ~${candidate.yearsExperience} yrs (${gap} yrs gap).`;
    } else {
      expStatus = 'Over-qualified';
      expScore = 65;
      expReason = `Listed for ${reqExp.label}; you have ~${candidate.yearsExperience} yrs.`;
    }
  }

  // 4. Education & Qualification Match (0-100) — especially critical for Government Jobs
  const reqQual = extractQualifications(job.qualificationText || fullJobText);
  let qualStatus = 'Not Specified';
  let qualScore = 80;
  let qualReason = 'No strict degree/qualification gate detected.';
  let hardQualBlocker = false;

  if (reqQual.keys.length > 0) {
    if (candidate.qualifications.keys.length === 0 && candidate.qualifications.maxLevel === 0) {
      qualStatus = 'Check Required';
      qualScore = 55;
      qualReason = `Requires ${reqQual.keys.join(' / ').toUpperCase()} (add your studies/qualifications to verify).`;
    } else {
      const exactKeyHit = reqQual.keys.some((k) => candidate.qualifications.keys.includes(k));
      const anyGradOk = reqQual.keys.includes('any_graduate') && candidate.qualifications.maxLevel >= 4;
      const lowerSchoolOk =
        (reqQual.keys.includes('10th') || reqQual.keys.includes('12th')) && candidate.qualifications.maxLevel >= 2;

      const disciplineRequired = reqQual.disciplines.length > 0;
      const disciplineHit =
        !disciplineRequired ||
        reqQual.disciplines.some((d) => candidate.qualifications.disciplines.includes(d) || candidate.corpusLower.includes(d));

      if ((exactKeyHit || anyGradOk || lowerSchoolOk) && disciplineHit) {
        qualStatus = 'Matched';
        qualScore = 100;
        qualReason = `Your studies match required ${reqQual.keys.join(' / ').toUpperCase()}${disciplineRequired ? ` (${reqQual.disciplines.join(', ')})` : ''}.`;
      } else if (exactKeyHit || anyGradOk || lowerSchoolOk) {
        qualStatus = 'Partial';
        qualScore = 60;
        qualReason = `Degree level matches, but posting mentions discipline: ${reqQual.disciplines.join(', ')}.`;
      } else {
        // Check if candidate's max level is strictly below required level (e.g. needs PG/PhD/MBBS/LLB/CA)
        const minReqLevel = Math.min(...reqQual.keys.map((k) => QUALIFICATION_RULES.find((r) => r.key === k)?.level || 4));
        if (candidate.qualifications.maxLevel < minReqLevel || reqQual.keys.some((k) => ['mbbs', 'llb', 'ca_cma', 'bed', 'phd'].includes(k))) {
          qualStatus = 'Mismatch';
          qualScore = 15;
          hardQualBlocker = true;
          qualReason = `Requires ${reqQual.keys.join(' / ').toUpperCase()}, which isn't in your qualifications.`;
        } else {
          qualStatus = 'Partial';
          qualScore = 55;
          qualReason = `Requires ${reqQual.keys.join(' / ').toUpperCase()}; verify eligibility in notification.`;
        }
      }
    }
  }

  // Location bonus/note (never a hard fail for remote)
  let locationBonus = 0;
  if (candidate.location && job.location) {
    const locLow = String(job.location).toLowerCase();
    const candCity = candidate.location.toLowerCase().split(',')[0].trim();
    if (locLow.includes('remote') || locLow.includes('worldwide') || locLow.includes('anywhere') || (candCity && locLow.includes(candCity))) {
      locationBonus = 5;
    }
  }

  // 5. Custom Freeform Preferences Adjustment
  let prefDelta = 0;
  let prefStatus = 'Neutral';
  const prefNotes = [];
  const prefs = candidate.parsedPreferences || { excludedTerms: [], positiveTerms: [] };

  const blockedHit = prefs.excludedTerms.find((term) => jobLower.includes(term));
  if (blockedHit) {
    prefDelta -= 25;
    prefStatus = 'Conflict';
    prefNotes.push(`Preference conflict: posting mentions excluded term "${blockedHit}".`);
  }
  if (prefs.preferRemote && /remote|work from home|worldwide/i.test(`${job.location || ''} ${title} ${jdText.slice(0, 400)}`)) {
    prefDelta += 6;
    prefStatus = prefStatus === 'Conflict' ? 'Conflict' : 'Matched';
    prefNotes.push('Matches preference: Remote friendly.');
  }
  if (prefs.preferGovt && job.sourceType === 'government') {
    prefDelta += 6;
    prefStatus = prefStatus === 'Conflict' ? 'Conflict' : 'Matched';
    prefNotes.push('Matches preference: Government / PSU notification.');
  }
  const posHits = prefs.positiveTerms.filter((t) => t.length >= 3 && jobLower.includes(t));
  if (posHits.length > 0 && !blockedHit) {
    prefDelta += Math.min(8, posHits.length * 3);
    prefStatus = 'Matched';
    prefNotes.push(`Matches preferences: ${posHits.slice(0, 4).join(', ')}.`);
  }

  // Weighted composite fit score
  const rawScore = Math.round(
    skillScore * 0.5 + roleScore * 0.2 + expScore * 0.15 + qualScore * 0.15 + locationBonus + prefDelta
  );
  const fitScore = Math.max(0, Math.min(100, rawScore));

  let fitTier = 'Bad Fit';
  let likelihood = 'Low';
  const hasCoreMatch = skillScore >= 50 && roleScore >= 40;
  if (!hardQualBlocker && !blockedHit && hasCoreMatch && fitScore >= 70 && expStatus !== 'Under-experienced') {
    fitTier = 'Great Fit';
    likelihood = 'High';
  } else if (!hardQualBlocker && fitScore >= 45 && (skillScore >= 30 || roleScore >= 45)) {
    fitTier = 'Okay Fit';
    likelihood = 'Medium';
  }

  const fitReasons = [];
  if (matchedSkills.length) fitReasons.push(`Matched skills: ${matchedSkills.slice(0, 6).join(', ')}`);
  else if (matchedDomainTokens.length) fitReasons.push(`Matched domain terms: ${matchedDomainTokens.slice(0, 5).join(', ')}`);
  if (missingSkills.length) fitReasons.push(`Missing skills: ${missingSkills.slice(0, 5).join(', ')}`);
  fitReasons.push(qualReason);
  if (reqExp) fitReasons.push(expReason);
  fitReasons.push(...prefNotes);

  const mlFeatures = {
    skillOverlapRatio: Number((skillScore / 100).toFixed(3)),
    domainOverlapCount: matchedDomainTokens.length,
    roleMatchScore: Number((roleScore / 100).toFixed(3)),
    expMatchScore: Number((expScore / 100).toFixed(3)),
    qualMatchScore: Number((qualScore / 100).toFixed(3)),
    prefDelta,
    isGovt: job.sourceType === 'government' ? 1 : 0,
    heuristicFitScore: fitScore,
  };

  return {
    ...job,
    fitScore,
    fitTier,
    likelihood,
    matchedSkills,
    missingSkills,
    matchedDomainTerms: matchedDomainTokens.slice(0, 10),
    qualificationMatch: { status: qualStatus, required: reqQual.keys, disciplines: reqQual.disciplines, reason: qualReason },
    experienceMatch: { status: expStatus, required: reqExp?.label || 'Not specified', reason: expReason },
    preferenceMatch: { status: prefStatus, delta: prefDelta, notes: prefNotes },
    mlFeatures,
    fitReasons,
  };
}

export function rankDiscoveredJobs(jobs, candidate) {
  const scored = jobs.map((j) => scoreJobAgainstCandidate(j, candidate));
  const tierWeight = { 'Great Fit': 3, 'Okay Fit': 2, 'Bad Fit': 1 };
  scored.sort((a, b) => {
    const tDiff = (tierWeight[b.fitTier] || 0) - (tierWeight[a.fitTier] || 0);
    if (tDiff !== 0) return tDiff;
    return b.fitScore - a.fitScore;
  });
  return scored;
}
