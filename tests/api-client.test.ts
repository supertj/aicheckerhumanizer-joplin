import { describe, expect, it } from 'vitest';
import {
  API_BASE,
  ACCOUNT_URL,
  ApiClient,
  formatBalance,
  formatDetection,
  formatHumanize,
  rewriteOutput,
} from '../src/api-client';
import type { HumanizeTask, Request, Response } from '../src/api-client';

const key = 'ach_live_' + 'x'.repeat(32);
const networkError = "Couldn't reach AI Checker Humanizer. Check your connection, then check your credit balance before trying again.";
const timeoutMessage = 'We stopped waiting for the rewrite after 10 minutes. It may still finish and use credits. Check your balance before trying again.';
const busyService = 'The service is busy right now. No credits were used. Try again in a minute.';
const concurrentLimitMessage = 'Too many checks are running on your account. Wait for one to finish, then try again. No credits were used.';
const wholeTextNote = 'Spanish and French get a verdict for the whole text, so no sentences are highlighted.';
const id = '00000000-0000-4000-8000-000000000000';
const response = (status: number, body: object = {}, retryAfter?: string): Response =>
  ({ status, body: JSON.stringify(body), retryAfter });
const failure = (status: number, error: string, message = 'API message', retryAfter?: number, header?: string) =>
  response(status, { error, message, retryAfter }, header);
const concurrentLimit = (retryAfter?: number, header?: string) =>
  response(429, { error: 'rate_limited', reason: 'too_many_concurrent', retryAfter }, header);

function fixture(...replies: (Response | Error | ((request: Request) => Response))[]) {
  const requests: Request[] = [];
  const delays: number[] = [];
  let now = Date.UTC(2026, 0, 1);
  const client = new ApiClient(key, async request => {
    requests.push(request);
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    if (typeof reply === 'function') return reply(request);
    if (!reply) throw new Error('No fake response was supplied');
    return reply;
  }, {
    now: () => now,
    sleep: async ms => {
      delays.push(ms);
      now += ms;
    },
  });
  return { client, requests, delays, advance: (ms: number) => { now += ms; } };
}

const task = (status: HumanizeTask['status'], details: Partial<HumanizeTask> = {}): HumanizeTask =>
  ({ taskId: id, status, ...details });

describe('requests', () => {
  it('uses the fixed endpoint, request timeouts, and a fresh UUID v4 per POST', async () => {
    const { client, requests } = fixture(response(200), response(202), response(200), response(200));
    await client.detect('  first selection  ');
    await client.startHumanize('second selection', 'academic', 'heavy');
    await client.getHumanizeTask(id);
    await client.getBalance();

    expect(requests.map(({ url, method, timeoutMs }) => [url, method, timeoutMs])).toEqual([
      [API_BASE + '/detect', 'POST', 70_000],
      [API_BASE + '/humanize', 'POST', 30_000],
      [API_BASE + '/humanize/' + id, 'GET', 30_000],
      [API_BASE + '/balance', 'GET', 30_000],
    ]);
    expect(requests.every(request => request.headers.Authorization === `Bearer ${key}`)).toBe(true);
    expect(JSON.parse(requests[0].body!)).toEqual({ text: '  first selection  ' });
    expect(JSON.parse(requests[1].body!)).toEqual({ text: 'second selection', mode: 'academic', strength: 'heavy' });
    expect(requests[0].headers['Content-Type']).toBe('application/json');
    expect(requests[1].headers['Content-Type']).toBe('application/json');
    const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    expect(requests[0].headers['Idempotency-Key']).toMatch(uuidV4);
    expect(requests[1].headers['Idempotency-Key']).toMatch(uuidV4);
    expect(requests[0].headers['Idempotency-Key']).not.toBe(requests[1].headers['Idempotency-Key']);
    for (const request of requests.slice(2)) {
      expect(request.headers).toEqual({ Authorization: `Bearer ${key}` });
      expect(request.body).toBeUndefined();
    }
  });

  it('encodes task IDs as a path segment and keeps them off the query string', async () => {
    const { client, requests } = fixture(response(200));
    await client.getHumanizeTask('a/b?c#d');
    expect(requests[0].url).toBe(API_BASE + '/humanize/a%2Fb%3Fc%23d');
  });
});

describe('errors', () => {
  it('overrides 401 and offers API key settings', async () => {
    const { client } = fixture(failure(401, 'invalid_key'));
    await expect(client.getBalance()).rejects.toMatchObject({
      message: `Your API key didn't work. It may be mistyped or revoked. Enter it again, or create a new key at ${ACCOUNT_URL}`,
      action: 'settings',
    });
  });

  it('shows 402 credit details and the buy action when provided', async () => {
    const { client } = fixture(response(402, {
      error: 'insufficient_credits',
      message: 'You are out of credits.',
      creditsNeeded: 5000,
      creditsRemaining: 1000,
    }));
    await expect(client.detect('note')).rejects.toMatchObject({
      message: 'Not enough API credits: this needs 5,000 and you have 1,000. No credits were used.',
      action: 'buyCredits',
    });
  });

  it('offers the buy action even when the API omits credit counts', async () => {
    const { client } = fixture(failure(402, 'insufficient_credits'));
    await expect(client.detect('note')).rejects.toMatchObject({ message: 'Not enough API credits for this request. No credits were used.', action: 'buyCredits' });
  });

  it('offers to buy credits when trial credits are paused', async () => {
    const { client } = fixture(failure(402, 'trial_paused'));
    await expect(client.detect('note')).rejects.toMatchObject({
      message: 'Your trial credits are paused until midnight UTC. Paid credits still work. No credits were used.',
      action: 'buyCredits',
    });
  });

  it.each([
    [1, undefined, '1 second'],
    [59, '120', '59 seconds'],
    [60, undefined, 'about 1 minute'],
    [61, undefined, 'about 2 minutes'],
    [undefined, '25', '25 seconds'],
    [undefined, undefined, 'a few minutes'],
  ])('formats the rate limit wait from body %s and header %s', async (seconds, header, wait) => {
    const { client } = fixture(failure(429, 'rate_limited', 'API message', seconds, header));
    await expect(client.detect('note')).rejects.toThrow(`You've reached the hourly limit for your API key. No credits were used. Try again in ${wait}.`);
  });

  it.each([
    [429, 'api_paused', 'Too many checks or rewrites today ended without a result, so new ones are paused until midnight UTC. No credits were used.'],
    [409, 'busy', 'Another rewrite on your account is still running. Wait for it to finish, then try again.'],
    [413, 'too_long', 'The selection is too long. Select less text and try again.'],
    [413, 'too_many_units', 'This selection splits into too many chunks to rewrite at once. Select fewer paragraphs, or part of a long one.'],
    [422, 'language_unsupported', "This text isn't in a language we support. We work with English, Spanish, Portuguese and French."],
    [422, 'nothing_to_rewrite', "There's nothing we can rewrite in this selection. Select at least one full sentence."],
  ] as const)('uses plugin copy for HTTP %i %s', async (status, code, message) => {
    const { client } = fixture(failure(status, code));
    await expect(client.startHumanize('note', 'standard', 'medium')).rejects.toMatchObject({ message });
  });

  it('uses the word limit for the requested operation', async () => {
    const check = response(413, { error: 'too_long', maxWords: 10_000 });
    const rewrite = response(413, { error: 'too_long', maxWords: 1 });
    const { client } = fixture(check, rewrite);
    await expect(client.detect('note')).rejects.toMatchObject({
      message: 'The selection is too long. A check takes up to 10,000 words. Select less text and try again.',
    });
    await expect(client.startHumanize('note', 'standard', 'medium')).rejects.toMatchObject({
      message: 'The selection is too long. A rewrite takes up to 1 word. Select less text and try again.',
    });
  });

  it('uses the chunk limit from the rewrite error response', async () => {
    const { client } = fixture(response(413, { error: 'too_many_units', maxUnits: 150 }));
    await expect(client.startHumanize('note', 'standard', 'medium')).rejects.toMatchObject({
      message: 'This selection splits into too many chunks to rewrite at once (the limit is 150). Select fewer paragraphs, or part of a long one.',
    });
  });

  it.each([['standard', 'Standard'], ['academic', 'Academic'], ['casual', 'Casual'], ['concise', 'Concise']] as const)(
    'names the selected %s mode when it is unavailable', async (mode, label) => {
      const { client } = fixture(failure(422, 'mode_unavailable'));
      await expect(client.startHumanize('note', mode, 'medium')).rejects.toThrow(
        `The ${label} mode isn't available for this language. Choose another rewrite mode in settings.`,
      );
    },
  );

  it('overrides expired rewrite results', async () => {
    const { client } = fixture(failure(410, 'result_expired'));
    await expect(client.getHumanizeTask(id)).rejects.toThrow('This rewrite expired before we could collect it. It may have used credits, so check your balance before running Humanize selection again.');
  });

  it.each([400, 402, 404, 409, 410, 413, 422, 429, 500])('preserves the API message for HTTP %i otherwise', async status => {
    const { client } = fixture(failure(status, 'other', '  Exact API message.\nMore detail.  '));
    await expect(client.detect('note')).rejects.toMatchObject({
      message: '  Exact API message.\nMore detail.  ',
      action: undefined,
    });
  });

  it.each(['<html>Bad gateway</html>', '{"error":"bad_request"}', 'null', '{"message":""}'])(
    'uses HTTP fallback for body %s',
    async body => {
      const { client } = fixture({ status: 400, body });
      await expect(client.detect('note')).rejects.toThrow('Something went wrong (error 400). Try again.');
    },
  );

  it('removes a key echoed by HTTP and task error messages', async () => {
    const { client } = fixture(
      failure(400, 'bad_request', `Invalid ${key}.`),
      response(200, task('failed', { reason: 'not_humanized', message: `Invalid ${key}.` })),
    );
    await expect(client.detect('note')).rejects.toThrow('Invalid [redacted].');
    expect((await client.getHumanizeTask(id)).message).toBe('Invalid [redacted].');
  });
});

describe('retries', () => {
  it('retries POST network failures twice with exactly the original request and idempotency key', async () => {
    const { client, requests, delays } = fixture(new Error('timeout'), new Error('reset'), response(202, task('queued')));
    await expect(client.startHumanize('note', 'standard', 'medium')).resolves.toEqual(task('queued'));
    expect(requests).toHaveLength(3);
    expect(requests[1]).toEqual(requests[0]);
    expect(requests[2]).toEqual(requests[0]);
    expect(delays).toEqual([1_000, 1_000]);
  });

  it('reports a POST network failure after exhausting retries', async () => {
    const { client, requests } = fixture(new Error(key), new Error(key), new Error(key));
    await expect(client.detect('note')).rejects.toThrow(networkError);
    expect(requests).toHaveLength(3);
  });

  it.each(['/balance', '/humanize'])('does not retry a network failure on GET %s', async endpoint => {
    const { client, requests, delays } = fixture(new Error('timeout'));
    await expect(endpoint === '/balance' ? client.getBalance() : client.getHumanizeTask(id)).rejects.toThrow(networkError);
    expect(requests).toHaveLength(1);
    expect(delays).toEqual([]);
  });

  it('retries 503 and detect in_progress, using the body first and the header as fallback', async () => {
    const { client, requests, delays } = fixture(
      failure(503, 'unavailable', 'Busy', 3, '16'),
      failure(409, 'in_progress', 'In progress', undefined, '6'),
      response(200),
    );
    await client.detect('note');
    expect(delays).toEqual([3_000, 6_000]);
    expect(requests).toHaveLength(3);
    expect(requests.every(request => request.headers['Idempotency-Key'] === requests[0].headers['Idempotency-Key'])).toBe(true);
  });

  it('retries a concurrent detection limit with the original request and idempotency key', async () => {
    const result = { score: 80, verdict: { basis: 'dominant_language', language: 'en', label: 'likely_ai' } };
    const { client, requests, delays } = fixture(concurrentLimit(2, '20'), concurrentLimit(undefined, '4'), response(200, result));
    await expect(client.detect('note')).resolves.toEqual(result);
    expect(delays).toEqual([2_000, 4_000]);
    expect(requests).toEqual([requests[0], requests[0], requests[0]]);
    expect(requests[0].headers['Idempotency-Key']).toBeTruthy();
  });

  it('reports the concurrent detection limit after at most two retries', async () => {
    const limited = concurrentLimit(30);
    const { client, requests, delays } = fixture(limited, limited, limited);
    await expect(client.detect('note')).rejects.toMatchObject({ message: concurrentLimitMessage });
    expect(requests).toHaveLength(3);
    expect(delays).toEqual([30_000, 30_000]);
  });

  it('reports the concurrent detection limit immediately when Retry-After exceeds 30 seconds', async () => {
    const { client, requests, delays } = fixture(concurrentLimit(31));
    await expect(client.detect('note')).rejects.toMatchObject({ message: concurrentLimitMessage });
    expect(requests).toHaveLength(1);
    expect(delays).toEqual([]);
  });

  it('keeps the hourly-limit message for other detection limit reasons', async () => {
    const { client, requests, delays } = fixture(response(429, { error: 'rate_limited', reason: 'hourly_limit', retryAfter: 2 }));
    await expect(client.detect('note')).rejects.toMatchObject({
      message: "You've reached the hourly limit for your API key. No credits were used. Try again in 2 seconds.",
    });
    expect(requests).toHaveLength(1);
    expect(delays).toEqual([]);
  });

  it('retries GET 503 with an HTTP-date Retry-After', async () => {
    const date = new Date(Date.UTC(2026, 0, 1, 0, 0, 10)).toUTCString();
    const { client, delays } = fixture(failure(503, 'unavailable', 'Busy', undefined, date), response(200));
    await client.getBalance();
    expect(delays).toEqual([10_000]);
  });

  it('retries a standalone task GET 429 at up to 30 seconds and stops after two retries', async () => {
    const limited = failure(429, 'rate_limited', 'Slow down', 30);
    const { client, requests, delays } = fixture(limited, limited, limited);
    await expect(client.getHumanizeTask(id)).rejects.toThrow("You've reached the hourly limit for your API key. No credits were used. Try again in 30 seconds.");
    expect(requests).toHaveLength(3);
    expect(delays).toEqual([30_000, 30_000]);
  });

  it.each([
    [503, busyService],
    [409, 'This check is still running. Wait a moment, then check your credit balance before running it again.'],
  ] as const)('uses plugin copy when HTTP %i persists after all retries', async (status, message) => {
    const reply = status === 503 ? { status, body: '<html>Busy</html>' } : failure(status, 'in_progress');
    const { client, requests, delays } = fixture(reply, reply, reply);
    await expect(client.detect('note')).rejects.toMatchObject({ message });
    expect(requests).toHaveLength(3);
    expect(delays).toEqual([1_000, 1_000]);
  });

  it('uses the default polling interval for a polling retry without Retry-After', async () => {
    const { client, delays } = fixture(failure(429, 'rate_limited'), response(200, task('completed')));
    await client.pollHumanize(task('queued'));
    expect(delays).toEqual([3_000, 3_000]);
  });

  it.each([
    failure(503, 'unavailable', 'Busy', 31, '5'),
    failure(503, 'unavailable', 'Busy', undefined, '31'),
  ])('stops retrying when Retry-After exceeds 30 seconds', async reply => {
    const { client, requests, delays } = fixture(reply);
    await expect(client.detect('note')).rejects.toThrow(busyService);
    expect(requests).toHaveLength(1);
    expect(delays).toEqual([]);
  });

  it.each([
    ['detect', 409, 'idempotency_conflict', 'API message'],
    ['humanize', 409, 'busy', 'Another rewrite on your account is still running. Wait for it to finish, then try again.'],
    ['humanize', 409, 'in_progress', 'API message'],
    ['balance', 429, 'rate_limited', "You've reached the hourly limit for your API key. No credits were used. Try again in a few minutes."],
    ['detect', 429, 'rate_limited', "You've reached the hourly limit for your API key. No credits were used. Try again in a few minutes."],
    ['humanize', 429, 'api_paused', 'Too many checks or rewrites today ended without a result, so new ones are paused until midnight UTC. No credits were used.'],
    ['detect', 500, 'server_error', 'API message'],
  ] as const)('does not retry %s HTTP %i %s', async (operation, status, code, message) => {
    const { client, requests } = fixture(failure(status, code));
    const call = operation === 'detect' ? client.detect('note')
      : operation === 'humanize' ? client.startHumanize('note', 'standard', 'medium')
        : client.getBalance();
    await expect(call).rejects.toMatchObject({ message });
    expect(requests).toHaveLength(1);
  });
});

describe('polling', () => {
  it.each(['completed', 'partial', 'unchanged', 'failed', 'cancelled'] as const)(
    'polls queued then running until %s',
    async status => {
      const final = task(status, { output: status === 'completed' || status === 'partial' ? 'New text' : null });
      const { client, requests, delays } = fixture(response(200, task('queued')), response(200, task('running')), response(200, final));
      await expect(client.pollHumanize(task('queued', { skippedWords: 100 }))).resolves.toEqual(final);
      expect(requests).toHaveLength(3);
      expect(delays).toEqual([3_000, 3_000, 3_000]);
    },
  );

  it('uses a terminal 202 replay without making a GET request', async () => {
    const { client, requests } = fixture();
    const final = task('completed', { output: 'New text' });
    await expect(client.pollHumanize(final)).resolves.toEqual(final);
    expect(requests).toHaveLength(0);
  });

  it('polls after a replay and GET responses with missing or unknown statuses', async () => {
    const final = task('completed', { output: 'New text' });
    const { client, requests, delays } = fixture(
      response(202, { taskId: id, replayed: true }),
      response(200, { taskId: id }),
      response(200, task('future_status')),
      response(200, final),
    );
    const submitted = await client.startHumanize('note', 'standard', 'medium');
    await expect(client.pollHumanize(submitted)).resolves.toEqual(final);
    expect(requests.slice(1).every(request => request.url === API_BASE + '/humanize/' + id)).toBe(true);
    expect(delays).toEqual([3_000, 3_000, 3_000]);
  });

  it('keeps polling across more than two failed GETs with the appropriate delays', async () => {
    const final = task('completed', { output: 'New text' });
    const { client, requests, delays } = fixture(
      new Error('connection reset'),
      new Error('request timed out'),
      failure(429, 'rate_limited', 'API message', 30),
      failure(503, 'unavailable', 'API message', 60),
      failure(502, 'bad_gateway', 'API message', undefined, '6'),
      { status: 500, body: '<html>Internal Error</html>' },
      failure(403, 'other'),
      response(200, final),
    );
    await expect(client.pollHumanize(task('queued'))).resolves.toEqual(final);
    expect(requests).toHaveLength(8);
    expect(requests.every(({ method, url }) => method === 'GET' && url === API_BASE + '/humanize/' + id)).toBe(true);
    expect(delays).toEqual([3_000, 3_000, 3_000, 30_000, 3_000, 6_000, 3_000, 3_000]);
  });

  it.each([
    [401, `Your API key didn't work. It may be mistyped or revoked. Enter it again, or create a new key at ${ACCOUNT_URL}`],
    [404, "We couldn't find this rewrite anymore. Check your credit balance before running Humanize selection again."],
    [410, 'This rewrite expired before we could collect it. It may have used credits, so check your balance before running Humanize selection again.'],
  ] as const)('ends polling immediately on HTTP %i', async (status, message) => {
    const { client, requests, delays } = fixture(failure(status, 'other', 'API message', 10));
    await expect(client.pollHumanize(task('running'))).rejects.toMatchObject({ message });
    expect(requests).toHaveLength(1);
    expect(delays).toEqual([3_000]);
  });

  it('stops polling at ten minutes and bounds the final request timeout', async () => {
    const { client, requests, delays } = fixture(...Array.from({ length: 199 }, () => response(200, task('running'))));
    await expect(client.pollHumanize(task('queued'))).rejects.toThrow(timeoutMessage);
    expect(requests).toHaveLength(199);
    expect(requests.at(-1)?.timeoutMs).toBe(3_000);
    expect(delays.reduce((total, delay) => total + delay, 0)).toBe(600_000);
  });

  it('counts time inside GET retries toward the polling deadline', async () => {
    const calls = fixture(request => {
      calls.advance(596_000);
      expect(request.timeoutMs).toBe(30_000);
      return failure(429, 'rate_limited', 'Slow down', 5);
    });
    await expect(calls.client.pollHumanize(task('running'))).rejects.toThrow(timeoutMessage);
    expect(calls.delays).toEqual([3_000, 1_000]);
    expect(calls.requests).toHaveLength(1);
  });

  it('waits until the deadline when every polling request fails', async () => {
    const { client, requests, delays } = fixture(...Array.from({ length: 199 }, () => new Error('timeout')));
    await expect(client.pollHumanize(task('running'))).rejects.toThrow(timeoutMessage);
    expect(requests).toHaveLength(199);
    expect(delays.reduce((total, delay) => total + delay, 0)).toBe(600_000);
  });
});

describe('result messages', () => {
  it.each([
    ['likely_ai', 'Likely AI-written'],
    ['mixed', 'Mixed'],
    ['likely_human', 'Likely human-written'],
  ] as const)('formats a dominant-language %s verdict', (label, expected) => {
    expect(formatDetection({ score: 85, verdict: { basis: 'dominant_language', language: 'en', label }, creditsCharged: 1500, creditsRemaining: 2000 }))
      .toBe(`AI score 85/100: ${expected}.\n1,500 credits used, 2,000 left.`);
  });

  it.each(['es', 'fr'])('explains missing sentence highlights for a %s dominant verdict', language => {
    expect(formatDetection({
      score: 85,
      verdict: { basis: 'dominant_language', language, label: 'likely_ai' },
      sentences: [{ text: 'Uncolored.', color: null }],
    })).toBe(`AI score 85/100: Likely AI-written.\n${wholeTextNote}`);
  });

  it.each(['pt', 'de'])('omits the highlight note for a %s dominant verdict with no scored sentences', language => {
    expect(formatDetection({ score: 85, verdict: { basis: 'dominant_language', language, label: 'likely_ai' } }))
      .toBe('AI score 85/100: Likely AI-written.');
  });

  it('explains missing sentence highlights when all verdict parts are Spanish or French', () => {
    expect(formatDetection({
      score: 70,
      verdict: {
        basis: 'per_language',
        parts: [{ language: 'es', words: 200, label: 'likely_ai' }, { language: 'fr', words: 250, label: 'mixed' }],
      },
    })).toBe(`Overall AI score 70/100.\nSpanish (200 words): Likely AI-written.\nFrench (250 words): Mixed.\n${wholeTextNote}`);
  });

  it('omits the highlight note when a whole-text verdict also has scored sentences', () => {
    expect(formatDetection({
      score: 50,
      verdict: { basis: 'dominant_language', language: 'es', label: 'mixed' },
      sentences: [{ text: 'Human text.', color: 'human' }],
    })).toBe('AI score 50/100: Mixed.\nThe detector scored 1 sentence and flagged 0 as AI-written or suspicious.');
  });

  it('formats per-language verdicts including unknown language codes', () => {
    expect(formatDetection({
      score: 66,
      verdict: {
        basis: 'per_language',
        parts: [
          { language: 'en', words: 1500, label: 'mixed' },
          { language: 'es', words: 200, label: 'likely_human' },
          { language: 'pt', words: 300, label: 'likely_ai' },
          { language: 'fr', words: 400, label: 'mixed' },
          { language: 'de', words: 1, label: 'likely_human' },
        ],
      },
      creditsCharged: 1,
      creditsRemaining: 3000,
    })).toBe([
      'Overall AI score 66/100.', 'English (1,500 words): Mixed.', 'Spanish (200 words): Likely human-written.',
      'Portuguese (300 words): Likely AI-written.', 'French (400 words): Mixed.', 'DE (1 word): Likely human-written.',
      '1 credit used, 3,000 left.',
    ].join('\n'));
  });

  it.each([
    ['too_short', 'Not enough text for a verdict. Select at least 150 words of English, or 200 words of Spanish, Portuguese or French. No credits were used.'],
    ['no_language_long_enough', 'Your selection mixes languages and none of them has enough words for a verdict (150 in English, 200 in Spanish, Portuguese or French). Select a longer passage in one language. No credits were used.'],
    ['too_many_unscored', "We couldn't analyze enough of this text for a verdict. No credits were used. Try again in a minute."],
    [null, 'No verdict for this text. No credits were used.'],
    ['unknown', 'No verdict for this text. No credits were used.'],
  ] as const)('formats the no-verdict reason %s without a credits line', (reason, expected) => {
    expect(formatDetection({ score: null, verdict: null, reason, creditsCharged: 0, creditsRemaining: 1_000 }))
      .toBe(expected);
  });

  it('counts scored sentences and lists only the first 20 flagged ones', () => {
    const verdict = { basis: 'dominant_language', language: 'en', label: 'likely_ai' } as const;
    const sentences = Array.from({ length: 22 }, (_, index) => ({ text: `Sentence ${index + 1}.`, color: index % 2 ? 'ai' : 'suspicious' }));
    const result = formatDetection({ score: 80, verdict, sentences: sentences.concat([
      { text: 'Human.', color: 'human' },
      { text: 'Unscored.', color: 'unscored' },
      { text: 'Unsupported.', color: 'unsupported' },
    ]) });
    expect(result.split('\n')).toEqual([
      'AI score 80/100: Likely AI-written.', 'The detector scored 23 sentences and flagged 22 as AI-written or suspicious.',
      ...sentences.slice(0, 20).map(sentence => `• ${sentence.text}`), 'and 2 more.',
    ]);
  });

  it('keeps excerpts on one punctuated line each', () => {
    expect(formatDetection({ score: 100, verdict: { basis: 'dominant_language', language: 'en', label: 'likely_ai' }, sentences: [
      { text: 'First\r\n excerpt', color: 'ai' }, { text: '“Second?”', color: 'suspicious' },
    ] }).split('\n')).toEqual([
      'AI score 100/100: Likely AI-written.', 'The detector scored 2 sentences and flagged 2 as AI-written or suspicious.', '• First excerpt.', '• “Second?”',
    ]);
  });

  it('shows singular and plural scored counts when one sentence is flagged', () => {
    expect(formatDetection({ score: 50, verdict: { basis: 'dominant_language', language: 'en', label: 'mixed' }, sentences: [
      { text: 'Flagged text.', color: 'ai' },
    ] })).toBe('AI score 50/100: Mixed.\nThe detector scored 1 sentence and flagged 1 as AI-written or suspicious.\n• Flagged text.');
    expect(formatDetection({ score: 50, verdict: { basis: 'dominant_language', language: 'en', label: 'mixed' }, sentences: [
      { text: 'Flagged text.', color: 'ai' }, { text: 'Other text.', color: 'human' },
    ] })).toBe('AI score 50/100: Mixed.\nThe detector scored 2 sentences and flagged 1 as AI-written or suspicious.\n• Flagged text.');
  });

  it('shows a zero count when all scored sentences look human', () => {
    expect(formatDetection({ score: 0, verdict: { basis: 'dominant_language', language: 'en', label: 'likely_human' }, sentences: [
      { text: 'Human text.', color: 'human' }, { text: 'Other text.', color: null },
    ] })).toBe('AI score 0/100: Likely human-written.\nThe detector scored 1 sentence and flagged 0 as AI-written or suspicious.');
  });

  it('formats completed and partial results with skipped-word and credit counts', () => {
    const credits = { output: 'New text', creditsCharged: 1500, creditsRemaining: 2400 };
    expect(formatHumanize(task('completed', credits))).toBe('Humanized. 1,500 credits used, 2,400 left.');
    expect(formatHumanize(task('partial', credits), 1200)).toBe(
      "Humanized. 1,500 credits used, 2,400 left. Some passages couldn't be rewritten and were left unchanged. You weren't charged for them. 1,200 words were skipped because their language or the selected mode isn't supported.",
    );
    expect(formatHumanize(task('completed', credits), 1)).toBe(
      "Humanized. 1,500 credits used, 2,400 left. 1 word was skipped because its language or the selected mode isn't supported.",
    );
    expect(formatHumanize(task('completed', { output: 'New text' }))).toBe('Humanized.');
  });

  it.each([
    [task('unchanged'), 'The rewrite left your text as it was. No credits were used.'],
    [task('failed', { reason: 'not_humanized', message: 'API task message.' }), "No rewrite came back with a likely human-written rating from our detector, so your text is unchanged. No credits were used. Try again, or choose a different rewrite mode."],
    [task('failed', { reason: 'not_humanized' }), "No rewrite came back with a likely human-written rating from our detector, so your text is unchanged. No credits were used. Try again, or choose a different rewrite mode."],
    [task('failed', { reason: 'queue_timeout' }), 'The rewriter is busy right now. No credits were used. Try again in a minute.'],
    [task('failed', { reason: 'unavailable' }), 'The rewriter is busy right now. No credits were used. Try again in a minute.'],
    [task('failed'), 'The rewrite failed. No credits were used. Try again in a minute.'],
    [task('failed', { reason: 'unknown' }), 'The rewrite failed. No credits were used. Try again in a minute.'],
    [task('cancelled', { reason: 'queue_timeout' }), 'This rewrite was stopped. No credits were used.'],
  ] as const)('formats a terminal task without a rewrite', (result, expected) => {
    expect(formatHumanize(result)).toBe(expected);
  });

  it('allows edits only for completed or partial tasks with nonblank output and preserves its whitespace', () => {
    expect(rewriteOutput(task('completed', { output: '' }))).toBeUndefined();
    expect(rewriteOutput(task('partial', { output: ' \n\t' }))).toBeUndefined();
    expect(rewriteOutput(task('partial', { output: ' Text\n' }))).toBe(' Text\n');
    expect(rewriteOutput(task('completed', { output: null }))).toBeUndefined();
    expect(rewriteOutput(task('partial'))).toBeUndefined();
    expect(rewriteOutput(task('failed', { output: 'Text' }))).toBeUndefined();
    expect(rewriteOutput(task('unchanged', { output: 'Text' }))).toBeUndefined();
    expect(rewriteOutput(task('cancelled', { output: 'Text' }))).toBeUndefined();
  });

  it.each([
    [task('completed', { output: '', creditsCharged: 0 }), "The rewrite came back empty, so your text wasn't changed. No credits were used. Try again."],
    [task('completed', { output: '', creditsCharged: 1 }), "The rewrite came back empty, so your text wasn't changed. 1 credit was used. Contact support@aicheckerhumanizer.com and we'll sort it out."],
    [task('partial', { output: ' \r\n ', creditsCharged: 1000 }), "The rewrite came back empty, so your text wasn't changed. 1,000 credits were used. Contact support@aicheckerhumanizer.com and we'll sort it out."],
    [task('completed', { output: null }), "The rewrite came back empty, so your text wasn't changed."],
  ] as const)('reports empty output with credit details when provided', (result, message) => {
    expect(formatHumanize(result)).toBe(message);
  });

  it('shows the first positive batch to expire even when the batches are unsorted', () => {
    expect(formatBalance({ creditsRemaining: 4600, batches: [
      { remaining: 3000, expiresAt: '2027-04-01T00:00:00Z' },
      { remaining: 0, expiresAt: '2027-01-01T00:00:00Z' },
      { remaining: 1600, expiresAt: '2027-02-03T04:00:00Z' },
    ] })).toBe('You have 4,600 API credits. 1,600 of them expire on 2027-02-03.');
    expect(formatBalance({ creditsRemaining: 10, batches: [
      { remaining: 10, expiresAt: '2027-04-01T00:00:00Z' },
    ] })).toBe('You have 10 API credits. They expire on 2027-04-01.');
    expect(formatBalance({ creditsRemaining: 0, batches: [] })).toBe('You have 0 API credits.');
    expect(formatBalance({ creditsRemaining: 10 })).toBe('You have 10 API credits.');
  });
});
