import assert from 'node:assert/strict';
import {test} from 'node:test';
import {rm,utimes} from 'node:fs/promises';
import {join} from 'node:path';
import {fixture,device,settle,connection} from './schema5-helpers';
import {EncryptedRemote} from '../src/encrypted-remote';
import {CHUNK_BYTES,decryptMetadata} from '../src/encrypted-protocol';
import {syncPath} from '../src/paths';
import type {Http} from '../src/couch-client';

for(const change of ['delete','replace'] as const)test('resume skips obsolete PDF chunks after remote '+change,async()=>{
  const f=await fixture(),path='score.pdf',oldChunks=new Set<string>();
  let staleRequests=0;
  const http:Http=async(...args)=>{
    if(args[0].includes('/_all_docs')&&typeof args[3]==='string') {
      for(const id of JSON.parse(args[3]).keys)if(oldChunks.has(id))staleRequests++;
    }
    return f.wire.http(...args);
  };
  const a=await device(await f.remote()),b=await device(await EncryptedRemote.connect(connection,http,f.key,syncPath)),c=await device(await f.remote());
  try {
    for(const client of [a,b,c])await client.engine.start();
    await a.host.seed(path,new Uint8Array(7*CHUNK_BYTES).fill(1));await settle(a);
    const old=(await a.remote.getDocument(path))!.manifest!;
    for(const id of (await decryptMetadata(f.key,old,syncPath)).chunks)oldChunks.add(id);
    const stage=b.host.vault.staging,append=stage.append;
    let appends=0;
    stage.append=async(id,bytes)=>{if(++appends===2)throw Error('interrupted stage');await append(id,bytes);};
    await b.engine.tick();assert.equal(b.disk.incoming[path]?.staged?.next,1);
    stage.append=append;
    const replacement=new Uint8Array(300).fill(2);
    if(change==='delete')await rm(join(a.host.root,path));else await a.host.seed(path,replacement);
    await a.engine.changed(path);await settle(a,c);
    const installs:string[]=[];
    const install=stage.install;
    stage.install=async(...args)=>{installs.push(args[1]);return install(...args);};
    const oldStage=b.disk.incoming[path]!.staged!.id;
    staleRequests=0;
    if(change==='delete') {
      // An unavailable server leaves the prefix and logical operation intact.
      f.wire.offline=true;await b.restart();
      assert.equal(b.disk.incoming[path]?.staged?.id,oldStage);
      assert.equal(staleRequests,0);assert.deepEqual(installs,[]);
      f.wire.offline=false;await b.engine.retry();
    } else await b.restart();
    await settle(b);
    assert.equal(staleRequests,0);
    assert.ok(!installs.includes(oldStage));
    assert.equal(b.disk.files[path]?.rev,(await a.remote.getDocument(path))?._rev);
    if(change==='delete')assert.equal(await b.host.vault.read(path),null);
    else assert.deepEqual(new Uint8Array(await b.host.vault.read(path) as ArrayBuffer),replacement);
  } finally {for(const client of [a,b,c])await client.close();}
});

for(const change of ['delete','size','mtime','same-stat'] as const)test('checkpoint checks changing PDF source: '+change,async()=>{
  const f=await fixture(),a=await device(await f.remote()),b=await device(await f.remote());
  const path='source.pdf',target=join(a.host.root,path),size=12*CHUNK_BYTES,initialTime=new Date(1000000000);
  try {
    await a.engine.start();await b.engine.start();
    await a.host.seed(path,new Uint8Array(size).fill(1));await utimes(target,initialTime,initialTime);
    const replacement=new Uint8Array(change==='size'?size+1:size).fill(2);
    let altered=false;
    f.wire.afterPut=async doc=>{
      if(altered||!doc._id.startsWith('c5:'))return;
      altered=true;
      if(change==='delete')await rm(target);
      else {await a.host.seed(path,replacement);await utimes(target,initialTime,change==='mtime'?new Date(2000000000):initialTime);}
    };
    await a.engine.tick();assert.ok(altered);assert.equal(f.wire.manifestPuts,0);
    if(change==='same-stat')assert.equal(f.wire.chunkPuts,12,'final digest catches an identical stat');
    else assert.ok(f.wire.chunkPuts<=4,'stop at the first checkpoint, including its in-flight pair');
    f.wire.afterPut=undefined;await settle(a,b);
    if(change==='delete')assert.equal(await a.remote.getDocument(path),null);
    else assert.deepEqual(new Uint8Array(await b.host.vault.read(path) as ArrayBuffer),replacement);
    assert.equal(a.disk.outgoing?.[path],undefined);
  } finally {await a.close();await b.close();}
});
