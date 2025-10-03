// tests/config.ts
export const DEV  = 'https://id.dev.migrate.startingsmarter.org';
export const TEST = 'https://id.test.migrate.startingsmarter.org';

export const SUBJECTS = ['ela','math'] as const;
export const GRADES   = ['grade-03','grade-04','grade-05','grade-06','grade-07','grade-08','high-school'] as const;
export const AREAS    = ['listening','reading','writing','research'] as const;

export const build = (base: string, s: string, g: string, a: string) =>
  `${base}/results/?subject=${s}&grade=${g}&area=${a}`;

export const CONTENT_ROOT = 'main'; // tighten later if you have a better selector
