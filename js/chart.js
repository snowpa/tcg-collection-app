// 依存なしの簡易折れ線グラフ（SVG）

const fmtDate = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
};

const fmtYenShort = (v) => {
  const a = Math.abs(v);
  if (a >= 100_000_000) return `${(v / 100_000_000).toFixed(1)}億`;
  if (a >= 10_000) return `${(v / 10_000).toFixed(a >= 100_000 ? 0 : 1)}万`;
  return Math.round(v).toLocaleString('ja-JP');
};

// 目盛りをキリの良い値に丸める
function niceMax(v) {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  const n = v / p;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * p;
}

// 値の動きが見えるよう、最小値〜最大値の付近だけを切り出した目盛り { min, max, step }
function niceRange(lo, hi) {
  const span = hi - lo || Math.max(Math.abs(hi) * 0.1, 1);
  const raw = (span * 1.1) / 4;
  const p = 10 ** Math.floor(Math.log10(raw));
  const step = Math.max(1, [1, 2, 2.5, 5, 10].find((k) => k * p >= raw) * p);
  const min = Math.max(0, Math.floor(lo / step) * step);
  const max = Math.ceil(hi / step) * step;
  return { min, max: max > min ? max : min + step, step };
}

const escAttr = (v) => String(v).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));

/**
 * グラフの HTML を返す（zero: false なら縦軸を 0 から始めず、値の動く範囲に合わせる）
 * @param {{name:string,color:string,points:{x:number,y:number,note?:string}[]}[]} series
 */
export function chartHtml(series, { height = 220, zero = true } = {}) {
  const pts = series.flatMap((s) => s.points);
  if (pts.length === 0) {
    return '<p class="muted small">まだデータがありません</p>';
  }
  const W = 640, H = height, L = 52, R = 14, T = 14, B = 26;
  let xmin = Math.min(...pts.map((p) => p.x));
  let xmax = Math.max(...pts.map((p) => p.x));
  if (xmin === xmax) { xmin -= 86_400_000; xmax += 86_400_000; }
  const ys = pts.map((p) => p.y);
  const top = niceMax(Math.max(...ys, 0));
  const { min: ymin, max: ymax, step } = zero ? { min: 0, max: top, step: top / 4 } : niceRange(Math.min(...ys), Math.max(...ys));
  const sx = (x) => L + ((x - xmin) / (xmax - xmin)) * (W - L - R);
  const sy = (y) => T + (1 - (y - ymin) / (ymax - ymin)) * (H - T - B);

  let grid = '';
  for (let i = 0; i <= Math.round((ymax - ymin) / step); i++) {
    const v = ymin + step * i;
    const y = sy(v);
    grid += `<line x1="${L}" x2="${W - R}" y1="${y}" y2="${y}" class="gl"/>`
      + `<text x="${L - 6}" y="${y + 4}" text-anchor="end" class="axis">${fmtYenShort(v)}</text>`;
  }
  const xticks = [xmin, (xmin + xmax) / 2, xmax];
  const xl = xticks.map((x, i) => `<text x="${sx(x)}" y="${H - 6}" text-anchor="${['start', 'middle', 'end'][i]}" class="axis">${fmtDate(x)}</text>`).join('');

  const lines = series.map((s) => {
    const sorted = [...s.points].sort((a, b) => a.x - b.x);
    if (!sorted.length) return '';
    const d = sorted.map((p, i) => `${i ? 'L' : 'M'}${sx(p.x).toFixed(1)},${sy(p.y).toFixed(1)}`).join(' ');
    const dots = sorted.length <= 40
      ? sorted.map((p) => `<circle cx="${sx(p.x)}" cy="${sy(p.y)}" r="3.5" fill="${s.color}"/>`).join('')
      : '';
    // ホバー・タップで値を出すための位置情報（見た目には出さない）
    const hits = sorted.map((p) => `<circle class="hit" cx="${sx(p.x).toFixed(1)}" cy="${sy(p.y).toFixed(1)}" r="5" data-tip="${escAttr(`${fmtDate(p.x)}\n${s.name} ¥${Math.round(p.y).toLocaleString('ja-JP')}${p.note ? `\n${p.note}` : ''}`)}" style="fill:${s.color}"/>`).join('');
    return `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>${dots}${hits}`;
  }).join('');

  const legend = series.length > 1
    ? `<div class="legend">${series.map((s) => `<span><i style="background:${s.color}"></i>${s.name}</span>`).join('')}</div>`
    : '';
  return `<div class="chart-wrap"><svg viewBox="0 0 ${W} ${H}" class="chart" role="img" aria-label="${series.map((s) => s.name).join('・')}の推移">${grid}${xl}<line class="cross" y1="${T}" y2="${H - B}" hidden/>${lines}</svg><div class="chart-tip" hidden></div></div>${legend}`;
}

export function lineChart(el, series, opts) {
  el.innerHTML = chartHtml(series, opts);
}

// ---------- ホバー・タップでいちばん近い日の値を表示する ----------

function hideTip(wrap) {
  wrap.querySelector('.chart-tip').hidden = true;
  wrap.querySelector('.cross').setAttribute('hidden', '');
  wrap.querySelector('.hit.on')?.classList.remove('on');
}

function showTip(e) {
  const wrap = e.target.closest?.('.chart-wrap');
  document.querySelectorAll('.chart-wrap').forEach((w) => { if (w !== wrap && !w.querySelector('.chart-tip').hidden) hideTip(w); });
  if (!wrap) return;
  const svg = wrap.querySelector('svg');
  const box = svg.getBoundingClientRect();
  const scale = box.width / svg.viewBox.baseVal.width;
  const x = (e.clientX - box.left) / scale;
  let near = null;
  for (const h of wrap.querySelectorAll('.hit')) {
    if (!near || Math.abs(h.cx.baseVal.value - x) < Math.abs(near.cx.baseVal.value - x)) near = h;
  }
  if (!near) return;
  wrap.querySelector('.hit.on')?.classList.remove('on');
  near.classList.add('on');
  const cx = near.cx.baseVal.value;
  const cross = wrap.querySelector('.cross');
  cross.setAttribute('x1', cx);
  cross.setAttribute('x2', cx);
  cross.removeAttribute('hidden');
  const tip = wrap.querySelector('.chart-tip');
  tip.textContent = near.dataset.tip;
  tip.hidden = false;
  // 点の左右どちらか空いている側に出す
  const px = cx * scale;
  const left = px + 10 + tip.offsetWidth > box.width ? px - 10 - tip.offsetWidth : px + 10;
  tip.style.left = `${Math.max(0, left)}px`;
}

document.addEventListener('pointermove', showTip);
document.addEventListener('pointerdown', showTip);
