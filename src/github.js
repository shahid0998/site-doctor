// Turns findings into GitHub issues: one per problem, updated while it lasts, closed when it's fixed.
// Optional: with a FIX_TOKEN secret, opens a pull request on the site's repo for verified edits.
const API = 'https://api.github.com';
const MARK = (id) => `<!-- site-doctor:${id} -->`;
const SEV_ICON = { critical: '🟥', major: '🟧', minor: '🟨', info: '⬜' };
const LABELS = { 'site-doctor': '0f7c74', 'sev:critical': 'd73a4a', 'sev:major': 'e99695', 'sev:minor': 'fbca04' };

function client(token, dry) {
  return async (method, path, body) => {
    if (dry && method !== 'GET') { console.log(`  [dry run] ${method} ${path}${body?.title ? ` "${body.title}"` : ''}`); return { number: 0, html_url: '' }; }
    const r = await fetch(API + path, { method, headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'user-agent': 'site-doctor' }, body: body ? JSON.stringify(body) : undefined });
    if (!r.ok && r.status !== 422) throw new Error(`${method} ${path}: ${r.status} ${(await r.text()).slice(0, 200)}`);
    return r.status === 204 ? {} : r.json();
  };
}

export function issueBody(site, f, dx, runAt, dashboard) {
  const it = dx.items?.find((i) => i.finding_id === f.id);
  const where = (f.where || []).map((w) => `[\`${w.path}:${w.line}\`](${w.url})\n\`\`\`\n${w.snippet}\n\`\`\``).join('\n');
  const edits = (it?.edits || []).map((e) => `**\`${e.path}\` line ${e.line}**\n\`\`\`diff\n${e.find.split('\n').map((l) => '- ' + l).join('\n')}\n${e.replace.split('\n').map((l) => '+ ' + l).join('\n')}\n\`\`\``).join('\n\n');
  return [
    MARK(f.id),
    `${SEV_ICON[f.severity]} **${f.severity.toUpperCase()}** · ${f.category} · [${site.name}](${site.url})`,
    '', `> ${f.detail}`, '',
    it ? `### What visitors experience\n${it.explanation}\n\n### Likely cause\n${it.cause}\n\n### How to fix\n${it.fix}` : '',
    where ? `\n### Where it comes from\n${where}` : '',
    edits ? `\n### Suggested change (checked against the file)\n${edits}` : '',
    f.evidence ? `\n<details><summary>Evidence</summary>\n\n\`\`\`json\n${JSON.stringify(f.evidence, null, 2)}\n\`\`\`\n</details>` : '',
    '', `---\n_Last seen ${runAt.slice(0, 16).replace('T', ' ')} UTC · diagnosed by ${dx.by === 'rules' ? 'the rules engine' : dx.by}${dashboard ? ` · [dashboard](${dashboard})` : ''}. This issue closes itself when the problem is gone._`,
  ].join('\n');
}

export async function syncIssues({ results, runAt, token, repo, dry, dashboard }) {
  const call = client(token, dry);
  if (!dry) for (const [name, color] of Object.entries(LABELS)) await call('POST', `/repos/${repo}/labels`, { name, color }).catch(() => {});
  // all open site-doctor issues, keyed by their hidden fingerprint
  const open = new Map();
  if (token && !dry) for (let page = 1; page < 10; page++) {
    const list = await call('GET', `/repos/${repo}/issues?labels=site-doctor&state=open&per_page=100&page=${page}`);
    for (const i of list) { const m = (i.body || '').match(/<!-- site-doctor:(\w+) -->/); if (m) open.set(m[1], i); }
    if (list.length < 100) break;
  }
  const seen = new Set(); let created = 0, updated = 0, closed = 0;
  for (const r of results) {
    if (!r.checked) continue; // site couldn't be examined at all: don't close anything for it
    for (const f of r.findings.filter((x) => x.severity !== 'info')) {
      seen.add(f.id);
      const title = `[${r.site.name}] ${f.title}`.slice(0, 200);
      const body = issueBody(r.site, f, r.diagnosis, runAt, dashboard);
      const existing = open.get(f.id);
      if (existing) {
        if (existing.title !== title || existing.body.replace(/_Last seen.*$/s, '') !== body.replace(/_Last seen.*$/s, '')) { await call('PATCH', `/repos/${repo}/issues/${existing.number}`, { title, body }); updated++; }
        f.issue = { number: existing.number, url: existing.html_url };
      } else if (created < 20) {
        const i = await call('POST', `/repos/${repo}/issues`, { title, body, labels: ['site-doctor', `sev:${f.severity}`] });
        f.issue = { number: i.number, url: i.html_url }; created++;
      }
    }
  }
  const checkedSites = new Set(results.filter((r) => r.checked).map((r) => r.site.name));
  for (const [id, issue] of open) {
    if (seen.has(id)) continue;
    const site = issue.title.match(/^\[(.+?)\]/)?.[1];
    if (!checkedSites.has(site)) continue;
    await call('POST', `/repos/${repo}/issues/${issue.number}/comments`, { body: `✅ **Recovered.** Not found in the check on ${runAt.slice(0, 10)}. Closing.` });
    await call('PATCH', `/repos/${repo}/issues/${issue.number}`, { state: 'closed', state_reason: 'completed' });
    closed++;
  }
  return { created, updated, closed };
}

// Optional surgery: one pull request per site with the AI's verified edits. Needs FIX_TOKEN with
// contents + pull-requests write access to the site's repo. Never pushes to the main branch.
export async function openFixPr({ site, diagnosis, findings, token, runAt }) {
  const edits = diagnosis.items.flatMap((i) => (i.edits || []).map((e) => ({ ...e, finding: findings.find((f) => f.id === i.finding_id) })));
  if (!edits.length || !site.repo) return null;
  const call = client(token, false), repo = site.repo;
  const prs = await call('GET', `/repos/${repo}/pulls?state=open&per_page=50`);
  if (prs.some((p) => p.head.ref.startsWith('site-doctor/'))) return { skipped: 'a Site Doctor PR is already open' };
  const info = await call('GET', `/repos/${repo}`), base = info.default_branch;
  const ref = await call('GET', `/repos/${repo}/git/ref/heads/${base}`);
  const branch = `site-doctor/fix-${runAt.slice(0, 10)}`;
  await call('POST', `/repos/${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha: ref.object.sha });
  const byFile = Map.groupBy ? Map.groupBy(edits, (e) => e.path) : edits.reduce((m, e) => m.set(e.path, [...(m.get(e.path) || []), e]), new Map());
  for (const [path, list] of byFile) {
    const file = await call('GET', `/repos/${repo}/contents/${encodeURIComponent(path).replace(/%2F/g, '/')}?ref=${branch}`);
    let text = Buffer.from(file.content, 'base64').toString('utf8');
    for (const e of list) { if (text.split(e.find).length !== 2) continue; text = text.replace(e.find, () => e.replace); }
    await call('PUT', `/repos/${repo}/contents/${encodeURIComponent(path).replace(/%2F/g, '/')}`, { message: `Site Doctor: fix ${list.map((e) => e.finding?.title).filter(Boolean).join('; ')}`.slice(0, 200), content: Buffer.from(text).toString('base64'), sha: file.sha, branch });
  }
  const body = ['Site Doctor found these problems on the live site and proposes these changes. **Please review before merging.**', '',
    ...edits.map((e) => `- **${e.finding?.title}** → \`${e.path}:${e.line}\``), '', `_Diagnosed by ${diagnosis.by}. Every change was checked to match the file exactly once._`].join('\n');
  const pr = await call('POST', `/repos/${repo}/pulls`, { title: `Site Doctor: ${edits.length} fix${edits.length > 1 ? 'es' : ''} for ${site.name}`, head: branch, base, body });
  return { number: pr.number, url: pr.html_url };
}
