import * as http from 'node:http';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as assistantStore from '../assistant/store.js';
import {
  dispatchExternalAgentTurn,
  issueCallbackToken,
  registerExternalAgentCallbackRoute,
  verifyCallbackToken,
} from './externalRuntime.js';

const servers: http.Server[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (servers.length > 0) {
    const s = servers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

async function startMockExternalAgent(
  handler: (body: Record<string, unknown>, res: http.ServerResponse) => void,
): Promise<string> {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      handler(body, res);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  return `http://127.0.0.1:${addr.port}/agent`;
}

describe('External Agent Dispatch + Callback protocol', () => {
  it('verifies stateless HMAC callback tokens and rejects tampered or expired tokens', () => {
    const token = issueCallbackToken({
      conversationId: 'conv-stateless',
      userId: 'u1',
      agentId: 'x-growth',
      space: 'orbia',
    });
    const verified = verifyCallbackToken(token);
    expect(verified).toMatchObject({
      conversationId: 'conv-stateless',
      userId: 'u1',
      agentId: 'x-growth',
      space: 'orbia',
    });

    // Tampered signature must fail
    const tampered = `${token.slice(0, -1)}${token.endsWith('a') ? 'b' : 'a'}`;
    expect(verifyCallbackToken(tampered)).toBeNull();

    // Expired token must fail
    const expired = issueCallbackToken(
      { conversationId: 'conv-exp', userId: 'u1', agentId: 'x-growth', space: null },
      -1000,
    );
    expect(verifyCallbackToken(expired)).toBeNull();
  });

  it('supports sync 200 OK fast-path with reply and ActionGate', async () => {
    const insertMessage = vi.spyOn(assistantStore, 'insertMessage').mockResolvedValue({
      id: 'm1',
      conversationId: 'conv-1',
      role: 'assistant',
      content: 'ok',
      speakerAgentId: 'x-growth',
      createdAt: new Date(),
    });
    const setStatus = vi.spyOn(assistantStore, 'setConversationDeskStatus').mockResolvedValue(undefined);
    const insertGate = vi.spyOn(assistantStore, 'insertActionGate').mockResolvedValue({
      id: 'gate-1',
      conversationId: 'conv-1',
      agentId: 'x-growth',
      title: 'Approve tweet',
      summary: 'Draft ready',
      pageId: null,
      actions: [{ id: 'post', label: 'Post now', style: 'primary' }],
      status: 'pending',
      chosenActionId: null,
      resolutionNote: null,
      webhookResult: null,
      createdAt: new Date().toISOString(),
      resolvedAt: null,
    });

    const endpoint = await startMockExternalAgent((body, res) => {
      expect(body.event).toBe('turn.requested');
      expect(body.agentId).toBe('x-growth');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          reply: 'Drafted today tweet.',
          actionGate: {
            title: 'Approve tweet',
            summary: 'Draft ready',
            actions: [{ id: 'post', label: 'Post now', style: 'primary' }],
          },
        }),
      );
    });

    const res = await dispatchExternalAgentTurn({
      user: { id: 'u1', email: 'a@example.com', name: 'Alice', isAdmin: true, createdAt: '' },
      conversation: {
        id: 'conv-1',
        userId: 'u1',
        title: 'Daily Tweet',
        cursorAgentId: 'a',
        model: 'auto',
        spaceSlug: 'orbia',
        kind: 'session',
        deskStatus: 'running',
        linkedPageIds: [],
        deliveryLinks: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      agent: {
        id: 'x-growth',
        name: 'X Growth',
        role: 'Social',
        color: '#2563eb',
        description: '',
        scope: 'global',
        spaces: [],
        runtime: 'external',
        externalEndpoint: endpoint,
        instructions: 'Write crisp tweets',
        memory: '# Memory',
        updatedAt: new Date().toISOString(),
      },
      message: 'Draft today tweet',
      space: 'orbia',
      pageId: null,
      callbackBaseUrl: 'http://127.0.0.1:4880',
    });

    expect(res.async).toBe(false);
    expect(insertMessage).toHaveBeenCalledWith('conv-1', 'assistant', 'Drafted today tweet.', 'x-growth');
    expect(insertGate).toHaveBeenCalledWith(expect.objectContaining({ title: 'Approve tweet', agentId: 'x-growth' }));
    expect(setStatus).toHaveBeenLastCalledWith('conv-1', 'needs_you');
  });

  it('supports async 202 Accepted dispatch + Bearer-authenticated callback into Orbia', async () => {
    const insertMessage = vi.spyOn(assistantStore, 'insertMessage').mockResolvedValue({
      id: 'm2',
      conversationId: 'conv-2',
      role: 'assistant',
      content: 'ok',
      speakerAgentId: 'x-growth',
      createdAt: new Date(),
    });
    const setStatus = vi.spyOn(assistantStore, 'setConversationDeskStatus').mockResolvedValue(undefined);
    const insertGate = vi.spyOn(assistantStore, 'insertActionGate').mockResolvedValue({
      id: 'gate-2',
      conversationId: 'conv-2',
      agentId: 'x-growth',
      title: 'Async tweet ready',
      summary: 'Ready to ship',
      pageId: null,
      actions: [{ id: 'approve', label: 'Approve', style: 'primary' }],
      status: 'pending',
      chosenActionId: null,
      resolutionNote: null,
      webhookResult: null,
      createdAt: new Date().toISOString(),
      resolvedAt: null,
    });

    // Spin up a real Fastify instance hosting POST /api/agents/external/callback
    const app = Fastify();
    registerExternalAgentCallbackRoute(app);
    const cbAddress = await app.listen({ port: 0, host: '127.0.0.1' });

    try {
      let callbackDone!: () => void;
      const callbackPromise = new Promise<void>((resolve) => (callbackDone = resolve));

      const endpoint = await startMockExternalAgent((body, res) => {
        res.writeHead(202, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ accepted: true }));
        // Simulate async work completing 25ms later and calling back into Orbia
        setTimeout(() => {
          void fetch(String(body.callbackUrl), {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${String(body.callbackToken)}`,
            },
            body: JSON.stringify({
              reply: 'Async draft finished.',
              actionGate: {
                title: 'Async tweet ready',
                summary: 'Ready to ship',
                actions: [{ id: 'approve', label: 'Approve', style: 'primary' }],
              },
            }),
          }).finally(callbackDone);
        }, 25);
      });

      const res = await dispatchExternalAgentTurn({
        user: { id: 'u1', email: 'a@example.com', name: 'Alice', isAdmin: true, createdAt: '' },
        conversation: {
          id: 'conv-2',
          userId: 'u1',
          title: 'Async Routine',
          cursorAgentId: 'a',
          model: 'auto',
          spaceSlug: 'orbia',
          kind: 'session',
          deskStatus: 'running',
          linkedPageIds: [],
        deliveryLinks: [],
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        agent: {
          id: 'x-growth',
          name: 'X Growth',
          role: 'Social',
          color: '#2563eb',
          description: '',
          scope: 'global',
          spaces: [],
          runtime: 'external',
          externalEndpoint: endpoint,
          instructions: 'Write crisp tweets',
          memory: '# Memory',
          updatedAt: new Date().toISOString(),
        },
        message: 'Run async task',
        space: 'orbia',
        pageId: null,
        callbackBaseUrl: cbAddress,
      });

      expect(res.async).toBe(true);
      await callbackPromise;

      expect(insertMessage).toHaveBeenCalledWith('conv-2', 'assistant', 'Async draft finished.', 'x-growth');
      expect(insertGate).toHaveBeenCalledWith(expect.objectContaining({ title: 'Async tweet ready' }));
      expect(setStatus).toHaveBeenLastCalledWith('conv-2', 'needs_you');

      // Invalid token must be rejected with 401
      const badResp = await fetch(`${cbAddress}/api/agents/external/callback`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer invalid-token' },
        body: JSON.stringify({ reply: 'hack' }),
      });
      expect(badResp.status).toBe(401);
    } finally {
      await app.close();
    }
  });
});
