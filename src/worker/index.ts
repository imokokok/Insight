import handler from 'vinext/server/fetch-handler';

import { dispatchTursoFallbacks, type SnapshotClockEnvironment } from './turso-fallback-dispatch';

interface WorkerEnvironment extends SnapshotClockEnvironment {
  [key: string]: unknown;
}

interface ScheduledEvent {
  scheduledTime: number;
  cron: string;
}

interface VinextFetchHandler {
  fetch(request: Request, env: unknown, context: unknown): Promise<Response>;
}

const vinextHandler = handler as unknown as VinextFetchHandler;

export default {
  fetch(request: Request, env: WorkerEnvironment, context: unknown): Promise<Response> {
    return vinextHandler.fetch(request, env, context);
  },

  async scheduled(event: ScheduledEvent, env: WorkerEnvironment): Promise<void> {
    const scheduledAt = new Date(event.scheduledTime).toISOString();

    try {
      const dispatched = await dispatchTursoFallbacks(env);
      console.info(
        `[snapshot-clock] cron=${event.cron} scheduled_at=${scheduledAt} dispatched=${dispatched}`
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : 'unknown failure';
      console.error(
        `[snapshot-clock] cron=${event.cron} scheduled_at=${scheduledAt} failed=${message}`
      );
      throw error;
    }
  },
};
