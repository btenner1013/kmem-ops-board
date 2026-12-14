/* ADTCs parsing and reporting. No mutable report data lives at module scope. */
(() => {
  'use strict';
  const DAY = 86400000;
  const order = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
  const clean = v => String(v ?? '').normalize('NFC')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim();
  const key = v => clean(v).toUpperCase();
  const iso = day => new Date(day * DAY).toISOString().slice(0, 10);
  const today = (now = new Date()) =>
    iso(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / DAY);
  const fmt = date => new Date(date + 'T00:00:00Z')
    .toLocaleDateString('en-GB', {day:'2-digit', month:'short', year:'numeric', timeZone:'UTC'}).replace('Sept','Sep');

  // Work in whole UTC calendar days. Local time and DST never change a due date.
  function dayOf(value, date1904 = false) {
    const text = clean(value);
    if (/^\d+(?:\.\d+)?$/.test(text)) {
      const serial = Math.floor(Number(text));
      if (serial > 2958465 || (!date1904 && (serial < 1 || serial === 60))) return null;
      const day = serial + (date1904 ? -24107 : serial < 60 ? -25568 : -25569);
      return day <= 2932896 ? day : null;
    }
    const date = text.replace(/(?:T| )\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:\s*[AP]M|Z)?$/i,'');
    let [, y, m, d] = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(date) || [];
    if (!y) [, m, d, y] = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(date) || [];
    if (!y || +y < 1900) return null;
    const candidate = new Date(Date.UTC(+y, +m-1, +d));
    return candidate.getUTCFullYear() === +y && candidate.getUTCMonth() === +m-1 &&
      candidate.getUTCDate() === +d ? candidate.valueOf() / DAY : null;
  }

  function range(reference, mode, custom) {
    const start = dayOf(reference);
    if (start === null) return null;
    const stop = mode === 'custom' ? dayOf(custom) :
      mode === 'expired' ? start - 1 : start + Number(mode) - 1;
    if (!Number.isInteger(stop) || stop > 2932896 || (mode === 'custom' && stop < start)) return null;
    return {reference, cutoff:iso(stop), expiredOnly:mode === 'expired', start, stop};
  }

  const aliases = {
    last:['last','lastname'], first:['first','firstname'], middle:['middle','middlename','mi','middleinitial'],
    rank:['graderank','rankgrade','grade','rank'], unit:['unit','squadron'],
    shop:['office','shop','officeshop','shopoffice','officesymbol'],
    id:['af483number','af483','af483no','afform483number','afform483'],
    due:['refresherduedate','refreshertrainingduedate','refresherdue']
  };
  function columns(row) {
    const headers = row.map(c => key(c?.v).toLowerCase().replace(/[^a-z0-9]/g,''));
    const out = {};
    for (const [field, names] of Object.entries(aliases)) {
      out[field] = headers.findIndex(h => names.includes(h));
    }
    return ['last','first','unit','rank','due'].every(k => out[k] >= 0) ? out : null;
  }

  function decodeCsv(bytes) {
    const [a,b] = bytes;
    if (a === 255 && b === 254) return new TextDecoder('utf-16le').decode(bytes);
    if (a === 254 && b === 255) return new TextDecoder('utf-16be').decode(bytes);
    try { return new TextDecoder('utf-8', {fatal:true}).decode(bytes); }
    catch { return new TextDecoder('windows-1252').decode(bytes); }
  }

  function parse(buffer, csv) {
    const bytes = new Uint8Array(buffer);
    if (!csv && (bytes[0] !== 0x50 || bytes[1] !== 0x4b)) throw new Error('format');
    // A parser instance retains its own shared-string table. Never reuse it.
    const wb = window.createADTCReader().read(csv ? decodeCsv(bytes) : bytes, {
      type:csv ? 'string' : 'array', dense:true, raw:true, cellHTML:false,
      cellFormula:false, cellText:false, cellStyles:false, bookVBA:false, bookFiles:false
    });
    const date1904 = !!wb.Workbook?.WBProps?.date1904;
    for (const sheetName of wb.SheetNames) {
      const data = wb.Sheets[sheetName]?.['!data'];
      if (!data) continue;
      let fields, offset = 0;
      for (; offset < Math.min(100, data.length); offset++) {
        fields = columns(data[offset] || []);
        if (fields) break;
      }
      if (!fields) continue;
      const rows = [];
      let skipped = 0;
      for (let i = offset + 1; i < data.length; ++i) {
        const row = data[i];
        if (!row) continue;
        const get = k => clean(row[fields[k]]?.v);
        const last = get('last'), first = get('first'), raw = get('due');
        if (!last && !first && !raw && !get('unit')) continue;
        const day = dayOf(raw, date1904);
        if (day === null || !last || !first) { skipped++; continue; }
        // Keep only display columns and the minimum matching fields. Never keep Restrictions.
        rows.push({last,first,middle:key(get('middle')),id:key(get('id')),rank:get('rank'),
          unit:key(get('unit')) || 'Unassigned', shop:key(get('shop')), day, due:iso(day)});
      }
      if (!rows.length && skipped) throw new Error('empty');
      return {rows, hasShop:fields.shop >= 0, skipped};
    }
    throw new Error('headers');
  }

  const shopOf = r => r.shop || 'Unassigned';
  const unique = items => [...new Set(items)].sort(order.compare);
  function options(current, prior) {
    const rows = current.rows.concat(prior?.rows || []);
    return {units:unique(rows.map(r=>r.unit)), shops:current.hasShop ?
      unique((prior && !prior.hasShop ? current.rows : rows).map(shopOf)) : []};
  }

  // Compare to the entire current action list, before filtering or grouping.
  // A unit change, office move, promotion or rank correction is not a clearance.
  function stillListed(rows) {
    const names = new Map();
    const full = r => JSON.stringify([key(r.last),key(r.first)]);
    for (const r of rows) {
      const name = full(r);
      if (!names.has(name)) names.set(name,[]);
      names.get(name).push(r);
    }
    return r => (names.get(full(r)) || []).some(m => {
      if (r.id && m.id) return m.id === r.id;
      return !m.middle || !r.middle || m.middle === r.middle ||
        (Math.min(m.middle.length,r.middle.length) === 1 && m.middle[0] === r.middle[0]);
    });
  }

  function build(current, previous, period, view, units, shops) {
    const {start,stop,reference,cutoff,expiredOnly} = period;
    const {hasShop} = current;
    if (view !== 'unit') view = 'all';
    const compare = !!previous;
    const incomplete = !!(current.skipped || previous?.skipped);
    const comparable = compare && !incomplete && (previous.hasShop || !hasShop ||
      current.rows.every(r => shops.has(shopOf(r))));
    const groupName = r => view === 'unit' ? r.unit : 'All selected personnel';
    const selected = r => units.has(r.unit) && (!hasShop || shops.has(shopOf(r)));
    const scope = current.rows.filter(r => r.day <= stop);
    const groups = new Map();
    function include(r) {
      const label = groupName(r);
      if (!groups.has(label)) groups.set(label,{label, rows:[], counts:{
        total:0,deep:0,late:0,upcoming:0,prior:comparable ? 0 : null,cleared:comparable ? 0 : null
      }});
      return groups.get(label);
    }
    // Keep selected groups with no current actions, including fully cleared groups.
    for (const r of current.rows) if (selected(r)) include(r);
    if (!current.rows.length && !previous && view === 'all') include({});
    for (const r of scope) {
      if (!selected(r)) continue;
      const {last,first,rank,unit,shop,due} = r, days = start - r.day;
      const g = include(r);
      g.rows.push({last,first,rank,unit,shop,due,days});
      g.counts.total++;
      g.counts[days>90?'deep':days>0?'late':'upcoming']++;
    }
    if (comparable) {
      const present = stillListed(scope);
      for (const r of previous.rows) {
        if (r.day > stop || !units.has(r.unit) || (hasShop && previous.hasShop && !shops.has(shopOf(r)))) continue;
        const g = include(r);
        g.counts.prior++;
        if (!present(r)) g.counts.cleared++;
      }
    }
    const result = [...groups.values()].sort((a,b)=>order.compare(a.label,b.label));
    for (const g of result) g.rows.sort((a,b) => b.days - a.days ||
      order.compare(a.last,b.last) || order.compare(a.first,b.first));
    return {view,reference,cutoff,expiredOnly,hasShop,compare,comparable,incomplete,groups:result};
  }
  window.ADTC = Object.freeze({today,fmt,dayOf,range,parse,options,build});
})();
