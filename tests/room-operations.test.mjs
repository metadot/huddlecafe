import test from 'node:test';
import assert from 'node:assert/strict';
import { loader } from './support/source-loader.mjs';
const settle=()=>new Promise(setImmediate);
// Value: protects=the shared SDK FIFO bounds active work, waiting memory and waiting time and recovers after failures;
// fails_when=overload queues indefinitely, expired tasks execute or hung SDK work wedges the pool;
// why_new=the original budget test covered running tasks but not saturation of the waiting queue;
// seam=none; no_claim=transport cancellation in an arbitrary provider (SDK transport has its own deadline).
test('room SDK work shares a FIFO budget across callers and a provider hang has a deadline',async t=>{
  delete globalThis[Symbol.for('huddlecafe.livekit-room-operations')];t.after(()=>delete globalThis[Symbol.for('huddlecafe.livekit-room-operations')]);
  const {roomOperation}=loader({})('src/lib/livekit/room-operations.ts');
  const releases=[],started=[];let active=0,peak=0;
  const work=Array.from({length:20},(_,id)=>roomOperation(async()=>{started.push(id);active++;peak=Math.max(peak,active);await new Promise(resolve=>releases.push(resolve));active--;return id;}));
  await settle();assert.equal(started.length,8);
  while(started.length<20||releases.length){releases.splice(0).forEach(resolve=>resolve());await settle();}
  assert.deepEqual(await Promise.all(work),Array.from({length:20},(_,id)=>id));assert.deepEqual(started,Array.from({length:20},(_,id)=>id));assert.equal(peak,8);
  t.mock.timers.enable({apis:['setTimeout']});
  const hung=roomOperation(()=>new Promise(()=>{}));
  const refusal=assert.rejects(hung,/LIVEKIT_OPERATION_TIMEOUT/);await settle();t.mock.timers.tick(5000);await refusal;await settle();
  assert.equal(await roomOperation(async()=> 'recovered'),'recovered');
  const busy=Array.from({length:8},()=>roomOperation(()=>new Promise(()=>{})).catch(error=>error.message));
  await settle();let queuedStarts=0;
  const queued=Array.from({length:1024},()=>roomOperation(async()=>{queuedStarts++;return 'started';}).catch(error=>error.message));
  const overflow=roomOperation(async()=> 'overflow started').catch(error=>error.message);
  await settle();
  assert.equal(await Promise.race([overflow,Promise.resolve('still queued')]),'LIVEKIT_OPERATION_QUEUE_FULL');
  t.mock.timers.tick(5000);await settle();
  assert.ok((await Promise.all(busy)).every(value=>value==='LIVEKIT_OPERATION_TIMEOUT'));
  assert.ok((await Promise.all(queued)).every(value=>value==='LIVEKIT_OPERATION_QUEUE_TIMEOUT'));
  assert.equal(queuedStarts,0,'expired waiting work must never run');
  assert.equal(await roomOperation(async()=> 'recovered again'),'recovered again');
});
