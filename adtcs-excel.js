/* ADTCs report export. SheetJS CE handles the ZIP container. Write the
 * Open XML parts directly so Excel gets native filters and exact cell fills.
 * Build from the selected report only, never from the uploaded workbook.
 */
(() => {
  'use strict';

  const sheetsNS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const docNS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const packageNS = 'http://schemas.openxmlformats.org/package/2006';
  const columns = 'ABCDEFGH';
  const xml = value => String(value ?? '').replace(/[\x00-\x1f\ufffe\uffff]/g, ' ')
    .replace(/_x[\da-f]{4}_/gi, match => '_x005F_' + match.slice(1))
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const clip = (value, limit) => value.slice(0, limit).replace(/[\ud800-\udbff]$/, '');

  function sheetName(label, used) {
    const base = String(label).replace(/[\x00-\x1f\ufffe\uffff\\/?*:\[\]]/g, ' ')
      .replace(/\s+/g, ' ').replace(/^[ ']+|[ ']+$/g, '') || 'Unassigned';
    for (let n = 1; ; n++) {
      const suffix = n === 1 ? '' : ' (' + n + ')';
      const name = clip(base, 31 - suffix.length).replace(/[ ']+$/g, '') + suffix;
      const key = name.toUpperCase();
      if (!used.has(key)) {
        used.add(key);
        return name;
      }
    }
  }

  // Keep all potentially untrusted text as literal strings, even leading "=".
  function cell(address, value, style) {
    const pre = `<c r="${address}" s="${style}"`;
    if (Number.isFinite(value)) return pre + `><v>${value}</v></c>`;
    return pre + ` t="inlineStr"><is><t xml:space="preserve">${xml(clip(String(value ?? ''), 32767))}</t></is></c>`;
  }

  function excelDay(iso) {
    const days = Date.parse(iso + 'T00:00:00Z') / 86400000 + 25569;
    return days < 61 ? days - 1 : days; // Excel reserves serial 60 for 29 Feb 1900.
  }

  const fonts = [
    ['1B3247', false], ['FFFFFF', true, 14], ['FFFFFF', true], ['1B3247', true],
    ['9C0006', false], ['9C6500', false], ['475B6B', false]
  ];
  const fills = ['none', 'gray125', '122E49', '285875', 'E9EFF5', '800000', 'FFC7CE', 'FFEB9C'];
  const formats = [];
  function style(font, fill, alignment = 'left', number = 0) {
    const index = formats.length;
    formats.push(`<xf numFmtId="${number}" fontId="${font}" fillId="${fill}" borderId="0" xfId="0"
      applyFont="1" applyFill="1" applyNumberFormat="1" applyAlignment="1">
      <alignment horizontal="${alignment}" vertical="center" wrapText="1"/></xf>`);
    return index;
  }
  style(0, 0);
  const title = style(1, 2), subtitle = style(2, 3), note = style(6, 0);
  const header = style(3, 4), count = style(3, 4, 'center'), percent = style(3, 4, 'center', 165);
  const bands = [[2, 5], [4, 6], [5, 7]].map(([font, fill]) => ({
    text: style(font, fill), date: style(font, fill, 'center', 164), number: style(font, fill, 'center')
  }));

  const styles = `<styleSheet xmlns="${sheetsNS}">
    <numFmts count="2">
      <numFmt numFmtId="164" formatCode="yyyy-mm-dd"/>
      <numFmt numFmtId="165" formatCode="0.0%"/>
    </numFmts>
    <fonts count="${fonts.length}">${fonts.map(([color, bold, size = 10]) =>
      `<font>${bold ? '<b/>' : ''}<sz val="${size}"/><color rgb="FF${color}"/><name val="Calibri"/></font>`).join('')}</fonts>
    <fills count="${fills.length}">${fills.map((color, i) => i < 2
      ? `<fill><patternFill patternType="${color}"/></fill>`
      : `<fill><patternFill patternType="solid"><fgColor rgb="FF${color}"/><bgColor indexed="64"/></patternFill></fill>`).join('')}</fills>
    <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
    <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
    <cellXfs count="${formats.length}">${formats.join('')}</cellXfs>
    <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
  </styleSheet>`;

  function table(id, ref, fields) {
    const name = 'ADTCs_' + id;
    return `<table xmlns="${sheetsNS}" id="${id}" name="${name}" displayName="${name}" ref="${ref}" totalsRowShown="0">
      <autoFilter ref="${ref}"/>
      <tableColumns count="${fields.length}">${fields.map((field, index) =>
        `<tableColumn id="${index + 1}" name="${xml(field)}"/>`).join('')}</tableColumns>
      <tableStyleInfo showFirstColumn="0" showLastColumn="0" showRowStripes="0" showColumnStripes="0"/>
    </table>`;
  }

  function worksheet(report, group, addTable) {
    const { hasShop, compare, reference, cutoff, expiredOnly } = report;
    const { rows, counts } = group;
    const fields = ['Last', 'First', 'Grade/Rank', 'Squadron', ...(hasShop ? ['Shop/Office'] : []),
      'Expiration Date', 'Days Expired'];
    const widths = [23, 23, 22, 36, ...(hasShop ? [19] : []), 22, 20];
    const last = columns[fields.length];
    const lines = [], merges = [], tables = [];
    const bandWidth = widths.reduce((a, b) => a + b, 0);
    let r = 1;
    function row(values, styles, height = 20) {
      r++;
      lines.push(`<row r="${r}" ht="${height}" customHeight="1">${values.map((v, i) =>
        cell(columns[i + 1] + r, v, styles[i])).join('')}</row>`);
    }
    function band(label, format, height) {
      row([label], [format], Math.min(409, height * Math.max(1, Math.ceil(label.length / (bandWidth * 0.8)))));
      merges.push(`<mergeCell ref="B${r}:${last}${r}"/>`);
    }
    band('ADTCs   /   Airfield driver refresher report', title, 30);
    band(group.label, subtitle, 22);
    band('Reference date  ' + reference + '      |      ' +
      (expiredOnly ? 'Expired only' : 'Includes expirations through  ' + cutoff), note, 20);
    const labels = ['Total in scope', 'Overdue >90 days', 'Overdue 1–90 days', 'Current / Upcoming'];
    const values = [counts.total, counts.deep, counts.late, counts.upcoming];
    const scores = [count, ...bands.map(b => b.number)];
    if (compare) {
      labels.push('Cleared', '% Cleared');
      const { prior, cleared } = counts;
      values.push(prior == null ? '—' : cleared ?? '—', prior > 0 && cleared != null ? cleared / prior : '—');
      scores.push(count, percent);
    }
    row(labels, labels.map(() => count));
    row(values, scores, 22);
    if (compare) {
      band(counts.prior == null || counts.cleared == null
        ? 'Comparison unavailable for this selection.'
        : 'Prior in scope  ' + counts.prior + '      |      Cleared = prior in-scope members no longer listed in the current action report. Verify omissions in ADTCs.', note, 19);
    }
    band('Days expired is positive when overdue, zero on the due date and negative for days remaining.', note, 19);

    function section(heading, entries) {
      r++;
      band(heading, subtitle, 23);
      row(fields, fields.map(() => header), 21);
      const start = r;
      if (!entries.length) {
        band('No members in this category.', note, 20);
        return;
      }
      for (const person of entries) {
        const { last, first, rank, unit, shop, due, days } = person;
        const b = bands[days > 90 ? 0 : days > 0 ? 1 : 2];
        const text = [last, first, rank, unit, ...(hasShop ? [shop] : [])];
        const wrap = Math.max(1, ...text.map((v, i) => Math.ceil(String(v ?? '').length / (widths[i] * 0.83))));
        row([...text, excelDay(due), days], [...text.map(() => b.text), b.date, b.number], Math.min(409, wrap * 18));
      }
      const id = addTable(`B${start}:${last}${r}`, fields);
      tables.push(`<tablePart r:id="rId${id}"/>`);
    }
    section('Expired over 90 days', rows.filter(p => p.days > 90));
    section(expiredOnly ? 'Expired 1–90 days' : 'Expired 1–90 days and current / upcoming', rows.filter(p => p.days <= 90));
    return `<worksheet xmlns="${sheetsNS}" xmlns:r="${docNS}">
      <sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>
      <dimension ref="B2:${last}${r}"/>
      <sheetViews><sheetView showGridLines="0" workbookViewId="0">
        <pane ySplit="4" topLeftCell="A5" activePane="bottomLeft" state="frozen"/>
      </sheetView></sheetViews>
      <sheetFormatPr defaultRowHeight="15"/>
      <cols>${[2, ...widths].map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>
      <sheetData>${lines.join('')}</sheetData>
      <mergeCells count="${merges.length}">${merges.join('')}</mergeCells>
      <pageMargins left="0.3" right="0.3" top="0.5" bottom="0.5" header="0.2" footer="0.2"/>
      <pageSetup orientation="landscape" paperSize="1" fitToWidth="1" fitToHeight="0"/>
      ${tables.length ? `<tableParts count="${tables.length}">${tables.join('')}</tableParts>` : ''}
    </worksheet>`;
  }

  function create(report) {
    if (!report.groups.length) throw new Error('Select a group before exporting.');
    const { CFB } = window.XLSX;
    const file = CFB.utils.cfb_new();
    const encoder = new TextEncoder();
    const used = new Set(['HISTORY']);
    const sheets = [], types = [], links = [];
    let tableId = 0;
    function put(path, body, type) {
      const encoded = encoder.encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' + body);
      CFB.utils.cfb_add(file, path, encoded, { unsafe: true });
      if (type) types.push(`<Override PartName="/${path}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.${type}+xml"/>`);
    }
    function link(id, type, target) {
      return `<Relationship Id="rId${id}" Type="${docNS}/${type}" Target="${target}"/>`;
    }
    function rels(path, list) {
      put(path, `<Relationships xmlns="${packageNS}/relationships">${list.join('')}</Relationships>`);
    }
    rels('_rels/.rels', [link(1, 'officeDocument', 'xl/workbook.xml')]);
    put('xl/styles.xml', styles, 'styles');
    links.push(link(1, 'styles', 'styles.xml'));
    report.groups.forEach((group, index) => {
      const id = index + 1;
      const name = sheetName(report.view === 'all' ? 'View All' : group.label, used);
      const filename = 'sheet' + id + '.xml';
      const parts = [];
      const sheet = worksheet(report, group, (ref, fields) => {
        const tid = ++tableId;
        const target = 'tables/table' + tid + '.xml';
        put('xl/' + target, table(tid, ref, fields), 'table');
        return parts.push(link(parts.length + 1, 'table', '../' + target));
      });
      if (parts.length) rels('xl/worksheets/_rels/' + filename + '.rels', parts);
      put('xl/worksheets/' + filename, sheet, 'worksheet');
      links.push(link(id + 1, 'worksheet', 'worksheets/' + filename));
      sheets.push(`<sheet name="${xml(name)}" sheetId="${id}" r:id="rId${id + 1}"/>`);
    });
    put('xl/workbook.xml', `<workbook xmlns="${sheetsNS}" xmlns:r="${docNS}"><sheets>${sheets.join('')}</sheets></workbook>`, 'sheet.main');
    rels('xl/_rels/workbook.xml.rels', links);
    put('[Content_Types].xml', `<Types xmlns="${packageNS}/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>${types.join('')}</Types>`);
    return new Uint8Array(CFB.write(file, { type: 'array', fileType: 'zip', compression: true }));
  }

  window.ADTCExcel = Object.freeze({ create });
})();
