import { LlmClient } from '../llm/client.js';
import { analyzeAtsMatch, flattenProfileText } from './ats.js';
import { AI_SLOP_PHRASES, lintTailoredResume } from './antiSlop.js';
import { chunkProfileForRag, embedTextsWithFallback, retrieveRelevantContext } from './rag.js';

const ANTI_SLOP_SYSTEM_PROMPT = `You are a blunt, senior engineering hiring manager and resume editor.
Your job is to tailor a candidate's real resume to a specific job description so it passes ATS keyword filters AND reads like a sharp, grounded human engineer wrote it.

STRICT RULES:
1. TRUTHFULNESS: Never invent companies, job titles, dates, degrees, skills, or numbers/metrics that are not in the candidate's master profile. Only reframe, reorder, and clarify real experience.
2. ATS KEYWORDS: Naturally incorporate the provided "mustIncludeKeywords" (which the candidate truly has) using the exact spelling from the job description.
3. ZERO AI SLOP: Never use words like: ${AI_SLOP_PHRASES.slice(0, 28).join(', ')}. Never use em-dashes ("—"). Never pad bullets with empty adjectives ("robust", "scalable", "dynamic", "passionate", "cutting-edge").
4. BULLET STYLE: [Concrete verb: Built, Reduced, Migrated, Designed, Fixed, Automated, Wrote] + [specific system/tech] + [verifiable result/metric from master profile]. Keep every bullet under 185 characters.
5. Output valid JSON only.`;

/**
 * Uses the LLM to extract structured requirements from a JD, or falls back cleanly.
 */
export async function extractJobRequirements({ jdText, title, company, llm }) {
  try {
    const result = await llm.completeJson({
      system: 'Extract concise hiring requirements from a job description. Output strict JSON.',
      prompt: `Role: ${title}\nCompany: ${company}\n\nJob Description:\n${jdText.slice(0, 7000)}\n\nReturn JSON with exact shape:\n{\n  "roleSummary": "1-sentence summary of what the team needs",\n  "requiredKeywords": ["exact tech/tool/domain keywords from JD"],\n  "preferredKeywords": ["nice-to-have keywords"],\n  "topPriorities": ["top 3 problems this role solves"]\n}`,
      temperature: 0.1,
    });
    return {
      roleSummary: result.roleSummary || '',
      requiredKeywords: Array.isArray(result.requiredKeywords) ? result.requiredKeywords : [],
      preferredKeywords: Array.isArray(result.preferredKeywords) ? result.preferredKeywords : [],
      topPriorities: Array.isArray(result.topPriorities) ? result.topPriorities : [],
    };
  } catch {
    return {
      roleSummary: `${title} at ${company}`,
      requiredKeywords: [],
      preferredKeywords: [],
      topPriorities: [],
    };
  }
}

export function tailoredResumeToText(resume) {
  const parts = [
    resume.basics?.fullName || '',
    resume.summary || '',
    ...Object.values(resume.skills || {}).flat(),
    ...(resume.experience || []).flatMap((e) => [e.title, e.company, ...(e.highlights || [])]),
    ...(resume.projects || []).flatMap((p) => [p.name, ...(p.tech || []), p.description]),
  ];
  return parts.filter(Boolean).join('\n');
}

export function tailoredResumeToMarkdown(resume) {
  const lines = [];
  const b = resume.basics || {};
  lines.push(`# ${b.fullName || 'Candidate'}`);
  const contact = [b.location, b.email, b.phone, b.linkedin, b.github, b.portfolio]
    .filter(Boolean)
    .join(' | ');
  if (contact) lines.push(contact);
  lines.push('');

  if (resume.summary) {
    lines.push('## Summary');
    lines.push(resume.summary);
    lines.push('');
  }

  lines.push('## Skills');
  for (const [group, items] of Object.entries(resume.skills || {})) {
    if (Array.isArray(items) && items.length) {
      lines.push(`- **${formatGroupName(group)}:** ${items.join(', ')}`);
    }
  }
  lines.push('');

  lines.push('## Experience');
  for (const exp of resume.experience || []) {
    lines.push(`### ${exp.title} — ${exp.company} (${exp.startDate} - ${exp.endDate})`);
    if (exp.location) lines.push(`*${exp.location}*`);
    for (const h of exp.highlights || []) {
      lines.push(`- ${h}`);
    }
    lines.push('');
  }

  if (resume.projects?.length) {
    lines.push('## Projects');
    for (const p of resume.projects) {
      lines.push(`- **${p.name}** (${(p.tech || []).join(', ')}): ${p.description}`);
    }
    lines.push('');
  }

  if (resume.education?.length) {
    lines.push('## Education');
    for (const ed of resume.education) {
      lines.push(`- **${ed.degree}**, ${ed.institution} (${ed.graduationDate})`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

function formatGroupName(key) {
  return key.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase()).trim();
}

/**
 * Deterministic fallback tailor when user runs without an LLM (e.g., offline dry-run).
 * Reorders skills so JD-matched skills come first and builds a focused summary.
 */
export function deterministicTailor(profile, atsBaseline, job) {
  const matchedSet = new Set(atsBaseline.matchedInProfile.map((k) => k.toLowerCase()));
  const reorderedSkills = {};
  for (const [cat, list] of Object.entries(profile.skills || {})) {
    const arr = Array.isArray(list) ? [...list] : [];
    arr.sort((a, b) => {
      const aHit = matchedSet.has(a.toLowerCase()) ? 0 : 1;
      const bHit = matchedSet.has(b.toLowerCase()) ? 0 : 1;
      return aHit - bHit;
    });
    reorderedSkills[cat] = arr;
  }

  const topMatched = atsBaseline.matchedInProfile.slice(0, 6).join(', ');
  const summary = topMatched
    ? `${profile.basics?.summary || ''} Relevant stack for ${job.company}: ${topMatched}.`.trim()
    : profile.basics?.summary || '';

  return {
    basics: { ...profile.basics },
    summary,
    skills: reorderedSkills,
    experience: (profile.experience || []).map((e) => ({ ...e, highlights: [...(e.highlights || [])] })),
    projects: (profile.projects || []).map((p) => ({ ...p })),
    education: (profile.education || []).map((ed) => ({ ...ed })),
    coverNote: `Applying for ${job.title} at ${job.company}. My background in ${topMatched || 'production software engineering'} aligns with the core requirements of the role.`,
  };
}

/**
 * Main tailoring pipeline:
 * 1. Extract JD requirements
 * 2. Compute baseline ATS coverage + retrieve top-K RAG evidence chunks from vector store
 * 3. Generate tailored resume via LLM grounded in retrieved RAG chunks (with deterministic fallback)
 * 4. Run Anti-AI-Slop lint + ATS check + up to 2 automatic rewrite passes
 */
export async function tailorResumeForJob({ profile, job, userId = null, llm = new LlmClient(), allowFallback = true }) {
  const jdReq = await extractJobRequirements({
    jdText: job.jdText,
    title: job.title,
    company: job.company,
    llm,
  });

  const baselineAts = analyzeAtsMatch({
    jdText: job.jdText,
    profile,
    tailoredText: flattenProfileText(profile),
    extraRequiredKeywords: jdReq.requiredKeywords,
  });

  // Retrieve top-K semantically relevant resume/project evidence chunks (RAG)
  const ragQueryText = [
    `${job.title || ''} ${job.company || ''}`,
    jdReq.roleSummary,
    ...(jdReq.requiredKeywords || []),
    ...(jdReq.topPriorities || []),
    String(job.jdText || '').slice(0, 3000),
  ]
    .filter(Boolean)
    .join('\n');

  let ragRetrieval = null;
  if (userId) {
    try {
      const dbRet = await retrieveRelevantContext({
        queryText: ragQueryText,
        userId,
        docTypes: ['resume'],
        topK: 6,
        llm,
      });
      if (dbRet.results.length > 0) ragRetrieval = dbRet;
    } catch {
      // Fallback transparently to in-memory chunk embedding below
    }
  }

  if (!ragRetrieval) {
    const profileChunks = chunkProfileForRag(profile);
    const embedded = await embedTextsWithFallback(
      profileChunks.map((c) => c.content),
      { llm }
    );
    const inMemoryChunks = profileChunks.map((c, idx) => ({
      ...c,
      docType: 'resume',
      docId: 'active-profile',
      embeddingProvider: embedded.provider,
      embeddingModel: embedded.model,
      embedding: embedded.vectors[idx] || [],
    }));
    ragRetrieval = await retrieveRelevantContext({
      queryText: ragQueryText,
      chunksOverride: inMemoryChunks,
      topK: 6,
      llm,
    });
  }

  const ragContext = {
    enabled: true,
    provider: ragRetrieval.provider,
    model: ragRetrieval.model,
    usedRemoteEmbeddings: ragRetrieval.usedRemoteEmbeddings,
    totalIndexedChunks: ragRetrieval.totalIndexedChunks,
    retrievedChunks: ragRetrieval.results.map((r) => ({
      section: r.section,
      similarity: r.similarity,
      content: r.content,
      docType: r.docType,
    })),
  };

  let tailored;
  let usedLlm = false;

  try {
    tailored = await llm.completeJson({
      system: ANTI_SLOP_SYSTEM_PROMPT,
      prompt: buildTailorPrompt({ profile, job, jdReq, baselineAts, ragContext }),
      temperature: 0.2,
    });
    usedLlm = true;
  } catch (err) {
    if (!allowFallback) throw err;
    tailored = deterministicTailor(profile, baselineAts, job);
  }

  // Normalize structure to preserve exact basics/education/company/dates from master profile
  tailored = normalizeTailoredStructure(tailored, profile);

  let lint = lintTailoredResume(tailored, profile);
  let finalAts = analyzeAtsMatch({
    jdText: job.jdText,
    profile,
    tailoredText: tailoredResumeToText(tailored),
    extraRequiredKeywords: jdReq.requiredKeywords,
  });

  // Self-critique anti-slop & ATS repair loop (up to 2 passes)
  if (usedLlm) {
    for (let pass = 1; pass <= 2; pass++) {
      const needsFix = !lint.passed || finalAts.droppedFromResume.length > 0;
      if (!needsFix) break;

      const issues = [
        ...lint.findings.map((f) => `[${f.location}] ${f.message}`),
        ...(finalAts.droppedFromResume.length
          ? [`Dropped ATS keywords that candidate actually has: ${finalAts.droppedFromResume.join(', ')}. Include them naturally.`]
          : []),
      ];

      try {
        const revised = await llm.completeJson({
          system: ANTI_SLOP_SYSTEM_PROMPT,
          prompt: `Fix EVERY issue below in this draft tailored resume while staying 100% faithful to the master profile.\n\nISSUES TO FIX:\n- ${issues.join('\n- ')}\n\nMASTER PROFILE:\n${JSON.stringify(profile)}\n\nCURRENT DRAFT:\n${JSON.stringify(tailored)}\n\nReturn the corrected JSON with the exact same keys.`,
          temperature: 0.15,
        });
        tailored = normalizeTailoredStructure(revised, profile);
        lint = lintTailoredResume(tailored, profile);
        finalAts = analyzeAtsMatch({
          jdText: job.jdText,
          profile,
          tailoredText: tailoredResumeToText(tailored),
          extraRequiredKeywords: jdReq.requiredKeywords,
        });
      } catch {
        break;
      }
    }
  }

  return {
    usedLlm,
    jobRequirements: jdReq,
    baselineAts,
    finalAts,
    antiSlop: lint,
    ragContext,
    tailoredResume: tailored,
    coverNote: tailored.coverNote || '',
  };
}

function buildTailorPrompt({ profile, job, jdReq, baselineAts, ragContext }) {
  const retrievedEvidenceBlock = (ragContext?.retrievedChunks || [])
    .map((c, idx) => `[Evidence #${idx + 1} | ${c.section} | sim=${c.similarity}]\n${c.content}`)
    .join('\n\n');

  return `Target Job: ${job.title} at ${job.company}
Role Summary: ${jdReq.roleSummary}
Top Priorities: ${(jdReq.topPriorities || []).join('; ')}
Must-Include ATS Keywords (candidate has these): ${(baselineAts.mustIncludeKeywords || []).join(', ')}
True Gaps (candidate does NOT have — DO NOT claim these): ${(baselineAts.missingFromProfile || []).join(', ')}

Top Retrieved Resume Evidence Chunks (RAG Vector Similarity):
${retrievedEvidenceBlock || 'N/A'}

Master Candidate Profile:
${JSON.stringify({
  summary: profile.basics?.summary,
  skills: profile.skills,
  experience: profile.experience,
  projects: profile.projects,
})}

Return JSON with this exact schema:
{
  "summary": "2-sentence plain-spoken summary tailored to this role",
  "skills": { "languages": [...], "frameworks": [...], "databases": [...], "cloudAndInfra": [...], "practices": [...] },
  "experience": [
    {
      "company": "exact company name",
      "title": "exact title",
      "location": "exact location",
      "startDate": "exact startDate",
      "endDate": "exact endDate",
      "highlights": ["3-4 concise, concrete bullets tailored to the JD"]
    }
  ],
  "projects": [
    { "name": "exact name", "tech": [...], "description": "concise 1-sentence description" }
  ],
  "coverNote": "3-sentence direct note explaining fit for ${job.company} using concrete projects/metrics, zero fluff"
}`;
}

function normalizeTailoredStructure(draft, profile) {
  const masterExpMap = new Map((profile.experience || []).map((e) => [e.company.toLowerCase(), e]));
  const normalizedExp = (draft.experience || profile.experience || []).map((exp, idx) => {
    const master = masterExpMap.get(String(exp.company || '').toLowerCase()) || profile.experience?.[idx] || exp;
    return {
      company: master.company,
      title: master.title,
      location: master.location,
      startDate: master.startDate,
      endDate: master.endDate,
      highlights: Array.isArray(exp.highlights) && exp.highlights.length ? exp.highlights : master.highlights || [],
    };
  });

  return {
    basics: { ...profile.basics },
    summary: draft.summary || profile.basics?.summary || '',
    skills: draft.skills && typeof draft.skills === 'object' ? draft.skills : profile.skills,
    experience: normalizedExp,
    projects: Array.isArray(draft.projects) ? draft.projects : profile.projects || [],
    education: profile.education || [],
    coverNote: draft.coverNote || '',
  };
}
