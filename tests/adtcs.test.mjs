// Synthetic fixtures only. Run the browser scripts with no DOM, storage or network APIs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';

const context = createContext({ TextEncoder, TextDecoder });
context.window = context;
for (const file of ['vendor/sheetjs/xlsx.mini.min.js', 'adtcs-core.js', 'adtcs-report.js', 'adtcs-excel.js']) {
  runInContext(readFileSync(new URL('../' + file, import.meta.url), 'utf8'), context, { filename: file });
}
const { ADTC: core, ADTCReport: mail, ADTCExcel: excel, XLSX } = context;
const reference = '2026-04-01';
const fields = ['Last', 'First', 'Middle', 'Grade/Rank', 'Unit'];
const due = 'Refresher Due Date';

function csv(...rows) {
  return core.parse(Buffer.from([[...fields, due].join(','), ...rows].join('\r\n')), true);
}

function licenses(...rows) {
  const wb = XLSX.utils.book_new();
  const header = [...fields, 'Office', 'AF 483 Number', 'Restrictions', due];
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Test report'], header, ...rows]), 'Test');
  return core.parse(XLSX.write(wb, { type: 'array', bookType: 'xlsx' }), false);
}

function report(current, { prior = null, mode = '30', custom, view = 'all', units, shops } = {}) {
  const all = core.options(current, prior);
  return core.build(current, prior, core.range(reference, mode, custom), view,
    new Set(units ?? all.units), new Set(shops ?? all.shops));
}

test('Expired/Expiring CSV handles quotes, invalid dates, strict horizons and missing offices', () => {
  const input = csv('"Row, A",Test,,X,A,4/1/2026', 'B,Test,,X,A,3/31/2026',
    'C,Test,,X,B,2026-05-01', 'D,Test,,X,B,2/29/2026');
  assert.equal(input.skipped, 1);
  assert.equal(input.hasShop, false);
  assert.equal(input.rows[0].last, 'Row, A');
  const expired = report(input, { view: 'unit', mode: 'expired' });
  assert.equal(expired.view, 'unit');
  assert.deepEqual(Array.from(expired.groups[0].rows, r => r.days), [1]);
  assert.doesNotMatch(mail.email(expired, expired.groups[0], false).html, /Shop\/Office|Yellow rows/);
  assert.equal(report(input).groups[0].counts.total, 2);
  assert.equal(report(input, { mode: 'custom', custom: '2026-05-01' }).groups[0].counts.total, 3);
  for (const n of [30, 60, 90]) {
    const period = core.range(reference, String(n));
    assert.equal(period.stop - period.start, n - 1);
  }
  assert.equal(core.range(reference, 'custom', '2026-03-31'), null);
  assert.equal(core.dayOf(0, true), core.dayOf('1904-01-01'));
  assert.equal(core.dayOf(60), null);
  assert.throws(() => core.parse(Buffer.from('Wrong,Headers'), true), /headers/);
});

const full = licenses(
  ['Soon', 'Test', '', 'X', 'A', 'Ops', '', '', 46142.5],
  ['Now', 'Test', '', 'X', 'A', 7, '', '', 46113],
  ['At90', 'Test', '', 'X', 'B', 'Ops', '', '', '2026-01-01'],
  ['=1+2', 'Test', 'Hidden', 'X', 'A', ' OPS ', 'ID-HIDDEN', 'NO-OUTPUT', '12/31/2025'],
  ['Outside', 'Test', '', 'X', 'A', 7, '', '', 46143]
);

test('Airfield Licenses XLSX sorts signed days, intersects filters and groups by normalized codes', () => {
  const [all] = report(full).groups;
  assert.deepEqual(Array.from(all.rows, r => r.days), [91, 90, 0, -29]);
  assert.deepEqual({ ...all.counts }, { total: 4, deep: 1, late: 1, upcoming: 2, prior: null, cleared: null });
  assert.deepEqual([...core.options(full).shops], ['7', 'OPS']);
  const scoped = report(full, { view: 'unit', shops: ['OPS'], units: ['A'] });
  assert.deepEqual(Array.from(scoped.groups[0].rows, r => r.last), ['=1+2', 'Soon']);
  assert.equal(report(full, { shops: [] }).groups.length, 0);
  assert.equal(report(full, { units: [] }).groups.length, 0);
});

test('Prior scope counts clearances without miscounting transfers or promotions', () => {
  const prior = licenses(['At90', 'Test', '', 'Y', 'A', 7, '', '', '1/1/2026'],
    ['Outside', 'Test', '', 'X', 'A', 7, '', '', '3/1/2026']);
  const grouped = report(full, { prior, view: 'unit', units: ['A'], shops: ['7'] });
  const [g] = grouped.groups;
  assert.equal(g.counts.prior, 2);
  assert.equal(g.counts.cleared, 1);
  assert.match(mail.summary(grouped), />50.0%<\/td>/);
  const noOffice = csv('Now,Test,,X,A,4/1/2026');
  assert.equal(report(full, { prior: noOffice, shops: ['OPS'] }).groups[0].counts.cleared, null);
});

test('Email uses inline colors, escapes cells and excludes other groups and non-display fields', () => {
  const input = licenses(['<img src=x>', 'Test', '', 'X', 'A', 'A&B', '', '', reference],
    ['OtherGroup', 'Test', '', 'X', 'B', 'B', '', '', reference]);
  const grouped = report(input, { view: 'unit' });
  const { html } = mail.email(grouped, grouped.groups[0], true);
  assert.match(html, /Supervisors and Chiefs,/);
  assert.match(html, /&lt;img src=x&gt;/);
  assert.match(html, /A&amp;B/);
  assert.match(html, /courtesy projection/);
  assert.doesNotMatch(html, /<img|OtherGroup/);
  const combined = report(full);
  const body = mail.email(combined, combined.groups[0], false).html;
  assert.doesNotMatch(body, /Hidden|ID-HIDDEN|NO-OUTPUT|Outside/i);
  assert.equal(body.match(/<table /g).length, 3);
  for (const fill of ['800000', 'FFC7CE', 'FFEB9C']) assert.ok(body.includes('background-color:#' + fill));
});

test('Individual drafts address one driver and distinguish overdue, due today and upcoming', () => {
  const input = csv('AlphaTest,Sample,,X,A,2025-12-31', 'BravoTest,Sample,,X,A,2026-03-27',
    'CharlieTest,Sample,,X,A,2026-04-01', 'DeltaTest,Sample,,X,A,2026-04-08');
  const [group] = report(input).groups;
  for (const row of group.rows) {
    const {html, subject} = mail.individual(reference, {
      ...row, middle:'MiddleHidden', id:'IdHidden', restrictions:'RestrictionsHidden'
    });
    assert.ok(subject.trim());
    assert.ok(html.includes(row.last));
    assert.ok(html.includes(core.fmt(row.due)));
    for (const other of group.rows) {
      if (row !== other) assert.ok(!(subject + html).includes(other.last));
    }
    assert.doesNotMatch(subject + html, /Hidden|scorecard|total in scope|% cleared|<button|Supervisors and Chiefs/i);
    const text = html.replace(/<[^>]+>/g, ' ');
    if (row.days !== 0) assert.match(text, new RegExp('\\b' + Math.abs(row.days) + '\\s+days?\\b', 'i'));
    if (row.days > 0) assert.match(text, /overdue|past due|expired/i);
    else if (row.days === 0) assert.match(text, /due\s+(today|on|01 Apr)/i);
    else assert.match(text, /remaining|upcoming|courtesy|due in|days? left/i);
  }
  const html = mail.individual(reference, {...group.rows[0], last:'<img src=x>&'}).html;
  assert.match(html, /&lt;img src=x&gt;&amp;/);
  assert.doesNotMatch(html, /<img/i);
});

test('Every email has one ADTCS link, regular prose and no built-in signature', () => {
  const input = csv('ADTCS <Test>,Example,,X,ADTCS & OPS,2025-12-31',
    'Upcoming,Example,,X,SECOND UNIT,2026-04-05');
  function check({html}) {
    const links = [...html.matchAll(/<a\b[^>]*\bhref="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)];
    assert.deepEqual(links.map(m => m[1]), ['https://aodms.af.mil/AirfieldDriving']);
    assert.match(links[0][2], /ADTCS/i);
    assert.doesNotMatch(html, /Respectfully|<(?:b|strong)\b|(?:<br\s*\/?>|<p\b[^>]*>)\s*Airfield Management\s*</i);
    assert.match(html, /<(?:div|p)\b[^>]*font(?:-weight)?\s*:\s*(?:normal|400)\b/i);
    assert.doesNotMatch(html, /<p\b[^>]*font(?:-weight)?\s*:\s*(?:bold|[6-9]00)\b/i);
    assert.doesNotMatch(html, /<br\s*\/?>\s*<br\s*\/?>/i);
  }
  for (const view of ['all', 'unit']) {
    for (const mode of ['30', 'expired']) {
      const current = report(input, {view, mode, prior: input});
      for (const group of current.groups) {
        const draft = mail.email(current, group, view === 'unit');
        check(draft);
        if (group.label === 'ADTCS & OPS') assert.match(draft.html, /ADTCS &amp; OPS/);
        for (const row of group.rows) {
          const personal = mail.individual(reference, row);
          check(personal);
          if (row.last === 'ADTCS <Test>') {
            assert.match(draft.html, /ADTCS &lt;Test&gt;/);
            assert.match(personal.html, /ADTCS &lt;Test&gt;/);
          }
        }
      }
    }
  }
});

test('Draft links leave To blank, with only the fixed 164 AM CC and a generic subject', () => {
  for (const personal of [false, true]) {
    const href = mail.composeUrl(personal);
    const url = new URL(href);
    assert.equal(url.protocol, 'mailto:');
    assert.equal(url.pathname, '');
    assert.equal(url.hash, '');
    assert.deepEqual([...url.searchParams.keys()], ['cc','subject']);
    assert.equal(url.searchParams.get('cc'), '164.aw.airfield.management@us.af.mil');
    assert.ok(url.searchParams.get('subject').trim());
    const current = report(full, {view: 'unit'});
    const group = current.groups[0];
    if (personal) mail.individual(reference, group.rows[0]);
    else mail.email(current, group, false);
    assert.equal(mail.composeUrl(personal), href);
  }
});

test('Only screen tables have individual copy controls, indexed across both urgency bands', () => {
  for (const view of ['all', 'unit']) {
    const current = report(full, {view});
    current.groups.forEach((group, groupIndex) => {
      const indexes = [];
      for (const deep of [true, false]) {
        const screen = mail.actions(current, group, deep, groupIndex);
        assert.deepEqual([...screen.matchAll(/data-member-compose="(\d+)"/g)].map(m=>m[1]),
          [...screen.matchAll(/data-member-copy="(\d+)"/g)].map(m=>m[1]));
        for (const [, index] of screen.matchAll(/data-member-copy="(\d+)"/g)) {
          assert.equal(group.rows[index].days > 90, deep);
          indexes.push(Number(index));
        }
        assert.doesNotMatch(mail.actions(current, group, deep), /data-member-copy|<button/);
      }
      assert.deepEqual(indexes, Array.from(group.rows.keys()));
      assert.doesNotMatch(mail.email(current, group, true).html, /data-member-copy|<button/);
    });
  }
});

test('XLSX round-trip preserves literal text, split tabs, cell fills and signed numeric values', () => {
  const read = view => XLSX.read(excel.create(report(full, { view })), { type: 'array', cellStyles: true });
  assert.deepEqual([...read('all').SheetNames], ['View All']);
  const wb = read('unit');
  assert.deepEqual([...wb.SheetNames], ['A', 'B']);
  const find = (sheet, value) => Object.values(wb.Sheets[sheet]).find(c => c.v === value);
  assert.equal(find('A', '=1+2').t, 's');
  assert.equal(find('A', '=1+2').f, undefined);
  assert.equal(find('A', '=1+2').s.fgColor.rgb, '800000');
  assert.equal(find('A', -29).s.fgColor.rgb, 'FFEB9C');
  assert.equal(find('A', 46113).t, 'n');
  assert.equal(find('B', 'At90').s.fgColor.rgb, 'FFC7CE');
  for (const value of ['At90', 'Outside', 'ID-HIDDEN', 'NO-OUTPUT']) assert.equal(find('A', value), undefined);
});

test('Comparison distinguishes license numbers and suppresses counts for skipped rows', () => {
  const prior = licenses(['Same', 'Test', '', 'X', 'A', 'OPS', '1', '', reference]);
  const other = licenses(['Same', 'Test', '', 'X', 'A', 'OPS', '2', '', reference]);
  assert.equal(report(other, {prior}).groups[0].counts.cleared, 1);
  const partial = csv('Bad,Test,,X,A,invalid','Same,Test,,X,A,4/1/2026');
  assert.equal(report(partial, {prior}).groups[0].counts.cleared, null);
});

test('Board keeps all apps and opens ADTCs separately with only combined and unit views', () => {
  const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
  const board = read('index.html'), html = read('adtcs.html');
  assert.match(board, /const ADTCS_URL="\.\/adtcs\.html"/);
  assert.match(board, /adtcs\.href=ADTCS_URL/);
  assert.match(board, /adtcs\.target="_blank"/);
  const items = /const appItems=\[([^\]]+)\]/.exec(board)[1].split(',');
  for (const item of ['hazard','bwcHistory','aviationWeather','airfieldDriving','flightPlan',
    'display','hostHealth','regulatoryLibrary','adtcs']) {
    assert.equal(items.filter(x => x.trim() === item).length, 1);
  }
  assert.match(board, /appItems\.sort\(/);
  assert.deepEqual([...html.matchAll(/data-view="([^"]+)"/g)].map(m => m[1]), ['all','unit']);
  assert.match(html, /connect-src 'none'/);
  assert.match(html, /form-action 'none'/);
  assert.doesNotMatch(html, /(?:src|href)="https?:/);
  for (const file of ['adtcs.js','adtcs-core.js','adtcs-report.js','adtcs-excel.js']) {
    assert.doesNotMatch(read(file), /localStorage|sessionStorage|indexedDB|document\.cookie|\bcaches\.|\bfetch\(|XMLHttpRequest|sendBeacon|console\./);
  }
});
