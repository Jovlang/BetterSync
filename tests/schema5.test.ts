import {test} from 'node:test';
import type {EngineUI} from '../src/types';
import assert from 'node:assert/strict';
import {hkdfSync,createDecipheriv,createHash} from 'node:crypto';
import {readFile,rm,utimes,mkdir,rename} from 'node:fs/promises';
import {join} from 'node:path';
import {fixture,device,settle,connection} from './schema5-helpers';
import {EncryptedCouch} from '../src/encrypted-couch';
import {EncryptedRemote} from '../src/encrypted-remote';
import {prepareMetadata,sealManifest,decryptMetadata,EncryptedChunk,openChunk,CHUNK_BYTES,INLINE_FILE_BYTES,MAX_CHUNK_DOCUMENT_BYTES} from '../src/encrypted-protocol';
import {base64url,randomBytes,frame,CRYPTO_DOMAIN} from '../src/crypto';
import {syncPath,validPath,MAX_FILE_BYTES} from '../src/paths';
import {authenticateConfiguration} from '../src/encryption-setup';
import {PersistenceFailure} from '../src/local-state';
import {SyncActivity} from '../src/sync-activity';
import {createConfiguration as oldConfiguration,importRecoveryCode as oldKey,generateRecoveryCode as oldCode} from '../src/legacy/encryption-setup';

test('schema 5 independent AES-GCM decoding, bounded view, context substitution and plaintext-bypass rejection',async()=>{
  const {key,code,wire}=await fixture(),bytes=new Uint8Array(CHUNK_BYTES+17).fill(171),salt=base64url(randomBytes(32));
  const m=await prepareMetadata('private.mov',bytes.buffer,false,1),fileId=await key.documentId(m.path),index=1;
  const c={fileId,salt,metadata:m,index},sealed=await EncryptedChunk.seal(key,c,bytes.subarray(CHUNK_BYTES));
  assert.ok(JSON.stringify(sealed.record).length<1024,'a 17-byte view cannot encrypt its whole backing buffer');
  const ctx=[m.version!,m.chunks[index]!,String(index),String(m.chunks.length),String(CHUNK_BYTES),'17'];
  const derived=hkdfSync('sha256',Buffer.from(code.split('.')[2]!,'base64url'),Buffer.from(salt,'base64url'),frame(CRYPTO_DOMAIN,key.vaultId,fileId,'chunk',...ctx),32);
  const raw=Buffer.from(sealed.record.ciphertext,'base64url'),dec=createDecipheriv('aes-256-gcm',Buffer.from(derived),Buffer.from(sealed.record.nonce,'base64url'));
  dec.setAAD(frame(CRYPTO_DOMAIN,'5',key.vaultId,fileId,salt,'chunk',...ctx));dec.setAuthTag(raw.subarray(-16));
  assert.deepEqual(Buffer.concat([dec.update(raw.subarray(0,-16)),dec.final()]),Buffer.from(bytes.subarray(CHUNK_BYTES)));
  const record={...sealed.record,_rev:'1-test'};assert.equal((await openChunk(key,c,record)).byteLength,17);
  for(const altered of [{...c,index:0},{...c,fileId:await key.documentId('other.mov')},{...c,metadata:{...m,version:base64url(randomBytes(32))}}])
    await assert.rejects(()=>openChunk(key,altered,record));
  await assert.rejects(()=>openChunk(key,c,{...record,_rev:'2-test'}));
  await assert.rejects(()=>openChunk(key,c,{...record,data:'plaintext'}));
  const couch=await EncryptedCouch.connect(connection,wire.http,key,syncPath);
  await assert.rejects(()=>couch.putChunk({record:sealed.record} as EncryptedChunk,c,bytes.subarray(CHUNK_BYTES)));
  const manifest=await sealManifest(key,m,salt);assert.equal((await decryptMetadata(key,manifest,syncPath)).chunks.length,2);
  await assert.rejects(()=>authenticateConfiguration(key,awaitOld()));
  function awaitOld(){return {schema:4};}
  const legacy=await oldConfiguration(await oldKey(oldCode()));await assert.rejects(()=>authenticateConfiguration(key,legacy));
});

// Exercise both orders for notes and the staged deletion for binaries.
for(const [createFirst,binary] of [[false,false],[true,false],[false,true]] as const) {
  test(`case-only rename converges on three clients (${createFirst?'create first':'delete first'}, ${binary?'chunked attachment':'note'})`,async()=>{
    const f=await fixture();
    let activity=new SyncActivity();
    const [a,b,c]=await Promise.all(Array.from({length:3},async(_,i)=>device(await f.remote(),undefined,i===1?event=>activity.accept(event):undefined,true))) as
      [Awaited<ReturnType<typeof device>>,Awaited<ReturnType<typeof device>>,Awaited<ReturnType<typeof device>>];
    const ext=binary?'bin':'md';
    const old=(createFirst?'refile':'Refile')+'.'+ext,newName=(createFirst?'Refile':'refile')+'.'+ext;
    const contents=binary?new Uint8Array(INLINE_FILE_BYTES+1).fill(123):new TextEncoder().encode('original note');
    try {
      await a.host.seed(old,contents);
      for(const d of [a,b,c])await d.engine.start();
      await settle(a,b,c);
      const before=f.wire.manifestPuts;
      // Rename on disk without an intermediate sync scan (portable on Windows too).
      const tmp=join(a.host.root,'temporary-name');
      await rename(join(a.host.root,old),tmp);
      await rename(tmp,join(a.host.root,newName));
      assert.equal(await a.host.adapter.exists(old),true,'native lookup still finds the renamed entry');
      assert.equal(await a.host.vault.read(old),null,'sync must see the old exact path as absent');
      assert.equal(await a.host.vault.compareAndSet(old,null,null),true,'a stale deletion must leave the new spelling alone');

      const order=createFirst?[newName,old]:[old,newName];
      for(const name of order)await a.engine.changed(name);
      const firstId=await a.remote.identity(order[0]!);
      let sawFirst=false;
      f.wire.afterPut=async doc=>{
        if(doc._id!==firstId||sawFirst)return;
        sawFirst=true;
        await b.engine.tick();
        if(createFirst) {
          assert.deepEqual(await b.host.vault.listFiles(),[old]);
          assert.ok(b.disk.incoming[newName]);
          assert.equal(b.disk.transfers?.[newName],undefined);
          const wait=()=>activity.failures.get('path\0'+newName);
          assert.equal(wait()?.label,'Incoming change: '+newName);
          assert.match(wait()?.failure??'',/different capitalization.*automatically/);
          assert.equal(activity.active.length,0);
          await b.engine.tick();
          assert.equal(activity.recent.filter(item=>item.label===wait()?.label).length,1);
          activity=new SyncActivity();
          await b.restart();
          assert.ok(b.disk.incoming[newName],'the deferred create survives restart');
          assert.ok(wait(),'the explanation is reconstructed after restart');
        }
      };
      await a.engine.tick();
      f.wire.afterPut=undefined;
      assert.ok(sawFirst);
      // C stayed offline for the rename. Restart from its pre-rename checkpoint.
      await c.restart();
      await settle(a,b,c);
      for(const d of [a,b,c]) {
        assert.deepEqual(await d.host.vault.listFiles(),[newName]);
        assert.deepEqual(await readFile(join(d.host.root,newName)),Buffer.from(contents));
        assert.equal(d.disk.files[old]?.hash,null);
        assert.deepEqual(Object.keys(d.disk.incoming),[]);
        assert.equal(d.status,'Synced',JSON.stringify({device:[a,b,c].indexOf(d),logs:d.logs,transfers:d.disk.transfers,rejected:d.disk.rejected}));
      }
      assert.equal(f.wire.manifestPuts,before+2,'one creation and one tombstone, with no sync loop');
      assert.equal(activity.failures.size,0,'the wait clears when the rename converges');
      assert.equal((await a.remote.getDocument(old))?.deleted,true);
    } finally {await Promise.all([a.close(),b.close(),c.close()]);}
  });
}

test('case-only rename preserves an offline edit to the old spelling',async()=>{
  const f=await fixture(),a=await device(await f.remote(),undefined,undefined,true),
    b=await device(await f.remote(),undefined,undefined,true),c=await device(await f.remote(),undefined,undefined,true);
  const old='refile.md',newName='Refile.md',original=new TextEncoder().encode('original'),edited=new TextEncoder().encode('offline edit');
  try {
    await a.host.seed(old,original);
    for(const d of [a,b,c])await d.engine.start();
    await settle(a,b,c);
    await c.engine.stop();
    await c.host.seed(old,edited);
    const tmp=join(a.host.root,'temporary-name');
    await rename(join(a.host.root,old),tmp);
    await rename(tmp,join(a.host.root,newName));
    await settle(a,b);
    await c.restart();
    await settle(a,b,c);
    const files=await c.host.vault.listFiles();
    const copies=files.filter(path=>path.startsWith('refile.sync-conflict-'));
    assert.equal(copies.length,1);
    for(const d of [a,b,c]) {
      assert.deepEqual((await d.host.vault.listFiles()).sort(),[newName,copies[0]!].sort());
      assert.equal(await d.host.vault.read(newName),'original');
      assert.equal(await d.host.vault.read(copies[0]!),'offline edit');
      assert.equal(d.disk.files[old]?.hash,null);
    }
  } finally {await Promise.all([a.close(),b.close(),c.close()]);}
});

for(const size of [0,1,INLINE_FILE_BYTES-1,INLINE_FILE_BYTES,INLINE_FILE_BYTES+1,CHUNK_BYTES-1,CHUNK_BYTES,CHUNK_BYTES+1]) {
  test(`schema 5 actual encrypted disk roundtrip size ${size}`,async()=>{
    const f=await fixture(),a=await device(await f.remote()),b=await device(await f.remote());
    try {
      await a.engine.start();await b.engine.start();const bytes=new Uint8Array(size).fill(209);
      await a.host.seed('fixture.bin',bytes);await a.engine.changed('fixture.bin');await settle(a,b);
      assert.deepEqual(await readFile(join(b.host.root,'fixture.bin')),Buffer.from(bytes));
      assert.equal(a.status,'Synced');assert.equal(b.status,'Synced');
      assert.equal(f.wire.chunkPuts,size>INLINE_FILE_BYTES?Math.ceil(size/CHUNK_BYTES):0);
      assert.ok(f.wire.maxBody<=MAX_CHUNK_DOCUMENT_BYTES);assert.equal(a.remote.diagnostics.maxChunkBytes,Math.min(size>INLINE_FILE_BYTES?size:0,CHUNK_BYTES));
    } finally {await a.close();await b.close();}
  });
}

test('chunked transfers publish plaintext byte progress to local activity',async()=>{
  const f=await fixture(),size=2*CHUNK_BYTES+17;
  const uploads:number[]=[],downloads:number[]=[];
  const reports=new Map<string,string>();
  const observe=(values:number[]):EngineUI['activity']=>event=>{
    if(event.type==='diagnostic')reports.set(event.direction,event.report);
    if(event.type==='progress'&&event.path==='progress.bin') {
      assert.equal(event.total,size);
      values.push(event.done);
    }
  };
  const a=await device(await f.remote(),undefined,observe(uploads));
  const b=await device(await f.remote(),undefined,observe(downloads));
  try {
    await a.engine.start();await b.engine.start();
    await a.host.seed('progress.bin',new Uint8Array(size).fill(31));
    await a.engine.changed('progress.bin');await settle(a,b);
    assert.deepEqual(uploads,[0,2*CHUNK_BYTES,size]);
    assert.deepEqual(downloads,[0,2*CHUNK_BYTES,size]);
    for(const direction of ['upload','download']) {
      const raw=reports.get(direction)!;
      assert.ok(!raw.includes('progress.bin'));
      const report=JSON.parse(raw);
      assert.equal(report.transferredBytes,size);
      assert.equal(report.outcome,'completed');
      assert.equal(report.totals.chunkPair.calls,2);
      assert.equal(report.pairElapsedMs.length,2);
      assert.equal(report.httpLatencyMs.length,report.totals.http.calls);
      assert.ok(report.totals.pairHttpWall.ms<=report.totals.chunkPair.ms);
      assert.ok(report.totals.checkpointClone.calls>0);
      if(direction==='download'){
        assert.equal(report.totals.base64Decode.calls,3);
        assert.equal(report.totals.decrypt.calls,3);
        assert.equal(report.totals.stagingRawHash.calls,1);
        assert.equal(report.totals.installedBaselineHash.calls,1);
        assert.equal(report.totals.adapterRead.calls,2);
      }
    }
    assert.equal(a.status,'Synced');assert.equal(b.status,'Synced');
  } finally {await a.close();await b.close();}
});

test('88 MiB uses real chunks and staged three-client recovery, lost acknowledgements, and queued Markdown after transfer',async()=>{
  const f=await fixture(),a=await device(await f.remote()),b=await device(await f.remote()),c=await device(await f.remote());
  try {
    for(const d of [a,b,c])await d.engine.start();
    let bytes:Uint8Array<ArrayBuffer>|undefined=new Uint8Array(88*1024*1024);for(let i=0;i<bytes.length;i+=65536)bytes[i]=(i/65536)%251;
    const expected=createHash('sha256').update(bytes).digest('hex');await a.host.seed('video.mov',bytes);bytes=undefined;
    const publications:string[]=[];
    f.wire.afterPut=async doc=>{
      if(doc._id.startsWith('c5:')&&f.wire.chunkPuts===2){await a.host.seed('during.md',new TextEncoder().encode('usable'));await a.engine.changed('during.md');}
      if(doc._id.startsWith('f5:'))publications.push(doc._id);
    };
    f.wire.loseChunk=true;await a.engine.changed('video.mov');await a.engine.tick();
    const version=a.disk.outgoing?.['video.mov']?.metadata.version;assert.ok(version);
    f.wire.loseManifest=true;await new Promise(r=>setTimeout(r,1100));await a.restart();await new Promise(r=>setTimeout(r,2100));await settle(a,b,c);
    assert.deepEqual(publications,[await f.key.documentId('video.mov'),await f.key.documentId('during.md')]);assert.equal(f.wire.chunkPuts,352);assert.equal(f.wire.manifestPuts,2);
    for(const d of [a,b,c]) {
      assert.equal(createHash('sha256').update(await readFile(join(d.host.root,'video.mov'))).digest('hex'),expected);
      assert.equal(await readFile(join(d.host.root,'during.md'),'utf8'),'usable');
      assert.equal(Object.keys(d.disk.incoming).length,0);assert.equal(Object.keys(d.disk.outgoing??{}).length,0);
      assert.ok(JSON.stringify(d.disk).length<20000);assert.ok(d.logs.every(s=>!s.includes('video.mov')));
    }
    assert.equal(a.remote.diagnostics.peakSourceBytes,88*1024*1024);assert.equal(a.remote.diagnostics.sourceBytes,0);
    assert.ok(f.wire.maxBody<=MAX_CHUNK_DOCUMENT_BYTES);
  } finally {await a.close();await b.close();await c.close();}
});

test('changed same-size source gets a new version; deleted pending source never publishes a manifest',async()=>{
  const f=await fixture(),a=await device(await f.remote());
  try {
    await a.engine.start();const path='pending.mov';await a.host.seed(path,new Uint8Array(CHUNK_BYTES*2).fill(1));
    f.wire.loseChunk=true;await a.engine.changed(path);await a.engine.tick();const first=a.disk.outgoing![path]!.metadata.version;
    await a.host.seed(path,new Uint8Array(CHUNK_BYTES*2).fill(2));await new Promise(r=>setTimeout(r,1100));await a.restart();await settle(a);
    const record=await a.remote.getDocument(path),m=await decryptMetadata(f.key,record!.manifest!,syncPath);
    assert.notEqual(m.version,first);assert.equal(m.hash,createHash('sha256').update(new Uint8Array(CHUNK_BYTES*2).fill(2)).digest('hex'));
    await a.host.seed('deleted.mov',new Uint8Array(CHUNK_BYTES*2));f.wire.loseChunk=true;
    await a.engine.changed('deleted.mov');await a.engine.tick();await rm(join(a.host.root,'deleted.mov'));await a.restart();await settle(a);
    assert.equal(await a.remote.getDocument('deleted.mov'),null);assert.equal(a.disk.outgoing?.['deleted.mov'],undefined);
  } finally {await a.close();}
});

test('interrupted staging append retries automatically and preserves conflicting local bytes',async t=>{
  const clock=Date.now;let advance=0;t.mock.method(Date,'now',()=>clock()+advance);
  const f=await fixture(),a=await device(await f.remote()),b=await device(await f.remote()),c=await device(await f.remote());
  try {
    for(const d of [a,b,c])await d.engine.start();
    const path='conflict.mov',original=new Uint8Array(CHUNK_BYTES+9).fill(1),remote=new Uint8Array(CHUNK_BYTES+9).fill(2);
    await a.host.seed(path,original);await a.engine.changed(path);await settle(a,b,c);
    await a.host.seed(path,remote);await a.engine.changed(path);await settle(a,c);
    await b.host.seed(path,new Uint8Array(CHUNK_BYTES+9).fill(3));
    const append=b.host.vault.staging.append;let broken=true;
    b.host.vault.staging.append=async(id,data)=>{if(broken){await append(id,data.slice(0,7));throw Object.assign(new Error('interrupted append'),{code:'EINTR'});}await append(id,data);};
    await b.engine.tick();advance+=60001;await b.engine.tick();
    assert.equal(b.disk.transfers?.[path]?.paused,false);assert.equal(b.disk.transfers?.[path]?.reason,'interrupted');
    assert.equal(b.status,'Syncing…');
    await b.host.seed('unrelated.md',new TextEncoder().encode('continues'));await b.engine.changed('unrelated.md');await b.engine.tick();
    assert.ok(await b.remote.getDocument('unrelated.md'));broken=false;advance+=60001;await settle(a,b,c);
    assert.equal(createHash('sha256').update(await readFile(join(b.host.root,path))).digest('hex'),createHash('sha256').update(remote).digest('hex'));
    const copies=(await b.host.vault.listFiles()).filter(p=>p.includes('.sync-conflict-'));
    assert.equal(copies.length,1);assert.equal((await readFile(join(b.host.root,copies[0]!)))[0],3);
  } finally {await a.close();await b.close();await c.close();}
});

test('schema-5 read interruption retries on startup; oversize rejects before read',async()=>{
  const f=await fixture(),a=await device(await f.remote());
  try {
    await a.engine.start();await a.host.seed('read.mov',new Uint8Array(CHUNK_BYTES));await a.engine.changed('read.mov');
    a.failSave(s=>s.outgoing?.['read.mov']!==undefined);await a.engine.tick();a.failSave(undefined);
    await a.restart();assert.equal(a.disk.transfers?.['read.mov'],undefined);
    assert.ok(await a.remote.getDocument('read.mov'));
    const stat=a.host.adapter.stat;a.host.adapter.stat=async p=>p==='large.mov'?{type:'file',mtime:1,size:MAX_FILE_BYTES+1}:stat(p);
    let readBinary=false;const rb=a.host.adapter.readBinary;a.host.adapter.readBinary=async p=>{if(p==='large.mov')readBinary=true;return rb(p);};
    await a.engine.changed('large.mov');await a.engine.tick();assert.equal(readBinary,false);
  } finally {await a.close();}
});

test('lost manifest acknowledgement followed by local deletion is reconciled without resurrecting the local file',async()=>{
  const f=await fixture(),a=await device(await f.remote());
  try {
    await a.engine.start();await a.host.seed('gone.mov',new Uint8Array(CHUNK_BYTES+1));f.wire.loseManifest=true;
    await a.engine.changed('gone.mov');await a.engine.tick();assert.ok(a.disk.outgoing?.['gone.mov']?.prepared);
    await rm(join(a.host.root,'gone.mov'));await a.restart();await settle(a);
    assert.equal(await a.host.vault.read('gone.mov'),null);assert.equal((await a.remote.getDocument('gone.mov'))?.deleted,true);
    assert.equal(f.wire.manifestPuts,2);assert.equal(a.disk.outgoing?.['gone.mov'],undefined);
  } finally {await a.close();}
});

test('repeated chunk interruption backs off and automatically reuses original immutable IDs',async t=>{
  const clock=Date.now;let advance=0;t.mock.method(Date,'now',()=>clock()+advance);
  const f=await fixture(),activity=new SyncActivity(),a=await device(await f.remote(),'.obsidian',event=>activity.accept(event));
  try {
    await a.engine.start();await a.host.seed('restart.mov',new Uint8Array(CHUNK_BYTES*6));await a.engine.changed('restart.mov');
    a.failSave(s=>(s.outgoing?.['restart.mov']?.next??0)>=4);await a.engine.tick();
    const version=a.disk.outgoing!['restart.mov']!.metadata.version,ids=a.disk.outgoing!['restart.mov']!.metadata.chunks;
    assert.equal(f.wire.chunkPuts,4);await a.restart();assert.equal(f.wire.chunkPuts,4);
    a.failSave(undefined);await a.restart();assert.equal(a.disk.transfers?.['restart.mov']?.paused,false);
    assert.ok(a.disk.transfers?.['restart.mov']?.retryAt);assert.equal(a.status,'Syncing…');
    assert.equal(activity.failures.get('upload\0restart.mov')?.failure,'Transfer interrupted. BetterSync will retry automatically.');
    await a.host.seed('ok.md',new TextEncoder().encode('available'));await a.engine.changed('ok.md');await a.engine.tick();
    assert.ok(await a.remote.getDocument('ok.md'));assert.equal(f.wire.chunkPuts,4);
    advance+=60001;await settle(a);
    const m=await decryptMetadata(f.key,(await a.remote.getDocument('restart.mov'))!.manifest!,syncPath);
    assert.equal(m.version,version);assert.deepEqual(m.chunks,ids);assert.equal(f.wire.chunkPuts,6);
    assert.equal(activity.failures.has('upload\0restart.mov'),false);
  } finally {await a.close();}
});

for(const failure of ['missing','corrupt','digest'] as const)test(`schema 5 ${failure} content never installs or advances a baseline`,async()=>{
  const f=await fixture(),a=await device(await f.remote()),b=await device(await f.remote());
  try {
    await a.engine.start();await b.engine.start();await a.host.seed('bad.mov',new Uint8Array(CHUNK_BYTES+17).fill(217));await a.engine.changed('bad.mov');await settle(a);
    const doc=(await a.remote.getDocument('bad.mov'))!,r=doc.manifest!,m=await decryptMetadata(f.key,r,syncPath);
    if(failure==='missing')f.wire.records.delete(m.chunks[1]!);
    if(failure==='corrupt') {const chunk=f.wire.records.get(m.chunks[1]!)!;const raw=Buffer.from(chunk.ciphertext as string,'base64url');raw[0]=raw[0]!^1;chunk.ciphertext=raw.toString('base64url');}
    if(failure==='digest') {
      const couch=await EncryptedCouch.connect(connection,f.wire.http,f.key,syncPath);
      await couch.putManifest(await sealManifest(f.key,{...m,hash:'0'.repeat(64)},r.salt),r._rev);
    }
    await b.engine.tick();assert.equal(await b.host.vault.read('bad.mov'),null);assert.equal(b.disk.files['bad.mov'],undefined);
    assert.ok(b.disk.incoming['bad.mov']);
  } finally {await a.close();await b.close();}
});

for(const boundary of ['captured','installed'] as const)test(`staged installation crash after ${boundary} preserves captured local edits`,async()=>{
  const f=await fixture(),a=await device(await f.remote()),b=await device(await f.remote());
  try {
    await a.engine.start();await b.engine.start();await a.host.seed('race.bin',new Uint8Array(CHUNK_BYTES+4).fill(1));await a.engine.changed('race.bin');await settle(a,b);
    await a.host.seed('race.bin',new Uint8Array(CHUNK_BYTES+4).fill(2));await a.engine.changed('race.bin');await settle(a);
    await b.host.seed('race.bin',new Uint8Array(CHUNK_BYTES+4).fill(3));let crashed=false;
    const rename=b.host.adapter.rename,copy=b.host.adapter.copy;
    b.host.adapter.rename=async(from,to)=>{await rename(from,to);if(boundary==='captured'&&!crashed){crashed=true;throw new PersistenceFailure('simulated crash');}};
    b.host.adapter.copy=async(from,to)=>{await copy(from,to);if(boundary==='installed'&&to==='race.bin'&&!crashed){crashed=true;throw new PersistenceFailure('simulated crash');}};
    await b.engine.tick();await b.restart();await settle(a,b);
    assert.equal((await readFile(join(b.host.root,'race.bin')))[0],2);
    const copies=(await b.host.vault.listFiles()).filter(p=>p.includes('.sync-conflict-'));
    assert.ok(copies.length>=1);assert.ok((await Promise.all(copies.map(p=>readFile(join(b.host.root,p))))).some(v=>v[0]===3));
  } finally {await a.close();await b.close();}
});

test('large Markdown retains text semantics and exact bytes through staged transfer',async()=>{
  const f=await fixture(),a=await device(await f.remote()),b=await device(await f.remote());
  try {
    await a.engine.start();await b.engine.start();const text='\ufeff# Ærlig\n'.repeat(40000);
    await a.host.seed('large.md',new TextEncoder().encode(text));await a.engine.changed('large.md');await settle(a,b);
    assert.equal(await readFile(join(b.host.root,'large.md'),'utf8'),text);
  } finally {await a.close();await b.close();}
});

for(const deletion of [false,true])test(`large local binary uses disk preservation for remote ${deletion?'deletion':'inline replacement'}`,async()=>{
  const f=await fixture(),a=await device(await f.remote()),b=await device(await f.remote()),c=await device(await f.remote());
  try {
    for(const d of [a,b,c])await d.engine.start();
    await a.host.seed('replace.bin',new Uint8Array(CHUNK_BYTES+7).fill(1));await a.engine.changed('replace.bin');await settle(a,b,c);
    await b.host.seed('replace.bin',new Uint8Array(CHUNK_BYTES+7).fill(3));
    if(deletion)await rm(join(a.host.root,'replace.bin'));else await a.host.seed('replace.bin',new Uint8Array([2]));
    await a.engine.changed('replace.bin');await settle(a);
    // The ordinary buffer-based compare-and-set must not see this binary.
    const original=b.host.vault.compareAndSet.bind(b.host.vault);
    b.host.vault.compareAndSet=async(...args)=>{assert.notEqual(args[0],'replace.bin');return original(...args);};
    await settle(b,a,c);
    for(const d of [a,b,c]) {
      const local=await d.host.vault.read('replace.bin');if(deletion)assert.equal(local,null);else assert.equal(new Uint8Array(local as ArrayBuffer)[0],2);
      const conflict=(await d.host.vault.listFiles()).find(p=>p.includes('.sync-conflict-'));
      assert.ok(conflict);assert.equal((await readFile(join(d.host.root,conflict)))[0],3);
    }
  }finally{await a.close();await b.close();await c.close();}
});

test('schema 5 keeps directories, extensionless files, Canvas, renames and three-client Markdown conflicts',async()=>{
  const f=await fixture(),a=await device(await f.remote()),b=await device(await f.remote()),c=await device(await f.remote());
  try {
    for(const d of [a,b,c])await d.engine.start();
    await mkdir(join(a.host.root,'empty'));await a.engine.changed('empty/');
    for(const [path,text]of [['plain','extensionless'],['map.canvas','{"nodes":[]}'],['note.md','original']]) {await a.host.seed(path!,new TextEncoder().encode(text));await a.engine.changed(path!);}
    await settle(a,b,c);
    for(const d of [a,b,c])assert.ok((await d.host.vault.listFiles()).includes('empty/'));
    await a.host.seed('note.md',new TextEncoder().encode('server'));await a.engine.changed('note.md');await settle(a,c);
    await b.host.seed('note.md',new TextEncoder().encode('offline'));await b.engine.changed('note.md');await settle(b,a,c);
    for(const d of [a,b,c]) {assert.equal(await readFile(join(d.host.root,'note.md'),'utf8'),'server');const p=(await d.host.vault.listFiles()).find(p=>p.includes('.sync-conflict-'));assert.ok(p);assert.equal(await readFile(join(d.host.root,p),'utf8'),'offline');}
    await a.host.adapter.rename('plain','renamed');await a.engine.changed('plain');await a.engine.changed('renamed');await settle(a,b,c);
    for(const d of [a,b,c]){assert.equal(await d.host.vault.read('plain'),null);assert.equal(await readFile(join(d.host.root,'renamed'),'utf8'),'extensionless');}
  }finally{await a.close();await b.close();await c.close();}
});

test('schema 5 authenticates and skips live and deleted dotfile records written by older builds',async()=>{
  const f=await fixture(),bytes=new TextEncoder().encode('old hidden data').buffer;
  const live=await prepareMetadata('.legacy/secret',bytes,false,1),deleted=await prepareMetadata('.deleted',undefined,true,2);
  for(const [metadata,inline] of [[live,bytes],[deleted,undefined]] as const) {
    const record=await sealManifest(f.key,metadata,base64url(randomBytes(32)),inline),saved={...record,_rev:'1-old'},id=await f.key.documentId(metadata.path);
    f.wire.records.set(id,saved);f.wire.versions.set(id+'@1-old',structuredClone(saved));f.wire.history.set(id,{id,seq:++f.wire.seq,changes:[{rev:'1-old'}]});
    assert.equal(validPath(metadata.path),true);assert.equal(syncPath(metadata.path),false);
  }
  const remote=await f.remote(),page=await remote.getChanges(0);assert.equal(page.results.length,0);assert.equal(page.sourceRows,3);
  const d=await device(remote);
  try {await d.host.seed('.env',new TextEncoder().encode('local'));await d.engine.start();assert.equal(d.status,'Synced');assert.equal(d.disk.lastSequence,f.wire.seq);assert.equal(await readFile(join(d.host.root,'.env'),'utf8'),'local');}
  finally{await d.close();}
});

test('schema 5 startup drops excluded tombstones and interrupted staged downloads without touching local dotfiles',async()=>{
  const f=await fixture(),d=await device(await f.remote());
  try {
    await d.host.seed('.git/config',new TextEncoder().encode('local git config'));
    await d.host.seed('.aws/credentials',new TextEncoder().encode('local credentials'));
    const tombstone=await prepareMetadata('.git/',undefined,true,1),tombstoneRecord={...await sealManifest(f.key,tombstone,base64url(randomBytes(32))),_rev:'2-old'};
    const large=new Uint8Array(CHUNK_BYTES+1).fill(7),hidden=await prepareMetadata('.aws/credentials',large.buffer,false,2);
    const hiddenRecord={...await sealManifest(f.key,hidden,base64url(randomBytes(32))),_rev:'3-old'},stageId=hidden.version!;
    await d.host.vault.staging!.reset(stageId);await d.host.vault.staging!.append(stageId,large.slice(0,CHUNK_BYTES).buffer);
    assert.equal(await d.host.vault.staging!.size(stageId),CHUNK_BYTES);
    d.disk.initialized=true;
    d.disk.files['.git/']={rev:'1-base',hash:null};d.disk.files['.aws/credentials']={rev:'1-base',hash:null};
    d.disk.incoming['.git/']={doc:{_id:tombstoneRecord._id,_rev:tombstoneRecord._rev,schema:3,path:tombstone.path,mtime:tombstone.mtime,deleted:true,size:0,manifest:tombstoneRecord},expected:null};
    d.disk.incoming['.aws/credentials']={doc:{_id:hiddenRecord._id,_rev:hiddenRecord._rev,schema:3,path:hidden.path,mtime:hidden.mtime,deleted:false,size:hidden.size,manifest:hiddenRecord},expected:null,
      staged:{id:stageId,next:1,offset:CHUNK_BYTES,prefixHash:createHash('sha256').update(large.subarray(0,CHUNK_BYTES)).digest('hex')}};
    d.disk.transfers={'.aws/credentials':{direction:'download',stage:'chunk-network',size:hidden.size,active:true,failures:0,paused:false}};
    await d.restart();
    for(const path of ['.git/','.aws/credentials']) {
      assert.equal(d.disk.files[path],undefined);assert.equal(d.disk.incoming[path],undefined);assert.equal(d.disk.transfers?.[path],undefined);
    }
    assert.equal(await d.host.vault.staging!.size(stageId),null);assert.equal(d.status,'Synced');
    assert.equal(await readFile(join(d.host.root,'.git/config'),'utf8'),'local git config');
    assert.equal(await readFile(join(d.host.root,'.aws/credentials'),'utf8'),'local credentials');
  }finally{await d.close();}
});

test('schema 5 startup uses custom config-dir scope for state cleanup and dirty reconstruction',async()=>{
  const f=await fixture(),d=await device(await f.remote(),'Settings');
  try {
    await d.host.seed('Settings/legacy.md',new TextEncoder().encode('local settings'));
    const metadata=await prepareMetadata('Settings/legacy.md',new TextEncoder().encode('remote settings').buffer,false,1);
    const record={...await sealManifest(f.key,metadata,base64url(randomBytes(32)),new TextEncoder().encode('remote settings').buffer),_rev:'2-old'};
    d.disk.initialized=true;d.disk.files[metadata.path]={rev:'1-base',hash:null};
    d.disk.incoming[metadata.path]={doc:{_id:record._id,_rev:record._rev,schema:3,path:metadata.path,mtime:metadata.mtime,deleted:false,size:metadata.size,manifest:record},expected:null};
    d.disk.transfers={[metadata.path]:{direction:'download',stage:'local-write',size:metadata.size,active:true,failures:0,paused:false}};
    assert.equal(d.host.vault.isAllowed(metadata.path),false);await d.restart();
    assert.equal(d.disk.files[metadata.path],undefined);assert.equal(d.disk.incoming[metadata.path],undefined);assert.equal(d.disk.transfers?.[metadata.path],undefined);
    assert.equal(d.status,'Synced');assert.equal(await readFile(join(d.host.root,metadata.path),'utf8'),'local settings');
    assert.equal(f.wire.records.has(await f.key.documentId(metadata.path)),false);
  }finally{await d.close();}
});
