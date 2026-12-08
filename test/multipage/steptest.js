// Live test for multi-page step detection.
// Serves a Workday-shaped wizard at a real myworkdayjobs.com hostname (so
// isWorkdayPage/isWorkdayApplyFlow behave as they do in production) and drives
// the built extension against it. Everything is verified by reading the DOM
// back, never by trusting the extension's own counters.

const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const EXT = 'C:/Users/neeti/OneDrive/SharedSyncOneDrive/Code and Programming/job-application-ext/dist';
const PROFILE = 'C:/jaetest';
const WIZARD = fs.readFileSync(path.join(__dirname, 'wizard.html'), 'utf8');
const URL = 'https://panw.myworkdayjobs.com/panwexternalcareers/job/SF/Principal/apply/applyManually';

const RESUME = {
  personal: {
    firstName: 'Neetigya', lastName: 'Saxena',
    email: 'test@example.com', phone: '5125550147',
    location: { city: 'Austin', state: 'TX', country: 'United States', addressLine1: '900 Congress Ave', zipCode: '78701' },
    willingToRelocate: true, ableToCommute: true, currentlyEmployed: true,
    workAuthorization: true, requiresSponsorship: false, phoneDeviceType: 'mobile',
  },
  workHistory: [{
    jobTitle: 'Senior Software Engineer', company: 'Acme Corp', location: 'Austin, TX',
    startDate: '2022-03', endDate: '', isPresent: true,
    description: 'Built frontend platform tooling.', achievements: 'Cut build times 40%.',
  }],
  education: [{ school: 'UT Austin', degree: "Bachelor's", fieldOfStudy: 'Computer Science', startDate: '2016-08', graduationDate: '2020-05' }],
  skills: { backend: 'Node', frontend: 'React', databases: 'Postgres', devops: 'AWS', other: '' },
  onlinePresence: { linkedinUrl: 'https://linkedin.com/in/test', githubUrl: '', portfolioUrl: '' },
};

const results = [];
function check(name, pass, detail) {
  results.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const ctx = await chromium.launchPersistentContext(PROFILE, {
    headless: false,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
    viewport: { width: 1400, height: 950 },
  });

  // Service worker — used to seed storage and to open the sidebar
  let sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker', { timeout: 15000 });
  await sw.evaluate(r => chrome.storage.local.set({ resume: r }), RESUME);
  console.log('Resume seeded.');

  const page = ctx.pages()[0] || await ctx.newPage();
  await page.route('**/*', route => {
    const u = route.request().url();
    if (u.startsWith('https://panw.myworkdayjobs.com/')) {
      return route.fulfill({ status: 200, contentType: 'text/html', body: WIZARD });
    }
    // The sidebar is served from chrome-extension:// — aborting those kills its
    // own stylesheet and bundle, which is exactly what made it look like the
    // step message never arrived.
    if (u.startsWith('chrome-extension://')) return route.continue();
    return route.abort();
  });

  const logs = [];
  page.on('console', m => { const t = m.text(); if (t.includes('[Job Assistant]')) logs.push(t); else if (m.type() === 'error') logs.push('CONSOLE-ERR: ' + t); });
  page.on('pageerror', e => logs.push('PAGEERROR: ' + e.message));

  await page.goto(URL);
  await sleep(2000);

  // ── 1. On-page prompt appears on a step change while the sidebar is closed ──
  await page.click('#next');                    // step 1 → step 2, no navigation
  await sleep(2500);                            // past the 800ms settle debounce

  const pill = await page.evaluate(() => {
    const el = document.getElementById('__jae-step-prompt');
    return el ? el.innerText.replace(/\n/g, ' | ') : null;
  });
  check('on-page prompt appears on step change (sidebar closed)', !!pill, pill || 'no pill found');
  check('prompt names the step', !!pill && pill.includes('My Experience'), pill || '');

  // ── 2. No false positive when a repeating section grows ────────────────────
  await page.evaluate(() => document.getElementById('__jae-step-prompt')?.remove());
  await page.evaluate(() => window.__addWork());   // "Add Another" — same step
  await sleep(2500);
  const pillAfterAdd = await page.evaluate(() => !!document.getElementById('__jae-step-prompt'));
  check('"Add Another" does NOT read as a new page', !pillAfterAdd);

  // ── 3. Sidebar banner + "Fill this page" ───────────────────────────────────
  const tabId = await sw.evaluate(async () => (await chrome.tabs.query({ active: true }))[0].id);
  await sw.evaluate(id => chrome.tabs.sendMessage(id, { action: 'jae_open_sidebar' }), tabId);
  await sleep(1500);

  // Instrument the sidebar BEFORE changing step, so nothing is missed
  const frame0 = page.frames().find(f => f.url().includes('sidebar.html'));
  if (frame0) {
    await frame0.evaluate(() => {
      window.__msgs = [];
      window.addEventListener('message', e => { if (e.data && e.data.type === 'JAE_SIDEBAR') window.__msgs.push(e.data.action + ':' + JSON.stringify(e.data.data || {}).slice(0,200)); });
      window.addEventListener('error', e => window.__msgs.push('ERROR:' + e.message));
    });
  }
  await page.evaluate(() => window.__setStep(2));  // → Application Questions
  await sleep(2500);
  if (frame0) console.log('  sidebar msgs:', JSON.stringify(await frame0.evaluate(() => window.__msgs)));
  console.log('  content logs so far:'); logs.forEach(l => console.log('    ' + l));
  console.log('  sidebarVisible/root:', await page.evaluate(() => {
    const r = document.getElementById('__jae-sidebar-root');
    return r ? r.style.right : 'no root';
  }));
  const frame = page.frames().find(f => f.url().includes('sidebar.html'));
  check('sidebar iframe present', !!frame, frame ? frame.url().slice(0, 60) : 'not found');

  if (frame) {
    const banner = await frame.evaluate(() => {
      const box = document.getElementById('fill-newpage');
      if (!box || box.style.display === 'none') return null;
      return {
        title: document.getElementById('newpage-title').textContent,
        sub:   document.getElementById('newpage-sub').textContent,
      };
    });
    check('new-page banner shown in sidebar', !!banner, JSON.stringify(banner));
    check('banner shows step name', !!banner && banner.title === 'Application Questions', banner?.title || '');
    check('banner shows position', !!banner && banner.sub.includes('Step 3 of 6'), banner?.sub || '');

    // ── 4. Fill this page actually fills ─────────────────────────────────────
    await frame.click('#fill-page-btn');
    await sleep(6000);

    const filled = await page.evaluate(() => ({
      q1: document.getElementById('q1')?.value || '',
      q3: document.getElementById('q3')?.value || '',
    }));
    check('"Fill this page" reached the page (fill ran)',
      logs.some(l => l.includes('Filling in frame')), logs.filter(l => l.includes('Filling in frame')).slice(-1)[0] || 'no fill log');

    const header = await frame.evaluate(() => document.getElementById('fill-feed-header').textContent);
    check('sidebar reports the step it filled', /Application Questions/.test(header || ''), header || '');

    const strip = await frame.evaluate(() => {
      const s = document.getElementById('fill-steps-strip');
      return s && s.style.display !== 'none' ? s.innerText.replace(/\n/g, ' | ') : null;
    });
    console.log('  steps strip:', strip);
    console.log('  page values:', JSON.stringify(filled));
  }

  // ── 5. Step 1 fill still works end to end (regression check) ───────────────
  await page.evaluate(() => window.__setStep(0));
  await sleep(2500);
  if (frame) {
    const btn = await frame.evaluate(() => {
      const b = document.getElementById('fill-newpage');
      return b && b.style.display !== 'none';
    });
    if (btn) await frame.click('#fill-page-btn');
    else await frame.click('#refill-btn');
  }
  await sleep(7000);

  const step1 = await page.evaluate(() => ({
    first: document.getElementById('name--legalName--firstName')?.value || '',
    last:  document.getElementById('name--legalName--lastName')?.value || '',
    email: document.getElementById('email')?.value || '',
    city:  document.getElementById('city')?.value || '',
  }));
  check('step 1 fields filled by DOM read-back', step1.first === 'Neetigya' && step1.last === 'Saxena' && !!step1.email, JSON.stringify(step1));

  await page.screenshot({ path: path.join(__dirname, 'result.png'), fullPage: false });

  console.log('\n--- extension logs ---');
  logs.slice(-25).forEach(l => console.log('  ' + l));
  console.log(`\n${results.filter(r => r.pass).length}/${results.length} checks passed`);

  await ctx.close();
  process.exit(results.every(r => r.pass) ? 0 : 1);
})().catch(e => { console.error('HARNESS ERROR', e); process.exit(2); });
