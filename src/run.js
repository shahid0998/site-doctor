// The nightly round: examine every site, trace problems to source, diagnose, file issues, save the chart.
import { readFileSync, writeFileSync, mkdirSync, existsSync, copyFileSync, appendFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, visit } from './browser.js';
import { examine, sslDays, http, score, status, fp } from './checks.js';
import { grid, visualChange } from './png.js';
import { Repo } from './repo.js';
import { diagnose, doctorLog } from './doctor.js';
import { syncIssues, openFixPr } from './github.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DATA = join(ROOT, 'data'), SHOTS = join(DATA, 'shots');
mkdirSync(SHOTS, { recursive: true });
const readJson = (f, d) => { try { return JSON.parse(readFileSync(join(DATA, f), 'utf8')); } catch { return d; } };
const config = JSON.parse(readFileSync(join(ROOT, 'sites.json'), 'utf8'));
const only = process.argv[2]; // optional: node src/run.js <slug> to check one site
const slugify = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const runAt = new Date().toISOString();
const grids = readJson('grids.json', {});
const history = readJson('history.json', {});
const previous = readJson('latest.json', null);
const log = (...a) => console.log(...a);

const PAGE_LIKE = /(\/|\.html?|\/[^./]+)$/i;
function internalPages(home, site, max) {
  const origin = new URL(site.url).origin, seen = new Set([norm(site.url), norm(home.finalUrl || site.url)]), out = [];
  for (const l of home.dom.links) {
    if (!l.url || !l.url.startsWith(origin)) continue;
    const u = norm(l.url);
    if (seen.has(u) || !PAGE_LIKE.test(new URL(u).pathname)) continue;
    seen.add(u); out.push(u);
    if (out.length >= max) break;
  }
  return out;
}
function norm(u) { const x = new URL(u); x.hash = ''; x.search = ''; return x.href.replace(/\/$/, '') || x.href; }

async function examineSite(browser, site) {
  const slug = site.slug || slugify(site.name), t0 = Date.now(), origin = new URL(site.url).origin, host = new URL(site.url).host;
  log(`\n▶ ${site.name}  ${site.url}`);
  const [ssl, httpRedirect, robots, sitemap] = await Promise.all([
    sslDays(host), http(`http://${host}/`, { redirect: 'manual' }), http(`${origin}/robots.txt`), http(`${origin}/sitemap.xml`),
  ]);
  const home = await visit(browser, site.url, { shots: true });
  const visits = [home];
  if (home.ok) for (const u of internalPages(home, site, (config.maxPages || 8) - 1)) { log(`  · ${u}`); visits.push(await visit(browser, u)); }
  const mobile = home.ok ? await visit(browser, site.url, { width: 390, height: 844, mobile: true, shots: true }) : null;
  const ex = await examine(site, { visits, mobile, ssl, httpRedirect, robots, sitemap });
  const findings = ex.findings;

  // did the home page change since the last round?
  let vc = null, g = null, noise = null;
  try {
    if (home.tiny) {
      g = grid(home.tiny); vc = visualChange(grids[slug], g);
      if (home.tiny2) noise = visualChange(g, grid(home.tiny2));
    }
  } catch (e) { log('  visual check skipped:', e.message); }
  // pages with sliders, timers or animations move by themselves: only trust a change well above that
  if (vc !== null && noise !== null && noise > 8) { log(`  page moves by itself (${noise}%): visual check not reliable`); vc = null; }
  if (vc !== null && vc > Math.max(30, (noise || 0) * 4)) findings.push({ id: fp(site.url, 'visual', 'changed'), severity: 'minor', category: 'visual', title: `Home page looks ${vc}% different from the last check`, detail: 'Compare today\'s and the previous screenshot on the dashboard. Fine if you changed the design on purpose.' });
  if (g) grids[slug] = g;

  // trace problems to the source code
  const repo = site.repo ? new Repo(site.repo) : null;
  if (repo) for (const f of findings) {
    if (!f.needle || f.severity === 'info') continue;
    try { f.where = await repo.locate(f.needle); } catch (e) { log(`  source lookup failed: ${e.message}`); break; }
  }

  const sc = score(findings), st = status(sc, findings);
  log(`  score ${sc} (${st}) · ${findings.length} findings · thinking…`);
  // the AI only sees what's new: if the same problems were diagnosed last round, keep those notes
  const prevR = previous?.results?.find((x) => x.site?.slug === slug);
  const ids = (list) => list.filter((f) => f.severity !== 'info').map((f) => f.id).sort().join(',');
  const reuse = prevR && prevR.diagnosis?.by && !['rules', 'none'].includes(prevR.diagnosis.by) && ids(prevR.findings) === ids(findings) && ids(findings);
  const diagnosis = reuse ? { ...prevR.diagnosis, reused: prevR.diagnosis.reused || previous.runAt } : await diagnose(site, findings, repo);
  log(`  diagnosed by ${diagnosis.by}${diagnosis.reused ? ' (same problems as before: notes kept)' : ''}${diagnosis.trace?.length ? ` after ${diagnosis.trace.length} tool calls` : ''}`);

  // screenshots: keep the previous one only when something actually changed (saves repo space)
  const shot = (name, buf) => {
    if (!buf) return;
    const f = join(SHOTS, `${slug}${name}.jpg`);
    if (existsSync(f) && vc !== null && vc <= 2) return;
    if (existsSync(f) && name === '') copyFileSync(f, join(SHOTS, `${slug}-prev.jpg`));
    writeFileSync(f, buf);
  };
  shot('', home.jpeg); shot('-mobile', mobile?.jpeg);

  return {
    site: { ...site, slug }, checked: !!home.ok, score: sc, status: st, ms: Date.now() - t0,
    vitals: {
      up: !!home.ok && home.status >= 200 && home.status < 400, httpStatus: home.status ?? null, ttfbMs: home.ttfbMs ?? null, loadMs: home.loadMs ?? null,
      weightKB: home.ok ? Math.round(home.weightBytes / 1024) : null, requests: home.ok ? home.requests.length : null,
      sslDays: ssl?.days ?? null, sslIssuer: ssl?.issuer || '', pages: visits.filter((v) => v.ok).length, linksChecked: ex.linksChecked,
      consoleErrors: visits.reduce((a, v) => a + (v.consoleErrors?.length || 0), 0), visualChange: vc, selfMotion: noise, mobileOverflow: mobile?.dom?.overflowX ?? null,
    },
    pages: visits.map((v) => ({ url: v.url, status: v.status ?? 0, loadMs: v.loadMs ?? null, weightKB: v.weightBytes ? Math.round(v.weightBytes / 1024) : null, errors: v.consoleErrors?.length ?? 0, error: v.error })),
    contacts: ex.contacts, findings, diagnosis,
    shots: { desktop: existsSync(join(SHOTS, `${slug}.jpg`)) ? `shots/${slug}.jpg` : null, mobile: existsSync(join(SHOTS, `${slug}-mobile.jpg`)) ? `shots/${slug}-mobile.jpg` : null, prev: existsSync(join(SHOTS, `${slug}-prev.jpg`)) ? `shots/${slug}-prev.jpg` : null },
  };
}

// ---------- the round ----------
const t0 = Date.now();
const browser = await launch();
const results = [];
try {
  for (const site of config.sites) {
    if (only && slugify(site.name) !== only && site.slug !== only) continue;
    try { results.push(await examineSite(browser, site)); }
    catch (e) { log(`  ✖ ${site.name}: ${e.stack}`); results.push({ site: { ...site, slug: slugify(site.name) }, checked: false, score: null, status: 'unknown', error: e.message, findings: [], diagnosis: { by: 'none', items: [] }, vitals: {}, pages: [], shots: {} }); }
  }
} finally { await browser.close(); }

// issues on this repo (and optional fix PRs on the site repos)
let issues = null;
const repo = process.env.GITHUB_REPOSITORY, token = process.env.GITHUB_TOKEN;
const dashboard = config.dashboard || '';
if (repo && token && process.env.ISSUES !== 'off') {
  try { issues = await syncIssues({ results, runAt, token, repo, dry: !!process.env.DRY_RUN, dashboard }); log(`\nissues: ${JSON.stringify(issues)}`); }
  catch (e) { log(`issue sync failed: ${e.message}`); }
}
if (process.env.FIX_TOKEN) for (const r of results) {
  if (!r.site.autofix || !r.checked) continue;
  try { r.pr = await openFixPr({ site: r.site, diagnosis: r.diagnosis, findings: r.findings, token: process.env.FIX_TOKEN, runAt }); if (r.pr) log(`  fix PR for ${r.site.name}: ${JSON.stringify(r.pr)}`); }
  catch (e) { log(`  fix PR failed for ${r.site.name}: ${e.message}`); }
}

// save the chart
const model = results.map((r) => r.diagnosis?.by).find((b) => b && b !== 'rules' && b !== 'none') || 'rules';
const latest = { runAt, durationMs: Date.now() - t0, schedule: config.schedule, doctor: model, doctorLog: [...new Set(doctorLog)].slice(0, 10), issues, repo: repo || config.repo || '', results };
if (!only) {
  for (const r of results) {
    if (!r.checked && r.score === null) continue;
    const h = (history[r.site.slug] ||= []);
    const count = (s) => r.findings.filter((f) => f.severity === s).length;
    h.push({ t: runAt, score: r.score, up: r.vitals.up, ttfb: r.vitals.ttfbMs, load: r.vitals.loadMs, kb: r.vitals.weightKB, c: count('critical'), m: count('major'), n: count('minor') });
    history[r.site.slug] = h.slice(-120);
  }
  writeFileSync(join(DATA, 'history.json'), JSON.stringify(history));
}
writeFileSync(join(DATA, 'grids.json'), JSON.stringify(grids));
writeFileSync(join(DATA, only ? `latest-${only}.json` : 'latest.json'), JSON.stringify(latest, null, 1));

// report
const icon = { stable: '🟢', observe: '🟡', critical: '🔴', flatline: '⚫', unknown: '❔' };
const md = [`## 🩺 Site Doctor · ${runAt.slice(0, 16).replace('T', ' ')} UTC`, '', '| Site | Status | Score | Response | Weight | Problems |', '|---|---|---|---|---|---|',
  ...results.map((r) => `| [${r.site.name}](${r.site.url}) | ${icon[r.status]} ${r.status} | ${r.score ?? '–'} | ${r.vitals.ttfbMs ?? '–'} ms | ${r.vitals.weightKB ?? '–'} KB | ${r.findings.filter((f) => f.severity !== 'info').length} |`),
  '', `Doctor: **${model}**${issues ? ` · issues opened ${issues.created}, updated ${issues.updated}, closed ${issues.closed}` : ''}`].join('\n');
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + '\n');
log('\n' + md);
