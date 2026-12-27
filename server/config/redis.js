import Redis from 'ioredis';
import { env } from './env.js';
import logger from '../utils/logger.js';

// Redis is optional — if REDIS_URL is not set, skip and use a no-op client.
//
// It must never give up reconnecting: every signed-in request checks the logout denylist
// (services/auth.service.js), so a client that stays closed after one dropped connection locks
// everyone out until the server restarts. While Redis is away, commands wait briefly for it to
// come back and then fail, so requests get an answer instead of hanging.
export const redis = env.REDIS_URL
  ? new Redis(env.REDIS_URL, {
      lazyConnect: true,
      retryStrategy: (attempt) => Math.min(attempt * 200, 2000),
      maxRetriesPerRequest: 1,
      commandTimeout: 5000,
    })
  : null;

if (redis) {
  redis.on('connect', () => logger.info('Redis connected'));
  redis.on('error', (err) => logger.error({ err }, 'Redis error'));
}

export async function connectRedis() {
  if (!redis) {
    logger.warn('REDIS_URL not set — running without cache');
    return;
  }
  if (redis.status === 'ready') return;
  try {
    await redis.connect();
  } catch (err) {
    logger.warn({ err }, 'Redis unavailable, continuing without cache');
  }
}
