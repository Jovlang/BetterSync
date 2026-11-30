import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdir, readFile, rename, rm, utimes} from 'node:fs/promises';
import {join} from 'node:path';
import {device, fixture, settle} from './schema5-helpers';
import {SyncActivity} from '../src/sync-activity';

const bytes=(text:string)=>new TextEncoder().encode(text);

test('failed subtree stays untouched while independent edits sync both ways, including after restart',async()=>{
  const f=await fixture(),a=await device(await f.remote()),b=await device(await f.remote()),c=await device(await f.remote());
  try {
    for(const client of [a,b,c])await client.engine.start();
    await a.host.seed('Scores/stay.md',bytes('base'));
    await a.host.seed('Scores/edit.md',bytes('base'));
    await settle(a,b,c);
    const original=b.host.adapter.list.bind(b.host.adapter);
    b.host.adapter.list=async path=>{if(path==='Scores')throw Error('unreadable');return original(path);};
    await b.host.seed('Scores/stay.md',bytes('offline edit'));
    await a.host.seed('Scores/edit.md',bytes('remote edit'));
    await a.host.seed('in.md',bytes('incoming'));
    await b.host.seed('out.md',bytes('outgoing'));
    await b.engine.changed('Scores/stay.md');
    await settle(a);
    await b.restart();
    await settle(a,b,c);
    assert.equal(b.status,'Sync error');
    assert.equal(await b.host.vault.read('in.md'),'incoming');
    assert.equal(await c.host.vault.read('out.md'),'outgoing');
    assert.equal(await c.host.vault.read('Scores/stay.md'),'base');
    assert.equal(await readFile(join(b.host.root,'Scores/edit.md'),'utf8'),'base');
    b.host.adapter.list=original;
    await settle(b,a,c);
    assert.equal(b.status,'Synced');
    assert.equal(await b.host.vault.read('Scores/edit.md'),'remote edit');
    assert.equal(await c.host.vault.read('Scores/stay.md'),'offline edit');
  } finally {for(const client of [a,b,c])await client.close();}
});

test('idle cursor writes nothing, advanced cursor retries failed save even on an empty page',async()=>{
  const f=await fixture(),a=await device(await f.remote()),b=await device(await f.remote());
  try {
    await a.engine.start();await b.engine.start();
    // A chunk-only row advances the cursor without creating any logical incoming work.
    const id='c5:'+Buffer.alloc(16,8).toString('base64url');
    f.wire.history.set(id,{id,seq:++f.wire.seq,changes:[{rev:'1-test'}]});
    b.failSave(()=>true);
    await b.engine.tick();assert.notEqual(b.disk.lastSequence,f.wire.seq);
    let saves=0;b.failSave(()=>{saves++;return false;});
    await b.engine.tick();assert.equal(b.disk.lastSequence,f.wire.seq);
    assert.equal(saves,1);
    await b.engine.tick();assert.equal(saves,1);
  } finally {await a.close();await b.close();}
});

test('history-only initial upload can recreate a deleted path without disturbing older clients',async()=>{
  const f=await fixture(),a=await device(await f.remote()),b=await device(await f.remote()),c=await device(await f.remote());
  try {
    await a.host.seed('old.md',bytes('old'));await a.engine.start();await c.engine.start();await settle(a,c);
    await rm(join(a.host.root,'old.md'));await settle(a);
    await b.host.seed('old.md',bytes('new version'));await b.host.seed('new.md',bytes('new path'));
    await b.engine.start();await settle(b,a,c);
    for(const client of [a,b,c]) {
      assert.equal(await client.host.vault.read('old.md'),'new version');
      assert.equal(await client.host.vault.read('new.md'),'new path');
      assert.equal(client.status,'Synced');
    }
    assert.match((await a.remote.getDocument('old.md'))!._rev!,/^3-/);
  } finally {for(const client of [a,b,c])await client.close();}
});

for(const recreate of [true,false])test('nested deleted folders retain private children across restart, recreate='+recreate,async()=>{
  const f=await fixture(),a=await device(await f.remote()),b=await device(await f.remote());
  try {
    await mkdir(join(a.host.root,'Scores','Parts'),{recursive:true});await a.engine.start();await b.engine.start();await settle(a,b);
    const hidden='Scores/Parts/.local';
    await b.host.seed(hidden,bytes('private'));
    await rm(join(a.host.root,'Scores'),{recursive:true});await settle(a,b);
    await b.restart();await settle(b,a);
    assert.equal(b.status,'Synced');assert.equal(await readFile(join(b.host.root,hidden),'utf8'),'private');
    for(const path of ['Scores/','Scores/Parts/'])assert.equal((await a.remote.getDocument(path))?.deleted,true);
    if(recreate)await b.host.seed('Scores/Parts/live.md',bytes('new'));
    else await rm(join(b.host.root,hidden));
    await settle(b,a);await settle(b,a);
    for(const path of ['Scores/','Scores/Parts/']) {
      assert.equal(await b.host.vault.read(path),recreate?'directory':null);
      assert.equal((await a.remote.getDocument(path))?.deleted,!recreate);
    }
    if(recreate)assert.equal(await a.host.vault.read('Scores/Parts/live.md'),'new');
  } finally {await a.close();await b.close();}
});

test('bounded content recheck discovers a missed same-size, same-mtime edit',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const f=await fixture(),a=await device(await f.remote()),b=await device(await f.remote());
  try {
    const stamp=new Date(1000000000);
    for(const name of ['a.md','b.md']) {
      await a.host.seed(name,bytes('v1'));await utimes(join(a.host.root,name),stamp,stamp);
    }
    await a.engine.start();await b.engine.start();await settle(a,b);
    for(const name of ['a.md','b.md']) {
      await a.host.seed(name,bytes('v2'));await utimes(join(a.host.root,name),stamp,stamp);
    }
    await settle(a,b);assert.equal(await b.host.vault.read('a.md'),'v1');
    now+=60001;await settle(a,b);
    assert.equal(await b.host.vault.read('a.md'),'v2');assert.equal(await b.host.vault.read('b.md'),'v1');
    now+=60001;await settle(a,b);assert.equal(await b.host.vault.read('b.md'),'v2');
  } finally {await a.close();await b.close();}
});

test('stage cleanup retries after failure and preserves owned stages, captured originals and other trash',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const f=await fixture(),a=await device(await f.remote());
  try {
    const stage=a.host.vault.staging,owned='a'.repeat(43),orphan='b'.repeat(43);
    await stage.reset(owned);await stage.reset(orphan);
    await a.host.seed('.trash/bettersync/original',bytes('original'));
    await stage.sweep!(new Set([owned,orphan]));
    const remove=stage.remove;stage.remove=async()=>{throw Error('busy');};
    await a.engine.start();
    assert.equal(await stage.size(orphan),0);
    stage.remove=remove;await stage.sweep!(new Set([owned]));
    assert.equal(await stage.size(owned),0);assert.equal(await stage.size(orphan),null);
    await a.engine.tick();
    now+=60001;await a.engine.tick();assert.equal(await stage.size(owned),null);
    assert.equal(await readFile(join(a.host.root,'.trash/bettersync/original'),'utf8'),'original');
  } finally {await a.close();}
});

for(const caseOnly of [true,false])test('competing live paths name the blocker and converge after a source rename, caseOnly='+caseOnly,async()=>{
  const f=await fixture(),activity=new SyncActivity();
  const a=await device(await f.remote()),b=await device(await f.remote()),c=await device(await f.remote(),'.obsidian',e=>activity.accept(e),true);
  try {
    for(const client of [a,b,c])await client.engine.start();
    if(caseOnly)await a.host.seed('Parts',bytes('upper'));else await mkdir(join(a.host.root,'Parts'));
    const path=caseOnly?'parts':'Parts';
    await b.host.seed(path,bytes('independent'));
    await settle(a,b,c);
    assert.equal(c.status,'Sync error');
    assert.match([...activity.failures.values()].map(i=>i.failure).join(' '),/“Parts\/?”.*Rename one item/);
    await rename(join(b.host.root,path),join(b.host.root,'other'));
    await settle(b,a,c);await c.restart();await settle(b,a,c);
    for(const client of [a,b,c]) {
      assert.equal(client.status,'Synced');
      assert.equal(await readFile(join(client.host.root,'other'),'utf8'),'independent');
      if(caseOnly)assert.equal(await readFile(join(client.host.root,'Parts'),'utf8'),'upper');
      else assert.equal(await client.host.vault.read('Parts/'),'directory');
    }
  } finally {for(const client of [a,b,c])await client.close();}
});

test('restart reclaims the stage of a superseded failed install and keeps the newer download',async()=>{
  const f=await fixture(),a=await device(await f.remote()),b=await device(await f.remote());
  const path='parts.bin',first=new Uint8Array(300000).fill(1),second=new Uint8Array(300000).fill(2);
  try {
    await a.engine.start();await b.engine.start();
    await a.host.seed(path,first);await settle(a);
    const stage=b.host.vault.staging,install=stage.install;
    stage.install=async()=>{throw Error('temporarily busy');};
    await b.engine.tick();
    const orphan=b.disk.incoming[path]?.staged?.id;assert.ok(orphan);
    assert.equal(await stage.size(orphan),first.length);
    await a.host.seed(path,second);await a.engine.changed(path);await settle(a);
    await b.engine.tick();
    stage.install=install;await b.engine.retry();await settle(b);
    await b.restart();
    assert.equal(b.status,'Synced');
    assert.equal(await stage.size(orphan),null);
    assert.deepEqual(new Uint8Array(await b.host.vault.read(path) as ArrayBuffer),second);
  } finally {await a.close();await b.close();}
});
