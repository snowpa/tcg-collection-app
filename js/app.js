// トレカ・コレクション 本体（画面描画・データ操作・バックアップ）
import { db } from './db.js';
import * as G from './google.js';
import * as P from './parser.js';
import * as AI from './gemini.js';
import { lineChart, chartHtml } from './chart.js';
import * as CR from './cardrush.js';
import * as MK from './market.js';
import { yearFromSetCode, yearFromName, yearFromNameCode } from './sets.js';

// アプリの版（sw.js の CACHE と合わせて更新する。不具合の問い合わせ時に確認用）
const APP_VERSION = 'v45';

// ================= 共通ユーティリティ =================

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const num = (v) => { const n = Number(String(v ?? '').replace(/[¥￥,円\s]/g, '')); return Number.isFinite(n) ? n : 0; };
const yen = (n) => (n === null || n === undefined || n === '' || Number.isNaN(Number(n)))
  ? '-' : `${Number(n) < 0 ? '-' : ''}¥${Math.abs(Math.round(Number(n))).toLocaleString('ja-JP')}`;
const today = () => new Date().toLocaleDateString('sv-SE'); // YYYY-MM-DD
const nowIso = () => new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const splitList = (s) => String(s || '').split(/[,、\n]/).map((t) => t.trim()).filter(Boolean);

// 「2025/1/2」「2025-01-02 10:00」などを YYYY-MM-DD に正規化
function normDate(s) {
  const m = String(s || '').match(/(\d{4})[/\-.年](\d{1,2})[/\-.月](\d{1,2})/);
  return m ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` : '';
}

function toast(msg, type = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  $('#toasts').appendChild(el);
  // 長いメッセージやエラーは読み切れるよう長めに表示する
  const ms = msg.length > 60 ? 10000 : type === 'error' ? 6000 : 3000;
  setTimeout(() => el.classList.add('hide'), ms);
  setTimeout(() => el.remove(), ms + 600);
}

// 非同期処理のエラーをトーストに出す
function guard(fn) {
  return async (...args) => {
    try { return await fn(...args); } catch (e) { console.error(e); toast(e.message || String(e), 'error'); }
  };
}

function download(filename, content, type) {
  const blob = new Blob([content], { type });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function readFileText(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result);
    fr.onerror = () => reject(fr.error);
    fr.readAsText(file);
  });
}

// 画像（File または dataURL）を長辺 max px の JPEG に縮小して dataURL で返す（容量対策）
async function resizeImage(src, max = 800, quality = 0.85) {
  const isFile = src instanceof Blob;
  const url = isFile ? URL.createObjectURL(src) : src;
  try {
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
    const s = Math.min(1, max / Math.max(img.width, img.height));
    const cv = document.createElement('canvas');
    cv.width = Math.round(img.width * s);
    cv.height = Math.round(img.height * s);
    cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
    return cv.toDataURL('image/jpeg', quality);
  } finally {
    if (isFile) URL.revokeObjectURL(url);
  }
}

// 一覧用の小さなサムネイル（数百枚並べても軽いように）
const makeThumb = (src) => resizeImage(src, 240, 0.8);

// ================= 設定・状態 =================

const SETTINGS_KEY = 'tcg-collection-settings';
const DEFAULT_SETTINGS = {
  clientId: '',
  geminiKey: '',
  geminiModel: 'gemini-2.5-flash',
  psaPos: 'mid', // PSA の相場の割合の目安のどこを使うか（low / mid / high）
  gradeFee: 9980, // 鑑定候補で差し引く PSA 鑑定の費用（いちばん安いプランの1枚あたり）
  autoMarket: true, // 週に1回、すべてのカードの相場を自動で取り直す
  sellRate: 70, // 売却概算 = カードラッシュ売値（相場）の何%か
  gameName: 'ポケモンカード',
  autoAi: false,
  keywordFilter: true,
  keywords: P.DEFAULT_KEYWORDS.join(', '),
  excludeKeywords: P.DEFAULT_EXCLUDE.join(', '),
  sources: P.DEFAULT_SOURCES,
  scanMax: 200,
  lastScanDate: '',
  autoDrive: true,
  lastDriveBackup: '',
  lastLocalBackup: '',
};

function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    // 以前の初期値（4,000円）のままなら、現在の最安プランの鑑定料に置き換える
    if (s.gradeFee === 4000) s.gradeFee = DEFAULT_SETTINGS.gradeFee;
    return { ...structuredClone(DEFAULT_SETTINGS), ...s };
  } catch {
    return structuredClone(DEFAULT_SETTINGS);
  }
}

function saveSettings() {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(state.settings)); } catch { /* 保存不可の環境 */ }
}

const GRADES = ['未鑑定', 'PSA10', 'PSA9', 'PSA8', 'BGS10', 'BGS9.5', 'ARS10', 'CGC10'];
const CONDITIONS = ['美品', '完美品', '目立つ傷なし', '傷あり', 'スリーブ保管', 'ローダー保管'];

// 一覧で一度に描画する件数（スクロールで追加読み込み）
const PAGE = 60;

// 並び順・表示形式などの UI 設定はこの端末に記憶する
const UI_KEY = 'tcg-collection-ui';
const DEFAULT_FILTERS = { q: '', rarity: '', grade: '', tag: '', cond: '', itype: '', year: '', sort: 'added-desc', layout: 'grid', density: 'm' };
function loadUi() {
  try { return JSON.parse(localStorage.getItem(UI_KEY) || '{}'); } catch { return {}; }
}
function saveUi() {
  const { q, ...filters } = state.filters;
  try { localStorage.setItem(UI_KEY, JSON.stringify({ filters, filtersOpen: state.filtersOpen })); } catch { /* 保存不可の環境 */ }
}
const savedUi = loadUi();

const state = {
  settings: loadSettings(),
  cards: [], // 削除済みは { id, deleted:true, updatedAt } の墓標として残す（マージ用）
  sets: [],
  processed: new Set(), // 取込済み・無視したメールID
  view: 'dashboard',
  filters: (({ set, group, ...f }) => ({ ...DEFAULT_FILTERS, ...f, q: '' }))(savedUi.filters || {}), // 廃止したセット絞り込み・セットごと表示の保存値は捨てる
  filtersOpen: !!savedUi.filtersOpen,
  visible: PAGE, // 一覧で描画済みにする件数
  rendered: 0,
  resultIds: [], // 現在の絞り込み結果（詳細画面の前へ/次へに使う）
  selectMode: false,
  selected: new Set(),
  wishQ: '',
  candidates: [],
  showAllCandidates: false,
  scanning: false,
  editing: null,
  editingOrig: '', // 変更検知用のスナップショット
  editPhotos: {}, // 編集中カードの状態写真 { id: dataURL }
  removedPhotos: new Set(),
  navIds: [],
  cr: null, // カードラッシュ検索ダイアログの状態
  crWalk: false, // 選択したカードを順にカードラッシュで照合中
  grading: { q: '', items: [], page: 0, total: 0, loading: false, error: '', sort: 'ratio', includeGraded: false, showLoss: false }, // 鑑定候補
  marketRun: null, // 相場の一括更新の進捗
  history: new Map(), // 評価額の履歴 { カードID → { id, sig, points, updatedAt } }
  marketCycle: null, // 週1の取り直し { start: 開始日時, done: 全件終わったか }
  dirty: false,
  localHandle: null,
  syncing: false,
};

// ================= カードの計算 =================

const live = (status) => state.cards.filter((c) => !c.deleted && (!status || c.status === status));
const qty = (c) => Math.max(1, Math.floor(num(c.quantity)) || 1);
const title = (c) => c.name || c.rawTitle || '(名称未設定)';

const cardCost = (c) => num(c.purchasePrice) * qty(c);
// 相場はカードラッシュから取得した状態別・鑑定別の価格一覧（market.quotes）を保存しておき、
// 現在の状態・鑑定・設定から表示のたびに計算する（状態を変えても再取得は不要）
const marketCache = new WeakMap();
function marketResult(c) {
  const m = c.market;
  if (!m || m.error) return null;
  // 旧形式（価格だけ保存していた頃のデータ）はそのまま使う
  if (!m.quotes) return m.price > 0 ? { price: m.price, basis: m.basis, estimated: m.estimated, url: m.url, listing: m.listing, legacy: true } : null;
  const key = [MK.normGrade(c.grade), ratingOf(c), state.settings.psaPos].join('|');
  const hit = marketCache.get(c);
  if (hit && hit.key === key && hit.m === m) return hit.r;
  let r = MK.priceFromQuotes(m.quotes, { grade: c.grade, rating: ratingOf(c), psaPos: state.settings.psaPos });
  if (!r.error && m.note) r = { ...r, basis: `${r.basis}（${m.note}）`, estimated: true };
  marketCache.set(c, { key, m, r });
  return r;
}
// 1枚あたりの相場。未取得・取得失敗・状態に合う価格なしは null
const marketUnit = (c) => { const r = marketResult(c); return r && !r.error ? r.price : null; };
// 相場を出せなかった理由（取得失敗、または状態に合う価格がない）
const marketError = (c) => c.market?.error || marketResult(c)?.error || '';
const marketValue = (c) => (marketUnit(c) ?? 0) * qty(c);
// 売却概算 = 相場（カードラッシュ売値）× 売却率。1枚あたり10円単位
// 発売年: 手で入れた値を優先し、なければシリーズ（セットコード）から自動で出す。分からなければ null
// 型番 → 商品名のかっこ内のコード →（BOX のみ）商品名に含まれる弾の名前、の順に探す
// 型番 → 商品名のかっこ内のコード → 相場の照合で分かった商品の型番 →（BOX のみ）商品名に含まれる弾の名前、の順に探す
// 候補の型番がすべて同じ年なら、その年（候補が複数で特定できないカード用）
const yearFromModels = (models) => {
  const years = new Set((models || []).map(yearFromSetCode));
  return years.size === 1 && !years.has(null) ? [...years][0] : null;
};
const autoYearOf = (c) => yearFromSetCode(c.setCode) ?? yearFromNameCode(c.name) ?? yearFromSetCode(c.market?.model) ?? yearFromModels(c.market?.models)
  ?? (isBox(c) ? yearFromName(`${c.name} ${c.setName || ''}`) : null);
const yearOf = (c) => (num(c.releaseYear) > 0 ? num(c.releaseYear) : autoYearOf(c));
const sellPct = () => { const r = num(state.settings.sellRate); return r > 0 && r <= 100 ? r : 70; };
const sellUnit = (c) => { const m = marketUnit(c); return m === null ? null : Math.round((m * sellPct()) / 1000) * 10; };
const sellValue = (c) => (sellUnit(c) ?? 0) * qty(c);
// 購入価格に対する相場の上昇率（%）。購入価格がない・相場がないときは null
const gainPct = (c) => {
  const m = marketUnit(c);
  const p = num(c.purchasePrice);
  return m === null || !(p > 0) ? null : Math.round(((m - p) / p) * 100);
};
const gainHtml = (c) => {
  const g = gainPct(c);
  return g === null ? '' : `<small class="gain ${g >= 0 ? 'up' : 'down'}" title="購入価格 ${yen(c.purchasePrice)} からの変化">${g >= 0 ? '+' : ''}${g.toLocaleString('ja-JP')}%</small>`;
};
// 自動で選んだ相場のうち、確認したほうがよいもの（理由を返す。問題なければ空文字）
function marketCheck(c) {
  if (marketUnit(c) === null) return '';
  if (!c.number) return '番号がないため名前だけで商品を特定しました';
  if (num(c.purchasePrice) > 0 && marketUnit(c) >= num(c.purchasePrice) * 10) return '購入額の10倍以上です（別版の可能性）';
  return '';
}
const sum = (arr, f) => arr.reduce((a, x) => a + f(x), 0);

const setKey = (c) => String(c.setCode || c.setName || '').trim().toLowerCase();

// ================= カードの状態チェック =================

// 総合評価
const COND_RATINGS = [
  ['S', 'S（完美品）'], ['A', 'A（美品）'], ['B', 'B（小傷あり）'], ['C', 'C（傷・白かけが目立つ）'], ['D', 'D（ダメージ大）'],
];
// 欠陥の種類
const DEFECTS = [
  ['whitening', '白かけ'], ['dent', 'へこみ'], ['crease', '折れ'], ['scratch', '表面傷'],
  ['holo', 'ホロ傷'], ['stain', '汚れ・シミ'], ['print', '印刷ズレ・初期傷'], ['warp', '反り'],
];
// 程度（none は「なし」）
// unchecked は「未確認」（まだ見ていない）。none の「なし」（確認して問題なし）とは区別する
const SEVERITY = [['unchecked', '未確認'], ['none', 'なし'], ['light', '軽微'], ['moderate', '目立つ'], ['heavy', '重度']];
const isDefect = (v) => !!v && v !== 'none' && v !== 'unchecked';
const SEVERITY_LABEL = Object.fromEntries(SEVERITY);
// 白かけ位置（角4つ＋辺4つ）
const WH_POS = ['tl', 't', 'tr', 'r', 'br', 'b', 'bl', 'l'];
const WH_LABEL = { tl: '左上', t: '上辺', tr: '右上', r: '右辺', br: '右下', b: '下辺', bl: '左下', l: '左辺' };
// センタリングの PSA10 目安（表 55/45・裏 75/25）
const CENTER_LIMIT = { front: 55, back: 75 };

function emptyCond() {
  return {
    inspectedAt: '',
    overall: '',
    centering: { front: { l: '', r: '', t: '', b: '' }, back: { l: '', r: '', t: '', b: '' } },
    defects: Object.fromEntries(DEFECTS.map(([k]) => [k, 'unchecked'])),
    whiteMarks: { front: [], back: [] },
    note: '',
    photos: [],
  };
}

// 旧データ（cond なし）にも対応して欠けている項目を補う
function condOf(c) {
  const e = emptyCond();
  const x = c.cond || {};
  return {
    ...e, ...x,
    centering: {
      front: { ...e.centering.front, ...(x.centering?.front || {}) },
      back: { ...e.centering.back, ...(x.centering?.back || {}) },
    },
    defects: { ...e.defects, ...(x.defects || {}) },
    whiteMarks: { front: [...(x.whiteMarks?.front || [])], back: [...(x.whiteMarks?.back || [])] },
    photos: [...(x.photos || [])],
  };
}

// 枠の幅 a, b から比率（a 側の %）を求める
function ratio(a, b) {
  const x = num(a); const y = num(b);
  if (!(x > 0 || y > 0) || a === '' || b === '') return null;
  return Math.round((x / (x + y)) * 100);
}

// 片面のセンタリング結果 { lr, tb, worst, ok }
function centeringOf(side, sideKey) {
  const lr = ratio(side.l, side.r);
  const tb = ratio(side.t, side.b);
  if (lr === null && tb === null) return null;
  const worst = Math.max(...[lr, tb].filter((v) => v !== null).map((v) => Math.max(v, 100 - v)));
  return { lr, tb, worst, ok: worst <= CENTER_LIMIT[sideKey] };
}

function centeringText(r) {
  if (!r) return '未計測';
  const p = (v, a, b) => (v === null ? '' : `${a}${v} : ${b}${100 - v}`);
  return [p(r.lr, '左', '右'), p(r.tb, '上', '下')].filter(Boolean).join(' ／ ');
}

const activeDefects = (cond) => DEFECTS.filter(([k]) => isDefect(cond.defects[k]));
const uncheckedDefects = (cond) => DEFECTS.filter(([k]) => cond.defects[k] === 'unchecked');

// 一覧用の短い状態要約
function condSummary(c) {
  const cond = condOf(c);
  const ds = activeDefects(cond).map(([k, l]) => `${l}(${SEVERITY_LABEL[cond.defects[k]]})`);
  return ds.length ? ds.join('・') : cond.inspectedAt ? '目立つ欠陥なし' : '';
}

// ほしいものの希望の状態（指定した状態以上なら可）
const WANT_RANKS = [['A', 'A（美品）'], ['B', 'B（やや傷あり）'], ['C', 'C（傷あり）']];
// 希望の状態 → 相場に使う総合評価（A=無印、B=状態B、C=状態C の販売価格）
const WANT_RATING = { A: 'A', B: 'C', C: 'D' };

// 相場の計算に使う総合評価（S〜D）。未評価なら欠陥の程度から推定する
// （欠陥なし→S=通常、軽微→B=状態A-、目立つ→C=状態B、重度・折れ/へこみ→D=状態C）
function ratingOf(c) {
  // ほしいものは希望の状態（A〜C）から決める
  if (c.status === 'wish' && WANT_RATING[c.wantRank]) return WANT_RATING[c.wantRank];
  const cond = condOf(c);
  if (MK.RATING_RANK[cond.overall]) return cond.overall;
  const sev = activeDefects(cond).map(([k]) => cond.defects[k]);
  const bent = ['crease', 'dent'].some((k) => ['moderate', 'heavy'].includes(cond.defects[k]));
  if (sev.includes('heavy') || bent) return 'D';
  if (sev.includes('moderate')) return 'C';
  if (sev.includes('light')) return 'B';
  return 'S';
}

// 相場の算出条件。これが変わったら相場を取り直す
// 商品の照合条件。これが変わったら価格一覧を取り直す（状態・鑑定・PSA の設定は表示時の計算なので含めない）
const marketSig = (c) => [c.name, c.number, c.setCode, c.rarity, c.sealed ? 1 : 0, isBox(c) ? `box:${c.boxKind || 'BOX'}` : ''].join('|');
// 未開封BOX・パック（カード以外の未開封商品）か
const isBox = (c) => c.itemType === 'box';
// 商品名から未開封BOX・パックかを推定（フリマの商品名・CSV 用）
// 未開封商品らしい語（拡張パック名・BOX・デッキなど）。ただし番号やレアリティを含む名前はカードとみなす
const BOX_WORDS = /(拡張パック|強化拡張パック|ハイクラスパック|スペシャルパック|プロモカードパック|BOX|ボックス|ﾎﾞｯｸｽ|カートン|スタートデッキ|スターターセット|デッキビルド|構築デッキ|スペシャルセット|カードファイルセット|プレミアムトレーナー|\d+\s*パック)/i;
const CARD_WORDS = /(\d+\s*\/\s*[\w-]+|(^|[^A-Za-z])(SAR|SR|AR|UR|HR|CHR|CSR|RRR|RR|PSA|BGS|ARS)([^A-Za-z]|$))/i;
const looksLikeBox = (t) => BOX_WORDS.test(t || '') && !CARD_WORDS.test(t || '');
// 名前から形態を推定（デッキ / 個数付きのパック / それ以外は BOX）
const guessBoxKind = (t) => (/(デッキ|スターターセット)/.test(t || '') ? 'デッキ'
  : /(\d+\s*パック|プロモカードパック)/.test(t || '') && !/(BOX|ボックス)/i.test(t || '') ? 'パック' : 'BOX');

function newCard(preset = {}) {
  return {
    id: crypto.randomUUID(),
    status: 'owned',
    name: '', rawTitle: '', rarity: '', setCode: '', setName: '', number: '',
    itemType: 'card', // card=カード / box=未開封BOX・パック
    quantity: 1, condition: '', grade: '未鑑定', sealed: false,
    purchaseDate: today(), purchasePrice: '', shop: '', targetPrice: '', wantRank: '',
    mailLink: '', gmailId: '', imageUrl: '', imageData: '',
    cond: emptyCond(), tags: [], memo: '',
    createdAt: nowIso(), updatedAt: nowIso(),
    ...preset,
  };
}

// ================= 評価額の履歴 =================
// points は { 'YYYY-MM-DD': { p: 1枚の評価額（null は評価なし）, q: 枚数, w: 1=ほしいもの } }

const localDay = (iso) => new Date(iso).toLocaleDateString('sv-SE');
const dayMs = (d) => new Date(`${d}T00:00:00`).getTime();
const lastPoint = (rec) => { const d = Object.keys(rec?.points || {}).sort().pop(); return d ? rec.points[d] : null; };

// カードの現在の評価額を今日の点として記録する。相場を今日取得した場合と、評価額・枚数・区分が変わった場合だけ残す
async function recordHistory(cards) {
  const d = today();
  const changed = [];
  for (const c of cards) {
    if (c.deleted || !c.market) continue;
    const rec = state.history.get(c.id);
    const last = lastPoint(rec);
    const p = marketUnit(c);
    // 取得できなかったときは直前の評価額を引き継ぐ。ただし別のカードに直した場合は、前のカードの評価額を残さない
    if (p === null && (!last || last.p === null || rec.sig === c.market.sig)) continue;
    const pt = { p, q: qty(c), ...(c.status === 'wish' ? { w: 1 } : {}) };
    const same = last && last.p === pt.p && last.q === pt.q && !!last.w === !!pt.w;
    if (same && (rec.points[d] || localDay(c.market.at) !== d)) continue;
    changed.push({ id: c.id, sig: c.market.sig || '', points: { ...rec?.points, [d]: pt }, updatedAt: nowIso() });
  }
  if (!changed.length) return;
  await db.putMany('history', changed);
  changed.forEach((r) => state.history.set(r.id, r));
}

// 履歴のマージ: 両方の日付の点を合わせ、同じ日は新しい方を採用する
function mergeHistory(local, remote) {
  const map = new Map(local.map((r) => [r.id, r]));
  for (const r of remote || []) {
    const l = map.get(r.id);
    if (!l) { map.set(r.id, r); continue; }
    const [old, cur] = String(r.updatedAt || '') > String(l.updatedAt || '') ? [l, r] : [r, l];
    map.set(r.id, { ...cur, points: { ...old.points, ...cur.points } });
  }
  return [...map.values()];
}

// 相場総額の推移。各日の時点で最後に分かっている評価額を合計する（削除したカードは削除した日まで含める）
function totalSeries() {
  const events = [];
  for (const c of state.cards) {
    const rec = state.history.get(c.id);
    if (!rec) continue;
    for (const [d, pt] of Object.entries(rec.points)) events.push([d, c.id, pt.w || pt.p === null ? null : pt.p * pt.q]);
    if (c.deleted) events.push([localDay(c.updatedAt), c.id, null]);
  }
  events.sort((a, b) => a[0].localeCompare(b[0])); // 同じ日は追加順のまま（削除が最後）
  const now = new Map();
  const points = [];
  let total = 0;
  events.forEach(([d, id, v], i) => {
    total += (v ?? 0) - (now.get(id) ?? 0);
    if (v === null) now.delete(id); else now.set(id, v);
    if (events[i + 1]?.[0] !== d) points.push({ d, x: dayMs(d), y: total, note: `${now.size}種類` });
  });
  // 所持カードの評価額が付く前（ほしいものだけの日など）は除く
  const first = points.findIndex((p) => p.y > 0);
  return first < 0 ? [] : points.slice(first);
}

const cardSeries = (id) => Object.entries(state.history.get(id)?.points || {})
  .filter(([, pt]) => pt.p !== null).sort(([a], [b]) => a.localeCompare(b)).map(([d, pt]) => ({ d, x: dayMs(d), y: pt.p }));

// 評価額の推移（グラフ・期間中の変化・表）
function historyHtml(points, name, height) {
  if (!points.length) return '<p class="muted small">相場を取得すると、ここに推移が表示されます。</p>';
  const first = points[0];
  const last = points[points.length - 1];
  if (points.length < 2) return `<p class="muted small">${esc(first.d)} に ${yen(first.y)} を記録しました。次に相場を取得した日からグラフになります。</p>`;
  const diff = last.y - first.y;
  const sign = diff >= 0 ? '+' : '';
  return `<p class="small">${esc(first.d)} から <span class="${diff >= 0 ? 'up' : 'down'}">${sign}${yen(diff)}${first.y > 0 ? `（${sign}${((diff / first.y) * 100).toFixed(1)}%）` : ''}</span></p>
    ${chartHtml([{ name, color: 'var(--accent)', points }], { zero: false, height })}
    <details class="small"><summary>表で見る</summary><div class="hist-table"><table class="table psa-table"><thead><tr><th>日付</th><th class="r">${esc(name)}</th></tr></thead>
      <tbody>${[...points].reverse().map((p) => `<tr><td>${esc(p.d)}</td><td class="r num">${yen(p.y)}</td></tr>`).join('')}</tbody></table></div></details>`;
}

// ================= 永続化 =================

async function saveCard(card) {
  card.updatedAt = nowIso();
  await db.put('cards', card);
  const i = state.cards.findIndex((c) => c.id === card.id);
  if (i >= 0) state.cards[i] = card; else state.cards.push(card);
  await recordHistory([card]);
  markDirty();
}

async function saveCards(cards) {
  const t = nowIso();
  cards.forEach((c) => { c.updatedAt = t; });
  await db.putMany('cards', cards);
  const map = new Map(state.cards.map((c) => [c.id, c]));
  cards.forEach((c) => map.set(c.id, c));
  state.cards = [...map.values()];
  await recordHistory(cards);
  markDirty();
}

async function deleteCards(ids) {
  const t = nowIso();
  const target = new Set(ids);
  const photoIds = state.cards.filter((c) => target.has(c.id) && !c.deleted).flatMap((c) => c.cond?.photos || []);
  const tombs = new Map(ids.map((id) => [id, { id, deleted: true, updatedAt: t }]));
  await db.putMany('cards', [...tombs.values()]);
  if (photoIds.length) await db.putMany('photos', photoIds.map((id) => ({ id, deleted: true, updatedAt: t })));
  state.cards = state.cards.map((c) => tombs.get(c.id) || c);
  markDirty();
}

// 状態写真をまとめて読み込む
async function loadPhotos(ids) {
  const out = {};
  for (const id of ids || []) {
    const ph = await db.get('photos', id);
    if (ph && !ph.deleted) out[id] = ph.data;
  }
  return out;
}

// 「未確認」追加前のカードは欠陥が初期値の「なし」で保存されている。
// 点検日・総合評価・白かけ位置・メモが空で全項目「なし」のカードは未確認とみなして一度だけ移行する
// カードとして登録されているが未開封商品と思われるか
// （レアリティ欄が「未開封BOX」などの旧データ、または番号なし（「-」含む）で名前が未開封商品らしいもの）
const shouldBeBox = (c) => !isBox(c) && (/^未開封/.test(c.rarity || '')
  || ((!c.number || c.number.trim() === '-') && looksLikeBox(c.name)));

// 型番欄に入ってしまった「未開封BOX」「その他」などの値を一度だけ空にする（カードラッシュの型番欄の値を取り込んでいた頃のデータ）
async function cleanSetCodes() {
  if (await db.get('meta', 'cleanedSetCodes')) return 0;
  const t = nowIso();
  const changed = state.cards.filter((c) => !c.deleted && c.setCode && !MK.knownModel(c.setCode));
  changed.forEach((c) => { c.setCode = ''; c.updatedAt = t; });
  if (changed.length) { await db.putMany('cards', changed); markDirty(); }
  await db.put('meta', { key: 'cleanedSetCodes', at: t, count: changed.length });
  return changed.length;
}

// 未開封商品と思われるカードを、一度だけ未開封BOX・パックへ移す（条件を広げたので v2 として再実行）
async function migrateBoxes() {
  if (await db.get('meta', 'migratedBoxes2')) return 0;
  const t = nowIso();
  const changed = [];
  for (const c of state.cards) {
    if (c.deleted || !shouldBeBox(c)) continue;
    c.boxKind = /^未開封/.test(c.rarity || '') ? c.rarity.replace(/^未開封/, '') || 'BOX' : guessBoxKind(c.name);
    c.itemType = 'box';
    c.sealed = true;
    if (/^未開封/.test(c.rarity || '')) c.rarity = '';
    if ((c.number || '').trim() === '-') c.number = '';
    c.updatedAt = t;
    changed.push(c);
  }
  if (changed.length) { await db.putMany('cards', changed); markDirty(); }
  await db.put('meta', { key: 'migratedBoxes2', at: t, count: changed.length });
  if (changed.length) toast(`商品名から ${changed.length}件 を未開封BOX・パックに変更しました`, 'ok');
  return changed.length;
}

async function migrateUnchecked() {
  if (await db.get('meta', 'migratedUnchecked')) return 0;
  const t = nowIso();
  const changed = [];
  for (const c of state.cards) {
    if (c.deleted || !c.cond) continue;
    const x = c.cond;
    const untouched = !x.inspectedAt && !x.overall && !x.note
      && !(x.whiteMarks?.front?.length || x.whiteMarks?.back?.length)
      && DEFECTS.every(([k]) => (x.defects?.[k] || 'none') === 'none');
    if (!untouched) continue;
    x.defects = Object.fromEntries(DEFECTS.map(([k]) => [k, 'unchecked']));
    c.updatedAt = t;
    changed.push(c);
  }
  if (changed.length) await db.putMany('cards', changed);
  await db.put('meta', { key: 'migratedUnchecked', at: t });
  if (changed.length) markDirty();
  return changed.length;
}

// 旧形式の移行: カード内に埋め込んだ状態写真を photos ストアへ移し、サムネイルを作る
async function migrateCards() {
  const changed = [];
  for (const c of state.cards) {
    if (c.deleted) continue;
    let touched = false;
    const photos = c.cond?.photos || [];
    if (photos.some((ph) => String(ph).startsWith('data:'))) {
      const ids = [];
      for (const ph of photos) {
        if (!String(ph).startsWith('data:')) { ids.push(ph); continue; }
        const id = crypto.randomUUID();
        await db.put('photos', { id, cardId: c.id, data: ph, updatedAt: c.updatedAt || nowIso() });
        ids.push(id);
      }
      c.cond.photos = ids;
      touched = true;
    }
    if (c.imageData && !c.thumb) {
      try { c.thumb = await makeThumb(c.imageData); touched = true; } catch { /* 壊れた画像は無視 */ }
    }
    if (touched) changed.push(c);
  }
  // 派生データの補完なので updatedAt は変えない
  if (changed.length) await db.putMany('cards', changed);
  return changed.length;
}

async function saveProcessed() {
  await db.put('meta', { key: 'processedMails', ids: [...state.processed] });
}

// ================= バックアップ（Google Drive / ローカル） =================

async function buildBackup() {
  // API キーはバックアップに含めない
  const { geminiKey, ...settings } = state.settings;
  return {
    app: 'tcg-collection',
    version: 2,
    exportedAt: nowIso(),
    cards: state.cards,
    sets: state.sets,
    photos: await db.getAll('photos'),
    history: [...state.history.values()],
    processedMails: [...state.processed],
    settings,
  };
}

// 更新日時が新しい方を採用してマージ（削除の墓標も同じ扱い）
function mergeById(local, remote) {
  const map = new Map(local.map((x) => [x.id, x]));
  for (const r of remote || []) {
    const l = map.get(r.id);
    if (!l || String(r.updatedAt || '') > String(l.updatedAt || '')) map.set(r.id, r);
  }
  return [...map.values()];
}

async function applyBackup(data, mode) {
  if (!data || data.app !== 'tcg-collection' || !Array.isArray(data.cards)) {
    throw new Error('このアプリのバックアップファイルではありません');
  }
  let cards; let sets;
  if (mode === 'replace') {
    cards = data.cards;
    sets = data.sets || [];
    state.processed = new Set(data.processedMails || []);
    if (data.settings) {
      // API キー・バックアップ日時はこの端末の値を維持する
      const { clientId, geminiKey, lastDriveBackup, lastLocalBackup } = state.settings;
      state.settings = {
        ...structuredClone(DEFAULT_SETTINGS), ...data.settings,
        geminiKey, lastDriveBackup, lastLocalBackup, clientId: clientId || data.settings.clientId || '',
      };
      saveSettings();
    }
  } else {
    cards = mergeById(state.cards, data.cards);
    sets = mergeById(state.sets, data.sets || []);
    (data.processedMails || []).forEach((id) => state.processed.add(id));
  }
  const photos = mode === 'replace' ? (data.photos || []) : mergeById(await db.getAll('photos'), data.photos || []);
  await db.clear('cards');
  await db.putMany('cards', cards);
  await db.clear('sets');
  await db.putMany('sets', sets);
  await db.clear('photos');
  await db.putMany('photos', photos);
  // 履歴のない旧バックアップで復元したときは、端末にある履歴を残す
  const history = mode === 'replace' && data.history ? data.history : mergeHistory([...state.history.values()], data.history);
  await db.clear('history');
  await db.putMany('history', history);
  state.history = new Map(history.map((r) => [r.id, r]));
  await saveProcessed();
  state.cards = cards;
  state.sets = sets;
  await seedHistory();
  await migrateCards(); // 旧形式（version 1）のバックアップにも対応
  render();
}

// 履歴がまだないカードは、保存済みの相場を今日の評価額として記録する（履歴を付け始める前からあるカード用）
const seedHistory = () => recordHistory(live().filter((c) => !state.history.has(c.id)));

let autoTimer = null;
function markDirty() {
  state.dirty = true;
  updateSyncButton();
  clearTimeout(autoTimer);
  // 連続して編集している間は待ち、落ち着いてから許可済みの保存先へ自動保存（ポップアップは出さない）
  autoTimer = setTimeout(() => autoBackup(), 30_000);
}

async function autoBackup() {
  if (!state.dirty || state.syncing) return;
  const drive = state.settings.autoDrive && state.settings.clientId && G.hasToken(G.SCOPES.drive);
  const local = state.localHandle && (await state.localHandle.queryPermission?.({ mode: 'readwrite' })) === 'granted';
  if (!drive && !local) return;
  try {
    await syncNow({ interactive: false });
  } catch (e) {
    console.warn('自動バックアップ失敗', e);
  }
}

// 同期ボタン: Drive とローカルファイル（設定済みなら）へ保存
async function syncNow({ interactive = true } = {}) {
  if (state.syncing) return;
  state.syncing = true;
  updateSyncButton();
  const done = [];
  try {
    if (state.settings.clientId && (interactive || G.hasToken(G.SCOPES.drive))) {
      const token = await G.getToken(G.SCOPES.drive, state.settings.clientId);
      await G.driveSave(token, await buildBackup());
      state.settings.lastDriveBackup = nowIso();
      done.push('Googleドライブ');
    }
    if (state.localHandle && (await writeLocalFile(interactive))) done.push('ローカルファイル');
    if (done.length) {
      state.dirty = false;
      saveSettings();
      if (interactive) toast(`${done.join('・')}にバックアップしました`, 'ok');
    } else if (interactive) {
      toast('バックアップ先が未設定です。設定画面でGoogle連携かローカルファイルを設定してください', 'error');
      state.view = 'settings';
      render();
    }
  } finally {
    state.syncing = false;
    updateSyncButton();
    if (state.view === 'settings' || state.view === 'dashboard') render();
  }
}

async function restoreFromDrive(mode) {
  const token = await G.getToken(G.SCOPES.drive, state.settings.clientId);
  const res = await G.driveLoad(token);
  if (!res) { toast('Googleドライブにバックアップが見つかりません', 'error'); return; }
  const when = new Date(res.modifiedTime).toLocaleString('ja-JP');
  if (mode === 'replace' && !confirm(`ドライブのバックアップ（${when}）で端末のデータを上書きします。よろしいですか？`)) return;
  await applyBackup(res.data, mode);
  if (mode === 'merge') markDirty(); else { state.dirty = false; updateSyncButton(); }
  toast(`ドライブのバックアップ（${when}）を${mode === 'merge' ? 'マージ' : '復元'}しました`, 'ok');
}

// File System Access API（PC版 Chrome / Edge）で指定したファイルに自動保存
const canPickFile = 'showSaveFilePicker' in window;

async function chooseLocalFile() {
  const handle = await window.showSaveFilePicker({
    suggestedName: G.BACKUP_FILE_NAME,
    types: [{ description: 'JSON', accept: { 'application/json': ['.json'] } }],
  });
  state.localHandle = handle;
  await db.put('meta', { key: 'localHandle', handle });
  await writeLocalFile(true);
  toast(`${handle.name} に保存しました。以後、変更時に自動保存されます`, 'ok');
  render();
}

async function writeLocalFile(interactive) {
  const h = state.localHandle;
  if (!h) return false;
  let perm = await h.queryPermission({ mode: 'readwrite' });
  if (perm !== 'granted' && interactive) perm = await h.requestPermission({ mode: 'readwrite' });
  if (perm !== 'granted') return false;
  const w = await h.createWritable();
  await w.write(JSON.stringify(await buildBackup()));
  await w.close();
  state.settings.lastLocalBackup = nowIso();
  saveSettings();
  return true;
}

async function exportJson() {
  download(`tcg-collection-${today().replace(/-/g, '')}.json`, JSON.stringify(await buildBackup()), 'application/json');
  state.settings.lastLocalBackup = nowIso();
  saveSettings();
  render();
}

// ================= CSV =================

const CSV_COLUMNS = [
  ['ID', (c) => c.id], ['区分', (c) => (c.status === 'wish' ? 'ほしいもの' : '所持')],
  ['カード名', (c) => c.name], ['商品名', (c) => c.rawTitle], ['レアリティ', (c) => c.rarity],
  ['セットコード', (c) => c.setCode], ['セット名', (c) => c.setName], ['番号', (c) => c.number],
  ['枚数', (c) => qty(c)], ['状態メモ', (c) => c.condition], ['鑑定', (c) => c.grade],
  ['購入日', (c) => c.purchaseDate], ['金額', (c) => c.purchasePrice], ['購入先', (c) => c.shop],
  ['目標価格', (c) => c.targetPrice], ['希望の状態', (c) => c.wantRank || ''], ['タグ', (c) => (c.tags || []).join(' ')],
  ['メモ', (c) => c.memo], ['メールリンク', (c) => c.mailLink],
  ['相場', (c) => marketUnit(c) ?? ''], ['売却概算', (c) => sellUnit(c) ?? ''], ['相場の根拠', (c) => marketError(c) || marketResult(c)?.basis || ''], ['相場取得日', (c) => (c.market?.at || '').slice(0, 10)], ['相場の確認', (c) => marketCheck(c)],
  // 状態チェック
  ['種類', (c) => (isBox(c) ? '未開封BOX・パック' : 'カード')], ['発売年', (c) => yearOf(c) ?? ''], ['未開封', (c) => (c.sealed ? '○' : '')], ['状態評価', (c) => condOf(c).overall], ['点検日', (c) => condOf(c).inspectedAt],
  ['センタリング(表)', (c) => { const r = centeringOf(condOf(c).centering.front, 'front'); return r ? centeringText(r) : ''; }],
  ['センタリング(裏)', (c) => { const r = centeringOf(condOf(c).centering.back, 'back'); return r ? centeringText(r) : ''; }],
  ...DEFECTS.map(([k, l]) => [l, (c) => { const v = condOf(c).defects[k]; return v && v !== 'none' ? SEVERITY_LABEL[v] : ''; }]), // 「なし」は空欄
  ['白かけ位置(表)', (c) => condOf(c).whiteMarks.front.map((p) => WH_LABEL[p]).join(' ')],
  ['白かけ位置(裏)', (c) => condOf(c).whiteMarks.back.map((p) => WH_LABEL[p]).join(' ')],
  ['状態詳細メモ', (c) => condOf(c).note],
];

function exportCsv() {
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = [CSV_COLUMNS.map(([h]) => q(h)).join(',')];
  live().forEach((c) => rows.push(CSV_COLUMNS.map(([, f]) => q(f(c))).join(',')));
  // Excel で文字化けしないよう BOM 付き
  download(`tcg-collection-${today().replace(/-/g, '')}.csv`, '﻿' + rows.join('\r\n'), 'text/csv');
}

function parseCsv(text) {
  const rows = [];
  let row = []; let field = ''; let quoted = false;
  text = text.replace(/^﻿/, '');
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false; } else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (ch !== '\r') field += ch;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

// スプレッドシート「ポケモンカード購入履歴」の CSV と、このアプリの CSV の両方を読み込む
async function importCsv(file) {
  const rows = parseCsv(await readFileText(file));
  if (rows.length < 2) throw new Error('CSVにデータがありません');
  const head = rows[0].map((h) => h.trim());
  const col = (name) => head.indexOf(name);
  const get = (r, name) => (col(name) >= 0 ? (r[col(name)] ?? '').trim() : '');
  const existingIds = new Set(state.cards.map((c) => c.id));
  const existingLinks = new Set(live().map((c) => c.mailLink).filter(Boolean));
  const cards = [];
  let skipped = 0;
  for (const r of rows.slice(1)) {
    const id = get(r, 'ID');
    const link = get(r, 'メールリンク');
    if ((id && existingIds.has(id)) || (link && existingLinks.has(link))) { skipped++; continue; }
    const formal = P.parseFormalName(get(r, '予測名称'));
    const rawTitle = get(r, '商品名');
    const card = newCard({
      ...(id ? { id } : {}),
      status: get(r, '区分') === 'ほしいもの' ? 'wish' : 'owned',
      rawTitle,
      name: get(r, 'カード名') || formal.name || rawTitle,
      rarity: get(r, 'レアリティ') || formal.rarity,
      setCode: get(r, 'セットコード') || formal.setCode,
      setName: get(r, 'セット名') || formal.setName,
      number: get(r, '番号') || formal.number,
      quantity: num(get(r, '枚数')) || 1,
      condition: get(r, '状態メモ'),
      grade: get(r, '鑑定') || '未鑑定',
      purchaseDate: normDate(get(r, '購入日')),
      purchasePrice: num(get(r, '金額')) || '',
      shop: get(r, '購入先'),
      targetPrice: num(get(r, '目標価格')) || '',
      wantRank: WANT_RATING[get(r, '希望の状態')] ? get(r, '希望の状態') : '',
      tags: splitList(get(r, 'タグ').replace(/\s+/g, ',')),
      memo: get(r, 'メモ'),
      mailLink: link,
    });
    // 状態チェック列（このアプリの CSV のみ。センタリングは比率しか残らないので取り込まない）
    const sevByLabel = Object.fromEntries(SEVERITY.map(([k, l]) => [l, k]));
    const posByLabel = Object.fromEntries(Object.entries(WH_LABEL).map(([k, l]) => [l, k]));
    card.sealed = /^(○|◯|1|true|yes|未開封)$/i.test(get(r, '未開封')) || /未開封/.test(rawTitle);
    if (/BOX|ボックス|パック/i.test(get(r, '種類')) || (!get(r, '種類') && looksLikeBox(card.name || rawTitle))) { card.itemType = 'box'; card.boxKind = guessBoxKind(card.name || rawTitle); card.sealed = true; }
    card.cond.overall = COND_RATINGS.some(([k]) => k === get(r, '状態評価')) ? get(r, '状態評価') : '';
    card.cond.inspectedAt = normDate(get(r, '点検日'));
    card.cond.note = get(r, '状態詳細メモ');
    // 列があって空欄なら「なし」、列自体がない（旧スプレッドシート）なら「未確認」
    DEFECTS.forEach(([k, l]) => { card.cond.defects[k] = col(l) < 0 ? 'unchecked' : sevByLabel[get(r, l)] || 'none'; });
    card.cond.whiteMarks.front = get(r, '白かけ位置(表)').split(/\s+/).map((l) => posByLabel[l]).filter(Boolean);
    card.cond.whiteMarks.back = get(r, '白かけ位置(裏)').split(/\s+/).map((l) => posByLabel[l]).filter(Boolean);
    if (link) existingLinks.add(link);
    cards.push(card);
  }
  if (cards.length) await saveCards(cards);
  toast(`${cards.length}件を取り込みました${skipped ? `（重複 ${skipped}件はスキップ）` : ''}`, 'ok');
  render();
}

// ================= Gmail 取り込み =================

const CAND_STATUS = {
  candidate: ['候補', 'ok'],
  excluded: ['除外キーワード', 'muted'],
  nomatch: ['キーワード不一致', 'muted'],
  noname: ['商品名を抽出できず', 'warn'],
  aiskip: ['AI判定: 対象外', 'muted'],
  imported: ['取込済み', 'muted'],
};

function threadIdOf(link) {
  const m = String(link || '').match(/#[^/]+\/([A-Za-z0-9]+)/);
  return m ? m[1] : '';
}

function classify(msg, src) {
  const s = state.settings;
  const rawTitle = P.extractItemName(msg.body);
  const price = P.extractPrice(msg.body);
  const mercariId = P.extractMercariId(msg.body);
  const exclude = splitList(s.excludeKeywords);
  const include = splitList(s.keywords);
  // 旧スプレッドシートから CSV 取込したものはメールリンクのスレッドIDで重複判定する
  const knownThreads = new Set(live().map((c) => threadIdOf(c.mailLink)).filter(Boolean));
  let status = 'candidate';
  if (state.processed.has(msg.id) || live().some((c) => c.gmailId === msg.id) || knownThreads.has(msg.threadId)) status = 'imported';
  else if (P.hasKeyword(msg.body, exclude) || (rawTitle && P.hasKeyword(rawTitle, exclude))) status = 'excluded';
  else if (s.keywordFilter && !P.hasKeyword(`${msg.subject} ${msg.body} ${rawTitle || ''}`, include)) status = 'nomatch';
  else if (!rawTitle) status = 'noname';
  return {
    gmailId: msg.id,
    date: msg.date.toLocaleDateString('sv-SE'),
    shop: src.label,
    subject: msg.subject,
    rawTitle: rawTitle || msg.subject,
    price,
    imageUrl: P.mercariImageUrl(mercariId),
    mailLink: msg.link,
    status,
    ai: null,
    aiBusy: false,
    checked: status === 'candidate',
  };
}

async function scanGmail() {
  if (state.scanning) return;
  const s = state.settings;
  const token = await G.getToken(G.SCOPES.gmail, s.clientId);
  const after = $('#scan-after')?.value || '';
  s.lastScanDate = after;
  saveSettings();
  state.scanning = true;
  state.candidates = [];
  const progress = (t) => { const el = $('#scan-progress'); if (el) el.textContent = t; };
  try {
    const list = [];
    const seen = new Set();
    for (const src of s.sources.filter((x) => x.enabled && x.query)) {
      progress(`${src.label} を検索中…`);
      const q = src.query + (after ? ` after:${after.replace(/-/g, '/')}` : '');
      for (const m of await G.gmailSearch(token, q, num(s.scanMax) || 200)) {
        if (!seen.has(m.id)) { seen.add(m.id); list.push({ id: m.id, src }); }
      }
    }
    // 5件ずつ並列で本文を取得
    for (let i = 0; i < list.length; i += 5) {
      progress(`メールを解析中… ${Math.min(i + 5, list.length)} / ${list.length}`);
      const batch = await Promise.all(list.slice(i, i + 5).map(async ({ id, src }) => classify(await G.gmailGet(token, id), src)));
      state.candidates.push(...batch);
    }
    state.candidates.sort((a, b) => b.date.localeCompare(a.date));
    const n = state.candidates.filter((c) => c.status === 'candidate').length;
    progress(`${list.length}件のメールを解析し、新しい候補が ${n}件 見つかりました。`);
    renderScanResults();
    if (s.autoAi && s.geminiKey && n) await aiCandidates(state.candidates.filter((c) => c.checked));
  } finally {
    state.scanning = false;
    renderScanResults();
  }
}

async function aiCandidate(cand) {
  const s = state.settings;
  cand.aiBusy = true;
  renderScanResults();
  try {
    let img = null;
    if (cand.imageUrl) {
      try { img = await AI.urlToBase64(cand.imageUrl); } catch { /* CORS で取得できない場合はテキストのみで判定 */ }
    }
    cand.ai = await AI.identifyCard({
      apiKey: s.geminiKey, model: s.geminiModel, gameName: s.gameName,
      itemName: cand.rawTitle, price: cand.price, date: cand.date,
      imageBase64: img?.base64, mimeType: img?.mimeType,
    });
    if (!cand.ai.isTargetCard) { cand.status = 'aiskip'; cand.checked = false; }
  } finally {
    cand.aiBusy = false;
    renderScanResults();
  }
}

async function aiCandidates(list) {
  if (!state.settings.geminiKey) throw new Error('設定画面で Gemini API キーを入力してください');
  for (const c of list) {
    try { await aiCandidate(c); } catch (e) { toast(`${c.rawTitle}: ${e.message}`, 'error'); }
    await sleep(800); // レート制限対策
  }
}

async function addCandidates() {
  const picked = state.candidates.filter((c) => c.checked && c.status !== 'imported');
  if (!picked.length) { toast('追加するメールを選択してください', 'error'); return; }
  const cards = picked.map((c) => newCard({
    rawTitle: c.rawTitle,
    name: c.ai?.name || c.rawTitle,
    rarity: c.ai?.rarity || '',
    setCode: c.ai?.setCode || '',
    setName: c.ai?.setName || '',
    number: c.ai?.number || '',
    purchaseDate: c.date,
    purchasePrice: c.price || '',
    shop: c.shop,
    mailLink: c.mailLink,
    gmailId: c.gmailId,
    sealed: /未開封/.test(c.rawTitle),
    itemType: looksLikeBox(c.rawTitle) ? 'box' : 'card',
    boxKind: looksLikeBox(c.rawTitle) ? guessBoxKind(c.rawTitle) : '',
    imageUrl: c.imageUrl,
  }));
  // カードラッシュで照合済みの候補は正式名と画像を反映
  const withCr = picked.map((c, i) => [c, cards[i]]).filter(([c]) => c.cr);
  for (const [i, [cand, card]] of withCr.entries()) {
    toast(`カードラッシュの画像を取得中… ${i + 1} / ${withCr.length}`);
    await applyCardrush(card, cand.cr);
  }
  await saveCards(cards);
  picked.forEach((c) => { state.processed.add(c.gmailId); c.status = 'imported'; c.checked = false; });
  await saveProcessed();
  toast(`${cards.length}件をコレクションに追加しました`, 'ok');
  renderScanResults();
}

async function ignoreCandidates() {
  const picked = state.candidates.filter((c) => c.checked);
  picked.forEach((c) => { state.processed.add(c.gmailId); c.status = 'imported'; c.checked = false; });
  await saveProcessed();
  markDirty();
  toast(`${picked.length}件を無視しました（次回から表示されません）`);
  renderScanResults();
}

// ================= 画面描画 =================

const NAV = [
  ['dashboard', 'ホーム', '<path d="M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>'],
  ['collection', 'コレクション', '<rect x="3" y="4" width="7" height="9" rx="1"/><rect x="14" y="4" width="7" height="9" rx="1"/><rect x="3" y="15" width="18" height="5" rx="1"/>'],
  ['grading', '鑑定候補', '<circle cx="12" cy="9" r="5"/><path d="M8.5 13 7 21l5-3 5 3-1.5-8"/>'],
  ['wish', 'ほしいもの', '<path d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z"/>'],
  ['import', '取り込み', '<path d="M12 3v12m0 0l-4-4m4 4l4-4M4 17v3h16v-3"/>'],
  ['settings', '設定', '<circle cx="12" cy="12" r="3"/><path d="M12 2v3m0 14v3M2 12h3m14 0h3M4.9 4.9l2.1 2.1m10 10l2.1 2.1M4.9 19.1l2.1-2.1m10-10l2.1-2.1"/>'],
];

function renderNav() {
  $('#nav').innerHTML = NAV.map(([key, label, icon]) => `
    <button class="nav-btn${state.view === key ? ' on' : ''}" data-action="nav" data-view="${key}" aria-current="${state.view === key ? 'page' : 'false'}">
      <svg viewBox="0 0 24 24" aria-hidden="true">${icon}</svg><span>${label}</span>
    </button>`).join('');
}

function updateSyncButton() {
  const b = $('#sync-btn');
  if (!b) return;
  // 一度もバックアップしていない場合も「未バックアップ」扱いにする
  const never = live().length > 0 && !state.settings.lastDriveBackup && !state.settings.lastLocalBackup;
  const pending = state.dirty || never;
  b.classList.toggle('dirty', pending);
  b.disabled = state.syncing;
  b.querySelector('span').textContent = state.syncing ? '保存中…' : pending ? '未バックアップ' : 'バックアップ済';
}

function render() {
  renderNav();
  const main = $('#main');
  const views = { dashboard: viewDashboard, collection: viewCollection, grading: viewGrading, wish: viewWish, import: viewImport, settings: viewSettings };
  main.innerHTML = (views[state.view] || viewDashboard)();
  if (state.view === 'dashboard') {
    const el = $('#asset-chart');
    if (el) lineChart(el, costSeries());
  }
  if (state.view === 'collection') renderResults({ keep: true });
  if (state.view === 'settings') updateCrStatus();
  if (state.view === 'grading') renderGradingSearch();
  if (state.view === 'import') renderScanResults();
  updateSyncButton();
}

// 保存後などに、スクロール位置と読み込み済み件数を保ったまま再描画する
function refreshView() {
  const y = window.scrollY;
  if (state.view === 'collection' && $('#results')) renderResults({ keep: true }); else render();
  window.scrollTo(0, y);
}

const thumbOf = (c) => c.thumb || c.imageData || c.imageUrl;

function tileHtml(c) {
  const img = thumbOf(c);
  const cond = condOf(c);
  const issues = activeDefects(cond).length;
  const sel = state.selected.has(c.id);
  return `
  <button class="tile${sel ? ' sel' : ''}" data-action="open-card" data-id="${c.id}"${state.selectMode ? ` aria-pressed="${sel}"` : ''}>
    <div class="tile-img">
      ${img ? `<img src="${esc(img)}" loading="lazy" decoding="async" referrerpolicy="no-referrer" alt="">` : ''}
      <span class="ph">${esc(title(c).slice(0, 18))}</span>
      ${c.grade && c.grade !== '未鑑定' ? `<span class="badge grade">${esc(c.grade)}</span>` : ''}
      ${isBox(c) ? '<span class="badge sealed">BOX</span>' : c.sealed ? `<span class="badge sealed${c.grade && c.grade !== '未鑑定' ? ' second' : ''}">未開封</span>` : ''}
      ${qty(c) > 1 ? `<span class="badge qty">×${qty(c)}</span>` : ''}
      ${cond.overall ? `<span class="badge rating r-${esc(cond.overall)}" title="状態評価">${esc(cond.overall)}</span>` : ''}
      ${state.selectMode ? '<span class="tick" aria-hidden="true"></span>' : ''}
    </div>
    <div class="tile-body">
      <div class="tile-name">${esc(title(c))}</div>
      <div class="tile-meta"><span class="tm-text">${esc((isBox(c) ? [c.setCode, c.setName, yearOf(c) && `${yearOf(c)}年`] : [c.rarity, c.setCode, c.number, yearOf(c) && `${yearOf(c)}年`]).filter(Boolean).join(' · ') || ' ')}</span>
        ${issues ? `<span class="warn-text" title="${esc(condSummary(c))}">要注意 ${issues}</span>` : ''}</div>
      ${c.status !== 'wish' && marketUnit(c) !== null
        ? `<div class="tile-price" title="相場（カードラッシュ販売価格） ／ 売却概算 ${yen(sellUnit(c))}"><span class="tp-label">相場</span><span class="tp-amt">${yen(marketUnit(c))}</span>${gainHtml(c) || '<span></span>'}</div>`
        : `<div class="tile-price"><span class="tp-label">${c.status === 'wish' ? '予算' : '購入'}</span><span class="tp-amt">${yen(c.status === 'wish' ? c.targetPrice || null : c.purchasePrice || null)}</span><span></span></div>`}
    </div>
  </button>`;
}

function emptyState(msg, actions = '') {
  return `<div class="empty"><p>${msg}</p><div class="row center">${actions}</div></div>`;
}

// ---------- ホーム（資産ダッシュボード） ----------

// 購入額の累計推移
function costSeries() {
  const owned = live('owned');
  const dates = new Set([today()]);
  owned.forEach((c) => { if (c.purchaseDate) dates.add(c.purchaseDate); });
  const points = [...dates].sort().map((d) => ({
    x: new Date(d).getTime(),
    y: sum(owned.filter((c) => (c.purchaseDate || '0000') <= d), cardCost),
  }));
  return [{ name: '累計購入額', color: 'var(--accent)', points }];
}

function backupNotice() {
  const s = state.settings;
  const last = [s.lastDriveBackup, s.lastLocalBackup].filter(Boolean).sort().pop();
  const days = last ? Math.floor((Date.now() - new Date(last).getTime()) / 86_400_000) : null;
  if (!live().length || (days !== null && days < 7 && !state.dirty)) return '';
  const msg = last ? `最後のバックアップから${days}日経っています。` : 'まだバックアップがありません。';
  return `<div class="notice">${msg}データはこの端末のブラウザ内にだけ保存されています。
    <button class="btn small" data-action="sync-now">今すぐバックアップ</button></div>`;
}

function viewDashboard() {
  const owned = live('owned');
  if (!owned.length && !live('wish').length) {
    return `<section class="hero">
      <h1>コレクションを始めましょう</h1>
      <p class="muted">手動でカードを登録するか、Gmail の購入メール（メルカリ・Yahoo!・ラクマ・magi・スニダン）から取り込めます。</p>
      <div class="row center">
        <button class="btn primary" data-action="new-card">＋ カードを追加</button>
        <button class="btn" data-action="nav" data-view="import">Gmail / CSV から取り込む</button>
        <button class="btn" data-action="nav" data-view="settings">バックアップから復元</button>
      </div></section>`;
  }
  const cost = sum(owned, cardCost);
  const priced = owned.filter((c) => marketUnit(c) !== null);
  const market = sum(priced, marketValue);
  const pricedCost = sum(priced, cardCost);
  const failed = owned.filter((c) => marketError(c)).length;
  const sell = sum(priced, sellValue);
  const checks = priced.filter((c) => marketCheck(c));
  const checkValue = sum(checks, marketValue);
  const lastAt = owned.map((c) => c.market?.at || '').sort().pop();
  const topMarket = [...priced].sort((a, b) => marketValue(b) - marketValue(a)).slice(0, 5);
  const ownedCards = owned.filter((c) => !isBox(c));
  const ownedBoxes = owned.filter(isBox);
  const checked = ownedCards.filter((c) => condOf(c).inspectedAt || condOf(c).overall).length;
  // 状態評価の内訳
  const dist = COND_RATINGS.map(([k, l]) => [k, l, ownedCards.filter((c) => condOf(c).overall === k).length]);
  const unrated = ownedCards.filter((c) => !condOf(c).overall).length;
  const maxDist = Math.max(1, ...dist.map((d) => d[2]), unrated);
  // 要注意: 折れ・へこみがある、または目立つ/重度の欠陥があるカード
  const sevRank = { none: 0, light: 1, moderate: 2, heavy: 3 };
  const alerts = ownedCards.map((c) => {
    const cond = condOf(c);
    const score = Math.max(0, ...activeDefects(cond).map(([k]) => sevRank[cond.defects[k]] + (k === 'crease' || k === 'dent' ? 1 : 0)));
    return { c, score };
  }).filter((x) => x.score >= 2).sort((a, b) => b.score - a.score).slice(0, 6);
  const recent = [...owned].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 6);
  const distRow = (key, label, n, filter) => `<li><button class="dist-row" data-action="filter-cond" data-cond="${filter}">
      <span class="dist-label">${key ? `<span class="badge rating r-${key}">${key}</span>` : ''}${esc(label)}</span>
      <span class="bar"><i style="width:${(n / maxDist) * 100}%"></i></span><span class="dist-n">${n}</span></button></li>`;
  return `
    ${backupNotice()}
    <section class="stats">
      <div class="stat big"><span class="label">相場総額（販売価格ベース）</span>
        <span class="val">${priced.length ? yen(market) : '-'}</span>
        <span class="small">${priced.length
          ? `${priced.length} / ${owned.length}種類で算出 ・ 同じカードの購入額 ${yen(pricedCost)}（<span class="${market - pricedCost >= 0 ? 'up' : 'down'}">${market - pricedCost >= 0 ? '+' : ''}${yen(market - pricedCost)}</span>）`
          : '下の「相場を更新」で取得できます'}</span>
        ${priced.length ? `<span class="sell-line">売却概算 <strong>${yen(sell)}</strong> <span class="muted small">（売値の${sellPct()}%）</span>
          <span class="small">購入額との差 <span class="${sell - pricedCost >= 0 ? 'up' : 'down'}">${sell - pricedCost >= 0 ? '+' : ''}${yen(sell - pricedCost)}</span></span></span>` : ''}
        ${checks.length ? `<span class="small">うち<button class="link" data-action="filter-cond" data-cond="market-check">要確認 ${checks.length}件</button> ${yen(checkValue)}（確認済みの分だけなら 相場 ${yen(market - checkValue)}・売却概算 ${yen(sell - sum(checks, sellValue))}）</span>` : ''}
        <span class="muted small">購入総額 ${yen(cost)}</span></div>
      <div class="stat"><span class="label">所持数</span><span class="val">${sum(ownedCards, qty)}枚</span><span class="muted small">${ownedCards.length}種類${ownedBoxes.length ? ` ・ <button class="link" data-action="itype" data-itype="box">BOX等 ${sum(ownedBoxes, qty)}個</button>` : ''}</span></div>
      <div class="stat"><span class="label">状態チェック済み</span><span class="val">${checked} / ${ownedCards.length}</span><span class="muted small">カードのみ</span></div>
      <div class="stat"><span class="label">ほしいもの</span><span class="val">${live('wish').length}件</span></div>
    </section>
    <section class="panel"><h2>相場総額の推移</h2>${historyHtml(totalSeries(), '相場総額')}</section>
    <div class="two-col">
      <section class="panel"><h2>状態評価の内訳</h2><ul class="dist">
        ${dist.map(([k, l, n]) => distRow(k, l.replace(/^.（|）$/g, ''), n, k)).join('')}
        ${distRow('', '未評価', unrated, 'unrated')}</ul></section>
      <section class="panel"><h2>要注意のカード</h2>${alerts.length
        ? `<ul class="rank plain">${alerts.map(({ c }) => `<li><button class="rank-row" data-action="open-card" data-id="${c.id}">
            <span class="rank-name">${esc(title(c))}<small>${esc(condSummary(c))}</small></span></button></li>`).join('')}</ul>`
        : '<p class="muted small">折れ・へこみ、目立つ白かけなどがあるカードがここに表示されます。</p>'}</section>
    </div>
    <section class="panel">
      <div class="panel-head"><h2>相場（販売価格ベース）</h2>
        <div class="row" style="margin:0">
          <button class="btn small" data-action="market-all">相場を更新</button>
          <button class="btn small ghost" data-action="market-full" title="取得済みのカードも、ほしいものも含めてすべて取り直す">すべて取り直す</button>
        </div></div>
      <p class="muted small">カードラッシュ（見つからないときは晴れる屋2）から同じカードの状態別・鑑定別の販売価格をまとめて取得しておき、手持ちの状態に合わせてアプリ内で相場を計算します（状態や鑑定を変えても取り直しは不要）。鑑定品ではないカードは総合評価 S・A＝通常（無印）、B＝状態A-、C＝状態B、D＝状態C の販売価格（未評価は欠陥チェックから判断）。PSA 鑑定品は PSA10 の価格 × グレード別の割合です。該当する商品がなく換算・割合で計算した相場には「推定」が付きます。
        ${lastAt ? `最終更新 ${esc(new Date(lastAt).toLocaleString('ja-JP', { dateStyle: 'short', timeStyle: 'short' }))}。` : ''}
        ${esc(nextFullText())}
        ${failed ? `<button class="link" data-action="filter-cond" data-cond="market-error">取得できなかったカード ${failed}件</button>（カードラッシュで照合して番号・型番を入れると取得できます）` : ''}</p>
      ${topMarket.length ? `<ol class="rank">${topMarket.map((c) => `<li><button class="rank-row" data-action="open-card" data-id="${c.id}">
        <span class="rank-name">${esc(title(c))}${marketCheck(c) ? ' <span class="badge warn">要確認</span>' : ''}<small>${esc(marketCheck(c) || marketResult(c).basis)}</small></span>
        <span class="rank-val">${yen(marketValue(c))}${qty(c) > 1 ? `<small class="muted"> (${qty(c)}枚)</small>` : ''}<small class="muted sell-sub">売却 ${yen(sellValue(c))}</small></span></button></li>`).join('')}</ol>` : ''}
    </section>
    <section class="panel"><h2>購入額の推移</h2><div id="asset-chart"></div></section>
    <section class="panel"><div class="panel-head"><h2>最近追加したカード</h2>
      <button class="link" data-action="nav" data-view="collection">すべて見る</button></div>
      <div class="grid">${recent.map(tileHtml).join('')}</div></section>`;
}

// ---------- コレクション ----------

const COND_FILTERS = [
  ...COND_RATINGS.map(([k, l]) => [k, `評価 ${l}`]),
  ['unrated', '未評価'], ['issues', '欠陥あり'], ['crease', '折れ・へこみあり'], ['unchecked-items', '欠陥に未確認の項目あり'], ['center-ng', 'センタリング基準外'],
  ['sealed', '未開封'], ['opened', '未開封以外'],
  ['market-none', '相場が未取得'], ['market-error', '相場を取得できなかったカード'], ['market-check', '相場が要確認'],
];
const SORTS = [
  ['added-desc', '登録が新しい順'], ['added-asc', '登録が古い順'], ['purchase-desc', '購入日が新しい順'], ['purchase-asc', '購入日が古い順'],
  ['market-desc', '相場が高い順'], ['market-asc', '相場が低い順'], ['price-desc', '購入価格が高い順'], ['price-asc', '購入価格が低い順'], ['year-desc', '発売年が新しい順'], ['year-asc', '発売年が古い順'], ['cond', '状態が良い順'], ['name', '名前順'], ['number', 'セット・番号順'],
];
const numOf = (c) => P.parseCardNumber(c.number)?.n ?? 9e9;

function filteredCards() {
  const f = state.filters;
  let list = live('owned');
  if (f.q) {
    // 空白区切りの AND 検索
    const words = f.q.toLowerCase().split(/\s+/).filter(Boolean);
    list = list.filter((c) => {
      const text = [yearOf(c) ? `${yearOf(c)}年` : '', c.name, c.rawTitle, c.setName, c.setCode, c.number, c.rarity, c.memo, c.grade, c.shop, c.condition, c.sealed ? '未開封' : '', (c.tags || []).join(' ')].join(' ').toLowerCase();
      return words.every((w) => text.includes(w));
    });
  }
  if (f.rarity) list = list.filter((c) => c.rarity === f.rarity);
  if (f.grade) list = list.filter((c) => (f.grade === 'graded' ? c.grade && c.grade !== '未鑑定' : (c.grade || '未鑑定') === f.grade));
  if (f.tag) list = list.filter((c) => (c.tags || []).includes(f.tag));
  if (f.itype) list = list.filter((c) => (f.itype === 'box' ? isBox(c) : !isBox(c)));
  if (f.year) list = list.filter((c) => (f.year === 'none' ? !yearOf(c) : String(yearOf(c)) === f.year));
  if (f.cond) {
    list = list.filter((c) => {
      const cond = condOf(c);
      if (f.cond === 'unrated') return !cond.overall;
      if (f.cond === 'issues') return activeDefects(cond).length > 0;
      if (f.cond === 'crease') return ['crease', 'dent'].some((k) => isDefect(cond.defects[k]));
      if (f.cond === 'unchecked-items') return uncheckedDefects(cond).length > 0;
      if (f.cond === 'sealed') return !!c.sealed;
      if (f.cond === 'market-none') return !c.market;
      if (f.cond === 'market-error') return !!marketError(c);
      if (f.cond === 'market-check') return !!marketCheck(c);
      if (f.cond === 'opened') return !c.sealed;
      if (f.cond === 'center-ng') return ['front', 'back'].some((k) => centeringOf(cond.centering[k], k)?.ok === false);
      return cond.overall === f.cond;
    });
  }
  // 比較用の値は先に1回だけ計算しておく（1000件でも並び替えが重くならないように）
  const rank = new Map(list.map((c) => [c.id, 'SABCD'.indexOf(condOf(c).overall) + 1 || 9]));
  const by = {
    'added-desc': (a, b) => String(b.createdAt).localeCompare(String(a.createdAt)),
    'added-asc': (a, b) => String(a.createdAt).localeCompare(String(b.createdAt)),
    'purchase-desc': (a, b) => String(b.purchaseDate || '').localeCompare(String(a.purchaseDate || '')),
    'purchase-asc': (a, b) => String(a.purchaseDate || '9999').localeCompare(String(b.purchaseDate || '9999')),
    'price-desc': (a, b) => num(b.purchasePrice) - num(a.purchasePrice),
    'price-asc': (a, b) => num(a.purchasePrice) - num(b.purchasePrice),
    // 発売年が分からないものは最後
    'year-desc': (a, b) => (yearOf(b) ?? -1) - (yearOf(a) ?? -1),
    'year-asc': (a, b) => (yearOf(a) ?? 9999) - (yearOf(b) ?? 9999),
    // 相場未取得は常に最後
    'market-desc': (a, b) => (marketUnit(b) ?? -1) - (marketUnit(a) ?? -1),
    'market-asc': (a, b) => (marketUnit(a) ?? 9e12) - (marketUnit(b) ?? 9e12),
    cond: (a, b) => rank.get(a.id) - rank.get(b.id),
    name: (a, b) => title(a).localeCompare(title(b), 'ja'),
    number: (a, b) => setKey(a).localeCompare(setKey(b)) || numOf(a) - numOf(b),
  };
  return list.sort(by[f.sort] || by['added-desc']);
}

const opt = (value, label, cur) => `<option value="${esc(value)}"${value === cur ? ' selected' : ''}>${esc(label)}</option>`;

function activeFilterChips() {
  const f = state.filters;
  const chips = [];
  if (f.rarity) chips.push(['rarity', `レアリティ: ${f.rarity}`]);
  if (f.grade) chips.push(['grade', `鑑定: ${f.grade === 'graded' ? '鑑定済み' : f.grade}`]);
  if (f.cond) chips.push(['cond', `状態: ${new Map(COND_FILTERS).get(f.cond) || f.cond}`]);
  if (f.tag) chips.push(['tag', `#${f.tag}`]);
  if (f.itype) chips.push(['itype', f.itype === 'box' ? '未開封BOX・パック' : 'カード']);
  if (f.year) chips.push(['year', f.year === 'none' ? '発売年: 不明' : `発売年: ${f.year}年`]);
  return chips;
}

function viewCollection() {
  const f = state.filters;
  const owned = live('owned');
  const rarities = [...new Set(owned.map((c) => c.rarity).filter(Boolean))].sort();
  const tags = [...new Set(owned.flatMap((c) => c.tags || []))].sort();
  const grades = [...new Set(owned.map((c) => c.grade || '未鑑定'))].sort();
  const seg = (action, key, cur, items) => items.map(([v, l]) => `<button class="${cur === v ? 'on' : ''}" data-action="${action}" data-${key}="${v}" aria-pressed="${cur === v}">${l}</button>`).join('');
  return `
    <div class="col-toolbar">
      <div class="tb-row">
        <input type="search" id="col-search" class="grow" placeholder="検索（名前・番号・タグ）" value="${esc(f.q)}" data-filter="q" aria-label="検索（/ キーでも移動）">
        <div class="seg" role="group" aria-label="種類">${seg('itype', 'itype', f.itype || '', [['', 'すべて'], ['card', 'カード'], ['box', 'BOX']])}</div>
        <div class="seg" role="group" aria-label="表示形式">${seg('layout', 'layout', f.layout, [['grid', 'グリッド'], ['list', 'リスト']])}</div>
        ${f.layout === 'grid' ? `<div class="seg" role="group" aria-label="カードの大きさ">${seg('density', 'density', f.density, [['l', '大'], ['m', '中'], ['s', '小']])}</div>` : ''}
        <select data-filter="sort" aria-label="並び替え">${SORTS.map(([v, l]) => opt(v, l, f.sort)).join('')}</select>
        <button class="btn${state.filtersOpen ? ' on' : ''}" data-action="toggle-filters" aria-expanded="${state.filtersOpen}" aria-controls="filter-panel">絞り込み</button>
        <button class="btn${state.selectMode ? ' on' : ''}" data-action="toggle-select">${state.selectMode ? '選択を終了' : '選択'}</button>
        <button class="btn primary" data-action="new-card">＋ 追加</button>
      </div>
      <div class="filter-panel" id="filter-panel"${state.filtersOpen ? '' : ' hidden'}>
        <select data-filter="rarity" aria-label="レアリティ">${opt('', 'レアリティ: すべて', f.rarity)}${rarities.map((r) => opt(r, r, f.rarity)).join('')}</select>
        <select data-filter="grade" aria-label="鑑定">${opt('', '鑑定: すべて', f.grade)}${opt('graded', '鑑定済みすべて', f.grade)}${grades.map((g) => opt(g, g, f.grade)).join('')}</select>
        <select data-filter="cond" aria-label="状態">${opt('', '状態: すべて', f.cond)}${COND_FILTERS.map(([k, l]) => opt(k, l, f.cond)).join('')}</select>
        <select data-filter="year" aria-label="発売年">${opt('', '発売年: すべて', f.year)}${[...new Set(owned.map(yearOf).filter(Boolean))].sort((a, b) => b - a).map((y) => opt(String(y), `${y}年`, f.year)).join('')}${opt('none', '発売年: 不明', f.year)}</select>
        <select data-filter="itype" aria-label="種類">${opt('', '種類: すべて', f.itype)}${opt('card', 'カード', f.itype)}${opt('box', '未開封BOX・パック', f.itype)}</select>
        <select data-filter="tag" aria-label="タグ" ${tags.length ? '' : 'disabled'}>${opt('', tags.length ? 'タグ: すべて' : 'タグなし', f.tag)}${tags.map((t) => opt(t, `#${t}`, f.tag)).join('')}</select>
      </div>
      <div id="chips" class="chips-row"></div>
    </div>
    <div id="results"></div>
    <div id="bulk-bar"></div>`;
}

let moreObserver = null;

function renderResults({ keep = false } = {}) {
  const el = $('#results');
  if (!el) return;
  const list = filteredCards();
  state.resultIds = list.map((c) => c.id);
  if (!keep) state.visible = PAGE;

  // 絞り込み条件のチップ
  const chips = activeFilterChips();
  $('#chips').innerHTML = chips.map(([k, l]) => `<button class="fchip" data-action="remove-filter" data-key="${k}" aria-label="${esc(l)} を解除">${esc(l)}<span aria-hidden="true">×</span></button>`).join('')
    + (chips.length > 1 ? '<button class="link small" data-action="clear-filters">すべて解除</button>' : '');
  const fb = $('[data-action="toggle-filters"]');
  if (fb) fb.innerHTML = `絞り込み${chips.length ? `<span class="count">${chips.length}</span>` : ''}`;

  const boxQty = sum(list.filter(isBox), qty);
  const unknownYears = state.filters.year === 'none' ? list.filter((c) => !yearOf(c)).length : 0;
  const yearHint = unknownYears ? `<div class="notice small">発売年が不明なカードが ${unknownYears}件あります。カードラッシュで照合して、型番から発売年を調べます（プロモは型番から年が決まらないため不明のまま残ります）。
    <button class="btn small" data-action="year-lookup">発売年が不明な ${unknownYears}件を調べる</button></div>` : '';
  const summary = yearHint + `<p class="muted small result-sum">${list.length}種類 / ${[sum(list, qty) - boxQty ? `${sum(list, qty) - boxQty}枚` : '', boxQty ? `BOX等 ${boxQty}個` : ''].filter(Boolean).join('・') || '0枚'} ・ 購入額 ${yen(sum(list, cardCost))}${list.some((c) => marketUnit(c) !== null) ? ` ・ 相場 ${yen(sum(list, marketValue))}（売却概算 ${yen(sum(list, sellValue))}）` : ''}</p>`;
  moreObserver?.disconnect();
  if (!list.length) {
    el.innerHTML = live('owned').length
      ? emptyState('条件に一致するカードがありません。', '<button class="btn" data-action="clear-filters">絞り込みと検索を解除</button>')
      : emptyState('まだカードがありません。', '<button class="btn primary" data-action="new-card">＋ カードを追加</button><button class="btn" data-action="nav" data-view="import">取り込む</button>');
    renderBulkBar();
    return;
  }
  const f = state.filters;
  if (f.layout === 'list') {
    const sortTh = (label, keys, cls = '') => {
      const on = keys.includes(f.sort);
      const arrow = on ? (f.sort.endsWith('-asc') || ['name', 'number', 'cond'].includes(f.sort) ? ' ▲' : ' ▼') : '';
      return `<th class="${cls}"><button class="th-sort${on ? ' on' : ''}" data-action="sort-by" data-sorts="${keys.join(',')}">${label}${arrow}</button></th>`;
    };
    el.innerHTML = summary + `<div class="table-wrap"><table class="table">
      <thead><tr>${state.selectMode ? '<th></th>' : ''}<th></th>${sortTh('カード', ['name'])}${sortTh('セット / 番号', ['number'])}<th>鑑定</th>
        ${sortTh('状態', ['cond'])}<th>欠陥</th><th class="r">枚数</th>${sortTh('購入価格', ['price-desc', 'price-asc'], 'r')}${sortTh('相場', ['market-desc', 'market-asc'], 'r')}<th class="r">売却概算</th>${sortTh('購入日', ['purchase-desc', 'purchase-asc'])}</tr></thead>
      <tbody id="rows"></tbody></table></div><div id="more" class="more" aria-live="polite"></div>`;
  } else {
    el.innerHTML = summary + `<div id="rows" class="grid d-${esc(f.density)}"></div><div id="more" class="more" aria-live="polite"></div>`;
  }
  state.rendered = 0;
  appendRows(list, state.visible);
  watchMore(list);
  renderBulkBar();
}

function rowHtml(c) {
  const img = thumbOf(c);
  const cond = condOf(c);
  const sel = state.selected.has(c.id);
  return `<tr class="${sel ? 'sel' : ''}" data-action="open-card" data-id="${c.id}" tabindex="0">
    ${state.selectMode ? `<td><span class="tick" aria-hidden="true"></span></td>` : ''}
    <td><span class="thumb">${img ? `<img src="${esc(img)}" loading="lazy" decoding="async" referrerpolicy="no-referrer" alt="">` : ''}</span></td>
    <td><strong>${esc(title(c))}</strong>${isBox(c) ? ' <span class="badge sealed-inline">BOX</span>' : ''}<br><span class="muted small">${esc(c.rarity)}</span></td>
    <td class="small">${esc([c.setCode, c.setName].filter(Boolean).join(' '))}<br>${esc([c.number, yearOf(c) && `${yearOf(c)}年`].filter(Boolean).join(' ・ '))}</td>
    <td>${esc(c.grade !== '未鑑定' ? c.grade : '')}${c.sealed ? ' <span class="badge sealed-inline">未開封</span>' : ''}</td>
    <td>${cond.overall ? `<span class="badge rating r-${esc(cond.overall)}">${esc(cond.overall)}</span>` : '<span class="muted small">未評価</span>'}</td>
    <td class="small">${esc(activeDefects(cond).map(([k, l]) => `${l}(${SEVERITY_LABEL[cond.defects[k]]})`).join('、'))}</td>
    <td class="r">${qty(c)}</td><td class="r">${yen(c.purchasePrice || null)}</td>
    <td class="r num">${marketUnit(c) !== null ? `<span class="cell-amt">${yen(marketUnit(c))}</span>${gainHtml(c)}` : marketError(c) ? '<small class="muted">取得不可</small>' : ''}</td>
    <td class="r">${sellUnit(c) !== null ? yen(sellUnit(c)) : ''}</td>
    <td class="small">${esc(c.purchaseDate || '')}</td></tr>`;
}

// list の [描画済み, upto) を末尾に追加する
function appendRows(list, upto) {
  const rows = $('#rows');
  if (!rows) return;
  const from = state.rendered;
  const to = Math.min(upto, list.length);
  if (to > from) {
    const isList = state.filters.layout === 'list';
    let html = '';
    for (let i = from; i < to; i++) {
      const c = list[i];
      html += isList ? rowHtml(c) : tileHtml(c);
    }
    rows.insertAdjacentHTML('beforeend', html);
    state.rendered = to;
  }
  const more = $('#more');
  if (more) more.textContent = state.rendered < list.length ? `${state.rendered} / ${list.length} 件を表示中（スクロールで続きを表示）` : '';
}

// 一覧の末尾が見えたら続きを描画する
function watchMore(list) {
  const more = $('#more');
  if (!more || state.rendered >= list.length || !('IntersectionObserver' in window)) return;
  const near = () => more.getBoundingClientRect().top < window.innerHeight + 800;
  moreObserver = new IntersectionObserver((entries) => {
    if (!entries.some((e) => e.isIntersecting)) return;
    // 追加しても末尾が画面付近に残る場合は続けて追加
    do {
      state.visible = state.rendered + PAGE;
      appendRows(list, state.visible);
    } while (state.rendered < list.length && near());
    if (state.rendered >= list.length) moreObserver.disconnect();
  }, { rootMargin: '800px 0px' });
  moreObserver.observe(more);
}

// ---------- 複数選択・一括操作 ----------

function renderBulkBar() {
  const el = $('#bulk-bar');
  if (!el) return;
  if (!state.selectMode) { el.innerHTML = ''; return; }
  const n = state.selected.size;
  el.innerHTML = `<div class="bulk" role="region" aria-label="一括操作">
    <strong>${n}件選択中</strong>
    <button class="btn small ghost" data-action="select-all">表示中の${state.resultIds.length}件をすべて選択</button>
    ${n ? '<button class="btn small ghost" data-action="select-none">選択解除</button>' : ''}
    <span class="spacer"></span>
    <button class="btn small" data-action="year-selected" ${n ? '' : 'disabled'} title="発売年が不明なカードをカードラッシュで照合して型番から発売年を調べる">📅 発売年を調べる</button>
    <button class="btn small" data-action="market-selected" ${n ? '' : 'disabled'} title="選択したカードの相場をカードラッシュの販売価格から取得">💴 相場を更新</button>
    <button class="btn small" data-action="cr-walk" ${n ? '' : 'disabled'} title="選択したカードを1枚ずつカードラッシュで照合">🔎 カードラッシュで照合</button>
    <button class="btn small" data-action="bulk-edit" ${n ? '' : 'disabled'}>一括編集</button>
    <button class="btn small danger" data-action="bulk-delete" ${n ? '' : 'disabled'}>削除</button>
  </div>`;
}

function toggleSelected(el) {
  const id = el.dataset.id;
  if (state.selected.has(id)) state.selected.delete(id); else state.selected.add(id);
  const on = state.selected.has(id);
  el.classList.toggle('sel', on);
  if (el.tagName === 'BUTTON') el.setAttribute('aria-pressed', String(on));
  renderBulkBar();
}

function openBulk() {
  const n = state.selected.size;
  $('#bulk-form').innerHTML = `
    <header class="dlg-head"><h2>${n}件を一括編集</h2>
      <button type="button" class="icon-btn" data-action="close-bulk" aria-label="閉じる">×</button></header>
    <div class="dlg-body">
      <p class="muted small">入力した項目だけを書き換えます。空欄・「変更しない」の項目はそのままです。</p>
      <div class="grid2">
        <label class="fld"><span>区分</span><select name="status">${opt('', '変更しない', '')}${opt('owned', '所持', '')}${opt('wish', 'ほしいもの', '')}</select></label>
        <label class="fld"><span>状態の総合評価</span><select name="overall">${opt('', '変更しない', '')}${opt('-', '未評価に戻す', '')}${COND_RATINGS.map(([k, l]) => opt(k, l, '')).join('')}</select></label>
        ${fld('点検日', 'inspectedAt', '', 'date')}
        <label class="fld"><span>未開封</span><select name="sealed">${opt('', '変更しない', '')}${opt('yes', '未開封にする', '')}${opt('no', '未開封を外す', '')}</select></label>
        <label class="fld"><span>欠陥の項目</span><select name="defects">${opt('', '変更しない', '')}${opt('unchecked-to-none', '未確認の項目を「なし」にする', '')}${opt('all-unchecked', 'すべて「未確認」に戻す', '')}</select></label>
        ${fld('セットコード', 'setCode', '', 'text')}
        ${fld('セット名', 'setName', '', 'text')}
        ${fld('鑑定', 'grade', '', 'text', 'list="dl-grade"')}
        ${fld('購入先', 'shop', '', 'text', 'list="dl-shop"')}
        ${fld('購入日', 'purchaseDate', '', 'date')}
        ${fld('タグを追加（カンマ区切り）', 'addTags', '', 'text')}
        ${fld('タグを外す（カンマ区切り）', 'removeTags', '', 'text')}
      </div>
    </div>
    <footer class="dlg-foot"><span class="spacer"></span>
      <button type="button" class="btn ghost" data-action="close-bulk">キャンセル</button>
      <button type="submit" class="btn primary">${n}件に適用</button></footer>`;
  $('#bulk-dialog').showModal();
}

async function applyBulk() {
  const fd = new FormData($('#bulk-form'));
  const v = (k) => String(fd.get(k) ?? '').trim();
  const byId = new Map(state.cards.map((c) => [c.id, c]));
  const add = splitList(v('addTags'));
  const rm = new Set(splitList(v('removeTags')));
  const changed = [];
  for (const id of state.selected) {
    const c0 = byId.get(id);
    if (!c0 || c0.deleted) continue;
    const c = structuredClone(c0);
    c.cond = condOf(c);
    if (v('status')) c.status = v('status');
    for (const k of ['setCode', 'setName', 'grade', 'shop', 'purchaseDate']) if (v(k)) c[k] = v(k);
    if (v('overall')) c.cond.overall = v('overall') === '-' ? '' : v('overall');
    if (v('inspectedAt')) c.cond.inspectedAt = v('inspectedAt');
    if (v('sealed')) c.sealed = v('sealed') === 'yes';
    if (v('defects') === 'unchecked-to-none') DEFECTS.forEach(([k]) => { if (c.cond.defects[k] === 'unchecked') c.cond.defects[k] = 'none'; });
    if (v('defects') === 'all-unchecked') { DEFECTS.forEach(([k]) => { c.cond.defects[k] = 'unchecked'; }); c.cond.whiteMarks = { front: [], back: [] }; }
    if (add.length || rm.size) c.tags = [...new Set([...(c.tags || []), ...add])].filter((t) => !rm.has(t));
    changed.push(c);
  }
  await saveCards(changed);
  $('#bulk-dialog').close();
  toast(`${changed.length}件を更新しました`, 'ok');
  refreshView();
}

// ---------- 鑑定候補（美品と PSA10 の価格差） ----------

const GRADING_SORTS = [['ratio', '倍率が大きい順'], ['diff', '差額が大きい順']];
// 差額が鑑定費用を上回る（元が取れる）か
const pays = (sp) => sp.diff > num(state.settings.gradeFee);

function sortSpread(rows) {
  const by = state.grading.sort === 'diff' ? (a, b) => b.sp.diff - a.sp.diff : (a, b) => b.sp.ratio - a.sp.ratio;
  return rows.sort(by);
}

// 価格差の1行（手持ち・検索結果で共通）
function spreadCells(sp) {
  const fee = num(state.settings.gradeFee);
  const net = sp.diff - fee;
  return `<td class="r num"><a href="${esc(sp.urlNormal)}" target="_blank" rel="noopener">${yen(sp.normal)}</a></td>
    <td class="r num"><a href="${esc(sp.urlPsa10)}" target="_blank" rel="noopener">${yen(sp.psa10)}</a></td>
    <td class="r num"><strong class="${sp.ratio >= 2 ? 'up' : ''}">×${sp.ratio.toFixed(2)}</strong></td>
    <td class="r num">${yen(sp.diff)}</td>
    <td class="r num"><span class="${net >= 0 ? 'up' : 'down'}">${net >= 0 ? '+' : ''}${yen(net)}</span></td>`;
}

const SPREAD_HEAD = '<th class="r">美品</th><th class="r">PSA10</th><th class="r">倍率</th><th class="r">差額</th><th class="r">鑑定費用差引</th>';

function viewGrading() {
  const g = state.grading;
  const owned = live('owned').filter((c) => !isBox(c));
  const target = owned.filter((c) => g.includeGraded || !MK.normGrade(c.grade));
  const allRows = target.map((c) => ({ c, sp: c.market?.quotes ? MK.spreadFromQuotes(c.market.quotes) : null })).filter((x) => x.sp);
  const lossCount = allRows.filter((x) => !pays(x.sp)).length;
  const rows = sortSpread(g.showLoss ? allRows : allRows.filter((x) => pays(x.sp)));
  const noMarket = target.filter((c) => !c.market?.quotes).length;
  const noSpread = target.length - allRows.length - noMarket;
  return `
    <div class="panel-head"><h1>鑑定候補</h1></div>
    <p class="muted small">カードラッシュの「美品（無印）」と「PSA10鑑定済」の販売価格を比べ、PSA 鑑定に出すと値上がりが大きいカードを探します。倍率 = PSA10 ÷ 美品、差額 = PSA10 − 美品、鑑定費用差引 = 差額 − 鑑定費用です。PSA10 が取れるとは限らないので、状態評価やセンタリングも合わせて判断してください。</p>
    <div class="toolbar">
      <label class="fld inline" style="margin:0"><span>並び順</span><select data-grading="sort">${GRADING_SORTS.map(([v, l]) => opt(v, l, g.sort)).join('')}</select></label>
      <label class="check small" style="margin:0"><input type="checkbox" data-grading="showLoss" ${g.showLoss ? 'checked' : ''}> 元が取れない（差額が鑑定費用以下の）カードも表示</label>
      <label class="fld inline" style="margin:0"><span>鑑定費用（1枚）</span><input type="number" min="0" step="100" data-setting="gradeFee" value="${esc(num(state.settings.gradeFee))}" style="width:110px"><span>円</span></label>
    </div>

    <section class="panel">
      <div class="panel-head"><h2>手持ちのカード</h2>
        <label class="check small" style="margin:0"><input type="checkbox" data-grading="includeGraded" ${g.includeGraded ? 'checked' : ''}> 鑑定済みのカードも含める</label></div>
      ${rows.length ? `<div class="table-wrap"><table class="table">
        <thead><tr><th></th><th>カード</th><th>状態</th>${SPREAD_HEAD}</tr></thead>
        <tbody>${rows.map(({ c, sp }) => {
          const img = thumbOf(c);
          const cond = condOf(c);
          const centOk = ['front', 'back'].map((k) => centeringOf(cond.centering[k], k)).filter(Boolean);
          return `<tr class="${pays(sp) ? '' : 'loss'}" data-action="open-card" data-id="${c.id}" tabindex="0">
            <td><span class="thumb">${img ? `<img src="${esc(img)}" loading="lazy" referrerpolicy="no-referrer" alt="">` : ''}</span></td>
            <td><strong>${esc(title(c))}</strong>${qty(c) > 1 ? ` <span class="muted small">×${qty(c)}</span>` : ''}<br><span class="muted small">${esc([c.rarity, c.setCode, c.number, MK.normGrade(c.grade)].filter(Boolean).join(' · '))}</span></td>
            <td class="small">${cond.overall ? `<span class="badge rating r-${esc(cond.overall)}">${esc(cond.overall)}</span>` : '<span class="muted">未評価</span>'}
              ${centOk.length ? `<br>${centOk.every((r) => r.ok) ? '<span class="up">センタリング目安内</span>' : '<span class="down">センタリング目安外</span>'}` : ''}</td>
            ${spreadCells(sp)}</tr>`;
        }).join('')}</tbody></table></div>`
        : emptyState(allRows.length ? '鑑定費用を差し引いて元が取れる手持ちのカードはありません。' : '美品と PSA10 の両方の価格が分かる手持ちのカードがありません。ホームの「相場を更新」で価格一覧を取得すると表示されます。')}
      ${lossCount && !g.showLoss ? `<p class="muted small">差額が鑑定費用（${yen(num(state.settings.gradeFee))}）以下で元が取れないカード ${lossCount}件は表示していません。</p>` : ''}
      ${noMarket || noSpread ? `<p class="muted small">${noMarket ? `相場が未取得のカード ${noMarket}件` : ''}${noMarket && noSpread ? '、' : ''}${noSpread ? `カードラッシュに美品か PSA10 の販売がないカード ${noSpread}件` : ''}は対象外です。</p>` : ''}
    </section>

    <section class="panel">
      <h2>カードラッシュで探す</h2>
      <form class="row" id="grading-form" style="margin-top:0">
        <input id="grading-q" class="grow" type="search" lang="ja" autocomplete="off" value="${esc(g.q)}" placeholder="キーワード（例: SAR、マリィ、ポケモンカード151）" aria-label="カードラッシュで検索">
        <button class="btn primary" type="submit">検索</button>
      </form>
      <p class="muted small">検索結果（1回で最大100件）を同じカードごとにまとめ、美品と PSA10 の両方が売られているカードを表示します。</p>
      <div id="grading-results"></div>
    </section>`;
}

function renderGradingSearch() {
  const el = $('#grading-results');
  if (!el) return;
  const g = state.grading;
  const allGroups = MK.spreadGroups(g.items).map((sp) => ({ sp }));
  const lossCount = allGroups.filter((x) => !pays(x.sp)).length;
  const groups = sortSpread(g.showLoss ? allGroups : allGroups.filter((x) => pays(x.sp)));
  el.innerHTML = `
    ${g.error ? `<div class="notice">${esc(g.error)}</div>` : ''}
    ${g.page ? `<p class="muted small">「${esc(g.q)}」の検索結果 ${g.items.length} / ${g.total}件から ${groups.length}種類${lossCount && !g.showLoss ? `（元が取れない ${lossCount}種類は非表示）` : ''}</p>` : ''}
    ${groups.length ? `<div class="table-wrap"><table class="table">
      <thead><tr><th></th><th>カード</th>${SPREAD_HEAD}</tr></thead>
      <tbody>${groups.map(({ sp }) => `<tr class="${pays(sp) ? '' : 'loss'}">
        <td><span class="thumb">${sp.thumb ? `<img src="${esc(sp.thumb)}" loading="lazy" referrerpolicy="no-referrer" alt="">` : ''}</span></td>
        <td><strong>${esc(sp.name)}</strong><br><span class="muted small">${esc([sp.rarity, sp.model, sp.number].filter(Boolean).join(' · '))}${sp.normalStock ? '' : ' ・ 美品は売切'}</span></td>
        ${spreadCells(sp)}</tr>`).join('')}</tbody></table></div>`
      : g.page && !g.loading ? `<p class="muted">${allGroups.length ? '鑑定費用を差し引いて元が取れるカードは見つかりませんでした。' : '美品と PSA10 の両方が売られているカードは見つかりませんでした。'}</p>` : ''}
    ${g.loading ? '<p class="muted small" aria-live="polite">検索中…</p>' : ''}
    ${g.page && g.items.length < g.total && !g.loading ? '<div class="row center"><button class="btn" data-action="grading-more">さらに100件読み込む</button></div>' : ''}`;
}

async function gradingSearch(page) {
  const g = state.grading;
  if (!g.q) return;
  g.loading = true;
  g.error = '';
  if (page === 1) { g.items = []; g.page = 0; }
  renderGradingSearch();
  try {
    const r = await CR.search(g.q, page);
    if (r.items.length && !('price' in r.items[0])) throw new Error('カードラッシュ連携の拡張機能が古いため価格を取得できません。chrome://extensions で拡張機能を更新してください');
    g.items = page === 1 ? r.items : [...g.items, ...r.items];
    g.total = r.total || g.items.length;
    g.page = page;
  } catch (e) {
    g.error = e.message;
  } finally {
    g.loading = false;
    renderGradingSearch();
  }
}

// ---------- ほしいもの ----------

// カード名＋番号でメルカリを検索するURL。カード名が未入力なら表示名で代用する
// 新しい順・販売中・匿名配送・送料込み（出品者負担）で絞り、価格は絞らない
// メルカリの商品状態は出品者の主観でばらつくため、状態でも絞らない
function mercariSearchUrl(c) {
  const keyword = [c.name || title(c), c.number].map((s) => String(s || '').trim()).filter(Boolean).join(' ');
  const params = new URLSearchParams({
    keyword, sort: 'created_time', order: 'desc', status: 'on_sale', shipping_method: 'ANONYMOUS', shipping_payer_id: '2',
  });
  return `https://jp.mercari.com/search?${params}`;
}

function viewWish() {
  const q = state.wishQ.toLowerCase();
  const list = live('wish').filter((c) => !q || `${c.name} ${c.rawTitle} ${c.setName} ${c.rarity}`.toLowerCase().includes(q))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return `
    <div class="toolbar">
      <input type="search" class="grow" placeholder="ほしいものを検索" value="${esc(state.wishQ)}" data-filter="wishQ" aria-label="検索">
      <button class="btn small" data-action="market-all" data-scope="wish">相場を更新</button>
      <button class="btn primary" data-action="new-card" data-status="wish">＋ ほしいものを追加</button>
    </div>
    ${list.length ? `<div class="wish-list">${list.map((c) => {
      const target = num(c.targetPrice);
      const mk = marketUnit(c);
      // 相場が予算以下なら買い時として強調する
      const hit = target > 0 && mk !== null && mk <= target;
      const img = thumbOf(c);
      return `<div class="wish-row">
        <button class="wish-main" data-action="open-card" data-id="${c.id}">
          <span class="thumb">${img ? `<img src="${esc(img)}" loading="lazy" referrerpolicy="no-referrer" alt="">` : ''}</span>
          <span class="wish-info"><strong>${esc(title(c))}</strong>
            <span class="muted small">${esc([c.rarity, c.setCode, c.number, c.grade !== '未鑑定' ? c.grade : '', c.wantRank ? `状態${c.wantRank}以上` : ''].filter(Boolean).join(' · '))}</span></span>
          <span class="wish-prices">
            <span title="相場（カードラッシュ販売価格）${marketError(c) ? ` ／ ${esc(marketError(c))}` : ''}"><span class="small muted">相場</span> ${yen(mk)}${hit ? ' <span class="badge ok">予算内</span>' : ''}</span>
            <span><span class="small muted">予算</span> ${yen(target || null)}</span>
          </span>
        </button>
        <a class="btn small" href="${esc(mercariSearchUrl(c))}" target="_blank" rel="noopener" title="メルカリでカード名・番号を検索（新しい順・販売中・匿名配送・送料込み）">メルカリ</a>
        <button class="btn small" data-action="got-wish" data-id="${c.id}">入手した</button>
      </div>`;
    }).join('')}</div>` : emptyState('ほしいカードを予算・希望の状態と一緒に登録できます。')}`;
}

// ---------- 取り込み ----------

function viewImport() {
  const s = state.settings;
  const ready = !!s.clientId;
  return `
    <section class="panel">
      <h2>Gmail の購入メールから取り込む</h2>
      <p class="muted small">${s.sources.filter((x) => x.enabled).map((x) => esc(x.label)).join(' / ')} の購入完了メールを解析し、商品名・金額・購入日を取り出します。
        キーワードで${esc(s.gameName)}以外を除外し、Gemini でカード名・レアリティ・型番を推定できます。</p>
      ${ready ? '' : '<div class="notice">先に <button class="link" data-action="nav" data-view="settings">設定</button> で Google OAuth クライアントID を登録してください。</div>'}
      <div class="row">
        <label class="fld inline"><span>この日以降</span><input type="date" id="scan-after" value="${esc(s.lastScanDate)}" ${DATE_ATTRS}></label>
        <button class="btn primary" data-action="scan-gmail" ${ready ? '' : 'disabled'}>${state.scanning ? 'スキャン中…' : 'Gmail をスキャン'}</button>
      </div>
      <p id="scan-progress" class="muted small" aria-live="polite"></p>
      <div id="scan-results"></div>
    </section>
    <section class="panel">
      <h2>CSV から取り込む</h2>
      <p class="muted small">スプレッドシート「ポケモンカード購入履歴」（購入日・商品名・金額・状態メモ・鑑定・予測名称・10年後予測・メールリンク）を CSV でダウンロードしたもの、またはこのアプリで書き出した CSV を読み込めます。メールリンクが同じ行は重複としてスキップします。</p>
      <label class="btn">CSV ファイルを選択<input type="file" accept=".csv,text/csv" data-change="import-csv" hidden></label>
    </section>`;
}

function renderScanResults() {
  const el = $('#scan-results');
  if (!el) return;
  const btn = $('[data-action="scan-gmail"]');
  if (btn) btn.textContent = state.scanning ? 'スキャン中…' : 'Gmail をスキャン';
  const all = state.candidates;
  if (!all.length) { el.innerHTML = ''; return; }
  const shown = state.showAllCandidates ? all : all.filter((c) => !['imported', 'excluded', 'nomatch', 'aiskip'].includes(c.status));
  const hidden = all.length - shown.length;
  const checked = all.filter((c) => c.checked).length;
  el.innerHTML = `
    <div class="toolbar">
      <label class="check"><input type="checkbox" data-change="check-all" ${shown.length && shown.every((c) => c.checked) ? 'checked' : ''}> すべて選択</label>
      <label class="check"><input type="checkbox" data-change="show-all" ${state.showAllCandidates ? 'checked' : ''}> 除外・取込済みも表示${hidden ? `（${hidden}件）` : ''}</label>
      <span class="spacer"></span>
      <button class="btn" data-action="ai-selected" ${checked ? '' : 'disabled'}>✨ 選択をAI判定</button>
      <button class="btn ghost" data-action="ignore-selected" ${checked ? '' : 'disabled'}>無視する</button>
      <button class="btn primary" data-action="add-selected" ${checked ? '' : 'disabled'}>選択した${checked}件を追加</button>
    </div>
    ${shown.length ? `<div class="cand-list">${shown.map((c) => {
      const i = all.indexOf(c);
      const [label, tone] = CAND_STATUS[c.status];
      const ai = c.cr ? `<div class="ai-line">🔎 ${esc(c.cr.name)}${c.cr.model ? ` [${esc(c.cr.model)}]` : ''}</div>`
        : c.ai ? `<div class="ai-line">✨ ${esc([c.ai.name, c.ai.rarity, [c.ai.setCode, c.ai.setName].filter(Boolean).join(' '), c.ai.number].filter(Boolean).join(' / '))}</div>` : '';
      return `<div class="cand${c.checked ? ' on' : ''}">
        <input type="checkbox" data-change="toggle-cand" data-idx="${i}" ${c.checked ? 'checked' : ''} ${c.status === 'imported' ? 'disabled' : ''} aria-label="選択">
        <span class="thumb">${c.cr?.thumb || c.imageUrl ? `<img src="${esc(c.cr?.thumb || c.imageUrl)}" loading="lazy" referrerpolicy="no-referrer" alt="">` : ''}</span>
        <div class="cand-info">
          <div class="cand-title">${esc(c.rawTitle)}</div>
          <div class="muted small">${esc(c.date)} ・ ${esc(c.shop)} ・ ${yen(c.price)} ・ <a href="${esc(c.mailLink)}" target="_blank" rel="noopener">メールを開く</a></div>
          ${ai}
        </div>
        <span class="badge ${tone}">${label}</span>
        <button class="btn small ghost" data-action="cr-cand" data-idx="${i}" title="カードラッシュで正式名と画像を選ぶ">🔎 照合</button>
        <button class="btn small ghost" data-action="ai-one" data-idx="${i}" ${c.aiBusy ? 'disabled' : ''}>${c.aiBusy ? '判定中…' : 'AI'}</button>
      </div>`;
    }).join('')}</div>` : '<p class="muted small">新しい候補はありません。</p>'}`;
}

// ---------- 設定 ----------

function fmtTime(iso) {
  return iso ? new Date(iso).toLocaleString('ja-JP', { dateStyle: 'short', timeStyle: 'short' }) : '未実施';
}

function viewSettings() {
  const s = state.settings;
  return `
    <h1>設定</h1>
    <section class="panel">
      <h2>バックアップ</h2>
      <p class="muted small">データはこの端末のブラウザ内（IndexedDB）に保存されます。機種変更やブラウザのデータ削除に備えて、Google ドライブかローカルファイルにバックアップしてください。</p>
      <h3>Google ドライブ</h3>
      <p class="small">マイドライブに <code>${G.BACKUP_FILE_NAME}</code> として保存します（最終: ${fmtTime(s.lastDriveBackup)}）。</p>
      <div class="row">
        <button class="btn primary" data-action="drive-save" ${s.clientId ? '' : 'disabled'}>ドライブに保存</button>
        <button class="btn" data-action="drive-restore" data-mode="merge" ${s.clientId ? '' : 'disabled'}>ドライブから取り込み（マージ）</button>
        <button class="btn ghost" data-action="drive-restore" data-mode="replace" ${s.clientId ? '' : 'disabled'}>ドライブで上書き復元</button>
      </div>
      <label class="check"><input type="checkbox" data-setting="autoDrive" ${s.autoDrive ? 'checked' : ''}> 変更後に自動でドライブへ保存（ログイン中のみ）</label>
      <h3>ローカル</h3>
      <p class="small">最終: ${fmtTime(s.lastLocalBackup)}</p>
      <div class="row">
        ${canPickFile ? `<button class="btn" data-action="pick-local-file">${state.localHandle ? `自動保存先: ${esc(state.localHandle.name)}（変更）` : '自動保存するファイルを指定'}</button>` : ''}
        <button class="btn" data-action="export-json">JSON を書き出す</button>
        <label class="btn">JSON を取り込む（マージ）<input type="file" accept=".json,application/json" data-change="import-json" data-mode="merge" hidden></label>
        <label class="btn ghost">JSON で上書き復元<input type="file" accept=".json,application/json" data-change="import-json" data-mode="replace" hidden></label>
        <button class="btn ghost" data-action="export-csv">CSV を書き出す</button>
      </div>
      ${canPickFile ? '<p class="muted small">「自動保存するファイル」を指定すると、変更のたびにそのファイルへ上書き保存します（PC版 Chrome / Edge）。OneDrive や Google ドライブの同期フォルダ内のファイルを指定すると二重の備えになります。</p>' : ''}
    </section>

    <section class="panel">
      <h2>Google 連携</h2>
      <label class="fld"><span>OAuth クライアントID</span>
        <input data-setting="clientId" value="${esc(s.clientId)}" placeholder="xxxxxxxx.apps.googleusercontent.com" autocomplete="off"></label>
      <p class="muted small">Google Cloud Console で「ウェブ アプリケーション」の OAuth クライアントを作成し、承認済みの JavaScript 生成元に <code>${esc(location.origin)}</code> を追加してください。Gmail API と Google Drive API の有効化も必要です（詳細は README）。</p>
    </section>

    <section class="panel">
      <h2>カードラッシュ連携</h2>
      <p class="muted small">カードの正式名・レアリティ・番号・型番と画像を<a href="https://www.cardrush-pokemon.jp/" target="_blank" rel="noopener">カードラッシュ</a>から取得します。カードラッシュは外部のサイトやサーバーから読み込めないため、PC版 Chrome に専用の拡張機能を入れて、そのブラウザで取得します（スマホでは使えません）。</p>
      <p id="cr-status" class="small" aria-live="polite">拡張機能を確認中…</p>
      <details class="small"><summary>拡張機能の入れ方</summary>
        <ol>
          <li><a href="https://github.com/snowpa/tcg-collection-app/archive/refs/heads/main.zip">リポジトリの ZIP</a> をダウンロードして展開する</li>
          <li>Chrome で <code>chrome://extensions</code> を開き、右上の「デベロッパー モード」をオンにする</li>
          <li>「パッケージ化されていない拡張機能を読み込む」で、展開したフォルダ内の <code>chrome-extension</code> フォルダを選ぶ</li>
          <li>このページを再読み込みして「接続テスト」</li>
        </ol></details>
      <div class="row">
        <button class="btn small" data-action="cr-test">接続テスト</button>
        <button class="btn small ghost" data-action="cr-open-site">カードラッシュを開く</button>
      </div>
    </section>

    <section class="panel">
      <h2>相場の計算</h2>
      <p class="muted small">鑑定品ではないカードは、総合評価に対応するカードラッシュの状態ランクの販売価格を使います（該当する商品がなければ別の状態の価格から換算）。</p>
      <div class="table-wrap"><table class="table psa-table"><thead><tr><th>総合評価</th><th class="r">使う販売価格</th></tr></thead>
        <tbody>${Object.entries(MK.RATING_RANK).map(([r, rk]) => `<tr><td>${r}</td><td class="r">${MK.RANK_LABEL[rk]}</td></tr>`).join('')}
          <tr><td>未評価</td><td class="r">欠陥なし→通常、軽微→状態A-、目立つ→状態B、重度・折れ/へこみ→状態C</td></tr></tbody></table></div>
      <p class="muted small">PSA 鑑定品の相場は、カードラッシュの PSA10 の販売価格に次の割合をかけて求めます（PSA10 の販売がない場合は同じグレードの販売価格、なければ鑑定品ではないカードと同じ計算）。</p>
      <div class="table-wrap"><table class="table psa-table"><thead><tr><th>グレード</th><th class="r">PSA10 を 100% としたときの目安</th></tr></thead>
        <tbody>${Object.keys(MK.PSA_RATIO).sort((a, b) => b - a).map((n) => {
          const [lo, hi] = MK.PSA_RATIO[n];
          const f = (r) => `${Math.round(r * 1000) / 10}%`;
          return `<tr><td>PSA ${n}</td><td class="r">${lo === hi ? f(lo) : `${f(lo)} 〜 ${f(hi)}`}（使用: ${f(MK.psaRatio(n, s.psaPos))}）</td></tr>`;
        }).join('')}</tbody></table></div>
      <label class="fld inline"><span>目安の幅のどこを使うか</span>
        <select data-setting="psaPos">${Object.entries(MK.PSA_POS_LABEL).map(([v, l]) => opt(v, l, s.psaPos)).join('')}</select></label>
      <p class="muted small">変更はすぐに相場へ反映されます（取り直しは不要です）。</p>
      <label class="check"><input type="checkbox" data-setting="autoMarket" ${s.autoMarket ? 'checked' : ''}> 週に1回、すべてのカードの相場を自動で取り直す</label>
      <p class="muted small">拡張機能を入れた PC版 Chrome でこのアプリを開いている間に取り直します。前回から7日以上たっていれば、開いたときに始まります。${esc(nextFullText())}</p>
      <label class="fld inline"><span>売却概算 = カードラッシュ売値（相場）の</span>
        <input type="number" min="1" max="100" step="1" data-setting="sellRate" value="${esc(sellPct())}" style="width:80px"><span>%</span></label>
    </section>

    <section class="panel">
      <h2>AI（Gemini）</h2>
      <div class="grid2">
        <label class="fld"><span>Gemini API キー</span><input type="password" data-setting="geminiKey" value="${esc(s.geminiKey)}" autocomplete="off"></label>
        <label class="fld"><span>モデル</span><input data-setting="geminiModel" value="${esc(s.geminiModel)}"></label>
        <label class="fld"><span>対象のカードゲーム</span><input data-setting="gameName" value="${esc(s.gameName)}"></label>
      </div>
      <label class="check"><input type="checkbox" data-setting="autoAi" ${s.autoAi ? 'checked' : ''}> スキャン後に候補を自動でAI判定する</label>
      <p class="muted small">API キーはこの端末のブラウザにだけ保存され、バックアップファイルには含まれません。</p>
    </section>

    <section class="panel">
      <h2>取り込みフィルタ</h2>
      <label class="check"><input type="checkbox" data-setting="keywordFilter" ${s.keywordFilter ? 'checked' : ''}> キーワードを含むメールだけを候補にする</label>
      <label class="fld"><span>対象キーワード（カンマ区切り）</span><textarea rows="2" data-setting="keywords">${esc(s.keywords)}</textarea></label>
      <label class="fld"><span>除外キーワード（カンマ区切り）</span><textarea rows="2" data-setting="excludeKeywords">${esc(s.excludeKeywords)}</textarea></label>
      <label class="fld inline"><span>1検索あたりの最大件数</span><input type="number" min="10" max="1000" data-setting="scanMax" value="${esc(s.scanMax)}"></label>
      <h3>検索するメール</h3>
      ${s.sources.map((src, i) => `<div class="src-row">
        <label class="check"><input type="checkbox" data-source="${i}" data-field="enabled" ${src.enabled ? 'checked' : ''}> ${esc(src.label)}</label>
        <input class="grow" data-source="${i}" data-field="query" value="${esc(src.query)}" aria-label="${esc(src.label)}の検索クエリ"></div>`).join('')}
      <button class="btn small ghost" data-action="reset-filters">初期値に戻す</button>
    </section>

    <section class="panel danger-zone">
      <h2>データ</h2>
      <p class="muted small">カード ${live().length}件 ・ 取込済みメール ${state.processed.size}件</p>
      <button class="btn danger" data-action="wipe">この端末のデータをすべて削除</button>
      <p class="muted small">アプリの版: ${esc(APP_VERSION)}</p>
    </section>`;
}

// ================= カード編集ダイアログ =================

const cardDlg = () => $('#card-dialog');
const cardForm = () => $('#card-form');

// 日付欄の上限を 9999 年にすると、Chrome は年を4桁として扱い、4桁入力したら月へ自動で移る
const DATE_ATTRS = 'min="1900-01-01" max="9999-12-31"';

function fld(label, name, value, type = 'text', extra = '') {
  return `<label class="fld"><span>${label}</span><input type="${type}" name="${name}" value="${esc(value)}" ${type === 'date' ? DATE_ATTRS : ''} ${extra}></label>`;
}

// navIds: 前へ/次へで移動できるカードの並び（一覧から開いたときは絞り込み結果）
async function openCard(id, preset = {}, navIds = null) {
  const base = id ? state.cards.find((c) => c.id === id) : newCard(preset);
  if (!base) return;
  const c = structuredClone(base);
  c.cond = condOf(c);
  state.editing = c;
  state.navIds = navIds || [];
  state.editPhotos = await loadPhotos(c.cond.photos);
  state.removedPhotos = new Set();
  cardForm().innerHTML = '';
  renderCardForm();
  // フォームから読み直した状態を基準にする（項目の補完や型の違いで「変更あり」と誤判定しないように）
  syncForm();
  state.editingOrig = JSON.stringify(state.editing);
  if (!cardDlg().open) cardDlg().showModal();
  // 順に照合中なら、開いたカードの検索をすぐ表示
  if (state.crWalk) openCrForEditing();
}

function editingChanged() {
  syncForm();
  return JSON.stringify(state.editing) !== state.editingOrig;
}

// 編集中のカードを保存する。保存したら true
async function commitEditing() {
  syncForm();
  const c = state.editing;
  if (!c.name) { toast('カード名を入力してください', 'error'); return false; }
  const isNew = !state.cards.some((x) => x.id === c.id && !x.deleted);
  // 同じセット・番号・名前・レアリティ・鑑定のカードが登録済みなら枚数をまとめるか確認
  if (isNew && c.status === 'owned' && isBox(c) && c.name) {
    const dup = live('owned').find((x) => isBox(x) && MK.normName(x.name) === MK.normName(c.name) && MK.norm(x.setCode) === MK.norm(c.setCode));
    if (dup && confirm(`同じ商品「${title(dup)}」が登録済みです。\n\nOK：登録済みの個数を +${qty(c)} する\nキャンセル：別に登録する`)) {
      const d = structuredClone(dup);
      d.quantity = qty(d) + qty(c);
      await saveCard(d);
      toast(`「${title(d)}」を ${d.quantity}個 にしました`, 'ok');
      return true;
    }
  }
  if (isNew && c.status === 'owned' && !isBox(c) && c.number) {
    // セット・番号だけだと、セット未入力同士や版違い（レアリティ違い）で別カードが一致してしまうため、カード名・レアリティも比べる
    const dup = live('owned').find((x) => !isBox(x) && setKey(x) === setKey(c) && MK.norm(x.number) === MK.norm(c.number)
      && MK.normName(x.name) === MK.normName(c.name) && MK.norm(x.rarity) === MK.norm(c.rarity)
      && (x.grade || '未鑑定') === (c.grade || '未鑑定') && !!x.sealed === !!c.sealed);
    if (dup && confirm(`同じカード「${title(dup)}」（${[dup.setCode, dup.number, dup.grade !== '未鑑定' ? dup.grade : ''].filter(Boolean).join(' ')}）が登録済みです。\n\nOK：登録済みのカードの枚数を +${qty(c)} する\nキャンセル：別のカードとして登録する`)) {
      const d = structuredClone(dup);
      d.quantity = qty(d) + qty(c);
      await saveCard(d);
      toast(`「${title(d)}」を ${d.quantity}枚 にしました`, 'ok');
      return true;
    }
  }
  // 編集中に裏で新しい相場が取得されていたら、それを引き継ぐ（古い相場で上書きしない）
  const cur = state.cards.find((x) => x.id === c.id && !x.deleted);
  if (cur?.market?.at && String(cur.market.at) > String(c.market?.at || '') && cur.market.sig === marketSig(c)) c.market = cur.market;
  // 状態写真: 追加分を保存し、外した分は削除の墓標にする
  const t = nowIso();
  const persisted = new Set(state.cards.find((x) => x.id === c.id)?.cond?.photos || []);
  const keep = new Set(c.cond.photos);
  const put = c.cond.photos.filter((id) => !persisted.has(id)).map((id) => ({ id, cardId: c.id, data: state.editPhotos[id], updatedAt: t }));
  const del = [...state.removedPhotos].filter((id) => persisted.has(id) && !keep.has(id)).map((id) => ({ id, deleted: true, updatedAt: t }));
  if (put.length || del.length) await db.putMany('photos', [...put, ...del]);
  await saveCard(c);
  state.editingOrig = JSON.stringify(c);
  // 相場（カードラッシュの価格一覧）は保存後に裏で取得する（保存の操作を待たせない）。ほしいものも対象
  if (c.name && marketNeedsFetch(c)) queueMarket(c.id);
  return true;
}

// 前後のカードへ移動（変更があれば保存するか確認）
async function goCard(delta) {
  const ids = state.navIds;
  const j = ids.indexOf(state.editing.id) + delta;
  if (j < 0 || j >= ids.length) return;
  if (editingChanged()) {
    if (!confirm('変更を保存して移動しますか？\n（キャンセルするとこのカードに留まります）')) return;
    if (!(await commitEditing())) return;
    refreshView();
  }
  await openCard(ids[j], {}, ids);
}

// ================= 相場（カードラッシュ販売価格） =================

const MARKET_FRESH_MS = 24 * 60 * 60 * 1000;

// 価格一覧の取得（取り直し）が必要か: 未取得・旧形式・カード自体の変更・24時間経過
const marketNeedsFetch = (c) => !c.market?.at || (!c.market.quotes && !c.market.error) || c.market.retry
  || c.market.sig !== marketSig(c) || Date.now() - new Date(c.market.at).getTime() > MARKET_FRESH_MS;
const verNum = (v) => String(v || '0').split('.').reduce((a, x) => a * 1000 + Number(x || 0), 0);

// 1枚分の価格一覧を取得する（検索語を順に試し、同じカードの状態別・鑑定別の商品を集める）
async function fetchMarket(c) {
  const target = {
    name: c.name, number: c.number, setCode: c.setCode, rarity: c.rarity, sealed: c.sealed,
    hint: [c.rawTitle, c.memo, c.condition].join(' '), // 1ED・ミラーなどの手がかり
    isBox: isBox(c), boxKind: isBox(c) ? c.boxKind || 'BOX' : '',
  };
  // どの検索語で何件見つかり、照合がどうなったかを残す（カード詳細の「取得の詳細」に表示）
  const log = [`条件: 種類=${isBox(c) ? `BOX(${target.boxKind})` : 'カード'} 名前=${c.name} 番号=${c.number || '-'} 型番=${c.setCode || '-'} レアリティ=${c.rarity || '-'} 未開封=${c.sealed ? 'はい' : 'いいえ'}`];
  const base = { sig: marketSig(c), at: nowIso(), log };
  target.log = log;
  if (!c.name) return { ...base, error: 'カード名がありません' };
  try { log.push(`拡張機能: v${await CR.ping()}`); } catch { /* ping は取得時にも確認される */ }
  let last = { error: '検索結果がありません' };
  // 未開封BOX・パックは商品名をそのまま使う（「ポケモンカード151」のような名前をノイズ除去で消さないため）
  const queries = isBox(c)
    ? CR.boxQueries(c.name)
    : CR.queryCandidates(c.name, c.number);
  for (const q of queries.slice(0, 3)) {
    const r = await CR.search(q);
    if (r.items.length && !('price' in r.items[0])) {
      throw new Error('カードラッシュ連携の拡張機能が古いため価格を取得できません。chrome://extensions で拡張機能を更新してください');
    }
    const m = MK.matchQuotes(target, r.items);
    log.push(`カードラッシュ「${q}」: ${r.items.length}件 → ${m.error || `一致 ${m.quotes.length}件`}`);
    if (!m.error) {
      // 同じカードは見つかったが、今の状態・鑑定に合う価格がない（鑑定品しか売っていない等）→ 晴れる屋2の価格も合わせる
      const test = MK.priceFromQuotes(m.quotes, { grade: c.grade, rating: ratingOf(c), psaPos: state.settings.psaPos });
      if (!test.error) return { ...base, quotes: m.quotes, ...(m.note ? { note: m.note } : {}), ...(m.model ? { model: m.model } : {}) };
      const h2more = await fetchHareruya2(target, queries[0]);
      return { ...base, quotes: [...m.quotes, ...(h2more.quotes || [])], ...(m.note ? { note: m.note } : {}), ...(m.model ? { model: m.model } : {}), ...(h2more.retry ? { retry: true } : {}) };
    }
    last = m;
    if (/特定できません/.test(m.error)) break; // より短い検索語では同名カードがさらに混ざる
  }
  // カードラッシュで見つからない → 晴れる屋2で1回だけ探す
  const h2 = await fetchHareruya2(target, queries[0]);
  if (h2.quotes) return { ...base, quotes: h2.quotes, source: 'hareruya2', ...(h2.note ? { note: h2.note } : {}), ...(h2.model ? { model: h2.model } : {}) };
  const boxHint = isBox(c) && /名前/.test(last.error) ? '。未開封BOX・パックは「🔎 カードラッシュから取得」で商品を選ぶと照合できます' : '';
  return { ...base, error: `${last.error}${h2.reason ? `。晴れる屋2: ${h2.reason}` : ''}${boxHint}`, ...(h2.retry ? { retry: true } : {}), ...(last.models?.length ? { models: last.models } : {}) };
}

// 晴れる屋2はアクセス制限が厳しいので、制限にかかったら5分間は問い合わせない
let h2PauseUntil = 0;
async function fetchHareruya2(target, q) {
  if (!q) return { reason: '' };
  if (Date.now() < h2PauseUntil) return { reason: 'アクセス制限中のため次回の更新で確認します', retry: true };
  if (verNum(await CR.ping()) < verNum('1.2.0')) return { reason: '拡張機能を v1.2.0 以上に更新すると探せます', retry: true };
  try {
    const r = await CR.h2Search(q);
    const m = MK.matchQuotes(target, r.items);
    target.log?.push(`晴れる屋2「${q}」: ${r.items.length}件 → ${m.error || `一致 ${m.quotes.length}件`}`);
    return m.error ? { reason: m.error } : m;
  } catch (e) {
    if (/アクセス制限/.test(e.message)) h2PauseUntil = Date.now() + 5 * 60 * 1000;
    return { reason: e.message, retry: true };
  }
}

// 取得した相場を最新のカードに反映する（取得中に編集・削除されていても、その内容を上書きしない）
async function applyMarket(id, market) {
  const latest = state.cards.find((x) => x.id === id && !x.deleted);
  if (!latest) return null;
  const old = latest.market;
  // アクセス制限などで一時的に取れなかっただけなら、前回の価格一覧を残して次回に取り直す
  if (market.error && market.retry && old?.quotes && old.sig === market.sig) return { card: latest, kept: true };
  const c = { ...latest, market };
  if (!c.setCode && market.model) {
    // 型番欄が空なら照合で分かった型番を入れる（発売年の判定にも使う）。
    // 取得中にカードを直していなければ、型番が入っただけで「カードが変わった」と扱われないよう照合条件も合わせる
    const unchanged = market.sig === marketSig(latest);
    c.setCode = market.model;
    if (unchanged) c.market = { ...market, sig: marketSig(c) };
  }
  await saveCard(c);
  return { card: c, kept: false };
}

async function updateMarket(cards, { force = false, onDone = null } = {}) {
  if (state.marketRun) { toast('相場を更新中です'); return null; }
  const v = await CR.ping();
  if (verNum(v) < verNum('1.1.0')) throw new Error(`カードラッシュ連携の拡張機能（v${v}）が古いため価格を取得できません。chrome://extensions で拡張機能を更新してください`);
  // 24時間以内に取得済みで、カード自体（名前・番号など）も変わっていないものは飛ばす。旧形式のデータは取り直す
  const todo = cards.filter((c) => force || marketNeedsFetch(c));
  if (!todo.length) { toast('すべて24時間以内に取得済みです（「すべて取り直す」で再取得できます）'); return null; }
  const run = { done: 0, total: todo.length, ok: 0, ng: 0, stop: false };
  state.marketRun = run;
  renderMarketStatus();
  try {
    for (const c0 of todo) {
      if (run.stop) break;
      const cur = state.cards.find((x) => x.id === c0.id && !x.deleted);
      // 1件ずつ保存（途中で止めても取得分は残る）
      const r = cur ? await applyMarket(cur.id, await fetchMarket(cur)) : null;
      run.done++;
      if (r) { if (r.kept || marketUnit(r.card) === null) run.ng++; else run.ok++; }
      renderMarketStatus();
      await sleep(300);
    }
    if (onDone) onDone(todo, run);
    else toast(`相場を更新しました（取得 ${run.ok}件${run.ng ? `・取得できず ${run.ng}件` : ''}${run.stop ? '・中止' : ''}）`, 'ok');
  } finally {
    state.marketRun = null;
    renderMarketStatus();
    // 自動の取り直しが入力中に終わっても、入力欄を描き直して消さない
    if (!(isTyping(document.activeElement) && $('#main').contains(document.activeElement))) refreshView();
  }
  return run;
}

// ---------- 週に1回、すべてのカードの相場を取り直す ----------
// 開始日時を記録し、それより前に取得したカードを対象にする。途中で閉じても、次に開いたときに残りから続ける

const FULL_DAYS = 7;
let fullStopped = false; // 「中止」したら、次にアプリを開くまで自動では再開しない

const fullDue = (cy) => !cy || dayMs(today()) - dayMs(localDay(cy.start)) >= FULL_DAYS * 86_400_000 - 3_600_000; // 夏時間のずれを許容

function nextFullText() {
  if (!state.settings.autoMarket) return '週1回の自動の取り直しはオフです。';
  const cy = state.marketCycle;
  if (fullDue(cy) || !cy.done) return '週1回の取り直しがまだ終わっていません（拡張機能を入れた PC版 Chrome で開くと行います）。';
  const d = new Date(cy.start);
  d.setDate(d.getDate() + FULL_DAYS);
  return `次回の自動の取り直しは ${d.toLocaleDateString('ja-JP')} 以降です。`;
}

async function runFullMarket({ restart = false } = {}) {
  const saveCycle = async (cy) => { state.marketCycle = cy; await db.put('meta', { key: 'marketCycle', ...cy }); };
  const work = async () => {
    // 別のタブで済んでいる場合があるので、保存済みの記録を見る
    const saved = await db.get('meta', 'marketCycle');
    if (saved) state.marketCycle = { start: saved.start, done: saved.done };
    if (!restart && !fullDue(state.marketCycle) && state.marketCycle.done) return;
    if (restart || fullDue(state.marketCycle)) await saveCycle({ start: nowIso(), done: false });
    const { start } = state.marketCycle;
    const rest = () => live().filter((c) => c.name && String(c.market?.at || '') < start);
    if (rest().length) {
      const run = await updateMarket(rest(), { force: true });
      if (run?.stop) fullStopped = true;
    }
    if (!rest().length) { await saveCycle({ start, done: true }); if (state.view === 'dashboard') refreshView(); }
  };
  // 複数のタブで同時に取り直さない
  if (!navigator.locks) return work();
  return navigator.locks.request('tcg-market-full', { ifAvailable: true }, (lock) => {
    if (lock) return work();
    if (restart) toast('別のタブで相場を取り直しています');
    return undefined;
  });
}

async function checkWeekly() {
  if (!state.settings.autoMarket || fullStopped || state.marketRun || marketWorking || !live().length) return;
  if (!fullDue(state.marketCycle) && state.marketCycle.done) return;
  try { await CR.ping(); } catch { return; } // 拡張機能がない環境（スマホなど）では何もしない
  await guard(runFullMarket)();
}

// 発売年が不明なカードをカードラッシュで照合し、商品の型番から発売年を調べる
async function lookupYears(cards) {
  const targets = cards.filter((c) => !c.deleted && !yearOf(c));
  if (!targets.length) { toast('発売年が不明なカードはありません'); return; }
  await updateMarket(targets, {
    force: true,
    onDone: (todo) => {
      const after = todo.map((c) => state.cards.find((x) => x.id === c.id) || c);
      const left = after.filter((c) => !yearOf(c));
      // 不明のまま残った理由の内訳
      const why = { プロモ: 0, '同じ名前のカードが複数あり特定できない（番号なし）': 0, 'カードラッシュで見つからない': 0, 'カードラッシュに型番がない': 0 };
      for (const c of left) {
        const err = c.market?.error || '';
        if (/-P$/i.test(c.setCode || c.market?.model || '') || /^promo$/i.test(c.rarity || '')) why['プロモ']++;
        else if (/特定できません/.test(err)) why['同じ名前のカードが複数あり特定できない（番号なし）']++;
        else if (err) why['カードラッシュで見つからない']++;
        else why['カードラッシュに型番がない']++;
      }
      const detail = Object.entries(why).filter(([, n]) => n).map(([k, n]) => `${k} ${n}件`).join('、');
      toast(`発売年が分かったカード ${after.length - left.length}件${left.length ? `・不明のまま ${left.length}件（${detail}）。番号のないカードは「🔎 カードラッシュで照合」で商品を選ぶと決まります` : ''}`, left.length ? 'info' : 'ok');
    },
  });
}

// ---------- 保存したカードの相場を裏で順番に取得する ----------
const marketQueue = [];
let marketWorking = false;

function queueMarket(id) {
  if (!marketQueue.includes(id)) marketQueue.push(id);
  renderMarketStatus();
  if (!marketWorking) processMarketQueue();
}

async function processMarketQueue() {
  marketWorking = true;
  try {
    // 拡張機能がない環境（スマホなど）では何もしない
    try { await CR.ping(); } catch (e) {
      if (!(e instanceof CR.NoExtensionError)) toast(`相場を取得できませんでした: ${e.message}`, 'error');
      marketQueue.length = 0;
      return;
    }
    while (marketQueue.length) {
      renderMarketStatus();
      const id = marketQueue[0];
      const c0 = state.cards.find((x) => x.id === id && !x.deleted);
      if (c0 && marketNeedsFetch(c0)) {
        try {
          const market = await fetchMarket(c0);
          const r = await applyMarket(id, market);
          if (r) onMarketFetched(id, r.card.market);
        } catch (e) {
          toast(`「${title(c0)}」の相場を取得できませんでした: ${e.message}`, 'error');
        }
      }
      marketQueue.shift();
    }
  } finally {
    marketWorking = false;
    renderMarketStatus();
  }
}

// 裏で取得した相場を画面に反映する（開いているカード詳細も含む）
function onMarketFetched(id, market) {
  if (cardDlg().open && state.editing?.id === id) {
    state.editing.market = market;
    // 相場の更新だけで「保存していない変更」と判定されないよう、基準にも反映する
    try {
      const orig = JSON.parse(state.editingOrig);
      orig.market = market;
      state.editingOrig = JSON.stringify(orig);
    } catch { /* 基準が壊れていても続行 */ }
    if ($('#market-sec')) $('#market-sec').outerHTML = marketSectionHtml(state.editing);
  }
  refreshView();
}

// 画面下の進捗表示（一括更新、または保存したカードの裏取得）
function renderMarketStatus() {
  const el = $('#market-status');
  const r = state.marketRun;
  if (!r && marketQueue.length) {
    el.hidden = false;
    el.innerHTML = `<span class="spinner" aria-hidden="true"></span><span>相場を取得中…${marketQueue.length > 1 ? `（残り ${marketQueue.length}件）` : ''}</span>`;
    return;
  }
  if (!r) { el.hidden = true; el.innerHTML = ''; return; }
  el.hidden = false;
  el.innerHTML = `<span>相場を取得中… ${r.done} / ${r.total}（取得 ${r.ok}・不可 ${r.ng}）</span>
    <span class="bar"><i style="width:${(r.done / r.total) * 100}%"></i></span>
    <button class="btn small ghost" data-action="market-stop">中止</button>`;
}

function marketSectionHtml(c) {
  const m = c.market;
  const stale = m && m.sig && m.sig !== marketSig(c);
  const r = marketResult(c);
  const err = marketError(c);
  return `
      <section class="sub" id="market-sec">
        <div class="panel-head"><h3>相場（販売価格ベース）</h3>
          <button type="button" class="btn small" data-action="market-one">${m ? '相場を取り直す' : '相場を取得'}</button></div>
        ${!m ? '<p class="muted small">未取得です。カードラッシュから状態別・鑑定別の販売価格を取得し、状態評価・鑑定・未開封に合わせて相場を計算します。</p>'
          : err ? `<p class="notice small">${m.error ? '取得できませんでした' : '相場を計算できません'}: ${esc(err)}</p>`
            : `<p><strong class="mk-price">${yen(r.price)}</strong>${qty(c) > 1 ? ` <span class="muted small">× ${qty(c)}枚 = ${yen(r.price * qty(c))}</span>` : ''}
                ${r.estimated ? ' <span class="badge warn">推定</span>' : ''}${marketCheck(c) ? ' <span class="badge warn">要確認</span>' : ''}</p>
               <p>売却概算 <strong>${yen(sellUnit(c))}</strong>${qty(c) > 1 ? ` <span class="muted small">× ${qty(c)}枚 = ${yen(sellValue(c))}</span>` : ''} <span class="muted small">（売値の${sellPct()}%）</span></p>
               ${marketCheck(c) ? `<p class="notice small">${esc(marketCheck(c))}。参照先の商品が手持ちのカードと同じか確認してください。違う場合は「🔎 カードラッシュから取得」で正しい商品を選び、相場を取り直してください。</p>` : ''}
               <p class="small">${esc(r.basis)}</p>
               <p class="muted small">参照: <a href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.listing)}</a>${m.quotes ? `（同じカードの販売 ${m.quotes.length}件から計算）` : ''}</p>`}
        ${state.history.has(c.id) ? `<h3>評価額の推移（1${isBox(c) ? '個' : '枚'}あたり）</h3>${historyHtml(cardSeries(c.id), '評価額', 180)}` : ''}
        ${m?.log?.length ? `<details class="small market-log"><summary>取得の詳細</summary><pre>${esc(m.log.join(String.fromCharCode(10)))}</pre></details>` : ''}
        ${m ? `<p class="muted small">取得 ${esc(new Date(m.at).toLocaleString('ja-JP', { dateStyle: 'short', timeStyle: 'short' }))}${stale ? ' ・ <strong>カード名・番号などが変わったため取り直してください</strong>' : m.quotes ? ' ・ 状態・鑑定を変えるとその場で再計算されます' : ' ・ <strong>古い形式のため取り直すと状態の変更に自動で追従します</strong>'}</p>` : ''}
      </section>`;
}

// ================= カードラッシュ検索ダイアログ =================

// カードにカードラッシュの商品情報を反映（画像は中継経由で取得して端末に保存）
async function applyCardrush(c, item) {
  const p = CR.parseItem(item);
  c.name = p.name || c.name;
  if (p.rarity) c.rarity = p.rarity;
  if (p.number) c.number = p.number;
  // 「未開封BOX」「その他」など型番でない値は型番欄に入れない
  if (MK.knownModel(p.setCode) && p.setCode.toLowerCase() !== String(c.setCode || '').toLowerCase()) {
    c.setCode = p.setCode;
    // セット名は登録済みのセットから補う（なければ空にしてセット型番でまとめる）
    c.setName = state.sets.find((m) => !m.deleted && String(m.code).toLowerCase() === p.setCode.toLowerCase())?.name || '';
  }
  if (p.sealed) c.sealed = true;
  if (p.sealedProduct) { c.itemType = 'box'; c.boxKind = p.sealedProduct.replace(/^未開封/, '') || 'BOX'; c.rarity = ''; c.number = ''; }
  // 遊々亭の商品はカードラッシュの商品IDとURLを上書きせず、商品ページのURLだけ別に持つ
  if (item.source === 'yuyutei') c.yuyuteiUrl = item.url;
  else { c.cardrushId = item.id; c.cardrushUrl = item.url; }
  c.imageUrl = item.image;
  try {
    c.imageData = await resizeImage(await CR.imageDataUrl(item.image), 800);
    c.thumb = await makeThumb(c.imageData);
  } catch (e) {
    // 画像だけ取れない場合は直リンク表示にする
    console.warn('画像の取得失敗', e);
    c.imageData = '';
    c.thumb = item.thumb || '';
  }
}

// 設定画面の拡張機能の状態表示
async function updateCrStatus() {
  const el = $('#cr-status');
  if (!el) return;
  try {
    const v = await CR.ping();
    el.innerHTML = `<span class="badge ok">接続済み</span> 拡張機能 v${esc(v)}`;
  } catch {
    el.innerHTML = '<span class="badge warn">未接続</span> 拡張機能が見つかりません。下の手順で PC版 Chrome に読み込んでください。';
  }
}

const SITE_NAME = { cr: 'カードラッシュ', yy: '遊々亭' };

// queries: 自動で順に試す検索語（見つかった時点で止める）
// site: 'cr'＝カードラッシュ、'yy'＝遊々亭
function openCrPicker({ queries = [], number = '', heading = '', site = 'cr', onPick }) {
  state.cr = { q: queries[0] || '', number, heading: heading || `${SITE_NAME[site]}から選ぶ`, site, onPick, items: [], total: 0, page: 0, loading: false, error: '', note: '' };
  renderCrPicker();
  if (!$('#cr-dialog').open) $('#cr-dialog').showModal();
  if (queries.length) guard(crSearch)(1, queries);
  else $('#cr-q')?.focus();
}

async function crSearch(page, fallbacks = null) {
  const cr = state.cr;
  cr.loading = true;
  cr.error = '';
  cr.note = '';
  if (page === 1) cr.items = [];
  renderCrPicker();
  try {
    const tries = fallbacks || [cr.q];
    let r = { items: [], total: 0 };
    if (cr.site === 'yy' && verNum(await CR.ping()) < verNum('1.3.0')) throw new Error('遊々亭を検索するには拡張機能を v1.3.0 以上に更新してください（chrome://extensions で再読み込み）');
    for (const q of tries) {
      cr.q = q;
      r = cr.site === 'yy' ? await CR.yySearch(q) : await CR.search(q, page);
      if (state.cr !== cr) return; // 途中で閉じた・検索し直した
      if (r.items.length) break;
    }
    if (fallbacks && cr.q !== tries[0] && r.items.length) cr.note = `「${tries[0]}」では見つからなかったため「${cr.q}」で検索しました。`;
    cr.items = page === 1 ? r.items : [...cr.items, ...r.items];
    cr.total = r.total || cr.items.length;
    cr.page = page;
  } catch (e) {
    cr.error = e.message;
  } finally {
    cr.loading = false;
    if (state.cr === cr) renderCrPicker();
  }
}

function renderCrPicker() {
  const cr = state.cr;
  if (!cr) return;
  // 番号が一致する商品を先頭に、状態ランク付き（中古）を後ろに
  const want = String(cr.number || '').replace(/\s/g, '');
  const scored = cr.items.map((item, i) => {
    const p = CR.parseItem(item);
    return { item, i, p, hit: !!want && p.number === want, used: !!p.condRank, sold: !!item.soldOut };
  }).sort((a, b) => (b.hit - a.hit) || (a.used - b.used) || (a.sold - b.sold) || (a.i - b.i));
  const walk = state.crWalk && cardDlg().open;
  $('#cr-body').innerHTML = `
    <header class="dlg-head"><h2>${esc(cr.heading)}</h2>
      <button type="button" class="icon-btn" data-action="cr-close" aria-label="閉じる">×</button></header>
    <div class="dlg-body">
      <form class="row" id="cr-form" style="margin-top:0">
        <input id="cr-q" class="grow" type="search" lang="ja" autocomplete="off" value="${esc(cr.q)}" placeholder="カード名（例: マリィ SR）" aria-label="${SITE_NAME[cr.site]}で検索">
        <button class="btn primary" type="submit">検索</button>
      </form>
      ${cr.note ? `<p class="small">${esc(cr.note)}</p>` : ''}
      ${want ? `<p class="muted small">番号「${esc(want)}」に一致する商品を先頭に表示しています。</p>` : ''}
      ${cr.error ? `<div class="notice">${esc(cr.error)}${/ボット確認/.test(cr.error) ? ' <button type="button" class="btn small" data-action="cr-open-site">カードラッシュを開く</button>' : ''}</div>` : ''}
      ${cr.items.length ? `<p class="muted small">${cr.total}件中 ${cr.items.length}件を表示</p>
        <div class="cr-grid">${scored.map(({ item, i, p, hit, used, sold }) => `
          <button type="button" class="cr-item${hit ? ' hit' : ''}" data-action="cr-pick" data-idx="${i}">
            <span class="cr-img"><img src="${esc(item.thumb)}" loading="lazy" referrerpolicy="no-referrer" alt=""></span>
            <span class="cr-name">${esc(p.name)}</span>
            <span class="cr-meta">${esc([p.rarity, p.number, p.setCode].filter(Boolean).join(' · '))}</span>
            <span class="cr-badges">${hit ? '<span class="badge ok">番号一致</span>' : ''}${used ? `<span class="badge warn">${esc(p.condRank)}</span>` : ''}${sold ? '<span class="badge">売切</span>' : ''}</span>
          </button>`).join('')}</div>
        ${cr.items.length < cr.total ? `<div class="row center"><button type="button" class="btn" data-action="cr-more" ${cr.loading ? 'disabled' : ''}>もっと見る</button></div>` : ''}`
      : cr.loading ? '' : cr.page ? `<p class="muted">見つかりませんでした。キーワードを短くしてみてください（例: カード名だけ）。</p>${cr.site === 'cr' ? '<div class="row center"><button type="button" class="btn small" data-action="cr-to-yy">遊々亭で探す</button></div>' : ''}` : ''}
      ${cr.loading ? '<p class="muted small" aria-live="polite">検索中…</p>' : ''}
    </div>
    <footer class="dlg-foot">
      <span class="muted small">画像・名称の出典: ${SITE_NAME[cr.site]}</span><span class="spacer"></span>
      ${walk ? '<button type="button" class="btn ghost" data-action="cr-walk-end">照合を終了</button><button type="button" class="btn" data-action="cr-skip">このカードを飛ばす</button>' : '<button type="button" class="btn ghost" data-action="cr-close">閉じる</button>'}
    </footer>`;
}

// 編集中のカードに対して検索を開く（site: 'cr'＝カードラッシュ、'yy'＝遊々亭）
function openCrForEditing(site = 'cr') {
  const c = state.editing;
  const pos = state.navIds.indexOf(c.id);
  openCrPicker({
    queries: isBox(c) ? CR.boxQueries(c.name || c.rawTitle) : CR.queryCandidates(c.name && c.name !== c.rawTitle ? c.name : c.rawTitle || c.name, c.number),
    number: c.number,
    site,
    heading: state.crWalk && pos >= 0 ? `${SITE_NAME[site]}で照合（${pos + 1} / ${state.navIds.length}）` : '',
    onPick: async (item) => {
      syncForm();
      await applyCardrush(state.editing, item);
      // 保存はフォームの値を読み直すので、先に反映後の内容でフォームを描き直す
      renderCardForm();
      if (state.crWalk) {
        // 照合中は保存して次のカードへ
        if (!(await commitEditing())) return;
        refreshView();
        if (pos >= 0 && pos < state.navIds.length - 1) await goCard(1);
        else { state.crWalk = false; renderCardForm(); toast('照合が終わりました', 'ok'); }
      } else {
        toast(`${item.source === 'yuyutei' ? '遊々亭' : 'カードラッシュ'}の情報を反映しました。内容を確認して保存してください`, 'ok');
      }
    },
  });
}

function closeCard() {
  if (editingChanged() && !confirm('保存していない変更があります。破棄して閉じますか？')) return;
  cardDlg().close();
}

function renderCardForm() {
  const c = state.editing;
  const isNew = !state.cards.some((x) => x.id === c.id && !x.deleted);
  const img = c.imageData || c.imageUrl;
  // 再描画してもスクロール位置を保つ
  const scroll = $('.dlg-body', cardForm())?.scrollTop || 0;
  const pos = state.navIds.indexOf(c.id);
  const nav = !isNew && pos >= 0 && state.navIds.length > 1
    ? `<div class="nav-pos">
        <button type="button" class="icon-btn" data-action="card-prev" ${pos <= 0 ? 'disabled' : ''} aria-label="前のカード（←キー）">‹</button>
        <span class="small muted">${pos + 1} / ${state.navIds.length}</span>
        <button type="button" class="icon-btn" data-action="card-next" ${pos >= state.navIds.length - 1 ? 'disabled' : ''} aria-label="次のカード（→キー）">›</button>
      </div>` : '';
  cardForm().innerHTML = `
    <header class="dlg-head">
      <h2>${isNew ? (c.status === 'wish' ? 'ほしいものを追加' : 'カードを追加') : esc(title(c))}</h2>
      ${nav}
      <button type="button" class="icon-btn" data-action="close-card" aria-label="閉じる">×</button>
    </header>
    <div class="dlg-body">
      <div class="card-edit">
        <div class="edit-img">
          <div class="img-box">${img ? `<img src="${esc(img)}" referrerpolicy="no-referrer" alt="">` : ''}<span class="ph">画像なし</span></div>
          <label class="btn small">画像を選択<input type="file" accept="image/*" data-change="pick-image" hidden></label>
          ${img ? '<button type="button" class="btn small ghost" data-action="clear-image">画像を外す</button>' : ''}
          <button type="button" class="btn small" data-action="cr-card">🔎 カードラッシュから取得</button>
          <button type="button" class="btn small" data-action="yy-card">🔎 遊々亭から取得</button>
          ${isBox(c) ? '' : '<button type="button" class="btn small ghost" data-action="ai-identify">✨ AIでカード判定</button>'}
          ${c.cardrushUrl ? `<a class="small" href="${esc(c.cardrushUrl)}" target="_blank" rel="noopener">カードラッシュで見る</a>` : ''}
          ${c.yuyuteiUrl ? `<a class="small" href="${esc(c.yuyuteiUrl)}" target="_blank" rel="noopener">遊々亭で見る</a>` : ''}
          ${c.mailLink ? `<a class="small" href="${esc(c.mailLink)}" target="_blank" rel="noopener">購入メールを開く</a>` : ''}
        </div>
        <div class="grid2">
          <label class="fld"><span>種類</span><select name="itemType">${opt('card', 'カード', c.itemType || 'card')}${opt('box', '未開封BOX・パック', c.itemType || 'card')}</select></label>
          <label class="fld"><span>区分</span><select name="status">${opt('owned', '所持', c.status)}${opt('wish', 'ほしいもの', c.status)}</select></label>
          ${fld(isBox(c) ? '商品名' : 'カード名', 'name', c.name, 'text', `required ${isBox(c) ? 'placeholder="例: ポケモンカード151 拡張パック BOX"' : ''}`)}
          ${isBox(c) ? '' : fld('レアリティ', 'rarity', c.rarity, 'text', 'list="dl-rarity"')}
          ${isBox(c) ? '' : fld('番号', 'number', c.number, 'text', 'placeholder="198/190"')}
          ${fld(isBox(c) ? '型番' : 'セットコード', 'setCode', c.setCode, 'text', `placeholder="${isBox(c) ? 'SV2a' : 'S4a'}"`)}
          ${fld('セット名', 'setName', c.setName, 'text', 'placeholder="シャイニースターV"')}
          ${fld('発売年', 'releaseYear', c.releaseYear, 'number', `min="1996" max="2100" step="1" placeholder="${autoYearOf(c) ? `${autoYearOf(c)}（シリーズから自動）` : '例: 2023'}"`)}
          ${isBox(c) ? '' : fld('鑑定', 'grade', c.grade, 'text', 'list="dl-grade"')}
          ${isBox(c) ? '' : `<label class="check fld-check"><input type="checkbox" name="sealed" ${c.sealed ? 'checked' : ''}> 未開封<span class="muted small">（透明パック入りのプロモなど）</span></label>`}
          ${isBox(c) ? `<label class="fld"><span>形態</span><select name="boxKind">${['BOX', 'パック', 'デッキ', 'その他'].map((k) => opt(k, k, c.boxKind || 'BOX')).join('')}</select></label>` : ''}
          ${fld(isBox(c) ? '個数' : '枚数', 'quantity', c.quantity, 'number', 'min="1" step="1"')}
          ${c.status === 'wish' ? `<label class="fld"><span>希望の状態</span><select name="wantRank">${opt('', '指定なし', c.wantRank || '')}${WANT_RANKS.map(([k, l]) => opt(k, `${l}以上`, c.wantRank || '')).join('')}</select></label>` : ''}
          ${c.status === 'wish' ? fld('予算（円・1枚）', 'targetPrice', c.targetPrice, 'number', 'min="0"') : fld(isBox(c) ? '購入価格（円・1個）' : '購入価格（円・1枚）', 'purchasePrice', c.purchasePrice, 'number', 'min="0"')}
          ${c.status === 'wish' ? '' : fld('購入日', 'purchaseDate', c.purchaseDate, 'date')}
          ${c.status === 'wish' ? '' : fld('購入先', 'shop', c.shop, 'text', 'list="dl-shop"')}
          ${fld('タグ（カンマ区切り）', 'tags', (c.tags || []).join(', '))}
          ${fld('画像URL', 'imageUrl', c.imageUrl, 'url')}
        </div>
      </div>
      ${shouldBeBox(c) ? '<div class="notice small">未開封BOX・パックの商品名のようです。<button type="button" class="btn small" data-action="to-box">未開封BOX・パックにする</button></div>' : ''}
      ${c.rawTitle ? `<p class="muted small">元の商品名: ${esc(c.rawTitle)}</p>` : ''}
      <label class="fld"><span>メモ</span><textarea name="memo" rows="2">${esc(c.memo)}</textarea></label>
      ${marketSectionHtml(c)}

      ${c.status === 'wish' ? '' : condSectionHtml(c)}
    </div>
    <footer class="dlg-foot">
      ${isNew ? '' : '<button type="button" class="btn danger ghost" data-action="delete-card">削除</button>'}
      <span class="spacer"></span>
      <button type="button" class="btn ghost" data-action="close-card">キャンセル</button>
      ${isNew ? '<button type="button" class="btn" data-action="save-continue" title="セット・購入先・購入日を引き継いで次の1枚を入力">保存して続けて追加</button>' : ''}
      ${!isNew && pos >= 0 && pos < state.navIds.length - 1 ? '<button type="button" class="btn" data-action="save-next">保存して次へ</button>' : ''}
      <button type="submit" class="btn primary">保存</button>
    </footer>`;
  const body = $('.dlg-body', cardForm());
  if (body) body.scrollTop = scroll;
}

// 状態チェック欄
function condSectionHtml(c) {
  const cond = c.cond;
  const chip = (name, value, label, cur, cls = '') => `<label class="chip ${cls}"><input type="radio" name="${name}" value="${value}" ${value === cur ? 'checked' : ''}><span>${label}</span></label>`;
  const centInputs = (side, label) => {
    const v = cond.centering[side];
    const inp = (k, ph) => `<input class="c-${k}" type="number" inputmode="decimal" min="0" step="0.05" name="cond.centering.${side}.${k}" value="${esc(v[k])}" placeholder="${ph}" aria-label="${label} ${ph}の枠幅" data-cent="${side}">`;
    return `<div class="cent-side">
      <div class="cent-box">${inp('t', '上')}${inp('l', '左')}<div class="c-card">${label}</div>${inp('r', '右')}${inp('b', '下')}</div>
      <div class="cent-result" id="cent-${side}">${centResultHtml(side, v)}</div></div>`;
  };
  return `
      <section class="sub cond">
        <div class="panel-head"><h3>状態チェック</h3>
          <div class="row" style="margin:0">
            <label class="fld inline" style="margin:0"><span>点検日</span><input type="date" name="cond.inspectedAt" value="${esc(cond.inspectedAt)}" ${DATE_ATTRS}></label>
            <button type="button" class="btn small ghost" data-action="cond-today">今日</button>
          </div></div>

        ${isBox(c) ? '<p class="muted small">未開封BOX・パックは、総合評価（外箱・シュリンクの状態など）とメモ・写真を記録します。</p>'
          : c.sealed ? '<p class="notice small">未開封のカードです。パック越しに確認できる範囲で状態を記録してください（見えない項目は「未確認」のままで構いません）。</p>' : ''}
        <h4>総合評価</h4>
        <div class="chips">${chip('cond.overall', '', '未評価', cond.overall)}${COND_RATINGS.map(([k, l]) => chip('cond.overall', k, l, cond.overall, `r-${k}`)).join('')}</div>
        ${fld('ひとこと', 'condition', c.condition, 'text', `list="dl-cond" placeholder="${isBox(c) ? '例: シュリンク付き・外箱に小傷' : '例: 美品・スリーブ保管'}"`)}
        ${isBox(c) ? '' : `
        <h4>センタリング</h4>
        <p class="muted small">表・裏それぞれ、上下左右の枠（ボーダー）の幅を入力すると比率を計算します。単位は mm でも定規の目盛りでも構いません。PSA10 の目安は 表 55:45・裏 75:25 以内です。</p>
        <div class="cent-grid">${centInputs('front', '表')}${centInputs('back', '裏')}</div>

        <div class="panel-head" style="margin:14px 0 6px"><h4 style="margin:0">欠陥</h4>
          ${uncheckedDefects(cond).length ? `<button type="button" class="btn small ghost" data-action="defects-none">未確認の${uncheckedDefects(cond).length}項目を「なし」にする</button>` : ''}</div>
        <div class="defects">${DEFECTS.map(([k, l]) => `<div class="defect-row"><span class="defect-name">${l}</span>
          <div class="chips sev">${SEVERITY.map(([v, vl]) => chip(`cond.defects.${k}`, v, vl, cond.defects[k], `sev-${v}`)).join('')}</div></div>`).join('')}</div>

        <h4>白かけの位置</h4>
        <p class="muted small">角・辺をタップして白かけのある位置を記録します。</p>
        <div class="wh-grid">${['front', 'back'].map((side) => whDiagram(side, cond.whiteMarks[side], cond.defects.whitening)).join('')}</div>
        `}

        <label class="fld"><span>状態の詳細メモ</span><textarea name="cond.note" rows="2" placeholder="${isBox(c) ? '例: 外箱の角に軽いへこみ。シュリンクに小さな破れ。' : '例: 裏面右上に0.5mmほどの白かけ。ホロに薄い縦線。'}">${esc(cond.note)}</textarea></label>

        <h4>状態の写真</h4>
        <div class="cond-photos">
          ${cond.photos.map((id, i) => `<div class="cphoto"><button type="button" class="cphoto-img" data-action="view-photo" data-idx="${i}" aria-label="写真${i + 1}を拡大"><img src="${esc(state.editPhotos[id] || '')}" alt=""></button>
            <button type="button" class="icon-btn del" data-action="del-photo" data-idx="${i}" aria-label="写真${i + 1}を削除">×</button></div>`).join('')}
          ${cond.photos.length < 8 ? '<label class="cphoto add">＋ 写真を追加<input type="file" accept="image/*" multiple data-change="add-photos" hidden></label>' : ''}
        </div>
      </section>`;
}

function centResultHtml(side, v) {
  const r = centeringOf(v, side);
  if (!r) return '<span class="muted small">未計測</span>';
  return `<span class="small">${esc(centeringText(r))}</span>
    <span class="badge ${r.ok ? 'ok' : 'warn'}">${r.ok ? 'PSA10目安内' : '目安外'}</span>`;
}

// 白かけ位置の図（角・辺をタップで切り替え）
function whDiagram(side, marks, whitening) {
  const on = (p) => (marks.includes(p) ? ' on' : '');
  const g = (p, shape) => `<g class="wh-pos${on(p)}" data-action="toggle-wh" data-side="${side}" data-pos="${p}" role="button" tabindex="0" aria-pressed="${marks.includes(p)}" aria-label="${side === 'front' ? '表' : '裏'} ${WH_LABEL[p]}"><title>${WH_LABEL[p]}</title>${shape}</g>`;
  const corner = (p, x, y) => g(p, `<circle cx="${x}" cy="${y}" r="10"/>`);
  return `<figure class="wh">
    <svg viewBox="-3 -3 106 142">
      <rect x="10" y="10" width="80" height="116" rx="6" class="wh-card"/>
      <text x="50" y="72" text-anchor="middle" class="wh-label">${side === 'front' ? '表' : '裏'}</text>
      ${corner('tl', 10, 10)}${corner('tr', 90, 10)}${corner('br', 90, 126)}${corner('bl', 10, 126)}
      ${g('t', '<rect x="30" y="4" width="40" height="12" rx="4"/>')}${g('b', '<rect x="30" y="120" width="40" height="12" rx="4"/>')}
      ${g('l', '<rect x="4" y="48" width="12" height="40" rx="4"/>')}${g('r', '<rect x="84" y="48" width="12" height="40" rx="4"/>')}
    </svg>
    <figcaption class="small">${marks.length ? esc(marks.map((p) => WH_LABEL[p]).join('・')) : `<span class="muted">${whitening === 'unchecked' ? '未確認' : 'なし'}</span>`}</figcaption>
  </figure>`;
}

// フォームの入力値を編集中データに反映（再描画前に呼ぶ）
function syncForm() {
  const fd = new FormData(cardForm());
  const c = state.editing;
  for (const [k, v] of fd.entries()) {
    if (k.startsWith('cond.')) {
      // 例: cond.centering.front.l → c.cond.centering.front.l
      const path = k.split('.').slice(1);
      let o = c.cond;
      path.slice(0, -1).forEach((p) => { o = o[p]; });
      o[path[path.length - 1]] = String(v).trim();
    } else if (k === 'sealed') continue;
    else if (k === 'tags') c.tags = splitList(v);
    else if (k === 'quantity') c.quantity = Math.max(1, Math.floor(num(v)) || 1);
    else if (k === 'purchasePrice' || k === 'targetPrice' || k === 'releaseYear') c[k] = v === '' ? '' : num(v);
    else c[k] = typeof v === 'string' ? v.trim() : v;
  }
  const sealed = cardForm().querySelector('[name="sealed"]');
  if (sealed) c.sealed = sealed.checked;
  if (isBox(c)) { c.sealed = true; c.grade = '未鑑定'; }
}

function applyAiResult(c, r) {
  c.name = r.name || c.name;
  c.rarity = r.rarity || c.rarity;
  c.setCode = r.setCode || c.setCode;
  c.setName = r.setName || c.setName;
  c.number = r.number || c.number;
}

async function aiIdentifyEditing(btn) {
  syncForm();
  const s = state.settings;
  const c = state.editing;
  btn.disabled = true;
  btn.textContent = '判定中…';
  try {
    let img = c.imageData ? AI.splitDataUrl(c.imageData) : null;
    if (!img && c.imageUrl) {
      try { img = await AI.urlToBase64(c.imageUrl); } catch { /* CORS で取得できない画像はテキストのみ */ }
    }
    const r = await AI.identifyCard({
      apiKey: s.geminiKey, model: s.geminiModel, gameName: s.gameName,
      itemName: c.rawTitle || c.name, price: c.purchasePrice, date: c.purchaseDate,
      imageBase64: img?.base64, mimeType: img?.mimeType,
    });
    if (!r.isTargetCard) toast(`AIは${s.gameName}ではないと判定しました`, 'error');
    applyAiResult(c, r);
    renderCardForm();
    toast(img ? '画像と商品名から判定しました' : '商品名から判定しました（画像なし）', 'ok');
  } finally {
    btn.disabled = false;
    btn.textContent = '✨ AIでカード判定';
  }
}

// ================= イベント =================

const actions = {
  nav: (el) => {
    state.view = el.dataset.view;
    state.selectMode = false;
    state.selected.clear();
    render();
    window.scrollTo(0, 0);
  },
  'sync-now': () => syncNow(),
  'new-card': (el) => openCard(null, el.dataset.status ? { status: el.dataset.status, purchaseDate: '' } : {}),
  'open-card': (el) => {
    const inResults = !!el.closest('#results');
    if (inResults && state.selectMode) { toggleSelected(el); return; }
    return openCard(el.dataset.id, {}, inResults ? state.resultIds : null);
  },
  'close-card': () => closeCard(),
  'cr-card': () => { syncForm(); openCrForEditing(); },
  'yy-card': () => { syncForm(); openCrForEditing('yy'); },
  'market-one': async (el) => {
    syncForm();
    el.disabled = true;
    el.textContent = '取得中…';
    try {
      state.editing.market = await fetchMarket(state.editing);
      renderCardForm();
      toast(state.editing.market.error ? '相場を取得できませんでした' : '相場を取得しました。保存すると反映されます', state.editing.market.error ? 'error' : 'ok');
    } finally { el.disabled = false; }
  },
  'market-all': (el) => updateMarket(live(el.dataset.scope || 'owned')),
  'market-full': async () => {
    if (state.marketRun) { toast('相場を更新中です'); return; }
    await CR.ping(); // 拡張機能がなければ、週1の記録を変えずにここで止める
    fullStopped = false;
    await runFullMarket({ restart: true });
  },
  'year-lookup': () => lookupYears(state.resultIds.map((id) => state.cards.find((c) => c.id === id)).filter(Boolean)),
  'year-selected': () => lookupYears(live().filter((c) => state.selected.has(c.id))),
  'market-selected': () => updateMarket(live('owned').filter((c) => state.selected.has(c.id)), { force: true }),
  'market-stop': () => { if (state.marketRun) state.marketRun.stop = true; },
  'grading-more': () => gradingSearch(state.grading.page + 1),
  'cr-cand': (el) => {
    const cand = state.candidates[Number(el.dataset.idx)];
    openCrPicker({
      queries: CR.queryCandidates(cand.ai?.name || cand.rawTitle, cand.ai?.number),
      number: cand.ai?.number || '',
      onPick: (item) => { cand.cr = item; if (cand.status !== 'imported') cand.checked = true; renderScanResults(); },
    });
  },
  'cr-pick': async (el) => {
    const cr = state.cr;
    const item = cr.items[Number(el.dataset.idx)];
    $('#cr-dialog').close();
    state.cr = null;
    if (cardDlg().open) toast(`${SITE_NAME[cr.site]}から取得中…`);
    await cr.onPick(item);
  },
  'cr-more': () => crSearch(state.cr.page + 1),
  // カードラッシュで見つからなかった検索語のまま、遊々亭で探し直す
  'cr-to-yy': () => {
    const cr = state.cr;
    const heading = cr.heading.replace(/^カードラッシュ/, '遊々亭');
    openCrPicker({ queries: [cr.q], number: cr.number, heading, site: 'yy', onPick: cr.onPick });
  },
  'cr-close': () => { state.cr = null; $('#cr-dialog').close(); },
  'cr-skip': async () => { state.cr = null; $('#cr-dialog').close(); if (state.navIds.indexOf(state.editing.id) < state.navIds.length - 1) await goCard(1); else state.crWalk = false; },
  'cr-walk-end': () => { state.crWalk = false; state.cr = null; $('#cr-dialog').close(); },
  'cr-walk': async () => {
    // 選択したカードを一覧の並び順で1枚ずつ照合
    const ids = state.resultIds.filter((id) => state.selected.has(id));
    if (!ids.length) return;
    await CR.ping(); // 拡張機能がなければここでエラー表示
    state.crWalk = true;
    await openCard(ids[0], {}, ids);
  },
  'cr-test': async (el) => {
    el.disabled = true;
    try {
      const v = await CR.ping();
      const r = await CR.search('ピカチュウ');
      toast(`接続できました（拡張機能 v${v}、「ピカチュウ」の検索結果 ${r.total}件）`, 'ok');
    } finally { el.disabled = false; updateCrStatus(); }
  },
  'cr-open-site': async () => {
    try { await CR.openSite(); } catch { window.open('https://www.cardrush-pokemon.jp/', '_blank', 'noopener'); }
  },
  'card-prev': () => goCard(-1),
  'card-next': () => goCard(1),
  'save-next': async () => {
    if (!(await commitEditing())) return;
    refreshView();
    toast('保存しました', 'ok');
    await goCard(1);
  },
  'save-continue': async () => {
    const c = state.editing;
    if (!(await commitEditing())) return;
    refreshView();
    // 同じセットの続きを入力しやすいよう、共通しそうな項目を引き継ぐ
    await openCard(null, { status: c.status, itemType: c.itemType || 'card', sealed: isBox(c), setCode: c.setCode, setName: c.setName, shop: c.shop, purchaseDate: c.purchaseDate, rarity: '' });
    toast('保存しました。続けて入力できます', 'ok');
    $('#card-form [name="name"]')?.focus();
  },
  'clear-image': () => { syncForm(); state.editing.imageData = ''; state.editing.imageUrl = ''; state.editing.thumb = ''; renderCardForm(); },
  'ai-identify': (el) => aiIdentifyEditing(el),
  'cond-today': () => { syncForm(); state.editing.cond.inspectedAt = today(); renderCardForm(); },
  'to-box': () => {
    syncForm();
    const e = state.editing;
    Object.assign(e, {
      itemType: 'box', boxKind: /^未開封/.test(e.rarity || '') ? e.rarity.replace(/^未開封/, '') || 'BOX' : guessBoxKind(e.name),
      sealed: true, rarity: '', grade: '未鑑定', number: (e.number || '').trim() === '-' ? '' : e.number,
    });
    renderCardForm();
  },
  'defects-none': () => {
    syncForm();
    DEFECTS.forEach(([k]) => { if (state.editing.cond.defects[k] === 'unchecked') state.editing.cond.defects[k] = 'none'; });
    renderCardForm();
  },
  'toggle-wh': (el) => {
    syncForm();
    const marks = state.editing.cond.whiteMarks[el.dataset.side];
    const i = marks.indexOf(el.dataset.pos);
    if (i >= 0) marks.splice(i, 1); else marks.push(el.dataset.pos);
    // 白かけ位置を付けたのに程度が「なし」なら「軽微」にする
    if (marks.length && !isDefect(state.editing.cond.defects.whitening)) state.editing.cond.defects.whitening = 'light';
    renderCardForm();
  },
  'del-photo': (el) => {
    if (!confirm('この写真を削除しますか？')) return;
    syncForm();
    const [id] = state.editing.cond.photos.splice(Number(el.dataset.idx), 1);
    state.removedPhotos.add(id);
    renderCardForm();
  },
  'view-photo': (el) => {
    $('#photo-view').src = state.editPhotos[state.editing.cond.photos[Number(el.dataset.idx)]] || '';
    $('#photo-dialog').showModal();
  },
  'close-photo': () => $('#photo-dialog').close(),
  'delete-card': async () => {
    if (!confirm(`「${title(state.editing)}」を削除しますか？`)) return;
    await deleteCards([state.editing.id]);
    cardDlg().close();
    refreshView();
  },
  'got-wish': async (el) => {
    await openCard(el.dataset.id);
    const c = state.editing;
    c.status = 'owned';
    c.purchaseDate = today();
    c.purchasePrice = c.targetPrice || '';
    renderCardForm();
    toast('購入価格と購入日を確認して保存してください');
  },
  layout: (el) => { state.filters.layout = el.dataset.layout; saveUi(); render(); },
  // 種類（すべて / カード / BOX）の切り替え。ホームの「BOX等」からも使う
  itype: (el) => {
    state.filters.itype = el.dataset.itype || '';
    saveUi();
    if (state.view !== 'collection') { state.view = 'collection'; window.scrollTo(0, 0); }
    render();
  },
  density: (el) => { state.filters.density = el.dataset.density; saveUi(); render(); },
  'toggle-filters': (el) => {
    state.filtersOpen = !state.filtersOpen;
    $('#filter-panel').hidden = !state.filtersOpen;
    el.classList.toggle('on', state.filtersOpen);
    el.setAttribute('aria-expanded', String(state.filtersOpen));
    saveUi();
  },
  'remove-filter': (el) => { state.filters[el.dataset.key] = ''; saveUi(); render(); },
  'clear-filters': () => { Object.assign(state.filters, { q: '', rarity: '', grade: '', tag: '', cond: '', itype: '', year: '' }); saveUi(); render(); },
  'sort-by': (el) => {
    // 列見出しのクリック: 同じ列なら昇順/降順を切り替え
    const keys = el.dataset.sorts.split(',');
    const i = keys.indexOf(state.filters.sort);
    state.filters.sort = keys[i >= 0 ? (i + 1) % keys.length : 0];
    saveUi();
    render();
  },
  'filter-cond': (el) => { Object.assign(state.filters, { q: '', rarity: '', grade: '', tag: '', cond: el.dataset.cond, itype: '', year: '' }); saveUi(); state.view = 'collection'; render(); window.scrollTo(0, 0); },
  'toggle-select': () => { state.selectMode = !state.selectMode; state.selected.clear(); render(); },
  'select-all': () => { state.resultIds.forEach((id) => state.selected.add(id)); refreshView(); },
  'select-none': () => { state.selected.clear(); refreshView(); },
  'bulk-edit': () => openBulk(),
  'close-bulk': () => $('#bulk-dialog').close(),
  'bulk-delete': async () => {
    const n = state.selected.size;
    if (!confirm(`選択した${n}件のカードを削除しますか？`)) return;
    await deleteCards([...state.selected]);
    state.selected.clear();
    toast(`${n}件を削除しました`);
    refreshView();
  },
  'scan-gmail': () => scanGmail(),
  'ai-one': (el) => aiCandidate(state.candidates[Number(el.dataset.idx)]),
  'ai-selected': () => aiCandidates(state.candidates.filter((c) => c.checked)),
  'add-selected': () => addCandidates(),
  'ignore-selected': () => ignoreCandidates(),
  'drive-save': () => syncNow(),
  'drive-restore': (el) => restoreFromDrive(el.dataset.mode),
  'pick-local-file': () => chooseLocalFile(),
  'export-json': () => exportJson(),
  'export-csv': () => exportCsv(),
  'reset-filters': () => {
    Object.assign(state.settings, { keywordFilter: true, keywords: DEFAULT_SETTINGS.keywords, excludeKeywords: DEFAULT_SETTINGS.excludeKeywords, sources: structuredClone(P.DEFAULT_SOURCES) });
    saveSettings();
    render();
  },
  wipe: async () => {
    if (!confirm('この端末のカード・セット・取込履歴をすべて削除します。バックアップは削除されません。よろしいですか？')) return;
    if (prompt('確認のため「削除」と入力してください') !== '削除') return;
    await Promise.all([db.clear('cards'), db.clear('sets'), db.clear('meta'), db.clear('photos'), db.clear('history')]);
    Object.assign(state, { cards: [], sets: [], processed: new Set(), candidates: [], localHandle: null, dirty: false });
    render();
    toast('すべて削除しました');
  },
};

const changeActions = {
  'pick-image': async (el) => {
    const file = el.files?.[0];
    if (!file) return;
    syncForm();
    state.editing.imageData = await resizeImage(file);
    state.editing.thumb = await makeThumb(state.editing.imageData);
    renderCardForm();
  },
  'add-photos': async (el) => {
    const files = [...(el.files || [])];
    if (!files.length) return;
    syncForm();
    const room = 8 - state.editing.cond.photos.length;
    for (const f of files.slice(0, room)) {
      const id = crypto.randomUUID();
      state.editPhotos[id] = await resizeImage(f, 1200);
      state.editing.cond.photos.push(id);
    }
    if (files.length > room) toast('状態の写真は1枚のカードにつき8枚までです', 'error');
    renderCardForm();
  },
  'import-csv': async (el) => { const f = el.files?.[0]; el.value = ''; if (f) await importCsv(f); },
  'import-json': async (el) => {
    const f = el.files?.[0];
    el.value = '';
    if (!f) return;
    const mode = el.dataset.mode;
    if (mode === 'replace' && !confirm('ファイルの内容で端末のデータを上書きします。よろしいですか？')) return;
    await applyBackup(JSON.parse(await readFileText(f)), mode);
    if (mode === 'merge') markDirty();
    toast(mode === 'merge' ? 'バックアップをマージしました' : 'バックアップから復元しました', 'ok');
  },
  'toggle-cand': (el) => { state.candidates[Number(el.dataset.idx)].checked = el.checked; renderScanResults(); },
  'check-all': (el) => {
    const shown = state.showAllCandidates ? state.candidates : state.candidates.filter((c) => !['imported', 'excluded', 'nomatch', 'aiskip'].includes(c.status));
    shown.forEach((c) => { if (c.status !== 'imported') c.checked = el.checked; });
    renderScanResults();
  },
  'show-all': (el) => { state.showAllCandidates = el.checked; renderScanResults(); },
};

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-action]');
  if (!el || el.disabled) return;
  const fn = actions[el.dataset.action];
  if (fn) { e.preventDefault(); guard(fn)(el, e); }
});

const isTyping = (el) => el?.matches?.('input, textarea, select, [contenteditable="true"]');

document.addEventListener('keydown', (e) => {
  // テーブル行のキーボード操作
  if (e.key === 'Enter' && e.target.matches('tr[data-action]')) e.target.click();
  // カード詳細: ←/→ で前後のカードへ
  if (cardDlg().open && !isTyping(e.target) && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && state.navIds.length > 1) {
    e.preventDefault();
    guard(goCard)(e.key === 'ArrowLeft' ? -1 : 1);
    return;
  }
  // 「/」で検索欄へ
  if (e.key === '/' && !isTyping(e.target) && !document.querySelector('dialog[open]')) {
    const search = $('#col-search') || $('[data-filter="wishQ"]');
    if (search) { e.preventDefault(); search.focus(); search.select(); }
  }
  // SVG の白かけ位置はキーボードでも切り替え可能に
  if ((e.key === 'Enter' || e.key === ' ') && e.target.matches?.('g[data-action]')) { e.preventDefault(); guard(actions['toggle-wh'])(e.target); }
});

document.addEventListener('change', (e) => {
  const el = e.target;
  if (el.dataset.change && changeActions[el.dataset.change]) { guard(changeActions[el.dataset.change])(el); return; }
  if (['status', 'sealed', 'itemType'].includes(el.name) && el.closest('#card-form')) { syncForm(); renderCardForm(); return; }
  // カード名を入れ終えたとき、未開封商品らしければ BOX にする案内を出す
  if (el.name === 'name' && el.closest('#card-form') && !$('[data-action="to-box"]')) {
    syncForm();
    if (shouldBeBox(state.editing)) renderCardForm();
  }
  if (el.closest('#card-form') && /^(cond\.overall|cond\.defects\.|grade$|wantRank$)/.test(el.name) && $('#market-sec')) {
    syncForm();
    $('#market-sec').outerHTML = marketSectionHtml(state.editing);
  }
  if (el.dataset.grading) {
    state.grading[el.dataset.grading] = el.type === 'checkbox' ? el.checked : el.value;
    render();
    return;
  }
  if (el.dataset.setting) {
    const k = el.dataset.setting;
    state.settings[k] = el.type === 'checkbox' ? el.checked : el.type === 'number' ? num(el.value) : el.value.trim();
    saveSettings();
    if (k === 'clientId' && state.settings.clientId) G.loadGis().catch(() => {});
    if (['clientId', 'autoDrive', 'psaPos', 'sellRate', 'gradeFee', 'autoMarket'].includes(k)) render();
    if (k === 'autoMarket' && el.checked) { fullStopped = false; checkWeekly(); }
    return;
  }
  if (el.dataset.source !== undefined) {
    const src = state.settings.sources[Number(el.dataset.source)];
    src[el.dataset.field] = el.type === 'checkbox' ? el.checked : el.value.trim();
    saveSettings();
    return;
  }
  if (el.dataset.filter && !['q', 'wishQ'].includes(el.dataset.filter)) {
    state.filters[el.dataset.filter] = el.type === 'checkbox' ? el.checked : el.value;
    saveUi();
    renderResults();
  }
});

let searchTimer = null;

document.addEventListener('input', (e) => {
  const el = e.target;
  if (el.dataset.cent) {
    const side = el.dataset.cent;
    const v = Object.fromEntries(['l', 'r', 't', 'b'].map((k) => [k, $(`[name="cond.centering.${side}.${k}"]`).value]));
    $(`#cent-${side}`).innerHTML = centResultHtml(side, v);
    return;
  }
  if (el.dataset.filter === 'q') {
    // 入力のたびに1000件を描き直さないよう少し待つ
    state.filters.q = el.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => renderResults(), 180);
  }
  if (el.dataset.filter === 'wishQ') {
    state.wishQ = el.value;
    const pos = el.selectionStart;
    render();
    const input = $('[data-filter="wishQ"]');
    input.focus();
    input.setSelectionRange(pos, pos);
  }
});

// 読み込めなかった画像（直リンク不可など）はプレースホルダー表示にする
document.addEventListener('error', (e) => { if (e.target.tagName === 'IMG') e.target.classList.add('broken'); }, true);

// ================= 起動 =================

async function init() {
  $('#card-form').addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    if (!(await commitEditing())) return;
    cardDlg().close();
    refreshView();
    toast('保存しました', 'ok');
  }));
  // Esc で閉じるときも未保存の変更を確認
  cardDlg().addEventListener('cancel', (e) => {
    if (editingChanged() && !confirm('保存していない変更があります。破棄して閉じますか？')) e.preventDefault();
  });
  $('#bulk-form').addEventListener('submit', guard(async (e) => { e.preventDefault(); await applyBulk(); }));
  cardDlg().addEventListener('close', () => { state.crWalk = false; });
  // 鑑定候補のカードラッシュ検索
  document.addEventListener('submit', (e) => {
    if (e.target.id !== 'grading-form') return;
    e.preventDefault();
    state.grading.q = $('#grading-q').value.trim();
    guard(gradingSearch)(1);
  });
  $('#cr-dialog').addEventListener('submit', (e) => {
    if (e.target.id !== 'cr-form') return;
    e.preventDefault();
    state.cr.q = $('#cr-q').value.trim();
    guard(crSearch)(1);
  });

  // 入力候補
  $('#datalists').innerHTML = `
    <datalist id="dl-grade">${GRADES.map((g) => `<option value="${g}">`).join('')}</datalist>
    <datalist id="dl-cond">${CONDITIONS.map((g) => `<option value="${g}">`).join('')}</datalist>
    <datalist id="dl-rarity">${['C', 'U', 'R', 'RR', 'RRR', 'SR', 'SAR', 'AR', 'UR', 'HR', 'CHR', 'CSR', 'ACE', 'PROMO'].map((g) => `<option value="${g}">`).join('')}</datalist>
    <datalist id="dl-shop">${['メルカリ', 'Yahoo!', '楽天ラクマ', 'magi', 'スニダン', 'カードショップ', 'パック開封'].map((g) => `<option value="${g}">`).join('')}</datalist>`;

  // 旧バージョンの設定に新しい検索元が無い場合に補完
  const keys = new Set(state.settings.sources.map((s) => s.key));
  P.DEFAULT_SOURCES.forEach((s) => { if (!keys.has(s.key)) state.settings.sources.push({ ...s }); });

  const [cards, sets, processed, handle, history, cycle] = await Promise.all([
    db.getAll('cards'), db.getAll('sets'), db.get('meta', 'processedMails'), db.get('meta', 'localHandle'),
    db.getAll('history'), db.get('meta', 'marketCycle'),
  ]);
  state.cards = cards || [];
  state.sets = sets || [];
  state.processed = new Set(processed?.ids || []);
  state.localHandle = handle?.handle || null;
  state.history = new Map((history || []).map((r) => [r.id, r]));
  state.marketCycle = cycle ? { start: cycle.start, done: cycle.done } : null;
  await seedHistory();
  render();
  // 旧形式データの移行（写真の分離・サムネイル作成）は表示後に行う
  if (await migrateCards()) refreshView();
  if (await migrateUnchecked()) refreshView();
  if (await migrateBoxes()) refreshView();
  if (await cleanSetCodes()) refreshView();
  // 一覧のツールバーをヘッダー（PC ではメニューも）の下に固定する位置
  const stickyTop = () => {
    const nav = $('#nav');
    const navH = getComputedStyle(nav).position === 'sticky' ? nav.offsetHeight : 0;
    document.documentElement.style.setProperty('--sticky-top', `${$('.app-head').offsetHeight + navH}px`);
  };
  stickyTop();
  window.addEventListener('resize', stickyTop);
  // 画面を離れるときは待たずに自動バックアップ
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') autoBackup(); });

  if (state.settings.clientId) G.loadGis().catch(() => {});
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('./sw.js').catch((e) => console.warn('SW登録失敗', e));
  }
  // 永続ストレージを要求（ブラウザによる自動削除を防ぐ）
  navigator.storage?.persist?.().catch(() => {});

  // 週1の相場の取り直し: 開いたときと、開いたままの間は1時間ごとに確認する
  checkWeekly();
  setInterval(checkWeekly, 60 * 60 * 1000);
}

init().catch((e) => { console.error(e); toast(`起動に失敗しました: ${e.message}`, 'error'); });
