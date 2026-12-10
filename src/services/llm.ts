import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { DB } from '../db/index.js';
import { getSettings, type LlmProvider } from './settings.js';

const execFileAsync = promisify(execFile);

export type PaseoExecFn = (
  args: string[],
  timeoutMs: number,
  extraEnv?: Record<string, string>,
) => Promise<string>;

export interface LlmJsonRequest {
  systemPrompt: string;
  userPrompt: string;
  timeoutMs?: number;
  temperature?: number;
  maxTokens?: number;
  paseoExecFn?: PaseoExecFn;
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

const defaultPaseoExec: PaseoExecFn = async (args, timeoutMs, extraEnv) => {
  const { stdout } = await execFileAsync('paseo', args, {
    timeout: timeoutMs,
    maxBuffer: 10 * 1024 * 1024,
    env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
  });
  return stdout;
};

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
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed.replace(/^https?:\/\//i, '');
  }
  return trimmed;
}

/**
 * Test connectivity to a Paseo daemon via `paseo --host <host> status --json`.
 */
export async function testPaseoConnection(
  host: string,
  password = '',
  paseoExecFn: PaseoExecFn = defaultPaseoExec,
): Promise<{ ok: boolean; daemonVersion?: string; providers?: string[]; error?: string }> {
  const normalized = normalizePaseoHost(host);
  if (!normalized) {
    return { ok: false, error: 'Paseo daemon host is required (e.g. 192.168.50.50:6767).' };
  }
  const extraEnv = password.trim() ? { PASEO_PASSWORD: password.trim() } : undefined;
  try {
    const out = await paseoExecFn(['--host', normalized, 'status', '--json'], 10_000, extraEnv);
    const data = parseLlmJson<{
      daemonVersion?: string;
      connectedDaemon?: string;
      providers?: Array<{ provider: string; available: boolean }>;
    }>(out);
    const availableProviders = (data.providers ?? [])
      .filter((p) => p.available)
      .map((p) => p.provider);
    return {
      ok: true,
      daemonVersion: data.daemonVersion,
      providers: availableProviders,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function callPaseoLlmJson<T>(params: {
  host: string;
  password: string;
  providerModel: string;
  systemPrompt: string;
  userPrompt: string;
  timeoutMs: number;
  paseoExecFn: PaseoExecFn;
}): Promise<LlmJsonResult<T>> {
  const { host, password, providerModel, systemPrompt, userPrompt, timeoutMs, paseoExecFn } = params;
  const normalizedHost = normalizePaseoHost(host);
  if (!normalizedHost) {
    return { ok: false, error: 'Paseo daemon host is not configured', disabled: true };
  }

  const extraEnv = password.trim() ? { PASEO_PASSWORD: password.trim() } : undefined;

  // Paseo agent runs need extra startup + reasoning headroom compared to raw HTTP API calls
  const effectiveTimeoutMs = Math.max(timeoutMs * 3, 180_000);
  const waitSec = Math.max(60, Math.ceil(effectiveTimeoutMs / 1000));

  let workspaceId = '';
  let agentId = '';

  try {
    // 1. Create a hidden background workspace so ephemeral FlowTube runs never clutter Paseo UI
    const wsOut = await paseoExecFn(
      [
        '--host',
        normalizedHost,
        'workspace',
        'create',
        '--isolation',
        'local',
        '--path',
        '/tmp',
        '--background',
        '--title',
        'FlowTube LLM',
        '--json',
      ],
      15_000,
      extraEnv,
    );
    const wsData = parseLlmJson<{ id?: string; workspaceId?: string; workspace?: { id?: string } }>(wsOut);
    workspaceId = wsData.id || wsData.workspaceId || wsData.workspace?.id || '';

    // 2. Run a single-turn prompt with no tool usage requested and wait for completion
    const combinedPrompt = [
      'SYSTEM INSTRUCTIONS (follow strictly; do NOT invoke any tools or edit files; reply ONLY with valid JSON):',
      systemPrompt,
      '',
      'USER REQUEST:',
      userPrompt,
    ].join('\n');

    const useLowThinking = providerModel.startsWith('antigravity');
    const runArgs = [
      '--host',
      normalizedHost,
      'run',
      ...(workspaceId ? ['--workspace', workspaceId] : ['--cwd', '/tmp']),
      '--provider',
      providerModel,
      ...(useLowThinking ? ['--thinking', 'low'] : []),
      '--title',
      'FlowTube JSON',
      '--wait-timeout',
      `${waitSec}s`,
      '--json',
      combinedPrompt,
    ];

    const runOut = await paseoExecFn(runArgs, effectiveTimeoutMs + 15_000, extraEnv);
    const runData = parseLlmJson<{ agentId?: string; id?: string; status?: string; error?: string }>(runOut);
    agentId = runData.agentId || runData.id || '';
    if (!agentId) {
      return { ok: false, error: 'Paseo did not return an agentId' };
    }
    if (runData.status && runData.status !== 'completed' && runData.status !== 'idle') {
      return {
        ok: false,
        error: `Paseo agent finished with status "${runData.status}"${runData.error ? `: ${runData.error}` : ''}`,
      };
    }

    // 3. Read the agent's final assistant_message from `paseo logs <agentId> --json`
    const logsOut = await paseoExecFn(
      ['--host', normalizedHost, 'logs', agentId, '--json'],
      15_000,
      extraEnv,
    );
    const logsData = parseLlmJson<{
      items?: Array<{ type?: string; text?: string; error?: string; message?: string }>;
    }>(logsOut);

    const assistantItems = (logsData.items ?? []).filter(
      (item) => item.type === 'assistant_message' && typeof item.text === 'string' && item.text.trim(),
    );
    const lastText = assistantItems[assistantItems.length - 1]?.text ?? '';
    if (!lastText.trim()) {
      const errItem = (logsData.items ?? []).find((i) => i.error || i.type === 'error');
      const detail = errItem?.error || errItem?.message || errItem?.text || '';
      return {
        ok: false,
        error: `Paseo agent returned no assistant_message text${detail ? ` (${detail})` : ''}`,
      };
    }

    const parsed = parseLlmJson<T>(lastText);
    return { ok: true, data: parsed };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    // 4. Clean up ephemeral agent & hidden background workspace
    if (agentId) {
      try {
        await paseoExecFn(['--host', normalizedHost, 'delete', agentId], 10_000, extraEnv);
      } catch {
        // best-effort cleanup
      }
    }
    if (workspaceId) {
      try {
        await paseoExecFn(['--host', normalizedHost, 'workspace', 'archive', workspaceId], 10_000, extraEnv);
      } catch {
        // best-effort cleanup
      }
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

  // Subscription-backed Paseo daemon provider (CLI-based, uses optional PASEO_PASSWORD)
  if (provider === 'paseo') {
    return await callPaseoLlmJson<T>({
      host: settings.llm_base_url,
      password: settings.llm_api_key,
      providerModel: model,
      systemPrompt: req.systemPrompt,
      userPrompt: req.userPrompt,
      timeoutMs,
      paseoExecFn: req.paseoExecFn ?? defaultPaseoExec,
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
