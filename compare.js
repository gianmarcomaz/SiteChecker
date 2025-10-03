/**
 * Universal comparator for StartingSmarter-style "results" pages.
 *
 * Install once:
 *   npm i playwright fast-diff csv-writer
 *   npx playwright install
 *
 * Run (grid / auto-discover on DEV):
 *   node compare.js --dev-base "https://mi.dev.migrate.startingsmarter.org" --test-base "https://mi.test.migrate.startingsmarter.org" --workers 6
 *
 * Run (single pair):
 *   node compare.js --dev "https://mi.dev.../results/?subject=ela&grade=grade-7&area=research" --test "https://mi.test.../results/?subject=ela&grade=grade-7&area=research"
 *
 * Optional:
 *   --probe-buttons true     (default false) — only click errors count as problems
 *   --workers 6              (default 3)
 */

const { chromium } = require('playwright');
const crypto = require('crypto');
const diff = require('fast-diff');
const { createObjectCsvWriter } = require('csv-writer');

/* ---------- CLI (supports --k=v and --k v) ---------- */
function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq !== -1) {
      const key = a.slice(2, eq);
      let val = a.slice(eq + 1);
      if (val === '' || val.toLowerCase() === 'true') val = true;
      else if (val.toLowerCase() === 'false') val = false;
      out[key] = val;
    } else {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) { out[key] = next; i++; }
      else { out[key] = true; }
    }
  }
  return out;
}
const args = parseArgs(process.argv.slice(2));
const DEV_URL   = args['dev']       || null;      // single pair
const TEST_URL  = args['test']      || null;
const DEV_BASE  = args['dev-base']  || null;      // grid mode
const TEST_BASE = args['test-base'] || null;
const PROBE_BUTTONS = String(args['probe-buttons'] ?? 'false').toLowerCase() === 'true';
const WORKERS       = parseInt(String(args['workers'] ?? '3'), 10) || 3;

if (!((DEV_URL && TEST_URL) || (DEV_BASE && TEST_BASE))) {
  console.error('Usage:\n  node compare.js --dev "<DEV_URL>" --test "<TEST_URL>"\n  or\n  node compare.js --dev-base "<DEV_BASE>" --test-base "<TEST_BASE>"');
  process.exit(1);
}

/* ---------- Utilities ---------- */
const sleep = ms => new Promise(r => setTimeout(r, ms));
const md5 = s => crypto.createHash('md5').update(s || '').digest('hex');
const normalizeText = s => (s || '')
  .replace(/\u00a0/g, ' ')
  .replace(/\s+/g, ' ')
  .replace(/\b(last updated|updated on)[:\s]*\w+\s+\d{1,2},\s+\d{4}/ig, '')
  .trim().toLowerCase();
const sameish = (a, b) => md5(normalizeText(a)) === md5(normalizeText(b));

function stripTracking(searchParams) {
  const deny = new Set(['utm_source','utm_medium','utm_campaign','utm_term','utm_content','gclid','fbclid','_ga','_gl','_gid']);
  const clean = new URLSearchParams();
  for (const [k, v] of searchParams.entries()) if (!deny.has(k)) clean.set(k, v);
  return clean.toString();
}
function normHref(href) {
  try {
    const u = new URL(href);
    const q = stripTracking(u.searchParams);
    return `${u.pathname}${q ? '?' + q : ''}${u.hash || ''}`;
  } catch { return href; }
}
function setDiff(a, b) {
  const A = new Set(a), B = new Set(b);
  return { onlyA: [...A].filter(x => !B.has(x)), onlyB: [...B].filter(x => !A.has(x)) };
}
function attrSel(name) {
  return `select[name="${String(name).replace(/"/g, '\\"')}"]`;
}

/* ---------- Page helpers ---------- */
const CONTENT_ROOTS = ['main', '#content', 'body'];
const ACCORDION_SLS = [
  'details:not([open]) > summary',
  'button[aria-expanded="false"]',
  '[role="button"][aria-expanded="false"]',
  '.accordion button:not([aria-expanded="true"])'
];

async function firstExisting(page, sels) {
  for (const sel of sels) if (await page.$(sel)) return sel;
  return null;
}
async function contentRoot(page) {
  const sel = await firstExisting(page, CONTENT_ROOTS);
  return sel || 'body';
}
async function getTextUnder(page, rootSel) {
  // Extract text but exclude select/dropdown elements to avoid false positives
  const txt = await page.$eval(rootSel, el => {
    const clone = el.cloneNode(true);
    // Remove all select elements from the clone
    const selects = clone.querySelectorAll('select');
    selects.forEach(s => s.remove());
    return clone.innerText || '';
  });
  return normalizeText(txt);
}
async function getHeadings(page, rootSel) {
  return page.$$eval(`${rootSel} h1,${rootSel} h2,${rootSel} h3,${rootSel} h4`,
    els => els.map(e => e.innerText.replace(/\s+/g,' ').trim().toLowerCase()).filter(Boolean));
}
async function getLinks(page, rootSel, cap = 120) {
  const abs = await page.$$eval(`${rootSel} a[href]`, as => as.map(a => a.href));
  const uniqAbs = [...new Set(abs)].slice(0, cap);
  const normed = uniqAbs.map(normHref);
  return { abs: uniqAbs, norm: [...new Set(normed)] };
}
async function probeLinks(request, abs, originHost) {
  const problems = [];
  for (const url of abs.slice(0, 120)) {
    let sameOrigin = false;
    try { sameOrigin = new URL(url).host === originHost; } catch {}
    if (!sameOrigin) continue; // skip external health checks
    try {
      const r = await request.get(url, { timeout: 10000 });
      if (!r.ok()) problems.push(`link ${r.status()}: ${url}`);
    } catch { problems.push(`link ERROR: ${url}`); }
  }
  return problems;
}
async function getImages(page, rootSel, cap = 80) {
  return page.$$eval(`${rootSel} img[src]`, imgs => imgs.slice(0, 999).map(img => ({
    src: img.src, complete: img.complete, w: img.naturalWidth || 0, h: img.naturalHeight || 0
  })));
}
async function probeImages(request, imgs, originHost) {
  const problems = [];
  for (const img of imgs.slice(0, 80)) {
    let sameOrigin = false;
    try { sameOrigin = new URL(img.src).host === originHost; } catch {}
    if (!sameOrigin) continue;
    if (!img.complete || img.w === 0 || img.h === 0) {
      try {
        const r = await request.get(img.src, { timeout: 10000 });
        if (!r.ok()) problems.push(`image ${r.status()}: ${img.src}`);
      } catch { problems.push(`image ERROR: ${img.src}`); }
    }
  }
  return problems;
}
function summarizeTextDiff(a, b, n = 12) {
  const d = diff(normalizeText(a), normalizeText(b)).filter(x => x[0] !== 0);
  if (!d.length) return '';
  return d.slice(0, n).map(x => (x[0] === -1 ? `[-${x[1]}]` : `[+${x[1]}]`)).join(' ');
}

function getDetailedDiff(text1, text2, maxChunks = 10) {
  const norm1 = normalizeText(text1);
  const norm2 = normalizeText(text2);
  
  if (norm1 === norm2) return null;
  
  const diffs = diff(norm1, norm2);
  const details = [];
  
  for (const [type, text] of diffs) {
    if (type !== 0) { // Changed content
      const chunk = text.slice(0, 150); // First 150 chars
      if (type === -1) {
        details.push(`REMOVED from DEV: "${chunk}"`);
      } else if (type === 1) {
        details.push(`ADDED in TEST: "${chunk}"`);
      }
      if (details.length >= maxChunks) break;
    }
  }
  
  return details.length ? details.join(' || ') : null;
}
async function expandAccordions(page) {
  for (const sel of ACCORDION_SLS) {
    const els = await page.$$(sel);
    for (const el of els) { try { await el.click({ timeout: 800 }); await page.waitForTimeout(40); } catch {} }
  }
}
async function checkButtons(page, rootSel, enabled) {
  const problems = [];
  if (!enabled) return problems;
  const toggles = await page.$$(`${rootSel} [aria-expanded], ${rootSel} details > summary`);
  for (const el of toggles.slice(0, 14)) {
    try { await el.click({ timeout: 1200 }); await page.waitForTimeout(120); }
    catch (e) { problems.push(`button error: ${e.message.slice(0, 120)}`); }
  }
  return problems;
}

/* Heuristic: page "has content" if recognizable wording exists and text has reasonable length */
function looksLikeResultsText(txt) {
  const hits = [
    /grade\s+\d{1,2}/i,
    /high\s*school/i,
    /sample test questions/i,
    /what does my child/i,
    /performance level/i,
    /standard/i,
    /assessment/i,
    /results/i,
    /score/i
  ];
  const okPhrase = hits.some(r => r.test(txt));
  return okPhrase && txt.length > 300;
}

/* Enhanced content detection for universal compatibility */
function hasRealContent(txt, url) {
  // Check for common "no content" indicators
  const noContentPatterns = [
    /no results found/i,
    /page not found/i,
    /404/i,
    /error/i,
    /coming soon/i,
    /under construction/i,
    /access denied/i
  ];
  
  if (noContentPatterns.some(pattern => pattern.test(txt))) {
    return false;
  }
  
  // Must have reasonable content length - very permissive threshold
  if (txt.length < 50) return false;
  
  // For any page with substantial content, accept it immediately
  if (txt.length > 800) {
    return true; // If it has substantial content, it's definitely real
  }
  
  // For medium content, also accept it
  if (txt.length > 300) {
    return true; // If it has reasonable content, accept it
  }
  
  // For shorter content, check for very basic indicators
  const basicIndicators = [
    /grade|level|standard|assessment|test|question|score|performance|result/i,
    /student|child|learning|education|school/i,
    /subject|math|ela|english|language|reading|writing/i,
    /sample|example|practice|exercise/i,
    /description|explanation|details/i,
    /content|text|information|data/i,
    /paragraph|section|page/i,
    /answer|response|feedback/i,
    /instruction|guidance|help/i,
    /select|choose|option/i,  // Even basic form elements
    /click|button|link/i,     // Interactive elements
    /title|heading|header/i   // Any structural elements
  ];
  
  const hasBasicIndicators = basicIndicators.some(pattern => pattern.test(txt));
  
  // Be extremely permissive - if it has any educational content, accept it
  return hasBasicIndicators;
}

/* ---------- Discovery from DEV by interacting with dropdowns ---------- */
async function discoverCombosFromDropdowns(page) {
  const selects = await page.$$eval('select', sels => sels.map(s => ({
    id: s.id || '',
    name: (s.name || '').toLowerCase(),
    nameRaw: s.name || '',
    options: Array.from(s.options || []).map(o => ({
      value: (o.value || '').trim(),
      text: (o.textContent || '').trim()
    }))
  })));

  console.log(`Found ${selects.length} select elements on page`);
  selects.forEach((s, i) => {
    console.log(`  Select ${i}: name="${s.name}", id="${s.id}", options: ${s.options.map(o => o.value || o.text).join(', ')}`);
  });

  const pick = (kw) => {
    kw = kw.toLowerCase();
    return selects.find(s => s.name.includes(kw) || (s.id || '').toLowerCase().includes(kw));
  };

  const subj = pick('subject');
  const grade = pick('grade');
  const area  = pick('area');
  if (!subj || !grade || !area) {
    console.log('Could not find required dropdowns (subject, grade, area)');
    return null;
  }

  const subjSel  = subj.id  ? `#${subj.id}`  : (subj.nameRaw  ? attrSel(subj.nameRaw)  : null);
  const gradeSel = grade.id ? `#${grade.id}` : (grade.nameRaw ? attrSel(grade.nameRaw) : null);
  const areaSel  = area.id  ? `#${area.id}`  : (area.nameRaw  ? attrSel(area.nameRaw)  : null);
  if (!subjSel || !gradeSel || !areaSel) return null;

  // Use actual option values (no forced casing); filter out placeholders.
  const subjects = [...new Set(
    subj.options.map(o => (o.value || o.text).trim()).filter(v => v && !/^select/i.test(v))
  )];
  const grades = [...new Set(
    grade.options.map(o => (o.value || o.text).trim()).filter(v => v && !/^select/i.test(v))
  )];

  console.log(`Found subjects: ${subjects.join(', ')}`);
  console.log(`Found grades: ${grades.join(', ')}`);

  const combos = [];

  for (const subjectVal of subjects) {
    try {
      const ok = await page.selectOption(subjSel, { value: subjectVal }).catch(() => null);
      if (!ok) await page.selectOption(subjSel, { label: subjectVal });
      
      // Trigger change event to ensure dropdowns update
      await page.$eval(subjSel, el => {
        el.dispatchEvent(new Event('change', { bubbles: true }));
      });
      
      // Wait longer for dynamic dropdown update
      await page.waitForTimeout(800);
    } catch (e) {
      console.log(`Error selecting subject ${subjectVal}: ${e.message}`);
    }

    // Areas can depend on subject; read AFTER selecting subject
    const areaOptions = await page.$$eval(`${areaSel} option`, opts =>
      opts.map(o => ({ value: (o.value || '').trim(), text: (o.textContent || '').trim() }))
         .filter(o => (o.value || o.text) && !/^select/i.test(o.value || o.text))
    );
    const areas = [...new Set(areaOptions.map(o => (o.value || o.text).trim()))];

    console.log(`Areas for ${subjectVal}: ${areas.join(', ')}`);

    // If no areas found for this subject, skip it (might be subject without areas or not fully loaded)
    if (areas.length === 0) {
      console.log(`No areas found for ${subjectVal}, trying fallback probing for this subject...`);
      continue;
    }

    for (const gradeVal of grades) {
      for (const areaVal of areas) {
        combos.push({ subject: subjectVal.trim(), grade: gradeVal.trim(), area: areaVal.trim() });
      }
    }
  }

  return { combos };
}

/* Fallback: probe a small superset, keep ONLY pages that actually have content. */
async function discoverCombosByProbing(ctx, base) {
  const subjects = ['ela', 'math', 'english', 'language', 'literacy'];
  const grades = [
    ...Array.from({ length: 5 }, (_, i) => `grade-0${i + 3}`), // grade-03..07
    ...Array.from({ length: 5 }, (_, i) => `grade-${i + 3}`),  // grade-3..7
    'high-school'
  ];
  const areas = [
    // ELA areas
    'listening','reading','writing','research','speaking','language','literature',
    // Math areas  
    'concepts-and-procedures','communicating-reasoning','problem-solving','problem-solving-modeling-data-analysis',
    'modeling','data-analysis','geometry','algebra','number-sense'
  ];
  const ok = [];
  const page = await ctx.newPage();
  
  console.log(`Probing ${subjects.length * grades.length * areas.length} potential combinations...`);
  
  for (const s of subjects) {
    for (const g of grades) {
      for (const a of areas) {
        const url = `${base}/results/?subject=${encodeURIComponent(s)}&grade=${encodeURIComponent(g)}&area=${encodeURIComponent(a)}`;
        try {
          await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 12000 });
          await page.waitForTimeout(300);
          const root = await contentRoot(page);
          const txt = await getTextUnder(page, root);
          
          // Use enhanced content detection
          if (hasRealContent(txt, url)) {
            console.log(`Found valid combo: ${s}/${g}/${a} (${txt.length} chars)`);
            ok.push({ subject: s, grade: g, area: a });
          }
        } catch (e) {
          // Silently continue on errors
        }
      }
    }
  }
  await page.close();
  
  // Remove duplicates and filter by actual grade availability
  const seen = new Set(), uniq = [];
  for (const c of ok) { 
    const k = `${c.subject}|${c.grade}|${c.area}`; 
    if (!seen.has(k)) { 
      seen.add(k); 
      uniq.push(c); 
    } 
  }
  
  // Filter out grades that don't exist based on actual discovery
  const validGrades = [...new Set(uniq.map(c => c.grade))];
  console.log(`Discovered valid grades: ${validGrades.join(', ')}`);
  
  return uniq.filter(c => {
    // If we found grade-7 but no grade-8 or high-school, filter those out
    const hasGrade7 = validGrades.includes('grade-7') || validGrades.includes('grade-07');
    const hasGrade8 = validGrades.includes('grade-8') || validGrades.includes('grade-08');
    const hasHighSchool = validGrades.includes('high-school');
    
    // If grade 7 is the highest found, exclude grade 8 and high school
    if (hasGrade7 && !hasGrade8 && !hasHighSchool) {
      return !['grade-8', 'grade-08', 'high-school'].includes(c.grade);
    }
    
    return true;
  });
}

async function discoverCombos(ctx, base) {
  const page = await ctx.newPage();
  try { await page.goto(`${base}/results/`, { waitUntil: 'domcontentloaded', timeout: 15000 }); await page.waitForTimeout(300); }
  catch { await page.close(); return []; }

  let discovered = null;
  try { discovered = await discoverCombosFromDropdowns(page); } catch {}
  await page.close();

  let verified = [];
  let discoveredSubjects = [];
  
  if (discovered && discovered.combos.length) {
    console.log(`Found ${discovered.combos.length} combos from dropdowns, verifying content...`);
    
    // Get all unique subjects from discovered combos (regardless of verification)
    const allDiscoveredSubjects = [...new Set(discovered.combos.map(c => c.subject))];
    discoveredSubjects = allDiscoveredSubjects;
    
    // Verify combos produce REAL content
    const p = await ctx.newPage();
    for (const c of discovered.combos) {
      const url = `${base}/results/?subject=${encodeURIComponent(c.subject)}&grade=${encodeURIComponent(c.grade)}&area=${encodeURIComponent(c.area)}`;
      try {
        await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 12000 });
        await p.waitForTimeout(300);
        const root = await contentRoot(p);
        const txt = await getTextUnder(p, root);
        // Accept any page that loads successfully and has reasonable content
        const hasLength = txt.length > 50;
        const hasNo404 = !txt.includes('404');
        
        if (hasLength && hasNo404) {
          console.log(`Verified: ${c.subject}/${c.grade}/${c.area} (${txt.length} chars)`);
          verified.push(c);
        } else {
          console.log(`Filtered out: ${c.subject}/${c.grade}/${c.area} - insufficient content (${txt.length} chars)`);
        }
      } catch (e) {
        console.log(`Failed to verify: ${c.subject}/${c.grade}/${c.area} - ${e.message}`);
      }
    }
    await p.close();
  }
  
  // Only probe if we got NO combos from dropdowns at all
  if (verified.length === 0) {
    console.log('No combos verified from dropdowns, falling back to full probing...');
    return await discoverCombosByProbing(ctx, base);
  }
  
  // Remove duplicates
  const seen = new Set(), uniq = [];
  for (const c of verified) { 
    const k = `${c.subject}|${c.grade}|${c.area}`; 
    if (!seen.has(k)) { 
      seen.add(k); 
      uniq.push(c); 
    } 
  }
  
  // Log discovered content
  const validGrades = [...new Set(uniq.map(c => c.grade))];
  const subjectsFound = [...new Set(uniq.map(c => c.subject))];
  console.log(`Discovered subjects: ${subjectsFound.join(', ')}`);
  console.log(`Discovered valid grades: ${validGrades.join(', ')}`);
  
  // Smart grade filtering based on actual content availability
  // Store content lengths during verification for later filtering
  const comboWithLengths = [];
  
  // Re-verify combos and store content lengths for filtering decisions
  const p = await ctx.newPage();
  for (const c of uniq) {
    const url = `${base}/results/?subject=${encodeURIComponent(c.subject)}&grade=${encodeURIComponent(c.grade)}&area=${encodeURIComponent(c.area)}`;
    try {
      await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 12000 });
      await p.waitForTimeout(300);
      const root = await contentRoot(p);
      const txt = await getTextUnder(p, root);
      comboWithLengths.push({ ...c, contentLength: txt.length });
    } catch (e) {
      comboWithLengths.push({ ...c, contentLength: 0 });
    }
  }
  await p.close();
  
  // Group by subject and analyze content quality
  const subjects = [...new Set(comboWithLengths.map(c => c.subject))];
  const filteredCombos = [];
  
  for (const subject of subjects) {
    const subjectCombos = comboWithLengths.filter(c => c.subject === subject);
    
    // Define grade order for comparison
    const gradeOrder = {
      'grade-03': 3, 'grade-04': 4, 'grade-5': 5, 'grade-6': 6, 
      'grade-7': 7, 'grade-8': 8, 'high-school': 12
    };
    
    // Calculate average content length for each grade
    const gradeStats = {};
    for (const combo of subjectCombos) {
      const grade = combo.grade;
      if (!gradeStats[grade]) {
        gradeStats[grade] = { lengths: [], count: 0 };
      }
      gradeStats[grade].lengths.push(combo.contentLength);
      gradeStats[grade].count++;
    }
    
    // Calculate averages
    for (const grade in gradeStats) {
      const lengths = gradeStats[grade].lengths;
      gradeStats[grade].avgLength = lengths.reduce((a, b) => a + b, 0) / lengths.length;
    }
    
    // Determine if grade 8 and high school are likely placeholders
    let maxValidGrade = 12; // Default to include all grades
    
    if (gradeStats['grade-7'] && gradeStats['grade-8']) {
      const grade7Avg = gradeStats['grade-7'].avgLength;
      const grade8Avg = gradeStats['grade-8'].avgLength;
      
      // If grade 8 has significantly less content than grade 7, likely placeholders
      if (grade8Avg < grade7Avg * 0.3) { // Grade 8 has less than 30% of grade 7 content
        maxValidGrade = 7;
        console.log(`Detected ${subject} stops at grade 7 (grade 7 avg: ${Math.round(grade7Avg)} chars, grade 8 avg: ${Math.round(grade8Avg)} chars)`);
      }
    }
    
    // Filter combos for this subject
    for (const combo of subjectCombos) {
      const currentGrade = gradeOrder[combo.grade] || 0;
      
      if (currentGrade > maxValidGrade) {
        console.log(`Filtering out ${combo.subject}/${combo.grade}/${combo.area} - state appears to stop at grade ${maxValidGrade}`);
        continue;
      }
      
      filteredCombos.push(combo);
    }
  }
  
  console.log(`After smart filtering: ${filteredCombos.length} valid combos (removed ${uniq.length - filteredCombos.length} placeholder grades)`);
  
  // Sort combos for better organization
  const sortedCombos = filteredCombos.sort((a, b) => {
    // First sort by subject (ELA before Math)
    if (a.subject !== b.subject) {
      const subjectOrder = { 'ela': 1, 'math': 2 };
      return (subjectOrder[a.subject] || 99) - (subjectOrder[b.subject] || 99);
    }
    
    // Then sort by grade
    const gradeOrder = {
      'grade-03': 1, 'grade-04': 2, 'grade-5': 3, 'grade-6': 4, 
      'grade-7': 5, 'grade-8': 6, 'high-school': 7
    };
    const gradeA = gradeOrder[a.grade] || 99;
    const gradeB = gradeOrder[b.grade] || 99;
    if (gradeA !== gradeB) return gradeA - gradeB;
    
    // Finally sort by area (ELA: listening, reading, research, writing)
    // Math: communicating-reasoning, concepts-and-procedures, problem-solving)
    const areaOrder = {
      // ELA areas
      'listening': 1, 'reading': 2, 'research': 3, 'writing': 4,
      // Math areas  
      'communicating-reasoning': 1, 'concepts-and-procedures': 2, 
      'problem-solving': 3, 'problem-solving-modeling-data-analysis': 3
    };
    return (areaOrder[a.area] || 99) - (areaOrder[b.area] || 99);
  });
  
  return sortedCombos;
}

/* ---------- Compare one pair ---------- */
async function comparePair(ctx, devUrl, testUrl, label) {
  const result = { label, DevURL: devUrl, TestURL: testUrl, Match: 'YES', Problems: '', DiffPreview: '', DevChars: 0, TestChars: 0 };

  const hostDev  = (() => { try { return new URL(devUrl).host; } catch { return ''; } })();
  const hostTest = (() => { try { return new URL(testUrl).host; } catch { return ''; } })();

  const p1 = await ctx.newPage(), p2 = await ctx.newPage();
  const consoleDev = [], consoleTest = [];
  
  // Filter out common false-positive console errors
  const isRealError = (msg) => {
    const falsePositives = [
      /ERR_UNKNOWN_URL_SCHEME/i,  // mailto:, tel: links
      /favicon/i,                  // Missing favicon
      /MIME type/i,                // MIME type warnings
    ];
    return !falsePositives.some(pattern => pattern.test(msg));
  };
  
  p1.on('console', m => { if (m.type() === 'error' && isRealError(m.text())) consoleDev.push(m.text()); });
  p2.on('console', m => { if (m.type() === 'error' && isRealError(m.text())) consoleTest.push(m.text()); });

  // DEV
  await p1.goto(devUrl, { waitUntil: 'domcontentloaded' });
  await sleep(250);
  const root1 = await contentRoot(p1);
  await expandAccordions(p1);
  await sleep(120);
  const text1 = await getTextUnder(p1, root1);
  if (text1.length < 50 || text1.includes('404')) { result.Match = 'NO'; result.Problems = 'no-content-on-DEV'; await p1.close(); await p2.close(); return result; }
  const heads1 = await getHeadings(p1, root1);
  const links1 = await getLinks(p1, root1);
  const imgs1  = await getImages(p1, root1);

  // TEST
  await p2.goto(testUrl, { waitUntil: 'domcontentloaded' });
  await sleep(250);
  const root2 = await contentRoot(p2);
  await expandAccordions(p2);
  await sleep(120);
  const text2 = await getTextUnder(p2, root2);
  if (text2.length < 50 || text2.includes('404')) { result.Match = 'NO'; result.Problems = 'no-content-on-TEST'; await p1.close(); await p2.close(); return result; }
  const heads2 = await getHeadings(p2, root2);
  const links2 = await getLinks(p2, root2);
  const imgs2  = await getImages(p2, root2);

  result.DevChars  = text1.length;
  result.TestChars = text2.length;

  const contentSame = sameish(text1, text2);
  let detailedDiff = null;
  if (!contentSame) {
    result.DiffPreview = summarizeTextDiff(text1, text2);
    detailedDiff = getDetailedDiff(text1, text2);
  }

  const linkSetDiff = setDiff(links1.norm, links2.norm);
  const linksDiffer = linkSetDiff.onlyA.length || linkSetDiff.onlyB.length;

  const linkProblems = [
    ...(await probeLinks(ctx.request, links1.abs, hostDev)),
    ...(await probeLinks(ctx.request, links2.abs, hostTest))
  ];
  const imgProblems = [
    ...(await probeImages(ctx.request, imgs1, hostDev)),
    ...(await probeImages(ctx.request, imgs2, hostTest))
  ];
  const btnProblems = [
    ...(await checkButtons(p1, root1, PROBE_BUTTONS)),
    ...(await checkButtons(p2, root2, PROBE_BUTTONS))
  ];
  const consoleProblems = [
    ...consoleDev.map(e => `console DEV: ${e}`),
    ...consoleTest.map(e => `console TEST: ${e}`)
  ];

  const problems = [...linkProblems, ...imgProblems, ...btnProblems, ...consoleProblems];

  if (!contentSame || linksDiffer || problems.length) {
    result.Match = 'NO';
    const info = [];
    
    // Add detailed content difference to problems
    if (!contentSame && detailedDiff) {
      info.push(`CONTENT DIFF: ${detailedDiff}`);
    }
    
    if (linksDiffer) {
      if (linkSetDiff.onlyA.length) info.push(`links only in DEV: ${linkSetDiff.onlyA.slice(0,6).join(' | ')}`);
      if (linkSetDiff.onlyB.length) info.push(`links only in TEST: ${linkSetDiff.onlyB.slice(0,6).join(' | ')}`);
    }
    result.Problems = [...problems, ...info].join(' || ');
  }

  await p1.close(); await p2.close();
  return result;
}

/* ---------- Runner ---------- */
(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext();

  let cases = [];

  if (DEV_URL && TEST_URL) {
    cases = [{ label: 'single', dev: DEV_URL, test: TEST_URL }];
  } else {
    console.log('Discovering valid Subject × Grade × Area combos on DEV…');
    const combos = await discoverCombos(ctx, DEV_BASE);
    if (!combos.length) {
      console.error('No valid combos discovered on DEV. Check base URL or page structure.');
      process.exit(2);
    }
    cases = combos.map(c => ({
      label: `${c.subject}_${c.grade}_${c.area}`,
      dev: `${DEV_BASE}/results/?subject=${encodeURIComponent(c.subject)}&grade=${encodeURIComponent(c.grade)}&area=${encodeURIComponent(c.area)}`,
      test: `${TEST_BASE}/results/?subject=${encodeURIComponent(c.subject)}&grade=${encodeURIComponent(c.grade)}&area=${encodeURIComponent(c.area)}`
    }));
    console.log(`Found ${cases.length} valid combos.`);
  }

  const results = [];
  let i = 0;
  const N = Math.max(1, Math.min(WORKERS, cases.length));
  async function worker() {
    while (i < cases.length) {
      const idx = i++;
      const c = cases[idx];
      const r = await comparePair(ctx, c.dev, c.test, c.label);
      results.push(r);
      const tag = (r.Match === 'YES' && !r.Problems) ? 'OK   ' : 'DIFF/ISSUE';
      console.log(`${tag} -> ${c.label}`);
      
      // Show specific differences if found
      if (r.Match === 'NO' && r.Problems) {
        // Extract content differences specifically
        const contentDiffMatch = r.Problems.match(/CONTENT DIFF: ([^|]+(?:\|\|[^|]+)*)/);
        if (contentDiffMatch) {
          console.log(`         └─ ${contentDiffMatch[1].slice(0, 300)}`);
        } else if (r.Problems.length > 0) {
          // Show first part of problems
          const problemPreview = r.Problems.slice(0, 200);
          console.log(`         └─ ${problemPreview}${r.Problems.length > 200 ? '...' : ''}`);
        }
      }
    }
  }
  await Promise.all(Array.from({ length: N }, worker));

  const failing = results.filter(r => r.Match === 'NO' || r.Problems);
  const csvWriter = createObjectCsvWriter({
    path: 'report.csv',
    header: [
      { id: 'label',       title: 'Label' },
      { id: 'Match',       title: 'Match' },
      { id: 'DevURL',      title: 'DevURL' },
      { id: 'TestURL',     title: 'TestURL' },
      { id: 'DevChars',    title: 'DevChars' },
      { id: 'TestChars',   title: 'TestChars' },
      { id: 'Problems',    title: 'Problems' },
      { id: 'DiffPreview', title: 'DiffPreview' }
    ]
  });
  await csvWriter.writeRecords(failing);
  await browser.close();

  if (failing.length) {
    console.log(`\nReport saved: report.csv (items needing review: ${failing.length})`);
  } else {
    console.log('\nAll cases matched and no issues detected.');
  }
})().catch(e => { console.error('Fatal error:', e); process.exit(1); });
