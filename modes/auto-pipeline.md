# Mode: auto-pipeline — handled by `tailor.mjs`

> **⛔ CANONICAL for Career Finder.** This mode does NOT score, grade or
> evaluate jobs, and the agent does NOT build CVs by hand.
>
> When a JD (text or URL) is pasted:
> 1. Save the JD text verbatim to `jds/{company-slug}.md` with a shell command.
> 2. Run `node tailor.mjs jds/{company-slug}.md`.
> 3. Report the output paths it prints (`output/{company-slug}/`).
>
> `tailor.mjs` reads cv.md, article-digest.md, career-dossier.md and
> config/profile.yml itself, calls DeepSeek, validates the result, renders the CV +
> cover letter PDFs, writes the report and updates the tracker (score `N/A`).
>
> If it errors: show the error verbatim and stop — never fall back to building the
> CV another way. Never submit an application for the user.
>
> (The upstream legacy instructions for this mode were removed on 2026-10-20 so
> they cannot be followed by mistake. A copy is in `.rigidity-backup/modes/`.)
