// Generic (non-Workday) multi-page detection: a plain aria-current stepper on an
// unknown ATS host, so nothing platform-specific can be doing the work. Also
// covers the per-step history strip, which needs two filled steps to appear.

const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const EXT = 'C:/Users/neeti/OneDrive/SharedSyncOneDrive/Code and Programming/job-application-ext/dist';
const PROFILE = 'C:/jaetest';
const PAGE_HTML = fs.readFileSync(path.join(__dirname, 'generic.html'), 'utf8');
const URL = 'https://careers.example-ats.com/apply/staff-engineer';

const RESUME = {
  personal: {
    firstName: 'Neetigya', lastName: 'Saxena', email: 'test@example.com', phone: '5125550147',
    location: { city: 'Austin', state: 'TX', country: 'United States', addressLine1: '900 Congress Ave', zipCode: '78701' },
    willingToRelocate: true, ableToCommute: true, currentlyEmployed: true,
    workAuthorization: true, requiresSponsorship: false, phoneDeviceType: 'mobile',
  },
  workHistory: [{ jobTitle: 'Senior Software Engineer', company: 'Acme Corp', location: 'Austin, TX',
    startDate: '2022-03', endDate: '', isPresent: true, description: 'Platform tooling.', achievements: '' }],
  education: [{ school: 'UT Austin', degree: "Bachelor's", fieldOfStudy: 'CS', startDate: '2016-08', graduationDate: '2020-05' }],
  skills: { backend: 'Node', frontend: 'React', databases: 'Postgres', devops: 'AWS', other: '' },
  onlinePresence: { linkedinUrl: 'https://linkedin.com/in/test', githubUrl: '', portfolioUrl: '' },
};

const results = [];
const check = (n, p, d) => { results.push({ n, p }); console.log(`${p ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const ctx = await chromium.launchPersistentContext(PROFILE, {
    headless: false,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
    viewport: { width: 1400, height: 950 },
  });
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker', { timeout: 15000 });
  await sw.evaluate(r => chrome.storage.local.set({ resume: r }), RESUME);

  const page = ctx.pages()[0] || await ctx.newPage();
  await page.route('**/*', route => {
    const u = route.request().url();
    if (u.startsWith('https://careers.example-ats.com/')) return route.fulfill({ status: 200, contentType: 'text/html', body: PAGE_HTML });
    if (u.startsWith('chrome-extension://')) return route.continue();
    return route.abort();
  });
  const logs = [];
  page.on('console', m => { const t = m.text(); if (t.includes('[Job Assistant]')) logs.push(t); });

  await page.goto(URL);
  await sleep(2000);

  const tabId = await sw.evaluate(async () => (await chrome.tabs.query({ active: true }))[0].id);
  await sw.evaluate(id => chrome.tabs.sendMessage(id, { action: 'jae_open_sidebar' }), tabId);
  await sleep(1800);
  const frame = page.frames().find(f => f.url().includes('sidebar.html'));
  check('sidebar present', !!frame);

  // Step 1 → 2 on an unknown host with no progressbar
  await page.click('#next');
  await sleep(2500);

  let banner = await frame.evaluate(() => {
    const b = document.getElementById('fill-newpage');
    return b && b.style.display !== 'none'
      ? { t: document.getElementById('newpage-title').textContent, s: document.getElementById('newpage-sub').textContent }
      : null;
  });
  check('generic stepper detected as a new page', !!banner, JSON.stringify(banner));
  check('generic step named from aria-current', banner && banner.t === 'Experience', banner?.t);
  check('generic position inferred from siblings', banner && /of 3/.test(banner.s), banner?.s);

  // Fill it
  await frame.click('#fill-page-btn');
  await sleep(6000);
  const exp = await page.evaluate(() => ({ li: document.getElementById('linkedin')?.value || '' }));
  check('step 2 filled (DOM read-back)', exp.li.includes('linkedin.com'), JSON.stringify(exp));

  // Step 2 → 3: the finished step should now appear in the history strip
  await page.click('#next');
  await sleep(2500);
  const strip = await frame.evaluate(() => {
    const s = document.getElementById('fill-steps-strip');
    return s && s.style.display !== 'none' ? s.innerText.replace(/\n/g, ' | ') : null;
  });
  check('finished step moves into the history strip', !!strip && /Experience/.test(strip), strip || 'strip hidden');

  banner = await frame.evaluate(() => {
    const b = document.getElementById('fill-newpage');
    return b && b.style.display !== 'none' ? document.getElementById('newpage-title').textContent : null;
  });
  check('third step prompts too', banner === 'Questions', banner || 'no banner');

  // Going BACK to an already-filled step must not nag
  await page.evaluate(() => window.__setStep(1));
  await sleep(2500);
  const bannerBack = await frame.evaluate(() => {
    const b = document.getElementById('fill-newpage');
    return b && b.style.display !== 'none' ? document.getElementById('newpage-title').textContent : null;
  });
  check('revisiting a filled step does not re-prompt', bannerBack === null, bannerBack || 'no banner (correct)');

  // A trigger that no frame can act on must SAY so rather than leaving the
  // panel spinning — this is the "Refill did nothing" failure made visible.
  await page.evaluate(() => { document.getElementById('form').innerHTML = ''; });
  await sleep(500);
  await frame.click('#refill-btn');
  await sleep(3500);
  const err = await frame.evaluate(() => {
    const e = document.getElementById('fill-error');
    return e && e.style.display !== 'none' ? e.textContent : null;
  });
  check('a trigger nothing picks up reports an error', !!err, err || 'no error shown');

  await page.screenshot({ path: path.join(__dirname, 'generic-result.png') });
  console.log('\n--- logs ---'); logs.slice(-12).forEach(l => console.log('  ' + l));
  console.log(`\n${results.filter(r => r.p).length}/${results.length} checks passed`);
  await ctx.close();
  process.exit(results.every(r => r.p) ? 0 : 1);
})().catch(e => { console.error('HARNESS ERROR', e); process.exit(2); });
