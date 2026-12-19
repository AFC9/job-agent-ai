import crypto from 'node:crypto';
import { getDb } from './index.js';

export const DEFAULT_LOCAL_USER_ID = 'local-workspace-user';

function parseJsonCol(val, fallback = {}) {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'object') return val;
  try {
    return JSON.parse(val);
  } catch {
    return fallback;
  }
}

function normalizeUserRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    email: row.email || null,
    phone: row.phone || null,
    fullName: row.full_name || '',
    authProvider: row.auth_provider || 'local',
    googleSub: row.google_sub || null,
    emailVerified: Boolean(row.email_verified),
    phoneVerified: Boolean(row.phone_verified),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function ensureLocalDefaultUser() {
  const db = await getDb();
  const existing = await db.query('SELECT * FROM users WHERE id = $1', [DEFAULT_LOCAL_USER_ID]);
  if (existing.rows[0]) return normalizeUserRow(existing.rows[0]);

  const now = new Date().toISOString();
  await db.query(
    `INSERT INTO users (id, full_name, auth_provider, created_at, updated_at)
     VALUES ($1, $2, 'local', $3, $4)`,
    [DEFAULT_LOCAL_USER_ID, 'Local Workspace', now, now]
  );
  return findUserById(DEFAULT_LOCAL_USER_ID);
}

export async function findUserById(id) {
  const db = await getDb();
  const res = await db.query('SELECT * FROM users WHERE id = $1', [id]);
  return normalizeUserRow(res.rows[0]);
}

export async function upsertUserByGmail({ email, fullName = '', googleSub = null }) {
  const db = await getDb();
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanEmail) throw new Error('Gmail address is required');

  const now = new Date().toISOString();
  const found = googleSub
    ? await db.query('SELECT * FROM users WHERE google_sub = $1 OR email = $2 LIMIT 1', [googleSub, cleanEmail])
    : await db.query('SELECT * FROM users WHERE email = $1 LIMIT 1', [cleanEmail]);

  if (found.rows[0]) {
    const u = found.rows[0];
    const provider = u.phone_verified ? 'gmail+phone' : 'gmail';
    await db.query(
      `UPDATE users
       SET email = $1,
           full_name = COALESCE(NULLIF($2, ''), full_name),
           google_sub = COALESCE($3, google_sub),
           auth_provider = $4,
           email_verified = $5,
           updated_at = $6
       WHERE id = $7`,
      [cleanEmail, fullName, googleSub, provider, true, now, u.id]
    );
    return findUserById(u.id);
  }

  const id = `usr_${crypto.randomUUID()}`;
  await db.query(
    `INSERT INTO users (id, email, full_name, auth_provider, google_sub, email_verified, phone_verified, created_at, updated_at)
     VALUES ($1, $2, $3, 'gmail', $4, $5, $6, $7, $8)`,
    [id, cleanEmail, fullName, googleSub, true, false, now, now]
  );
  return findUserById(id);
}

export async function upsertUserByPhone({ phone, fullName = '' }) {
  const db = await getDb();
  const cleanPhone = String(phone || '').trim();
  if (!cleanPhone) throw new Error('Phone number is required');

  const now = new Date().toISOString();
  const found = await db.query('SELECT * FROM users WHERE phone = $1 LIMIT 1', [cleanPhone]);
  if (found.rows[0]) {
    const u = found.rows[0];
    const provider = u.email_verified ? 'gmail+phone' : 'phone';
    await db.query(
      `UPDATE users
       SET full_name = COALESCE(NULLIF($1, ''), full_name),
           auth_provider = $2,
           phone_verified = $3,
           updated_at = $4
       WHERE id = $5`,
      [fullName, provider, true, now, u.id]
    );
    return findUserById(u.id);
  }

  const id = `usr_${crypto.randomUUID()}`;
  await db.query(
    `INSERT INTO users (id, phone, full_name, auth_provider, email_verified, phone_verified, created_at, updated_at)
     VALUES ($1, $2, $3, 'phone', $4, $5, $6, $7)`,
    [id, cleanPhone, fullName, false, true, now, now]
  );
  return findUserById(id);
}

export async function createOtpChallenge({ channel, target, codeHash, expiresAt }) {
  const db = await getDb();
  const id = `otp_${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  await db.query(
    `INSERT INTO otp_challenges (id, channel, target, code_hash, attempts, expires_at, created_at)
     VALUES ($1, $2, $3, $4, 0, $5, $6)`,
    [id, channel, target, codeHash, expiresAt, now]
  );
  return id;
}

export async function getLatestOtpChallenge({ channel, target }) {
  const db = await getDb();
  const res = await db.query(
    `SELECT * FROM otp_challenges
     WHERE channel = $1 AND target = $2 AND consumed_at IS NULL
     ORDER BY created_at DESC LIMIT 1`,
    [channel, target]
  );
  return res.rows[0] || null;
}

export async function incrementOtpAttempts(id) {
  const db = await getDb();
  await db.query('UPDATE otp_challenges SET attempts = attempts + 1 WHERE id = $1', [id]);
}

export async function consumeOtpChallenge(id) {
  const db = await getDb();
  await db.query('UPDATE otp_challenges SET consumed_at = $1 WHERE id = $2', [new Date().toISOString(), id]);
}

export async function createSession({ userId, tokenHash, expiresAt }) {
  const db = await getDb();
  const id = `ses_${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  await db.query(
    `INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [id, userId, tokenHash, expiresAt, now]
  );
  return id;
}

export async function findSessionUser(tokenHash) {
  const db = await getDb();
  const res = await db.query(
    `SELECT s.expires_at, u.*
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1
     LIMIT 1`,
    [tokenHash]
  );
  const row = res.rows[0];
  if (!row) return null;
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    await deleteSession(tokenHash);
    return null;
  }
  return normalizeUserRow(row);
}

export async function deleteSession(tokenHash) {
  const db = await getDb();
  await db.query('DELETE FROM sessions WHERE token_hash = $1', [tokenHash]);
}

export async function saveUserResume({ userId, filename, mimeType = 'application/octet-stream', contentBase64 = null, rawText = '', parsedProfile }) {
  const db = await getDb();
  const uid = userId || (await ensureLocalDefaultUser()).id;
  const now = new Date().toISOString();

  await db.query('UPDATE resumes SET is_active = $1 WHERE user_id = $2', [false, uid]);

  const id = `res_${crypto.randomUUID()}`;
  await db.query(
    `INSERT INTO resumes (id, user_id, filename, mime_type, content_base64, raw_text, parsed_profile_json, is_active, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [id, uid, filename, mimeType, contentBase64, rawText, JSON.stringify(parsedProfile), true, now, now]
  );
  return getActiveResume(uid);
}

export async function getActiveResume(userId) {
  const db = await getDb();
  const uid = userId || DEFAULT_LOCAL_USER_ID;
  const res = await db.query(
    `SELECT id, user_id, filename, mime_type, raw_text, parsed_profile_json, is_active, created_at, updated_at
     FROM resumes
     WHERE user_id = $1 AND is_active = $2
     ORDER BY updated_at DESC LIMIT 1`,
    [uid, true]
  );
  const row = res.rows[0];
  if (!row) return null;

  const countRes = await db.query('SELECT COUNT(*) AS cnt FROM resumes WHERE user_id = $1', [uid]);
  return {
    id: row.id,
    userId: row.user_id,
    filename: row.filename,
    mimeType: row.mime_type,
    rawText: row.raw_text,
    profile: parseJsonCol(row.parsed_profile_json, {}),
    versionCount: Number(countRes.rows[0]?.cnt || 1),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function listResumeVersions(userId) {
  const db = await getDb();
  const uid = userId || DEFAULT_LOCAL_USER_ID;
  const res = await db.query(
    `SELECT id, filename, mime_type, is_active, created_at, updated_at
     FROM resumes
     WHERE user_id = $1
     ORDER BY updated_at DESC LIMIT 15`,
    [uid]
  );
  return res.rows.map((r) => ({
    id: r.id,
    filename: r.filename,
    mimeType: r.mime_type,
    isActive: Boolean(r.is_active),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));
}

export async function saveUserPreferences(userId, prefs = {}) {
  const db = await getDb();
  const uid = userId || (await ensureLocalDefaultUser()).id;
  const now = new Date().toISOString();
  const expYears =
    prefs.experienceYears !== undefined && prefs.experienceYears !== '' && prefs.experienceYears !== null
      ? Number(prefs.experienceYears)
      : null;

  const existing = await db.query('SELECT user_id FROM user_preferences WHERE user_id = $1', [uid]);
  const structuredJson = JSON.stringify(prefs.preferencesJson || {});
  if (existing.rows[0]) {
    await db.query(
      `UPDATE user_preferences
       SET skills_text = $1,
           qualifications_text = $2,
           target_roles_text = $3,
           experience_years = $4,
           preferred_location = $5,
           freeform_preferences = $6,
           preferences_json = $7,
           updated_at = $8
       WHERE user_id = $9`,
      [
        prefs.skillsText || '',
        prefs.qualificationsText || '',
        prefs.targetRolesText || '',
        Number.isFinite(expYears) ? expYears : null,
        prefs.preferredLocation || '',
        prefs.freeformPreferences || '',
        structuredJson,
        now,
        uid,
      ]
    );
  } else {
    await ensureLocalDefaultUser();
    await db.query(
      `INSERT INTO user_preferences (user_id, skills_text, qualifications_text, target_roles_text, experience_years, preferred_location, freeform_preferences, preferences_json, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        uid,
        prefs.skillsText || '',
        prefs.qualificationsText || '',
        prefs.targetRolesText || '',
        Number.isFinite(expYears) ? expYears : null,
        prefs.preferredLocation || '',
        prefs.freeformPreferences || '',
        structuredJson,
        now,
      ]
    );
  }
  return getUserPreferences(uid);
}

export async function getUserPreferences(userId) {
  const db = await getDb();
  const uid = userId || DEFAULT_LOCAL_USER_ID;
  const res = await db.query('SELECT * FROM user_preferences WHERE user_id = $1', [uid]);
  const row = res.rows[0];
  if (!row) {
    return {
      skillsText: '',
      qualificationsText: '',
      targetRolesText: '',
      experienceYears: null,
      preferredLocation: '',
      freeformPreferences: '',
      preferencesJson: {},
      updatedAt: null,
    };
  }
  return {
    skillsText: row.skills_text || '',
    qualificationsText: row.qualifications_text || '',
    targetRolesText: row.target_roles_text || '',
    experienceYears: row.experience_years ?? null,
    preferredLocation: row.preferred_location || '',
    freeformPreferences: row.freeform_preferences || '',
    preferencesJson: parseJsonCol(row.preferences_json, {}),
    updatedAt: row.updated_at,
  };
}

export async function saveApplicationDb(userId, record) {
  const db = await getDb();
  const uid = userId || (await ensureLocalDefaultUser()).id;
  const now = new Date().toISOString();
  const existing = await db.query(
    'SELECT * FROM applications WHERE user_id = $1 AND job_id = $2 LIMIT 1',
    [uid, record.jobId]
  );

  if (existing.rows[0]) {
    const cur = existing.rows[0];
    await db.query(
      `UPDATE applications
       SET company = COALESCE(NULLIF($1, ''), company),
           title = COALESCE(NULLIF($2, ''), title),
           jd_url = COALESCE(NULLIF($3, ''), jd_url),
           apply_url = COALESCE(NULLIF($4, ''), apply_url),
           ats_score = COALESCE($5, ats_score),
           fit_score = COALESCE($6, fit_score),
           slop_score = COALESCE($7, slop_score),
           pdf_path = COALESCE(NULLIF($8, ''), pdf_path),
           status = COALESCE(NULLIF($9, ''), status),
           applied_at = COALESCE($10, applied_at),
           updated_at = $11
       WHERE id = $12`,
      [
        record.company || '',
        record.title || '',
        record.jdUrl || '',
        record.applyUrl || record.url || '',
        record.atsScore ?? null,
        record.fitScore ?? null,
        record.slopScore ?? null,
        record.pdfPath || '',
        record.status || '',
        record.appliedAt || null,
        now,
        cur.id,
      ]
    );
  } else {
    const id = `app_${crypto.randomUUID()}`;
    await db.query(
      `INSERT INTO applications (id, user_id, job_id, company, title, jd_url, apply_url, ats_score, fit_score, slop_score, pdf_path, status, applied_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
      [
        id,
        uid,
        record.jobId,
        record.company || '',
        record.title || '',
        record.jdUrl || '',
        record.applyUrl || record.url || '',
        record.atsScore ?? null,
        record.fitScore ?? null,
        record.slopScore ?? null,
        record.pdfPath || '',
        record.status || 'tailored',
        record.appliedAt || null,
        now,
        now,
      ]
    );
  }

  return listApplicationsDb(uid);
}

export async function listApplicationsDb(userId) {
  const db = await getDb();
  const uid = userId || DEFAULT_LOCAL_USER_ID;
  const res = await db.query(
    'SELECT * FROM applications WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 100',
    [uid]
  );
  return res.rows.map((r) => ({
    jobId: r.job_id,
    company: r.company,
    title: r.title,
    jdUrl: r.jd_url,
    applyUrl: r.apply_url,
    url: r.apply_url || r.jd_url,
    atsScore: r.ats_score,
    fitScore: r.fit_score,
    slopScore: r.slop_score,
    pdfPath: r.pdf_path,
    status: r.status,
    appliedAt: r.applied_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));
}

export async function saveJobFeedback({ userId, jobKey, jobTitle, company, sourceType, label, heuristicScore, features }) {
  const db = await getDb();
  const uid = userId || (await ensureLocalDefaultUser()).id;
  const id = `fb_${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  await db.query(
    `INSERT INTO job_feedback (id, user_id, job_key, job_title, company, source_type, label, heuristic_score, features_json, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      id,
      uid,
      jobKey,
      jobTitle || '',
      company || '',
      sourceType || 'private',
      label,
      heuristicScore ?? null,
      JSON.stringify(features || {}),
      now,
    ]
  );
  return { id, label, createdAt: now };
}

export async function listJobFeedback(userId) {
  const db = await getDb();
  const uid = userId || DEFAULT_LOCAL_USER_ID;
  const res = await db.query(
    'SELECT * FROM job_feedback WHERE user_id = $1 ORDER BY created_at DESC LIMIT 200',
    [uid]
  );
  return res.rows.map((r) => ({
    id: r.id,
    jobKey: r.job_key,
    jobTitle: r.job_title,
    company: r.company,
    sourceType: r.source_type,
    label: r.label,
    heuristicScore: r.heuristic_score,
    features: parseJsonCol(r.features_json, {}),
    createdAt: r.created_at,
  }));
}

export async function replaceRagChunks({ userId, docType, docId, chunks = [] }) {
  const db = await getDb();
  const uid = userId || (await ensureLocalDefaultUser()).id;
  const now = new Date().toISOString();

  await db.query(
    'DELETE FROM rag_chunks WHERE user_id = $1 AND doc_type = $2 AND doc_id = $3',
    [uid, docType, docId]
  );

  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i];
    const id = c.id || `rag_${crypto.randomUUID()}`;
    const hash = c.contentHash || crypto.createHash('sha256').update(`${docType}:${docId}:${i}:${c.content}`).digest('hex').slice(0, 24);
    await db.query(
      `INSERT INTO rag_chunks (
        id, user_id, doc_type, doc_id, section, chunk_index, content, content_hash,
        embedding_provider, embedding_model, embedding_dim, embedding_json, metadata_json, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
      [
        id,
        uid,
        docType,
        docId,
        c.section || '',
        Number(c.chunkIndex ?? i),
        c.content || '',
        hash,
        c.embeddingProvider || 'local-hash',
        c.embeddingModel || 'tfidf-hash-256',
        Number(c.embeddingDim || (Array.isArray(c.embedding) ? c.embedding.length : 256)),
        JSON.stringify(c.embedding || []),
        JSON.stringify(c.metadata || {}),
        now,
        now,
      ]
    );
  }

  return chunks.length;
}

export async function listRagChunks({ userId, docTypes = null, docId = null } = {}) {
  const db = await getDb();
  const uid = userId || DEFAULT_LOCAL_USER_ID;
  const res = await db.query(
    'SELECT * FROM rag_chunks WHERE user_id = $1 ORDER BY doc_type, doc_id, chunk_index ASC',
    [uid]
  );
  const typeSet = Array.isArray(docTypes) && docTypes.length ? new Set(docTypes) : null;
  return res.rows
    .filter((r) => (!typeSet || typeSet.has(r.doc_type)) && (!docId || r.doc_id === docId))
    .map((r) => ({
      id: r.id,
      userId: r.user_id,
      docType: r.doc_type,
      docId: r.doc_id,
      section: r.section,
      chunkIndex: r.chunk_index,
      content: r.content,
      contentHash: r.content_hash,
      embeddingProvider: r.embedding_provider,
      embeddingModel: r.embedding_model,
      embeddingDim: r.embedding_dim,
      embedding: parseJsonCol(r.embedding_json, []),
      metadata: parseJsonCol(r.metadata_json, {}),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
}

export async function getRagStats(userId) {
  const db = await getDb();
  const uid = userId || DEFAULT_LOCAL_USER_ID;
  const res = await db.query(
    `SELECT doc_type, embedding_provider, embedding_model, COUNT(*) AS cnt, MAX(updated_at) AS last_updated
     FROM rag_chunks
     WHERE user_id = $1
     GROUP BY doc_type, embedding_provider, embedding_model`,
    [uid]
  );
  const byType = {};
  let totalChunks = 0;
  let lastUpdated = null;
  const providers = new Set();
  for (const row of res.rows) {
    const count = Number(row.cnt || 0);
    totalChunks += count;
    byType[row.doc_type] = (byType[row.doc_type] || 0) + count;
    if (row.embedding_provider) providers.add(`${row.embedding_provider}:${row.embedding_model}`);
    if (row.last_updated && (!lastUpdated || row.last_updated > lastUpdated)) {
      lastUpdated = row.last_updated;
    }
  }
  return {
    totalChunks,
    byType,
    providers: Array.from(providers),
    lastUpdated,
  };
}
