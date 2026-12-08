import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Config,createLibrary,libraryHandler,assertWebSessionHost,apply} from '../apps/dsh-plugins/studio-sessions/index.mjs';

const UUID='11111111-1111-4111-8111-111111111111';
let root;
test.beforeEach(async()=>{root=await mkdtemp(join(tmpdir(),'studio-sessions-'));});
test.afterEach(async()=>{await rm(root,{recursive:true,force:true});});

const lib=(headers=[],extra={})=>createLibrary({root,list:async()=>headers.map(header=>({header})),live:()=>({}),...extra});
const req=(method,body,url='http://x/api')=>new Request(url,{method,...(body===undefined?{}:{body:JSON.stringify(body)})});

test('Config validates desktop platform strictly',()=>{
  const v=Config['~standard'].validate;
  assert.deepEqual(v({platform:'desktop'}),{value:{platform:'desktop'}});
  const bad=v({platform:'desktop',extra:1});
  assert.equal(bad.issues[0].path[0],'platform');
});

test('assertWebSessionHost rejects electron',()=>{
  assert.throws(()=>assertWebSessionHost({electron:'1'}),/managed Web Host/);
  assert.doesNotThrow(()=>assertWebSessionHost({}));
});

test('snapshot of empty library',async()=>{
  const s=await lib([],{desktop:true,startup:true}).snapshot();
  assert.equal(s.desktop,true);
  assert.equal(s.startup,true);
  assert.deepEqual(s.sessions,[]);
  assert.deepEqual(s.requests,[]);
});

test('snapshot lists sessions with busy flag',async()=>{
  const h={id:'a',createdAt:'t',version:1};
  const s=await lib([h],{live:()=>({running:true})}).snapshot();
  assert.equal(s.sessions[0].busy,true);
  assert.equal(s.sessions[0].pending,false);
  assert.equal(s.sessions[0].origin,null);
});

test('mutate refuses unknown action with 400',async()=>{
  await assert.rejects(lib().mutate({action:'nope'}),e=>e.status===400);
});

test('preview validates input',async()=>{
  const l=lib();
  for(const ids of [undefined,[],['a','a'],['bad id'],[1],Array.from({length:101},(_,i)=>'s'+i)])
    await assert.rejects(l.mutate({action:'preview',sessionIds:ids}),e=>e.status===400);
});

test('preview of missing session is refused',async()=>{
  await assert.rejects(lib().mutate({action:'preview',sessionIds:['missing']}),e=>e.status===409);
});

test('schedule validates ids and expired previews',async()=>{
  const l=lib();
  await assert.rejects(l.mutate({action:'schedule'}),e=>e.status===400);
  await assert.rejects(l.mutate({action:'schedule',requestId:UUID,previewId:UUID}),e=>e.status===409);
});

test('cancel validates and reports missing request',async()=>{
  const l=lib();
  await assert.rejects(l.mutate({action:'cancel',requestId:'x'}),e=>e.status===400);
  await assert.rejects(l.mutate({action:'cancel',requestId:UUID}),e=>e.status===404);
});

test('mutations are serialized after a failure',async()=>{
  const l=lib();
  const a=l.mutate({action:'nope'}).catch(e=>e.status);
  const b=l.mutate({action:'cancel',requestId:UUID}).catch(e=>e.status);
  assert.deepEqual([await a,await b],[400,404]);
});

test('handler routes methods',async()=>{
  const calls=[];
  const library={snapshot:async()=>({ok:1}),mutate:async b=>{calls.push(b);return {done:true};}};
  const h=libraryHandler({library,mutationAllowed:()=>true});
  let r=await h(req('GET'));
  assert.equal(r.status,200);
  assert.deepEqual(await r.json(),{ok:1});
  r=await h(req('POST',{a:1}));
  assert.equal(r.status,200);
  assert.deepEqual(calls,[{a:1}]);
  assert.equal((await h(req('PUT',{}))).status,405);
  assert.equal((await h(req('GET',undefined,'http://x/api?q=1'))).status,400);
});

test('handler forbids disallowed mutation',async()=>{
  const library={snapshot:async()=>({}),mutate:async()=>assert.fail('must not mutate')};
  const h=libraryHandler({library,mutationAllowed:()=>false});
  assert.equal((await h(req('POST',{}))).status,403);
});

test('handler hides internal errors and surfaces status errors',async()=>{
  const boom={snapshot:async()=>{throw new Error('secret detail');},mutate:async()=>{throw Object.assign(new Error('refused'),{status:409});}};
  const h=libraryHandler({library:boom,mutationAllowed:()=>true});
  let r=await h(req('GET'));
  assert.equal(r.status,503);
  assert.doesNotMatch(JSON.stringify(await r.json()),/secret detail/);
  r=await h(req('POST',{}));
  assert.equal(r.status,409);
  assert.equal((await r.json()).error,'refused');
});

test('apply rejects when running under electron host',async()=>{
  const prev=process.versions.electron;
  Object.defineProperty(process.versions,'electron',{value:'1',configurable:true,enumerable:true});
  try{await assert.rejects(apply({},{}),/managed Web Host/);}
  finally{delete process.versions.electron;if(prev!==undefined)Object.defineProperty(process.versions,'electron',{value:prev,configurable:true});}
});
