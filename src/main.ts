import {Notice, Modal, Plugin, requestUrl, TFolder} from 'obsidian';
import {CouchHttp} from './couch-http';
import {withTimeout} from './http';
import {freshState, StateStore} from './local-state';
import {StateFiles, StateRecoveryRequired, stateReference, validState, type StateReference} from './state-files';
import {hash} from './paths';
import {defaults, BetterSyncSettings, confirmSetup, confirmDeletions, encryptionCode, type Settings} from './settings';
import {SyncEngine} from './sync-engine';
import {ObsidianVault} from './vault-client';
import {SyncFailure, type LocalSyncState, type SyncStatus} from './types';
import {nextRetry} from './retry-delay';
import {PersistentSetupStorage} from './setup-storage';
import {EncryptionSetup,generateRecoveryCode,validateConfiguration,type SetupIntent} from './encryption-setup';
import {ObsidianSecrets} from './obsidian-secrets';
import {CouchConfiguration} from './couch-configuration';
import {EncryptedRemote} from './encrypted-remote';
import {storeCredential} from './credential-storage';
import {SyncActivity, activityFailure} from './sync-activity';
import {SyncActivityModal} from './sync-activity-modal';
interface Saved {settings:Settings; stateReference?:StateReference; encryptionSetup?:SetupIntent; state?:LocalSyncState}
const record=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);
const nonempty=(value:unknown)=>typeof value==='string'&&value.length>0;
function validSaved(value:unknown):value is Saved {
  if(!record(value)||!record(value.settings))return false;
  const {settings,stateReference:ref,state,encryptionSetup:setup}=value;
  if(!['url','database','username','password'].every(k=>typeof settings[k]==='string')
    ||typeof settings.enabled!=='boolean'||(settings.passwordSecret!==undefined&&!nonempty(settings.passwordSecret)))return false;
  if(ref!==undefined&&(!record(ref)||!nonempty(ref.binding)||!nonempty(ref.clientId)))return false;
  if(state!==undefined&&!validState(state))return false;
  if(setup!==undefined) {
    if(!record(setup)||setup.version!==1||!nonempty(setup.binding)||!nonempty(setup.vault)||!nonempty(setup.secretName)
      ||(setup.phase!=='prepared'&&setup.phase!=='ready')||(setup.operation!=='create'&&setup.operation!=='join'))return false;
    if(setup.configuration!==undefined)validateConfiguration(setup.configuration);
    else if(setup.phase==='prepared'&&setup.operation==='create')return false;
  }
  return true;
}
export default class BetterSync extends Plugin {
  settings:Settings={...defaults};
  status:SyncStatus='Synced';
  private state?:LocalSyncState;
  private legacyState?:LocalSyncState;
  private stateRef?:StateReference;
  private stateFiles?:StateFiles;
  private committedConfig?:string;
  private encryptionSetup?:SetupIntent;
  private setupStorage!:PersistentSetupStorage;
  private engine?:SyncEngine;
  private settingsTab!:BetterSyncSettings;
  private statusEl!:HTMLElement;
  private statusButton!:HTMLButtonElement;
  private activity=new SyncActivity();
  private activityModal?:SyncActivityModal;
  private timer?:number;
  private startupTimer?:number;
  private writes:Promise<void>=Promise.resolve();
  private config:Promise<void>=Promise.resolve();
  private unloaded=false;
  private transport?:ReturnType<typeof withTimeout>;
  async onload():Promise<void> {
    let saved:Saved|null=null;
    try {
      const raw:unknown=await this.loadData();
      if(raw===null) {
        // Some hosts return null for unreadable data as well as a missing file.
        if(await this.app.vault.adapter.exists(this.pluginDir()+'/data.json')||await this.progressFiles().hasArtifacts())
          throw new Error();
      } else {
        if(!validSaved(raw))throw new Error();
        saved=raw;
      }
    } catch {
      if(this.unloaded)return;
      this.status='Sync error';
      new Notice('BetterSync paused: configuration (data.json) is missing, invalid, or could not be read. Keep the local configuration and progress files for recovery, then reload BetterSync after restoring the configuration.',0);
      return;
    }
    if(this.unloaded)return;
    this.settings={...defaults,...saved?.settings};this.state=this.legacyState=saved?.state;
    this.stateRef=saved?.stateReference;
    this.encryptionSetup=saved?.encryptionSetup;
    if(saved&&!this.legacyState)this.committedConfig=JSON.stringify({settings:saved.settings,
      stateReference:this.stateRef,encryptionSetup:this.encryptionSetup});
    this.setupStorage=new PersistentSetupStorage(this.encryptionSetup??null,intent=>this.persist(intent));
    this.statusEl=this.addStatusBarItem();this.settingsTab=new BetterSyncSettings(this.app,this);this.addSettingTab(this.settingsTab);
    this.statusButton=this.statusEl.createEl('button',{cls:'clickable-icon'});
    this.statusButton.setAttribute('aria-label','Open BetterSync activity');
    this.setStatus(this.settings.enabled?'Syncing…':'Synced');
    this.registerDomEvent(this.statusButton,'click',()=>this.showActivity());
    this.addCommand({id:'sync-activity',name:'Show sync activity',callback:()=>this.showActivity()});
    this.addCommand({id:'retry-sync',name:'Retry sync',callback:()=>void this.retry()});
    const change=(path:string)=>{void this.engine?.changed(path).catch(()=>this.setStatus('Sync error'));};
    const entry=(file:{path:string})=>file.path+(file instanceof TFolder?'/':'');
    this.registerEvent(this.app.vault.on('create',file=>change(entry(file))));
    this.registerEvent(this.app.vault.on('modify',file=>change(file.path)));
    this.registerEvent(this.app.vault.on('delete',file=>{
      change(entry(file));
      for(const path of Object.keys(this.state?.files??{})) if(path.startsWith(file.path+'/')) change(path);
    }));
    this.registerEvent(this.app.vault.on('rename',(file,oldPath)=>{
      change(oldPath+(file instanceof TFolder?'/':''));change(entry(file));
      // A folder rename changes the paths of its descendant notes without
      // necessarily emitting one event for each child on every platform.
      for(const path of Object.keys(this.state?.files??{})) if(path.startsWith(oldPath+'/')) change(path);
      for(const note of this.app.vault.getAllLoadedFiles()) if(note.path.startsWith(file.path+'/')) change(entry(note));
    }));
    this.registerDomEvent(document,'visibilitychange',()=>{if(!document.hidden) void this.resume();});
    this.registerDomEvent(window,'online',()=>void this.resume());
    this.app.workspace.onLayoutReady(()=>{if(!this.unloaded) void this.configure(this.settings);});
  }
  private setStatus(status:SyncStatus):void {
    this.status=status;this.statusButton.setText(`BetterSync: ${status}`);
    this.statusEl.hidden=!this.settings.enabled;this.settingsTab.showStatus(status);
  }
  showActivity():void {
    this.activityModal?.close();
    this.activityModal=new SyncActivityModal(this.app,this.activity,()=>this.settings.enabled?this.status:'Sync is disabled.',()=>this.retry());
    this.activityModal.open();
  }
  private setupIssue(failure?:string):void {
    this.activity.accept({type:'issue',scope:'setup',failure});
  }
  private pluginDir():string {
    return this.manifest.dir??this.app.vault.configDir+'/plugins/'+this.manifest.id;
  }
  private progressFiles():StateFiles {
    return this.stateFiles??=new StateFiles(this.app.vault.adapter,this.pluginDir());
  }
  private persist(setup?:SetupIntent,reference?:StateReference):Promise<void> {
    const snapshot:Saved={settings:{...this.settings}};
    // Passwords are runtime-only once a verified secret reference exists.
    if(snapshot.settings.passwordSecret)snapshot.settings.password='';
    const setupSnapshot=setup?structuredClone(setup):undefined;
    const next=this.writes.then(async()=>{
      // Resolve setup at execution time: a settings save queued before a setup
      // commit must not subsequently erase the newly committed intent.
      const legacy=this.legacyState;
      if(legacy)await this.progressFiles().migrate(legacy);
      snapshot.stateReference=reference??(legacy?stateReference(legacy):this.stateRef);
      snapshot.encryptionSetup=setupSnapshot??this.encryptionSetup;
      const serialized=JSON.stringify(snapshot);
      if(legacy||serialized!==this.committedConfig) {
        await this.saveData(snapshot);
        this.committedConfig=serialized;
      }
      this.legacyState=undefined;
      this.stateRef=snapshot.stateReference;
      if(setupSnapshot) this.encryptionSetup=setupSnapshot;
    });this.writes=next.catch(()=>{});return next;
  }
  async showRecoveryCode():Promise<void> {
    await this.config;
    try {
      if(!this.encryptionSetup)throw new Error();
      const code=await new ObsidianSecrets(this.app).get(this.encryptionSetup.secretName);
      if(!code)throw new Error();
      const modal=new Modal(this.app);
      modal.onOpen=()=>{
        modal.contentEl.createEl('h2',{text:'Recovery code'});
        modal.contentEl.createEl('p',{text:'Keep this code private. Anyone with it and database access can read your synced files.'});
        const field=modal.contentEl.createEl('textarea');field.value=code;field.readOnly=true;field.spellcheck=false;field.rows=4;
      };
      modal.onClose=()=>modal.contentEl.empty();modal.open();
    }catch{new Notice('The recovery code is unavailable. Restore it from your saved copy.');}
  }
  private client():CouchHttp {
    return new CouchHttp(this.settings,this.http());
  }
  private http() {
    return this.transport??=withTimeout(async(url,method,headers,body,responseType)=>{
      const response=await requestUrl({url,method,headers,body,throw:false});
      if(responseType==='binary')return {status:response.status,arrayBuffer:response.arrayBuffer};
      let json:unknown;try{json=response.json;}catch{json=null;}
      return {status:response.status,json};
    });
  }
  async setupEncryption():Promise<void> {
    const operation=this.config.then(async()=>{
      if(this.unloaded)return;
      if(!this.encryptionSetup && (this.stateRef||this.state?.initialized||this.state?.setup)) {
        new Notice('Use a fresh local vault and empty database to move from plaintext sync to encryption.');return;
      }
      if(this.timer!==undefined){window.clearInterval(this.timer);this.timer=undefined;}
      await this.engine?.stop();this.engine=undefined;
      try {
        const secrets=new ObsidianSecrets(this.app),remote=new CouchConfiguration(this.settings,this.http());
        const binding=hash(this.settings.url.replace(/\/$/,'')+'\n'+this.settings.database)!;
        const setup=new EncryptionSetup(binding,this.setupStorage,secrets,remote);
        const existing=await remote.getConfiguration();
        const joining=!!existing||!!this.encryptionSetup;
        if(!joining)await remote.assertEmpty();
        const code=await encryptionCode(this.app,joining?undefined:generateRecoveryCode());
        if(!code||this.unloaded)return;
        if(joining)await setup.join(code);else await setup.createConfirmed(code);
        new Notice('Encryption setup saved. Enable Sync to transfer files.');
      }catch{this.setStatus('Sync error');new Notice('Could not complete encryption setup. Check the connection and recovery code, then retry.');}
    });
    this.config=operation.catch(()=>this.setStatus('Sync error'));
    await this.config;
    if(this.settings.enabled&&!this.unloaded)await this.configure({});
  }
  configure(patch:Partial<Settings>, startupFailures=0):Promise<void> {
    this.clearStartupRetry();
    const operation=this.config.then(async()=>{
      if(this.unloaded) return;
      this.clearStartupRetry();
      const settings={...this.settings,...patch};
      // Disable must always stop network activity, even if the secret store is
      // unavailable. Never require a key read to honor the user's stop request.
      if(!settings.enabled) {
        if(this.timer!==undefined){window.clearInterval(this.timer);this.timer=undefined;}
        await this.engine?.stop();this.engine=undefined;
      }
      try {
        const needsSecret=settings.enabled || Object.hasOwn(patch,'password') || (!settings.passwordSecret&&!!settings.password);
        const secrets=needsSecret?new ObsidianSecrets(this.app):undefined;
        if((Object.hasOwn(patch,'password') && patch.password!==this.settings.password) || (!settings.passwordSecret && !!settings.password)) {
          settings.passwordSecret=await storeCredential(secrets!,settings.password);
        } else if(settings.passwordSecret&&secrets) {
          const password=await secrets.get(settings.passwordSecret);
          if(password===null)throw new Error();
          settings.password=password;
        }
      }catch{this.setStatus('Sync error');this.setupIssue('Could not access the database password. Check Obsidian secret storage.');new Notice('Could not access the database password. Check Obsidian secret storage or enter the password again.');return;}
      // A client baseline must never be reused against a different database.
      const binding=hash(settings.url.replace(/\/$/,'')+'\n'+settings.database)!;
      if(this.encryptionSetup && this.encryptionSetup.binding!==binding) {
        new Notice('Encryption setup belongs to another database. Keep the same server and database for this vault.');return;
      }
      if(!this.encryptionSetup && ((this.stateRef&&this.stateRef.binding!==binding)
          || (this.state&&this.state.binding!==binding&&(this.state.initialized||this.state.setup)))) {
        new Notice('This installation is already connected to another sync database. Keep the same server and database for this vault.');return;
      }
      if(this.timer!==undefined) {window.clearInterval(this.timer);this.timer=undefined;}
      await this.engine?.stop();this.engine=undefined;
      const previousSettings=this.settings;this.settings={...settings};
      try {await this.persist();} catch {
        this.settings=previousSettings;
        this.setStatus('Sync error');this.setupIssue('Could not save BetterSync configuration or migrate sync progress. Check local storage and retry.');
        return;
      }
      if(!settings.enabled) {this.setStatus('Synced');return;}
      // Encrypted setup is mandatory; there is no plaintext fallback.
      if(!this.encryptionSetup) {
        this.setStatus('Sync error');this.setupIssue('Set up encryption before enabling sync.');new Notice('Set up encryption before enabling Sync. Existing plaintext vaults require a fresh vault and database.');return;
      }
      try {
        const files=this.progressFiles();
        const loaded=await files.load(this.stateRef);
        const setup=new EncryptionSetup(binding,this.setupStorage,new ObsidianSecrets(this.app),new CouchConfiguration(this.settings,this.http()));
        const crypto=await setup.resume();
        if(this.unloaded)return;
        const vault=new ObsidianVault(this.app);
        vault.assertStagingSupport();
        const remote=await EncryptedRemote.connect(this.settings,this.http(),crypto,p=>vault.isAllowed(p));
        if(this.unloaded)return;
        if(loaded&&loaded.binding!==remote.stateBinding)throw new Error('Existing sync progress cannot be reused with this encrypted vault.');
        const state=loaded??freshState(remote.stateBinding);
        if(!loaded)await files.save(state);
        if(!this.stateRef)await this.persist(undefined,stateReference(state));
        this.state=state;
        const store=new StateStore(state,(snapshot,timing)=>files.save(snapshot,timing));
        this.engine=new SyncEngine(vault,remote,store,{
          status:s=>this.setStatus(s),notice:m=>{new Notice(m,8000);},
          activity:event=>this.activity.accept(event),
          confirm:direction=>confirmSetup(this.app,direction),
          confirmDeletions:(count,signal)=>confirmDeletions(this.app,count,signal),
          log:(event,path)=>console.debug('[BetterSync]',event,path??'')
        });
        this.setupIssue();
        try {await this.engine.start();}
        catch(error) {
          await this.engine.stop();
          this.engine=undefined;
          throw error;
        }
        if(!this.unloaded) this.timer=window.setInterval(()=>void this.engine?.tick(),3000);
      }catch(error){
        if(this.unloaded)return;
        if(!this.engine&&error instanceof SyncFailure&&error.kind==='temporary') {
          const retry=nextRetry(startupFailures);
          this.setStatus('Offline');this.setupIssue(activityFailure(error));
          this.startupTimer=window.setTimeout(()=>void this.configure({},retry.failures),retry.delay);
          return;
        }
        this.setStatus('Sync error');this.setupIssue(error instanceof StateRecoveryRequired?error.message:activityFailure(error));
        new Notice(error instanceof Error?error.message:'Could not start sync.');
      }
    });
    this.config=operation.catch(()=>{this.setStatus('Sync error');});return this.config;
  }
  async testConnection():Promise<void> {
    await this.config;
    try {await this.client().request('');new Notice('Connected to the sync server.');}
    catch(error){new Notice(error instanceof Error?error.message:'Could not connect to the sync server.');}
  }
  async retry():Promise<void> {await this.config;if(this.settings.enabled) {if(this.engine)await this.engine.retry();else await this.configure({});}}
  private async resume():Promise<void> {if(this.timer!==undefined)await this.engine?.tick();}
  private clearStartupRetry():void {
    if(this.startupTimer!==undefined){window.clearTimeout(this.startupTimer);this.startupTimer=undefined;}
  }
  onunload():void {
    this.unloaded=true;this.clearStartupRetry();this.activityModal?.close();if(this.timer!==undefined) window.clearInterval(this.timer);void this.engine?.stop();
  }
}
