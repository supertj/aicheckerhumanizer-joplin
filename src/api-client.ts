import { randomUUID } from 'node:crypto';

export const API_BASE = 'https://aicheckerhumanizer.com/api/v1';
export const ACCOUNT_URL = 'https://aicheckerhumanizer.com/account#api';
export const PRICING_URL = 'https://aicheckerhumanizer.com/pricing#api';

export const modeLabels = { standard: 'Standard', academic: 'Academic', casual: 'Casual', concise: 'Concise' };
export type Mode = keyof typeof modeLabels;
export type Strength = 'light' | 'medium' | 'heavy';

interface Credits {
  creditsCharged?: number;
  creditsRemaining?: number;
}

type Label = 'likely_ai' | 'mixed' | 'likely_human';

interface LanguageVerdict {
  language: string;
  words: number;
  label: Label;
}

export interface Detection extends Credits {
  score: number | null;
  verdict: { basis: 'dominant_language'; language: string; label: Label }
    | { basis: 'per_language'; parts: LanguageVerdict[] }
    | null;
  reason?: string | null;
  sentences?: { text: string; color: string | null }[];
}

export interface HumanizeTask extends Credits {
  taskId: string;
  status?: string | null;
  output?: string | null;
  reason?: string;
  message?: string;
  skippedWords?: number;
}

export interface Balance {
  creditsRemaining: number;
  batches?: { remaining: number; expiresAt: string }[];
}

export interface Request {
  url: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
}

export interface Response {
  status: number;
  body: string;
  retryAfter?: string;
}

export type Transport = (request: Request) => Promise<Response>;

export class ApiError extends Error {
  constructor(message: string, readonly action?: 'settings' | 'buyCredits') {
    super(message);
  }
}

type JsonObject = Record<string, unknown>;
type SelectionRequest = { text: string; mode?: Mode; strength?: Strength };
type Endpoint = '/detect' | '/humanize' | '/balance' | `/humanize/${string}`;

const networkError = "Couldn't reach AI Checker Humanizer. Check your connection, then check your credit balance before trying again.";
const pollTimeout = 'We stopped waiting for the rewrite after 10 minutes. It may still finish and use credits. Check your balance before trying again.';
const pollIntervalMs = 3_000;
const terminalStatuses = new Set(['completed', 'partial', 'unchanged', 'failed', 'cancelled']);
const formatInteger = (value: number) => value.toLocaleString('en-US');
const formatCount = (value: number, unit: string) => `${formatInteger(value)} ${unit}${value === 1 ? '' : 's'}`;

function readJson(body: string): JsonObject | undefined {
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as JsonObject;
  } catch {
    // An HTTP error can come from a proxy that returns HTML instead of JSON.
  }
  return undefined;
}

function redact(message: string, key: string): string {
  return key ? message.replaceAll(key, '[redacted]') : message;
}

function isConcurrentDetectionLimit(status: number, body: JsonObject | undefined, endpoint: Endpoint): boolean {
  return endpoint === '/detect' && status === 429 && body?.error === 'rate_limited'
    && body.reason === 'too_many_concurrent';
}

function httpError(
  status: number, body: JsonObject | undefined, endpoint: Endpoint, key: string,
  retryAfterMs: number | undefined, mode: Mode | undefined,
): ApiError {
  if (status === 401) {
    return new ApiError(`Your API key didn't work. It may be mistyped or revoked. Enter it again, or create a new key at ${ACCOUNT_URL}`, 'settings');
  }
  if (status === 410 && endpoint.startsWith('/humanize/')) {
    return new ApiError('This rewrite expired before we could collect it. It may have used credits, so check your balance before running Humanize selection again.');
  }
  if (status === 503) {
    // API docs, Error codes: 503 is temporary and costs no credits.
    return new ApiError('The service is busy right now. No credits were used. Try again in a minute.');
  }

  const code = body?.error;
  if (status === 402 && code === 'insufficient_credits') {
    const message = typeof body?.creditsNeeded === 'number' && typeof body.creditsRemaining === 'number'
      ? `Not enough API credits: this needs ${formatInteger(body.creditsNeeded)} and you have ${formatInteger(body.creditsRemaining)}. No credits were used.`
      : 'Not enough API credits for this request. No credits were used.';
    return new ApiError(message, 'buyCredits');
  }
  if (status === 402 && code === 'trial_paused') {
    return new ApiError('Your trial credits are paused until midnight UTC. Paid credits still work. No credits were used.', 'buyCredits');
  }
  if (status === 429 && code === 'rate_limited') {
    if (isConcurrentDetectionLimit(status, body, endpoint)) {
      return new ApiError('Too many checks are running on your account. Wait for one to finish, then try again. No credits were used.');
    }
    let wait = 'a few minutes';
    if (retryAfterMs !== undefined) {
      wait = retryAfterMs < 60_000
        ? formatCount(Math.ceil(retryAfterMs / 1_000), 'second')
        : `about ${formatCount(Math.ceil(retryAfterMs / 60_000), 'minute')}`;
    }
    return new ApiError(`You've reached the hourly limit for your API key. No credits were used. Try again in ${wait}.`);
  }
  if (status === 429 && code === 'api_paused') {
    return new ApiError('Too many checks or rewrites today ended without a result, so new ones are paused until midnight UTC. No credits were used.');
  }
  if (status === 409 && code === 'busy') {
    return new ApiError('Another rewrite on your account is still running. Wait for it to finish, then try again.');
  }
  if (status === 409 && code === 'in_progress' && endpoint === '/detect') {
    return new ApiError('This check is still running. Wait a moment, then check your credit balance before running it again.');
  }
  if (status === 413 && code === 'too_long') {
    const operation = endpoint === '/detect' ? 'A check' : 'A rewrite';
    const detail = typeof body?.maxWords === 'number'
      ? ` ${operation} takes up to ${formatCount(body.maxWords, 'word')}.` : '';
    return new ApiError(`The selection is too long.${detail} Select less text and try again.`);
  }
  if (status === 413 && code === 'too_many_units') {
    const limit = typeof body?.maxUnits === 'number' ? ` (the limit is ${body.maxUnits})` : '';
    return new ApiError(`This selection splits into too many chunks to rewrite at once${limit}. Select fewer paragraphs, or part of a long one.`);
  }
  if (status === 422 && code === 'language_unsupported') {
    return new ApiError("This text isn't in a language we support. We work with English, Spanish, Portuguese and French.");
  }
  if (status === 422 && code === 'mode_unavailable' && mode) {
    return new ApiError(`The ${modeLabels[mode]} mode isn't available for this language. Choose another rewrite mode in settings.`);
  }
  if (status === 422 && code === 'nothing_to_rewrite') {
    return new ApiError("There's nothing we can rewrite in this selection. Select at least one full sentence.");
  }

  const message = typeof body?.message === 'string' && body.message
    ? redact(body.message, key)
    : `Something went wrong (error ${status}). Try again.`;
  return new ApiError(message);
}

function retryDelay(response: Response, body: JsonObject | undefined, now: number): number | undefined {
  if (typeof body?.retryAfter === 'number' && body.retryAfter >= 0) return body.retryAfter * 1_000;
  const header = response.retryAfter?.trim();
  if (!header) return undefined;
  if (/^\d+$/.test(header)) return Number(header) * 1_000;
  const date = Date.parse(header);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

interface Timing {
  sleep(ms: number): Promise<void>;
  now(): number;
}

const clock: Timing = {
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
  now: () => Date.now(),
};

export class ApiClient {
  constructor(private readonly key: string, private readonly transport: Transport, private readonly timing = clock) {}

  detect(text: string): Promise<Detection> {
    return this.request('/detect', { text });
  }

  startHumanize(text: string, mode: Mode, strength: Strength): Promise<HumanizeTask> {
    return this.request('/humanize', { text, mode, strength });
  }

  async getHumanizeTask(taskId: string, deadline?: number): Promise<HumanizeTask> {
    const task = await this.request<HumanizeTask>(`/humanize/${encodeURIComponent(taskId)}`, undefined, deadline);
    if (typeof task.message === 'string') task.message = redact(task.message, this.key);
    return task;
  }

  getBalance(): Promise<Balance> {
    return this.request('/balance');
  }

  async pollHumanize(initial: HumanizeTask): Promise<HumanizeTask> {
    const deadline = this.timing.now() + 600_000;
    let task = initial;
    while (!terminalStatuses.has(task.status ?? '')) {
      await this.wait(pollIntervalMs, deadline);
      task = await this.getHumanizeTask(initial.taskId, deadline);
    }
    return typeof task.message === 'string' ? { ...task, message: redact(task.message, this.key) } : task;
  }

  private remaining(deadline?: number): number {
    const remaining = deadline === undefined ? Infinity : deadline - this.timing.now();
    if (remaining <= 0) throw new ApiError(pollTimeout);
    return remaining;
  }

  private async wait(ms: number, deadline?: number) {
    await this.timing.sleep(Math.min(ms, this.remaining(deadline)));
    this.remaining(deadline);
  }

  private async request<T>(endpoint: Endpoint, data?: SelectionRequest, deadline?: number): Promise<T> {
    const method = data ? 'POST' : 'GET';
    const taskRequest = endpoint.startsWith('/humanize/');
    const headers: Record<string, string> = { Authorization: `Bearer ${this.key}` };
    if (data) {
      headers['Content-Type'] = 'application/json';
      headers['Idempotency-Key'] = randomUUID();
    }
    const body = data && JSON.stringify(data);
    const timeout = endpoint === '/detect' ? 70_000 : 30_000;

    for (let attempt = 0; ; attempt++) {
      const timeoutMs = Math.min(timeout, this.remaining(deadline));
      let response: Response;
      try {
        response = await this.transport({ url: API_BASE + endpoint, method, headers, body, timeoutMs });
      } catch {
        this.remaining(deadline);
        if (deadline !== undefined) {
          await this.wait(pollIntervalMs, deadline);
          continue;
        }
        if (method !== 'POST' || attempt === 2) throw new ApiError(networkError);
        await this.wait(1_000, deadline);
        continue;
      }
      this.remaining(deadline);

      const json = readJson(response.body);
      const { status } = response;
      if (status >= 200 && status < 300 && json) return json as T;

      const retryAfterMs = retryDelay(response, json, this.timing.now());
      if (deadline !== undefined && status === 404) {
        throw new ApiError("We couldn't find this rewrite anymore. Check your credit balance before running Humanize selection again.");
      }
      if (deadline !== undefined && status !== 401 && status !== 410) {
        const delay = retryAfterMs ?? pollIntervalMs;
        await this.wait(delay <= 30_000 ? delay : pollIntervalMs, deadline);
        continue;
      }
      const retryable = status === 503
        || isConcurrentDetectionLimit(status, json, endpoint)
        || (status === 409 && endpoint === '/detect' && json?.error === 'in_progress')
        || (status === 429 && taskRequest);
      if (retryable && attempt < 2) {
        const delay = retryAfterMs ?? (taskRequest ? pollIntervalMs : 1_000);
        if (delay <= 30_000) {
          await this.wait(delay, deadline);
          continue;
        }
      }
      throw httpError(status, json, endpoint, this.key, retryAfterMs, data?.mode);
    }
  }
}

function creditSummary({ creditsCharged, creditsRemaining }: Credits): string {
  const parts: string[] = [];
  if (creditsCharged !== undefined) parts.push(`${formatCount(creditsCharged, 'credit')} used`);
  if (creditsRemaining !== undefined) {
    const remaining = parts.length ? formatInteger(creditsRemaining) : formatCount(creditsRemaining, 'credit');
    parts.push(`${remaining} left`);
  }
  return parts.length ? `${parts.join(', ')}.` : '';
}

const labels: Record<Label, string> = {
  likely_ai: 'Likely AI-written',
  mixed: 'Mixed',
  likely_human: 'Likely human-written',
};
const languages: Readonly<Record<string, string>> = { en: 'English', es: 'Spanish', pt: 'Portuguese', fr: 'French' };
const isWholeTextOnly = (language: string) => language === 'es' || language === 'fr';

function noVerdict(reason?: string | null): string {
  // API docs, Detect: requests without a verdict cost no credits.
  switch (reason) {
    case 'too_short':
      return 'Not enough text for a verdict. Select at least 150 words of English, or 200 words of Spanish, Portuguese or French. No credits were used.';
    case 'no_language_long_enough':
      return 'Your selection mixes languages and none of them has enough words for a verdict (150 in English, 200 in Spanish, Portuguese or French). Select a longer passage in one language. No credits were used.';
    case 'too_many_unscored':
      return "We couldn't analyze enough of this text for a verdict. No credits were used. Try again in a minute.";
    default:
      return 'No verdict for this text. No credits were used.';
  }
}

export function formatDetection(result: Detection): string {
  const { verdict, score } = result;
  const lines: string[] = [];
  if (!verdict) {
    lines.push(noVerdict(result.reason));
  } else {
    const summary = `AI score ${score}/100`;
    if (verdict.basis === 'dominant_language') {
      lines.push(`${summary}: ${labels[verdict.label]}.`);
    } else {
      lines.push(`Overall ${summary}.`);
      for (const { language, words, label } of verdict.parts) {
        lines.push(`${languages[language] ?? language.toUpperCase()} (${formatCount(words, 'word')}): ${labels[label]}.`);
      }
    }
    const credits = creditSummary(result);
    if (credits) lines.push(credits);
  }

  const scored = result.sentences?.filter(({ color }) => color === 'ai' || color === 'suspicious' || color === 'human') ?? [];
  const flagged = scored.filter(({ color }) => color !== 'human');
  if (scored.length) {
    lines.push(`The detector scored ${formatCount(scored.length, 'sentence')} and flagged ${formatInteger(flagged.length)} as AI-written or suspicious.`);
    for (const { text } of flagged.slice(0, 20)) {
      const excerpt = text.trim().replace(/\s*[\r\n]+\s*/g, ' ');
      lines.push(`• ${excerpt}${/[.!?…]["'’”)]*$/.test(excerpt) ? '' : '.'}`);
    }
    if (flagged.length > 20) lines.push(`and ${formatInteger(flagged.length - 20)} more.`);
  } else if (verdict) {
    const wholeTextOnly = verdict.basis === 'dominant_language'
      ? isWholeTextOnly(verdict.language)
      : verdict.parts.length > 0 && verdict.parts.every(({ language }) => isWholeTextOnly(language));
    if (wholeTextOnly) lines.push('Spanish and French get a verdict for the whole text, so no sentences are highlighted.');
  }
  return lines.join('\n');
}

export function rewriteOutput(task: HumanizeTask): string | undefined {
  if ((task.status === 'completed' || task.status === 'partial') && typeof task.output === 'string' && task.output.trim()) {
    return task.output;
  }
}

export function formatHumanize(task: HumanizeTask, skippedWords = 0): string {
  if (task.status === 'completed' || task.status === 'partial') {
    if (rewriteOutput(task) === undefined) {
      const message = "The rewrite came back empty, so your text wasn't changed.";
      const { creditsCharged } = task;
      if (creditsCharged === 0) return `${message} No credits were used. Try again.`;
      if (creditsCharged !== undefined && creditsCharged > 0) {
        const verb = creditsCharged === 1 ? 'was' : 'were';
        return `${message} ${formatCount(creditsCharged, 'credit')} ${verb} used. Contact support@aicheckerhumanizer.com and we'll sort it out.`;
      }
      return message;
    }
    const parts = ['Humanized.', creditSummary(task)];
    if (task.status === 'partial') parts.push("Some passages couldn't be rewritten and were left unchanged. You weren't charged for them.");
    if (skippedWords > 0) {
      const reason = skippedWords === 1 ? 'was skipped because its' : 'were skipped because their';
      parts.push(`${formatCount(skippedWords, 'word')} ${reason} language or the selected mode isn't supported.`);
    }
    return parts.filter(Boolean).join(' ');
  }
  // API docs, Task statuses: unchanged and failed rewrites cost no credits.
  if (task.status === 'unchanged') return 'The rewrite left your text as it was. No credits were used.';
  if (task.status === 'failed') {
    if (task.reason === 'not_humanized') {
      return "No rewrite came back with a likely human-written rating from our detector, so your text is unchanged. No credits were used. Try again, or choose a different rewrite mode.";
    }
    if (task.reason === 'queue_timeout' || task.reason === 'unavailable') {
      return 'The rewriter is busy right now. No credits were used. Try again in a minute.';
    }
    return 'The rewrite failed. No credits were used. Try again in a minute.';
  }
  // API docs, Task statuses: cancelled rewrites cost no credits.
  return 'This rewrite was stopped. No credits were used.';
}

export function formatBalance(balance: Balance): string {
  const summary = `You have ${formatInteger(balance.creditsRemaining)} API credits.`;
  if (balance.creditsRemaining === 0) return summary;
  const next = balance.batches?.filter(batch => batch.remaining > 0)
    .sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt))[0];
  if (!next) return summary;
  const expiring = next.remaining === balance.creditsRemaining ? 'They' : `${formatInteger(next.remaining)} of them`;
  return `${summary} ${expiring} expire on ${next.expiresAt.slice(0, 10)}.`;
}
