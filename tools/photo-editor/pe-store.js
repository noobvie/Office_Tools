/* Where open photos are kept in this browser, so that work can go on after the page was closed. Global peStore.
   What is kept, and when, is decided in pe-autosave.js.

   A session is what one page had open: { id, time, order, ... }, order = the keys of its photos. A photo is
   { session, key, record }; files, masks and other large things that it needs are kept once, by keys of their own, and
   record.needs lists them. Every open page has a session of its own, and a lock says that it is in use. */
const peStore = (() => {
  'use strict';

  const NAME = 'ot-photo-editor', VERSION = 1;
  const KEEP_DAYS = 7;
  const LOCK = NAME + '-session-';

  let opening = null;                      // Promise of the database

  const done = request => new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

  function open() {
    opening = opening || new Promise((resolve, reject) => {
      const request = indexedDB.open(NAME, VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        db.createObjectStore('sessions', { keyPath: 'id' });
        for (const name of ['photos', 'parts']) db.createObjectStore(name, { keyPath: ['session', 'key'] });
      };
      request.onsuccess = () => {
        request.result.onversionchange = () => request.result.close();        // a newer page wants to change it
        resolve(request.result);
      };
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('Another tab uses an older version of this page.'));
    });
    return opening;
  }

  /** Runs change(stores) as one: all of it is kept, or nothing. */
  async function write(change) {
    const db = await open(), names = ['sessions', 'photos', 'parts'], tx = db.transaction(names, 'readwrite');
    const finished = new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error || new Error('The browser did not keep the photos.'));
    });
    try {
      change(Object.fromEntries(names.map(name => [name, tx.objectStore(name)])));
    } catch (e) {
      finished.catch(() => {});
      try { tx.abort(); } catch { /* it has failed already */ }
      throw e;
    }
    return finished;
  }

  const allOf = session => IDBKeyRange.bound([session], [session, []]);     // an array comes after every key

  /* ── which sessions are in use ── */

  /** Makes the session this page's own until the page is closed. -> a function that lets go of it, or null when
      another page has it. */
  const take = session => new Promise((resolve, reject) => {
    navigator.locks.request(LOCK + session, { ifAvailable: true }, lock => {
      if (!lock) {
        resolve(null);
        return null;
      }
      return new Promise(letGo => { resolve(letGo); });
    }).catch(reject);
  });

  const drop = session => write(({ sessions, photos, parts }) => {
    sessions.delete(session);
    photos.delete(allOf(session));
    parts.delete(allOf(session));
  });

  /** Deletes a session, unless another page has it. */
  async function dropFree(session) {
    const letGo = await take(session);
    if (!letGo) return;
    try {
      await drop(session);
    } finally {
      letGo();
    }
  }

  const isLeft = ({ time, order }) => order.length > 0 && time > Date.now() - KEEP_DAYS * 24 * 3600e3;

  return {
    take,
    drop,
    dropFree,
    newId: () => crypto.getRandomValues(new Uint32Array(2)).join('-'),

    /** -> { left, busy }: the sessions of pages that are closed, latest first, and whether other pages have some. Deletes
        those that are empty or too old. */
    async look() {
      const db = await open(), all = await done(db.transaction('sessions').objectStore('sessions').getAll());
      const used = new Set((await navigator.locks.query()).held.map(lock => lock.name));
      const free = all.filter(s => !used.has(LOCK + s.id));
      for (const s of free) if (!isLeft(s)) await dropFree(s.id);
      return { left: free.filter(isLeft).sort((a, b) => b.time - a.time), busy: free.length < all.length };
    },

    /** Keeps one photo. parts: Map key -> value, of what is not kept yet; unused: keys that it does not need any more */
    putPhoto: (session, key, record, parts, unused) => write(stores => {
      for (const [part, value] of parts) stores.parts.put({ session, key: part, value });
      for (const part of unused) stores.parts.delete([session, part]);
      stores.photos.put({ session, key, record });
    }),

    /** Which photos there are now. about: { order, ... }; gone: [{ key, needs }] of those that were removed */
    putSession: (session, about, gone = []) => write(stores => {
      for (const { key, needs } of gone) {
        stores.photos.delete([session, key]);
        for (const part of needs) stores.parts.delete([session, part]);
      }
      stores.sessions.put({ ...about, id: session, time: Date.now() });
    }),

    /** -> [{ key, record, parts: Map key -> value }] in their order */
    async read(id) {
      const db = await open(), tx = db.transaction(['sessions', 'photos', 'parts']);
      const [{ order } = { order: [] }, photos, parts] = await Promise.all([
        done(tx.objectStore('sessions').get(id)),
        ...['photos', 'parts'].map(name => done(tx.objectStore(name).getAll(allOf(id)))),
      ]);
      const values = new Map(parts.map(p => [p.key, p.value])), records = new Map(photos.map(p => [p.key, p.record]));
      return order.filter(key => records.has(key)).map(key => {
        const record = records.get(key);
        return { key, record, parts: new Map(record.needs.map(part => [part, values.get(part)])) };
      });
    },
  };
})();
