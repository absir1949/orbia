/**
 * Pure helpers for extracting and merging external delivery links (GitHub
 * Issues, GitHub PRs, Lody sessions) from conversation text and MCP outputs.
 */
import type { DeliveryLink, DeliveryLinkStatus } from '../../shared/contracts.js';

const GITHUB_ISSUE_URL_RE = /https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/issues\/(\d+)\b/g;
const GITHUB_PR_URL_RE = /https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)\b/g;

function linkKey(link: DeliveryLink): string {
  const id = (link.refId || link.url || link.label).trim().toLowerCase();
  return `${link.kind}:${id}`;
}

export function extractDeliveryLinksFromText(text: string, nowIso = new Date().toISOString()): DeliveryLink[] {
  if (!text) return [];
  const found: DeliveryLink[] = [];
  const seen = new Set<string>();

  for (const m of text.matchAll(GITHUB_ISSUE_URL_RE)) {
    const repo = m[1]!;
    const num = m[2]!;
    const link: DeliveryLink = {
      kind: 'issue',
      label: `#${num}`,
      url: `https://github.com/${repo}/issues/${num}`,
      refId: `${repo}#${num}`,
      status: 'open',
      updatedAt: nowIso,
    };
    const key = linkKey(link);
    if (!seen.has(key)) {
      seen.add(key);
      found.push(link);
    }
  }

  for (const m of text.matchAll(GITHUB_PR_URL_RE)) {
    const repo = m[1]!;
    const num = m[2]!;
    const link: DeliveryLink = {
      kind: 'pr',
      label: `PR #${num}`,
      url: `https://github.com/${repo}/pull/${num}`,
      refId: `${repo}#${num}`,
      status: 'open',
      updatedAt: nowIso,
    };
    const key = linkKey(link);
    if (!seen.has(key)) {
      seen.add(key);
      found.push(link);
    }
  }

  return found;
}

/**
 * Extracts delivery links from an external MCP tool's text/JSON output,
 * including Lody session dispatches (`{ dispatched: true, sessionId }`) and
 * any GitHub Issue/PR URLs embedded in the output.
 */
export function extractDeliveryLinksFromMcpOutput(
  serverSlug: string,
  text: string,
  nowIso = new Date().toISOString(),
): DeliveryLink[] {
  const links = extractDeliveryLinksFromText(text, nowIso);
  try {
    const parsed = JSON.parse(text) as {
      dispatched?: unknown;
      sessionId?: unknown;
      callbackScheduled?: unknown;
    };
    if (
      parsed &&
      typeof parsed.sessionId === 'string' &&
      parsed.sessionId.trim() &&
      (parsed.dispatched === true || parsed.callbackScheduled === true || serverSlug.toLowerCase().includes('lody'))
    ) {
      const sid = parsed.sessionId.trim();
      links.push({
        kind: 'lody_session',
        label: `Lody ${sid.slice(0, 8)}`,
        refId: sid,
        url: null,
        status: 'running',
        updatedAt: nowIso,
      });
    }
  } catch {
    // Non-JSON tool output: regex extraction above still applies.
  }
  return links;
}

export function mergeDeliveryLinks(existing: DeliveryLink[], incoming: DeliveryLink[], limit = 30): DeliveryLink[] {
  if (incoming.length === 0) return existing;
  const map = new Map<string, DeliveryLink>();
  for (const item of existing) {
    map.set(linkKey(item), item);
  }
  for (const item of incoming) {
    const key = linkKey(item);
    const prev = map.get(key);
    if (prev) {
      map.set(key, {
        ...prev,
        ...item,
        url: item.url ?? prev.url ?? null,
        refId: item.refId ?? prev.refId ?? null,
        status: item.status ?? prev.status,
        updatedAt: item.updatedAt ?? prev.updatedAt,
      });
    } else {
      map.set(key, item);
    }
  }
  return [...map.values()].slice(0, limit);
}

/** True when `incoming` introduces at least one PR link not already present in `existing`. */
export function hasNewPrLink(existing: DeliveryLink[], incoming: DeliveryLink[]): boolean {
  const existingKeys = new Set(existing.filter((l) => l.kind === 'pr').map(linkKey));
  return incoming.some((l) => l.kind === 'pr' && !existingKeys.has(linkKey(l)));
}

/** Updates status of any matching links (e.g. marking running `lody_session` links `done` on callback). */
export function updateDeliveryLinkStatuses(
  links: DeliveryLink[],
  kind: DeliveryLink['kind'],
  fromStatus: DeliveryLinkStatus,
  toStatus: DeliveryLinkStatus,
  nowIso = new Date().toISOString(),
): DeliveryLink[] {
  return links.map((l) =>
    l.kind === kind && l.status === fromStatus ? { ...l, status: toStatus, updatedAt: nowIso } : l,
  );
}
