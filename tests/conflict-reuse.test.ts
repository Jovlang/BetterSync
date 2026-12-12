import {test} from 'node:test';
import assert from 'node:assert/strict';
import {device,fixture,settle} from './schema5-helpers';
import {INLINE_FILE_BYTES} from '../src/encrypted-protocol';

for(const [path,size,removeCopy,removeMain] of [
  ['note.md',12,false,false],
  ['long.md',INLINE_FILE_BYTES+1,true,false],
  ['image.bin',12,true,false],
  ['movie.bin',INLINE_FILE_BYTES+1,false,true],
] as const) test(`repeated offline edit survives a remote conflict-copy ${removeCopy?'deletion':'edit'} for ${path}`,async t=>{
  const f=await fixture();
  const a=await device(await f.remote()),b=await device(await f.remote()),c=await device(await f.remote());
  const clients=[a,b,c];
  t.after(async()=>{for(const d of clients)await d.close();});
  for(const d of clients)await d.engine.start();
  const bytes=(n:number)=>new Uint8Array(size).fill(n);
  await a.host.seed(path,bytes(65));await settle(...clients);
  await a.host.seed(path,bytes(66));await settle(a,c);
  await b.host.seed(path,bytes(67));await settle(...clients);
  const copy=(await a.host.vault.listFiles()).find(p=>p.includes('.sync-conflict-'));
  assert.ok(copy);
  // Deliver the main revision first, while B still has the old matching copy.
  if(removeMain)await a.host.adapter.remove(path);
  else await a.host.seed(path,bytes(68));
  await settle(a,c);
  if(removeCopy)await a.host.adapter.remove(copy);
  else await a.host.seed(copy,bytes(69));
  await settle(a,c);
  await b.host.seed(path,bytes(67));
  await b.restart();await settle(...clients);
  for(const d of clients) {
    const files=await d.host.vault.listFiles();
    const fresh:string[]=files.filter(p=>p!==copy&&p.includes('.sync-conflict-'));
    assert.equal(fresh.length,1);
    assert.deepEqual(new Uint8Array(await d.host.adapter.readBinary(fresh[0]!)),bytes(67));
    assert.equal(files.includes(copy),!removeCopy);
    if(!removeCopy)assert.deepEqual(new Uint8Array(await d.host.adapter.readBinary(copy)),bytes(69));
    assert.equal(files.includes(path),!removeMain);
    if(!removeMain)assert.deepEqual(new Uint8Array(await d.host.adapter.readBinary(path)),bytes(68));
  }
});

test('restart reuses an untracked conflict copy created before a failed main write',async t=>{
  const f=await fixture();
  const a=await device(await f.remote()),b=await device(await f.remote()),c=await device(await f.remote());
  t.after(async()=>{for(const d of [a,b,c])await d.close();});
  for(const d of [a,b,c])await d.engine.start();
  const path='retry.md';
  await a.host.seed(path,Uint8Array.of(65));await settle(a,b,c);
  await a.host.seed(path,Uint8Array.of(66));await settle(a,c);
  await b.host.seed(path,Uint8Array.of(67));
  const vault=b.host.vault,write=vault.compareAndSet;
  vault.compareAndSet=async()=>{b.failSave(()=>true);throw new Error('interrupted');};
  await b.engine.tick();
  const copy=(await vault.listFiles()).find(p=>p.includes('.sync-conflict-'));
  assert.ok(copy);
  assert.ok(b.disk.incoming[path]);
  assert.equal(b.disk.files[copy],undefined);
  vault.compareAndSet=write;b.failSave(undefined);
  await b.restart();await settle(a,b,c);
  for(const d of [a,b,c]) {
    assert.deepEqual((await d.host.vault.listFiles()).filter(p=>p!==path),[copy]);
    assert.equal(await d.host.vault.read(copy),'C');
    assert.equal(await d.host.vault.read(path),'B');
  }
});
