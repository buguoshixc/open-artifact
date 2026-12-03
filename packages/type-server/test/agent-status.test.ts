import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TypeApi } from '@open-artifact/server-sdk';
import { ASKING_MAX_MS, agentStatus, clearAsking, isAsking, markAsking } from '../src/agent.ts';

test("agent status: the daemon's name for the agent, and whether an idle one is woken", async () => {
  const root = await mkdtemp(join(tmpdir(), 'oa-agent-status-'));
  let asked = 0;
  const daemon = {
    presence: async (id: string) => {
      asked++;
      return id === 'art_cursor'
        ? { presence: 'offline', canSend: true, canSendSession: true, busy: false, agentName: 'Cursor', wakesIdle: false }
        : { presence: 'offline', canSend: true, canSendSession: true, busy: false, agentName: 'Codex', wakesIdle: true };
    },
  } as unknown as TypeApi;
  assert.deepEqual(await agentStatus(root, daemon, false, 'art_cursor'), { available: true, busy: false, name: 'Cursor', wakesIdle: false });
  assert.deepEqual(await agentStatus(root, daemon, true, 'art_codex'), { available: true, busy: true, name: 'Codex' });
  await agentStatus(root, daemon, false, 'art_cursor');
  assert.equal(asked, 2, 'kept for a few seconds, not asked on every refresh');

  const failing = { presence: async () => Promise.reject(new Error('down')) } as unknown as TypeApi;
  assert.deepEqual(await agentStatus(root, failing, false, 'art_gone'), { available: true, busy: false, name: 'Agent' });
  assert.deepEqual(await agentStatus(root, null, false), { available: false, busy: false, name: 'Agent' });
});

test('agent status: how many of what waited for the artifact the session took from its inbox', async () => {
  const root = await mkdtemp(join(tmpdir(), 'oa-agent-taken-'));
  const daemon = { presence: async () => ({ presence: 'online', canSend: true, canSendSession: true, busy: false, agentName: 'Codex', taken: 2 }) } as unknown as TypeApi;
  assert.deepEqual(await agentStatus(root, daemon, false), { available: true, busy: false, name: 'Agent' }, 'no artifact id: nothing to count');
  assert.deepEqual(await agentStatus(root, daemon, false, 'art_taken'), { available: true, busy: false, name: 'Codex', taken: 2 });
  const untouched = { presence: async () => ({ presence: 'online', canSend: true, canSendSession: true, busy: false, agentName: 'Codex' }) } as unknown as TypeApi;
  assert.equal((await agentStatus(root, untouched, false, 'art_waits')).taken, undefined, 'left out until something is taken');
});

test('agent status: busy while the owner session runs a turn, before it writes anything', async () => {
  const root = await mkdtemp(join(tmpdir(), 'oa-agent-running-'));
  const presence = (busy: boolean) => ({ presence: busy ? 'online' : 'offline', canSend: true, canSendSession: true, busy, agentName: 'Codex' });
  const daemon = { presence: async (id: string) => presence(id === 'art_running') } as unknown as TypeApi;
  assert.deepEqual(await agentStatus(root, daemon, false, 'art_running'), { available: true, busy: true, name: 'Codex' });
  assert.deepEqual(await agentStatus(root, daemon, false, 'art_resting'), { available: true, busy: false, name: 'Codex' });
  assert.deepEqual(await agentStatus(root, daemon, true, 'art_resting'), { available: true, busy: true, name: 'Codex' }, 'a change a moment ago still counts');
  // No owner session (no daemon, or no id to ask about): only a change makes it busy.
  assert.equal((await agentStatus(root, daemon, false)).busy, false);
  assert.equal((await agentStatus(root, null, true)).busy, true);
});

test('agent status: an agent that asked waits on the person until it changes something, or for 30 minutes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'oa-agent-asking-'));
  assert.deepEqual(await agentStatus(root, null, false), { available: false, busy: false, name: 'Agent' });
  await markAsking(root);
  const askedAt = Date.now();
  assert.deepEqual(await agentStatus(root, null, false, undefined, askedAt - 60_000), { available: true, busy: false, name: 'Agent', waitingForPerson: true });
  assert.equal(await isAsking(root, askedAt + 1_000), true, 'a write already on its way does not end it');
  assert.equal(await isAsking(root, askedAt + 10_000), false, 'a later change does');
  assert.equal(await isAsking(root, 0, askedAt + ASKING_MAX_MS + 1_000), false);
  clearAsking(root);
  assert.equal(await isAsking(root, 0), false);
});
