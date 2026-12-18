import fs from 'node:fs';
import path from 'node:path';
import { getConfig } from '../config.js';

export function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

export function readJson(filePath, fallback = null) {
  if (!fs.existsSync(filePath)) return fallback;
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

export function writeJson(filePath, data) {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

export function loadProfile(customPath) {
  const cfg = getConfig();
  const target = customPath || cfg.profilePath;
  if (!fs.existsSync(target)) {
    throw new Error(
      `No resume profile found at ${target}. Upload your resume (PDF/DOCX/TXT) in the Web UI or run: npm start -- import-resume <your-resume.pdf>`
    );
  }
  return readJson(target);
}

export function loadJobs() {
  const cfg = getConfig();
  return readJson(cfg.jobsPath, []);
}

export function saveJobs(jobs) {
  const cfg = getConfig();
  writeJson(cfg.jobsPath, jobs);
}

export function loadDiscoveredJobs() {
  const cfg = getConfig();
  return readJson(cfg.discoveredJobsPath, { updatedAt: null, query: null, sources: [], jobs: [] });
}

export function saveDiscoveredJobs(payload) {
  const cfg = getConfig();
  writeJson(cfg.discoveredJobsPath, payload);
}

export function loadApplications() {
  const cfg = getConfig();
  return readJson(cfg.applicationsPath, []);
}

export function saveApplicationRecord(record) {
  const cfg = getConfig();
  const apps = loadApplications();
  const idx = apps.findIndex((a) => a.jobId === record.jobId);
  if (idx >= 0) {
    apps[idx] = { ...apps[idx], ...record, updatedAt: new Date().toISOString() };
  } else {
    apps.push({ ...record, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  }
  writeJson(cfg.applicationsPath, apps);
  return apps;
}
