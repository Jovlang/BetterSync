import assert from 'node:assert/strict';
import {test} from 'node:test';
import {rm} from 'node:fs/promises';
import {join} from 'node:path';
import {fixture,device,settle as settleEncrypted} from './schema5-helpers';
import {Device,MemoryRemote,settle,three} from './helpers';

const file=(i:number)=>`note-${i}.md`;
async function seeded() {
  const clients=await three();
  for(let i=0;i<10;i++)await clients.a.vault.edit(file(i),`original ${i}`);
  await settle(clients.a,clients.b,clients.c);
  return clients;
}

test('nine of ten missing files are held across an offline scan, restart and canceled review',async()=>{
  const {a,b,c,remote}=await seeded();
  remote.offline=true;
  for(let i=0;i<9;i++)a.vault.files.delete(file(i)); // No filesystem events.
  await a.tick();
  assert.equal(a.disk.deletionHold,true);
  await a.restart();
  remote.offline=false;
  const counts:number[]=[];
  a.reviewDeletions=async count=>{counts.push(count);return false;};
  await a.vault.edit('new.md','ordinary upload');
  await b.vault.edit('incoming.md','ordinary download');
  await b.tick();
  await a.engine.retry();
  await settle(a,b,c);
  assert.deepEqual(counts,[9]);
  assert.equal(a.status,'Sync error');
  assert.equal(a.disk.deletionHold,true);
  assert.equal(remote.history.filter(row=>row.doc.deleted).length,0);
  assert.equal(b.vault.files.get(file(0)),'original 0');
  assert.equal(c.vault.files.get(file(8)),'original 8');
  assert.equal(a.vault.files.get('incoming.md'),'ordinary download');
  assert.equal(c.vault.files.get('new.md'),'ordinary upload');
  a.reviewDeletions=async count=>{assert.equal(count,9);return true;};
  await a.engine.retry();
  await settle(a,b,c);
  assert.equal(remote.history.filter(row=>row.doc.deleted).length,9);
  assert.equal(a.disk.deletionHold,undefined);
  for(const device of [a,b,c]) {
    assert.equal(await device.vault.read(file(1)),null);
    assert.equal(await device.vault.read(file(9)),'original 9');
  }
});

test('restoring all missing files releases the hold without sending deletions',async()=>{
  const {a,b,c,remote}=await seeded();
  for(let i=0;i<10;i++)await a.vault.edit(file(i),null);
  await a.tick();
  assert.equal(a.disk.deletionHold,true);
  a.reviewDeletions=async()=>{assert.fail('No confirmation needed after restoring all files');};
  for(let i=0;i<10;i++)await a.vault.edit(file(i),`original ${i}`);
  await a.engine.retry();
  await settle(a,b,c);
  assert.equal(a.disk.deletionHold,undefined);
  assert.ok(remote.history.every(row=>!row.doc.deleted));
});

test('confirmation never authorizes files which disappeared while the dialog was open',async()=>{
  const {a,b,c,remote}=await seeded();
  for(let i=0;i<9;i++)await a.vault.edit(file(i),null);
  a.reviewDeletions=async count=>{
    assert.equal(count,9);
    await a.vault.edit(file(9),null);
    return true;
  };
  await a.engine.retry();
  await settle(a,b,c);
  assert.equal(a.disk.deletionHold,true);
  assert.ok(remote.history.every(row=>!row.doc.deleted));
  a.reviewDeletions=async count=>{assert.equal(count,10);return true;};
  await a.engine.retry();
  await settle(a,b,c);
  assert.equal(remote.history.filter(row=>row.doc.deleted).length,10);
});

test('paths that vanish after inventory cannot export deletions until a new scan',async()=>{
  const {a,b,c,remote}=await seeded();
  await a.vault.edit(file(9),'updated existing file');
  // Queue unchanged known paths in the same outgoing pass as the trigger.
  for(let i=0;i<9;i++) await a.engine.changed(file(i));
  remote.beforePut=async()=>{for(let i=0;i<9;i++)a.vault.files.delete(file(i));};
  await a.tick();
  assert.ok(remote.history.every(row=>!row.doc.deleted));
  await settle(a,b,c);
  assert.equal(a.disk.deletionHold,true);
  assert.ok(remote.history.every(row=>!row.doc.deleted));
});

test('a partial inventory defers even an ordinary deletion and resumes after a complete scan',async()=>{
  const {a,b,c,remote}=await seeded();
  const transient=new Set<string>();
  Object.assign(a.vault,{inventoryErrors:transient});
  transient.add('unreadable');
  await a.vault.edit(file(0),null);
  await a.tick();
  assert.equal(a.disk.deletionHold,undefined);
  assert.equal(remote.docs.get(file(0))?.deleted,false);
  transient.clear();
  await settle(a,b,c);
  assert.equal(remote.docs.get(file(0))?.deleted,true);
});

test('failure to persist the hold cannot publish deletions',async()=>{
  const {a,remote}=await seeded();
  for(let i=0;i<9;i++) await a.vault.edit(file(i),null);
  a.saveFailure=true;
  await a.tick();
  assert.ok(remote.history.every(row=>!row.doc.deleted));
  a.saveFailure=false;
  await a.restart();
  assert.equal(a.disk.deletionHold,true);
  assert.ok(remote.history.every(row=>!row.doc.deleted));
});

test('ordinary deletion in a small vault still syncs without a prompt',async()=>{
  const remote=new MemoryRemote(),a=new Device(remote);
  await a.start();
  await a.vault.edit(file(0),'small');
  await a.tick();
  await a.vault.edit(file(0),null);
  await a.tick();
  assert.equal(remote.docs.get(file(0))?.deleted,true);
});

test('three encrypted clients pause a vanished directory, then publish only the approved tombstones',async()=>{
  const {remote,wire}=await fixture(),a=await device(await remote()),b=await device(await remote()),c=await device(await remote());
  const names=Array.from({length:9},(_,i)=>'missing/'+file(i));
  try {
    for(const path of [...names,file(9)])await a.host.seed(path,new TextEncoder().encode('data'));
    for(const d of [a,b,c])await d.engine.start();
    await settleEncrypted(a,b,c);
    const before=wire.manifestPuts;
    await rm(join(a.host.root,'missing'),{recursive:true});
    await a.restart();
    await settleEncrypted(a,b,c);
    assert.equal(a.disk.deletionHold,true);
    assert.equal(wire.manifestPuts,before);
    for(const d of [b,c])assert.equal(await d.host.vault.read(names[0]!),'data');
    a.reviewDeletions(async count=>{assert.equal(count,10);return true;}); // nine files and their directory
    await a.engine.retry();
    await settleEncrypted(a,b,c);
    assert.equal(wire.manifestPuts,before+10);
    assert.equal(a.disk.deletionHold,undefined);
    for(const d of [a,b,c]) {
      assert.equal(await d.host.vault.read(names[0]!),null);
      assert.equal(await d.host.vault.read('missing/'),null);
      assert.equal(await d.host.vault.read(file(9)),'data');
    }
  } finally {await Promise.all([a.close(),b.close(),c.close()]);}
});
