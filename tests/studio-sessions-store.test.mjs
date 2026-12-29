import test,{afterEach,beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,mkdir,writeFile,readFile,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
  desktopSessionPaths,readQueue,writeQueue,locateDirectory,fingerprintDirectory,fileHash,
  removeArtifacts,validateDerivedState,cleanDerivedState,describeDeletion,sessionPaths,digest,
} from '../apps/dsh-plugins/studio-sessions/session-store.mjs';

let root;
beforeEach(async()=>{root=await mkdtemp(join(tmpdir(),'sess-store-'));});
afterEach(async()=>{await rm(root,{recursive:true,force:true});});

const paths=()=>sessionPaths(root);
async function seed(project,id,files={'session.jsonl':'{"a":1}\n'}){
  const dir=join(paths().sessions,project,id);
  await mkdir(dir,{recursive:true});
  for(const [n,c] of Object.entries(files))await writeFile(join(dir,n),c);
  return dir;
}
const q=(state,entryState)=>({schemaVersion:1,requests:[{state,sessions:[{state:entryState}]}]});

test('desktopSessionPaths rejects non-Windows homes',()=>{
  assert.throws(()=>desktopSessionPaths('relative'),/absolute local Windows home/);
  assert.throws(()=>desktopSessionPaths('/home/user'),/absolute local Windows home/);
});

test('fileHash matches the known SHA-256 vector and detects mutation',async()=>{
  const p=join(root,'f');
  await writeFile(p,'abc');
  assert.equal(await fileHash(p),'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  await writeFile(p,'abd');
  assert.notEqual(await fileHash(p),'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('readQueue returns empty queue when missing and round-trips writeQueue',async()=>{
  assert.deepEqual(await readQueue(root),{schemaVersion:1,requests:[]});
  const value=q('pending','pending');
  await writeQueue(root,value);
  assert.deepEqual(await readQueue(root),value);
});

test('readQueue accepts consistent terminal states',async()=>{
  for(const [r,e] of [['deleted','deleted'],['cancelled','cancelled'],['blocked','blocked'],['applying','deleting']]){
    await writeQueue(root,q(r,e));
    assert.equal((await readQueue(root)).requests[0].state,r);
  }
});

test('readQueue rejects inconsistent queues',async()=>{
  const bad=[
    null,
    {schemaVersion:2,requests:[]},
    {schemaVersion:1,requests:{}},
    {schemaVersion:1,requests:[null]},
    {schemaVersion:1,requests:[{state:'weird',sessions:[{state:'pending'}]}]},
    {schemaVersion:1,requests:[{state:'pending',sessions:[]}]},
    {schemaVersion:1,requests:[{state:'pending',sessions:[null]}]},
    {schemaVersion:1,requests:[{state:'pending',sessions:[{state:'bogus'}]}]},
    q('deleted','pending'),
    q('cancelled','deleting'),
    q('blocked','pending'),
    q('deleted','blocked'),
    q('cancelled','deleted'),
  ];
  for(const value of bad){
    await writeQueue(root,value);
    await assert.rejects(()=>readQueue(root),/inconsistent session deletion queue/);
  }
});

test('readQueue propagates invalid JSON errors',async()=>{
  await mkdir(join(root,'data/session-library'),{recursive:true});
  await writeFile(paths().queue,'{not json');
  await assert.rejects(()=>readQueue(root),SyntaxError);
});

test('locateDirectory finds exactly one matching session',async()=>{
  const dir=await seed('p1','s1');
  await seed('p1','s2');
  assert.equal(await locateDirectory(root,'s1'),dir);
  await assert.rejects(()=>locateDirectory(root,'missing'),/not materialized/);
  await seed('p2','s1');
  await assert.rejects(()=>locateDirectory(root,'s1'),/Ambiguous/);
});

test('locateDirectory rejects non-directory artifact and skips stray files',async()=>{
  await seed('p1','s1');
  await writeFile(join(paths().sessions,'stray.txt'),'x');
  await mkdir(join(paths().sessions,'p3'),{recursive:true});
  await writeFile(join(paths().sessions,'p3','s9'),'file');
  await assert.rejects(()=>locateDirectory(root,'s9'),/not a directory/);
  assert.ok(await locateDirectory(root,'s1'));
});

test('fingerprintDirectory hashes logs and reflects content changes',async()=>{
  const dir=await seed('p1','s1',{'session.jsonl':'abc','session.lock':'l'});
  const fp=await fingerprintDirectory(root,dir);
  assert.equal(fp.directory,'p1/s1');
  assert.deepEqual(fp.files,[{name:'session.jsonl',bytes:3,sha256:'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'}]);
  assert.equal(fp.fingerprint,digest(fp.files));
  await writeFile(join(dir,'session.jsonl'),'abd');
  const fp2=await fingerprintDirectory(root,dir);
  assert.notEqual(fp2.fingerprint,fp.fingerprint);
});

test('fingerprintDirectory rejects unsupported/empty directories and outside paths',async()=>{
  const dir=await seed('p1','s1',{'notes.txt':'x'});
  await assert.rejects(()=>fingerprintDirectory(root,dir),/unsupported artifacts/);
  const empty=await seed('p1','s2',{});
  await assert.rejects(()=>fingerprintDirectory(root,empty),/no durable generation log/);
  assert.deepEqual((await fingerprintDirectory(root,empty,{allowPartial:true})).files,[]);
  await assert.rejects(()=>fingerprintDirectory(root,root),/outside/);
});

test('describeDeletion validates blockers, busy, subagent and returns fingerprint',async()=>{
  await seed('p1','s1');
  const header={id:'s1',createdAt:'t',version:1};
  await assert.rejects(()=>describeDeletion(root,header,[header],{busy:true}),/処理中/);
  await assert.rejects(()=>describeDeletion(root,{...header,origin:'subagent'},[header]),/サブエージェント/);
  await assert.rejects(()=>describeDeletion(root,header,[header,{id:'c',parentSession:'s1'}]),/1 件/);
  const d=await describeDeletion(root,header,[header]);
  assert.equal(d.sessionId,'s1');
  assert.deepEqual(d.identity,{id:'s1',createdAt:'t',version:1,cwd:null,parentSession:null,isSeeded:false,origin:null});
  assert.equal(d.directory,'p1/s1');
});

test('removeArtifacts deletes matching files and directory, refuses changed ones',async()=>{
  const dir=await seed('p1','s1',{'session.jsonl':'abc','session.lock':'l'});
  const entry=await fingerprintDirectory(root,dir);
  await writeFile(join(dir,'session.jsonl'),'abd');
  await assert.rejects(()=>removeArtifacts(root,entry),/changed artifacts/);
  assert.equal(await readFile(join(dir,'session.jsonl'),'utf8'),'abd');
  await writeFile(join(dir,'session.jsonl'),'abc');
  await removeArtifacts(root,entry);
  await assert.rejects(()=>stat(dir),{code:'ENOENT'});
  await removeArtifacts(root,entry);
});

test('removeArtifacts rejects directory outside storage',async()=>{
  await assert.rejects(()=>removeArtifacts(root,{directory:'..',files:[]}),/outside/);
});

async function writeWorkspace(value){
  const p=join(paths().home,'storages/workspace.json');
  await mkdir(join(paths().home,'storages'),{recursive:true});
  await writeFile(p,JSON.stringify(value));
  return p;
}
const workspace=()=>({unit:{name:'workspace',version:2},global:{archivedSessionIds:['a','b'],pinnedSessionIds:['b','c']},tables:{workspaces:{w:{sessionIds:['a','b','c']}}}});

test('validateDerivedState passes with no state and with valid workspace',async()=>{
  await validateDerivedState(root,['a']);
  await writeWorkspace(workspace());
  await validateDerivedState(root,['a']);
});

test('validateDerivedState rejects bad schema, pending mutation, legacy cache and bad keys',async()=>{
  await writeWorkspace({...workspace(),unit:{name:'x',version:2}});
  await assert.rejects(()=>validateDerivedState(root,[]),/Unsupported workspace storage schema/);
  const w=workspace();w.tables.workspaces=[];
  await writeWorkspace(w);
  await assert.rejects(()=>validateDerivedState(root,[]),/Unsupported workspace storage schema/);
  const w2=workspace();w2.global.pendingMutation={};
  await writeWorkspace(w2);
  await assert.rejects(()=>validateDerivedState(root,[]),/recovery must finish/);
  await writeWorkspace(workspace());
  await assert.rejects(()=>validateDerivedState(root,['bad/id']),/projection-cache session key/);
  const cache=join(paths().home,'storages/session_projcache/sessions');
  await mkdir(join(cache,'dir.json'),{recursive:true});
  await assert.rejects(()=>validateDerivedState(root,['dir']),/Unsupported projection cache artifact/);
  await writeFile(join(paths().home,'storages/session_projcache.json'),'{}');
  await assert.rejects(()=>validateDerivedState(root,[]),/Legacy shared projection cache/);
});

test('cleanDerivedState removes ids from workspace and projection cache only for targets',async()=>{
  const p=await writeWorkspace(workspace());
  const cache=join(paths().home,'storages/session_projcache/sessions');
  await mkdir(cache,{recursive:true});
  await writeFile(join(cache,'a.json'),'{}');
  await writeFile(join(cache,'c.json'),'{}');
  await cleanDerivedState(root,new Set(['a','b']));
  const v=JSON.parse(await readFile(p,'utf8'));
  assert.deepEqual(v.tables.workspaces.w.sessionIds,['c']);
  assert.deepEqual(v.global.archivedSessionIds,[]);
  assert.deepEqual(v.global.pinnedSessionIds,['c']);
  await assert.rejects(()=>stat(join(cache,'a.json')),{code:'ENOENT'});
  assert.ok(await stat(join(cache,'c.json')));
  await cleanDerivedState(root,new Set(['a']));
});

test('cleanDerivedState rejects bad schema, membership and keys; tolerates missing files',async()=>{
  await cleanDerivedState(root,new Set(['a']));
  await writeWorkspace({unit:{name:'workspace',version:1}});
  await assert.rejects(()=>cleanDerivedState(root,new Set()),/Unsupported workspace storage schema/);
  const w=workspace();w.tables.workspaces.w={};
  await writeWorkspace(w);
  await assert.rejects(()=>cleanDerivedState(root,new Set()),/Unsupported workspace membership/);
  await writeWorkspace(workspace());
  await assert.rejects(()=>cleanDerivedState(root,new Set(['../x'])),/projection-cache session key/);
});
