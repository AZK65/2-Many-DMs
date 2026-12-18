import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

// Worker and web server are separate processes. This file carries only a
// revision notification; messages and identities always stay behind normal APIs.
const directory = () => path.join(process.env.DATA_DIR || process.cwd(), ".local", "inbox-events");
export const publishInboxChange = () => publish("revision");
export const publishTypingChange = () => publish("typing");
const pending = new Set<string>();
function publish(file: string) {
  if (pending.has(file)) return;
  pending.add(file);
  const timer = setTimeout(() => {
    pending.delete(file);
    try {
      const dir = directory();
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, file), randomUUID());
    } catch { /* Live notifications are optional; durable storage and polling win. */ }
  }, 20);
  timer.unref?.();
}

export function inboxEventStream(signal: AbortSignal, dir = directory(), readTyping?: () => Promise<unknown>) {
  let dispose = () => {};
  return new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let queued: ReturnType<typeof setTimeout> | undefined;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      let watcher: fs.FSWatcher | undefined;
      const encoder = new TextEncoder();
      const send = (frame: string) => {
        if (closed) return;
        // A stalled browser must not accumulate an unbounded response queue.
        if ((controller.desiredSize ?? 1) <= 0) { dispose(); return; }
        try { controller.enqueue(encoder.encode(frame)); } catch { dispose(); }
      };
      // Coalesce bursts without letting a slow snapshot overtake a later stop.
      let reading = false, dirty = false;
      const refreshTyping = async () => {
        if (!readTyping || closed) return;
        if (reading) { dirty = true; return; }
        reading = true;
        do {
          dirty = false;
          try {
            const snapshot = await readTyping();
            if (!dirty) send(`event: typing\ndata: ${JSON.stringify(snapshot)}\n\n`);
          } catch { /* Old/offline workers have no presence. The browser expires stale dots. */ }
        } while (dirty && !closed);
        reading = false;
      };
      dispose = () => {
        if (closed) return;
        closed = true;
        clearTimeout(queued); clearInterval(heartbeat); watcher?.close();
        signal.removeEventListener("abort", dispose);
        try { controller.close(); } catch { /* Already cancelled by the client. */ }
      };
      signal.addEventListener("abort", dispose, { once: true });
      if (signal.aborted) { dispose(); return; }
      try {
        fs.mkdirSync(dir, { recursive: true });
        watcher = fs.watch(dir, (_event, file) => {
          if (file === "typing") void refreshTyping();
          if (file !== "revision" || queued) return;
          queued = setTimeout(() => { queued = undefined; send("event: change\ndata: {}\n\n"); }, 20);
        });
        watcher.on("error", dispose);
        send("retry: 2000\nevent: ready\ndata: {}\n\n");
        void refreshTyping();
        heartbeat = setInterval(() => send(": keepalive\n\n"), 15_000);
        heartbeat.unref?.();
      } catch { dispose(); }
    },
    cancel() { dispose(); },
  });
}
