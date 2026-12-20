#!/usr/bin/env node
/**
 * build-dataset.mjs — turns your study folders into "evidence cards" for tailor.mjs.
 *
 * Every subfolder of a root in dataset/config.json (one course or project) is read:
 * your code, notebooks and reports, the course material it came with, and the inside of
 * .zip/.rar archives (Windows' built-in tar reads both). DeepSeek writes one card per
 * folder: what you built or analysed, methods, tools, keywords, evidence files and a CV
 * bullet. tailor.mjs then picks the cards that are most relevant to each job.
 *
 * Never read: the folders listed under "exclude" (personal documents), data files
 * (.mat, .csv, .edf, .xlsx, audio, video, images, binaries), virtual environments, .git.
 *
 *   node build-dataset.mjs                 # build or update cards (only folders that changed)
 *   node build-dataset.mjs --list          # show the folders and how much text each has (no DeepSeek)
 *   node build-dataset.mjs --dry <UNIT>    # show exactly which files would be sent for one folder
 *   node build-dataset.mjs --only A,B      # (re)build only these folders / summaries
 *   node build-dataset.mjs --force         # rebuild everything, even unchanged folders
 *
 * Writes: dataset/cards/*.json and dataset/INDEX.md (a readable list you can check).
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const p = (...a) => path.join(ROOT, ...a);
const CARDS_DIR = p('dataset', 'cards');
const PROMPT_VERSION = 'card-v1';
const TAR = fs.existsSync('C:/Windows/System32/tar.exe') ? 'C:/Windows/System32/tar.exe' : 'tar';
const TMP = path.join(os.tmpdir(), 'career-ops-dataset');

const CODE_EXT = new Set(['.py', '.m', '.r', '.rmd', '.lua', '.c', '.cpp', '.cc', '.h', '.hpp', '.java', '.js', '.ts', '.sql', '.vhd', '.vhdl', '.sh', '.tex', '.jl']);
const NOTE_EXT = new Set(['.md', '.txt']);
const DOC_EXT = new Set(['.pdf', '.docx', '.pptx', '.odt']);
const ARCHIVE_EXT = new Set(['.zip', '.rar', '.7z', '.tar', '.gz', '.tgz']);
const SKIP_DIR_RE = /(^|[\\/])(\.git|\.idea|\.vscode|node_modules|__pycache__|\.venv|venv|env|site-packages|\.ipynb_checkpoints|__MACOSX|\.cowork)([\\/]|$)/i;
// Folders that EDA/IDE tools generate (Xilinx ISE/Vivado, ModelSim, Quartus, Keil): never the student's own work.
const GENERATED_DIR_RE = /(^|\/)(isim|xsim\.dir|_xmsgs|\.Xil|_ngo|xst|xlnx_auto_\d+_xdb|iseconfig|[^/]+\.(runs|sim|cache|hw|ip_user_files|gen))(\/|$)/i;
const OWN_DIR_RE = /(^|\/)(εργασιες|εργασίες|ergasies|my[ _-]?(work|solutions?))[^/]*\//i;
// Your own files: your name (profile.yml) or a spelling from dataset/config.json "name_variants"
// in a file name or near the top of a file.
const DS_CFG = (() => { try { return JSON.parse(fs.readFileSync(p('dataset', 'config.json'), 'utf8')); } catch { return {}; } })();
const PROFILE_NAME = (() => { try { const m = fs.readFileSync(p('config', 'profile.yml'), 'utf8').match(/^\s*full_name:\s*["']?([^"'\n]+)/m); return m ? m[1].trim() : ''; } catch { return ''; } })();
const NAME_WORDS = [...PROFILE_NAME.split(/\s+/).filter(w => w.length >= 3), ...(Array.isArray(DS_CFG.name_variants) ? DS_CFG.name_variants : [])]
  .map(w => String(w).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).filter(Boolean);
const MINE_RE = NAME_WORDS.length ? new RegExp(NAME_WORDS.join('|'), 'i') : /(?!)/;
// One line about the candidate for the card prompt, e.g. "Alex Chen (BSc Computer Science; MSc AI)"
const CANDIDATE_LINE = String(DS_CFG.candidate || PROFILE_NAME || 'the candidate');
// Your own extra card rules and banned wording (dataset/config.json "extra_rules" / "banned")
const EXTRA_RULES = Array.isArray(DS_CFG.extra_rules) ? DS_CFG.extra_rules : [];
const BANNED = (Array.isArray(DS_CFG.banned) ? DS_CFG.banned : []).map(b => { try { return { re: new RegExp(b.pattern, b.flags || 'i'), msg: b.message || 'not allowed by your rules' }; } catch { return null; } }).filter(Boolean);
const CAP = { own: 25000, notebook: 15000, code: 12000, note: 6000, material: 1200 };
const UNIT_BUDGET = 350000;
const MAX_MATERIALS = 25;

const GREEK = { α:'a',β:'v',γ:'g',δ:'d',ε:'e',ζ:'z',η:'i',θ:'th',ι:'i',κ:'k',λ:'l',μ:'m',ν:'n',ξ:'x',ο:'o',π:'p',ρ:'r',σ:'s',ς:'s',τ:'t',υ:'y',φ:'f',χ:'ch',ψ:'ps',ω:'o' };
const greekToLatin = (s) => String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[α-ω]/g, (c) => GREEK[c] || c);
const slugify = (s) => greekToLatin(s).normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50);
const sha1 = (s) => crypto.createHash('sha1').update(s).digest('hex');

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

// ── DeepSeek (same contract as tailor.mjs: JSON mode, timeout, retry) ─────────────
async function callDeepSeek(messages, { timeoutMs = 300000, tries = 3 } = {}) {
  const env = loadEnv();
  const key = env.DEEPSEEK_API_KEY;
  const model = env.DATASET_MODEL || env.DEEPSEEK_MODEL || 'deepseek-v4-pro';
  if (!key) throw new Error('DEEPSEEK_API_KEY not found in .env');
  let lastErr;
  for (let i = 1; i <= tries; i++) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetch('https://api.deepseek.com/chat/completions', {
        method: 'POST', signal: ac.signal,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({ model, messages, temperature: 0.2, response_format: { type: 'json_object' } }),
      });
      if (!res.ok) {
        const body = (await res.text()).slice(0, 300);
        if (res.status < 500 && res.status !== 429) throw Object.assign(new Error(`DeepSeek API ${res.status}: ${body}`), { fatal: true });
        throw new Error(`DeepSeek API ${res.status}: ${body}`);
      }
      const data = await res.json();
      const txt = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
      if (!txt) throw new Error('DeepSeek returned no content');
      return { txt, model };
    } catch (e) {
      lastErr = e.name === 'AbortError' ? new Error(`DeepSeek timed out after ${timeoutMs / 1000}s`) : e;
      if (lastErr.fatal || i === tries) break;
      process.stdout.write(`    · attempt ${i} failed (${lastErr.message.slice(0, 80)}); retrying...\n`);
      await new Promise((r) => setTimeout(r, 4000 * i));
    } finally { clearTimeout(timer); }
  }
  throw lastErr;
}
function parseJSON(txt) {
  try { return JSON.parse(txt); } catch {}
  const m = String(txt).match(/\{[\s\S]*\}/);
  if (m) { try { return JSON.parse(m[0]); } catch {} }
  throw new Error('DeepSeek did not return valid JSON: ' + String(txt).slice(0, 200));
}

// ── Reading files ────────────────────────────────────────────────────────────────
function walk(dir, base = dir, out = []) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const abs = path.join(dir, e.name);
    const rel = path.relative(base, abs).replace(/\\/g, '/');
    if (SKIP_DIR_RE.test(rel) || (e.isDirectory() && GENERATED_DIR_RE.test(rel))) continue;
    if (e.isDirectory()) walk(abs, base, out);
    else if (e.isFile()) {
      if (/^(~\$|\.~lock|desktop\.ini$|\.DS_Store$)/i.test(e.name)) continue;
      let st; try { st = fs.statSync(abs); } catch { continue; }
      out.push({ abs, rel, size: st.size, mtime: Math.round(st.mtimeMs) });
    }
  }
  return out;
}
const extOf = (f) => path.extname(f).toLowerCase();
const isUseful = (f) => { const x = extOf(f); return CODE_EXT.has(x) || NOTE_EXT.has(x) || DOC_EXT.has(x) || x === '.ipynb'; };

const xmlToText = (xml) => String(xml || '')
  .replace(/<\/(w:p|a:p|text:p|text:h)>/g, '\n').replace(/<text:line-break\/>/g, '\n').replace(/<text:tab\/>/g, '\t').replace(/<w:tab\/>/g, '\t').replace(/<[^>]+>/g, '')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/\n{3,}/g, '\n\n').trim();

// Windows tar.exe reads its arguments in the ANSI code page, so a Greek path fails to open.
// Such files are copied to a plain-named temp file first (cached by path+size+mtime).
function tarSafe(file) {
  if (!/[^\x00-\x7f]/.test(file)) return file;
  try {
    const st = fs.statSync(file);
    const dst = path.join(TMP, 'ascii', sha1(file + st.size + st.mtimeMs).slice(0, 16) + extOf(file));
    if (!fs.existsSync(dst)) { fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(file, dst); }
    return dst;
  } catch { return file; }
}
function tarOut(file, ...members) {
  try { return execFileSync(TAR, ['-xOf', tarSafe(file), ...members], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return ''; }
}

function extractText(abs) {
  const x = extOf(abs);
  try {
    if (x === '.pdf') {
      const r = JSON.parse(execFileSync('python', [p('tools', 'doc_text.py'), abs, '40'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }));
      return { text: r.text || '', pages: r.pages || 0 };
    }
    if (x === '.docx') return { text: xmlToText(tarOut(abs, 'word/document.xml')) };
    if (x === '.odt') return { text: xmlToText(tarOut(abs, 'content.xml')) };
    if (x === '.pptx') {
      const list = (() => { try { return execFileSync(TAR, ['-tf', tarSafe(abs)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split(/\r?\n/); } catch { return []; } })();
      const slides = list.filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort((a, b) => parseInt(a.match(/\d+/)[0]) - parseInt(b.match(/\d+/)[0]));
      return { text: slides.map((s, i) => `[slide ${i + 1}] ` + xmlToText(tarOut(abs, s))).join('\n') };
    }
    if (x === '.ipynb') {
      const nb = JSON.parse(fs.readFileSync(abs, 'utf8'));
      return { text: (nb.cells || []).map((c) => `# [${c.cell_type}]\n${[].concat(c.source || []).join('')}`).join('\n\n') };
    }
    if (fs.statSync(abs).size > 400 * 1024) return { text: '' }; // big .txt/.md = data dump, not prose or code
    return { text: fs.readFileSync(abs, 'utf8') };
  } catch { return { text: '' }; }
}

// Archives are unpacked into a temp folder (one level deep) and read like normal files.
function expandArchive(file) {
  const dir = path.join(TMP, sha1(file.abs + file.size + file.mtime).slice(0, 12));
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    try { execFileSync(TAR, ['-xf', tarSafe(file.abs), '-C', dir], { stdio: 'ignore', timeout: 120000 }); } catch {}
  }
  return walk(dir).map((f) => ({ ...f, rel: `${file.rel}/${f.rel}` }));
}

// Collects a folder's files (incl. archive contents) and classifies them.
function collectUnit(unitDir) {
  let raw = [];
  try {
    const st = fs.statSync(unitDir);
    raw = st.isFile() ? [{ abs: unitDir, rel: path.basename(unitDir), size: st.size, mtime: Math.round(st.mtimeMs) }] : walk(unitDir);
  } catch {}
  const files = [];
  for (const f of raw) {
    if (ARCHIVE_EXT.has(extOf(f.abs))) { for (const g of expandArchive(f)) if (isUseful(g.abs)) files.push({ ...g, fromArchive: true }); }
    else if (isUseful(f.abs)) files.push(f);
  }
  return { files, all: raw.length, hash: sha1(PROMPT_VERSION + raw.map((f) => `${f.rel}|${f.size}|${f.mtime}`).sort().join('\n')) };
}

// Builds the text that is sent to DeepSeek for one folder, within the budget.
function assembleUnit(files) {
  const seen = new Set();
  const recs = [];
  for (const f of files) {
    const { text, pages } = extractText(f.abs);
    const t = String(text || '').replace(/\r\n/g, '\n').replace(/[ \t]+\n/g, '\n').trim();
    if (!t) continue;
    const h = sha1(t); if (seen.has(h)) continue; seen.add(h); // same file in a folder and in its .zip
    const x = extOf(f.abs);
    let kind;
    if (x === '.ipynb') kind = 'notebook';
    else if (CODE_EXT.has(x)) kind = 'code';
    // Their own: their name in the file name or near the top, or a doc/note inside their own assignments folder
    // ("Εργασιες CodeSkulptor"); a "template"/"specification" there is still course material.
    else if (MINE_RE.test(f.rel) || MINE_RE.test(t.slice(0, 4000)) || (OWN_DIR_RE.test(f.rel) && !/template|specification|προτυπο/i.test(f.rel))) kind = 'own';
    else kind = DOC_EXT.has(x) ? 'material' : 'note';
    recs.push({ rel: f.rel, kind, text: t, pages, size: f.size });
  }
  const order = { own: 0, notebook: 1, code: 2, note: 3, material: 4 };
  recs.sort((a, b) => order[a.kind] - order[b.kind] || a.rel.localeCompare(b.rel));
  let used = 0, materials = 0; const parts = [], left = [];
  for (const r of recs) {
    if (r.kind === 'material' && ++materials > MAX_MATERIALS) { left.push(r.rel); continue; }
    let body = r.text.slice(0, CAP[r.kind]);
    if (r.text.length > CAP[r.kind]) body += `\n[... cut, ${r.text.length - CAP[r.kind]} more characters]`;
    if (used + body.length > UNIT_BUDGET) { left.push(r.rel); continue; }
    used += body.length;
    parts.push(`--- FILE: ${r.rel} (${r.kind}${r.pages ? `, ${r.pages} pages` : ''}) ---\n${body}`);
  }
  return { recs, text: parts.join('\n\n'), chars: used, left };
}

// ── The card ─────────────────────────────────────────────────────────────────────
const CARD_PROMPT = `You turn ONE folder of a student's study or project material into an EVIDENCE CARD for a CV tool. The student is ${CANDIDATE_LINE}. Another program later picks the cards that best match a job advert, so the card must say precisely what they did, with which methods and tools, and which files prove it. Output ONLY a JSON object matching the schema at the end.

RULES:
1. Only state what the files show. Never invent results, numbers, tools, durations or claims. If unsure, leave it out or say so in "note".
2. Separate HIS work from COURSE MATERIAL. Their work: reports with their name, code, notebooks, scripts, their notes. Course material: lecture slides, papers, assignment sheets and manuals written by teachers or others. Course material only tells you what the course covered → put it in "topics_covered", never as something they built.
3. Code in the folder is theirs unless it is clearly provided by the teacher (starter code, templates, a teacher's name in the header) — then say so in "note".
4. Group work: if a report lists several authors, set "team" to "group (N authors)" and describe only what the report says they did; otherwise "team": "individual" or "unknown".
5. Never include grades, marks or credits in any field except "note". Never include personal data (ID numbers, addresses, health data of participants or patients). For participant/patient data describe only its type (e.g. "wearable IMU recordings of people with Parkinson's disease"), never values about individuals.
6. "level" per item: "built" = they implemented it; "analysed" = they ran experiments/analysis with given tools or data; "studied" = covered in coursework only.
7. One item per distinct piece of work (an assignment, a project, a report, an analysis). Split large folders into several items; do not merge unrelated work. A course with only material (no work of theirs) gets ONE item with level "studied".
8. "evidence": the relative file paths (exactly as listed) that prove the item.
9. "cv_bullet": one truthful CV bullet, past tense, implied first person (no "I"), concrete, no number unless it is in the files, no grades. Say "built", "developed", "implemented", "analysed" — never add "(AI-assisted)" and never claim it was hand-written from scratch.
10. "keywords": 8-20 English terms an employer or a job advert would use for this work (methods, tools, languages, domains), e.g. "finite element method", "Python", "signal processing", "LLM", "MATLAB".
11. Write everything in English, even when the material is in another language.${EXTRA_RULES.map((r, i) => `\n${12 + i}. ${r}`).join('')}

SCHEMA:
{
 "title": string,                     // course or project name
 "level": string,                     // e.g. "MSc course", "MSc internship", "BSc thesis", "BSc course", "side project"
 "period": string,                    // e.g. "2024-2025", "" if unknown
 "summary": string,                   // 2-3 sentences: what this folder is and what they did in it
 "topics_covered": [string],
 "items": [ { "id": string (short-kebab-case), "title": string, "type": "assignment" | "project" | "report" | "thesis" | "internship" | "analysis" | "course" | "side-project",
             "what_he_did": string, "methods": [string], "tools": [string], "keywords": [string],
             "level": "built" | "analysed" | "studied", "team": string, "evidence": [string],
             "cv_bullet": string, "not_to_claim": string, "note": string } ]
}`;

const SUMMARY_PROMPT = CARD_PROMPT.replace('You turn ONE folder of a student\'s study or project material into an EVIDENCE CARD',
  'You turn ONE written summary that the student has already checked (it describes several pieces of their work) into an EVIDENCE CARD') +
  `\n\nTHIS INPUT IS A CHECKED SUMMARY, not raw files: make one item per piece of work it describes (thesis parts, internship, BSc projects, side projects, courses). Copy every honesty note ("DO-NOT-CLAIM", "never", "not", boundaries such as "integrated, not built") into that item's "not_to_claim" word for word. Use "evidence": ["<summary file name>#<section heading>"]. Numbers may be used only exactly as written in the summary.
SPLIT LARGE WORK INTO ITS PARTS: a thesis or internship that the summary describes in detail becomes SEVERAL items, one per distinct part (for an MSc thesis e.g. the overall system architecture, the main method, the evaluation framework, the application, the data processing, deployment / packaging), each with type "thesis" (or "internship"), a title that starts with "MSc thesis:" (or "MSc internship:"), its own keywords, evidence and honesty notes — so a CV tool can pick only the parts that match a job. Do NOT make items for paid jobs or work roles (they come from the CV), and skip the sections named under SKIP.`;

function validateCard(card, allowedEvidence) {
  const P = [];
  if (!card || typeof card !== 'object') return ['not a JSON object'];
  if (!card.title) P.push('"title" is missing');
  if (!Array.isArray(card.items) || !card.items.length) P.push('"items" is empty');
  (card.items || []).forEach((it, i) => {
    if (!it || !it.title || !it.cv_bullet) P.push(`items[${i}] needs title + cv_bullet`);
    if (it && !['built', 'analysed', 'studied'].includes(it.level)) P.push(`items[${i}].level must be built | analysed | studied`);
    // Grades never go in a CV bullet: removed here instead of asking again (DeepSeek kept re-adding "graded 10/10").
    if (it && it.cv_bullet) it.cv_bullet = it.cv_bullet.replace(/[,;(]?\s*\b(?:graded|grade[d]?|with a grade of|cijfer)\b[^,.;)]*[)]?/gi, '').replace(/\s*\(\s*\d+(\.\d)?\s*\/\s*10\s*\)/g, '').replace(/\s{2,}/g, ' ').replace(/\s+([.,;])/g, '$1').trim();
    if (it) for (const b of BANNED) { const m = `${it.title} ${it.what_he_did} ${it.cv_bullet} ${(it.keywords || []).join(' ')}`.match(b.re); if (m) P.push(`items[${i}] "${m[0]}" — ${b.msg}`); }
  });
  if (allowedEvidence) for (const it of card.items || []) it.evidence = (it.evidence || []).filter((e) => allowedEvidence.has(e));
  return P;
}

async function makeCard({ name, label, system, content, allowedEvidence }) {
  const messages = [{ role: 'system', content: system }, { role: 'user', content }];
  let { txt, model } = await callDeepSeek(messages);
  let card = parseJSON(txt), problems = validateCard(card, allowedEvidence);
  if (problems.length) {
    process.stdout.write(`    · fixing: ${problems.join('; ').slice(0, 160)}\n`);
    messages.push({ role: 'assistant', content: txt }, { role: 'user', content: `Your JSON breaks these rules:\n- ${problems.join('\n- ')}\nReturn the COMPLETE corrected JSON.` });
    ({ txt, model } = await callDeepSeek(messages));
    card = parseJSON(txt); problems = validateCard(card, allowedEvidence);
    if (problems.length) throw new Error(`card for ${name} still broken: ${problems.join('; ')}`);
  }
  const slug = slugify(name);
  const ids = new Set();
  card.items = card.items.map((it, i) => {
    let id = `${slug}--${slugify(it.id || it.title) || i}`; while (ids.has(id)) id += '-x'; ids.add(id);
    return { ...it, id, keywords: [...new Set((it.keywords || []).map(String))], unit: name };
  });
  return { ...card, unit: name, source_label: label, model };
}

// ── Units ────────────────────────────────────────────────────────────────────────
function loadConfig() { return JSON.parse(fs.readFileSync(p('dataset', 'config.json'), 'utf8')); }
function listUnits(cfg) {
  const units = [];
  for (const r of cfg.roots || []) {
    let dirs = [];
    try { dirs = fs.readdirSync(r.path, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch { console.log(`  ! cannot open ${r.path}`); continue; }
    for (const d of dirs) {
      if ((r.exclude || []).some((x) => x.toLowerCase() === d.name.toLowerCase())) continue;
      units.push({ kind: 'folder', name: d.name, dir: path.join(r.path, d.name), label: `${(r.unit_labels || {})[d.name] || d.name} — part of: ${r.label}` });
    }
    if (r.archive_units) {
      let files = [];
      try { files = fs.readdirSync(r.path, { withFileTypes: true }).filter((d) => d.isFile() && ARCHIVE_EXT.has(extOf(d.name))); } catch {}
      for (const d of files) {
        if ((r.exclude || []).some((x) => x.toLowerCase() === d.name.toLowerCase())) continue;
        units.push({ kind: 'folder', name: d.name, dir: path.join(r.path, d.name), label: `${(r.unit_labels || {})[d.name] || d.name} — part of: ${r.label}` });
      }
    }
  }
  // Two folders with the same name in different roots (e.g. a handwritten 'Computer Networks' and the
  // official-outline 'Computer Networks') must not share one card file: later ones get the root's folder name added.
  const seen = new Set();
  for (const u of units) {
    let n = u.name;
    if (seen.has(slugify(n))) { u.orig = n; n = `${n} [${path.basename(path.dirname(u.dir))}]`; u.name = n; }
    seen.add(slugify(n));
  }
  for (const s of cfg.summaries || []) units.push({ kind: 'summary', name: path.basename(s.path, path.extname(s.path)), file: p(s.path), label: s.label, skip: s.skip_sections_about || '' });
  return units;
}
const cardPath = (name) => path.join(CARDS_DIR, `${slugify(name)}.json`);
const readCard = (name) => { try { return JSON.parse(fs.readFileSync(cardPath(name), 'utf8')); } catch { return null; } };

function writeIndex() {
  const cards = fs.readdirSync(CARDS_DIR).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.join(CARDS_DIR, f), 'utf8')));
  const lines = ['# Evidence dataset', '', `Built from dataset/config.json. ${cards.length} cards, ${cards.reduce((n, c) => n + c.items.length, 0)} items. tailor.mjs picks the items that match each job.`, '', 'Check this list: if something is wrong or missing, fix the card in dataset/cards/ or tell Claude.', ''];
  for (const c of cards.sort((a, b) => a.unit.localeCompare(b.unit))) {
    lines.push(`## ${c.title} (${c.level}${c.period ? `, ${c.period}` : ''}) — folder: ${c.unit}`, '', c.summary || '', '');
    for (const it of c.items) lines.push(`- **${it.title}** [${it.level}${it.team && it.team !== 'individual' ? `, ${it.team}` : ''}] — ${it.cv_bullet}`, `  - keywords: ${(it.keywords || []).join(', ')}`);
    lines.push('');
  }
  fs.writeFileSync(p('dataset', 'INDEX.md'), lines.join('\n'), 'utf8');
}

// ── Main ─────────────────────────────────────────────────────────────────────────
async function main() {
  const args = process.argv.slice(2);
  const flag = (n) => args.includes(n);
  const val = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : ''; };
  const cfg = loadConfig();
  const units = listUnits(cfg);
  fs.mkdirSync(CARDS_DIR, { recursive: true });

  if (flag('--list') || flag('--dry')) {
    const only = val('--dry');
    for (const u of units) {
      if (only && u.name.toLowerCase() !== only.toLowerCase()) continue;
      if (u.kind === 'summary') { console.log(`  [summary] ${u.name.padEnd(22)} ${fs.existsSync(u.file) ? fs.statSync(u.file).size : 0} chars  ${readCard(u.name) ? 'card exists' : 'no card yet'}`); continue; }
      const { files, all, hash } = collectUnit(u.dir);
      const a = assembleUnit(files);
      const kinds = a.recs.reduce((m, r) => ((m[r.kind] = (m[r.kind] || 0) + 1), m), {});
      const card = readCard(u.name);
      console.log(`  ${u.name.padEnd(30)} ${String(all).padStart(5)} files, ${String(a.recs.length).padStart(4)} readable (${Object.entries(kinds).map(([k, v]) => `${k} ${v}`).join(', ')}), ${Math.round(a.chars / 1000)}k chars to send${a.left.length ? `, ${a.left.length} over budget` : ''} — ${card ? (card.source_hash === hash ? 'card up to date' : 'card OUTDATED') : 'no card yet'}`);
      if (only) {
        for (const r of a.recs) console.log(`      ${r.kind.padEnd(9)} ${r.rel}${a.left.includes(r.rel) ? '   (not sent: over budget)' : ''}`);
      }
    }
    return;
  }

  const onlySet = val('--only') ? new Set(val('--only').split(',').map((s) => s.trim().toLowerCase())) : null;
  let built = 0, skipped = 0, failed = 0;
  for (const u of units) {
    if (onlySet && !onlySet.has(u.name.toLowerCase()) && !(u.orig && onlySet.has(u.orig.toLowerCase()))) continue;
    const old = readCard(u.name);
    try {
      if (u.kind === 'summary') {
        if (!fs.existsSync(u.file)) { console.log(`  - ${u.name}: file not found, skipped`); continue; }
        const text = fs.readFileSync(u.file, 'utf8');
        const hash = sha1(PROMPT_VERSION + text);
        if (old && old.source_hash === hash && !flag('--force')) { skipped++; continue; }
        process.stdout.write(`  · ${u.name} (summary, ${Math.round(text.length / 1000)}k chars)...\n`);
        const card = await makeCard({ name: u.name, label: u.label, system: SUMMARY_PROMPT,
          content: `SUMMARY FILE: ${path.basename(u.file)}\nWHAT IT IS: ${u.label}\n${u.skip ? `SKIP sections about: ${u.skip}\n` : ''}\n=== CONTENT ===\n${text}` });
        fs.writeFileSync(cardPath(u.name), JSON.stringify({ ...card, kind: 'summary', source_hash: hash, built_at: new Date().toISOString() }, null, 2), 'utf8');
        console.log(`    ✔ ${card.items.length} items`); built++;
        continue;
      }
      const { files, hash } = collectUnit(u.dir);
      if (old && old.source_hash === hash && !flag('--force')) { skipped++; continue; }
      const a = assembleUnit(files);
      if (!a.recs.length) { console.log(`  - ${u.name}: nothing readable (only data/media files), skipped`); continue; }
      process.stdout.write(`  · ${u.name} (${a.recs.length} readable files, ${Math.round(a.chars / 1000)}k chars)...\n`);
      const fileList = a.recs.map((r) => `${r.rel} (${r.kind})`).join('\n');
      const card = await makeCard({ name: u.name, label: u.label, system: CARD_PROMPT, allowedEvidence: new Set(a.recs.map((r) => r.rel)),
        content: `FOLDER: ${u.name}\nWHAT IT IS: ${u.label}\n\nFILES:\n${fileList}${a.left.length ? `\n\n(Not included because of length: ${a.left.length} files; their names are in the list above.)` : ''}\n\n=== CONTENT ===\n${a.text}` });
      fs.writeFileSync(cardPath(u.name), JSON.stringify({ ...card, kind: 'folder', folder: u.dir, source_hash: hash, files_sent: a.recs.length - a.left.length, chars_sent: a.chars, built_at: new Date().toISOString() }, null, 2), 'utf8');
      console.log(`    ✔ ${card.items.length} items`); built++;
    } catch (e) { failed++; console.log(`    ✖ ${u.name}: ${e.message.slice(0, 200)}`); }
  }
  writeIndex();
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
  console.log(`\n  Done: ${built} built, ${skipped} unchanged, ${failed} failed. Readable list: dataset/INDEX.md`);
  if (failed) process.exitCode = 1;
}
main().catch((e) => { console.error('build-dataset.mjs error:', e.message); process.exit(1); });
