/** One shared FIFO for room SDK work across capacity, revocation and the sweep. */
const OPERATIONS = Symbol.for("huddlecafe.livekit-room-operations");
type Queue = { active: number; radio: number; waiting: (() => void)[] };
type Holder = { [OPERATIONS]?: Queue };
export const MAX_ROOM_OPERATIONS = 8;
const TIMEOUT_MS = 5000;
const MAX_WAITING_OPERATIONS = 1024;

export function roomOperation<T>(operation: () => Promise<T>, priority?: "radio"): Promise<T> {
  const holder = globalThis as Holder;
  const queue = holder[OPERATIONS] ??= { active: 0, radio: 0, waiting: [] };
  // Radio is optional. Never enqueue it ahead of a call or access revocation.
  if (priority === "radio" && (queue.waiting.length || queue.active >= MAX_ROOM_OPERATIONS - 2 || queue.radio >= 2)) {
    return Promise.reject(new Error("LIVEKIT_RADIO_BUSY"));
  }
  return new Promise<T>((resolve, reject) => {
    let queuedTimer: ReturnType<typeof setTimeout> | undefined;
    const start = () => {
      clearTimeout(queuedTimer);
      queue.active++;
      if (priority === "radio") queue.radio++;
      let timer: ReturnType<typeof setTimeout>;
      // RoomServiceClient also aborts its transport at five seconds. The outer
      // deadline releases our worker if a provider implementation never settles.
      const timeout = new Promise<never>((_, fail) => { timer = setTimeout(() => fail(new Error("LIVEKIT_OPERATION_TIMEOUT")), TIMEOUT_MS); });
      Promise.race([Promise.resolve().then(operation), timeout]).then(resolve, reject).finally(() => {
        clearTimeout(timer);
        if (priority === "radio") queue.radio--;
        queue.active--;
        queue.waiting.shift()?.();
      });
    };
    if (queue.active < MAX_ROOM_OPERATIONS) start();
    else if (queue.waiting.length >= MAX_WAITING_OPERATIONS) reject(new Error("LIVEKIT_OPERATION_QUEUE_FULL"));
    else {
      // Waiting is bounded independently of the SDK's five-second execution
      // deadline. Expired queued work never starts a provider operation.
      queuedTimer = setTimeout(() => {
        const index = queue.waiting.indexOf(start);
        if (index < 0) return;
        queue.waiting.splice(index, 1);
        reject(new Error("LIVEKIT_OPERATION_QUEUE_TIMEOUT"));
      }, TIMEOUT_MS);
      queue.waiting.push(start);
    }
  });
}
