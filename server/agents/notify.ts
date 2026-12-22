import { createHmac } from 'node:crypto';
import type { ActionGate } from '../../shared/contracts.js';

export interface NotifyOptions {
  webhookUrl?: string;
  webhookSecret?: string;
  appUrl?: string;
  fetchImpl?: typeof fetch;
}

function isFeishuWebhook(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      (parsed.hostname.endsWith('feishu.cn') || parsed.hostname.endsWith('larksuite.com')) &&
      parsed.pathname.includes('/open-apis/bot/v2/hook/')
    );
  } catch {
    return false;
  }
}

export function buildFeishuSign(timestampSec: string, secret: string): string {
  // Feishu custom bot v2 signature: base64(HMAC-SHA256(key = "${timestamp}\n${secret}", data = ""))
  const stringToSign = `${timestampSec}\n${secret}`;
  return createHmac('sha256', stringToSign).update('').digest('base64');
}

export function buildGenericSignature(rawBody: string, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
}

export function buildNotificationPayload(
  gate: ActionGate,
  opts: { webhookUrl: string; webhookSecret?: string; appUrl?: string; nowSec?: number },
): { body: string; headers: Record<string, string> } {
  const baseUrl = opts.appUrl ? opts.appUrl.replace(/\/+$/, '') : '';
  const deskUrl = baseUrl ? `${baseUrl}/` : null;
  const actionLabels = gate.actions.map((a) => `[${a.label}]`).join('  ');

  if (isFeishuWebhook(opts.webhookUrl)) {
    const lines: string[] = [];
    if (gate.agentId) lines.push(`**Agent:** \`${gate.agentId}\``);
    if (gate.summary.trim()) lines.push(gate.summary.trim());
    if (actionLabels) lines.push(`**Actions:** ${actionLabels}`);

    const elements: unknown[] = [
      {
        tag: 'markdown',
        content: lines.join('\n\n') || 'An agent is waiting for your decision in Tasks.',
      },
    ];

    if (deskUrl) {
      elements.push({
        tag: 'action',
        actions: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: 'Open Orbia Tasks' },
            type: 'primary',
            url: deskUrl,
          },
        ],
      });
    }

    const payload: Record<string, unknown> = {
      msg_type: 'interactive',
      card: {
        header: {
          title: { tag: 'plain_text', content: `Needs You: ${gate.title}` },
          template: 'orange',
        },
        elements,
      },
    };

    if (opts.webhookSecret) {
      const ts = String(opts.nowSec ?? Math.floor(Date.now() / 1000));
      payload.timestamp = ts;
      payload.sign = buildFeishuSign(ts, opts.webhookSecret);
    }

    return {
      body: JSON.stringify(payload),
      headers: { 'Content-Type': 'application/json' },
    };
  }

  const payload = {
    event: 'action_gate.created',
    gate: {
      id: gate.id,
      conversationId: gate.conversationId,
      agentId: gate.agentId,
      title: gate.title,
      summary: gate.summary,
      actions: gate.actions.map((a) => ({ id: a.id, label: a.label, style: a.style ?? 'secondary' })),
      createdAt: gate.createdAt,
    },
    deskUrl,
  };

  const body = JSON.stringify(payload);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Orbia-Event': 'action_gate.created',
  };
  if (opts.webhookSecret) {
    headers['X-Orbia-Signature'] = buildGenericSignature(body, opts.webhookSecret);
  }
  return { body, headers };
}

/**
 * Fire-and-forget external notification when a `Needs You` ActionGate is created.
 * Configured via `ORBIA_NOTIFY_WEBHOOK_URL` (and optional `ORBIA_NOTIFY_WEBHOOK_SECRET`, `APP_URL`).
 */
export async function notifyActionGateCreated(
  gate: ActionGate,
  opts: NotifyOptions = {},
): Promise<boolean> {
  const webhookUrl = (opts.webhookUrl ?? process.env.ORBIA_NOTIFY_WEBHOOK_URL ?? '').trim();
  if (!webhookUrl) return false;

  const webhookSecret = (opts.webhookSecret ?? process.env.ORBIA_NOTIFY_WEBHOOK_SECRET ?? '').trim() || undefined;
  const appUrl = (opts.appUrl ?? process.env.APP_URL ?? process.env.PUBLIC_BASE_URL ?? '').trim() || undefined;
  const fetchImpl = opts.fetchImpl ?? fetch;

  try {
    const { body, headers } = buildNotificationPayload(gate, {
      webhookUrl,
      webhookSecret,
      appUrl,
    });
    const res = await fetchImpl(webhookUrl, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) {
      console.warn(`[notify] webhook returned HTTP ${res.status} for gate ${gate.id}`);
      return false;
    }
    return true;
  } catch (err) {
    console.warn(`[notify] failed to send action gate notification for ${gate.id}:`, err);
    return false;
  }
}
