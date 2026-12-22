# Orbia ↔ Local Lody Bridge

A lightweight, zero-dependency HTTP bridge that lets an Orbia **External Agent** dispatch tasks directly to your local Lody desktop CLI (`session create` / `session chat`) and stream results back into Orbia's Tasks board via Orbia's stateless callback protocol (`/api/agents/external/callback`).

## How it works

1. In Orbia, create an Agent with **Runtime = External** and set **External Endpoint** to:
   - `http://<your-mac-lan-ip>:4920/orbia-turn`
   - Optional query parameters let you bind different Orbia Agents to different repos, local projects, or Lody Agent Roles using one bridge daemon:
     - `?repo=owner/repo&branch=main`
     - `?localProject=/path/to/repo&worktree=true`
     - `?agentRole=Coder`
2. When you mention or dispatch a task to that Agent in Orbia, the bridge returns `202 Accepted` immediately (so the task card moves to **Running**).
3. The bridge invokes the local Lody CLI (`session create --json --wait` on the first turn, `session chat <sessionId> --json --wait` on follow-ups in the same Orbia Task).
4. When Lody finishes, the bridge POSTs `{ reply, deskStatus: "to_review" }` back to Orbia's `callbackUrl`.

## Running as a persistent macOS LaunchAgent

Copy `bridge.mjs` to `~/.orbia-lody-bridge/bridge.mjs` and install a LaunchAgent at `~/Library/LaunchAgents/com.orbia.lody-bridge.plist` with `RunAtLoad` and `KeepAlive` enabled so it runs independently of any terminal or agent session.

Check health anytime:

```bash
curl http://127.0.0.1:4920/health
```
