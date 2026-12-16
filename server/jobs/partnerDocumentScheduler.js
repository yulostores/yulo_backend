import { pauseOverdue, releaseUnblocked } from '../services/partnerDocuments.service.js';
import logger from '../utils/logger.js';

// Every 10 minutes: riders whose 3-working-day re-upload deadline has passed go offline
// (services/partnerDocuments.service.js#pauseOverdue), and riders paused for a document that is
// no longer required for them get their approval back (releaseUnblocked). No Redis lock needed: each rider is
// claimed with a conditional update, so several instances running the sweep at once pause and
// message each rider exactly once.

const TICK_MS = 10 * 60 * 1000;

/** One sweep. Exported for tests. */
export const runPartnerDocumentTick = async ({ now = new Date() } = {}) => {
  const result = await pauseOverdue(now);
  if (result.paused) logger.info(result, 'Riders paused for overdue documents');
  const { released } = await releaseUnblocked();
  if (released) logger.info({ released }, 'Riders released: paused document no longer required');
  return { ...result, released };
};

/** Starts the sweeps (1 minute after boot, then every 10). Returns { stop }. */
export const startPartnerDocumentScheduler = () => {
  let running = null;
  let stopped = false;
  const tick = () => {
    if (stopped || running) return running;
    running = runPartnerDocumentTick()
      .catch((err) => logger.error({ err }, 'Rider document sweep failed'))
      .finally(() => {
        running = null;
      });
    return running;
  };
  const first = setTimeout(tick, 60 * 1000);
  const every = setInterval(tick, TICK_MS);
  return {
    stop: async () => {
      stopped = true;
      clearTimeout(first);
      clearInterval(every);
      await running;
    },
  };
};
