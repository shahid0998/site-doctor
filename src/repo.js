// Reads a site's public GitHub repo so problems can be traced to a file and line.
const TEXT = /\.(html?|jsx?|tsx?|mjs|cjs|css|scss|json|md|astro|vue|svelte|xml|txt|webmanifest|ya?ml)$/i;
const SKIP = /(^|\/)(node_modules|dist|build|\.next|\.output|\.vercel|\.git|coverage|vendor)\//;
const MAX_FILES = 400, MAX_BYTES = 400 * 1024;

const gh = async (path) => {
  const headers = { accept: 'application/vnd.github+json', 'user-agent': 'site-doctor' };
  if (process.env.GITHUB_TOKEN) {
    const r = await fetch(`https://api.github.com${path}`, { headers: { ...headers, authorization: `Bearer ${process.env.GITHUB_TOKEN}` } });
    if (r.status !== 401) return r; // a rejected token: public repos can still be read without one
  }
  return fetch(`https://api.github.com${path}`, { headers });
};

export class Repo {
  constructor(full) { this.full = full; this.files = null; this.cache = new Map(); this.branch = 'main'; }

  async tree() {
    if (this.files) return this.files;
    const info = await gh(`/repos/${this.full}`);
    if (!info.ok) throw new Error(`repo ${this.full}: HTTP ${info.status}`);
    this.branch = (await info.json()).default_branch;
    const t = await gh(`/repos/${this.full}/git/trees/${this.branch}?recursive=1`);
    if (!t.ok) throw new Error(`tree ${this.full}: HTTP ${t.status}`);
    this.files = (await t.json()).tree.filter((x) => x.type === 'blob').map((x) => ({ path: x.path, size: x.size }));
    return this.files;
  }

  async read(path) {
    if (this.cache.has(path)) return this.cache.get(path);
    const r = await fetch(`https://raw.githubusercontent.com/${this.full}/${this.branch}/${path.split('/').map(encodeURIComponent).join('/')}`);
    const text = r.ok ? await r.text() : null;
    this.cache.set(path, text);
    return text;
  }

  async textFiles() {
    const files = (await this.tree()).filter((f) => TEXT.test(f.path) && !SKIP.test(f.path) && f.size < MAX_BYTES && !/(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/.test(f.path)).slice(0, MAX_FILES);
    let i = 0;
    await Promise.all(Array.from({ length: 8 }, async () => { while (i < files.length) await this.read(files[i++].path); }));
    return files.map((f) => f.path);
  }

  // Find where a URL/path/text appears in the source. Tries the exact text, then the file name.
  async locate(needle, limit = 3) {
    if (!needle) return [];
    const tries = [needle];
    try { const u = new URL(needle, 'https://x.invalid'); const base = decodeURIComponent(u.pathname.split('/').pop() || ''); if (base && base !== needle && base.length > 3) tries.push(base); } catch {}
    const paths = await this.textFiles();
    for (const t of tries) {
      const hits = [];
      for (const p of paths) {
        const text = this.cache.get(p); if (!text) continue;
        const lines = text.split('\n');
        for (let n = 0; n < lines.length && hits.length < limit; n++) {
          if (lines[n].includes(t)) hits.push({ path: p, line: n + 1, snippet: lines.slice(Math.max(0, n - 2), n + 3).map((l, k) => `${Math.max(1, n - 1) + k}| ${l.slice(0, 220)}`).join('\n') });
        }
        if (hits.length >= limit) break;
      }
      if (hits.length) return hits.map((h) => ({ ...h, url: `https://github.com/${this.full}/blob/${this.branch}/${h.path}#L${h.line}`, matched: t }));
    }
    return [];
  }

  async search(text, limit = 10) {
    const out = [];
    for (const p of await this.textFiles()) {
      const lines = (this.cache.get(p) || '').split('\n');
      lines.forEach((l, n) => { if (out.length < limit && l.toLowerCase().includes(text.toLowerCase())) out.push(`${p}:${n + 1}: ${l.trim().slice(0, 160)}`); });
      if (out.length >= limit) break;
    }
    return out;
  }
}
