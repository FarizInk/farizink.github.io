import { getNote, regenerateSummarize, type Note, type SummarizeStatus } from './notes';
import { createSummarizeController, initialSummarizeState, summaryView, type SummaryView } from './summarizePoll';
import { toast } from 'svelte-sonner';

export interface SummarizePoller {
  readonly status: SummarizeStatus | null; // null = unknown (not yet fetched)
  readonly summary: string | null;
  readonly error: string | null; // summarize_error, only when status is 'failed'
  readonly view: SummaryView;
  readonly isRegenerating: boolean;
  activate(note: Note): Promise<void>;
  stop(): void;
  retry(): Promise<void>;
}

const DEFAULT_INTERVAL_MS = 7000;
// 3 attempts with ~60s backoff can run past 4 minutes before reaching 'failed'.
const DEFAULT_MAX_DURATION_MS = 600_000; // 10 minutes

/**
 * Reactive poller for a note's async link-summarize job.
 *
 * Mirrors the createWebSocket pattern: holds internal $state and returns
 * readonly getters + control functions. Call activate(note) when the detail
 * modal opens for a linked note; call stop() when it closes. The polling and
 * retry logic lives in summarizePoll.ts (rune-free, so it can be unit tested).
 */
export function createSummarizePoller(opts?: {
  intervalMs?: number;
  maxDurationMs?: number;
}): SummarizePoller {
  const state = $state(initialSummarizeState());

  const controller = createSummarizeController(state, {
    getNote,
    regenerate: regenerateSummarize,
    notifyError: message => toast.error(message),
    intervalMs: opts?.intervalMs ?? DEFAULT_INTERVAL_MS,
    maxDurationMs: opts?.maxDurationMs ?? DEFAULT_MAX_DURATION_MS
  });

  return {
    get status(): SummarizeStatus | null {
      return state.status;
    },
    get summary(): string | null {
      return state.summary;
    },
    get error(): string | null {
      return state.error;
    },
    get view(): SummaryView {
      return summaryView(state);
    },
    get isRegenerating(): boolean {
      return state.isRegenerating;
    },
    activate: controller.activate,
    stop: controller.stop,
    retry: controller.retry
  };
}
