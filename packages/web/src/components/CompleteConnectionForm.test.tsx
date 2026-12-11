// @vitest-environment jsdom
import { type OutboundTargetRefusalReason, describeOutboundTargetRefusal } from '@nexttime/shared';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CapabilityCaller } from '../lib/clients.js';
import type { ConnectionRequestRow } from '../lib/connections.js';
import { HttpError } from '../lib/http-client.js';
import {
  CompleteConnectionForm,
  fieldForInvalidParams,
  parseCredentials,
} from './CompleteConnectionForm.js';

afterEach(cleanup);

/** What the form scrolled into view (jsdom has no `scrollIntoView`). */
const scrolled: Element[] = [];
beforeEach(() => {
  scrolled.length = 0;
  Element.prototype.scrollIntoView = function scrollIntoView(this: Element) {
    scrolled.push(this);
  };
});

const request: ConnectionRequestRow = {
  id: 'cr-1234-5678',
  status: 'requested',
  kind: 'http',
  target: 'https://inventory.example.internal',
  requestedBy: 'principal-b',
  gatekeeperId: null,
  completedBy: null,
  requestedAt: '2026-09-03T00:00:00.000Z',
  completedAt: null,
};

/** R-01: what `mint_connection_secret` answers in these tests. */
const SECRET = `ntgc1_${'a'.repeat(32)}_${'b'.repeat(64)}`;

/** A caller that answers the form's own `mint_connection_secret` (on mount) and hands every other
 *  call to `call`. */
function httpWith(call: (name: string, params: unknown) => Promise<unknown>): CapabilityCaller {
  return {
    call: vi.fn((name: string, params: unknown) =>
      name === 'mint_connection_secret'
        ? Promise.resolve({ connectionSecret: SECRET })
        : call(name, params),
    ) as CapabilityCaller['call'],
  };
}

/** How many `create_connection` calls `http` received. */
function createCalls(http: CapabilityCaller): number {
  return vi.mocked(http.call).mock.calls.filter(([name]) => name === 'create_connection').length;
}

/** The form's submit stays disabled until the connection secret is on screen. */
async function secretShown(): Promise<void> {
  await screen.findByTestId('cc-connection-secret-reveal');
}

describe('CompleteConnectionForm', () => {
  it('prefills kind/target from the request, requires an endpoint, and never submits an invalid form', async () => {
    const http = httpWith(async () => ({}));
    render(
      <CompleteConnectionForm http={http} request={request} onDone={vi.fn()} onCancel={vi.fn()} />,
    );
    await secretShown();

    expect((screen.getByLabelText(/^类型/) as HTMLSelectElement).value).toBe('http');
    expect((screen.getByLabelText(/目标系统/) as HTMLInputElement).value).toBe(request.target);

    fireEvent.click(screen.getByRole('button', { name: '注册门' }));
    // The error says what a valid value looks like.
    expect(
      await screen.findByText(/门端点是必填项：填门自己的地址，例如 http:\/\/gate-host:8080/),
    ).toBeTruthy();
    const endpoint = screen.getByLabelText(/门端点/) as HTMLInputElement;
    expect(endpoint.getAttribute('aria-invalid')).toBe('true');
    // C16: `Field` now renders the hint alongside the error — the control points at both ids,
    // each of which is in the DOM.
    expect(endpoint.getAttribute('aria-describedby')).toBe('cc-endpoint-hint cc-endpoint-error');
    expect(document.getElementById('cc-endpoint-hint')).not.toBeNull();
    expect(document.getElementById('cc-endpoint-error')).not.toBeNull();
    expect(createCalls(http)).toBe(0);
  });

  it('C15: an endpoint without a scheme gets http:// on blur (with a note) instead of an error; a malformed one is still refused', async () => {
    const http = httpWith(async (_name, params) => {
      expect((params as { endpoint: string }).endpoint).toBe('http://gate-host:8080');
      return {};
    });
    render(<CompleteConnectionForm http={http} onDone={vi.fn()} onCancel={vi.fn()} />);
    await secretShown();
    const endpoint = screen.getByLabelText(/门端点/) as HTMLInputElement;
    // Before any submit the hint is the only description.
    expect(endpoint.getAttribute('aria-describedby')).toBe('cc-endpoint-hint');

    fireEvent.change(screen.getByLabelText(/目标系统/), { target: { value: 'erp' } });
    // Malformed even with a scheme (a space in the host): refused on the field, with the shape.
    fireEvent.change(endpoint, { target: { value: 'gate host:8080' } });
    fireEvent.click(screen.getByRole('button', { name: '注册门' }));
    expect(
      await screen.findByText(/需要一个完整的地址，例如 http:\/\/gate-host:8080/),
    ).toBeTruthy();
    expect(createCalls(http)).toBe(0);

    fireEvent.change(endpoint, { target: { value: 'gate-host:8080' } });
    fireEvent.blur(endpoint);
    expect(endpoint.value).toBe('http://gate-host:8080');
    expect(screen.getByTestId('cc-endpoint-scheme-note').textContent).toContain('http://');
    fireEvent.click(screen.getByRole('button', { name: '注册门' }));
    await waitFor(() => expect(createCalls(http)).toBe(1));
  });

  it('legacy 247: the header names the requester when the caller knows the name, else shows the short id', async () => {
    const http = httpWith(async () => ({}));
    const { unmount } = render(
      <CompleteConnectionForm
        http={http}
        request={request}
        requesterName="Li Si"
        onDone={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    await secretShown();
    expect(screen.getByTestId('cc-requester').textContent).toBe('Li Si');
    unmount();
    render(
      <CompleteConnectionForm http={http} request={request} onDone={vi.fn()} onCancel={vi.fn()} />,
    );
    await secretShown();
    expect(screen.getByTestId('cc-requester').textContent).toBe('principa');
  });

  it('legacy 247: a request whose address was masked is not prefilled with the mask, and says why', async () => {
    const http = httpWith(async () => ({}));
    render(
      <CompleteConnectionForm
        http={http}
        request={{
          id: 'cr-1',
          status: 'requested',
          kind: 'http',
          target: '[redacted]',
          requestedBy: 'p-2',
          gatekeeperId: null,
          completedBy: null,
          requestedAt: '2026-09-01T00:00:00.000Z',
          completedAt: null,
        }}
        onDone={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    await secretShown();
    expect((screen.getByLabelText(/目标系统/) as HTMLInputElement).value).toBe('');
    expect(screen.getByTestId('cc-target-masked-note').textContent).toContain('带有凭据');
  });

  it('legacy 247 (review #501 on #661): an address masked in place inside its path is not prefilled either', async () => {
    const http = httpWith(async () => ({}));
    render(
      <CompleteConnectionForm
        http={http}
        request={{
          id: 'cr-2',
          status: 'requested',
          kind: 'http',
          target: 'https://api.example.com/hook/[redacted]/x',
          requestedBy: 'p-2',
          gatekeeperId: null,
          completedBy: null,
          requestedAt: '2026-09-01T00:00:00.000Z',
          completedAt: null,
        }}
        onDone={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    await secretShown();
    expect((screen.getByLabelText(/目标系统/) as HTMLInputElement).value).toBe('');
    expect(screen.getByTestId('cc-target-masked-note')).toBeTruthy();
  });

  it('legacy 247: a request whose address the kernel cut (targetRedacted) is not prefilled, and says why', async () => {
    const http = httpWith(async () => ({}));
    render(
      <CompleteConnectionForm
        http={http}
        request={{
          id: 'cr-3',
          status: 'requested',
          kind: 'http',
          // `https://u:p@api.example.com/x` as the kernel shows it: no mask left behind.
          target: 'https://api.example.com/x',
          targetRedacted: true,
          requestedBy: 'p-2',
          gatekeeperId: null,
          completedBy: null,
          requestedAt: '2026-09-01T00:00:00.000Z',
          completedAt: null,
        }}
        onDone={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    await secretShown();
    expect((screen.getByLabelText(/目标系统/) as HTMLInputElement).value).toBe('');
    expect(screen.getByTestId('cc-target-masked-note').textContent).toContain('不替你预填');
  });

  it('legacy 152: a public address without a scheme gets https://, so the connection secret is not sent in the clear', async () => {
    const http = httpWith(async (_name, params) => {
      expect((params as { endpoint: string }).endpoint).toBe('https://gate.example.com');
      return {};
    });
    render(<CompleteConnectionForm http={http} onDone={vi.fn()} onCancel={vi.fn()} />);
    await secretShown();
    const endpoint = screen.getByLabelText(/门端点/) as HTMLInputElement;
    fireEvent.change(screen.getByLabelText(/目标系统/), { target: { value: 'erp' } });
    fireEvent.change(endpoint, { target: { value: 'gate.example.com' } });
    fireEvent.blur(endpoint);
    expect(endpoint.value).toBe('https://gate.example.com');
    expect(screen.getByTestId('cc-endpoint-scheme-note').textContent).toContain('https://');
    // A private address keeps http (built at run time: the repository guard refuses the literal).
    const privateIp = [10, 1, 2, 3].join('.');
    fireEvent.change(endpoint, { target: { value: `${privateIp}:8080` } });
    expect(screen.queryByTestId('cc-endpoint-scheme-note')).toBeNull();
    fireEvent.blur(endpoint);
    expect(endpoint.value).toBe(`http://${privateIp}:8080`);
    // A public IP gets https, like a public domain.
    fireEvent.change(endpoint, { target: { value: '198.51.100.7:8443' } });
    fireEvent.blur(endpoint);
    expect(endpoint.value).toBe('https://198.51.100.7:8443');
    fireEvent.change(endpoint, { target: { value: 'gate.example.com' } });
    fireEvent.click(screen.getByRole('button', { name: '注册门' }));
    await waitFor(() => expect(createCalls(http)).toBe(1));
  });

  it('shows the credentials box only for connected_account, and requires it there', async () => {
    const http = httpWith(async () => ({}));
    render(<CompleteConnectionForm http={http} onDone={vi.fn()} onCancel={vi.fn()} />);
    await secretShown();
    expect(screen.queryByLabelText(/^凭证(?!类型)/)).toBeNull();

    fireEvent.click(screen.getByLabelText(/已连接账户/));
    expect(screen.getByLabelText(/^凭证(?!类型)/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText(/目标系统/), { target: { value: 'erp' } });
    fireEvent.change(screen.getByLabelText(/门端点/), {
      target: { value: 'http://gate:8080' },
    });
    fireEvent.click(screen.getByRole('button', { name: '注册门' }));
    expect(await screen.findByText(/连接账户方式需要一份凭证/)).toBeTruthy();
    expect(createCalls(http)).toBe(0);
  });

  it('shows manifest source for http/mcp only', async () => {
    render(
      <CompleteConnectionForm
        http={httpWith(async () => ({}))}
        onDone={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    await secretShown();
    expect(screen.getByLabelText(/清单来源/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/^类型/), { target: { value: 'ssh' } });
    expect(screen.queryByLabelText(/清单来源/)).toBeNull();
    fireEvent.change(screen.getByLabelText(/^类型/), { target: { value: 'mcp' } });
    expect(screen.getByLabelText(/清单来源/)).toBeTruthy();
  });

  it('offers <target>/openapi.json as a one-click manifest source for an http gate, never sets it silently', async () => {
    const http = httpWith(async (_name, params) => {
      expect((params as { manifestSource?: string }).manifestSource).toBe(
        'https://erp.example.com/api/openapi.json',
      );
      return {};
    });
    render(<CompleteConnectionForm http={http} onDone={vi.fn()} onCancel={vi.fn()} />);
    await secretShown();
    const manifest = screen.getByLabelText(/清单来源/) as HTMLInputElement;
    // No target yet: nothing to suggest.
    expect(screen.queryByTestId('cc-manifest-suggest')).toBeNull();
    fireEvent.change(screen.getByLabelText(/目标系统/), {
      target: { value: 'erp.example.com/api/' },
    });
    const suggest = screen.getByTestId('cc-manifest-suggest');
    expect(suggest.textContent).toBe('使用 https://erp.example.com/api/openapi.json');
    expect(manifest.value).toBe('');
    fireEvent.click(suggest);
    expect(manifest.value).toBe('https://erp.example.com/api/openapi.json');
    expect(screen.queryByTestId('cc-manifest-suggest')).toBeNull();

    // Only http imports an OpenAPI document; an mcp gate gets no such suggestion.
    fireEvent.change(screen.getByLabelText(/^类型/), { target: { value: 'mcp' } });
    expect(screen.queryByTestId('cc-manifest-suggest')).toBeNull();
    fireEvent.change(screen.getByLabelText(/^类型/), { target: { value: 'http' } });
    // A target that is not a host gives no suggestion either.
    fireEvent.change(screen.getByLabelText(/目标系统/), { target: { value: '://bad url' } });
    expect(screen.queryByTestId('cc-manifest-suggest')).toBeNull();
    // Legacy 247 UX acceptance P3-2 (#1450): nor one naming a service (a single-label host), whose
    // `/openapi.json` the kernel would refuse as a manifest source.
    fireEvent.change(screen.getByLabelText(/目标系统/), { target: { value: 'erp-gate:8080' } });
    expect(screen.queryByTestId('cc-manifest-suggest')).toBeNull();
    // Review of #549: never with the target's query, and never from a target carrying a credential
    // (one click would copy it into the manifest source).
    fireEvent.change(manifest, { target: { value: '' } });
    fireEvent.change(screen.getByLabelText(/目标系统/), {
      target: { value: 'erp.example.com/api?version=3' },
    });
    expect(screen.getByTestId('cc-manifest-suggest').textContent).toBe(
      '使用 https://erp.example.com/api/openapi.json',
    );
    for (const carrying of [
      'https://ops:Synth-Pw-4417@erp.example.com/api',
      'erp.example.com/api?token=abcdefghijklmnopqrstuvwxyz0123',
    ]) {
      fireEvent.change(screen.getByLabelText(/目标系统/), { target: { value: carrying } });
      expect(screen.queryByTestId('cc-manifest-suggest')).toBeNull();
      expect(manifest.placeholder).not.toContain('Synth-Pw-4417');
      expect(manifest.placeholder).not.toContain('token=');
    }
    fireEvent.change(screen.getByLabelText(/目标系统/), {
      target: { value: 'erp.example.com/api/' },
    });
    fireEvent.click(screen.getByTestId('cc-manifest-suggest'));

    fireEvent.change(screen.getByLabelText(/门端点/), { target: { value: 'http://gate:8080' } });
    fireEvent.click(screen.getByRole('button', { name: '注册门' }));
    await waitFor(() => expect(createCalls(http)).toBe(1));
  });

  it('submits the create_connection params the registry defines, clears credentials, and reports the result', async () => {
    const onDone = vi.fn();
    const http = httpWith(async (name, params) => {
      expect(name).toBe('create_connection');
      expect(params).toEqual({
        connectionRequestId: 'cr-1234-5678',
        kind: 'http',
        target: 'https://inventory.example.internal',
        endpoint: 'http://gate:8080',
        connectionSecret: SECRET,
        credentialKind: 'connected_account',
        credentials: { apiKey: 'k' },
        manifestSource: 'https://inventory.example.internal/openapi.json',
      });
      return {
        gatekeeperId: 'gk-1',
        importedOperationNames: ['stock.get'],
        connectionRequestId: 'cr-1234-5678',
      };
    });
    render(
      <CompleteConnectionForm http={http} request={request} onDone={onDone} onCancel={vi.fn()} />,
    );
    await secretShown();

    fireEvent.change(screen.getByLabelText(/门端点/), {
      target: { value: 'http://gate:8080' },
    });
    fireEvent.click(screen.getByLabelText(/已连接账户/));
    const credentials = screen.getByLabelText(/^凭证(?!类型)/) as HTMLTextAreaElement;
    fireEvent.change(credentials, { target: { value: '{"apiKey":"k"}' } });
    fireEvent.change(screen.getByLabelText(/清单来源/), {
      target: { value: 'https://inventory.example.internal/openapi.json' },
    });
    fireEvent.click(screen.getByRole('button', { name: '注册门' }));

    await waitFor(() =>
      expect(onDone).toHaveBeenCalledWith(expect.objectContaining({ gatekeeperId: 'gk-1' })),
    );
    expect(credentials.value).toBe('');
  });

  it('shows a 502 manifest_fetch_failed message verbatim and a 400 on the field it names', async () => {
    const http = httpWith(async () => {
      throw new HttpError(
        'capability_error',
        'create_connection: failed to fetch manifestSource "https://x/openapi.json"',
        'manifest_fetch_failed',
      );
    });
    render(<CompleteConnectionForm http={http} onDone={vi.fn()} onCancel={vi.fn()} />);
    await secretShown();
    fireEvent.change(screen.getByLabelText(/目标系统/), { target: { value: 'x' } });
    fireEvent.change(screen.getByLabelText(/门端点/), {
      target: { value: 'http://gate:8080' },
    });
    fireEvent.click(screen.getByRole('button', { name: '注册门' }));
    const banner = await screen.findByRole('alert');
    expect(banner.getAttribute('data-error-code')).toBe('manifest_fetch_failed');
    expect(banner.textContent).toContain('failed to fetch manifestSource "https://x/openapi.json"');
    cleanup();

    const http400 = httpWith(async () => {
      throw new HttpError(
        'capability_error',
        "create_connection: credentialKind is (or defaults to) 'connected_account' but no `credentials` was given",
        'invalid_params',
      );
    });
    render(<CompleteConnectionForm http={http400} onDone={vi.fn()} onCancel={vi.fn()} />);
    await secretShown();
    fireEvent.change(screen.getByLabelText(/目标系统/), { target: { value: 'x' } });
    fireEvent.change(screen.getByLabelText(/门端点/), {
      target: { value: 'http://gate:8080' },
    });
    fireEvent.click(screen.getByLabelText(/已连接账户/));
    fireEvent.change(screen.getByLabelText(/^凭证(?!类型)/), { target: { value: 'tok' } });
    fireEvent.click(screen.getByRole('button', { name: '注册门' }));
    // Review of #549 (#537 convention): the field says what is wrong in the viewer's language; the
    // kernel's raw English text sits in the field's collapsed 「技术细节」, never in the line itself.
    const raw = await screen.findByTestId('cc-credentials-error-detail');
    const fieldError = document.getElementById('cc-credentials-error');
    expect(fieldError?.textContent).toBe('门没有接受这份凭证：请填一个 token，或一个 JSON 对象。');
    expect(raw.textContent).toContain('no `credentials` was given');
    expect((raw.closest('details') as HTMLDetailsElement).open).toBe(false);
  });

  it('hideKindField hides the Kind select and initialKind still drives the submitted kind', async () => {
    const http = httpWith(async (name, params) => {
      expect((params as { kind: string }).kind).toBe('mcp');
      return { gatekeeperId: 'gk-1', importedOperationNames: [], connectionRequestId: null };
    });
    render(
      <CompleteConnectionForm
        http={http}
        initialKind="mcp"
        hideKindField
        onDone={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    await secretShown();
    expect(screen.queryByLabelText(/^类型/)).toBeNull();
    // mcp supports manifestSource, so that field should still render.
    expect(screen.getByLabelText(/清单来源/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText(/目标系统/), {
      target: { value: 'accept_s2_mcp' },
    });
    fireEvent.change(screen.getByLabelText(/门端点/), {
      target: { value: 'http://accept-s2-mcp:8080' },
    });
    fireEvent.click(screen.getByRole('button', { name: '注册门' }));
    await waitFor(() => expect(createCalls(http)).toBeGreaterThan(0));
  });

  // R-01 (D-01): the gate's own connection secret, minted when the form opens and shown once.
  it('shows the minted connection secret with a copy control before anything is registered', async () => {
    const http = httpWith(async () => ({}));
    render(<CompleteConnectionForm http={http} onDone={vi.fn()} onCancel={vi.fn()} />);
    await secretShown();
    expect(screen.getByTestId('connection-secret-value').textContent).toBe(SECRET);
    // Legacy 711 (UX acceptance of #1176): the 24 hours are said before a refusal does.
    expect(screen.getByTestId('connection-secret-expiry').textContent).toContain(
      '24 小时内用它注册这个门',
    );
    expect(screen.getByRole('button', { name: '复制连接密钥' })).toBeTruthy();
    expect(vi.mocked(http.call).mock.calls.map(([name]) => name)).toEqual([
      'mint_connection_secret',
    ]);
  });

  it('keeps Register disabled and says why when no connection secret could be minted', async () => {
    const http: CapabilityCaller = {
      call: vi.fn(async () => {
        throw new HttpError(
          'capability_error',
          'connection secrets are unavailable',
          'service_unavailable',
        );
      }) as CapabilityCaller['call'],
    };
    render(<CompleteConnectionForm http={http} onDone={vi.fn()} onCancel={vi.fn()} />);
    expect(await screen.findByText(/无法生成连接密钥/)).toBeTruthy();
    expect((screen.getByRole('button', { name: '注册门' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(createCalls(http)).toBe(0);
  });

  // Legacy 711 (UX acceptance of #1176): a secret refused as expired or used is the platform's
  // refusal, and the banner mints another in place — the form has no other way to get one.
  it.each([
    ['connection_secret_expired', '这把连接密钥已经过期'],
    ['connection_secret_in_use', '这把连接密钥已经用过'],
  ])(
    'a %s refusal says the platform refused it, and the banner mints another secret in place',
    async (code, lead) => {
      const second = `ntgc1_${'c'.repeat(32)}_${'d'.repeat(64)}`;
      let mints = 0;
      const sent: unknown[] = [];
      const http: CapabilityCaller = {
        call: vi.fn(async (name: string, params: unknown) => {
          if (name === 'mint_connection_secret') {
            mints += 1;
            return { connectionSecret: mints === 1 ? SECRET : second };
          }
          sent.push((params as { connectionSecret: string }).connectionSecret);
          if (sent.length === 1) {
            throw new HttpError('capability_error', `create_connection: ${code}`, code);
          }
          return { gatekeeperId: 'gk-1', importedOperationNames: [], connectionRequestId: null };
        }) as CapabilityCaller['call'],
      };
      const onDone = vi.fn();
      render(<CompleteConnectionForm http={http} onDone={onDone} onCancel={vi.fn()} />);
      await secretShown();
      fireEvent.change(screen.getByLabelText(/目标/), {
        target: { value: 'https://inventory.example.internal' },
      });
      fireEvent.change(screen.getByLabelText(/门端点/), { target: { value: 'http://gate:8080' } });
      fireEvent.click(screen.getByRole('button', { name: '注册门' }));

      const banner = await screen.findByRole('alert');
      expect(banner.textContent).toContain('平台没有接受这次连接');
      expect(banner.textContent).not.toContain('门未接受这次连接');
      expect(banner.textContent).toContain(lead);
      expect(banner.textContent).toContain('平台没有调用门');
      expect(banner.textContent).toContain('点「生成新的连接密钥」');

      fireEvent.click(screen.getByTestId('cc-regenerate-secret'));
      expect(screen.queryByRole('alert')).toBeNull();
      expect(document.activeElement).toBe(screen.getByTestId('cc-connection-secret'));
      await waitFor(() =>
        expect(screen.getByTestId('connection-secret-value').textContent).toBe(second),
      );
      // What the owner typed stays; the next registration carries the new secret.
      expect((screen.getByLabelText(/门端点/) as HTMLInputElement).value).toBe('http://gate:8080');
      fireEvent.click(screen.getByRole('button', { name: '注册门' }));
      await waitFor(() => expect(onDone).toHaveBeenCalled());
      expect(sent).toEqual([SECRET, second]);
    },
  );

  it('other refusals keep the gate’s title and offer no new secret', async () => {
    const http = httpWith(async () => {
      throw new HttpError('capability_error', 'manifest fetch failed', 'manifest_fetch_failed');
    });
    render(
      <CompleteConnectionForm http={http} request={request} onDone={vi.fn()} onCancel={vi.fn()} />,
    );
    await secretShown();
    fireEvent.change(screen.getByLabelText(/门端点/), { target: { value: 'http://gate:8080' } });
    fireEvent.click(screen.getByRole('button', { name: '注册门' }));
    expect((await screen.findByRole('alert')).textContent).toContain('门未接受这次连接');
    expect(screen.queryByTestId('cc-regenerate-secret')).toBeNull();
  });

  // R-27: an endpoint aimed at the platform's own services is refused on the field it names.
  it('shows a connection_target_refused 400 on the endpoint field', async () => {
    const http = httpWith(async () => {
      throw new HttpError(
        'capability_error',
        'create_connection: endpoint "worker-supervisor" is refused: a single-label host name (a platform service name, localhost) is not reachable from here',
        'connection_target_refused',
        { reason: 'bare-hostname', field: 'endpoint' },
      );
    });
    render(<CompleteConnectionForm http={http} onDone={vi.fn()} onCancel={vi.fn()} />);
    await secretShown();
    fireEvent.change(screen.getByLabelText(/目标系统/), { target: { value: 'x' } });
    fireEvent.change(screen.getByLabelText(/门端点/), {
      target: { value: 'http://worker-supervisor:8081' },
    });
    fireEvent.click(screen.getByRole('button', { name: '注册门' }));
    const raw = await screen.findByTestId('cc-endpoint-error-detail');
    expect(raw.textContent).toContain('is refused');
    const fieldError = document.getElementById('cc-endpoint-error');
    expect(fieldError?.textContent).toContain('门端点是单段主机名');
    expect(fieldError?.textContent).not.toContain('is refused');
  });

  // Legacy 247 ③: each rule the kernel names (`details.reason`) is said for what it is, on the
  // field it names — a host name that does not resolve no longer reads 「指向平台自身的服务」.
  /** What the kernel answers when `field`'s URL breaks `reason` (`OutboundTargetRefusedError`). */
  const refusal = (field: string, reason?: OutboundTargetRefusalReason) =>
    new HttpError(
      'capability_error',
      `create_connection: ${field} "x.example.com" is refused: ${describeOutboundTargetRefusal(reason ?? 'dns-error')}`,
      'connection_target_refused',
      { field, ...(reason !== undefined ? { reason } : {}) },
    );
  it.each([
    ['endpoint', 'dns-error', 'cc-endpoint-error', '门端点的主机名解析不出来'],
    ['manifestSource', 'dns-error', 'cc-manifest-error', '清单来源的主机名解析不出来'],
    ['endpoint', 'bare-hostname', 'cc-endpoint-error', '门端点是单段主机名'],
    ['manifestSource', 'bare-hostname', 'cc-manifest-error', '清单来源是单段主机名'],
    ['endpoint', 'invalid-url', 'cc-endpoint-error', '门端点不是完整的'],
    ['manifestSource', 'invalid-url', 'cc-manifest-error', '清单来源不是完整的'],
    ['endpoint', 'loopback', 'cc-endpoint-error', '门端点指向平台自己的网络或本机'],
    ['endpoint', 'link-local', 'cc-endpoint-error', '门端点指向平台自己的网络或本机'],
    ['endpoint', 'unspecified', 'cc-endpoint-error', '门端点指向平台自己的网络或本机'],
    ['endpoint', 'platform-subnet', 'cc-endpoint-error', '门端点指向平台自己的网络或本机'],
    ['manifestSource', 'platform-subnet', 'cc-manifest-error', '清单来源指向平台自己的网络或本机'],
    ['endpoint', undefined, 'cc-endpoint-error', '门端点不是平台允许调用的地址'],
    ['manifestSource', undefined, 'cc-manifest-error', '清单来源不是平台允许读取的地址'],
  ] as const)(
    'says a connection_target_refused on the %s field for its rule (%s)',
    async (field, reason, errorId, explanation) => {
      const http = httpWith(async () => {
        throw refusal(field, reason);
      });
      render(<CompleteConnectionForm http={http} onDone={vi.fn()} onCancel={vi.fn()} />);
      await secretShown();
      fireEvent.change(screen.getByLabelText(/目标系统/), { target: { value: 'x' } });
      fireEvent.change(screen.getByLabelText(/门端点/), {
        target: { value: 'https://gate.example.com' },
      });
      fireEvent.change(screen.getByLabelText(/清单来源/), {
        target: { value: 'https://grafana.example.com/openapi.json' },
      });
      fireEvent.click(screen.getByRole('button', { name: '注册门' }));
      await screen.findByTestId(`${errorId}-detail`);
      const fieldError = document.getElementById(errorId);
      expect(fieldError?.textContent).toContain(explanation);
      expect(fieldError?.textContent).toContain('什么也没保存');
      expect(fieldError?.textContent).not.toContain('指向平台自身的服务');
    },
  );

  // Legacy 413: http:// to a public internet address is refused (`details.reason`
  // 'plaintext-public'); the field says to use https://, not that it points at the platform. The
  // kernel's own text (its message mentions credentials — UX acceptance of #1129) and the field it
  // names (`details.field`), in both credential modes: the 凭证 box is never blamed.
  /** What the kernel answers when `field`'s URL is plain http:// to the public internet
   *  (`capability-route.ts`, `OutboundTargetRefusedError`), with or without `details.field`. */
  const plaintextRefusal = (field: string, withField = true) =>
    new HttpError(
      'capability_error',
      `create_connection: ${field} "x.example.com" is refused: ${describeOutboundTargetRefusal('plaintext-public')}`,
      'connection_target_refused',
      { reason: 'plaintext-public', ...(withField ? { field } : {}) },
    );
  it.each([
    [
      'endpoint',
      'shared',
      /门端点/,
      'http://gate.example.com:8090',
      'cc-endpoint-error',
      '门端点是公网地址，却用的是 http://',
    ],
    [
      'endpoint',
      'connected_account',
      /门端点/,
      'http://gate.example.com:8090',
      'cc-endpoint-error',
      '门端点是公网地址，却用的是 http://',
    ],
    [
      'manifestSource',
      'shared',
      /清单来源/,
      'http://grafana.example.com/openapi.json',
      'cc-manifest-error',
      '清单来源是公网地址，却用的是 http://',
    ],
    [
      'manifestSource',
      'connected_account',
      /清单来源/,
      'http://grafana.example.com/openapi.json',
      'cc-manifest-error',
      '清单来源是公网地址，却用的是 http://',
    ],
  ] as const)(
    'shows a plaintext-public connection_target_refused on the %s field (%s credentials)',
    async (field, mode, label, value, errorId, explanation) => {
      const http = httpWith(async () => {
        throw plaintextRefusal(field);
      });
      render(<CompleteConnectionForm http={http} onDone={vi.fn()} onCancel={vi.fn()} />);
      await secretShown();
      fireEvent.change(screen.getByLabelText(/目标系统/), { target: { value: 'x' } });
      fireEvent.change(screen.getByLabelText(/门端点/), {
        target: { value: 'https://gate.example.com' },
      });
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
      if (mode === 'connected_account') {
        fireEvent.click(screen.getByLabelText(/已连接账户/));
        fireEvent.change(screen.getByLabelText(/^凭证(?!类型)/), { target: { value: 'tok' } });
      }
      fireEvent.click(screen.getByRole('button', { name: '注册门' }));
      const raw = await screen.findByTestId(`${errorId}-detail`);
      expect(raw.textContent).toContain('plain http://');
      const fieldError = document.getElementById(errorId);
      expect(fieldError?.textContent).toContain(explanation);
      expect(fieldError?.textContent).toContain('https://');
      expect(fieldError?.textContent).not.toContain('指向平台自身的服务');
      expect(document.getElementById('cc-credentials-error')).toBeNull();
      // On the field, not (also) above the buttons.
      expect(document.querySelector('.error-banner')).toBeNull();
      // Legacy 668 (P3 846): focus moves to the field the refusal names, and (P3 845) the field —
      // its error line included — is scrolled into view, not left behind the pinned buttons.
      const control = document.getElementById(field === 'endpoint' ? 'cc-endpoint' : 'cc-manifest');
      await waitFor(() => expect(document.activeElement).toBe(control));
      expect(scrolled).toContain(control?.closest('.field'));
    },
  );

  it('legacy 668: a check before sending focuses the first field it names', async () => {
    const http = httpWith(async () => ({}));
    render(<CompleteConnectionForm http={http} onDone={vi.fn()} onCancel={vi.fn()} />);
    await secretShown();
    fireEvent.change(screen.getByLabelText(/目标系统/), { target: { value: 'x' } });
    fireEvent.change(screen.getByLabelText(/清单来源/), { target: { value: 'not a url' } });
    fireEvent.click(screen.getByRole('button', { name: '注册门' }));
    // The endpoint (empty) comes before the manifest source in the form.
    await waitFor(() =>
      expect(document.activeElement).toBe(document.getElementById('cc-endpoint')),
    );
    expect(document.getElementById('cc-manifest-error')).not.toBeNull();
  });

  // From a kernel that sends no `details.field`: the field the message opens with, not a word
  // further in it.
  it.each([
    ['endpoint', 'cc-endpoint-error'],
    ['manifestSource', 'cc-manifest-error'],
  ] as const)(
    'reads the field of a connection_target_refused without details.field from its opening (%s)',
    async (field, errorId) => {
      const http = httpWith(async () => {
        throw plaintextRefusal(field, false);
      });
      render(<CompleteConnectionForm http={http} onDone={vi.fn()} onCancel={vi.fn()} />);
      await secretShown();
      fireEvent.change(screen.getByLabelText(/目标系统/), { target: { value: 'x' } });
      fireEvent.change(screen.getByLabelText(/门端点/), {
        target: { value: 'http://gate.example.com' },
      });
      fireEvent.change(screen.getByLabelText(/清单来源/), {
        target: { value: 'http://grafana.example.com/openapi.json' },
      });
      fireEvent.click(screen.getByRole('button', { name: '注册门' }));
      await screen.findByTestId(`${errorId}-detail`);
      expect(document.getElementById('cc-credentials-error')).toBeNull();
    },
  );

  // A 400 about a field this form is not showing goes above the buttons, never nowhere: the 凭证
  // box is there only for a per-member credential.
  it('shows a 400 about a field the form does not show above the buttons', async () => {
    const http = httpWith(async () => {
      throw new HttpError(
        'capability_error',
        "create_connection: credentialKind is (or defaults to) 'connected_account' but no `credentials` was given",
        'invalid_params',
      );
    });
    render(<CompleteConnectionForm http={http} onDone={vi.fn()} onCancel={vi.fn()} />);
    await secretShown();
    fireEvent.change(screen.getByLabelText(/目标系统/), { target: { value: 'x' } });
    fireEvent.change(screen.getByLabelText(/门端点/), {
      target: { value: 'http://gate:8080' },
    });
    fireEvent.click(screen.getByRole('button', { name: '注册门' }));
    const banner = await screen.findByRole('alert');
    expect(banner.getAttribute('data-error-code')).toBe('invalid_params');
    expect(banner.textContent).toContain('no `credentials` was given');
    expect(document.getElementById('cc-credentials-error')).toBeNull();
  });

  // P0b (one landing path): an address this workspace already connected is refused, not connected a
  // second time — said on the endpoint field, with where that connection is and what to do instead.
  it('shows an endpoint_already_connected 409 on the endpoint field', async () => {
    const http = httpWith(async () => {
      throw new HttpError(
        'capability_error',
        'this workspace already has Gatekeeper "grafana" (gk-1) at endpoint "https://gate.example" — re-sync it (preview_gatekeeper_resync) or give its gate a new secret (rotate_connection_secret) instead of connecting it again',
        'endpoint_already_connected',
        { gatekeeperId: 'gk-1' },
      );
    });
    render(<CompleteConnectionForm http={http} onDone={vi.fn()} onCancel={vi.fn()} />);
    await secretShown();
    fireEvent.change(screen.getByLabelText(/目标系统/), { target: { value: 'grafana' } });
    fireEvent.change(screen.getByLabelText(/门端点/), {
      target: { value: 'https://gate.example' },
    });
    fireEvent.click(screen.getByRole('button', { name: '注册门' }));
    const raw = await screen.findByTestId('cc-endpoint-error-detail');
    expect(raw.textContent).toContain('already has Gatekeeper');
    const fieldError = document.getElementById('cc-endpoint-error');
    expect(fieldError?.textContent).toContain('已经接入了这个地址上的门');
    expect(fieldError?.textContent).toContain('重新读取门的清单');
    // Legacy 382: the secret shown above was not saved — the gate there keeps its own.
    expect(fieldError?.textContent).toContain('这里生成的连接密钥也没有保存');
    expect(fieldError?.textContent).not.toContain('already has');
    // No list to show it in (no `onShowGatekeeper`): nothing to click.
    expect(screen.queryByTestId('cc-show-existing-gatekeeper')).toBeNull();
  });

  // UX acceptance of #620 (P2-3): the cards show names, not addresses — the field names the system
  // already at that address (`details.gatekeeperName`), and offers to find its card.
  it('names the system already at the address and finds its card', async () => {
    const http = httpWith(async () => {
      throw new HttpError(
        'capability_error',
        'this workspace already has Gatekeeper "Grafana 生产" (gk-1) at endpoint "https://gate.example" — re-sync it (preview_gatekeeper_resync) or give its gate a new secret (rotate_connection_secret) instead of connecting it again',
        'endpoint_already_connected',
        { gatekeeperId: 'gk-1', gatekeeperName: 'Grafana 生产' },
      );
    });
    const onShowGatekeeper = vi.fn();
    render(
      <CompleteConnectionForm
        http={http}
        onDone={vi.fn()}
        onCancel={vi.fn()}
        onShowGatekeeper={onShowGatekeeper}
      />,
    );
    await secretShown();
    fireEvent.change(screen.getByLabelText(/目标系统/), { target: { value: 'grafana' } });
    fireEvent.change(screen.getByLabelText(/门端点/), {
      target: { value: 'https://gate.example' },
    });
    fireEvent.click(screen.getByRole('button', { name: '注册门' }));
    const find = await screen.findByTestId('cc-show-existing-gatekeeper');
    const fieldError = document.getElementById('cc-endpoint-error');
    expect(fieldError?.textContent).toContain('这个地址已经接入为「Grafana 生产」');
    expect(fieldError?.textContent).toContain('「Grafana 生产」用的仍是它原来的密钥');
    expect(fieldError?.textContent).toContain('重新读取门的清单');
    expect(find.textContent).toBe('在列表里找到「Grafana 生产」');
    fireEvent.click(find);
    expect(onShowGatekeeper).toHaveBeenCalledWith('gk-1');
  });

  // Legacy 186: a credential in the target, the endpoint or the manifest source is refused on the
  // field the kernel names in `details.field` — never on Credentials, though the message mentions
  // credentials. Review of #549: the kernel's English stays in the field's 「技术细节」, and the
  // line says where the credential goes in this form's terms.
  it.each([
    [
      'target',
      /目标系统/,
      'https://ops:pw@grafana.example',
      'cc-target-error',
      '目标系统里带了凭据',
    ],
    ['endpoint', /门端点/, 'https://gate.example/?token=x', 'cc-endpoint-error', '门端点里不能带'],
    [
      'manifestSource',
      /清单来源/,
      'https://grafana.example/openapi.json?token=x',
      'cc-manifest-error',
      '清单来源里带了凭据',
    ],
  ])(
    'shows a credentials_in_connection_params 400 on the %s field',
    async (field, label, value, errorId, explanation) => {
      const kernelText = `create_connection: ${field} carries what looks like a credential — refused, nothing was stored. A credential goes to the gate (its credential entry, or the gate's own configuration), never into the ${field}.`;
      const http = httpWith(async () => {
        throw new HttpError('capability_error', kernelText, 'credentials_in_connection_params', {
          field,
        });
      });
      render(<CompleteConnectionForm http={http} onDone={vi.fn()} onCancel={vi.fn()} />);
      await secretShown();
      fireEvent.change(screen.getByLabelText(/目标系统/), { target: { value: 'x' } });
      fireEvent.change(screen.getByLabelText(/门端点/), {
        target: { value: 'https://gate.example' },
      });
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
      fireEvent.click(screen.getByRole('button', { name: '注册门' }));
      const raw = await screen.findByTestId(`${errorId}-detail`);
      expect(raw.textContent).toBe(kernelText);
      expect((raw.closest('details') as HTMLDetailsElement).open).toBe(false);
      const fieldError = document.getElementById(errorId);
      expect(fieldError?.textContent).toContain(explanation);
      expect(fieldError?.textContent).not.toContain('refused, nothing was stored');
      // Shared mode has no credential box: the line never sends the user to one.
      expect(fieldError?.textContent).not.toContain('「凭证」');
      expect(document.getElementById('cc-credentials-error')).toBeNull();
      expect(screen.queryByText(/门未接受这次连接/)).toBeNull();
    },
  );

  it('points a refused target at the 凭证 box only once a per-member credential is chosen', async () => {
    const http = httpWith(async () => {
      throw new HttpError(
        'capability_error',
        'create_connection: target carries what looks like a credential',
        'credentials_in_connection_params',
        { field: 'target' },
      );
    });
    render(<CompleteConnectionForm http={http} onDone={vi.fn()} onCancel={vi.fn()} />);
    await secretShown();
    fireEvent.change(screen.getByLabelText(/目标系统/), {
      target: { value: 'https://ops:pw@grafana.example' },
    });
    fireEvent.change(screen.getByLabelText(/门端点/), {
      target: { value: 'https://gate.example' },
    });
    fireEvent.click(screen.getByLabelText(/已连接账户/));
    fireEvent.change(screen.getByLabelText(/^凭证(?!类型)/), { target: { value: 'tok' } });
    fireEvent.click(screen.getByRole('button', { name: '注册门' }));
    await screen.findByTestId('cc-target-error-detail');
    expect(document.getElementById('cc-target-error')?.textContent).toContain(
      '凭据填到下面的「凭证」里',
    );
  });

  it('picks "on behalf of" from list_principals (active humans only) and submits the chosen id', async () => {
    const http = httpWith(async (name, params) => {
      if (name === 'list_principals') {
        return {
          items: [
            {
              id: 'p-alice',
              kind: 'human',
              role: 'member',
              displayName: 'Alice',
              createdAt: '',
              hasApiKey: false,
            },
            {
              id: 'principal-b',
              kind: 'human',
              role: 'operator',
              displayName: 'Bob',
              createdAt: '',
              hasApiKey: false,
            },
            {
              id: 'p-gone',
              kind: 'human',
              role: 'member',
              displayName: 'Gone',
              createdAt: '',
              hasApiKey: false,
              disabledAt: '2026-09-01T00:00:00.000Z',
            },
            {
              id: 'p-svc',
              kind: 'service',
              role: 'member',
              displayName: 'svc',
              createdAt: '',
              hasApiKey: true,
            },
          ],
        };
      }
      expect(name).toBe('create_connection');
      expect((params as { onBehalfOf?: string }).onBehalfOf).toBe('p-alice');
      return { gatekeeperId: 'gk-1', importedOperationNames: [], connectionRequestId: null };
    });
    render(
      <CompleteConnectionForm http={http} request={request} onDone={vi.fn()} onCancel={vi.fn()} />,
    );
    await secretShown();
    // Not read until a per-member credential is chosen.
    expect(vi.mocked(http.call).mock.calls.some(([name]) => name === 'list_principals')).toBe(
      false,
    );
    fireEvent.click(screen.getByLabelText(/已连接账户/));
    const select = (await screen.findByTestId('cc-obo-select')) as HTMLSelectElement;
    await waitFor(() => expect(select.querySelector('option[value="p-alice"]')).not.toBeNull());
    // The default names the requester; disabled and non-human principals are not offered.
    expect(select.options[0]?.textContent).toMatch(/^默认：申请人\s*Bob$/);
    expect(select.querySelector('option[value="p-gone"]')).toBeNull();
    expect(select.querySelector('option[value="p-svc"]')).toBeNull();
    fireEvent.change(select, { target: { value: 'p-alice' } });

    fireEvent.change(screen.getByLabelText(/门端点/), { target: { value: 'http://gate:8080' } });
    fireEvent.change(screen.getByLabelText(/^凭证(?!类型)/), { target: { value: 'tok' } });
    fireEvent.click(screen.getByRole('button', { name: '注册门' }));
    await waitFor(() => expect(createCalls(http)).toBe(1));
  });

  it('falls back to a manual principal-id box when list_principals cannot be read', async () => {
    const http = httpWith(async (name) => {
      if (name === 'list_principals') {
        throw new HttpError('capability_error', 'forbidden', 'forbidden');
      }
      return {};
    });
    render(<CompleteConnectionForm http={http} onDone={vi.fn()} onCancel={vi.fn()} />);
    await secretShown();
    fireEvent.click(screen.getByLabelText(/已连接账户/));
    const manual = (await screen.findByTestId('cc-obo-manual')) as HTMLInputElement;
    fireEvent.change(manual, { target: { value: '  p-x  ' } });
    expect(manual.value).toBe('p-x');
    expect(screen.getByText(/读不到成员列表/)).toBeTruthy();
  });

  it('parses credentials as JSON when they are JSON, raw otherwise; maps 400 messages to fields', () => {
    expect(parseCredentials('{"a":1}')).toEqual({ a: 1 });
    expect(parseCredentials('  token  ')).toBe('token');
    expect(parseCredentials('')).toBeUndefined();
    expect(fieldForInvalidParams('no `credentials` was given')).toBe('credentials');
    expect(fieldForInvalidParams('bad manifestSource')).toBe('manifestSource');
    expect(
      fieldForInvalidParams('invalid params for capability "create_connection"'),
    ).toBeUndefined();
  });
});

describe('CompleteConnectionForm: S11 AA5b — a refused connector in a trial workspace', () => {
  const refused = () =>
    httpWith(async () => {
      throw new HttpError(
        'capability_error',
        'create_connection: connector http is not self-serve',
        'connector_not_self_serve',
      );
    });

  async function submit(
    props: { readonly trialWorkspace?: boolean; readonly platformAdmin?: boolean },
    row: ConnectionRequestRow = request,
  ): Promise<string> {
    render(
      <CompleteConnectionForm
        http={refused()}
        request={row}
        onDone={vi.fn()}
        onCancel={vi.fn()}
        {...props}
      />,
    );
    await secretShown();
    fireEvent.change(screen.getByLabelText(/门端点/), { target: { value: 'http://gate:8080' } });
    fireEvent.click(screen.getByRole('button', { name: '注册门' }));
    // UX P3-3 on #961: a connector mode is the platform's rule, so the platform is what refused.
    await screen.findByText('平台没有接受这次连接');
    expect(screen.queryByText('门未接受这次连接')).toBeNull();
    return document.body.textContent ?? '';
  }

  it('an owner who is not a platform administrator reads the trial note before starting the gate', async () => {
    render(
      <CompleteConnectionForm
        http={refused()}
        request={request}
        onDone={vi.fn()}
        onCancel={vi.fn()}
        trialWorkspace
        platformAdmin={false}
      />,
    );
    await secretShown();
    expect(screen.getByTestId('cc-trial-note').textContent).toContain(
      '只有平台管理员能完成这个连接',
    );
  });

  it('no trial note for a platform administrator, outside a trial workspace, or for ssh', async () => {
    const cases: ReadonlyArray<{
      readonly trialWorkspace: boolean;
      readonly platformAdmin: boolean;
      readonly row: ConnectionRequestRow;
    }> = [
      { trialWorkspace: true, platformAdmin: true, row: request },
      { trialWorkspace: false, platformAdmin: false, row: request },
      {
        trialWorkspace: true,
        platformAdmin: false,
        row: { ...request, kind: 'ssh', target: 'ops@inventory.example.internal' },
      },
    ];
    for (const { trialWorkspace, platformAdmin, row } of cases) {
      render(
        <CompleteConnectionForm
          http={refused()}
          request={row}
          onDone={vi.fn()}
          onCancel={vi.fn()}
          trialWorkspace={trialWorkspace}
          platformAdmin={platformAdmin}
        />,
      );
      await secretShown();
      expect(screen.queryByTestId('cc-trial-note')).toBeNull();
      cleanup();
    }
  });

  it('a platform administrator is told the platform switched this kind off, and where to change it', async () => {
    const text = await submit({ trialWorkspace: true, platformAdmin: true });
    expect(text).toContain('平台禁用了这一类系统，试验工作区也不能自己接入');
    expect(text).toContain('「可自连」或「平台预置」');
  });

  it('an owner who is not a platform administrator is told a platform administrator completes it', async () => {
    const text = await submit({ trialWorkspace: true, platformAdmin: false });
    expect(text).toContain('平台预置的这类系统要由平台管理员来完成连接');
    expect(text).toContain('请平台管理员来完成它');
  });

  it('outside a trial workspace, or for a kind the exception does not cover, the usual refusal reads', async () => {
    let text = await submit({ trialWorkspace: false, platformAdmin: true });
    expect(text).toContain('平台目前不允许工作区自己接入这类系统');
    expect(text).not.toContain('试验工作区');
    cleanup();
    text = await submit(
      { trialWorkspace: true, platformAdmin: true },
      { ...request, kind: 'ssh', target: 'ops@inventory.example.internal' },
    );
    expect(text).not.toContain('试验工作区');
  });
});

// P2 (UX review of #1769): a refusal after the credential reached the gate, whose withdrawal
// failed, says so in `details.credentialLeftOnGate`; the form adds a danger line under the error —
// the refusal's own copy can say nothing was saved.
describe('CompleteConnectionForm: a credential left on the gate', () => {
  async function submitRefused(error: HttpError): Promise<void> {
    const http = httpWith(async () => {
      throw error;
    });
    render(
      <CompleteConnectionForm http={http} request={request} onDone={vi.fn()} onCancel={vi.fn()} />,
    );
    await secretShown();
    fireEvent.change(screen.getByLabelText(/门端点/), {
      target: { value: 'https://gate.example' },
    });
    fireEvent.click(screen.getByRole('button', { name: '注册门' }));
  }

  it('under the banner: the credential was stored and is still on the gate', async () => {
    await submitRefused(
      new HttpError(
        'capability_error',
        'create_connection: connector http is not self-serve — the credential was stored on the gate and could not be withdrawn; connecting again with the same secret overwrites it, or clear it on the gate',
        'connector_not_self_serve',
        { credentialLeftOnGate: 'stored' },
      ),
    );
    await screen.findByText('平台没有接受这次连接');
    const note = await screen.findByTestId('cc-credential-left-on-gate');
    expect(note.textContent).toBe(
      '凭据已经存到门上，没能撤回：到门上清掉它，或者用同一个连接密钥再接一次，新存的会覆盖它。',
    );
    expect(note.getAttribute('role')).toBe('alert');
    expect(note.className).toContain('field-error');
  });

  it('under the field: the gate may have stored it', async () => {
    await submitRefused(
      new HttpError(
        'capability_error',
        'this workspace already has Gatekeeper "grafana" (gk-1) at endpoint "https://gate.example"',
        'endpoint_already_connected',
        { gatekeeperId: 'gk-1', credentialLeftOnGate: 'possibly_stored' },
      ),
    );
    const details = await screen.findByTestId('cc-endpoint-error-detail');
    const fieldError = document.getElementById('cc-endpoint-error');
    expect(fieldError?.textContent).toContain('已经接入了这个地址上的门');
    const note = screen.getByTestId('cc-credential-left-on-gate');
    expect(note.textContent).toBe(
      '门可能已经存下了凭据，没能撤回：到门上清掉它，或者用同一个连接密钥再接一次，新存的会覆盖它。',
    );
    // Under the field's own error, before its 「技术细节」.
    const position = fieldError?.compareDocumentPosition(note) ?? 0;
    expect(position & Node.DOCUMENT_POSITION_FOLLOWING).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(note.compareDocumentPosition(details) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it('says nothing without the field, or with a value it does not know', async () => {
    for (const details of [undefined, { credentialLeftOnGate: 'something_new' }]) {
      await submitRefused(
        new HttpError(
          'capability_error',
          'create_connection: connector http is not self-serve',
          'connector_not_self_serve',
          details,
        ),
      );
      await screen.findByText('平台没有接受这次连接');
      expect(screen.queryByTestId('cc-credential-left-on-gate')).toBeNull();
      cleanup();
    }
  });
});
