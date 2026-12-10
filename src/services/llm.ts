import type { DB } from '../db/index.js';
import { getSettings, type LlmProvider } from './settings.js';

export interface LlmJsonRequest {
  systemPrompt: string;
  userPrompt: string;
  timeoutMs?: number;
  temperature?: number;
  maxTokens?: number;
}

export type LlmJsonResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string; disabled?: boolean };

const DEFAULT_MODELS: Record<Exclude<LlmProvider, 'disabled'>, string> = {
  openai: 'gpt-4o-mini',
  anthropic: 'claude-3-5-haiku-latest',
  gemini: 'gemini-2.0-flash',
};

/**
 * Strip optional ```json ... ``` markdown fences and parse JSON cleanly.
 */
export function parseLlmJson<T>(rawText: string): T {
  const trimmed = rawText.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  return JSON.parse(candidate) as T;
}

/**
 * Fail-safe JSON LLM caller. Never throws; returns `{ ok: false }` when disabled,
 * unconfigured, timed out, or malformed.
 */
export async function callLlmJson<T>(
  db: DB,
  req: LlmJsonRequest,
  fetchFn: typeof fetch = fetch,
): Promise<LlmJsonResult<T>> {
  const settings = getSettings(db);
  const provider = settings.llm_provider;

  if (provider === 'disabled') {
    return { ok: false, error: 'LLM provider is disabled', disabled: true };
  }

  const apiKey = settings.llm_api_key.trim();
  // Allow keyless local OpenAI-compatible servers (e.g. Ollama) when a custom base URL is set
  const isLocalOpenAiCompat = provider === 'openai' && Boolean(settings.llm_base_url);
  if (!apiKey && !isLocalOpenAiCompat) {
    return { ok: false, error: 'LLM API key is not configured', disabled: true };
  }

  const model = settings.llm_model.trim() || DEFAULT_MODELS[provider];
  const timeoutMs = req.timeoutMs ?? 20_000;
  const temperature = req.temperature ?? 0.2;
  const maxTokens = req.maxTokens ?? 2048;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    let rawContent = '';

    if (provider === 'openai') {
      const base = settings.llm_base_url || 'https://api.openai.com/v1';
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

      const res = await fetchFn(`${base}/chat/completions`, {
        method: 'POST',
        signal: controller.signal,
        headers,
        body: JSON.stringify({
          model,
          temperature,
          ...(req.maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: req.systemPrompt },
            { role: 'user', content: req.userPrompt },
          ],
        }),
      });
      if (!res.ok) {
        return { ok: false, error: `OpenAI-compatible API error: HTTP ${res.status}` };
      }
      const body = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      rawContent = body.choices?.[0]?.message?.content ?? '';
    } else if (provider === 'anthropic') {
      const base = settings.llm_base_url || 'https://api.anthropic.com/v1';
      const res = await fetchFn(`${base}/messages`, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model,
          max_tokens: maxTokens,
          temperature,
          system: req.systemPrompt,
          messages: [{ role: 'user', content: req.userPrompt }],
        }),
      });
      if (!res.ok) {
        return { ok: false, error: `Anthropic API error: HTTP ${res.status}` };
      }
      const body = (await res.json()) as {
        content?: Array<{ type?: string; text?: string }>;
      };
      rawContent = body.content?.find((b) => b.type === 'text')?.text ?? '';
    } else if (provider === 'gemini') {
      const base = settings.llm_base_url || 'https://generativelanguage.googleapis.com/v1beta';
      const url = `${base}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const res = await fetchFn(url, {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: req.systemPrompt }] },
          contents: [{ role: 'user', parts: [{ text: req.userPrompt }] }],
          generationConfig: {
            temperature,
            maxOutputTokens: maxTokens,
            responseMimeType: 'application/json',
          },
        }),
      });
      if (!res.ok) {
        return { ok: false, error: `Gemini API error: HTTP ${res.status}` };
      }
      const body = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      rawContent = body.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
    }

    if (!rawContent.trim()) {
      return { ok: false, error: 'LLM returned empty response' };
    }

    const parsed = parseLlmJson<T>(rawContent);
    return { ok: true, data: parsed };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}
