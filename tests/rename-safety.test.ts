import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {device,fixture,settle} from './schema5-helpers';
import {INLINE_FILE_BYTES} from '../src/encrypted-protocol';

async function setup(t:TestContext,path:string,data:Uint8Array) {
  const f=await fixture();
  const a=await device(await f.remote()),b=await device(await f.remote()),c=await device(await f.remote());
  t.after(async()=>{for(const d of [a,b,c])await d.close();});
  await a.host.seed(path,data);
  for(const d of [a,b,c])await d.engine.start();
  await settle(a,b,c);
  return {a,b,c,wire:f.wire};
}

for(const path of ['note.md','photo.bin'])test(`scan-only rename keeps ${path} until its replacement commits across restart`,async t=>{
  const bytes=new Uint8Array(path.endsWith('.md')?8:INLINE_FILE_BYTES+1).fill(65);
  const {a,b,c,wire}=await setup(t,path,bytes);
  const dest='new-'+path;
  await a.host.adapter.rename(path,dest);
  wire.deny=await a.remote.identity(dest);
  await a.engine.changed(path); // Old path queued first, no rename event.
  await a.engine.tick();
  await a.restart();
  await a.host.seed('other.md',Uint8Array.of(66));
  await settle(a,b,c);
  assert.equal((await a.remote.getDocument(path))?.deleted,false);
  for(const d of [b,c]) {
    assert.deepEqual(new Uint8Array(await d.host.adapter.readBinary(path)),bytes);
    assert.equal(await d.host.vault.read('other.md'),'B');
  }
  wire.deny='';
  await a.engine.retry();await settle(a,b,c);
  for(const d of [a,b,c]) {
    assert.equal(await d.host.vault.read(path),null);
    assert.deepEqual(new Uint8Array(await d.host.adapter.readBinary(dest)),bytes);
    assert.equal(d.status,'Synced');
  }
});

test('offline folder rename follows a second move and edited child across restart',async t=>{
  const {a,b,c,wire}=await setup(t,'old/sub/n.md',Uint8Array.of(65));
  wire.offline=true;
  await a.host.adapter.rename('old','mid');
  await a.engine.renamed('old/','mid/');
  await a.host.adapter.rename('mid','new');
  await a.engine.renamed('mid/','new/');
  await a.host.seed('new/sub/n.md',Uint8Array.of(66));
  await a.restart();
  wire.deny=await a.remote.identity('new/sub/n.md');
  wire.offline=false;
  await settle(a,b,c);
  for(const p of ['old/','old/sub/','old/sub/n.md'])assert.equal((await a.remote.getDocument(p))?.deleted,false);
  for(const d of [b,c])assert.equal(await d.host.vault.read('old/sub/n.md'),'A');
  wire.deny='';
  await settle(a,b,c);
  for(const d of [a,b,c]) {
    assert.equal(await d.host.vault.read('new/sub/n.md'),'B');
    assert.equal(await d.host.vault.read('old/'),null);
    assert.equal(d.status,'Synced');
  }
});

test('a rename arriving during inventory survives a stale scan and a subsequent edit',async t=>{
  const {a,b,c,wire}=await setup(t,'from.md',Uint8Array.of(65));
  const vault=a.host.vault,scan=vault.scanChanges.bind(vault);
  vault.scanChanges=async full=>{
    const changes=await scan(full);
    vault.scanChanges=scan;
    await a.host.adapter.rename('from.md','to.md');
    await a.engine.renamed('from.md','to.md');
    await a.host.seed('to.md',Uint8Array.of(66));
    return changes;
  };
  wire.deny=await a.remote.identity('to.md');
  await a.engine.tick();
  await a.restart();await settle(a,b,c);
  assert.equal(await b.host.vault.read('from.md'),'A');
  await a.host.adapter.rename('to.md','from.md');
  await a.engine.renamed('to.md','from.md');
  await settle(a,b,c);
  for(const d of [a,b,c]) {
    assert.equal(await d.host.vault.read('from.md'),'B');
    assert.equal(d.disk.files['from.md']?.movedTo,undefined);
  }
});

test('lost destination acknowledgement leaves the source live until restart reconciles the commit',async t=>{
  const {a,b,c,wire}=await setup(t,'before.md',Uint8Array.of(65));
  await a.host.adapter.rename('before.md','after.md');
  await a.engine.renamed('before.md','after.md');
  wire.loseManifest=true;
  const before=wire.manifestPuts;
  await a.engine.tick();
  assert.equal(wire.manifestPuts,before+1);
  assert.equal((await a.remote.getDocument('after.md'))?.deleted,false);
  assert.equal((await a.remote.getDocument('before.md'))?.deleted,false);
  await a.restart();await settle(a,b,c);
  assert.equal(wire.manifestPuts,before+2);
  for(const d of [a,b,c])assert.deepEqual(await d.host.vault.listFiles(),['after.md']);
});

test('a destination collision waits for the renamed bytes to sync as a conflict copy',async t=>{
  const {a,b,c,wire}=await setup(t,'old.md',Uint8Array.of(65));
  await a.host.adapter.rename('old.md','new.md');
  await a.engine.renamed('old.md','new.md');
  await b.host.seed('new.md',Uint8Array.of(66));
  await settle(b,c);
  const create=a.host.vault.create.bind(a.host.vault);
  let copy='';
  a.host.vault.create=async(path,...args)=>{
    await create(path,...args);
    if(path.includes('.sync-conflict-')) {
      copy=path;
      wire.deny=await a.remote.identity(path);
    }
  };
  await settle(a,b,c);
  assert.ok(copy);
  assert.equal(await b.host.vault.read('old.md'),'A');
  wire.deny='';
  await settle(a,b,c);
  for(const d of [a,b,c]) {
    assert.equal(await d.host.vault.read('old.md'),null);
    assert.equal(await d.host.vault.read('new.md'),'B');
    assert.equal(await d.host.vault.read(copy),'A');
  }
});
