const { test, expect } = require('@playwright/test');
const crypto = require('crypto');

const DEV  = 'https://id.dev.migrate.startingsmarter.org';
const TEST = 'https://id.test.migrate.startingsmarter.org';

const SUBJECTS = ['ela','math'];
const GRADES   = ['grade-03','grade-04','grade-05','grade-06','grade-07','grade-08','high-school'];
const AREAS    = ['listening','reading','writing','research'];

const CONTENT_ROOT = 'main';

const norm = s => (s || '')
  .replace(/\u00a0/g,' ')
  .replace(/\s+/g,' ')
  .replace(/\b(last updated|updated on)[:\s]*\w+\s+\d{1,2},\s+\d{4}/ig,'')
  .trim().toLowerCase();

const md5 = s => crypto.createHash('md5').update(s).digest('hex');

const build = (base, s, g, a) =>
  `${base}/results/?subject=${s}&grade=${g}&area=${a}`;

async function contentText(page, sel) {
  await page.goto(page.url(), { waitUntil: 'domcontentloaded' });
  await page.waitForSelector(sel, { state: 'visible', timeout: 15000 });
  return norm(await page.locator(sel).innerText());
}

async function getLinkSets(page, sel) {
  const abs = await page.locator(`${sel} a[href]`).evaluateAll(as => {
    const hrefs = as.map(a => a.href);
    return Array.from(new Set(hrefs));
  });
  const normed = abs.map(h => {
    try {
      const u = new URL(h);
      const deny = new Set(['utm_source','utm_medium','utm_campaign','utm_term','utm_content','gclid','fbclid','_ga','_gl','_gid']);
      const q = new URLSearchParams();
      u.searchParams.forEach((v,k)=>{ if(!deny.has(k)) q.set(k,v); });
      return `${u.pathname}${q.toString()?`?${q.toString()}`:''}${u.hash||''}`;
    } catch { return h; }
  });
  return { abs, norm: Array.from(new Set(normed)) };
}

function diffSet(a, b) {
  const A = new Set(a), B = new Set(b);
  return {
    onlyA: [...A].filter(x => !B.has(x)),
    onlyB: [...B].filter(x => !A.has(x))
  };
}

async function probeLinks(request, abs) {
  const bad = [];
  for (const url of abs.slice(0,80)) {
    try {
      const r = await request.get(url, { timeout: 10000 });
      if (!r.ok()) bad.push(`${r.status()} ${url}`);
    } catch { bad.push(`ERR ${url}`); }
  }
  return bad;
}

test.describe.configure({ mode: 'parallel', timeout: 60_000 });

for (const subject of SUBJECTS) {
  for (const grade of GRADES) {
    for (const area of AREAS) {
      const label = `${subject}/${grade}/${area}`;
      test(`DEV vs TEST: ${label}`, async ({ page, request }) => {
        const devUrl = build(DEV, subject, grade, area);
        const tstUrl = build(TEST, subject, grade, area);

        // DEV
        await page.goto(devUrl, { waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(200);
        const devText = norm(await page.locator(CONTENT_ROOT).innerText());
        const devHash = md5(devText);
        const { abs: devAbs, norm: devNorm } = await getLinkSets(page, CONTENT_ROOT);

        // TEST
        await page.goto(tstUrl, { waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(200);
        const tstText = norm(await page.locator(CONTENT_ROOT).innerText());
        const tstHash = md5(tstText);
        const { abs: tstAbs, norm: tstNorm } = await getLinkSets(page, CONTENT_ROOT);

        // Content equality
        expect.soft(devHash === tstHash, `Content mismatch: ${label}\nDEV URL: ${devUrl}\nTEST URL: ${tstUrl}`).toBe(true);

        // Link set equality (domain-agnostic)
        const d = diffSet(devNorm, tstNorm);
        expect.soft(d.onlyA, `Links only in DEV (${label}):\n${d.onlyA.join('\n')}`).toEqual([]);
        expect.soft(d.onlyB, `Links only in TEST (${label}):\n${d.onlyB.join('\n')}`).toEqual([]);

        // Link health (absolute)
        const badDev = await probeLinks(request, devAbs);
        const badTst = await probeLinks(request, tstAbs);
        expect.soft(badDev, `Broken links on DEV (${label}):\n${badDev.join('\n')}`).toEqual([]);
        expect.soft(badTst, `Broken links on TEST (${label}):\n${badTst.join('\n')}`).toEqual([]);
      });
    }
  }
}
