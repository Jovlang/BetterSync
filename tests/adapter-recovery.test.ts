import {test} from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import type {App} from 'obsidian';
import type {ObsidianVault as VaultAdapter} from '../src/vault-client';
import {freshState,StateStore} from '../src/local-state';
import {SyncEngine} from '../src/sync-engine';
import {hash,encodeBinary} from '../src/paths';
import type {SyncStatus} from '../src/types';
import {MemoryRemote} from './helpers';

const bundle=await build({entryPoints:['src/vault-client.ts'],bundle:true,write:false,format:'esm',platform:'browser',external:['node:fs/promises'],plugins:[{
  name:'obsidian-host',setup(builder){
    builder.onResolve({filter:/^obsidian$/},()=>({path:'obsidian',namespace:'host'}));
    builder.onLoad({filter:/.*/,namespace:'host'},()=>({contents:'export class FileSystemAdapter{};export class TFile{};export class MarkdownView{};export const Platform={isDesktopApp:false};'}));
  }
}]});
const {ObsidianVault}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0]!.text).toString('base64')) as {
  ObsidianVault:new(app:App)=>VaultAdapter;
};

// Model actual filesystem type/parent constraints and the documented no-overwrite
// copy contract. Hooks inject edits or crashes at filesystem operation boundaries.
class Filesystem {
  entries=new Map<string,ArrayBuffer|null>([['',null]]);
  revision=0;
  crashed=false;
  beforeRename?:()=>void;
  afterRename?:()=>void;
  beforeCopy?: (from:string,to:string)=>void;
  afterCopy?: (from:string,to:string)=>void;
  beforeProcess?:()=>void;
  edit(path:string,value:number[]|null){this.entries.set(path,value===null?null:Uint8Array.from(value).buffer);this.revision++;}
  bytes(path:string):ArrayBuffer {
    this.check();
    const value=this.entries.get(path);
    if(!value)throw new Error('Not a file');
    return value;
  }
  parent(path:string){
    const parent=path.includes('/')?path.slice(0,path.lastIndexOf('/')):'';
    if(this.entries.get(parent)!==null)throw new Error('Missing parent');
  }
  check(){if(this.crashed)throw new Error('Filesystem unavailable until restart');}
  async createFile(path:string,value:ArrayBuffer):Promise<void> {
    this.beforeCopy?.('',path);
    this.parent(path);if(this.entries.has(path))throw new Error('Exists');
    this.entries.set(path,value.slice(0));this.revision++;
    this.afterCopy?.('',path);
  }
  events:{kind:string;path:string;to?:string}[]=[];
  links=new Map<string,string>();
  move(from:string,to:string){
    const before=this.beforeRename;this.beforeRename=undefined;before?.();
    this.parent(to);if(this.entries.has(to))throw new Error('Exists');
    this.entries.set(to,this.bytes(from));this.entries.delete(from);this.revision++;
    const after=this.afterRename;this.afterRename=undefined;after?.();
  }
  adapter={
    stat:async(path:string)=>{this.check();return this.entries.has(path)?{type:this.entries.get(path)===null?'folder':'file',size:this.entries.get(path)?.byteLength??0,mtime:this.revision}:null;},
    exists:async(path:string)=>{this.check();return this.entries.has(path);},
    list:async(path:string)=>{
      this.check();
      if(this.entries.get(path)!==null)throw new Error('Not a folder');
      const prefix=path?path+'/':'';
      const children=[...this.entries.keys()].filter(p=>p!==path && p.startsWith(prefix) && !p.slice(prefix.length).includes('/'));
      return {files:children.filter(p=>this.entries.get(p)!==null),folders:children.filter(p=>this.entries.get(p)===null)};
    },
    mkdir:async(path:string)=>{this.parent(path);if(this.entries.has(path))throw new Error('Exists');this.edit(path,null);},
    readBinary:async(path:string)=>this.bytes(path).slice(0),
    read:async(path:string)=>new TextDecoder().decode(this.bytes(path)),
    writeBinary:async(path:string,value:ArrayBuffer)=>{this.parent(path);this.entries.set(path,value.slice(0));this.revision++;},
    appendBinary:async(path:string,data:ArrayBuffer)=>{
      const current=new Uint8Array(this.bytes(path)),next=new Uint8Array(current.length+data.byteLength);
      next.set(current);next.set(new Uint8Array(data),current.length);
      this.entries.set(path,next.buffer);this.revision++;
    },
    write:async(path:string,value:string)=>{this.parent(path);this.entries.set(path,new TextEncoder().encode(value).buffer);this.revision++;},
    process:async(path:string,update:(value:string)=>string)=>{
      const hook=this.beforeProcess;this.beforeProcess=undefined;hook?.();
      const value=update(new TextDecoder().decode(this.bytes(path)));
      this.entries.set(path,new TextEncoder().encode(value).buffer);this.revision++;return value;
    },
    copy:async(from:string,to:string)=>{
      this.beforeCopy?.(from,to);
      this.parent(to);if(this.entries.has(to))throw new Error('Exists');
      this.entries.set(to,this.bytes(from).slice(0));this.revision++;
      this.afterCopy?.(from,to);
    },
    rename:async(from:string,to:string)=>{
      this.move(from,to);
      this.events.push({kind:'rename',path:from,to});
      for(const [key,target] of this.links)if(target===from)this.links.set(key,to);
    },
    fs:{rename:async(from:string,to:string)=>this.move(from,to)},
    queue:async(fn:()=>Promise<void>)=>fn(),
    getFullPath:(path:string)=>path,
    _exists:async(path:string)=>this.entries.has(path),
    reconcileInternalFile:async(path:string)=>{this.events.push({kind:'remove',path});},
    remove:async(path:string)=>{this.entries.delete(path);this.revision++;},
    rmdir:async(path:string)=>{
      if([...this.entries.keys()].some(p=>p.startsWith(path+'/')))throw new Error('Not empty');
      this.entries.delete(path);this.revision++;
    },
    trashLocal:async(path:string)=>{
      this.entries.delete(path);this.revision++;
      if(!path.startsWith('.trash/'))this.events.push({kind:'remove',path});
    }
  };
}
class Client {
  fs=new Filesystem();
  disk=freshState('test');
  store!:StateStore;
  vault!:VaultAdapter;
  engine!:SyncEngine;
  status:SyncStatus='Synced';
  constructor(readonly remote:MemoryRemote){this.reboot();}
  reboot(){
    this.vault=new ObsidianVault({vault:{adapter:this.fs.adapter,getAbstractFileByPath:()=>null,
      create:(path:string,text:string)=>this.fs.createFile(path,new TextEncoder().encode(text).buffer),
      createBinary:(path:string,bytes:ArrayBuffer)=>this.fs.createFile(path,bytes)}} as unknown as App);
    this.store=new StateStore(JSON.parse(JSON.stringify(this.disk)),async state=>{this.disk=JSON.parse(JSON.stringify(state));});
    this.engine=new SyncEngine(this.vault,this.remote,this.store,{status:s=>this.status=s,notice:()=>{},log:()=>{},confirm:async d=>d});
  }
  async restart(){await this.engine.stop();this.fs.crashed=false;this.reboot();await this.engine.start();}
}
async function clients(){
  const remote=new MemoryRemote(),a=new Client(remote),b=new Client(remote),c=new Client(remote);
  for(const d of [a,b,c])await d.engine.start();
  return {remote,a,b,c};
}
async function settle(...devices:Client[]){for(let n=0;n<6;n++)for(const d of devices)await d.engine.tick();}

for(const direction of ['directory-to-file','file-to-directory'])test(`${direction} converges through offline replacement and restart`,async()=>{
  const {remote,a,b,c}=await clients();
  const wasDirectory=direction==='directory-to-file';
  a.fs.edit('item',wasDirectory?null:[1]);await settle(a,b,c);
  // B is offline while A replaces the object. C applies the transition live.
  a.fs.edit('item',wasDirectory?[2]:null);
  await a.restart();await settle(a,c);await b.restart();await settle(a,b,c);
  const oldPath=wasDirectory?'item/':'item',newPath=wasDirectory?'item':'item/';
  assert.equal(remote.docs.get(oldPath)?.deleted,true);
  assert.equal(remote.docs.get(newPath)?.deleted,false);
  for(const d of [a,b,c]) {
    assert.equal(await d.vault.read(oldPath),null);
    assert.equal(wasDirectory?encodeBinary(await d.vault.read(newPath) as ArrayBuffer):await d.vault.read(newPath),wasDirectory?'Ag==':'directory');
    assert.deepEqual(Object.keys(d.disk.incoming),[]);
    assert.equal(d.status,'Synced');
  }
});

for(const moment of ['before-move','before-install','after-move-crash','after-install-crash','after-move-crash-remote-present'])test(`binary race recovery ${moment} preserves bytes across three clients`,async()=>{
  const {a,b,c}=await clients();
  a.fs.edit('file.bin',[1]);await settle(a,b,c);
  a.fs.edit('file.bin',[2]);await settle(a,c);
  if(moment==='before-move' || moment.startsWith('after-move-crash'))b.fs.beforeRename=()=>b.fs.edit('file.bin',[9]);
  if(moment.startsWith('after-move-crash'))b.fs.afterRename=()=>{b.fs.crashed=true;throw new Error('Crash after move');};
  if(moment==='before-install')b.fs.beforeCopy=(_from,to)=>{
    if(to==='file.bin'){b.fs.beforeCopy=undefined;b.fs.edit('file.bin',[9]);}
  };
  if(moment==='after-install-crash')b.fs.afterCopy=(_from,to)=>{
    if(to==='file.bin'){b.fs.afterCopy=undefined;b.fs.edit('file.bin',[9]);b.fs.crashed=true;throw new Error('Crash after install');}
  };
  await b.engine.tick();
  if(moment.includes('crash')) {
    assert.ok(b.disk.incoming['file.bin']);
    assert.ok(b.fs.entries.has('.trash/bettersync/'+hash('file.bin')));
  }
  if(moment==='after-move-crash-remote-present')b.fs.edit('file.bin',[2]);
  await b.restart();await settle(a,b,c);
  for(const d of [a,b,c]) {
    assert.equal(encodeBinary(await d.vault.read('file.bin') as ArrayBuffer),'Ag==');
    const copies=(await d.vault.listFiles()).filter(p=>p.includes('.sync-conflict-'));
    assert.equal(copies.length,1);
    assert.equal(encodeBinary(await d.vault.read(copies[0]!) as ArrayBuffer),'CQ==');
    assert.deepEqual(Object.keys(d.disk.incoming),[]);
    assert.equal(d.fs.entries.has('.trash/bettersync/'+hash('file.bin')),false);
  }
});

test('unindexed Markdown checks the current contents inside atomic adapter.process',async()=>{
  const {a,b,c}=await clients();
  const path='unindexed.md';
  a.fs.edit(path,[65]);await settle(a,b,c);
  a.fs.edit(path,[66]);await settle(a,c);
  b.fs.beforeProcess=()=>b.fs.edit(path,[67]);
  await b.engine.tick();await settle(a,b,c);
  for(const d of [a,b,c]) {
    assert.equal(await d.vault.read(path),'B');
    const copies=(await d.vault.listFiles()).filter(p=>p.includes('.sync-conflict-'));
    assert.equal(copies.length,1);assert.equal(await d.vault.read(copies[0]!),'C');
  }
});

test('new binary creation refuses a concurrent local file',async()=>{
  const {a,b,c}=await clients();
  a.fs.edit('new.bin',[2]);await settle(a,c);
  b.fs.beforeCopy=(_from,to)=>{if(to==='new.bin'){b.fs.beforeCopy=undefined;b.fs.edit('new.bin',[9]);}};
  await settle(a,b,c);
  for(const d of [a,b,c]) {
    assert.equal(encodeBinary(await d.vault.read('new.bin') as ArrayBuffer),'Ag==');
    const copies=(await d.vault.listFiles()).filter(p=>p.includes('.sync-conflict-'));
    assert.equal(copies.length,1);assert.equal(encodeBinary(await d.vault.read(copies[0]!) as ArrayBuffer),'CQ==');
  }
});

test('incoming attachment replacement and tombstone never retarget references to recovery',async()=>{
  const {a,b,c}=await clients();
  const path='Jovlang.base';
  a.fs.edit(path,[1]);await settle(a,b,c);
  for(const d of [b,c]) {
    d.fs.links.set('Canvas node',path);
    d.fs.links.set('Markdown embed',path);
  }
  a.fs.edit(path,[2]);await settle(a,b,c);
  const replacement=await b.vault.read(path);
  assert.equal(encodeBinary(replacement as ArrayBuffer),'Ag==');
  a.fs.entries.delete(path);await settle(a,b,c);
  for(const d of [b,c]) {
    assert.equal(await d.vault.read(path),null);
    assert.deepEqual([...d.fs.links.values()],[path,path]);
    assert.deepEqual(d.fs.events,[{kind:'remove',path},{kind:'remove',path}]);
  }
});

test('staged attachment operations also keep recovery moves out of the rename stream',async()=>{
  const {b}=await clients();
  const path='Jovlang.base',id='a'.repeat(43);
  const original=Uint8Array.of(1).buffer,replacement=Uint8Array.of(2).buffer;
  b.fs.edit(path,[1]);b.fs.links.set('Canvas node',path);
  await b.vault.staging.reset(id);await b.vault.staging.append(id,replacement);
  assert.deepEqual(await b.vault.staging.install(path,id,hash(original),hash(replacement)!,0,freshState('test')),{matched:true,conflicts:[]});
  assert.deepEqual(await b.vault.staging.deleteLocal(path,hash(replacement),freshState('test')),[]);
  assert.equal(await b.vault.read(path),null);
  assert.equal(b.fs.links.get('Canvas node'),path);
  assert.deepEqual(b.fs.events,[{kind:'remove',path},{kind:'remove',path}]);
});

test('an unsupported host leaves the original attachment and recovery state untouched',async()=>{
  const {b}=await clients();
  const path='Jovlang.base',id='a'.repeat(43);
  const original=Uint8Array.of(1).buffer,replacement=Uint8Array.of(2).buffer;
  b.fs.edit(path,[1]);
  Reflect.deleteProperty(b.fs.adapter,'reconcileInternalFile');
  await b.vault.staging.reset(id);await b.vault.staging.append(id,replacement);
  await assert.rejects(b.vault.staging.install(path,id,hash(original),hash(replacement)!,0,freshState('test')),/cannot safely capture/);
  assert.equal(encodeBinary(await b.vault.read(path) as ArrayBuffer),'AQ==');
  assert.equal(b.fs.entries.has('.trash/bettersync/'+hash(path)),false);
  assert.deepEqual(b.fs.events,[]);
});
