/**
 * Anti-AI-Slop Linter & Truthfulness Verifier.
 * Flags robotic LLM buzzwords, inflated corporate filler, and ungrounded numbers/claims.
 */

export const AI_SLOP_PHRASES = [
  'delve',
  'delved',
  'tapestry',
  'spearheaded',
  'spearhead',
  'synergized',
  'synergy',
  'revolutionized',
  'game-changing',
  'game changer',
  'cutting-edge',
  'state-of-the-art',
  'best-in-class',
  'world-class',
  'leveraged',
  'leverage',
  'harnessed',
  'orchestrated',
  'championed',
  'pioneered',
  'empowered',
  'elevated',
  'fostered',
  'transformed',
  'seamlessly',
  'seamless',
  'holistic',
  'robust',
  'dynamic',
  'passionate',
  'results-driven',
  'detail-oriented',
  'self-starter',
  'proven track record',
  'fast-paced environment',
  'think outside the box',
  'value-add',
  'deep dive',
  'paradigm',
  'unlock',
  'skyrocketed',
  'supercharged',
  'meticulously',
  'craftsmanship',
  'testament to',
  'in today\'s rapidly evolving',
];

const WEAK_OPENERS = [
  /^responsible for\b/i,
  /^helped with\b/i,
  /^worked on\b/i,
  /^assisted in\b/i,
  /^tasked with\b/i,
];

/**
 * Extracts numbers/percentages/latency metrics from text for grounding checks.
 */
export function extractMetrics(text) {
  const matches = String(text || '').match(/(?<![a-z0-9])\d+(?:\.\d+)?(?:%|ms|s|x|k|m|b|\+)?(?![a-z0-9%])/gi);
  return new Set((matches || []).map((m) => m.toLowerCase()));
}

/**
 * Audits a tailored resume object against anti-slop rules and the user's real master profile.
 * Returns { passed, slopScore, findings, ungroundedMetrics }.
 */
export function lintTailoredResume(tailoredResume, masterProfile) {
  const findings = [];
  let penalty = 0;

  const summary = tailoredResume.summary || '';
  const allBullets = (tailoredResume.experience || []).flatMap((exp) =>
    (exp.highlights || []).map((b, idx) => ({
      location: `${exp.company} bullet #${idx + 1}`,
      text: b,
    }))
  );

  const textBlocks = [
    { location: 'Summary', text: summary },
    ...allBullets,
    ...(tailoredResume.projects || []).map((p) => ({
      location: `Project: ${p.name}`,
      text: p.description || '',
    })),
  ];

  for (const block of textBlocks) {
    const lower = block.text.toLowerCase();
    for (const phrase of AI_SLOP_PHRASES) {
      const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`(?<![a-z])${escaped}(?![a-z])`, 'i');
      if (re.test(lower)) {
        findings.push({
          severity: 'error',
          location: block.location,
          rule: 'ai-slop-phrase',
          message: `Avoid AI-slop phrase "${phrase}" — replace with plain, specific engineering language.`,
        });
        penalty += 15;
      }
    }

    for (const opener of WEAK_OPENERS) {
      if (opener.test(block.text.trim())) {
        findings.push({
          severity: 'warn',
          location: block.location,
          rule: 'weak-opener',
          message: `Starts with passive filler ("${block.text.slice(0, 24)}..."). Use a concrete verb like Built, Reduced, Migrated, Fixed, Designed.`,
        });
        penalty += 5;
      }
    }

    // Flag bloated bullet length (> 210 chars usually reads like AI prose)
    if (block.location !== 'Summary' && block.text.length > 210) {
      findings.push({
        severity: 'warn',
        location: block.location,
        rule: 'bullet-too-long',
        message: `Bullet is ${block.text.length} chars; tighten under 185 chars so recruiters can scan it in 2 seconds.`,
      });
      penalty += 5;
    }

    // Flag em-dash overuse (classic LLM tic)
    const emDashes = (block.text.match(/—/g) || []).length;
    if (emDashes > 0) {
      findings.push({
        severity: 'warn',
        location: block.location,
        rule: 'em-dash-tic',
        message: 'Contains em-dash ("—"), a common AI-writing tell. Use a comma, period, or direct clause.',
      });
      penalty += 4 * emDashes;
    }
  }

  // Truthfulness / Grounding Check: ensure metrics in tailored resume exist in masterProfile
  const masterCorpus = JSON.stringify(masterProfile);
  const masterMetrics = extractMetrics(masterCorpus);
  const tailoredCorpus = [
    summary,
    ...allBullets.map((b) => b.text),
    ...(tailoredResume.projects || []).map((p) => p.description || ''),
  ].join('\n');
  const tailoredMetrics = extractMetrics(tailoredCorpus);

  const ungroundedMetrics = [];
  for (const metric of tailoredMetrics) {
    // Allow small structural counts if not in master? No, be strict on metrics with units or >= 10
    const isLikelyMetric = /[%msxkmb+]$/i.test(metric) || Number(metric) >= 10;
    if (isLikelyMetric && !masterMetrics.has(metric)) {
      ungroundedMetrics.push(metric);
      findings.push({
        severity: 'error',
        location: 'Truthfulness check',
        rule: 'ungrounded-metric',
        message: `Metric "${metric}" does not appear in your master profile. Never invent numbers.`,
      });
      penalty += 20;
    }
  }

  const slopScore = Math.min(100, penalty);
  const hasErrors = findings.some((f) => f.severity === 'error');
  return {
    passed: !hasErrors && slopScore <= 15,
    slopScore,
    findings,
    ungroundedMetrics,
  };
}
