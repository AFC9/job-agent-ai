import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { getConfig } from './config.js';
import { runTailorPipeline } from './core/pipeline.js';
import { parseUploadedResume } from './core/resumeParser.js';
import { ensureDir, loadApplications, loadProfile, readJson, saveApplicationRecord, writeJson } from './core/store.js';
import { isChromeCdpAvailable, launchAssistedApplication } from './browser/applicator.js';

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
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
  const uiHtmlPath = path.join(cfg.rootDir, 'src', 'ui', 'index.html');

  return http.createServer(async (req, res) => {
    const urlObj = new URL(req.url, `http://127.0.0.1:${cfg.port}`);
    const pathname = urlObj.pathname;

    try {
      if (req.method === 'GET' && pathname === '/') {
        const html = fs.readFileSync(uiHtmlPath, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(html);
      }

      if (req.method === 'GET' && pathname === '/api/status') {
        const hasProfile = fs.existsSync(cfg.profilePath);
        const profile = hasProfile ? readJson(cfg.profilePath) : null;
        const chromeCdpReady = await isChromeCdpAvailable(cfg.browser.cdpUrl);
        return sendJson(res, 200, {
          hasProfile,
          profileSummary: profile
            ? {
                fullName: profile.basics?.fullName || '',
                email: profile.basics?.email || '',
                phone: profile.basics?.phone || '',
                skillsCount: Object.values(profile.skills || {}).flat().length,
                sourceFilename: profile.sourceFilename || 'profile.json',
              }
            : null,
          chromeCdpReady,
          llmProvider: cfg.llm.provider,
          applications: loadApplications().reverse(),
        });
      }

      if (req.method === 'GET' && pathname === '/api/profile') {
        if (!fs.existsSync(cfg.profilePath)) {
          return sendJson(res, 404, { error: 'No resume uploaded yet.' });
        }
        return sendJson(res, 200, readJson(cfg.profilePath));
      }

      if (req.method === 'POST' && pathname === '/api/profile') {
        const body = await readBody(req);
        if (!body || !body.basics) {
          return sendJson(res, 400, { error: 'Invalid profile JSON.' });
        }
        writeJson(cfg.profilePath, body);
        return sendJson(res, 200, { saved: true, profile: body });
      }

      if (req.method === 'POST' && pathname === '/api/profile/upload') {
        const body = await readBody(req);
        if (!body.filename || !body.contentBase64) {
          return sendJson(res, 400, { error: 'filename and contentBase64 are required.' });
        }
        const buffer = Buffer.from(body.contentBase64, 'base64');
        const parsed = await parseUploadedResume({ buffer, filename: body.filename });
        writeJson(cfg.profilePath, parsed.profile);
        return sendJson(res, 200, {
          usedLlm: parsed.usedLlm,
          profile: parsed.profile,
        });
      }

      if (req.method === 'POST' && pathname === '/api/chrome/launch') {
        const chromeBin =
          cfg.browser.executablePath && fs.existsSync(cfg.browser.executablePath)
            ? cfg.browser.executablePath
            : '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
        if (!fs.existsSync(chromeBin)) {
          return sendJson(res, 400, { error: `Google Chrome not found at ${chromeBin}` });
        }
        const userDataDir = path.join(cfg.rootDir, '.chrome-cdp-profile');
        ensureDir(userDataDir);
        const child = spawn(
          chromeBin,
          ['--remote-debugging-port=9222', `--user-data-dir=${userDataDir}`, '--no-first-run'],
          { detached: true, stdio: 'ignore' }
        );
        child.unref();
        return sendJson(res, 200, {
          launched: true,
          message: 'Launched Google Chrome on port 9222. Sign in to Google once in that window; all job forms will open as new tabs there.',
        });
      }

      if (req.method === 'POST' && pathname === '/api/tailor') {
        const body = await readBody(req);
        const report = await runTailorPipeline({
          jdUrl: body.jdUrl || body.url || '',
          applyUrl: body.applyUrl || '',
          jdText: body.jdText || '',
          company: body.company || '',
          title: body.title || '',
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

      if (req.method === 'POST' && pathname === '/api/apply') {
        const body = await readBody(req);
        const dir = safeJobDir(cfg.outputDir, body.jobId);
        const report = readJson(path.join(dir, 'report.json'));
        if (!report) return sendJson(res, 404, { error: 'Tailored report not found' });

        const jdUrl = body.jdUrl || report.job?.jdUrl || '';
        const applyUrl = body.applyUrl || report.job?.applyUrl || '';
        if (!jdUrl && !applyUrl) {
          return sendJson(res, 400, { error: 'Provide either a Job Description URL or an Application Form URL.' });
        }

        const profile = loadProfile();
        const result = await launchAssistedApplication({
          jdUrl,
          applyUrl,
          profile,
          resumePdfPath: report.files.pdfPath,
          coverNote: report.coverNote,
          job: report.job,
          interactiveWait: false,
        });

        saveApplicationRecord({ jobId: report.jobId, status: 'drafted' });
        return sendJson(res, 200, result);
      }

      if (req.method === 'POST' && pathname === '/api/applications/status') {
        const body = await readBody(req);
        if (!body.jobId || !body.status) {
          return sendJson(res, 400, { error: 'jobId and status are required' });
        }
        const apps = saveApplicationRecord({
          jobId: body.jobId,
          status: body.status,
          appliedAt: body.status === 'applied' ? new Date().toISOString() : undefined,
        });
        return sendJson(res, 200, { applications: apps.reverse() });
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
    console.log(`Job Apply Agent UI running locally at http://127.0.0.1:${cfg.port}`);
  });
}
