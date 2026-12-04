import { describe, expect, it } from 'vitest';
import type { OperationCatalogRow } from '../../lib/governance.js';
import { operationPublishConfirm } from './PublishConfirm.js';

function draft(over: Partial<OperationCatalogRow>): OperationCatalogRow {
  return {
    name: 'docker.container_restart',
    status: 'draft',
    mode: 'observe',
    blastRadius: 'low',
    autoApprovable: false,
    ...over,
  } as OperationCatalogRow;
}

/** #1659 review (credentials seat): `publish_operation` takes no "governance change seen" flag, so
 *  which confirm Publish asks for is decided here — every direction but neutral asks. */
describe('operationPublishConfirm', () => {
  it('a revision whose governance fields move asks for the governance confirm, whichever way', () => {
    for (const direction of ['loosened', 'tightened', 'mixed'] as const) {
      expect(
        operationPublishConfirm(
          draft({ governanceChange: { direction } as OperationCatalogRow['governanceChange'] }),
        ),
      ).toBe('governance');
    }
    expect(
      operationPublishConfirm(
        draft({
          governanceChange: { direction: 'neutral' } as OperationCatalogRow['governanceChange'],
        }),
      ),
    ).toBe('none');
  });

  it('a first version asks when it executes or reaches far, and not otherwise', () => {
    expect(operationPublishConfirm(draft({ mode: 'execute' }))).toBe('first');
    expect(operationPublishConfirm(draft({ blastRadius: 'high' }))).toBe('first');
    expect(operationPublishConfirm(draft({}))).toBe('none');
    // An older kernel without the three fields: the plain button, rather than guessing.
    expect(operationPublishConfirm(draft({ autoApprovable: undefined, mode: 'execute' }))).toBe(
      'none',
    );
  });
});
