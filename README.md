# 🩺 Site Doctor

**A free cloud agent that does a night round of your websites.** Every morning it opens each site in a real browser, finds what's broken, traces each problem to the file and line in the site's GitHub repo, asks an AI agent running on the same machine to explain the cause and the fix, and files one GitHub issue per problem. The issue **closes itself** when the problem is gone.

Running cost: **₹0**. It runs on GitHub Actions (free on public repos). The AI is a small open model (Qwen 2.5, 7B, 4-bit quantized) running on the same GitHub server with [Ollama](https://ollama.com), so there's no AI service, API key, account or card to depend on. No server or database either.

**Dashboard:** a hospital ward where each website is a patient on a bedside monitor. Click a bed for its chart: the doctor's note, vital signs with trends, screenshots (desktop, phone, and before the last change), every problem with the source code that causes it, and suggested fixes.

## What a round checks

| Check | How |
|---|---|
| Is it up? Is HTTPS working, and when does the certificate expire? | HTTP + TLS handshake |
| Broken links, images, scripts, styles, fonts | Headless Chrome records every request on up to 8 pages; links are checked with HEAD/GET |
| JavaScript errors | Console errors and uncaught exceptions |
| WhatsApp and call buttons with wrong numbers | Parses `wa.me`, `api.whatsapp.com` and `tel:` links |
| Phone layout | Visits as an Android phone and checks if the page is wider than the screen |
| Speed | Time to first byte, load time, page weight, oversized images |
| Did the page change? | Compares a tiny fingerprint of the screenshot with the last round. First it measures how much the page moves by itself (sliders, timers), so animations don't raise false alarms. |
| Findability | Title, description, language, alt text, share image, robots.txt, sitemap |
| Security headers | HSTS, Content-Security-Policy and friends (low priority) |

## How the AI is used (and not used)

**Rules decide what is wrong. The AI only explains.** Every finding comes from a rule with evidence, so the AI can't invent a problem. The agent gets the verified findings and these tools:

- `search_code`, `read_file`, `list_files`: read the site's public repo
- `fetch_url`: look at a page on the live site
- `submit_diagnosis`: explain each finding (what visitors experience, the cause with `file:line`, the fix) and optionally propose exact edits

Every proposed edit is checked against the real file: the text to replace must appear exactly once, otherwise the edit is dropped. The model runs on a CPU, so it is slow. To keep rounds short, it only sees **new** problems: when a site has the same problems as last round, yesterday's diagnosis is kept. A quality guard replaces any empty or garbled field with the rules engine's text. If the model fails to start or answer, a rules-only doctor writes the notes instead, so a round never fails because of the AI.

Any OpenAI-compatible endpoint can replace it: set `DOCTOR_URL`, `DOCTOR_MODELS` and `DOCTOR_KEY`. *(The first version used GitHub Models, which GitHub retired on 30 July 2026. Running the model locally means no provider can switch it off.)*

## Set it up for your own sites

1. Fork or copy this repo. Keep it **public**, because Actions minutes are only unlimited on public repos.
2. Edit `sites.json`: name, URL and (optional) the site's GitHub repo.
3. Go to the **Actions** tab, enable workflows, then **Site Doctor round → Run workflow**.
4. Open problems appear under **Issues** with the `site-doctor` label. The results are saved in `data/`.
5. Dashboard: open `dashboard/index.html` from any static host. It reads `data/` from this repo (`?repo=owner/name` to point it elsewhere).

**Optional: fix PRs.** Add a repository secret `FIX_TOKEN`, a fine-grained token with *Contents* and *Pull requests* write access to the site repos. Then set `"autofix": true` on a site. The doctor then opens one pull request per site with its verified edits. It never pushes to the main branch, and a human always reviews.

Run locally (Node 22 and Chrome or Edge): `node src/run.js` or `node src/run.js <slug>`.

## Good to know

- The first round downloads the model (~4.7 GB); after that it's cached between rounds.
- GitHub turns off scheduled workflows in public repos after 60 days without activity. The daily `data/` commit counts as activity.
- Don't put private data in this repo: it's public.
- Times are measured from GitHub's servers, not from where your visitors are.

## The question behind it

Small businesses have a website but no one watching it. Can a free, scheduled agent find problems before customers do? And how often is an AI's explanation of a web bug correct when it is only allowed to explain verified findings, not decide them? Every issue it files becomes data to answer that.

Built by [Shahid Firdous](https://shahid-firdous.vercel.app).
