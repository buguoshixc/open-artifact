/**
 * A doc that another process writes while a server holds it open: `docs/scripts/cli.mjs` opens a store of its own on
 * the folder when it does not find the server, so the doc's files change under the server's store. The pages must hear
 * of it (a frame per changed tab, or a stream when what they hold cannot be patched), and the server's next write must
 * not put the files back.
 */
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { type DiskDoc, type DocState, blocksToMarkdown, docFromDisk, newBlock, parseMarkdown } from '@open-artifact/docs-core';
import type { DocCallAnswer, DocFrame, DocProject, DocSessionResponse, DocTabFrame, DocTabResponse } from '@open-artifact/runtime/doc-api';
import { createTypeServer, type TypeServer, type TypeServerHosting } from '../src/index.ts';
import { DocStore, docDirOf } from '../src/docs/store.ts';

type Json = Record<string, unknown>;

/** Reads SSE frames until `predicate` matches one. */
async function nextEvent(reader: ReadableStreamDefaultReader<Uint8Array>, predicate: (name: string, data: unknown) => boolean, timeoutMs = 4000): Promise<unknown> {
  const decoder = new TextDecoder();
  let buffer = '';
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const chunk = await Promise.race([reader.read(), new Promise<null>((done) => setTimeout(() => done(null), deadline - Date.now()))]);
    if (!chunk || chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    let end;
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const name = /^event: (.*)$/m.exec(frame)?.[1];
      const data = /^data: (.*)$/m.exec(frame)?.[1];
      if (name && data) {
        const parsed = JSON.parse(data) as unknown;
        if (predicate(name, parsed)) return parsed;
      }
    }
  }
  throw new Error('timed out waiting for event');
}

/** The last character of a tab as it is on disk: where a page's insert goes. */
function lastCharOf(disk: DiskDoc): string {
  const doc = docFromDisk(disk);
  for (const block of [...doc.blocks].reverse()) {
    const last = block.inline?.at(-1);
    if (last && 'ch' in last) return last.id;
  }
  throw new Error('the tab holds no text');
}

/** A page's insert of `text` at `at`, its ids from its own session. */
const insertAfter = (at: string, sess: string, next: number, text: string): Json => ({
  op: 'insert',
  target: { kind: 'chars', range: [at, at] },
  ids: { from: `${sess}.${next}`, count: [...text].length },
  with: { as: 'text', from: { kind: 'inline', content: text } },
});

describe('a doc another process writes while the server holds it', () => {
  let dir: string;
  let root: string;
  let server: TypeServer;
  let page: string;
  const secret = 'test-secret';

  /** A store of its own on the server's folder, as the CLI opens one when it finds no server. */
  const outside = (): DocStore => DocStore.open(docDirOf(root));

  /** Adds a tab with `text` in it, from another process; answers its id and the head it left. */
  const outsideAdd = (name: string, text = `${name} paragraph.`): { id: string; head: number } => {
    const store = outside();
    const session = store.cliSession();
    let n = session.next;
    const id = store.addTab(name, parseMarkdown(text, { take: () => `${session.sess}.${n++}` }));
    return { id, head: store.manifest.head };
  };

  /** Writes a paragraph into `tabId` from another process; answers the tab's rev and the doc's head. */
  const outsideWrite = (tabId: string, text: string): { rev: number; head: number } => {
    const store = outside();
    const session = store.cliSession();
    let n = session.next;
    const doc = store.doc(tabId);
    const next: DocState = { rev: doc.rev + 1, blocks: [...doc.blocks, ...parseMarkdown(text, { take: () => `${session.sess}.${n++}` })] };
    store.putDoc(tabId, next, { by: 'agent', user: 'owner', sess: session.sess });
    return { rev: next.rev, head: store.manifest.head };
  };

  const post = async <T>(route: string, body: unknown): Promise<T> => {
    const response = await fetch(new URL(route, page), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(response.ok, true, `${route}: ${response.status} ${await response.clone().text()}`);
    return (await response.json()) as T;
  };
  const session = async (client: string): Promise<DocSessionResponse> => post<DocSessionResponse>('_api/doc/session', { client });
  const events = async (client: string) => {
    const response = await fetch(new URL(`_api/events?client=${client}`, page));
    return response.body!.getReader();
  };

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'open-artifact-docs-rescan-'));
    root = join(dir, 'Plan');
    server = createTypeServer({ assetsDir: join(dir, 'assets'), secret, idleMs: 0, downloadsDir: join(dir, 'downloads') });
    await server.listen();
    page = (await server.open({ root, type: 'docs', title: 'Plan' })).url;
  });

  after(async () => {
    await server.stop();
    await rm(dir, { recursive: true, force: true });
  });

  it('reads again the head and the tab another process wrote', async () => {
    const opened = await session('page-read');
    const tab = opened.project.files[0]!;
    const read = await post<DocTabResponse>('_api/doc/read', { tab: tab.id });
    const wrote = outsideWrite(tab.id, 'Written outside.');
    const after = await session('page-read');
    assert.ok(after.project.head > opened.project.head, 'the head is the disk one');
    assert.equal(after.project.head, wrote.head);
    const now = after.project.files.find((file) => file.id === tab.id)!;
    assert.equal(now.rev, wrote.rev);
    assert.ok(now.rev > read.rev);
  });

  it('sends the new rev of a tab on its stream, within the poll', async () => {
    const tab = (await session('page-frame')).project.files[0]!;
    // Read by the server first: only a tab it holds is a change to tell the pages about.
    await post<DocTabResponse>('_api/doc/read', { tab: tab.id });
    const reader = await events('page-frame');
    await nextEvent(reader, (name, data) => name === 'doc' && (data as DocFrame).kind === 'stream');
    const started = Date.now();
    const wrote = outsideWrite(tab.id, 'Heard outside.');
    const frame = (await nextEvent(reader, (name, data) => name === 'doc' && (data as DocFrame).kind === 'tab' && (data as DocTabFrame).tab === tab.id)) as DocTabFrame;
    const arrived = Date.now() - started;
    assert.equal(frame.rev, wrote.rev);
    assert.equal(frame.by, 'agent');
    assert.ok(arrived < 1500, `the tab frame took ${arrived} ms`);
    await reader.cancel();
  });

  it('keeps a tab another process wrote when the page writes after it', async () => {
    const me = await session('page-keep');
    const tab = me.project.files[0]!;
    const read = await post<DocTabResponse>('_api/doc/read', { tab: tab.id });
    const made = outsideAdd('Outside');
    const answer = await post<DocCallAnswer>('_api/doc/call', {
      client: 'page-keep',
      sess: me.sess,
      member: { verb: 'update', ref: { object: 'node', id: tab.content.id }, payload: { ifRev: read.rev, ops: [insertAfter(lastCharOf(read.doc as unknown as DiskDoc), me.sess!, me.next, ' By the page.')] } },
    });
    assert.equal(answer.verdict, 'allow', JSON.stringify(answer));
    // The page's write moved the head on from the one the other process left, and kept its tab as it wrote it.
    const disk = outside();
    assert.ok(disk.tabIds().includes(made.id), 'the tab another process added is still listed');
    assert.equal(disk.tab(made.id).name, 'Outside');
    assert.match(blocksToMarkdown(disk.doc(made.id).blocks), /Outside paragraph\./);
    assert.ok(disk.manifest.head > made.head, 'the head went on from the one the other process wrote');
  });

  it('hears a tab another process deleted', async () => {
    const kept = outsideAdd('Kept');
    const gone = outsideAdd('Gone');
    const project = (await session('page-delete')).project;
    assert.ok(project.files.some((file) => file.id === gone.id));
    const reader = await events('page-delete');
    await nextEvent(reader, (name, data) => name === 'doc' && (data as DocFrame).kind === 'stream');
    outside().deleteTab(gone.id, { id: 'owner', name: 'You', agent: true });
    const frame = (await nextEvent(
      reader,
      (name, data) => name === 'doc' && (data as DocFrame).kind === 'project' && !(data as { project: DocProject }).project.files.some((file) => file.id === gone.id),
    )) as DocFrame;
    assert.equal(frame.kind, 'project');
    assert.ok(frame.kind === 'project' && frame.project.files.some((file) => file.id === kept.id));
    await reader.cancel();
  });

  it('keeps the page’s session and its counter when another process writes the sessions file', async () => {
    // Another process read the doc, and its session counters, before the page wrote.
    const stale = outside();
    const cli = stale.cliSession();
    const me = await session('page-sess');
    const tab = me.project.files[0]!;
    const read = await post<DocTabResponse>('_api/doc/read', { tab: tab.id });
    const first = await post<DocCallAnswer>('_api/doc/call', {
      client: 'page-sess',
      sess: me.sess,
      member: { verb: 'update', ref: { object: 'node', id: tab.content.id }, payload: { ifRev: read.rev, ops: [insertAfter(lastCharOf(read.doc as unknown as DiskDoc), me.sess!, me.next, ' One.')] } },
    });
    assert.equal(first.verdict, 'allow', JSON.stringify(first));
    const advanced = (await session('page-sess')).next;
    assert.ok(advanced > me.next);
    // It now writes the sessions file it read: behind on the page's counter, and with a CLI session the server has not seen.
    stale.saveSessions();

    const merged = await session('page-sess');
    assert.equal(merged.sess, me.sess, 'the page keeps the session it wrote with');
    assert.equal(merged.next, advanced, 'its counter did not go back');
    const again = await post<DocCallAnswer>('_api/doc/call', {
      client: 'page-sess',
      sess: me.sess,
      member: { verb: 'update', ref: { object: 'node', id: tab.content.id }, payload: { ops: [insertAfter(lastCharOf((await post<DocTabResponse>('_api/doc/read', { tab: tab.id })).doc as unknown as DiskDoc), me.sess!, advanced, ' Two.')] } },
    });
    assert.equal(again.verdict, 'allow', JSON.stringify(again));
    // The write saved the sessions: the other process's CLI session is still there with the page's.
    const saved = JSON.parse(await readFile(join(root, 'doc', '.sessions.json'), 'utf8')) as { sessions: Record<string, { next: number }> };
    assert.ok(saved.sessions[cli.sess], 'the CLI session is kept');
    assert.ok((saved.sessions[me.sess!]?.next ?? 0) >= advanced, 'the page’s counter is not written back');
  });

  it('sends a stream when another doc takes the folder', async () => {
    const reader = await events('page-replaced');
    await nextEvent(reader, (name, data) => name === 'doc' && (data as DocFrame).kind === 'stream');
    const other = docDirOf(join(dir, 'Other'));
    DocStore.create(other, 'Other', (_store, wrote) => [{ name: 'Only tab', blocks: [newBlock('paragraph', `${wrote.sess}.${wrote.next++}`)] }]);
    await rm(join(root, 'doc'), { recursive: true, force: true });
    await cp(other, join(root, 'doc'), { recursive: true });
    const frame = await nextEvent(reader, (name, data) => name === 'doc' && (data as DocFrame).kind === 'stream');
    assert.equal((frame as DocFrame).kind, 'stream');
    assert.equal((await session('page-replaced')).project.name, 'Other', 'the pages read the doc that is there now');
    await reader.cancel();
  });
});

describe('a doc another process writes while the server watches its folder', () => {
  let dir: string;
  let root: string;
  let server: TypeServer;
  let front: Server;
  let base: string;
  const id = 'art_plan';  /** The page's path token: the host resolves it to the owner (a test signs nothing). */
  const token = 'v1.owner-art_plan';

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'open-artifact-docs-watch-'));
    root = join(dir, 'Plan');
    // The host's own listener first: the page base is one of its settings, and the server reads it as it starts.
    front = createServer((req, res) => server.handle(req, res));
    await new Promise<void>((done) => front.listen(0, '127.0.0.1', () => done()));
    base = `http://127.0.0.1:${(front.address() as AddressInfo).port}/`;
    // `watch: 'events'`: a host whose file system reports every write, so the doc's folder is watched and no timer
    // runs to notice one (the same seam a Cloudflare room uses).
    const hosting: TypeServerHosting = {
      hostAllowed: () => true,
      resolve: async () => ({ id, root, title: 'Plan', viewer: { id: 'user:ada', name: 'Ada', role: 'owner' } }),
      artifactOfHost: () => id,
      pageBase: () => base,
      shellUrl: () => `${base}shell/${id}`,
      ownerName: () => 'Ada',
      watch: 'events',
    };
    server = createTypeServer({ assetsDir: join(dir, 'assets'), secret: 'test-secret', idleMs: 0, downloadsDir: join(dir, 'downloads'), hosting });
    await server.open({ root, type: 'docs', title: 'Plan' });
  });

  after(async () => {
    await new Promise<void>((done) => front.close(() => done()));
    await server.stop();
    await rm(dir, { recursive: true, force: true });
  });

  const at = (route: string): URL => new URL(`docs/${token}/${route}`, base);
  const post = async <T>(route: string, body: unknown): Promise<T> => {
    const response = await fetch(at(route), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(response.ok, true, `${route}: ${response.status} ${await response.clone().text()}`);
    return (await response.json()) as T;
  };

  it('sends a tab’s new rev from its watch, without waiting for a poll', async () => {
    const opened = await post<DocSessionResponse>('_api/doc/session', { client: 'page-watch' });
    const tab = opened.project.files[0]!;
    await post<DocTabResponse>('_api/doc/read', { tab: tab.id });
    const reader = (await fetch(at('_api/events?client=page-watch'))).body!.getReader();
    await nextEvent(reader, (name, data) => name === 'doc' && (data as DocFrame).kind === 'stream');
    const store = DocStore.open(docDirOf(root));
    const wrote = store.cliSession();
    let n = wrote.next;
    const doc = store.doc(tab.id);
    const next: DocState = { rev: doc.rev + 1, blocks: [...doc.blocks, ...parseMarkdown('Watched outside.', { take: () => `${wrote.sess}.${n++}` })] };
    const started = Date.now();
    store.putDoc(tab.id, next, { by: 'agent', user: 'owner', sess: wrote.sess });
    const frame = (await nextEvent(reader, (name, data) => name === 'doc' && (data as DocFrame).kind === 'tab' && (data as DocTabFrame).tab === tab.id)) as DocTabFrame;
    const arrived = Date.now() - started;
    assert.equal(frame.rev, next.rev);
    // Well under the second a poll would take: the watch is what read the files.
    assert.ok(arrived < 500, `the tab frame took ${arrived} ms`);
    await reader.cancel();
  });
});

describe('a doc store reads another writer’s files', () => {
  let dir: string;
  let root: string;
  let store: DocStore;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'open-artifact-docs-sync-'));
    root = docDirOf(join(dir, 'Doc'));
    DocStore.create(root, 'Doc', (_store, session) => [{ name: 'Tab 1', blocks: parseMarkdown('First.', { take: () => `${session.sess}.${session.next++}` }) }]);
    store = DocStore.open(root);
  });

  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('reads a write of another process once, and says nothing more of it', () => {
    const tab = store.tabIds()[0]!;
    const held = store.doc(tab);
    const other = DocStore.open(root);
    const wrote = other.cliSession();
    let n = wrote.next;
    other.putDoc(tab, { rev: held.rev + 1, blocks: [...held.blocks, ...parseMarkdown('Added elsewhere.', { take: () => `${wrote.sess}.${n++}` })] }, { by: 'agent', user: 'owner', sess: wrote.sess });
    const sync = store.syncFromDisk();
    assert.ok(sync, 'the write is read');
    assert.deepEqual(sync.tabs, [{ id: tab, rev: held.rev + 1, before: held.rev }]);
    assert.equal(sync.replaced, false);
    assert.equal(store.doc(tab).rev, held.rev + 1, 'the tab held is the one on disk now');
    assert.equal(store.syncFromDisk(), null, 'its own reading is not another write: no second frame');
  });

  it('leaves the files alone under an open transaction', () => {
    const tab = store.tabIds()[0]!;
    store.doc(tab);
    store.begin();
    const other = DocStore.open(root);
    const wrote = other.cliSession();
    const held = other.doc(tab);
    let n = wrote.next;
    other.putDoc(tab, { rev: held.rev + 1, blocks: [...held.blocks, ...parseMarkdown('Under the transaction.', { take: () => `${wrote.sess}.${n++}` })] }, { by: 'agent', user: 'owner', sess: wrote.sess });
    assert.equal(store.syncFromDisk(), null, 'a transaction’s change is not on disk yet');
    store.commit();
    const sync = store.syncFromDisk();
    assert.ok(sync && sync.tabs.length === 1, 'after the commit, the other process’s write is read');
    assert.equal(sync.tabs[0]!.id, tab);
  });

  it('does not read back its own writes', () => {
    const tab = store.tabIds()[0]!;
    const session = store.cliSession();
    const held = store.doc(tab);
    let n = session.next;
    store.putDoc(tab, { rev: held.rev + 1, blocks: [...held.blocks, ...parseMarkdown('Written here.', { take: () => `${session.sess}.${n++}` })] }, { by: 'agent', user: 'owner', sess: session.sess });
    assert.equal(store.syncFromDisk(), null, 'a tab it wrote itself is not another writer’s');
    const added = store.addTab('Made here', parseMarkdown('A tab.', { take: () => `${session.sess}.${n++}` }));
    assert.equal(store.syncFromDisk(), null, 'nor is a tab it added');
    store.renameTab(added, 'Renamed here');
    assert.equal(store.syncFromDisk(), null, 'nor is the manifest it saved');
    store.mintSession();
    assert.equal(store.syncFromDisk(), null, 'nor are the sessions it saved');
    store.deleteTab(added);
    assert.equal(store.syncFromDisk(), null, 'nor is a tab it deleted');
  });
});
