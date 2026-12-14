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

test('ADPM and supervisor emails request member status updates in combined and unit reports', () => {
  const request = 'Please let us know if any member listed below has separated, PCS’d, or no longer needs to drive on the airfield.';
  for (const view of ['all', 'unit']) {
    for (const mode of ['expired', '30']) {
      const current = report(full, {view, mode});
      for (const group of current.groups) {
        for (const ops of [false, true]) {
          const {html} = mail.email(current, group, ops);
          assert.match(html, ops ? /Supervisors and Chiefs,/ : /Unit Airfield Driving Program Managers,/);
          assert.equal(html.split(request).length, 2);
          assert.ok(html.indexOf(request) < html.indexOf('<table'));
        }
        for (const row of group.rows) {
          assert.doesNotMatch(mail.individual(row, current.hasShop).html, /separated|PCS’d|no longer needs/);
        }
      }
    }
  }
});

test('Individual emails greet by rank and surname and show exactly one complete report row', () => {
  const input = csv('AlphaTest,FirstA,,TSgt,A,2025-12-31', 'BravoTest,FirstB,,TSgt,A,2026-03-31',
    'CharlieTest,FirstC,,TSgt,A,2026-04-01', 'DeltaTest,FirstD,,TSgt,A,2026-04-08');
  const [group] = report(input).groups;
  assert.deepEqual(Array.from(group.rows,r=>r.days),[91,1,0,-7]);
  for (const row of group.rows) {
    const {html,subject} = mail.individual({
      ...row, middle:'MiddleHidden', id:'IdHidden', restrictions:'RestrictionsHidden'
    }, input.hasShop);
    const due = core.fmt(row.due);
    const overdue = row.days>0;
    assert.equal(subject,'Airfield Driving Recertification – '+(overdue?'Past Due':'Due '+due));
    const paragraphs = [...html.matchAll(/<p\b[^>]*>(.*?)<\/p>/g)].map(m=>m[1].replace(/<[^>]+>/g,''));
    assert.deepEqual(paragraphs,[
      'TSgt '+row.last+',',
      overdue ? 'Your annual airfield driving certification is past due. Please complete your recertification in ADTCS.'
        : 'Please complete your annual airfield driving recertification in ADTCS by or before your expiration date of '+due+'.',
      'If you need assistance, please call the Airfield Management office at 726-7505 / 901-291-7505.'
    ]);
    assert.doesNotMatch(html+subject, /Hidden|<button|days? (overdue|remaining)|ADPM|program manager|contact|respectfully/i);
    assert.equal(html.match(/<table\b/g)?.length, 1);
    const [table] = html.match(/<table\b.*?<\/table>/g);
    assert.deepEqual([...table.matchAll(/<th [^>]*>(.*?)<\/th>/g)].map(m=>m[1]),
      ['Last','First','Grade/Rank','Squadron','Expiration Date','Days Expired']);
    assert.deepEqual([...table.matchAll(/<td [^>]*>(.*?)<\/td>/g)].map(m=>m[1]),
      [row.last,row.first,row.rank,row.unit,due,String(row.days)]);
    assert.ok(html.indexOf('</a>') < html.indexOf(table) && html.indexOf(table) < html.indexOf('If you need assistance'));
    const outside = html.replace(table,'')+subject;
    assert.ok(!outside.includes(row.first));
    if (overdue) assert.ok(!outside.includes(due));
    for (const other of group.rows) if (row!==other) {
      assert.ok(!html.includes(other.last) && !html.includes(other.first));
    }
  }
  const missing = mail.individual({...group.rows[0],rank:'',last:'Test-Name'}, input.hasShop);
  assert.ok(missing.html.replace(/<[^>]+>/g,'').startsWith('Test-Name,'));
  const html = mail.individual({...group.rows[0],last:'<img src=x>&',first:'<test>'}, input.hasShop).html;
  assert.match(html,/&lt;img src=x&gt;&amp;/);
  assert.match(html,/&lt;test&gt;/);
  assert.doesNotMatch(html,/<img|<test>/i);
});

test('Individual, ADPM and supervisor emails share the same colored cells at each overdue boundary', () => {
  const sample = licenses(['Example','Test','Hidden','TSgt','A','OPS','Hidden','Hidden',reference]);
  const opts = core.options(sample);
  for (const [date, days, fill, text, weight] of [
    ['2026-03-31', -1, '#FFEB9C', '#805200', 'normal'],
    ['2026-04-01',  0, '#FFEB9C', '#805200', 'normal'],
    ['2026-04-02',  1, '#FFC7CE', '#9C0006', 'normal'],
    ['2026-06-30', 90, '#FFC7CE', '#9C0006', 'normal'],
    ['2026-07-01', 91, '#800000', '#FFFFFF', 'bold']
  ]) {
    const current = core.build(sample,null,core.range(date,'30'),'all',new Set(opts.units),new Set(opts.shops));
    const row = current.groups[0].rows[0];
    assert.equal(row.days, days);
    const {html} = mail.individual(row, current.hasShop);
    const [body] = html.match(/<tbody>.*?<\/tbody>/g);
    const cells = [...body.matchAll(/<td ([^>]*)>(.*?)<\/td>/g)];
    assert.deepEqual(cells.map(m=>m[2]), ['Example','Test','TSgt','A','OPS','01 Apr 2026',String(days)]);
    for (const [,style] of cells) {
      assert.ok(style.includes('bgcolor="'+fill+'"'));
      assert.ok(style.includes('background-color:'+fill+';color:'+text+';font-weight:'+weight+';'));
    }
    assert.match(html, />Shop\/Office<\/th>/);
    assert.doesNotMatch(html, /Hidden|Individual email|<button|data-member-/i);
    for (const ops of [false,true]) {
      assert.ok(mail.email(current, current.groups[0], ops).html.includes(body));
    }
  }
});

test('Unit and combined drafts include the correct office even with missing values and shared surnames', () => {
  const input = licenses(['Example','Alpha','','TSgt','A','','','',reference],
    ['Example','Beta','','TSgt','B','XYZ','','',reference]);
  for (const view of ['all','unit']) {
    const current = report(input, {view});
    for (const group of current.groups) {
      for (const row of group.rows) {
        const {html} = mail.individual(row, current.hasShop);
        assert.equal(html.match(/<td /g)?.length, 7);
        assert.ok(html.includes('>'+row.first+'</td>'));
        assert.ok(html.includes('>'+(row.shop || 'Unassigned')+'</td>'));
        assert.doesNotMatch(html, row.first==='Alpha' ? /Beta|XYZ/ : /Alpha|Unassigned/);
      }
    }
  }
});

test('The selected reference date controls the boundary without adding a projection to the member email', () => {
  const member = csv('Example,Test,,TSgt,A,2026-04-01');
  const opts = core.options(member);
  for (const [date,status] of [['2026-03-31','Due 01 Apr 2026'],['2026-04-01','Due 01 Apr 2026'],['2026-04-02','Past Due']]) {
    const current = core.build(member,null,core.range(date,'30'),'all',new Set(opts.units),new Set(opts.shops));
    const {subject,html} = mail.individual(current.groups[0].rows[0],current.hasShop);
    assert.equal(subject,'Airfield Driving Recertification – '+status);
    assert.doesNotMatch(html,/as of|through|projection/i);
  }
});

test('Detailed report subjects use title case and keep the unit label intact', () => {
  for (const view of ['all','unit']) {
    const current=report(full,{view});
    const [group]=current.groups;
    const {subject,html}=mail.email(current,group,false);
    const label=view==='all'?'Selected Personnel':group.label;
    assert.equal(subject,'Airfield Driver Refresher Status – '+label+' – '+core.fmt(reference));
    assert.doesNotMatch(html,/726-7505|901-291-7505/);
  }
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
          const personal = mail.individual(row, current.hasShop);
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
    assert.equal(url.searchParams.get('subject'), personal?'Airfield Driving Refresher Reminder':'Airfield Driving Refresher Report');
    const current = report(full, {view: 'unit'});
    const group = current.groups[0];
    if (personal) mail.individual(group.rows[0], current.hasShop);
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
