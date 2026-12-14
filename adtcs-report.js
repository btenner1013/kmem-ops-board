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
  // Only screen tables receive a group index. Copied reports never get buttons.
  function memberButtons(r,groupIndex,rowIndex) {
    const name = escape(r.first+' '+r.last);
    return `<td class="memberActions"><div>
      <button type="button" data-group="${groupIndex}" data-member-preview="${rowIndex}"
        aria-label="Preview individual email for ${name}" title="Preview individual email"><svg class="icon" aria-hidden="true"><use href="#eye"/></svg></button>
      <button type="button" data-group="${groupIndex}" data-member-copy="${rowIndex}"
        aria-label="Copy individual email for ${name}" title="Copy individual email"><svg class="icon" aria-hidden="true"><use href="#mail"/></svg>Copy</button>
    </div></td>`;
  }
  function actions(report, group, deep, groupIndex) {
    const onScreen = Number.isInteger(groupIndex);
    const labels = ['Last','First','Grade/Rank','Squadron',...(report.hasShop?['Shop/Office']:[]),
      'Expiration Date','Days Expired'];
    if (onScreen) labels.splice(2,0,'Individual email');
    const rows = [];
    group.rows.forEach((r,index) => {
      if ((r.days>90)!==deep) return;
      const band = r.days > 90 ? 'deep' : r.days > 0 ? 'late' : 'upcoming';
      const values = [r.last,r.first,r.rank,r.unit,...(report.hasShop?[r.shop || 'Unassigned']:[]),fmt(r.due),r.days];
      const cells = values.map((v,i)=>td(v,band,i>=values.length-2));
      if (onScreen) cells.splice(2,0,memberButtons(r,groupIndex,index));
      rows.push('<tr>'+cells.join('')+'</tr>');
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
  const p = text => '<p style="margin:0 0 11pt 0;">'+escape(text)+'</p>';
  const signature = '<p style="margin:0;">Respectfully,<br>Airfield Management</p>';
  const body = html => '<div style="font:11pt Calibri,Arial,sans-serif;color:#102638;">'+html+signature+'</div>';

  // Only the selected member and reference date enter a personal draft.
  function individual(reference, {rank, first, last, days, due}) {
    const date = fmt(due);
    const current = reference===window.ADTC.today();
    const amount = Math.abs(days)+(Math.abs(days)===1?' day':' days');
    const band = days>90 ? 'deep' : days>0 ? 'late' : 'upcoming';
    const status = days>0 ? amount+' overdue' : days<0 ? amount+' remaining' :
      current ? 'Due today' : 'Due on '+date;
    const subject = 'Airfield driving refresher – '+(current && days>0 ? 'Action required' : 'Due '+date);
    const greeting = [rank,first,last].filter(Boolean).join(' ')+',';
    const intro = !current ? 'ADTCs lists '+date+' as your annual airfield driving refresher due date. The status below uses '+fmt(reference)+' as the reference date.' :
      days>0 ? 'ADTCs lists your annual airfield driving refresher as overdue.' :
      'This is a courtesy reminder to complete your annual airfield driving refresher in ADTCs by '+date+'.';
    const action = days>0 ?
      'Please contact your unit Airfield Driving Program Manager '+(days>90?'immediately ':'')+
        'to verify your AF Form 483 status and arrange any required training before driving on the airfield.' :
      'Please contact your unit Airfield Driving Program Manager if you need help completing the refresher.';
    const detail = `<table cellpadding="0" cellspacing="0" style="${table}">${header(['Refresher due date','Status as of '+fmt(reference)])}<tbody><tr>${td(date,band)}${td(status,band)}</tr></tbody></table>`;
    return {subject, html:body(p(greeting)+p(intro)+detail+'<br>'+p(action)+
      p('If you have already completed the refresher, please verify that ADTCs reflects the completion.'))};
  }
  function email(report, group, ops) {
    const ref = fmt(report.reference), end = fmt(report.cutoff);
    const label = report.view==='all' ? 'Selected personnel' : group.label;
    const subject = 'Airfield driver refresher status – '+label+' – '+ref;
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
    html += '<br>' + p('Please ensure ADTCs reflects completed training and advise Airfield Management of any discrepancies.');
    return {subject,html:body(html)};
  }
  window.ADTCReport = Object.freeze({escape,summary,actions,heading,email,individual});
})();
