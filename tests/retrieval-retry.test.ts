import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {device,fixture,settle,connection} from './schema5-helpers';
import {EncryptedRemote} from '../src/encrypted-remote';
import {base64url,randomBytes} from '../src/crypto';
import {syncPath} from '../src/paths';
import type {Http} from '../src/couch-client';

async function setup(t:TestContext) {
  const f=await fixture(),id=await f.key.documentId('held.md');
  const fault={mode:'timeout',requests:0};
  const http:Http=async(...args)=>{
    const response=await f.wire.http(...args);
    if(args[0].includes('_bulk_get')) {
      const rows=(response.json as {results:{id:string;docs:unknown[]}[]}).results;
      const row=rows.find(r=>r.id===id);
      if(row) {
        fault.requests++;
        if(fault.mode==='timeout')row.docs=[{error:{error:'timeout',reason:'synthetic-private-reason'}}];
        if(fault.mode==='corrupt') {
          const record=(row.docs[0] as {ok:object}).ok;
          row.docs=[{ok:{...record,metadata:'bad'}}];
        }
      }
    }
    return response;
  };
  const a=await device(await f.remote()),b=await device(await EncryptedRemote.connect(connection,http,f.key,syncPath)),c=await device(await f.remote());
  t.after(async()=>{for(const d of [a,b,c])await d.close();});
  for(const d of [a,b,c])await d.engine.start();
  await a.host.seed('held.md',Uint8Array.of(65));
  await a.host.seed('good.md',Uint8Array.of(66));
  await settle(a,c);
  return {a,b,c,id,fault,wire:f.wire};
}

for(const recovery of ['poll','restart','retry'])test('per-document timeout recovers on '+recovery,async t=>{
  const {b,id,fault,wire}=await setup(t);
  await b.engine.tick();
  assert.equal(await b.host.vault.read('good.md'),'B');
  assert.equal(await b.host.vault.read('held.md'),null);
  assert.equal(b.disk.lastSequence,wire.seq);
  assert.equal(b.disk.pendingFetch?.[id],wire.records.get(id)?._rev);
  assert.equal(b.disk.rejected?.[id],undefined);
  assert.ok(!JSON.stringify([b.disk,b.logs]).includes('synthetic-private-reason'));
  fault.mode='';
  if(recovery==='restart')await b.restart();
  else if(recovery==='retry')await b.engine.retry();
  else await b.engine.tick();
  assert.equal(await b.host.vault.read('held.md'),'A');
  assert.equal(b.disk.rejected?.[id],undefined);
  assert.equal(b.disk.pendingFetch?.[id],undefined);
  assert.equal(b.status,'Synced');
});

test('a newer revision supersedes a timed out fetch and preserves an offline edit',async t=>{
  const {a,b,c,fault}=await setup(t);
  await b.engine.tick();
  await b.host.seed('held.md',Uint8Array.of(67));
  await b.host.seed('other.md',Uint8Array.of(68));
  await b.engine.tick();await settle(a,c);
  assert.equal(await c.host.vault.read('other.md'),'D');
  assert.equal(await c.host.vault.read('held.md'),'A');
  await a.host.seed('held.md',Uint8Array.of(69));await settle(a,c);
  fault.mode='';
  const before=fault.requests;
  await b.engine.retry();await settle(a,b,c);
  assert.equal(fault.requests,before+1);
  for(const d of [a,b,c]) {
    assert.equal(await d.host.vault.read('held.md'),'E');
    const copy=(await d.host.vault.listFiles()).find(p=>p.includes('sync-conflict'));
    assert.ok(copy);assert.equal(await d.host.vault.read(copy),'C');
  }
});

test('Retry revalidates a previously quarantined revision without trusting corrupt metadata',async t=>{
  const {b,id,fault}=await setup(t);
  fault.mode='corrupt';
  await b.engine.tick();await b.engine.tick();
  assert.ok(b.disk.rejected?.[id]);assert.equal(fault.requests,1);
  await b.engine.retry();
  assert.equal(await b.host.vault.read('held.md'),null);
  assert.ok(b.disk.rejected?.[id]);
  fault.mode='';
  await b.engine.retry();
  assert.equal(await b.host.vault.read('held.md'),'A');
  assert.equal(b.disk.rejected?.[id],undefined);
});

test('failed persistence of a lookup leaves the durable feed cursor behind',async t=>{
  const {b,id,fault}=await setup(t);
  const cursor=b.disk.lastSequence;
  b.failSave(state=>!!state.pendingFetch?.[id]);
  await b.engine.tick();
  assert.equal(b.disk.lastSequence,cursor);
  b.failSave(undefined);fault.mode='';
  await b.restart();
  assert.equal(await b.host.vault.read('held.md'),'A');
  assert.equal(await b.host.vault.read('good.md'),'B');
});

test('a tombstone on the next page wins before any retry of the missing revision',async t=>{
  const {a,b,c,id,wire,fault}=await setup(t);
  await b.engine.tick();
  for(let i=0;i<200;i++) {
    const chunk='c5:'+base64url(randomBytes(16));
    wire.history.set(chunk,{id:chunk,seq:++wire.seq,changes:[{rev:'1-test'}]});
  }
  await a.host.adapter.remove('held.md');await settle(a,c);
  fault.mode='';
  await b.engine.tick();
  assert.equal(fault.requests,2);
  assert.equal(b.disk.pendingFetch?.[id],undefined);
  assert.equal(b.disk.files['held.md']?.hash,null);
  assert.equal(b.host.operations.some(op=>op.kind==='create'&&op.path==='held.md'),false);
});

test('repeated lookup errors back off without blocking manual Retry',async t=>{
  const {b,fault}=await setup(t);
  await b.engine.tick();await b.engine.tick();
  assert.equal(fault.requests,2);
  await b.engine.tick();
  assert.equal(fault.requests,2);
  fault.mode='';
  await b.engine.retry();
  assert.equal(await b.host.vault.read('held.md'),'A');
});
