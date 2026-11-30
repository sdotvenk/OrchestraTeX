import type { QueuedMessage } from "./types";

export type ThreadQueues = Record<string, QueuedMessage[]>;

function openQueueDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("orchestratex-agent-queue", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("projects");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function readThreadQueues(
  project: string,
  update?: (queues: ThreadQueues) => ThreadQueues,
): Promise<ThreadQueues> {
  const database = await openQueueDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = database.transaction("projects", update ? "readwrite" : "readonly");
      const store = transaction.objectStore("projects");
      const request = store.get(project);
      let queues: ThreadQueues = {};
      request.onsuccess = () => {
        queues = request.result ?? {};
        if (update) {
          queues = update(queues);
          store.put(queues, project);
        }
      };
      transaction.oncomplete = () => resolve(queues);
      transaction.onabort = () =>
        reject(transaction.error ?? new Error("Could not save the queue"));
    });
  } finally {
    database.close();
  }
}
