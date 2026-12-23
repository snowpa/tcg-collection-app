// IndexedDB の薄いラッパー（外部ライブラリなし）
const DB_NAME = 'tcg-collection';
const DB_VERSION = 3;
let dbPromise = null;

function open() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const d = req.result;
        // cards: カード本体 / sets: 拡張パックのマスタ / meta: 取込済みメールIDやファイルハンドルなど
        if (!d.objectStoreNames.contains('cards')) d.createObjectStore('cards', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('sets')) d.createObjectStore('sets', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta', { keyPath: 'key' });
        // photos: 状態写真（容量が大きいのでカード本体とは分けて保存し、必要なときだけ読む）
        if (!d.objectStoreNames.contains('photos')) d.createObjectStore('photos', { keyPath: 'id' });
        // history: 評価額の履歴（カードごとに1件。カードを削除しても過去の総額のために残す）
        if (!d.objectStoreNames.contains('history')) d.createObjectStore('history', { keyPath: 'id' });
      };
      req.onsuccess = () => {
        // 別のタブで新しい版が開かれたら、データベースの更新を妨げないよう接続を閉じる
        req.result.onversionchange = () => { req.result.close(); dbPromise = null; };
        resolve(req.result);
      };
      req.onblocked = () => alert('このアプリの古い版が別のタブで開いています。そのタブを閉じると続行します。');
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

// トランザクションを1つ張って fn を実行し、完了時に最後のリクエスト結果を返す
async function tx(store, mode, fn) {
  const d = await open();
  return new Promise((resolve, reject) => {
    const t = d.transaction(store, mode);
    const r = fn(t.objectStore(store));
    let result;
    if (r && typeof r === 'object' && 'onsuccess' in r) r.onsuccess = () => { result = r.result; };
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

export const db = {
  getAll: (store) => tx(store, 'readonly', (s) => s.getAll()),
  get: (store, key) => tx(store, 'readonly', (s) => s.get(key)),
  put: (store, value) => tx(store, 'readwrite', (s) => s.put(value)),
  putMany: (store, values) => tx(store, 'readwrite', (s) => { values.forEach((v) => s.put(v)); }),
  delete: (store, key) => tx(store, 'readwrite', (s) => s.delete(key)),
  clear: (store) => tx(store, 'readwrite', (s) => s.clear()),
};
