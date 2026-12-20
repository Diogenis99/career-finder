# Setting up Career Finder

You need Node.js 18 or newer, a [DeepSeek API key](https://platform.deepseek.com/), and optionally Python 3 (for reading .docx/.pdf/.pptx files in your study folders).

## 1. Install

```bash
npm install
npx playwright install chromium
```

## 2. Your key

Copy `.env.example` to `.env` and add:

```
DEEPSEEK_API_KEY=sk-...
DEEPSEEK_MODEL=deepseek-v4-pro
SELECT_MODEL=deepseek-flash
```

`.env` is gitignored. Never commit it. Check the key with `node tailor.mjs --test-deepseek`.

## 3. Your personal files (all gitignored)

| File | Start from | What it is |
|---|---|---|
| `cv.md` | `examples/cv-finder-example.md` | Your real CV. Work experience lines are `**Title \| Employer**` followed by a date line; the validator only accepts employers listed here. |
| `config/profile.yml` | `config/profile.example.yml` | Name, email, phone, location, LinkedIn, `languages` with levels (e.g. `German (B1)`), driving licence. |
| `config/candidate-rules.yml` | `config/candidate-rules.example.yml` | Rules true only for you: thesis wording, jobs to leave off technical CVs, banned words. |
| `dataset/config.json` | `dataset/config.example.json` | The folders that become evidence cards. |
| `config/job-search.yml` | `config/job-search.example.yml` | Optional: filters and company feeds for `find-jobs.mjs`. |
| `writing-samples/*.md` | — | Optional: two or three letters you wrote yourself. The tone is copied, never the content. |

## 4. Build your evidence dataset

```bash
node build-dataset.mjs --list     # what would be read (no API call)
node build-dataset.mjs            # writes dataset/cards/*.json and dataset/INDEX.md
```

Read `dataset/INDEX.md` and fix anything wrong in the cards. Only folders that changed are sent again next time. No cards yet? Then `tailor.mjs` uses `cv.md`, `article-digest.md` and `master-profile.md` instead.

## 5. Make a CV

```bash
node tailor.mjs --selftest                    # offline mechanical check
node tailor.mjs --evidence-only jds/job.md    # which evidence this job would get
node tailor.mjs --dry jds/job.md              # full run into output/_dry-test/
node tailor.mjs jds/job.md                    # the real one: PDFs, report, tracker row
```

On Windows you can double-click `launch-career-ops.bat` instead: paste a job link (or copy the ad text) and it does the rest.

## 6. With an AI assistant

Open the folder in Claude Code, Gemini CLI or another agent. `CLAUDE.md` / `AGENTS.md` / `GEMINI.md` tell it to: save a pasted job ad, run `tailor.mjs`, never score jobs, and never press Submit until you type `send`.
