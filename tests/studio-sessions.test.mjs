import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,writeFile,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Config,createLibrary,libraryHandler,apply,PATH} from '../apps/dsh-plugins/studio-sessions/index.mjs';

const ID1='11111111-1111-4111-8111-111111111111';
const ID2='22222222-2222-4222-8222-222222222222';
const ID3='33333333-3333-4333-8333-333333333333';
const dirs=[];
async function tmp(){const d=await mkdtemp(join(tmpdir(),'studio-sessions-'));dirs.push(d);return d;}
test.afterEach(async()=>{while(dirs.length)await rm(dirs.pop(),{recursive:true,force:true});});

const header=id=>({id,createdAt:'2026-01-01T00:00:00.000Z',version:3});
const lib=(root,extra={})=>createLibrary({root,list:async()=>[{header:header('a')},{header:{...header('b'),parentSession:'a'}}],live:id=>id==='a'?{running:true}:{pending:false},...extra});

test('Config validates desktop platform separately from web config',()=>{
  const v=Config['~standard'].validate;
  assert.deepEqual(v({platform:'desktop'}),{value:{platform:'desktop'}});
  assert.match(v({platform:'desktop',extra:1}).issues[0].message,/app-owned DSH home/);
  assert.ok(v({}).issues);
});

test('snapshot reports sessions, busy flags, dependencies and empty requests',async()=>{
  const root=await tmp();
  const snap=await lib(root,{desktop:true,startup:true}).snapshot();
  assert.equal(snap.desktop,true);
  assert.equal(snap.startup,true);
  assert.deepEqual(snap.requests,[]);
  assert.equal(snap.sessions.length,2);
  assert.equal(snap.sessions[0].busy,true);
  assert.deepEqual(snap.sessions[0].dependencies,['b']);
  assert.equal(snap.sessions[1].busy,false);
  assert.equal(snap.sessions[1].pending,false);
  assert.match(snap.revision,/^[a-f0-9]{64}$/);
});

test('snapshot with no sessions is empty',async()=>{
  const root=await tmp();
  const snap=await createLibrary({root,list:async()=>[],live:()=>null}).snapshot();
  assert.deepEqual(snap.sessions,[]);
});

test('mutate rejects unsupported actions and invalid preview input',async()=>{
  const root=await tmp();
  const l=lib(root);
  await assert.rejects(l.mutate({action:'nope'}),e=>e.status===400);
  await assert.rejects(l.mutate(null),e=>e.status===400);
  await assert.rejects(l.mutate({action:'preview',sessionIds:[]}),e=>e.status===400);
  await assert.rejects(l.mutate({action:'preview',sessionIds:['a','a']}),e=>e.status===400);
  await assert.rejects(l.mutate({action:'preview',sessionIds:['bad id']}),e=>e.status===400);
  await assert.rejects(l.mutate({action:'preview',sessionIds:['missing']}),/見つかりません/);
  await assert.rejects(l.mutate({action:'schedule',requestId:'x',previewId:'y'}),e=>e.status===400);
  await assert.rejects(l.mutate({action:'schedule',requestId:ID1,previewId:ID2}),/期限が切れ/);
  await assert.rejects(l.mutate({action:'cancel',requestId:'x'}),e=>e.status===400);
  await assert.rejects(l.mutate({action:'cancel',requestId:ID1}),e=>e.status===404);
});

async function seedQueue(root,requests){
  await mkdir(join(root,'data/session-library'),{recursive:true});
  await writeFile(join(root,'data/session-library/queue.json'),JSON.stringify({schemaVersion:1,requests}));
}
const req=(id,state,entryState,previewId=ID3)=>({id,previewId,requestedAt:'2026-01-01T00:00:00.000Z',state,sessions:[{sessionId:'a',state:entryState}]});

test('cancel pending request persists cancellation and is idempotent',async()=>{
  const root=await tmp();
  await seedQueue(root,[req(ID1,'pending','pending'),req(ID2,'deleted','deleted')]);
  const l=lib(root);
  const out=await l.mutate({action:'cancel',requestId:ID1});
  assert.equal(out.request.state,'cancelled');
  assert.deepEqual(out.request.results,[{sessionId:'a',state:'cancelled',error:null}]);
  const stored=JSON.parse(await readFile(join(root,'data/session-library/queue.json'),'utf8'));
  assert.equal(stored.requests[0].state,'cancelled');
  assert.equal((await l.mutate({action:'cancel',requestId:ID1})).request.state,'cancelled');
  await assert.rejects(l.mutate({action:'cancel',requestId:ID2}),/取消できません/);
});

test('schedule with an already-used request id returns the prior receipt or refuses a different preview',async()=>{
  const root=await tmp();
  await seedQueue(root,[req(ID1,'pending','pending',ID3)]);
  const l=lib(root);
  const reused=await l.mutate({action:'schedule',requestId:ID1,previewId:ID3});
  assert.equal(reused.reused,true);
  assert.equal(reused.request.id,ID1);
  await assert.rejects(l.mutate({action:'schedule',requestId:ID1,previewId:ID2}),/使用済み/);
  const snap=await l.snapshot();
  assert.equal(snap.sessions[0].pending,true);
  await assert.rejects(l.mutate({action:'preview',sessionIds:['a']}),/既に削除予約/);
});

test('libraryHandler routes methods and maps errors',async()=>{
  const calls=[];
  const library={snapshot:async()=>({ok:1}),mutate:async body=>{calls.push(body);if(body.fail==='status')throw Object.assign(Error('boom'),{status:409});if(body.fail)throw Error('secret');return {done:true};}};
  let allowed=true;
  const h=libraryHandler({library,mutationAllowed:()=>allowed});
  const call=(method,url='http://x/api',body)=>h(new Request(url,{method,...(body?{body:JSON.stringify(body)}:{})}));
  let r=await call('GET');
  assert.equal(r.status,200);assert.deepEqual(await r.json(),{ok:1});
  assert.equal((await call('GET','http://x/api?q=1')).status,400);
  assert.equal((await call('DELETE')).status,405);
  allowed=false;
  assert.equal((await call('POST','http://x/api',{})).status,403);
  allowed=true;
  r=await call('POST','http://x/api',{a:1});
  assert.equal(r.status,200);assert.deepEqual(await r.json(),{done:true});
  r=await call('POST','http://x/api',{fail:'status'});
  assert.equal(r.status,409);assert.equal((await r.json()).error,'boom');
  r=await call('POST','http://x/api',{fail:true});
  assert.equal(r.status,503);assert.doesNotMatch(JSON.stringify(await r.json()),/secret/);
  assert.equal((await call('POST','http://x/api',undefined)).status,503);
  assert.equal(calls.length,3);
});

test('apply registers session and workspace routes for the web host',async()=>{
  const root=await tmp();
  await mkdir(join(root,'config'),{recursive:true});
  await writeFile(join(root,'config/environment.json'),JSON.stringify({dshHome:'data/dsh',dshPort:4567}));
  const registered=[];
  const ctx={
    webServer:{},
    effect:fn=>fn(),
    get:key=>key==='studioSessionStartup',
    connection:{fetch:{register:r=>registered.push(r)}},
    sessionPersistence:{list:async()=>[{header:header('a')}]},
    agents:new Map([['a',{status:'running',inbox:{hasPending:true}}]]),
    sessions:new Map([['a',{seq:7}]]),
    workspaceRegistry:{list:()=>[]}
  };
  await apply(ctx,{runtimeRoot:root});
  assert.equal(registered.length,2);
  assert.equal(registered[0].path,PATH);
  assert.deepEqual(registered[0].methods,['GET','POST']);
  const res=await registered[0].fetch(new Request('http://127.0.0.1:4567'+PATH));
  const body=await res.json();
  assert.equal(body.startup,true);
  assert.equal(body.sessions[0].busy,true);
});

test('apply rejects a runtime without the verified session layout',async()=>{
  const root=await tmp();
  await mkdir(join(root,'config'),{recursive:true});
  await writeFile(join(root,'config/environment.json'),JSON.stringify({dshHome:'other',dshPort:1}));
  await assert.rejects(apply({},{runtimeRoot:root}),/verified runtime session layout/);
});
