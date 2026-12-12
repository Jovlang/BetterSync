import {fileId,revision} from './encrypted-protocol';
import type {TransferTimings} from './transfer-timings';
import type {LocalSyncState} from './types';
import {hash,syncPath} from './paths';

export type StateReference=Pick<LocalSyncState,'clientId'|'binding'>;
type Storage={
  exists(path:string):Promise<boolean>;
  read(path:string):Promise<string>;
  write(path:string,data:string):Promise<void>;
};
export class StateRecoveryRequired extends Error {}
type Snapshot={generation:number;state:LocalSyncState;raw:string};
const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const identity=(v:unknown):v is string=>typeof v==='string'&&v.length>0;
const matches=(a:StateReference,b:StateReference)=>a.binding===b.binding&&a.clientId===b.clientId;
export function stateReference({binding,clientId}:StateReference):StateReference {return {binding,clientId};}
export function validState(v:unknown):v is LocalSyncState {
  return object(v)&&v.version===1&&identity(v.binding)&&identity(v.clientId)&&typeof v.initialized==='boolean'
    &&(v.setup===undefined||v.setup==='upload'||v.setup==='download')
    &&(v.feedCheckpointVersion===undefined||v.feedCheckpointVersion===2)
    &&(v.deletionHold===undefined||v.deletionHold===true&&v.initialized)
    &&(typeof v.lastSequence==='string'||Number.isFinite(v.lastSequence))
    &&object(v.files)&&Object.entries(v.files).every(([path,b])=>object(b)&&identity(b.rev)
      &&(b.hash===null||typeof b.hash==='string')
      &&(b.movedTo===undefined||b.hash!==null&&identity(b.movedTo)&&syncPath(b.movedTo)
        &&path!==b.movedTo&&path.endsWith('/')===b.movedTo.endsWith('/'))
      &&(b.retainedDirectory===undefined||b.retainedDirectory===true&&b.hash===null&&path.endsWith('/')))
    &&object(v.incoming)&&Object.values(v.incoming).every(i=>object(i)&&object(i.doc)&&(i.expected===null||typeof i.expected==='string'))
    &&(v.pendingFetch===undefined||object(v.pendingFetch)&&Object.entries(v.pendingFetch).every(([id,rev])=>fileId(id)&&revision(rev)))
    &&['outgoing','transfers','rejected'].every(k=>v[k]===undefined||object(v[k]));
}
const fresh=(s:LocalSyncState)=>!s.initialized&&!s.setup&&s.lastSequence===0
  &&[s.files,s.incoming,s.outgoing,s.transfers,s.rejected,s.pendingFetch].every(map=>!map||Object.keys(map).length===0);

function decode(raw:string):Snapshot|null {
  try {
    const {format,generation,state,digest}=JSON.parse(raw);
    if(format!==1||!Number.isSafeInteger(generation)||generation<1||!validState(state)
      ||digest!==hash(JSON.stringify([generation,state])))return null;
    return {generation,state,raw};
  }catch{return null;}
}

/** Portable Obsidian adapters do not promise atomic replacement or fsync.
 * Keep a verified previous generation before touching the primary. Never
 * replay a potentially stale backup automatically: the vault or server may
 * already reflect operations the backup does not contain. StateStore is the
 * sole writer while the engine runs; startup/migration run before it starts. */
export class StateFiles {
  private readonly primary:string;
  private readonly backup:string;
  private current?:Snapshot;
  private backedUp?:string;
  constructor(private adapter:Storage,dir:string) {
    this.primary=dir+'/sync-state.json';
    this.backup=dir+'/sync-state.backup.json';
  }
  async hasArtifacts():Promise<boolean> {
    return await this.adapter.exists(this.primary)||await this.adapter.exists(this.backup);
  }
  private async inspect(path:string) {
    if(!await this.adapter.exists(path))return {exists:false,snapshot:null};
    return {exists:true,snapshot:decode(await this.adapter.read(path))};
  }
  private async verifiedWrite(path:string,raw:string,timing?:TransferTimings) {
    const start=performance.now();
    await this.adapter.write(path,raw);
    if(await this.adapter.read(path)!==raw)throw new Error('Sync progress could not be verified after writing.');
    timing?.record('verifiedWriteReadback',performance.now()-start);
  }
  async load(ref?:StateReference):Promise<LocalSyncState|undefined> {
    this.current=undefined;this.backedUp=undefined;
    if(ref!==undefined&&(!ref||!identity(ref.binding)||!identity(ref.clientId)))throw new StateRecoveryRequired('Sync paused: the local progress reference is invalid.');
    const {exists,snapshot}=await this.inspect(this.primary).catch(()=>{throw new StateRecoveryRequired('Sync paused: could not read saved progress. Check local storage and retry.');});
    // A damaged or temporarily unreadable backup must not hide a valid primary.
    const backup=await this.inspect(this.backup).catch(()=>({exists:true,snapshot:null}));
    const prior=backup.snapshot;
    if(snapshot&&(
      ref ? matches(snapshot.state,ref)
        && (!prior || !matches(prior.state,ref) || prior.generation<snapshot.generation
          || (prior.generation===snapshot.generation&&prior.raw===snapshot.raw))
        // A crash before writing the configuration reference can only leave a
        // pristine snapshot here; no engine has been allowed to use it yet.
        : snapshot.generation===1&&!backup.exists&&fresh(snapshot.state)
    )){
      this.current=snapshot;
      return snapshot.state;
    }
    if(!ref&&!exists&&!backup.exists)return undefined;
    throw new StateRecoveryRequired(ref&&prior&&matches(prior.state,ref)
      ? 'Sync paused: saved progress is missing or damaged. An older backup is available; keep both files for recovery.'
      : 'Sync paused: saved progress is missing, damaged, or belongs to another installation.');
  }
  async migrate(state:LocalSyncState):Promise<void> {
    // While the legacy copy is still in data.json it is authoritative. A
    // crash here leaves it intact and a restart can repeat the migration.
    this.current=undefined;this.backedUp=undefined;
    await this.save(state);
  }
  async save(state:LocalSyncState,timing?:TransferTimings):Promise<void> {
    const previous=this.current;
    if(!validState(state)||(previous&&!matches(previous.state,state)))throw new Error('Invalid sync progress.');
    const generation=(previous?.generation??0)+1;
    if(!Number.isSafeInteger(generation))throw new Error('Sync progress generation exhausted.');
    // Reuse the exact serialized state for the format-1 digest and envelope.
    // Validate what JSON actually preserved before replacing either file.
    const started=performance.now();
    const stateJson=JSON.stringify(state);
    timing?.record('checkpointSerialize',performance.now()-started);
    const savedState:unknown=JSON.parse(stateJson);
    if(!validState(savedState))throw new Error('Could not encode sync progress.');
    const digest=hash(`[${generation},${stateJson}]`);
    const raw=`{"format":1,"generation":${generation},"state":${stateJson},"digest":${JSON.stringify(digest)}}`;
    timing?.record('checkpointEncodeValidateDigest',performance.now()-started);
    if(previous&&this.backedUp!==previous.raw) {
      await this.verifiedWrite(this.backup,previous.raw,timing);
      // If the primary write tears, retry must not rewrite the only good copy.
      this.backedUp=previous.raw;
    }
    await this.verifiedWrite(this.primary,raw,timing);
    // Do not alias the engine's mutable in-memory state.
    this.current={generation,state:savedState,raw};
  }
}
