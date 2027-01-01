// @vitest-environment jsdom
import type {
  LlmProviderListWire,
  LlmProviderWire,
  PlatformSettingsWire,
  PlatformWorkspaceWire,
} from '@nexttime/shared';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CapabilityCaller } from '../../lib/clients.js';
import { tipOf } from '../kit/info-tip.test-helpers.js';
import { openRowMenu, pickRowAction } from '../kit/row-menu.test-helpers.js';
import { PlatformModelsPage } from './PlatformModelsPage.js';

afterEach(cleanup);

/**
 * PlatformModelsPage.test: the S6-B page against a scripted kernel (`issue_llm_admin_token`
 * only) and a scripted llm-proxy (`fetchImpl`): the table with the honest credential state, the
 * create drawer producing exactly the wire input (no key field), the structured test result, the
 * tiered confirms for disable / delete, the store-unwritable notice, and the operator step for a
 * missing credential.
 */

/** A model with no limits set by an administrator (legacy 1193). */
const NO_LIMITS = { contextWindowTokens: null, outputLimitTokens: null };

function provider(overrides: Partial<LlmProviderWire> = {}): LlmProviderWire {
  return {
    id: 'openai',
    displayName: 'OpenAI',
    api: 'openai-completions',
    upstreamBaseUrl: 'https://api.openai.example',
    authHeader: 'authorization',
    authScheme: 'Bearer',
    apiKeyEnv: 'OPENAI_API_KEY',
    credentialPresent: true,
    credentialSource: 'env',
    enabled: true,
    source: 'file',
    overridesFile: false,
    models: [
      { id: 'gpt-large', displayName: 'GPT Large', cost: null, vision: false, ...NO_LIMITS },
    ],
    modelLimits: [],
    compactAtTokens: null,
    lastTest: null,
    createdAt: null,
    updatedAt: null,
    ...overrides,
  };
}

function listWire(
  items: LlmProviderWire[],
  overrides: Partial<LlmProviderListWire> = {},
): LlmProviderListWire {
  return {
    items,
    modelsJsonWrittenAt: null,
    modelsJsonError: null,
    storeWritable: true,
    ...overrides,
  };
}

function platformSettings(overrides: Partial<PlatformSettingsWire> = {}): PlatformSettingsWire {
  return {
    siteName: 'NextTime',
    announcement: '',
    instanceInstructions: '',
    defaultWorkspaceId: null,
    defaultEntryModel: null,
    defaultDailyCallLimit: null,
    defaultMonthlyTokenBudget: null,
    defaultPlatformRole: 'user',
    passwordMinLength: 8,
    activeRuntimeImage: null,
    defaultModules: [],
    triggersEnabled: false,
    triggerMinIntervalMinutes: 15,
    triggerActiveLimitPerPerson: 5,
    triggerPromptBudget: {
      maxTokens: 200_000,
      maxSteps: 3,
      maxRevisions: 0,
      maxWallClockSeconds: 1800,
    },
    attachmentsEnabled: false,
    attachmentImagesEnabled: false,
    attachmentDocumentsEnabled: false,
    attachmentLimits: {
      maxFileBytes: 20 * 1024 * 1024,
      maxImageBytes: 5 * 1024 * 1024,
      maxFilesPerMessage: 5,
      maxImagesPerMessage: 4,
      maxBytesPerMessage: 40 * 1024 * 1024,
      inlineMaxChars: 8000,
    },
    attachmentRetentionDaysAfterArchive: 30,
    envAdmins: [],
    version: 1,
    updatedAt: null,
    ...overrides,
  };
}

/** `DefaultModelControl` (S7-E E5) shares this page's `http` prop, so every render exercises
 *  `get_platform_settings` / `list_platform_models` too — scripted with sensible defaults here
 *  (an empty catalog, no default model set) so the six pre-existing provider-table cases below
 *  need no changes; `handlers` overrides one or more names for the tests that care about the
 *  control itself (below). */
function scriptedHttp(
  handlers: Partial<Record<string, (params: unknown) => unknown>> = {},
): CapabilityCaller & { readonly mints: () => number } {
  let mints = 0;
  return {
    mints: () => mints,
    call: vi.fn(async (name: string, params?: unknown) => {
      if (handlers[name]) return handlers[name]?.(params);
      if (name === 'issue_llm_admin_token') {
        mints += 1;
        return {
          token: 'jwt',
          url: '/api/llm-admin',
          jti: '11111111-2222-4333-8444-555555555555',
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
        };
      }
      if (name === 'get_platform_settings') return platformSettings();
      if (name === 'list_platform_models') return { items: [] };
      throw new Error(`unscripted capability ${name}`);
    }) as CapabilityCaller['call'],
  };
}

type Route = (body: unknown) => { status: number; body?: unknown };

function scriptedProxy(routes: Record<string, Route>) {
  const calls: Array<{
    method: string;
    path: string;
    body: unknown;
    headers: Record<string, string>;
  }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const method = init?.method ?? 'GET';
    const path = String(input).replace('/api/llm-admin', '');
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ method, path, body, headers });
    const route = routes[`${method} ${path}`];
    if (!route) throw new Error(`unscripted proxy route ${method} ${path}`);
    const out = route(body);
    return new Response(out.body === undefined ? null : JSON.stringify(out.body), {
      status: out.status,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { fetchImpl, calls };
}

function renderPage(http: CapabilityCaller, fetchImpl: typeof fetch) {
  return render(<PlatformModelsPage http={http} fetchImpl={fetchImpl} />);
}

describe('PlatformModelsPage', () => {
  it('P0-3: arriving with ?new=provider opens 新增供应商 and drops the query', async () => {
    window.history.replaceState(null, '', '#/platform/models?new=provider');
    const http = scriptedHttp();
    const proxy = scriptedProxy({
      'GET /providers': () => ({ status: 200, body: listWire([]) }),
    });
    renderPage(http, proxy.fetchImpl);
    expect(await screen.findByTestId('provider-form')).toBeTruthy();
    expect(window.location.hash).toBe('#/platform/models');
    window.history.replaceState(null, '', '#/');
  });

  it('legacy 153 ③: a preset whose id is taken offers to edit the existing provider', async () => {
    const http = scriptedHttp();
    const proxy = scriptedProxy({
      'GET /providers': () => ({
        status: 200,
        body: listWire([provider({ id: 'deepseek', displayName: 'DeepSeek' })]),
      }),
    });
    renderPage(http, proxy.fetchImpl);
    await screen.findByTestId('providers-table');

    fireEvent.click(screen.getByTestId('provider-create'));
    const form = await screen.findByTestId('provider-form');
    fireEvent.click(within(form).getByTestId('provider-preset-deepseek'));
    expect(within(form).getByText(/换一个 ID，或编辑现有的那个/)).toBeTruthy();
    fireEvent.click(within(form).getByTestId('provider-edit-existing'));

    const edit = await screen.findByTestId('provider-edit-drawer');
    expect((within(edit).getByTestId('provider-id') as HTMLInputElement).value).toBe('deepseek');
    expect(screen.queryByTestId('provider-create-drawer')).toBeNull();
  });

  // #530 必修 2: a model picker's 去测试供应商 lands on that provider's drawer (连通性测试, 密钥).
  it('arriving with ?provider=<id> opens that provider’s drawer on its test panel and drops the query', async () => {
    window.history.replaceState(null, '', '#/platform/models?provider=acme');
    const http = scriptedHttp();
    const proxy = scriptedProxy({
      'GET /providers': () => ({
        status: 200,
        body: listWire([provider(), provider({ id: 'acme', displayName: 'Acme' })]),
      }),
    });
    renderPage(http, proxy.fetchImpl);
    expect(await screen.findByTestId('provider-test-panel')).toBeTruthy();
    expect(window.location.hash).toBe('#/platform/models');
    expect(screen.getAllByText('Acme').length).toBeGreaterThan(0);
    window.history.replaceState(null, '', '#/');
  });

  it('lists providers with enabled / credential / source facts and mints one token for the burst', async () => {
    const http = scriptedHttp();
    const proxy = scriptedProxy({
      'GET /providers': () => ({
        status: 200,
        body: listWire([
          provider(),
          provider({
            id: 'acme',
            displayName: 'Acme',
            source: 'store',
            credentialPresent: false,
            credentialSource: 'none',
            apiKeyEnv: 'ACME_KEY',
            enabled: false,
            lastTest: {
              providerId: 'acme',
              model: 'm',
              completion: 'ok',
              toolCall: 'error',
              latencyMs: 12,
              error: 'HTTP 400: no tools',
              testedAt: '2026-09-19T00:00:00.000Z',
            },
          }),
        ]),
      }),
    });
    renderPage(http, proxy.fetchImpl);

    const table = await screen.findByTestId('providers-table');
    const openai = within(table).getByTestId('provider-row-openai');
    expect(within(openai).getByTestId('provider-enabled-chip').dataset.status).toBe('untested');
    expect(within(openai).getByTestId('provider-credential').dataset.status).toBe('present');
    expect(within(openai).getByTestId('provider-source').textContent).toBe('yaml');
    const openaiMenu = openRowMenu(openai, 'provider-actions');
    expect(within(openaiMenu).queryByTestId('provider-delete')).toBeNull(); // file rows are not deletable
    fireEvent.keyDown(openaiMenu, { key: 'Escape' });

    const acme = within(table).getByTestId('provider-row-acme');
    expect(within(acme).getByTestId('provider-enabled-chip').dataset.status).toBe('disabled');
    expect(within(acme).getByTestId('provider-credential').textContent).toContain('ACME_KEY');
    expect(within(acme).getByTestId('provider-credential').dataset.status).toBe('missing');
    expect(within(acme).getByTestId('provider-last-test-chip').dataset.status).toBe('degraded');
    const acmeMenu = openRowMenu(acme, 'provider-actions');
    expect(within(acmeMenu).getByTestId('provider-delete')).toBeDefined();
    // Disabled rather than missing, with the reason in the menu itself.
    const acmeTest = within(acmeMenu).getByTestId('provider-test');
    expect(acmeTest.getAttribute('aria-disabled')).toBe('true');
    expect(acmeTest.textContent).toContain('先启用它');

    expect(http.mints()).toBe(1);
    expect(proxy.calls[0]?.headers).toMatchObject({
      authorization: 'Bearer jwt',
      'x-requested-with': 'nexttime',
    });
    // No rewrite has happened in this proxy process yet — no "rewritten" hint.
    expect(screen.queryByTestId('providers-models-json-written')).toBeNull();
  });

  it('legacy 967 stage 5: a provider’s models without a price are counted beside its models', async () => {
    const rate = { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.25 };
    const http = scriptedHttp();
    const proxy = scriptedProxy({
      'GET /providers': () => ({
        status: 200,
        body: listWire([
          provider({
            models: [
              { id: 'gpt-large', displayName: null, cost: rate, vision: false, ...NO_LIMITS },
              { id: 'gpt-small', displayName: null, cost: rate, vision: false, ...NO_LIMITS },
            ],
          }),
          provider({
            id: 'acme',
            displayName: 'Acme',
            models: [
              { id: 'acme-1', displayName: null, cost: rate, vision: false, ...NO_LIMITS },
              { id: 'acme-2', displayName: null, cost: null, vision: false, ...NO_LIMITS },
              { id: 'acme-3', displayName: null, cost: null, vision: false, ...NO_LIMITS },
            ],
          }),
        ]),
      }),
    });
    renderPage(http, proxy.fetchImpl);

    const table = await screen.findByTestId('providers-table');
    const openai = within(table).getByTestId('provider-row-openai');
    expect(within(openai).getByTestId('provider-models').textContent).toBe('2');
    expect(within(openai).queryByTestId('provider-models-unpriced')).toBeNull();

    const acme = within(table).getByTestId('provider-row-acme');
    expect(within(acme).getByTestId('provider-models').textContent).toBe('3');
    const unpriced = within(acme).getByTestId('provider-models-unpriced');
    expect(unpriced.textContent).toBe('2 个没有价格');
    expect(tipOf(unpriced)).toBe(
      'acme-2、acme-3 没有价格：调用它们算不出花费，工作区的日成本上限管不到它们。在「编辑」里每个模型下方填价格。',
    );
  });

  it('creates a provider from the drawer with exactly the wire input (no key), then shows it', async () => {
    const http = scriptedHttp();
    let items = [provider()];
    const proxy = scriptedProxy({
      'GET /providers': () => ({ status: 200, body: listWire(items) }),
      'POST /providers': (body) => {
        const input = body as {
          id: string;
          displayName?: string;
          apiKeyEnv: string;
          models: Array<{ id: string; vision?: boolean }>;
        };
        const created = provider({
          id: input.id,
          displayName: input.displayName ?? input.id,
          apiKeyEnv: input.apiKeyEnv,
          source: 'store',
          credentialPresent: false,
          credentialSource: 'none',
          createdAt: '2026-09-19T00:00:00.000Z',
          updatedAt: '2026-09-19T00:00:00.000Z',
          models: input.models.map((m) => ({
            id: m.id,
            displayName: null,
            cost: null,
            vision: m.vision === true,
            ...NO_LIMITS,
          })),
        });
        items = [...items, created];
        return { status: 201, body: created };
      },
    });
    renderPage(http, proxy.fetchImpl);
    await screen.findByTestId('providers-table');

    fireEvent.click(screen.getByTestId('provider-create'));
    const form = await screen.findByTestId('provider-form');
    fireEvent.change(within(form).getByTestId('provider-id'), { target: { value: 'acme' } });
    fireEvent.change(within(form).getByTestId('provider-display-name'), {
      target: { value: 'Acme' },
    });
    fireEvent.change(within(form).getByTestId('provider-api'), {
      target: { value: 'anthropic-messages' },
    });
    fireEvent.change(within(form).getByTestId('provider-base-url'), {
      target: { value: 'https://acme.example/' },
    });
    fireEvent.change(within(form).getByTestId('provider-api-key-env'), {
      target: { value: 'acme_key' },
    });
    fireEvent.change(within(form).getAllByTestId('provider-model-id')[0] as HTMLElement, {
      target: { value: 'acme-1' },
    });
    fireEvent.click(within(form).getByTestId('provider-model-add'));
    fireEvent.change(within(form).getAllByTestId('provider-model-id')[1] as HTMLElement, {
      target: { value: 'acme-2' },
    });
    fireEvent.change(within(form).getAllByTestId('provider-model-display-name')[1] as HTMLElement, {
      target: { value: 'Acme Two' },
    });
    // Legacy 1012: 能看图 is per model, off until ticked.
    const vision = within(form).getAllByTestId('provider-model-vision') as HTMLInputElement[];
    expect(vision.map((box) => box.checked)).toEqual([false, false]);
    expect(within(form).getByRole('checkbox', { name: '模型 2 能看图' })).toBe(vision[1]);
    fireEvent.click(vision[1] as HTMLInputElement);

    // Choosing the Anthropic kind followed its convention for the auth header.
    expect((within(form).getByTestId('provider-auth-header') as HTMLSelectElement).value).toBe(
      'x-api-key',
    );

    fireEvent.click(within(form).getByTestId('provider-submit'));

    await waitFor(() => expect(screen.queryByTestId('provider-create-drawer')).toBeNull());
    const post = proxy.calls.find((c) => c.method === 'POST');
    expect(post?.body).toEqual({
      id: 'acme',
      displayName: 'Acme',
      api: 'anthropic-messages',
      upstreamBaseUrl: 'https://acme.example',
      authHeader: 'x-api-key',
      authScheme: null,
      apiKeyEnv: 'ACME_KEY',
      models: [
        { id: 'acme-1', displayName: null, cost: null, vision: false, ...NO_LIMITS },
        { id: 'acme-2', displayName: 'Acme Two', cost: null, vision: true, ...NO_LIMITS },
      ],
      compactAtTokens: null,
      enabled: true,
    });
    expect(JSON.stringify(post?.body)).not.toMatch(/apiKey"|secret/);
    await screen.findByTestId('provider-row-acme');
  });

  it('legacy 1012: editing keeps each model’s 能看图 as saved, and unticking it sends false; the drawer says which models take images', async () => {
    const http = scriptedHttp();
    let items = [
      provider({
        id: 'acme',
        displayName: 'Acme',
        source: 'store',
        models: [
          { id: 'acme-vl', displayName: null, cost: null, vision: true, ...NO_LIMITS },
          { id: 'acme-text', displayName: null, cost: null, vision: false, ...NO_LIMITS },
        ],
      }),
    ];
    const proxy = scriptedProxy({
      'GET /providers': () => ({ status: 200, body: listWire(items) }),
      'PUT /providers/acme': (body) => {
        const input = body as { models: Array<{ id: string; vision?: boolean }> };
        items = items.map((p) =>
          p.id === 'acme'
            ? {
                ...p,
                models: input.models.map((m) => ({
                  id: m.id,
                  displayName: null,
                  cost: null,
                  vision: m.vision === true,
                  ...NO_LIMITS,
                })),
              }
            : p,
        );
        return { status: 200, body: items[0] };
      },
    });
    renderPage(http, proxy.fetchImpl);
    const table = await screen.findByTestId('providers-table');

    pickRowAction(table, 'provider-actions', 'provider-open');
    const details = await screen.findByTestId('provider-detail-models');
    expect(within(details).getAllByTestId('provider-detail-model-vision')).toHaveLength(1);
    expect(within(details).getAllByRole('listitem')[0]?.textContent).toContain('能看图');
    expect(within(details).getAllByRole('listitem')[1]?.textContent).not.toContain('能看图');

    pickRowAction(table, 'provider-actions', 'provider-edit');
    const edit = await screen.findByTestId('provider-edit-drawer');
    const vision = within(edit).getAllByTestId('provider-model-vision') as HTMLInputElement[];
    expect(vision.map((box) => box.checked)).toEqual([true, false]);
    fireEvent.click(vision[0] as HTMLInputElement);
    fireEvent.click(within(edit).getByTestId('provider-submit'));

    await waitFor(() => expect(proxy.calls.some((c) => c.method === 'PUT')).toBe(true));
    const put = proxy.calls.find((c) => c.method === 'PUT');
    expect((put?.body as { models: unknown }).models).toEqual([
      { id: 'acme-vl', displayName: null, cost: null, vision: false, ...NO_LIMITS },
      { id: 'acme-text', displayName: null, cost: null, vision: false, ...NO_LIMITS },
    ]);
  });

  it('legacy 1104: a new model’s price is typed under its row; a partial price holds the save and says which', async () => {
    const http = scriptedHttp();
    let items = [provider()];
    const proxy = scriptedProxy({
      'GET /providers': () => ({ status: 200, body: listWire(items) }),
      'POST /providers': (body) => {
        const created = provider({ ...(body as Partial<LlmProviderWire>), source: 'store' });
        items = [...items, created];
        return { status: 201, body: created };
      },
    });
    renderPage(http, proxy.fetchImpl);
    await screen.findByTestId('providers-table');

    fireEvent.click(screen.getByTestId('provider-create'));
    const form = await screen.findByTestId('provider-form');
    fireEvent.change(within(form).getByTestId('provider-id'), { target: { value: 'acme' } });
    fireEvent.change(within(form).getByTestId('provider-base-url'), {
      target: { value: 'https://acme.example/' },
    });
    fireEvent.change(within(form).getByTestId('provider-api-key-env'), {
      target: { value: 'ACME_KEY' },
    });
    fireEvent.change(within(form).getAllByTestId('provider-model-id')[0] as HTMLElement, {
      target: { value: 'acme-1' },
    });
    fireEvent.click(within(form).getByTestId('provider-model-add'));
    fireEvent.change(within(form).getAllByTestId('provider-model-id')[1] as HTMLElement, {
      target: { value: 'acme-2' },
    });
    const summaries = within(form).getAllByTestId('provider-model-price-summary');
    expect(summaries.map((s) => s.dataset.state)).toEqual(['none', 'none']);
    expect(summaries[0]?.textContent).toContain('未设');

    const prices = within(form).getAllByTestId('provider-model-price');
    const first = within(prices[0] as HTMLElement);
    expect(first.getByRole('textbox', { name: '模型 1 的缓存读取价格' })).toBe(
      first.getByTestId('provider-model-price-cacheRead'),
    );
    // Legacy 1138: an empty rate shows nothing that reads as a value typed (0 is a real cache
    // rate), and what the four rates mean is said once above the models; each row gives the unit.
    expect(
      first.getByTestId('provider-model-price-cacheRead').getAttribute('placeholder'),
    ).toBeNull();
    expect(within(form).getAllByTestId('provider-model-price-hint')).toHaveLength(1);
    const units = within(form).getAllByTestId('provider-model-price-unit');
    expect(units).toHaveLength(2);
    for (const unit of units) expect(unit.textContent).toMatch(/^美元 \/ 每百万/);
    expect(units[0]?.textContent).not.toContain('缓存');
    fireEvent.change(first.getByTestId('provider-model-price-input'), { target: { value: '$3' } });
    fireEvent.change(first.getByTestId('provider-model-price-output'), { target: { value: '15' } });

    // Two of four: not saved, and the button says what is left.
    expect(summaries[0]?.dataset.state).toBe('invalid');
    expect(first.getByTestId('provider-model-price-error').textContent).toContain('四项都要填');
    expect(first.getByTestId('provider-model-price-cacheRead').getAttribute('aria-invalid')).toBe(
      'true',
    );
    expect(first.getByTestId('provider-model-price-input').getAttribute('aria-invalid')).toBeNull();
    expect((within(form).getByTestId('provider-submit') as HTMLButtonElement).disabled).toBe(true);
    // Legacy 1138: named by the model's id, which the row shows; rows carry no number.
    expect(within(form).getByTestId('provider-form-missing').textContent).toContain(
      '填完 acme-1 的价格',
    );
    expect(within(form).getByTestId('provider-form-missing').textContent).not.toContain('模型 1');

    fireEvent.change(first.getByTestId('provider-model-price-cacheRead'), {
      target: { value: '0.3' },
    });
    fireEvent.change(first.getByTestId('provider-model-price-cacheWrite'), {
      target: { value: '3.75' },
    });
    expect(summaries[0]?.dataset.state).toBe('priced');
    expect(summaries[0]?.textContent).toContain('输入 $3，输出 $15');
    fireEvent.click(within(form).getByTestId('provider-submit'));

    await waitFor(() => expect(screen.queryByTestId('provider-create-drawer')).toBeNull());
    const post = proxy.calls.find((c) => c.method === 'POST');
    expect((post?.body as { models: unknown }).models).toEqual([
      {
        id: 'acme-1',
        displayName: null,
        cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
        vision: false,
        ...NO_LIMITS,
      },
      { id: 'acme-2', displayName: null, cost: null, vision: false, ...NO_LIMITS },
    ]);
  });

  it('legacy 1104: editing shows each saved price, keeps its volume tiers with new rates, and clearing all four removes the price', async () => {
    const http = scriptedHttp();
    const tiers = [
      { inputTokensAbove: 200_000, input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0 },
    ];
    const stored = { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0, tiers };
    const items = [
      provider({
        id: 'acme',
        displayName: 'Acme',
        source: 'store',
        models: [
          { id: 'acme-large', displayName: null, cost: stored, vision: false, ...NO_LIMITS },
          {
            id: 'acme-small',
            displayName: null,
            cost: { input: 0.1, output: 0.4, cacheRead: 0, cacheWrite: 0 },
            vision: false,
            ...NO_LIMITS,
          },
          { id: 'acme-free', displayName: null, cost: null, vision: false, ...NO_LIMITS },
        ],
      }),
    ];
    const proxy = scriptedProxy({
      'GET /providers': () => ({ status: 200, body: listWire(items) }),
      'PUT /providers/acme': () => ({ status: 200, body: items[0] }),
    });
    renderPage(http, proxy.fetchImpl);
    const table = await screen.findByTestId('providers-table');

    // The provider drawer reads each model's price, or that it has none.
    pickRowAction(table, 'provider-actions', 'provider-open');
    const details = await screen.findByTestId('provider-detail-models');
    const shown = within(details).getAllByTestId('provider-detail-model-price');
    // Legacy 1138: a price with volume tiers says so where it is read.
    expect(shown.map((row) => row.textContent)).toEqual([
      ' · 输入 $1.25，输出 $10（每百万 token） · 另有 1 档阶梯',
      ' · 输入 $0.1，输出 $0.4（每百万 token）',
      ' · 没有价格',
    ]);
    expect(shown[2]?.className).toBe('text-warn');

    pickRowAction(table, 'provider-actions', 'provider-edit');
    const edit = await screen.findByTestId('provider-edit-drawer');
    const prices = within(edit).getAllByTestId('provider-model-price');
    expect(prices).toHaveLength(3);
    const [large, small, free] = prices.map((p) => within(p as HTMLElement));
    expect(
      (large?.getByTestId('provider-model-price-cacheRead') as HTMLInputElement | undefined)?.value,
    ).toBe('0.125');
    expect(large?.getByTestId('provider-model-price-tiers').textContent).toContain('1 档');
    expect(small?.queryByTestId('provider-model-price-tiers')).toBeNull();
    // Legacy 1138: and the folded summary says it too, so the tier shows without opening it.
    expect(large?.getByTestId('provider-model-price-summary').textContent).toBe(
      '价格：输入 $1.25，输出 $10（每百万 token） · 另有 1 档阶梯',
    );
    expect(small?.getByTestId('provider-model-price-summary').textContent).not.toContain('阶梯');
    expect(free?.getByTestId('provider-model-price-summary').dataset.state).toBe('none');

    fireEvent.change(large?.getByTestId('provider-model-price-input') as HTMLElement, {
      target: { value: '2' },
    });
    // The price, tiers included, is the row's own: renamed, the row keeps it.
    fireEvent.change(within(edit).getAllByTestId('provider-model-id')[0] as HTMLElement, {
      target: { value: 'acme-large-2' },
    });
    for (const rate of ['input', 'output', 'cacheRead', 'cacheWrite']) {
      fireEvent.change(small?.getByTestId(`provider-model-price-${rate}`) as HTMLElement, {
        target: { value: ' ' },
      });
    }
    fireEvent.click(within(edit).getByTestId('provider-submit'));

    await waitFor(() => expect(proxy.calls.some((c) => c.method === 'PUT')).toBe(true));
    const put = proxy.calls.find((c) => c.method === 'PUT');
    expect((put?.body as { models: unknown }).models).toEqual([
      {
        id: 'acme-large-2',
        displayName: null,
        cost: { ...stored, input: 2 },
        vision: false,
        ...NO_LIMITS,
      },
      { id: 'acme-small', displayName: null, cost: null, vision: false, ...NO_LIMITS },
      { id: 'acme-free', displayName: null, cost: null, vision: false, ...NO_LIMITS },
    ]);
  });

  it('legacy 1104: a saved model unticked in the provider’s list and ticked again comes back with its price', async () => {
    const http = scriptedHttp();
    const stored = { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.25 };
    const items = [
      provider({
        id: 'acme',
        source: 'store',
        models: [
          { id: 'acme-large', displayName: null, cost: stored, vision: false, ...NO_LIMITS },
          { id: 'acme-small', displayName: null, cost: null, vision: false, ...NO_LIMITS },
        ],
      }),
    ];
    const proxy = scriptedProxy({
      'GET /providers': () => ({ status: 200, body: listWire(items) }),
      'POST /model-discovery': () => ({
        status: 200,
        body: {
          models: ['acme-large', 'acme-small', 'acme-mini', 'acme-max'].map((id) => ({
            id,
            displayName: null,
          })),
          credentialSource: 'env',
          truncated: false,
          latencyMs: 120,
        },
      }),
      'POST /model-probe': (body) => ({
        status: 200,
        body: {
          credentialSource: 'env',
          results: (body as { models: string[] }).models.map((model) => ({
            model,
            completion: 'ok',
            toolCall: 'ok',
            latencyMs: 800,
            error: null,
          })),
        },
      }),
      'PUT /providers/acme': () => ({ status: 200, body: items[0] }),
    });
    renderPage(http, proxy.fetchImpl);
    const table = await screen.findByTestId('providers-table');

    pickRowAction(table, 'provider-actions', 'provider-edit');
    const edit = await screen.findByTestId('provider-edit-drawer');
    fireEvent.click(within(edit).getByTestId('provider-discover'));
    await within(edit).findByTestId('provider-model-picker');
    const large = () =>
      within(edit)
        .getAllByTestId('provider-model-option')
        .find((box) => box.closest('label')?.textContent === 'acme-large') as HTMLElement;
    fireEvent.click(large());
    expect(within(edit).getAllByTestId('provider-model-price')).toHaveLength(1);
    fireEvent.click(large());
    const prices = within(edit).getAllByTestId('provider-model-price');
    expect(prices).toHaveLength(2);
    expect(
      (
        within(prices[1] as HTMLElement).getByTestId(
          'provider-model-price-cacheWrite',
        ) as HTMLInputElement
      ).value,
    ).toBe('1.25');
    fireEvent.click(within(edit).getByTestId('provider-submit'));

    await waitFor(() => expect(proxy.calls.some((c) => c.method === 'PUT')).toBe(true));
    const put = proxy.calls.find((c) => c.method === 'PUT');
    expect((put?.body as { models: unknown }).models).toEqual([
      { id: 'acme-small', displayName: null, cost: null, vision: false, ...NO_LIMITS },
      { id: 'acme-large', displayName: null, cost: stored, vision: false, ...NO_LIMITS },
    ]);
  });

  it('legacy 1193: says what was read of each model’s context and where from, asks for what was not, and sends only what was typed', async () => {
    const http = scriptedHttp();
    const model = (id: string, contextWindowTokens: number | null = null) => ({
      id,
      displayName: null,
      cost: null,
      vision: false,
      contextWindowTokens,
      outputLimitTokens: null,
    });
    const assumedOutput = { tokens: 16_384, source: 'default' as const, reportedTokens: null };
    const items = [
      provider({
        id: 'acme',
        displayName: 'Acme',
        source: 'store',
        models: [model('acme-long'), model('acme-unknown'), model('acme-short', 32_000)],
        modelLimits: [
          {
            modelId: 'acme-long',
            contextWindow: { tokens: 1_000_000, source: 'provider', reportedTokens: 1_000_000 },
            outputLimit: { tokens: 32_768, source: 'provider', reportedTokens: 128_000 },
            effectiveCompactAtTokens: 600_000,
          },
          {
            modelId: 'acme-unknown',
            contextWindow: { tokens: 128_000, source: 'default', reportedTokens: null },
            outputLimit: assumedOutput,
            effectiveCompactAtTokens: 111_616,
          },
          {
            modelId: 'acme-short',
            contextWindow: { tokens: 32_000, source: 'administrator', reportedTokens: null },
            outputLimit: assumedOutput,
            effectiveCompactAtTokens: 24_000,
          },
        ],
      }),
    ];
    const proxy = scriptedProxy({
      'GET /providers': () => ({ status: 200, body: listWire(items) }),
      'PUT /providers/acme': () => ({ status: 200, body: items[0] }),
    });
    renderPage(http, proxy.fetchImpl);
    const table = await screen.findByTestId('providers-table');
    const unknown = within(table).getByTestId('provider-models-unknown-context');
    expect(unknown.textContent).toBe('1 个上下文未知');
    expect(tipOf(unknown)).toContain('acme-unknown');

    pickRowAction(table, 'provider-actions', 'provider-open');
    const details = await screen.findByTestId('provider-detail-models');
    const lines = within(details).getAllByTestId('provider-detail-model-limits');
    expect(lines.map((line) => line.textContent)).toEqual([
      '上下文 1,000,000（供应商返回），单次最多输出 32,768（平台上限），到 600,000 自动压缩',
      '上下文 128,000（默认值），单次最多输出 16,384（默认值），到 111,616 自动压缩',
      expect.stringMatching(
        /^上下文 32,000（管理员填写）.*到 24,000 自动压缩 · .*不适合作入口智能体/,
      ),
    ]);
    expect(lines.map((line) => line.className.includes('text-warn'))).toEqual([false, true, false]);

    pickRowAction(table, 'provider-actions', 'provider-edit');
    const edit = await screen.findByTestId('provider-edit-drawer');
    const summaries = () =>
      within(edit)
        .getAllByTestId('provider-model-limits-summary')
        .map((summary) => summary.dataset.state);
    expect(summaries()).toEqual(['known', 'attention', 'known']);
    // In the box of the model it is about.
    const boxes = within(edit).getAllByTestId('provider-model-limits');
    expect(
      boxes.map((box) => within(box).queryByTestId('provider-model-short-context') !== null),
    ).toEqual([false, false, true]);
    const windows = within(edit).getAllByTestId(
      'provider-model-contextWindow',
    ) as HTMLInputElement[];
    // What was read is said under an empty field, never typed into it.
    expect(windows.map((input) => input.value)).toEqual(['', '', '32,000']);
    expect(windows.map((input) => input.placeholder)).toEqual(['1,000,000', '128,000', '128,000']);
    expect(within(edit).getAllByTestId('provider-model-contextWindow-note')[0]?.textContent).toBe(
      '供应商返回 1,000,000，留空就用它。',
    );
    expect(within(edit).getAllByTestId('provider-model-outputLimit-note')[0]?.textContent).toBe(
      '供应商返回 128,000，留空时平台最多用 32,768；要更多就填在这里。',
    );

    // More than the provider says: said under the field and in the line, and still saved.
    const note = within(edit).getAllByTestId('provider-model-contextWindow-note')[0];
    fireEvent.change(windows[0] as HTMLElement, { target: { value: '2M' } });
    expect(note?.textContent).toBe(
      '供应商返回 1,000,000，这里填得更大：对话长过 1,000,000 后可能被拒绝。',
    );
    expect(note?.dataset.state).toBe('attention');
    expect(summaries()[0]).toBe('attention');
    const submit = within(edit).getByTestId('provider-submit') as HTMLButtonElement;
    expect(submit.disabled).toBe(false);
    fireEvent.change(windows[0] as HTMLElement, { target: { value: '1M' } });
    expect(note?.dataset.state).toBeUndefined();
    expect(summaries()[0]).toBe('known');
    fireEvent.change(windows[0] as HTMLElement, { target: { value: '' } });

    fireEvent.change(windows[1] as HTMLElement, { target: { value: '一百万' } });
    expect(summaries()[1]).toBe('invalid');
    expect(submit.disabled).toBe(true);
    expect(within(edit).getByTestId('provider-form-missing').textContent).toContain(
      '改好 acme-unknown 的上下文',
    );
    fireEvent.change(windows[1] as HTMLElement, { target: { value: '200K' } });
    fireEvent.change(within(edit).getByTestId('provider-compact-at'), {
      target: { value: '40000' },
    });
    expect(within(edit).getAllByTestId('provider-model-limits-summary')[1]?.textContent).toBe(
      '上下文 200,000（管理员填写），单次最多输出 16,384（默认值），到 40,000 自动压缩',
    );
    fireEvent.click(submit);

    await waitFor(() => expect(proxy.calls.some((c) => c.method === 'PUT')).toBe(true));
    expect(proxy.calls.find((c) => c.method === 'PUT')?.body).toMatchObject({
      compactAtTokens: 40_000,
      models: [
        { id: 'acme-long', ...NO_LIMITS },
        { id: 'acme-unknown', contextWindowTokens: 200_000, outputLimitTokens: null },
        { id: 'acme-short', contextWindowTokens: 32_000, outputLimitTokens: null },
      ],
    });
  });

  it('legacy 1193: a changed address drops what was read at the old one; a test shows what it read', async () => {
    const http = scriptedHttp();
    const limits = (source: 'default' | 'provider', tokens: number) => ({
      modelId: 'gpt-large',
      contextWindow: { tokens, source, reportedTokens: source === 'provider' ? tokens : null },
      outputLimit: { tokens: 16_384, source: 'default' as const, reportedTokens: null },
      effectiveCompactAtTokens: Math.min(600_000, tokens - 16_384),
    });
    let items = [provider({ modelLimits: [limits('default', 128_000)] })];
    const proxy = scriptedProxy({
      'GET /providers': () => ({ status: 200, body: listWire(items) }),
      'POST /providers/openai/test': () => {
        items = [provider({ modelLimits: [limits('provider', 400_000)] })];
        return {
          status: 200,
          body: {
            providerId: 'openai',
            model: 'gpt-large',
            completion: 'ok',
            toolCall: 'ok',
            latencyMs: 900,
            error: null,
            testedAt: '2026-10-09T00:00:00.000Z',
          },
        };
      },
    });
    renderPage(http, proxy.fetchImpl);
    const table = await screen.findByTestId('providers-table');
    expect(within(table).getByTestId('provider-models-unknown-context')).toBeDefined();

    pickRowAction(table, 'provider-actions', 'provider-test');
    await waitFor(() =>
      expect(within(table).queryByTestId('provider-models-unknown-context')).toBeNull(),
    );

    pickRowAction(table, 'provider-actions', 'provider-edit');
    const edit = await screen.findByTestId('provider-edit-drawer');
    const state = () => within(edit).getByTestId('provider-model-limits-summary').dataset.state;
    expect(state()).toBe('known');
    fireEvent.change(within(edit).getByTestId('provider-base-url'), {
      target: { value: 'https://relay.example' },
    });
    expect(state()).toBe('attention');
  });

  it('preset + typed key: fetches the real model list, sets the key after the row exists, then tests and shows the verdict', async () => {
    const http = scriptedHttp();
    let items = [provider()];
    let created: LlmProviderWire | null = null;
    const proxy = scriptedProxy({
      'GET /providers': () => ({ status: 200, body: listWire(items) }),
      'POST /model-discovery': () => ({
        status: 200,
        body: {
          models: [
            {
              id: 'deepseek-chat',
              displayName: null,
              contextWindowTokens: 1_000_000,
              outputLimitTokens: 128_000,
            },
            { id: 'deepseek-reasoner', displayName: null },
            { id: 'deepseek-coder', displayName: null },
            { id: 'deepseek-v4', displayName: null },
          ],
          credentialSource: 'inline',
          truncated: false,
          latencyMs: 120,
        },
      }),
      'POST /providers': (body) => {
        const input = body as {
          id: string;
          displayName: string;
          models: Array<{ id: string; vision?: boolean }>;
        };
        created = provider({
          id: input.id,
          displayName: input.displayName,
          apiKeyEnv: null,
          source: 'store',
          credentialPresent: false,
          credentialSource: 'none',
          models: input.models.map((m) => ({
            id: m.id,
            displayName: null,
            cost: null,
            vision: m.vision === true,
            ...NO_LIMITS,
          })),
        });
        items = [...items, created];
        return { status: 201, body: created };
      },
      'PUT /providers/deepseek/secret': () => {
        const withKey = {
          ...(created as LlmProviderWire),
          credentialPresent: true,
          credentialSource: 'console' as const,
        };
        items = items.map((row) => (row.id === 'deepseek' ? withKey : row));
        return { status: 200, body: withKey };
      },
      'POST /model-probe': (body) => ({
        status: 200,
        body: {
          credentialSource: 'inline',
          results: (body as { models: string[] }).models.map((model) => ({
            model,
            completion: 'ok',
            toolCall: 'ok',
            latencyMs: 800,
            error: null,
          })),
        },
      }),
      'POST /providers/deepseek/test': () => ({
        status: 200,
        body: {
          providerId: 'deepseek',
          model: 'deepseek-chat',
          completion: 'ok',
          toolCall: 'ok',
          latencyMs: 900,
          error: null,
          testedAt: '2026-10-09T00:00:00.000Z',
        },
      }),
    });
    renderPage(http, proxy.fetchImpl);
    await screen.findByTestId('providers-table');

    fireEvent.click(screen.getByTestId('provider-create'));
    const form = await screen.findByTestId('provider-form');
    fireEvent.click(within(form).getByTestId('provider-preset-deepseek'));
    expect((within(form).getByTestId('provider-id') as HTMLInputElement).value).toBe('deepseek');
    expect((within(form).getByTestId('provider-base-url') as HTMLInputElement).value).toBe(
      'https://api.deepseek.com',
    );
    expect(within(form).getByTestId('provider-base-url-preview').textContent).toContain(
      'https://api.deepseek.com/v1/chat/completions',
    );
    // Not ready yet, and the form says why.
    expect((within(form).getByTestId('provider-submit') as HTMLButtonElement).disabled).toBe(true);
    expect(within(form).getByTestId('provider-form-missing').textContent).toContain('至少一个模型');

    const keyInput = within(form).getByTestId('provider-key');
    fireEvent.change(keyInput, { target: { value: ' sk-deepseek-typed-key ' } });
    fireEvent.blur(keyInput); // entering a key fetches the list once
    await within(form).findByTestId('provider-model-picker');
    const discovery = proxy.calls.find((c) => c.path === '/model-discovery');
    expect(discovery?.body).toEqual({
      id: 'deepseek',
      api: 'openai-completions',
      upstreamBaseUrl: 'https://api.deepseek.com',
      authHeader: 'authorization',
      key: 'sk-deepseek-typed-key',
    });

    fireEvent.click(within(form).getAllByTestId('provider-model-option')[0] as HTMLElement);
    // Ticking a listed model checks it right away, with the same upstream and typed key.
    await waitFor(() =>
      expect(within(form).getByTestId('provider-model-probe').dataset.state).toBe('ok'),
    );
    expect(proxy.calls.find((c) => c.path === '/model-probe')?.body).toEqual({
      id: 'deepseek',
      api: 'openai-completions',
      upstreamBaseUrl: 'https://api.deepseek.com',
      authHeader: 'authorization',
      key: 'sk-deepseek-typed-key',
      models: ['deepseek-chat'],
    });
    // Legacy 1193: what the list says of the model's limits is shown before saving, not typed in.
    expect(within(form).getByTestId('provider-model-limits-summary').textContent).toBe(
      '上下文 1,000,000（供应商返回），单次最多输出 32,768（平台上限），到 600,000 自动压缩',
    );
    // A typed id the provider does not list is flagged, not refused.
    fireEvent.click(within(form).getByTestId('provider-model-add'));
    fireEvent.change(within(form).getAllByTestId('provider-model-id')[1] as HTMLElement, {
      target: { value: 'deepseek-chatt' },
    });
    expect(within(form).getAllByTestId('provider-model-unlisted')).toHaveLength(1);
    fireEvent.click(within(form).getAllByRole('button', { name: '移除模型 2' })[0] as HTMLElement);

    fireEvent.click(within(form).getByTestId('provider-submit'));

    const verdict = await screen.findByTestId('provider-test-verdict');
    expect(verdict.dataset.verdict).toBe('ok');
    expect(screen.getByTestId('provider-detail-drawer')).toBeDefined();

    const post = proxy.calls.find((c) => c.method === 'POST' && c.path === '/providers');
    expect(post?.body).toEqual({
      id: 'deepseek',
      displayName: 'DeepSeek',
      api: 'openai-completions',
      upstreamBaseUrl: 'https://api.deepseek.com',
      authHeader: 'authorization',
      authScheme: 'Bearer',
      models: [{ id: 'deepseek-chat', displayName: null, cost: null, vision: false, ...NO_LIMITS }],
      compactAtTokens: null,
      enabled: true,
    });
    // The key never rides on the provider row; it goes in the one secret call, after the row.
    expect(JSON.stringify(post?.body)).not.toContain('sk-deepseek');
    const order = proxy.calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.path}`);
    expect(order).toEqual([
      'POST /model-discovery',
      'POST /model-probe',
      'POST /providers',
      'PUT /providers/deepseek/secret',
      'POST /providers/deepseek/test',
    ]);
    expect(proxy.calls.find((c) => c.method === 'PUT')?.body).toEqual({
      key: 'sk-deepseek-typed-key',
    });
  });

  it('normalizes what is typed instead of refusing it: env var name, pasted key, pasted endpoint', async () => {
    const http = scriptedHttp();
    const proxy = scriptedProxy({
      'GET /providers': () => ({ status: 200, body: listWire([provider()]) }),
    });
    renderPage(http, proxy.fetchImpl);
    await screen.findByTestId('providers-table');
    fireEvent.click(screen.getByTestId('provider-create'));
    const form = await screen.findByTestId('provider-form');

    const base = within(form).getByTestId('provider-base-url');
    fireEvent.change(base, { target: { value: 'relay.example.com/v1/chat/completions/' } });
    fireEvent.blur(base);
    expect((base as HTMLInputElement).value).toBe('https://relay.example.com');
    // No name typed: the id follows the host.
    expect((within(form).getByTestId('provider-id') as HTMLInputElement).value).toBe('example');

    const env = within(form).getByTestId('provider-api-key-env');
    fireEvent.change(env, { target: { value: 'my-relay.api key' } });
    expect((env as HTMLInputElement).value).toBe('MY_RELAY_API_KEY');
    expect(within(form).queryByRole('alert')).toBeNull();

    fireEvent.change(env, { target: { value: 'export RELAY_KEY=abc' } });
    expect((env as HTMLInputElement).value).toBe('RELAY_KEY');

    fireEvent.change(env, { target: { value: 'sk-proj-AbCdEf0123456789xyz' } });
    expect((env as HTMLInputElement).value).toBe('');
    expect(within(form).getByTestId('provider-env-was-secret')).toBeDefined();
    expect((within(form).getByTestId('provider-key') as HTMLInputElement).value).toBe(
      'sk-proj-AbCdEf0123456789xyz',
    );
  });

  it('shows why model discovery failed, with the plain-language cause', async () => {
    const http = scriptedHttp();
    const proxy = scriptedProxy({
      'GET /providers': () => ({ status: 200, body: listWire([provider()]) }),
      'POST /model-discovery': () => ({
        status: 502,
        body: {
          error: {
            code: 'upstream_error',
            message: 'HTTP 401: invalid api key',
            details: { status: 401 },
          },
        },
      }),
    });
    renderPage(http, proxy.fetchImpl);
    await screen.findByTestId('providers-table');
    fireEvent.click(screen.getByTestId('provider-create'));
    const form = await screen.findByTestId('provider-form');
    fireEvent.click(within(form).getByTestId('provider-preset-openai'));
    fireEvent.change(within(form).getByTestId('provider-key'), {
      target: { value: 'sk-wrong-key-0123456789' },
    });
    fireEvent.click(within(form).getByTestId('provider-discover'));
    const error = await within(form).findByTestId('provider-discover-error');
    // The status-specific reason is the body; the upstream's own words sit in 「技术细节」.
    expect(error.textContent).toContain('供应商拒绝了密钥');
    expect(error.querySelector('details.error-details')?.textContent).toContain('invalid api key');
  });

  it('a relay without a model list: offers the preset’s suggestions and checks each one ticked', async () => {
    const http = scriptedHttp();
    const proxy = scriptedProxy({
      'GET /providers': () => ({ status: 200, body: listWire([provider()]) }),
      'POST /model-discovery': () => ({
        status: 502,
        body: {
          error: {
            code: 'upstream_error',
            message: 'HTTP 404: not found',
            details: { status: 404 },
          },
        },
      }),
      'POST /model-probe': (body) => ({
        status: 200,
        body: {
          credentialSource: 'inline',
          results: (body as { models: string[] }).models.map((model) => ({
            model,
            completion: 'ok',
            toolCall: model === 'deepseek-reasoner' ? 'error' : 'ok',
            latencyMs: 700,
            error:
              model === 'deepseek-reasoner' ? 'tool-call response carried no call of "ping"' : null,
          })),
        },
      }),
    });
    renderPage(http, proxy.fetchImpl);
    await screen.findByTestId('providers-table');
    fireEvent.click(screen.getByTestId('provider-create'));
    const form = await screen.findByTestId('provider-form');
    fireEvent.click(within(form).getByTestId('provider-preset-deepseek'));
    const keyInput = within(form).getByTestId('provider-key');
    fireEvent.change(keyInput, { target: { value: 'sk-deepseek-typed-key' } });
    fireEvent.blur(keyInput);
    const suggestions = await within(form).findByTestId('provider-model-suggestions');
    expect(suggestions.textContent).toContain('未用你的密钥核验');
    const options = within(suggestions).getAllByTestId('provider-model-suggestion');
    expect(options.map((o) => o.closest('label')?.textContent)).toEqual([
      'deepseek-chat',
      'deepseek-reasoner',
    ]);
    fireEvent.click(options[0] as HTMLElement);
    fireEvent.click(options[1] as HTMLElement);
    await waitFor(() =>
      expect(
        within(form)
          .getAllByTestId('provider-model-probe')
          .map((el) => el.dataset.state),
      ).toEqual(['ok', 'chat-only']),
    );
    expect(within(form).getAllByTestId('provider-model-probe')[1]?.textContent).toContain(
      '只能对话',
    );
    // 「验证所选模型」 re-checks every picked model in one call.
    fireEvent.click(within(form).getByTestId('provider-probe-selected'));
    await waitFor(() =>
      expect(proxy.calls.filter((c) => c.path === '/model-probe').at(-1)?.body).toMatchObject({
        models: ['deepseek-chat', 'deepseek-reasoner'],
      }),
    );
    // Grey, it says what is missing: with the key typed that is the address, not the key.
    fireEvent.change(within(form).getByTestId('provider-base-url'), { target: { value: '' } });
    const check = within(form).getByTestId('provider-probe-selected') as HTMLButtonElement;
    expect(check.disabled).toBe(true);
    expect(check.parentElement?.textContent).toContain(`先填 ${'Base URL'}`);
  });

  it('a key the provider refused (401) is not spent on probing the suggestions', async () => {
    const http = scriptedHttp();
    const proxy = scriptedProxy({
      'GET /providers': () => ({ status: 200, body: listWire([provider()]) }),
      'POST /model-discovery': () => ({
        status: 502,
        body: {
          error: {
            code: 'upstream_error',
            message: 'HTTP 401: invalid api key',
            details: { status: 401 },
          },
        },
      }),
    });
    renderPage(http, proxy.fetchImpl);
    await screen.findByTestId('providers-table');
    fireEvent.click(screen.getByTestId('provider-create'));
    const form = await screen.findByTestId('provider-form');
    fireEvent.click(within(form).getByTestId('provider-preset-deepseek'));
    const keyInput = within(form).getByTestId('provider-key');
    fireEvent.change(keyInput, { target: { value: 'sk-wrong-key-0123456789' } });
    fireEvent.blur(keyInput);
    const suggestions = await within(form).findByTestId('provider-model-suggestions');
    expect(suggestions.textContent).toContain('供应商拒绝了这把密钥');
    const [first] = within(suggestions).getAllByTestId('provider-model-suggestion');
    fireEvent.click(first as HTMLElement);
    expect((first as HTMLInputElement).checked).toBe(true);
    expect(within(form).queryByTestId('provider-model-probe')).toBeNull();
    expect(proxy.calls.filter((c) => c.path === '/model-probe')).toEqual([]);
  });

  it('a malformed key is flagged on the field and never sent', async () => {
    const http = scriptedHttp();
    const proxy = scriptedProxy({
      'GET /providers': () => ({ status: 200, body: listWire([provider()]) }),
    });
    renderPage(http, proxy.fetchImpl);
    await screen.findByTestId('providers-table');
    fireEvent.click(screen.getByTestId('provider-create'));
    const form = await screen.findByTestId('provider-form');
    fireEvent.click(within(form).getByTestId('provider-preset-deepseek'));
    const keyInput = within(form).getByTestId('provider-key');
    fireEvent.change(keyInput, { target: { value: 'sk-abc　def' } });
    fireEvent.blur(keyInput);
    expect(within(form).getByText(/非 ASCII/)).toBeDefined();
    expect(proxy.calls.filter((c) => c.method !== 'GET')).toEqual([]);
  });

  it('a check refused by the proxy’s rate limit says to wait, in words', async () => {
    const http = scriptedHttp();
    const proxy = scriptedProxy({
      'GET /providers': () => ({ status: 200, body: listWire([provider()]) }),
      'POST /model-discovery': () => ({
        status: 429,
        body: {
          error: {
            code: 'rate_limited',
            message: 'too many provider checks',
            details: { reason: 'budget', retryAfterSeconds: 25 },
          },
        },
      }),
    });
    renderPage(http, proxy.fetchImpl);
    await screen.findByTestId('providers-table');
    fireEvent.click(screen.getByTestId('provider-create'));
    const form = await screen.findByTestId('provider-form');
    fireEvent.click(within(form).getByTestId('provider-preset-deepseek'));
    fireEvent.change(within(form).getByTestId('provider-key'), {
      target: { value: 'sk-right-key-0123456789' },
    });
    fireEvent.click(within(form).getByTestId('provider-discover'));
    const error = await within(form).findByTestId('provider-discover-error');
    expect(error.textContent).toContain('暂停了 25 秒');
    expect(within(form).queryByTestId('provider-discover-manual-hint')).toBeNull();
  });

  it('suggests typing model ids only when the relay seems to have no model list', async () => {
    for (const [status, hinted] of [
      [404, true],
      [401, false],
    ] as const) {
      const http = scriptedHttp();
      const proxy = scriptedProxy({
        'GET /providers': () => ({ status: 200, body: listWire([provider()]) }),
        'POST /model-discovery': () => ({
          status: 502,
          body: {
            error: { code: 'upstream_error', message: `HTTP ${status}`, details: { status } },
          },
        }),
      });
      renderPage(http, proxy.fetchImpl);
      await screen.findByTestId('providers-table');
      fireEvent.click(screen.getByTestId('provider-create'));
      const form = await screen.findByTestId('provider-form');
      fireEvent.click(within(form).getByTestId('provider-preset-deepseek'));
      fireEvent.change(within(form).getByTestId('provider-key'), {
        target: { value: 'sk-right-key-0123456789' },
      });
      fireEvent.click(within(form).getByTestId('provider-discover'));
      await within(form).findByTestId('provider-discover-error');
      expect(within(form).queryByTestId('provider-discover-manual-hint') !== null).toBe(hinted);
      cleanup();
    }
  });

  it('runs 测试调用', async () => {
    const http = scriptedHttp();
    const proxy = scriptedProxy({
      'GET /providers': () => ({
        status: 200,
        body: listWire([
          provider(),
          provider({
            id: 'acme',
            displayName: 'Acme',
            credentialPresent: false,
            credentialSource: 'none',
            apiKeyEnv: 'ACME_KEY',
            source: 'store',
          }),
        ]),
      }),
      'POST /providers/openai/test': () => ({
        status: 200,
        body: {
          providerId: 'openai',
          model: 'gpt-large',
          completion: 'ok',
          toolCall: 'ok',
          latencyMs: 812,
          error: null,
          testedAt: '2026-09-19T00:00:00.000Z',
        },
      }),
      'POST /providers/acme/test': () => ({
        status: 409,
        body: { error: { code: 'credential_missing', message: 'ACME_KEY is not set' } },
      }),
    });
    renderPage(http, proxy.fetchImpl);
    const table = await screen.findByTestId('providers-table');

    pickRowAction(
      within(table).getByTestId('provider-row-openai'),
      'provider-actions',
      'provider-test',
    );
    await waitFor(() =>
      expect(
        within(within(table).getByTestId('provider-row-openai')).getByTestId(
          'provider-last-test-chip',
        ).dataset.status,
      ).toBe('ok'),
    );
    expect(proxy.calls.find((c) => c.path === '/providers/openai/test')?.body).toEqual({});

    // The detail drawer shows the two round trips separately.
    pickRowAction(
      within(table).getByTestId('provider-row-openai'),
      'provider-actions',
      'provider-open',
    );
    const detail = await screen.findByTestId('provider-detail-test');
    expect(within(detail).getByTestId('provider-test-completion').dataset.status).toBe('ok');
    expect(within(detail).getByTestId('provider-test-tool-call').dataset.status).toBe('ok');
    expect(screen.getByTestId('provider-credential-instruction').textContent).toContain(
      'OPENAI_API_KEY',
    );
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('provider-detail-drawer')).toBeNull());

    pickRowAction(
      within(table).getByTestId('provider-row-acme'),
      'provider-actions',
      'provider-test',
    );
    const rowError = await screen.findByTestId('provider-row-error');
    expect(rowError.textContent).toContain('secrets/llm-proxy.env');
  });

  it('disable goes through a medium-tier confirm and sends enabled:false; delete needs the retyped id', async () => {
    const http = scriptedHttp();
    let items = [provider({ id: 'acme', displayName: 'Acme', source: 'store' })];
    const proxy = scriptedProxy({
      'GET /providers': () => ({ status: 200, body: listWire(items) }),
      'PUT /providers/acme': (body) => {
        const input = body as { enabled: boolean };
        items = items.map((p) => (p.id === 'acme' ? { ...p, enabled: input.enabled } : p));
        return { status: 200, body: items[0] };
      },
      'DELETE /providers/acme': () => {
        items = [];
        return {
          status: 200,
          body: { id: 'acme', deleted: true, restoredFileEntry: false, secretCleared: false },
        };
      },
    });
    renderPage(http, proxy.fetchImpl);
    const table = await screen.findByTestId('providers-table');

    pickRowAction(table, 'provider-actions', 'provider-disable');
    const confirm = await screen.findByTestId('provider-disable-confirm');
    expect(within(confirm).getByTestId('confirm-target').textContent).toBe('Acme');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() =>
      expect(within(table).getByTestId('provider-enabled-chip').dataset.status).toBe('disabled'),
    );
    const put = proxy.calls.find((c) => c.method === 'PUT');
    expect(put?.body).toMatchObject({ id: 'acme', enabled: false, apiKeyEnv: 'OPENAI_API_KEY' });

    pickRowAction(table, 'provider-actions', 'provider-delete');
    const del = await screen.findByTestId('provider-delete-confirm');
    const button = within(del).getByTestId('confirm-button') as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.change(within(del).getByTestId('confirm-typed-name'), { target: { value: 'acme' } });
    fireEvent.click(within(del).getByTestId('confirm-acknowledge'));
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(button);
    await waitFor(() => expect(screen.queryByTestId('provider-row-acme')).toBeNull());
    expect(proxy.calls.some((c) => c.method === 'DELETE' && c.path === '/providers/acme')).toBe(
      true,
    );
  });

  it('C-005 AT3, legacy 1193: disabling a provider and enabling it again keeps each model’s 能看图 and limits as saved', async () => {
    const http = scriptedHttp();
    const models = [
      {
        id: 'acme-vl',
        displayName: null,
        cost: null,
        vision: true,
        contextWindowTokens: 200_000,
        outputLimitTokens: 8_000,
      },
      { id: 'acme-text', displayName: null, cost: null, vision: false, ...NO_LIMITS },
    ];
    let items = [
      provider({
        id: 'acme',
        displayName: 'Acme',
        source: 'store',
        models,
        compactAtTokens: 150_000,
      }),
    ];
    const proxy = scriptedProxy({
      'GET /providers': () => ({ status: 200, body: listWire(items) }),
      'PUT /providers/acme': (body) => {
        const input = body as { enabled: boolean };
        items = items.map((p) => (p.id === 'acme' ? { ...p, enabled: input.enabled } : p));
        return { status: 200, body: items[0] };
      },
    });
    renderPage(http, proxy.fetchImpl);
    const table = await screen.findByTestId('providers-table');

    pickRowAction(table, 'provider-actions', 'provider-disable');
    fireEvent.click(
      within(await screen.findByTestId('provider-disable-confirm')).getByTestId('confirm-button'),
    );
    await waitFor(() =>
      expect(within(table).getByTestId('provider-enabled-chip').dataset.status).toBe('disabled'),
    );
    pickRowAction(table, 'provider-actions', 'provider-enable');
    fireEvent.click(
      within(await screen.findByTestId('provider-enable-confirm')).getByTestId('confirm-button'),
    );
    await waitFor(() =>
      expect(within(table).getByTestId('provider-enabled-chip').dataset.status).not.toBe(
        'disabled',
      ),
    );
    const puts = proxy.calls.filter((c) => c.method === 'PUT');
    expect(puts.map((c) => (c.body as { enabled: boolean }).enabled)).toEqual([false, true]);
    for (const put of puts) expect(put.body).toMatchObject({ models, compactAtTokens: 150_000 });
  });

  it('P1-3: the workspace × model matrix reloads its catalog after a provider changes, and with no model offers to add a provider', async () => {
    const http = scriptedHttp({
      list_workspaces: () => ({ items: [] }),
    });
    let items = [provider({ id: 'acme', displayName: 'Acme', source: 'store' })];
    const proxy = scriptedProxy({
      'GET /providers': () => ({ status: 200, body: listWire(items) }),
      'PUT /providers/acme': (body) => {
        const input = body as { enabled: boolean };
        items = items.map((p) => (p.id === 'acme' ? { ...p, enabled: input.enabled } : p));
        return { status: 200, body: items[0] };
      },
    });
    renderPage(http, proxy.fetchImpl);
    const table = await screen.findByTestId('providers-table');
    const catalogReads = () =>
      vi.mocked(http.call).mock.calls.filter(([name]) => name === 'list_platform_models').length;
    await waitFor(() => expect(catalogReads()).toBeGreaterThan(0));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const before = catalogReads();

    pickRowAction(table, 'provider-actions', 'provider-disable');
    fireEvent.click(
      within(await screen.findByTestId('provider-disable-confirm')).getByTestId('confirm-button'),
    );
    await waitFor(() => expect(catalogReads()).toBeGreaterThan(before));
  });

  it('P1-3: an empty catalog says there is no model yet and opens 新增供应商', async () => {
    const http = scriptedHttp({
      list_workspaces: () => ({
        items: [
          {
            id: 'ws-1',
            name: 'Acme',
            status: 'active',
            entryModel: null,
            allowedModels: [],
            ontologyEnforcement: 'reject',
            purpose: 'standard',
            expiresAt: null,
            disabledAt: null,
            purgeable: false,
            isDefault: true,
            memberCount: 1,
            owners: [],
            createdAt: '2026-09-01T00:00:00.000Z',
          },
        ],
      }),
    });
    const proxy = scriptedProxy({ 'GET /providers': () => ({ status: 200, body: listWire([]) }) });
    renderPage(http, proxy.fetchImpl);
    const empty = await screen.findByTestId('workspace-model-matrix-no-models');
    expect(empty.textContent).toContain('还没有模型');
    // Batch 5 (one primary per page): the header's 新增供应商 is the primary; this repeat is not.
    expect(document.querySelectorAll('.btn-primary')).toHaveLength(1);
    expect(screen.getByTestId('provider-create').className).toContain('btn-primary');
    fireEvent.click(within(empty).getByTestId('workspace-model-matrix-add-provider'));
    expect(await screen.findByTestId('provider-form')).toBeTruthy();
  });

  it('shows the operator notices for an unwritable store and a failed models.json rewrite, and blocks writes', async () => {
    const http = scriptedHttp();
    const proxy = scriptedProxy({
      'GET /providers': () => ({
        status: 200,
        body: listWire(
          [
            provider(),
            provider({ id: 'acme', displayName: 'Acme', source: 'store', enabled: false }),
          ],
          { storeWritable: false, modelsJsonError: 'EACCES' },
        ),
      }),
    });
    renderPage(http, proxy.fetchImpl);
    const table = await screen.findByTestId('providers-table');
    expect(screen.getByTestId('providers-store-unwritable').textContent).toContain(
      'host-llm-proxy-init.sh',
    );
    expect(screen.getByTestId('providers-models-json-error').textContent).toContain('EACCES');
    expect((screen.getByTestId('provider-create') as HTMLButtonElement).disabled).toBe(true);
    for (const [row, writes] of [
      ['provider-row-openai', ['provider-edit', 'provider-disable']],
      ['provider-row-acme', ['provider-edit', 'provider-enable', 'provider-delete']],
    ] as const) {
      const menu = openRowMenu(within(table).getByTestId(row), 'provider-actions');
      for (const id of writes) {
        const item = within(menu).getByTestId(id);
        expect(item.getAttribute('aria-disabled')).toBe('true');
        expect(item.textContent).toContain('不可写');
      }
      fireEvent.keyDown(menu, { key: 'Escape' });
    }
  });

  it('renders the proxy error with the mapped copy when the list itself fails', async () => {
    const http = scriptedHttp();
    const proxy = scriptedProxy({
      'GET /providers': () => ({
        status: 503,
        body: { error: { code: 'store_unwritable', message: 'nope' } },
      }),
    });
    renderPage(http, proxy.fetchImpl);
    const error = await screen.findByTestId('providers-error');
    expect(error.dataset.errorCode).toBe('store_unwritable');
  });

  // S7-E E5: 平台默认入口模型 (`DefaultModelControl`, mounted on this page — design §6.2).
  describe('platform default entry model', () => {
    const noProviders = () =>
      scriptedProxy({ 'GET /providers': () => ({ status: 200, body: listWire([]) }) }).fetchImpl;

    it('lists the catalog and shows the currently-set default', async () => {
      const http = scriptedHttp({
        get_platform_settings: () =>
          platformSettings({ defaultEntryModel: 'anthropic/claude-sonnet-5' }),
        list_platform_models: () => ({
          items: [
            { id: 'anthropic/claude-sonnet-5', provider: 'anthropic', model: 'claude-sonnet-5' },
            { id: 'anthropic/claude-haiku-5', provider: 'anthropic', model: 'claude-haiku-5' },
          ],
        }),
      });
      const proxy = scriptedProxy({
        'GET /providers': () => ({ status: 200, body: listWire([]) }),
      });
      renderPage(http, proxy.fetchImpl);

      const select = (await screen.findByTestId(
        'platform-default-model-select',
      )) as HTMLSelectElement;
      expect(select.value).toBe('anthropic/claude-sonnet-5');
      expect(
        within(select)
          .getAllByRole('option')
          .map((o) => (o as HTMLOptionElement).value),
      ).toEqual(['__pi_default__', 'anthropic/claude-sonnet-5', 'anthropic/claude-haiku-5']);
    });

    it('picking a model saves nothing; 保存 calls set_platform_default_model and shows Saved', async () => {
      const calls: unknown[] = [];
      const http = scriptedHttp({
        get_platform_settings: () => platformSettings(),
        list_platform_models: () => ({
          items: [
            { id: 'anthropic/claude-sonnet-5', provider: 'anthropic', model: 'claude-sonnet-5' },
          ],
        }),
        set_platform_default_model: (params) => {
          calls.push(params);
          return platformSettings({ defaultEntryModel: 'anthropic/claude-sonnet-5', version: 2 });
        },
      });
      const proxy = scriptedProxy({
        'GET /providers': () => ({ status: 200, body: listWire([]) }),
      });
      renderPage(http, proxy.fetchImpl);

      const select = (await screen.findByTestId(
        'platform-default-model-select',
      )) as HTMLSelectElement;
      fireEvent.change(select, { target: { value: 'anthropic/claude-sonnet-5' } });
      expect(calls).toEqual([]);
      fireEvent.click(screen.getByTestId('platform-default-model-save'));

      await screen.findByTestId('platform-default-model-saved');
      expect(calls).toEqual([{ model: 'anthropic/claude-sonnet-5' }]);
      // 「保存」 is gone: the focus is on what it saved, not lost.
      expect(document.activeElement).toBe(select);
    });

    it('picking 运行时自带的默认模型', async () => {
      const calls: unknown[] = [];
      const http = scriptedHttp({
        get_platform_settings: () =>
          platformSettings({ defaultEntryModel: 'anthropic/claude-sonnet-5' }),
        list_platform_models: () => ({
          items: [
            { id: 'anthropic/claude-sonnet-5', provider: 'anthropic', model: 'claude-sonnet-5' },
          ],
        }),
        set_platform_default_model: (params) => {
          calls.push(params);
          return platformSettings({ defaultEntryModel: null, version: 2 });
        },
      });
      const proxy = scriptedProxy({
        'GET /providers': () => ({ status: 200, body: listWire([]) }),
      });
      renderPage(http, proxy.fetchImpl);

      const select = (await screen.findByTestId(
        'platform-default-model-select',
      )) as HTMLSelectElement;
      fireEvent.change(select, { target: { value: '__pi_default__' } });
      expect(calls).toEqual([]);
      fireEvent.click(screen.getByTestId('platform-default-model-save'));

      await screen.findByTestId('platform-default-model-saved');
      expect(calls).toEqual([{ model: null }]);
    });

    it('a default the catalog does not hold is still shown as the default', async () => {
      const http = scriptedHttp({
        get_platform_settings: () => platformSettings({ defaultEntryModel: 'old/gone-model' }),
        list_platform_models: () => ({
          items: [{ id: 'anthropic/claude-haiku-5', provider: 'anthropic', model: 'x' }],
        }),
      });
      renderPage(http, noProviders());
      const select = (await screen.findByTestId(
        'platform-default-model-select',
      )) as HTMLSelectElement;
      expect(await screen.findByTestId('platform-default-model-gone')).toBeTruthy();
      expect(select.selectedOptions[0]?.textContent).toBe('old/gone-model · 不在清单里');
      expect(screen.queryByTestId('platform-default-model-save')).toBeNull();
    });

    it('with the catalog unread it keeps the default’s name, says so, and can ask again', async () => {
      let fail = true;
      const http = scriptedHttp({
        get_platform_settings: () =>
          platformSettings({ defaultEntryModel: 'anthropic/claude-haiku-5' }),
        list_platform_models: () => {
          if (fail) throw new Error('boom');
          return { items: [{ id: 'anthropic/claude-haiku-5', provider: 'anthropic', model: 'x' }] };
        },
      });
      renderPage(http, noProviders());
      const error = await screen.findByTestId('platform-default-model-catalog-error');
      const select = screen.getByTestId('platform-default-model-select') as HTMLSelectElement;
      expect(select.selectedOptions[0]?.textContent).toBe('anthropic/claude-haiku-5');
      expect(screen.queryByTestId('platform-default-model-gone')).toBeNull();
      fail = false;
      fireEvent.click(within(error).getByRole('button'));
      expect(document.activeElement).toBe(select);
      await waitFor(() =>
        expect(screen.queryByTestId('platform-default-model-catalog-error')).toBeNull(),
      );
      expect(select.value).toBe('anthropic/claude-haiku-5');
    });

    it('a kernel refusal (e.g. unknown_model) renders inline without crashing the page', async () => {
      const http = scriptedHttp({
        get_platform_settings: () => platformSettings(),
        list_platform_models: () => ({
          items: [
            { id: 'anthropic/claude-sonnet-5', provider: 'anthropic', model: 'claude-sonnet-5' },
          ],
        }),
        set_platform_default_model: () => {
          throw new Error('model not in the llm-proxy catalog');
        },
      });
      const proxy = scriptedProxy({
        'GET /providers': () => ({ status: 200, body: listWire([]) }),
      });
      renderPage(http, proxy.fetchImpl);

      const select = (await screen.findByTestId(
        'platform-default-model-select',
      )) as HTMLSelectElement;
      fireEvent.change(select, { target: { value: 'anthropic/claude-sonnet-5' } });
      fireEvent.click(screen.getByTestId('platform-default-model-save'));

      const error = await screen.findByTestId('platform-default-model-error');
      expect(error.textContent).toContain('not in the llm-proxy catalog');
      expect(screen.queryByTestId('platform-default-model-saved')).toBeNull();
      expect(document.activeElement).toBe(screen.getByTestId('platform-default-model-save'));
      // The refused choice stays, to be saved again or left.
      expect(select.value).toBe('anthropic/claude-sonnet-5');
      fireEvent.click(screen.getByRole('button', { name: '不改了' }));
      expect(select.value).toBe('__pi_default__');
      expect(screen.queryByTestId('platform-default-model-save')).toBeNull();
    });
  });
});

/** S8 W4-C (ui-audit PMo1 "缺基线的'工作区 × 模型矩阵'"). */
describe('PlatformModelsPage workspace × model matrix (PMo1)', () => {
  function workspace(overrides: Partial<PlatformWorkspaceWire> = {}): PlatformWorkspaceWire {
    return {
      id: 'ws-1',
      name: 'Acme',
      status: 'active',
      entryModel: null,
      allowedModels: [],
      ontologyEnforcement: 'reject',
      purpose: 'standard',
      expiresAt: null,
      disabledAt: null,
      purgeable: false,
      isDefault: true,
      memberCount: 1,
      owners: [],
      createdAt: '2026-09-01T00:00:00.000Z',
      ...overrides,
    };
  }

  it('shows a check for a model in the allow-list, none for one outside it, and "全部" for an unrestricted workspace', async () => {
    const http = scriptedHttp({
      get_platform_settings: () => platformSettings(),
      list_workspaces: (params) => {
        expect(params).toEqual({ status: 'active', includeExpired: false });
        return {
          items: [
            workspace({ id: 'ws-1', name: 'Acme', allowedModels: ['openai/gpt-4o'] }),
            workspace({ id: 'ws-2', name: 'Beta', isDefault: false, allowedModels: [] }),
          ],
        };
      },
      list_platform_models: () => ({
        items: [
          { id: 'openai/gpt-4o', provider: 'openai', model: 'gpt-4o' },
          { id: 'anthropic/claude-3', provider: 'anthropic', model: 'claude-3' },
        ],
      }),
    });
    const proxy = scriptedProxy({ 'GET /providers': () => ({ status: 200, body: listWire([]) }) });
    renderPage(http, proxy.fetchImpl);

    const table = await screen.findByTestId('workspace-model-matrix-table');
    const acmeRow = within(table).getByTestId('workspace-model-matrix-row-ws-1');
    const betaRow = within(table).getByTestId('workspace-model-matrix-row-ws-2');

    // Acme: only gpt-4o is allowed — its cell has the check icon, claude-3's does not.
    const acmeCells = acmeRow.querySelectorAll('td');
    expect(acmeCells[2]?.querySelector('svg')).toBeTruthy(); // gpt-4o column
    expect(acmeCells[3]?.textContent).toBe('—'); // claude-3 column

    // Beta: empty allow-list means every model — both columns show the check icon.
    expect(betaRow.textContent).toContain('全部');
    const betaCells = betaRow.querySelectorAll('td');
    expect(betaCells[2]?.querySelector('svg')).toBeTruthy();
    expect(betaCells[3]?.querySelector('svg')).toBeTruthy();
  });
});

describe('PlatformModelsPage — 哪些工作区能用 (batch 10c)', () => {
  it('names eight and counts the rest; two of one name are told apart', async () => {
    const http = scriptedHttp({
      list_workspaces: () => ({
        items: [
          ...Array.from({ length: 10 }, (_, i) => ({
            id: `ws-${i}`,
            name: i < 2 ? 'Same' : `W${i}`,
            allowedModels: [],
          })),
          { id: 'ws-none', name: 'None', allowedModels: ['other/model'] },
        ],
      }),
      list_platform_models: () => ({ items: [] }),
    });
    const proxy = scriptedProxy({
      'GET /providers': () => ({ status: 200, body: listWire([provider()]) }),
    });
    renderPage(http, proxy.fetchImpl);
    const table = await screen.findByTestId('providers-table');
    const row = within(table).getByTestId('provider-row-openai');
    pickRowAction(row, 'provider-actions', 'provider-open');
    expect((await screen.findByTestId('provider-workspaces')).textContent).toBe(
      '10 个：Same · ws-0、Same · ws-1、W2、W3、W4、W5、W6、W7，还有 2 个，都在本页的「每个工作区能用哪些模型」里。',
    );
  });

  it('a model counts by provider and id, only active workspaces are asked for, and a disabled provider names none', async () => {
    const asked: unknown[] = [];
    const http = scriptedHttp({
      list_workspaces: (params) => {
        asked.push(params);
        return {
          items: [
            { id: 'ws-1', name: '运维组', allowedModels: [`openai/${provider().models[0]?.id}`] },
            // The same model id at another provider is not this one's.
            { id: 'ws-2', name: 'Other', allowedModels: [`other/${provider().models[0]?.id}`] },
          ],
        };
      },
      list_platform_models: () => ({ items: [] }),
    });
    const proxy = scriptedProxy({
      'GET /providers': () => ({
        status: 200,
        body: listWire([provider(), provider({ id: 'off', enabled: false })]),
      }),
    });
    renderPage(http, proxy.fetchImpl);
    const table = await screen.findByTestId('providers-table');
    const open = (id: string) =>
      pickRowAction(
        within(table).getByTestId(`provider-row-${id}`),
        'provider-actions',
        'provider-open',
      );
    open('openai');
    expect((await screen.findByTestId('provider-workspaces')).textContent).toBe('1 个：运维组');
    expect(asked.length).toBeGreaterThan(0);
    for (const params of asked) expect(params).toEqual({ status: 'active', includeExpired: false });
    open('off');
    await waitFor(() =>
      expect(screen.getByTestId('provider-workspaces').textContent).toContain(
        '停用期间哪个工作区都用不了',
      ),
    );
    expect(screen.getByTestId('provider-workspaces').textContent).not.toContain('运维组');
  });
});

describe('PlatformModelsPage — a key no header can carry (review of #521)', () => {
  it('shows the stored key as needing re-entry, in the table and the drawer, and blocks the test', async () => {
    const http = scriptedHttp();
    const proxy = scriptedProxy({
      'GET /providers': () => ({
        status: 200,
        body: listWire([provider({ credentialSource: 'console', credentialInvalid: true })]),
      }),
    });
    renderPage(http, proxy.fetchImpl);
    const table = await screen.findByTestId('providers-table');
    const row = within(table).getByTestId('provider-row-openai');
    const chip = within(row).getByTestId('provider-credential');
    expect(chip.dataset.status).toBe('invalid');
    expect(chip.textContent).toContain('密钥含非法字符，请重新填写');
    const status = within(row).getByTestId('provider-enabled-chip');
    expect(status.dataset.status).toBe('key_invalid');
    expect(status.textContent).toBe('密钥无效');

    pickRowAction(row, 'provider-actions', 'provider-open');
    const drawer = await screen.findByTestId('provider-detail-drawer');
    expect(within(drawer).getByTestId('provider-credential-invalid').textContent).toContain(
      '请在下方重新填写',
    );
    expect(within(drawer).getByTestId('provider-test-panel').textContent).toContain(
      '密钥含非法字符',
    );
  });
});
