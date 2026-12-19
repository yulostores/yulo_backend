// YouTube links as people paste them → the 11-character video id, and a best-effort check that the
// video can be played inside the rider app.

const ID = /^[A-Za-z0-9_-]{11}$/;
const HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtube-nocookie.com', 'www.youtube-nocookie.com']);

/** The video id in a watch / share / Shorts / live / embed link, or null. */
export const youtubeIdFrom = (link) => {
  const text = String(link ?? '').trim();
  let url;
  try {
    url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  const parts = url.pathname.split('/').filter(Boolean);
  let id = null;
  if (host === 'youtu.be') id = parts[0];
  else if (HOSTS.has(host)) {
    id = parts[0] === 'watch' ? url.searchParams.get('v') : ['shorts', 'live', 'embed', 'v'].includes(parts[0]) ? parts[1] : null;
  }
  return id && ID.test(id) ? id : null;
};

const lookup = async (youtubeId) => {
  const watchUrl = encodeURIComponent(`https://www.youtube.com/watch?v=${youtubeId}`);
  const res = await fetch(`https://www.youtube.com/oembed?format=json&url=${watchUrl}`, { signal: AbortSignal.timeout(5000) });
  // 400 / 404: no such video. 401 / 403: private, or its owner doesn't allow it on other sites.
  if (res.status === 400 || res.status === 404) return { state: 'missing' };
  if (res.status === 401 || res.status === 403) return { state: 'blocked' };
  if (!res.ok) return { state: 'unknown' };
  return { state: 'ok', title: (await res.json()).title ?? null };
};

let lookupForTests;
export const __setYoutubeLookupForTests = (fn) => {
  lookupForTests = fn;
};

/** { state: 'ok' | 'missing' | 'blocked' | 'unknown', title? }. 'unknown' when YouTube can't be reached. */
export const checkYoutubeVideo = async (youtubeId) => {
  try {
    return await (lookupForTests ?? lookup)(youtubeId);
  } catch {
    return { state: 'unknown' };
  }
};
