import crypto from 'node:crypto';
import { LlmClient } from '../llm/client.js';
import { listRagChunks, replaceRagChunks } from '../db/repositories.js';

const LOCAL_DIM = 256;

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'were', 'will',
  'have', 'has', 'had', 'you', 'your', 'our', 'their', 'about', 'into', 'over', 'per',
  'using', 'use', 'used', 'work', 'working', 'role', 'team', 'company', 'across',
  'all', 'any', 'but', 'not', 'can', 'may', 'should', 'must', 'such', 'well', 'also',
]);

/**
 * Tokenizes text into normalized unigrams and bigrams while preserving dotted/plus tech tokens.
 */
export function tokenizeForRag(text) {
  const clean = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9.+#/-]+/g, ' ')
    .trim();
  if (!clean) return [];
  const words = clean
    .split(/\s+/)
    .map((w) => w.replace(/^[./-]+|[./-]+$/g, ''))
    .filter((w) => w.length >= 2 && !STOPWORDS.has(w));
  const tokens = [...words];
  for (let i = 0; i < words.length - 1; i++) {
    tokens.push(`${words[i]}_${words[i + 1]}`);
  }
  return tokens;
}

function fnv1a32(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function normalizeVector(vec) {
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) {
    normSq += vec[i] * vec[i];
  }
  const norm = Math.sqrt(normSq);
  if (!norm) return vec.map(() => 0);
  return vec.map((v) => Number((v / norm).toFixed(6)));
}

/**
 * Deterministic 256-dim signed feature-hashed embedding for fast local/offline semantic retrieval
 * and zero-config fallback when remote embedding models are unavailable.
 */
export function localHashEmbed(text, dim = LOCAL_DIM) {
  const vec = new Float64Array(dim);
  const tokens = tokenizeForRag(text);
  if (!tokens.length) return Array.from(vec);

  const counts = new Map();
  for (const tok of tokens) {
    counts.set(tok, (counts.get(tok) || 0) + 1);
  }

  for (const [tok, tf] of counts.entries()) {
    const isBigram = tok.includes('_');
    const weight = (1 + Math.log(tf)) * (isBigram ? 1.25 : 1.0);
    const h1 = fnv1a32(tok);
    const h2 = fnv1a32(`sign:${tok}`);
    const idx = h1 % dim;
    const sign = (h2 & 1) === 0 ? 1 : -1;
    vec[idx] += sign * weight;
  }

  return normalizeVector(Array.from(vec));
}

export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const av = Number(a[i]) || 0;
    const bv = Number(b[i]) || 0;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (!denom) return 0;
  return Math.max(0, Math.min(1, dot / denom));
}

function lexicalOverlapScore(queryTokensSet, text) {
  if (!queryTokensSet.size) return 0;
  const docTokens = new Set(tokenizeForRag(text));
  if (!docTokens.size) return 0;
  let hits = 0;
  for (const tok of queryTokensSet) {
    if (docTokens.has(tok)) hits++;
  }
  return hits / Math.sqrt(queryTokensSet.size * docTokens.size);
}

/**
 * Resolves the embedding provider/model label for metadata.
 */
function resolveEmbeddingDescriptor(llm, usedRemote) {
  if (!usedRemote) {
    return { provider: 'local-hash', model: `tfidf-hash-${LOCAL_DIM}` };
  }
  const provider = llm?.provider || 'ollama';
  const cfg = llm?.cfg || {};
  const model =
    provider === 'gemini'
      ? cfg.geminiEmbedModel || 'text-embedding-004'
      : provider === 'openai'
        ? cfg.openaiEmbedModel || 'text-embedding-3-small'
        : cfg.ollamaEmbedModel || 'nomic-embed-text';
  return { provider, model };
}

/**
 * Embeds a list of texts using the configured LLM embedding endpoint, falling back cleanly
 * to deterministic local hash vectors if no external embedding endpoint is active.
 */
export async function embedTextsWithFallback(texts = [], { llm = null, forceLocal = false } = {}) {
  const cleanTexts = texts.map((t) => String(t || '').trim());
  if (!cleanTexts.length) {
    return { vectors: [], provider: 'local-hash', model: `tfidf-hash-${LOCAL_DIM}`, usedRemoteEmbeddings: false };
  }

  if (!forceLocal && llm && typeof llm.embedBatch === 'function') {
    try {
      const vectors = await llm.embedBatch(cleanTexts);
      if (Array.isArray(vectors) && vectors.length === cleanTexts.length && vectors[0]?.length > 0) {
        const desc = resolveEmbeddingDescriptor(llm, true);
        return {
          vectors: vectors.map((v) => normalizeVector(v)),
          provider: desc.provider,
          model: desc.model,
          usedRemoteEmbeddings: true,
        };
      }
    } catch {
      // Fallback transparently to local dense vectors
    }
  }

  return {
    vectors: cleanTexts.map((t) => localHashEmbed(t, LOCAL_DIM)),
    provider: 'local-hash',
    model: `tfidf-hash-${LOCAL_DIM}`,
    usedRemoteEmbeddings: false,
  };
}

/**
 * Splits a candidate profile + optional preferences into focused semantic chunks for RAG retrieval.
 */
export function chunkProfileForRag(profile = {}, prefs = {}) {
  const chunks = [];
  const b = profile.basics || {};
  const fullName = b.fullName || 'Candidate';

  if (b.summary || b.location || (b.targetTitles || []).length) {
    const content = [
      `${fullName}${b.location ? ` (${b.location})` : ''}`,
      b.targetTitles?.length ? `Target Roles: ${b.targetTitles.join(', ')}` : '',
      b.summary ? `Summary: ${b.summary}` : '',
    ]
      .filter(Boolean)
      .join('\n');
    chunks.push({
      section: 'summary',
      content,
      metadata: { fullName, section: 'summary' },
    });
  }

  const allSkills = Object.entries(profile.skills || {}).flatMap(([group, items]) =>
    Array.isArray(items) && items.length ? [`${group}: ${items.join(', ')}`] : []
  );
  if (allSkills.length || prefs.skillsText) {
    chunks.push({
      section: 'skills',
      content: `Technical Skills:\n${[...allSkills, prefs.skillsText ? `Preferred/Additional: ${prefs.skillsText}` : ''].filter(Boolean).join('\n')}`,
      metadata: { section: 'skills' },
    });
  }

  for (const exp of profile.experience || []) {
    const header = `${exp.title || 'Role'} at ${exp.company || 'Company'}${exp.startDate || exp.endDate ? ` (${exp.startDate || ''} - ${exp.endDate || ''})` : ''}`;
    const highlights = Array.isArray(exp.highlights) ? exp.highlights.filter(Boolean) : [];
    if (highlights.length) {
      chunks.push({
        section: 'experience_role',
        content: `Experience — ${header}:\n${highlights.map((h) => `- ${h}`).join('\n')}`,
        metadata: { company: exp.company || '', title: exp.title || '', section: 'experience_role' },
      });
      // Also chunk notable multi-sentence highlights individually for fine-grained JD evidence retrieval
      for (let i = 0; i < highlights.length; i++) {
        if (highlights[i].length >= 28) {
          chunks.push({
            section: 'experience_bullet',
            content: `${exp.title || ''} @ ${exp.company || ''}: ${highlights[i]}`,
            metadata: { company: exp.company || '', title: exp.title || '', bulletIndex: i, section: 'experience_bullet' },
          });
        }
      }
    } else if (exp.company || exp.title) {
      chunks.push({
        section: 'experience_role',
        content: `Experience — ${header}`,
        metadata: { company: exp.company || '', title: exp.title || '', section: 'experience_role' },
      });
    }
  }

  for (const proj of profile.projects || []) {
    const techStr = Array.isArray(proj.tech) && proj.tech.length ? ` [${proj.tech.join(', ')}]` : '';
    const text = `Project — ${proj.name || 'Project'}${techStr}: ${proj.description || ''}`.trim();
    if (text.length > 15) {
      chunks.push({
        section: 'project',
        content: text,
        metadata: { project: proj.name || '', tech: proj.tech || [], section: 'project' },
      });
    }
  }

  for (const ed of profile.education || []) {
    const text = `Education: ${ed.degree || ''} — ${ed.institution || ''} ${ed.graduationDate ? `(${ed.graduationDate})` : ''}`.trim();
    if (text.length > 12) {
      chunks.push({
        section: 'education',
        content: text,
        metadata: { section: 'education' },
      });
    }
  }

  if (prefs.freeformPreferences || prefs.preferredLocation || prefs.targetRolesText || prefs.qualificationsText) {
    chunks.push({
      section: 'preferences',
      content: [
        prefs.preferredLocation ? `Preferred Location: ${prefs.preferredLocation}` : '',
        prefs.targetRolesText ? `Target Roles: ${prefs.targetRolesText}` : '',
        prefs.qualificationsText ? `Qualifications: ${prefs.qualificationsText}` : '',
        prefs.freeformPreferences ? `Candidate Preferences: ${prefs.freeformPreferences}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
      metadata: { section: 'preferences' },
    });
  }

  return chunks.map((c, idx) => ({ ...c, chunkIndex: idx }));
}

/**
 * Splits arbitrary long text (such as a JD) into overlapping chunks for vector indexing.
 */
export function chunkTextForRag(text, { section = 'body', chunkSize = 480, overlap = 80, metadata = {} } = {}) {
  const clean = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!clean) return [];
  if (clean.length <= chunkSize) {
    return [{ section, chunkIndex: 0, content: clean, metadata }];
  }

  const out = [];
  let start = 0;
  let idx = 0;
  while (start < clean.length) {
    let end = Math.min(clean.length, start + chunkSize);
    if (end < clean.length) {
      const newlineBreak = clean.lastIndexOf('\n', end);
      const spaceBreak = clean.lastIndexOf(' ', end);
      const breakAt = Math.max(newlineBreak, spaceBreak);
      if (breakAt > start + Math.floor(chunkSize * 0.5)) end = breakAt;
    }
    const slice = clean.slice(start, end).trim();
    if (slice.length >= 20) {
      out.push({ section, chunkIndex: idx++, content: slice, metadata });
    }
    if (end >= clean.length) break;
    start = Math.max(end - overlap, start + 1);
  }
  return out;
}

/**
 * Chunks, embeds, and persists the user's resume/profile in `rag_chunks`.
 */
export async function indexUserResumeRag({ userId, docId = 'active-resume', profile, prefs = {}, llm = null } = {}) {
  if (!profile) return { indexedCount: 0, provider: 'local-hash', model: `tfidf-hash-${LOCAL_DIM}` };
  const rawChunks = chunkProfileForRag(profile, prefs);
  if (!rawChunks.length) return { indexedCount: 0, provider: 'local-hash', model: `tfidf-hash-${LOCAL_DIM}` };

  const embedded = await embedTextsWithFallback(
    rawChunks.map((c) => c.content),
    { llm }
  );

  const enriched = rawChunks.map((c, idx) => ({
    ...c,
    contentHash: crypto.createHash('sha256').update(c.content).digest('hex').slice(0, 24),
    embeddingProvider: embedded.provider,
    embeddingModel: embedded.model,
    embeddingDim: embedded.vectors[idx]?.length || LOCAL_DIM,
    embedding: embedded.vectors[idx] || [],
  }));

  const indexedCount = await replaceRagChunks({
    userId,
    docType: 'resume',
    docId: docId || 'active-resume',
    chunks: enriched,
  });

  return {
    indexedCount,
    provider: embedded.provider,
    model: embedded.model,
    usedRemoteEmbeddings: embedded.usedRemoteEmbeddings,
  };
}

/**
 * Indexes a crawled or tailored job posting into `rag_chunks`.
 */
export async function indexJobPostingRag({ userId, job = {}, llm = null } = {}) {
  const docId = String(job.jobId || job.id || job.jdUrl || job.applyUrl || `${job.company || 'company'}-${job.title || 'role'}`).slice(0, 120);
  const fullText = [job.title, job.company, job.location, job.jdText || job.summary].filter(Boolean).join('\n');
  const rawChunks = chunkTextForRag(fullText, {
    section: 'job_description',
    metadata: { title: job.title || '', company: job.company || '', sourceType: job.sourceType || 'private' },
  });
  if (!rawChunks.length) return { indexedCount: 0 };

  const embedded = await embedTextsWithFallback(
    rawChunks.map((c) => c.content),
    { llm }
  );

  const enriched = rawChunks.map((c, idx) => ({
    ...c,
    contentHash: crypto.createHash('sha256').update(c.content).digest('hex').slice(0, 24),
    embeddingProvider: embedded.provider,
    embeddingModel: embedded.model,
    embeddingDim: embedded.vectors[idx]?.length || LOCAL_DIM,
    embedding: embedded.vectors[idx] || [],
  }));

  const indexedCount = await replaceRagChunks({
    userId,
    docType: 'job',
    docId,
    chunks: enriched,
  });

  return { indexedCount, docId, provider: embedded.provider, model: embedded.model };
}

/**
 * Retrieves top-K semantically relevant chunks using hybrid dense cosine similarity + lexical overlap.
 */
export async function retrieveRelevantContext({
  queryText,
  userId = null,
  docTypes = null,
  chunksOverride = null,
  topK = 5,
  llm = null,
} = {}) {
  const chunks = Array.isArray(chunksOverride)
    ? chunksOverride
    : await listRagChunks({ userId, docTypes });

  if (!chunks.length || !String(queryText || '').trim()) {
    return {
      usedRemoteEmbeddings: false,
      provider: 'local-hash',
      model: `tfidf-hash-${LOCAL_DIM}`,
      totalIndexedChunks: chunks.length,
      results: [],
    };
  }

  // Embed query using same provider if chunks were embedded with remote embeddings, else local hash
  const hasRemoteChunks = chunks.some((c) => c.embeddingProvider && c.embeddingProvider !== 'local-hash');
  const queryEmbed = await embedTextsWithFallback([queryText], {
    llm,
    forceLocal: !hasRemoteChunks,
  });
  const queryVec = queryEmbed.vectors[0] || [];
  const queryLocalVec = localHashEmbed(queryText, LOCAL_DIM);
  const queryTokens = new Set(tokenizeForRag(queryText));

  const scored = chunks.map((chunk) => {
    const canCompareRemote =
      chunk.embedding?.length === queryVec.length &&
      chunk.embeddingProvider === queryEmbed.provider;

    const vecSim = canCompareRemote
      ? cosineSimilarity(queryVec, chunk.embedding)
      : cosineSimilarity(queryLocalVec, chunk.embedding?.length === LOCAL_DIM ? chunk.embedding : localHashEmbed(chunk.content, LOCAL_DIM));

    const lexSim = lexicalOverlapScore(queryTokens, chunk.content);
    const similarity = Number(Math.min(1, vecSim * 0.72 + lexSim * 0.28).toFixed(4));

    return {
      id: chunk.id || `chunk_${chunk.chunkIndex ?? 0}`,
      docType: chunk.docType || 'resume',
      docId: chunk.docId || 'active-resume',
      section: chunk.section || '',
      chunkIndex: chunk.chunkIndex ?? 0,
      content: chunk.content,
      metadata: chunk.metadata || {},
      similarity,
      vectorSimilarity: Number(vecSim.toFixed(4)),
      lexicalSimilarity: Number(lexSim.toFixed(4)),
      embeddingProvider: chunk.embeddingProvider || 'local-hash',
    };
  });

  scored.sort((a, b) => b.similarity - a.similarity);

  return {
    usedRemoteEmbeddings: queryEmbed.usedRemoteEmbeddings,
    provider: queryEmbed.provider,
    model: queryEmbed.model,
    totalIndexedChunks: chunks.length,
    results: scored.slice(0, Math.max(1, topK)),
  };
}

/**
 * Builds a fast in-memory vector index for a candidate so high-throughput job crawling
 * can score semantic RAG similarity across dozens of jobs with minimal overhead.
 */
export function buildCandidateRagVectorIndex(candidate) {
  const rawChunks = chunkProfileForRag(candidate.profile || {}, {
    skillsText: (candidate.skills || []).join(', '),
    targetRolesText: (candidate.targetRoles || []).join(', '),
    freeformPreferences: candidate.freeformPreferences || '',
  });
  return rawChunks.map((chunk) => ({
    ...chunk,
    docType: 'resume',
    docId: 'active-candidate',
    embeddingProvider: 'local-hash',
    embeddingModel: `tfidf-hash-${LOCAL_DIM}`,
    embedding: localHashEmbed(chunk.content, LOCAL_DIM),
  }));
}

/**
 * Computes semantic RAG similarity between a job posting and the candidate's chunked vector index.
 */
export function scoreJobRagSimilarity(job, ragChunks = []) {
  if (!ragChunks.length) {
    return { ragScore: 0, topChunks: [] };
  }
  const queryText = [
    job.title,
    job.category,
    Array.isArray(job.tags) ? job.tags.join(' ') : '',
    String(job.jdText || job.summary || '').slice(0, 2500),
  ]
    .filter(Boolean)
    .join('\n');

  const queryVec = localHashEmbed(queryText, LOCAL_DIM);
  const queryTokens = new Set(tokenizeForRag(queryText));

  const ranked = ragChunks
    .map((chunk) => {
      const vecSim = cosineSimilarity(queryVec, chunk.embedding);
      const lexSim = lexicalOverlapScore(queryTokens, chunk.content);
      const sim = Math.min(1, vecSim * 0.72 + lexSim * 0.28);
      return {
        section: chunk.section,
        similarity: Number(sim.toFixed(4)),
        snippet: chunk.content.slice(0, 180),
      };
    })
    .sort((a, b) => b.similarity - a.similarity);

  const top = ranked.slice(0, 3);
  const weightedAvg = top.length
    ? top.reduce((sum, item, idx) => sum + item.similarity * (idx === 0 ? 0.55 : idx === 1 ? 0.3 : 0.15), 0) /
      top.reduce((sum, _item, idx) => sum + (idx === 0 ? 0.55 : idx === 1 ? 0.3 : 0.15), 0)
    : 0;

  // Rescale typical sparse-to-dense cosine similarities into an intuitive 0-100 RAG score
  const ragScore = Math.max(0, Math.min(100, Math.round(weightedAvg * 210)));
  return {
    ragScore,
    topChunks: top,
  };
}

/**
 * Full Retrieval-Augmented Generation Q&A helper over the user's indexed resume and job history.
 */
export async function answerRagQuery({
  query,
  userId = null,
  docTypes = null,
  topK = 5,
  llm = new LlmClient(),
} = {}) {
  const retrieved = await retrieveRelevantContext({
    queryText: query,
    userId,
    docTypes,
    topK,
    llm,
  });

  if (!retrieved.results.length) {
    return {
      query,
      usedLlm: false,
      answer: 'No indexed resume or job chunks found yet. Upload/save your resume or click Index RAG Vector Store first.',
      retrieved,
    };
  }

  const contextBlock = retrieved.results
    .map((r, i) => `[Chunk ${i + 1} | ${r.docType}/${r.section} | sim=${r.similarity}]\n${r.content}`)
    .join('\n\n');

  let answer = '';
  let usedLlm = false;
  try {
    answer = await llm.complete({
      system:
        'You are Volatile RAG Assistant. Answer ONLY using facts grounded in the retrieved candidate/job chunks below. Cite which chunk(s) support each point concisely.',
      prompt: `Question: ${query}\n\nRetrieved Vector Context:\n${contextBlock}`,
      temperature: 0.15,
    });
    usedLlm = Boolean(answer && answer.trim());
  } catch {
    usedLlm = false;
  }

  if (!usedLlm) {
    answer = `Top ${retrieved.results.length} retrieved evidence chunks for "${query}":\n` +
      retrieved.results
        .map((r, i) => `${i + 1}. [${r.section} • ${(r.similarity * 100).toFixed(0)}% match] ${r.content.replace(/\s+/g, ' ').slice(0, 220)}`)
        .join('\n');
  }

  return {
    query,
    usedLlm,
    answer: answer.trim(),
    retrieved,
  };
}
