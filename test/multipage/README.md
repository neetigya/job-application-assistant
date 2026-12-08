# Multi-page step detection — live tests

Drives the **built** extension in a real Chrome against two wizard shapes, and
verifies every result by reading the DOM back rather than trusting the fill's own
counters.

- `steptest.js` — a Workday-shaped wizard (`role="progressbar"` reading
  "current step N of 6", Workday's dynamic `workExperience-N--` ids), served at a
  real `myworkdayjobs.com` hostname so `isWorkdayPage`/`isWorkdayApplyFlow`
  behave exactly as in production.
- `generictest.js` — an unknown ATS host with a plain `aria-current="step"`
  stepper and no progress bar, so nothing platform-specific can be doing the
  work. Also covers the per-step history strip and the no-pickup error path.

Run (Playwright is already a dev dependency of the repo):

    npm run build
    node test/multipage/steptest.js
    node test/multipage/generictest.js

Two things that will waste an hour if forgotten:

- The Chrome profile must live at a **short** path (`C:/jaetest`). A deep path
  silently breaks `chrome.storage` through Windows MAX_PATH.
- If you add a `page.route()` handler, let `chrome-extension://` URLs
  `continue()`. Aborting them kills the sidebar's own bundle and stylesheet, and
  the symptom is indistinguishable from messages never being sent.
