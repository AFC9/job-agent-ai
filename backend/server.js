import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { getConfig } from './config.js';
import { runTailorPipeline } from './core/pipeline.js';
import { crawlAndMatchJobs } from './core/jobCrawler.js';
import { parseUploadedResume } from './core/resumeParser.js';
import { answerRagQuery, indexUserResumeRag } from './core/rag.js';
import { LlmClient } from './llm/client.js';
import {
  loadApplications,
  loadDiscoveredJobs,
  readJson,
  saveApplicationRecord,
  writeJson,
} from './core/store.js';
import { getDb } from './db/index.js';
import {
  DEFAULT_LOCAL_USER_ID,
  ensureLocalDefaultUser,
  getActiveResume,
  getRagStats,
  getUserPreferences,
  listApplicationsDb,
  listJobFeedback,
  listResumeVersions,
  saveApplicationDb,
  saveJobFeedback,
  saveUserPreferences,
  saveUserResume,
} from './db/repositories.js';
import {
  authenticateRequest,
  buildGoogleOAuthUrl,
  clearSessionCookie,
  exchangeGoogleOAuthCode,
  loginWithGoogleTokenInfo,
  logoutRequest,
  makeSessionCookie,
  requestOtp,
  verifyOtp,
} from './auth/service.js';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, data, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    ...extraHeaders,
  });
  res.end(JSON.stringify(data));
}

function serveFrontendFile(res, frontendDir, reqPathname) {
  const rel = reqPathname === '/' ? 'index.html' : reqPathname.replace(/^\/+/, '');
  const resolved = path.resolve(frontendDir, decodeURIComponent(rel));
  if (!resolved.startsWith(frontendDir + path.sep) || !fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
    return false;
  }
  const ext = path.extname(resolved).toLowerCase();
  const mime = MIME_TYPES[ext] || 'application/octet-stream';
  res.writeHead(200, {
    'Content-Type': mime,
    ...(ext === '.html' ? {} : { 'Cache-Control': 'public, max-age=3600' }),
  });
  fs.createReadStream(resolved).pipe(res);
  return true;
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

function safeJobDir(outputDir, jobId) {
  const clean = path.basename(String(jobId || ''));
  const resolved = path.resolve(outputDir, clean);
  if (!resolved.startsWith(path.resolve(outputDir) + path.sep)) {
    throw new Error('Invalid jobId');
  }
  return resolved;
}

export function createServer() {
  const cfg = getConfig();
  const frontendDir = path.resolve(cfg.frontendDir);
  const oauthStates = new Set();

  async function resolveActiveContext(req) {
    const db = await getDb();
    const sessionUser = await authenticateRequest(req);
    const activeUser = sessionUser || (await ensureLocalDefaultUser());
    let storedResume = await getActiveResume(activeUser.id);

    // One-time bootstrap: if local workspace user has data/profile.json on disk and nothing in DB yet, store it in DB
    if (!storedResume && activeUser.id === DEFAULT_LOCAL_USER_ID && fs.existsSync(cfg.profilePath)) {
      const diskProfile = readJson(cfg.profilePath);
      if (diskProfile?.basics) {
        storedResume = await saveUserResume({
          userId: activeUser.id,
          filename: diskProfile.sourceFilename || 'profile.json',
          mimeType: 'application/json',
          rawText: diskProfile.rawResumeText || '',
          parsedProfile: diskProfile,
        });
      }
    }

    return { db, sessionUser, activeUser, storedResume };
  }

  return http.createServer(async (req, res) => {
    const urlObj = new URL(req.url, `http://127.0.0.1:${cfg.port}`);
    const pathname = urlObj.pathname;

    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        });
        return res.end();
      }

      if (req.method === 'GET' && !pathname.startsWith('/api/')) {
        if (serveFrontendFile(res, frontendDir, pathname)) {
          return;
        }
      }

      // ==================== AUTH ENDPOINTS (Gmail OAuth + Mobile/Email OTP) ====================
      if (req.method === 'GET' && pathname === '/api/auth/me') {
        const { db, sessionUser, storedResume } = await resolveActiveContext(req);
        const prefs = await getUserPreferences(sessionUser?.id || DEFAULT_LOCAL_USER_ID);
        return sendJson(res, 200, {
          authenticated: Boolean(sessionUser),
          user: sessionUser,
          dbDialect: db.dialect,
          googleOAuthConfigured: Boolean(cfg.auth.googleClientId && cfg.auth.googleClientSecret),
          hasStoredResume: Boolean(storedResume),
          preferences: prefs,
        });
      }

      if (req.method === 'POST' && pathname === '/api/auth/otp/request') {
        await getDb();
        const body = await readBody(req);
        const result = await requestOtp({ channel: body.channel, target: body.target });
        return sendJson(res, 200, result);
      }

      if (req.method === 'POST' && pathname === '/api/auth/otp/verify') {
        await getDb();
        const body = await readBody(req);
        const session = await verifyOtp({
          channel: body.channel,
          target: body.target,
          code: body.code,
          fullName: body.fullName || '',
        });
        return sendJson(
          res,
          200,
          { authenticated: true, user: session.user, token: session.token, expiresAt: session.expiresAt },
          { 'Set-Cookie': makeSessionCookie(session.token) }
        );
      }

      if (req.method === 'GET' && pathname === '/api/auth/google/start') {
        const state = crypto.randomBytes(16).toString('hex');
        oauthStates.add(state);
        const origin = `http://${req.headers.host || `127.0.0.1:${cfg.port}`}`;
        const authUrl = buildGoogleOAuthUrl({ origin, state });
        res.writeHead(302, { Location: authUrl });
        return res.end();
      }

      if (req.method === 'GET' && pathname === '/api/auth/google/callback') {
        await getDb();
        const code = urlObj.searchParams.get('code');
        const state = urlObj.searchParams.get('state');
        if (!code || !state || !oauthStates.has(state)) {
          return sendJson(res, 400, { error: 'Invalid or missing Google OAuth state/code.' });
        }
        oauthStates.delete(state);
        const origin = `http://${req.headers.host || `127.0.0.1:${cfg.port}`}`;
        const session = await exchangeGoogleOAuthCode({ code, origin });
        res.writeHead(302, {
          Location: '/?auth=gmail_ok',
          'Set-Cookie': makeSessionCookie(session.token),
        });
        return res.end();
      }

      if (req.method === 'POST' && pathname === '/api/auth/google/token') {
        await getDb();
        const body = await readBody(req);
        if (!body.idToken) return sendJson(res, 400, { error: 'idToken is required.' });
        const session = await loginWithGoogleTokenInfo(body.idToken);
        return sendJson(
          res,
          200,
          { authenticated: true, user: session.user, token: session.token },
          { 'Set-Cookie': makeSessionCookie(session.token) }
        );
      }

      if (req.method === 'POST' && pathname === '/api/auth/logout') {
        await getDb();
        await logoutRequest(req);
        return sendJson(res, 200, { loggedOut: true }, { 'Set-Cookie': clearSessionCookie() });
      }

      // ==================== STATUS, STORED RESUME & PREFERENCES ====================
      if (req.method === 'GET' && pathname === '/api/status') {
        const { db, sessionUser, activeUser, storedResume } = await resolveActiveContext(req);
        const profile = storedResume?.profile || (fs.existsSync(cfg.profilePath) ? readJson(cfg.profilePath) : null);
        const prefs = await getUserPreferences(activeUser.id);
        const dbApps = await listApplicationsDb(activeUser.id);
        const fallbackApps = activeUser.id === DEFAULT_LOCAL_USER_ID ? loadApplications().reverse() : [];
        const applications = dbApps.length ? dbApps : fallbackApps;
        const versions = await listResumeVersions(activeUser.id);
        const ragStats = await getRagStats(activeUser.id);

        return sendJson(res, 200, {
          authenticated: Boolean(sessionUser),
          user: sessionUser,
          dbDialect: db.dialect,
          googleOAuthConfigured: Boolean(cfg.auth.googleClientId && cfg.auth.googleClientSecret),
          hasProfile: Boolean(profile),
          storedResume: storedResume
            ? {
                id: storedResume.id,
                filename: storedResume.filename,
                updatedAt: storedResume.updatedAt,
                versionCount: storedResume.versionCount,
                versions,
              }
            : null,
          profileSummary: profile
            ? {
                fullName: profile.basics?.fullName || '',
                email: profile.basics?.email || '',
                phone: profile.basics?.phone || '',
                location: profile.basics?.location || '',
                skills: Object.values(profile.skills || {}).flat(),
                skillsCount: Object.values(profile.skills || {}).flat().length,
                targetTitles: profile.basics?.targetTitles || [],
                qualifications: (profile.education || []).map((e) => `${e.degree || ''} ${e.institution || ''}`.trim()).filter(Boolean),
                sourceFilename: storedResume?.filename || profile.sourceFilename || 'profile.json',
              }
            : null,
          preferences: prefs,
          ragStats,
          llmProvider: cfg.llm.provider,
          applications,
        });
      }

      if (req.method === 'GET' && pathname === '/api/profile') {
        const { activeUser, storedResume } = await resolveActiveContext(req);
        if (storedResume?.profile) {
          return sendJson(res, 200, storedResume.profile);
        }
        if (activeUser.id === DEFAULT_LOCAL_USER_ID && fs.existsSync(cfg.profilePath)) {
          return sendJson(res, 200, readJson(cfg.profilePath));
        }
        return sendJson(res, 404, { error: 'No resume stored yet.' });
      }

      if (req.method === 'POST' && pathname === '/api/profile') {
        const { activeUser, storedResume } = await resolveActiveContext(req);
        const body = await readBody(req);
        if (!body || !body.basics) {
          return sendJson(res, 400, { error: 'Invalid profile JSON.' });
        }
        const saved = await saveUserResume({
          userId: activeUser.id,
          filename: storedResume?.filename || body.sourceFilename || 'profile.json',
          mimeType: 'application/json',
          rawText: body.rawResumeText || storedResume?.rawText || '',
          parsedProfile: body,
        });
        if (activeUser.id === DEFAULT_LOCAL_USER_ID) writeJson(cfg.profilePath, body);
        const prefs = await getUserPreferences(activeUser.id);
        const ragIndex = await indexUserResumeRag({
          userId: activeUser.id,
          docId: saved.id || 'active-resume',
          profile: saved.profile,
          prefs,
          llm: new LlmClient(),
        }).catch(() => null);
        return sendJson(res, 200, { saved: true, profile: saved.profile, storedResume: saved, ragIndex });
      }

      if (req.method === 'POST' && pathname === '/api/profile/upload') {
        const { activeUser } = await resolveActiveContext(req);
        const body = await readBody(req);
        if (!body.filename || !body.contentBase64) {
          return sendJson(res, 400, { error: 'filename and contentBase64 are required.' });
        }
        const buffer = Buffer.from(body.contentBase64, 'base64');
        const parsed = await parseUploadedResume({ buffer, filename: body.filename });
        const saved = await saveUserResume({
          userId: activeUser.id,
          filename: body.filename,
          mimeType: body.mimeType || 'application/octet-stream',
          contentBase64: body.contentBase64,
          rawText: parsed.rawText || parsed.profile?.rawResumeText || '',
          parsedProfile: parsed.profile,
        });
        if (activeUser.id === DEFAULT_LOCAL_USER_ID) writeJson(cfg.profilePath, parsed.profile);
        const prefs = await getUserPreferences(activeUser.id);
        const ragIndex = await indexUserResumeRag({
          userId: activeUser.id,
          docId: saved.id || 'active-resume',
          profile: parsed.profile,
          prefs,
          llm: new LlmClient(),
        }).catch(() => null);
        return sendJson(res, 200, {
          usedLlm: parsed.usedLlm,
          profile: parsed.profile,
          ragIndex,
          storedResume: {
            id: saved.id,
            filename: saved.filename,
            updatedAt: saved.updatedAt,
            versionCount: saved.versionCount,
          },
        });
      }

      if (req.method === 'GET' && pathname === '/api/preferences') {
        const { activeUser } = await resolveActiveContext(req);
        return sendJson(res, 200, await getUserPreferences(activeUser.id));
      }

      if (req.method === 'POST' && pathname === '/api/preferences') {
        const { activeUser } = await resolveActiveContext(req);
        const body = await readBody(req);
        const saved = await saveUserPreferences(activeUser.id, {
          skillsText: body.skillsText ?? body.skills ?? '',
          qualificationsText: body.qualificationsText ?? body.qualifications ?? '',
          targetRolesText: body.targetRolesText ?? body.targetRoles ?? '',
          experienceYears: body.experienceYears ?? null,
          preferredLocation: body.preferredLocation ?? body.location ?? '',
          freeformPreferences: body.freeformPreferences ?? '',
          preferencesJson: body.preferencesJson || {},
        });
        return sendJson(res, 200, { saved: true, preferences: saved });
      }

      if (req.method === 'POST' && pathname === '/api/tailor') {
        const { activeUser, storedResume } = await resolveActiveContext(req);
        const body = await readBody(req);
        const report = await runTailorPipeline({
          jdUrl: body.jdUrl || body.url || '',
          applyUrl: body.applyUrl || '',
          jdText: body.jdText || '',
          company: body.company || '',
          title: body.title || '',
          profileOverride: storedResume?.profile || null,
          userId: activeUser.id,
        });
        await saveApplicationDb(activeUser.id, {
          jobId: report.jobId,
          company: report.job.company,
          title: report.job.title,
          jdUrl: report.job.jdUrl,
          applyUrl: report.job.applyUrl,
          atsScore: report.finalAts.atsScore,
          fitScore: report.finalAts.fitScore,
          slopScore: report.antiSlop.slopScore,
          pdfPath: report.files.pdfPath,
          status: 'tailored',
        });
        return sendJson(res, 200, report);
      }

      if (req.method === 'GET' && pathname.startsWith('/api/report/')) {
        const jobId = decodeURIComponent(pathname.replace('/api/report/', ''));
        const dir = safeJobDir(cfg.outputDir, jobId);
        const report = readJson(path.join(dir, 'report.json'));
        if (!report) return sendJson(res, 404, { error: 'Report not found' });
        return sendJson(res, 200, report);
      }

      if (req.method === 'GET' && pathname.startsWith('/api/pdf/')) {
        const jobId = decodeURIComponent(pathname.replace('/api/pdf/', ''));
        const dir = safeJobDir(cfg.outputDir, jobId);
        const pdfPath = path.join(dir, 'resume.pdf');
        if (!fs.existsSync(pdfPath)) return sendJson(res, 404, { error: 'PDF not found' });
        res.writeHead(200, { 'Content-Type': 'application/pdf' });
        return fs.createReadStream(pdfPath).pipe(res);
      }

      if (req.method === 'GET' && pathname === '/api/discover') {
        return sendJson(res, 200, loadDiscoveredJobs());
      }

      if (req.method === 'POST' && pathname === '/api/discover') {
        const { activeUser, storedResume } = await resolveActiveContext(req);
        const body = await readBody(req);
        const mode = String(body.mode || 'all').toLowerCase();
        const storedPrefs = await getUserPreferences(activeUser.id);

        const effectiveSkills = body.skills || storedPrefs.skillsText || '';
        const effectiveQuals = body.qualifications || storedPrefs.qualificationsText || '';
        const effectiveRoles = body.targetRoles || storedPrefs.targetRolesText || '';
        const effectiveExp =
          body.experienceYears !== undefined && body.experienceYears !== ''
            ? body.experienceYears
            : storedPrefs.experienceYears ?? '';
        const effectiveLocation = body.location || storedPrefs.preferredLocation || '';
        const effectiveFreeform = body.freeformPreferences ?? storedPrefs.freeformPreferences ?? '';

        if (body.savePreferences !== false) {
          await saveUserPreferences(activeUser.id, {
            skillsText: effectiveSkills,
            qualificationsText: effectiveQuals,
            targetRolesText: effectiveRoles,
            experienceYears: effectiveExp === '' ? null : Number(effectiveExp),
            preferredLocation: effectiveLocation,
            freeformPreferences: effectiveFreeform,
          });
        }

        const result = await crawlAndMatchJobs({
          includePrivate: mode === 'all' || mode === 'private',
          includeGovernment: mode === 'all' || mode === 'government' || mode === 'govt',
          skills: effectiveSkills,
          experienceYears: effectiveExp,
          experienceSummary: body.experienceSummary || '',
          qualifications: effectiveQuals,
          targetRoles: effectiveRoles,
          location: effectiveLocation,
          freeformPreferences: effectiveFreeform,
          query: body.query || '',
          boardUrls: Array.isArray(body.boardUrls)
            ? body.boardUrls
            : String(body.boardUrls || '')
                .split(/[\n,]+/)
                .map((s) => s.trim())
                .filter(Boolean),
          minFit: Number(body.minFit || 0),
          includeForeignOnly: Boolean(body.includeForeignOnly),
          includeUnrelatedFields: Boolean(body.includeUnrelatedFields),
          profileOverride: storedResume?.profile || null,
        });
        return sendJson(res, 200, result);
      }

      if (req.method === 'POST' && pathname === '/api/feedback') {
        const { activeUser } = await resolveActiveContext(req);
        const body = await readBody(req);
        if (!body.jobKey || !body.label) {
          return sendJson(res, 400, { error: 'jobKey and label are required.' });
        }
        const saved = await saveJobFeedback({
          userId: activeUser.id,
          jobKey: body.jobKey,
          jobTitle: body.jobTitle || '',
          company: body.company || '',
          sourceType: body.sourceType || 'private',
          label: body.label,
          heuristicScore: body.heuristicScore ?? null,
          features: body.features || {},
        });
        return sendJson(res, 200, saved);
      }

      if (req.method === 'GET' && pathname === '/api/feedback/export') {
        const { activeUser } = await resolveActiveContext(req);
        const rows = await listJobFeedback(activeUser.id);
        return sendJson(res, 200, { count: rows.length, rows });
      }

      // ==================== RAG VECTOR STORE & RETRIEVAL ====================
      if (req.method === 'GET' && pathname === '/api/rag/stats') {
        const { activeUser } = await resolveActiveContext(req);
        const stats = await getRagStats(activeUser.id);
        return sendJson(res, 200, stats);
      }

      if (req.method === 'POST' && pathname === '/api/rag/index') {
        const { activeUser, storedResume } = await resolveActiveContext(req);
        const profile =
          storedResume?.profile ||
          (activeUser.id === DEFAULT_LOCAL_USER_ID && fs.existsSync(cfg.profilePath)
            ? readJson(cfg.profilePath)
            : null);
        if (!profile) {
          return sendJson(res, 404, { error: 'Upload or save a resume before indexing RAG vectors.' });
        }
        const prefs = await getUserPreferences(activeUser.id);
        const indexed = await indexUserResumeRag({
          userId: activeUser.id,
          docId: storedResume?.id || 'active-resume',
          profile,
          prefs,
          llm: new LlmClient(),
        });
        const stats = await getRagStats(activeUser.id);
        return sendJson(res, 200, { ...indexed, stats });
      }

      if (req.method === 'POST' && pathname === '/api/rag/query') {
        const { activeUser, storedResume } = await resolveActiveContext(req);
        const body = await readBody(req);
        if (!body.query || !String(body.query).trim()) {
          return sendJson(res, 400, { error: 'query is required.' });
        }
        // Auto-index resume once if vector table is empty for this user
        let stats = await getRagStats(activeUser.id);
        if (stats.totalChunks === 0) {
          const profile =
            storedResume?.profile ||
            (activeUser.id === DEFAULT_LOCAL_USER_ID && fs.existsSync(cfg.profilePath)
              ? readJson(cfg.profilePath)
              : null);
          if (profile) {
            const prefs = await getUserPreferences(activeUser.id);
            await indexUserResumeRag({
              userId: activeUser.id,
              docId: storedResume?.id || 'active-resume',
              profile,
              prefs,
              llm: new LlmClient(),
            });
          }
        }
        const result = await answerRagQuery({
          query: String(body.query).trim(),
          userId: activeUser.id,
          docTypes: Array.isArray(body.docTypes) ? body.docTypes : null,
          topK: Number(body.topK || 5),
          llm: new LlmClient(),
        });
        return sendJson(res, 200, result);
      }

      if (req.method === 'POST' && pathname === '/api/applications/status') {
        const { activeUser } = await resolveActiveContext(req);
        const body = await readBody(req);
        if (!body.jobId || !body.status) {
          return sendJson(res, 400, { error: 'jobId and status are required' });
        }
        const appliedAt = body.status === 'applied' ? new Date().toISOString() : undefined;
        saveApplicationRecord({ jobId: body.jobId, status: body.status, appliedAt });
        const dbApps = await saveApplicationDb(activeUser.id, { jobId: body.jobId, status: body.status, appliedAt });
        return sendJson(res, 200, { applications: dbApps });
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      sendJson(res, 500, { error: err.message });
    }
  });
}

const isMainModule =
  Boolean(process.argv[1]) &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (isMainModule) {
  const cfg = getConfig();
  const server = createServer();
  server.listen(cfg.port, '127.0.0.1', () => {
    console.log(`Volatile UI running locally at http://127.0.0.1:${cfg.port}`);
  });
}
