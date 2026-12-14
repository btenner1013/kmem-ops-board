/* Both the preview and Outlook use the same table markup. Keep styles on the
   cells themselves for Outlook's Word-based paste engine. */
(() => {
  'use strict';
  const {fmt} = window.ADTC;
  const cc = '164.aw.airfield.management@us.af.mil';
  // Never pass names, unit labels, dates or the report through a URI.
  function composeUrl(personal) {
    const subject = personal ? 'Airfield Driving Refresher Reminder' : 'Airfield Driving Refresher Report';
    return 'mailto:?cc='+encodeURIComponent(cc)+'&subject='+encodeURIComponent(subject);
  }
  const escape = text => String(text ?? '').replace(/[&<>"']/g, c =>
    ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'})[c]);
  const table = 'border-collapse:collapse;border-spacing:0;text-align:left;font:normal 10pt Calibri,Arial,sans-serif;color:#16374b;margin:0;mso-table-lspace:0pt;mso-table-rspace:0pt';
  const cell = 'padding:5px 8px;border:1px solid #c5d1d9;font:normal 10pt Calibri,Arial,sans-serif;line-height:14pt;vertical-align:middle;';
  const bands = {
    deep:['#800000','#FFFFFF','bold'], late:['#FFC7CE','#9C0006','normal'],
    upcoming:['#FFEB9C','#805200','normal'], plain:['#FFFFFF','#19374c','normal']
  };
  const expirationBand = days => days > 90 ? 'deep' : days > 0 ? 'late' : 'upcoming';
  function th(label, scope) {
    return `<th scope="${scope}" bgcolor="#17384D" style="${cell}background-color:#17384D;color:#FFFFFF;text-align:left;font-weight:normal;">${escape(label)}</th>`;
  }
  function header(labels) {
    return '<thead><tr>' + labels.map(label => th(label,'col')).join('') + '</tr></thead>';
  }
  function td(value, type='plain', center=false) {
    const [bg,fg,weight] = bands[type];
    const align = center ? 'center' : 'left';
    return `<td bgcolor="${bg}" align="${align}" style="${cell}background-color:${bg};color:${fg};font-weight:${weight};text-align:${align};">${escape(value)}</td>`;
  }
  function summary(report, groups = report.groups, jump = false) {
    const labels = [report.view==='unit' ? 'Unit' : 'Selection',
      'Total in scope','Overdue >90 days','Overdue 1–90 days','Current / Upcoming'];
    if (report.compare) labels.push('Cleared','% Cleared');
    const rows = groups.map(({label,counts:c}, i) => {
      const lead = jump && groups.length > 1
        ? `<td style="${cell}"><button class="jump" type="button" data-jump="${i}">${escape(label)}</button></td>`
        : td(label);
      let result = lead + td(c.total,'plain',true) + td(c.deep,'deep',true) +
        td(c.late,'late',true) + td(c.upcoming,'upcoming',true);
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
        aria-label="Copy individual email for ${name}" title="Copy individual email">Copy</button>
      <button type="button" class="compose" data-group="${groupIndex}" data-member-compose="${rowIndex}"
        aria-label="Draft individual email for ${name}" title="Copy this message and open a draft with 164 AM on CC">Draft</button>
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
      const band = expirationBand(r.days);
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
  const prose = 'font-family:Calibri,Arial,sans-serif;font-size:11pt;font-weight:normal;line-height:15pt;color:#102638;';
  const portal = '<a href="https://aodms.af.mil/AirfieldDriving" target="_blank" rel="noopener noreferrer" style="color:#075a9b;text-decoration:underline;font-weight:normal;">ADTCS</a>';
  const p = (text,top=0) => `<p style="${prose}margin:${top}pt 0 10pt 0;">${escape(text)}</p>`;
  // Only the fixed first mention in an opening sentence is linked.
  const introParagraph = text => p(text).replace('ADTCS',portal);
  const body = html => '<div style="'+prose+'">'+html+'</div>';

  // Use the same overdue boundary as the report. A member is current on the due date.
  function individual(_reference, {rank, last, days, due}) {
    const pastDue = days > 0;
    const date = fmt(due);
    const subject = 'Airfield Driving Recertification – '+(pastDue ? 'Past Due' : 'Due '+date);
    const greeting = [rank,last].filter(Boolean).join(' ')+',';
    const reminder = pastDue
      ? 'Your annual airfield driving certification is past due. Please complete your recertification in ADTCS.'
      : 'Please complete your annual airfield driving recertification in ADTCS by or before your expiration date of '+date+'.';
    const expiration = `<table cellpadding="0" cellspacing="0" width="250" style="${table};width:250px;max-width:100%"><tbody><tr>` +
      th('Expiration Date','row') + td(date,expirationBand(days),true) + '</tr></tbody></table>';
    const help = 'If you need assistance, please call the Airfield Management office at 726-7505 / 901-291-7505.';
    return {subject, html:body(p(greeting)+introParagraph(reminder)+expiration+p(help,10))};
  }
  function email(report, group, ops) {
    const ref = fmt(report.reference), end = fmt(report.cutoff);
    const label = report.view==='all' ? 'Selected Personnel' : group.label;
    const subject = 'Airfield Driver Refresher Status – '+label+' – '+ref;
    const h = text => '<p style="'+prose+'margin:12pt 0 4pt 0;">'+escape(text)+'</p>';
    const intro = report.view==='all' ? 'the selected personnel' :
      group.label;
    let html = p(ops ? 'Supervisors and Chiefs,' : 'Unit Airfield Driving Program Managers,') +
      introParagraph('Please review the ADTCS airfield driver refresher report for '+intro+' as of '+ref+'. '+
        (report.expiredOnly ? 'This report includes overdue refreshers only.' : 'The projection includes due dates through '+end+'.'));
    if (group.counts.late+group.counts.deep) {
      html += p('Red rows identify overdue refreshers. Please check AF Form 483 suspension or expiration status and coordinate required training under DAFI 13-213 and applicable local guidance. Give priority to members in dark red, who are more than 90 days overdue.');
    }
    if (!report.expiredOnly) html += p('Yellow rows are a courtesy projection. These members are current on refresher training as of '+ref+' and are legal to drive if otherwise authorized under their AF Form 483 and local restrictions. Zero means due on the reference date. Negative numbers show days remaining.');
    html += p('Please let us know if any member listed below has separated, PCS’d, or no longer needs to drive on the airfield.');
    html += h('Summary') + summary(report,[group]);
    if (report.compare) html += p(comparison(report,group),10);
    for (const deep of [true,false]) html += h(heading(report,deep)) + actions(report,group,deep);
    html += p('Please verify that ADTCS shows all completed training and report any discrepancies to Airfield Management.',10);
    return {subject,html:body(html)};
  }
  window.ADTCReport = Object.freeze({escape,summary,actions,heading,email,individual,cc,composeUrl});
})();
