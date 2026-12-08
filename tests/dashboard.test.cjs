const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const path=require('node:path');
function harness(timerOverrides={},deferredEndpoints=[]){
 let ui;const pending=[];const pendingGets=[];const reads=[];
 const bridge={
  apiGet:async(endpoint,params)=>{
   reads.push({endpoint,params});
   if(deferredEndpoints.includes(endpoint)||endpoint==='prompts'||endpoint==='member'||(endpoint==='diagnostics'&&params.action==='export'))return new Promise(resolve=>pendingGets.push({endpoint,params,resolve}));
   if(endpoint==='settings')return {success:true,fields:[],values:{},revision:'settings-initial',providers:[]};
   if(endpoint==='bots')return {success:true,bots:[]};
   return {success:true,groups:[],users:[],logs:[{id:params.bot_id}]};
  },
  apiPost:(endpoint,params)=>new Promise(resolve=>pending.push({endpoint,params,resolve}))
 };
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../pages/dashboard/app.js'),'utf8'),{
  Vue:{ref:value=>({value}),computed:fn=>({get value(){return fn()}}),onMounted:()=>{},onUnmounted:()=>{},createApp:options=>({mount(){ui=options.setup()}})},window:{AstrBotPluginPage:bridge},document:{documentElement:{dataset:{bondTheme:'dark'}}},console,setTimeout,clearTimeout,...timerOverrides
 });
 ui.bots.value=[{bot_id:'10001',scope_mode:'per_group'},{bot_id:'20002',scope_mode:'per_group'}];ui.selectedBot.value='10001';
 return {ui,pending,pendingGets,reads};
}
for(const operation of ['backup','restore']) test(`switching during ${operation} releases flags and ignores old completion`,async()=>{
 const {ui,pending}=harness();
 let old;
 if(operation==='backup')old=ui.backupScope();
 else {ui.restoreName.value='old.db';ui.prepareRestore();old=ui.confirmRestore();}
 assert.equal(ui.backupLoading.value,true);
 ui.selectedBot.value='20002';await ui.selectBot();
 assert.equal(ui.backupLoading.value,false);
 const current=ui.backupScope();assert.equal(ui.backupLoading.value,true);
 pending[0].resolve({success:true,backup_name:'stale.db'});await old;
 assert.equal(ui.backupLoading.value,true);assert.equal(ui.latestBackup.value,'');
 pending[1].resolve({success:true,backup_name:'current.db'});await current;
 assert.equal(ui.backupLoading.value,false);assert.equal(ui.latestBackup.value,'current.db');
});

test('prompt target changes ignore stale kind and group responses',async()=>{
 const {ui,pendingGets}=harness();
 ui.groups.value=[{group_id:'10001',count:1}];
 ui.promptKind.value='behavior';ui.promptLevel.value='global';
 const old=ui.loadPrompts();
 assert.equal(pendingGets.length,1);
 ui.promptKind.value='assessment';ui.promptLevel.value='group';ui.promptGroupId.value='10001';
 const current=ui.loadPrompts();
 assert.equal(pendingGets.length,2);
 pendingGets[0].resolve({success:true,settings:{kind:'behavior',default:'旧',global:{mode:'custom',template:'旧模板'},groups:{}},resolved:'旧生效'});
 await old;
 assert.equal(ui.promptResolved.value,'');
 pendingGets[1].resolve({success:true,settings:{kind:'assessment',default:'默认',global:{mode:'default',template:''},groups:{}},resolved:'新生效'});
 await current;
 assert.equal(ui.promptResolved.value,'新生效');
 assert.equal(ui.promptTemplate.value,'');
 assert.equal(pendingGets[1].params.kind,'assessment');
 assert.equal(pendingGets[1].params.level,'group');
 assert.equal(pendingGets[1].params.group_id,'10001');
});

test('member target changes ignore stale user response',async()=>{
 const {ui,pendingGets}=harness();
 const old=ui.openMember({group_id:'10001',user_id:'u-old'});
 const current=ui.openMember({group_id:'10001',user_id:'u-current'});
 assert.equal(pendingGets.length,2);
 pendingGets[0].resolve({success:true,member:{group_id:'10001',user_id:'u-old',familiarity:1,affinity:2,trust:3,relation_title:'旧成员',tags:[],impression:''}});
 await old;
 assert.equal(ui.memberDetail.value,null);
 pendingGets[1].resolve({success:true,member:{group_id:'10001',user_id:'u-current',familiarity:4,affinity:5,trust:6,relation_title:'当前成员',tags:[],impression:''}});
 await current;
 assert.equal(ui.memberDetail.value.user_id,'u-current');
 assert.equal(ui.memberDetail.value.relation_title,'当前成员');
});

test('saving a default prompt sends an empty template',async()=>{
 const {ui,pending,pendingGets}=harness();
 ui.promptKind.value='behavior';ui.promptLevel.value='global';
 ui.promptMode.value='default';ui.promptTemplate.value='旧自定义内容';
 const save=ui.savePrompt('save');
 assert.equal(pending.length,1);
 assert.equal(pending[0].params.template,'');
 assert.equal(pending[0].params.mode,'default');
 pending[0].resolve({success:true,resolved:'默认生效'});
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(pendingGets.length,1);
 pendingGets[0].resolve({success:true,settings:{kind:'behavior',default:'默认',global:{mode:'default',template:''},groups:{}},resolved:'默认生效'});
 await save;
 assert.equal(ui.promptTemplate.value,'');
});

test('undo completion from an old scope cannot update current state',async()=>{
 const {ui,pending}=harness();
 const old=ui.openUndo({id:1});
 ui.selectedBot.value='20002';
 await ui.selectBot();
 pending[0].resolve({success:false,error:'旧空间错误'});
 await old;
 assert.equal(ui.errorMsg.value,'');
 assert.equal(ui.undoPreview.value,null);
});

test('snapshot handlers are called explicitly from the template',()=>{
 const source=fs.readFileSync(path.join(__dirname,'../pages/dashboard/app.js'),'utf8');
 assert.doesNotMatch(source,/@(?:click|change)="(?:loadPrompts|loadEvaluation)"/);
});

for(const group of ['oc_synthetic_group','A'.repeat(32)]) test(`platform group ${group} can load its prompt`,async()=>{
 const {ui,pendingGets}=harness();
 ui.promptLevel.value='group';ui.promptGroupId.value=group;
 const loaded=ui.loadPrompts();
 assert.equal(pendingGets.length,1);
 assert.equal(pendingGets[0].params.group_id,group);
 pendingGets[0].resolve({success:true,settings:{},resolved:''});
 await loaded;
});

test('platform group with a trailing newline is rejected',async()=>{
 const {ui,pendingGets}=harness();
 ui.promptLevel.value='group';ui.promptGroupId.value='oc_synthetic_group\n';
 await ui.loadPrompts();
 assert.equal(pendingGets.length,0);
});

for(const operation of ['switch','restore']) test(`log tab reloads after ${operation}`,async()=>{
 const {ui,pending,reads}=harness();ui.tab.value='logs';
 if(operation==='switch'){ui.selectedBot.value='20002';await ui.selectBot();}
 else {ui.restoreName.value='saved.db';ui.prepareRestore();const done=ui.confirmRestore();pending[0].resolve({success:true});await done;}
 const request=reads.find(item=>item.endpoint==='logs');
 assert.ok(request);assert.equal(request.params.bot_id,ui.selectedBot.value);
 assert.equal(ui.logs.value[0].id,ui.selectedBot.value);assert.equal(ui.tab.value,'logs');
});


test('global settings save sends only changed fields and survives switching Bot',async()=>{
 const {ui,pending,reads}=harness();
 ui.tab.value='settings';
 ui.detailSettings.value={revision:'v1',values:{timezone:'UTC',memory_days:4},fields:[]};
 ui.detailValues.value={timezone:'UTC',memory_days:5};
 const save=ui.saveSettings();
 assert.equal(JSON.stringify(pending[0].params.values),JSON.stringify({memory_days:5}));
 assert.equal(pending[0].params.bot_id,undefined);assert.equal(pending[0].params.scope_mode,undefined);
 ui.selectedBot.value='20002';await ui.selectBot();
 assert.equal(ui.detailValues.value.memory_days,5);assert.equal(ui.detailLoading.value,true);
 assert.equal(reads.some(item=>item.endpoint==='settings'),false);
 pending[0].resolve({success:true,revision:'v2',values:{memory_days:5},fields:[]});await save;
 assert.equal(ui.detailSettings.value.revision,'v2');
 assert.equal(ui.detailLoading.value,false);
});

for(const operation of ['saveRelation','saveProfile','refreshImpression']) test(`closing during ${operation} releases the editor and ignores the old session`,async()=>{
 const {ui,pending,pendingGets}=harness();
 const member={group_id:'10001',user_id:'u-same',familiarity:4,affinity:5,trust:6,tags:[],impression:''};
 const first=ui.openMember(member);pendingGets[0].resolve({success:true,member});await first;
 const old=ui[operation]();
 assert.equal(ui.memberSaveLoading.value || ui.memberLoading.value,true);
 ui.closeMember();
 assert.equal(ui.memberSaveLoading.value,false);assert.equal(ui.memberLoading.value,false);
 const reopened=ui.openMember(member);pendingGets[1].resolve({success:true,member});await reopened;
 const current=ui.saveProfile();assert.equal(ui.memberSaveLoading.value,true);
 pending[0].resolve({success:false,error:'stale failure'});await old;
 assert.equal(ui.memberSaveLoading.value,true);assert.equal(ui.memberNotice.value,'');assert.equal(ui.errorMsg.value,'');
 pending[1].resolve({success:true});await new Promise(resolve=>setImmediate(resolve));
 pendingGets[2].resolve({success:true,member});await current;
 assert.equal(ui.memberSaveLoading.value,false);assert.equal(ui.memberNotice.value,'印象和标签已保存');
});

test('removed integration has no UI or API calls',()=>{
 const {ui,reads}=harness();
 assert.equal(ui.loadIntegration,undefined);
 assert.equal(reads.some(x=>x.endpoint==='livingmemory'),false);
});


test('group whitelist uses an array and an empty field restores all groups',async()=>{
 const {ui,pending}=harness();
 ui.detailSettings.value={values:{group_whitelist:[]},revision:'before'};
 ui.detailValues.value={group_whitelist:[]};
 ui.updateListSetting('group_whitelist','10001, 20002，30003');
 assert.deepEqual(Array.from(ui.detailValues.value.group_whitelist),['10001','20002','30003']);
 const save=ui.saveSettings();
 assert.equal(pending[0].endpoint,'settings');
 assert.deepEqual(Array.from(pending[0].params.values.group_whitelist),['10001','20002','30003']);
 pending[0].resolve({success:true,fields:[],values:{group_whitelist:['10001','20002','30003']},revision:'after'});
 await save;
 ui.updateListSetting('group_whitelist','   ');
 const clear=ui.saveSettings();
 assert.deepEqual(Array.from(pending[1].params.values.group_whitelist),[]);
 pending[1].resolve({success:true,fields:[],values:{group_whitelist:[]},revision:'cleared'});
 await clear;
 assert.deepEqual(Array.from(ui.detailValues.value.group_whitelist),[]);
});


test('temporary expiry refreshes the member and ignores a closed detail',async()=>{
 let tick;
 const {ui,pendingGets,reads}=harness({setTimeout:fn=>{tick=fn;return 1},clearTimeout:()=>{}});
 const open=ui.openMember({group_id:'10001',user_id:'u'});
 pendingGets[0].resolve({success:true,member:{group_id:'10001',user_id:'u',familiarity:90,affinity:65,trust:-40,temporary:{active:true,expires_at:Date.now()/1000-1}}});
 await open;
 assert.equal(ui.relationEditMode.value,'temporary');
 const expired=tick();
 assert.equal(pendingGets.length,2);
 pendingGets[1].resolve({success:true,member:{group_id:'10001',user_id:'u',familiarity:30,affinity:20,trust:10,temporary:{active:false}}});
 await expired;
 assert.equal(ui.relationForm.value.affinity,20);
 assert.equal(ui.relationEditMode.value,'permanent');
 assert.ok(reads.some(row=>row.endpoint==='users'));
 ui.closeMember();
 const before=pendingGets.length;
 await tick();
 assert.equal(pendingGets.length,before);
});


test('global list can refresh names without opening member detail',async()=>{
 const {ui,pending,reads}=harness();
 ui.selectedMode.value='global';
 const work=ui.refreshNames({group_id:'__global__',user_id:'8008'});
 assert.equal(pending[0].endpoint,'member');
 assert.equal(pending[0].params.group_id,'');
 assert.equal(pending[0].params.user_id,'8008');
 pending[0].resolve({success:true,member:{nickname:'新昵称'}});
 await work;
 assert.ok(reads.some(r=>r.endpoint==='users'));
 assert.equal(ui.memberDetail.value,null);
 assert.equal(ui.memberSaveLoading.value,false);
});

test('all-groups global detail sends an empty real-group selector',async()=>{
 const {ui,pendingGets}=harness();
 ui.selectedMode.value='global';
 const work=ui.openMember({group_id:'__global__',user_id:'8008'});
 assert.equal(pendingGets[0].params.group_id,'');
 pendingGets[0].resolve({success:true,member:{group_id:'',user_id:'8008'}});
 await work;
 assert.equal(ui.memberDetail.value.user_id,'8008');
});


test('row nickname refresh cannot overwrite a newly opened member session',async()=>{
 const {ui,pending,pendingGets}=harness();
 const refresh=ui.refreshNames({group_id:'10001',user_id:'8008'});
 const detail=ui.openMember({group_id:'10001',user_id:'8009'});
 pendingGets[0].resolve({success:true,member:{group_id:'10001',user_id:'8009',nickname:'当前成员'}});
 await detail;
 pending[0].resolve({success:false,error:'旧请求失败'});
 await refresh;
 assert.equal(ui.memberDetail.value.nickname,'当前成员');
 assert.equal(ui.errorMsg.value,'');
});


test('diagnostic export from old scope cannot prepare a download',async()=>{
 let downloads=0;
 const {ui,pendingGets}=harness({
  URL:{createObjectURL:()=>{downloads++;return 'blob:synthetic';},revokeObjectURL:()=>{}},
  Blob:class {}
 });
 const old=ui.diagnosticRequest('export');
 assert.equal(pendingGets.length,1);
 ui.selectedBot.value='20002';await ui.selectBot();
 pendingGets[0].resolve({success:true,diagnostics:{rows:[{private:'old-scope'}]}});
 await old;
 assert.equal(downloads,0);
 assert.equal(ui.diagnosticDownload.value,'');
 assert.equal(ui.diagnosticLoading.value,false);
});

test('diagnostic export keeps selected scope and releases previous download',async()=>{
 let downloads=0, released=0;
 const {ui,pendingGets}=harness({
  URL:{createObjectURL:()=>{downloads++;return 'blob:synthetic';},revokeObjectURL:()=>{released++;}},
  Blob:class {}
 });
 const result=ui.diagnosticRequest('export');
 assert.equal(pendingGets[0].params.scope_mode,'per_group');
 pendingGets[0].resolve({success:true,diagnostics:{rows:[]}});
 await result;
 assert.equal(downloads,1);
 assert.equal(ui.diagnosticDownload.value,'blob:synthetic');
 ui.selectedBot.value='20002';await ui.selectBot();
 assert.equal(released,1);
 assert.equal(ui.diagnosticDownload.value,'');
});

test('diagnostic clear requires local confirmation and ignores late old-scope completion',async()=>{
 const {ui,pending}=harness();
 await ui.diagnosticRequest('clear');
 assert.equal(ui.diagnosticConfirm.value,true);
 assert.equal(pending.length,0);
 const clear=ui.diagnosticRequest('clear');
 assert.equal(pending.length,1);
 assert.equal(pending[0].endpoint,'diagnostics');
 assert.equal(pending[0].params.bot_id,'10001');
 assert.equal(pending[0].params.action,'clear');
 ui.selectedBot.value='20002';await ui.selectBot();
 pending[0].resolve({success:true,diagnostics:{cleared:true}});
 await clear;
 assert.equal(ui.diagnosticStats.value,null);
 assert.equal(ui.diagnosticLoading.value,false);
});


test('member list requests server pagination and accepts corrected page metadata',async()=>{
 const {ui,pendingGets}=harness({},['users']);
 assert.equal(ui.userPageSize.value,50);assert.equal(ui.includeZeroUsers.value,false);
 ui.userPage.value=8;
 const work=ui.fetchUsers();const request=pendingGets[0];
 assert.equal(request.params.page,8);assert.equal(request.params.page_size,50);assert.equal(request.params.include_zero,'0');
 request.resolve({success:true,users:[{user_id:'8001'}],total:51,matched_count:60,collapsed_count:9,zero_count:9,page:2,pages:2});await work;
 assert.equal(ui.userPage.value,2);assert.equal(ui.userPages.value,2);assert.equal(ui.userTotal.value,51);assert.equal(ui.userMatchedCount.value,60);assert.equal(ui.userCollapsedCount.value,9);
 assert.equal(ui.visibleUsers.value.length,1);assert.equal(ui.loading.value,false);
});

test('member filters and sizes reset page and search reaches server including zero members',async()=>{
 const {ui,pendingGets}=harness({},['users']);
 for(const size of [30,50,100,200]){
  ui.userPage.value=9;ui.userPageSize.value=size;ui.filterGroup.value='123';ui.filterUser.value='008';
  const work=ui.changeListFilter();const request=pendingGets.at(-1);
  assert.equal(request.params.page,1);assert.equal(request.params.page_size,size);assert.equal(request.params.search,'008');assert.equal(request.params.group_id,'123');
  request.resolve({success:true,users:[{user_id:'8008'}],total:1,matched_count:1,collapsed_count:0,page:1,pages:1});await work;
  assert.equal(ui.visibleUsers.value[0].user_id,'8008');
 }
 ui.includeZeroUsers.value=true;const expanded=ui.resetUserPage();
 assert.equal(pendingGets.at(-1).params.include_zero,'1');pendingGets.at(-1).resolve({success:true,users:[]});await expanded;
});

test('member page request sequence rejects stale same-scope responses and flags',async()=>{
 const {ui,pendingGets}=harness({},['users']);
 const old=ui.fetchUsers();ui.userPages.value=3;const current=ui.changeUserPage(2);
 pendingGets[0].resolve({success:true,users:[{user_id:'old'}],total:99,page:1,pages:3});await old;
 assert.equal(ui.users.value.length,0);assert.equal(ui.loading.value,true);
 pendingGets[1].resolve({success:true,users:[{user_id:'current'}],total:99,matched_count:99,page:2,pages:3});await current;
 assert.equal(ui.users.value[0].user_id,'current');assert.equal(ui.userPage.value,2);assert.equal(ui.loading.value,false);
});

test('switching scope resets member filters and rejects old page response',async()=>{
 const deferred=['users'];const {ui,pendingGets}=harness({},deferred);
 ui.userPage.value=5;ui.includeZeroUsers.value=true;ui.filterUser.value='8001';
 const old=ui.fetchUsers();ui.selectedBot.value='20002';const switched=ui.selectBot();
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(ui.userPage.value,1);assert.equal(ui.filterUser.value,'');assert.equal(ui.includeZeroUsers.value,false);
 assert.equal(pendingGets[1].params.bot_id,'20002');assert.equal(pendingGets[1].params.page,1);
 pendingGets[1].resolve({success:true,users:[{user_id:'new-bot'}],total:1,page:1,pages:1});await switched;
 pendingGets[0].resolve({success:true,users:[{user_id:'old-bot'}],total:99,page:5,pages:9});await old;
 assert.equal(ui.users.value[0].user_id,'new-bot');assert.equal(ui.userPage.value,1);
});

test('evaluation entry shares log state and requests only the chosen dimension and assessment source',async()=>{
 const {ui,pendingGets}=harness({},['logs']);
 ui.tab.value='evaluation';ui.logDimension.value='trust';
 const work=ui.showEvaluationChanges();assert.equal(ui.tab.value,'logs');assert.equal(ui.logSource.value,'judge');
 assert.equal(pendingGets[0].params.dimension,'trust');assert.equal(pendingGets[0].params.source,'judge');
 pendingGets[0].resolve({success:true,logs:[{id:1,delta:0,relation_delta:{trust:-1}}]});await work;
 assert.equal(ui.logs.value.length,1);assert.equal(ui.logDimension.value,'trust');
});

test('legacy log dimensions stay unknown and known zeros remain zero',()=>{
 const {ui}=harness();
 const old=ui.logDeltaParts({delta:2,relation_delta:{}},'all');
 assert.deepEqual(Array.from(old,p=>p.value),[null,2,null]);
 assert.equal(ui.fmtKnownDelta(old[0].value),'未知');
 const modern=ui.logDeltaParts({delta:9,relation_delta:{familiarity:1,affinity:0,trust:-2}},'all');
 assert.deepEqual(Array.from(modern,p=>p.value),[1,0,-2]);
 assert.equal(ui.fmtKnownDelta(modern[1].value),'0');
 ui.logDimension.value='familiarity';assert.equal(ui.logDeltaParts({delta:1,relation_delta:{familiarity:2}}).length,1);
});

test('log dimension requests reject late old-filter results',async()=>{
 const {ui,pendingGets}=harness({},['logs']);ui.tab.value='logs';
 const old=ui.fetchLogs();ui.logDimension.value='familiarity';const current=ui.fetchLogs();
 pendingGets[0].resolve({success:true,logs:[{id:1}]});await old;
 assert.equal(ui.logs.value.length,0);assert.equal(ui.loading.value,true);
 pendingGets[1].resolve({success:true,logs:[{id:2}]});await current;
 assert.equal(ui.logs.value[0].id,2);assert.equal(ui.loading.value,false);
});

test('dimension view never adds a partial-undo parameter',async()=>{
 const {ui,pending}=harness();ui.logDimension.value='familiarity';
 const work=ui.openUndo({id:88});assert.equal(pending[0].endpoint,'undo');
 assert.equal(pending[0].params.id,88);assert.equal(pending[0].params.dimension,undefined);
 pending[0].resolve({success:true,preview:{current:3,after:0}});await work;
 const undone=ui.confirmUndo();assert.equal(pending[1].params.id,88);assert.equal(pending[1].params.dimension,undefined);
 pending[1].resolve({success:true});await undone;
});


test('saving configured concurrency keeps the actual running limit unchanged until reload',async()=>{
 const {ui,pending,pendingGets}=harness({},['models']);
 const config={enabled:false,small_provider_id:'',large_provider_id:'',assessment_mode:'tiered',small_timeout_sec:20,large_timeout_sec:30,cooldown_sec:120,per_user_daily_large_cap:2,per_bot_daily_large_cap:20};
 const load=ui.loadEvaluation();
 pendingGets[0].resolve({success:true,revision:'models-v1',configured:config,active:config,max_concurrent_assessments:2,active_max_concurrent_assessments:2});await load;
 ui.maxConcurrentAssessments.value=5;assert.equal(ui.activeMaxConcurrentAssessments.value,2);
 const save=ui.saveModels();assert.equal(pending[0].params.max_concurrent_assessments,5);
 assert.equal(pending[0].params.revision,'models-v1');assert.equal(pending[0].params.config.assessment_mode,undefined);
 pending[0].resolve({success:true,revision:'models-v2',restart_required:true});await save;
 assert.equal(ui.modelRevision.value,'models-v2');
 assert.equal(ui.maxConcurrentAssessments.value,5);assert.equal(ui.activeMaxConcurrentAssessments.value,2);
 const reload=ui.loadEvaluation();pendingGets[1].resolve({success:true,revision:'models-v2',configured:config,active:config,max_concurrent_assessments:5,active_max_concurrent_assessments:2});await reload;
 assert.equal(ui.maxConcurrentAssessments.value,5);assert.equal(ui.activeMaxConcurrentAssessments.value,2);
 const source=fs.readFileSync(path.join(__dirname,'../pages/dashboard/app.js'),'utf8');
 assert.match(source,/同时评估人数<\/dt><dd>{{ activeMaxConcurrentAssessments/);
});


test('returning to the shared log table reloads changed evaluation dimension even with cached rows',async()=>{
 const {ui,pendingGets}=harness({},['logs']);
 ui.logs.value=[{id:'cached-affinity'}];ui.tab.value='evaluation';ui.logDimension.value='familiarity';
 ui.switchTab('logs');assert.equal(pendingGets[0].params.dimension,'familiarity');
 assert.equal(ui.logs.value.length,0);pendingGets[0].resolve({success:true,logs:[]});
 await new Promise(resolve=>setImmediate(resolve));assert.equal(ui.loading.value,false);
});


test('dimension defaults preserve other dimensions, shared settings and selected models',async()=>{
 const {ui,pending}=harness();
 const values={'passive_familiarity_rules.amount':1.2,'decay.familiarity_baseline':20,
  'decay.affinity_baseline':15,'decay.trust_baseline':30,timezone:'UTC',master_ids:'8001',
  'decay.grace_days':7,'decay.maintenance_strategy':'legacy','judge.provider_id':'summary','inject.memory_days':4};
 ui.detailSettings.value={revision:'before',values:{...values},fields:[
  {path:'passive_familiarity_rules.amount',group:'familiarity',default:0.3},
  {path:'decay.familiarity_baseline',group:'familiarity',default:10},
  {path:'decay.affinity_baseline',group:'affinity',default:0},
  {path:'decay.trust_baseline',group:'trust',default:20},
  {path:'timezone',group:'basic',default:'Asia/Shanghai'},
  {path:'decay.grace_days',group:'basic',default:5},
  {path:'decay.maintenance_strategy',group:'basic',default:'independent'},
  {path:'master_ids',group:'basic',default:''},
  {path:'judge.provider_id',group:'memory',default:''},
  {path:'inject.memory_days',group:'memory',default:7}
 ]};ui.detailValues.value={...values};
 ui.detailLoading.value=true;ui.restoreSectionDefaults('familiarity');
 assert.equal(ui.detailValues.value['passive_familiarity_rules.amount'],1.2);
 ui.detailLoading.value=false;ui.restoreSectionDefaults('basic');
 assert.deepEqual(ui.detailValues.value,values);
 ui.restoreSectionDefaults('familiarity');
 assert.match(ui.detailNotice.value,/默认设置/);assert.equal(ui.detailNoticeError.value,false);
 assert.equal(ui.detailValues.value['decay.familiarity_baseline'],10);
 assert.equal(ui.detailValues.value['passive_familiarity_rules.amount'],0.3);
 for(const key of ['decay.affinity_baseline','decay.trust_baseline','timezone','master_ids','decay.grace_days','decay.maintenance_strategy'])assert.equal(ui.detailValues.value[key],values[key]);
 assert.equal(pending.length,0);
 const save=ui.saveSettings();
 assert.equal(JSON.stringify(pending[0].params.values),JSON.stringify({'passive_familiarity_rules.amount':0.3,'decay.familiarity_baseline':10}));
 pending[0].resolve({success:true,revision:'after',values:{...ui.detailValues.value},fields:ui.detailSettings.value.fields});await save;
 assert.equal(ui.detailNotice.value,'设置已保存。');
 ui.restoreSectionDefaults('affinity');assert.equal(ui.detailValues.value['decay.affinity_baseline'],0);assert.equal(ui.detailValues.value['decay.trust_baseline'],30);
 ui.restoreSectionDefaults('trust');assert.equal(ui.detailValues.value['decay.trust_baseline'],20);
 ui.restoreSectionDefaults('memory');assert.equal(ui.detailValues.value['judge.provider_id'],'summary');assert.equal(ui.detailValues.value['inject.memory_days'],7);
});

test('editing mode settings keeps the loaded runtime summary unchanged',()=>{
 const {ui}=harness();
 const values={relation_mode:'realistic','relation_daily_caps.affinity_up':12,'relation_daily_caps.affinity_down':8,
 'relation_daily_caps.familiarity_up':5,'relation_daily_caps.familiarity_down':0,
 'relation_daily_caps.trust_up':2,'relation_daily_caps.trust_down':5,
 'familiarity_growth.under10':1.5,'economy.level_mult.youhao':.75,
 'decay.familiarity_enabled':true,'decay.familiarity_half_life':60,
 'decay.enabled':true,'decay.half_life_base':30,'decay.trust_enabled':true,'decay.trust_half_life':90,
 'decay.familiarity_baseline':20,'decay.affinity_baseline':15,'decay.trust_baseline':20};
 ui.detailSettings.value={values:{...values},active_values:{...values},fields:[]};ui.detailValues.value={...values};
 ui.detailValues.value.relation_mode='galgame';
 ui.detailValues.value['economy.enabled']=false;
 assert.equal(ui.activeRuleSummary.value.mode,'基础 ×1');
 assert.equal(ui.activeRuleSummary.value.familiarity,'60 天半衰期');
 assert.equal(ui.activeRuleSummary.value.affinity,'30 天半衰期');
 assert.equal(ui.activeRuleSummary.value.trust,'90 天半衰期');
 assert.equal(JSON.stringify(ui.activeRuleSummary.value.baselines),JSON.stringify({familiarity:20,affinity:15,trust:20}));
 assert.equal(ui.detailValues.value['decay.trust_baseline'],20);
 ui.detailValues.value['decay.trust_baseline']=50;
 assert.equal(ui.activeRuleSummary.value.baselines.trust,20);
 ui.detailValues.value['decay.familiarity_half_life']=90;
 ui.detailValues.value['decay.familiarity_enabled']=false;
 assert.equal(ui.activeRuleSummary.value.familiarity,'60 天半衰期');
 ui.detailSettings.value.active_values['decay.familiarity_enabled']=false;
 assert.equal(ui.activeRuleSummary.value.familiarity,'关闭');
 assert.equal(ui.activeRuleSummary.value.caps[1].up,12);
 assert.equal(ui.detailSettings.value.values.relation_mode,'realistic');
 assert.equal(ui.detailValues.value['relation_daily_caps.affinity_up'],12);
 ui.detailValues.value.relation_mode='realistic';
});

test('evaluation defaults preserve selected models and mode and save only allowed parameters',async()=>{
 const {ui,pending}=harness();
 ui.modelConfig.value={enabled:true,small_provider_id:'chosen',large_provider_id:'review',assessment_mode:'single',cooldown_sec:120,window_sec:90,window_max_calls:1};
 ui.restoreEvaluationDefaults();
 assert.equal(ui.modelConfig.value.small_provider_id,'chosen');
 assert.equal(ui.modelConfig.value.large_provider_id,'review');
 assert.equal(ui.modelConfig.value.assessment_mode,'single');
 assert.equal(ui.modelConfig.value.enabled,true);
 assert.equal(ui.modelConfig.value.window_sec,300);assert.equal(ui.modelConfig.value.window_max_calls,5);
 assert.equal(ui.modelConfig.value.per_user_daily_small_cap,30);assert.equal(ui.modelConfig.value.per_user_daily_large_cap,8);
 assert.equal(ui.modelConfig.value.per_bot_daily_small_cap,300);assert.equal(ui.modelConfig.value.per_bot_daily_large_cap,100);
 assert.equal(ui.modelConfig.value.context_chars,4000);assert.equal(ui.modelConfig.value.context_events,8);
 assert.equal(pending.length,0);
 ui.modelRevision.value='before';
 const save=ui.saveModels();const payload=pending[0].params.config;
 for(const key of ['enabled','assessment_mode','small_provider_id','large_provider_id','cooldown_sec'])assert.equal(payload[key],undefined);
 assert.equal(payload.window_sec,300);assert.equal(payload.context_events,8);
 pending[0].resolve({success:true,restart_required:true});await save;
 assert.equal(ui.modelNotice.value,'');assert.equal(ui.evaluationNeedsReload.value,true);
});

for(const [key,value] of [['window_sec',0],['window_max_calls',1.5],['per_user_daily_small_cap',-1],['context_chars',''],['context_events',NaN],['context_turns',21],['context_chars',20001],['context_days',91],['context_events',21]])test(`invalid ${key} is rejected before saving`,async()=>{
 const {ui,pending}=harness();ui.restoreEvaluationDefaults();ui.modelRevision.value='before';ui.modelConfig.value[key]=value;
 await ui.saveModels();assert.equal(pending.length,0);assert.equal(ui.modelNoticeError.value,true);
});

test('title controls display the same hard boundaries as the host schema',()=>{
 const source=fs.readFileSync(path.join(__dirname,'../pages/dashboard/app.js'),'utf8');
 const input=source.match(/<input[^\n]+v-else-if="field.type === 'int'[^\n]+>/)[0];
 const minimum=input.match(/:min="([^"]+)"/)[1];
 const maximum=input.match(/:max="([^"]+)"/)[1];
 const schema=JSON.parse(fs.readFileSync(path.join(__dirname,'../_conf_schema.json'),'utf8'));
 for(const [key,lo,hi] of [['refresh_cooldown_hours',12,720],['daily_generation_limit',0,30]]){
  const field={path:'relation_title.'+key};
  assert.equal(vm.runInNewContext(minimum,{field}),lo);
  assert.equal(vm.runInNewContext(maximum,{field}),hi);
  assert.ok(schema.relation_title.items[key].hint.includes(`范围 ${lo}～${hi}`));
 }
 assert.match(schema.relation_title.items.daily_generation_limit.hint,/0 暂停/);
});

test('rejected title settings keep the draft and show the save error',async()=>{
 const {ui,pending}=harness();
 const key='relation_title.daily_generation_limit';
 ui.detailSettings.value={revision:'before',values:{[key]:30},fields:[]};
 ui.detailValues.value={[key]:31};
 const save=ui.saveSettings();
 pending[0].resolve({success:false,error:'称谓每日调用上限应为 0..30'});
 await save;
 assert.equal(ui.detailNoticeError.value,true);
 assert.match(ui.detailNotice.value,/0\.\.30/);
 assert.equal(ui.detailValues.value[key],31);
 assert.equal(ui.detailSettings.value.values[key],30);
 assert.equal(ui.detailSettings.value.revision,'before');
 assert.equal(ui.detailDirty.value,true);
 assert.equal(ui.detailLoading.value,false);
});

test('running baseline summary shows symmetric affinity and trust amplitudes',()=>{
 const {ui}=harness();
 ui.detailSettings.value={active_values:{'decay.familiarity_baseline':20,'decay.affinity_baseline':15,'decay.trust_baseline':20}};
 const source=fs.readFileSync(path.join(__dirname,'../pages/dashboard/app.js'),'utf8');
 const expression=source.match(/<td>{{ (cap\.key[^\n]+?) }}{{ activeRuleSummary\.baselines\[cap\.key\] }}<\/td>/)[1];
 const display=key=>vm.runInNewContext(expression,{cap:{key},activeRuleSummary:ui.activeRuleSummary.value})+ui.activeRuleSummary.value.baselines[key];
 assert.equal(display('familiarity'),'20');
 assert.equal(display('affinity'),'±15');
 assert.equal(display('trust'),'±20');
 ui.detailSettings.value.active_values['decay.trust_baseline']=7;
 assert.equal(display('trust'),'±7');
 ui.detailSettings.value.active_values['decay.trust_baseline']=0;
 assert.equal(display('trust'),'0');
 const schema=JSON.parse(fs.readFileSync(path.join(__dirname,'../_conf_schema.json'),'utf8'));
 const fields=schema.decay.items;
 assert.equal(fields.trust_baseline.description,'信任度对称基线');
 for(const key of ['trust_baseline','trust_enabled','trust_half_life']){
  assert.match(fields[key].hint,/同号基线/);
  assert.doesNotMatch(fields[key].hint,/恢复至 0|距 0/);
 }
});

test('rule and assessment controls keep a single entry and explain saved versus runtime',()=>{
 const source=fs.readFileSync(path.join(__dirname,'../pages/dashboard/app.js'),'utf8');
 assert.doesNotMatch(source,/fillRecommendedRules|填入写实推荐|填入 Galgame 推荐|v-model.number="modelConfig.cooldown_sec"/);
 assert.match(source,/UTC 00:00/);assert.match(source,/当前关系设置/);
 assert.match(source,/<table class="xx-table" aria-label="当前关系设置">/);
 assert.match(source,/activeRuleSummary\[cap.key\]/);
 assert.match(source,/activeRuleSummary.baselines\[cap.key\]/);
 assert.match(source,/field.path.endsWith\('_baseline'\) \? 100 : undefined"/);
 assert.match(source,/历史不重复计分/);assert.match(source,/不同互动可分别评分/);
 assert.match(source,/保存并重载|保存后重载/);
 assert.doesNotMatch(source,/<details open|:open="group.group/);
 assert.match(source,/aria-describedby="'eval-hint-' \+ field.key"/);
 const {ui}=harness();
 assert.ok(ui.evaluationFields.every(field=>field.hint && field.hint.length<100));
});

test('settings can open and save without a Bot or scope',async()=>{
 const {ui,pending,pendingGets,reads}=harness({},['settings']);
 ui.selectedBot.value='';ui.selectedMode.value='';ui.bots.value=[];
 ui.switchTab('settings');
 assert.equal(pendingGets.length,1);
 assert.equal(JSON.stringify(pendingGets[0].params),'{}');
 const values={'assessment.enabled':false,'assessment.small_provider_id':'','inject.enabled':false};
 pendingGets[0].resolve({success:true,fields:[],values,revision:'initial',providers:[]});
 await new Promise(resolve=>setImmediate(resolve));
 ui.detailValues.value['inject.enabled']=true;
 const save=ui.saveSettings();
 assert.equal(pending[0].endpoint,'settings');
 assert.equal(JSON.stringify(pending[0].params),JSON.stringify({values:{'inject.enabled':true},revision:'initial'}));
 pending[0].resolve({success:true,fields:[],values:{...values,'inject.enabled':true},revision:'saved',providers:[]});await save;
 assert.equal(ui.detailSettings.value.revision,'saved');assert.equal(ui.detailNotice.value,'设置已保存。');
 assert.equal(reads.some(item=>item.endpoint==='groups'),false);
});

test('switching Bot, refreshing its list and revisiting settings preserve global drafts',async()=>{
 const {ui,reads}=harness();
 ui.detailSettings.value={revision:'draft-base',values:{relation_mode:'realistic'},fields:[]};
 ui.detailValues.value={relation_mode:'galgame'};
 ui.tab.value='settings';ui.selectedBot.value='20002';await ui.selectBot();
 ui.switchTab('users');ui.switchTab('settings');
 await ui.fetchBots();
 assert.equal(ui.selectedBot.value,'');
 assert.equal(ui.detailSettings.value.revision,'draft-base');
 assert.equal(ui.detailValues.value.relation_mode,'galgame');
 assert.equal(reads.some(item=>item.endpoint==='settings'),false);
});

for(const staleSuccess of [true,false]) test(`global settings reject stale ${staleSuccess?'success':'failure'} responses`,async()=>{
 const {ui,pendingGets}=harness({},['settings']);
 const old=ui.loadSettings();const current=ui.loadSettings();
 pendingGets[0].resolve({success:staleSuccess,error:'旧错误',fields:[],values:{relation_mode:'old'},revision:'old'});await old;
 assert.equal(ui.detailSettings.value,null);assert.equal(ui.detailLoading.value,true);assert.equal(ui.detailNotice.value,'');
 pendingGets[1].resolve({success:true,fields:[],values:{relation_mode:'galgame'},revision:'current',providers:[]});await current;
 assert.equal(ui.detailSettings.value.revision,'current');assert.equal(ui.detailValues.value.relation_mode,'galgame');
 assert.equal(ui.detailLoading.value,false);
});

test('failed settings saves preserve the draft and reject overlapping requests',async()=>{
 const {ui,pending,reads}=harness();
 ui.detailSettings.value={revision:'old-revision',values:{relation_mode:'realistic'},fields:[]};
 ui.detailValues.value={relation_mode:'galgame'};
 const save=ui.saveSettings();await ui.saveSettings();await ui.loadSettings();
 assert.equal(pending.length,1);assert.equal(reads.length,0);
 pending[0].resolve({success:false,error:'配置已更新，请刷新后重试'});await save;
 assert.equal(ui.detailSettings.value.revision,'old-revision');assert.equal(ui.detailValues.value.relation_mode,'galgame');
 assert.equal(ui.detailNoticeError.value,true);assert.match(ui.detailNotice.value,/刷新/);assert.equal(ui.detailLoading.value,false);
});

test('enabled assessment requires a daily provider before settings are submitted',async()=>{
 const {ui,pending}=harness();
 ui.detailSettings.value={revision:'v1',values:{'assessment.enabled':false},fields:[]};
 ui.detailValues.value={'assessment.enabled':true,'assessment.small_provider_id':'   '};
 await ui.saveSettings();
 assert.equal(pending.length,0);assert.match(ui.detailNotice.value,/日常评估模型/);assert.equal(ui.detailNoticeError.value,true);
 ui.detailValues.value['assessment.small_provider_id']='synthetic-text-provider';
 const save=ui.saveSettings();assert.equal(pending.length,1);
 pending[0].resolve({success:true,revision:'v2',values:{...ui.detailValues.value},fields:[]});await save;
 assert.equal(ui.detailNoticeError.value,false);
});

test('provider options expose only IDs and model names and retain missing selections',()=>{
 const {ui}=harness();
 ui.detailSettings.value={fields:[],providers:[{id:'daily',model:'text-model',api_key:'synthetic-hidden'}]};
 ui.detailValues.value={'assessment.small_provider_id':'daily','assessment.large_provider_id':'missing'};
 const daily=ui.providerOptions('assessment.small_provider_id');
 assert.equal(daily.length,1);assert.equal(daily[0].label,'text-model · daily');
 assert.doesNotMatch(JSON.stringify(daily),/api_key|synthetic-hidden/);
 const review=ui.providerOptions('assessment.large_provider_id');
 assert.equal(review[1].id,'missing');assert.match(review[1].label,/暂不可用/);
 ui.detailSettings.value.providers=[];
 assert.equal(ui.providerOptions('assessment.small_provider_id')[0].id,'daily');
 ui.detailValues.value['assessment.small_provider_id']='';assert.equal(ui.providerOptions('assessment.small_provider_id').length,0);
});

test('list placeholders distinguish groups, ignored bots and owners',()=>{
 const {ui}=harness();
 assert.match(ui.listPlaceholder('group_whitelist'),/所有群/);
 assert.match(ui.listPlaceholder('ignored_bot_ids'),/机器人账号/);
 assert.match(ui.listPlaceholder('master_ids'),/主人账号/);
 assert.doesNotMatch(ui.listPlaceholder('ignored_bot_ids'),/所有群/);
 ui.updateListSetting('ignored_bot_ids','9001, 9002，9003');
 assert.deepEqual(Array.from(ui.detailValues.value.ignored_bot_ids),['9001','9002','9003']);
});


test('evaluation saves require a loaded revision and adopt the revision from each save',async()=>{
 const {ui,pending,pendingGets}=harness({},['models']);
 await ui.saveModels();assert.equal(pending.length,0);assert.match(ui.modelNotice.value,/刷新/);
 const load=ui.loadEvaluation();
 pendingGets[0].resolve({success:true,revision:'r1',configured:{},active:{}});await load;
 const save=ui.saveModels();assert.equal(pending[0].params.revision,'r1');
 for(const key of ['enabled','assessment_mode','small_provider_id','large_provider_id'])assert.equal(pending[0].params.config[key],undefined);
 pending[0].resolve({success:true,revision:'r2',restart_required:true});await save;
 const again=ui.saveModels();assert.equal(pending[1].params.revision,'r2');
 pending[1].resolve({success:false,error:'配置已更新'});await again;
 assert.equal(ui.modelRevision.value,'r2');assert.equal(ui.modelNoticeError.value,true);
});

test('evaluation ignores older same-scope loads including their revisions',async()=>{
 const {ui,pendingGets}=harness({},['models']);
 const old=ui.loadEvaluation();const current=ui.loadEvaluation();
 pendingGets[0].resolve({success:true,revision:'old',configured:{cooldown_sec:5},active:{}});await old;
 assert.equal(ui.modelRevision.value,'');assert.equal(ui.evaluationLoading.value,true);
 pendingGets[1].resolve({success:true,revision:'current',configured:{cooldown_sec:60},active:{}});await current;
 assert.equal(ui.modelRevision.value,'current');assert.equal(ui.modelConfig.value.cooldown_sec,60);
});

test('theme bootstrap follows the host before CSS and ignores saved Bond choices',()=>{
 const html=fs.readFileSync(path.join(__dirname,'../pages/dashboard/index.html'),'utf8');
 const script=html.match(/<script>([\s\S]*?)<\/script>/)[1];
 assert.ok(html.indexOf(script)<html.indexOf('rel="stylesheet"'));
 for(const isDark of [true,false]){
  const document={documentElement:{dataset:{bondTheme:'light',theme:isDark?'dark':'light'}}};
  vm.runInNewContext(script,{document,window:{AstrBotPluginPage:{getContext:()=>({isDark})},get localStorage(){throw new Error('must not read saved choice');}}});
  assert.equal(document.documentElement.dataset.bondTheme,isDark?'dark':'light');
 }
 for(const host of ['dark','light',undefined]){
  const document={documentElement:{dataset:{theme:host}}};
  vm.runInNewContext(script,{document,window:{}});
  assert.equal(document.documentElement.dataset.bondTheme,host==='dark'?'dark':'light');
 }
});

test('late host context updates the theme until a manual choice in this visit',()=>{
 let notify;
 const document={documentElement:{dataset:{bondTheme:'light'}}};
 const {ui}=harness({document,window:{AstrBotPluginPage:{onContext:handler=>{notify=handler;return ()=>{};}},get localStorage(){throw new Error('must not persist choice');}}});
 notify({isDark:true});assert.equal(ui.theme.value,'dark');assert.equal(document.documentElement.dataset.bondTheme,'dark');
 notify({locale:'zh-CN'});assert.equal(ui.theme.value,'dark');
 notify({isDark:false});assert.equal(ui.theme.value,'light');
 ui.toggleTheme();assert.equal(ui.theme.value,'dark');
 notify({isDark:false});assert.equal(ui.theme.value,'dark');
 ui.toggleTheme();assert.equal(ui.theme.value,'light');
});

test('each new visit uses the host context instead of the previous manual choice',()=>{
 const window={AstrBotPluginPage:{getContext:()=>({isDark:true})},get localStorage(){throw new Error('must not use storage');}};
 const first=harness({window});
 assert.equal(first.ui.theme.value,'dark');first.ui.toggleTheme();assert.equal(first.ui.theme.value,'light');
 const next=harness({window});assert.equal(next.ui.theme.value,'dark');
});

test('host data-theme changes and tokens yield to an explicit manual theme',()=>{
 let mutation,notify,observed;
 const styles=new Map();
 const root={dataset:{theme:'light'},style:{setProperty:(key,value)=>styles.set(key,value)}};
 const {ui}=harness({document:{documentElement:root},MutationObserver:class {
  constructor(callback){mutation=callback;}
  observe(target,options){observed={target,options};}
  disconnect(){}
 },window:{AstrBotPluginPage:{onContext:callback=>{notify=callback;}}}});
 assert.equal(observed.target,root);
 assert.deepEqual(Array.from(observed.options.attributeFilter),['data-theme']);
 root.dataset.theme='dark';mutation();assert.equal(ui.theme.value,'dark');
 ui.toggleTheme();assert.equal(ui.theme.value,'light');
 assert.equal(root.dataset.bondThemeManual,'true');
 root.style.setProperty('color-scheme','dark');notify({isDark:true});mutation();
 assert.equal(ui.theme.value,'light');assert.equal(styles.get('color-scheme'),'light');
 const css=fs.readFileSync(path.join(__dirname,'../pages/dashboard/app.css'),'utf8');
 for(const token of ['text','text-secondary','background','surface','border','primary','on-primary','error'])assert.ok(css.includes(`--astrbot-color-${token}`));
 assert.match(css,/:root:not\(\[data-bond-theme-manual="true"\]\)/);
 assert.match(css,/@media \(max-width: 420px\)/);
 assert.match(css,/grid-template-columns: repeat\(auto-fit, minmax\(46px, 1fr\)\)/);
});

test('quick start layout, section defaults and theme styling match the page contract',()=>{
 const source=fs.readFileSync(path.join(__dirname,'../pages/dashboard/app.js'),'utf8');
 const css=fs.readFileSync(path.join(__dirname,'../pages/dashboard/app.css'),'utf8');
 const toolbar=source.match(/<div class="xx-settings-toolbar xx-detail-toolbar">([\s\S]*?)<\/div>/)[1];
 assert.match(toolbar,/刷新设置/);assert.match(toolbar,/xx-btn-primary/);assert.doesNotMatch(toolbar,/填入/);
 assert.doesNotMatch(source,/fillRecommendedRules|recommendDialog|填入写实推荐|填入 Galgame 推荐/);
 assert.match(source,/restoreSectionDefaults\(group.group\)/);
 assert.doesNotMatch(source,/:open="group.group === 'basic'"/);
 assert.match(source,/详细设置 → 基础设置/);
 assert.match(source,/保存并重载插件后生效/);
 assert.doesNotMatch(source,/v-model="modelConfig.assessment_mode"|请在 AstrBot 的 Bond 插件配置中修改|亲近度基线固定为0/);
 assert.match(source,/暂无可用模型，请先在 AstrBot 配置文本模型。/);
 assert.match(css,/--xx-bg: #0B1120/);assert.match(css,/--xx-card: #121B30/);assert.match(css,/--xx-ink: #ECF2FF/);
 assert.match(css,/--xx-bg: #EFF3FA/);assert.match(css,/--xx-card: #FAFCFF/);assert.match(css,/--xx-ink: #10213A/);
 assert.match(css,/:root\[data-bond-theme="light"\]/);assert.doesNotMatch(css,/\[data-theme/);
 assert.match(css,/color-scheme: dark/);assert.match(css,/color-scheme: light/);assert.match(css,/color-scheme: inherit/);
 assert.match(css,/\.xx-page select/);
 const {ui}=harness();
 assert.equal(ui.fmtSignedNum(35),'+35');assert.equal(ui.fmtSignedNum(-20),'-20');assert.equal(ui.fmtSignedNum(0),'0');assert.equal(ui.fmtSignedNum(null),'-');
 assert.equal(JSON.stringify(ui.dimBarStyle('familiarity',65)),JSON.stringify({left:'0%',width:'65%'}));
 assert.equal(JSON.stringify(ui.dimBarStyle('affinity',60)),JSON.stringify({left:'50%',width:'30%'}));
 assert.equal(JSON.stringify(ui.dimBarStyle('trust',-40)),JSON.stringify({left:'30%',width:'20%'}));
});


test('today summary uses selected Bot and space and ignores late scope responses',async()=>{
 const {ui,pendingGets}=harness({},['today_summary']);
 const first=ui.fetchTodaySummary();
 ui.selectedMode.value='global';
 const second=ui.fetchTodaySummary();
 assert.equal(pendingGets[0].params.bot_id,'10001');
 assert.equal(pendingGets[1].params.scope_mode,'global');
 const current={initial:{used:4,limit:300},review:{used:1,limit:100},changed_members:2};
 pendingGets[1].resolve({success:true,summary:current});await second;
 pendingGets[0].resolve({success:true,summary:{changed_members:99}});await first;
 assert.equal(ui.todaySummary.value,current);assert.equal(ui.todayLoading.value,false);
});

test('today summary fails visibly without inventing zero counts',async()=>{
 const {ui,pendingGets}=harness({},['today_summary']);
 ui.todaySummary.value={changed_members:5};
 const call=ui.fetchTodaySummary();assert.equal(ui.todaySummary.value,null);
 pendingGets[0].resolve({success:false,error:'synthetic failure'});await call;
 assert.equal(ui.todaySummary.value,null);assert.match(ui.todayError.value,/刷新重试/);
 assert.equal(ui.todayLoading.value,false);
});

test('overview refresh reads today summary but member pagination does not',async()=>{
 const {ui,reads}=harness();
 ui.userPages.value=3;await ui.changeUserPage(2);
 assert.equal(reads.filter(read=>read.endpoint==='today_summary').length,0);
 await ui.refresh();
 assert.equal(reads.filter(read=>read.endpoint==='today_summary').length,1);
});


test('event reasons use Chinese without rewriting custom descriptions',()=>{
 const {ui}=harness();
 assert.equal(ui.displayReason('normal_question'),'日常问答');
 assert.equal(ui.displayReason('friendly'),'表达友好');
 assert.equal(ui.displayReason('管理员调整'),'管理员调整');
 assert.equal(ui.displayReason('unknown_event'),'unknown_event');
 assert.equal(ui.displayReason('__proto__'),'__proto__');
});

test('overview impression view defaults to numbers and toggles without requests or changing list state',()=>{
 const {ui,reads,pending}=harness();
 const members=[
  {user_id:'synthetic-cn',impression:'友善且细心。'.repeat(100)},
  {user_id:'synthetic-en',impression:'UnbrokenEnglish'.repeat(100)},
  {user_id:'synthetic-empty',impression:''}
 ];
 ui.users.value=members;ui.userPage.value=2;ui.includeZeroUsers.value=true;
 assert.equal(ui.showUserImpressions.value,false);
 ui.toggleUserImpressions();assert.equal(ui.showUserImpressions.value,true);
 assert.equal(ui.visibleUsers.value,members);
 assert.equal(ui.userPage.value,2);assert.equal(ui.includeZeroUsers.value,true);
 ui.toggleUserImpressions();assert.equal(ui.showUserImpressions.value,false);
 assert.equal(reads.length,0);assert.equal(pending.length,0);
});

test('overview impression columns retain status, handle empty rows and constrain long text',()=>{
 const source=fs.readFileSync(path.join(__dirname,'../pages/dashboard/app.js'),'utf8');
 const overview=source.split('<!-- 当前总览 -->')[1].split('<!-- 变动流水 -->')[0];
 assert.match(source,/:aria-pressed="showUserImpressions"/);
 assert.match(source,/showUserImpressions \? "显示数值" : "显示印象"/);
 for(const label of ['熟悉度','亲近度','信任度'])assert.ok(overview.includes(`<th v-if="!showUserImpressions">${label}</th>`));
 assert.equal((overview.match(/<td v-if="!showUserImpressions">/g)||[]).length,3);
 assert.match(overview,/<th>状态<\/th><th>标签<\/th><th v-if="showUserImpressions">印象<\/th>/);
 assert.match(overview,/:colspan="showUserImpressions \? 6 : 8"/);
 assert.match(overview,/u\.impression && u\.impression\.trim\(\) \? u\.impression : "暂无印象"/);
 assert.doesNotMatch(overview,/v-html/);
 assert.match(overview,/@click="openMember\(u\)"/);
 const css=fs.readFileSync(path.join(__dirname,'../pages/dashboard/app.css'),'utf8');
 assert.match(css,/\.xx-overview-table\.is-impressions\s*\{[^}]*table-layout: fixed;[^}]*min-width: 900px;/);
 assert.match(css,/\.xx-overview-impression\s*\{[^}]*-webkit-line-clamp: 2;[^}]*overflow: hidden;[^}]*white-space: normal;[^}]*overflow-wrap: anywhere;/);
});

test('diagnostic sizes use decimal MB and keep unknown distinct from zero',()=>{
 const {ui}=harness();
 assert.equal(ui.diagnosticSize(100000000),'100.00 MB');
 assert.equal(ui.diagnosticSize(0),'0.00 MB');
 for(const value of [null,undefined,NaN,-1,'100'])assert.equal(ui.diagnosticSize(value),'未知');
});

test('diagnostic status refresh preserves prepared download',async()=>{
 const {ui,pendingGets}=harness({URL:{createObjectURL:()=> 'blob:diagnostic',revokeObjectURL:()=>{}},Blob:class{}},['diagnostics']);
 const request=ui.diagnosticRequest('status');
 ui.diagnosticDownload.value='blob:diagnostic';
 pendingGets[0].resolve({success:true,diagnostics:{size_available:true,disk_bytes:42,total_disk_bytes:100,max_bytes:100000000}});
 await request;
 assert.equal(ui.diagnosticStats.value.disk_bytes,42);
 assert.equal(ui.diagnosticDownload.value,'blob:diagnostic');
});

test('failed diagnostic size read removes stale usage',async()=>{
 const {ui,pendingGets}=harness({},['diagnostics']);
 ui.diagnosticStats.value={disk_bytes:50};
 const request=ui.diagnosticRequest('status');
 pendingGets[0].resolve({success:false,error:'读取失败'});await request;
 assert.equal(ui.diagnosticStats.value,null);
 assert.match(ui.diagnosticNotice.value,/读取失败/);
});

test('diagnostic labels and compact usage remain in settings',()=>{
 const source=fs.readFileSync(path.join(__dirname,'../pages/dashboard/app.js'),'utf8');
 for(const label of ['评估记录','原文+评估','评估上下文','完整上下文','诊断记录占用'])assert.ok(source.includes(label));
 assert.ok(!source.includes('下载脱敏记录'));
 assert.ok(!source.includes('不保存聊天原文'));
});


test('passive familiarity has a clear audit source label',()=>{
 const {ui}=harness();
 assert.equal(ui.sourceLabel('passive_familiarity'),'群聊活跃');
 assert.equal(ui.sourceLabel('judge'),'评估');
});


test('settings reminders follow the draft and saved runtime difference across save results',async()=>{
 const {ui,pending,pendingGets}=harness({},['settings']);
 const initial={'inject.enabled':false};
 ui.detailSettings.value={revision:'initial',values:{...initial},active_values:{...initial},fields:[]};
 ui.detailValues.value={...initial};
 assert.equal(ui.detailDirty.value,false);assert.equal(ui.detailNeedsReload.value,false);
 ui.detailValues.value['inject.enabled']=true;
 assert.equal(ui.detailDirty.value,true);
 const failed=ui.saveSettings();
 assert.equal(ui.detailDirty.value,true);
 pending[0].resolve({success:false,error:'保存失败'});await failed;
 assert.equal(ui.detailDirty.value,true);assert.equal(ui.detailNeedsReload.value,false);
 assert.equal(ui.detailValues.value['inject.enabled'],true);
 assert.equal(ui.detailNoticeError.value,true);assert.match(ui.detailNotice.value,/保存失败/);
 const saved=ui.saveSettings();
 pending[1].resolve({success:true,revision:'saved',values:{'inject.enabled':true},active_values:{...initial},fields:[]});await saved;
 assert.equal(ui.detailDirty.value,false);assert.equal(ui.detailNeedsReload.value,true);
 assert.equal(ui.detailNotice.value,'');assert.equal(ui.detailNoticeError.value,false);
 await ui.saveSettings();assert.equal(pending.length,2);assert.match(ui.detailNotice.value,/没有需要保存/);
 assert.equal(ui.detailNeedsReload.value,true);
 ui.detailValues.value['inject.enabled']=false;assert.equal(ui.detailDirty.value,true);
 ui.detailValues.value['inject.enabled']=true;assert.equal(ui.detailDirty.value,false);
 const refresh=ui.loadSettings();
 pendingGets[0].resolve({success:true,revision:'reloaded',values:{'inject.enabled':true},active_values:{'inject.enabled':true},fields:[]});await refresh;
 assert.equal(ui.detailDirty.value,false);assert.equal(ui.detailNeedsReload.value,false);
});

test('list drafts update reminders while preserving typed separators and revert cleanly',async()=>{
 const {ui,pendingGets}=harness({},['settings']);
 ui.detailSettings.value={revision:'list',values:{group_whitelist:['10001']},fields:[]};
 ui.detailValues.value={group_whitelist:['10001']};
 ui.updateListSetting('group_whitelist','10001, ');
 assert.equal(ui.listInputs.value.group_whitelist,'10001, ');assert.equal(ui.detailDirty.value,false);
 ui.updateListSetting('group_whitelist','10001, 20002');assert.equal(ui.detailDirty.value,true);
 ui.updateListSetting('group_whitelist','10001');assert.equal(ui.detailDirty.value,false);
 ui.updateListSetting('group_whitelist','20002');assert.equal(ui.detailDirty.value,true);
 const refresh=ui.loadSettings();
 pendingGets[0].resolve({success:true,revision:'list-refreshed',values:{group_whitelist:['10001']},fields:[]});await refresh;
 assert.equal(ui.detailDirty.value,false);assert.equal(Object.keys(ui.listInputs.value).length,0);
});

for(const restartRequired of [true,false]) test(`evaluation reminders use runtime differences when restart_required is ${restartRequired}`,async()=>{
 const {ui,pending,pendingGets}=harness({},['models']);
 const load=ui.loadEvaluation();
 pendingGets[0].resolve({success:true,revision:'r1',configured:{context_turns:8},active:{context_turns:6},max_concurrent_assessments:2,active_max_concurrent_assessments:2});await load;
 assert.equal(ui.evaluationDirty.value,false);assert.equal(ui.evaluationNeedsReload.value,true);
 ui.modelConfig.value.context_turns=9;assert.equal(ui.evaluationDirty.value,true);
 ui.modelConfig.value.context_turns=8;assert.equal(ui.evaluationDirty.value,false);
 ui.maxConcurrentAssessments.value=3;assert.equal(ui.evaluationDirty.value,true);
 const failed=ui.saveModels();
 pending[0].resolve({success:false,error:'保存失败'});await failed;
 assert.equal(ui.evaluationDirty.value,true);
 assert.equal(ui.maxConcurrentAssessments.value,3);assert.equal(ui.modelRevision.value,'r1');
 assert.equal(ui.modelNoticeError.value,true);assert.match(ui.modelNotice.value,/保存失败/);
 const saved=ui.saveModels();
 pending[1].resolve({success:true,revision:'r2',restart_required:restartRequired});await saved;
 assert.equal(ui.evaluationDirty.value,false);assert.equal(ui.evaluationNeedsReload.value,true);
 assert.equal(ui.modelNotice.value,'');assert.equal(ui.modelNoticeError.value,false);
 const refresh=ui.loadEvaluation();
 pendingGets[1].resolve({success:true,revision:'r3',configured:{context_turns:8},active:{context_turns:8},max_concurrent_assessments:3,active_max_concurrent_assessments:3});await refresh;
 assert.equal(ui.evaluationDirty.value,false);assert.equal(ui.evaluationNeedsReload.value,false);
 ui.restoreEvaluationDefaults();assert.equal(ui.evaluationDirty.value,true);
 assert.match(ui.modelNotice.value,/默认值/);assert.equal(ui.modelNoticeError.value,false);
});

for(const runtimeKnown of [true,false]) test(`settings save feedback only claims active values when runtime is known: ${runtimeKnown}`,async()=>{
 const {ui,pending}=harness();
 ui.detailSettings.value={revision:'initial',values:{'inject.enabled':false},active_values:{'inject.enabled':true},fields:[]};
 ui.detailValues.value={'inject.enabled':true};
 assert.equal(ui.detailDirty.value,true);assert.equal(ui.detailNeedsReload.value,true);
 const save=ui.saveSettings();
 const response={success:true,revision:'saved',restart_required:true,values:{'inject.enabled':true},fields:[]};
 if(runtimeKnown)response.active_values={'inject.enabled':true};
 pending[0].resolve(response);await save;
 assert.equal(ui.detailDirty.value,false);assert.equal(ui.detailNeedsReload.value,false);
 assert.equal(ui.detailNoticeError.value,false);
 assert.equal(ui.detailNotice.value,runtimeKnown?'设置已保存，当前设置已生效。':'设置已保存。');
});

for(const restartRequired of [true,false]) test(`saving evaluation values matching runtime keeps success feedback when restart_required is ${restartRequired}`,async()=>{
 const {ui,pending,pendingGets}=harness({},['models']);
 const load=ui.loadEvaluation();
 pendingGets[0].resolve({success:true,revision:'r1',configured:{context_turns:8},active:{context_turns:6},max_concurrent_assessments:3,active_max_concurrent_assessments:2});await load;
 ui.modelConfig.value.context_turns=6;ui.maxConcurrentAssessments.value=2;
 assert.equal(ui.evaluationDirty.value,true);assert.equal(ui.evaluationNeedsReload.value,true);
 const save=ui.saveModels();
 pending[0].resolve({success:true,revision:'r2',restart_required:restartRequired});await save;
 assert.equal(ui.evaluationDirty.value,false);assert.equal(ui.evaluationNeedsReload.value,false);
 assert.equal(ui.modelNoticeError.value,false);assert.equal(ui.modelNotice.value,'评估配置已保存，当前设置已生效。');
});


function passiveGroup(count=5){
 const members=Array.from({length:count},(_,i)=>({
  id:801+i,user_id:String(12345000+i),group_id:'__global__',origin_group_id:'22334455',
  source:'passive_familiarity',ts:1794000000+i,reason:`合成活跃记录 ${i+1}`,
  relation_delta:{familiarity:0.30000000000000004,affinity:0,trust:0},
  delta:0,favor_before:8.99999999,favor_after:8.99999999,reversed:i===0,event_id:'synthetic-trigger'
 }));
 return {...members[0],members};
}

test('log numbers round for display, strip trailing zero and negative zero without editing data',()=>{
 const {ui}=harness();
 for(const [raw,plain,signed] of [
  [0,'0','0'],[-0,'0','0'],[-0.04,'0','0'],[0.04,'0','0'],[0.30000000000000004,'0.3','+0.3'],
  [1.9999999,'2','+2'],[-1.9999999,'-2','-2'],[12.34,'12.3','+12.3'],[-12.34,'-12.3','-12.3']
 ]){
  assert.equal(ui.fmtNum(raw),plain);assert.equal(ui.fmtOptionalNum(raw),plain);
  assert.equal(ui.fmtDelta(raw),signed);assert.equal(ui.fmtSignedNum(raw),signed);
 }
 assert.equal(ui.fmtOptionalNum(null),'-');assert.equal(ui.fmtKnownDelta(null),'未知');
 const row=passiveGroup().members[0];const before=JSON.stringify(row);
 ui.fmtKnownDelta(ui.passiveLogDelta(row));ui.fmtOptionalNum(row.favor_before);
 assert.equal(JSON.stringify(row),before);
 ui.relationForm.value.familiarity=1.234567;
 ui.detailValues.value={'decay.familiarity_baseline':2.345678};
 ui.fmtNum(ui.relationForm.value.familiarity);ui.fmtNum(ui.detailValues.value['decay.familiarity_baseline']);
 assert.equal(ui.relationForm.value.familiarity,1.234567);
 assert.equal(ui.detailValues.value['decay.familiarity_baseline'],2.345678);
});

test('passive previews keep at most three original members and retain reversed entries',()=>{
 const {ui}=harness();
 for(const count of [1,3,5,120]){
  const row=passiveGroup(count);const before=JSON.stringify(row);
  assert.equal(ui.isPassiveGroup(row),true);
  assert.equal(ui.passiveLogMembers(row),row.members);
  const preview=ui.passiveLogPreview(row);
  assert.equal(preview.length,Math.min(count,3));
  preview.forEach((member,i)=>assert.equal(member,row.members[i]));
  assert.equal(preview[0].reversed,true);
  assert.equal(JSON.stringify(row),before);
 }
 const legacy={id:901,source:'passive_familiarity',delta:7,relation_delta:{}};
 assert.equal(ui.isPassiveGroup(legacy),false);assert.equal(ui.passiveLogMembers(legacy)[0],legacy);
 assert.equal(ui.passiveLogDelta(legacy),null);
 const undo={...legacy,source:'undo'};
 assert.equal(ui.isPassiveLog(undo),false);assert.equal(ui.isPassiveGroup(undo),false);
 assert.equal(ui.isPassiveGroup({...legacy,members:[]}),false);
});

test('server grouped log pages stay intact without regrouping or dropping matching members',async()=>{
 const {ui,pendingGets}=harness({},['logs']);
 const first=passiveGroup();const second={...passiveGroup(2),id:999,origin_group_id:'99887766'};
 const legacy={...first.members[1],id:1000,event_id:''};
 const undo={...first.members[2],id:1001,source:'undo'};
 const rows=[first,second,legacy,undo];
 const load=ui.fetchLogs();pendingGets[0].resolve({success:true,logs:rows});await load;
 assert.equal(ui.logs.value,rows);assert.equal(ui.logs.value.length,4);
 assert.equal(ui.passiveLogMembers(ui.logs.value[0]).length,5);
 assert.equal(ui.logs.value[2],legacy);assert.equal(ui.logs.value[3],undo);
});

test('a partially reversed passive group remains active until every original member is reversed',()=>{
 const {ui}=harness();const row=passiveGroup();
 assert.equal(row.reversed,true);assert.equal(ui.isLogReversed(row),false);
 row.members.forEach(member=>member.reversed=true);
 assert.equal(ui.isLogReversed(row),true);
 assert.equal(ui.isLogReversed({reversed:false}),false);assert.equal(ui.isLogReversed({reversed:true}),true);
});

test('log group display prefers real origin and never substitutes the selected group for unknown origin',()=>{
 const {ui}=harness();ui.filterGroup.value='55667788';
 for(const [row,expected] of [
  [{group_id:'__global__',origin_group_id:'11223344'},'11223344'],
  [{group_id:'22334455',origin_group_id:'11223344'},'11223344'],
  [{group_id:'22334455',origin_group_id:''},'22334455'],
  [{group_id:'__global__'},'来源群未知'],[{group_id:'__global__',origin_group_id:null},'来源群未知'],
  [{},'来源群未知']
 ]){
  const before=JSON.stringify(row);assert.equal(ui.logGroupLabel(row),expected);assert.equal(JSON.stringify(row),before);
 }
});

test('passive detail drills into the complete original record and returns to the full group',()=>{
 const {ui,reads,pending}=harness();const group=passiveGroup();
 ui.showDetail(group);ui.showLogMember({id:'outside-group'});assert.equal(ui.selectedLog.value,group);
 ui.showLogMember(group.members[4]);assert.equal(ui.selectedLog.value,group.members[4]);
 assert.equal(ui.selectedLog.value.reason,'合成活跃记录 5');
 assert.equal(ui.selectedLog.value.ts,group.members[4].ts);assert.equal(ui.selectedLogGroup.value,group);
 ui.backToLogGroup();assert.equal(ui.selectedLog.value,group);assert.equal(ui.selectedLogGroup.value,null);
 ui.showLogMember(group.members[1]);ui.closeDetail();
 assert.equal(ui.selectedLog.value,null);assert.equal(ui.selectedLogGroup.value,null);
 ui.backToLogGroup();assert.equal(ui.selectedLog.value,null);
 assert.equal(reads.length,0);assert.equal(pending.length,0);
});

test('only the chosen raw member can be undone and a successful preview closes the old group detail',async()=>{
 const {ui,pending,pendingGets}=harness({},['logs']);const group=passiveGroup();
 ui.selectedMode.value='global';ui.logDimension.value='familiarity';ui.showDetail(group);
 await ui.openUndo(group);await ui.openUndo(group.members[0]);
 assert.equal(pending.length,0);assert.equal(ui.selectedLog.value,group);
 const member=group.members[3];ui.showLogMember(member);
 const work=ui.openUndo(member);
 assert.deepEqual(JSON.parse(JSON.stringify(pending[0].params)),{bot_id:'10001',scope_mode:'global',id:member.id,dry:'1'});
 assert.equal(member.group_id,'__global__');assert.equal(ui.logGroupLabel(member),'22334455');
 assert.equal(ui.selectedLog.value,member);
 pending[0].resolve({success:true,preview:{current:9,after:9,delta:0,reason:member.reason}});await work;
 assert.equal(ui.selectedLog.value,null);assert.equal(ui.selectedLogGroup.value,null);
 assert.equal(ui.undoPreview.value.log,member);
 const done=ui.confirmUndo();assert.equal(ui.undoPreview.value,null);
 assert.deepEqual(JSON.parse(JSON.stringify(pending[1].params)),{bot_id:'10001',scope_mode:'global',id:member.id});
 pending[1].resolve({success:true});
 await new Promise(resolve=>setImmediate(resolve));
 const updated={...group,members:group.members.map(row=>row.id===member.id?{...row,reversed:true}:row)};
 pendingGets[0].resolve({success:true,logs:[updated]});await done;
 assert.equal(ui.logs.value[0],updated);assert.equal(updated.members[3].reversed,true);
 assert.equal(updated.members[1].reversed,false);assert.equal(ui.selectedLog.value,null);
});

test('failed preview keeps the selected member audit detail available for retry',async()=>{
 const {ui,pending}=harness();const group=passiveGroup();ui.showDetail(group);ui.showLogMember(group.members[1]);
 const work=ui.openUndo(group.members[1]);
 pending[0].resolve({success:false,error:'合成撤销失败'});await work;
 assert.equal(ui.selectedLog.value,group.members[1]);assert.equal(ui.selectedLogGroup.value,group);
 assert.equal(ui.undoPreview.value,null);assert.match(ui.errorMsg.value,/合成撤销失败/);
});

for(const navigation of ['close','member','group','other-detail'])test(`late undo preview cannot overwrite ${navigation} navigation`,async()=>{
 const {ui,pending}=harness();const group=passiveGroup();ui.showDetail(group);ui.showLogMember(group.members[1]);
 const work=ui.openUndo(group.members[1]);
 if(navigation==='close')ui.closeDetail();
 if(navigation==='member'){ui.backToLogGroup();ui.showLogMember(group.members[2]);}
 if(navigation==='group')ui.backToLogGroup();
 if(navigation==='other-detail')ui.showDetail({id:999,source:'judge'});
 const selected=ui.selectedLog.value;
 pending[0].resolve({success:true,preview:{current:9,after:9}});await work;
 assert.equal(ui.undoPreview.value,null);assert.equal(ui.selectedLog.value,selected);
});

test('only the latest member preview is accepted even when responses arrive in reverse order',async()=>{
 const {ui,pending}=harness();const group=passiveGroup();ui.showDetail(group);
 const old=ui.openUndo(group.members[1]);const current=ui.openUndo(group.members[2]);
 pending[1].resolve({success:true,preview:{current:9,after:9}});await current;
 pending[0].resolve({success:false,error:'过期错误'});await old;
 assert.equal(ui.undoPreview.value.id,group.members[2].id);assert.equal(ui.errorMsg.value,'');
 assert.equal(ui.selectedLog.value,null);
});

for(const change of ['bot','mode'])test(`scope ${change} change clears passive member navigation and ignores old undo preview`,async()=>{
 const {ui,pending}=harness();const group=passiveGroup();ui.showDetail(group);ui.showLogMember(group.members[1]);
 const work=ui.openUndo(group.members[1]);
 if(change==='bot')ui.selectedBot.value='20002';else ui.selectedMode.value='global';
 await ui.selectBot();
 const current={id:1234,source:'judge'};ui.showDetail(current);
 pending[0].resolve({success:true,preview:{current:9,after:9}});await work;
 assert.equal(ui.selectedLog.value,current);assert.equal(ui.selectedLogGroup.value,null);assert.equal(ui.undoPreview.value,null);
});

test('scope changes after confirming a member undo ignore its completion and preserve the new detail',async()=>{
 const {ui,pending,reads}=harness();const member=passiveGroup().members[1];
 const preview=ui.openUndo(member);pending[0].resolve({success:true,preview:{current:9,after:9}});await preview;
 const done=ui.confirmUndo();ui.selectedBot.value='20002';await ui.selectBot();
 const current={id:1234,source:'judge'};ui.showDetail(current);
 const count=reads.filter(row=>row.endpoint==='logs').length;
 pending[1].resolve({success:true});await done;
 assert.equal(ui.selectedLog.value,current);assert.equal(ui.undoPreview.value,null);
 assert.equal(reads.filter(row=>row.endpoint==='logs').length,count);
});


test('decay axes follow the API in FAT order and temporary relations take priority',()=>{
 const {ui}=harness();
 const axes=['familiarity','affinity','trust'];
 for(let mask=0;mask<8;mask++){
  const selected=axes.filter((_,index)=>mask&(1<<index));
  const row={decaying_dimensions:[...selected].reverse(),decayed:false,trust:-50};
  assert.deepEqual(Array.from(ui.decayAxes(row)),selected);
  assert.deepEqual(Array.from(ui.decayAxes({...row,temporary:{active:true}})),[]);
  assert.deepEqual(Array.from(ui.decayAxes({...row,temporary:{active:false}})),selected);
 }
 assert.deepEqual(Array.from(ui.decayAxes({decaying_dimensions:['trust','trust','unknown','familiarity']})),['familiarity','trust']);
 for(const decaying_dimensions of [undefined,null,'trust',{}])assert.deepEqual(Array.from(ui.decayAxes({decaying_dimensions,decayed:true,idle_days:20})),[]);
 assert.deepEqual(Array.from(ui.decayAxes({decaying_dimensions:['trust'],trust:-80})),['trust']);
});

test('overview decay labels keep idle days, three-axis shorthand and existing theme colors',()=>{
 const source=fs.readFileSync(path.join(__dirname,'../pages/dashboard/app.js'),'utf8');
 const cell=source.split('<td class="xx-overview-status-cell">')[1].split('</td>')[0];
 assert.match(cell,/v-if="u\.temporary\?\.active"[^>]*>临时关系/);
 assert.match(cell,/v-else-if="decayAxes\(u\)\.length"/);
 assert.match(cell,/v-if="decayAxes\(u\)\.length < 3"/);
 assert.match(cell,/v-for="axis in decayAxes\(u\)"/);
 assert.match(cell,/familiarity:'F',affinity:'A',trust:'T'/);
 assert.match(cell,/<span>衰减中<\/span>/);
 assert.match(cell,/u\.idle_days != null && u\.idle_days >= 3/);
 assert.match(cell,/u\.idle_days }}天未动/);
 assert.match(cell,/>—<\/span>/);
 assert.doesNotMatch(cell,/u\.decayed|overflow|scroll/);
 const css=fs.readFileSync(path.join(__dirname,'../pages/dashboard/app.css'),'utf8');
 for(const [axis,color] of [['familiarity','sage'],['affinity','warm'],['trust','plum']])assert.ok(css.includes(`.xx-decay-${axis} { color: var(--xx-${color}); }`));
 assert.match(css,/\.xx-decay-status\s*\{[^}]*white-space: nowrap;/);
});

test('title model follows review selection and reports a missing model without changing drafts',()=>{
 const {ui,pending,reads}=harness();
 assert.equal(ui.providerPlaceholder('relation_title.provider_id'),'跟随复核模型');
 assert.equal(ui.providerPlaceholder('judge.provider_id'),'跟随宿主默认模型');
 assert.equal(ui.providerPlaceholder('assessment.large_provider_id'),'不使用复核模型');
 ui.detailValues.value={'relation_title.enabled':true,'relation_title.provider_id':'','assessment.large_provider_id':''};
 const before=JSON.stringify(ui.detailValues.value);
 assert.equal(ui.titleProviderMissing.value,true);
 assert.equal(JSON.stringify(ui.detailValues.value),before);
 ui.detailValues.value['assessment.large_provider_id']='review-model';
 assert.equal(ui.titleProviderMissing.value,false);
 ui.detailValues.value['assessment.large_provider_id']='   ';
 ui.detailValues.value['relation_title.provider_id']='chosen-title-model';
 assert.equal(ui.titleProviderMissing.value,false);
 ui.detailValues.value['relation_title.provider_id']='';
 ui.detailValues.value['relation_title.enabled']=false;
 assert.equal(ui.titleProviderMissing.value,false);
 assert.equal(pending.length,0);assert.equal(reads.length,0);
 const source=fs.readFileSync(path.join(__dirname,'../pages/dashboard/app.js'),'utf8');
 assert.match(source,/field\.path === 'relation_title\.provider_id' && titleProviderMissing/);
 assert.ok(source.includes('请配置复核模型或选择称谓模型。'));
});


test('relation preview uses GET and ignores completion after member closes and reopens',async()=>{
 const {ui,pendingGets,pending}=harness();
 const opened=ui.openMember({group_id:'7001',user_id:'8001'});
 pendingGets[0].resolve({success:true,member:{group_id:'7001',user_id:'8001',tags:[],impression:'旧资料'}});await opened;
 const old=ui.previewMaterials();
 assert.equal(pendingGets[1].params.action,'preview');assert.equal(pending.length,0);
 ui.closeMember();
 const reopened=ui.openMember({group_id:'7001',user_id:'8001'});
 pendingGets[2].resolve({success:true,member:{group_id:'7001',user_id:'8001',tags:[],impression:'当前资料'}});await reopened;
 const current=ui.previewMaterials();
 pendingGets[1].resolve({success:true,preview:{block:'旧快照'}});await old;
 assert.equal(ui.materialPreview.value,null);assert.equal(ui.materialPreviewLoading.value,true);
 pendingGets[3].resolve({success:true,preview:{block:'当前快照',selection:[]}});await current;
 assert.equal(ui.materialPreview.value.block,'当前快照');assert.equal(ui.materialPreviewLoading.value,false);
});

test('diagnostic history comes from recorded rows and clear removes the displayed copy',async()=>{
 const {ui,pendingGets,pending}=harness({},['diagnostics']);
 const load=ui.diagnosticRequest('history');
 assert.equal(pendingGets[0].params.action,'history');
 pendingGets[0].resolve({success:true,history:[{note:'未记录',block:null,selection:null}]});await load;
 assert.equal(ui.materialHistory.value.length,1);
 await ui.diagnosticRequest('clear');const cleared=ui.diagnosticRequest('clear');
 pending[0].resolve({success:true,diagnostics:{}});await cleared;
 assert.equal(ui.materialHistory.value.length,0);
});


for(const group of ['', '7001']) test(`global preview binds the selected member and group ${group || 'all'}`,async()=>{
 const {ui,pendingGets,pending}=harness();
 ui.selectedMode.value='global';ui.filterGroup.value=group;
 ui.groups.value=[{group_id:'7001'},{group_id:'7002'}];
 assert.equal(ui.canPreviewMaterials.value,false);
 const opened=ui.openMember({group_id:'7002',user_id:'8001'});
 pendingGets[0].resolve({success:true,member:{group_id:group,user_id:'8001',tags:[],impression:''}});await opened;
 assert.equal(ui.canPreviewMaterials.value,true);
 const preview=ui.previewMaterials();
 const params=pendingGets[1].params;
 assert.equal(params.bot_id,'10001');assert.equal(params.scope_mode,'global');
 assert.equal(params.group_id,group);assert.equal(params.user_id,'8001');assert.equal(params.action,'preview');
 await ui.previewMaterials();assert.equal(pendingGets.length,2);assert.equal(pending.length,0);
 const content={relationship:'熟悉，但信任仍有保留。',impression:'',events:[]};
 pendingGets[1].resolve({success:true,preview:{available:true,content,block:'完整提示词',selection:[]}});await preview;
 assert.equal(ui.materialPreview.value.content,content);
 assert.equal(ui.materialPreviewLoading.value,false);
 ui.selectedMode.value='per_group';
 assert.equal(ui.canPreviewMaterials.value,false);
 await ui.previewMaterials();assert.equal(pendingGets.length,2);
 ui.closeMember();assert.equal(ui.canPreviewMaterials.value,false);
});

test('per-group preview still requires a real group and ignores an old scope result',async()=>{
 const {ui,pendingGets}=harness();
 await ui.openMember({group_id:'',user_id:'8001'});
 assert.equal(ui.canPreviewMaterials.value,false);assert.equal(pendingGets.length,0);
 await ui.previewMaterials();assert.equal(pendingGets.length,0);
 const opened=ui.openMember({group_id:'7001',user_id:'8001'});
 pendingGets[0].resolve({success:true,member:{group_id:'7001',user_id:'8001',tags:[]}});await opened;
 const preview=ui.previewMaterials();
 ui.selectedBot.value='20002';await ui.selectBot();
 pendingGets[1].resolve({success:true,preview:{block:'旧Bot资料'}});await preview;
 assert.equal(ui.materialPreview.value,null);assert.equal(ui.materialPreviewLoading.value,false);
});

test('preview presents selected content as text and keeps full prompts collapsed',()=>{
 const source=fs.readFileSync(path.join(__dirname,'../pages/dashboard/app.js'),'utf8');
 const section=source.slice(source.indexOf('<summary>当前关系资料预览</summary>'),source.indexOf('<summary>近期评审'));
 assert.match(section,/:disabled="materialPreviewLoading \|\| !canPreviewMaterials"/);
 assert.ok(section.includes('{{ materialPreview.content.relationship }}'));
 assert.ok(section.includes('{{ materialPreview.content.impression }}'));
 assert.ok(section.includes('materialPreview.content.events'));
 assert.doesNotMatch(section,/v-html|<details[^>]*\sopen(?:\s|>|=)/);
 assert.match(section,/<details v-if="materialPreview.block"[^>]*>\s*<summary>完整注入文本（含提示词）<\/summary>\s*<pre[^>]*>{{ materialPreview.block }}<\/pre>\s*<\/details>/);
 assert.match(source,/<details v-if="item.block"[^>]*>\s*<summary>完整注入文本（含提示词）<\/summary>/);
 assert.ok(!section.includes('请先选择真实群'));
});
