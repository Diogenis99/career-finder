# Career Finder

**An AI job-search pipeline that writes a tailored CV and cover letter for every job, picking evidence from your own study and project folders.**

Career Finder is a fork of [career-ops](https://github.com/santifer/career-ops) by Santiago Fernández de Valderrama (MIT licence). career-ops is a Claude Code based system for tracking job applications, scanning job portals and generating CVs. Career Finder keeps that base and changes how the CV is made, who decides which jobs to apply for, and how applications are sent.

> Original project: https://github.com/santifer/career-ops. "career-ops" is the original author's name and brand; this fork uses its own name, as the [trademark policy](TRADEMARK.md) asks.

---

## What is different from career-ops

| | career-ops | Career Finder |
|---|---|---|
| **CV writing** | The chat agent writes the CV from a CV file and a summary of your proof points. | `tailor.mjs` does it, using the DeepSeek API. It runs as a fixed script: it calls DeepSeek, checks the result and renders the PDF. |
| **Where the facts come from** | Hand-written summaries. | **Your whole study history as a dataset.** `build-dataset.mjs` reads every course and project folder (code, notebooks, reports, archives) and writes one *evidence card* per folder. For each job, a cheap model picks the 8–14 items that best answer *that* advert. |
| **Job choice** | Scores each job A–F and may advise against applying. | **Non-judgmental.** You choose the jobs. It never scores, ranks or says "low fit". It just makes the best CV and letter it can. |
| **Honesty checks** | Prompt rules. | A **validator** that rejects any CV with an invented number, an employer not in your CV, a "Present" date, stock phrases or placeholder text. It also checks your own banned wording. If the check fails, nothing is rendered. |
| **Languages** | English. | English, plus **Dutch** CVs and letters automatically when the ad is in Dutch or asks for Dutch (with a Dutch copy-edit pass). Greek with `--greek`. |
| **Applying** | You apply manually. | The agent can fill in an application in the browser, but it **stops before Submit** until you type `send`. |
| **Job finding** | Portal scanner. | Also `find-jobs.mjs`: junior roles from verified company job feeds (Greenhouse, Lever, Ashby, Recruitee, SmartRecruiters, Workable). It shows what each ad matched on, never a score. |
| **Windows** | Command line. | Double-click launchers: `launch-career-ops.bat` (paste a link and get a CV), `find-jobs.bat`, `build-dataset.bat`. |

## How a CV is made

```
job ad (link or text)
   │  make-cv.mjs      saves it to jds/
   ▼
tailor.mjs
   1. pick evidence     cheap model chooses 8-14 items from dataset/cards for THIS ad
   2. write             DeepSeek writes the CV + letter from cv.md, profile, your rules, the picked items
   3. validate          rejects invented numbers/employers, wrong dates, stock phrases, your banned words
   4. (Dutch ad)        Dutch copy-edit pass
   5. render            HTML → PDF (Playwright), fitted to 1-2 A4 pages
   ▼
output/{company}/{First-Last}-CV.pdf  +  -Cover-Letter.pdf  +  a tracker row
```

## Quick start

See **[SETUP.md](SETUP.md)** for the full steps. The short version:

```bash
npm install
npx playwright install chromium
cp .env.example .env                                   # add DEEPSEEK_API_KEY
cp config/profile.example.yml config/profile.yml       # your name, contact, languages
cp examples/cv-finder-example.md cv.md                 # then replace it with your CV
cp config/candidate-rules.example.yml config/candidate-rules.yml
node tailor.mjs --selftest                             # offline check, no API call
node tailor.mjs jds/some-job.md                        # a real CV + letter
```

## Your data stays on your computer

All personal files are in `.gitignore`: your CV, profile, personal rules, dataset, job ads, outputs, tracker and interview notes. The repository contains only the code and fictional example files. Check `git status` before every commit.

## Credits and licence

- Original system: **career-ops** by Santiago Fernández de Valderrama ([santifer.io](https://santifer.io)). Its own README is kept in [docs/upstream/](docs/upstream/README.career-ops.md).
- Career Finder changes and additions: the dataset pipeline, `tailor.mjs`, the validator, the Dutch/Greek modes, `find-jobs.mjs`, `make-cv.mjs` and the Windows launchers.
- Licence: [MIT](LICENSE), the same as the original. The original copyright notice is kept.
