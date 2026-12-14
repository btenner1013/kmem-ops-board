/* Both the preview and Outlook use the same table markup. Keep styles on the
   cells themselves for Outlook's Word-based paste engine. */
(() => {
  'use strict';
  const {fmt} = window.ADTC;
  const escape = text => String(text ?? '').replace(/[&<>"']/g, c =>
    ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'})[c]);
  const table = 'border-collapse:collapse;border-spacing:0;text-align:left;font:10pt Calibri,Arial,sans-serif;color:#16374b';
  const cell = 'padding:6px 9px;border:1px solid #c5d1d9;font:10pt Calibri,Arial,sans-serif;vertical-align:middle;';
  const bands = {
    deep:['#800000','#FFFFFF','bold'], late:['#FFC7CE','#9C0006','normal'],
    upcoming:['#FFEB9C','#805200','normal'], plain:['#FFFFFF','#19374c','normal']
  };
  function header(labels) {
    return '<thead><tr>' + labels.map(label =>
      `<th scope="col" bgcolor="#17384D" style="${cell}background-color:#17384D;color:#FFFFFF;text-align:left;font-weight:bold;">${escape(label)}</th>`
    ).join('') + '</tr></thead>';
  }
  function td(value, type='plain', center=false, bold=false) {
    const [bg,fg,weight] = bands[type];
    const align = center ? 'center' : 'left';
    return `<td bgcolor="${bg}" align="${align}" style="${cell}background-color:${bg};color:${fg};font-weight:${bold?'bold':weight};text-align:${align};">${escape(value)}</td>`;
  }
  function summary(report, groups = report.groups, jump = false) {
    const labels = [report.view==='unit' ? 'Unit' : 'Selection',
      'Total in scope','Overdue >90 days','Overdue 1–90 days','Current / Upcoming'];
    if (report.compare) labels.push('Cleared','% Cleared');
    const rows = groups.map(({label,counts:c}, i) => {
      const lead = jump && groups.length > 1
        ? `<td style="${cell}"><button class="jump" type="button" data-jump="${i}">${escape(label)}</button></td>`
        : td(label,'plain',false,true);
      let result = lead + td(c.total,'plain',true,true) + td(c.deep,'deep',true,true) +
        td(c.late,'late',true,true) + td(c.upcoming,'upcoming',true,true);
      if (report.compare) result += td(c.cleared ?? '—','plain',true) +
        td(c.prior > 0 && c.cleared != null ? (100*c.cleared/c.prior).toFixed(1)+'%' : '—','plain',true);
      return '<tr>'+result+'</tr>';
    });
    return `<table aria-label="Summary scorecard" cellpadding="0" cellspacing="0" style="${table}">${header(labels)}<tbody>${rows.join('')}</tbody></table>`;
  }
  function actions(report, group, deep) {
    const labels = ['Last','First','Grade/Rank','Squadron',...(report.hasShop?['Shop/Office']:[]),
      'Expiration Date','Days Expired'];
    const rows = group.rows.filter(r => (r.days>90)===deep).map(r => {
      const band = r.days > 90 ? 'deep' : r.days > 0 ? 'late' : 'upcoming';
      const values = [r.last,r.first,r.rank,r.unit,...(report.hasShop?[r.shop || 'Unassigned']:[]),fmt(r.due),r.days];
      return '<tr>'+values.map((v,i)=>td(v,band,i>=values.length-2)).join('')+'</tr>';
    });
    const empty = `<tr><td colspan="${labels.length}" style="${cell}color:#53697b;">No members in this category.</td></tr>`;
    return `<table aria-label="${heading(report,deep)}" cellpadding="0" cellspacing="0" style="${table}">${header(labels)}<tbody>${rows.join('')||empty}</tbody></table>`;
  }
  const heading = (report, deep) => deep ? 'Expired over 90 days' :
    report.expiredOnly ? 'Expired 1–90 days' : 'Expired 1–90 days and current / upcoming';
  function comparison(report, group) {
    if (report.incomplete) return 'Comparison unavailable because one or more rows could not be read.';
    return report.comparable
      ? `Of ${group.counts.prior} previously in scope, ${group.counts.cleared} no longer appear on the action list. Please verify removals and completions in ADTCs.`
      : 'Comparing a shop selection requires an Office column in both reports.';
  }
  function email(report, group, ops) {
    const ref = fmt(report.reference), end = fmt(report.cutoff);
    const label = report.view==='all' ? 'Selected personnel' : group.label;
    const subject = 'Airfield driver refresher status – '+label+' – '+ref;
    const p = text => '<p style="margin:0 0 11pt 0;">'+escape(text)+'</p>';
    const h = text => '<p style="margin:14pt 0 5pt 0;color:#17384D;font-size:11pt;"><b>'+escape(text)+'</b></p>';
    const intro = report.view==='all' ? 'the selected personnel' :
      group.label;
    let html = p(ops ? 'Supervisors and Chiefs,' : 'Unit Airfield Driving Program Managers,') +
      p('Please review the ADTCs airfield driver refresher report for '+intro+' as of '+ref+'. '+
        (report.expiredOnly ? 'This report includes overdue refreshers only.' : 'The projection includes due dates through '+end+'.'));
    if (group.counts.late+group.counts.deep) {
      html += p('Red rows identify overdue refreshers. Please check AF Form 483 suspension or expiration status and coordinate required training under DAFI 13-213 and applicable local guidance. Give priority to members in dark red, who are more than 90 days overdue.');
    }
    if (!report.expiredOnly) html += p('Yellow rows are a courtesy projection. These members are current on refresher training as of '+ref+' and are legal to drive if otherwise authorized under their AF Form 483 and local restrictions. Zero means due on the reference date. Negative numbers show days remaining.');
    html += h('Summary') + summary(report,[group]);
    if (report.compare) html += '<br>'+p(comparison(report,group));
    for (const deep of [true,false]) html += h(heading(report,deep)) + actions(report,group,deep);
    html += '<br>' + p('Please ensure ADTCs reflects completed training and advise Airfield Management of any discrepancies.') +
      '<p style="margin:0;">Respectfully,<br>Airfield Management</p>';
    return {subject,html:'<div style="font:11pt Calibri,Arial,sans-serif;color:#102638;">'+html+'</div>'};
  }
  window.ADTCReport = Object.freeze({escape,summary,actions,heading,email});
})();
