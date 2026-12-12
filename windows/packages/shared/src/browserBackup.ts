export type Packed =
  | null
  | boolean
  | number
  | string
  | Packed[]
  | { [key: string]: Packed };

export interface StoreDump {
  name: string;
  keyPath: string | string[] | null;
  autoIncrement: boolean;
  indexes: {
    name: string;
    keyPath: string | string[];
    unique: boolean;
    multiEntry: boolean;
  }[];
  entries: { key: Packed; value: Packed }[];
}

export interface DatabaseDump {
  name: string;
  version: number;
  stores: StoreDump[];
}

export interface BrowserDump {
  version: 1;
  local: Record<string, string>;
  databases: DatabaseDump[];
}

export interface RestoreBrowserBackupOptions {
  merge?: boolean;
}

export async function pack(value: unknown): Promise<Packed> {
  const encode = (bytes: Uint8Array) => {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 32768) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
    }
    return btoa(binary);
  };
  if (value instanceof Blob) {
    return {
      $readxType: 'blob',
      mime: value.type,
      bytes: encode(new Uint8Array(await value.arrayBuffer())),
    };
  }
  if (value instanceof ArrayBuffer) {
    return { $readxType: 'buffer', bytes: encode(new Uint8Array(value)) };
  }
  if (value instanceof Date) {
    return { $readxType: 'date', value: value.toISOString() };
  }
  if (Array.isArray(value)) {
    return Promise.all(value.map(pack));
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      await Promise.all(
        Object.entries(value).map(async ([key, item]) => [key, await pack(item)]),
      ),
    );
  }
  if (value === undefined) {
    return { $readxType: 'undefined' };
  }
  return value as Packed;
}

export function unpack(value: Packed): unknown {
  if (Array.isArray(value)) return value.map(unpack);
  if (value && typeof value === 'object') {
    if (value.$readxType === 'blob') {
      return new Blob(
        [Uint8Array.from(atob(String(value.bytes)), (c) => c.charCodeAt(0))],
        { type: String(value.mime) },
      );
    }
    if (value.$readxType === 'buffer') {
      return Uint8Array.from(atob(String(value.bytes)), (c) => c.charCodeAt(0)).buffer;
    }
    if (value.$readxType === 'date') {
      return new Date(String(value.value));
    }
    if (value.$readxType === 'undefined') return undefined;
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, unpack(item)]),
    );
  }
  return value;
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function complete(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () =>
      reject(transaction.error ?? new Error('本地存储事务中止'));
    transaction.onerror = () => reject(transaction.error);
  });
}

function readKeyPathValue(obj: unknown, path: string): unknown {
  let current = obj;
  for (const segment of path.split('.')) {
    if (!current || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function resolveRecordKey(
  keyPath: string | string[] | null,
  unpackedValue: unknown,
  unpackedKey: unknown,
): IDBValidKey | undefined {
  if (keyPath === null) return unpackedKey as IDBValidKey;
  if (typeof keyPath === 'string') {
    return readKeyPathValue(unpackedValue, keyPath) as IDBValidKey | undefined;
  }
  if (Array.isArray(keyPath)) {
    return keyPath.map((p) => readKeyPathValue(unpackedValue, p)) as IDBValidKey;
  }
  return undefined;
}

function ensureMissingStores(db: IDBDatabase, stores: readonly StoreDump[]): void {
  for (const source of stores) {
    if (db.objectStoreNames.contains(source.name)) continue;
    const store = db.createObjectStore(source.name, {
      keyPath: source.keyPath,
      autoIncrement: source.autoIncrement,
    });
    for (const index of source.indexes) {
      store.createIndex(index.name, index.keyPath, index);
    }
  }
}

async function openDatabaseForMerge(database: DatabaseDump): Promise<IDBDatabase> {
  const existingList = await indexedDB.databases();
  const existing = existingList.find((item) => item.name === database.name);
  if (!existing || !existing.version) {
    const opening = indexedDB.open(database.name, database.version);
    opening.onupgradeneeded = () => ensureMissingStores(opening.result, database.stores);
    return request(opening);
  }
  const db = await request(indexedDB.open(database.name));
  const missingStore = database.stores.some((s) => !db.objectStoreNames.contains(s.name));
  if (!missingStore) return db;
  const nextVersion = Math.max(db.version + 1, database.version);
  db.close();
  const upgrade = indexedDB.open(database.name, nextVersion);
  upgrade.onupgradeneeded = () => ensureMissingStores(upgrade.result, database.stores);
  return request(upgrade);
}

export async function captureBrowserBackup(): Promise<string> {
  const dump: BrowserDump = { version: 1, local: {}, databases: [] };
  for (const info of await indexedDB.databases()) {
    if (!info.name) continue;
    const db = await request(indexedDB.open(info.name));
    try {
      const stores: StoreDump[] = [];
      const names = Array.from(db.objectStoreNames);
      const transaction = names.length ? db.transaction(names, 'readonly') : null;
      const done = transaction ? complete(transaction) : Promise.resolve();
      const snapshots = names.map((name) => {
        const store = transaction!.objectStore(name);
        const keys = request(store.getAllKeys());
        const values = request(store.getAll());
        const indexes = Array.from(store.indexNames).map((idxName) => {
          const index = store.index(idxName);
          return {
            name: idxName,
            keyPath: index.keyPath,
            unique: index.unique,
            multiEntry: index.multiEntry,
          };
        });
        return {
          name,
          keyPath: store.keyPath,
          autoIncrement: store.autoIncrement,
          indexes,
          keys,
          values,
        };
      });
      const contents = await Promise.all([
        Promise.all(
          snapshots.map(async (snapshot) => {
            const [allKeys, allValues] = await Promise.all([
              snapshot.keys,
              snapshot.values,
            ]);
            return { ...snapshot, allKeys, allValues };
          }),
        ),
        done,
      ]);
      for (const { name, keyPath, autoIncrement, indexes, allKeys, allValues } of contents[0]) {
        stores.push({
          name,
          keyPath,
          autoIncrement,
          indexes,
          entries: await Promise.all(
            allValues.map(async (value, i) => ({
              key: await pack(allKeys[i]),
              value: await pack(value),
            })),
          ),
        });
      }
      dump.databases.push({ name: db.name, version: db.version, stores });
    } finally {
      db.close();
    }
  }
  dump.local = { ...localStorage };
  return JSON.stringify(dump);
}

export async function restoreBrowserBackup(
  raw: string,
  options?: RestoreBrowserBackupOptions,
): Promise<void> {
  const merge = options?.merge === true;
  const dump = JSON.parse(raw) as BrowserDump;
  if (dump.version !== 1 || !dump.local || !Array.isArray(dump.databases)) {
    throw new Error('桌面存储备份格式不受支持');
  }

  for (const database of dump.databases) {
    let db: IDBDatabase;
    if (merge) {
      db = await openDatabaseForMerge(database);
    } else {
      const removal = indexedDB.deleteDatabase(database.name);
      await new Promise<void>((resolve, reject) => {
        removal.onsuccess = () => resolve();
        removal.onerror = () => reject(removal.error);
        removal.onblocked = () =>
          reject(new Error('本地文库仍被其他窗口占用，请关闭其他阅读窗口后重启重试'));
      });
      const opening = indexedDB.open(database.name, database.version);
      opening.onupgradeneeded = () => ensureMissingStores(opening.result, database.stores);
      db = await request(opening);
    }

    try {
      if (database.stores.length) {
        const tx = db.transaction(
          database.stores.map((store) => store.name),
          'readwrite',
        );
        const done = complete(tx);
        for (const source of database.stores) {
          const store = tx.objectStore(source.name);
          for (const entry of source.entries) {
            const value = unpack(entry.value);
            const key = unpack(entry.key) as IDBValidKey;
            if (merge) {
              const lookupKey = resolveRecordKey(source.keyPath, value, key);
              if (lookupKey !== undefined) {
                const check = store.get(lookupKey);
                check.onsuccess = () => {
                  if (check.result !== undefined) return;
                  if (store.keyPath === null) store.put(value, lookupKey);
                  else store.put(value);
                };
                continue;
              }
            }
            if (store.keyPath === null) store.put(value, key);
            else store.put(value);
          }
        }
        await done;
      }
    } finally {
      db.close();
    }
  }

  if (merge) {
    for (const [key, value] of Object.entries(dump.local)) {
      if (localStorage.getItem(key) === null) localStorage.setItem(key, value);
    }
  } else {
    localStorage.clear();
    for (const [key, value] of Object.entries(dump.local)) {
      localStorage.setItem(key, value);
    }
  }
}
