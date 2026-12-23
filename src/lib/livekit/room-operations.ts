/** One shared FIFO for room SDK work across capacity, revocation and the sweep. */
const OPERATIONS = Symbol.for("huddlecafe.livekit-room-operations");
type Queue = { active: number; radio: number; waiting: (() => void)[]; radioWaiting?: (() => void)[] };
type Holder = { [OPERATIONS]?: Queue };
export const MAX_ROOM_OPERATIONS = 8;
const TIMEOUT_MS = 5000;
const MAX_WAITING_OPERATIONS = 1024;
// Radio is optional: at most two jobs, two places always left for calls, and a short wait behind all other work. Found
// in CI: refused at once, a read that met the floor listing six rooms stopped the listener's music.
const MAX_RADIO_OPERATIONS = 2;
const RADIO_WAIT_MS = 2000;
const MAX_WAITING_RADIO = 64;

const radioFits = (queue: Queue) =>
  !queue.waiting.length && queue.active < MAX_ROOM_OPERATIONS - 2 && queue.radio < MAX_RADIO_OPERATIONS;

/** Fills the place that just came free: call work first, radio only when nothing else waits. */
function startNext(queue: Queue, radioWaiting: (() => void)[]) {
  if (queue.waiting.length) return queue.waiting.shift()!();
  while (radioWaiting.length && radioFits(queue)) radioWaiting.shift()!();
}

export function roomOperation<T>(operation: () => Promise<T>, priority?: "radio"): Promise<T> {
  const holder = globalThis as Holder;
  const queue = holder[OPERATIONS] ??= { active: 0, radio: 0, waiting: [] };
  // The queue outlives a hot reload, so one made by an older version of this file has no radio line yet.
  const radioWaiting = queue.radioWaiting ??= [];
  const radio = priority === "radio";
  return new Promise<T>((resolve, reject) => {
    let queuedTimer: ReturnType<typeof setTimeout> | undefined;
    const start = () => {
      clearTimeout(queuedTimer);
      queue.active++;
      if (radio) queue.radio++;
      let timer: ReturnType<typeof setTimeout>;
      // RoomServiceClient also aborts its transport at five seconds. The outer
      // deadline releases our worker if a provider implementation never settles.
      const timeout = new Promise<never>((_, fail) => { timer = setTimeout(() => fail(new Error("LIVEKIT_OPERATION_TIMEOUT")), TIMEOUT_MS); });
      Promise.race([Promise.resolve().then(operation), timeout]).then(resolve, reject).finally(() => {
        clearTimeout(timer);
        if (radio) queue.radio--;
        queue.active--;
        startNext(queue, radioWaiting);
      });
    };
    const line = radio ? radioWaiting : queue.waiting;
    if (radio ? !radioWaiting.length && radioFits(queue) : queue.active < MAX_ROOM_OPERATIONS) start();
    else if (line.length >= (radio ? MAX_WAITING_RADIO : MAX_WAITING_OPERATIONS)) {
      reject(new Error(radio ? "LIVEKIT_RADIO_BUSY" : "LIVEKIT_OPERATION_QUEUE_FULL"));
    }
    else {
      // Waiting is bounded independently of the SDK's five-second execution
      // deadline. Expired queued work never starts a provider operation.
      queuedTimer = setTimeout(() => {
        const index = line.indexOf(start);
        if (index < 0) return;
        line.splice(index, 1);
        reject(new Error(radio ? "LIVEKIT_RADIO_BUSY" : "LIVEKIT_OPERATION_QUEUE_TIMEOUT"));
      }, radio ? RADIO_WAIT_MS : TIMEOUT_MS);
      line.push(start);
    }
  });
}
