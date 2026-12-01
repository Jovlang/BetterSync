import {test} from 'node:test';
import assert from 'node:assert/strict';
import {CHUNK_BYTES} from '../src/encrypted-protocol';
import {device, fixture, settle} from './schema5-helpers';

test('a newer revision during staging is not installed or checkpointed until normal replay', async () => {
  const server = await fixture();
  const writer = await device(await server.remote());
  const reader = await device(await server.remote());
  const observer = await device(await server.remote());
  const clients = [writer, reader, observer];
  const path = 'part.bin';
  const bytes = (value:number) => new Uint8Array(4 * CHUNK_BYTES + 1).fill(value);
  async function publish(value:number) {
    await writer.host.seed(path, bytes(value));
    await writer.engine.changed(path);
    await settle(writer);
  }
  try {
    for (const client of clients) await client.engine.start();
    await publish(1);
    await settle(reader, observer);
    await reader.host.seed(path, bytes(9));
    await reader.engine.changed(path);

    // Publish r2 after the ordinary poll so the reader discovers it during its push.
    const upload = reader.remote.uploadLocal.bind(reader.remote);
    reader.remote.uploadLocal = async (name, base) => {
      reader.remote.uploadLocal = upload;
      await publish(2);
      return upload(name, base);
    };
    // Publish r3 during r2 staging, after the ordinary feed poll.
    const stage = reader.host.vault.staging;
    const append = stage.append.bind(stage);
    stage.append = async (id, chunk) => {
      stage.append = append;
      await append(id, chunk);
      await publish(3);
    };
    let polls=0;
    const getChanges=reader.remote.getChanges.bind(reader.remote);
    reader.remote.getChanges=async since=>{polls++;return getChanges(since);};
    const checkpoint=reader.disk.lastSequence;
    await reader.engine.tick();
    assert.equal(polls,1,'the transfer must not poll the changes feed');
    const latest = await writer.remote.getDocument(path);
    assert.ok(latest && latest._rev?.startsWith('3-'));
    assert.equal(reader.disk.lastSequence,checkpoint);
    assert.match(reader.disk.incoming[path]?.doc._rev??'',/^2-/);
    assert.equal(reader.disk.incoming[path]?.staged?.complete,true);
    assert.deepEqual(new Uint8Array(await reader.host.vault.read(path) as ArrayBuffer), bytes(9));

    await reader.restart();
    await settle(...clients);
    for (const client of clients) {
      assert.equal(client.disk.files[path]?.rev, latest._rev);
      assert.equal(client.disk.incoming[path], undefined);
      assert.deepEqual(new Uint8Array(await client.host.vault.read(path) as ArrayBuffer), bytes(3));
      const conflicts = (await client.host.vault.listFiles()).filter(name => name.includes('.sync-conflict-'));
      assert.equal(conflicts.length, 1);
      assert.deepEqual(new Uint8Array(await client.host.vault.read(conflicts[0]!) as ArrayBuffer), bytes(9));
    }
  } finally {
    for (const client of clients) await client.close();
  }
});

test('upgrading replays a skipped revision once and preserves a subsequent offline edit', async () => {
  const server = await fixture();
  const writer = await device(await server.remote());
  const reader = await device(await server.remote());
  const path = 'score.md';
  try {
    await writer.engine.start();
    await reader.engine.start();
    const quiet = 'unchanged-on-reader.md';
    await writer.host.seed(quiet, new TextEncoder().encode('old'));
    await writer.host.seed(path, new TextEncoder().encode('old'));
    await settle(writer, reader);
    await writer.host.seed(quiet, new TextEncoder().encode('new'));
    await writer.host.seed(path, new TextEncoder().encode('latest remote'));
    await settle(writer);
    const latest = await writer.remote.getDocument(path);
    // Old installation: cursor past the live revision, stale baseline, empty journal.
    reader.disk.lastSequence = server.wire.seq;
    delete reader.disk.feedCheckpointVersion;
    await reader.host.seed(path, new TextEncoder().encode('my offline edit'));
    const polls: (number | string)[] = [];
    const getChanges = reader.remote.getChanges.bind(reader.remote);
    reader.remote.getChanges = async since => {
      polls.push(since);
      return getChanges(since);
    };
    server.wire.offline = true;
    await reader.restart();
    server.wire.offline = false;
    await settle(reader, writer);
    assert.equal(polls[0], 0, 'upgrade replays the feed before pushing local edits');
    assert.equal(await reader.host.vault.read(quiet), 'new');
    assert.equal(await reader.host.vault.read(path), 'latest remote');
    assert.equal(reader.disk.files[path]?.rev, latest?._rev);
    const conflicts = (await reader.host.vault.listFiles()).filter(name => name.includes('.sync-conflict-'));
    assert.equal(conflicts.length, 1);
    assert.equal(await reader.host.vault.read(conflicts[0]!), 'my offline edit');
    polls.length = 0;
    await reader.restart();
    assert.ok(polls.length > 0);
    assert.ok(polls.every(since => since !== 0), 'ordinary restarts keep their existing cursor');
  } finally {
    await writer.close();
    await reader.close();
  }
});
