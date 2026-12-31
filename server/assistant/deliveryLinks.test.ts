import { describe, expect, it } from 'vitest';
import {
  extractDeliveryLinksFromMcpOutput,
  extractDeliveryLinksFromText,
  hasNewPrLink,
  mergeDeliveryLinks,
  updateDeliveryLinkStatuses,
} from './deliveryLinks.js';

describe('deliveryLinks', () => {
  it('extracts deduplicated GitHub Issue and PR links from text', () => {
    const text = [
      'Opened https://github.com/acme/backend/issues/42 and referenced https://github.com/acme/backend/issues/42 again.',
      'Ready for review at https://github.com/acme/backend/pull/99.',
    ].join('\n');

    const links = extractDeliveryLinksFromText(text, '2026-12-31T00:00:00.000Z');
    expect(links).toEqual([
      {
        kind: 'issue',
        label: '#42',
        url: 'https://github.com/acme/backend/issues/42',
        refId: 'acme/backend#42',
        status: 'open',
        updatedAt: '2026-12-31T00:00:00.000Z',
      },
      {
        kind: 'pr',
        label: 'PR #99',
        url: 'https://github.com/acme/backend/pull/99',
        refId: 'acme/backend#99',
        status: 'open',
        updatedAt: '2026-12-31T00:00:00.000Z',
      },
    ]);
  });

  it('extracts Lody session dispatches from MCP JSON output and marks them running', () => {
    const raw = JSON.stringify({
      ok: true,
      dispatched: true,
      callbackScheduled: true,
      sessionId: '12345678-abcd-ef00-1111-222233334444',
    });
    const links = extractDeliveryLinksFromMcpOutput('lody', raw, '2026-12-31T00:00:00.000Z');
    expect(links).toEqual([
      {
        kind: 'lody_session',
        label: 'Lody 12345678',
        refId: '12345678-abcd-ef00-1111-222233334444',
        url: null,
        status: 'running',
        updatedAt: '2026-12-31T00:00:00.000Z',
      },
    ]);
  });

  it('detects newly introduced PR links and transitions running Lody sessions to done', () => {
    const existing = [
      { kind: 'issue' as const, label: '#42', refId: 'acme/app#42', url: 'https://github.com/acme/app/issues/42', status: 'open' as const },
      { kind: 'lody_session' as const, label: 'Lody abcdef12', refId: 'abcdef12-0000', url: null, status: 'running' as const },
    ];
    const incoming = extractDeliveryLinksFromText('Created https://github.com/acme/app/pull/101', '2026-12-31T01:00:00.000Z');
    expect(hasNewPrLink(existing, incoming)).toBe(true);
    expect(hasNewPrLink(incoming, incoming)).toBe(false);

    const settled = updateDeliveryLinkStatuses(mergeDeliveryLinks(existing, incoming), 'lody_session', 'running', 'done');
    expect(settled.find((l) => l.kind === 'lody_session')?.status).toBe('done');
    expect(settled.find((l) => l.kind === 'pr')?.label).toBe('PR #101');
  });
});
