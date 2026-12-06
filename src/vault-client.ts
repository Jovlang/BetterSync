import type {TransferTimings} from './transfer-timings';
import {FileSystemAdapter, TFile, MarkdownView, Platform, type App} from 'obsidian';
import {hash, hashAsync, rawHashAsync, markdown, syncPath, MAX_FILE_BYTES, decodeBinary, validateContent} from './paths';
import type {VaultClient, Content, BinaryStaging, FileInspection, LocalContentMatch} from './types';
// Obsidian's desktop and Capacitor adapters both use this queue and reconcile
// method for trashLocal. Unlike rename(), that means a removal is not a rename
// of an indexed vault file. There is no public trash API with a fixed destination.
type RecoveryAdapter = {
  queue?: (operation:()=>Promise<void>)=>Promise<void>;
  getFullPath?: (path:string)=>string;
  _exists?: (path:string,sensitive?:boolean)=>Promise<boolean>;
  reconcileInternalFile?: (path:string)=>Promise<void>;
  fsPromises?: {rename?: (from:string,to:string)=>Promise<void>};
  fs?: {rename?: (from:string,to:string)=>Promise<void>};
};

export class ObsidianVault implements VaultClient {
  timing?:TransferTimings;
  private timed<T>(name:string,operation:()=>Promise<T>) {
    return this.timing?this.timing.timed(name,operation):operation();
  }
  private stat(...args:Parameters<App['vault']['adapter']['stat']>) {
    return this.timed('adapterStat',()=>this.app.vault.adapter.stat(...args));
  }
  private readBinary(...args:Parameters<App['vault']['adapter']['readBinary']>) {
    return this.timed('adapterRead',()=>this.app.vault.adapter.readBinary(...args));
  }
  private readText(...args:Parameters<App['vault']['adapter']['read']>) {
    return this.timed('adapterRead',()=>this.app.vault.adapter.read(...args));
  }
  private appendBinary(...args:Parameters<App['vault']['adapter']['appendBinary']>) {
    return this.timed('adapterAppend',()=>this.app.vault.adapter.appendBinary(...args));
  }
  private copy(...args:Parameters<App['vault']['adapter']['copy']>) {
    return this.timed('adapterCopy',()=>this.app.vault.adapter.copy(...args));
  }
  private inventory=new Map<string,string>();
  readonly inventoryErrors=new Set<string>();
  private nextVerification=Date.now()+60000;
  private lastVerifiedPath='';
  private verificationPassStarted=Date.now();
  constructor(private app:App) {}
  assertStagingSupport():void {
    if(typeof this.app.vault.adapter.appendBinary!=='function')throw new Error('BetterSync requires Obsidian 1.12.3 or later for safe attachment transfers.');
  }
  private stagePath(id:string):string {
    if(!/^[A-Za-z0-9_-]{43}$/.test(id))throw new Error('Invalid staging identity.');
    return '.trash/bettersync/stage5-'+id;
  }
  /** Native lookups may resolve another spelling. Check directory entries,
   * including ancestors, but only where the requested component resolves.
   * Distinct names on a case-sensitive volume remain independent paths.
   */
  async blockingEntry(path:string):Promise<{path:string;caseOnly:boolean}|undefined> {
    const adapter=this.app.vault.adapter;
    const targetPath=path.replace(/\/$/,'');
    let parent='';
    for(const name of targetPath.split('/')) {
      const target=parent?parent+'/'+name:name;
      const stat=await this.stat(target);
      if(!stat)return;
      const listing=await adapter.list(parent);
      const folder=stat.type==='folder';
      const entries=folder?listing.folders:listing.files;
      if(!entries.includes(target)) {
        const alias=entries.find(entry=>entry.toLowerCase()===target.toLowerCase());
        if(alias)return {path:alias+(folder?'/':''),caseOnly:true};
      }
      if(folder!==(target!==targetPath||path.endsWith('/')))
        return {path:target+(folder?'/':''),caseOnly:false};
      parent=target;
    }
  }
  async aliasesLocalPath(path:string):Promise<boolean> {
    return (await this.blockingEntry(path))?.caseOnly===true;
  }
  private async inspectionBytes(path:string) {
    const stat=await this.stat(path);
    if(!stat||stat.type!=='file'||stat.size>MAX_FILE_BYTES)throw new Error('Missing or oversized staged file.');
    const bytes=await this.readBinary(path);
    if(bytes.byteLength>MAX_FILE_BYTES)throw new Error('File exceeds 200 MiB.');
    return bytes;
  }
  private async installedDigest(path:string) {
    const bytes=await this.inspectionBytes(path);
    return (await this.timed('installedBaselineHash',()=>hashAsync(bytes,this.timing)))!;
  }
  private async inspectStage(id:string):Promise<FileInspection> {
    const bytes=await this.inspectionBytes(this.stagePath(id));
    const raw=await this.timed('stagingRawHash',()=>rawHashAsync(bytes,this.timing));
    const digest=(await this.timed('stagingBaselineHash',()=>hashAsync(bytes,this.timing)))!;
    return {size:bytes.byteLength,raw,digest};
  }
  readonly staging:BinaryStaging={
    sweep:async owned=>{
      const dir='.trash/bettersync',adapter=this.app.vault.adapter;
      if(!await adapter.exists(dir))return;
      for(const path of (await adapter.list(dir)).files) {
        const id=path.slice((dir+'/stage5-').length);
        if(/^[A-Za-z0-9_-]{43}$/.test(id)&&path===this.stagePath(id)&&!owned.has(id))
          await this.staging.remove(id);
      }
    },
    reset:async id=>{this.assertStagingSupport();const p=this.stagePath(id);await this.parents(p);await this.app.vault.adapter.writeBinary(p,new ArrayBuffer(0));},
    append:async(id,bytes)=>{this.assertStagingSupport();if(bytes.byteLength>256*1024)throw new Error('Oversized staging append.');await this.appendBinary(this.stagePath(id),bytes);},
    read:async id=>{const p=this.stagePath(id),s=await this.stat(p);if(!s||s.size>MAX_FILE_BYTES)throw new Error('Invalid stage.');return this.readBinary(p);},
    readText:async id=>this.readText(this.stagePath(id)),
    size:async id=>(await this.stat(this.stagePath(id)))?.size??null,
    inspect:async id=>this.inspectStage(id),
    remove:async id=>{const p=this.stagePath(id);if(await this.app.vault.adapter.exists(p))await this.app.vault.adapter.remove(p);},
    install:async(path,id,expected,digest,mtime,client)=>this.installStaged(path,id,expected,digest,mtime,client),
    deleteLocal:async(path,expected,client)=>this.deleteStaged(path,expected,client)
  };
  private async preserveDisk(path:string,source:string,digest:string,client:string):Promise<string> {
    const dot=path.lastIndexOf('.'),ext=dot>path.lastIndexOf('/')?path.slice(dot):'',stem=ext?path.slice(0,-ext.length):path;
    const name=stem+'.sync-conflict-'+client.slice(0,8)+'-'+digest.slice(0,24);
    for(let i=0;i<100;i++) {
      const candidate=name+(i?'-'+i:'')+ext;
      if(await this.app.vault.adapter.exists(candidate)) {if((await this.installedDigest(candidate))===digest)return candidate;continue;}
      await this.parents(candidate);
      try {await this.copy(source,candidate);}
      catch(error) {if(await this.app.vault.adapter.exists(candidate))continue;throw error;}
      if((await this.installedDigest(candidate))!==digest)throw new Error('Conflict copy verification failed.');return candidate;
    }
    throw new Error('Could not preserve conflict.');
  }
  private async installStaged(path:string,id:string,expected:string|null,digest:string,mtime:number,client:string) {
    if(!this.isAllowed(path)||markdown(path)||path.endsWith('/'))throw new Error('Unsupported staged destination.');
    const a=this.app.vault.adapter,backup=this.recoveryPath(path),conflicts:string[]=[];
    if(await this.aliasesLocalPath(path))throw new Error('Another spelling occupies this path.');
    await this.parents(path);await this.parents(backup);
    // Recover the captured original before inspecting/accepting the destination.
    if(await a.exists(backup)) {
      const old=await this.installedDigest(backup);
      if(old!==expected)conflicts.push(await this.preserveDisk(path,backup,old,client));
      if(!await a.exists(path))await this.copy(backup,path);
      await a.remove(backup);
    }
    const stat=await this.stat(path);
    if(stat&&stat.type!=='file')throw new Error('A folder occupies the destination.');
    if(stat&&(await this.installedDigest(path))===digest)return {matched:true,conflicts};
    if(stat) {
      await this.captureForRecovery(path,backup);
      const captured=await this.installedDigest(backup);
      if(captured!==expected)conflicts.push(await this.preserveDisk(path,backup,captured,client));
    }
    try {await this.copy(this.stagePath(id),path);}
    catch(error) {if(error&&typeof error==='object'&&'code' in error&&error.code==='EEXIST')return {matched:false,conflicts};throw error;}
    await this.appendBinary(path,new ArrayBuffer(0),{mtime});
    if((await this.installedDigest(path))!==digest)return {matched:false,conflicts};
    if(await a.exists(backup))await a.remove(backup);
    return {matched:true,conflicts};
  }
  private async deleteStaged(path:string,expected:string|null,client:string):Promise<string[]> {
    if(!this.isAllowed(path)||markdown(path)||path.endsWith('/'))throw new Error('Unsupported staged deletion.');
    const a=this.app.vault.adapter,backup=this.recoveryPath(path),conflicts:string[]=[];
    await this.parents(backup);
    // A previous replacement or deletion may have captured edits before termination.
    if(await a.exists(backup)) {
      const captured=await this.installedDigest(backup);
      if(captured!==expected)conflicts.push(await this.preserveDisk(path,backup,captured,client));
      await a.trashLocal(backup);
    }
    if(await this.blockingEntry(path))return conflicts;
    const stat=await this.stat(path);
    // A file tombstone must not remove a replacement directory.
    if(!stat||stat.type!=='file')return conflicts;
    await this.captureForRecovery(path,backup);
    const captured=await this.installedDigest(backup);
    if(captured!==expected)conflicts.push(await this.preserveDisk(path,backup,captured,client));
    await a.trashLocal(backup);
    // Any new file created at the original path stays dirty for the next cycle.
    return conflicts;
  }
  // A cheap change hint for a source already checked by read(). A final exact-path
  // read and digest still protect against aliases and timestamp-preserving writes.
  async sourceStat(path:string):Promise<{size:number;mtime:number}|null> {
    if(!this.isAllowed(path))throw new Error('Unsupported path.');
    const stat=await this.stat(path);
    return stat?.type==='file'?{size:stat.size,mtime:stat.mtime}:null;
  }
  async fileSize(path:string):Promise<number|null> {
    if(!this.isAllowed(path))throw new Error('Unsupported path.');
    if(await this.blockingEntry(path))return null;
    const stat=await this.stat(path);
    return stat?.type==='file'?stat.size:null;
  }
  async matchLocalContent(path:string,size:number,raw:string):Promise<LocalContentMatch|undefined> {
    if(!this.isAllowed(path)||path.endsWith('/')||size>MAX_FILE_BYTES)return;
    const text=markdown(path);
    const inspect=async()=>{
      if(await this.blockingEntry(path))return;
      // A previous interrupted replacement can own edits even if the live file matches.
      if(!text&&await this.app.vault.adapter.exists(this.recoveryPath(path)))return;
      const stat=await this.stat(path);
      return stat?.type==='file'&&stat.size===size?stat:undefined;
    };
    const before=await inspect();
    if(!before)return;
    const {mtime,ctime}=before;
    const stillCurrent=async()=>{
      const now=await inspect();
      return !!now&&now.mtime===mtime&&now.ctime===ctime;
    };
    // Compare actual disk bytes. Decoding and re-encoding Markdown first can
    // hide malformed UTF-8, which is not a match for the authenticated bytes.
    const bytes=await this.readBinary(path);
    if(bytes.byteLength!==size||await rawHashAsync(bytes,this.timing)!==raw)return;
    if(text) {
      let disk:string;
      try {disk=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);}
      catch {return;}
      if(this.hasPendingEditorChanges(path,disk))return;
    }
    const digest=text?raw:(await hashAsync(bytes,this.timing))!;
    if(await stillCurrent())return {digest,stillCurrent};
  }
  isAllowed(path:string):boolean {
    const config=(this.app.vault.configDir??'.obsidian').normalize('NFC').toLowerCase().replace(/\/$/,'');
    const target=path.normalize('NFC').toLowerCase().replace(/\/$/,'');
    return syncPath(path) && target!==config && !target.startsWith(config+'/');
  }
  inventoryHas(path:string):boolean {return this.inventory.has(path);}
  inventoryUnavailable(path:string):boolean {
    const name=path.replace(/\/$/,'');
    for(const failed of this.inventoryErrors)if(!failed||name===failed||name.startsWith(failed+'/'))return true;
    return false;
  }
  async scanChanges(full=false):Promise<string[]> {
    const next=new Map<string,string>(), changed=new Set<string>();
    this.inventoryErrors.clear();
    const failed=(path:string)=>{this.inventoryErrors.add(path);};
    const record=(path:string,signature:string)=>{
      next.set(path,signature);
      if(full||this.inventory.get(path)!==signature)changed.add(path);
    };
    await this.walk('',async (path,listing)=>{
      if(listing) {
        // A retained directory may become empty or gain a visible child.
        const visible=listing.files.some(p=>this.isAllowed(p))||listing.folders.some(p=>this.isAllowed(p));
        record(path,visible?'visible':listing.files.length||listing.folders.length?'excluded':'empty');
      } else {
        const stat=await this.stat(path);
        if(stat)record(path,stat.mtime+':'+stat.size);
      }
    },failed);
    for(const [path,signature] of this.inventory)if(!next.has(path)) {
      if(this.inventoryUnavailable(path))next.set(path,signature);
      else changed.add(path);
    }
    // Recheck one file per minute even if an external writer kept size and mtime.
    if(Date.now()>=this.nextVerification) {
      let first:string|undefined,after:string|undefined;
      for(const path of next.keys()) {
        if(path.endsWith('/')||this.inventoryUnavailable(path))continue;
        if(first===undefined||path<first)first=path;
        if(path>this.lastVerifiedPath&&(after===undefined||path<after))after=path;
      }
      if(after===undefined && Date.now()-this.verificationPassStarted>=3600000) {
        after=first;this.verificationPassStarted=Date.now();
      }
      if(after!==undefined){changed.add(after);this.lastVerifiedPath=after;}
      this.nextVerification=Date.now()+60000;
    }
    this.inventory=next;
    return [...changed];
  }
  async directoryContents(path:string,retained:(child:string)=>boolean):Promise<'absent'|'empty'|'excluded'|'visible'> {
    if(!path.endsWith('/')||!this.isAllowed(path))throw new Error('Unsupported directory.');
    const dir=path.slice(0,-1);
    if(await this.blockingEntry(path)||(await this.stat(dir))?.type!=='folder')return 'absent';
    const {files,folders}=await this.app.vault.adapter.list(dir);
    if(files.some(p=>this.isAllowed(p))||folders.some(p=>this.isAllowed(p)&&!retained(p+'/')))return 'visible';
    return files.length||folders.length?'excluded':'empty';
  }
  private hasPendingEditorChanges(path:string,disk:string):boolean {
    for(const leaf of this.app.workspace.getLeavesOfType('markdown')) {
      const view=leaf.view;
      if(view instanceof MarkdownView && view.file?.path===path && view.getMode()==='source' && view.editor.getValue()!==disk) return true;
    }
    return false;
  }
  private async walk(dir:string,visit:(path:string,listing?:{files:string[];folders:string[]})=>Promise<void>,
    failed?:(path:string)=>void):Promise<void> {
    let listing;
    try {listing=await this.app.vault.adapter.list(dir);}
    catch(error){if(!failed)throw error;failed(dir);return;}
    if(dir)await visit(dir+'/',listing);
    for(const file of listing.files)if(this.isAllowed(file)) {
      try {await visit(file);}
      catch(error){if(!failed)throw error;failed(file);}
    }
    for(const folder of listing.folders)if(this.isAllowed(folder))await this.walk(folder,visit,failed);
  }
  async listFiles():Promise<string[]> {
    const result:string[]=[];
    await this.walk('',async path=>{result.push(path);});
    return result;
  }
  async modificationTime(path:string):Promise<number|undefined> {
    if(!this.isAllowed(path)) throw new Error('Unsupported path.');
    if(await this.blockingEntry(path))return undefined;
    const stat=await this.stat(path);
    return stat?.type==='file' ? Math.trunc(stat.mtime) : undefined;
  }
  async read(path:string):Promise<Content|null> {
    if(!this.isAllowed(path)) throw new Error('Unsupported path.');
    const diskPath=path.endsWith('/')?path.slice(0,-1):path;
    if(await this.blockingEntry(path))return null;
    const stat=await this.stat(diskPath);
    if(!stat)return null;
    // Records distinguish file and directory identities at the same OS path.
    // Replacing one type deletes the old identity; it does not delete the new one.
    if(path.endsWith('/')) return stat.type==='folder'?'directory':null;
    if(stat.type!=='file')return null;
    if(stat.size>MAX_FILE_BYTES)throw new Error('File exceeds 200 MiB.');
    if(!markdown(path))return this.readBinary(path);
    const file=this.app.vault.getAbstractFileByPath(path);
    if(!file||file.path!==path)return this.readText(path);
    if(file instanceof TFile) return this.app.vault.read(file);
    if(file) throw new Error('A folder occupies this note path.');
    return null;
  }
  private async parents(path:string):Promise<void> {
    const parts=path.split('/');parts.pop();let current='';
    for(const part of parts) {
      current=current?current+'/'+part:part;
      const existing=await this.stat(current);
      if(existing && existing.type!=='folder') throw new Error('A file occupies a required folder path.');
      if(!existing) {
        try {await this.app.vault.adapter.mkdir(current);}
        catch(error) {if((await this.stat(current))?.type!=='folder') throw error;}
      }
    }
  }
  private recoveryPath(path:string):string {return '.trash/bettersync/'+hash(path);}
  private async captureForRecovery(path:string,backup:string):Promise<void> {
    const adapter=this.app.vault.adapter as RecoveryAdapter;
    const native=Platform.isDesktopApp?adapter.fsPromises:adapter.fs;
    const rename=native?.rename,queue=adapter.queue,fullPath=adapter.getFullPath;
    const exists=adapter._exists,reconcile=adapter.reconcileInternalFile;
    if(!rename||!queue||!fullPath||!exists||!reconcile)
      throw new Error('This Obsidian adapter cannot safely capture a file without updating links.');
    await queue.call(adapter,async()=>{
      const source=fullPath.call(adapter,path),destination=fullPath.call(adapter,backup);
      if(await exists.call(adapter,destination))throw new Error('Binary recovery destination is occupied.');
      // Keep the same atomic capture and deterministic journal path. Reconcile
      // the source only, as trashLocal does, instead of emitting a rename to .trash.
      await rename.call(native,source,destination);
      await reconcile.call(adapter,path);
    });
  }
  /** copy refuses an existing destination, unlike an asynchronous raw write. */
  private async createUnindexed(path:string,content:Content):Promise<void> {
    const adapter=this.app.vault.adapter;
    const nonce=Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join('');
    const staging='.trash/bettersync/stage-'+nonce;
    await this.parents(staging);
    try {
      if(markdown(path))await adapter.write(staging,content as string);
      else await adapter.writeBinary(staging,typeof content==='string'?decodeBinary(content):content);
      await this.copy(staging,path);
    } finally {if(await adapter.exists(staging))await adapter.remove(staging);}
  }
  async recoverIncoming(path:string,expected:string|null,preserve:(content:Content)=>Promise<void>):Promise<void> {
    if(!this.isAllowed(path)) throw new Error('Unsupported path.');
    if(path.endsWith('/') || markdown(path))return;
    const adapter=this.app.vault.adapter,backup=this.recoveryPath(path);
    if(!await adapter.exists(backup))return;
    const content=await this.readBinary(backup);
    // A write just before the rename is now in the recovery file. Preserve it
    // before clearing that file, even if the remote version is already installed.
    const aliased=await this.aliasesLocalPath(path);
    if(aliased||await hashAsync(content)!==expected)await preserve(content);
    if(!aliased&&!await adapter.exists(path)) {
      try {await this.copy(backup,path);}
      catch(error) {if(!await adapter.exists(path))throw error;}
    }
    await adapter.remove(backup);
  }
  async create(path:string,content:Content,mtime?:number):Promise<void> {
    if(!this.isAllowed(path)) throw new Error('Unsupported path.');
    validateContent(path,content);
    const target=path.endsWith('/')?path.slice(0,-1):path;
    if(await this.aliasesLocalPath(path))throw new Error('Another spelling occupies this path.');
    if(await this.app.vault.adapter.exists(target))throw new Error('Path exists.');
    await this.parents(target);
    if(path.endsWith('/')) {await this.app.vault.adapter.mkdir(target);return;}
    if(mtime!==undefined) {await this.createTimestampedFile(path,content,mtime);return;}
    if(markdown(path) && !path.split('/').some(p=>p.startsWith('.')))await this.app.vault.create(path,content as string);
    else await this.createUnindexed(path,content);
  }
  private async createTimestampedFile(path:string,content:Content,mtime:number):Promise<void> {
    // Vault creation supports write options and rejects existing destinations.
    if(markdown(path))await this.app.vault.create(path,content as string,{mtime});
    else await this.app.vault.createBinary(path,typeof content==='string'?decodeBinary(content):content,{mtime});
  }
  private async removeEmptyDirectory(path:string):Promise<void> {
    const adapter=this.app.vault.adapter;
    try {await adapter.rmdir(path,false);return;}
    catch(error) {
      const code=error&&typeof error==='object'&&'code' in error?error.code:undefined;
      if(!Platform.isDesktopApp || !(adapter instanceof FileSystemAdapter) || (code!=='ERR_FS_EISDIR'&&code!=='EPERM'))throw error;
    }
    // Native rmdir atomically refuses a child created after the earlier list.
    const {rmdir}=await import('node:fs/promises');
    try {await rmdir(adapter.getFullPath(path));}
    catch(error) {
      if(error&&typeof error==='object'&&'code' in error&&error.code==='ENOENT')return;
      throw error;
    }
  }
  async compareAndSet(path:string,expected:string|null,content:Content|null,mtime?:number):Promise<boolean> {
    if(!this.isAllowed(path)) throw new Error('Unsupported path.');
    if(content!==null)validateContent(path,content);
    if(await this.aliasesLocalPath(path))return content===null&&expected===null;
    const indexed=this.app.vault.getAbstractFileByPath(path);
    if(path.endsWith('/') || !markdown(path) || indexed?.path!==path) {
      if(await hashAsync(await this.read(path))!==expected)return false;
      const target=path.endsWith('/')?path.slice(0,-1):path;
      const stat=await this.stat(target);
      if(stat && (stat.type==='folder')!==path.endsWith('/')) {
        // A tombstone for the previous type must leave its replacement alone.
        return content===null;
      }
      if(await this.aliasesLocalPath(path))return content===null&&expected===null;
      if(content===null) {
        if(!await this.app.vault.adapter.exists(target))return true;
        if(path.endsWith('/')) {const children=await this.app.vault.adapter.list(target);if(children.files.length||children.folders.length)throw new Error('Directory is not empty.');await this.removeEmptyDirectory(target);}
        else await this.app.vault.adapter.trashLocal(target);
      } else if(expected===null)await this.create(path,content,mtime);
      else if(!path.endsWith('/')) {
        const adapter=this.app.vault.adapter;
        if(markdown(path)) {
          let matched=false;
          await adapter.process(path,current=>{
            if(hash(current)!==expected)return current;
            matched=true;return content as string;
          },mtime===undefined?undefined:{mtime});
          return matched;
        }
        const backup=this.recoveryPath(path);
        await this.parents(backup);
        if(await adapter.exists(backup))throw new Error('Binary recovery must finish before replacement.');
        await this.captureForRecovery(path,backup);
        // The rename captures the actual bytes, including edits since the check.
        // Leave them journaled for recovery on mismatch, failure or a crash.
        if(await hashAsync(await this.readBinary(backup))!==expected)return false;
        try {
          if(mtime===undefined)await this.createUnindexed(path,content);
          else await this.createTimestampedFile(path,content,mtime);
        }
        catch(error) {if(await adapter.exists(path))return false;throw error;}
        await adapter.remove(backup);
      }
      return true;
    }
    const file=this.app.vault.getAbstractFileByPath(path);
    if(!file) {
      if(expected!==null) return false;
      if(content===null) return true;
      try {await this.create(path,content,mtime);return true;}
      catch(error) {if(this.app.vault.getAbstractFileByPath(path)) return false;throw error;}
    }
    if(file.path!==path)return false;
    if(!(file instanceof TFile)) throw new Error('A folder occupies this note path.');
    if(content===null) {
      const disk=await this.app.vault.read(file);
      if(hash(disk)!==expected || this.hasPendingEditorChanges(path,disk) || file.path!==path || await this.aliasesLocalPath(path)) return false;
      // Obsidian has no atomic compare-and-trash API. Retain deleted notes in
      // the vault trash as a final recovery layer; never permanently delete.
      await this.app.vault.trash(file,false);return true;
    }
    let matched=false;
    await this.app.vault.process(file,current=>{
      if(file.path!==path || hash(current)!==expected || this.hasPendingEditorChanges(path,current)) return current;
      matched=true;return content as string;
    },mtime===undefined?undefined:{mtime});
    return matched;
  }
}
