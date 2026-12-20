// A tiny Chrome DevTools Protocol driver: no Puppeteer, no dependencies.
// Opens a page like a real visitor and records everything that goes wrong.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CANDIDATES = [
  process.env.CHROME_PATH,
  '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium-browser', '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function launch() {
  const bin = CANDIDATES.find((p) => p && existsSync(p));
  if (!bin) throw new Error('No Chrome or Edge found. Set CHROME_PATH.');
  const profile = mkdtempSync(join(tmpdir(), 'sitedoctor-'));
  const args = ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run',
    '--no-default-browser-check', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', // software WebGL: servers have no GPU
    '--hide-scrollbars', '--mute-audio', '--disable-extensions',
    ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []), 'about:blank'];
  const proc = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  const wsUrl = await new Promise((resolve, reject) => {
    let buf = '';
    const t = setTimeout(() => reject(new Error('Chrome did not start in 30s')), 30000);
    proc.stderr.on('data', (d) => {
      buf += d;
      const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) { clearTimeout(t); resolve(m[1]); }
    });
    proc.on('exit', (c) => { clearTimeout(t); reject(new Error(`Chrome exited (${c})`)); });
  });
  const ws = new WebSocket(wsUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = () => j(new Error('CDP socket failed')); });
  const conn = new Conn(ws);
  return {
    conn,
    async close() {
      try { await conn.send('Browser.close'); } catch {}
      try { ws.close(); } catch {}
      await sleep(500);
      try { proc.kill(); } catch {}
      try { rmSync(profile, { recursive: true, force: true }); } catch {}
    },
  };
}

class Conn {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map(); this.listeners = new Set();
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.id && this.pending.has(m.id)) {
        const { res, rej } = this.pending.get(m.id);
        this.pending.delete(m.id);
        m.error ? rej(new Error(m.error.message)) : res(m.result);
      } else for (const l of this.listeners) l(m);
    };
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej });
      setTimeout(() => { if (this.pending.delete(id)) rej(new Error(`${method} timed out`)); }, 60000);
    });
  }
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
}

// What we read from the page once it has settled. Runs inside the page.
const INSPECT = `(() => {
  const abs = (u) => { try { return new URL(u, location.href).href; } catch { return null; } };
  const meta = (n) => document.querySelector('meta[name="' + n + '"], meta[property="' + n + '"]')?.content?.trim() || '';
  const links = [...document.querySelectorAll('a[href]')].map((a) => ({ href: a.getAttribute('href'), url: abs(a.getAttribute('href')), text: (a.innerText || a.getAttribute('aria-label') || '').trim().slice(0, 60) }));
  const imgs = [...document.querySelectorAll('img')].map((i) => ({ src: i.currentSrc || i.src, attr: i.getAttribute('src'), alt: i.getAttribute('alt'), broken: i.complete && i.naturalWidth === 0 && !!(i.currentSrc || i.src), lazy: i.loading === 'lazy' }));
  return {
    title: document.title.trim(), description: meta('description'), ogImage: meta('og:image'), viewport: meta('viewport'),
    lang: document.documentElement.lang || '', h1: document.querySelectorAll('h1').length,
    canonical: document.querySelector('link[rel="canonical"]')?.href || '',
    icon: !!document.querySelector('link[rel~="icon"]'),
    links, imgs,
    forms: document.querySelectorAll('form').length,
    overflowX: Math.max(document.documentElement.scrollWidth, document.body ? document.body.scrollWidth : 0) - window.innerWidth,
    textLength: (document.body?.innerText || '').length,
  };
})()`;

// Visit one URL in a fresh tab. Returns status, timings, every request, console errors, DOM facts and screenshots.
export async function visit(browser, url, { width = 1366, height = 768, mobile = false, shots = false } = {}) {
  const { conn } = browser;
  const { targetId } = await conn.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await conn.send('Target.attachToTarget', { targetId, flatten: true });
  const s = (m, p) => conn.send(m, p, sessionId);
  const reqs = new Map(); const consoleErrors = []; let mainId = null; let loaded = false; let inflight = 0; let lastNet = Date.now();
  const off = conn.on((m) => {
    if (m.sessionId !== sessionId) return;
    const p = m.params || {};
    switch (m.method) {
      case 'Network.requestWillBeSent':
        if (!reqs.has(p.requestId)) inflight++;
        reqs.set(p.requestId, { ...(reqs.get(p.requestId) || {}), url: p.request.url, type: p.type, start: p.timestamp });
        if (!mainId && p.type === 'Document') mainId = p.requestId;
        lastNet = Date.now(); break;
      case 'Network.responseReceived': {
        const r = reqs.get(p.requestId) || {};
        Object.assign(r, { status: p.response.status, mime: p.response.mimeType, headers: p.response.headers, timing: p.response.timing, fromCache: p.response.fromDiskCache });
        reqs.set(p.requestId, r); lastNet = Date.now(); break;
      }
      case 'Network.loadingFinished': { const r = reqs.get(p.requestId); if (r) { r.bytes = p.encodedDataLength; r.end = p.timestamp; } inflight = Math.max(0, inflight - 1); lastNet = Date.now(); break; }
      case 'Network.loadingFailed': { const r = reqs.get(p.requestId); if (r) { r.failed = p.errorText; r.blocked = p.blockedReason; r.canceled = p.canceled; } inflight = Math.max(0, inflight - 1); lastNet = Date.now(); break; }
      case 'Runtime.exceptionThrown': consoleErrors.push({ kind: 'exception', text: (p.exceptionDetails.exception?.description || p.exceptionDetails.text || '').split('\n').slice(0, 3).join('\n'), url: p.exceptionDetails.url, line: p.exceptionDetails.lineNumber }); break;
      case 'Runtime.consoleAPICalled': if (p.type === 'error') consoleErrors.push({ kind: 'console', text: p.args.map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 400) }); break;
      case 'Log.entryAdded': if (p.entry.level === 'error' && p.entry.source !== 'network') consoleErrors.push({ kind: 'log', text: p.entry.text.slice(0, 400), url: p.entry.url }); break;
      case 'Page.loadEventFired': loaded = true; break;
    }
  });
  try {
    await Promise.all([s('Network.enable'), s('Page.enable'), s('Runtime.enable'), s('Log.enable')]);
    await s('Network.setCacheDisabled', { cacheDisabled: true });
    await s('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
    if (shots) await s('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] }); // steadier screenshots
    if (mobile) await s('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36 SiteDoctor' });
    const t0 = Date.now();
    const nav = await s('Page.navigate', { url });
    if (nav.errorText) return { url, ok: false, error: nav.errorText, ms: Date.now() - t0 };
    for (let i = 0; i < 300 && !loaded; i++) await sleep(100); // up to 30s for the load event
    const loadMs = Date.now() - t0;
    // let late requests finish: wait for 1.2s of network quiet, at most 8s
    for (let i = 0; i < 80 && (inflight > 0 || Date.now() - lastNet < 1200); i++) await sleep(100);
    // scroll through the page so lazy images load, then come back up
    await s('Runtime.evaluate', { expression: `(async () => { const h = document.documentElement.scrollHeight; for (let y = 0; y < h; y += innerHeight * .8) { scrollTo(0, y); await new Promise(r => setTimeout(r, 120)); } scrollTo(0, 0); })()`, awaitPromise: true });
    for (let i = 0; i < 60 && (inflight > 0 || Date.now() - lastNet < 800); i++) await sleep(100);
    const dom = (await s('Runtime.evaluate', { expression: INSPECT, returnByValue: true })).result.value;
    const main = reqs.get(mainId) || {};
    const out = {
      url, finalUrl: (await s('Runtime.evaluate', { expression: 'location.href', returnByValue: true })).result.value,
      ok: true, status: main.status, ttfbMs: main.timing ? Math.round(main.timing.receiveHeadersEnd) : null, loadMs,
      headers: main.headers || {},
      requests: [...reqs.values()].filter((r) => r.url && !r.url.startsWith('data:')).map((r) => ({ url: r.url, type: r.type, status: r.status, bytes: r.bytes || 0, failed: r.failed, blocked: r.blocked, canceled: r.canceled })),
      consoleErrors, dom,
    };
    out.weightBytes = out.requests.reduce((a, r) => a + r.bytes, 0);
    if (shots) {
      await sleep(400);
      out.jpeg = Buffer.from((await s('Page.captureScreenshot', { format: 'jpeg', quality: 62, clip: { x: 0, y: 0, width, height, scale: mobile ? 0.8 : 0.5 } })).data, 'base64');
      const tiny = async () => Buffer.from((await s('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width, height, scale: 48 / width } })).data, 'base64');
      out.tiny = await tiny();
      await sleep(1500);
      out.tiny2 = await tiny(); // a second look: how much does the page move by itself?
    }
    return out;
  } catch (e) {
    return { url, ok: false, error: e.message };
  } finally {
    off();
    try { await conn.send('Target.closeTarget', { targetId }); } catch {}
  }
}
