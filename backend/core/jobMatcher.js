/**
 * Universal multi-domain & government job matching engine.
 * Works across ANY field (tech, finance, healthcare, design, marketing, engineering, operations, govt)
 * using uploaded resumes OR manually entered skills, experience, and qualifications.
 */

import { analyzeAtsMatch, flattenProfileText, normalizeTerm } from './ats.js';
import { buildCandidateRagVectorIndex, scoreJobRagSimilarity } from './rag.js';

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
  'design', 'system', 'systems', 'product', 'products', 'digital', 'creative', 'web', 'app', 'apps',
  'mobile', 'visual', 'media', 'content', 'client', 'clients', 'project', 'projects', 'build', 'create',
  'develop', 'development', 'strategy', 'solutions', 'solution', 'service', 'services', 'management',
  'manager', 'lead', 'senior', 'junior', 'staff', 'associate', 'specialist', 'engineer', 'developer',
]);

const FIELD_TAXONOMY = [
  {
    id: 'software_engineering',
    label: 'Software & Web/Mobile Engineering',
    titlePatterns: [
      /\b(?:software|full[- ]?stack|front[- ]?end|back[- ]?end|web|mobile|ios|android|react|node|devops|sre|platform|cloud|qa|automation|sde|programmer|coder)\b/i,
    ],
    skillPatterns: [
      /\b(?:javascript|typescript|react|react native|next\.?js|node\.?js|express|mern|mean|python|java|golang|docker|kubernetes|postgresql|mongodb|redis|graphql|rest api|git|ci\/cd|microservices)\b/i,
    ],
    inferredRoles: ['Software Developer', 'Full Stack Developer', 'Frontend Developer', 'Backend Developer'],
  },
  {
    id: 'data_ai',
    label: 'Data Science & AI/ML',
    titlePatterns: [/\b(?:data scientist|data analyst|machine learning|ml engineer|ai engineer|data engineer|business intelligence|bi analyst|analytics)\b/i],
    skillPatterns: [/\b(?:pandas|numpy|scikit|tensorflow|pytorch|spark|tableau|power bi|airflow|snowflake|dbt|llm|nlp|computer vision)\b/i],
    inferredRoles: ['Data Analyst', 'Data Scientist', 'ML Engineer'],
  },
  {
    id: 'graphic_creative_design',
    label: 'Graphic & Creative Design',
    titlePatterns: [/\b(?:graphic design(?:er)?|visual design(?:er)?|brand design(?:er)?|illustrator|video editor|motion design(?:er)?|animator|art director|3d artist|multimedia)\b/i],
    skillPatterns: [/\b(?:photoshop|adobe illustrator|indesign|after effects|premiere pro|coreldraw|canva|typography|print design|brand identity|motion graphics)\b/i],
    inferredRoles: ['Graphic Designer', 'Visual Designer'],
  },
  {
    id: 'product_uiux',
    label: 'UI/UX & Product Design',
    titlePatterns: [/\b(?:ui\/ux|ux design(?:er)?|ui design(?:er)?|product design(?:er)?|ux researcher|product manager)\b/i],
    skillPatterns: [/\b(?:figma|sketch|wireframing|prototyping|user research|usability testing|design systems|adobe xd)\b/i],
    inferredRoles: ['UI/UX Designer', 'Product Designer'],
  },
  {
    id: 'marketing_content',
    label: 'Marketing, Writing & Content',
    titlePatterns: [/\b(?:marketing|seo|sem|(?:content|copy|technical|freelance)?\s*writer|copywriter|editor|journalist|social media|growth marketer|brand manager|email marketing|communications|interpreter|translator)\b/i],
    skillPatterns: [/\b(?:google ads|meta ads|facebook ads|hubspot|mailchimp|semrush|ahrefs|copywriting|content strategy|seo|translation|editing)\b/i],
    inferredRoles: ['Digital Marketer', 'Content Writer'],
  },
  {
    id: 'sales_bd',
    label: 'Sales & Business Development',
    titlePatterns: [/\b(?:sales|account executive|business development|bdr|sdr|relationship manager|inside sales|revenue)\b/i],
    skillPatterns: [/\b(?:salesforce|cold calling|lead generation|pipeline management|quota|b2b sales|account management)\b/i],
    inferredRoles: ['Sales Executive', 'Business Development'],
  },
  {
    id: 'finance_accounting',
    label: 'Finance & Accounting',
    titlePatterns: [/\b(?:accountant|chartered accountant|auditor|tax|financial analyst|finance|bookkeeper|accounts officer)\b/i],
    skillPatterns: [/\b(?:tally|gst|gaap|ifrs|auditing|taxation|bookkeeping|balance sheet|quickbooks|sap fico)\b/i],
    inferredRoles: ['Accountant', 'Financial Analyst'],
  },
  {
    id: 'hr_recruiting',
    label: 'HR & Talent Acquisition',
    titlePatterns: [/\b(?:recruiter|talent acquisition|human resources|\bhr\b|people operations|hrbp)\b/i],
    skillPatterns: [/\b(?:talent sourcing|payroll|employee relations|onboarding|hris|workday hcm)\b/i],
    inferredRoles: ['Recruiter', 'HR Executive'],
  },
  {
    id: 'healthcare_medical',
    label: 'Healthcare & Medical',
    titlePatterns: [/\b(?:doctor|physician|nurse|staff nurse|pharmacist|medical officer|dentist|physiotherapist|clinical)\b/i],
    skillPatterns: [/\b(?:mbbs|nursing|patient care|pharmacology|icu|clinical trials|bds|b\.?pharm)\b/i],
    inferredRoles: ['Medical Officer', 'Healthcare Specialist'],
  },
  {
    id: 'core_engineering',
    label: 'Electronics / Electrical / Mechanical / Civil Engineering',
    titlePatterns: [/\b(?:electronics|electrical|mechanical|civil|embedded|vlsi|firmware|hardware|instrumentation|telecom|junior engineer)\b/i],
    skillPatterns: [/\b(?:autocad|solidworks|matlab|pcb|vhdl|verilog|plc|scada|embedded c|microcontroller|circuit|ece|electronics)\b/i],
    inferredRoles: ['Electronics Engineer', 'Embedded Engineer'],
  },
  {
    id: 'teaching_education',
    label: 'Teaching & Education',
    titlePatterns: [/\b(?:teacher|professor|lecturer|assistant professor|tutor|instructor|faculty|pgt|tgt|prt)\b/i],
    skillPatterns: [/\b(?:curriculum|pedagogy|ctet|b\.?ed|lesson planning|classroom)\b/i],
    inferredRoles: ['Teacher', 'Lecturer'],
  },
  {
    id: 'legal',
    label: 'Legal & Compliance',
    titlePatterns: [/\b(?:lawyer|advocate|legal counsel|paralegal|law officer|compliance officer)\b/i],
    skillPatterns: [/\b(?:llb|litigation|contract drafting|corporate law|arbitration)\b/i],
    inferredRoles: ['Legal Counsel', 'Law Officer'],
  },
  {
    id: 'operations_support',
    label: 'Customer Support & Operations',
    titlePatterns: [/\b(?:customer support|customer success|technical support|operations|supply chain|logistics|procurement|clerk|assistant)\b/i],
    skillPatterns: [/\b(?:zendesk|intercom|inventory|supply chain|logistics|procurement|sla)\b/i],
    inferredRoles: ['Operations Executive', 'Customer Support'],
  },
];

const COUNTRY_PROFILES = [
  {
    id: 'india',
    label: 'India',
    patterns: [/\bindia\b/i, /\bmumbai\b/i, /\bbangalore\b/i, /\bbengaluru\b/i, /\bpune\b/i, /\bdelhi\b/i, /\bhyderabad\b/i, /\bchennai\b/i, /\bkolkata\b/i, /\bnoida\b/i, /\bgurgaon\b/i, /\bgurugram\b/i, /\bahmedabad\b/i, /\+91\b/, /\blpa\b/i, /\binr\b/i],
  },
  {
    id: 'usa',
    label: 'United States',
    patterns: [/\busa\b/i, /\bu\.s\.a?\b/i, /\bunited states\b/i, /\bsan francisco\b/i, /\bnew york\b/i, /\baustin, tx\b/i, /\bseattle, wa\b/i],
  },
  {
    id: 'uk',
    label: 'United Kingdom',
    patterns: [/\bunited kingdom\b/i, /\blondon\b/i, /\bmanchester\b/i, /\buk\b/i],
  },
  {
    id: 'canada',
    label: 'Canada',
    patterns: [/\bcanada\b/i, /\btoronto\b/i, /\bvancouver\b/i, /\bmontreal\b/i],
  },
  {
    id: 'germany',
    label: 'Germany',
    patterns: [/\bgermany\b/i, /\bberlin\b/i, /\bmunich\b/i, /\bhamburg\b/i],
  },
];

const FOREIGN_REGION_TOKENS = [
  { id: 'usa', label: 'USA / North America', patterns: [/\busa\b/i, /\bu\.s\.\b/i, /\bunited states\b/i, /\bnorth america\b/i, /\bamericas\b/i, /\bus only\b/i, /\bus timezones?\b/i] },
  { id: 'uk', label: 'UK', patterns: [/\buk\b/i, /\bunited kingdom\b/i, /\blondon\b/i] },
  { id: 'europe', label: 'Europe / EMEA', patterns: [/\beurope\b/i, /\bemea\b/i, /\beu only\b/i, /\beea\b/i, /\bgermany\b/i, /\bberlin\b/i, /\bmunich\b/i, /\bpoland\b/i, /\baustria\b/i, /\bspain\b/i, /\bportugal\b/i, /\bfrance\b/i, /\bnetherlands\b/i, /\bitaly\b/i] },
  { id: 'canada', label: 'Canada', patterns: [/\bcanada\b/i, /\btoronto\b/i, /\bvancouver\b/i] },
  { id: 'latam', label: 'LATAM', patterns: [/\blatam\b/i, /\bbrazil\b/i, /\bmexico\b/i, /\bargentina\b/i, /\bcolombia\b/i] },
  { id: 'philippines', label: 'Philippines', patterns: [/\bphilippines\b/i] },
  { id: 'australia', label: 'Australia / NZ', patterns: [/\baustralia\b/i, /\bnew zealand\b/i, /\bsydney\b/i, /\bmelbourne\b/i] },
];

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
  const yrUnit = '(?:years?|yrs?)';
  const fresherRe = new RegExp(`\\bfresher\\b|\\bentry[- ]level\\b|\\b0\\s*(?:to|-|–)\\s*[12]\\s*${yrUnit}\\b`, 'i');
  if (fresherRe.test(str)) {
    const range = str.match(new RegExp(`\\b(\\d{1,2})\\s*(?:to|-|–)\\s*(\\d{1,2})\\s*\\+?\\s*${yrUnit}\\b`, 'i'));
    if (range) return { min: Number(range[1]), max: Number(range[2]), label: `${range[1]}-${range[2]} yrs` };
    return { min: 0, max: 1, label: 'Fresher / 0-1 yrs' };
  }
  const rangeMatch = str.match(
    new RegExp(`\\b(\\d{1,2})\\s*(?:to|-|–)\\s*(\\d{1,2})\\s*\\+?\\s*${yrUnit}(?:\\s+of\\s+(?:relevant|hands-on|industry|work|professional)?\\s*experience)?\\b`, 'i')
  );
  if (rangeMatch) {
    return { min: Number(rangeMatch[1]), max: Number(rangeMatch[2]), label: `${rangeMatch[1]}-${rangeMatch[2]} yrs` };
  }
  const expPrefixMatch = str.match(
    new RegExp(`\\bexperience(?:\\s+required)?\\s*[:\\-–]\\s*(\\d{1,2})(?:\\s*(?:to|-|–)\\s*(\\d{1,2}))?\\s*\\+?\\s*${yrUnit}\\b`, 'i')
  );
  if (expPrefixMatch) {
    const min = Number(expPrefixMatch[1]);
    const max = expPrefixMatch[2] ? Number(expPrefixMatch[2]) : null;
    return { min, max, label: max ? `${min}-${max} yrs` : `${min}+ yrs` };
  }
  const minMatch = str.match(
    new RegExp(`\\b(\\d{1,2})\\s*\\+\\s*${yrUnit}\\b|\\b(?:at\\s*least|minimum|min\\.?)\\s+(\\d{1,2})\\s*\\+?\\s*${yrUnit}\\b`, 'i')
  );
  if (minMatch) {
    const min = Number(minMatch[1] || minMatch[2]);
    return { min, max: null, label: `${min}+ yrs` };
  }
  const plainMatch = str.match(
    new RegExp(`\\b(\\d{1,2})\\s+${yrUnit}\\s+(?:of\\s+)?(?:relevant|hands-on|industry|work|professional|development|engineering)?\\s*experience\\b`, 'i')
  );
  if (plainMatch) {
    const min = Number(plainMatch[1]);
    return { min, max: null, label: `${min}+ yrs` };
  }
  return null;
}

const MONTH_MAP = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, sept: 8, oct: 9, nov: 10, dec: 11,
};

function parseMonthYear(raw, isEnd = false) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (isEnd && /present|current|now|till date/i.test(s)) {
    const now = new Date();
    return { year: now.getFullYear(), month: now.getMonth() };
  }
  const yearMatch = s.match(/\b(19|20)\d{2}\b/);
  if (!yearMatch) return null;
  const year = Number(yearMatch[0]);
  const monMatch = s.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\b/i);
  const month = monMatch ? MONTH_MAP[monMatch[1].toLowerCase().slice(0, 4)] ?? MONTH_MAP[monMatch[1].toLowerCase().slice(0, 3)] ?? 0 : (isEnd ? 11 : 0);
  return { year, month };
}

function estimateYearsFromProfile(profile) {
  let totalMonths = 0;
  for (const exp of profile?.experience || []) {
    const start = parseMonthYear(exp.startDate, false);
    if (!start) continue;
    const end = parseMonthYear(exp.endDate, true) || start;
    const months = Math.max(3, (end.year - start.year) * 12 + (end.month - start.month) + 1);
    totalMonths += months;
  }
  if (totalMonths > 0) return Math.round((totalMonths / 12) * 10) / 10;

  const text = `${profile?.basics?.summary || ''} ${profile?.rawResumeText || ''}`;
  const yrMatch = text.match(/\b(\d{1,2}(?:\.\d)?)\s*\+?\s*(?:years?|yrs?)\s+(?:of\s+)?(?:relevant\s+|work\s+|industry\s+)?experience\b/i);
  if (yrMatch) return Number(yrMatch[1]);
  const moMatch = text.match(/\b(\d{1,2})\s*\+?\s*months?\s+(?:of\s+)?(?:relevant\s+|internship\s+|work\s+)?experience\b/i);
  if (moMatch) return Math.round((Number(moMatch[1]) / 12) * 10) / 10;
  return null;
}

export function inferCandidateCountry({ location = '', freeformPreferences = '', profile = null } = {}) {
  const combined = [
    location,
    profile?.basics?.location,
    freeformPreferences,
    profile?.basics?.phone,
    ...(profile?.education || []).map((e) => `${e.degree || ''} ${e.institution || ''}`),
    (profile?.rawResumeText || '').slice(0, 1500),
  ]
    .filter(Boolean)
    .join('\n');

  for (const country of COUNTRY_PROFILES) {
    if (country.patterns.some((re) => re.test(combined))) {
      return { id: country.id, label: country.label };
    }
  }
  return null;
}

export function inferCandidateFields({ profile = null, targetRoles = [], skills = [], corpusText = '' } = {}) {
  const titleSources = [
    ...targetRoles,
    ...(profile?.basics?.targetTitles || []),
    ...(profile?.experience || []).map((e) => e.title).filter((t) => t && !/^experience$/i.test(t)),
  ].join(' ');
  const summaryAndProjects = [
    profile?.basics?.summary || '',
    ...(profile?.projects || []).map((p) => `${p.name || ''} ${(p.tech || []).join(' ')} ${p.description || ''}`),
    ...(profile?.experience || []).flatMap((e) => e.highlights || []),
  ].join(' ');
  const skillAndEdSources = [
    skills.join(' '),
    ...(profile?.education || []).map((e) => `${e.degree || ''} ${e.institution || ''}`),
    corpusText.slice(0, 4000),
  ].join(' ');

  const scores = [];
  for (const field of FIELD_TAXONOMY) {
    let score = 0;
    for (const re of field.titlePatterns) {
      if (re.test(titleSources)) score += 6;
      if (re.test(summaryAndProjects)) score += 3;
    }
    for (const re of field.skillPatterns) {
      if (re.test(skillAndEdSources)) score += 3;
      if (re.test(summaryAndProjects)) score += 2;
    }
    if (score > 0) {
      scores.push({ id: field.id, label: field.label, score, inferredRoles: field.inferredRoles });
    }
  }

  scores.sort((a, b) => b.score - a.score);
  const topScore = scores[0]?.score || 0;
  // Keep fields that are genuinely supported by the resume (at least 3 points and >= 40% of top field score)
  const active = scores.filter((s) => s.score >= 3 && s.score >= topScore * 0.35);

  return {
    primaryField: active[0] || null,
    activeFields: new Set(active.map((a) => a.id)),
    activeFieldLabels: active.map((a) => a.label),
    inferredRoles: active.flatMap((a) => a.inferredRoles).slice(0, 6),
  };
}

export function detectJobField(job) {
  const title = String(job.title || '');
  const catAndTags = [job.category || '', ...(Array.isArray(job.tags) ? job.tags : [])].join(' ');
  const snippet = String(job.jdText || job.summary || '').slice(0, 600);

  let best = null;
  for (const field of FIELD_TAXONOMY) {
    let score = 0;
    for (const re of field.titlePatterns) {
      if (re.test(title)) score += 6;
      else if (re.test(catAndTags)) score += 3;
    }
    for (const re of field.skillPatterns) {
      if (re.test(`${title} ${catAndTags}`)) score += 2;
      else if (re.test(snippet)) score += 1;
    }
    if (score >= 3 && (!best || score > best.score)) {
      best = { id: field.id, label: field.label, score };
    }
  }
  return best;
}

export function checkLocationCompatibility(job, candidate) {
  const candCountry = candidate.country;
  const locText = String(job.location || '').trim();
  const title = String(job.title || '');
  const jdSnippet = String(job.jdText || job.summary || '').slice(0, 2500);
  const combinedText = `${title}\n${locText}\n${jdSnippet}`;

  // Hard work-authorization / residency phrases in JD or title
  const usOnlyText =
    /\b(?:us|u\.s\.|usa|united states)\s*(?:only|based|residents?|citizens?|work authorization|work permit)\b/i.test(combinedText) ||
    /\b(?:must be (?:located|residing|based) in (?:the )?(?:us|usa|united states)|authorized to work in (?:the )?(?:us|usa|united states)|us citizenship required|w2 only|c2c only|north america only|americas only)\b/i.test(
      combinedText
    );
  const ukEuOnlyText = /\b(?:uk only|united kingdom only|eu only|europe only|emea only|canada only|australia only|eea only|must have (?:eu|uk|us) work)\b/i.test(
    combinedText
  );

  if (candCountry) {
    if (candCountry.id !== 'usa' && usOnlyText && !/\bindia\b/i.test(locText)) {
      return {
        status: 'Mismatch',
        isCompatible: false,
        bonus: 0,
        reason: `Location/work-authorization restricted to USA (incompatible with ${candCountry.label}).`,
      };
    }
    if (candCountry.id === 'india' && ukEuOnlyText && !/\bindia\b/i.test(locText)) {
      return {
        status: 'Mismatch',
        isCompatible: false,
        bonus: 0,
        reason: `Location restricted outside ${candCountry.label} (${locText || 'regional restriction'}).`,
      };
    }
  }

  const locLow = locText.toLowerCase();
  if (!locLow) {
    return { status: 'Open', isCompatible: true, bonus: 0, reason: 'Location open or not restricted.' };
  }

  // Check explicit candidate country/city match first
  if (candCountry) {
    const countryProfile = COUNTRY_PROFILES.find((c) => c.id === candCountry.id);
    if (countryProfile?.patterns.some((re) => re.test(locText))) {
      return { status: 'Matched', isCompatible: true, bonus: 6, reason: `Matches your location (${candCountry.label}).` };
    }
  }
  if (candidate.location) {
    const candCity = candidate.location.toLowerCase().split(',')[0].trim();
    if (candCity && locLow.includes(candCity)) {
      return { status: 'Matched', isCompatible: true, bonus: 6, reason: `Matches preferred location (${candidate.location}).` };
    }
  }

  if (/\b(?:worldwide|anywhere|global|all locations|work from anywhere)\b/i.test(locText)) {
    return { status: 'Matched', isCompatible: true, bonus: 4, reason: 'Open worldwide / remote anywhere.' };
  }

  if (candCountry?.id === 'india' && /\b(?:apac|asia)\b/i.test(locText) && !/\b(?:philippines|hong kong|japan|singapore only)\b/i.test(locText)) {
    return { status: 'Matched', isCompatible: true, bonus: 4, reason: `Open to APAC (${locText}).` };
  }

  // If job.location specifies a foreign country/region/US state (and NOT worldwide/India)
  if (candCountry) {
    const isUsState = /,\s*(?:AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY)\b/.test(
      locText
    );
    if (candCountry.id !== 'usa' && isUsState) {
      return {
        status: 'Mismatch',
        isCompatible: false,
        bonus: 0,
        reason: `Location restricted to US (${locText}), not open for ${candCountry.label}.`,
      };
    }

    for (const region of FOREIGN_REGION_TOKENS) {
      if (region.id === candCountry.id) continue;
      if (region.patterns.some((re) => re.test(locText))) {
        return {
          status: 'Mismatch',
          isCompatible: false,
          bonus: 0,
          reason: `Location restricted to ${locText} (outside ${candCountry.label}).`,
        };
      }
    }
  }

  if (/\bremote\b/i.test(locText)) {
    return { status: 'Open', isCompatible: true, bonus: 2, reason: 'Listed as Remote without country lock.' };
  }

  return { status: 'Open', isCompatible: true, bonus: 0, reason: `Location: ${locText}` };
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
  const country = inferCandidateCountry({ location, freeformPreferences, profile: base });
  const fieldProfile = inferCandidateFields({
    profile: mergedProfile,
    targetRoles,
    skills: allSkills,
    corpusText,
  });
  const effectiveTargetRoles = targetRoles.length ? targetRoles : fieldProfile.inferredRoles;
  const ragChunks = buildCandidateRagVectorIndex({
    profile: mergedProfile,
    skills: allSkills,
    targetRoles: effectiveTargetRoles,
    freeformPreferences,
  });

  return {
    profile: mergedProfile,
    skills: allSkills,
    targetRoles: effectiveTargetRoles,
    explicitTargetRoles: targetRoles,
    qualifications,
    manualQualifications,
    yearsExperience: Number.isFinite(yearsExperience) ? yearsExperience : null,
    location,
    country,
    fieldProfile,
    freeformPreferences,
    parsedPreferences,
    corpusLower,
    domainTokens,
    ragChunks,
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
    if (job.sourceType !== 'government' && candidateSkillHits.length === 0) {
      skillScore = Math.min(skillScore, 35);
    }
  }

  // 2. Role / Field Alignment (0-100) — considers ALL resume fields, titles, projects, and education
  let roleScore = 50;
  let fieldStatus = 'Open';
  let fieldReason = '';
  let hardFieldBlocker = false;
  const titleAndCat = `${title} ${category}`.toLowerCase();
  const jobField = detectJobField(job);
  const candFields = candidate.fieldProfile?.activeFields || new Set();

  if (jobField && candFields.size > 0) {
    if (candFields.has(jobField.id)) {
      fieldStatus = 'Matched';
      fieldReason = `Matches your field (${jobField.label}).`;
    } else {
      fieldStatus = 'Mismatch';
      hardFieldBlocker = true;
      roleScore = 10;
      fieldReason = `Field mismatch: role is in ${jobField.label}, while your resume covers ${(candidate.fieldProfile?.activeFieldLabels || []).join(', ')}.`;
    }
  }

  if (!hardFieldBlocker) {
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
      roleScore =
        roleHits.length > 0
          ? Math.min(100, 72 + roleHits.length * 14)
          : fieldStatus === 'Matched'
            ? 68
            : partialBodyHits
              ? 42
              : 20;
    } else if (fieldStatus === 'Matched') {
      roleScore = 78;
    } else if (matchedDomainTokens.some((t) => titleAndCat.includes(t))) {
      roleScore = 65;
    }
  }

  // 3. Experience Compatibility (0-100) — strict gate so 3-5 yr roles are not shown as Great Fit to 1 yr candidates
  let reqExp = extractExperienceRange(fullJobText);
  if (!reqExp && /\b(?:director|vp|vice president|principal|head of|chief|architect)\b/i.test(title)) {
    reqExp = { min: 7, max: null, label: 'Leadership (7+ yrs inferred)' };
  } else if (!reqExp && /\b(?:senior|sr\.?|staff|lead)\b/i.test(title)) {
    reqExp = { min: 5, max: null, label: 'Senior (5+ yrs inferred)' };
  } else if (!reqExp && /\b(?:mid[- ]?level|mid[- ]?senior)\b/i.test(title)) {
    reqExp = { min: 3, max: null, label: 'Mid-level (3+ yrs inferred)' };
  }
  let expStatus = 'Not Specified';
  let expScore = 75;
  let expReason = 'Experience level not explicitly restricted in listing.';
  let hardExpBlocker = false;
  let expSlightGap = false;

  if (reqExp) {
    if (candidate.yearsExperience === null) {
      expStatus = 'Check Required';
      expScore = reqExp.min >= 3 ? 45 : 65;
      if (reqExp.min >= 3) expSlightGap = true;
      expReason = `Requires ${reqExp.label} (add your years of experience for exact check).`;
    } else if (candidate.yearsExperience + 0.5 >= reqExp.min && (reqExp.max === null || candidate.yearsExperience <= reqExp.max + 3)) {
      expStatus = 'Matched';
      expScore = 100;
      expReason = `Your ~${candidate.yearsExperience} yrs fits requirement (${reqExp.label}).`;
    } else if (candidate.yearsExperience + 0.5 < reqExp.min) {
      const gap = Math.round((reqExp.min - candidate.yearsExperience) * 10) / 10;
      expStatus = 'Under-experienced';
      if (gap >= 2) {
        hardExpBlocker = true;
        expScore = 5;
        expReason = `Experience gap: requires ${reqExp.label}, while you have ~${candidate.yearsExperience} yrs (${gap} yrs short).`;
      } else {
        expSlightGap = true;
        expScore = 40;
        expReason = `Stretch role: requires ${reqExp.label}; you have ~${candidate.yearsExperience} yrs (${gap} yrs short).`;
      }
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

  // 5. Location & Country Eligibility Check
  const locationCheck = checkLocationCompatibility(job, candidate);
  const locationBonus = locationCheck.bonus || 0;
  const hardLocationBlocker = !locationCheck.isCompatible;

  // 6. Custom Freeform Preferences Adjustment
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

  // 7. RAG Semantic Vector Similarity (chunked resume vs job posting)
  const ragMatch = scoreJobRagSimilarity(job, candidate.ragChunks || []);

  // Weighted composite fit score
  let rawScore = Math.round(
    skillScore * 0.46 +
      roleScore * 0.18 +
      expScore * 0.15 +
      qualScore * 0.13 +
      ragMatch.ragScore * 0.08 +
      locationBonus +
      prefDelta
  );
  if (hardLocationBlocker) rawScore = Math.min(rawScore - 35, 30);
  if (hardFieldBlocker) rawScore = Math.min(rawScore - 25, 35);
  if (hardExpBlocker) rawScore = Math.min(rawScore - 25, 42);
  else if (expSlightGap) rawScore = Math.min(rawScore - 8, 68);
  const fitScore = Math.max(0, Math.min(100, rawScore));

  let fitTier = 'Bad Fit';
  let likelihood = 'Low';
  const hasCoreMatch = skillScore >= 50 && roleScore >= 40;
  if (
    !hardLocationBlocker &&
    !hardFieldBlocker &&
    !hardQualBlocker &&
    !hardExpBlocker &&
    !expSlightGap &&
    !blockedHit &&
    hasCoreMatch &&
    fitScore >= 70 &&
    expStatus !== 'Under-experienced'
  ) {
    fitTier = 'Great Fit';
    likelihood = 'High';
  } else if (
    !hardLocationBlocker &&
    !hardFieldBlocker &&
    !hardQualBlocker &&
    !hardExpBlocker &&
    fitScore >= 45 &&
    (skillScore >= 30 || roleScore >= 45)
  ) {
    fitTier = 'Okay Fit';
    likelihood = 'Medium';
  }

  const fitReasons = [];
  if (hardLocationBlocker) fitReasons.push(locationCheck.reason);
  if (fieldReason) fitReasons.push(fieldReason);
  if (matchedSkills.length) fitReasons.push(`Matched skills: ${matchedSkills.slice(0, 6).join(', ')}`);
  else if (matchedDomainTokens.length) fitReasons.push(`Matched domain terms: ${matchedDomainTokens.slice(0, 5).join(', ')}`);
  if (missingSkills.length) fitReasons.push(`Missing skills: ${missingSkills.slice(0, 5).join(', ')}`);
  if (ragMatch.topChunks[0] && ragMatch.topChunks[0].similarity >= 0.15) {
    fitReasons.push(`RAG vector match (${ragMatch.ragScore}%): top evidence in ${ragMatch.topChunks[0].section}`);
  }
  fitReasons.push(qualReason);
  if (reqExp) fitReasons.push(expReason);
  if (!hardLocationBlocker && locationCheck.status === 'Matched') fitReasons.push(locationCheck.reason);
  fitReasons.push(...prefNotes);

  const mlFeatures = {
    skillOverlapRatio: Number((skillScore / 100).toFixed(3)),
    domainOverlapCount: matchedDomainTokens.length,
    roleMatchScore: Number((roleScore / 100).toFixed(3)),
    expMatchScore: Number((expScore / 100).toFixed(3)),
    qualMatchScore: Number((qualScore / 100).toFixed(3)),
    ragSimilarity: Number((ragMatch.ragScore / 100).toFixed(3)),
    locationCompatible: locationCheck.isCompatible ? 1 : 0,
    fieldMatched: fieldStatus === 'Mismatch' ? 0 : 1,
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
    locationMatch: locationCheck,
    fieldMatch: { status: fieldStatus, jobField: jobField?.label || 'General', reason: fieldReason },
    preferenceMatch: { status: prefStatus, delta: prefDelta, notes: prefNotes },
    ragMatch: {
      score: ragMatch.ragScore,
      topChunks: ragMatch.topChunks,
    },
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
