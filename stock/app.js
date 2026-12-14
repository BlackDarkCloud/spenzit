'use strict';
const TYPES = { // [button label, short label, effect on warehouse]
  jumia_out: ['Send to Jumia', 'To Jumia', -1],
  jumia_return: ['Return from Jumia', 'Jumia return', 1],
  sale: ['Sold outside Jumia', 'Outside sale', -1],
  in: ['Receive new stock', 'Stock in', 1],
  return: ['Outside customer return', 'Customer return', 1],
  damaged: ['Damaged / lost', 'Damaged / lost', -1],
  adjust: ['Stock count correction', 'Count fix', 0]
};
const NAV = { home: 'Overview', record: 'Record stock', products: 'Products', history: 'History', partners: 'Partners' };
const RANGES = { today: 'Today', 7: 'Last 7 days', 30: 'Last 30 days', month: 'This month', all: 'All time' };
const ORDER = ['jumia_out', 'jumia_return', 'sale', 'in', 'return', 'damaged', 'adjust'];
const SERIES = { jumia_out: 'Sent to Jumia', sale: 'Sold outside', jumia_return: 'Returned from Jumia' };

const $ = id => document.getElementById(id);
const h = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = n => 'GH₵ ' + Number(n).toLocaleString('en-GH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const num = n => Number(n).toLocaleString('en-GH');
const iso = d => d.toISOString().slice(0, 10);
const today = () => iso(new Date());                 // Ghana is on UTC
const daysAgo = n => iso(new Date(Date.now() - n * 86400000));
const niceDate = s => new Date(s.slice(0, 10) + 'T00:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const uuid = () => crypto.randomUUID ? crypto.randomUUID() : '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, c => (+c ^ crypto.getRandomValues(new Uint8Array(1))[0] & 15 >> +c / 4).toString(16));

let db = { products: [], moves: [], partners: [], ledger: [] };
let range = '30', recType = 'jumia_out', editId = null, busy = false, renderNo = 0;
let filter = { type: '', product: '', from: '', to: '', q: '' };

/* ---------- Supabase ---------- */
async function api(path, options = {}) {
  const res = await fetch(SPENZIT.url.replace(/\/$/, '') + '/rest/v1/' + path, {
    ...options, headers: { apikey: SPENZIT.key, 'Content-Type': 'application/json' }
  });
  const text = await res.text();
  const body = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(body?.message || `The database answered with error ${res.status}.`);
  return body;
}
const rpc = (name, args) => api('rpc/' + name, { method: 'POST', body: JSON.stringify(args) });
async function all(table) {            // Supabase returns at most 1000 rows per request
  const rows = [];
  for (;;) {
    const page = await api(`${table}?select=*&order=id&limit=1000&offset=${rows.length}`);
    rows.push(...page);
    if (page.length < 1000) return rows;
  }
}
async function load() {
  const [products, moves, partners, ledger] = await Promise.all(['products', 'moves', 'partners', 'ledger'].map(all));
  const stock = {};
  for (const m of moves) if (!m.voided) stock[m.product_id] = (stock[m.product_id] || 0) + m.delta;
  products.forEach(p => p.stock = stock[p.id] || 0);
  products.sort((a, b) => a.name.localeCompare(b.name));
  db = { products, moves, partners, ledger };
}

function flash(msg, bad) {
  const d = document.createElement('div');
  d.className = 'flash' + (bad ? ' bad' : ''); d.setAttribute('role', 'status'); d.textContent = msg;
  $('flash').append(d);
  d.scrollIntoView({ block: 'nearest' });
}
/* runs one change, then reloads. Returns true if it worked. */
async function act(fn) {
  if (busy) return false;
  busy = true; $('flash').replaceChildren(); $('view').classList.add('busy');
  let ok = false;
  try { await fn(); ok = true; }
  catch (e) { flash(e.message === 'Failed to fetch' ? 'No connection. Check your internet and try again.' : e.message, true); }
  finally { busy = false; $('view').classList.remove('busy'); }
  return ok;
}

/* ---------- helpers ---------- */
const live = () => db.moves.filter(m => !m.voided);
const activeProducts = () => db.products.filter(p => p.active);
const byId = id => db.products.find(p => p.id === Number(id));
const rangeStart = () => ({ today: today(), 7: daysAgo(6), 30: daysAgo(29), month: today().slice(0, 8) + '01', all: '2000-01-01' }[range]);
function totals(from) {
  const t = {};
  for (const m of live()) {
    if (m.moved_on < from) continue;
    const p = t[m.product_id] ||= {};
    const x = p[m.type] ||= { q: 0, v: 0, c: 0, d: 0, dc: 0 };
    x.q += m.qty; x.v += m.qty * m.unit_price; x.c += m.qty * m.unit_cost;
    if (m.damaged) { x.d += m.qty; x.dc += m.qty * m.unit_cost; }
  }
  return t;
}
function csv(name, rows) {
  // a leading quote stops spreadsheet apps from running typed text as a formula
  const cell = v => { let s = String(v ?? ''); if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; };
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['﻿' + rows.map(r => r.map(cell).join(',')).join('\n')], { type: 'text/csv' }));
  a.download = `${name}-${today()}.csv`; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
const opt = (value, label, selected) => `<option value="${h(value)}"${String(value) === String(selected) ? ' selected' : ''}>${h(label)}</option>`;
const qtyCell = p => `<span class="qty${p.stock <= p.low_at ? ' low' : ''}">${p.stock}</span>`;
const noProducts = text => `<section class="panel empty"><h2>${text}</h2><p>You set each product up once. After that you just pick it from the list.</p><a class="btn" href="#products">Add products</a></section>`;

/* ---------- screens ---------- */
const views = {};

views.home = () => {
  const prods = activeProducts();
  let out = `<div class="head"><h1>Business overview</h1><div class="seg">${['today', '7', '30', 'month', 'all'].map(k => [k, RANGES[k]])
    .map(([k, l]) => `<button data-range="${k}"${k === range ? ' class="on"' : ''}>${l}</button>`).join('')}</div></div>`;
  if (!prods.length) return out + noProducts('Start by adding your products');
  const t = totals(rangeStart());
  const sum = (type, f = 'q') => Object.values(t).reduce((s, x) => s + (x[type]?.[f] || 0), 0);
  const units = prods.reduce((s, p) => s + p.stock, 0);
  const atCost = prods.reduce((s, p) => s + p.stock * p.cost, 0);
  const atPrice = prods.reduce((s, p) => s + p.stock * p.price, 0);
  const jo = sum('jumia_out'), jr = sum('jumia_return'), os = sum('sale'), cr = sum('return');
  const jv = sum('jumia_out', 'v') - sum('jumia_return', 'v'), ov = sum('sale', 'v') - sum('return', 'v');
  // damaged returns never go back on the shelf, so their cost stays a loss
  const margin = jv + ov - (sum('jumia_out', 'c') - sum('jumia_return', 'c') + sum('sale', 'c') - sum('return', 'c')) - sum('jumia_return', 'dc') - sum('return', 'dc');

  out += `<div class="stats">
    <div class="stat main"><span>In the warehouse now</span><b>${num(units)}</b><small>units · ${money(atCost)} at cost · ${money(atPrice)} at selling price</small></div>
    <div class="stat s-jumia"><span>Sent to Jumia</span><b>${num(jo)}</b><small>${money(sum('jumia_out', 'v'))}</small></div>
    <div class="stat s-back"><span>Returned from Jumia</span><b>${num(jr)}</b><small>${jo ? Math.round(jr / jo * 100) + '% of what was sent' : money(sum('jumia_return', 'v'))}${sum('jumia_return', 'd') ? ' · ' + num(sum('jumia_return', 'd')) + ' damaged' : ''}</small></div>
    <div class="stat s-out"><span>Sold outside Jumia</span><b>${num(os)}</b><small>${money(sum('sale', 'v'))}${cr ? ' · ' + num(cr) + ' came back' : ''}</small></div></div>
  <div class="stats three">
    <div class="stat"><span>Net to Jumia</span><b>${money(jv)}</b><small>${num(jo - jr)} units, before Jumia fees</small></div>
    <div class="stat"><span>Net outside sales</span><b>${money(ov)}</b><small>${num(os - cr)} units</small></div>
    <div class="stat"><span>Estimated gross profit</span><b>${money(margin)}</b><small>selling price minus cost, before fees and expenses</small></div></div>
  ${chart()}`;

  const low = prods.filter(p => p.stock <= p.low_at);
  if (low.length) out += `<section class="panel warn"><h2>Restock soon (${low.length})</h2><div class="chips">${low.map(p => `<span class="chip">${h(p.name)} <b>${p.stock > 0 ? p.stock + ' left' : 'out of stock'}</b></span>`).join('')}</div></section>`;

  out += `<section class="panel"><div class="head"><h2>Product by product</h2><button class="btn ghost" data-do="csv-stock">Download (Excel/CSV)</button></div>
    <div class="scroll"><table><tr><th>Product<th class="n">In warehouse<th class="n">Sent to Jumia<th class="n">Jumia returns<th class="n">Return rate<th class="n">Sold outside<th class="n">Value at cost</tr>
    ${prods.map(p => { const g = k => t[p.id]?.[k]?.q || 0;
      return `<tr><td><b>${h(p.name)}</b>${p.sku ? `<small>${h(p.sku)}</small>` : ''}<td class="n">${qtyCell(p)}<td class="n">${g('jumia_out')}<td class="n">${g('jumia_return')}<td class="n">${g('jumia_out') ? Math.round(g('jumia_return') / g('jumia_out') * 100) + '%' : '–'}<td class="n">${g('sale')}<td class="n">${money(p.stock * p.cost)}`; }).join('')}
    </table></div><p class="muted small">Warehouse figures are as of now. The Jumia and sales columns follow the period chosen above.</p></section>`;
  return out;
};

function chart() {
  let start = rangeStart();
  if (range === 'all') start = live().reduce((s, m) => m.moved_on < s ? m.moved_on : s, today());
  if (range === 'today') start = daysAgo(6);
  const monthly = (Date.parse(today()) - Date.parse(start)) / 86400000 > 62;
  const buckets = new Map();
  for (let d = new Date((monthly ? start.slice(0, 7) + '-01' : start) + 'T00:00:00Z'); iso(d) <= today(); monthly ? d.setUTCMonth(d.getUTCMonth() + 1) : d.setUTCDate(d.getUTCDate() + 1))
    buckets.set(iso(d).slice(0, monthly ? 7 : 10), { label: d.toLocaleDateString('en-GB', monthly ? { month: 'short', year: '2-digit', timeZone: 'UTC' } : { day: 'numeric', month: 'short', timeZone: 'UTC' }), jumia_out: 0, sale: 0, jumia_return: 0 });
  for (const m of live()) {
    const b = buckets.get(m.moved_on.slice(0, monthly ? 7 : 10));
    if (b && m.type in SERIES && m.moved_on >= start) b[m.type] += m.qty;
  }
  const list = [...buckets.values()], keys = Object.keys(SERIES);
  const max = Math.max(0, ...list.flatMap(b => keys.map(k => b[k])));
  let out = `<section class="panel"><div class="head"><h2>Units leaving and coming back${range === 'today' ? ' (last 7 days)' : ''}</h2><div class="legend">${keys.map(k => `<span><i class="c-${k}"></i>${SERIES[k]}</span>`).join('')}</div></div>`;
  if (!max) return out + '<p class="muted">No movements in this period yet.</p></section>';
  const step = Math.max(1, Math.ceil(max / 4)), top = step * 4, n = list.length;
  const W = Math.max(640, n * 34), H = 220, bw = (W - 36) / n, bar = Math.min(12, (bw - 6) / 3), every = Math.ceil(n / (W / 70));
  out += `<div class="chartbox"><svg viewBox="0 0 ${W} ${H + 26}" style="min-width:${n > 12 ? 620 : 0}px" role="img" aria-label="Units sent to Jumia, sold outside and returned">`;
  for (let g = 0; g <= 4; g++) { const y = H - g / 4 * (H - 12); out += `<line x1="34" x2="${W}" y1="${y}" y2="${y}" class="grid"/><text x="28" y="${y + 4}" text-anchor="end">${g * step}</text>`; }
  list.forEach((b, i) => {
    const x0 = 36 + i * bw, cx = x0 + (bw - 3 * bar - 4) / 2;
    out += `<g class="col" data-tip="${h([b.label, ...keys.map(k => SERIES[k] + ': ' + b[k])].join('\n'))}"><rect class="hit" x="${x0}" y="0" width="${bw}" height="${H}"/>`;
    keys.forEach((k, j) => {
      if (!b[k]) return;
      const bh = b[k] / top * (H - 12), x = cx + j * (bar + 2), y = H - bh, r = Math.min(3, bh);
      out += `<path class="c-${k}" d="M${x},${H} V${y + r} q0,-${r} ${r},-${r} h${bar - 2 * r} q${r},0 ${r},${r} V${H} z"/>`;
    });
    out += '</g>';
    if (i % every === 0) out += `<text x="${x0 + bw / 2}" y="${H + 18}" text-anchor="middle">${b.label}</text>`;
  });
  return out + `</svg></div><details><summary>Show as table</summary><div class="scroll"><table><tr><th>${monthly ? 'Month' : 'Day'}${keys.map(k => `<th class="n">${SERIES[k]}`).join('')}</tr>
    ${list.slice().reverse().filter(b => keys.some(k => b[k])).map(b => `<tr><td>${b.label}${keys.map(k => `<td class="n">${b[k]}`).join('')}`).join('')}</table></div></details></section>`;
}

views.record = () => {
  if (!activeProducts().length) return '<div class="head"><h1>Record stock</h1></div>' + noProducts('No products yet');
  return `<div class="head"><h1>Record stock</h1></div>
  <form id="rec">
    <section class="panel"><h2><i class="step">1</i> What happened?</h2>
      <div class="types">${ORDER.map(k => [k, TYPES[k]]).map(([k, [l]]) => `<label class="t-${k}"><input type="radio" name="type" value="${k}"${k === recType ? ' checked' : ''}><span>${l}</span></label>`).join('')}</div>
      <p class="muted small" id="hint"></p></section>
    <section class="panel"><h2><i class="step">2</i> Pick the products</h2>
      <input type="search" id="find" placeholder="Search by name or code…" autocomplete="off">
      <div class="picker" id="picker"></div><div id="lines"></div>
      <p class="muted" id="none">Tap a product above to add it. Tap again to add one more.</p></section>
    <section class="panel"><h2><i class="step">3</i> Details</h2>
      <div class="fields">
        <label>Date<input type="date" name="date" value="${today()}" max="${today()}" required></label>
        <label data-for="jumia_out jumia_return sale return in"><span id="reflabel">Reference</span><input name="ref" maxlength="60"></label>
        <label data-for="sale return">Customer<input name="customer" maxlength="120"></label>
        <label>Note<input name="note" maxlength="255"></label></div>
      <button class="btn big" id="save" disabled>Save</button></section>
  </form>`;
};

function wireRecord() {
  const rec = $('rec');
  if (!rec) return;
  const products = activeProducts();
  const picker = $('picker'), box = $('lines'), find = $('find'), save = $('save');
  const lines = new Map();
  let batch = uuid();
  const type = () => rec.querySelector('input[name=type]:checked').value;
  const takes = t => TYPES[t][2] === -1;
  const hints = {
    jumia_out: 'Goods leaving the warehouse for Jumia.',
    jumia_return: 'Goods Jumia sent back. Tick "damaged" if a unit cannot be sold again.',
    sale: 'Sold directly: walk-in, WhatsApp, partner, anywhere except Jumia.',
    in: 'New goods arriving from your supplier. The amount box is the cost per unit.',
    return: 'A direct customer brought goods back.',
    damaged: 'Goods in the warehouse that can no longer be sold.',
    adjust: 'Count the shelf and enter the number you actually see. The system works out the difference.'
  };
  const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };

  function drawPicker() {
    const q = find.value.trim().toLowerCase();
    picker.replaceChildren(...products.filter(p => (p.name + ' ' + p.sku).toLowerCase().includes(q)).map(p => {
      const b = el('button', { type: 'button', className: 'item' + (lines.has(p.id) ? ' on' : '') },
        el('b', { textContent: p.name }), el('small', { textContent: p.stock + ' in warehouse' }));
      b.disabled = takes(type()) && p.stock < 1;
      b.onclick = () => add(p);
      return b;
    }));
  }
  function add(p) {
    const l = lines.get(p.id);
    if (l && type() !== 'adjust') l.qty = Number(l.qty || 0) + 1;
    else if (!l) lines.set(p.id, { qty: type() === 'adjust' ? p.stock : 1, price: null, damaged: false });
    draw();
  }
  function draw() {
    const t = type(), count = t === 'adjust', priced = !count && t !== 'damaged';
    box.replaceChildren(...[...lines].map(([id, l]) => {
      const p = byId(id);
      const qty = el('input', { type: 'number', min: count ? 0 : 1, step: 1, required: true, value: l.qty, inputMode: 'numeric', className: 'q' });
      if (takes(t)) qty.max = p.stock;
      const after = el('small', { className: 'after' });
      const show = () => {
        const n = Number(qty.value || 0);
        const next = count ? n : p.stock + (takes(t) ? -n : l.damaged ? 0 : n);
        after.textContent = `Warehouse: ${p.stock} → ${next}`;
        after.classList.toggle('bad', next < 0);
      };
      qty.oninput = () => { l.qty = qty.value; show(); };
      const row = el('div', { className: 'line' }, el('div', { className: 'who' }, el('b', { textContent: p.name }), after),
        el('label', {}, count ? 'Counted' : 'Quantity', qty));
      if (priced) {
        const price = el('input', { type: 'number', min: 0, step: '0.01', value: l.price ?? (t === 'in' ? p.cost : p.price) });
        price.oninput = () => l.price = price.value;
        row.append(el('label', {}, t === 'in' ? 'Unit cost' : 'Unit price', price));
      }
      if (t === 'jumia_return' || t === 'return') {
        const d = el('input', { type: 'checkbox', checked: l.damaged });
        d.onchange = () => { l.damaged = d.checked; show(); };
        row.append(el('label', { className: 'check' }, d, ' Damaged'));
      }
      const x = el('button', { type: 'button', className: 'x', textContent: '✕', ariaLabel: 'Remove ' + p.name });
      x.onclick = () => { lines.delete(id); draw(); };
      row.append(x); show();
      return row;
    }));
    $('none').hidden = lines.size > 0;
    save.disabled = !lines.size;
    save.textContent = lines.size ? `Save ${lines.size} product${lines.size > 1 ? 's' : ''}` : 'Save';
    $('hint').textContent = hints[t];
    $('reflabel').textContent = t.startsWith('jumia') ? 'Jumia order / batch no.' : t === 'in' ? 'Supplier / shipment' : 'Receipt no.';
    rec.querySelectorAll('[data-for]').forEach(f => {
      const on = f.dataset.for.split(' ').includes(t);
      f.hidden = !on; f.querySelector('input').disabled = !on;
    });
    drawPicker();
  }
  find.oninput = drawPicker;
  find.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); picker.querySelector('.item:not(:disabled)')?.click(); } };
  rec.querySelectorAll('input[name=type]').forEach(r => r.onchange = () => { recType = type(); lines.forEach(l => l.price = null); draw(); });
  rec.onsubmit = async e => {
    e.preventDefault();
    const f = new FormData(rec), t = type();
    let result;
    save.disabled = true;
    // the same batch id is resent if the connection drops, so nothing is saved twice
    const ok = await act(async () => {
      result = await rpc('record_stock', {
        p_type: t, p_date: f.get('date'), p_ref: f.get('ref') || '', p_customer: f.get('customer') || '', p_note: f.get('note') || '', p_batch: batch,
        p_lines: [...lines].map(([pid, l]) => ({ pid, qty: String(l.qty), price: l.price ?? '', damaged: l.damaged }))
      });
    });
    if (!ok) { save.disabled = false; return; }
    await render();
    if (result.saved) flash(`${TYPES[t][1]}: saved ${result.saved} product${result.saved > 1 ? 's' : ''}.`);
    else if (!result.warnings.length) flash('Nothing to change: the count already matches.');
    result.warnings.forEach(w => flash(w, true));
  };
  draw();
}

views.products = () => {
  const active = activeProducts(), gone = db.products.filter(p => !p.active), e = byId(editId);
  return `<div class="head"><h1>Products</h1><span class="muted">${active.length} in your list</span></div>
  <section class="panel"><h2>${e ? 'Edit ' + h(e.name) : 'Add a product'}</h2>
    <form data-form="product" class="fields">
      <label class="wide">Product name<input name="name" required maxlength="150" value="${h(e?.name)}"></label>
      <label>Code / SKU<input name="sku" maxlength="40" value="${h(e?.sku)}"></label>
      <label>Cost per unit (GH₵)<input name="cost" type="number" step="0.01" min="0" required value="${h(e?.cost)}"></label>
      <label>Selling price (GH₵)<input name="price" type="number" step="0.01" min="0" required value="${h(e?.price)}"></label>
      <label>Warn me when stock is at<input name="low" type="number" min="0" value="${h(e?.low_at ?? 5)}"></label>
      ${e ? '' : '<label>Quantity in warehouse today<input name="qty" type="number" min="0" value="0"></label>'}
      <div class="actions"><button class="btn">${e ? 'Save changes' : 'Add product'}</button>${e ? ' <button type="button" class="link" data-do="cancel">Cancel</button>' : ''}</div>
    </form>
    ${e ? '' : `<details><summary>Add many at once</summary><form data-form="bulk">
      <p class="muted small">One product per line: <b>name, code, cost, selling price, quantity</b>. You can paste columns straight from Excel.</p>
      <textarea name="rows" rows="6" placeholder="Blender 1.5L, BL-15, 120, 210, 30"></textarea><button class="btn">Add all</button></form></details>`}
  </section>
  <section class="panel"><h2>Your products</h2>
    ${active.length ? `<div class="scroll"><table><tr><th>Product<th>Code<th class="n">Cost<th class="n">Price<th class="n">In warehouse<th></tr>
    ${active.map(p => `<tr><td><b>${h(p.name)}</b><td>${h(p.sku)}<td class="n">${money(p.cost)}<td class="n">${money(p.price)}<td class="n">${qtyCell(p)}<td class="acts"><button class="link edit" data-do="edit" data-id="${p.id}">Edit</button><button class="link" data-do="archive" data-id="${p.id}">Archive</button>`).join('')}</table></div>` : '<p class="muted">Nothing here yet.</p>'}
    ${gone.length ? `<details><summary>Archived (${gone.length})</summary>${gone.map(p => `<div class="restore"><span>${h(p.name)} (${p.stock} units)</span><button class="link" data-do="restore" data-id="${p.id}">Restore</button></div>`).join('')}</details>` : ''}
  </section>`;
};

function filtered() {
  const q = filter.q.trim().toLowerCase();
  return db.moves.filter(m => (!filter.type || m.type === filter.type) && (!filter.product || m.product_id === Number(filter.product))
    && (!filter.from || m.moved_on >= filter.from) && (!filter.to || m.moved_on <= filter.to)
    && (!q || [m.ref, m.customer, m.note].join(' ').toLowerCase().includes(q)))
    .sort((a, b) => b.moved_on.localeCompare(a.moved_on) || b.id - a.id);
}
views.history = () => {
  const rows = filtered();
  return `<div class="head"><h1>History</h1><button class="btn ghost" data-do="csv-history">Download everything (Excel/CSV)</button></div>
  <section class="panel"><form class="fields" data-form="filter">
    <label>Type<select name="type">${opt('', 'All', filter.type)}${ORDER.map(k => opt(k, TYPES[k][1], filter.type)).join('')}</select></label>
    <label>Product<select name="product">${opt('', 'All', filter.product)}${db.products.map(p => opt(p.id, p.name, filter.product)).join('')}</select></label>
    <label>From<input type="date" name="from" value="${h(filter.from)}"></label><label>To<input type="date" name="to" value="${h(filter.to)}"></label>
    <label>Order no. / customer / note<input name="q" value="${h(filter.q)}"></label>
    <div class="actions"><button class="btn">Filter</button> <button type="button" class="link" data-do="clear">Clear</button></div></form></section>
  <section class="panel">${rows.length ? `<div class="scroll"><table><tr><th>Date<th>Type<th>Product<th class="n">Qty<th class="n">Warehouse<th class="n">Amount<th>Reference<th>Customer<th>Note<th></tr>
    ${rows.slice(0, 300).map(m => `<tr${m.voided ? ' class="void"' : ''}><td>${niceDate(m.moved_on)}<td><span class="tag t-${m.type}">${TYPES[m.type][1]}</span>${m.damaged ? ' <span class="tag t-damaged">damaged</span>' : ''}<td>${h(byId(m.product_id)?.name)}<td class="n">${m.qty}<td class="n">${m.delta > 0 ? '+' : ''}${m.delta}<td class="n">${money(m.qty * m.unit_price)}<td>${h(m.ref)}<td>${h(m.customer)}<td>${h(m.note)}<td class="acts">${m.voided ? 'Undone' : `<button class="link" data-do="void" data-id="${m.id}">Undo</button>`}`).join('')}
    </table></div>${rows.length > 300 ? '<p class="muted small">Showing the latest 300. Use the filters or the download for older entries.</p>' : ''}` : '<p class="muted">No entries found.</p>'}</section>`;
};

views.partners = () => {
  const list = db.partners.map(p => {
    const e = db.ledger.filter(l => l.partner_id === p.id);
    const o = e.filter(l => l.type === 'owed').reduce((s, l) => s + Number(l.amount), 0);
    const k = e.filter(l => l.type === 'paid').reduce((s, l) => s + Number(l.amount), 0);
    return { ...p, o, k };
  }).sort((a, b) => (b.o - b.k) - (a.o - a.k));
  let out = `<div class="head"><h1>Partners owing us</h1><span class="muted">Outstanding: <b>${money(list.reduce((s, x) => s + x.o - x.k, 0))}</b></span></div>
  <section class="panel"><h2>Add a partner</h2><form data-form="partner" class="fields"><label>Name<input name="name" required maxlength="120"></label><label>Phone<input name="phone" maxlength="40"></label><div class="actions"><button class="btn">Add partner</button></div></form></section>`;
  if (!list.length) return out;
  return out + `<section class="panel"><h2>Record money</h2><form data-form="ledger" class="fields">
    <label>Partner<select name="pid">${list.map(p => opt(p.id, p.name)).join('')}</select></label>
    <label>What happened<select name="type"><option value="owed">They took goods / owe us</option><option value="paid">They paid us</option></select></label>
    <label>Amount (GH₵)<input name="amount" type="number" step="0.01" min="0.01" required></label><label>Items / note<input name="note" maxlength="255"></label>
    <div class="actions"><button class="btn">Save</button></div></form>
    <p class="muted small">This tracks money only. To take the goods out of the warehouse, record them under "Sold outside Jumia".</p></section>
  <section class="panel"><h2>Balances</h2><div class="scroll"><table><tr><th>Partner<th>Phone<th class="n">Owed<th class="n">Paid<th class="n">Balance</tr>
    ${list.map(p => `<tr><td>${h(p.name)}<td>${h(p.phone)}<td class="n">${money(p.o)}<td class="n">${money(p.k)}<td class="n"><b>${money(p.o - p.k)}</b>`).join('')}</table></div>
  <details><summary>Recent entries</summary><div class="scroll"><table><tr><th>Date<th>Partner<th>Type<th class="n">Amount<th>Note</tr>
    ${db.ledger.slice(-50).reverse().map(l => `<tr><td>${niceDate(l.created_at)}<td>${h(db.partners.find(p => p.id === l.partner_id)?.name)}<td>${l.type === 'paid' ? 'Paid' : 'Owes'}<td class="n">${money(l.amount)}<td>${h(l.note)}`).join('')}</table></div></details></section>`;
};

/* ---------- routing and events ---------- */
const page = () => location.hash.slice(1) in NAV ? location.hash.slice(1) : 'home';
function draw() {
  const p = page();
  document.title = NAV[p] + ' · Spenzit Stock';
  $('nav').innerHTML = Object.entries(NAV).map(([k, l]) => `<a href="#${k}"${k === p ? ' class="on" aria-current="page"' : ''}>${l}</a>`).join('');
  $('view').innerHTML = views[p]();
  $('tip').hidden = true;
  if (p === 'record') wireRecord();
}
async function render() {          // fetch fresh data (others may be recording too), then draw
  const mine = ++renderNo;
  if (/YOUR/.test(SPENZIT.url + SPENZIT.key)) {
    $('view').innerHTML = '<section class="panel empty"><h2>Connect your database</h2><p>Put your Supabase project URL and publishable key in <b>stock/config.js</b>, then deploy again.</p></section>';
    return;
  }
  try { await load(); }
  catch (e) {
    $('view').innerHTML = `<section class="panel empty"><h2>Could not reach the database</h2><p>${h(e.message)}</p><p class="muted">Check your internet, the values in stock/config.js, and that supabase/schema.sql has been run.</p></section>`;
    return;
  }
  if (mine === renderNo) draw();
}
window.addEventListener('hashchange', () => { $('flash').replaceChildren(); editId = null; render(); });

/* reload after a successful change */
async function change(fn, message) {
  if (!await act(fn)) return false;
  await render(); flash(message); return true;
}

$('view').addEventListener('click', async e => {
  const b = e.target.closest('[data-do],[data-range]');
  if (!b) return;
  if (b.dataset.range) { range = b.dataset.range; draw(); return; }
  const id = Number(b.dataset.id);
  switch (b.dataset.do) {
    case 'edit': editId = id; draw(); scrollTo(0, 0); break;
    case 'cancel': editId = null; draw(); break;
    case 'clear': filter = { type: '', product: '', from: '', to: '', q: '' }; draw(); break;
    case 'archive': if (confirm('Archive this product? Its history is kept and you can restore it.')) await change(() => rpc('set_product_active', { p_id: id, p_on: false }), 'Product archived. Its history is kept.'); break;
    case 'restore': await change(() => rpc('set_product_active', { p_id: id, p_on: true }), 'Product restored.'); break;
    case 'void': if (confirm('Undo this entry? The stock will be recalculated.')) await change(() => rpc('void_move', { p_id: id }), 'Entry undone and stock recalculated.'); break;
    case 'csv-history':
      csv('spenzit-history', [['Date', 'Type', 'Product', 'SKU', 'Quantity', 'Warehouse change', 'Unit price', 'Reference', 'Customer', 'Note', 'Damaged', 'Undone'],
        ...db.moves.slice().reverse().map(m => [m.moved_on, TYPES[m.type][1], byId(m.product_id)?.name, byId(m.product_id)?.sku, m.qty, m.delta, m.unit_price, m.ref, m.customer, m.note, m.damaged ? 'yes' : '', m.voided ? 'yes' : ''])]);
      break;
    case 'csv-stock': {
      const t = totals(rangeStart());
      csv('spenzit-stock', [['Product', 'SKU', 'In warehouse now', `Sent to Jumia (${RANGES[range]})`, 'Returned from Jumia', 'Sold outside Jumia', 'Received', 'Stock value at cost'],
        ...activeProducts().map(p => { const g = k => t[p.id]?.[k]?.q || 0; return [p.name, p.sku, p.stock, g('jumia_out'), g('jumia_return'), g('sale'), g('in'), p.stock * p.cost]; })]);
    }
  }
});

$('view').addEventListener('submit', async e => {
  const form = e.target.closest('[data-form]');
  if (!form) return;
  e.preventDefault();
  const f = Object.fromEntries(new FormData(form));
  if (form.dataset.form === 'filter') { filter = f; draw(); return; }
  if (form.dataset.form === 'product') {
    const id = editId;
    if (await act(() => rpc('save_product', { p_id: id, p_name: f.name, p_sku: f.sku.trim(), p_cost: Number(f.cost), p_price: Number(f.price), p_low: Number(f.low || 0), p_qty: Number(f.qty || 0) }))) {
      editId = null; await render(); flash(id ? 'Product updated.' : `${f.name} added.`);
    }
  } else if (form.dataset.form === 'bulk') {
    let added = 0; const problems = [];
    await act(async () => {
      for (const [i, line] of f.rows.split(/\r?\n/).entries()) {
        if (!line.trim()) continue;
        const [name = '', sku = '', cost = '', price = '', qty = ''] = line.split(line.includes('\t') ? '\t' : ',').map(s => s.trim());
        const bad = [cost, price, qty].find(v => v !== '' && !(Number(v) >= 0));
        if (bad !== undefined) { problems.push(`Line ${i + 1} skipped: "${bad}" is not a number`); continue; }
        try { await rpc('save_product', { p_id: null, p_name: name, p_sku: sku, p_cost: Number(cost), p_price: Number(price), p_low: 5, p_qty: Math.floor(Number(qty)) }); added++; }
        catch (err) { problems.push(`Line ${i + 1} skipped: ${err.message}`); }
      }
    });
    await render();
    problems.forEach(m => flash(m, true));
    flash(`Added ${added} product${added === 1 ? '' : 's'}.`);
  } else if (form.dataset.form === 'partner') {
    await change(() => rpc('add_partner', { p_name: f.name, p_phone: f.phone }), 'Partner added.');
  } else if (form.dataset.form === 'ledger') {
    await change(() => rpc('add_ledger', { p_partner: Number(f.pid), p_type: f.type, p_amount: Number(f.amount), p_note: f.note }), 'Saved.');
  }
});

/* chart tooltip */
$('view').addEventListener('pointermove', e => {
  const c = e.target.closest('.col'), tip = $('tip');
  if (!c) { tip.hidden = true; return; }
  tip.textContent = c.dataset.tip; tip.hidden = false;
  tip.style.left = Math.max(8, Math.min(e.clientX + 14, innerWidth - tip.offsetWidth - 8)) + 'px';
  tip.style.top = e.clientY + 14 + 'px';
});

render();
