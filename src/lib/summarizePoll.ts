/**
 * Link-summarize polling — framework-free core of createSummarizePoller.
 *
 * Holds no Svelte runes: the caller passes a state object (a `$state` proxy in
 * the app, a plain object in tests) and the API calls, so `node --test` can
 * drive the whole retry → pending → done/failed loop with mock timers.
 * Only type imports here (erased at runtime), no relative runtime imports.
 */
import type { Note, SummarizeStatus } from './notes';

export interface SummarizeState {
  /** null = unknown (not fetched yet) or the note has no link. */
  status: SummarizeStatus | null;
  summary: string | null;
  /** summarize_error from the show endpoint; only set when status is 'failed'. */
  error: string | null;
  isRegenerating: boolean;
  /** True once the show endpoint has answered for the active note. */
  fetched: boolean;
}

/** What the summary section should render. */
export type SummaryView = 'loading' | 'summary' | 'failed' | 'idle' | 'empty';

export type SummarizeNote = Pick<Note, 'id' | 'link_summarize' | 'summarize_status' | 'summarize_error'>;

export interface SummarizeDeps {
  getNote(id: string): Promise<{ data: SummarizeNote }>;
  /** POST regenerate-summarize; resolves on 202, rejects with an Error to show (e.g. NO_LINK). */
  regenerate(id: string): Promise<unknown>;
  notifyError(message: string): void;
  intervalMs: number;
  maxDurationMs: number;
}

export interface SummarizeController {
  activate(note: SummarizeNote): Promise<void>;
  stop(): void;
  retry(): Promise<void>;
}

export function initialSummarizeState(): SummarizeState {
  return { status: null, summary: null, error: null, isRegenerating: false, fetched: false };
}

/** Keep polling while a job runs, or while the status is unknown because no fetch has succeeded yet. */
export function shouldKeepPolling(state: Pick<SummarizeState, 'status' | 'fetched'>): boolean {
  return state.status === 'pending' || (state.status === null && !state.fetched);
}

export function summaryView(state: Pick<SummarizeState, 'status' | 'summary' | 'fetched'>): SummaryView {
  if (state.status === 'pending') return 'loading';
  if (state.summary) return 'summary';
  if (state.status === 'failed') return 'failed';
  if (state.status === 'idle') return 'idle';
  if (state.status === null && !state.fetched) return 'loading';
  return 'empty';
}

/** Message from a Soul error body: `{ success: false, error: { code, message } }` (or a bare `message`). */
export function apiErrorMessage(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const body = data as { message?: unknown; error?: { message?: unknown } | null };
  const message = body.error?.message ?? body.message;
  return typeof message === 'string' && message.trim() ? message : null;
}

function applyNote(state: SummarizeState, note: SummarizeNote): void {
  state.status = note.summarize_status ?? null;
  state.summary = note.link_summarize || null;
  state.error = note.summarize_error ?? null;
}

export function createSummarizeController(state: SummarizeState, deps: SummarizeDeps): SummarizeController {
  let activeNoteId: string | null = null;
  let intervalTimer: ReturnType<typeof setInterval> | null = null;
  let maxTimer: ReturnType<typeof setTimeout> | null = null;
  /** Bumped by activate()/stop(): invalidates in-flight work for a previous note. */
  let activateGen = 0;
  /** Bumped whenever timers are cleared: invalidates ticks from an earlier polling loop. */
  let loopGen = 0;
  let retrySeq = 0;

  function clearTimers(): void {
    loopGen++;
    if (intervalTimer !== null) {
      clearInterval(intervalTimer);
      intervalTimer = null;
    }
    if (maxTimer !== null) {
      clearTimeout(maxTimer);
      maxTimer = null;
    }
  }

  async function fetchNote(id: string): Promise<SummarizeNote | null> {
    try {
      return (await deps.getNote(id)).data;
    } catch (err) {
      // Keep last-known state; the next interval retries.
      console.error('summarize poll fetch failed:', err);
      return null;
    }
  }

  /** Shared by activate() and retry(): poll until a concrete state or the time limit. */
  function startPolling(id: string, gen: number): void {
    clearTimers();
    if (!shouldKeepPolling(state)) return;
    const loop = loopGen;
    const live = () => gen === activateGen && loop === loopGen;

    maxTimer = setTimeout(() => {
      if (!live()) return;
      // Gave up waiting: surface a recoverable state with the Retry button.
      if (shouldKeepPolling(state)) state.status = 'idle';
      clearTimers();
    }, deps.maxDurationMs);

    intervalTimer = setInterval(async () => {
      if (!live()) return;
      const note = await fetchNote(id);
      if (!live() || !note) return;
      applyNote(state, note);
      state.fetched = true;
      if (!shouldKeepPolling(state)) clearTimers();
    }, deps.intervalMs);
  }

  return {
    async activate(note: SummarizeNote): Promise<void> {
      // Idempotent: already polling this same note.
      if (activeNoteId === note.id && intervalTimer !== null) return;

      clearTimers();
      activeNoteId = note.id;
      const id = note.id;
      const gen = ++activateGen;

      // Seed from the passed note to avoid a blank flash (list-sourced notes
      // have no summarize_status, so guess 'done' when a summary already exists).
      state.summary = note.link_summarize || null;
      state.status = note.summarize_status ?? (note.link_summarize ? 'done' : null);
      state.error = note.summarize_error ?? null;
      state.fetched = false;

      // Authoritative state from the show endpoint.
      const fresh = await fetchNote(id);

      // We may have been stop()ped, superseded by another note, or re-activated
      // for the same note while this fetch was in flight.
      if (gen !== activateGen) return;
      if (fresh) {
        applyNote(state, fresh);
        state.fetched = true;
      }
      startPolling(id, gen);
    },

    stop(): void {
      clearTimers();
      activeNoteId = null;
      activateGen++; // invalidate any in-flight activate/fetch/retry
    },

    async retry(): Promise<void> {
      if (!activeNoteId) return;
      const id = activeNoteId;
      const gen = activateGen; // guard against close/swap during the request
      const seq = ++retrySeq;
      state.isRegenerating = true;
      try {
        await deps.regenerate(id);
        // Don't write if we've been closed or a different note is now active.
        if (gen !== activateGen) return;
        // 202: the old summary is cleared and a job is queued (or already running).
        state.status = 'pending';
        state.summary = null;
        state.error = null;
        startPolling(id, gen);
      } catch (err) {
        console.error('regenerate summarize failed:', err);
        deps.notifyError(err instanceof Error && err.message ? err.message : 'Failed to regenerate summary');
      } finally {
        if (seq === retrySeq) state.isRegenerating = false;
      }
    }
  };
}
