/**
 * Deterministic ATS keyword analyzer & profile-to-JD matching engine.
 * Never invents skills; identifies exact matches, synonyms, and true gaps.
 */

const SKILL_ALIASES = new Map([
  ['nodejs', 'Node.js'],
  ['node.js', 'Node.js'],
  ['node', 'Node.js'],
  ['ts', 'TypeScript'],
  ['typescript', 'TypeScript'],
  ['js', 'JavaScript'],
  ['javascript', 'JavaScript'],
  ['postgres', 'PostgreSQL'],
  ['postgresql', 'PostgreSQL'],
  ['reactjs', 'React'],
  ['react.js', 'React'],
  ['react', 'React'],
  ['nextjs', 'Next.js'],
  ['next.js', 'Next.js'],
  ['k8s', 'Kubernetes'],
  ['kubernetes', 'Kubernetes'],
  ['aws', 'AWS'],
  ['amazon web services', 'AWS'],
  ['gcp', 'GCP'],
  ['google cloud', 'GCP'],
  ['ci/cd', 'CI/CD'],
  ['cicd', 'CI/CD'],
  ['graphql', 'GraphQL'],
  ['rest', 'REST APIs'],
  ['rest api', 'REST APIs'],
  ['restful', 'REST APIs'],
  ['rest apis', 'REST APIs'],
  ['docker', 'Docker'],
  ['redis', 'Redis'],
  ['mongodb', 'MongoDB'],
  ['mongo', 'MongoDB'],
  ['python', 'Python'],
  ['go', 'Go'],
  ['golang', 'Go'],
  ['java', 'Java'],
  ['sql', 'SQL'],
  ['terraform', 'Terraform'],
  ['playwright', 'Playwright'],
  ['cypress', 'Cypress'],
  ['jest', 'Jest'],
  ['vitest', 'Vitest'],
  ['express', 'Express'],
  ['fastapi', 'FastAPI'],
  ['django', 'Django'],
  ['kafka', 'Kafka'],
  ['rabbitmq', 'RabbitMQ'],
  ['sqs', 'AWS SQS'],
  ['observability', 'Observability'],
  ['microservices', 'Microservices'],
  ['distributed systems', 'Distributed Systems'],
  ['system design', 'System Design'],
  ['automated testing', 'Automated Testing'],
  ['e2e testing', 'End-to-End Testing'],
  ['end-to-end testing', 'End-to-End Testing'],
  ['github actions', 'GitHub Actions'],
  ['linux', 'Linux'],
  ['git', 'Git'],
]);

const KNOWN_TECH_TERMS = Array.from(new Set(SKILL_ALIASES.keys()));

export function normalizeTerm(term) {
  const clean = String(term || '').trim().toLowerCase();
  return SKILL_ALIASES.get(clean) || String(term || '').trim();
}

export function flattenProfileText(profile) {
  const parts = [
    profile.basics?.summary || '',
    ...(profile.basics?.targetTitles || []),
    ...Object.values(profile.skills || {}).flat(),
    ...(profile.experience || []).flatMap((e) => [e.title, e.company, ...(e.highlights || [])]),
    ...(profile.projects || []).flatMap((p) => [p.name, ...(p.tech || []), p.description]),
    ...(profile.education || []).map((ed) => `${ed.degree} ${ed.institution}`),
  ];
  return parts.filter(Boolean).join('\n');
}

export function extractKnownKeywords(text) {
  const lower = String(text || '').toLowerCase();
  const found = new Map();

  for (const rawTerm of KNOWN_TECH_TERMS) {
    const escaped = rawTerm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Boundary match allowing +, ., /, # inside tech tokens
    const regex = new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, 'i');
    if (regex.test(lower)) {
      const canonical = normalizeTerm(rawTerm);
      found.set(canonical.toLowerCase(), canonical);
    }
  }

  return Array.from(found.values());
}

/**
 * Extracts domain/action phrases from a JD that aren't just single-word tools.
 */
export function extractRolePhrases(jdText) {
  const patterns = [
    /\b(?:api design|schema design|data modeling|query optimization|performance tuning)\b/gi,
    /\b(?:webhook|idempotency|event[- ]driven|message queue|rate limiting|caching)\b/gi,
    /\b(?:authentication|authorization|oauth|rbac|multi[- ]tenant|billing)\b/gi,
    /\b(?:ci\/cd|unit test(?:ing)?|integration test(?:ing)?|code review|incident response)\b/gi,
    /\b(?:frontend|backend|full[- ]stack|onboarding|accessibility|latency|throughput)\b/gi,
  ];
  const matches = new Set();
  for (const re of patterns) {
    for (const m of String(jdText || '').matchAll(re)) {
      matches.add(m[0].toLowerCase());
    }
  }
  return Array.from(matches);
}

/**
 * Computes deterministic ATS coverage between a job description and a profile or resume text.
 */
export function analyzeAtsMatch({ jdText, profile, tailoredText = null, extraRequiredKeywords = [] }) {
  const jdKeywords = new Map();
  for (const kw of [...extractKnownKeywords(jdText), ...extraRequiredKeywords]) {
    const norm = normalizeTerm(kw);
    if (norm) jdKeywords.set(norm.toLowerCase(), norm);
  }

  const jdPhrases = extractRolePhrases(jdText);
  const profileCorpus = flattenProfileText(profile).toLowerCase();
  const profileTokens = new Set(extractKnownKeywords(profileCorpus).map((k) => k.toLowerCase()));

  const targetCorpus = (tailoredText || profileCorpus).toLowerCase();
  const targetTokens = new Set(extractKnownKeywords(targetCorpus).map((k) => k.toLowerCase()));

  const matchedInProfile = [];
  const missingFromProfile = [];
  const matchedInResume = [];
  const missingFromResume = [];

  for (const [key, label] of jdKeywords.entries()) {
    const inProfile = profileTokens.has(key) || profileCorpus.includes(key);
    if (inProfile) matchedInProfile.push(label);
    else missingFromProfile.push(label);

    const inResume = targetTokens.has(key) || targetCorpus.includes(key);
    if (inResume) matchedInResume.push(label);
    else missingFromResume.push(label);
  }

  const matchedPhrases = jdPhrases.filter((p) => targetCorpus.includes(p));
  const missingPhrases = jdPhrases.filter((p) => !targetCorpus.includes(p));

  const totalTerms = jdKeywords.size + jdPhrases.length;
  const hitTerms = matchedInResume.length + matchedPhrases.length;
  const atsScore = totalTerms === 0 ? 100 : Math.round((hitTerms / totalTerms) * 100);

  const profileTotal = jdKeywords.size;
  const fitScore = profileTotal === 0 ? 100 : Math.round((matchedInProfile.length / profileTotal) * 100);

  // Keywords present in the user's real profile that ARE in the JD, so they MUST appear in the tailored resume
  const mustIncludeKeywords = matchedInProfile;
  const droppedFromResume = mustIncludeKeywords.filter(
    (k) => !matchedInResume.some((m) => m.toLowerCase() === k.toLowerCase())
  );

  return {
    atsScore,
    fitScore,
    jdKeywords: Array.from(jdKeywords.values()),
    matchedInProfile,
    missingFromProfile,
    matchedInResume,
    missingFromResume,
    mustIncludeKeywords,
    droppedFromResume,
    matchedPhrases,
    missingPhrases,
  };
}
