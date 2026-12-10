import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFile,utimes} from 'node:fs/promises';
import {join} from 'node:path';
import {connection,device,fixture,settle} from './schema5-helpers';
import {CHUNK_BYTES,decryptMetadata,sealManifest} from '../src/encrypted-protocol';
import {hash,syncPath} from '../src/paths';

const contents=(fill:number)=>new Uint8Array(CHUNK_BYTES+19).fill(fill);
async function three(path:string,data:Uint8Array) {
  const f=await fixture();
  const [a,b,c]=await Promise.all([f.remote().then(r=>device(r)),f.remote().then(r=>device(r)),f.remote().then(r=>device(r))]);
  await a.host.seed(path,data);
  for(const d of [a,b,c])await d.engine.start();
  await settle(a,b,c);
  return {f,a,b,c,close:()=>Promise.all([a.close(),b.close(),c.close()])};
}
async function reissue(f:Awaited<ReturnType<typeof fixture>>,source:Awaited<ReturnType<typeof device>>,path:string) {
  const current=(await source.remote.getDocument(path))!,old=current.manifest!;
  const m=await decryptMetadata(f.key,old,syncPath);
  const replacement=await sealManifest(f.key,{...m,mtime:m.mtime+60000},old.salt);
  const reply=await f.wire.http(connection.url+'/'+connection.database+'/'+encodeURIComponent(old._id),'PUT',{},
    JSON.stringify({...replacement,_rev:old._rev}));
  assert.equal(reply.status,201);
  return (await source.remote.getDocument(path))!;
}

test('a new authenticated attachment revision reuses a matching local file on three devices',async()=>{
  const path='match.bin',original=contents(65),{f,a,b,c,close}=await three(path,original);
  try {
    const old=a.disk.files[path]!;
    const clients=[a,b,c];
    const localTimes=await Promise.all(clients.map(d=>d.host.vault.modificationTime(path)));
    const counts=clients.map(d=>d.host.operations.length);
    let localReads=0;
    const read=b.host.adapter.readBinary;
    b.host.adapter.readBinary=async p=>{if(p===path)localReads++;return read(p);};
    const revision=await reissue(f,a,path);
    assert.notEqual(revision._rev,old.rev);
    for(const mtime of localTimes) {
      assert.notEqual(mtime,undefined);
      assert.notEqual(revision.mtime,mtime);
    }
    const chunkGets=f.wire.chunkGets,writes=f.wire.manifestPuts;
    await c.restart();
    await settle(a,b,c);
    for(const [i,d] of clients.entries()) {
      assert.deepEqual(d.disk.files[path],{rev:revision._rev,hash:hash(original.buffer)});
      assert.equal(await d.host.vault.modificationTime(path),localTimes[i],
        `client ${i+1} preserves its original mtime`);
      assert.equal(d.host.operations.length,counts[i],'no staging write or vault rewrite');
      assert.equal(d.disk.incoming[path],undefined);
      assert.equal(d.status,'Synced');
    }
    assert.equal(f.wire.chunkGets,chunkGets);
    assert.equal(localReads,1,'hash the local bytes once; no immediate re-read after accepting');
    assert.equal(f.wire.manifestPuts,writes,'the local bytes do not get uploaded again');
  } finally {await close();}
});

test('equal independent chunked Markdown edits update the baseline without a chunk request or conflict',async()=>{
  const path='match.md',original=contents(65),updated=contents(66),{f,a,b,c,close}=await three(path,original);
  try {
    await a.host.seed(path,updated);
    await b.host.seed(path,updated);
    await a.engine.changed(path);
    await a.engine.tick();
    const revision=(await a.remote.getDocument(path))!;
    const bTime=(await b.host.vault.modificationTime(path))!;
    const chunkGets=f.wire.chunkGets;
    await b.engine.tick();
    assert.equal(f.wire.chunkGets,chunkGets);
    assert.equal(b.disk.files[path]?.rev,revision._rev);
    assert.equal(b.disk.files[path]?.hash,hash(new TextDecoder().decode(updated)));
    assert.equal(await b.host.vault.modificationTime(path),bTime);
    assert.deepEqual(await b.host.vault.listFiles(),[path]);
    await c.engine.tick();
    assert.ok(f.wire.chunkGets>chunkGets,'a device with different bytes still downloads');
    assert.deepEqual(await readFile(join(c.host.root,path)),Buffer.from(updated));
  } finally {await close();}
});

test('a local edit during reuse verification is preserved by ordinary conflict handling',async()=>{
  const path='changed.bin',original=contents(65),edit=contents(66),{f,a,b,c,close}=await three(path,original);
  try {
    const revision=await reissue(f,a,path);
    const gets=f.wire.chunkGets;
    const match=b.host.vault.matchLocalContent!.bind(b.host.vault);
    b.host.vault.matchLocalContent=async (...args)=>{
      const result=await match(...args);
      assert.ok(result);
      await b.host.seed(path,edit);
      await utimes(join(b.host.root,path),new Date(),new Date(revision.mtime+1000));
      return result;
    };
    await b.engine.tick();
    assert.ok(f.wire.chunkGets>gets);
    assert.equal(b.disk.files[path]?.rev,revision._rev);
    const copies=(await b.host.vault.listFiles()).filter(p=>p.includes('.sync-conflict-'));
    assert.equal(copies.length,1);
    assert.deepEqual(await readFile(join(b.host.root,copies[0]!)),Buffer.from(edit));
    assert.deepEqual(await readFile(join(b.host.root,path)),Buffer.from(original));
    await settle(a,b,c);
    assert.deepEqual(await readFile(join(c.host.root,copies[0]!)),Buffer.from(edit));
  } finally {await close();}
});

test('matching live bytes do not bypass an interrupted binary recovery file',async()=>{
  const path='recovery.bin',original=contents(65),edit=contents(66),{f,a,b,c,close}=await three(path,original);
  try {
    await b.host.seed('.trash/bettersync/'+hash(path),edit);
    const gets=f.wire.chunkGets;
    const revision=await reissue(f,a,path);
    await b.engine.tick();
    assert.ok(f.wire.chunkGets>gets);
    assert.equal(b.disk.files[path]?.rev,revision._rev);
    const copies=(await b.host.vault.listFiles()).filter(p=>p.includes('.sync-conflict-'));
    assert.equal(copies.length,1);
    assert.deepEqual(await readFile(join(b.host.root,copies[0]!)),Buffer.from(edit));
    assert.deepEqual(await readFile(join(b.host.root,path)),Buffer.from(original));
    await settle(a,b,c);
  } finally {await close();}
});

test('a failed baseline save leaves a matching revision journaled for replay without chunks',async()=>{
  const path='checkpoint.bin',original=contents(65),{f,a,b,c,close}=await three(path,original);
  try {
    const old=b.disk.files[path]!.rev;
    const revision=await reissue(f,a,path),gets=f.wire.chunkGets;
    b.failSave(s=>s.files[path]?.rev===revision._rev&&!s.incoming[path]);
    await b.engine.tick();
    assert.equal(b.disk.files[path]?.rev,old);
    assert.equal(b.disk.incoming[path]?.doc._rev,revision._rev);
    assert.equal(f.wire.chunkGets,gets);
    b.failSave(undefined);
    await b.restart();
    await settle(a,b,c);
    assert.equal(b.disk.files[path]?.rev,revision._rev);
    assert.equal(b.disk.incoming[path],undefined);
    assert.equal(f.wire.chunkGets,gets);
  } finally {await close();}
});

test('a newer manifest published during local verification supersedes the candidate revision',async()=>{
  const path='superseded.bin',original=contents(65),{f,a,b,c,close}=await three(path,original);
  try {
    const first=b.disk.files[path]!.rev;
    const candidate=await reissue(f,a,path),gets=f.wire.chunkGets;
    const match=b.host.vault.matchLocalContent!.bind(b.host.vault);
    let latest:string|undefined;
    b.host.vault.matchLocalContent=async (...args)=>{
      const result=await match(...args);
      latest??=(await reissue(f,a,path))._rev;
      return result;
    };
    await b.engine.tick();
    assert.ok(latest&&latest!==candidate._rev);
    assert.equal(b.disk.files[path]?.rev,first,'do not accept the superseded revision');
    await settle(a,b,c);
    assert.equal(b.disk.files[path]?.rev,latest);
    assert.equal(f.wire.chunkGets,gets);
  } finally {await close();}
});
