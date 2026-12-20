#!/usr/bin/env node
/**
 * find-jobs.mjs — finds junior jobs in the Netherlands that match your study dataset.
 *
 * Reads public job feeds (company career pages on Greenhouse, Lever, Ashby, Recruitee,
 * SmartRecruiters, Workable, and Adzuna if you have a key), keeps junior roles in the
 * Netherlands that do not require fluent Dutch or 3+ years, and lists them by how well they
 * match your evidence cards (dataset/cards, from build-dataset.mjs). For each job it shows
 * WHY it matched — no score. You pick which ones get a CV + cover letter (tailor.mjs).
 *
 *   node find-jobs.mjs              # search, list new matches, ask which to make CVs for
 *   node find-jobs.mjs --list-only  # search and list, no questions
 *   node find-jobs.mjs --all        # also show jobs you have seen before
 *   node find-jobs.mjs --selftest   # offline check of the filters
 *
 * Settings: config/job-search.yml. Results: data/job-matches.md. Seen jobs: data/find-jobs-seen.tsv.
 * It never applies anywhere; you send every application yourself.
 */
import fs from 'fs';
import path from 'path';
import readline from 'readline';
import yaml from 'js-yaml';
import { spawn, execFile } from 'child_process';
import { fileURLToPath } from 'url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const p = (...a) => path.join(ROOT, ...a);
const UA = { 'User-Agent': 'career-ops-job-search (personal use)' };
const today = () => new Date().toISOString().slice(0, 10);
const slugify = (s) => String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '');
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function loadEnv() {
  const env = { ...process.env };
  try {
    for (const line of fs.readFileSync(p('.env'), 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && !line.trim().startsWith('#')) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  } catch {}
  return env;
}

// ── Text helpers ─────────────────────────────────────────────────────────────────
const decode = (s) => String(s || '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
const htmlToText = (h) => decode(decode(String(h || ''))
  .replace(/<(br|\/p|\/li|\/h\d|\/div|\/tr)[^>]*>/gi, '\n').replace(/<li[^>]*>/gi, '- ').replace(/<[^>]+>/g, ''))
  .replace(/[ \t]+/g, ' ').replace(/\n\s*\n\s*\n+/g, '\n\n').trim();

async function getJson(url, timeout = 20000) {
  const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(timeout), redirect: 'follow' });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

// ── Feeds → normalised jobs {company, title, location, url, text, posted} ──────────
const FEEDS = {
  async greenhouse(c) {
    const j = await getJson(`https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(c.id)}/jobs?content=true`);
    return (j.jobs || []).map((x) => ({ title: x.title, location: (x.location || {}).name || '', url: x.absolute_url, text: htmlToText(x.content), posted: x.updated_at || '' }));
  },
  async lever(c) {
    const j = await getJson(`https://api.lever.co/v0/postings/${encodeURIComponent(c.id)}?mode=json`);
    return (Array.isArray(j) ? j : []).map((x) => ({ title: x.text, location: [(x.categories || {}).location, ...((x.categories || {}).allLocations || [])].filter(Boolean).join(' / '), url: x.hostedUrl,
      text: [x.descriptionPlain, ...(x.lists || []).map((l) => `${l.text}\n${htmlToText(l.content)}`), x.additionalPlain].filter(Boolean).join('\n\n'), posted: x.createdAt ? new Date(x.createdAt).toISOString() : '' }));
  },
  async ashby(c) {
    const j = await getJson(`https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(c.id)}`);
    return (j.jobs || []).filter((x) => x.isListed !== false).map((x) => ({ title: x.title, location: [x.location, ...(x.secondaryLocations || []).map((l) => l.location)].filter(Boolean).join(' / ') + (x.isRemote ? ' / Remote' : ''),
      url: x.jobUrl, text: x.descriptionPlain || htmlToText(x.descriptionHtml), posted: x.publishedAt || '' }));
  },
  async recruitee(c) {
    const j = await getJson(`https://${encodeURIComponent(c.id)}.recruitee.com/api/offers/`);
    return (j.offers || []).map((x) => ({ title: x.title, location: [x.city, x.country, x.remote ? 'Remote' : ''].filter(Boolean).join(', '), url: x.careers_url,
      text: htmlToText(`${x.description || ''}\n${x.requirements || ''}`), posted: x.published_at || x.created_at || '' }));
  },
  async smartrecruiters(c, keep) {
    const j = await getJson(`https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(c.id)}/postings?limit=100&country=nl`);
    const out = [];
    for (const x of j.content || []) {
      const job = { title: x.name, location: [(x.location || {}).city, (x.location || {}).country].filter(Boolean).join(', '), url: `https://jobs.smartrecruiters.com/${c.id}/${x.id}`, text: '', posted: x.releasedDate || '' };
      if (!keep(job)) { out.push(job); continue; } // details only for jobs that pass the title filter
      try { const d = await getJson(`https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(c.id)}/postings/${x.id}`); const s = (d.jobAd || {}).sections || {};
        job.text = htmlToText(['jobDescription', 'qualifications', 'additionalInformation', 'companyDescription'].map((k) => (s[k] || {}).text || '').join('\n')); } catch {}
      out.push(job);
    }
    return out;
  },
  async workable(c) {
    const j = await getJson(`https://apply.workable.com/api/v1/widget/accounts/${encodeURIComponent(c.id)}?details=true`);
    return (j.jobs || []).map((x) => ({ title: x.title, location: [x.city, x.state, x.country, x.telecommuting ? 'Remote' : ''].filter(Boolean).join(', '), url: x.shortlink || x.url || x.application_url, text: htmlToText(x.description), posted: x.published_on || x.created_at || '' }));
  },
};

async function adzunaJobs(cfg, env) {
  if (!env.ADZUNA_APP_ID || !env.ADZUNA_APP_KEY) return { jobs: [], note: 'Adzuna skipped (no ADZUNA_APP_ID / ADZUNA_APP_KEY in .env)' };
  const jobs = [];
  for (const q of (cfg.adzuna || {}).queries || []) {
    try {
      const u = `https://api.adzuna.com/v1/api/jobs/nl/search/1?app_id=${encodeURIComponent(env.ADZUNA_APP_ID)}&app_key=${encodeURIComponent(env.ADZUNA_APP_KEY)}&results_per_page=50&max_days_old=${cfg.preferences.max_age_days || 45}&what=${encodeURIComponent(q)}&content-type=application/json`;
      const j = await getJson(u);
      for (const x of j.results || []) jobs.push({ company: (x.company || {}).display_name || 'Unknown', source: 'Adzuna', title: x.title ? htmlToText(x.title) : '', location: (x.location || {}).display_name || 'Netherlands', url: x.redirect_url, text: htmlToText(x.description), posted: x.created || '', shortText: true });
      await new Promise((r) => setTimeout(r, 1200));
    } catch (e) { jobs.push({ error: `Adzuna "${q}": ${e.message}` }); }
  }
  return { jobs: jobs.filter((j) => !j.error), note: `Adzuna: ${jobs.filter((j) => !j.error).length} results` };
}

// ── Filters ──────────────────────────────────────────────────────────────────────
function makeFilters(pref) {
  const any = (list) => new RegExp((list || []).map((w) => esc(String(w).toLowerCase())).join('|'), 'i');
  const mustRe = any(pref.title_must_match), exclRe = any(pref.title_exclude), jrTitleRe = any(pref.junior_title), jrTextRe = any(pref.junior_text);
  const locRe = new RegExp((pref.locations || []).map((l) => `\\b${esc(l)}\\b`).join('|'), 'i');
  const pad = (t) => ` ${String(t || '').toLowerCase()} `;
  const titleOk = (title) => { const t = pad(title); const junior = jrTitleRe.test(t); return mustRe.test(t) && (junior || !exclRe.test(t)) && !/\b(intern|internship|stage|werkstudent|phd|postdoc)\b/i.test(t); };
  // A listing with several places passes when one of them is in NL; "Remote" passes only for Europe-wide remote.
  const locationOk = (job) => {
    const parts = String(job.location || '').split(/\s*[;/]\s*|\s+\|\s+/).filter(Boolean);
    if (!parts.length) return false;
    return parts.some((l) => locRe.test(l) || (/remote/i.test(l) && /\b(netherlands|nederland|europe|emea|eu)\b/i.test(l)))
      || (parts.length === 1 && /^\s*remote\s*$/i.test(parts[0]) && /\b(netherlands|nederland|europe|emea)\b/i.test(String(job.text).slice(0, 1500)));
  };
  // Fluent Dutch required? ("Dutch is a plus" / "pré" does not count)
  const dutchRequired = (text) => {
    const sentences = String(text || '').split(/(?<=[.!?\n])\s+/);
    for (const s of sentences) {
      if (!/\b(dutch|nederlands\w*)\b/i.test(s)) continue;
      if (/\b(plus|nice[- ]to[- ]have|bonus|advantage|preferred|not required|niet vereist|pré|pre\b|pluspunt|is a pro|beneficial|helpful|learn(ing)? dutch|willing to learn)\b/i.test(s)) continue;
      if (/\b(fluent|native|excellent|good|strong|professional|proficien\w*|business[- ]level|C1|C2|must|required|mandatory|essential|vloeiend|uitstekend|goede|beheers\w*|vereist|spreekt|schrijft)\b/i.test(s)) return s.trim().slice(0, 160);
    }
    return '';
  };
  const yearsRequired = (text) => {
    let min = 0;
    for (const m of String(text || '').matchAll(/(\d{1,2})\s*\+?\s*(?:[-–]|to|tot)?\s*(\d{1,2})?\s*\+?\s*(?:years?|yrs|jaar|jaren)(?:\s+of)?\s+(?:\w+\s+){0,4}(?:experience|ervaring|werkervaring)/gi)) {
      const n = parseInt(m[1], 10); if (n > 0 && n < 20) min = Math.max(min, n);
    }
    return min;
  };
  const isDutchAd = (text) => (String(text || '').slice(0, 2500).match(/\b(je|jij|wij|onze|ervaring|werkzaamheden|functie|bent|heb|hebt)\b/gi) || []).length >= 8;
  const juniorSignal = (job) => jrTitleRe.test(pad(job.title)) ? 'junior (title)' : jrTextRe.test(String(job.text || '')) ? 'junior (ad text)' : '';
  return { titleOk, locationOk, dutchRequired, yearsRequired, isDutchAd, juniorSignal };
}

// ── Matching against your dataset ───────────────────────────────────────────────────
const STOP = new Set(['analysis', 'report', 'data', 'design', 'model', 'models', 'modelling', 'modeling', 'testing', 'research', 'engineering', 'software', 'programming', 'development', 'documentation', 'project', 'coursework', 'theory', 'methods', 'english', 'communication', 'teamwork', 'statistics', 'mathematics', 'physics']);
function datasetTerms(pref) {
  const w = new Map();
  const add = (t, n, label) => { const k = String(t || '').trim(); if (k.length < 2 || STOP.has(k.toLowerCase())) return; const key = k.toLowerCase(); const cur = w.get(key) || { label: label || k, weight: 0 }; cur.weight += n; w.set(key, cur); };
  let cards = [];
  try { cards = fs.readdirSync(p('dataset', 'cards')).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(p('dataset', 'cards', f), 'utf8'))); } catch {}
  for (const c of cards) for (const it of c.items || []) {
    const n = it.level === 'built' ? 2 : it.level === 'analysed' ? 1.5 : 0.7;
    for (const k of [...(it.keywords || []), ...(it.tools || []), ...(it.methods || [])]) add(k, n);
  }
  for (const f of pref.focus || []) add(f, 4);
  for (const v of w.values()) v.weight = Math.min(v.weight, 12); // one very common term must not dominate
  return { terms: [...w.entries()], cards: cards.length };
}
function matchJob(job, terms) {
  const title = ` ${String(job.title).toLowerCase()} `, text = ` ${String(job.text).toLowerCase()} `;
  const hits = [];
  for (const [key, v] of terms) {
    const re = new RegExp(`(^|[^a-z0-9+#])${esc(key)}($|[^a-z0-9+#])`, 'i');
    const inTitle = re.test(title), inText = inTitle || re.test(text);
    if (inText) hits.push({ label: v.label, w: v.weight * (inTitle ? 3 : 1) });
  }
  hits.sort((a, b) => b.w - a.w);
  return { rank: hits.reduce((s, h) => s + h.w, 0), on: [...new Set(hits.map((h) => h.label))].slice(0, 7) };
}

// ── Seen / already made ──────────────────────────────────────────────────────────
function urlKey(u) { try { const x = new URL(String(u).trim()); x.hash = ''; for (const k of [...x.searchParams.keys()]) if (/^(utm_|gh_src|source|src|ref|lever-)/i.test(k)) x.searchParams.delete(k); return (x.hostname.replace(/^www\./, '') + x.pathname.replace(/\/+$/, '') + (x.searchParams.toString() ? `?${x.searchParams}` : '')).toLowerCase(); } catch { return String(u || '').toLowerCase(); } }
function madeAlready() {
  const s = new Set();
  try { for (const f of fs.readdirSync(p('jds'))) { const m = fs.readFileSync(p('jds', f), 'utf8').split('\n', 1)[0].match(/^URL:\s*(\S+)/i); if (m) s.add(urlKey(m[1])); } } catch {}
  return s;
}
const SEEN = p('data', 'find-jobs-seen.tsv');
function readSeen() { const s = new Set(); try { for (const l of fs.readFileSync(SEEN, 'utf8').split('\n')) if (l.trim()) s.add(l.split('\t')[0]); } catch {} return s; }
function addSeen(jobs) { fs.mkdirSync(p('data'), { recursive: true }); fs.appendFileSync(SEEN, jobs.map((j) => [urlKey(j.url), today(), j.company, j.title].join('\t') + '\n').join(''), 'utf8'); }

// ── Making a CV for a picked job ─────────────────────────────────────────────────────
function saveJd(job) {
  fs.mkdirSync(p('jds'), { recursive: true });
  const base = slugify(`${job.company} ${job.title}`) || `job-${today()}`;
  let f = p('jds', `${base}.md`); for (let n = 2; fs.existsSync(f); n++) f = p('jds', `${base}-${n}.md`);
  fs.writeFileSync(f, `URL: ${job.url}\n\n${job.title}\n${job.company}\n${job.location}\n\n${job.text}\n`, 'utf8');
  return path.relative(ROOT, f).replace(/\\/g, '/');
}
function runTailor(rel) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [p('tailor.mjs'), rel], { cwd: ROOT, stdio: 'inherit' });
    child.on('close', (code) => resolve(code));
  });
}
const openUrl = (u) => execFile('rundll32', ['url.dll,FileProtocolHandler', u], () => {});

// ── Main ─────────────────────────────────────────────────────────────────────────
async function search(cfg, { all = false } = {}) {
  const pref = cfg.preferences || {};
  const F = makeFilters(pref);
  const keepTitle = (j) => F.titleOk(j.title);
  const notes = [];
  const results = await Promise.all((cfg.companies || []).map(async (c) => {
    const fn = FEEDS[c.feed];
    if (!fn) { notes.push(`${c.name}: unknown feed "${c.feed}"`); return []; }
    try { return (await fn(c, keepTitle)).map((j) => ({ ...j, company: c.name, source: c.feed })); }
    catch (e) { notes.push(`${c.name} (${c.feed}): ${e.message}`); return []; }
  }));
  const adz = await adzunaJobs(cfg, loadEnv()); notes.push(adz.note);
  const raw = [...results.flat(), ...adz.jobs];
  const maxAge = (pref.max_age_days || 45) * 86400000;
  const made = madeAlready(), seen = readSeen();
  const { terms, cards } = datasetTerms(pref);
  const kept = [], dropped = { title: 0, location: 0, dutch: 0, years: 0, old: 0, made: 0, seen: 0 };
  const dedup = new Set();
  for (const j of raw) {
    if (!j.url || !j.title) continue;
    const k = urlKey(j.url); if (dedup.has(k)) continue; dedup.add(k);
    if (!F.titleOk(j.title)) { dropped.title++; continue; }
    if (!F.locationOk(j)) { dropped.location++; continue; }
    if (j.posted && Date.now() - Date.parse(j.posted) > maxAge) { dropped.old++; continue; }
    const dutch = F.dutchRequired(j.text); if (dutch) { dropped.dutch++; continue; }
    const years = F.yearsRequired(j.text); if (years >= (pref.max_years_required || 3)) { dropped.years++; continue; }
    if (made.has(k)) { dropped.made++; continue; }
    if (!all && seen.has(k)) { dropped.seen++; continue; }
    const m = matchJob(j, terms);
    if (!m.on.length) { dropped.title++; continue; } // nothing from your dataset or focus words appears in the ad
    kept.push({ ...j, junior: F.juniorSignal(j), dutchAd: F.isDutchAd(j.text), years, ...m });
  }
  kept.sort((a, b) => (b.junior ? 1 : 0) - (a.junior ? 1 : 0) || b.rank - a.rank);
  return { jobs: kept, total: raw.length, dropped, notes, cards };
}

function describe(j) {
  const bits = [j.junior || 'level not stated', j.years ? `asks ${j.years} year${j.years > 1 ? 's' : ''}` : '', j.dutchAd ? 'ad written in Dutch' : '', j.shortText ? 'short ad text (open the link)' : ''].filter(Boolean);
  return { head: `${j.title} — ${j.company} (${j.location})`, why: j.on.length ? `matched on: ${j.on.join(', ')}` : 'matched on: (no dataset terms — title match only)', bits: bits.join(' · ') };
}

function writeMatches(res) {
  const lines = [`# Job matches — ${today()}`, '', `Searched ${res.total} openings from ${res.notes.length ? 'company feeds' : 'feeds'}; ${res.jobs.length} new junior-level matches in the Netherlands that do not require fluent Dutch or ${'3+'} years.`, `Matched against ${res.cards} evidence cards from your study dataset. Listed with the clearest junior roles first, then by how much of your dataset they match. No scores: "matched on" shows why.`, ''];
  res.jobs.forEach((j, i) => { const d = describe(j); lines.push(`## ${i + 1}. ${d.head}`, `- ${d.why}`, `- ${d.bits}`, `- ${j.url}`, ''); });
  lines.push('---', `Skipped: ${Object.entries(res.dropped).map(([k, v]) => `${v} ${k === 'title' ? 'non-matching titles' : k === 'location' ? 'outside NL' : k === 'dutch' ? 'need fluent Dutch' : k === 'years' ? 'need 3+ years' : k === 'old' ? 'older than the age limit' : k === 'made' ? 'already have a CV' : 'seen before'}`).join(', ')}.`);
  if (res.notes.length) lines.push('', 'Feed notes:', ...res.notes.map((n) => `- ${n}`));
  fs.mkdirSync(p('data'), { recursive: true });
  fs.writeFileSync(p('data', 'job-matches.md'), lines.join('\n') + '\n', 'utf8');
}

function selftest() {
  const cfg = yaml.load(fs.readFileSync(fs.existsSync(p('config', 'job-search.yml')) ? p('config', 'job-search.yml') : p('config', 'job-search.example.yml'), 'utf8'));
  const F = makeFilters(cfg.preferences);
  const ok = []; const t = (name, cond) => { ok.push(cond); console.log(`${cond ? '✅' : '❌'} ${name}`); };
  t('junior AI title passes', F.titleOk('Junior AI Engineer'));
  t('"Junior or Medior AI Engineer" passes', F.titleOk('Junior or Medior AI Engineer'));
  t('senior title is skipped', !F.titleOk('Senior Machine Learning Engineer'));
  t('internship is skipped', !F.titleOk('AI Engineering Intern'));
  t('non-technical title is skipped', !F.titleOk('Account Manager Benelux'));
  t('fluent Dutch is caught', !!F.dutchRequired('You speak fluent Dutch and English.'));
  t('Dutch as a plus is fine', !F.dutchRequired('Dutch is a plus, English is required.'));
  t('Dutch C1 (NL ad) is caught', !!F.dutchRequired('Je beheerst de Nederlandse taal uitstekend in woord en geschrift (C1-niveau).'));
  t('3+ years is caught', F.yearsRequired('You have 3+ years of experience in ML.') === 3);
  t('1-2 years is fine', F.yearsRequired('1-2 years of experience with Python') === 1);
  t('Amsterdam location passes', F.locationOk({ location: 'Amsterdam, Netherlands', text: '' }));
  t('London location is skipped', !F.locationOk({ location: 'London, UK', text: '' }));
  t('remote Europe passes', F.locationOk({ location: 'Remote', text: 'Remote within Europe' }));
  t('"Remote - United States" is skipped', !F.locationOk({ location: 'Remote - United States', text: 'Our teams in Europe and the US' }));
  t('several places incl. Amsterdam pass', F.locationOk({ location: 'London, United Kingdom; Amsterdam, Netherlands', text: '' }));
  t('junior signal from ad text', F.juniorSignal({ title: 'AI Engineer', text: 'Ideal for a recent graduate.' }) === 'junior (ad text)');
  process.exit(ok.every(Boolean) ? 0 : 1);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--selftest')) return selftest();
  const cfg = yaml.load(fs.readFileSync(fs.existsSync(p('config', 'job-search.yml')) ? p('config', 'job-search.yml') : p('config', 'job-search.example.yml'), 'utf8'));
  console.log('\n  Career-Ops — job finder');
  console.log('  ───────────────────────');
  console.log(`  Reading ${cfg.companies.length} company job feeds${loadEnv().ADZUNA_APP_ID ? ' + Adzuna' : ''}...`);
  const res = await search(cfg, { all: args.includes('--all') });
  if (!args.includes('--dry')) { writeMatches(res); addSeen(res.jobs); } // --dry: test run, remembers nothing
  if (!res.cards) console.log('  (No evidence cards yet: run build-dataset first for better matching. Using your focus words only.)');
  console.log(`  ${res.total} openings read, ${res.jobs.length} new matches. Full list: data/job-matches.md\n`);
  res.jobs.slice(0, 40).forEach((j, i) => { const d = describe(j); console.log(`  ${String(i + 1).padStart(2)}. ${d.head}\n      ${d.why}\n      ${d.bits}\n      ${j.url}`); });
  if (res.notes.filter((n) => !/^Adzuna/.test(n)).length) console.log(`\n  Some feeds could not be read: ${res.notes.filter((n) => !/^Adzuna/.test(n)).join('; ')}`);
  if (args.includes('--list-only')) return;

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = (q) => new Promise((r) => rl.question(q, (a) => r(a.trim())));
  for (;;) {
    const a = await ask('\n  Numbers to make a CV + letter for (e.g. 1,4), l = open LinkedIn/Indeed searches in your browser, Enter = done: ');
    if (!a) break;
    if (/^l$/i.test(a)) { for (const u of cfg.browser_searches || []) openUrl(u); console.log('  Opened in your browser. Paste any job link you like into launch-career-ops.bat.'); continue; }
    const nums = [...new Set(a.split(/[^\d]+/).filter(Boolean).map(Number))].filter((n) => n >= 1 && n <= res.jobs.length);
    if (!nums.length) { console.log('  No valid numbers.'); continue; }
    for (const n of nums) {
      const job = res.jobs[n - 1];
      if (job.shortText) console.log(`  Note: ${job.company} only gave a short ad text. For the best CV, paste the full ad link into launch-career-ops.bat instead: ${job.url}`);
      const rel = saveJd(job);
      console.log(`\n  ✔ Saved the ad to ${rel}\n  · Writing CV + cover letter for ${job.title} — ${job.company} (1-4 minutes)...\n`);
      const code = await runTailor(rel);
      console.log(code === 0 ? `\n   Apply: ${job.url}\n   Read both documents before you send them. Nothing has been submitted.` : `\n  The CV tool stopped with an error (shown above). The ad is kept in ${rel}.`);
    }
  }
  rl.close();
}
main().catch((e) => { console.error('find-jobs.mjs error:', e.message); process.exit(1); });
