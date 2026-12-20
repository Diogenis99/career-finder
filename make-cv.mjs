#!/usr/bin/env node
/**
 * make-cv.mjs — paste a job link, get a tailored CV + cover letter.
 *
 * This is the launcher's front end. It only fetches and saves the job ad, then
 * runs tailor.mjs, which does all the writing (DeepSeek). No chat agent is involved.
 *
 *   node make-cv.mjs                      # interactive: paste links one after another
 *   node make-cv.mjs --fetch-only         # interactive, but only show what was read (no save, no CV)
 *   node make-cv.mjs --fetch-only <url>   # read one link and show what was found
 *   node make-cv.mjs --selftest           # offline check of the helpers
 *
 * How a link is read:
 *   - Company sites: opened in a hidden browser (Playwright) and the page text is taken.
 *   - Indeed / LinkedIn (they refuse automatic readers): the ad is opened in YOUR browser;
 *     you press Ctrl+A, Ctrl+C and it continues by itself with the text from the clipboard.
 *   - Any page that can't be read automatically falls back to the clipboard too.
 *   - A link you already used is recognised (tracking parameters and "#" ignored) and you
 *     are asked whether to make it again from the saved ad.
 */
import fs from 'fs';
import path from 'path';
import readline from 'readline';
import { fileURLToPath } from 'url';
import { spawn, execFile, execFileSync, spawnSync } from 'child_process';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const p = (...a) => path.join(ROOT, ...a);
const MIN_JD_CHARS = 400;
const WALLED = /(^|\.)(indeed\.com|linkedin\.com)$/i; // need your own signed-in browser

// ---------- small helpers ----------
const slugify = (s) => String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
  .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '');
const isUrl = (s) => /^https?:\/\/\S+$/i.test(String(s || '').trim());

// Indeed job key: plain (?jk=...) or encoded inside another parameter (jk%3D...).
function indeedJk(url) {
  let s = String(url || '');
  for (let i = 0; i < 3; i++) { try { const d = decodeURIComponent(s); if (d === s) break; s = d; } catch { break; } }
  const m = s.match(/[?&](?:jk|vjk)=([0-9a-f]{16})\b/i);
  return m ? m[1].toLowerCase() : '';
}

// Keep only the ad from a "select all" copy of an Indeed job page.
function clipIndeed(text) {
  const t = String(text || '').replace(/\r\n/g, '\n');
  let s = -1, sLen = 0;
  for (const mark of ['Begin van hoofdcontent', 'Beginning of main content', 'Skip to main content']) { const i = t.indexOf(mark); if (i >= 0) { s = i; sLen = mark.length; break; } }
  let e = -1;
  for (const mark of ['Vacature rapporteren', 'Report job']) { const i = t.indexOf(mark, Math.max(s, 0)); if (i > 0) { e = i; break; } }
  return t.slice(s >= 0 ? s + sLen : 0, e > 0 ? e : undefined).trim().replace(/^(?:Search|Zoeken)\s*\n+/i, '');
}

function uniqueJdPath(slug) {
  const base = slug || `job-${new Date().toISOString().slice(0, 10)}`;
  let f = p('jds', `${base}.md`);
  for (let n = 2; fs.existsSync(f); n++) f = p('jds', `${base}-${n}.md`);
  return f;
}

function readClipboard() {
  try {
    return execFileSync('powershell', ['-NoProfile', '-Command', '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-Clipboard -Raw'],
      { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 }).replace(/\r\n/g, '\n').trim();
  } catch { return ''; }
}
// Opens a link in your default browser / a folder in Explorer, without a shell (links contain & and %).
const openInBrowser = (url) => { if (!process.env.MAKECV_NO_OPEN) execFile('rundll32', ['url.dll,FileProtocolHandler', url], () => {}); }; // MAKECV_NO_OPEN: tests only
const openFolder = (dir) => execFile('explorer.exe', [dir], () => {});

// ---------- input ----------
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
let stdinClosed = false;
rl.on('close', () => { stdinClosed = true; });

// One answer = everything that arrives in one burst, so a pasted multi-line ad counts as one answer.
function ask(question) {
  return new Promise((resolve) => {
    if (stdinClosed) return resolve(null);
    process.stdout.write(question);
    const buf = []; let timer = null;
    const finish = () => {
      rl.off('line', onLine); rl.off('close', onClose);
      const pending = rl.line || '';
      if (pending && buf.length > 1) { buf.push(pending); rl.write(null, { ctrl: true, name: 'u' }); process.stdout.write('\n'); }
      resolve(buf.join('\n').trim());
    };
    const onLine = (l) => { buf.push(l); clearTimeout(timer); timer = setTimeout(finish, 350); };
    const onClose = () => { clearTimeout(timer); buf.length ? finish() : resolve(null); };
    rl.on('line', onLine); rl.once('close', onClose);
  });
}

// ---------- reading the ad ----------
async function readWithBrowser(url) {
  let chromium;
  try { ({ chromium } = await import('playwright')); } catch { return { text: '', title: '', why: 'Playwright is not installed' }; }
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
    const status = resp ? resp.status() : 0;
    // Prefer the page's main content block (the ad) over the whole page with menus and footers.
    const grab = async () => (await page.evaluate(() => {
      const pick = (el) => (el && el.innerText ? el.innerText.trim() : '');
      const body = pick(document.body);
      let best = '';
      for (const el of document.querySelectorAll('main, article, [role="main"]')) { const t = pick(el); if (t.length > best.length) best = t; }
      return best.length >= 600 && best.length >= body.length * 0.3 ? best : body;
    })).replace(/\r\n/g, '\n').trim();
    let text = await grab();
    // Some career sites fill in the ad a few seconds after the page opens.
    if (status < 400 && text.length < MIN_JD_CHARS) { await page.waitForTimeout(5000); text = await grab(); }
    const title = (await page.title()).trim();
    if (status >= 400) return { text: '', title, why: `the site answered with error ${status}` };
    return { text, title, why: '' };
  } catch (e) { return { text: '', title: '', why: e.message.split('\n')[0] };
  } finally { if (browser) await browser.close().catch(() => {}); }
}

// The ad is behind a sign-in wall (or could not be read): you copy it from your own browser.
// A whole copied Indeed job page carries these words; anything else you copy meanwhile (an email, a note) does not.
const INDEED_PAGE = /Begin van hoofdcontent|Beginning of main content|Skip to main content|Volledige vacaturetekst|Full job description|Vacature rapporteren|Report job/;
// With `pageMark` it continues by itself as soon as a copied page with those words is on the clipboard;
// without it (other sites) it waits for Enter, so text you copy for something else is never taken by mistake.
function readFromClipboardAfterOpening(openUrl, clip = (t) => t, pageMark = null) {
  const before = readClipboard();
  openInBrowser(openUrl);
  console.log('\n  The ad is opening in your browser.');
  console.log('  1. Click once on the page.   2. Press Ctrl+A, then Ctrl+C.' + (pageMark ? '' : '   3. Come back here and press Enter.'));
  console.log(pageMark ? '  It continues by itself once the ad page is copied. (Type x and Enter here to cancel.)' : '  (Type x and Enter to cancel.)');
  return new Promise((resolve) => {
    const t0 = Date.now(); let done = false, iv = null;
    const finish = (v) => { if (done) return; done = true; clearInterval(iv); rl.off('line', onLine); rl.off('close', onClose); resolve(v); };
    const check = (manual) => {
      const raw = readClipboard(), text = clip(raw);
      if ((manual || (pageMark && raw !== before && pageMark.test(raw))) && !isUrl(text) && text.length >= MIN_JD_CHARS) return finish(text);
      if (manual) console.log(`  That did not look like a job ad (${text.length} characters on the clipboard). Try Ctrl+A, Ctrl+C on the ad page again.`);
    };
    const onLine = (l) => (/^x$/i.test(l.trim()) ? finish('') : check(true));
    const onClose = () => finish('');
    rl.on('line', onLine); rl.once('close', onClose);
    iv = setInterval(() => { if (Date.now() - t0 > 5 * 60 * 1000) { console.log('  No ad was copied within 5 minutes.'); return finish(''); } check(false); }, 1500);
  });
}

// ---------- already made? ----------
// Same ad = same Indeed job key, or the same link ignoring tracking parameters and "#...".
function linkKey(url) {
  const jk = indeedJk(url); if (jk) return `indeed:${jk}`;
  try {
    const u = new URL(String(url).trim()); u.hash = '';
    for (const k of [...u.searchParams.keys()]) if (/^(utm_|fbclid|gclid|source$|src$|ref$)/i.test(k)) u.searchParams.delete(k);
    return (u.hostname.replace(/^www\./, '') + u.pathname.replace(/\/+$/, '') + (u.searchParams.toString() ? '?' + u.searchParams.toString() : '')).toLowerCase();
  } catch { return ''; }
}
function findSavedAd(link) {
  const key = linkKey(link); if (!key) return '';
  let files = []; try { files = fs.readdirSync(p('jds')).filter((f) => f.endsWith('.md')); } catch { return ''; }
  for (const f of files) {
    let first = ''; try { first = fs.readFileSync(p('jds', f), 'utf8').split('\n', 1)[0]; } catch { continue; }
    const m = first.match(/^URL:\s*(\S+)/i);
    if (m && linkKey(m[1]) === key) return f;
  }
  return '';
}
// Short, readable file name part from a page title: "Vacature Junior X in Delft | Example BV" -> "junior-x-in-delft"
const roleFromTitle = (title) => slugify(String(title || '').split(/\s[|–—]\s/)[0].replace(/^\s*(vacature|vacatures|job|jobs|careers?)\b[:\s-]*/i, ''));

// Returns { text, url, applyUrl, slug } or null.
async function getJd(input) {
  // 1. Pasted ad text
  if (!isUrl(input)) {
    if (input.length < MIN_JD_CHARS) { console.log('  That is not a link and it is too short to be a job ad.'); return null; }
    const first = input.split('\n').map((l) => l.trim()).filter(Boolean)[0] || '';
    return { text: input, url: '', applyUrl: '', slug: slugify(first) };
  }
  const link = input.trim();
  let host = ''; try { host = new URL(link).hostname.replace(/^www\./, ''); } catch { console.log('  That link is not valid.'); return null; }

  // 2. Indeed: read the job page in your own browser
  if (/(^|\.)indeed\.com$/i.test(host)) {
    const jk = indeedJk(link);
    const jobPage = jk ? `https://nl.indeed.com/viewjob?jk=${jk}` : link;
    const text = await readFromClipboardAfterOpening(jobPage, clipIndeed, INDEED_PAGE);
    if (!text) return null;
    const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
    return { text, url: jobPage, applyUrl: link, slug: slugify(`${lines[1] || ''} ${lines[0] || ''}`) };
  }

  // 3. Other sign-in walls
  if (WALLED.test(host)) {
    const text = await readFromClipboardAfterOpening(link);
    return text ? { text, url: link, applyUrl: link, slug: slugify(text.split('\n').find((l) => l.trim()) || host) } : null;
  }

  // 4. Company sites and job boards: read the page directly
  console.log('  · Reading the page...');
  const r = await readWithBrowser(link);
  const hostSlug = slugify(host.split('.').slice(0, -1).join('-') || host);
  const titleSlug = roleFromTitle(r.title);
  const slug = slugify(`${hostSlug} ${titleSlug.replace(hostSlug, '')}`); // company first, then role
  if (r.text.length >= MIN_JD_CHARS) return { text: r.text, url: link, applyUrl: link, slug };
  console.log(`  The page could not be read automatically (${r.why || `only ${r.text.length} characters of text`}).`);
  const text = await readFromClipboardAfterOpening(link);
  return text ? { text, url: link, applyUrl: link, slug } : null;
}

// ---------- running tailor.mjs ----------
function runTailor(jdFile, note) {
  return new Promise((resolve) => {
    const args = [p('tailor.mjs'), jdFile];
    if (note) args.push('--note', note);
    const child = spawn(process.execPath, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; process.stdout.write(d); });
    child.stderr.on('data', (d) => { process.stderr.write(d); });
    child.on('close', (code) => resolve({ code, out }));
  });
}

async function finishRun(rel, note, applyUrl) {
  console.log('  · Writing your CV and cover letter. This takes 1 to 4 minutes...\n');
  const { code, out } = await runTailor(rel, note || '');
  if (code !== 0) { console.log(`\n  The CV tool stopped with an error (shown above). The ad is kept in ${rel}.\n`); return; }
  if (applyUrl) console.log(`\n   Apply:  ${applyUrl}`);
  console.log('\n  Read both documents before you send them. Nothing has been submitted.\n');
  const m = out.match(/Folder:\s*(\S+)/);
  if (m) {
    nameAdAfterJob(rel, m[1]);
    openFolder(p(...m[1].replace(/[\\/]+$/, '').split(/[\\/]/)));
  }
}

// A copied page often starts with boilerplate ("About the job", "Skip to main content"), so the ad was
// saved under that name. Once tailor.mjs has named the output folder (company + role), the ad gets the
// same name — unless its name already mentions the company. The "URL:" line inside is unchanged, so a
// link you already used is still recognised.
function nameAdAfterJob(rel, folder) {
  const outSlug = String(folder).replace(/[\\/]+$/, '').split(/[\\/]/).pop();
  const cur = path.basename(rel, '.md');
  const company = (outSlug.split('-')[0] || '');
  if (!outSlug || outSlug.startsWith('_') || company.length < 3 || cur.includes(company)) return;
  const to = uniqueJdPath(outSlug);
  try { fs.renameSync(p(...rel.split('/')), to); console.log(`  ✔ Saved ad renamed to jds/${path.basename(to)}`); } catch {}
}

async function handle(input, { fetchOnly = false } = {}) {
  // A link you already used: offer to remake it from the saved ad instead of saving a second copy.
  if (isUrl(input)) {
    const saved = findSavedAd(input.trim());
    if (saved) {
      console.log(`\n  You already made a CV for this link (saved ad: jds/${saved}).`);
      if (fetchOnly) { console.log('  (fetch-only) would ask whether to make it again.\n'); return; }
      const again = await ask('  Make it again from the saved ad? (y = yes, Enter = skip): ');
      if (!/^(y|yes|j|ja)$/i.test(again || '')) { console.log('  Skipped.\n'); return; }
      const note = await ask('  Anything you want mentioned in this CV or letter? (Enter = nothing): ');
      return finishRun(`jds/${saved}`, note || '', input.trim());
    }
  }
  const jd = await getJd(input);
  if (!jd) { console.log('  Nothing was made for this one.\n'); return; }
  const lines = jd.text.split('\n').map((l) => l.trim()).filter(Boolean);
  console.log(`\n  ✔ Ad read: ${jd.text.length} characters. It starts with: "${lines.slice(0, 2).join(' — ').slice(0, 110)}"`);
  if (fetchOnly) { console.log(`  (fetch-only) would save as jds/${path.basename(uniqueJdPath(jd.slug))}\n`); return; }

  const note = await ask('  Anything you want mentioned in this CV or letter? (Enter = nothing): ');
  const file = uniqueJdPath(jd.slug);
  fs.mkdirSync(p('jds'), { recursive: true });
  fs.writeFileSync(file, (jd.url ? `URL: ${jd.url}\n\n` : '') + jd.text + '\n', 'utf8');
  const rel = path.relative(ROOT, file).replace(/\\/g, '/');
  console.log(`  ✔ Saved the ad to ${rel}`);
  await finishRun(rel, note || '', jd.applyUrl);
}

// ---------- self-test ----------
function selftest() {
  const checks = [];
  const ok = (name, cond) => { checks.push(cond); console.log(`${cond ? '✅' : '❌'} ${name}`); };
  ok('job key from an encoded apply link', indeedJk('https://smartapply.indeed.com/beta/indeedapply/x?a=1&pingbackUrl=https%3A%2F%2Fgdc.indeed.com%2Fconv%3Fco%3DNL%26jk%3D5555eeee6666ffff%26mvj%3D0&spn=1') === '5555eeee6666ffff');
  ok('job key from a plain job link', indeedJk('https://nl.indeed.com/viewjob?jk=3333CCCC4444DDDD&from=x') === '3333cccc4444dddd');
  ok('job key from a search link (vjk)', indeedJk('https://nl.indeed.com/jobs?q=ai&vjk=1111aaaa2222bbbb') === '1111aaaa2222bbbb');
  ok('no job key in another link', indeedJk('https://example.org/vacatures/ai-software-engineer') === '');
  const page = 'Menu\nBegin van hoofdcontent\nAI Engineer\nACME BV\nFull text here\nVacature rapporteren\nFooter';
  ok('Indeed page is cut down to the ad', clipIndeed(page) === 'AI Engineer\nACME BV\nFull text here');
  ok('text without markers is kept whole', clipIndeed('Just an ad') === 'Just an ad');
  ok('English Indeed page is cut down to the ad', clipIndeed('Beginning of main content\nAI Engineer\nACME BV\nReport job\nFooter') === 'AI Engineer\nACME BV');
  ok('a copied email is not mistaken for an Indeed page', !INDEED_PAGE.test('Hello and good day. My name is X and I have just graduated.') && INDEED_PAGE.test(page));
  ok('file names', slugify('Smith&Jones Nederland — Junior Procesmanager (AI)') === 'smith-jones-nederland-junior-procesmanager-ai');
  ok('link detection', isUrl(' https://a.b/c?d=1&e=2 ') && !isUrl('https://a.b and more text'));
  ok('same link with tracking or # is the same ad', linkKey('https://www.example.com/jobs/12345/Junior-Engineer#') === linkKey('https://example.com/jobs/12345/Junior-Engineer/?utm_source=Indeed'));
  ok('two Indeed links with the same job key are the same ad', linkKey('https://nl.indeed.com/viewjob?jk=3333cccc4444dddd') === linkKey('https://smartapply.indeed.com/x?pingbackUrl=https%3A%2F%2Fgdc.indeed.com%2Fconv%3Fjk%3D3333cccc4444dddd'));
  ok('different job pages are different ads', linkKey('https://a.nl/vacature/1') !== linkKey('https://a.nl/vacature/2'));
  ok('file name part from a page title', roleFromTitle('Vacature Junior PLC Software Engineer in Delft | Example BV') === 'junior-plc-software-engineer-in-delft');
  {
    const tmp = 'jds/_selftest-about-the-job.md'; fs.mkdirSync(p('jds'), { recursive: true }); fs.writeFileSync(p(tmp), 'x');
    nameAdAfterJob(tmp, 'output/zzselftest-junior-engineer/');
    const renamed = fs.existsSync(p('jds', 'zzselftest-junior-engineer.md'));
    ok('a boilerplate ad name is renamed after the company and role', renamed && !fs.existsSync(p(tmp)));
    try { fs.unlinkSync(p('jds', 'zzselftest-junior-engineer.md')); } catch {} try { fs.unlinkSync(p(tmp)); } catch {}
  }
  process.exit(checks.every(Boolean) ? 0 : 1);
}

// ---------- main ----------
async function main() {
  const args = process.argv.slice(2);
  if (args[0] === '--selftest') return selftest();
  const fetchOnly = args[0] === '--fetch-only';
  if (fetchOnly && args[1]) { await handle(args[1], { fetchOnly }); rl.close(); return; }

  console.log('\n  Career-Ops — CV and cover letter maker');
  console.log('  ──────────────────────────────────────');
  console.log('  Paste a job link and press Enter.');
  console.log('  Or copy the full ad text first and just press Enter.');
  console.log('  Type g for the Gemini chat, x to close.\n');
  for (;;) {
    const input = await ask('> ');
    if (input === null || /^(x|exit|quit)$/i.test(input)) break;
    if (/^(g|gemini)$/i.test(input)) { rl.pause(); spawnSync('gemini', ['--yolo'], { cwd: ROOT, stdio: 'inherit', shell: true }); rl.resume(); console.log(''); continue; }
    let text = input;
    if (!text) {
      text = readClipboard();
      if (!text) { console.log('  The clipboard is empty. Paste a job link here, or copy the ad text first.\n'); continue; }
      console.log(isUrl(text) ? `  Using the link on your clipboard: ${text.slice(0, 90)}` : `  Using the ${text.length} characters of text on your clipboard.`);
    }
    try { await handle(text, { fetchOnly }); } catch (e) { console.log(`  Something went wrong: ${e.message}\n`); }
  }
  rl.close();
}
main().catch((e) => { console.error('make-cv.mjs error:', e.message); process.exit(1); });
