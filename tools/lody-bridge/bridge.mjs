#!/usr/bin/env node
/**
 * Orbia <-> Local Lody Bridge
 *
 * Receives Orbia's external-agent `turn.requested` webhooks, immediately returns
 * `202 Accepted`, dispatches the turn to the local Lody CLI (`session create` for
 * the first turn of an Orbia conversation, `session chat` for follow-ups), waits
 * for completion, and POSTs the result back to Orbia's `callbackUrl`.
 *
 * Configuration (environment variables):
 *   HOST                 Bind address (default: 0.0.0.0)
 *   PORT                 Listen port (default: 4920)
 *   LODY_BIN             Path to Electron/Lody Helper binary (auto-detected on macOS)
 *   LODY_CLI             Path to Lody CLI entry JS (auto-detected on macOS)
 *   LODY_DEFAULT_REPO    Optional default GitHub repo (`owner/repo`)
 *   LODY_DEFAULT_PROJECT Optional default local project id/name/path
 *   LODY_DEFAULT_AGENT   Optional default Lody agent config id/name
 *   LODY_DEFAULT_ROLE    Optional default Lody agent role id/name
 *   LODY_TIMEOUT_SECONDS Per-turn wait timeout in seconds (default: 1800)
 *   BRIDGE_STATE_DIR     Directory for persisted session map (default: ~/.orbia-lody-bridge)
 *   BRIDGE_SECRET        Optional shared secret (checked against `?secret=` or `X-Bridge-Secret`)
 *
 * Per-agent overrides can also be passed as query params on the External Endpoint URL:
 *   http://<host>:4920/orbia-turn?repo=owner/repo&branch=main&agentRole=Coder
 *   http://<host>:4920/orbia-turn?localProject=/path/to/repo&worktree=true
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.PORT || 4920);
const TIMEOUT_SECONDS = Math.max(60, Number(process.env.LODY_TIMEOUT_SECONDS || 1800));
const STATE_DIR = process.env.BRIDGE_STATE_DIR || path.join(os.homedir(), '.orbia-lody-bridge');
const STATE_FILE = path.join(STATE_DIR, 'sessions.json');
const BRIDGE_SECRET = (process.env.BRIDGE_SECRET || '').trim();

const DEFAULT_MAC_LODY_BIN =
  '/Applications/Lody.app/Contents/Frameworks/Lody Helper.app/Contents/MacOS/Lody Helper';
const DEFAULT_MAC_LODY_CLI =
  '/Applications/Lody.app/Contents/Resources/app.asar.unpacked/resources/cli/index.js';

const LODY_BIN = process.env.LODY_BIN || DEFAULT_MAC_LODY_BIN;
const LODY_CLI = process.env.LODY_CLI || DEFAULT_MAC_LODY_CLI;

/** @type {Map<string, string>} orbiaConversationId -> lodySessionId */
const sessionMap = new Map();
/** @type {Map<string, Promise<void>>} per-conversation sequential queue */
const conversationQueues = new Map();

function log(level, message, extra) {
  const ts = new Date().toISOString();
  const suffix = extra ? ` ${JSON.stringify(extra)}` : '';
  console.log(`[${ts}] [${level}] ${message}${suffix}`);
}

function loadSessionMap() {
  try {
    const raw = fs.readFileSync(STATE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'string' && v.trim()) sessionMap.set(k, v);
      }
    }
    log('info', 'Loaded persisted session map', { count: sessionMap.size });
  } catch {
    // First run or missing state file.
  }
}

function saveSessionMap() {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const obj = Object.fromEntries(sessionMap.entries());
    fs.writeFileSync(STATE_FILE, JSON.stringify(obj, null, 2), 'utf8');
  } catch (err) {
    log('warn', 'Failed to persist session map', { error: String(err) });
  }
}

/** Runs the Lody CLI with optional stdin and captures stdout/stderr. */
function runLodyCli(args, stdinText = '') {
  return new Promise((resolve, reject) => {
    const child = spawn(LODY_BIN, [LODY_CLI, ...args], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });

    if (stdinText) {
      child.stdin.write(stdinText);
    }
    child.stdin.end();
  });
}

function tryParseJson(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Fallback: parse the last JSON object line in case debug logs preceded it.
    const lines = trimmed.split('\n').reverse();
    for (const line of lines) {
      const candidate = line.trim();
      if (!candidate.startsWith('{')) continue;
      try {
        return JSON.parse(candidate);
      } catch {
        // continue
      }
    }
    return null;
  }
}

function extractTextFromContent(content) {
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    const parts = [];
    for (const part of content) {
      if (typeof part === 'string') parts.push(part);
      else if (part && typeof part === 'object') {
        if (typeof part.text === 'string') parts.push(part.text);
        else if (typeof part.content === 'string') parts.push(part.content);
      }
    }
    return parts.join('\n').trim();
  }
  if (content && typeof content === 'object') {
    if (typeof content.text === 'string') return content.text.trim();
    if (typeof content.message === 'string') return content.message.trim();
  }
  return '';
}

function extractReplyFromPayload(json) {
  if (!json || typeof json !== 'object') return '';
  for (const key of ['reply', 'finalText', 'assistantText', 'summary', 'output', 'response', 'text']) {
    const text = extractTextFromContent(json[key]);
    if (text) return text;
  }
  if (json.turn && typeof json.turn === 'object') {
    const text = extractReplyFromPayload(json.turn);
    if (text) return text;
  }
  if (json.result && typeof json.result === 'object') {
    const text = extractReplyFromPayload(json.result);
    if (text) return text;
  }
  const items = Array.isArray(json.items)
    ? json.items
    : Array.isArray(json.messages)
      ? json.messages
      : Array.isArray(json.history)
        ? json.history
        : null;
  if (items) {
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i];
      if (!item || typeof item !== 'object') continue;
      const role = String(item.role || item.author?.kind || item.type || '').toLowerCase();
      if (role.includes('assistant') || role.includes('agent') || role.includes('model')) {
        const text = extractTextFromContent(item.content ?? item.text ?? item.blocks);
        if (text) return text;
      }
    }
  }
  return '';
}

function extractSessionId(json) {
  if (!json || typeof json !== 'object') return null;
  for (const key of ['sessionId', 'conversationId', 'id']) {
    if (typeof json[key] === 'string' && json[key].trim()) return json[key].trim();
  }
  if (json.session && typeof json.session === 'object') {
    return extractSessionId(json.session);
  }
  return null;
}

function buildPrompt(payload, isFirstTurn) {
  const parts = [];
  if (isFirstTurn) {
    parts.push(`[Dispatched from Orbia]`);
    if (payload.space) parts.push(`Space: ${payload.space}`);
    if (payload.agentName) parts.push(`Agent: ${payload.agentName}`);
    if (payload.instructions && String(payload.instructions).trim()) {
      parts.push(`\n## Agent Instructions\n${String(payload.instructions).trim()}`);
    }
    if (payload.memory && String(payload.memory).trim()) {
      parts.push(`\n## Agent Memory\n${String(payload.memory).trim()}`);
    }
    if (Array.isArray(payload.linkedPageIds) && payload.linkedPageIds.length > 0) {
      parts.push(`\nLinked Orbia page IDs: ${payload.linkedPageIds.join(', ')}`);
    }
    parts.push(`\n## Task / Message\n${payload.message}`);
  } else {
    parts.push(payload.message);
  }
  return parts.join('\n');
}

async function postOrbiaCallback(callbackUrl, callbackToken, body) {
  const resp = await fetch(callbackUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${callbackToken}`,
    },
    body: JSON.stringify(body),
  });
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`Orbia callback failed (HTTP ${resp.status}): ${errText.slice(0, 300)}`);
  }
}

async function processTurn(payload, query) {
  const conversationId = String(payload.conversationId || '');
  const callbackUrl = String(payload.callbackUrl || '');
  const callbackToken = String(payload.callbackToken || '');

  if (!conversationId || !callbackUrl || !callbackToken) {
    log('warn', 'Missing required fields in turn.requested payload', { conversationId });
    return;
  }

  const existingSessionId = sessionMap.get(conversationId) || null;
  const prompt = buildPrompt(payload, !existingSessionId);

  const args = [];
  if (existingSessionId) {
    args.push('session', 'chat', existingSessionId, '--json', '--wait', '--timeout', String(TIMEOUT_SECONDS), '--prompt-file', '-');
  } else {
    args.push('session', 'create', '--json', '--wait', '--timeout', String(TIMEOUT_SECONDS), '--prompt-file', '-');
    const title = String(payload.message || 'Orbia Task').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (title) args.push('--title', title);

    const repo = query.get('repo') || process.env.LODY_DEFAULT_REPO || '';
    const localProject = query.get('localProject') || process.env.LODY_DEFAULT_PROJECT || '';
    const branch = query.get('branch') || '';
    const worktree = query.get('worktree') === 'true';
    const agent = query.get('agent') || process.env.LODY_DEFAULT_AGENT || '';
    const agentRole = query.get('agentRole') || process.env.LODY_DEFAULT_ROLE || '';
    const workspace = query.get('workspace') || '';

    if (workspace) args.push('--workspace', workspace);
    if (agentRole) args.push('--agent-role', agentRole);
    else if (agent) args.push('--agent', agent);
    if (repo) args.push('--repo', repo);
    else if (localProject) args.push('--local-project', localProject);
    if (branch) args.push('--branch', branch);
    if (worktree && localProject) args.push('--worktree');
  }

  log('info', 'Dispatching turn to Lody CLI', {
    conversationId,
    mode: existingSessionId ? 'chat' : 'create',
    existingSessionId,
  });

  try {
    const res = await runLodyCli(args, prompt);
    const parsed = tryParseJson(res.stdout);
    const lodySessionId = extractSessionId(parsed) || existingSessionId;

    if (lodySessionId && lodySessionId !== existingSessionId) {
      sessionMap.set(conversationId, lodySessionId);
      saveSessionMap();
    }

    if (res.code !== 0) {
      const detail = (res.stderr || res.stdout || `exit code ${res.code}`).trim().slice(0, 1200);
      log('error', 'Lody CLI returned non-zero exit', { conversationId, code: res.code, detail });
      await postOrbiaCallback(callbackUrl, callbackToken, {
        reply: `Lody execution failed (exit ${res.code}):\n\n\`\`\`\n${detail}\n\`\`\``,
        deskStatus: 'needs_you',
      });
      return;
    }

    let reply = extractReplyFromPayload(parsed);

    // If `session create/chat --json --wait` returned metadata without assistant text, fetch latest history.
    if (!reply && lodySessionId) {
      const hist = await runLodyCli(['session', 'history', lodySessionId, '--json']);
      const histJson = tryParseJson(hist.stdout);
      reply = extractReplyFromPayload(histJson);
    }

    if (!reply) {
      reply = lodySessionId
        ? `Lody session \`${lodySessionId}\` completed the turn.`
        : 'Lody completed the turn.';
    }

    await postOrbiaCallback(callbackUrl, callbackToken, {
      reply,
      deskStatus: 'needs_you',
    });
    log('info', 'Delivered Lody reply back to Orbia', { conversationId, lodySessionId, replyChars: reply.length });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log('error', 'Bridge turn failed', { conversationId, error: message });
    try {
      await postOrbiaCallback(callbackUrl, callbackToken, {
        reply: `Lody bridge error: ${message}`,
        deskStatus: 'needs_you',
      });
    } catch (cbErr) {
      log('error', 'Failed to send error callback to Orbia', { error: String(cbErr) });
    }
  }
}

function enqueueConversationTurn(conversationId, task) {
  const prev = conversationQueues.get(conversationId) || Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(task)
    .finally(() => {
      if (conversationQueues.get(conversationId) === next) {
        conversationQueues.delete(conversationId);
      }
    });
  conversationQueues.set(conversationId, next);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

loadSessionMap();

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

  if (req.method === 'GET' && url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        ok: true,
        lodyBinExists: fs.existsSync(LODY_BIN),
        lodyCliExists: fs.existsSync(LODY_CLI),
        mappedConversations: sessionMap.size,
      }),
    );
    return;
  }

  if (req.method === 'POST' && (url.pathname === '/orbia-turn' || url.pathname === '/')) {
    if (BRIDGE_SECRET) {
      const provided = req.headers['x-bridge-secret'] || url.searchParams.get('secret') || '';
      if (provided !== BRIDGE_SECRET) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }
    }

    let payload;
    try {
      payload = await readJsonBody(req);
    } catch (err) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: `Invalid JSON: ${String(err)}` }));
      return;
    }

    const conversationId = String(payload.conversationId || '');
    if (!conversationId || !payload.callbackUrl || !payload.callbackToken) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Missing conversationId, callbackUrl, or callbackToken' }));
      return;
    }

    // Respond 202 Accepted immediately so Orbia keeps the Task in `running`.
    res.writeHead(202, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'accepted', conversationId }));

    enqueueConversationTurn(conversationId, () => processTurn(payload, url.searchParams));
    return;
  }

  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found' }));
});

server.listen(PORT, HOST, () => {
  log('info', 'Orbia <-> Lody bridge listening', {
    host: HOST,
    port: PORT,
    lodyBinExists: fs.existsSync(LODY_BIN),
    lodyCliExists: fs.existsSync(LODY_CLI),
  });
});
