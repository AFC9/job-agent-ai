import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..');

dotenv.config({ path: path.join(ROOT_DIR, '.env') });

function resolveUserPath(value, fallback) {
  if (!value) return fallback;
  const expanded = value.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : value;
  return path.resolve(expanded);
}

export function getConfig() {
  return {
    rootDir: ROOT_DIR,
    backendDir: __dirname,
    frontendDir: path.join(ROOT_DIR, 'frontend'),
    dataDir: path.join(ROOT_DIR, 'data'),
    outputDir: path.join(ROOT_DIR, 'output'),
    browserProfileDir: resolveUserPath(
      process.env.CHROME_USER_DATA_DIR,
      path.join(ROOT_DIR, '.browser-profile')
    ),
    profilePath: path.join(ROOT_DIR, 'data', 'profile.json'),
    exampleProfilePath: path.join(ROOT_DIR, 'data', 'profile.example.json'),
    jobsPath: path.join(ROOT_DIR, 'data', 'jobs.json'),
    discoveredJobsPath: path.join(ROOT_DIR, 'data', 'discovered-jobs.json'),
    applicationsPath: path.join(ROOT_DIR, 'data', 'applications.json'),
    db: {
      databaseUrl: process.env.DATABASE_URL || '',
      sqlitePath: resolveUserPath(process.env.SQLITE_PATH, path.join(ROOT_DIR, 'data', 'volatile.db')),
    },
    auth: {
      secret: process.env.AUTH_SECRET || 'volatile-local-dev-secret-change-in-prod',
      sessionTtlDays: Number(process.env.SESSION_TTL_DAYS || 30),
      otpDeliveryMode: process.env.OTP_DELIVERY_MODE || 'auto',
      googleClientId: process.env.GOOGLE_CLIENT_ID || '',
      googleClientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
      googleRedirectUri: process.env.GOOGLE_REDIRECT_URI || '',
      twilioAccountSid: process.env.TWILIO_ACCOUNT_SID || '',
      twilioAuthToken: process.env.TWILIO_AUTH_TOKEN || '',
      twilioFromNumber: process.env.TWILIO_FROM_NUMBER || '',
      resendApiKey: process.env.RESEND_API_KEY || '',
      otpFromEmail: process.env.OTP_FROM_EMAIL || 'Volatile <onboarding@resend.dev>',
    },
    llm: {
      provider: (process.env.LLM_PROVIDER || 'ollama').toLowerCase(),
      ollamaBaseUrl: process.env.OLLAMA_BASE_URL || 'http://localhost:11434',
      ollamaModel: process.env.OLLAMA_MODEL || 'llama3.1:8b',
      ollamaEmbedModel: process.env.OLLAMA_EMBED_MODEL || 'nomic-embed-text',
      geminiApiKey: process.env.GEMINI_API_KEY || '',
      geminiModel: process.env.GEMINI_MODEL || 'gemini-2.5-flash',
      geminiEmbedModel: process.env.GEMINI_EMBED_MODEL || 'text-embedding-004',
      openaiBaseUrl: (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, ''),
      openaiApiKey: process.env.OPENAI_API_KEY || '',
      openaiModel: process.env.OPENAI_MODEL || 'gpt-4o-mini',
      openaiEmbedModel: process.env.OPENAI_EMBED_MODEL || 'text-embedding-3-small',
    },
    browser: {
      headless: process.env.HEADLESS === 'true',
      executablePath: process.env.BROWSER_EXECUTABLE_PATH || undefined,
      cdpUrl: process.env.CHROME_CDP_URL || 'http://127.0.0.1:9222',
      profileDirectory: process.env.CHROME_PROFILE_DIRECTORY || '',
    },
    port: Number(process.env.PORT || 3456),
  };
}
