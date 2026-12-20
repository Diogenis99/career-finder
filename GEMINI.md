@./AGENTS.md
<!-- Add anything Gemini specific that other agents don't need -->

## ⛔ SETUP (read first)

If `cv.md` and `config/profile.yml` exist, setup is complete: NEVER run onboarding and
NEVER overwrite those files. If they are missing, point the user to SETUP.md.

You do NOT need to read them anyway: `tailor.mjs` reads cv.md, profile.yml and the
study dataset (`dataset/cards`, picked per job by relevance) itself and calls DeepSeek.
Just save the JD and run the script.

## How to handle a pasted Job Description (MANDATORY)

The user CHOOSES which jobs to apply to. ANY JD the user pastes is a job they WANT. Never
rate, score, or recommend for/against — just build the best CV + cover letter.

`tailor.mjs` does EVERYTHING: it reads cv.md, profile.yml and the evidence from the user's
study dataset that matches THIS JD, calls the DeepSeek API, and renders the CV,
cover letter, report and tracker entry. When a JD is pasted, your ONLY job is:

  1. Save the JD text to `jds/{company-slug}-{role-slug}.md` (lowercase, hyphens,
     e.g. `jds/acme-junior-data-engineer.md`; if that file already exists,
     add `-2`, `-3`, ...) — use a **shell command** to write the file (so gitignore
     tooling can't block it). Save the FULL ad text exactly as given: never summarise,
     shorten or translate it, and keep the contact-person line, salary and the Dutch
     version if the ad has one. If the user pasted a LINK: fetch the page, save its complete
     job text, and make the first line `URL: <the link>`. If the page can't be read
     (login wall, e.g. LinkedIn), ask the user to paste the text instead — never guess.
  2. Run: `node tailor.mjs jds/{file}.md` — it takes 1-4 minutes (DeepSeek picks the
     evidence, writes, checks and, if needed, trims the CV to two pages). Let it finish.
  3. Report the output paths the script printed. Remind the user to review before
     sending; never submit for them.

Do NOT read cv.md / profile.yml / _profile.md yourself. Do NOT write any tailoring
JSON (the script does that via DeepSeek). Do NOT build CV HTML or a per-company
`gen-cv-*.mjs` script. Do NOT rewrite config/profile.yml or modes/_profile.md.

If the script fails with "tailoring rejected by validator", run the SAME command once
more (DeepSeek's output varies between runs). If it fails again, or fails for any other
reason (DeepSeek key/model, timeout), show the error verbatim and STOP. Never work around
it: never pass a second (JSON) argument to tailor.mjs, never edit the validator, never
build the CV another way. A repeated "numbers not found" rejection means DeepSeek wants a
figure that is not in their files — the fix is for the user to add the real fact to their
study folders / dataset (then run build-dataset.bat) or cv.md, then re-run.

## Model Preference (MANDATORY)

- The CV engine (`tailor.mjs`) uses the DeepSeek API (model from `.env` DEEPSEEK_MODEL)
  for the JD analysis + CV/letter wording. Gemini just runs the script.
- Keep your own chat replies concise and non-judgmental.
