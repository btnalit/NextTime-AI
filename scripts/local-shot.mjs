#!/usr/bin/env node
// scripts/local-shot.mjs — looks at console pages on the local stack (scripts/local-stack.mjs up)
// the way a UX reviewer does: light and dark, 1440 and 390 wide, one PNG each, and for each what a
// picture hides: boxes that scroll sideways, text a box cuts off, console errors, 403s, text without
// enough contrast.
//
//   node scripts/local-shot.mjs <output dir> [--as owner|admin|operator] [--lang zh|en] '#/work/goals' ...
//
// It reports and never fails on a finding: what is old and what the change brought is the
// author's to tell. For a page behind clicks, write a spec instead (packages/web/e2e/journeys) or
// import `signIn` and `openPage` from here in a throwaway script outside the repository.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PREINSTALLED_CHROMIUM, REPO, STATE, parseEnv, readIfThere } from './local-stack.mjs';

const BASE = 'https://127.0.0.1:8443';
const VARIANTS = [
  ['light', 1440],
  ['dark', 1440],
  ['light', 390],
  ['dark', 390],
];

/** `argv` after the script's name; throws with the usage when there is nothing to look at. */
export function parseArgs(argv) {
  const rest = [...argv];
  const option = (name, allowed) => {
    const at = rest.indexOf(name);
    if (at === -1) return allowed[0];
    const [, value] = rest.splice(at, 2);
    if (!allowed.includes(value)) throw new Error(`${name} takes ${allowed.join(' or ')}`);
    return value;
  };
  const as = option('--as', ['owner', 'admin', 'operator']);
  const lang = option('--lang', ['zh', 'en']);
  const [out, ...routes] = rest;
  if (!out || routes.length === 0 || routes.some((route) => !route.startsWith('#/'))) {
    throw new Error("usage: local-shot.mjs <output dir> [--as owner|admin|operator] [--lang zh|en] '#/route' ...");
  }
  return { out, as, lang, routes };
}

export const shotName = (route, theme, width) =>
  `${route.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '')}-${theme}-${width}.png`;

const fromWeb = createRequire(join(REPO, 'packages/web/package.json'));

export function launch() {
  const { chromium } = fromWeb('@playwright/test');
  return chromium.launch(existsSync(PREINSTALLED_CHROMIUM) ? { executablePath: PREINSTALLED_CHROMIUM } : {});
}

/** Signs in and returns what `openPage` needs, kept for the next call. The admin's first sign-in
 *  forces a new password: the one e2e/lib/auth.ts `loginAsAdmin` also uses. The operator goes in
 *  by API key: login.spec.ts needs their temporary password untouched. */
export async function signIn(browser, as = 'owner') {
  if (as === 'operator') return { apiKey: parseEnv(readFileSync(join(STATE, 'github.env'), 'utf8')).WEB_E2E_API_KEY_B };
  const file = join(STATE, `session-${as}.json`);
  if (readIfThere(file) !== null) {
    const kept = await browser.newContext({ storageState: file, ignoreHTTPSErrors: true });
    const me = await kept.request.get(`${BASE}/api/auth/me`);
    await kept.close();
    if (me.ok()) return file;
  }
  const env = parseEnv(readFileSync(join(STATE, 'github.env'), 'utf8'));
  const passwords =
    as === 'admin'
      ? [`${env.WEB_E2E_ADMIN_INITIAL_PASSWORD}-changed`, env.WEB_E2E_ADMIN_INITIAL_PASSWORD]
      : [env.WEB_E2E_OWNER_PASSWORD];
  const login = as === 'admin' ? env.WEB_E2E_ADMIN_LOGIN : env.WEB_E2E_OWNER_LOGIN;
  const context = await browser.newContext({ ignoreHTTPSErrors: true, locale: 'zh-CN' });
  const page = await context.newPage();
  await page.goto(BASE);
  const shell = page.getByTestId('ws-status');
  const change = page.getByTestId('change-password-title');
  const refused = page.getByText('登录名或密码不正确');
  for (const password of passwords) {
    await page.locator('#login-name').fill(login);
    await page.locator('#login-password').fill(password);
    const answered = page.waitForResponse((response) => response.url().endsWith('/api/auth/login'));
    await page.getByTestId('login-submit').click();
    if (!(await answered).ok()) continue;
    await shell.or(change).first().waitFor({ timeout: 20_000 });
    if (await change.isVisible()) {
      await page.locator('#cp-current-password').fill(password);
      await page.locator('#cp-new-password').fill(passwords[0]);
      await page.locator('#cp-confirm-password').fill(passwords[0]);
      await page.getByTestId('change-password-submit').click();
      await shell.waitFor({ timeout: 20_000 });
    }
    writeFileSync(file, JSON.stringify(await context.storageState()), { mode: 0o600 });
    await context.close();
    return file;
  }
  throw new Error(`could not sign in as ${as}${(await refused.isVisible()) ? ' (password refused)' : ''}`);
}

/** A signed-in page with the console's own language and theme set. */
export async function openPage(browser, signedIn, { theme = 'light', width = 1440, lang = 'zh' } = {}) {
  const context = await browser.newContext({
    storageState: signedIn.apiKey ? undefined : signedIn,
    ignoreHTTPSErrors: true,
    viewport: { width, height: width < 700 ? 844 : 900 },
    colorScheme: theme,
    reducedMotion: 'reduce',
    deviceScaleFactor: 2,
    locale: lang === 'en' ? 'en-US' : 'zh-CN',
  });
  await context.addInitScript(
    ([l, t, key]) => {
      localStorage.setItem('nexttime.lang', l);
      localStorage.setItem('nexttime.theme', t);
      if (key) sessionStorage.setItem('nexttime.apiKey', key);
    },
    [lang, theme, signedIn.apiKey],
  );
  const page = await context.newPage();
  await page.goto(BASE);
  // Attached, not visible: on a narrow page it sits in the closed drawer.
  await page.locator('[data-testid="ws-status"][data-status="connected"]').waitFor({ state: 'attached', timeout: 20_000 });
  return page;
}

/** Runs in the page. What the document's own width does not show, because the shell and its cards
 *  clip: the boxes that scroll sideways (a wide table may, a pane or the page may not) and text
 *  that a box cuts without an ellipsis. */
function clipped() {
  const sideways = [];
  for (const el of document.querySelectorAll('*')) {
    const past = el.scrollWidth - el.clientWidth;
    const scrolls = el === document.documentElement || /auto|scroll/.test(getComputedStyle(el).overflowX);
    if (past > 1 && scrolls && el.checkVisibility()) {
      sideways.push(`${el.tagName.toLowerCase()}.${[...el.classList].join('.')} by ${past}px`);
    }
  }
  const cut = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (!node.data.trim() || !node.parentElement?.checkVisibility()) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    const { right } = range.getBoundingClientRect();
    for (let el = node.parentElement; el; el = el.parentElement) {
      const style = getComputedStyle(el);
      if (style.overflowX === 'visible') continue;
      if (/auto|scroll/.test(style.overflowX) || style.textOverflow === 'ellipsis') break;
      // A box of a pixel or two is text for screen readers.
      if (el.clientWidth > 2 && right > el.getBoundingClientRect().right + 1) {
        cut.push(node.data.trim().slice(0, 60));
        break;
      }
    }
  }
  return { sideways, cut };
}

async function shoot(browser, state, { out, lang, routes }, [theme, width]) {
  const { AxeBuilder } = fromWeb('@axe-core/playwright');
  const page = await openPage(browser, state, { theme, width, lang });
  const problems = [];
  page.on('console', (message) => message.type() === 'error' && problems.push(message.text().slice(0, 160)));
  page.on('pageerror', (error) => problems.push(String(error).slice(0, 160)));
  page.on('response', (response) => response.status() === 403 && problems.push(`403 ${new URL(response.url()).pathname}`));
  const lines = [];
  for (const route of routes) {
    await page.evaluate((hash) => {
      location.hash = hash;
    }, route);
    await page.waitForLoadState('networkidle').catch(() => {});
    await page.waitForTimeout(400);
    const file = join(out, shotName(route, theme, width));
    await page.screenshot({ path: file });
    const { sideways, cut } = await page.evaluate(clipped);
    const axe = await new AxeBuilder({ page }).withRules(['color-contrast']).analyze();
    const faint = axe.violations.flatMap((violation) => violation.nodes.map((node) => node.target.join(' ')));
    lines.push(
      `${file}\n  sideways ${sideways.length}, cut off ${cut.length}, errors ${problems.length}, low contrast ${faint.length}`,
      ...problems.splice(0).map((problem) => `  error: ${problem}`),
      ...sideways.map((box) => `  scrolls sideways: ${box}`),
      ...cut.slice(0, 5).map((text) => `  cut off: ${text}`),
      ...faint.slice(0, 5).map((target) => `  low contrast: ${target}`),
    );
  }
  await page.context().close();
  return lines;
}

async function main(argv) {
  const options = parseArgs(argv);
  mkdirSync(options.out, { recursive: true });
  const browser = await launch();
  try {
    const state = await signIn(browser, options.as);
    const reports = await Promise.all(VARIANTS.map((variant) => shoot(browser, state, options, variant)));
    console.log(reports.flat().join('\n'));
  } finally {
    await browser.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv.slice(2)).catch((error) => {
    console.error(`local-shot: ${error.message}`);
    process.exit(1);
  });
}
