// The examination. Every finding comes from a rule with evidence, never from the AI.
import tls from 'node:tls';
import { createHash } from 'node:crypto';

const UA = 'Mozilla/5.0 (compatible; SiteDoctor/1.0; +https://github.com/shahid0998)';
export const fp = (...parts) => createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 12);
const kb = (b) => Math.round(b / 1024);

// ---------- network-level checks ----------
export function sslDays(host) {
  return new Promise((resolve) => {
    const sock = tls.connect({ host, port: 443, servername: host, timeout: 15000 }, () => {
      const c = sock.getPeerCertificate();
      sock.end();
      resolve(c?.valid_to ? { days: Math.floor((new Date(c.valid_to) - Date.now()) / 864e5), issuer: c.issuer?.O || c.issuer?.CN || '', validTo: c.valid_to } : null);
    });
    sock.on('error', (e) => resolve({ error: e.message }));
    sock.on('timeout', () => { sock.destroy(); resolve({ error: 'timeout' }); });
  });
}

export async function http(url, { method = 'GET', redirect = 'follow', timeout = 15000 } = {}) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), timeout); const t0 = Date.now();
  try {
    const r = await fetch(url, { method, redirect, signal: ctl.signal, headers: { 'user-agent': UA, accept: '*/*' } });
    if (method === 'GET') await r.arrayBuffer().catch(() => {});
    return { status: r.status, url: r.url, headers: Object.fromEntries(r.headers), ms: Date.now() - t0 };
  } catch (e) {
    return { status: 0, error: e.name === 'AbortError' ? 'timed out' : (e.cause?.code || e.message), ms: Date.now() - t0 };
  } finally { clearTimeout(t); }
}

// HEAD first (cheap), GET when the server doesn't like HEAD.
export async function checkLink(url) {
  let r = await http(url, { method: 'HEAD', timeout: 12000 });
  if (r.status === 0 || r.status === 405 || r.status === 403 || r.status === 404 || r.status >= 500) r = await http(url, { timeout: 15000 });
  return r;
}

async function pool(items, n, fn) {
  const out = []; let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); } }));
  return out;
}

// ---------- WhatsApp / phone ----------
export function waNumber(href) {
  try {
    const u = new URL(href);
    if (/(^|\.)wa\.me$/.test(u.hostname)) return u.pathname.replace(/\//g, '');
    if (/whatsapp\.com$/.test(u.hostname)) return u.searchParams.get('phone') || '';
    if (u.protocol === 'whatsapp:') return u.searchParams.get('phone') || '';
  } catch {}
  return null;
}
const validIntl = (n) => /^\d{10,15}$/.test(n) && !/^0/.test(n);

// ---------- the examination ----------
// visits: [{page, desktop visit}], mobile: home visit on a phone, net: network checks
export async function examine(site, { visits, mobile, ssl, httpRedirect, robots, sitemap }) {
  const F = []; const origin = new URL(site.url).origin; const host = new URL(site.url).host;
  const add = (severity, category, title, detail, extra = {}) => F.push({ id: fp(site.url, category, extra.key || title), severity, category, title, detail, ...extra });
  const home = visits[0];

  // uptime
  if (!home || !home.ok) { add('critical', 'uptime', 'Website is not loading', `The home page could not be opened: ${home?.error || 'no response'}.`, { key: 'down', page: site.url }); }
  else if (!(home.status >= 200 && home.status < 400)) add('critical', 'uptime', `Home page returns error ${home.status}`, `Visitors get an HTTP ${home.status} instead of the page.`, { key: 'down', page: site.url, evidence: { status: home.status } });

  // SSL
  if (ssl?.error) add('critical', 'ssl', 'Secure connection (HTTPS) is failing', `TLS handshake failed: ${ssl.error}.`, { key: 'ssl' });
  else if (ssl && ssl.days < 7) add('critical', 'ssl', `Security certificate expires in ${ssl.days} days`, `Browsers will show a "Not secure" warning when it runs out (${ssl.validTo}).`, { key: 'ssl-exp' });
  else if (ssl && ssl.days < 21) add('major', 'ssl', `Security certificate expires in ${ssl.days} days`, `Expires ${ssl.validTo}. Hosts like Vercel renew automatically; check renewal is working.`, { key: 'ssl-exp' });
  if (httpRedirect && !(httpRedirect.status >= 300 && httpRedirect.status < 400 && /^https:/.test(httpRedirect.headers?.location || ''))) {
    add('major', 'security', 'http:// does not redirect to https://', `Opening http://${host} returned ${httpRedirect.status || httpRedirect.error} instead of sending visitors to the secure site.`, { key: 'https-redirect' });
  }
  if (!home?.ok || !(home.status >= 200 && home.status < 400)) return { findings: F, linksChecked: 0, contacts: {} };

  // everything collected from the pages we visited
  const okVisits = visits.filter((v) => v.ok);
  const brokenAssets = new Map(); const errs = new Map(); const links = new Map(); const imgsNoAlt = []; const brokenImgs = new Map();
  for (const v of okVisits) {
    if (v !== home && !(v.status >= 200 && v.status < 400)) add('major', 'links', `Page returns error ${v.status}`, `${v.url} is linked from the site but returns HTTP ${v.status}.`, { key: 'page-' + v.url, page: v.url, needle: new URL(v.url).pathname });
    for (const r of v.requests) {
      const own = r.url.startsWith(origin);
      if ((r.status >= 400 || (r.failed && !r.canceled && r.failed !== 'net::ERR_ABORTED')) && !brokenAssets.has(r.url)) brokenAssets.set(r.url, { ...r, page: v.url, own });
    }
    for (const e of v.consoleErrors) { const k = e.text.slice(0, 120); if (!errs.has(k)) errs.set(k, { ...e, page: v.url }); }
    for (const l of v.dom.links) if (l.url && !links.has(l.url)) links.set(l.url, { ...l, page: v.url });
    for (const i of v.dom.imgs) {
      if (i.broken && !brokenImgs.has(i.src)) brokenImgs.set(i.src, { ...i, page: v.url });
      if (i.alt === null) imgsNoAlt.push({ ...i, page: v.url });
    }
  }

  // broken files the page tried to load (images, scripts, styles, fonts)
  for (const [u, r] of brokenAssets) {
    const what = { Image: 'Image', Script: 'Script', Stylesheet: 'Stylesheet', Font: 'Font', Fetch: 'Data request', XHR: 'Data request', Media: 'Video/audio' }[r.type] || 'File';
    if (/\/favicon\.ico$/.test(u) && !home.dom.icon) continue; // browsers ask for it by themselves; reported below as "No favicon"
    const sev = ['Script', 'Stylesheet'].includes(r.type) || (r.own && ['Image', 'Font', 'Fetch', 'XHR', 'Document'].includes(r.type)) ? 'major' : 'minor';
    add(sev, r.type === 'Image' ? 'images' : ['Script', 'Stylesheet'].includes(r.type) ? 'errors' : 'files', `${what} fails to load: ${short(u)}`, `${r.page} asks for ${u} and gets ${r.status || r.failed}.`, { key: 'asset-' + u, page: r.page, needle: needleFor(u, origin), evidence: { url: u, status: r.status, error: r.failed } });
    brokenImgs.delete(u);
  }
  for (const [src, i] of brokenImgs) add('major', 'images', `Broken image: ${short(src)}`, `An image on ${i.page} does not display (${src}).`, { key: 'img-' + src, page: i.page, needle: i.attr || needleFor(src, origin) });

  // JavaScript errors
  for (const e of errs.values()) if (/WebGL context|creating WebGL|WebGL.*(not supported|unavailable)/i.test(e.text)) add('info', 'errors', '3D graphics could not start on the test server', `Visitors without 3D graphics (old phones, some office PCs) see the same: ${e.text.split('\n')[0].slice(0, 160)}. Worth having a fallback.`, { key: 'webgl', page: e.page }); else add('major', 'errors', `JavaScript error: ${e.text.split('\n')[0].slice(0, 90)}`, `On ${e.page}: ${e.text}`, { key: 'js-' + e.text.slice(0, 80), page: e.page, evidence: { source: e.url, line: e.line } });

  // links: internal ones not visited + all external ones
  const visited = new Set(okVisits.map((v) => strip(v.url)));
  const toCheck = [...links.values()].filter((l) => /^https?:/.test(l.url) && !visited.has(strip(l.url)) && !waNumber(l.url)).slice(0, 80);
  const results = await pool(toCheck, 8, (l) => checkLink(strip(l.url)));
  let checked = 0;
  toCheck.forEach((l, k) => {
    const r = results[k]; checked++;
    const own = l.url.startsWith(origin);
    if (r.status >= 200 && r.status < 400) return;
    if ([401, 403, 429, 999].includes(r.status) && !own) return add('info', 'links', `Couldn't verify link: ${short(l.url)}`, `${l.url} blocks automatic checks (HTTP ${r.status}). Probably fine, but check it by hand.`, { key: 'blocked-' + l.url, page: l.page });
    add(own ? 'major' : 'minor', 'links', `Broken link: "${l.text || short(l.url)}"`, `On ${l.page}, the link to ${l.url} ${r.status ? `returns HTTP ${r.status}` : `fails (${r.error})`}.`, { key: 'link-' + l.url, page: l.page, needle: l.href, evidence: { url: l.url, status: r.status, error: r.error } });
  });

  // WhatsApp and phone links: the sales channel for small businesses
  const contacts = { whatsapp: [], phone: [], email: [] };
  for (const l of links.values()) {
    const n = waNumber(l.url);
    if (n !== null) {
      contacts.whatsapp.push(n || 'share');
      // an empty number (wa.me/?text=…) is a valid "share" link: the sender picks the contact
      if (n && !validIntl(n)) add('major', 'contact', `WhatsApp button has a wrong number: "${n}"`, `The WhatsApp link on ${l.page} (${l.href}) needs the full number with country code and no + or 0, e.g. 919876543210. As it is, customers can't reach you.`, { key: 'wa-' + n, page: l.page, needle: l.href });
    } else if (/^tel:/i.test(l.href || '')) {
      const d = l.href.replace(/^tel:/i, '').replace(/[^\d+]/g, ''); contacts.phone.push(d);
      if (d.replace(/\D/g, '').length < 10) add('major', 'contact', `Call button has an incomplete number: "${d}"`, `The phone link on ${l.page} (${l.href}) is too short to dial.`, { key: 'tel-' + d, page: l.page, needle: l.href });
    } else if (/^mailto:/i.test(l.href || '')) contacts.email.push(l.href.slice(7).split('?')[0]);
  }

  // phone layout
  if (mobile?.ok && mobile.dom.overflowX > 4) add('major', 'mobile', `Page is ${mobile.dom.overflowX}px wider than a phone screen`, 'On a phone the page can be dragged sideways: something is too wide for the screen.', { key: 'overflow' });
  if (mobile?.ok && !mobile.dom.viewport) add('major', 'mobile', 'No mobile viewport tag', 'Without <meta name="viewport"> phones show a shrunken desktop page.', { key: 'viewport', needle: '</head>' });

  // speed and weight
  const wKB = kb(home.weightBytes);
  if (wKB > 3072) add('major', 'speed', `Home page is heavy: ${(wKB / 1024).toFixed(1)} MB`, `Visitors download ${(wKB / 1024).toFixed(1)} MB in ${home.requests.length} requests. On a 4G connection that's slow; the biggest files are listed below.`, { key: 'weight', evidence: { biggest: biggest(home) } });
  else if (wKB > 1536) add('minor', 'speed', `Home page weighs ${(wKB / 1024).toFixed(1)} MB`, `${home.requests.length} requests. Smaller images would make it faster on mobile data.`, { key: 'weight', evidence: { biggest: biggest(home) } });
  if (home.ttfbMs > 1500) add('minor', 'speed', `Server is slow to answer: ${home.ttfbMs} ms`, 'The first byte took more than 1.5 s to arrive.', { key: 'ttfb' });
  if (home.loadMs > 8000) add('minor', 'speed', `Page takes ${(home.loadMs / 1000).toFixed(1)} s to load`, `Measured ${process.env.GITHUB_ACTIONS ? 'from a GitHub server' : 'from this computer'} with the cache off. The load event waits for every file, including slow third-party ones.`, { key: 'load' });
  for (const r of home.requests) if (r.type === 'Image' && r.bytes > 500 * 1024) add('minor', 'speed', `Oversized image: ${short(r.url)} (${kb(r.bytes)} KB)`, 'Resize or convert to WebP/AVIF; images on a web page rarely need more than ~200 KB.', { key: 'bigimg-' + r.url, needle: needleFor(r.url, origin) });

  // findability (SEO) and accessibility
  const d = home.dom;
  if (!d.title) add('minor', 'seo', 'Page has no title', 'Google and browser tabs show the <title>; it is empty.', { key: 'title', needle: '</head>' });
  if (!d.description) add('minor', 'seo', 'No meta description', 'Google shows this text under the link in search results.', { key: 'desc', needle: '</head>' });
  if (!d.lang) add('minor', 'seo', 'Language not set (<html lang>)', 'Screen readers and Google use it to know the page language.', { key: 'lang', needle: '<html' });
  if (!d.ogImage) add('info', 'seo', 'No share image (og:image)', 'Links shared on WhatsApp and Facebook show no preview picture.', { key: 'og', needle: '</head>' });
  if (d.h1 === 0) add('info', 'seo', 'No main heading (<h1>)', 'Each page should have one <h1> describing it.', { key: 'h1' });
  if (!d.icon) add('info', 'seo', 'No favicon', 'The browser tab shows a blank icon.', { key: 'icon' });
  const noAlt = uniq(imgsNoAlt.map((i) => i.src));
  if (noAlt.length) add('minor', 'seo', `${noAlt.length} image${noAlt.length > 1 ? 's have' : ' has'} no alt text`, 'Blind visitors and Google can\'t tell what the picture shows.', { key: 'alt', evidence: { images: noAlt.slice(0, 8) }, needle: imgsNoAlt[0]?.attr });
  if (robots && robots.status !== 200) add('info', 'seo', 'No robots.txt', 'Optional, but it tells search engines where the sitemap is.', { key: 'robots' });
  if (sitemap && sitemap.status !== 200) add('info', 'seo', 'No sitemap.xml', 'A sitemap helps Google find every page.', { key: 'sitemap' });

  // security headers (good practice, low priority)
  const h = home.headers ? Object.fromEntries(Object.entries(home.headers).map(([k, v]) => [k.toLowerCase(), v])) : {};
  const missing = [['strict-transport-security', 'HSTS'], ['x-content-type-options', 'X-Content-Type-Options'], ['content-security-policy', 'Content-Security-Policy'], ['referrer-policy', 'Referrer-Policy']].filter(([k]) => !h[k]).map(([, n]) => n);
  if (missing.length) add('info', 'security', `Missing security headers: ${missing.join(', ')}`, 'These browser protections are off. Can be added in vercel.json headers.', { key: 'headers', evidence: { missing } });

  return { findings: F, linksChecked: checked, contacts };
}

const strip = (u) => { try { const x = new URL(u); x.hash = ''; return x.href; } catch { return u; } };
const short = (u) => { try { const x = new URL(u); const p = x.pathname.split('/').filter(Boolean).pop() || x.host; return p.length > 40 ? p.slice(0, 37) + '…' : p; } catch { return String(u).slice(0, 40); } };
const uniq = (a) => [...new Set(a)];
const needleFor = (u, origin) => { try { const x = new URL(u); return x.origin === origin ? decodeURIComponent(x.pathname) : u; } catch { return u; } };
const biggest = (v) => v.requests.filter((r) => r.bytes).sort((a, b) => b.bytes - a.bytes).slice(0, 5).map((r) => ({ url: r.url, kb: kb(r.bytes), type: r.type }));

// Score 0–100: what a visitor would feel. Critical problems dominate.
export function score(findings) {
  const w = { critical: 45, major: 9, minor: 2.5, info: 0.4 };
  const s = 100 - findings.reduce((a, f) => a + w[f.severity], 0);
  return Math.max(0, Math.min(100, Math.round(s)));
}
export const status = (sc, findings) => findings.some((f) => f.category === 'uptime') ? 'flatline' : findings.some((f) => f.severity === 'critical') ? 'critical' : sc < 70 ? 'observe' : 'stable';
