/**
 * Clean a link typed or pasted by the user, so the same page saved twice
 * gives the same string. Used for a contact's "post to discuss" and for the
 * check-later list. Pure, tested in tests/url.test.ts.
 */

/** Query params that only track where a click came from. */
const TRACKING = /^(utm_\w+|fbclid|gclid|mc_cid|mc_eid|trk|trkInfo|trackingId|refId|lipi|licu|originalSubdomain|rcm|usp)$/i;

/**
 * The link without `#hash` and tracking params, or null when it is not an
 * http(s) URL. A missing scheme is assumed https ("forms.gle/abc").
 * LinkedIn links keep no query at all (their params are all tracking), and a
 * LinkedIn job link becomes https://www.linkedin.com/jobs/view/<id>/ whether
 * it came from /jobs/view/<id>, a search with currentJobId=<id>, or a
 * collection page. Glassdoor links keep only `jl`, Indeed links only `jk`.
 */
export function cleanLink(raw: string | undefined): string | null {
  const text = raw?.trim();
  if (!text) return null;
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!url.hostname.includes('.')) return null;
  url.hash = '';
  const host = url.hostname.toLowerCase();
  if (host === 'linkedin.com' || host.endsWith('.linkedin.com')) {
    const jobId = url.pathname.match(/^\/jobs\/view\/(?:[^/]*-)?(\d+)/)?.[1] ?? url.searchParams.get('currentJobId');
    if (jobId && /^\d+$/.test(jobId)) return `https://www.linkedin.com/jobs/view/${jobId}/`;
    url.search = '';
    return url.toString();
  }
  // Job boards whose links are one id plus a long tail of tracking.
  const keepOnly = /(^|\.)glassdoor\.[a-z.]+$/.test(host) ? 'jl' : /(^|\.)indeed\.[a-z.]+$/.test(host) ? 'jk' : null;
  if (keepOnly) {
    const id = url.searchParams.get(keepOnly);
    url.search = id ? `?${keepOnly}=${encodeURIComponent(id)}` : '';
    return url.toString();
  }
  for (const key of [...url.searchParams.keys()]) if (TRACKING.test(key)) url.searchParams.delete(key);
  return url.toString();
}
