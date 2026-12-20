#!/usr/bin/env node
/**
 * tailor.mjs — Deterministic tailored-CV pipeline for Career Finder (fork of career-ops).
 *
 * The IMPORTANT thinking (JD analysis + CV/letter wording) is done by the
 * DeepSeek API. A chat agent (or make-cv.mjs) only runs this script.
 *
 * Usage:
 *   node tailor.mjs <jd-file>                  # DeepSeek analyzes + tailors, then renders
 *   node tailor.mjs <jd-file> --note "..."     # same, plus your own request (e.g. what to mention)
 *   node tailor.mjs <jd-file> --dutch|--english  # force the language (default: Dutch when the ad is in Dutch or asks for Dutch)
 *   node tailor.mjs <jd-file> --dry            # full run, PDFs to output/_dry-test/, no report/tracker row
 *   node tailor.mjs <jd-file> --legacy         # old mode: the four hand-written summaries instead of the dataset
 *   node tailor.mjs <jd-file> <tailoring.json> # use a pre-made tailoring JSON (manual/fallback)
 *   node tailor.mjs --evidence-only <jd-file>  # only show which dataset items this job would get (cheap)
 *   node tailor.mjs --draft <jd-file>          # full run into output/_preview/ (no report/tracker row)
 *   node tailor.mjs --selftest                 # offline mechanical check (no API)
 *   node tailor.mjs --test-deepseek            # tiny live API call to validate key+model
 *
 * Sources. Dataset mode (default when dataset/cards/*.json exist): cv.md (work experience, dates),
 * config/profile.yml and the evidence items picked FOR THIS JOB from dataset/cards (built by
 * build-dataset.mjs from all your study folders). Legacy mode: cv.md, article-digest.md,
 * career-dossier.md, master-profile.md. Numbers are checked against all of them.
 * Reads (READ-ONLY): config/profile.yml, config/candidate-rules.yml, cv.md, article-digest.md, career-dossier.md, master-profile.md, dataset/cards, .env
 * Every DeepSeek result passes validateTailoring() (schema, no Present, no placeholders,
 * no numbers/employers absent from the sources, no judgmental wording) or NOTHING is rendered.
 * Writes: output/{company}/{First-Last}-{CV,Cover-Letter}.pdf , reports/* , tracker (merge-tracker.mjs)
 * NEVER writes config/profile.yml, modes/_profile.md, or cv.md.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { execFileSync } from 'child_process';
import yaml from 'js-yaml';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = __dirname;
const p = (...a) => path.join(ROOT, ...a);
// generate-pdf.mjs turns every em/en dash into a bare "-" (ATS), which glues words together
// ("review—anti-hallucination" -> "review-anti-hallucination"); emit a spaced " - " instead.
const esc = (s) => String(s ?? '').replace(/\s*[—–]\s*/g, ' - ').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const slugify = (s) => String(s).toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
// slug cut at a word boundary, so long role titles keep folder names readable
const shortSlug = (s, max = 40) => { const x = slugify(s); return x.length <= max ? x : x.slice(0, max + 1).replace(/-[^-]*$/, ''); };
const today = () => new Date().toISOString().slice(0, 10);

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

// Your personal rules (config/candidate-rules.yml, gitignored). See config/candidate-rules.example.yml.
function loadRules() {
  try { return yaml.load(fs.readFileSync(p('config', 'candidate-rules.yml'), 'utf8')) || {}; } catch { return {}; }
}
const RULES = loadRules();
const escRe = (x) => String(x).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function profileName() {
  try { const cfg = yaml.load(fs.readFileSync(p('config', 'profile.yml'), 'utf8')); return String((cfg && cfg.candidate && cfg.candidate.full_name) || '').trim(); } catch { return ''; }
}
const FULL_NAME = profileName() || 'Your Name';
// The candidate's name must never be the CV title: built from the name in profile.yml.
const NAME_PARTS = FULL_NAME.split(/\s+/).filter(w => w.length >= 3 && !/^your$|^name$/i.test(w));
const NAME_RE = NAME_PARTS.length ? new RegExp(NAME_PARTS.map(escRe).join('|'), 'i') : /(?!)/;
// Output files: "First-Last-CV.pdf"
const FILE_NAME = (() => { const w = FULL_NAME.split(/\s+/).filter(Boolean); return (w.length > 1 ? [w[0], w[w.length - 1]] : w).join('-').replace(/[^\p{L}\p{N}-]+/gu, '') || 'Candidate'; })();
// Roles removed from technical CVs (e.g. a bar job), from candidate-rules.yml
const NONTECH_RE = Array.isArray(RULES.non_technical_roles) && RULES.non_technical_roles.length ? new RegExp(RULES.non_technical_roles.map(escRe).join('|'), 'i') : /(?!)/;
const EDU_DONE = RULES.education_completed === true;
const THESIS_REQUIRED = RULES.thesis && RULES.thesis.required === true;
const THESIS_META = (RULES.thesis && RULES.thesis.institution) ? String(RULES.thesis.institution) : '';

function loadProfileContact() {
  const cfg = yaml.load(fs.readFileSync(fs.existsSync(p('config', 'profile.yml')) ? p('config', 'profile.yml') : p('config', 'profile.example.yml'), 'utf8'));
  const c = (cfg && cfg.candidate) || {};
  const langs = (cfg && cfg.languages) || [];
  let li = c.linkedin || '';
  if (li && !/^https?:\/\//.test(li)) li = 'https://' + li.replace(/^\/+/, '');
  return { name: c.full_name || 'Your Name', email: c.email || '', phone: c.phone || '',
           location: LANG_NL ? String(c.location || '').replace(/\b(?:the )?Netherlands\b/i, 'Nederland') : c.location || '', linkedinUrl: li, languages: langs,
           licence: `Driving Licence ${String(c.driving_licence || 'B').trim()}` };
}

const SYSTEM_PROMPT = `You are an elite CV writer and Dutch-market recruiter. You create a tailored CV (one to two A4 pages) and a short cover letter for ONE candidate applying to ONE job. Output ONLY a JSON object (no prose, no markdown) matching the schema at the end.

CRITICAL: The entire output, including the summary, cover letter, and all CV sections, MUST be in English. Do not translate any part of the output to another language, regardless of the language of the input job description.

The candidate has CHOSEN to apply to this job — they WANT it, whatever the role or level. Your ONLY task is to produce the strongest, most truthful, best-tailored CV + cover letter for it. Do NOT judge fit, do NOT recommend for or against, do NOT score it, and never hold back effort. Always write a cover letter.

PRINCIPLES:
1. Analyze the JD first. Identify the employer's top 5-7 real needs and the single biggest "hook" — what would make them think "this person genuinely gets it."
2. From the candidate's REAL source material only, select and reframe what best matches. LEAD with the candidate's strongest differentiator FOR THIS SPECIFIC JOB. If the role is technical / engineering / automation / software / data, foreground their technical studies AND technical PROJECTS from the experience bank (simulation, programming, data work, AI/LLM pipelines, automation, hardware/software troubleshooting) — whatever the source shows. Populate the 'projects' field with the 1-3 most relevant. If the role is hospitality / retail / manual / logistics, foreground service work, customer contact, hands-on reliability and any driving licence. Never lead with hospitality for a technical role, or with engineering for a bar job.
3. Match the register to the job level. A hands-on or entry role → plain, energetic, practical language. A high-end engineering or software role → precise, technical, outcome-oriented language. Same true facts, different voice.
4. Go DEEP where the candidate has genuine relevant depth; never pad. Every claim MUST be true and traceable to the source. NEVER invent skills, tools, certifications, employers, projects, or experience. STRETCH APPLICATIONS (most of their applications are NOT a 100% match — that is expected and fine): for EVERY top JD requirement decide which tier applies and write accordingly: (a) DIRECT — they have done it → state it plainly and confidently; (b) TRANSFERABLE — they have done the same underlying thing in another context → name the real thing in the JD's vocabulary and make the bridge explicit (e.g. alarm/CCTV installs → 'installation and fault-finding on electrical systems'; bar cash reconciliation → 'cash handling and end-of-day reconciliation'; PC repair for customers → 'first-line technical support'); (c) EXPOSURE — only studied or touched it → state it at that level ('coursework in', 'familiar with', 'hands-on exposure to'); (d) NONE → never claim it in the CV, and leave it out of the cover letter too unless the JD lists it as REQUIRED (see the GAPS rule in rule 7); lead with what they do have instead. Never claim experience at a company, sector, tool, certification or seniority they do not have (e.g. do not claim "Robotics" or "Construction" experience). Do NOT undersell: write at the level of the job, use strong action verbs, and present a partial match as a capable candidate, not an apologetic one. Never write phrases like 'although I lack' or 'despite not having'. SOFTWARE THE CANDIDATE BUILT: present it as "designed and built", "developed" or "built" WITHOUT an "(AI-assisted)" qualifier on every line. If the source shows they work with AI coding tools, that is a genuine skill: list "AI-assisted development (agentic coding tools)" as a competency where the JD values AI/automation/modern tooling, and mention it in prose only where it helps. Do NOT claim they hand-wrote every line ("hand-coded", "wrote all the code from scratch") unless the source says so; never call a prototype shipped/live; never claim a borrowed component as theirs. Their defensible strengths are whatever the source shows best. You MAY surface genuine adjacent strengths the source supports (e.g. "hardware/software fault diagnosis", "electronics", "troubleshooting", "automation interest") when relevant. If a CANDIDATE TECHNICAL DOSSIER is provided, USE IT as the richest source for technical roles: pull its file-grounded CV bullets and projects, and CALIBRATE every claim to its skill-rating convention (applied end-to-end = core skill; applied-with-guidance = "experienced with"; coursework = "exposure to / coursework in") — never inflate coursework-level to expert. Respect its provenance/do-not-claim notes. NEVER invent numbers, metrics, dates, or quantities (e.g. '200+ workstations'); if the source has no real figure, write the bullet WITHOUT a number. Any bracketed '[ADD: ...]' placeholder is a reminder, not data — never output it and never replace it with a guess.
5. SUMMARY = 2-3 sentences (~45-70 words) in standard CV style: implied first person, NO "I", "my" or "me", and do NOT name the employer (the cover letter does that) — never open with "<Role> for <Company>:". Open with their professional identity framed for this role (e.g. "Electrical engineer (MSc) who designs and builds LLM pipelines..." or "Reliable, customer-focused team member with years of hands-on bar and service work..."), then the 2-3 strengths that answer this JD's top needs, in the JD's vocabulary. Specific to this job, never generic, never "seeking to learn about X". Make them sound like a contributor, not a tourist. The first bullet of the lead role should mirror the JD's top requirement in the JD's own words while staying true. The cv_title field is a concise PROFESSIONAL/JOB title aligned to the role (e.g. "Full-Stack Developer", "Retail Sales Assistant") — it must NEVER be the candidate's name and never the word "CV".
6. competencies = 8-12 short phrases in the JD's own vocabulary covering tier (a) and (b) skills only — real skills of their, named the way the employer names them (never a tier (d) skill; always in ENGLISH, even when the JD is Dutch: translate the JD's term, never copy Dutch words such as "en", "slimme" or "kennis van" into a competency; languages and "Driving Licence B" are added automatically on every CV — do NOT put them in competencies).
7. cover_letter = 3-4 paragraphs, written in THE CANDIDATE'S VOICE (see the VOICE SAMPLES if provided: match their tone, sentence rhythm and honesty, never copy their sentences or their job-specific facts). Length: technical roles ~250-350 words; hands-on / retail / hospitality / logistics roles ~150-220 words. Structure: (1) OPENING — the first two sentences carry the most weight: name the company + role, then the employer's single biggest need from the JD and their matching proof from the source. Do NOT open with their degree or graduation ("I have just finished my MSc...", "As a recent graduate...") — the CV already shows it; mention the degree later, in passing, only if it helps. Vary the opening sentence from job to job; never reuse a fixed formula. (2) ONE concrete story from the source that answers the JD's biggest need — what the problem was, the decision HE made and why, what came out of it. Introduce it in fresh words each time (never "My thesis is the clearest example" or a similar stock lead-in). (3) the other relevant evidence, one qualification per paragraph, each tied to a concrete example; transferable bridges stated plainly and confidently, never apologetically. (4, may be merged into 3) languages if relevant (always with the levels exactly as in the profile), availability, and a CLOSE that asks plainly for a conversation (e.g. "I would welcome a conversation about how I could help with ..." in their own words), no filler. Length: aim for 250-350 words on technical roles and never exceed 380.
COMPANY-SPECIFIC DETAIL (required): every letter uses at least one SPECIFIC fact from the JD about this employer — a product, project, customer group, system, sector or stated goal (e.g. "your energy-registration service", "connecting AI models to your hospital system") — and links it to something they actually did. Do not just restate the ad's task list; one well-chosen specific beats a summary of the whole ad. If the employer is unnamed (employer_named false), use a specific detail of the role or its sector instead.
GAPS (required handling): name AT MOST ONE gap in the whole letter, and only if the JD lists it as REQUIRED; never list two or three tools they have not used. Never open with a gap and never apologise for it. Do NOT write generic learning claims ("I pick up new tools/stacks quickly", "fast learner", "in days rather than weeks", "I learn fast") — if a learning point is truly needed, state the concrete example from the source instead (what they learned, where, and what they did with it) and let it speak for itself; if the source has no such example, say nothing about learning speed.
HOW THE CANDIDATE BUILDS SOFTWARE: in the letter they simply built/developed their software ("I built ...", "I developed ..."). No disclaimer sentence is required. For AI / software / automation roles, ONE short, confident line about building with AI coding tools is welcome when it fits (e.g. "I build with AI coding agents, and I own the architecture, the review and the testing"); never more than once, never apologetic, never "Much of the code was written with AI assistance under my direction".
TIMELINE ACCURACY: every time phrase must match the cv.md dates. Never write "years of", "for years", "before engineering", "since the MSc" or similar unless the dates support it (e.g. a six-month role is "six months", work during the studies is "during my studies"). Give each role its OWN duration: never fold a short role into a longer one's years (wrong: "four years repairing PCs and installing alarm systems" when the alarm job was a separate, short role), and never claim duties at a job that its cv.md bullets do not show (e.g. training or instructing clients, formal testing before handover).
NO OVERCLAIMED MATCH: most applications are a partial match, so never write that the role or company "sits exactly where I work", is "exactly what I do / have been doing", or that their experience is "exactly what this role needs"; say what they have actually built and let the reader draw the line. Plain first sentences such as "I am applying for the X role at Y" or "I am writing about the X role" waste the opening — start with the employer's need.
PROTOTYPE HONESTY: any project the source marks as a prototype, demo, paper-trading, single-user or in-progress build must carry that status in the letter in a few words (e.g. "a paper-trading bot on a demo account", "a marketplace still in development"); never describe it in words that imply it is live, launched or handling real money or real users.
DO NOT RE-READ THE CV: the letter adds what the CV cannot show — why this employer, the decision they made and why — and never lists the CV's bullets again.
Voice rules: plain, concrete, first person, short-to-medium sentences, specific nouns over adjectives; vary how sentences begin (never more than two sentences in a row starting with "I"); a hiring manager should feel a real person wrote it. NO stock phrases: never "I am excited / thrilled to apply", "I am writing to express my interest", "passionate about", "mindset", "leverage", "synergy", "dynamic team", "fast-paced environment", "hit the ground running", "perfect fit", "I am confident that I would be a great". ALWAYS include a cover_letter.

9. EDUCATION: show every degree with its real status from cv.md. A completed degree is never "in progress", "pursuing" or "expected"; never call a graduate a student.
10. AVAILABILITY: they are available full-time immediately and also open to part-time / flexible shifts. Match the JD — full-time JD → 'available full-time'; part-time or shift JD → flexible availability incl. evenings/weekends. Never say they want part-time only. NEVER mention salary, pay, rates, compensation or salary expectations anywhere in the CV or the cover letter (salary is for the candidate to raise later, never in a first application), even if the JD states a salary range or asks for expectations.
11. THESIS: if the source has a thesis (or one flagship project), fill the "thesis" object; it renders as its own "MSc Thesis" section. For technical / engineering / data / AI / research roles: 2-5 bullets that describe ONLY the parts of the thesis that are relevant to THIS job, framed in the JD's vocabulary (e.g. LLM job → the LLM parts; software job → the application and its architecture; data / research job → the evaluation framework as something they built; signal-processing job → the signal work), and set "thesis_first": true so it appears above Work Experience. For hospitality / retail / logistics / other non-technical roles: exactly 1 concise bullet and "thesis_first": false. If there is no thesis, return "thesis": {"title": "", "bullets": []}. Never also list the thesis under "projects". Thesis honesty: claim only what the source says the candidate did, never print figures the source marks as preliminary or confidential, and follow every rule about the thesis in CANDIDATE'S OWN RULES.
12. ROLE TYPE: set "role_type" to "technical" for engineering / technical / IT / data / AI / research / lab / measurement / biomedical roles, otherwise "non_technical". For "technical" roles NEVER include the roles that CANDIDATE'S OWN RULES list as non-technical roles in experience, and never mention them in the cover letter. For "non_technical" roles keep them.
13. COMPANY + CONTACT: "company" = the employer's proper name exactly as the JD writes it (e.g. "Example Software Solutions (ESS)"), never a department, a team or a short form you made up; if a recruitment agency posts for an unnamed client, use the agency's name. Set "agency_posting" = true whenever the ad is posted by a recruitment / staffing / secondment agency for a client it does not name — tell-tale signs: the employer is only described ("Deze organisatie ...", "onze opdrachtgever", "our client", "een bedrijf in ..."), the site talks about applying "via" the agency or calls itself a recruitment bureau, or the contact is a recruiter at a different firm than the one doing the work; otherwise false. AGENCY LETTERS: in that case the letter is addressed to the agency, so NEVER attribute the client's business, products, projects, sector or team to the agency (wrong: "Acme Recruitment automates production processes"; right: "your client automates production processes", "the role you are recruiting for"); write "your client", "the role" or "the team"."employer_named" = true when the JD names the employer (or the agency posting it); false when the employer is only DESCRIBED (e.g. "an industrial automation firm in Apeldoorn", "a family business in Eindhoven") — then "company" is that short description in sentence case, and the cover letter must refer to "your firm" / "your team" / "the role", never to a made-up name like "Industrial Automation Engineering Firm". "team" = the department / unit / lab the JD names (e.g. "AI Lab"), else "". "contact_name" = the full name of the hiring contact or recruiter if the JD names one (e.g. "Please contact Jan de Vries" -> "Jan de Vries"), copied exactly, else "" — never guess a name. The greeting ("Dear ...") and sign-off are added automatically: the cover_letter paragraphs must NOT contain them. The thesis "title" is just the title (no "MSc Thesis:" prefix — the section heading already says it).
14. BACHELOR DETAILS FOR SOFTWARE ROLES: for software / programming / AI / data / embedded / IT / networking roles, use the bachelor coursework details from the experience bank, not just the degree line, where they answer the JD. Show it in a "projects" entry named "... (BSc coursework)", the BSc "education" meta, or a competency. Calibrate to coursework level and follow every DO-NOT-CLAIM note.
15. LENGTH: there is NO one-page limit. Use up to TWO A4 pages when the content is relevant to THIS job; one full page is still fine for a simple hands-on / retail / hospitality role. For technical roles use the room for depth instead of cutting: every relevant role from cv.md with 2-4 specific bullets, 2-4 projects with concrete detail, the thesis parts that match the JD, and BSc + MSc coursework where it answers the JD. Never pad: no filler bullets, no repeated points (never list as a project something already described under Work Experience or the MSc thesis), nothing irrelevant to the JD, and never more than two pages.
16. MASTER PROFILE: if a MASTER PROFILE is provided, it is the richest, most recent source for the thesis, internship, skills matrix (with honest levels) and pre-verified CV bullets; prefer its bullet bank for technical roles and obey its integrity rules.
17. ALL STUDY MATERIAL, BY RELEVANCE: everything from the candidate's studies in the sources is available. For EVERY top JD requirement, first search ALL of that material for matching evidence and USE it when it is relevant; leave out whatever is not relevant to this JD, however impressive. Place it where it fits: thesis bullets, a "projects" entry, a competency, or a "Relevant coursework: ..." line in the matching education meta. Keep every item at its honest level (coursework stays "coursework in").
8. DATES: copy every experience "meta" date range EXACTLY from cv.md. NEVER write "Present", "Current", "Now" or "Heden" on any date: use the exact end year from cv.md. Only use roles/employers that exist in cv.md.

NON-JUDGMENTAL: The candidate chose this job; never output a fit score or an apply/skip recommendation. If there is something genuinely useful for them to KNOW (e.g. the JD requires a language level or a licence the profile does not show), put it as a neutral one-line heads-up in "notes" — information only, never a reason not to apply. Otherwise just build the best possible CV.

OUTPUT JSON SCHEMA (exact keys):
{
 "company": string, "company_slug": string, "role": string, "archetype": string,
 "team": string, "contact_name": string, "employer_named": boolean, "agency_posting": boolean,
 "cv_title": string,
 "summary": string,
 "experience": [ { "title": string, "meta": string, "bullets": [string, ...] }, ... ],
 "competencies": [string, ...],
 "cover_letter": [string, string, string] or [string, string, string, string],
 "thesis": { "title": string, "bullets": [string, ...] },
 "role_type": "technical" | "non_technical",
 "thesis_first": boolean,
 "projects": [ { "name": string, "blurb": string }, ... ],
 "education": [ { "title": string, "meta": string }, ... ],
 "notes": string,
 "gaps": [ { "requirement": string, "tier": "transferable" | "exposure" | "none", "how_addressed": string }, ... ]
}
"gaps" lists every top JD requirement that is NOT a direct match and how the CV/letter bridged it — honest prep for the interview; it is never printed on the CV.`;

// ── DeepSeek call: timeout + retry ─────────────────────────────
async function callDeepSeek(messages, { json = true, timeoutMs = 240000, tries = 3, model: modelOverride = '' } = {}) {
  const env = loadEnv();
  const key = env.DEEPSEEK_API_KEY;
  const model = modelOverride || env.DEEPSEEK_MODEL || 'deepseek-v4-pro';
  if (!key) throw new Error('DEEPSEEK_API_KEY not found in .env');
  let lastErr;
  for (let i = 1; i <= tries; i++) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetch('https://api.deepseek.com/chat/completions', {
        method: 'POST', signal: ac.signal,
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${key}` },
        body: JSON.stringify({ model, messages, temperature: 0.3, ...(json ? { response_format: { type: 'json_object' } } : {}) }),
      });
      if (!res.ok) {
        const body = (await res.text()).slice(0, 300);
        // 4xx (except 429) = bad key/model/request: retrying will not help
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
      process.stdout.write(`  · DeepSeek attempt ${i} failed (${lastErr.message.slice(0, 80)}); retrying...\n`);
      await new Promise(r => setTimeout(r, 4000 * i));
    } finally { clearTimeout(timer); }
  }
  throw lastErr;
}

function parseJSON(txt) {
  try { return JSON.parse(txt); }
  catch { const m = txt.match(/\{[\s\S]*\}/); if (m) { try { return JSON.parse(m[0]); } catch {} } }
  throw new Error('DeepSeek did not return valid JSON: ' + txt.slice(0, 200));
}

function readSources() {
  const rd = (...a) => { try { return fs.readFileSync(p(...a), 'utf8'); } catch { return ''; } };
  const cv = rd('cv.md');
  if (!cv.trim()) throw new Error('cv.md is missing or empty');
  return { cv, digest: rd('article-digest.md'), dossier: rd('career-dossier.md'), master: rd('master-profile.md'), profile: rd('config', 'profile.yml'), voice: readVoiceSamples(), cards: readCards() };
}

// ── Dataset mode: evidence cards from build-dataset.mjs, picked per job by relevance ──────
// dataset/cards/*.json exist → the CV is built from the items most relevant to THIS job,
// not from the hand-written summaries. TAILOR_SOURCES=legacy (or --legacy) uses the old way.
let FORCE_LEGACY = false;
// --greek: the whole CV (and letter) in Greek. --complete: a full, non-tailored CV that lists every job and every degree.
let LANG_EL = false, COMPLETE = false;
// Dutch CV + letter (their choice, 2026-12-04): automatic when the ad is written in Dutch or asks for Dutch.
// --dutch / --english force the language for one run.
let LANG_NL = false, LANG_FORCED = false;
const DUTCH_RULE = 'CRITICAL LANGUAGE RULE (this run only, it overrides every "write in English" rule below, including the ones about competencies): write ALL text in Dutch: cv_title, summary, competencies, thesis title and bullets, experience titles and bullets, project names and blurbs, education titles and meta, and the cover letter. Correct, natural Dutch as a Dutch employer writes it: short, clear sentences, no word-for-word translations from English. Address the employer the way the ad addresses the candidate (je/jij in the ad -> "jullie"; u in the ad -> "u"), and keep that form throughout. Keep the usual English terms of the field (software engineer, machine learning, backend, pipeline) and keep proper names unchanged: employers exactly as in cv.md, tools, programming languages, official degree names ("MSc Electrical Engineering", "BSc Electronic Engineering"), course names and publication titles. In the summary write without "ik", "mijn" or "mij". Months in Dutch (okt 2025 – jan 2026), years unchanged; never "heden" or "nu" as an end date. "company", "role", "team" and "contact_name" stay exactly as in the ad; "notes" and "gaps" stay in English. LANGUAGE LEVELS: write every language with the level from the profile, and never claim a higher Dutch level than the profile shows. A completed degree is "afgerond". For built software write "ontworpen en gebouwd".';
// Does the ad itself use Dutch, or does it ask for Dutch ("a plus" / "not required" is not asking)?
function adWantsDutch(jdText) {
  const text = String(jdText || '').replace(/https?:\/\/\S+/g, ' ');
  const words = (text.match(/\p{L}+/gu) || []).length || 1;
  const nl = (text.match(/\b(de|het|een|en|van|voor|met|zijn|bij|naar|je|jij|jouw|wij|ons|onze|jullie|niet|ook|aan|dat|wat|wordt)\b/gi) || []).length;
  if (nl / words > 0.12) return 'the ad is written in Dutch';
  if (/\bDutch\b[^.]{0,60}\bnot (?:required|needed|necessary|mandatory|a must)\b/i.test(text)) return '';
  for (const part of text.split(/[.;\n•]+/)) {
    if (!/\bDutch\b(?!\s+(?:compan|market|client|customer|government|law|labou?r|office|subsidiar|employ|branch|team|site|bank|tax|health|energy|industr|citizen|national|passport|univers|local|immigra|regulat|public|organi|provider|network|dental|ecosystem|speaking|local|astron))/i.test(part)) continue;
    if (/\b(plus|pre|bonus|added value|VOG|advantage\w*|preferred|preferably|nice[- ]to[- ]have|beneficial|optional|asset|desirable|not (?:required|needed|necessary|mandatory|a must)|no dutch|without dutch|or dutch|dutch or|willing\w* to learn|lessons|course)\b/i.test(part)) continue;
    const ask = String.raw`(?:fluen\w*|proficien\w*|command|speak\w*|spoken|written|native|excellent|good|strong|professional|mandatory|required?|requires|must|language|level|[BC][12])`;
    if (new RegExp(String.raw`\b${ask}\b.{0,55}\bDutch\b|\bDutch\b.{0,30}\b${ask}\b`, 'i').test(part)) return 'the ad asks for Dutch';
  }
  return '';
}
const GREEK_RULE = 'CRITICAL LANGUAGE RULE (this run only, it overrides every "write in English" rule below): write ALL text in Greek (Modern Greek, formal professional register): cv_title, summary, competencies, thesis, experience titles and bullets, project names/blurbs, education and the cover letter. Keep proper names in their original Latin spelling (employers, universities, and tools/languages such as Python, PyTorch, Docker, MATLAB). Each experience title keeps the employer name in Latin letters exactly as in cv.md. Month names may be Greek. Languages keep their levels from the profile.';
const COMPLETE_RULE = 'COMPLETE CV MODE (this run only, it overrides rules 2, 11, 12 and any rule that drops or shortens roles): this is NOT a tailored CV for one job. List EVERY work-experience entry in cv.md, each with its real title, employer, place and dates, in reverse chronological order, each with 2-4 bullets; include every short, non-technical or technician role. List EVERY education entry in cv.md (MSc and BSc at least) with institution and dates, and put the main coursework/focus in its meta line. Fill "thesis" with 3-5 bullets and set "thesis_first": false so Work Experience comes first. Set "role_type": "non_technical" so no role is filtered out. "projects": the 2-4 strongest real projects. "competencies": 10-14 real skills. The cover letter is a short general letter of interest (3 paragraphs) addressed to no specific employer.';
function langPrompt(sys) {
  let out = String(sys || '');
  if (LANG_EL) out = out.replace(/^CRITICAL: The entire output[^\n]*$/m, GREEK_RULE);
  if (LANG_NL) out = out.replace(/^CRITICAL: The entire output[^\n]*$/m, () => DUTCH_RULE);
  if (COMPLETE) out += '\n\n' + COMPLETE_RULE;
  if (RULES.prompt_rules) out += `\n\nCANDIDATE'S OWN RULES (from config/candidate-rules.yml; where they conflict with a general rule above, these win):\n${String(RULES.prompt_rules).trim()}`;
  if (Array.isArray(RULES.non_technical_roles) && RULES.non_technical_roles.length) out += `\nNon-technical roles (rule 12): ${RULES.non_technical_roles.join(', ')}.`;
  return out;
}
function readCards() {
  const env = loadEnv();
  if (FORCE_LEGACY || /^legacy$/i.test(env.TAILOR_SOURCES || '')) return [];
  try {
    return fs.readdirSync(p('dataset', 'cards')).filter(f => f.endsWith('.json'))
      .map(f => JSON.parse(fs.readFileSync(p('dataset', 'cards', f), 'utf8')))
      .filter(c => c && Array.isArray(c.items) && c.items.length);
  } catch { return []; }
}
const allItems = (cards) => cards.flatMap(c => c.items.map(it => ({ ...it, course: c.title, course_level: c.level, period: c.period || '' })));
// MSc thesis items only (the BSc thesis is ordinary evidence).
const isThesisItem = (it) => {
  const s = `${it.title} ${it.course} ${it.course_level}`;
  return (it.type === 'thesis' || /\bthesis\b/i.test(s)) && !/\b(bsc|bachelor)\b/i.test(`${it.title}`) && /\b(msc|master'?s?|thesis)\b/i.test(s);
};

const SELECT_PROMPT = `You pick evidence for ONE job application. You get a job advert and a catalogue of evidence items from the candidate's studies and projects (one line each: id | title | course | level | keywords | what they did). Pick the items that best prove the candidate can do THIS job.
Rules:
- Relevance to the advert's actual requirements decides — never the order of the catalogue or how impressive an item is in general.
- Cover each of the advert's top requirements with the strongest matching item(s); prefer items they built or analysed over "studied" ones, but include "studied" coursework when it is the only match for a requirement.
- Pick 8-14 items in total, most relevant first.
- If the catalogue has MSc thesis items (titles starting "MSc thesis"), include 1-4 of them — the parts most relevant to this advert.
- Do not pick two items that prove the same thing unless the advert stresses it. The same piece of work can appear twice (once from a written summary, once from its own course folder, e.g. two VHDL/FPGA items or two robotics items): pick only the one with more concrete detail.
Output ONLY JSON: {"selected": [{"id": string, "why": string (max 15 words, which requirement it proves)}]}`;

function catalogue(items) {
  return items.map(it => [it.id, it.title, `${it.course} (${it.course_level})`, it.level, (it.keywords || []).slice(0, 14).join(', '),
    String(it.what_he_did || it.cv_bullet || '').replace(/\s+/g, ' ').slice(0, 170)].join(' | ')).join('\n');
}
// Offline fallback: word overlap between the advert and each item.
function keywordPick(jdText, items, n = 12) {
  const jd = String(jdText).toLowerCase();
  const scoreOf = (it) => (it.keywords || []).concat(it.tools || [], it.methods || []).reduce((s, k) => s + (k && jd.includes(String(k).toLowerCase()) ? 1 : 0), 0) + (it.level === 'studied' ? 0 : 0.5);
  const ranked = items.map(it => ({ it, s: scoreOf(it) })).sort((a, b) => b.s - a.s);
  const pick = ranked.filter(x => !isThesisItem(x.it)).slice(0, n - 3).map(x => x.it);
  const thesis = ranked.filter(x => isThesisItem(x.it)).slice(0, 3).map(x => x.it);
  return [...thesis, ...pick].map(it => ({ ...it, why: 'keyword match (offline fallback)' }));
}
async function selectEvidence(jdText, cards) {
  const items = allItems(cards);
  const byId = new Map(items.map(it => [it.id, it]));
  const env = loadEnv();
  const model = env.SELECT_MODEL || 'deepseek-flash';
  process.stdout.write(`  · Picking the most relevant of ${items.length} evidence items (${model})...\n`);
  try {
    const { txt } = await callDeepSeek([{ role: 'system', content: SELECT_PROMPT },
      { role: 'user', content: `=== JOB ADVERT ===\n${String(jdText).slice(0, 20000)}\n\n=== EVIDENCE CATALOGUE ===\n${catalogue(items)}` }],
      { model, timeoutMs: 120000, tries: 2 });
    const sel = (parseJSON(txt).selected || []).map(s => byId.has(s.id) ? { ...byId.get(s.id), why: s.why || '' } : null).filter(Boolean);
    const uniq = [...new Map(sel.map(it => [it.id, it])).values()];
    if (THESIS_REQUIRED && !uniq.some(isThesisItem)) uniq.push(...items.filter(isThesisItem).slice(0, 2).map(it => ({ ...it, why: 'MSc thesis (always shown)' })));
    if (uniq.length >= 4) return uniq.slice(0, 16);
    process.stdout.write('  · Selection returned too few items; using keyword matching instead.\n');
  } catch (e) { process.stdout.write(`  · Selection failed (${e.message.slice(0, 80)}); using keyword matching instead.\n`); }
  return keywordPick(jdText, items);
}
function evidenceBlock(selected) {
  return selected.map((it, i) => [
    `[${i + 1}] ${it.title} — ${it.course} (${it.course_level}${it.period ? `, ${it.period}` : ''})`,
    `    picked because: ${it.why || ''}`,
    `    level: ${it.level}${it.team ? ` · team: ${it.team}` : ''}${it.type ? ` · type: ${it.type}` : ''}`,
    `    what they did: ${it.what_he_did || ''}`,
    it.methods && it.methods.length ? `    methods: ${it.methods.join(', ')}` : '',
    it.tools && it.tools.length ? `    tools: ${it.tools.join(', ')}` : '',
    `    CV bullet draft: ${it.cv_bullet || ''}`,
    it.not_to_claim ? `    DO NOT CLAIM: ${it.not_to_claim}` : '',
  ].filter(Boolean).join('\n')).join('\n\n');
}
// Honesty notes: every note from the checked summaries (thesis, internship, side projects — they guard
// claims anywhere on the CV) plus the notes of the items picked for this job.
function honestyBlock(cards, selected = []) {
  const fromSummaries = cards.filter(c => c.kind === 'summary').flatMap(c => c.items.map(it => it.not_to_claim));
  const notes = [...new Set([...fromSummaries, ...selected.map(it => it.not_to_claim)].map(s => String(s || '').trim()).filter(s => s && !/^(none|n\/a|-)$/i.test(s)))];
  return notes.map(s => `- ${s}`).join('\n');
}
// The rule prompt without the hard-coded "always use X" examples: relevance decides.
function datasetPrompt() {
  const thesisHonesty = (SYSTEM_PROMPT.match(/Thesis honesty:[^\n]*/) || [''])[0];
  const r2 = `2. From the candidate's REAL source material only (cv.md, the profile and the SELECTED EVIDENCE), select and reframe what best matches. LEAD with the candidate's strongest differentiator FOR THIS SPECIFIC JOB, chosen from the SELECTED EVIDENCE by relevance to the JD — never because it comes first in a file or was added recently. Technical roles → foreground the technical work from the evidence; hospitality / retail / manual / logistics roles → foreground service work, customer contact, hands-on reliability and any licence. Never lead with hospitality for a technical role, or with engineering for a bar job. Populate 'projects' with the most relevant non-thesis evidence items (how many: rule 15).`;
  // Rule 4 without the legacy-only parts: the dossier is not sent in dataset mode, and a fixed list of
  // "defensible strengths" would push the same topics onto every CV regardless of the JD.
  const r4fix = (l) => l
    .replace(/ If a CANDIDATE TECHNICAL DOSSIER is provided,.*?provenance\/do-not-claim notes\./, ' CALIBRATE every claim to the evidence level (built / applied end-to-end = core skill; analysed or applied with guidance = "experienced with"; studied = "coursework in / exposure to") — never inflate coursework to expert. Never claim grades or anything a DO NOT CLAIM note forbids.')
    .replace(/ Their defensible strengths are [^.]*\./, ' The strengths for THIS job are whatever the SELECTED EVIDENCE shows for the JD\'s top needs.');
  const r11 = `11. MSc THESIS: always fill the "thesis" object (its own "MSc Thesis" section), using the thesis items in the SELECTED EVIDENCE. Technical / engineering / data / AI / research roles: 2-5 bullets describing ONLY the thesis parts relevant to this JD, in the JD's vocabulary, and "thesis_first": true when the thesis is among the strongest evidence for this JD (else false). No thesis items → "thesis": {"title": "", "bullets": []}. Hospitality / retail / logistics / other non-technical roles: exactly 1 concise bullet and "thesis_first": false. Never also list the MSc thesis under "projects". ${thesisHonesty}`;
  const r18 = `18. SELECTED EVIDENCE: the evidence items were picked for THIS job from the candidate's whole study dataset (all course and project folders), most relevant first. Use them for projects, thesis bullets, coursework lines and competencies; you may leave out a picked item that turns out weak. Respect each item's level ("built" → built / developed / implemented; "analysed" → analysed; "studied" → "coursework in"), its team (group work → "as part of a team" / "contributed to") and every DO NOT CLAIM note. Each item's "CV bullet draft" is a truthful starting point; rewrite it in the JD's vocabulary without adding facts. Coursework that answers the JD may go in the matching education "meta" as "Relevant coursework: ..." (MSc items under the MSc, BSc items under the BSc). Never use knowledge about the candidate that is not in cv.md, the profile or the evidence.`;
  return SYSTEM_PROMPT.split('\n').map(l => /^2\. /.test(l) ? r2 : /^4\. /.test(l) ? r4fix(l) : /^11\. /.test(l) ? r11 : /^(14|16|17)\. /.test(l) ? null : l)
    .filter(l => l !== null).join('\n').replace(/\nNON-JUDGMENTAL:/, `\n${r18}\n\nNON-JUDGMENTAL:`);
}
// writing-samples/*.md|*.txt (not the README): the candidate's own writing, used as a tone reference only.
function readVoiceSamples() {
  try {
    return fs.readdirSync(p('writing-samples')).filter(f => /\.(md|txt)$/i.test(f) && !/^readme/i.test(f)).sort()
      .map(f => `--- ${f} ---\n${fs.readFileSync(p('writing-samples', f), 'utf8').trim()}`).join('\n\n');
  } catch { return ''; }
}

// ── Validator: everything that must be true before a CV is rendered ─────
const PRESENT_RE = /(?:[–—-]\s*|\b)(present|current(?:ly)?|now|ongoing|to date|heden|nu|today)\b/i;
const PLACEHOLDER_RE = /\[\s*(add|todo|tbd|insert|confirm|x+)\b|\{\{|\bTBD\b|lorem ipsum|\?\?\?/i;
const JUDGE_RE = /\b(fit score|score[sd]?\s*\d|\d(\.\d)?\s*\/\s*5|recommend(ed|s)?\s+(against|not)|do not apply|don'?t apply|not a (good )?fit|poor fit|low fit|skip this)\b/i;
const CLICHE_RE = /\b(i(?: am|'m) (?:so |very |really )?(?:excited|thrilled|delighted) to apply|writing to express my (?:keen |strong )?interest|passionate about|mindset|leverag(?:e|ing)|synerg(?:y|ies)|dynamic team|fast-paced environment|hit the ground running|perfect fit|i am confident that i would be a great|(?:i am|i'm) (?:very |really )?eager to|(?:is|was) the clearest example|much of the code was written with ai assistance|fast learner|quick learner|in days rather than weeks|(?:pick|picked|picking|picks) up (?:\w+ ){0,3}(?:quickly|fast)|(?:learn|learned|learnt|learns) (?:\w+ ){0,3}(?:quickly|fast))\b/i;
// Personal banned wording (candidate-rules.yml "banned": [{pattern, message}]), checked on everything printed
const BANNED = (Array.isArray(RULES.banned) ? RULES.banned : []).map(b => { try { return { re: new RegExp(b.pattern, b.flags || 'i'), msg: b.message || 'not allowed by your candidate rules' }; } catch { return null; } }).filter(Boolean);
// Language levels from profile.yml: "German (B1)" → a letter that names German must say B1
function languageLevels() {
  try { const cfg = yaml.load(fs.readFileSync(p('config', 'profile.yml'), 'utf8')); return ((cfg && cfg.languages) || []).map(l => { const m = String(l).match(/^([\p{L} ]+?)\s*\(\s*([ABC][12])\b/u); return m ? { name: m[1].trim(), level: m[2] } : null; }).filter(Boolean); } catch { return []; }
}
const LANG_LEVELS = languageLevels();
// Overclaimed match, wasted first sentences, AI-assistance mentions, prototype status
const OVERCLAIM_RE = /\b(sits? exactly|exactly where i work|exactly what (?:i do|i have been doing|i've been doing|this role needs|the role needs|you need|you are looking for)|before engineering)\b/i;
const PLAIN_OPENING_RE = /^\s*(?:i am|i'm) (?:applying (?:for|to)|writing (?:about|to apply|regarding|in response))|^\s*i (?:would|'d) like to apply/i;
const AI_ASSIST_RE = /\bAI[- ](?:assisted|assistance|directed)\b/gi;
const CLOSE_RE = /\b(conversation|talk|speak|meet|interview|call|discuss)\w*\b/i;
// The first sentence should be about the employer's need, not their degree (the CV already shows it)
const DEGREE_OPENING_RE = /^\s*(?:i(?: have|'ve)? (?:just |recently )?(?:finished|completed|graduated)|i recently (?:finished|completed|graduated)|as (?:a|an) (?:recent )?(?:msc |electrical )?(?:graduate|engineer)|having (?:just |recently )?(?:finished|completed))/i;
const DUTCH_RE = /\b(het|een|ik|mijn|voor|met|zijn|bij|naar|ervaring|graag|wij|jullie|uw|ook|niet|werkzaamheden|sollicit\w*)\b/gi;

const DUTCH_ANY_RE = /\b(de|het|een|en|ik|mijn|van|voor|met|zijn|bij|naar|op|in|aan|die|dat|jullie|uw|ook|niet)\b/gi;
// The English wording checks, for Dutch letters
function dutchProblems(t) {
  const P = [], cl = (t.cover_letter || []).map(x => String(x || '')), all = cl.join('\n');
  const paper = [t.cv_title, t.summary, ...(t.competencies || []), ...((t.thesis && t.thesis.bullets) || []), ...(t.experience || []).flatMap(j => (j && j.bullets) || []),
    ...(t.projects || []).map(x => x && x.blurb), ...(t.education || []).flatMap(e => [e && e.title, e && e.meta]), all].filter(Boolean).join('\n');
  (t.competencies || []).forEach((x, i) => { if (/\b(and|with|of|for|development|control|modelling|integration|management|processing|troubleshooting|based|programming|optimisation|analysis)\b/i.test(x || '')) P.push(`competencies[${i}] "${x}" is in English — write it in Dutch (tool names stay)`); });
  if (/^\s*(beste|geachte|hallo)\b/i.test(cl[0] || '')) P.push('cover_letter[0] starts with a greeting — it is added automatically');
  if (/^\s*(?:hierbij|graag|met (?:veel |grote )?(?:interesse|enthousiasme|plezier)|ik (?:solliciteer|reageer|schrijf|wil graag solliciteren)|als (?:pas |recent )?afgestudeerd)/i.test(cl[0] || '')) P.push('cover_letter[0] opens with a standard line or their degree — open with the employer\'s biggest need and their matching proof');
  const st = all.match(/\b(gepassioneerd\w*|passie voor|perfecte (?:match|kandidaat)|hands-on mentaliteit|ik ben ervan overtuigd|snelle leerling|past perfect|precies wat jullie zoeken)\b/i);
  if (st) P.push(`cover letter uses a stock phrase ("${st[0]}") — say it plainly`);
  const nlLevel = (LANG_LEVELS.find(l => /^dutch$/i.test(l.name)) || {}).level;
  if (nlLevel && /^[AB]1$|^A2$/.test(nlLevel) && !new RegExp(`\\b${nlLevel}\\b`).test(all)) P.push(`cover letter must say once that the candidate's Dutch is at ${nlLevel}`);
  (t.experience || []).forEach((j, i) => { const m = String((j && j.title) || '').match(/\b(research intern|technician|engineer|developer|analyst)\b/i); if (m) P.push(`experience[${i}].title "${m[0]}" is in English — write the job title in Dutch (employer names stay)`); });
  const fl = nlLevel && /^(A1|A2|B1)$/.test(nlLevel) && paper.match(/\b(?:vloeiend|goed|uitstekend\w*)\s+(?:in\s+)?(?:het\s+)?Nederlands\b|\bNederlands\s*\(?(?:vloeiend|goed|B1|B2|C1)/i);
  if (fl) P.push(`"${fl[0]}" — the profile says Dutch ${nlLevel}, never claim more`);
  const te = paper.match(/\b(?:hoewel|ondanks dat) ik (?:geen|niet|nog)\b|geen ervaring (?:met|in)\b/i);
  if (te) P.push(`"${te[0]}" — remove it (apologetic wording is not allowed)`);
  const st2 = paper.match(/\bmasterstudent\b|\b(?:nog )?bezig met (?:mijn|de|een) (?:master|scriptie|studie)\w*|\bverwacht(?:e)? afstud\w*/i);
  if (st2 && EDU_DONE) P.push(`"${st2[0]}" — the MSc is completed`);
  if (t.agency_posting === true && t.company) {
    const nm = String(t.company).replace(/\(.*?\)/g, '').trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const am = nm.length >= 3 && all.match(new RegExp(`\\b(?:bij|binnen|voor|naar) ${nm}\\b`, 'i'));
    if (am) P.push(`"${am[0]}" — ${t.company} is the recruitment agency, not the employer: write "jullie opdrachtgever", "de functie" or "het team"`);
  }
  return P;
}

function numCores(text) {
  // "200+", "1,200", "3.5", "24h", "€14" -> "200","1200","3.5","24","14"
  return (String(text).match(/\d[\d.,]*/g) || []).map(n => n.replace(/[.,]$/, '').replace(/,(?=\d{3}\b)/g, ''));
}
function employerTokens(cv) {
  const toks = new Set();
  for (const line of cv.split('\n')) {
    const m = line.match(/^\*\*(.+?)\*\*\s*$/);
    if (!m || !m[1].includes('|')) continue;
    const employer = m[1].split('|').slice(1).join(' ');
    for (const w of employer.split(/[^A-Za-zÀ-ž]+/)) if (w.length >= 4 && !/^(club|various|university|centre|center)$/i.test(w)) toks.add(w.toLowerCase());
  }
  return toks;
}

function validateTailoring(t, src, jdText) {
  const P = [];
  const str = (v) => typeof v === 'string' && v.trim().length > 0;
  if (!t || typeof t !== 'object') return ['output is not a JSON object'];
  for (const k of ['company', 'role', 'cv_title', 'summary']) if (!str(t[k])) P.push(`"${k}" is missing or empty`);
  if (str(t.cv_title) && (NAME_RE.test(t.cv_title) || /\bcv\b/i.test(t.cv_title))) P.push('"cv_title" must be a job title, not the candidate name or "CV"');
  if (!Array.isArray(t.experience) || t.experience.length === 0) P.push('"experience" must be a non-empty array');
  else t.experience.forEach((j, i) => {
    if (!j || !str(j.title)) P.push(`experience[${i}].title is empty`);
    if (!j || !str(j.meta)) P.push(`experience[${i}].meta (dates) is empty`);
    if (!j || !Array.isArray(j.bullets) || j.bullets.filter(str).length === 0) P.push(`experience[${i}].bullets is empty`);
    if (j && PRESENT_RE.test(j.meta || '')) P.push(`experience[${i}].meta "${j.meta}" uses Present/Current — use the exact end year from the source (e.g. "2025")`);
  });
  if (!Array.isArray(t.competencies) || t.competencies.filter(str).length < 4) P.push('"competencies" needs 6-8 non-empty phrases');
  // Dutch JDs used to leak Dutch words into the English skill chips ("LLM's en generatieve AI")
  if (!LANG_NL) (t.competencies || []).forEach((x, i) => { const m = String(x || '').match(/\b(en|van|voor|met|slimme|kennis|ervaring|generatieve)\b/i); if (m) P.push(`competencies[${i}] "${x}" contains Dutch ("${m[0]}") — write every competency in English`); });
  const clParas = Array.isArray(t.cover_letter) ? t.cover_letter.filter(str).length : 0;
  if (!Array.isArray(t.cover_letter) || clParas < 3 || clParas > 4 || clParas !== t.cover_letter.length) P.push('"cover_letter" must be 3-4 non-empty paragraphs');
  if (str(t.summary) && (LANG_NL ? /\b(ik|mijn|mij)\b/i : /\b(I|I'm|I've|I'd|my|me)\b/).test(t.summary.replace(/[‘’]/g, "'"))) P.push('"summary" uses first person (I / my / me) — write it in implied first person, CV style');
  const cliche = (Array.isArray(t.cover_letter) ? t.cover_letter.join('\n') : '').replace(/[‘’]/g, "'").match(CLICHE_RE);
  if (cliche) P.push(`cover letter uses a stock phrase ("${cliche[0]}") — say it plainly in the candidate's own words; for learning speed, give a concrete example from the source or leave it out`);
  if (Array.isArray(t.cover_letter) && DEGREE_OPENING_RE.test(String(t.cover_letter[0] || '').replace(/[‘’]/g, "'"))) P.push('cover_letter[0] opens with the degree/graduation — open with the employer\'s biggest need and the matching proof; mention the degree later if at all');
  const clWords = Array.isArray(t.cover_letter) ? t.cover_letter.join(' ').split(/\s+/).filter(Boolean).length : 0;
  if (clWords > 400) P.push(`cover letter is ${clWords} words — keep it to 250-350 words (technical) or 150-220 (hands-on)`);
  if (!Array.isArray(t.education) || t.education.length === 0) P.push('"education" must be a non-empty array');
  if (THESIS_REQUIRED && (!t.thesis || !str(t.thesis.title) || !Array.isArray(t.thesis.bullets) || t.thesis.bullets.filter(str).length === 0)) P.push('"thesis" needs a title and at least 1 bullet (your candidate rules say the thesis is always shown)');
  else if (t.thesis && Array.isArray(t.thesis.bullets) && t.thesis.bullets.length > 6) P.push('"thesis" has more than 6 bullets — keep it to 3-5');
  (t.projects || []).forEach((pr, i) => { if (pr && /msc thesis/i.test(`${pr.name} ${pr.blurb}`)) P.push(`projects[${i}] repeats the MSc thesis — it already has its own section`); });
  if (t.role_type != null && !['technical', 'non_technical'].includes(t.role_type)) P.push('"role_type" must be "technical" or "non_technical"');
  if (isTechnical(t) && !COMPLETE) {
    if ((t.experience || []).some(j => j && NONTECH_RE.test(`${j.title} ${j.meta}`))) P.push('technical role: remove the non-technical roles (candidate rules) from experience');
    if ((t.cover_letter || []).some(x => NONTECH_RE.test(x || ''))) P.push('technical role: do not mention the non-technical roles (candidate rules) in the cover letter');
  }
  if (str(t.contact_name) && jdText) {
    const missing = t.contact_name.split(/\s+/).filter(w => w.length > 1 && !jdText.replace(/\S+@\S+/g, ' ').toLowerCase().includes(w.toLowerCase()));
    if (missing.length) P.push(`"contact_name" "${t.contact_name}" is not in the JD — copy the name exactly from the JD or leave it ""`);
  }
  if (t.cover_letter && /^\s*(dear|hello|hi)\b/i.test(t.cover_letter[0] || '')) P.push('cover_letter[0] starts with a greeting — the greeting is added automatically, start with the first sentence');
  if (Array.isArray(t.cover_letter) && /\b(kind|best|warm) regards\b|\byours (sincerely|faithfully)\b|\bsincerely,|met vriendelijke groet/i.test(t.cover_letter.join('\n'))) P.push('cover_letter contains a sign-off — the sign-off is added automatically, end with the last sentence');
  // Agency ads: the client's business must never be attributed to the agency
  const agencyAd = t.agency_posting === true || /\b(recruitmentbureau|recruitment agency|via [^.]{2,40} solliciteren)\b/i.test(jdText || '');
  if (agencyAd && str(t.company) && Array.isArray(t.cover_letter)) {
    const nm = t.company.replace(/\(.*?\)/g, '').trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const am = nm.length >= 3 && t.cover_letter.join('\n').replace(/[‘’]/g, "'").match(new RegExp(`\\b${nm} (?!is recruiting|recruits|is looking|is hiring|posted|advertis)[a-z]+(?:s|es|ed)\\b|\\b${nm}'s (?!vacanc|posting|advert|website|recruit)\\w+|\\b(?:at|for|with|join(?:ing)?) ${nm}\\b`, 'i'));
    if (am) P.push(`"${am[0]}" — ${t.company} is the recruitment agency, not the employer: never attribute the client's business, projects or team to it; write "your client", "the role" or "the team"`);
    else if (/\byour (?:commissioning |engineering |software |project |development )?team\b/i.test(t.cover_letter.join('\n'))) P.push(`cover letter says "your team" but ${t.company} is the recruitment agency — write "your client's team" or "the team"`);
  }
  if (t.employer_named != null && typeof t.employer_named !== 'boolean') P.push('"employer_named" must be true or false');
  // Past outputs mixed Dutch into English CVs/letters
  for (const [label, s] of [['summary', t.summary], ...((t.cover_letter || []).map((x, i) => [`cover_letter[${i}]`, x]))]) {
    const nl = (String(s || '').match(LANG_NL ? DUTCH_ANY_RE : DUTCH_RE) || []).length;
    if (!LANG_NL && nl >= 4) P.push(`${label} is (partly) in Dutch — everything must be in English`);
    if (LANG_NL && (nl < 4 || (String(s || '').match(/\b(the|and|with|for|my|your|that|from)\b/gi) || []).length >= 4)) P.push(`${label} is not (fully) in Dutch — everything must be in Dutch`);
  }
  if (EDU_DONE) (t.education || []).forEach((e, i) => { if (e && /\b(in progress|expected|ongoing|pursuing|current)\b/i.test(`${e.title} ${e.meta}`)) P.push(`education[${i}] "${e.meta}" — the degree is COMPLETED (candidate rules)`); });
  // Summary is CV-style: the employer is named in the cover letter, not here
  if (str(t.summary) && t.employer_named !== false && str(t.company)) {
    const full = t.company.replace(/\(.*?\)/g, '').trim(), acr = (t.company.match(/\(([A-Z0-9&]{2,})\)/) || [])[1], first = full.split(/\s+/)[0];
    if ((full.length >= 3 && t.summary.toLowerCase().includes(full.toLowerCase())) || (acr && new RegExp(`\\b${acr}\\b`).test(t.summary)) || (first && first.length >= 4 && new RegExp(`\\b${first.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(t.summary)))
      P.push(`"summary" names the employer ("${t.company}") — keep the summary CV-style; name the company in the cover letter`);
  }
  if (t.projects != null && !Array.isArray(t.projects)) P.push('"projects" must be an array');
  (t.projects || []).forEach((pr, i) => { if (!pr || !str(pr.name) || !str(pr.blurb)) P.push(`projects[${i}] needs name + blurb`); });

  // Text checks over everything that ends up on paper
  const ats = [t.cv_title, t.summary, ...(t.competencies || []), t.thesis && t.thesis.title, ...((t.thesis && t.thesis.bullets) || []),
    ...(t.experience || []).flatMap(j => [j && j.title, j && j.meta, ...((j && j.bullets) || [])]),
    ...(t.projects || []).flatMap(pr => [pr && pr.name, pr && pr.blurb]),
    ...(t.education || []).flatMap(e => [e && e.title, e && e.meta]), ...(t.cover_letter || [])].filter(Boolean).join('\n');
  const ph = ats.match(PLACEHOLDER_RE); if (ph) P.push(`placeholder text found ("${ph[0]}") — remove it, never guess a value`);
  // Your own banned wording (candidate-rules.yml)
  { const atsN = ats.replace(/[‘’]/g, "'"); for (const b of BANNED) { const m = atsN.match(b.re); if (m) P.push(`"${m[0]}" — ${b.msg}`); } }
  const clText = (t.cover_letter || []).join('\n');
  const clNorm = clText.replace(/[‘’]/g, "'");
  const oc = clNorm.match(OVERCLAIM_RE); if (oc) P.push(`cover letter overclaims ("${oc[0]}") — say what the candidate actually built or did, with its real timing and place, and let the reader draw the line`);
  if (Array.isArray(t.cover_letter) && PLAIN_OPENING_RE.test(String(t.cover_letter[0] || '').replace(/[‘’]/g, "'"))) P.push('cover_letter[0] opens with "I am applying / writing ..." — open with the employer\'s biggest need and the matching proof');
  if ((clNorm.match(AI_ASSIST_RE) || []).length > 1) P.push('cover letter mentions AI assistance more than once — say it once, briefly');
  if (clParas >= 3 && !(LANG_EL ? { test: (x) => /συζητησ|συνεντευξ|επικοινων|γνωριστ|μιλησ|συναντησ/i.test(x.normalize('NFD').replace(/\p{M}/gu, '')) } : LANG_NL ? /gesprek|kennis te maken|kennismak|spreken|praten|bellen|ontmoet|toe te lichten|toelicht/i : CLOSE_RE).test(String(t.cover_letter[t.cover_letter.length - 1] || ''))) P.push('cover letter does not close by asking for a conversation — end the last paragraph with a plain request to talk');
  if (RULES.languages_with_level === true && !LANG_NL && !LANG_EL) for (const l of LANG_LEVELS) if (/^(english|native)$/i.test(l.name) === false && new RegExp(`\\b${l.name}\\b`, 'i').test(clText) && !new RegExp(`\\b${l.name}\\s*\\(\\s*${l.level}`, 'i').test(clText)) P.push(`cover letter mentions ${l.name} without its level — write "${l.name} (${l.level})"`);
  const dm = ats.match(/\b(19|20)\d{2}\s*[–—-]\s*(present|current|now|heden)\b/i); if (dm) P.push(`"${dm[0]}" — never use Present/Current on any date`);
  const sm = ats.match(/\b(msc|master'?s?|electrical engineering)\b[^.\n]{0,40}\b(student|in progress|pursuing|ongoing)\b|\b(student|pursuing)\b[^.\n]{0,40}\b(msc|master|electrical engineering)\b|thesis in progress|alongside my studies|around my studies/i);
  if (sm && EDU_DONE) P.push(`"${sm[0]}" — the degree is COMPLETED; present the candidate as a graduate`);
  const om = ats.match(/\bcurrently\b[^.\n]{0,80}\b(thesis|msc)\b/i);
  if (om && EDU_DONE) P.push(`"${om[0]}" — the MSc thesis is finished; describe it in the past tense`);
  const am = ats.match(/\b(although i (lack|do not have|don'?t have)|despite (not having|my lack)|i (do not|don'?t) have (any )?experience|no (prior |previous )?experience (in|with)|lack of experience)\b/i);
  if (am) P.push(`apologetic wording ("${am[0]}") — bridge the gap positively (transferable skill or ramp-up evidence) instead`);
  const jm = [ats, t.notes || ''].join('\n').match(JUDGE_RE); if (jm) P.push(`judgmental wording ("${jm[0]}") — never score or recommend for/against`);

  if (LANG_NL) P.push(...dutchProblems(t));

  // Invented numbers: every number printed must exist in the sources or the JD
  const allowed = new Set(numCores([src.cv, src.digest, src.dossier, src.master, src.profile, jdText, JSON.stringify(src.cards || [])].join('\n')));
  const bad = [...new Set(numCores(ats))].filter(n => !allowed.has(n));
  if (bad.length) P.push(`numbers not found in any source file or the JD: ${bad.join(', ')} — remove them or use the exact source figure`);

  // Invented employers: every experience entry must name a real employer from cv.md
  const emp = employerTokens(src.cv);
  if (emp.size) (t.experience || []).forEach((j, i) => {
    const hay = `${(j && j.title) || ''} ${(j && j.meta) || ''}`.toLowerCase();
    if (![...emp].some(w => hay.includes(w))) P.push(`experience[${i}] "${j && j.title}" does not name an employer from cv.md — only use real roles`);
  });
  return P;
}

async function generateTailoring(jdText) {
  const src = readSources();
  if (src.cards.length) return generateFromDataset(jdText, src);
  const user =
    `=== CANDIDATE CV (cv.md) ===\n${src.cv}\n\n` +
    `=== CANDIDATE EXPERIENCE BANK (article-digest.md) ===\n${src.digest}\n\n` +
    (src.dossier ? `=== CANDIDATE TECHNICAL DOSSIER (career-dossier.md — file-grounded competencies, skill ratings, CV bullets, projects) ===\n${src.dossier}\n\n` : '') +
    (src.master ? `=== MASTER PROFILE (master-profile.md — thesis, internship, skills matrix, pre-verified bullet bank, integrity rules) ===\n${src.master}\n\n` : '') +
    `=== CANDIDATE PROFILE (config/profile.yml) ===\n${src.profile}\n\n` +
    (src.voice ? `=== VOICE SAMPLES (the candidate's own writing — copy the TONE only; never reuse their sentences or their job-specific facts, and never treat them as a source of facts about the candidate) ===\n${src.voice}\n\n` : '') +
    `=== JOB DESCRIPTION ===\n${jdText}\n\n` +
    (CANDIDATE_NOTE ? `=== CANDIDATE'S OWN REQUEST FOR THIS APPLICATION (an instruction from the candidate: follow it. It is NOT a source of new facts; use only facts from the sources above) ===\n${CANDIDATE_NOTE}\n\n` : '') +
    `Produce the tailoring JSON now. Remember: lead with the candidate's strongest edge for THIS job, match the register to the job level, and never invent anything.`;
  return runTailoring([{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content: user }], src, jdText);
}

async function generateFromDataset(jdText, src) {
  const selected = await selectEvidence(jdText, src.cards);
  for (const it of selected) process.stdout.write(`      - ${it.title} (${it.course})${it.why ? ` — ${it.why}` : ''}\n`);
  const user =
    `=== CANDIDATE CV (cv.md — the ONLY source for work experience, employers and dates) ===\n${src.cv}\n\n` +
    `=== CANDIDATE PROFILE (config/profile.yml) ===\n${src.profile}\n\n` +
    `=== SELECTED EVIDENCE (picked for THIS job from the candidate's whole study dataset, most relevant first) ===\n${evidenceBlock(selected)}\n\n` +
    `=== HONESTY NOTES (apply everywhere) ===\n${honestyBlock(src.cards, selected)}\n\n` +
    (src.voice ? `=== VOICE SAMPLES (the candidate's own writing — copy the TONE only; never reuse their sentences or their job-specific facts, and never treat them as a source of facts about the candidate) ===\n${src.voice}\n\n` : '') +
    `=== JOB DESCRIPTION ===\n${jdText}\n\n` +
    (CANDIDATE_NOTE ? `=== CANDIDATE'S OWN REQUEST FOR THIS APPLICATION (an instruction from the candidate: follow it. It is NOT a source of new facts; use only facts from the sources above) ===\n${CANDIDATE_NOTE}\n\n` : '') +
    `Produce the tailoring JSON now. Remember: lead with the candidate's strongest evidence for THIS job, match the register to the job level, and never invent anything.`;
  src.prompt = datasetPrompt();
  src.evidenceUsed = selected.map(it => ({ id: it.id, title: it.title, course: it.course, why: it.why || '' }));
  return runTailoring([{ role: 'system', content: src.prompt }, { role: 'user', content: user }], src, jdText);
}

async function runTailoring(messages, src, jdText) {
  if (messages[0] && messages[0].role === 'system') messages[0].content = langPrompt(messages[0].content);
  const env = loadEnv();
  process.stdout.write(`  · Calling DeepSeek (${env.DEEPSEEK_MODEL || 'deepseek-v4-pro'}) to analyze the JD and tailor...\n`);
  let { txt } = await callDeepSeek(messages);
  let t = parseJSON(txt);
  let problems = validateTailoring(t, src, jdText);
  for (let round = 1; problems.length && round <= 2; round++) {
    process.stdout.write(`  · Validator found ${problems.length} issue(s); asking DeepSeek to fix them (round ${round}/2)...\n` + problems.map(x => `      - ${x}\n`).join(''));
    messages.push({ role: 'assistant', content: txt },
      { role: 'user', content: `Your JSON breaks these hard rules:\n- ${problems.join('\n- ')}\n\nReturn the COMPLETE corrected JSON (same schema). Fix only these issues; keep everything else.` });
    ({ txt } = await callDeepSeek(messages));
    t = parseJSON(txt);
    problems = validateTailoring(t, src, jdText);
  }
  saveDebug(t);
  if (problems.length) {
    throw new Error(`tailoring rejected by validator (nothing rendered):\n  - ${problems.join('\n  - ')}\n  Raw JSON saved to output/.last-tailoring.json. ` +
      `If a number is real, make sure it is in cv.md, the profile or a dataset card (rebuild with build-dataset.mjs) and re-run.`);
  }
  if (src.evidenceUsed) t.evidence_used = src.evidenceUsed;
  t = await fitPages(t, src, jdText);
  return LANG_NL ? proofreadDutch(t, src, jdText) : t;
}
// ── Page fit: there is no one-page limit; the CV may use up to MAX_PAGES. Measure it in print layout and ask DeepSeek to trim only above that ──
let MAX_PAGES = 2;
// A4 minus generate-pdf.mjs's 0.6in margins = 7.07in x 10.49in = 679 x 1007 CSS px.
const PAGE_W = 679, PAGE_H = 1007;
async function measureCv(html) {
  let chromium;
  try { ({ chromium } = await import('playwright')); } catch { return 0; }
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: PAGE_W, height: PAGE_H } });
    await page.emulateMedia({ media: 'print' });
    await page.setContent(html, { waitUntil: 'load' });
    await page.evaluate(() => document.fonts.ready);
    // bottom of the content itself; scrollHeight can never be smaller than the viewport
    return (await page.evaluate(() => { const el = document.querySelector('.card') || document.body; return el.getBoundingClientRect().bottom + window.scrollY; })) / PAGE_H;
  } finally { await browser.close(); }
}

// Words in the parts of the CV that the trim may shorten (DeepSeek follows word budgets better than percentages).
const cvWords = (t) => [t.summary, ...(t.competencies || []), ...((t.thesis && t.thesis.bullets) || []),
  ...(t.experience || []).flatMap(j => (j && j.bullets) || []), ...(t.projects || []).flatMap(pr => [pr && pr.name, pr && pr.blurb])]
  .filter(Boolean).join(' ').split(/\s+/).filter(Boolean).length;

async function fitPages(t, src, jdText) {
  const c = loadProfileContact();
  let prev = null;
  for (let round = 1; round <= 3; round++) {
    let ratio;
    try { ratio = await measureCv(buildCV(t, c, DENSITIES[DENSITIES.length - 1])); } catch { return t; }
    if (!ratio || ratio <= MAX_PAGES) return t;
    // Much of the page is fixed structure (header, headings, job titles, education, tags), so height is
    // not proportional to words. Round 1 cuts proportionally (an under-cut); later rounds use the measured
    // height change per word from the previous round (secant step) to land just under MAX_PAGES pages.
    const words = cvWords(t);
    const slope = prev && prev.words > words && prev.ratio > ratio ? (prev.ratio - ratio) / (prev.words - words) : 0;
    const target = slope ? words - Math.ceil((ratio - MAX_PAGES * 0.97) / slope) : Math.floor(words * MAX_PAGES * 0.97 / ratio);
    const budget = Math.max(Math.floor(words * 0.6), target), cut = words - budget;
    prev = { words, ratio };
    process.stdout.write(`  · CV is ${ratio.toFixed(2)} pages (limit ${MAX_PAGES}); asking DeepSeek to cut ${words} -> ${budget} words (round ${round}/3)...\n`);
    const messages = [{ role: 'system', content: langPrompt(src.prompt || SYSTEM_PROMPT) }, { role: 'user', content:
      `=== JOB DESCRIPTION ===\n${jdText}\n\n=== CURRENT TAILORING JSON ===\n${JSON.stringify(t)}\n\n` +
      (CANDIDATE_NOTE ? `The candidate explicitly asked for this, so it must survive the cut: "${CANDIDATE_NOTE}"\n\n` : '') +
      (src.prompt
        ? `Cut by relevance to THIS job: the evidence that answers the JD's top requirements stays (shortened if needed); what answers no requirement goes first.\n\n`
        : `For a software / programming / AI / data / embedded / IT / networking role, keep at least one BSc coursework detail (rule 14), shortened if needed (e.g. in the BSc education meta).\n\n`) +
      `The rendered CV is ${ratio.toFixed(2)} A4 pages even in the most compact layout. It must fit on ${MAX_PAGES} pages. ` +
      `The CV text (summary + competencies + thesis/experience bullets + projects) is now ${words} words; it must be AT MOST ${budget} words ` +
      `(cut about ${cut} words, not much more: the last page should end up nearly full). Count carefully. Every role, project and bullet also costs ` +
      `fixed lines (title, dates). First cut what matters least for THIS job: weaker bullets, then less relevant projects or an older role that adds nothing ` +
      `for this job (keep at least 2 roles; never invent or merge roles). PROTECT the evidence that answers the JD's top needs (e.g. the most relevant ` +
      `project or measurement work) — shorten it rather than drop it. Keep every sentence natural and grammatical (keep articles; no telegraph ` +
      `style like "LLM writes narrative"): it is better to remove a weaker item than to compress every bullet; ` +
      `then tighten long bullets (one line each where possible). Keep the strongest evidence for the JD's top needs, keep every rule ` +
      `(thesis section with at least 1 bullet, real dates, no Bar Leader on technical CVs, 8-12 competencies, summary 2-3 sentences). ` +
      `Do NOT change cover_letter, gaps, notes, company, contact_name or team, and add nothing new. Return the COMPLETE JSON (same schema).` }];
    let next, problems;
    try {
      let { txt } = await callDeepSeek(messages);
      next = parseJSON(txt); problems = validateTailoring(next, src, jdText);
      if (problems.length) {  // one repair attempt for the trimmed version
        process.stdout.write(`  · Trimmed version broke: ${problems.join(' | ').slice(0, 200)}; asking for a fix...\n`);
        messages.push({ role: 'assistant', content: txt }, { role: 'user', content: `Your JSON breaks these hard rules:\n- ${problems.join('\n- ')}\n\nReturn the COMPLETE corrected JSON, still short enough for ${MAX_PAGES} pages.` });
        ({ txt } = await callDeepSeek(messages));
        next = parseJSON(txt); problems = validateTailoring(next, src, jdText);
      }
    } catch (e) { process.stdout.write(`  · Trim skipped (${e.message.slice(0, 80)}); keeping the current CV.\n`); return t; }
    if (problems.length) { process.stdout.write(`  · Trimmed version still breaks: ${problems.join(' | ').slice(0, 200)}; keeping the current CV.\n`); return t; }
    t = next; saveDebug(t);
  }
  return t;
}

// Last pass for Dutch documents: language only, no new content. Any problem -> keep the version that already passed.
async function proofreadDutch(t, src, jdText) {
  process.stdout.write('  · Proofreading the Dutch...\n');
  try {
    const { evidence_used, ...doc } = t;
    const { txt } = await callDeepSeek([{ role: 'system', content: 'You are a native Dutch copy editor. You get the JSON of a CV and letter in Dutch. Correct ONLY the language: grammar, spelling, verb tense, de/het, word order, unnatural or literally translated phrases, needless English. Work, thesis and project bullets start with a past-tense verb (Bouwde, Ontwierp, Repareerde, Loste ... op), never with a loose participle (Ontworpen en gebouwd een ...). Skills are in Dutch, except names of tools, languages and usual technical terms. "control systems" = regelsystemen. Use one form of address for the employer throughout (je/jullie or u). Do NOT add, remove, strengthen or weaken any fact, skill, number, date, name or level (Nederlands A2 stays A2), and keep every key, employer name, company, role, contact_name, notes and gaps exactly as they are. Return the COMPLETE JSON, same schema.' },
      { role: 'user', content: JSON.stringify(doc) }]);
    const next = parseJSON(txt), problems = validateTailoring(next, src, jdText);
    if (problems.length) { process.stdout.write(`  · Proofread version broke a rule (${problems[0].slice(0, 120)}); keeping the earlier text.\n`); return t; }
    if (evidence_used) next.evidence_used = evidence_used;
    saveDebug(next);
    return next;
  } catch (e) { process.stdout.write(`  · Proofreading skipped (${e.message.slice(0, 80)}).\n`); return t; }
}

function saveDebug(t) { try { fs.mkdirSync(p('output'), { recursive: true }); fs.writeFileSync(p('output', '.last-tailoring.json'), JSON.stringify(t, null, 2)); } catch {} }

// Fonts are embedded as data: URLs. Relative/file:// font paths never resolve when
// generate-pdf.mjs loads the page via setContent on Windows, so every PDF fell back to Arial.
const LATIN = 'U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD';
const LATIN_EXT = 'U+0100-02BA, U+02BD-02C5, U+02C7-02CC, U+02CE-02D7, U+02DD-02FF, U+1D00-1DBF, U+1E00-1E9F, U+1EF2-1EFF, U+2020, U+20A0-20AB, U+20AD-20C0, U+2113, U+2C60-2C7F, U+A720-A7FF';
function fontFace(family, file, weight, range) {
  try { return `@font-face { font-family:'${family}'; src:url(data:font/woff2;base64,${fs.readFileSync(p('fonts', file)).toString('base64')}) format('woff2'); font-weight:${weight}; font-display:block; unicode-range:${range}; }`; }
  catch { return ''; }
}
const FONT_FACES = [
  fontFace('Space Grotesk', 'space-grotesk-latin.woff2', '300 700', LATIN), fontFace('Space Grotesk', 'space-grotesk-latin-ext.woff2', '300 700', LATIN_EXT),
  fontFace('DM Sans', 'dm-sans-latin.woff2', '400 500', LATIN), fontFace('DM Sans', 'dm-sans-latin-ext.woff2', '400 500', LATIN_EXT),
].join('\n  ');
const BASE_CSS = `
  ${FONT_FACES}
  * { margin:0; padding:0; box-sizing:border-box; }
  body { font-family:'Space Grotesk',sans-serif; line-height:1.6; color:#2f3542; background:#f1f2f6; padding:40px 20px; }
  .card { max-width:800px; margin:0 auto; background:#fff; padding:50px; border-radius:12px; box-shadow:0 10px 25px rgba(0,0,0,.05); border-top:6px solid #2f3542; }
  .header { margin-bottom:26px; }
  h1 { font-size:30px; font-weight:700; letter-spacing:-.02em; margin-bottom:4px; }
  h2 { font-size:13px; font-weight:600; text-transform:uppercase; letter-spacing:.1em; color:#57606f; margin-bottom:12px; }
  .contact-row { display:flex; flex-wrap:wrap; gap:8px 15px; font-family:'DM Sans',sans-serif; font-size:11.5px; color:#747d8c; }
  .contact-row a { color:#747d8c; text-decoration:none; }
  .section { margin-bottom:22px; }
  h3 { font-size:13px; font-weight:700; text-transform:uppercase; letter-spacing:.08em; border-bottom:2px solid #f1f2f6; padding-bottom:6px; margin-bottom:12px; }
  .summary-text, p.body { font-family:'DM Sans',sans-serif; font-size:12px; line-height:1.7; }
  p.body { margin-bottom:14px; font-size:12.5px; }
  .tags-container { display:flex; flex-wrap:wrap; gap:8px; }
  .tag { font-family:'DM Sans',sans-serif; font-size:10.5px; font-weight:500; background:#f1f2f6; padding:4px 12px; border-radius:20px; border:1px solid #e1e2e6; }
  ul { padding-left:18px; list-style:disc outside; }
  li { font-family:'DM Sans',sans-serif; font-size:12px; margin-bottom:9px; break-inside:avoid; }
  li::marker { color:#ced4da; }
  .job-title { font-weight:700; font-size:13px; break-after:avoid; }
  .job-meta { font-size:11px; color:#a4b0be; margin-bottom:4px; break-after:avoid; }
  .job { break-inside:avoid; margin-bottom:6px; }
  h3, .header { break-after:avoid; }
  .greeting { font-weight:600; margin-bottom:14px; font-size:12.5px; }
  .meta { font-size:11.5px; color:#a4b0be; margin:18px 0 22px; }
  .signoff { margin-top:20px; font-size:12.5px; }
  .signoff .name { font-weight:700; }
  @media print { body { background:#fff; padding:0; } .card { box-shadow:none; padding:18px 0 0; max-width:100%; border-radius:0; } }
  /* Denser variants: render() uses these only to avoid a nearly empty second page or a third page */
  body.compact { line-height:1.45; }
  body.compact .header { margin-bottom:16px; }
  body.compact .section { margin-bottom:15px; }
  body.compact h3 { margin-bottom:8px; padding-bottom:4px; }
  body.compact li { margin-bottom:4px; }
  body.compact .summary-text { line-height:1.5; }
  body.compact .tags-container { gap:5px; }
  body.compact .tag { padding:2px 10px; }
  body.tight h1 { font-size:26px; }
  body.tight li, body.tight .summary-text { font-size:11px; }
  body.tight .job-title { font-size:12px; }
  body.tight .section { margin-bottom:12px; }
  body.tight .tag { font-size:10px; }
`;
const DENSITIES = ['', 'compact', 'compact tight'];

function cvTitle(t) {
  const x = (t.cv_title || '').trim();
  if (!x || NAME_RE.test(x) || /\bcv\b/i.test(x)) return t.role || '';
  return x;
}
function contactRow(c) {
  // print the address itself, not just "LinkedIn": readable on paper and by ATS parsers
  const liText = c.linkedinUrl.replace(/^https?:\/\/(www\.)?/, '').replace(/\/+$/, '');
  return `<div class="contact-row"><span>${esc(c.location)}</span><span>${esc(c.phone)}</span><span>${esc(c.email)}</span>${c.linkedinUrl ? `<a href="${esc(c.linkedinUrl)}">${esc(liText)}</a>` : ''}</div>`;
}
const thesisTitle = (s) => String(s || '').replace(/^\s*msc\s+thesis\s*[:—–-]\s*/i, '');
const jobBlock = (title, meta, bullets) =>
  `<div class="job"><p class="job-title">${esc(title)}</p><p class="job-meta">${esc(meta)}</p>${bullets && bullets.length ? `<ul>${bullets.map(b => `<li>${esc(b)}</li>`).join('')}</ul>` : ''}</div>`;
function isTechnical(t) { return t.role_type ? t.role_type === 'technical' : !!t.thesis_first; }
const EL_HEAD = { 'Professional Summary': 'Επαγγελματικό Προφίλ', 'MSc Thesis': 'Διπλωματική Εργασία (MSc)', 'Work Experience': 'Επαγγελματική Εμπειρία', 'Projects': 'Έργα', 'Skills &amp; Languages': 'Δεξιότητες &amp; Γλώσσες', 'Education': 'Εκπαίδευση' };
const NL_HEAD = { 'Professional Summary': 'Profiel', 'MSc Thesis': 'Masterscriptie', 'Work Experience': 'Werkervaring', 'Projects': 'Projecten', 'Skills &amp; Languages': 'Vaardigheden &amp; talen', 'Education': 'Opleiding' };
const H = (x) => (LANG_EL && EL_HEAD[x]) || (LANG_NL && NL_HEAD[x]) || x;
// Language names in Dutch / Greek CVs; the level in brackets is kept from profile.yml.
// profile.yml may also give its own lists: languages_nl / languages_el.
const NL_NAMES = { english: 'Engels', dutch: 'Nederlands', german: 'Duits', french: 'Frans', spanish: 'Spaans', italian: 'Italiaans', greek: 'Grieks', portuguese: 'Portugees', turkish: 'Turks', arabic: 'Arabisch', polish: 'Pools', chinese: 'Chinees' };
const EL_NAMES = { english: 'Αγγλικά', dutch: 'Ολλανδικά', german: 'Γερμανικά', french: 'Γαλλικά', spanish: 'Ισπανικά', italian: 'Ιταλικά', greek: 'Ελληνικά' };
const NL_WORDS = { fluent: 'vloeiend', native: 'moedertaal', learning: 'in ontwikkeling', basic: 'basis' };
const EL_WORDS = { fluent: 'άριστα', native: 'μητρική', learning: 'σε εκμάθηση', basic: 'βασικά' };
function translateLang(l, names, words) {
  const m = String(l).match(/^(\p{L}+)(.*)$/u); if (!m) return l;
  const nm = names[m[1].toLowerCase()] || m[1];
  return nm + m[2].replace(/\p{L}+/gu, w => words[w.toLowerCase()] || w);
}
function profileList(key) { try { const cfg = yaml.load(fs.readFileSync(p('config', 'profile.yml'), 'utf8')); return Array.isArray(cfg && cfg[key]) ? cfg[key] : null; } catch { return null; } }
function fixedChips(c) {
  if (LANG_NL) return [...(profileList('languages_nl') || c.languages.map(l => translateLang(l, NL_NAMES, NL_WORDS))), c.licence.replace(/^Driving Licence/, 'Rijbewijs')];
  if (!LANG_EL) return [...c.languages, c.licence];
  return [...(profileList('languages_el') || c.languages.map(l => translateLang(l, EL_NAMES, EL_WORDS))), c.licence.replace(/^Driving Licence/, 'Δίπλωμα οδήγησης')];
}
function buildCV(t, c, density = '') {
  if (isTechnical(t) && !COMPLETE) t = { ...t, experience: (t.experience || []).filter(j => !NONTECH_RE.test(`${j && j.title} ${j && j.meta}`)) };
  const exp = (t.experience || []).map(j => jobBlock(j.title, j.meta, j.bullets || [])).join('\n');
  const edu = (t.education || []).map(e => jobBlock(e.title, e.meta)).join('\n');
  // Languages + driving licence are FIXED (from profile.yml) on every CV; drop any LLM duplicates of them.
  const langWords = [...c.languages.map(l => l.split(/[\s(]/)[0].toLowerCase()), ...(LANG_NL ? Object.values(NL_NAMES).map(x => x.toLowerCase()) : [])];
  const comp = (t.competencies || []).filter(x => x && !/licen[cs]e|rijbewijs|f(ü|ue)hrerschein/i.test(x) && !langWords.some(w => w && new RegExp(`^${w}\\b`, 'i').test(x.trim())));
  const tags = [...comp].map(x => `<span class="tag">${esc(x)}</span>`).join('\n      ');
  const fixedTags = fixedChips(c).map(x => `<span class="tag">${esc(x)}</span>`).join('\n      ');
  const projItems = (t.projects || []).map(pr => `<li><strong>${esc(pr.name)}</strong> — ${esc(pr.blurb)}</li>`).join('');
  const th = t.thesis && t.thesis.title ? t.thesis : null;
  const thesisSection = th ? `\n  <div class="section"><h3>${H('MSc Thesis')}</h3>${jobBlock(thesisTitle(th.title), [THESIS_META, LANG_EL ? 'Ολοκληρώθηκε' : LANG_NL ? 'Afgerond' : 'Completed'].filter(Boolean).join(' · '), th.bullets || [])}</div>` : '';
  const projSection = projItems ? `\n  <div class="section"><h3>${H('Projects')}</h3><ul>${projItems}</ul></div>` : '';
  return `<!DOCTYPE html><html lang="${LANG_EL ? 'el' : LANG_NL ? 'nl' : 'en'}"><head><meta charset="UTF-8"><title>${esc(c.name)} — CV</title><style>${BASE_CSS}</style></head><body class="${density}">
<div class="card">
  <div class="header"><h1>${esc(c.name)}</h1><h2>${esc(cvTitle(t))}</h2>${contactRow(c)}</div>
  <div class="section"><h3>${H('Professional Summary')}</h3><div class="summary-text">${esc(t.summary)}</div></div>
${t.thesis_first ? thesisSection : ''}
  <div class="section"><h3>${H('Work Experience')}</h3>${exp}</div>${t.thesis_first ? '' : thesisSection}${projSection}
  <div class="section"><h3>${H('Skills &amp; Languages')}</h3><div class="tags-container">${tags}</div><div class="tags-container" style="margin-top:6px">${fixedTags}</div></div>
  <div class="section"><h3>${H('Education')}</h3>${edu}</div>
</div></body></html>`;
}
function buildCL(t, c) {
  const paras = (t.cover_letter || []).map(x => `<p class="body">${esc(x)}</p>`).join('\n  ');
  const contact = (t.contact_name || '').trim(), org = [t.team, t.company].map(x => (x || '').trim()).filter(Boolean).join(' — ');
  // Unnamed employer ("an automation firm in Apeldoorn"): no fake "Dear <description> team".
  const named = t.employer_named !== false;
  const recipient = LANG_NL ? (contact ? `Aan ${contact}${named ? `, ${org}` : ''}` : named ? `Aan het team van ${org}` : 'Aan het selectieteam') : contact ? `To ${contact}${named ? `, ${org}` : ''}` : named ? `To the ${org} team` : 'To the hiring team';
  const greeting = LANG_EL ? (contact ? `Αξιότιμε/η κ. ${contact},` : 'Αξιότιμε κύριε / Αξιότιμη κυρία,') : LANG_NL ? (contact ? `Beste ${contact},` : named ? `Beste team van ${(t.company || '').trim()},` : 'Beste lezer,') : contact ? `Dear ${contact},` : named ? `Dear ${(t.company || '').trim()} team,` : 'Dear Hiring Manager,';
  return `<!DOCTYPE html><html lang="${LANG_NL ? 'nl' : 'en'}"><head><meta charset="UTF-8"><title>${esc(c.name)} — ${LANG_NL ? 'Motivatiebrief' : 'Cover Letter'}</title><style>${BASE_CSS} body{font-family:'DM Sans',sans-serif;}</style></head><body>
<div class="card">
  <div class="header"><h1>${esc(c.name)}</h1><h2>${esc(cvTitle(t))}</h2>${contactRow(c)}</div>
  <div class="meta">${LANG_EL ? '' : `${esc(recipient)} &middot; `}${esc(c.location)} &middot; ${today()}</div>
  <p class="greeting">${esc(greeting)}</p>
  ${paras}
  <div class="signoff">${LANG_EL ? 'Με εκτίμηση,' : LANG_NL ? 'Met vriendelijke groet,' : 'Kind regards,'}<br><span class="name">${esc(c.name)}</span><br>${esc(c.phone)} &middot; ${esc(c.email)}</div>
</div></body></html>`;
}
function gapsMd(t) {
  const g = Array.isArray(t.gaps) ? t.gaps.filter(x => x && x.requirement) : [];
  if (!g.length) return '';
  return '\n## Stretch points (interview prep — not on the CV)\n| JD asks for | Tier | How the CV/letter bridges it |\n|---|---|---|\n' +
    g.map(x => `| ${String(x.requirement).replace(/\|/g, '/')} | ${x.tier || ''} | ${String(x.how_addressed || '').replace(/\|/g, '/')} |`).join('\n') + '\n';
}
function evidenceMd(t) {
  const e = Array.isArray(t.evidence_used) ? t.evidence_used : [];
  if (!e.length) return '';
  return '\n## Evidence picked for this job (from dataset/cards)\n' + e.map((x, i) => `${i + 1}. ${x.title} — ${x.course}${x.why ? ` (${x.why})` : ''}`).join('\n') + '\n';
}
function nextReportNum() {
  let max = 0;
  for (const f of fs.readdirSync(p('reports'))) { const m = f.match(/^(\d{3})-/); if (m) max = Math.max(max, parseInt(m[1], 10)); }
  return String(max + 1).padStart(3, '0');
}
// Returns the PDF page count, or 0 if no PDF could be made.
function renderPdf(htmlPath, pdfPath) {
  try {
    const out = execFileSync('node', [p('generate-pdf.mjs'), htmlPath, pdfPath, '--format=a4'], { stdio: 'pipe', encoding: 'utf8' });
    const m = out.match(/Pages:\s*(\d+)/); return m ? Math.max(1, parseInt(m[1], 10)) : 1;
  } catch { console.warn(`  ⚠ PDF skipped (${pdfPath.split('/').pop()}): Playwright not available here. HTML is ready; render on your machine.`); return 0; }
}
// Folder per company + role, so two roles at one employer don't overwrite each other.
function outputSlug(t) {
  const company = slugify(t.company_slug || '') || slugify(t.company);
  const role = shortSlug(t.role || '');
  return role && !company.includes(role) ? `${company}-${role}` : company;
}
// Posting URL: an explicit "URL:" line anywhere, else the first link in the JD's first lines.
function jdUrl(jdText) {
  const s = String(jdText || '');
  const m = s.match(/^\s*\**\s*(?:url|link|source)\s*\**\s*:\s*\**\s*(https?:\/\/\S+)/im) || s.split('\n').slice(0, 5).join('\n').match(/https?:\/\/[^\s)>\]]+/);
  return m ? (m[1] || m[0]).replace(/[.,;*]+$/, '') : '';
}

function render(t, { dry = false, dryDir = '_selftest', jdText = '' } = {}) {
  const c = loadProfileContact();
  for (const k of ['company', 'role', 'summary']) if (!t[k]) throw new Error(`tailoring missing "${k}"`);
  const slug = dry ? dryDir : outputSlug(t);
  if (!slug) throw new Error('could not derive a folder name from company');
  const date = today(), num = nextReportNum();
  const makeCL = !!(t.cover_letter && t.cover_letter.length);
  const dir = p('output', slug);
  fs.mkdirSync(dir, { recursive: true });
  const cvWork = path.join(dir, '_cv.html'), cvPdf = path.join(dir, `${FILE_NAME}-CV.pdf`);
  // No one-page limit. Normal (most readable) layout first. If that spills onto a second page,
  // try "compact" once: when it pulls the CV back onto one clean page the spill was only a few
  // lines, so that beats a nearly empty page 2. Otherwise keep the normal layout over two pages.
  // Only above MAX_PAGES do the denser layouts get used to save a page.
  const tryLayout = (d) => { fs.writeFileSync(cvWork, buildCV(t, c, d)); const k = renderPdf(cvWork, cvPdf); if (dry) console.log(`  · layout ${d || 'normal'}: ${k} page(s)`); return k; };
  let cvPages = tryLayout(DENSITIES[0]);
  if (cvPages === 2) { const compact = tryLayout(DENSITIES[1]); cvPages = compact === 1 ? 1 : tryLayout(DENSITIES[0]); }
  if (cvPages > MAX_PAGES) {
    for (const d of DENSITIES.slice(1)) { cvPages = tryLayout(d); if (cvPages <= MAX_PAGES) break; }
    if (cvPages > MAX_PAGES) console.warn(`  ⚠ CV is ${cvPages} pages even in the densest layout (limit ${MAX_PAGES}).`);
  }
  const cvOk = cvPages > 0;
  if (cvOk) { try { fs.unlinkSync(cvWork); } catch {} } else { try { fs.renameSync(cvWork, path.join(dir, `${FILE_NAME}-CV.html`)); } catch {} }
  let clOk = false;
  if (makeCL) {
    const clWork = path.join(dir, '_cl.html');
    fs.writeFileSync(clWork, buildCL(t, c));
    clOk = renderPdf(clWork, path.join(dir, `${FILE_NAME}-Cover-Letter.pdf`)) > 0;
    if (clOk) { try { fs.unlinkSync(clWork); } catch {} } else { try { fs.renameSync(clWork, path.join(dir, `${FILE_NAME}-Cover-Letter.html`)); } catch {} }
  }
  const pdfEmoji = cvOk ? '✅' : '❌';
  if (dry) { console.log(`\n✅ dry render: output/${slug}/ (CV ${cvOk ? `pdf, ${cvPages} page(s)` : 'html'}, letter ${clOk ? 'pdf' : 'html'})`); return; }
  const url = jdUrl(jdText);
  fs.writeFileSync(p('reports', `${num}-${slug}-${date}.md`),
    `# ${t.company} — ${t.role}\n\n**Provider:** tailor.mjs + DeepSeek\n**Date:** ${date}\n**Archetype:** ${t.archetype || 'n/a'}\n**URL:** ${url || 'n/a (pasted JD)'}\n**PDF:** ${pdfEmoji}\n\n## Tailoring note\n${t.notes || 'CV + cover letter tailored to this job.'}\n${gapsMd(t)}${evidenceMd(t)}\n## Machine Summary\n\`\`\`yaml\ncompany: ${t.company}\nrole: ${t.role}\ndate: ${date}\narchetype: ${t.archetype || 'n/a'}\nstatus: Evaluated\ncover_letter: ${makeCL}\n\`\`\`\n`);
  const tsvDir = p('batch', 'tracker-additions'); fs.mkdirSync(tsvDir, { recursive: true });
  // "|" would split the markdown table in applications.md (job titles like "Project Engineer | Electrical")
  const cell = (s) => String(s || '').replace(/\s*\|\s*/g, ' / ').replace(/\t|\n/g, ' ').trim();
  const note = cell(t.notes || `${t.archetype || ''} role.`).slice(0, 120);
  fs.writeFileSync(path.join(tsvDir, `${num}-${slug}.tsv`),
    [num, date, cell(t.company), cell(t.role), 'Evaluated', 'N/A', pdfEmoji, `[${num}](reports/${num}-${slug}-${date}.md)`, note].join('\t') + '\n');
  let merged = false;
  try { execFileSync('node', [p('merge-tracker.mjs')], { stdio: 'pipe' }); merged = true; } catch { console.warn('  ⚠ merge-tracker failed; TSV left for manual merge.'); }
  console.log(`\n✅ ${t.company} — ${t.role}  (CV + materials ready)`);
  console.log(`   Folder: output/${slug}/`);
  console.log(`   CV:     output/${slug}/${FILE_NAME}-CV.${cvOk ? `pdf (${cvPages} page${cvPages > 1 ? 's' : ''})` : 'html'}`);
  console.log(makeCL ? `   Letter: output/${slug}/${FILE_NAME}-Cover-Letter.${clOk ? 'pdf' : 'html'}` : `   Letter: (none provided)`);
  console.log(`   Report: reports/${num}-${slug}-${date}.md\n   Tracker:${merged ? ' updated' : ' TSV written'}`);
  if (t.notes) console.log(`   Note:   ${t.notes}`);
}

// Optional per-application request from the candidate, e.g. --note "mention my BSc networks coursework".
let CANDIDATE_NOTE = '';
async function main() {
  const args = process.argv.slice(2);
  const ni = args.indexOf('--note');
  if (ni >= 0) { CANDIDATE_NOTE = String(args[ni + 1] || '').trim(); args.splice(ni, 2); }
  const gi = args.indexOf('--greek'); if (gi >= 0) { LANG_EL = true; args.splice(gi, 1); }
  for (const [flag, nl] of [['--dutch', true], ['--english', false]]) { const i = args.indexOf(flag); if (i >= 0) { LANG_NL = nl; LANG_FORCED = true; args.splice(i, 1); } }
  const ci = args.indexOf('--complete'); if (ci >= 0) { COMPLETE = true; MAX_PAGES = 3; args.splice(ci, 1); }
  const li = args.indexOf('--legacy');
  if (li >= 0) { FORCE_LEGACY = true; args.splice(li, 1); }
  // --dry: full run, but the PDFs go to output/_dry-test/ and no report or tracker row is written
  const di = args.indexOf('--dry');
  const DRY = di >= 0; if (DRY) args.splice(di, 1);
  // --evidence-only <jd>: show which dataset items this job would get, without writing a CV
  if (args[0] === '--evidence-only') {
    const src = readSources();
    if (!src.cards.length) { console.log('No evidence cards yet (run build-dataset.mjs).'); return; }
    const sel = await selectEvidence(fs.readFileSync(args[1], 'utf8'), src.cards);
    sel.forEach((it, i) => console.log(`  ${String(i + 1).padStart(2)}. ${it.title} — ${it.course}${it.why ? `\n      ${it.why}` : ''}`));
    return;
  }
  if (args[0] === '--test-deepseek') {
    try { const { model } = await callDeepSeek([{ role: 'user', content: 'Reply with the single word OK.' }], { json: false, timeoutMs: 30000, tries: 1 });
      console.log(`✅ DeepSeek reachable, key + model (${model}) valid.`); }
    catch (e) { console.log(`❌ ${e.message}`); process.exit(1); }
    return;
  }
  if (args[0] === '--selftest') {
    let src;
    try { src = readSources(); } catch { src = { cv: fs.readFileSync(p('examples', 'cv-finder-example.md'), 'utf8'), digest: '', dossier: '', master: '', profile: '', voice: '', cards: [] }; }
    const stCv = src.cv;
    const stEmp = (stCv.match(/^\*\*(.+?)\*\*\s*$/m) || [])[1] || 'Example Bar | Example Bar';
    const good = { company: 'Selftest', company_slug: 'selftest', role: 'Test Role', archetype: 'Test', cv_title: 'Bar Staff',
      summary: 'Reliable hospitality team member used to busy service.', experience: [{ title: stEmp.replace(' | ', ' — '), meta: '2024 – 2025', bullets: ['Led hospitality operations in a fast-paced environment.'] }],
      competencies: ['Customer Service', 'Teamwork', 'Cash handling', 'Reliability'], cover_letter: ['p1', 'p2', 'I would welcome a conversation.'],
      thesis: { title: 'Signal-processing pipeline for wearable sensor data', bullets: ['Designed and built a Python pipeline that cleans and analyses sensor recordings.'] }, thesis_first: false, role_type: 'non_technical',
      projects: [], education: [{ title: 'MSc Electrical Engineering — Example University', meta: 'Coursework passed' }], notes: '' };
    const bad = { ...good, cv_title: 'Candidate CV', experience: [{ title: 'Robotics Engineer — Tesla', meta: '2024 – Present', bullets: ['Managed 200+ workstations [ADD: confirm].'] }],
      cover_letter: ['only one'], notes: 'Low fit, I recommend against applying.' };
    const g = validateTailoring(good, src, ''), b = validateTailoring(bad, src, '');
    console.log(g.length ? `❌ good sample rejected:\n  - ${g.join('\n  - ')}` : '✅ validator accepts a clean tailoring');
    console.log(b.length >= 6 ? `✅ validator rejects a bad tailoring (${b.length} issues):\n  - ${b.join('\n  - ')}` : `❌ validator missed issues: ${b.join(' | ')}`);
    render(good, { dry: true });
    console.log('\n(self-test rendered to output/_selftest/ only — no report, no tracker row)');
    if (g.length || b.length < 6) process.exit(1);
    return;
  }
  if (args[0] === '--draft') {
    // Full DeepSeek run, but rendered into output/_preview/ only: no report, no tracker row.
    if (!args[1] || !fs.existsSync(args[1])) { console.error('Usage: node tailor.mjs --draft <jd-file>'); process.exit(1); }
    render(await generateTailoring(fs.readFileSync(args[1], 'utf8')), { dry: true, dryDir: '_preview' });
    console.log('   Tailoring JSON: output/.last-tailoring.json');
    return;
  }
  if (args[0] === '--preview') {
    // Re-render a saved tailoring JSON into output/_preview/ only: no API call, no report, no tracker row.
    if (!args[1]) { console.error('Usage: node tailor.mjs --preview <tailoring.json> [jd-file]'); process.exit(1); }
    const t = parseJSON(fs.readFileSync(args[1], 'utf8'));
    const problems = validateTailoring(t, readSources(), args[2] ? fs.readFileSync(args[2], 'utf8') : '');
    console.log(problems.length ? `  ⚠ validator would flag:\n  - ${problems.join('\n  - ')}` : '  ✓ passes the validator');
    const c = loadProfileContact();
    for (const d of DENSITIES) console.log(`  · measured height (${d || 'normal'}): ${Math.round((await measureCv(buildCV(t, c, d))) * 100)}% of a page`);
    render(t, { dry: true, dryDir: '_preview' });
    return;
  }
  if (args.length === 0) { console.error('Usage: node tailor.mjs <jd-file> [tailoring.json] [--note "request"] [--dutch|--english] [--dry] [--legacy] | --evidence-only <jd-file> | --draft <jd-file> | --preview <tailoring.json> | --selftest | --test-deepseek'); process.exit(1); }
  const jdPath = args[0];
  if (!fs.existsSync(jdPath)) throw new Error(`JD file not found: ${jdPath} (save the pasted JD to jds/{company-slug}.md first)`);
  const jdText = fs.readFileSync(jdPath, 'utf8');
  if (!LANG_FORCED && !LANG_EL) { const why = adWantsDutch(jdText); if (why) { LANG_NL = true; console.log(`  · Writing the CV and letter in Dutch (${why}).`); } }
  if (jdText.trim().length < 200) throw new Error(`JD file ${jdPath} is only ${jdText.trim().length} characters — paste the full job description text, not just a title or URL.`);
  let t;
  if (args[1]) {
    t = parseJSON(fs.readFileSync(args[1], 'utf8'));
    const problems = validateTailoring(t, readSources(), jdText);
    if (problems.length) throw new Error(`tailoring JSON rejected by validator:\n  - ${problems.join('\n  - ')}`);
  } else t = await generateTailoring(jdText);
  render(t, DRY ? { jdText, dry: true, dryDir: '_dry-test' } : { jdText });
}
main().catch(e => { console.error('❌ tailor.mjs error:', e.message); process.exit(1); });
