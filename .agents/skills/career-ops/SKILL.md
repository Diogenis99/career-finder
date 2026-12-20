---
name: career-ops
description: Job application assistant -- paste a JD to get a tailored CV + cover letter (tailor.mjs), scan portals, track applications
arguments: mode # Claude Code specific
user-invocable: true
argument-hint: "[scan | deep | pdf | oferta | ofertas | apply | batch | tracker | pipeline | contacto | training | project | interview-prep | update]"
license: MIT
---

# career-ops -- Router

> **CANONICAL CV PATH (Career Finder):** Tailored CVs and cover letters are produced by
> the deterministic script `tailor.mjs`, NOT by hand. When a JD is pasted
> (auto-pipeline / pdf), run the DeepSeek-powered script:
> `node tailor.mjs jds/{slug}.md` (it calls DeepSeek to analyze + tailor; rules in
> the header comment of `tailor.mjs` and `modes/_profile.md`). Do NOT build CV HTML
> by hand, do NOT use the `{{PROJECTS}}/{{COMPETENCIES}}/{{CERTIFICATIONS}}`
> placeholders described in the legacy `pdf` mode, and NEVER edit
> `config/profile.yml` or `modes/_profile.md`. NON-JUDGMENTAL: never score, rate
> or recommend for/against any job. AGENTS.md PROJECT OVERRIDE wins over this file.

## Mode Routing

Determine the mode from `$mode`:

| Input | Mode |
|-------|------|
| (empty / no args) | `discovery` -- Show command menu |
| JD text or URL (no sub-command) | **`auto-pipeline`** |
| `oferta` | `oferta` |
| `ofertas` | `ofertas` |
| `contacto` | `contacto` |
| `deep` | `deep` |
| `interview-prep` | `interview-prep` |
| `pdf` | `pdf` |
| `training` | `training` |
| `project` | `project` |
| `tracker` | `tracker` |
| `pipeline` | `pipeline` |
| `apply` | `apply` |
| `scan` | `scan` |
| `batch` | `batch` |
| `patterns` | `patterns` |
| `followup` | `followup` |
| `update` | `update` |

**Auto-pipeline detection:** If `$mode` is not a known sub-command AND contains JD text (keywords: "responsibilities", "requirements", "qualifications", "about the role", "we're looking for", company name + role) or a URL to a JD, execute `auto-pipeline`.

If `$mode` is not a sub-command AND doesn't look like a JD, show discovery.

---

## Discovery Mode (no arguments)

Show this menu:

```
career-ops -- Command Center

Available commands:
  /career-ops {JD}      → Tailored CV + cover letter via tailor.mjs (paste text or URL)
  /career-ops pipeline  → Process pending URLs from inbox (data/pipeline.md)
  /career-ops oferta    → Same as pasting a JD (tailor.mjs, no scoring)
  /career-ops ofertas   → Side-by-side facts for several offers (no ranking)
  /career-ops contacto  → LinkedIn power move: find contacts + draft message
  /career-ops deep      → Deep research prompt about company
  /career-ops interview-prep → Generate company-specific interview prep doc
  /career-ops pdf       → PDF only, ATS-optimized CV
  /career-ops training  → Evaluate course/cert against North Star
  /career-ops project   → Evaluate portfolio project idea
  /career-ops tracker   → Application status overview
  /career-ops apply     → Live application assistant (reads form + generates answers)
  /career-ops scan      → Scan portals and discover new offers
  /career-ops batch     → Run tailor.mjs for several JDs, one at a time
  /career-ops patterns  → Analyze rejection patterns and improve targeting
  /career-ops followup  → Follow-up cadence tracker: flag overdue, generate drafts
  /career-ops update    → ONLY when explicitly asked (protected files are kept)

Inbox: add URLs to data/pipeline.md → /career-ops pipeline
Or paste a JD directly → node tailor.mjs jds/{slug}.md
```

---

## Context Loading by Mode

After determining the mode, load the necessary files before executing:

### Modes that require `_shared.md` + their mode file:
Read `modes/_shared.md` + `modes/{mode}.md`

Applies to: `auto-pipeline`, `oferta`, `ofertas`, `pdf`, `contacto`, `apply`, `pipelin