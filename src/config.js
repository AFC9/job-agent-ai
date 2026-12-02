import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..');

dotenv.config({ path: path.join(ROOT_DIR, '.env') });

export function getConfig() {
  return {
    rootDir: ROOT_DIR,
    dataDir: path.join(ROOT_DIR, 'data'),
    outputDir: path.join(ROOT_DIR, 'output'),
    browserProfileDir: path.join(ROOT_DIR, '.browser-profile'),
    profilePath: path.join(ROOT_DIR, 'data', 'profile.json'),
    exampleProfilePath: path.join(ROOT_DIR, 'data', 'profile.example.json'),
    jobsPath: path.join(ROOT_DIR, 'data', 'jobs.json'),
    applicationsPath: path.join(ROOT_DIR, 'data', 'applications.json'),
    llm: {
      provider: (process.env.LLM_PROVIDER || 'ollama').toLowerCase(),
      ollamaBaseUrl: process.env.OLLAMA_BASE_URL || 'http://localhost:11434',
      ollamaModel: process.env.OLLAMA_MODEL || 'llama3.1:8b',
      geminiApiKey: process.env.GEMINI_API_KEY || '',
      geminiModel: process.env.GEMINI_MODEL || 'gemini-2.5-flash',
      openaiBaseUrl: (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, ''),
      openaiApiKey: process.env.OPENAI_API_KEY || '',
      openaiModel: process.env.OPENAI_MODEL || 'gpt-4o-mini',
    },
    browser: {
      headless: process.env.HEADLESS === 'true',
      executablePath: process.env.BROWSER_EXECUTABLE_PATH || undefined,
      cdpUrl: process.env.CHROME_CDP_URL || 'http://127.0.0.1:9222',
    },
    port: Number(process.env.PORT || 3456),
  };
}
