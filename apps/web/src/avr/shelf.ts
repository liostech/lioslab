// The person's own libraries, kept in the browser.

import type { LibraryInfo } from "./build.ts";

function open(): Promise<IDBDatabase> {
  return new Promise((done, fail) => {
    const r = indexedDB.open("lioslab", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("libraries", { keyPath: "name" });
    r.onsuccess = () => done(r.result);
    r.onerror = () => fail(r.error);
  });
}

async function use<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  try {
    return await new Promise((done, fail) => {
      const tx = db.transaction("libraries", mode);
      const r = fn(tx.objectStore("libraries"));
      tx.oncomplete = () => done(r.result);
      tx.onerror = tx.onabort = () => fail(tx.error);
    });
  } finally {
    db.close();
  }
}

export const shelf = {
  all: () => use<LibraryInfo[]>("readonly", (s) => s.getAll() as IDBRequest<LibraryInfo[]>),
  put: (l: LibraryInfo) => use("readwrite", (s) => s.put(l)),
  remove: (name: string) => use("readwrite", (s) => s.delete(name)),
};
