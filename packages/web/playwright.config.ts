import { defineConfig, devices } from '@playwright/test';

/**
 * CI runs the suite in two parts at once, each against a stack of its own (`E2E_PART`,
 * `.github/workflows/e2e.yml`; legacy 694). Part 1 is `00-gates/` and the spec files directly under
 * `e2e/` whose names start with a–g; part 2 is every other file, so a new file is always in exactly
 * one. In file order part 1 is the beginning of the suite, so its specs — the screenshot gates on a
 * fresh workspace first of all — see exactly what they see in a whole run, and part 2 keeps the
 * order the projects below pin. Not Playwright's `--shard`: with `dependencies` it runs the projects
 * depended on whole in every shard. Unset (a local run): everything.
 */
const PART_1 = /[\\/]e2e[\\/](?:00-gates[\\/]|[a-g])[^\\/]*\.spec\.ts$/;
const PART = process.env.E2E_PART;
if (PART !== undefined && PART !== '1' && PART !== '2') {
  throw new Error(`E2E_PART is ${JSON.stringify(PART)}: 1, 2 or unset`);
}

/**
 * playwright.config.ts: config for the opt-in acceptance suite (`packages/web/e2e/*.spec.ts`,
 * docs/development-tasks.md S1.8 deliverable 3). Not part of `pnpm -r test`/the `quality`/`test`
 * CI jobs (no browser, no kernel there) — run via `pnpm --filter @nexttime/web e2e`, either by
 * hand against a host you started yourself (see README.md "End-to-end (Playwright)") or by
 * `.github/workflows/e2e.yml`, which brings up a throwaway `AGENT_RUNTIME=fake` stack in the CI
 * runner itself and passes:
 *   - `WEB_E2E_BASE_URL`: the running web app's origin (e.g. `http://127.0.0.1:5173` for
 *     `pnpm --filter @nexttime/web dev`, proxying `/api`/`/ws` to a kernel — see vite.config.ts —
 *     or a caddy origin, `https://<host>:8443`, against a full deployment / the CI stack).
 *   - `WEB_E2E_API_KEY`: a valid API key (human channel) for that kernel's workspace, with a
 *     kernel started `AGENT_RUNTIME=fake` (packages/kernel/src/index.ts) so the acceptance flow's
 *     "see a streamed reply" step has a deterministic, real-time-independent reply to wait for
 *     (packages/kernel/src/application/host-bridge/fake-runtime.ts echoes the prompt back).
 *
 * See README.md's "End-to-end (Playwright)" section for exact commands, docs/runbooks/
 * web-console.md's "CI（Playwright）" section for how `.github/workflows/e2e.yml` wires this up,
 * and how S1.10's `scripts/accept_s1.sh` bootstraps the same kind of workspace by hand.
 */
export default defineConfig({
  testDir: './e2e',
  timeout: 30_000,
  expect: {
    timeout: 10_000,
    // S8 W1-B (docs/development-tasks.md §5e F5, e2e/00-gates/screenshot.spec.ts's own doc
    // comment), legacy 1137: no pixel may differ. Measured on #1863, not assumed: eight runners took
    // all 156 images, and two takes of an image differed only where a member's random id was not
    // masked (it is now); every other image did not differ by a single pixel, while a changed digit
    // is only 2 to 11 of them. Playwright's own per-pixel colour threshold (0.2) still applies, so
    // an imperceptible shade does not count. Until then this was 1% of the frame (6,912 to 12,960 pixels), which let 125 of 156 baselines fall
    // behind the console unseen (#1833). Raise it only on evidence (two runs of the same commit
    // that differ, with what differs named), and as a pixel count, never a share of the frame: the
    // same change is a different share at each width (legacy 1136).
    toHaveScreenshot: { maxDiffPixels: 0 },
  },
  fullyParallel: false,
  // Every spec here drives one shared kernel/Postgres (a real deployment, or the throwaway CI
  // stack) and several assume exclusive access to server-side state a second concurrent test
  // could perturb (e.g. approvals.spec.ts's own "the most recently created Chat" — see its doc
  // comment). `fullyParallel: false` alone only serializes tests *within* one file; Playwright's
  // default worker count still runs separate spec files concurrently. Forced to 1 after the first
  // real `.github/workflows/e2e.yml` run showed chat.spec.ts's Turn taking long enough under a
  // second worker's concurrent CPU/DB load on a shared runner to blow its own 15s settle timeout
  // — this suite's total runtime is small enough that trading a little wall-clock time for
  // determinism is the right call.
  workers: 1,
  // One retry in CI only (W7, e2e.yml's own comment): a retried-then-passed test is reported as
  // "flaky" in the always-uploaded HTML report rather than failing a required check outright; a
  // local run keeps 0 so a real regression is never masked while iterating.
  retries: process.env.CI ? 1 : 0,
  // Fail fast when something breaks the whole suite at once (a renamed sign-in button once made
  // every test after the first wait out its full 90 s slow-test timeout, twice, and the job ran
  // for 25+ minutes before anyone cancelled it). In CI the run stops after a handful of failed
  // tests, and the whole run has a ceiling well under the job's own `timeout-minutes` so the
  // report still gets uploaded. A baseline-regeneration run (E2E_GATE_UPDATE_BASELINE) keeps
  // going: it is expected to differ everywhere and its job is to write every baseline.
  maxFailures: process.env.CI && !process.env.E2E_GATE_UPDATE_BASELINE ? 6 : 0,
  // The ceiling's minutes come from e2e.yml (E2E_SUITE_MINUTES), which also warns when a run used
  // more than 70% of them (legacy 684: the suite had grown to 11 of the old 12 minutes).
  globalTimeout: process.env.CI ? (Number(process.env.E2E_SUITE_MINUTES) || 17) * 60_000 : 0,
  // CI additionally gets an HTML report written to disk (never auto-opened — `open: 'never'`) so
  // `.github/workflows/e2e.yml` has something to upload as an artifact on failure; local runs stay
  // console-only, matching this suite's existing convention.
  reporter: process.env.CI
    ? [['list'], ['html', { open: 'never', outputFolder: 'playwright-report' }]]
    : [['list']],
  use: {
    baseURL: process.env.WEB_E2E_BASE_URL,
    trace: 'retain-on-failure',
    // A click or fill on an element that never appears fails here, not at the end of the test's
    // own (possibly test.slow()-tripled) timeout. Long waits are explicit `expect(...)` timeouts.
    actionTimeout: 20_000,
    navigationTimeout: 30_000,
    // Every target this suite runs against — a `docker compose up` deployment or the CI stack —
    // serves the web UI through caddy's own internal-CA, self-signed TLS (deploy/caddy/Caddyfile
    // `tls internal { on_demand }`; docs/runbooks/web-console.md), never a publicly trusted cert.
    // Relaxing verification here (once, for every test) is the documented alternative to
    // importing that internal root CA into the runner's trust store.
    ignoreHTTPSErrors: true,
    // S8 W1-B determinism (e2e/lib/determinism.ts): applies to every spec, not just 00-gates/ —
    // harmless for the other 16 (none of them assert on animation/locale/scale-factor behaviour).
    // Legacy 487: a context option, so it goes under `contextOptions` — as a bare `use` key (no
    // such test option) it was never applied, which only the e2e typecheck could tell.
    contextOptions: { reducedMotion: 'reduce' },
    deviceScaleFactor: 1,
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
  },
  // S8 W1-B: flat, greppable screenshot filenames ("page × width at a glance" — the task's own
  // wording) instead of Playwright's default nested `<file>-snapshots/<name>-<project>-<platform>
  // .png`. The project/platform suffix is dropped on purpose — every gate screenshot is captured
  // by exactly one project (`chromium`) on exactly one platform (the CI runner e2e.yml pins;
  // baselines are never generated locally, see 00-gates/'s own README section in
  // docs/runbooks/web-console.md), so keeping them would only add churn-free-but-noisy path
  // segments to every filename.
  snapshotPathTemplate: '{testDir}/00-gates/__screenshots__/{arg}{ext}',
  // Two projects for one browser, purely to pin file order. Playwright discovers spec files
  // alphabetically (`approvals`, `chat`, `explorer`, `governance`, `login`, `workspaces`), and
  // login.spec.ts's last test deliberately locks the `admin` account for five minutes
  // (`LOGIN_LOCK_MINUTES`, packages/kernel/src/application/identity/users.ts) — which
  // workspaces.spec.ts, alphabetically after it, would then run head-first into on its own `admin`
  // sign-in. `dependencies` is the documented way to say "this project runs after that one": every
  // other spec runs in `chromium`, login.spec.ts alone in `chromium-login` behind it. Note the
  // trade this makes: a genuine failure anywhere in `chromium` now *skips* `chromium-login` rather
  // than running it and reporting both.
  //
  // Batch C (docs/test-coverage-gaps-2026-11-06.md §5.4): `e2e/resilience/` restarts the kernel
  // under an open page, so it runs last of all, behind `chromium-login`, where nothing else can
  // see the restart. Its specs skip themselves unless CI gave them E2E_RESTART_KERNEL_CMD.
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
      ...(PART === '1' ? { testMatch: PART_1 } : {}),
      testIgnore: [/login\.spec\.ts$/, /[\\/]resilience[\\/]/, ...(PART === '2' ? [PART_1] : [])],
    },
    {
      name: 'chromium-login',
      use: { ...devices['Desktop Chrome'] },
      testMatch: /login\.spec\.ts$/,
      dependencies: ['chromium'],
    },
    {
      name: 'resilience',
      use: { ...devices['Desktop Chrome'] },
      testMatch: /[\\/]resilience[\\/].*\.spec\.ts$/,
      dependencies: ['chromium-login'],
    },
    // The two that run last are in part 2, behind the rest of it.
  ].filter((project) => PART !== '1' || project.name === 'chromium'),
});
