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

function pool(t) {
  const key = Symbol.for('huddlecafe.livekit-room-operations');
  delete globalThis[key]; t.after(() => delete globalThis[key]);
  const { roomOperation } = loader({})('src/lib/livekit/room-operations.ts');
  const started = [], finish = {};
  const run = (name, priority) => {
    const answer = roomOperation(() => { started.push(name); return new Promise(resolve => { finish[name] = () => resolve(name); }); }, priority).catch(error => error.message);
    return { answer, now: () => Promise.race([answer, settle().then(() => 'waiting')]) };
  };
  const end = async (...names) => { for (const name of names) finish[name](); await settle(); };
  return { run, end, started };
}

// Value: protects=music keeps playing while the floor lists six rooms or more; fails_when=a radio read that meets a
// busy moment is refused at once, which stops the listener's music and opens the stream again;
// why_new=the browser radio tests failed at random on this and the old test required the refusal;
// seam=the operations are fakes; no_claim=how long LiveKit takes to answer.
test('a radio read that meets six room lists waits for one to finish instead of being refused', async t => {
  const { run, end, started } = pool(t);
  for (let id = 0; id < 6; id++) run(`list-${id}`);
  const read = run('radio', 'radio');
  assert.equal(await read.now(), 'waiting');
  assert.ok(!started.includes('radio'), 'two of the eight places stay free for calls');
  await end('list-0');
  assert.ok(started.includes('radio'));
  await end('radio');
  assert.equal(await read.answer, 'radio');
});

// Value: protects=joining a call and removing someone never wait behind the radio; fails_when=waiting radio work takes
// a place before waiting call work, or more than two radio jobs run at once;
// why_new=radio work can wait now, so its place in the line matters;
// seam=the operations are fakes; no_claim=fairness between two rooms' radios.
test('waiting radio work goes after all call work, two at a time', async t => {
  const { run, end, started } = pool(t);
  for (let id = 0; id < 8; id++) run(`busy-${id}`);
  for (let id = 0; id < 3; id++) run(`radio-${id}`, 'radio');
  run('join'); run('remove');
  await settle();
  await end('busy-0', 'busy-1');
  assert.deepEqual(started.slice(8), ['join', 'remove']);
  await end('busy-2', 'busy-3', 'busy-4', 'busy-5', 'busy-6', 'busy-7');
  assert.deepEqual(started.slice(10), ['radio-0', 'radio-1'], 'a third radio job waits for one of the two');
  const call = run('another join');
  await settle();
  assert.equal(started.at(-1), 'another join', 'a call starts at once while radio work waits');
  await end('radio-0', 'another join');
  assert.equal(await call.answer, 'another join');
  assert.equal(started.at(-1), 'radio-2');
});

// Value: protects=a server that stays busy still answers the radio quickly and keeps a bounded line; fails_when=radio
// work waits without a limit in time or number, or runs after its caller was refused;
// why_new=waiting needs the limits that an immediate refusal did not;
// seam=mocked timers; no_claim=what the player does with a refusal (tests/room-radio.test.mjs).
test('radio work gives up after two seconds, never runs late, and its line is short', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { run, end, started } = pool(t);
  for (let id = 0; id < 8; id++) run(`busy-${id}`);
  const line = Array.from({ length: 64 }, (_, id) => run(`radio-${id}`, 'radio'));
  assert.equal(await run('one too many', 'radio').now(), 'LIVEKIT_RADIO_BUSY');
  t.mock.timers.tick(1999);
  assert.equal(await line[0].now(), 'waiting');
  t.mock.timers.tick(1);
  assert.ok((await Promise.all(line.map(item => item.answer))).every(value => value === 'LIVEKIT_RADIO_BUSY'));
  await end(...Array.from({ length: 8 }, (_, id) => `busy-${id}`));
  assert.equal(started.length, 8, 'refused radio work must never run');
  const after = run('after', 'radio');
  await settle(); await end('after');
  assert.equal(await after.answer, 'after');
});
