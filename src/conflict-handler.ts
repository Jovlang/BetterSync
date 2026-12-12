import {hashAsync} from './paths';
import type {VaultClient, Content, ConflictState} from './types';
// Even an identical synced copy can be edited or deleted by a later feed row.
// Skip its identity, including tombstones and unfinished transfers. An untracked
// matching copy remains reusable after interruption before the original write.
export function* conflictCandidates(path:string,digest:string,state:ConflictState):Generator<string> {
  const dot=path.lastIndexOf('.');
  const extension=dot>path.lastIndexOf('/')?path.slice(dot):'';
  const stem=extension?path.slice(0,-extension.length):path;
  const name=stem+'.sync-conflict-'+state.clientId.slice(0,8)+'-'+digest.slice(0,24);
  let probes=0;
  for(let suffix=0;probes<100;suffix++) {
    const candidate=name+(suffix?'-'+suffix:'')+extension;
    if(state.files[candidate]||state.incoming[candidate]||state.outgoing?.[candidate])continue;
    probes++;
    yield candidate;
  }
}

export async function preserveConflict(vault:VaultClient, path:string, content:Content, state:ConflictState):Promise<string> {
  if(path.endsWith('/')) throw new Error('A directory conflict remains queued for retry.');
  const digest=await hashAsync(content);
  for(const candidate of conflictCandidates(path,digest!,state)) {
    const existing = await vault.read(candidate);
    if (await hashAsync(existing) === digest) return candidate;
    if (existing === null) {
      try { await vault.create(candidate,content); return candidate; }
      catch (error) { if (await vault.read(candidate) === null) throw error; }
    }
  }
  throw new Error('Could not preserve the conflicting note.');
}
