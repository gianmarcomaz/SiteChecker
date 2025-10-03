// tests/utils.ts
import crypto from 'crypto';
import { expect, Page, APIRequestContext } from '@playwright/test';

export const norm = (s: string) =>
  s.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ')
   .replace(/\b(last updated|updated on)[:\s]*\w+\s+\d{1,2},\s+\d{4}/ig, '')
   .trim().toLowerCase();

export const md5 = (s: string) => crypto.createHash('md5').update(s).digest('hex');

export async function contentText(page: Page, rootSel: string) {
  await page.waitForSelector(rootSel, { state: 'visible', timeout: 15000 });
  return norm(await page.locator(rootSel).innerText());
}

export async function linkSets(page: Page, rootSel: string) {
  const abs = await page.locator(`${rootSel} a[href]`).evaluateAll((as: HTMLAnchorElement[]) =>
    Array.from(new Set(as.map(a => a.href))));
  const normed = abs.map(h => {
    try {
      const u = new URL(h);
      const deny = new Set(['utm_source','utm_medium','utm_campaign','utm_term','utm_content','gclid','fbclid','_ga','_gl','_gid']);
      const q = new URLSearchParams();
      u.searchParams.forEach((v, k) => { if (!deny.has(k)) q.set(k, v); });
      return `${u.pathname}${q.toString() ? `?${q.toString()}` : ''}${u.hash || ''}`;
    } catch { return h; }
  });
  return { abs, norm: Array.from(new Set(normed)) };
}

export function diffSet(a: string[], b: string[]) {
  const A = new Set(a), B = new Set(b);
  return {
    onlyA: [...A].filter(x => !B.has(x)),
    onlyB: [...B].filter(x => !A.has(x))
  };
}

export async function probeLinks(api: APIRequestContext, abs: string[]) {
  const bad: string[] = [];
  for (const url of abs.slice(0, 80)) {
    try {
      const r = await api.get(url, { timeout: 10000 });
      if (!r.ok()) bad.push(`${r.status()} ${url}`);
    } catch { bad.push(`ERR ${url}`); }
  }
  return bad;
}
