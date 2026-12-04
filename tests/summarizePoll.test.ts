import { test, mock, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  apiErrorMessage,
  createSummarizeController,
  initialSummarizeState,
  shouldKeepPolling,
  summaryView,
  type SummarizeDeps,
  type SummarizeNote,
  type SummarizeState
} from '../src/lib/summarizePoll.ts';

const INTERVAL = 7000;
const MAX = 600_000;
const ID = 'note-1';

beforeEach(() => {
  mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
});
afterEach(() => {
  mock.timers.reset();
});

/** Let awaited promises (fake API calls, async interval ticks) settle. */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

async function tick(ms: number): Promise<void> {
  mock.timers.tick(ms);
  await flush();
}

function note(fields: Partial<SummarizeNote> = {}): SummarizeNote {
  return { id: ID, link_summarize: null, summarize_status: 'idle', summarize_error: null, ...fields };
}

/** Fake API: getNote answers with `server.note` (mutable mid-test). */
function setup(initial: SummarizeNote, regenerate?: SummarizeDeps['regenerate']) {
  const server = { note: initial, getCalls: 0, regenerateCalls: 0 };
  const errors: string[] = [];
  const state: SummarizeState = initialSummarizeState();
  const ctl = createSummarizeController(state, {
    getNote: async () => {
      server.getCalls++;
      return { data: { ...server.note } };
    },
    regenerate:
      regenerate ??
      (async () => {
        server.regenerateCalls++;
        server.note = note({ summarize_status: 'pending' });
        return { data: { id: ID, summarize_status: 'pending' } };
      }),
    notifyError: message => errors.push(message),
    intervalMs: INTERVAL,
    maxDurationMs: MAX
  });
  return { server, errors, state, ctl };
}

// Pure helpers ---------------------------------------------------------------

test('shouldKeepPolling: only pending, or unknown before the first successful fetch', () => {
  assert.equal(shouldKeepPolling({ status: 'pending', fetched: true }), true);
  assert.equal(shouldKeepPolling({ status: null, fetched: false }), true);
  assert.equal(shouldKeepPolling({ status: null, fetched: true }), false);
  for (const status of ['done', 'failed', 'idle'] as const) {
    assert.equal(shouldKeepPolling({ status, fetched: true }), false, status);
  }
});

test('summaryView maps state to what the section shows', () => {
  assert.equal(summaryView({ status: 'pending', summary: null, fetched: true }), 'loading');
  assert.equal(summaryView({ status: null, summary: null, fetched: false }), 'loading');
  assert.equal(summaryView({ status: 'done', summary: 'Text', fetched: true }), 'summary');
  assert.equal(summaryView({ status: 'failed', summary: null, fetched: true }), 'failed');
  assert.equal(summaryView({ status: 'idle', summary: null, fetched: true }), 'idle');
  assert.equal(summaryView({ status: null, summary: null, fetched: true }), 'empty');
  assert.equal(summaryView({ status: 'done', summary: null, fetched: true }), 'empty');
});

test('apiErrorMessage reads the NO_LINK error body', () => {
  const body = { success: false, error: { code: 'NO_LINK', message: 'This note has no link to summarize.' } };
  assert.equal(apiErrorMessage(body), 'This note has no link to summarize.');
  assert.equal(apiErrorMessage({ message: 'Plain' }), 'Plain');
  assert.equal(apiErrorMessage({ error: { message: '  ' } }), null);
  assert.equal(apiErrorMessage('oops'), null);
  assert.equal(apiErrorMessage(null), null);
});

// Controller loop -------------------------------------------------------------

test('retry → pending → done', async () => {
  const { server, state, ctl, errors } = setup(note({ summarize_status: 'idle' }));
  await ctl.activate(note({ summarize_status: undefined }));
  assert.equal(state.status, 'idle');
  assert.equal(server.getCalls, 1);

  // Idle does not poll.
  await tick(INTERVAL * 3);
  assert.equal(server.getCalls, 1);

  await ctl.retry();
  assert.equal(server.regenerateCalls, 1);
  assert.equal(state.status, 'pending');
  assert.equal(state.summary, null);
  assert.equal(state.isRegenerating, false);
  assert.equal(summaryView(state), 'loading');

  await tick(INTERVAL);
  assert.equal(server.getCalls, 2);
  assert.equal(state.status, 'pending');

  server.note = note({ summarize_status: 'done', link_summarize: '- point one\n- point two' });
  await tick(INTERVAL);
  assert.equal(state.status, 'done');
  assert.equal(state.summary, '- point one\n- point two');
  assert.equal(summaryView(state), 'summary');

  // Stopped polling.
  const calls = server.getCalls;
  await tick(INTERVAL * 5);
  assert.equal(server.getCalls, calls);
  assert.deepEqual(errors, []);
});

test('retry clears an old summary and error before polling', async () => {
  const { state, ctl } = setup(note({ summarize_status: 'failed', summarize_error: 'Timed out' }));
  await ctl.activate(note());
  assert.equal(state.status, 'failed');
  assert.equal(state.error, 'Timed out');

  await ctl.retry();
  assert.equal(state.status, 'pending');
  assert.equal(state.error, null);
  assert.equal(state.summary, null);
});

test('retry → pending → failed stops polling and exposes the error', async () => {
  const { server, state, ctl } = setup(note({ summarize_status: 'idle' }));
  await ctl.activate(note());
  await ctl.retry();

  await tick(INTERVAL);
  assert.equal(state.status, 'pending');

  server.note = note({ summarize_status: 'failed', summarize_error: 'Fetch returned 404' });
  await tick(INTERVAL);
  assert.equal(state.status, 'failed');
  assert.equal(state.error, 'Fetch returned 404');
  assert.equal(summaryView(state), 'failed');

  const calls = server.getCalls;
  await tick(INTERVAL * 5);
  assert.equal(server.getCalls, calls);
});

test('400 NO_LINK: shows the API message, keeps state, does not poll', async () => {
  const { server, state, ctl, errors } = setup(note({ summarize_status: 'idle' }), async () => {
    throw new Error('This note has no link to summarize.');
  });
  await ctl.activate(note());
  const logged = mock.method(console, 'error', () => {});
  await ctl.retry();
  logged.mock.restore();

  assert.deepEqual(errors, ['This note has no link to summarize.']);
  assert.equal(state.status, 'idle');
  assert.equal(state.isRegenerating, false);

  const calls = server.getCalls;
  await tick(INTERVAL * 3);
  assert.equal(server.getCalls, calls);
});

test('polling stops on idle', async () => {
  const { server, state, ctl } = setup(note({ summarize_status: 'pending' }));
  await ctl.activate(note());
  assert.equal(state.status, 'pending');

  await tick(INTERVAL);
  assert.equal(server.getCalls, 2);

  server.note = note({ summarize_status: 'idle' });
  await tick(INTERVAL);
  assert.equal(state.status, 'idle');

  const calls = server.getCalls;
  await tick(INTERVAL * 5);
  assert.equal(server.getCalls, calls);
});

test('keeps polling while the first fetch keeps failing, then stops on success', async () => {
  let failing = true;
  const state = initialSummarizeState();
  let calls = 0;
  const ctl = createSummarizeController(state, {
    getNote: async () => {
      calls++;
      if (failing) throw new Error('network');
      return { data: note({ summarize_status: 'done', link_summarize: 'Sum' }) };
    },
    regenerate: async () => ({}),
    notifyError: () => {},
    intervalMs: INTERVAL,
    maxDurationMs: MAX
  });
  const logged = mock.method(console, 'error', () => {});
  await ctl.activate(note({ summarize_status: undefined }));
  assert.equal(state.status, null);
  assert.equal(summaryView(state), 'loading');

  await tick(INTERVAL);
  assert.equal(calls, 2);
  failing = false;
  await tick(INTERVAL);
  assert.equal(state.status, 'done');
  await tick(INTERVAL * 3);
  assert.equal(calls, 3);
  logged.mock.restore();
});

test('time limit falls back to idle so Retry shows', async () => {
  const { server, state, ctl } = setup(note({ summarize_status: 'pending' }));
  await ctl.activate(note());
  await tick(MAX);
  assert.equal(state.status, 'idle');
  assert.equal(summaryView(state), 'idle');

  const calls = server.getCalls;
  await tick(INTERVAL * 3);
  assert.equal(server.getCalls, calls);
});

test('closing the modal during retry discards the response', async () => {
  let resolve!: () => void;
  const { server, state, ctl } = setup(note({ summarize_status: 'idle' }), () => new Promise<void>(r => (resolve = r)));
  await ctl.activate(note());
  const pending = ctl.retry();
  assert.equal(state.isRegenerating, true);

  ctl.stop();
  resolve();
  await pending;
  assert.equal(state.status, 'idle');
  assert.equal(state.isRegenerating, false);

  const calls = server.getCalls;
  await tick(INTERVAL * 3);
  assert.equal(server.getCalls, calls);
});

test('swapping notes mid-fetch does not leak the old note into state', async () => {
  const state = initialSummarizeState();
  const answers = new Map<string, (n: SummarizeNote) => void>();
  const ctl = createSummarizeController(state, {
    getNote: id => new Promise(r => answers.set(id, n => r({ data: n }))),
    regenerate: async () => ({}),
    notifyError: () => {},
    intervalMs: INTERVAL,
    maxDurationMs: MAX
  });
  const first = ctl.activate({ ...note(), id: 'a' });
  const second = ctl.activate({ ...note(), id: 'b' });
  answers.get('b')!({ ...note({ summarize_status: 'done', link_summarize: 'B' }), id: 'b' });
  await second;
  answers.get('a')!({ ...note({ summarize_status: 'failed', summarize_error: 'A' }), id: 'a' });
  await first;
  assert.equal(state.summary, 'B');
  assert.equal(state.error, null);
});
