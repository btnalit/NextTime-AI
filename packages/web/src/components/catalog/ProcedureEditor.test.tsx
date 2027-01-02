// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nextStepKey } from '../../lib/catalog.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { draftScope, loadDraftValue, saveDraftValue } from '../../lib/drafts.js';
import { HttpError } from '../../lib/http-client.js';
import { LangProvider } from '../../lib/i18n.js';
import { hrefs } from '../../lib/router.js';
import { ProcedureEditor } from './ProcedureEditor.js';

afterEach(cleanup);

const GATES = [
  {
    id: 'gk-1',
    name: 'docker-prod',
    kind: 'http',
    status: 'active',
    operationCount: 3,
    createdAt: '',
  },
];

const OPERATIONS = [
  {
    gatekeeperId: 'gk-1',
    name: 'restart',
    mode: 'execute',
    blastRadius: 'medium',
    autoApprovable: false,
    version: 1,
    status: 'published',
  },
  {
    gatekeeperId: 'gk-1',
    name: 'prune',
    mode: 'execute',
    blastRadius: 'high',
    autoApprovable: false,
    version: 1,
    status: 'draft',
  },
];

function http(handlers: Record<string, (params: unknown) => unknown>) {
  const calls: { name: string; params: unknown }[] = [];
  const caller: CapabilityCaller = {
    call: vi.fn(async (name: string, params?: unknown) => {
      if (name !== 'get_workspace') calls.push({ name, params });
      const handler = handlers[name];
      if (!handler) throw new Error(`unscripted ${name}`);
      return handler(params);
    }) as CapabilityCaller['call'],
  };
  return { caller, calls };
}

/** The listbox a combobox's input controls. */
function listOf(input: HTMLElement): HTMLElement {
  return document.getElementById(input.getAttribute('aria-controls') ?? '') as HTMLElement;
}

/** Opens a combobox and returns the names it offers. */
function offered(input: HTMLInputElement): string[] {
  if (input.getAttribute('aria-expanded') !== 'true') fireEvent.click(input);
  return within(listOf(input))
    .queryAllByRole('option')
    .map((option) => option.querySelector('.combobox-option-label')?.textContent ?? '');
}

describe('ProcedureEditor (S6-A A2)', () => {
  it('builds typed steps and submits propose_procedure{procedure} in the ProposeProcedureContentSchema shape', async () => {
    const { caller, calls } = http({
      propose_procedure: () => ({
        id: 'pr-1',
        version: 1,
        status: 'draft',
        name: 'Deploy',
        draftDigest: 'sha256:proposed',
      }),
      publish_procedure: () => ({ id: 'pr-1', version: 1, status: 'published' }),
      list_operations: () => ({ items: OPERATIONS }),
    });
    render(
      <ProcedureEditor
        http={caller}
        gatekeepers={[
          {
            id: 'gk-1',
            name: 'docker-prod',
            kind: 'http',
            status: 'active',
            operationCount: 3,
            createdAt: '',
          },
        ]}
        workerDefinitions={[
          {
            id: 'wd-1',
            version: 1,
            kind: 'worker',
            status: 'published',
            definition: { name: 'Fixer' },
          },
          {
            id: 'wd-1',
            version: 2,
            kind: 'worker',
            status: 'published',
            definition: { name: 'Fixer' },
          },
        ]}
        onProposed={vi.fn()}
        onDone={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText(/^名称/), { target: { value: 'Deploy' } });
    fireEvent.change(screen.getByLabelText(/^描述/), {
      target: { value: 'Deploy web' },
    });

    fireEvent.click(screen.getByTestId('procedure-add-step'));
    fireEvent.click(screen.getByTestId('procedure-add-step'));
    fireEvent.click(screen.getByTestId('procedure-add-step'));
    const steps = screen.getAllByTestId('procedure-step');
    expect(steps).toHaveLength(3);

    const [first, second, third] = steps as [HTMLElement, HTMLElement, HTMLElement];
    fireEvent.change(within(first).getByTestId('procedure-step-kind'), {
      target: { value: 'operation' },
    });
    const gateSelect = within(first).getByLabelText(/门/) as HTMLSelectElement;
    // Legacy sweep (console batch, 2026-10-16): the gate option names its kind as HTTP, not http.
    await waitFor(() =>
      expect([...gateSelect.options].map((option) => option.textContent)).toContain(
        'docker-prod · HTTP',
      ),
    );
    fireEvent.change(gateSelect, { target: { value: 'gk-1' } });
    const operationInput = within(first).getByTestId(
      'procedure-step-operation',
    ) as HTMLInputElement;
    await waitFor(() => expect(operationInput.getAttribute('aria-busy')).toBeNull());
    expect(operationInput.disabled).toBe(false);
    // Only the gate's published Operations are offered — never a draft.
    expect(offered(operationInput)).toEqual(['restart']);
    fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: /restart/ }));
    expect(operationInput.value).toBe('restart');

    fireEvent.change(within(second).getByTestId('procedure-step-kind'), {
      target: { value: 'worker' },
    });
    fireEvent.change(within(second).getByLabelText(/Worker 定义/), { target: { value: 'wd-1' } });
    // field-inventory #26: one option per definition, the version picked from its own list
    // (newest first, newest preselected) — never typed.
    const definitionSelect = within(second).getByLabelText(/Worker 定义/) as HTMLSelectElement;
    expect([...definitionSelect.options].filter((o) => o.value === 'wd-1')).toHaveLength(1);
    const versionSelect = within(second).getByLabelText(/版本/) as HTMLSelectElement;
    expect(versionSelect.tagName).toBe('SELECT');
    // Legacy 481: the newest of several versions says so.
    const versionTexts = [...versionSelect.options].map((o) => o.textContent);
    expect(versionTexts).toHaveLength(2);
    expect(versionTexts[0]).toMatch(/^v2（最新）$/);
    expect(versionTexts[1]).toBe('v1');
    expect(versionSelect.value).toBe('2');

    fireEvent.change(within(third).getByLabelText(/^要问什么/), {
      target: { value: 'ops signs off' },
    });

    fireEvent.click(screen.getByTestId('procedure-submit'));
    await screen.findByTestId('draft-proposed');
    const proposeCalls = calls.filter((call) => call.name !== 'list_operations');
    expect(proposeCalls[0]).toEqual({
      name: 'propose_procedure',
      params: {
        procedure: {
          name: 'Deploy',
          description: 'Deploy web',
          steps: [
            { kind: 'operation', gatekeeperId: 'gk-1', operationName: 'restart' },
            { kind: 'worker', definitionId: 'wd-1', version: 2 },
            { kind: 'approval', description: 'ops signs off' },
          ],
        },
      },
    });
    fireEvent.click(screen.getByTestId('draft-publish'));
    await waitFor(() =>
      expect(calls.at(-1)).toEqual({
        name: 'publish_procedure',
        params: { procedureId: 'pr-1', version: 1, draftDigest: 'sha256:proposed' },
      }),
    );
  });

  it('rejects an invalid step with a field error at its path, and the JSON view round-trips into the form', async () => {
    const { caller, calls } = http({});
    render(<ProcedureEditor http={caller} onProposed={vi.fn()} onDone={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(/^名称/), { target: { value: 'X' } });
    fireEvent.change(screen.getByLabelText(/^描述/), { target: { value: 'Y' } });
    fireEvent.click(screen.getByTestId('procedure-add-step'));
    fireEvent.click(screen.getByTestId('procedure-submit'));
    await waitFor(() => expect(screen.getAllByRole('alert').length).toBeGreaterThan(0));
    expect(calls).toHaveLength(0);

    fireEvent.click(screen.getByTestId('procedure-view-json'));
    const json = screen.getByTestId('procedure-json');
    fireEvent.change(within(json).getByRole('textbox'), {
      target: {
        value: JSON.stringify({
          name: 'From JSON',
          description: 'd',
          steps: [{ kind: 'verify', description: 'health ok' }],
        }),
      },
    });
    fireEvent.click(screen.getByTestId('procedure-json-apply'));
    expect((screen.getByLabelText(/^名称/) as HTMLInputElement).value).toBe('From JSON');
    const step = screen.getByTestId('procedure-step');
    expect((within(step).getByTestId('procedure-step-kind') as HTMLSelectElement).value).toBe(
      'verify',
    );
    expect((within(step).getByLabelText(/说明/) as HTMLInputElement).value).toBe('health ok');
  });

  it('copy mode pre-fills the steps from the row and says the result is a new Procedure', () => {
    const { caller } = http({});
    render(
      <ProcedureEditor
        http={caller}
        copyOf={{
          id: 'pr-1',
          version: 2,
          status: 'published',
          name: 'Deploy',
          description: 'Deploy web',
          steps: [{ kind: 'approval', description: 'sign off' }],
        }}
        onProposed={vi.fn()}
        onDone={vi.fn()}
      />,
    );
    // One language per string (the zh default) — the old notice glued both halves together.
    const notice = screen.getByTestId('procedure-copy-notice').textContent ?? '';
    expect(notice).toContain('新的');
    expect(notice).not.toContain('Copied from');
    expect(screen.getAllByTestId('procedure-step')).toHaveLength(1);
    expect((screen.getByLabelText(/^名称/) as HTMLInputElement).value).toBe('Deploy');
  });

  it('a copy keeps what its steps say of a goal’s plan, and its parameters, through edits, the JSON view and the save (S11 GO5d-2)', async () => {
    const { caller, calls } = http({
      propose_procedure: () => ({ id: 'pr-9', version: 1, status: 'draft', name: 'Renew' }),
    });
    const parameters = {
      type: 'object',
      properties: { site: { type: 'string' } },
      required: ['site'],
    };
    const fetch = {
      kind: 'worker',
      definitionId: 'wd-1',
      version: 2,
      key: 'fetch',
      dependsOn: [],
      input: { mode: 'safe' },
      bindings: [{ to: 'target.site', from: '$params', path: 'site' }],
      outputSchema: { type: 'object', properties: { hosts: { type: 'array' } } },
      maxAttempts: 2,
    };
    const apply = {
      kind: 'worker',
      definitionId: 'wd-1',
      version: 2,
      dependsOn: ['fetch'],
      bindings: [{ to: 'hosts', from: 'fetch', path: 'hosts' }],
    };
    const check = {
      kind: 'observe_predicate',
      key: 'valid',
      check: {
        gatekeeperId: '5f0c1a52-8a2e-4f3b-9c61-0d2b7e4a9f10',
        operation: 'cert.status',
        expect: { path: 'state', op: 'eq', value: 'valid' },
      },
    };
    render(
      <ProcedureEditor
        http={caller}
        copyOf={{
          id: 'pr-1',
          version: 3,
          status: 'published',
          name: 'Renew',
          description: 'Renew the certificates',
          steps: [
            fetch,
            apply,
            { kind: 'verify', description: 'The certificate is valid.', check },
            { kind: 'approval', description: 'The owner agrees.' },
          ],
          parameters,
        }}
        onProposed={vi.fn()}
        onDone={vi.fn()}
      />,
    );
    // Legacy 453: the form shows what each step says of the plan, field by field.
    const steps = screen.getAllByTestId('procedure-step');
    const [first, second, third] = steps as [HTMLElement, HTMLElement, HTMLElement];
    expect((within(first).getByTestId('procedure-step-plan-key') as HTMLInputElement).value).toBe(
      'fetch',
    );
    expect(
      (within(first).getByTestId('procedure-step-depends-own') as HTMLInputElement).checked,
    ).toBe(true);
    // The other Worker step, and the checkpoint (GO19b).
    expect(
      within(first)
        .getAllByTestId('procedure-step-depends-on')
        .map((box) => box.closest('label')?.textContent),
    ).toEqual([
      'step-2（它在等这一步，不能反过来等它）',
      'step-4（检查点）（它在等这一步，不能反过来等它）',
    ]);
    expect((within(first).getByTestId('procedure-step-attempts') as HTMLSelectElement).value).toBe(
      '2',
    );
    expect(
      JSON.parse((within(first).getByTestId('procedure-step-input') as HTMLTextAreaElement).value),
    ).toEqual({ mode: 'safe' });
    expect(
      (within(first).getByTestId('procedure-step-binding-from') as HTMLSelectElement).value,
    ).toBe('$params');
    expect(
      within(first)
        .getAllByTestId('procedure-step-output-field-name')
        .map((input) => (input as HTMLInputElement).value),
    ).toEqual(['hosts']);
    // A binding the page can already tell is fine says nothing; the step it waits for is chosen.
    expect(within(second).queryByTestId('procedure-step-binding-issue')).toBeNull();
    expect(
      (within(second).getAllByTestId('procedure-step-depends-on') as HTMLInputElement[]).map(
        (box) => [box.dataset.depKey, box.checked],
      ),
    ).toEqual([
      ['fetch', true],
      ['step-4', false],
    ]);
    expect(
      (within(third).getByTestId('procedure-step-check-kind') as HTMLSelectElement).value,
    ).toBe('observe_predicate');
    expect(within(third).getByTestId('procedure-step-check-sentence').textContent).toMatch(
      /^平台会检查：/,
    );
    const parameterRows = screen.getAllByTestId('procedure-parameters-field');
    expect(parameterRows).toHaveLength(1);
    expect(
      (
        within(parameterRows[0] as HTMLElement).getByTestId(
          'procedure-parameters-field-required',
        ) as HTMLInputElement
      ).checked,
    ).toBe(true);

    // Editing what the form edits leaves the rest as it was — in the JSON view too.
    fireEvent.change(within(second).getByLabelText(/^说明/), {
      target: { value: 'apply the new certificates' },
    });
    fireEvent.click(screen.getByTestId('procedure-view-json'));
    fireEvent.click(screen.getByTestId('procedure-json-apply'));
    fireEvent.click(screen.getByTestId('procedure-submit'));
    await screen.findByTestId('draft-proposed');
    expect(calls.find((call) => call.name === 'propose_procedure')?.params).toEqual({
      procedure: {
        name: 'Renew',
        description: 'Renew the certificates',
        steps: [
          fetch,
          { ...apply, description: 'apply the new certificates' },
          { kind: 'verify', description: 'The certificate is valid.', check },
          { kind: 'approval', description: 'The owner agrees.' },
        ],
        parameters,
      },
    });
  });

  it('what is refused shows on the field it is about (legacy 453)', async () => {
    const { caller, calls } = http({});
    render(<ProcedureEditor http={caller} onProposed={vi.fn()} onDone={vi.fn()} />);
    fireEvent.click(screen.getByTestId('procedure-view-json'));
    fireEvent.change(within(screen.getByTestId('procedure-json')).getByRole('textbox'), {
      target: {
        value: JSON.stringify({
          name: 'Bad',
          description: 'd',
          steps: [
            { kind: 'worker', definitionId: 'wd-1', version: 1, maxAttempts: 0 },
            { kind: 'verify', description: 'ok', check: { kind: 'observe_predicate' } },
          ],
          parameters: { type: 'string' },
        }),
      },
    });
    fireEvent.click(screen.getByTestId('procedure-json-apply'));
    fireEvent.click(screen.getByTestId('procedure-submit'));
    const [worker, verify] = screen.getAllByTestId('procedure-step') as [HTMLElement, HTMLElement];
    // The attempts the platform does not allow are kept, named, and refused at their field.
    const attempts = within(worker).getByTestId('procedure-step-attempts') as HTMLSelectElement;
    expect(attempts.value).toBe('0');
    expect(attempts.getAttribute('aria-invalid')).toBe('true');
    // The check's missing key, gate and expectation, each at its own field.
    await within(verify).findByTestId('procedure-step-check-key');
    expect(
      within(verify).getByTestId('procedure-step-check-key').getAttribute('aria-invalid'),
    ).toBe('true');
    expect(
      within(verify).getByTestId('procedure-step-check-expect-path').getAttribute('aria-invalid'),
    ).toBe('true');
    // Parameters the field list cannot say stay JSON, with the schema's complaint under them.
    expect(screen.getByTestId('procedure-parameters-json-only')).toBeTruthy();
    expect(screen.getByTestId('procedure-parameters-errors').textContent).not.toBe('');
    expect(screen.queryByTestId('procedure-step-errors')).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('builds a template from the form: keys, bindings from the parameters and a step’s output, contracts, a platform check (legacy 453)', async () => {
    const { caller, calls } = http({
      propose_procedure: () => ({ id: 'pr-5', version: 1, status: 'draft', name: 'Renew' }),
    });
    render(
      <ProcedureEditor
        http={caller}
        workerDefinitions={[
          {
            id: 'wd-1',
            version: 1,
            kind: 'worker',
            status: 'published',
            definition: { name: 'Fixer' },
          },
        ]}
        onProposed={vi.fn()}
        onDone={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText(/^名称/), { target: { value: 'Renew' } });
    fireEvent.change(screen.getByLabelText(/^描述/), { target: { value: 'Renew certs' } });
    for (let i = 0; i < 3; i += 1) fireEvent.click(screen.getByTestId('procedure-add-step'));
    const [fetch, apply, verify] = screen.getAllByTestId('procedure-step') as [
      HTMLElement,
      HTMLElement,
      HTMLElement,
    ];
    for (const step of [fetch, apply]) {
      fireEvent.change(within(step).getByTestId('procedure-step-kind'), {
        target: { value: 'worker' },
      });
      fireEvent.change(within(step).getByLabelText(/Worker 定义/), { target: { value: 'wd-1' } });
    }

    // The parameters, as a field list.
    fireEvent.click(screen.getByTestId('procedure-add-parameters'));
    fireEvent.click(screen.getByTestId('procedure-parameters-add-field'));
    fireEvent.change(screen.getByTestId('procedure-parameters-field-name'), {
      target: { value: 'site' },
    });
    fireEvent.click(screen.getByTestId('procedure-parameters-field-required'));

    // The first step: its key, an output contract, and its input bound to a parameter.
    const key = within(fetch).getByTestId('procedure-step-plan-key');
    expect((key as HTMLInputElement).placeholder).toBe('step-1');
    fireEvent.focus(key);
    fireEvent.change(key, { target: { value: 'fetch' } });
    fireEvent.blur(key);
    fireEvent.click(within(fetch).getByTestId('procedure-step-add-output'));
    fireEvent.click(within(fetch).getByTestId('procedure-step-output-add-field'));
    fireEvent.change(within(fetch).getByTestId('procedure-step-output-field-name'), {
      target: { value: 'hosts' },
    });
    fireEvent.change(within(fetch).getByTestId('procedure-step-output-field-kind'), {
      target: { value: 'array' },
    });
    fireEvent.click(within(fetch).getByTestId('procedure-step-add-binding'));
    fireEvent.change(within(fetch).getByTestId('procedure-step-binding-to'), {
      target: { value: 'target.site' },
    });
    fireEvent.change(within(fetch).getByTestId('procedure-step-binding-from'), {
      target: { value: '$params' },
    });
    // The path is offered from the fields the source declares.
    const paramPath = within(fetch).getByTestId('procedure-step-binding-path') as HTMLInputElement;
    expect(offered(paramPath)).toEqual(['site']);
    fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: 'site' }));

    // The second waits for the first by default; its input takes the first's output.
    expect(
      within(apply).getByTestId('procedure-step-depends-default').parentElement?.textContent,
    ).toMatch(/fetch/);
    fireEvent.click(within(apply).getByTestId('procedure-step-add-binding'));
    fireEvent.change(within(apply).getByTestId('procedure-step-binding-to'), {
      target: { value: 'hosts' },
    });
    const sources = within(apply).getByTestId('procedure-step-binding-from') as HTMLSelectElement;
    expect([...sources.options].map((option) => option.value)).toEqual(['', '$params', 'fetch']);
    fireEvent.change(sources, { target: { value: 'fetch' } });
    const stepPath = within(apply).getByTestId('procedure-step-binding-path') as HTMLInputElement;
    expect(offered(stepPath)).toEqual(['hosts']);
    fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: 'hosts' }));
    fireEvent.change(within(apply).getByTestId('procedure-step-attempts'), {
      target: { value: '4' },
    });

    // The last: a check the platform makes.
    fireEvent.change(within(verify).getByTestId('procedure-step-kind'), {
      target: { value: 'verify' },
    });
    fireEvent.change(within(verify).getByLabelText(/^说明/), { target: { value: 'Valid.' } });
    fireEvent.change(within(verify).getByTestId('procedure-step-check-kind'), {
      target: { value: 'observe_predicate' },
    });
    expect((within(verify).getByTestId('procedure-step-check-key') as HTMLInputElement).value).toBe(
      'check-3',
    );
    fireEvent.change(within(verify).getByLabelText(/观察哪个门/), {
      target: { value: '5f0c1a52-8a2e-4f3b-9c61-0d2b7e4a9f10' },
    });
    fireEvent.change(within(verify).getByTestId('procedure-step-check-operation-input'), {
      target: { value: 'cert.status' },
    });
    // What the result must satisfy, as a condition: where, how it compares, the value.
    fireEvent.change(within(verify).getByTestId('procedure-step-check-expect-path'), {
      target: { value: 'state' },
    });
    fireEvent.change(within(verify).getByTestId('procedure-step-check-expect-value'), {
      target: { value: 'valid' },
    });
    expect(within(verify).getByTestId('procedure-step-check-sentence')).toBeTruthy();

    fireEvent.click(screen.getByTestId('procedure-submit'));
    await screen.findByTestId('draft-proposed');
    expect(calls.find((call) => call.name === 'propose_procedure')?.params).toEqual({
      procedure: {
        name: 'Renew',
        description: 'Renew certs',
        steps: [
          {
            kind: 'worker',
            definitionId: 'wd-1',
            version: 1,
            key: 'fetch',
            bindings: [{ to: 'target.site', from: '$params', path: 'site' }],
            outputSchema: { type: 'object', properties: { hosts: { type: 'array' } } },
          },
          {
            kind: 'worker',
            definitionId: 'wd-1',
            version: 1,
            bindings: [{ to: 'hosts', from: 'fetch', path: 'hosts' }],
            maxAttempts: 4,
          },
          {
            kind: 'verify',
            description: 'Valid.',
            check: {
              kind: 'observe_predicate',
              key: 'check-3',
              check: {
                gatekeeperId: '5f0c1a52-8a2e-4f3b-9c61-0d2b7e4a9f10',
                operation: 'cert.status',
                expect: { path: 'state', op: 'eq', value: 'valid' },
              },
            },
          },
        ],
        parameters: {
          type: 'object',
          properties: { site: { type: 'string' } },
          required: ['site'],
        },
      },
    });
  });

  it('RS2: what a check asks of the time before the work is chosen; 期望变化 is sent as saying none, and a stored 要求保持 is kept', async () => {
    const { caller, calls } = http({
      propose_procedure: () => ({ id: 'pr-7', version: 1, status: 'draft', name: 'Look' }),
    });
    const observe = (key: string, intent?: 'hold') => ({
      kind: 'verify',
      description: key,
      check: {
        kind: 'observe_predicate',
        key,
        check: {
          gatekeeperId: '5f0c1a52-8a2e-4f3b-9c61-0d2b7e4a9f10',
          operation: 'cert.status',
          expect: { path: 'state', op: 'eq', value: 'valid' },
        },
        ...(intent ? { intent } : {}),
      },
    });
    const worker = { kind: 'worker', definitionId: 'wd-1', version: 2 };
    render(
      <ProcedureEditor
        http={caller}
        copyOf={{
          id: 'pr-1',
          version: 3,
          status: 'published',
          name: 'Look',
          description: 'Look at it',
          steps: [worker, observe('a', 'hold'), observe('b'), observe('c', 'hold')] as never,
        }}
        onProposed={vi.fn()}
        onDone={vi.fn()}
      />,
    );
    const rows = await screen.findAllByTestId('procedure-step');
    const intentOf = (index: number) =>
      within(rows[index] as HTMLElement).getByTestId(
        'procedure-step-check-intent',
      ) as HTMLSelectElement;
    expect([1, 2, 3].map((index) => intentOf(index).value)).toEqual(['hold', 'change', 'hold']);
    expect(screen.queryByTestId('procedure-holds-only')).toBeNull();
    fireEvent.change(intentOf(2), { target: { value: 'hold' } });
    expect(screen.getByTestId('procedure-holds-only').textContent).toContain(
      '用这个流程提目标会被拒绝',
    );
    fireEvent.change(intentOf(1), { target: { value: 'change' } });
    expect(screen.queryByTestId('procedure-holds-only')).toBeNull();
    expect((rows[2] as HTMLElement).textContent).toContain('开工前就应当成立，做完仍然成立');
    fireEvent.click(screen.getByTestId('procedure-submit'));
    await screen.findByTestId('draft-proposed');
    expect(
      (
        calls.find((call) => call.name === 'propose_procedure')?.params as {
          procedure: { steps: unknown[] };
        }
      ).procedure.steps,
    ).toEqual([worker, observe('a'), observe('b', 'hold'), observe('c', 'hold')]);
  });

  it('S11 GO13: a worker step without an output contract can adopt its Worker version’s, field by field, in one press', async () => {
    const { caller, calls } = http({
      propose_procedure: () => ({ id: 'pr-6', version: 1, status: 'draft', name: 'Scan' }),
    });
    render(
      <ProcedureEditor
        http={caller}
        workerDefinitions={[
          {
            id: 'wd-1',
            version: 2,
            kind: 'worker',
            status: 'published',
            definition: {
              name: 'Scanner',
              outputSchema: {
                type: 'object',
                properties: { hosts: { type: 'array' } },
                required: ['hosts'],
              },
            },
          },
          {
            id: 'wd-1',
            version: 1,
            kind: 'worker',
            status: 'published',
            definition: { name: 'Scanner' },
          },
        ]}
        onProposed={vi.fn()}
        onDone={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText(/^名称/), { target: { value: 'Scan' } });
    fireEvent.change(screen.getByLabelText(/^描述/), { target: { value: 'Scan hosts' } });
    fireEvent.click(screen.getByTestId('procedure-add-step'));
    const scan = screen.getByTestId('procedure-step');
    fireEvent.change(within(scan).getByTestId('procedure-step-kind'), {
      target: { value: 'worker' },
    });
    fireEvent.change(within(scan).getByLabelText(/Worker 定义/), { target: { value: 'wd-1' } });
    // The newest version, which declares one, is picked: adopt it.
    expect((within(scan).getByTestId('steps.0-version') as HTMLSelectElement).value).toBe('2');
    fireEvent.click(within(scan).getByTestId('procedure-step-adopt-output'));
    expect(
      (within(scan).getByTestId('procedure-step-output-field-name') as HTMLInputElement).value,
    ).toBe('hosts');
    // Once the step has a contract, there is nothing to adopt; v1 declares none either.
    expect(within(scan).queryByTestId('procedure-step-adopt-output')).toBeNull();
    fireEvent.click(within(scan).getByTestId('procedure-step-output-remove'));
    fireEvent.change(within(scan).getByTestId('steps.0-version'), { target: { value: '1' } });
    expect(within(scan).queryByTestId('procedure-step-adopt-output')).toBeNull();
    fireEvent.change(within(scan).getByTestId('steps.0-version'), { target: { value: '2' } });
    fireEvent.click(within(scan).getByTestId('procedure-step-adopt-output'));
    fireEvent.click(screen.getByTestId('procedure-submit'));
    await screen.findByTestId('draft-proposed');
    const proposed = calls.find((call) => call.name === 'propose_procedure')?.params as {
      procedure: { steps: { outputSchema?: unknown }[] };
    };
    expect(proposed.procedure.steps[0]?.outputSchema).toEqual({
      type: 'object',
      properties: { hosts: { type: 'array' } },
      required: ['hosts'],
    });
  });

  it('S11 GO13 (UX on #880): a contract adopted from v1 says so once the step is on v2, which declares another, and takes v2’s in one press', async () => {
    const { caller, calls } = http({
      propose_procedure: () => ({ id: 'pr-7', version: 1, status: 'draft', name: 'Count' }),
    });
    const v1 = {
      type: 'object',
      properties: { total: { type: 'integer' }, ok: { type: 'boolean' } },
      required: ['total', 'ok'],
    };
    const v2 = {
      type: 'object',
      properties: { items: { type: 'array' } },
      required: ['items'],
    };
    render(
      <ProcedureEditor
        http={caller}
        workerDefinitions={[
          {
            id: 'wd-1',
            version: 2,
            kind: 'worker',
            status: 'published',
            definition: { name: 'Counter', outputSchema: v2 },
          },
          {
            id: 'wd-1',
            version: 1,
            kind: 'worker',
            status: 'published',
            definition: { name: 'Counter', outputSchema: v1 },
          },
        ]}
        onProposed={vi.fn()}
        onDone={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText(/^名称/), { target: { value: 'Count' } });
    fireEvent.change(screen.getByLabelText(/^描述/), { target: { value: 'Count hosts' } });
    fireEvent.click(screen.getByTestId('procedure-add-step'));
    const step = screen.getByTestId('procedure-step');
    fireEvent.change(within(step).getByTestId('procedure-step-kind'), {
      target: { value: 'worker' },
    });
    fireEvent.change(within(step).getByLabelText(/Worker 定义/), { target: { value: 'wd-1' } });
    fireEvent.change(within(step).getByTestId('steps.0-version'), { target: { value: '1' } });
    fireEvent.click(within(step).getByTestId('procedure-step-adopt-output'));
    // Adopted and left alone: it is v1's, nothing to say.
    expect(within(step).queryByTestId('procedure-step-output-differs')).toBeNull();

    // On v2 the step still carries v1's contract: the page says so and offers v2's.
    fireEvent.change(within(step).getByTestId('steps.0-version'), { target: { value: '2' } });
    const differs = within(step).getByTestId('procedure-step-output-differs');
    expect(differs.textContent).toContain('所选 Worker 版本 v2 声明的不同');
    const names = () =>
      within(step)
        .getAllByTestId('procedure-step-output-field-name')
        .map((input) => (input as HTMLInputElement).value);
    expect(names()).toEqual(['total', 'ok']);
    fireEvent.click(within(step).getByTestId('procedure-step-use-worker-output'));
    expect(names()).toEqual(['items']);
    expect(within(step).queryByTestId('procedure-step-output-differs')).toBeNull();

    // A contract edited by hand differs too, whatever the version.
    fireEvent.change(within(step).getByTestId('procedure-step-output-field-name'), {
      target: { value: 'rows' },
    });
    expect(within(step).getByTestId('procedure-step-output-differs')).toBeTruthy();
    fireEvent.change(within(step).getByTestId('procedure-step-output-field-name'), {
      target: { value: 'items' },
    });
    expect(within(step).queryByTestId('procedure-step-output-differs')).toBeNull();

    fireEvent.click(screen.getByTestId('procedure-submit'));
    await screen.findByTestId('draft-proposed');
    const proposed = calls.find((call) => call.name === 'propose_procedure')?.params as {
      procedure: { steps: { version?: number; outputSchema?: unknown }[] };
    };
    expect(proposed.procedure.steps[0]?.outputSchema).toEqual(v2);
  });

  it('A3: a step’s deliverable is picked from its output contract; a second step naming one is refused here', async () => {
    const { caller, calls } = http({
      propose_procedure: () => ({ id: 'pr-7', version: 1, status: 'draft', name: 'Report' }),
    });
    const outputSchema = {
      type: 'object',
      properties: { report: { type: 'string' }, n: { type: 'integer' } },
      required: ['report', 'n'],
    };
    const worker = { kind: 'worker', definitionId: 'wd-1', version: 1, outputSchema };
    render(
      <ProcedureEditor
        http={caller}
        copyOf={{
          id: 'pr-1',
          version: 1,
          status: 'published',
          name: 'Report',
          description: 'Two steps',
          steps: [worker, { ...worker, deliverable: { field: 'report' } }],
        }}
        onProposed={vi.fn()}
        onDone={vi.fn()}
      />,
    );
    const [first, second] = screen.getAllByTestId('procedure-step') as [HTMLElement, HTMLElement];
    const pick = (step: HTMLElement) =>
      within(step).getByTestId('procedure-step-deliverable') as HTMLSelectElement;
    expect(pick(second).value).toBe('report');
    expect([...pick(first).options].map((option) => option.value)).toEqual(['', 'report']);
    fireEvent.change(pick(first), { target: { value: 'report' } });
    fireEvent.click(screen.getByTestId('procedure-submit'));
    await waitFor(() =>
      expect(second.textContent).toContain('第 1 步已经定了交付物，一个目标只有一份。'),
    );
    expect(calls.some((call) => call.name === 'propose_procedure')).toBe(false);
    fireEvent.change(pick(second), { target: { value: '' } });
    fireEvent.click(screen.getByTestId('procedure-submit'));
    await screen.findByTestId('draft-proposed');
    const sent = calls.find((call) => call.name === 'propose_procedure')?.params as {
      procedure: { steps: unknown[] };
    };
    expect(sent.procedure.steps).toEqual([{ ...worker, deliverable: { field: 'report' } }, worker]);
  });

  it('A3: a deliverable its output contract no longer offers is refused here, not at publish', async () => {
    const { caller, calls } = http({
      propose_procedure: () => ({ id: 'pr-8', version: 1, status: 'draft', name: 'Report' }),
    });
    const step = (field: string) => ({
      kind: 'worker',
      definitionId: 'wd-1',
      version: 1,
      outputSchema: {
        type: 'object',
        properties: { [field]: { type: 'string' } },
        required: [field],
      },
      deliverable: { field: 'report' },
    });
    render(
      <ProcedureEditor
        http={caller}
        copyOf={{
          id: 'pr-1',
          version: 1,
          status: 'published',
          name: 'Report',
          description: 'One step',
          steps: [step('weekly')],
        }}
        onProposed={vi.fn()}
        onDone={vi.fn()}
      />,
    );
    const pick = screen.getByTestId('procedure-step-deliverable') as HTMLSelectElement;
    expect(pick.getAttribute('aria-invalid')).toBe('true');
    fireEvent.click(screen.getByTestId('procedure-submit'));
    await waitFor(() => expect(document.activeElement).toBe(pick));
    expect(calls.some((call) => call.name === 'propose_procedure')).toBe(false);
    fireEvent.change(pick, { target: { value: 'weekly' } });
    fireEvent.click(screen.getByTestId('procedure-submit'));
    await screen.findByTestId('draft-proposed');
    expect(calls.find((call) => call.name === 'propose_procedure')?.params).toMatchObject({
      procedure: { steps: [{ ...step('weekly'), deliverable: { field: 'weekly' } }] },
    });
  });

  it('a renamed key is followed by what named it, and a removal keeps a named step’s key (legacy 453)', async () => {
    const { caller, calls } = http({
      propose_procedure: () => ({ id: 'pr-6', version: 1, status: 'draft', name: 'Two' }),
    });
    render(
      <ProcedureEditor
        http={caller}
        copyOf={{
          id: 'pr-1',
          version: 1,
          status: 'published',
          name: 'Two',
          description: 'Two steps',
          steps: [
            { kind: 'approval', description: 'go' },
            { kind: 'worker', definitionId: 'wd-1', version: 1, outputSchema: { type: 'object' } },
            {
              kind: 'worker',
              definitionId: 'wd-1',
              version: 1,
              dependsOn: ['step-2'],
              bindings: [{ to: 'h', from: 'step-2', path: 'h' }],
            },
          ],
        }}
        onProposed={vi.fn()}
        onDone={vi.fn()}
      />,
    );
    const [, fetch] = screen.getAllByTestId('procedure-step') as [HTMLElement, HTMLElement];
    fireEvent.click(within(fetch).getByText(/用流程生成目标时/));
    const key = within(fetch).getByTestId('procedure-step-plan-key');
    fireEvent.focus(key);
    fireEvent.change(key, { target: { value: 'fetch' } });
    fireEvent.blur(key);
    // Taking the approval step out moves both Workers up: the named one keeps its key.
    fireEvent.click(screen.getByRole('button', { name: '移除第 1 步' }));
    fireEvent.click(screen.getByTestId('procedure-submit'));
    await screen.findByTestId('draft-proposed');
    const sent = calls.find((call) => call.name === 'propose_procedure')?.params as {
      procedure: { steps: unknown[] };
    };
    expect(sent.procedure.steps).toEqual([
      {
        kind: 'worker',
        definitionId: 'wd-1',
        version: 1,
        key: 'fetch',
        outputSchema: { type: 'object' },
      },
      {
        kind: 'worker',
        definitionId: 'wd-1',
        version: 1,
        dependsOn: ['fetch'],
        bindings: [{ to: 'h', from: 'fetch', path: 'h' }],
      },
    ]);
  });

  it('never leads into a cycle: a step waiting for this one cannot be waited for or taken from (UX P2-2 on #738)', () => {
    const { caller } = http({});
    const worker = (key: string, extra: Record<string, unknown> = {}) => ({
      kind: 'worker',
      definitionId: 'wd-1',
      version: 1,
      key,
      outputSchema: { type: 'object', properties: { n: { type: 'integer' } } },
      ...extra,
    });
    render(
      <ProcedureEditor
        http={caller}
        copyOf={{
          id: 'pr-1',
          version: 1,
          status: 'published',
          name: 'Three',
          description: 'Three steps',
          steps: [
            worker('scan', { bindings: [{ to: 'n', from: 'recount', path: 'n' }] }),
            worker('recount'),
            worker('report', {
              dependsOn: ['recount'],
              bindings: [{ to: 'n', from: 'scan', path: 'n' }],
            }),
          ],
        }}
        onProposed={vi.fn()}
        onDone={vi.fn()}
      />,
    );
    const [scan, , report] = screen.getAllByTestId('procedure-step') as [
      HTMLElement,
      HTMLElement,
      HTMLElement,
    ];
    // recount waits for scan: scan's sources offer it disabled, and say why.
    const sources = within(scan).getByTestId('procedure-step-binding-from') as HTMLSelectElement;
    const recountOption = [...sources.options].find((option) => option.value === 'recount');
    expect(recountOption?.textContent).toMatch(/它在等这一步/);
    // It is the source already (from the copy): said in the form's words, with no way to wait. It
    // waits only because it stands later, so moving it is a way out (UX on #2064).
    expect(within(scan).getByTestId('procedure-step-binding-issue').textContent).toBe(
      '步骤 recount 排在这一步后面，还没有输出可取：把它移到这一步前面，或者换一个来源。',
    );
    expect(within(scan).queryByTestId('procedure-step-binding-wait')).toBeNull();
    fireEvent.click(within(scan).getByTestId('procedure-step-depends-own'));
    const waits = within(scan).getAllByTestId('procedure-step-depends-on') as HTMLInputElement[];
    expect(waits.map((box) => box.disabled)).toEqual([true, true]);
    expect(within(scan).getAllByTestId('procedure-step-depends-loops')).toHaveLength(2);

    // report says it waits for recount only: taking from scan says so, and one click adds the wait.
    expect(within(report).getByTestId('procedure-step-binding-issue').textContent).toMatch(
      /^这一步不等步骤 scan 完成.*「什么时候开始」/,
    );
    fireEvent.click(within(report).getByTestId('procedure-step-binding-wait'));
    expect(
      (within(report).getByTestId('procedure-step-depends-own') as HTMLInputElement).checked,
    ).toBe(true);
    const reportWaits = within(report).getAllByTestId(
      'procedure-step-depends-on',
    ) as HTMLInputElement[];
    expect(reportWaits.map((box) => box.checked)).toEqual([true, true]);
    expect(within(report).queryByTestId('procedure-step-binding-issue')).toBeNull();
  });

  it('a step that names none waits for the steps it takes from too; choosing starts from those (GO19b-4)', () => {
    const { caller } = http({});
    const worker = (key: string, extra: Record<string, unknown> = {}) => ({
      kind: 'worker',
      definitionId: 'wd-1',
      version: 1,
      key,
      outputSchema: { type: 'object', properties: { n: { type: 'integer' } } },
      ...extra,
    });
    render(
      <ProcedureEditor
        http={caller}
        copyOf={{
          id: 'pr-1',
          version: 1,
          status: 'published',
          name: 'Three',
          description: 'Three steps',
          steps: [
            worker('scan'),
            worker('recount'),
            worker('report', { bindings: [{ to: 'n', from: 'scan', path: 'n' }] }),
          ],
        }}
        onProposed={vi.fn()}
        onDone={vi.fn()}
      />,
    );
    const [scan, , report] = screen.getAllByTestId('procedure-step') as [
      HTMLElement,
      HTMLElement,
      HTMLElement,
    ];
    expect(within(report).getByTestId('procedure-step-depends').textContent).toContain(
      '按顺序：等上一步 recount 和它取值的步骤 scan 完成',
    );
    expect(within(report).queryByTestId('procedure-step-binding-issue')).toBeNull();
    fireEvent.click(within(report).getByTestId('procedure-step-depends-own'));
    const chosen = within(report).getAllByTestId('procedure-step-depends-on') as HTMLInputElement[];
    expect(chosen.map((box) => [box.dataset.depKey, box.checked])).toEqual([
      ['scan', true],
      ['recount', true],
    ]);
    // report waits for scan that way too: scan cannot wait for report.
    const sources = within(scan).queryAllByTestId('procedure-step-depends-loops');
    expect(sources).toHaveLength(0);
    fireEvent.click(within(scan).getByTestId('procedure-step-depends-own'));
    expect(within(scan).getAllByTestId('procedure-step-depends-loops')).toHaveLength(2);
  });

  it('a cycle that came with the Procedure is said where it is (UX P2-2 on #738)', () => {
    const { caller } = http({});
    render(
      <ProcedureEditor
        http={caller}
        copyOf={{
          id: 'pr-1',
          version: 1,
          status: 'published',
          name: 'Loop',
          description: 'Two steps waiting for each other',
          steps: [
            { kind: 'worker', definitionId: 'wd-1', version: 1, key: 'a', dependsOn: ['b'] },
            { kind: 'worker', definitionId: 'wd-1', version: 1, key: 'b' },
          ],
        }}
        onProposed={vi.fn()}
        onDone={vi.fn()}
      />,
    );
    const [a, b] = screen.getAllByTestId('procedure-step') as [HTMLElement, HTMLElement];
    expect(within(a).getByTestId('procedure-step-depends-cycle').textContent).toMatch(
      /^这一步在等 b/,
    );
    expect(within(b).getByTestId('procedure-step-depends-cycle').textContent).toMatch(
      /^这一步在等 a/,
    );
    // Taking the wait out is still possible, and ends it.
    const [toB] = within(a).getAllByTestId('procedure-step-depends-on') as [HTMLInputElement];
    expect(toB.disabled).toBe(false);
    fireEvent.click(toB);
    expect(screen.queryByTestId('procedure-step-depends-cycle')).toBeNull();
  });

  it('a control its own change takes away hands focus on, not to <body> (UX P3-5 on #738)', () => {
    const { caller } = http({});
    const worker = (key: string, extra: Record<string, unknown> = {}) => ({
      kind: 'worker',
      definitionId: 'wd-1',
      version: 1,
      key,
      outputSchema: {
        type: 'object',
        properties: { n: { type: 'integer' }, m: { type: 'integer' } },
      },
      ...extra,
    });
    render(
      <ProcedureEditor
        http={caller}
        copyOf={{
          id: 'pr-1',
          version: 1,
          status: 'published',
          name: 'Three',
          description: 'Three steps',
          steps: [
            worker('scan'),
            worker('recount'),
            worker('report', {
              dependsOn: ['recount'],
              bindings: [{ to: 'n', from: 'scan', path: 'n' }],
            }),
          ],
          parameters: { type: 'object', properties: { site: { type: 'string' } } },
        }}
        onProposed={vi.fn()}
        onDone={vi.fn()}
      />,
    );
    const step = (n: number) => screen.getAllByTestId('procedure-step')[n] as HTMLElement;
    const focused = () => document.activeElement as HTMLElement;

    // 也等 scan goes once report waits for it: focus is on the box now ticked.
    fireEvent.click(within(step(2)).getByTestId('procedure-step-binding-wait'));
    expect(focused().dataset.depKey).toBe('scan');
    expect((focused() as HTMLInputElement).checked).toBe(true);

    // The last binding removed: 添加绑定.
    fireEvent.click(within(step(2)).getByRole('button', { name: '移除第 1 个绑定' }));
    expect(focused().dataset.testid).toBe('procedure-step-add-binding');

    // A field removed: the next field's name; the last one: 添加字段.
    fireEvent.click(within(step(0)).getByRole('button', { name: '移除第 1 个字段' }));
    expect((focused() as HTMLInputElement).value).toBe('m');
    fireEvent.click(within(step(0)).getByRole('button', { name: '移除第 1 个字段' }));
    expect(focused().dataset.testid).toBe('procedure-step-output-add-field');

    // The contract dropped: 添加输出约定; added again: its 添加字段.
    fireEvent.click(within(step(0)).getByTestId('procedure-step-output-remove'));
    expect(focused().dataset.testid).toBe('procedure-step-add-output');
    fireEvent.click(within(step(0)).getByTestId('procedure-step-add-output'));
    expect(focused().dataset.testid).toBe('procedure-step-output-add-field');

    // The parameters dropped and added again, the same way.
    fireEvent.click(screen.getByTestId('procedure-parameters-remove'));
    expect(focused().dataset.testid).toBe('procedure-add-parameters');
    fireEvent.click(screen.getByTestId('procedure-add-parameters'));
    expect(focused().dataset.testid).toBe('procedure-parameters-add-field');

    // recount moved to the top, where 上移 is disabled: its 下移.
    fireEvent.click(within(step(1)).getByRole('button', { name: '上移第 2 步' }));
    expect(focused().getAttribute('aria-label')).toBe('下移第 1 步');
    expect(within(step(0)).getByTestId('procedure-step-plan').textContent).toMatch(/recount/);
    // It moves down again, not to an end: still 下移.
    fireEvent.click(focused());
    expect(focused().getAttribute('aria-label')).toBe('下移第 2 步');

    // A step removed: the next step's kind; the last one: 添加步骤.
    fireEvent.click(within(step(0)).getByRole('button', { name: '移除第 1 步' }));
    expect(focused()).toBe(within(step(0)).getByTestId('procedure-step-kind'));
    fireEvent.click(within(step(1)).getByRole('button', { name: '移除第 2 步' }));
    expect(focused().dataset.testid).toBe('procedure-add-step');
  });

  it('what the observed result must satisfy is built in the form: conditions, a group, a negation (legacy 464)', async () => {
    const { caller, calls } = http({
      propose_procedure: () => ({ id: 'pr-7', version: 1, status: 'draft', name: 'Check' }),
    });
    const gate = '5f0c1a52-8a2e-4f3b-9c61-0d2b7e4a9f10';
    render(
      <ProcedureEditor
        http={caller}
        copyOf={{
          id: 'pr-1',
          version: 1,
          status: 'published',
          name: 'Check',
          description: 'Check a cert',
          steps: [
            {
              kind: 'verify',
              description: 'Valid.',
              check: {
                kind: 'observe_predicate',
                key: 'valid',
                check: {
                  gatekeeperId: gate,
                  operation: 'cert.status',
                  expect: { path: 'state', op: 'eq', value: 'valid' },
                },
              },
            },
          ],
        }}
        onProposed={vi.fn()}
        onDone={vi.fn()}
      />,
    );
    const expectBox = screen.getByTestId('procedure-step-check-expect');
    // A lone condition: no 全部 / 任一 to choose yet.
    expect(within(expectBox).getAllByTestId('procedure-step-check-expect-condition')).toHaveLength(
      1,
    );
    expect(within(expectBox).queryByTestId('procedure-step-check-expect-mode')).toBeNull();

    // A second condition: focus on its path; an ordering comparison offers numbers or text only.
    fireEvent.click(
      within(expectBox).getAllByTestId(
        'procedure-step-check-expect-add-condition',
      )[0] as HTMLElement,
    );
    const [, second] = within(expectBox).getAllByTestId(
      'procedure-step-check-expect-condition',
    ) as [HTMLElement, HTMLElement];
    expect(document.activeElement).toBe(
      within(second).getByTestId('procedure-step-check-expect-path'),
    );
    fireEvent.change(within(second).getByTestId('procedure-step-check-expect-path'), {
      target: { value: 'daysLeft' },
    });
    fireEvent.change(within(second).getByTestId('procedure-step-check-expect-op'), {
      target: { value: 'gt' },
    });
    const kind = within(second).getByTestId(
      'procedure-step-check-expect-value-kind',
    ) as HTMLSelectElement;
    expect([...kind.options].map((option) => option.value)).toEqual(['number', 'string']);
    // An empty value turns to a number with the ordering comparison (UX #743 P2-1).
    expect(kind.value).toBe('number');
    expect(within(second).queryByTestId('procedure-step-check-expect-text-order')).toBeNull();
    fireEvent.change(within(second).getByTestId('procedure-step-check-expect-value'), {
      target: { value: '7' },
    });
    expect(within(expectBox).getByTestId('procedure-step-check-expect-mode')).toBeTruthy();

    // A group of which any holds, negated.
    fireEvent.click(
      within(expectBox).getAllByTestId('procedure-step-check-expect-add-group')[0] as HTMLElement,
    );
    const group = within(expectBox).getByTestId('procedure-step-check-expect-group');
    fireEvent.change(within(group).getByTestId('procedure-step-check-expect-path'), {
      target: { value: 'issuer' },
    });
    fireEvent.change(within(group).getByTestId('procedure-step-check-expect-value'), {
      target: { value: 'self' },
    });
    fireEvent.click(within(group).getByTestId('procedure-step-check-expect-group-negate'));

    // A number that is not one is said on its row.
    fireEvent.change(within(second).getByTestId('procedure-step-check-expect-value'), {
      target: { value: 'seven' },
    });
    fireEvent.click(screen.getByTestId('procedure-submit'));
    expect(await within(second).findByText('要填一个数字')).toBeTruthy();
    expect(calls).toHaveLength(0);
    fireEvent.change(within(second).getByTestId('procedure-step-check-expect-value'), {
      target: { value: '7' },
    });
    expect(screen.getByTestId('procedure-step-check-sentence').textContent).toMatch(
      /daysLeft 大于 7/,
    );

    fireEvent.click(screen.getByTestId('procedure-submit'));
    await screen.findByTestId('draft-proposed');
    const sent = calls.find((call) => call.name === 'propose_procedure')?.params as {
      procedure: { steps: { check: { check: { expect: unknown } } }[] };
    };
    expect(sent.procedure.steps[0]?.check.check.expect).toEqual({
      all: [
        { path: 'state', op: 'eq', value: 'valid' },
        { path: 'daysLeft', op: 'gt', value: 7 },
        { not: { any: [{ path: 'issuer', op: 'eq', value: 'self' }] } },
      ],
    });
  });

  it('a predicate the form cannot say stays JSON, and says where (legacy 464)', () => {
    const { caller } = http({});
    const expectValue = { not: { not: { path: 'a', op: 'exists' } } };
    render(
      <ProcedureEditor
        http={caller}
        copyOf={{
          id: 'pr-1',
          version: 1,
          status: 'published',
          name: 'Odd',
          description: 'A double negation',
          steps: [
            {
              kind: 'verify',
              description: 'Odd.',
              check: {
                kind: 'observe_predicate',
                key: 'odd',
                check: {
                  gatekeeperId: '5f0c1a52-8a2e-4f3b-9c61-0d2b7e4a9f10',
                  operation: 'x',
                  expect: expectValue,
                },
              },
            },
          ],
        }}
        onProposed={vi.fn()}
        onDone={vi.fn()}
      />,
    );
    expect(
      JSON.parse(
        (screen.getByTestId('procedure-step-check-expect-json') as HTMLTextAreaElement).value,
      ),
    ).toEqual(expectValue);
    expect(screen.getByTestId('procedure-step-check-expect-json-only').textContent).toMatch(
      /整个条件是「不满足」套「不满足」/,
    );
    expect(screen.queryByTestId('procedure-step-check-expect-as-form')).toBeNull();
  });

  it('the Fact a check judges is built from the ontology and the graph, identity as stored (legacy 464)', async () => {
    const host = '5f0c1a52-8a2e-4f3b-9c61-0d2b7e4a9f10';
    const { caller, calls } = http({
      list_types: (params) =>
        (params as { kind?: string }).kind === 'link'
          ? {
              items: [
                {
                  kind: 'link',
                  name: 'runs_on',
                  signatures: [{ domain: 'Service', range: 'Host', description: '' }],
                },
              ],
            }
          : {
              items: [
                { kind: 'object', name: 'Service', description: '', identityKey: ['name', 'env'] },
                { kind: 'object', name: 'Host', description: '', identityKey: ['hostId'] },
                { kind: 'object', name: 'Disk', description: '' },
              ],
            },
      search: () => ({
        items: [
          {
            id: host,
            objectType: 'Host',
            identityKey: { hostId: 3 },
            properties: { name: 'h3' },
            createdAt: '',
            updatedAt: '',
            lastObservedAt: null,
          },
        ],
      }),
      list_facts: () => ({ items: [], nodeDetails: [] }),
      propose_procedure: () => ({ id: 'pr-8', version: 1, status: 'draft', name: 'On host' }),
    });
    render(
      <ProcedureEditor
        http={caller}
        copyOf={{
          id: 'pr-1',
          version: 1,
          status: 'published',
          name: 'On host',
          description: 'Runs on its host',
          steps: [
            {
              kind: 'verify',
              description: 'Placed.',
              check: { kind: 'fact_predicate', key: 'on-host' },
            },
          ],
        }}
        onProposed={vi.fn()}
        onDone={vi.fn()}
      />,
    );
    const fact = screen.getByTestId('procedure-step-check-fact');
    fireEvent.change(within(fact).getByTestId('procedure-step-check-fact-link'), {
      target: { value: 'runs_on' },
    });

    // From: the type's own identity fields, named and fixed; the value typed.
    const source = within(fact).getByTestId('procedure-step-check-fact-source');
    fireEvent.change(within(source).getByTestId('procedure-step-check-fact-source-type'), {
      target: { value: 'Service' },
    });
    const keys = (await within(source).findAllByTestId(
      'procedure-step-check-fact-source-identity-key',
    )) as HTMLInputElement[];
    expect(keys.map((key) => [key.value, key.readOnly])).toEqual([
      ['name', true],
      ['env', true],
    ]);
    const [name, env] = within(source).getAllByTestId(
      'procedure-step-check-fact-source-identity-value',
    ) as [HTMLInputElement, HTMLInputElement];
    fireEvent.change(name, { target: { value: 'web' } });
    // A number typed as text is called out: identities match exactly.
    fireEvent.change(env, { target: { value: '42' } });
    expect(
      within(source).getByTestId('procedure-step-check-fact-source-identity-numeric-text'),
    ).toBeTruthy();
    fireEvent.change(env, { target: { value: 'prod' } });
    expect(
      within(source).queryByTestId('procedure-step-check-fact-source-identity-numeric-text'),
    ).toBeNull();

    // To: only the type the Link type allows there; the identity filled from a picked Object.
    const target = within(fact).getByTestId('procedure-step-check-fact-target');
    const targetType = within(target).getByTestId(
      'procedure-step-check-fact-target-type',
    ) as HTMLInputElement;
    await waitFor(() => expect(offered(targetType)).toEqual(['Host']));
    fireEvent.change(targetType, { target: { value: 'Host' } });
    const fill = within(target).getByTestId('procedure-step-check-fact-target-fill');
    fireEvent.change(fill, { target: { value: 'h3' } });
    await waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.name === 'search' &&
            (call.params as { objectType?: string }).objectType === 'Host',
        ),
      ).toBe(true),
    );
    await waitFor(() => expect(offered(fill as HTMLInputElement)).toEqual(['h3 · Host']));
    fireEvent.click(within(listOf(fill)).getByRole('option'));
    const [hostId] = within(target).getAllByTestId(
      'procedure-step-check-fact-target-identity-value',
    ) as [HTMLInputElement];
    expect(hostId.value).toBe('3');
    expect(
      (
        within(target).getByTestId(
          'procedure-step-check-fact-target-identity-kind',
        ) as HTMLSelectElement
      ).value,
    ).toBe('number');

    // And its properties: one condition.
    fireEvent.click(within(fact).getByTestId('procedure-step-check-fact-add-expect'));
    fireEvent.change(within(fact).getByTestId('procedure-step-check-fact-expect-path'), {
      target: { value: 'port' },
    });
    fireEvent.change(within(fact).getByTestId('procedure-step-check-fact-expect-value-kind'), {
      target: { value: 'number' },
    });
    fireEvent.change(within(fact).getByTestId('procedure-step-check-fact-expect-value'), {
      target: { value: '443' },
    });

    fireEvent.click(screen.getByTestId('procedure-submit'));
    await screen.findByTestId('draft-proposed');
    const sent = calls.find((call) => call.name === 'propose_procedure')?.params as {
      procedure: { steps: { check: { fact: unknown } }[] };
    };
    expect(sent.procedure.steps[0]?.check.fact).toEqual({
      linkType: 'runs_on',
      source: { objectType: 'Service', identity: { name: 'web', env: 'prod' } },
      target: { objectType: 'Host', identity: { hostId: 3 } },
      expect: { path: 'port', op: 'eq', value: 443 },
    });
  });

  it('an identity that lacks a field of its type, or has one it does not, is said (legacy 464)', () => {
    const { caller } = http({
      list_types: (params) =>
        (params as { kind?: string }).kind === 'link'
          ? { items: [] }
          : {
              items: [
                { kind: 'object', name: 'Service', description: '', identityKey: ['name', 'env'] },
              ],
            },
    });
    render(
      <ProcedureEditor
        http={caller}
        copyOf={{
          id: 'pr-1',
          version: 1,
          status: 'published',
          name: 'Odd',
          description: 'A partial identity',
          steps: [
            {
              kind: 'verify',
              description: 'Placed.',
              check: {
                kind: 'fact_predicate',
                key: 'placed',
                fact: {
                  linkType: 'runs_on',
                  source: { objectType: 'Service', identity: { name: 'web', zone: 'a' } },
                  target: { objectId: '5f0c1a52-8a2e-4f3b-9c61-0d2b7e4a9f10' },
                },
              },
            },
          ],
        }}
        onProposed={vi.fn()}
        onDone={vi.fn()}
      />,
    );
    return waitFor(() => {
      const source = screen.getByTestId('procedure-step-check-fact-source');
      expect(
        within(source).getByTestId('procedure-step-check-fact-source-identity-missing').textContent,
      ).toMatch(/还差身份字段 env/);
      expect(
        within(source).getByTestId('procedure-step-check-fact-source-identity-extra'),
      ).toBeTruthy();
    });
  });

  it('an Object chosen by id is one this end takes, named by name and type, also when reopened (legacy 464)', async () => {
    const host = '5f0c1a52-8a2e-4f3b-9c61-0d2b7e4a9f10';
    const service = '5f0c1a52-8a2e-4f3b-9c61-0d2b7e4a9f11';
    const object = (id: string, objectType: string, name: string) => ({
      id,
      objectType,
      identityKey: { name },
      properties: { name },
      createdAt: '',
      updatedAt: '',
      lastObservedAt: null,
    });
    const { caller } = http({
      list_types: (params) =>
        (params as { kind?: string }).kind === 'link'
          ? {
              items: [
                {
                  kind: 'link',
                  name: 'runs_on',
                  signatures: [
                    { domain: 'Service', range: 'Host', description: '' },
                    { domain: 'Job', range: 'Host', description: '' },
                  ],
                },
              ],
            }
          : { items: [] },
      search: () => ({ items: [object(host, 'Host', 'h3'), object(service, 'Service', 'web')] }),
      get_object: (params) => {
        const { objectId } = params as { objectId: string };
        if (objectId === host) return object(host, 'Host', 'h3');
        return objectId === service ? object(service, 'Service', 'web') : null;
      },
    });
    render(
      <ProcedureEditor
        http={caller}
        copyOf={{
          id: 'pr-1',
          version: 1,
          status: 'published',
          name: 'On host',
          description: 'Reopened',
          steps: [
            {
              kind: 'verify',
              description: 'Placed.',
              check: {
                kind: 'fact_predicate',
                key: 'placed',
                fact: { linkType: 'runs_on', source: { objectId: host }, target: {} },
              },
            },
          ],
        }}
        onProposed={vi.fn()}
        onDone={vi.fn()}
      />,
    );
    const source = screen.getByTestId('procedure-step-check-fact-source');
    const picked = within(source).getByTestId(
      'procedure-step-check-fact-source-object',
    ) as HTMLInputElement;
    // Reopened: named by name and type, not its id; and a Host is not what this end takes.
    await waitFor(() => expect(picked.value).toBe('h3 · Host'));
    expect(
      within(source).getByTestId('procedure-step-check-fact-source-object-warning').textContent,
    ).toMatch(/关系类型的这一端不接 Host/);
    // Offered: only the Objects of a type this end takes (Service or Job here).
    fireEvent.change(picked, { target: { value: 'e' } });
    await waitFor(() => expect(offered(picked)).toEqual(['web · Service']));
    // An id typed whole is taken; Enter takes that Object, not the first row offered before
    // (UX P2-3 on #746), and the field names it; this end takes a Service.
    fireEvent.change(picked, { target: { value: service } });
    await waitFor(() => expect(offered(picked)).toEqual(['web · Service']));
    fireEvent.keyDown(picked, { key: 'Enter' });
    await waitFor(() => expect(picked.value).toBe('web · Service'));
    expect(
      within(source).queryByTestId('procedure-step-check-fact-source-object-warning'),
    ).toBeNull();

    // An end with no type chosen yet asks for the type first, and offers no identity field.
    const target = screen.getByTestId('procedure-step-check-fact-target');
    expect(
      within(target).getByTestId('procedure-step-check-fact-target-identity-pick-type'),
    ).toBeTruthy();
    expect(
      within(target).queryByTestId('procedure-step-check-fact-target-identity-add'),
    ).toBeNull();
  });

  it('input that is not JSON is refused at its field, and nothing is sent (legacy 453)', async () => {
    const { caller, calls } = http({});
    render(<ProcedureEditor http={caller} onProposed={vi.fn()} onDone={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(/^名称/), { target: { value: 'X' } });
    fireEvent.change(screen.getByLabelText(/^描述/), { target: { value: 'Y' } });
    fireEvent.click(screen.getByTestId('procedure-add-step'));
    const step = screen.getByTestId('procedure-step');
    fireEvent.change(within(step).getByTestId('procedure-step-kind'), {
      target: { value: 'worker' },
    });
    fireEvent.change(within(step).getByLabelText(/Worker 定义/), { target: { value: 'wd-1' } });
    fireEvent.click(within(step).getByText(/用流程生成目标时/));
    fireEvent.change(within(step).getByTestId('procedure-step-input'), {
      target: { value: '{mode: safe}' },
    });
    fireEvent.click(screen.getByTestId('procedure-submit'));
    const input = within(step).getByTestId('procedure-step-input');
    await waitFor(() => expect(input.getAttribute('aria-invalid')).toBe('true'));
    expect(within(step).getByText(/不是合法的 JSON/)).toBeTruthy();
    expect(calls).toHaveLength(0);
  });

  it('#1476 follow-up: a name past 128 characters is said on its field and not sent; a new version keeps its long name', async () => {
    const { caller, calls } = http({
      propose_procedure: () => ({ id: 'pr-1', version: 3, status: 'draft', name: 'x' }),
    });
    const longName = 'p'.repeat(150);
    const row = {
      id: 'pr-1',
      version: 2,
      status: 'published' as const,
      name: longName,
      description: 'Deploy web',
      steps: [{ kind: 'approval' as const, description: 'sign off' }],
    };
    render(<ProcedureEditor http={caller} copyOf={row} onProposed={vi.fn()} onDone={vi.fn()} />);
    // A copy is a new Procedure: its name is held to the cap.
    const name = screen.getByLabelText(/^名称/);
    expect(screen.getByText('最多 128 个字符，现在多了 22 个。')).toBeTruthy();
    fireEvent.click(screen.getByTestId('procedure-submit'));
    await waitFor(() => expect(document.activeElement).toBe(name));
    expect(calls).toHaveLength(0);
    fireEvent.change(name, { target: { value: 'p'.repeat(128) } });
    expect(screen.queryByText(/最多 128 个字符/)).toBeNull();
    cleanup();

    render(
      <ProcedureEditor http={caller} nextVersionOf={row} onProposed={vi.fn()} onDone={vi.fn()} />,
    );
    expect(screen.queryByText(/最多 128 个字符/)).toBeNull();
    fireEvent.change(screen.getByLabelText(/^名称/), { target: { value: `${longName}!` } });
    expect(screen.getByText('最多 128 个字符，现在多了 23 个。')).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/^名称/), { target: { value: longName } });
    fireEvent.click(screen.getByTestId('procedure-submit'));
    await waitFor(() => expect(calls.map((call) => call.name)).toEqual(['propose_procedure']));
    expect(calls[0]?.params).toMatchObject({ procedureId: 'pr-1', procedure: { name: longName } });
  });

  it('a contract the field list cannot say stays JSON; one it can goes back and forth (legacy 453)', () => {
    const { caller } = http({});
    render(
      <ProcedureEditor
        http={caller}
        copyOf={{
          id: 'pr-1',
          version: 1,
          status: 'published',
          name: 'One',
          description: 'One step',
          steps: [
            {
              kind: 'worker',
              definitionId: 'wd-1',
              version: 1,
              outputSchema: {
                type: 'object',
                properties: { host: { type: 'object', properties: { name: { type: 'string' } } } },
              },
            },
          ],
          parameters: { type: 'object', properties: { site: { type: 'string' } } },
        }}
        onProposed={vi.fn()}
        onDone={vi.fn()}
      />,
    );
    // UX P3-4 on #738: the reason names the field and what of it the list cannot say.
    expect(screen.getByTestId('procedure-step-output-json-only').textContent).toMatch(
      /字段 host 写了 properties/,
    );
    expect(screen.queryByTestId('procedure-step-output-as-fields')).toBeNull();
    fireEvent.click(screen.getByTestId('procedure-parameters-as-json'));
    const json = screen.getByTestId('procedure-parameters-json') as HTMLTextAreaElement;
    expect(JSON.parse(json.value)).toEqual({
      type: 'object',
      properties: { site: { type: 'string' } },
    });
    fireEvent.change(json, {
      target: { value: '{"type": "object", "properties": {"zone": {"type": "integer"}}}' },
    });
    fireEvent.click(screen.getByTestId('procedure-parameters-as-fields'));
    expect((screen.getByTestId('procedure-parameters-field-name') as HTMLInputElement).value).toBe(
      'zone',
    );
    expect((screen.getByTestId('procedure-parameters-field-kind') as HTMLSelectElement).value).toBe(
      'integer',
    );
  });

  it('a step changed to another kind sends only what that kind carries', async () => {
    const { caller, calls } = http({
      propose_procedure: () => ({ id: 'pr-8', version: 1, status: 'draft', name: 'One' }),
    });
    render(
      <ProcedureEditor
        http={caller}
        copyOf={{
          id: 'pr-1',
          version: 1,
          status: 'published',
          name: 'One',
          description: 'One step',
          steps: [{ kind: 'worker', definitionId: 'wd-1', version: 1, key: 'only', input: {} }],
        }}
        onProposed={vi.fn()}
        onDone={vi.fn()}
      />,
    );
    const step = screen.getByTestId('procedure-step');
    fireEvent.change(within(step).getByTestId('procedure-step-kind'), {
      target: { value: 'verify' },
    });
    fireEvent.change(within(step).getByLabelText(/说明/), { target: { value: 'done' } });
    fireEvent.click(screen.getByTestId('procedure-submit'));
    await screen.findByTestId('draft-proposed');
    expect(calls.find((call) => call.name === 'propose_procedure')?.params).toEqual({
      procedure: {
        name: 'One',
        description: 'One step',
        steps: [{ kind: 'verify', description: 'done' }],
      },
    });
  });

  // GO19b: the steps of a goal's plan that no Worker does.
  const PARAM_OPERATIONS = [
    {
      ...OPERATIONS[0],
      params: [
        { name: 'site', required: true, type: 'string' },
        { name: 'count', required: false, type: 'integer' },
      ],
    },
    {
      gatekeeperId: 'gk-1',
      name: 'status',
      mode: 'observe',
      blastRadius: 'low',
      autoApprovable: true,
      version: 1,
      status: 'published',
    },
  ];
  const ACT = { kind: 'operation', gatekeeperId: 'gk-1', operationName: 'restart' };
  const GATE_ID = '5f0c1a52-8a2e-4f3b-9c61-0d2b7e4a9f10';

  function opened(
    steps: readonly unknown[],
    operations: readonly unknown[] = PARAM_OPERATIONS,
    parameters: Readonly<Record<string, unknown>> | null = null,
    gates: typeof GATES = GATES,
  ) {
    const scripted = http({
      list_operations: () => ({ items: operations }),
      propose_procedure: () => ({ id: 'pr-8', version: 1, status: 'draft', name: 'One' }),
    });
    render(
      <ProcedureEditor
        http={scripted.caller}
        gatekeepers={gates}
        copyOf={{
          id: 'pr-1',
          version: 1,
          status: 'published',
          name: 'One',
          description: 'One step',
          steps: [...steps],
          ...(parameters === null ? {} : { parameters }),
        }}
        onProposed={vi.fn()}
        onDone={vi.fn()}
      />,
    );
    return {
      calls: scripted.calls,
      steps: screen.getAllByTestId('procedure-step'),
      /** Submits and returns the steps that were sent. */
      sent: async () => {
        fireEvent.click(screen.getByTestId('procedure-submit'));
        await screen.findByTestId('draft-proposed');
        const params = scripted.calls.find((call) => call.name === 'propose_procedure')?.params as {
          procedure: { steps: unknown[] };
        };
        return params.procedure.steps;
      },
    };
  }

  it('GO19b: an action’s params are filled in or bound; a required one that is neither is said, and saves', async () => {
    const page = opened([ACT], PARAM_OPERATIONS, {
      type: 'object',
      properties: { where: { type: 'string' } },
    });
    const [step] = page.steps as [HTMLElement];
    const missing = await within(step).findByTestId('procedure-step-params-missing');
    expect(missing.textContent).toMatch(/^这个动作必须有 site，.*用流程生成的目标会停在这一步。$/);

    fireEvent.change(within(step).getByTestId('procedure-step-params-param-count'), {
      target: { value: '2' },
    });
    fireEvent.click(within(step).getByTestId('procedure-step-add-binding'));
    // What it fills is one of the action's own params.
    const to = within(step).getByTestId('procedure-step-binding-to') as HTMLInputElement;
    expect(offered(to)).toEqual(['site', 'count']);
    fireEvent.click(within(listOf(to)).getByRole('option', { name: /site/ }));
    expect(within(step).queryByTestId('procedure-step-params-missing')).toBeNull();
    // Bound, it has no field to fill in; the row in its place says why.
    expect(within(step).queryByTestId('procedure-step-params-param-site')).toBeNull();
    expect(within(step).getByTestId('procedure-step-params-taken').textContent).toBe(
      'site下面绑定了它的取值，这里不用填。',
    );
    fireEvent.change(within(step).getByTestId('procedure-step-binding-from'), {
      target: { value: '$params' },
    });
    const path = within(step).getByTestId('procedure-step-binding-path') as HTMLInputElement;
    fireEvent.click(path);
    fireEvent.click(within(listOf(path)).getByRole('option', { name: /where/ }));

    expect(await page.sent()).toEqual([
      {
        ...ACT,
        params: { count: 2 },
        bindings: [{ to: 'site', from: '$params', path: 'where' }],
      },
    ]);
  });

  it('GO19b: a param both fixed and bound keeps its field, and says which of the two to take out', async () => {
    const page = opened([
      {
        ...ACT,
        params: { site: 'a', count: 1 },
        bindings: [{ to: 'site', from: '$params', path: 'where' }],
      },
    ]);
    const [step] = page.steps as [HTMLElement];
    const site = await within(step).findByTestId('procedure-step-params-param-site');
    expect(within(step).getByTestId('procedure-step-params-both').textContent).toContain(
      'site 这里写定了值，下面又绑定了取值',
    );
    fireEvent.change(site, { target: { value: '' } });
    expect(within(step).queryByTestId('procedure-step-params-both')).toBeNull();
    expect(within(step).getByTestId('procedure-step-params-taken').textContent).toContain('site');
  });

  it('GO19b: a param of the wrong type is refused at its field, and nothing is sent', async () => {
    const page = opened([ACT]);
    const [step] = page.steps as [HTMLElement];
    const count = await within(step).findByTestId('procedure-step-params-param-count');
    fireEvent.change(count, { target: { value: 'two' } });
    fireEvent.click(screen.getByTestId('procedure-submit'));
    await waitFor(() => expect(count.getAttribute('aria-invalid')).toBe('true'));
    expect(page.calls.filter((call) => call.name === 'propose_procedure')).toHaveLength(0);
  });

  it('GO19b: an action that only looks is marked in the list and said under it, with no params to fill in', async () => {
    const page = opened([{ ...ACT, operationName: 'status' }]);
    const [step] = page.steps as [HTMLElement];
    expect((await within(step).findByTestId('procedure-step-operation-looks')).textContent).toMatch(
      /「status」只查看，.*生成不了目标/,
    );
    expect(within(step).queryByTestId('procedure-step-params')).toBeNull();
    const input = within(step).getByTestId('procedure-step-operation') as HTMLInputElement;
    fireEvent.click(input);
    expect(within(listOf(input)).getByRole('option', { name: /status/ }).textContent).toContain(
      '只查看',
    );
    expect(
      within(listOf(input)).getByRole('option', { name: /restart/ }).textContent,
    ).not.toContain('只查看');
  });

  it('GO19b: a checkpoint says who decides and how long it waits; one of a gate needs the gate picked', async () => {
    const page = opened(
      [{ kind: 'approval', description: 'Go on?' }, ACT],
      PARAM_OPERATIONS,
      null,
      [...GATES, { ...GATES[0], id: GATE_ID, name: 'web-gate' }] as typeof GATES,
    );
    const [ask] = page.steps as [HTMLElement];
    // Nothing of a Worker's, and no attempts: it is asked once.
    expect(within(ask).queryByTestId('procedure-step-attempts')).toBeNull();
    expect(within(ask).queryByTestId('procedure-step-bindings')).toBeNull();

    fireEvent.click(within(ask).getByTestId('procedure-step-checkpoint-by-gate'));
    fireEvent.click(screen.getByTestId('procedure-submit'));
    expect(await within(ask).findByText('选一道门。')).toBeTruthy();
    expect(page.calls.filter((call) => call.name === 'propose_procedure')).toHaveLength(0);

    fireEvent.change(within(ask).getByTestId('procedure-step-checkpoint-gate'), {
      target: { value: GATE_ID },
    });
    const wait = within(ask).getByTestId('procedure-step-checkpoint-wait') as HTMLSelectElement;
    fireEvent.change(wait, { target: { value: wait.options[1]?.value } });
    fireEvent.change(within(ask).getByTestId('procedure-step-plan-key'), {
      target: { value: 'ask' },
    });
    expect(await page.sent()).toEqual([
      {
        kind: 'approval',
        description: 'Go on?',
        key: 'ask',
        approver: { kind: 'gate', gatekeeperId: GATE_ID },
        timeoutSeconds: Number(wait.options[1]?.value),
      },
      ACT,
    ]);
  });

  it('GO19b: says which steps a checkpoint does not hold back, until they wait for it', () => {
    opened([
      { kind: 'worker', definitionId: 'wd-1', version: 1, key: 'scan' },
      { kind: 'approval', description: 'Go on?', key: 'ask' },
      { ...ACT, key: 'act', dependsOn: ['scan'] },
    ]);
    expect(screen.getByTestId('procedure-unheld-steps').textContent).toMatch(
      /^步骤 act 不等检查点 ask：/,
    );
    const [, , act] = screen.getAllByTestId('procedure-step') as HTMLElement[];
    const wait = within(act as HTMLElement)
      .getAllByTestId('procedure-step-depends-on')
      .find((box) => box.dataset.depKey === 'ask') as HTMLInputElement;
    expect(wait.closest('label')?.textContent).toBe('ask（检查点）');
    fireEvent.click(wait);
    expect(screen.queryByTestId('procedure-unheld-steps')).toBeNull();
  });

  it('GO19b: how an action’s result is checked has no fields here: it is said, and sent back as it came', async () => {
    const reconcile = {
      check: {
        gatekeeperId: GATE_ID,
        operation: 'status',
        expect: { path: 'state', op: 'eq', value: 'up' },
      },
    };
    const page = opened([{ ...ACT, params: { site: 'east' }, reconcile }]);
    const [step] = page.steps as [HTMLElement];
    expect(within(step).getByTestId('procedure-step-kept')).toBeTruthy();
    expect(await page.sent()).toEqual([{ ...ACT, params: { site: 'east' }, reconcile }]);
  });

  it('the Operation list failing to load falls back to a manual name, with a retry', async () => {
    const { caller, calls } = http({
      list_operations: () => {
        throw new Error('boom');
      },
      propose_procedure: () => ({ id: 'pr-2', version: 1, status: 'draft', name: 'X' }),
    });
    render(
      <ProcedureEditor http={caller} gatekeepers={GATES} onProposed={vi.fn()} onDone={vi.fn()} />,
    );
    fireEvent.change(screen.getByLabelText(/^名称/), { target: { value: 'X' } });
    fireEvent.change(screen.getByLabelText(/^描述/), { target: { value: 'Y' } });
    fireEvent.click(screen.getByTestId('procedure-add-step'));
    const step = screen.getByTestId('procedure-step');
    fireEvent.change(within(step).getByTestId('procedure-step-kind'), {
      target: { value: 'operation' },
    });
    // No gate yet: the Operation select waits for one instead of offering free text.
    expect(
      (within(step).getByTestId('procedure-step-operation') as HTMLSelectElement).disabled,
    ).toBe(true);
    fireEvent.change(within(step).getByLabelText(/门/), { target: { value: 'gk-1' } });
    await within(step).findByTestId('procedure-step-operations-error');
    const input = within(step).getByTestId('procedure-step-operation-input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: ' restart ' } });
    fireEvent.blur(input);
    expect(input.value).toBe('restart');
    fireEvent.click(screen.getByTestId('procedure-submit'));
    await screen.findByTestId('draft-proposed');
    expect(calls.find((call) => call.name === 'propose_procedure')?.params).toEqual({
      procedure: {
        name: 'X',
        description: 'Y',
        steps: [{ kind: 'operation', gatekeeperId: 'gk-1', operationName: 'restart' }],
      },
    });
  });

  it('a copied step whose Operation the gate no longer publishes stays visible with a warning', async () => {
    const { caller } = http({ list_operations: () => ({ items: OPERATIONS }) });
    render(
      <ProcedureEditor
        http={caller}
        gatekeepers={GATES}
        copyOf={{
          id: 'pr-1',
          version: 1,
          status: 'published',
          name: 'Deploy',
          description: 'Deploy web',
          steps: [{ kind: 'operation', gatekeeperId: 'gk-1', operationName: 'restrat' }],
        }}
        onProposed={vi.fn()}
        onDone={vi.fn()}
      />,
    );
    const warning = await screen.findByTestId('procedure-step-unknown-operation');
    expect(warning.textContent).toContain('restrat');
    expect((screen.getByTestId('procedure-step-operation-input') as HTMLInputElement).value).toBe(
      'restrat',
    );
    // "从列表选择" clears the stale name and offers the gate's list again.
    fireEvent.click(screen.getByTestId('procedure-step-operation-mode'));
    const input = screen.getByTestId('procedure-step-operation') as HTMLInputElement;
    expect(input.value).toBe('');
    // Searchable: typing narrows the gate's list, Enter takes the match.
    fireEvent.change(input, { target: { value: 'rest' } });
    expect(within(screen.getByRole('listbox')).getAllByRole('option')).toHaveLength(1);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(input.value).toBe('restart');
    expect(screen.queryByTestId('procedure-step-unknown-operation')).toBeNull();
  });

  describe('a step runs on a Worker, never on an entry definition (legacy 485)', () => {
    const DEFINITIONS = [
      {
        id: 'wd-1',
        version: 1,
        kind: 'worker',
        status: 'published',
        definition: { name: 'Fixer' },
      },
      { id: 'en-1', version: 1, kind: 'entry', status: 'published', definition: {} },
    ];
    const copyNaming = (definitionId: string) => ({
      id: 'pr-1',
      version: 1,
      status: 'published',
      name: 'One',
      description: 'One step',
      steps: [{ kind: 'worker', definitionId, version: 1, key: 'only', input: {} }],
    });
    const optionTexts = (select: HTMLElement) =>
      [...(select as HTMLSelectElement).options].map((option) => option.textContent ?? '');

    it('offers only Worker definitions', () => {
      const { caller } = http({});
      render(
        <ProcedureEditor
          http={caller}
          copyOf={copyNaming('wd-1')}
          workerDefinitions={DEFINITIONS}
          onProposed={vi.fn()}
          onDone={vi.fn()}
        />,
      );
      const step = screen.getByTestId('procedure-step');
      const options = optionTexts(within(step).getByLabelText(/Worker 定义/));
      expect(options).toEqual(['选择一个 Worker 定义…', 'Fixer']);
      expect(options.some((text) => text.includes('入口'))).toBe(false);
      expect(within(step).queryByText(/入口定义不能作为流程步骤/)).toBeNull();
    });

    it('a step that already names one says so on the field and is not proposed', async () => {
      const { caller, calls } = http({});
      render(
        <ProcedureEditor
          http={caller}
          copyOf={copyNaming('en-1')}
          workerDefinitions={DEFINITIONS}
          onProposed={vi.fn()}
          onDone={vi.fn()}
        />,
      );
      const step = screen.getByTestId('procedure-step');
      const select = within(step).getByLabelText(/Worker 定义/) as HTMLSelectElement;
      expect(select.value).toBe('en-1');
      expect(select.selectedOptions[0]?.textContent).toBe('智能体（不能作为流程步骤）');
      expect(optionTexts(select).filter((text) => text.startsWith('智能体'))).toHaveLength(1);
      const reason = within(step).getByText(/入口定义不能作为流程步骤/);
      // UX P3 on #770: the select says it is invalid and points at the reason.
      expect(select.getAttribute('aria-invalid')).toBe('true');
      expect(select.getAttribute('aria-describedby')).toBe(reason.id);

      fireEvent.click(screen.getByTestId('procedure-submit'));
      await waitFor(() => expect(document.activeElement).toBe(select));
      expect(within(step).getAllByText(/入口定义不能作为流程步骤/)).toHaveLength(1);
      expect(calls.some((call) => call.name === 'propose_procedure')).toBe(false);

      fireEvent.change(select, { target: { value: 'wd-1' } });
      expect(within(step).queryByText(/入口定义不能作为流程步骤/)).toBeNull();
      expect(optionTexts(select).some((text) => text.includes('入口'))).toBe(false);
      expect(select.getAttribute('aria-invalid')).toBeNull();
      expect(select.getAttribute('aria-describedby')).toBeNull();
    });
  });

  it('an absence check offers only the gate’s Operations that can confirm “not there”, says what it rests on, and goes back and forth (S11 「门确认不存在」 B)', async () => {
    const gate = '5f0c1a52-8a2e-4f3b-9c61-0d2b7e4a9f10';
    const empty = '5f0c1a52-8a2e-4f3b-9c61-0d2b7e4a9f11';
    const absent = (name: string, reviewed: boolean) => ({
      gatekeeperId: gate,
      name,
      mode: 'observe',
      blastRadius: 'low',
      autoApprovable: true,
      version: 1,
      status: 'published',
      absentAnswers: { statuses: [404] },
      ...(reviewed
        ? { absentAnswersReview: { reviewedBy: 'p-owner', reviewedAt: '2026-10-29T00:00:00.000Z' } }
        : {}),
    });
    const operations = [
      absent('svc.lookup', true),
      absent('svc.find', false),
      { ...absent('svc.status', false), absentAnswers: undefined },
    ];
    const { caller, calls } = http({
      list_operations: (params) => {
        const { gatekeeperId, q } = params as { gatekeeperId: string; q?: string };
        if (gatekeeperId !== gate) return { items: [] };
        return { items: q ? operations.filter((row) => row.name.includes(q)) : operations };
      },
      resolve_refs: () => ({ items: [{ id: 'p-owner', kind: 'principal', name: 'Owner' }] }),
      propose_procedure: () => ({ id: 'pr-9', version: 1, status: 'draft', name: 'Remove' }),
    });
    render(
      <ProcedureEditor
        http={caller}
        gatekeepers={[
          {
            id: gate,
            name: 'svc-gate',
            kind: 'http',
            status: 'active',
            operationCount: 3,
            createdAt: '',
          },
          {
            id: empty,
            name: 'bare-gate',
            kind: 'http',
            status: 'active',
            operationCount: 0,
            createdAt: '',
          },
        ]}
        onProposed={vi.fn()}
        onDone={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText(/^名称/), { target: { value: 'Remove' } });
    fireEvent.change(screen.getByLabelText(/^描述/), { target: { value: 'Remove a service' } });
    fireEvent.click(screen.getByTestId('procedure-add-step'));
    const step = screen.getByTestId('procedure-step');
    fireEvent.change(within(step).getByTestId('procedure-step-kind'), {
      target: { value: 'verify' },
    });
    fireEvent.change(within(step).getByLabelText(/^说明/), { target: { value: 'Gone.' } });
    fireEvent.change(within(step).getByTestId('procedure-step-check-kind'), {
      target: { value: 'observe_absent' },
    });
    expect((within(step).getByTestId('procedure-step-check-key') as HTMLInputElement).value).toBe(
      'check-1',
    );
    // No predicate: the gate's answer is the check.
    expect(within(step).queryByTestId('procedure-step-check-expect')).toBeNull();

    // A gate with no Operation that can confirm it says what one needs, and where to get it.
    const gateSelect = within(step).getByLabelText(/观察哪个门/) as HTMLSelectElement;
    fireEvent.change(gateSelect, { target: { value: empty } });
    const none = await within(step).findByTestId('procedure-step-check-operations-empty');
    expect(none.textContent).toMatch(/没有能确认“不存在”的动作/);
    expect(within(none).getByRole('link').getAttribute('href')).toBe(hrefs.catalog('operations'));
    // #780 UX P3-3: any name typed there would fail at publish — nothing can be typed.
    const disabledInput = within(step).getByTestId(
      'procedure-step-check-operation-input',
    ) as HTMLInputElement;
    expect(disabledInput.disabled).toBe(true);
    // Legacy 498: and whoever focuses it hears why, and where to go.
    expect(disabledInput.getAttribute('aria-describedby')?.split(' ')).toContain(none.id);
    expect(step.textContent).not.toContain('手动输入：与门上已发布的动作名完全一致');

    // Only the declared and confirmed Operation is offered — not the unconfirmed one, nor one that
    // declares nothing.
    fireEvent.change(gateSelect, { target: { value: gate } });
    const operationInput = within(step).getByTestId(
      'procedure-step-check-operation',
    ) as HTMLInputElement;
    await waitFor(() => expect(operationInput.getAttribute('aria-busy')).toBeNull());
    expect(offered(operationInput)).toEqual(['svc.lookup']);
    fireEvent.click(
      within(screen.getByRole('listbox')).getByRole('option', { name: /svc\.lookup/ }),
    );

    // What its "not there" rests on: the declared answer, and who confirmed it.
    const basis = await within(step).findByTestId('goal-absence-basis');
    expect(basis.getAttribute('data-basis')).toBe('confirmed');
    expect(basis.textContent).toContain('目标系统回答 404 时');
    await waitFor(() => expect(basis.textContent).toContain('Owner'));
    expect(within(step).getByTestId('procedure-step-check-sentence').textContent).toBe(
      '平台会检查：在门「svc-gate」上调用 svc.lookup，门回答“要查的东西不存在”才算通过',
    );

    // #780 UX P3-2: whoever writes the params is told what the confirm card tells the requester.
    expect(step.textContent).toContain('参数要正好指向目标要删掉的那个东西');
    // B-c: wrong params pause the goal before its work, rather than passing the check.
    expect(step.textContent).toContain('本来就没有的东西时，目标会暂停');
    // Legacy 498: said to whoever focuses the params, too.
    const paramsHint = within(step).getByText(/参数要正好指向目标要删掉的那个东西/);
    expect(
      within(step).getByTestId('procedure-step-check-params').getAttribute('aria-describedby'),
    ).toBe(paramsHint.id);
    fireEvent.change(within(step).getByTestId('procedure-step-check-params'), {
      target: { value: '{"name": "old-web"}' },
    });
    fireEvent.click(screen.getByTestId('procedure-submit'));
    await screen.findByTestId('draft-proposed');
    const check = {
      kind: 'observe_absent',
      key: 'check-1',
      check: { gatekeeperId: gate, operation: 'svc.lookup', params: { name: 'old-web' } },
    };
    expect(calls.find((call) => call.name === 'propose_procedure')?.params).toEqual({
      procedure: {
        name: 'Remove',
        description: 'Remove a service',
        steps: [{ kind: 'verify', description: 'Gone.', check }],
      },
    });

    // A copy reads it back as an absence check, not as JSON.
    cleanup();
    render(
      <ProcedureEditor
        http={caller}
        copyOf={{
          id: 'pr-9',
          version: 1,
          status: 'published',
          name: 'Remove',
          description: 'Remove a service',
          steps: [{ kind: 'verify', description: 'Gone.', check }],
        }}
        onProposed={vi.fn()}
        onDone={vi.fn()}
      />,
    );
    expect((screen.getByTestId('procedure-step-check-kind') as HTMLSelectElement).value).toBe(
      'observe_absent',
    );
    expect(screen.queryByTestId('procedure-step-check-json')).toBeNull();
    expect(
      JSON.parse((screen.getByTestId('procedure-step-check-params') as HTMLTextAreaElement).value),
    ).toEqual({ name: 'old-web' });
  });

  it('legacy 776: a refused submit moves focus to the first problem said, in reading order', () => {
    const { caller, calls } = http({});
    render(<ProcedureEditor http={caller} onProposed={vi.fn()} onDone={vi.fn()} />);
    fireEvent.click(screen.getByTestId('procedure-add-step'));
    const submit = screen.getByTestId('procedure-submit');
    submit.focus();
    fireEvent.click(submit);
    expect(calls.some((call) => call.name === 'propose_procedure')).toBe(false);
    const name = screen.getByLabelText(/^名称/);
    expect(document.getElementById(`${name.id}-error`)).not.toBeNull();
    expect(document.activeElement).toBe(name);

    // The form's own fields fixed, the first problem left is the step's.
    fireEvent.change(name, { target: { value: 'Remove' } });
    fireEvent.change(screen.getByLabelText(/^描述/), { target: { value: 'Remove a service' } });
    submit.focus();
    fireEvent.click(submit);
    expect(calls.some((call) => call.name === 'propose_procedure')).toBe(false);
    const active = document.activeElement as HTMLElement;
    expect(screen.getByTestId('procedure-step').contains(active)).toBe(true);
    expect(document.getElementById(`${active.id}-error`)?.getAttribute('role')).toBe('alert');
  });

  it('legacy 775: a platform check’s params are filled in one by one, typed by the Operation’s own params', async () => {
    const gate = '00000000-0000-4000-8000-000000000775';
    const lookup = {
      gatekeeperId: gate,
      name: 'svc.lookup',
      mode: 'observe',
      blastRadius: 'low',
      autoApprovable: true,
      version: 1,
      status: 'published',
      absentAnswers: { statuses: [404] },
      absentAnswersReview: { reviewedBy: 'p-owner', reviewedAt: '2026-10-29T00:00:00.000Z' },
      params: [
        { name: 'X-Api-Key', in: 'header', required: true, type: 'string', gateOwned: true },
        { name: 'filter', required: false, type: 'object' },
        { name: 'id', in: 'path', required: true, type: 'integer' },
        { name: 'name', required: false, type: 'string' },
        { name: 'verbose', in: 'query', required: false, type: 'boolean' },
      ],
    };
    const { caller, calls } = http({
      list_operations: () => ({ items: [lookup] }),
      resolve_refs: () => ({ items: [{ id: 'p-owner', kind: 'principal', name: 'Owner' }] }),
      propose_procedure: () => ({ id: 'pr-775', version: 1, status: 'draft', name: 'Remove' }),
    });
    render(
      <ProcedureEditor
        http={caller}
        gatekeepers={[
          {
            id: gate,
            name: 'svc-gate',
            kind: 'http',
            status: 'active',
            operationCount: 1,
            createdAt: '',
          },
        ]}
        onProposed={vi.fn()}
        onDone={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText(/^名称/), { target: { value: 'Remove' } });
    fireEvent.change(screen.getByLabelText(/^描述/), { target: { value: 'Remove a service' } });
    fireEvent.click(screen.getByTestId('procedure-add-step'));
    const step = screen.getByTestId('procedure-step');
    fireEvent.change(within(step).getByTestId('procedure-step-kind'), {
      target: { value: 'verify' },
    });
    fireEvent.change(within(step).getByLabelText(/^说明/), { target: { value: 'Gone.' } });
    fireEvent.change(within(step).getByTestId('procedure-step-check-kind'), {
      target: { value: 'observe_absent' },
    });
    // Before an Operation is chosen its params are not known: the JSON, as before.
    expect(within(step).getByTestId('procedure-step-check-params').tagName).toBe('TEXTAREA');
    fireEvent.change(within(step).getByLabelText(/观察哪个门/), { target: { value: gate } });
    const operationInput = within(step).getByTestId(
      'procedure-step-check-operation',
    ) as HTMLInputElement;
    await waitFor(() => expect(operationInput.getAttribute('aria-busy')).toBeNull());
    expect(offered(operationInput)).toEqual(['svc.lookup']);
    fireEvent.click(
      within(screen.getByRole('listbox')).getByRole('option', { name: /svc\.lookup/ }),
    );

    // One field per param a person fills in, required first; none for the one the gate sets.
    const fields = await within(step).findByTestId('procedure-step-check-params-fields');
    expect(within(step).queryByTestId('procedure-step-check-params')).toBeNull();
    const named = Array.from(
      fields.querySelectorAll<HTMLElement>('[data-testid^="procedure-step-check-params-param-"]'),
    ).map((el) =>
      el.getAttribute('data-testid')?.replace('procedure-step-check-params-param-', ''),
    );
    expect(named).toEqual(['id', 'filter', 'name', 'verbose']);
    expect(within(fields).getByTestId('procedure-step-check-params-gate-owned').textContent).toBe(
      '门自己设置的参数不用填：X-Api-Key。',
    );
    // Each field says its type and where the gate puts it.
    const id = within(fields).getByTestId('procedure-step-check-params-param-id');
    expect(document.getElementById(`${id.id}-hint`)?.textContent).toBe('整数 · 放在路径里');
    // The absence hint stays with the params.
    expect(fields.textContent).toContain('参数要正好指向目标要删掉的那个东西');

    // #1296 UX P2-1: a required param never touched is refused at submit, said on its field.
    fireEvent.click(screen.getByTestId('procedure-submit'));
    expect(calls.some((call) => call.name === 'propose_procedure')).toBe(false);
    expect(document.getElementById(`${id.id}-error`)?.textContent).toBe('这个参数必填。');
    // Legacy 776: focus goes to the field the problem is said on, not left on 保存.
    expect(document.activeElement).toBe(id);

    // A value that is not of the param's type is said once the field is left.
    fireEvent.change(id, { target: { value: '4.5' } });
    // Once the form has said something of a field, the field says its problem as it is typed.
    expect(document.getElementById(`${id.id}-error`)?.textContent).toBe('要填一个整数。');
    fireEvent.blur(id);
    expect(within(fields).getByRole('alert').textContent).toBe('要填一个整数。');
    expect(id.getAttribute('aria-invalid')).toBe('true');
    // #1296 UX P2-1: what cannot be sent is refused at submit, said on its field — a value not
    // of its type, and a required param left empty, left or not.
    fireEvent.click(screen.getByTestId('procedure-submit'));
    expect(calls.some((call) => call.name === 'propose_procedure')).toBe(false);
    expect(document.getElementById(`${id.id}-error`)?.textContent).toBe('要填一个整数。');
    fireEvent.change(id, { target: { value: '' } });
    fireEvent.click(screen.getByTestId('procedure-submit'));
    expect(calls.some((call) => call.name === 'propose_procedure')).toBe(false);
    expect(document.getElementById(`${id.id}-error`)?.textContent).toBe('这个参数必填。');
    fireEvent.change(id, { target: { value: '42' } });
    // Fixed, the field says nothing more, before the form is sent again.
    expect(document.getElementById(`${id.id}-error`)).toBeNull();
    expect(within(fields).queryByRole('alert')).toBeNull();
    fireEvent.change(within(fields).getByTestId('procedure-step-check-params-param-name'), {
      target: { value: 'old web' },
    });
    fireEvent.change(within(fields).getByTestId('procedure-step-check-params-param-verbose'), {
      target: { value: 'true' },
    });
    // A field the form has said nothing of says its problem once it is left, not per keystroke.
    const filter = within(fields).getByTestId('procedure-step-check-params-param-filter');
    fireEvent.change(filter, { target: { value: '[1' } });
    expect(document.getElementById(`${filter.id}-error`)).toBeNull();
    fireEvent.blur(filter);
    expect(document.getElementById(`${filter.id}-error`)?.textContent).toBe(
      '要填一个 JSON 对象，比如 {"a": 1}。',
    );
    fireEvent.change(filter, { target: { value: '{"tier": 2}' } });
    expect(document.getElementById(`${filter.id}-error`)).toBeNull();
    const sent = { id: 42, filter: { tier: 2 }, name: 'old web', verbose: true };

    // The same params as JSON — and back, while the JSON is still what the fields can hold.
    fireEvent.click(within(fields).getByTestId('procedure-step-check-params-to-json'));
    const json = within(step).getByTestId('procedure-step-check-params') as HTMLTextAreaElement;
    expect(JSON.parse(json.value)).toEqual(sent);
    // #1296 UX P2-2: focus moves to what replaced the button.
    expect(document.activeElement).toBe(json);
    fireEvent.change(json, { target: { value: JSON.stringify({ ...sent, extra: 1 }) } });
    expect(within(step).queryByTestId('procedure-step-check-params-to-fields')).toBeNull();
    expect(within(step).getByTestId('procedure-step-check-params-json-only')).toBeTruthy();
    fireEvent.change(json, { target: { value: JSON.stringify(sent) } });
    fireEvent.click(within(step).getByTestId('procedure-step-check-params-to-fields'));
    expect(
      (within(step).getByTestId('procedure-step-check-params-param-name') as HTMLInputElement)
        .value,
    ).toBe('old web');
    expect(document.activeElement).toBe(
      within(step).getByTestId('procedure-step-check-params-param-id'),
    );

    fireEvent.click(screen.getByTestId('procedure-submit'));
    await screen.findByTestId('draft-proposed');
    expect(calls.find((call) => call.name === 'propose_procedure')?.params).toMatchObject({
      procedure: {
        steps: [
          {
            kind: 'verify',
            check: {
              kind: 'observe_absent',
              check: { gatekeeperId: gate, operation: 'svc.lookup', params: sent },
            },
          },
        ],
      },
    });
  });

  it('legacy 775: a param whose name holds a dot is said on its field, and the JSON is the kernel’s to judge', async () => {
    const gate = '00000000-0000-4000-8000-000000000777';
    const lookup = {
      gatekeeperId: gate,
      name: 'svc.lookup',
      mode: 'observe',
      blastRadius: 'low',
      autoApprovable: true,
      version: 1,
      status: 'published',
      absentAnswers: { statuses: [404] },
      absentAnswersReview: { reviewedBy: 'p-owner', reviewedAt: '2026-10-29T00:00:00.000Z' },
      params: [{ name: 'filter.status', in: 'query', required: true, type: 'integer' }],
    };
    const { caller, calls } = http({
      list_operations: () => ({ items: [lookup] }),
      resolve_refs: () => ({ items: [{ id: 'p-owner', kind: 'principal', name: 'Owner' }] }),
      propose_procedure: () => ({ id: 'pr-777', version: 1, status: 'draft', name: 'Remove' }),
    });
    render(
      <ProcedureEditor
        http={caller}
        gatekeepers={[
          {
            id: gate,
            name: 'svc-gate',
            kind: 'http',
            status: 'active',
            operationCount: 1,
            createdAt: '',
          },
        ]}
        onProposed={vi.fn()}
        onDone={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText(/^名称/), { target: { value: 'Remove' } });
    fireEvent.change(screen.getByLabelText(/^描述/), { target: { value: 'Remove a service' } });
    fireEvent.click(screen.getByTestId('procedure-add-step'));
    const step = screen.getByTestId('procedure-step');
    fireEvent.change(within(step).getByTestId('procedure-step-kind'), {
      target: { value: 'verify' },
    });
    fireEvent.change(within(step).getByLabelText(/^说明/), { target: { value: 'Gone.' } });
    fireEvent.change(within(step).getByTestId('procedure-step-check-kind'), {
      target: { value: 'observe_absent' },
    });
    fireEvent.change(within(step).getByLabelText(/观察哪个门/), { target: { value: gate } });
    const operationInput = within(step).getByTestId(
      'procedure-step-check-operation',
    ) as HTMLInputElement;
    await waitFor(() => expect(operationInput.getAttribute('aria-busy')).toBeNull());
    expect(offered(operationInput)).toEqual(['svc.lookup']);
    fireEvent.click(
      within(screen.getByRole('listbox')).getByRole('option', { name: /svc\.lookup/ }),
    );
    const fields = await within(step).findByTestId('procedure-step-check-params-fields');
    const field = within(fields).getByTestId('procedure-step-check-params-param-filter.status');

    // Review #501 on #1296 (P3-2): refused at submit, and said on the field — not silently.
    fireEvent.click(screen.getByTestId('procedure-submit'));
    expect(calls.some((call) => call.name === 'propose_procedure')).toBe(false);
    expect(document.getElementById(`${field.id}-error`)?.textContent).toBe('这个参数必填。');
    expect(field.getAttribute('aria-invalid')).toBe('true');

    // Edited as JSON, the fields' problems no longer hold the form back: the kernel judges it.
    fireEvent.click(within(fields).getByTestId('procedure-step-check-params-to-json'));
    fireEvent.click(screen.getByTestId('procedure-submit'));
    await screen.findByTestId('draft-proposed');
  });

  it('legacy 775: a copied check’s params turn into fields once its Operation’s params arrive', async () => {
    const gate = '00000000-0000-4000-8000-000000000776';
    const waiting: ((value: unknown) => void)[] = [];
    const listed = (value: unknown) => {
      for (const resolve of waiting.splice(0)) resolve(value);
    };
    const { caller } = http({
      list_operations: () =>
        new Promise((resolve) => {
          waiting.push(resolve);
        }),
      resolve_refs: () => ({ items: [] }),
    });
    render(
      <ProcedureEditor
        http={caller}
        gatekeepers={[
          {
            id: gate,
            name: 'svc-gate',
            kind: 'http',
            status: 'active',
            operationCount: 1,
            createdAt: '',
          },
        ]}
        copyOf={{
          id: 'pr-776',
          version: 1,
          status: 'published',
          name: 'Remove',
          description: 'Remove a service',
          steps: [
            {
              kind: 'verify',
              description: 'Gone.',
              check: {
                kind: 'observe_absent',
                key: 'check-1',
                check: { gatekeeperId: gate, operation: 'svc.lookup', params: { id: 42 } },
              },
            },
          ],
        }}
        onProposed={vi.fn()}
        onDone={vi.fn()}
      />,
    );
    // Until the gate's Operations are read, the params are the JSON they were copied as.
    const json = (await screen.findByTestId('procedure-step-check-params')) as HTMLTextAreaElement;
    expect(JSON.parse(json.value)).toEqual({ id: 42 });
    listed({
      items: [
        {
          gatekeeperId: gate,
          name: 'svc.lookup',
          mode: 'observe',
          blastRadius: 'low',
          autoApprovable: true,
          version: 1,
          status: 'published',
          absentAnswers: { statuses: [404] },
          absentAnswersReview: {
            reviewedBy: 'p-owner',
            reviewedAt: '2026-10-29T00:00:00.000Z',
          },
          params: [{ name: 'id', in: 'path', required: true, type: 'integer' }],
        },
      ],
    });
    // Once they are, the same params show field by field.
    const id = (await screen.findByTestId(
      'procedure-step-check-params-param-id',
    )) as HTMLInputElement;
    expect(id.value).toBe('42');
    expect(screen.queryByTestId('procedure-step-check-params')).toBeNull();
  });

  it('legacy 493: a step whose Worker version is not published is said on that step’s version, focused', async () => {
    const { caller } = http({
      propose_procedure: () =>
        Promise.reject(
          new HttpError(
            'capability_error',
            'Procedure step 0 does not resolve: WorkerDefinition wd-1@2 is not published: WorkerDefinition is deprecated',
            'invalid_step_reference',
          ),
        ),
    });
    render(
      <ProcedureEditor
        http={caller}
        copyOf={{
          id: 'pr-1',
          version: 1,
          status: 'published',
          name: 'One',
          description: 'One step',
          steps: [{ kind: 'worker', definitionId: 'wd-1', version: 2, key: 'only', input: {} }],
        }}
        workerDefinitions={[
          {
            id: 'wd-1',
            version: 2,
            kind: 'worker',
            status: 'published',
            definition: { name: 'Fixer' },
          },
        ]}
        onProposed={vi.fn()}
        onDone={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTestId('procedure-submit'));
    const step = screen.getByTestId('procedure-step');
    const version = within(step).getByTestId('steps.0-version');
    await waitFor(() => expect(document.activeElement).toBe(version));
    expect(within(step).getByText(/这个 Worker 定义的 v2 没有发布，或已弃用、已丢弃/)).toBeTruthy();
    expect(version.getAttribute('aria-invalid')).toBe('true');
    // Said on the field, not again as a banner over the form.
    expect(screen.queryByText(/流程有一步引用的动作或 Worker/)).toBeNull();
  });

  it('legacy 493: a step whose Operation is not published is said on its Operation name, which points at it (UX acceptance of #782)', async () => {
    const { caller } = http({
      list_operations: () => {
        throw new Error('boom');
      },
      propose_procedure: () =>
        Promise.reject(
          new HttpError(
            'capability_error',
            'Procedure step 0 does not resolve: Operation "restart" on Gatekeeper gk-1 is not published (or does not exist)',
            'invalid_step_reference',
          ),
        ),
    });
    render(
      <ProcedureEditor
        http={caller}
        gatekeepers={GATES}
        copyOf={{
          id: 'pr-1',
          version: 1,
          status: 'published',
          name: 'One',
          description: 'One step',
          steps: [{ kind: 'operation', gatekeeperId: 'gk-1', operationName: 'restart' }],
        }}
        onProposed={vi.fn()}
        onDone={vi.fn()}
      />,
    );
    const step = screen.getByTestId('procedure-step');
    const input = await within(step).findByTestId('procedure-step-operation-input');
    fireEvent.click(screen.getByTestId('procedure-submit'));
    await waitFor(() => expect(document.activeElement).toBe(input));
    const reason = within(step).getByText(/这个动作没有发布，或已不存在/);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(input.getAttribute('aria-describedby')?.split(' ')).toContain(reason.id);
  });
  it('legacy 745: the English field labels are words, not schema keys', () => {
    try {
      localStorage.setItem('nexttime.lang', 'en');
      const { caller } = http({ list_operations: () => ({ items: OPERATIONS }) });
      render(
        <LangProvider>
          <ProcedureEditor http={caller} onProposed={vi.fn()} onDone={vi.fn()} />
        </LangProvider>,
      );
      fireEvent.click(screen.getByTestId('procedure-add-step'));
      expect(screen.getByLabelText(/^Name/)).toBeTruthy();
      expect(screen.getByLabelText(/^Description/)).toBeTruthy();
      expect(screen.getByLabelText(/^What is asked/)).toBeTruthy();
      expect(screen.getByLabelText(/^Kind/)).toBeTruthy();
      expect(screen.queryByLabelText(/^(name|description|kind)/)).toBeNull();
    } finally {
      localStorage.removeItem('nexttime.lang');
    }
  });
});

// Legacy 662: a session that expires under the editor unmounts it; the steps typed come back for
// the same caller, with a notice, and a step added afterwards gets a key of its own.
describe('ProcedureEditor draft across an unmount (legacy 662)', () => {
  const WORKSPACE = (callerId: string) => () => ({
    id: 'ws-1',
    name: 'ws',
    caller: { id: callerId, role: 'builder' },
  });

  it('a new Procedure half written: unmounted, opened again — its name and steps are back', async () => {
    const { caller } = http({ get_workspace: WORKSPACE('p-me') });
    const first = render(<ProcedureEditor http={caller} onProposed={vi.fn()} onDone={vi.fn()} />);
    await waitFor(() => expect(caller.call).toHaveBeenCalledWith('get_workspace', undefined));
    fireEvent.change(screen.getByLabelText(/^名称/), { target: { value: 'Deploy' } });
    fireEvent.click(screen.getByTestId('procedure-add-step'));
    fireEvent.change(within(screen.getByTestId('procedure-step')).getByLabelText(/^要问什么/), {
      target: { value: 'ops signs off' },
    });
    await waitFor(() => expect(sessionStorage.getItem('nexttime.drafts')).not.toBeNull());
    first.unmount();

    const again = http({ get_workspace: WORKSPACE('p-me') });
    render(<ProcedureEditor http={again.caller} onProposed={vi.fn()} onDone={vi.fn()} />);
    await screen.findByTestId('restored-draft');
    expect((screen.getByLabelText(/^名称/) as HTMLInputElement).value).toBe('Deploy');
    const restored = screen.getByTestId('procedure-step');
    expect((within(restored).getByLabelText(/^要问什么/) as HTMLTextAreaElement).value).toBe(
      'ops signs off',
    );

    fireEvent.click(screen.getByTestId('procedure-add-step'));
    const keys = screen
      .getAllByTestId('procedure-step')
      .map((step) => step.closest('[data-step-uid]')?.getAttribute('data-step-uid'));
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(2);
  });

  it('a kept step whose key is ahead of this page’s counter (kept before a reload) is not handed out again (#501 P3-1 on #1029)', async () => {
    const { caller } = http({ get_workspace: WORKSPACE('p-me') });
    const first = render(<ProcedureEditor http={caller} onProposed={vi.fn()} onDone={vi.fn()} />);
    await waitFor(() => expect(caller.call).toHaveBeenCalledWith('get_workspace', undefined));
    fireEvent.change(screen.getByLabelText(/^名称/), { target: { value: 'Deploy' } });
    fireEvent.click(screen.getByTestId('procedure-add-step'));
    const scope = draftScope('p-me', 'procedure:new');
    await waitFor(() => expect(loadDraftValue(scope)).not.toBeNull());
    first.unmount();
    // A fresh page counts from 1; here, the next key this page would give is `ahead`.
    const ahead = `step-${Number(nextStepKey().slice('step-'.length)) + 1}`;
    const kept = loadDraftValue(scope) as { steps: { key: string }[] };
    saveDraftValue(scope, { ...kept, steps: kept.steps.map((step) => ({ ...step, key: ahead })) });

    render(<ProcedureEditor http={caller} onProposed={vi.fn()} onDone={vi.fn()} />);
    await screen.findByTestId('restored-draft');
    fireEvent.click(screen.getByTestId('procedure-add-step'));
    const keys = screen
      .getAllByTestId('procedure-step')
      .map((step) => step.closest('[data-step-uid]')?.getAttribute('data-step-uid'));
    expect(keys[0]).toBe(ahead);
    expect(new Set(keys).size).toBe(2);
  });

  it('one kept by a console that knew fewer fields of a step still opens (GO19b)', async () => {
    const { caller } = http({ get_workspace: WORKSPACE('p-me') });
    const first = render(<ProcedureEditor http={caller} onProposed={vi.fn()} onDone={vi.fn()} />);
    await waitFor(() => expect(caller.call).toHaveBeenCalledWith('get_workspace', undefined));
    fireEvent.change(screen.getByLabelText(/^名称/), { target: { value: 'Deploy' } });
    fireEvent.click(screen.getByTestId('procedure-add-step'));
    fireEvent.change(screen.getByLabelText(/^要问什么/), { target: { value: 'ops signs off' } });
    const scope = draftScope('p-me', 'procedure:new');
    await waitFor(() => expect(JSON.stringify(loadDraftValue(scope))).toContain('ops signs off'));
    first.unmount();
    const kept = loadDraftValue(scope) as { steps: Record<string, unknown>[] };
    saveDraftValue(scope, {
      ...kept,
      steps: kept.steps.map(({ paramsText, kept: _kept, decider, ...step }) => step),
    });
    render(<ProcedureEditor http={caller} onProposed={vi.fn()} onDone={vi.fn()} />);
    await screen.findByTestId('restored-draft');
    expect((screen.getByLabelText(/^要问什么/) as HTMLTextAreaElement).value).toBe('ops signs off');
    expect(
      (screen.getByTestId('procedure-step-checkpoint-by-gate') as HTMLInputElement).checked,
    ).toBe(false);
  });

  it('another caller gets an empty form, and 取消 drops the draft', async () => {
    const { caller } = http({ get_workspace: WORKSPACE('p-me') });
    const onDone = vi.fn();
    const first = render(<ProcedureEditor http={caller} onProposed={vi.fn()} onDone={onDone} />);
    await waitFor(() => expect(caller.call).toHaveBeenCalledWith('get_workspace', undefined));
    fireEvent.change(screen.getByLabelText(/^名称/), { target: { value: 'Deploy' } });
    await waitFor(() => expect(sessionStorage.getItem('nexttime.drafts')).not.toBeNull());
    first.unmount();

    const theirs = http({ get_workspace: WORKSPACE('p-other') });
    const second = render(
      <ProcedureEditor http={theirs.caller} onProposed={vi.fn()} onDone={vi.fn()} />,
    );
    await waitFor(() =>
      expect(theirs.caller.call).toHaveBeenCalledWith('get_workspace', undefined),
    );
    expect((screen.getByLabelText(/^名称/) as HTMLInputElement).value).toBe('');
    expect(screen.queryByTestId('restored-draft')).toBeNull();
    second.unmount();

    render(<ProcedureEditor http={caller} onProposed={vi.fn()} onDone={onDone} />);
    await screen.findByTestId('restored-draft');
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(onDone).toHaveBeenCalled();
    expect(sessionStorage.getItem('nexttime.drafts')).toBeNull();
  });
});
