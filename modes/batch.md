# Mode: batch — sequential `tailor.mjs` runs

> **⛔ CANONICAL for Career Finder.** No scoring, no thresholds, no
> skipping. Every pending JD gets a CV + cover letter.
>
> For EACH pending item (the JDs/URLs the user lists, or `data/pipeline.md`), one at a time (never in parallel):
> 1. Get the JD text (URL → fetch the page text; `local:jds/x.md` → already saved).
> 2. Save it verbatim to `jds/{company-slug}.md` with a shell command.
> 3. Run `node tailor.mjs jds/{company-slug}.md`.
> 4. Mark the item done in `data/pipeline.md` (move it to the processed list).
>
> If one run errors, show the error verbatim, leave that item pending, and continue
> with the next. At the end, list every `output/{company-slug}/` folder created.
> Never submit an application for the user.
>
> (Upstream legacy instructions removed 2026-10-20; copy in `.rigidity-backup/modes/`.)
