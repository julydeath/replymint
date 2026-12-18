# ReplyMint pilot kit (v0.2.0)

Everything needed to run the first paid-intent pilot with 5–6 HR/recruiter
testers. The product goal of this round: **every tester says the drafts sound
like them**, and we watch the dashboard's insert-success and usage numbers.

## 1. Before inviting anyone (founder checklist)

- [x] Railway: backend deployed at `https://replymint-production.up.railway.app`
  (root directory `backend`, start command `npm start`, hobby plan).
- [ ] Supabase: restore the project if paused (free projects pause after a week
  idle) — check `https://replymint-production.up.railway.app/health/db`.
- [ ] Railway env vars:
  - `ADMIN_KEY` — any long random string; your dashboard is then at
    `https://replymint-production.up.railway.app/admin?key=<that string>`.
  - `FREE_LIMIT_EXEMPT_EMAILS` — comma-separated Gmail addresses of all
    testers (uncapped drafts + STT during the pilot).
- [x] Merge to `main` (PR #2, merged 18 Dec).
- [ ] Tag a release build:
  `git tag desktop-v0.2.0 && git push origin desktop-v0.2.0`
  — CI attaches the Windows installer and the universal macOS DMG to the
  fixed `windows-latest` / `macos-latest` releases the website links to.
- [ ] Install v0.2.0 yourself first and run one full day on it.

## 2. Tester install (send this part to them)

**Windows** — download `ReplyMint-Windows-Setup.exe` from the website, run it
(SmartScreen: "More info" → "Run anyway" — we're a small beta, the build is
unsigned for now).

**Mac** — download `ReplyMint-macOS.dmg`, drag to Applications, then
right-click → Open the first time (unsigned beta build).

First run (60 seconds):
1. Click the tray/menu-bar leaf → **Settings** → **Sign in with Google**.
2. In **Your voice**: pick your role, paste 1–3 emails you've actually sent,
   press **Learn my style**.
3. macOS only: click **Grant Accessibility** and enable ReplyMint.
4. Press the hotkey — **Ctrl+Shift+Space** (Windows) / **⌥⇧Space** (Mac) —
   speak, press it again. Your words land in whatever field has focus.

Modes (Settings):
- **Dictation** — your words, cleaned up (grammar, no "um"s).
- **Assistant** — say *what you want* ("reply that Tuesday works, keep it
  short") and ReplyMint reads the window and writes the message in your style.

If anything misbehaves: Settings shows the path of a log file at the bottom —
send that file. If the app ever quits on its own, also send the crash report
(Mac: Console.app → Crash Reports → ReplyMint).

## 3. What we ask of testers

- Use it for real work for 2 weeks; we'll check in twice a week.
- Tell us every time a draft was wrong enough that you rewrote it — forward
  the situation (not the content if it's confidential, just what was wrong).
- At the end: would you pay ₹299/month for this? (Honest no is as useful as a
  yes.)

## 4. What we watch (dashboard)

- **Insert success** — must stay near 100%; anything else is a bug.
- **Drafts/day per tester** — below ~5/day by week 2 means it isn't sticking.
- **Mode split** — whether HRs live in Assistant (the bet) or plain Dictation.
- **Apps** — where they actually use it (Outlook? Chrome/Gmail? Teams?),
  which decides where context quality work goes next.

## 5. Known limitations (be upfront with testers)

- Builds are unsigned (OS warnings on first run) — signing comes with the
  Apple Developer / code-signing certs.
- Screen context in browsers can be partial; Assistant then drafts from your
  spoken instruction alone and says so in the pill.
- The style memo updates only when you press "Learn my style" — automatic
  learning from your edits is the next milestone.
