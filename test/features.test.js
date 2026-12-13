import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';

process.env.JOB_MANAGER_DB = ':memory:';
process.env.JOB_MANAGER_PORT = '0';
const {server} = await import('../src/server.js');
const {db} = await import('../src/db.js');
if (!server.listening) await once(server,'listening');
after(()=>server.close());
const base = 'http://127.0.0.1:'+server.address().port+'/api/';
async function api(path,body,method = body ? 'POST':'GET') {
  const res = await fetch(base+path,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
}
const job = async (command,extra={}) => (await api('jobs',{name:'test',command,...extra})).id;
const graph = (ids,edges=[],extra={}) => ({
  name:'net', nodes:ids.map((job_id,temp_id)=>({temp_id,job_id})),edges,...extra
});
const net = async (...args) => (await api('jobnets',graph(...args))).id;
const start = async id => (await api('jobnets/'+id+'/run',{})).run_id;
async function finish(id) {
  for (let i=0;i<250;i++) {
    const run = await api('runs/'+id);
    if (run.status !== 'running') return run;
    await delay(20);
  }
  assert.fail('run stalled');
}

test('conditions, retries, final notifications',async t=>{
  const original = global.fetch;
  const messages = [];
  t.mock.method(global,'fetch',(url,options)=>{
    if (url.startsWith(base)) return original(url,options);
    messages.push(JSON.parse(options.body).text);
    return Promise.resolve(new Response('ok'));
  });
  const webhook='https://example.invalid/test';
  const bad = await job('exit 7',{retries:1,webhook});
  const good = await job('true');
  const edges = ['success','failed','always','code','code'].map((rule,i)=>({from:0,to:i+1,rule,code:i===3?7:8}));
  const id = await net([bad,good,good,good,good,good],edges,{webhook});
  const run = await finish(await start(id));
  assert.equal(run.nodes[0].attempts,2);
  assert.deepEqual(run.nodes.map(n=>n.status),['failed','skipped','success','success','success','skipped']);
  assert.equal(messages.length,2);
});
test('timeout and successful skip',async()=>{
  const slow = await job('sleep 10',{timeout:1});
  const run = await finish(await start(await net([slow])));
  assert.match(run.nodes[0].stderr,/タイムアウト/);
  const ok = await job('true');
  const id = await net([ok,slow],[{from:0,to:1,rule:'failed'}]);
  assert.equal((await finish(await start(id))).status,'success');
});
test('nested success, cycle rollback, cancel',async()=>{
  const good = await job('true');
  const child = await net([good]);
  const call = await job('',{child_id:child});
  const parent = await net([call]);
  await assert.rejects(api('jobnets/'+child,graph([call]),'PUT'),/循環/);
  await assert.rejects(api('jobs/'+good,{child_id:parent},'PUT'),/循環/);
  const run = await finish(await start(parent));
  assert.equal(run.status,'success');
  assert.equal((await finish(run.nodes[0].child_run)).trigger,'nested');
  await api('jobs/'+good,{command:'sleep 10'},'PUT');
  const id = await start(parent);
  await api('runs/'+id+'/abort',{});
  const aborted = await finish(id);
  assert.equal(aborted.status,'aborted');
  assert.equal((await finish(aborted.nodes[0].child_run)).status,'aborted');
});
test('history filters and pagination',async()=>{
  const insert=db.prepare("INSERT INTO runs(jobnet_id,jobnet_name,started_at,status,trigger) VALUES(1,'history','2020-01-02 21:00:00','success','schedule')");
  for(let i=0;i<51;i++) insert.run();
  const q='runs?name=hist&from=2020-01-02&to=2020-01-02&status=success&trigger=schedule';
  assert.equal((await api(q)).length,50);
  assert.equal((await api(q+'&page=2')).length,1);
  assert.equal((await api(q.replace('schedule','manual'))).length,0);
});

test('mail delivery adapter, recovery without notification',async t=>{
  const {default:processes} = await import('node:child_process');
  const {EventEmitter} = await import('node:events');
  const {mkdtemp,rm} = await import('node:fs/promises');
  const {tmpdir} = await import('node:os');
  const {join} = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(),'job-manager-'));
  t.after(()=>rm(dir,{recursive:true}));
  const sent = [];
  t.mock.method(processes,'spawn',(file,args)=>{
    assert.equal(file,'/usr/sbin/sendmail');
    assert.deepEqual(args,['-i','-t']);
    const mail = new EventEmitter();
    mail.stdin = new EventEmitter();
    mail.stdin.end = body => sent.push(body);
    return mail;
  });
  const email = 'user@example.invalid';
  const recover = await job(`test -d "${dir}/flag" || { mkdir "${dir}/flag"; exit 1; }`,{email,retries:1,retry_delay:1});
  const before = Date.now();
  const run = await finish(await start(await net([recover],[],{email})));
  assert.equal(run.status,'success');
  assert.equal(run.nodes[0].attempts,2);
  assert.ok(Date.now()-before>=950);
  assert.equal(sent.length,0);
  const bad = await job('false',{email});
  await finish(await start(await net([bad],[],{email})));
  assert.equal(sent.length,2);
  assert.ok(sent.every(body=>body.startsWith('To: user@example.invalid\n')));
  await assert.rejects(job('true',{email:email+'\nBcc: test@example.invalid'}));
});
