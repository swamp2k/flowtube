import { createPaseoClient, type PaseoClientConfig } from '@getpaseo/client';
import type { DB } from '../db/index.js';
import { getSettings, type LlmProvider } from './settings.js';

export interface PaseoAgentHandleLike {
  readonly id: string;
  readonly workspaceId: string | null;
  waitForFinish(timeoutMs?: number): Promise<{
    status: 'idle' | 'permission' | 'error' | 'timeout';
    lastMessage?: string | null;
    error?: string | null;
  }>;
  timeline?: {
    refetch(options?: { direction?: 'tail' | 'before' | 'after'; limit?: number }): Promise<{
      entries?: Array<{ item?: { type?: string; text?: string } }>;
    }>;
  };
  archive(): Promise<unknown>;
}

export interface PaseoClientLike {
  connect(): Promise<void>;
  close(): Promise<void>;
  providers: {
    listAvailable(): Promise<{
      providers: Array<{ provider: string; available: boolean }>;
    }>;
    listModels(provider: string): Promise<{
      models?: Array<{ id: string; isDefault?: boolean; isSelectable?: boolean }>;
    }>;
  };
  agents: {
    create(options: {
      config: {
        provider: string;
        thinkingOptionId?: string;
      };
      cwd: string;
      title?: string;
      prompt?: string;
      background?: boolean;
      labels?: Record<string, string>;
    }): Promise<PaseoAgentHandleLike>;
  };
  workspaces: {
    archive(workspaceId: string): Promise<unknown>;
  };
}

export type PaseoClientFactory = (config: PaseoClientConfig) => PaseoClientLike;

export interface LlmJsonRequest {
  systemPrompt: string;
  userPrompt: string;
  timeoutMs?: number;
  temperature?: number;
  maxTokens?: number;
  paseoClientFactory?: PaseoClientFactory;
}

export type LlmJsonResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string; disabled?: boolean };

const DEFAULT_MODELS: Record<Exclude<LlmProvider, 'disabled'>, string> = {
  openai: 'gpt-4o-mini',
  anthropic: 'claude-3-5-haiku-latest',
  gemini: 'gemini-2.0-flash',
  paseo: 'antigravity',
};

const defaultPaseoClientFactory: PaseoClientFactory = (config) => createPaseoClient(config);

/**
 * Parse JSON cleanly: try direct JSON.parse first, then fall back to stripping
 * ```json ... ``` markdown fences or surrounding prose.
 */
export function parseLlmJson<T>(rawText: string): T {
  const trimmed = rawText.trim();
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    // Try extracting a fenced JSON block if the model wrapped its reply in markdown
    const fenced = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(trimmed);
    const candidate = fenced ? fenced[1].trim() : trimmed;
    try {
      return JSON.parse(candidate) as T;
    } catch {
      // Fallback: extract outermost JSON object if brief prose surrounds it
      const firstBrace = candidate.indexOf('{');
      const lastBrace = candidate.lastIndexOf('}');
      if (firstBrace !== -1 && lastBrace > firstBrace) {
        return JSON.parse(candidate.slice(firstBrace, lastBrace + 1)) as T;
      }
      throw new Error('Failed to parse JSON from LLM output');
    }
  }
}

/**
 * Normalize a Paseo daemon host string (e.g. "http://192.168.50.50:6767" -> "192.168.50.50:6767").
 */
export function normalizePaseoHost(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (/^(?:https?|wss?):\/\//i.test(trimmed)) {
    return trimmed.replace(/^(?:https?|wss?):\/\//i, '').replace(/\/ws$/i, '');
  }
  return trimmed.replace(/\/ws$/i, '');
}

/**
 * Normalize a Paseo daemon host/URL into a WebSocket endpoint ending with `/ws`.
 */
export function normalizePaseoWsUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';

  let url: string;
  if (/^wss?:\/\//i.test(trimmed)) {
    url = trimmed;
  } else if (/^https:\/\//i.test(trimmed)) {
    url = trimmed.replace(/^https:\/\//i, 'wss://');
  } else if (/^http:\/\//i.test(trimmed)) {
    url = trimmed.replace(/^http:\/\//i, 'ws://');
  } else {
    url = `ws://${trimmed}`;
  }

  return /\/ws$/i.test(url) ? url : `${url}/ws`;
}

async function resolvePaseoProviderModel(client: PaseoClientLike, rawProviderModel: string): Promise<string> {
  const trimmed = rawProviderModel.trim();
  if (trimmed.includes('/')) return trimmed;

  const { models } = await client.providers.listModels(trimmed);
  const chosen =
    models?.find((m) => m.isDefault && m.isSelectable !== false) ??
    models?.find((m) => m.isSelectable !== false) ??
    models?.[0];

  if (!chosen?.id) {
    throw new Error(
      `Could not resolve a default model for Paseo provider "${trimmed}". Specify "provider/model" in settings.`,
    );
  }
  return `${trimmed}/${chosen.id}`;
}

/**
 * Test connectivity to a Paseo daemon via `@getpaseo/client`.
 */
export async function testPaseoConnection(
  host: string,
  password = '',
  paseoClientFactory: PaseoClientFactory = defaultPaseoClientFactory,
): Promise<{ ok: boolean; daemonVersion?: string; providers?: string[]; error?: string }> {
  const wsUrl = normalizePaseoWsUrl(host);
  if (!wsUrl) {
    return { ok: false, error: 'Paseo daemon host is required (e.g. 192.168.50.50:6767).' };
  }

  const client = paseoClientFactory({
    url: wsUrl,
    ...(password.trim() ? { password: password.trim() } : {}),
    connectTimeoutMs: 10_000,
    reconnect: { enabled: false },
  });

  try {
    await client.connect();
    const data = await client.providers.listAvailable();
    const availableProviders = (data.providers ?? [])
      .filter((p) => p.available)
      .map((p) => p.provider);
    return {
      ok: true,
      providers: availableProviders,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    try {
      await client.close();
    } catch {
      // best-effort cleanup
    }
  }
}

async function callPaseoLlmJson<T>(params: {
  host: string;
  password: string;
  providerModel: string;
  systemPrompt: string;
  userPrompt: string;
  timeoutMs: number;
  paseoClientFactory: PaseoClientFactory;
}): Promise<LlmJsonResult<T>> {
  const { host, password, providerModel, systemPrompt, userPrompt, timeoutMs, paseoClientFactory } = params;
  const wsUrl = normalizePaseoWsUrl(host);
  if (!wsUrl) {
    return { ok: false, error: 'Paseo daemon host is not configured', disabled: true };
  }

  // Paseo agent runs need extra startup + reasoning headroom compared to raw HTTP API calls
  const effectiveTimeoutMs = Math.max(timeoutMs * 3, 180_000);

  const client = paseoClientFactory({
    url: wsUrl,
    ...(password.trim() ? { password: password.trim() } : {}),
    connectTimeoutMs: 15_000,
    reconnect: { enabled: false },
  });

  let agent: PaseoAgentHandleLike | null = null;

  try {
    await client.connect();

    const resolvedProviderModel = await resolvePaseoProviderModel(client, providerModel);

    const combinedPrompt = [
      'SYSTEM INSTRUCTIONS (follow strictly; do NOT invoke any tools or edit files; reply ONLY with valid JSON):',
      systemPrompt,
      '',
      'USER REQUEST:',
      userPrompt,
    ].join('\n');

    const useLowThinking = resolvedProviderModel.startsWith('antigravity/');

    // Create a true background agent (`background: true`): hidden from lists/tabs AND raises no push notifications.
    // Paseo automatically marks the created workspace as background too.
    agent = await client.agents.create({
      config: {
        provider: resolvedProviderModel,
        ...(useLowThinking ? { thinkingOptionId: 'low' } : {}),
      },
      cwd: '/tmp',
      title: 'FlowTube JSON',
      prompt: combinedPrompt,
      background: true,
      labels: { 'flowtube.role': 'llm-json' },
    });

    const result = await agent.waitForFinish(effectiveTimeoutMs);
    if (result.status !== 'idle') {
      return {
        ok: false,
        error: `Paseo agent finished with status "${result.status}"${result.error ? `: ${result.error}` : ''}`,
      };
    }

    let lastText = result.lastMessage?.trim() ?? '';
    if (!lastText && agent.timeline) {
      const timeline = await agent.timeline.refetch({ direction: 'tail', limit: 50 });
      const entries = timeline.entries ?? [];
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const item = entries[i]?.item;
        if (item?.type === 'assistant_message' && typeof item.text === 'string' && item.text.trim()) {
          lastText = item.text.trim();
          break;
        }
      }
    }

    if (!lastText) {
      return { ok: false, error: 'Paseo agent returned no assistant_message text' };
    }

    const parsed = parseLlmJson<T>(lastText);
    return { ok: true, data: parsed };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    // Clean up ephemeral background agent & its background workspace
    if (agent) {
      try {
        await agent.archive();
      } catch {
        // best-effort cleanup
      }
      if (agent.workspaceId) {
        try {
          await client.workspaces.archive(agent.workspaceId);
        } catch {
          // best-effort cleanup
        }
      }
    }
    try {
      await client.close();
    } catch {
      // best-effort cleanup
    }
  }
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

  const model = settings.llm_model.trim() || DEFAULT_MODELS[provider];
  const timeoutMs = req.timeoutMs ?? 20_000;
  const temperature = req.temperature ?? 0.2;
  const maxTokens = req.maxTokens ?? 2048;

  // Subscription-backed Paseo daemon provider (SDK-based, silent background agents)
  if (provider === 'paseo') {
    return await callPaseoLlmJson<T>({
      host: settings.llm_base_url,
      password: settings.llm_api_key,
      providerModel: model,
      systemPrompt: req.systemPrompt,
      userPrompt: req.userPrompt,
      timeoutMs,
      paseoClientFactory: req.paseoClientFactory ?? defaultPaseoClientFactory,
    });
  }

  const apiKey = settings.llm_api_key.trim();
  // Allow keyless local OpenAI-compatible servers (e.g. Ollama) when a custom base URL is set
  const isLocalOpenAiCompat = provider === 'openai' && Boolean(settings.llm_base_url);
  if (!apiKey && !isLocalOpenAiCompat) {
    return { ok: false, error: 'LLM API key is not configured', disabled: true };
  }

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
