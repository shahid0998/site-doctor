// The doctor: an AI agent that investigates the findings with tools and writes the diagnosis.
// Rules decide WHAT is wrong; the agent explains WHY and HOW to fix it.
// By default the AI is a small open model running on the same machine with Ollama (free, no key,
// no account). Any OpenAI-compatible endpoint works: set DOCTOR_URL, DOCTOR_MODELS and DOCTOR_KEY.
// If no model answers, a rules-only doctor writes the notes instead.

const ENDPOINT = process.env.DOCTOR_URL || 'http://127.0.0.1:11434/v1/chat/completions';
export const PREFERRED = (process.env.DOCTOR_MODELS || 'qwen2.5:7b').split(',').map((s) => s.trim()).filter(Boolean);
const KEY = process.env.DOCTOR_KEY || '';
const MAX_STEPS = Number(process.env.DOCTOR_STEPS) || 5;
const TIMEOUT = 300000; // a small model on a CPU is slow: give each answer up to 5 minutes
let chosenModel = null, modelDead = false;
export const doctorLog = []; // why the AI was or wasn't used: saved with the round

const TOOLS = [
  { name: 'search_code', description: 'Search the site\'s source code for a piece of text. Returns up to 10 "path:line: text" matches.', parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
  { name: 'read_file', description: 'Read lines of a source file from the site\'s repo.', parameters: { type: 'object', properties: { path: { type: 'string' }, start: { type: 'integer' }, end: { type: 'integer' } }, required: ['path'] } },
  { name: 'list_files', description: 'List repo file paths that contain the given text (e.g. "images/", ".html").', parameters: { type: 'object', properties: { contains: { type: 'string' } }, required: ['contains'] } },
  { name: 'fetch_url', description: 'Fetch a URL on the live site; returns HTTP status, content type and the first 1500 characters.', parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] } },
  { name: 'submit_diagnosis', description: 'Finish: submit the diagnosis for every finding.', parameters: {
    type: 'object', required: ['summary', 'note_for_owner', 'items'],
    properties: {
      summary: { type: 'string', description: 'Two sentences for the developer: overall health and the most urgent thing.' },
      note_for_owner: { type: 'string', description: 'A short, friendly note for the business owner in plain English, no jargon.' },
      items: { type: 'array', items: { type: 'object', required: ['finding_id', 'explanation', 'cause', 'fix'], properties: {
        finding_id: { type: 'string' }, explanation: { type: 'string', description: 'What the visitor experiences, in plain words.' },
        cause: { type: 'string', description: 'The most likely cause, citing file:line when you found it.' },
        fix: { type: 'string', description: 'Concrete steps to fix.' },
        edits: { type: 'array', description: 'Optional exact code edits. "find" must be copied exactly from a file you read and appear once.', items: { type: 'object', required: ['path', 'find', 'replace'], properties: { path: { type: 'string' }, find: { type: 'string' }, replace: { type: 'string' } } } },
      } } },
    } } },
].map((f) => ({ type: 'function', function: f }));

const SYSTEM = `You are Site Doctor, a careful web developer doing the nightly check of a small business website.
You get FINDINGS that automated rules have already verified. Your job:
1. Investigate the important ones (critical/major first) with the tools: find where in the source code they come from.
2. Call submit_diagnosis with one item per finding id you were given.
Rules: never invent problems that are not in the findings. Be specific and short. Cite file:line when you found it.
Only propose "edits" when you read the exact text in a file and are confident; "find" must be copied character-for-character.
Use at most ${MAX_STEPS - 1} tool calls before submitting.`;

async function chat(_, body) {
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), TIMEOUT);
  try {
    const r = await fetch(ENDPOINT, { method: 'POST', signal: ctl.signal, headers: { ...(KEY ? { authorization: `Bearer ${KEY}` } : {}), 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) });
    const text = await r.text();
    if (!r.ok) { const e = new Error(`model ${r.status}: ${text.slice(0, 200)}`); e.status = r.status; throw e; }
    try { return JSON.parse(text); } catch { throw new Error(`not a chat API answer: ${text.slice(0, 80)}`); }
  } catch (e) { if (e.name === 'AbortError') throw new Error('model timed out'); throw e; }
  finally { clearTimeout(t); }
}

async function pickModel(token) {
  if (chosenModel || modelDead) return chosenModel;
  for (const m of PREFERRED) {
    try { await chat(token, { model: m, messages: [{ role: 'user', content: 'Reply with OK.' }], max_tokens: 5 }); chosenModel = m; return m; }
    catch (e) { console.log(`  model ${m} unavailable: ${e.message.slice(0, 120)}`); doctorLog.push(`${m}: ${e.message.slice(0, 300)}`); if (e.status === 401 || e.status === 403) break; }
  }
  modelDead = true; return null;
}

const clip = (s, n = 1800) => (s.length > n ? s.slice(0, n) + `\n…(${s.length - n} more chars)` : s);

async function runTool(name, args, { repo, site }) {
  try {
    if (name === 'search_code') return repo ? (await repo.search(args.text)).join('\n') || 'no matches' : 'no repo';
    if (name === 'list_files') return repo ? (await repo.tree()).map((f) => f.path).filter((p) => p.includes(args.contains)).slice(0, 40).join('\n') || 'none' : 'no repo';
    if (name === 'read_file') {
      if (!repo) return 'no repo';
      const t = await repo.read(args.path); if (t == null) return 'file not found';
      const lines = t.split('\n'), a = Math.max(1, args.start || 1), b = Math.min(lines.length, args.end || a + 80, a + 120);
      return lines.slice(a - 1, b).map((l, k) => `${a + k}| ${l}`).join('\n') + (b < lines.length ? `\n…(${lines.length} lines total)` : '');
    }
    if (name === 'fetch_url') {
      const u = new URL(args.url, site.url);
      if (u.origin !== new URL(site.url).origin) return 'only URLs on the site itself can be fetched';
      const r = await fetch(u, { headers: { 'user-agent': 'SiteDoctor' } });
      return `HTTP ${r.status} ${r.headers.get('content-type') || ''}\n${(await r.text()).slice(0, 1500)}`;
    }
  } catch (e) { return `tool error: ${e.message}`; }
  return 'unknown tool';
}

// Check every proposed edit against the real file: "find" must appear exactly once.
async function verifyEdits(items, repo) {
  for (const it of items) {
    if (!Array.isArray(it.edits)) { it.edits = []; continue; }
    const ok = [];
    for (const e of it.edits) {
      const t = repo && e.path && typeof e.find === 'string' && e.find.length > 2 ? await repo.read(e.path) : null;
      if (t && t.split(e.find).length === 2 && e.find !== e.replace) ok.push({ path: e.path, find: e.find, replace: e.replace, line: t.slice(0, t.indexOf(e.find)).split('\n').length });
    }
    it.edits = ok;
  }
  return items;
}

export async function diagnose(site, findings, repo) {
  const serious = findings.filter((f) => f.severity !== 'info');
  if (!serious.length) return { by: 'rules', summary: 'Healthy: no problems a visitor would notice.', note_for_owner: 'Your website checked out fine today. Nothing to do.', items: [] };
  const token = null;
  const model = process.env.DOCTOR_AI !== 'off' ? await pickModel(token) : null;
  if (!model) return rulesDoctor(site, serious);

  const brief = serious.slice(0, 8).map((f) => ({ id: f.id, severity: f.severity, title: f.title, detail: clip(f.detail, 300), page: f.page, where: (f.where || []).map((w) => `${w.path}:${w.line}`) }));
  const messages = [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: `Site: ${site.name} (${site.url})\nRepo: ${site.repo || 'none'}\nFINDINGS:\n${JSON.stringify(brief, null, 1)}` },
  ];
  const trace = [];
  try {
    for (let step = 0; step < MAX_STEPS; step++) {
      const last = step === MAX_STEPS - 1;
      const res = await chat(token, { model, messages, tools: TOOLS, tool_choice: last ? { type: 'function', function: { name: 'submit_diagnosis' } } : 'auto', temperature: 0.2, max_tokens: 1400 });
      const msg = res.choices[0].message;
      messages.push({ role: 'assistant', content: msg.content || '', ...(msg.tool_calls ? { tool_calls: msg.tool_calls } : {}) });
      if (!msg.tool_calls?.length) { messages.push({ role: 'user', content: 'Please call submit_diagnosis now.' }); continue; }
      for (const call of msg.tool_calls) {
        let args = {}; try { args = JSON.parse(call.function.arguments || '{}'); } catch {}
        if (call.function.name === 'submit_diagnosis') {
          const known = new Set(serious.map((f) => f.id));
          const items = await verifyEdits((args.items || []).filter((i) => known.has(i.finding_id)), repo);
          const rules = rulesDoctor(site, serious);
          // quality guard: small models sometimes leave fields empty or paste a tool call as text
          const bad = (s) => typeof s !== 'string' || s.trim().length < 12 || /\b(search_code|read_file|list_files|fetch_url|submit_diagnosis)\b|\w+\(\w+=/.test(s);
          let patched = 0;
          for (const it of items) {
            const r = rules.items.find((x) => x.finding_id === it.finding_id);
            for (const k of ['explanation', 'cause', 'fix']) if (bad(it[k])) { it[k] = r[k]; patched++; }
          }
          for (const f of rules.items) if (!items.some((i) => i.finding_id === f.finding_id)) { items.push(f); patched++; }
          return { by: model, summary: bad(args.summary) ? rules.summary : args.summary, note_for_owner: bad(args.note_for_owner) ? rules.note_for_owner : args.note_for_owner, items, trace, patched };
        }
        const out = clip(await runTool(call.function.name, args, { repo, site }));
        trace.push({ tool: call.function.name, args, chars: out.length });
        messages.push({ role: 'tool', tool_call_id: call.id, content: out });
      }
    }
  } catch (e) {
    console.log(`  doctor AI failed for ${site.name}: ${e.message.slice(0, 160)}`); doctorLog.push(`${site.name}: ${e.message.slice(0, 300)}`);
    if (e.status === 429 || /timed out/.test(e.message)) modelDead = true; // limit reached or too slow: rules for the rest of the round
  }
  return { ...rulesDoctor(site, serious), trace };
}

// ---------- the rules-only doctor ----------
const PLAYBOOK = {
  uptime: ['Visitors see an error instead of the website.', 'The host is down, the deployment failed, or the domain is misconfigured.', 'Open the hosting dashboard (Vercel) and check the latest deployment and domain settings.'],
  ssl: ['Browsers may warn visitors that the site is not secure.', 'The HTTPS certificate is close to expiry or failing.', 'Check the domain settings at the host; Vercel renews certificates automatically when DNS points at it.'],
  links: ['Visitors click and land on an error page.', 'The link points to a page or file that was renamed, moved or deleted.', 'Update the link to the right address, or remove it.'],
  images: ['A picture is missing and shows as a broken icon or a blank space.', 'The image file was renamed, moved, or its path has the wrong letter case (Linux servers are case-sensitive).', 'Fix the path in the code, or upload the missing file.'],
  errors: ['Part of the page may not work (buttons, menus, forms or animations).', 'A script crashes, or a file it needs fails to load.', 'Open the page with the browser console open (F12) and fix the first error shown.'],
  files: ['A file the page asks for is missing, for example the browser-tab icon or a font.', 'The file was renamed, moved or never uploaded, or the path in the code is wrong.', 'Upload the file, or change the path in the code to a file that exists.'],
  contact: ['Customers tap the button but can\'t reach the business.', 'The phone number in the link is incomplete or in the wrong format.', 'Use the full international number with no + or leading 0, e.g. https://wa.me/919876543210.'],
  mobile: ['On phones the page wobbles sideways or looks zoomed out.', 'An element (image, table, wide text or animation) is wider than the screen.', 'Find the wide element and add max-width: 100%, or overflow-x: hidden on the section.'],
  speed: ['The page loads slowly, especially on mobile data.', 'Large images or too many files.', 'Resize images to the size they are shown at and convert them to WebP; lazy-load images below the fold.'],
  seo: ['Google and social apps understand the page less well.', 'Missing page information (title, description, alt text or language).', 'Add the missing tag or attribute in the page <head> or <img> tags.'],
  security: ['No visible effect, but the site is less protected.', 'Missing HTTPS redirect or security headers.', 'Add headers in vercel.json ("headers") or the host settings.'],
  visual: ['The home page looks very different from the last check.', 'A design change, or something failed to load.', 'Compare the two screenshots; if the change wasn\'t intended, look at the latest commit.'],
};
export function rulesDoctor(site, findings) {
  const crit = findings.filter((f) => f.severity === 'critical'), major = findings.filter((f) => f.severity === 'major');
  const top = crit[0] || major[0] || findings[0];
  return {
    by: 'rules',
    summary: `${findings.length} problem${findings.length === 1 ? '' : 's'} found (${crit.length} critical, ${major.length} major). Most urgent: ${top.title}.`,
    note_for_owner: crit.length ? `Your website has an urgent problem: ${top.title.toLowerCase()}. We're on it.` : major.length ? `Your website is working, but ${major.length} thing${major.length === 1 ? '' : 's'} need fixing so customers don't run into problems.` : 'Your website is working well. A few small improvements are possible.',
    items: findings.map((f) => {
      const [explanation, cause, fix] = PLAYBOOK[f.category] || PLAYBOOK.errors;
      const w = f.where?.[0];
      return { finding_id: f.id, explanation, cause: w ? `${cause} Found in ${w.path}:${w.line}.` : cause, fix, edits: [] };
    }),
  };
}
