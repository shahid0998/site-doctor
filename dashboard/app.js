// Site Doctor ward: reads the chart the nightly round saved, draws a bedside monitor per site.
const params = new URLSearchParams(location.search);
const REPO = params.get('repo') || 'shahid0998/site-doctor';
const SOURCES = ['../data/', `https://raw.githubusercontent.com/${REPO}/main/data/`];
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const SEV = ['critical', 'major', 'minor', 'info'];
const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
let base = "", data = null, hist = {};

async function load() {
  for (const b of SOURCES) {
    try {
      const r = await fetch(`${b}latest.json?t=${Date.now() / 6e4 | 0}`, { cache: 'no-store' });
      if (!r.ok) continue;
      data = await r.json(); base = b;
      hist = await fetch(`${b}history.json?t=${Date.now() / 6e4 | 0}`).then((x) => (x.ok ? x.json() : {})).catch(() => ({}));
      return true;
    } catch {}
  }
  return false;
}

// ---------- header ----------
function header() {
  const d = new Date(data.runAt);
  $('lastRound').textContent = `${d.toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' })} IST · ${Math.round(data.durationMs / 1000)} s`;
  $('doctor').textContent = data.doctor === 'rules' ? 'Rules engine' : `AI · ${data.doctor.split('/').pop()}`;
  const repo = data.repo || REPO;
  $('issuesLink').href = `https://github.com/${repo}/issues?q=is%3Aissue+is%3Aopen+label%3Asite-doctor`;
  $('runLink').href = `https://github.com/${repo}/actions/workflows/doctor.yml`;
  $('repoLink').href = `https://github.com/${repo}`;
  const tick = () => {
    const now = new Date(), next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 2, 30));
    if (next <= now) next.setUTCDate(next.getUTCDate() + 1);
    const m = Math.round((next - now) / 6e4);
    $('nextRound').textContent = `in ${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m · 08:00 IST`;
  };
  tick(); setInterval(tick, 30000);
}

function census() {
  const n = (s) => data.results.filter((r) => r.status === s).length;
  const scored = data.results.filter((r) => r.score != null);
  const avg = scored.length ? Math.round(scored.reduce((a, r) => a + r.score, 0) / scored.length) : '–';
  const open = data.results.reduce((a, r) => a + r.findings.filter((f) => f.severity !== 'info').length, 0);
  $('census').innerHTML = [
    ['stable', n('stable'), 'stable'], ['observe', n('observe'), 'under observation'], ['critical', n('critical') + n('flatline'), 'critical'],
    ['avg', avg, 'average health score'], ['avg', open, 'open problems'],
  ].map(([c, v, l]) => `<div class="cen ${c}"><i></i><b>${v}</b><span>${l}</span></div>`).join('');
}

// ---------- the ward ----------
const fmtKB = (kb) => (kb == null ? '–' : kb >= 1024 ? `${(kb / 1024).toFixed(1)}<small>MB</small>` : `${kb}<small>KB</small>`);
function ward() {
  $('ward').innerHTML = data.results.map((r, i) => {
    const v = r.vitals || {}, probs = r.findings.filter((f) => f.severity !== 'info');
    const sslBad = v.sslDays != null && v.sslDays < 21;
    return `<button class="bed" data-i="${i}" aria-label="Open the chart for ${esc(r.site.name)}">
      <div class="bed-head">
        <div><div class="bed-no">BED ${String(i + 1).padStart(2, '0')}</div><div class="bed-name">${esc(r.site.name)}${r.site.client ? '<span class="client">CLIENT</span>' : ''}</div><div class="bed-url">${esc(r.site.url.replace(/^https:\/\//, ''))}</div></div>
        <span class="chip ${r.status}">${r.status}</span>
      </div>
      <div class="screen">
        <div class="traces"><canvas data-mon="${i}"></canvas><span class="trace-lbl t1">ECG · response</span><span class="trace-lbl t2">PLETH · health</span>${r.status === 'flatline' ? '<span class="alarm">NO PULSE · SITE DOWN</span>' : r.status === 'critical' ? '<span class="alarm">ALARM</span>' : ''}</div>
        <div class="vitals">
          <div class="vital ${r.score >= 70 ? 'v-g' : r.score >= 40 ? 'v-y' : 'v-r'}"><span>SCORE</span><b>${r.score ?? '--'}</b></div>
          <div class="vital v-y"><span>RESPONSE</span><b>${v.ttfbMs ?? '--'}<small>ms</small></b></div>
          <div class="vital ${probs.length ? 'v-r' : 'v-c'}"><span>PROBLEMS</span><b>${probs.length}</b></div>
        </div>
      </div>
      <div class="strip">
        <div><span>Load</span><b>${v.loadMs != null ? (v.loadMs / 1000).toFixed(1) + ' s' : '–'}</b></div>
        <div><span>Weight</span><b>${fmtKB(v.weightKB).replace(/<\/?small>/g, ' ')}</b></div>
        <div><span>SSL</span><b class="${sslBad ? 'bad' : ''}">${v.sslDays ?? '–'} days</b></div>
        <div><span>Pages · links</span><b>${v.pages ?? '–'} · ${v.linksChecked ?? '–'}</b></div>
      </div>
      <div class="bed-foot"><span>${esc(r.diagnosis?.summary?.split('. ')[0] || r.error || '')}</span><b>Chart →</b></div>
    </button>`;
  }).join('');
  for (const b of document.querySelectorAll('.bed')) b.onclick = () => openChart(+b.dataset.i);
  startMonitors();
}

// ---------- monitors: sweeping ECG + pleth traces ----------
const g = (p, mu, s) => Math.exp(-((p - mu) ** 2) / (2 * s * s));
const ecg = (p) => 0.12 * g(p, 0.15, 0.025) - 0.12 * g(p, 0.28, 0.008) + 1.0 * g(p, 0.3, 0.009) - 0.3 * g(p, 0.325, 0.01) + 0.28 * g(p, 0.55, 0.04);
const pleth = (p) => 0.75 * g(p, 0.32, 0.1) + 0.28 * g(p, 0.6, 0.07);
let mons = [];
function startMonitors() {
  mons = [...document.querySelectorAll('canvas[data-mon]')].map((cv) => {
    const r = data.results[+cv.dataset.mon];
    const dpr = devicePixelRatio || 1, w = cv.clientWidth, h = cv.clientHeight;
    cv.width = w * dpr; cv.height = h * dpr;
    const ctx = cv.getContext('2d'); ctx.scale(dpr, dpr); ctx.lineWidth = 1.8; ctx.lineJoin = 'round';
    const bpm = Math.max(58, Math.min(150, 60 + (r.vitals?.ttfbMs ?? 300) / 12));
    return { r, ctx, w, h, x: 0, t: 0, beat: 60 / bpm, bpm, phaseE: 0, phaseP: 0.1, lastE: null, lastP: null, irregular: r.status === 'observe' ? 0.25 : r.status === 'critical' ? 0.5 : 0.03, amp: (r.score ?? 0) / 100 };
  });
  if (reduce) { for (const m of mons) for (let k = 0; k < m.w; k++) step(m, 1 / 60); return; }
  let last = performance.now();
  const frame = (now) => { const dt = Math.min(0.05, (now - last) / 1000); last = now; for (const m of mons) step(m, dt); requestAnimationFrame(frame); };
  requestAnimationFrame(frame);
}
function step(m, dt) {
  const speed = 70, { ctx, w, h } = m, flat = m.r.status === 'flatline' || m.r.status === 'unknown';
  const x0 = m.x, x1 = m.x + speed * dt;
  ctx.fillStyle = '#040807'; ctx.fillRect(Math.floor(x0) + 1, 0, 16, h); // erase just ahead of the pen
  if (x1 + 16 > w) ctx.fillRect(0, 0, (x1 + 16) - w, h);
  const n = Math.max(1, Math.ceil(x1 - x0));
  for (let k = 1; k <= n; k++) {
    const x = x0 + ((x1 - x0) * k) / n, t = dt / n;
    m.phaseE += t / m.beat; m.phaseP += t / m.beat;
    if (m.phaseE >= 1) { m.phaseE -= 1; m.beat = (60 / m.bpm) * (1 + (Math.random() - 0.5) * 2 * m.irregular); }
    if (m.phaseP >= 1) m.phaseP -= 1;
    const noise = (Math.random() - 0.5) * 0.03;
    const ye = flat ? 38 + noise * 20 : 50 - (ecg(m.phaseE) + noise) * 34 * (m.r.status === 'critical' ? 1.2 : 1);
    const yp = flat ? 128 : 136 - pleth(m.phaseP) * 44 * Math.max(0.15, m.amp);
    const xx = x % w;
    seg(m, 'lastE', xx, ye, flat || m.r.status === 'critical' ? '#ff4d4d' : '#39ff88');
    seg(m, 'lastP', xx, yp, '#3fd0ff');
  }
  m.x = x1 % w;
}
function seg(m, key, x, y, color) {
  const { ctx } = m, last = m[key];
  if (last && x > last[0]) { ctx.strokeStyle = color; ctx.shadowColor = color; ctx.shadowBlur = 6; ctx.beginPath(); ctx.moveTo(last[0], last[1]); ctx.lineTo(x, y); ctx.stroke(); ctx.shadowBlur = 0; }
  m[key] = [x, y];
}

// ---------- the chart ----------
function spark(vals, { invert = false } = {}) {
  const pts = vals.filter((v) => v != null);
  if (pts.length < 2) return '<span class="nodata">trend appears after two rounds</span>';
  const W = 190, H = 30, lo = Math.min(...pts), hi = Math.max(...pts), span = hi - lo || 1;
  const xy = vals.map((v, i) => (v == null ? null : [(i / (vals.length - 1)) * (W - 6) + 3, invert ? 3 + ((v - lo) / span) * (H - 6) : H - 3 - ((v - lo) / span) * (H - 6)])).filter(Boolean);
  const d = xy.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(' ');
  const end = xy[xy.length - 1];
  return `<svg class="spark" viewBox="0 0 ${W} ${H}"><path class="a" d="${d} L${end[0]} ${H} L${xy[0][0]} ${H} Z"/><path class="l" d="${d}"/><circle cx="${end[0]}" cy="${end[1]}" r="2.6"/></svg>`;
}
function snippet(w) {
  return `<pre class="code">${w.snippet.split('\n').map((l) => (l.startsWith(`${w.line}|`) ? `<span class="hl">${esc(l)}</span>` : esc(l))).join('\n')}</pre>`;
}
function finding(f, dx) {
  const it = dx?.items?.find((i) => i.finding_id === f.id);
  return `<li class="f ${f.severity}">
    <div class="f-top"><span class="f-title">${esc(f.title)}</span><span class="sev ${f.severity}">${f.severity}</span></div>
    <p class="f-detail">${esc(f.detail)}</p>
    ${it ? `<dl class="dx"><dt>Visitors</dt><dd>${esc(it.explanation)}</dd><dt>Cause</dt><dd>${esc(it.cause)}</dd><dt>Fix</dt><dd>${esc(it.fix)}</dd></dl>` : ''}
    ${(f.where || []).slice(0, 2).map((w) => `<div class="where"><a href="${esc(w.url)}" target="_blank" rel="noopener">${esc(w.path)}:${w.line}</a>${snippet(w)}</div>`).join('')}
    ${(it?.edits || []).map((e) => `<div class="where"><b>Suggested change</b> · <code>${esc(e.path)}:${e.line}</code><pre class="code diff">${e.find.split('\n').map((l) => `<span class="del">- ${esc(l)}</span>`).join('\n')}\n${e.replace.split('\n').map((l) => `<span class="add">+ ${esc(l)}</span>`).join('\n')}</pre></div>`).join('')}
    ${f.issue?.url ? `<div class="f-links"><a href="${esc(f.issue.url)}" target="_blank" rel="noopener">GitHub issue #${f.issue.number} ↗</a></div>` : ''}
  </li>`;
}
function openChart(i) {
  const r = data.results[i], v = r.vitals || {}, h = hist[r.site.slug] || [], dx = r.diagnosis || {};
  const serious = r.findings.filter((f) => f.severity !== 'info').sort((a, b) => SEV.indexOf(a.severity) - SEV.indexOf(b.severity));
  const low = r.findings.filter((f) => f.severity === 'info');
  const img = (p) => (p ? `${base}${p}?t=${Date.parse(data.runAt) / 1000 | 0}` : '');
  const by = dx.by && dx.by !== 'rules' && dx.by !== 'none' ? `Dr. ${dx.by.split('/').pop()}` : 'Rules engine';
  const c = r.contacts || {};
  $('chart').innerHTML = `
    <div class="clip"></div><button class="close" data-close aria-label="Close chart">✕</button>
    <div class="paper">
      <span class="stamp ${r.status}">${r.status}</span>
      <h2 id="chartTitle">${esc(r.site.name)}</h2>
      <div class="p-meta"><a href="${esc(r.site.url)}" target="_blank" rel="noopener">${esc(r.site.url)}</a>${r.site.repo ? `<a href="https://github.com/${esc(r.site.repo)}" target="_blank" rel="noopener">repo: ${esc(r.site.repo)}</a>` : ''}<span>examined ${new Date(data.runAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST</span><span>${h.length} round${h.length === 1 ? '' : 's'} on record</span></div>

      <div class="note">${esc(dx.summary || r.error || '')}${dx.note_for_owner ? `<span class="owner">${esc(dx.note_for_owner)}</span>` : ''}</div>
      <div class="sign">— ${esc(by)}<small>${dx.trace?.length ? `investigated with ${dx.trace.length} tool call${dx.trace.length > 1 ? 's' : ''}: ${dx.trace.map((t) => t.tool).join(', ')}` : dx.by === 'rules' ? 'AI unavailable this round: explained by rules' : ''}</small></div>

      <h3>Vital signs</h3>
      <table class="vt">
        <tr><td>Health score</td><td>${r.score ?? '–'} / 100</td><td>${spark(h.map((x) => x.score))}</td></tr>
        <tr><td>Server response (time to first byte)</td><td>${v.ttfbMs ?? '–'} ms</td><td>${spark(h.map((x) => x.ttfb), { invert: true })}</td></tr>
        <tr><td>Full page load</td><td>${v.loadMs != null ? (v.loadMs / 1000).toFixed(1) + ' s' : '–'}</td><td>${spark(h.map((x) => x.load), { invert: true })}</td></tr>
        <tr><td>Home page weight</td><td>${v.weightKB ?? '–'} KB · ${v.requests ?? '–'} files</td><td>${spark(h.map((x) => x.kb), { invert: true })}</td></tr>
        <tr><td>Security certificate</td><td>${v.sslDays ?? '–'} days left</td><td><span class="nodata">${esc(v.sslIssuer || '')}</span></td></tr>
        <tr><td>JavaScript errors</td><td>${v.consoleErrors ?? '–'}</td><td></td></tr>
        <tr><td>On a phone: wider than the screen by</td><td>${v.mobileOverflow ?? '–'} px</td><td></td></tr>
      </table>

      <h3>What the visitor sees</h3>
      <div class="shots">
        ${r.shots?.desktop ? `<figure class="shot"><img src="${img(r.shots.desktop)}" alt="${esc(r.site.name)} home page today" loading="lazy"><figcaption>Today</figcaption></figure>` : ''}
        ${r.shots?.prev ? `<figure class="shot"><img src="${img(r.shots.prev)}" alt="${esc(r.site.name)} home page at the previous change" loading="lazy"><figcaption>Before the last change${v.visualChange != null ? ` · <span class="vc">${v.visualChange}% different</span>` : ''}</figcaption></figure>` : `<figure class="shot"><figcaption>${v.visualChange != null ? `Looks <span class="vc">${v.visualChange}%</span> different from the last round` : 'Change tracking starts from the next round'}</figcaption></figure>`}
        ${r.shots?.mobile ? `<figure class="shot phone"><img src="${img(r.shots.mobile)}" alt="${esc(r.site.name)} on a phone" loading="lazy"></figure>` : ''}
      </div>

      <h3>Problems (${serious.length})</h3>
      ${serious.length ? `<ul class="fx">${serious.map((f) => finding(f, dx)).join('')}</ul>` : '<p>None. A visitor would not notice anything wrong.</p>'}
      ${low.length ? `<details class="low"><summary>${low.length} low-priority note${low.length > 1 ? 's' : ''}</summary><ul class="fx">${low.map((f) => finding(f, dx)).join('')}</ul></details>` : ''}

      <h3>Pages examined</h3>
      <table class="pages"><tr><th>Page</th><th>Status</th><th>Load</th><th>Weight</th><th>JS errors</th></tr>
        ${(r.pages || []).map((p) => `<tr><td>${esc(p.url.replace(/^https:\/\/[^/]+/, '') || '/')}</td><td>${p.status || esc(p.error || '–')}</td><td>${p.loadMs != null ? (p.loadMs / 1000).toFixed(1) + ' s' : '–'}</td><td>${p.weightKB ?? '–'} KB</td><td>${p.errors}</td></tr>`).join('')}
      </table>

      <h3>Contact buttons found</h3>
      <p class="contacts">WhatsApp: ${c.whatsapp?.length ? esc([...new Set(c.whatsapp)].map((n) => (n === 'share' ? 'share link' : '+' + n)).join(', ')) : 'none'} · Phone: ${c.phone?.length ? esc([...new Set(c.phone)].join(', ')) : 'none'} · Email: ${c.email?.length ? esc([...new Set(c.email)].join(', ')) : 'none'}</p>
    </div>`;
  $('chartWrap').hidden = false;
  $('chart').scrollTop = 0;
  document.body.style.overflow = 'hidden';
  $('chart').querySelector('.close').focus();
  history_push(r.site.slug);
}
function closeChart() { $('chartWrap').hidden = true; document.body.style.overflow = ''; if (location.hash) window.history.replaceState(null, '', location.pathname + location.search); }
function history_push(slug) { window.history.replaceState(null, '', `#${slug}`); }
$('chartWrap').addEventListener('click', (e) => { if (e.target.closest('[data-close]')) closeChart(); });
addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('chartWrap').hidden) closeChart(); });

// ---------- go ----------
if (await load()) {
  $('loadMsg').remove();
  header(); census(); ward();
  const slug = location.hash.slice(1), i = data.results.findIndex((r) => r.site.slug === slug);
  if (i >= 0) openChart(i);
} else {
  $('loadMsg').textContent = 'No chart yet: the first round has not run. Start one from the Actions tab.';
}
