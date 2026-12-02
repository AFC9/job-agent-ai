import { getConfig } from '../config.js';

/**
 * Strips markdown code fences if an LLM wraps JSON in ```json ... ```.
 */
export function extractJson(rawText) {
  const trimmed = String(rawText || '').trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;

  const firstBrace = candidate.indexOf('{');
  const firstBracket = candidate.indexOf('[');
  let start = -1;
  if (firstBrace !== -1 && firstBracket !== -1) {
    start = Math.min(firstBrace, firstBracket);
  } else {
    start = Math.max(firstBrace, firstBracket);
  }

  const slice = start >= 0 ? candidate.slice(start) : candidate;
  return JSON.parse(slice);
}

/**
 * Unified local/cloud LLM client supporting Ollama, Gemini, and OpenAI-compatible APIs.
 */
export class LlmClient {
  constructor(overrides = {}) {
    const cfg = getConfig().llm;
    this.provider = (overrides.provider || cfg.provider || 'ollama').toLowerCase();
    this.cfg = { ...cfg, ...overrides };
  }

  async complete({ system, prompt, temperature = 0.2, json = false }) {
    if (this.provider === 'mock') {
      throw new Error('Mock LLM client must be overridden in tests.');
    }

    if (this.provider === 'ollama') {
      return this.#callOllama({ system, prompt, temperature, json });
    }
    if (this.provider === 'gemini') {
      return this.#callGemini({ system, prompt, temperature, json });
    }
    if (this.provider === 'openai') {
      return this.#callOpenAI({ system, prompt, temperature, json });
    }

    throw new Error(`Unsupported LLM_PROVIDER "${this.provider}". Use "ollama", "gemini", or "openai".`);
  }

  async completeJson(args) {
    const raw = await this.complete({ ...args, json: true });
    return extractJson(raw);
  }

  async #callOllama({ system, prompt, temperature, json }) {
    const url = `${this.cfg.ollamaBaseUrl.replace(/\/+$/, '')}/api/chat`;
    const body = {
      model: this.cfg.ollamaModel,
      stream: false,
      options: { temperature },
      messages: [
        ...(system ? [{ role: 'system', content: system }] : []),
        { role: 'user', content: prompt },
      ],
    };
    if (json) body.format = 'json';

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Ollama error (${res.status}): ${text}. Is Ollama running locally ("ollama serve")?`);
    }
    const data = await res.json();
    return data?.message?.content ?? '';
  }

  async #callGemini({ system, prompt, temperature, json }) {
    if (!this.cfg.geminiApiKey) {
      throw new Error('GEMINI_API_KEY is missing in .env');
    }
    const model = this.cfg.geminiModel;
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(this.cfg.geminiApiKey)}`;
    const body = {
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: {
        temperature,
        ...(json ? { responseMimeType: 'application/json' } : {}),
      },
    };
    if (system) {
      body.systemInstruction = { parts: [{ text: system }] };
    }

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Gemini API error (${res.status}): ${text}`);
    }
    const data = await res.json();
    return data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') ?? '';
  }

  async #callOpenAI({ system, prompt, temperature, json }) {
    if (!this.cfg.openaiApiKey && this.cfg.openaiBaseUrl.includes('api.openai.com')) {
      throw new Error('OPENAI_API_KEY is missing in .env');
    }
    const url = `${this.cfg.openaiBaseUrl}/chat/completions`;
    const body = {
      model: this.cfg.openaiModel,
      temperature,
      messages: [
        ...(system ? [{ role: 'system', content: system }] : []),
        { role: 'user', content: prompt },
      ],
      ...(json ? { response_format: { type: 'json_object' } } : {}),
    };

    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(this.cfg.openaiApiKey ? { Authorization: `Bearer ${this.cfg.openaiApiKey}` } : {}),
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`OpenAI-compatible API error (${res.status}): ${text}`);
    }
    const data = await res.json();
    return data?.choices?.[0]?.message?.content ?? '';
  }
}
