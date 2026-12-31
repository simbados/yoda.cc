/**
 * Collects single questions and asks them together, for APIs that answer many names in one
 * request. Browser-safe.
 */

/**
 * Creates a loader. A batch is sent when it is full. With `collectMs`, a smaller one is also
 * sent that long after its first question when no other batch is under way, which answers
 * sooner but takes more requests.
 *
 * @template T
 * @param {(names: string[]) => Promise<Map<string, T>>} loadBatch - answers for some names;
 *   names without an answer are left out
 * @param {{ batchSize: number, collectMs?: number }} opts
 * @returns {{ load: (name: string) => Promise<T|null>, flush: () => void }}
 *   `load` asks for each name once and gives null when there is no answer; it rejects when
 *   the batch fails. `flush` sends what is waiting, for when no more names will follow.
 */
function createBatchLoader(loadBatch, { batchSize, collectMs }) {
  /** @type {Map<string, Promise<T|null>>} */
  const answers = new Map();
  let waiting = [];
  let running = 0;
  let timer = null;

  const send = async () => {
    clearTimeout(timer);
    timer = null;
    if (waiting.length === 0) return;
    const batch = waiting.slice(0, batchSize);
    waiting = waiting.slice(batchSize);
    running++;
    try {
      const found = await loadBatch(batch.map(({ name }) => name));
      for (const { name, resolve } of batch) resolve(found.get(name) ?? null);
    } catch (err) {
      for (const { reject } of batch) reject(err);
    } finally {
      running--;
      if (running === 0 && collectMs !== undefined) send();
    }
  };

  const load = (name) => {
    if (!answers.has(name)) {
      answers.set(
        name,
        new Promise((resolve, reject) => waiting.push({ name, resolve, reject })),
      );
      if (waiting.length >= batchSize) send();
      else if (running === 0 && collectMs !== undefined) timer ??= setTimeout(send, collectMs);
    }
    return answers.get(name);
  };

  const flush = () => {
    while (waiting.length > 0) send();
  };
  return { load, flush };
}

export { createBatchLoader };
