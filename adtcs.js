(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const core = window.ADTC, tables = window.ADTCReport;
  $('cc').textContent=tables.cc;
  const modes = document.querySelectorAll('[data-view]');
  const readers = new Map(), urls = new Set();
  const sources = {current:null,previous:null};
  let report = null, view = 'all', groups = [], openDraft = null, statusTimer;
  let lists = {units:[], shops:[]}, units = new Set(), shops = new Set();

  function message(text) {
    clearTimeout(statusTimer);
    $('status').textContent = text;
    $('status').hidden = !text;
    if (text) statusTimer = setTimeout(() => message(''),4500);
  }
  function showError(slot,text='') {
    $(slot+'Error').textContent = text;
    $(slot+'Error').hidden = !text;
  }
  function fileLabel(slot,busy=false) {
    const file = sources[slot];
    const zone = $(slot+'Drop');
    zone.classList.toggle('ready',!!file);
    zone.classList.remove('over');
    zone.querySelector('use')?.setAttribute('href',file?'#tick':'#upload');
    $(slot+'Label').textContent = busy ? 'Reading report…' :
      file ? (slot==='current'?'Current':'Previous')+' · '+file.rows.length.toLocaleString('en-US')+' records' : 'Choose '+slot+' report';
    $(slot+'Hint').textContent = file ? 'Choose a replacement file' : 'or drop an .xlsx or .csv file here';
  }
  function stop(slot) {
    const reader = readers.get(slot);
    readers.delete(slot);
    if (reader) {
      reader.onload = reader.onerror = null;
      reader.abort();
    }
    sources[slot] = null;
    $(slot).value = '';
    fileLabel(slot);
    showError(slot);
  }

  function load(slot,file) {
    if (!file || (slot==='previous' && !$('compare').checked)) return;
    stop(slot);
    if (!/\.(xlsx|csv)$/i.test(file.name)) {
      showError(slot,'Choose an ADTCs .xlsx or .csv export.');
      updateFilters(slot); return;
    }
    const csv = /\.csv$/i.test(file.name);
    const reader = new FileReader();
    readers.set(slot,reader);
    fileLabel(slot,true);
    updateFilters(slot);
    reader.onerror = reader.onload = () => {
      if (readers.get(slot)!==reader) return;
      readers.delete(slot);
      try {
        if (reader.error) throw new Error('read');
        const data = core.parse(reader.result,csv);
        sources[slot] = data;
        if (data.skipped) showError(slot,data.skipped+' row(s) skipped. Check missing names or invalid due dates in ADTCs.');
      } catch {
        showError(slot,'Could not read this report. Check the Last, First, Grade/Rank, Unit and Refresher Due Date columns and choose an unprotected export.');
      }
      fileLabel(slot);
      updateFilters(slot);
    };
    reader.readAsArrayBuffer(file);
  }
  for (const slot of ['current','previous']) {
    const drop = $(slot+'Drop');
    $(slot).addEventListener('change',e => {
      const file = e.target.files[0];
      e.target.value = '';
      load(slot,file);
    });
    drop.addEventListener('dragover',e=>{e.preventDefault();drop.classList.add('over');});
    drop.addEventListener('dragleave',()=>drop.classList.remove('over'));
    drop.addEventListener('drop',e=>{
      e.preventDefault();
      drop.classList.remove('over');
      load(slot,e.dataTransfer.files[0]);
    });
  }
  // Don't navigate to an accidentally dropped report.
  for (const name of ['dragover','drop']) document.addEventListener(name,e=>e.preventDefault());
  $('compare').onchange = () => {
    $('previousArea').hidden = !$('compare').checked;
    if (!$('compare').checked) { stop('previous');updateFilters('previous'); }
  };

  function countFilters() {
    for (const [field,values,set] of [['unit',lists.units,units],['shop',lists.shops,shops]]) {
      $(field+'Count').textContent = values.length ? set.size+' of '+values.length : '—';
    }
  }
  function checklist(field,values,selected) {
    const control = $(field+'Filter'), area = $(field+'Options');
    const disabled = !values.length;
    control.setAttribute('aria-disabled',String(disabled));
    control.querySelector('summary').tabIndex = disabled ? -1 : 0;
    control.querySelector('summary').onclick = disabled ? e=>e.preventDefault() : null;
    area.replaceChildren();
    if (disabled) { control.open=false;return; }
    const search = document.createElement('input');
    search.type = 'search'; search.autocomplete = 'off';search.spellcheck = false;
    search.setAttribute('autocorrect','off');
    search.placeholder = 'Find '+field+'s';
    search.setAttribute('aria-label',search.placeholder);
    const actions = document.createElement('div');
    actions.className = 'filterBar';
    const checks = document.createElement('div');
    checks.className = 'checks';
    const labels = values.map(v=>{
      const label = document.createElement('label'), input = document.createElement('input');
      label.className = 'check';
      input.type = 'checkbox'; input.checked = selected.has(v); input.autocomplete='off';
      input.onchange = () => {
        if (input.checked) selected.add(v); else selected.delete(v);
        render();
      };
      label.append(input,document.createTextNode(v));
      checks.append(label);
      return label;
    });
    for (const all of [true,false]) {
      const button = document.createElement('button');
      button.type='button'; button.className='link'; button.textContent=all?'Select all':'Select none';
      button.onclick = () => {
        labels.forEach((label,i) => {
          if (label.hidden) return;
          label.firstChild.checked=all;
          if (all) selected.add(values[i]); else selected.delete(values[i]);
        });
        render();
      };
      actions.append(button);
    }
    search.oninput=()=>{
      const term=search.value.trim().toUpperCase();
      labels.forEach((label,i)=>{label.hidden=!values[i].toUpperCase().includes(term);});
      actions.firstChild.textContent=term?'Select matches':'Select all';
      actions.lastChild.textContent=term?'Deselect matches':'Select none';
    };
    if (values.length>5) area.append(search);
    area.append(actions,checks);
  }
  function updateFilters(slot) {
    const {current,previous} = sources;
    const next = current ? core.options(current,previous) : {units:[],shops:[]};
    function preserve(set,old,values) {
      return new Set(slot==='current' || set.size===old.length ? values : values.filter(v=>set.has(v)));
    }
    units=preserve(units,lists.units,next.units);
    shops=preserve(shops,lists.shops,next.shops);
    lists=next;
    checklist('unit',lists.units,units);
    checklist('shop',lists.shops,shops);
    $('shopFilter').hidden=!!current && !current.hasShop;
    $('filterHint').textContent=!current?'Options appear after you select a file.' :
      !current.hasShop?'This export has no Office column.':'Only records matching both filters are included.';
    render();
  }

  function dates() {
    const mode=$('mode').value, reference=$('reference').value;
    $('customArea').hidden=mode!=='custom';
    $('custom').min=reference;
    const period=core.range(reference,mode,$('custom').value);
    $('rangeHint').classList.toggle('error',!period);
    $('rangeHint').textContent=!period?'Use a valid reference date and a cutoff on or after it.' :
      period.expiredOnly ? 'Due before '+core.fmt(period.reference)+'.' :
        'Includes due dates through '+core.fmt(period.cutoff)+'.';
    return period;
  }
  for (const id of ['reference','mode','custom']) $(id).onchange=()=>{
    if (id==='mode' && $('mode').value==='custom' && !$('custom').value) {
      $('custom').value=core.range($('reference').value,'30')?.cutoff || $('reference').value;
    }
    render();
  };
  function greeting() {
    $('salute').textContent=$('ops').checked ? 'Addresses operations supervisors and chiefs.' :
      'Default greeting for unit airfield driving program managers.';
  }
  $('ops').onchange=greeting;
  for (const button of modes) button.onclick=()=>{view=button.dataset.view;render();};
  function dismiss() {
    if ($('preview').open) $('preview').close();
    openDraft=null;
    $('preview').classList.remove('personal');
    $('previewTitle').textContent='Email preview';
    $('draft').replaceChildren(); $('subject').textContent=''; $('copyNote').textContent='';
  }
  function empty(title,detail) {
    $('empty').hidden=false;
    $('emptyTitle').textContent=title;
    $('emptyDetail').textContent=detail;
    $('empty').querySelector('.graphic').hidden=!!sources.current;
  }
  function render() {
    message(''); dismiss();
    $('score').replaceChildren(); $('score').hidden=true;
    $('groups').replaceChildren();
    groups=[];report=null;
    $('draftHelp').hidden=true;
    $('downloadBtn').disabled=true;
    $('legend').hidden=false;
    for (const b of modes) b.setAttribute('aria-pressed',String(view===b.dataset.view));
    countFilters();
    const period=dates();
    if (!sources.current) return empty('Start with an ADTCs export',
      'Choose an Airfield Licenses Report or an Expired/Expiring Users report to see your scorecard and action tables.');
    if (!period) return empty('Check the projection dates','The cutoff must be on or after the reference date.');
    if (readers.size) return empty('Reading the report…','Your selection will update when the report is ready.');
    report=core.build(sources.current,sources.previous,period,view,units,shops);
    groups=report.groups;
    if (!groups.length) return empty('No matching selection','Select a unit and, if available, a shop that belongs to it.');
    $('empty').hidden=true;
    $('score').hidden=false;
    $('legend').hidden=true;
    $('downloadBtn').disabled=false;
    $('draftHelp').hidden=false;
    const total=groups.reduce((n,g)=>n+g.counts.total,0);
    const scope=report.expiredOnly ? 'Expired only' : 'Through '+core.fmt(report.cutoff);
    const div=document.createElement('div');
    div.className='scoreTop';
    div.innerHTML='<h2>Summary scorecard</h2><span class="meta">'+total+' in scope · '+scope+'</span>';
    $('score').append(div);
    const scroll=document.createElement('div');
    scroll.className='scroll';scroll.tabIndex=0;
    scroll.innerHTML=tables.summary(report,groups,true);
    $('score').append(scroll);
    function note(text,warn=false) {
      const p=document.createElement('p');
      p.className=warn?'problem':'note';p.textContent=text;$('score').append(p);
    }
    if (report.compare) {
      if (report.incomplete) note('Comparison unavailable. Correct the skipped rows in the source reports first.',true);
      else if (!report.comparable) note('The previous report has no Office column. Select all shops to compare units.',true);
      else note('Cleared shows how many members from the previous action list are absent from the current one, as a count and percentage. Compare equivalent exports and confirm removals in ADTCs.');
    }
    note('Positive days are overdue. Zero means due on the reference date. Negative days show time remaining. Yellow is a courtesy projection.');
    const fragment=document.createDocumentFragment();
    groups.forEach((group,i)=>{
      const box=document.createElement('section');
      box.className='card group';box.tabIndex=-1;
      const count=group.rows.length;
      box.innerHTML=`<div class="groupHead"><div><h3>${tables.escape(group.label)}</h3>
        <p class="meta">${count} in scope · As of ${core.fmt(report.reference)}</p></div>
        <div class="actions"><button type="button" data-preview="${i}">Preview</button>
        <button type="button" data-copy="${i}">Copy email</button>
        <button type="button" class="primary" data-compose="${i}" title="Copy the formatted message and open a draft with 164 AM on CC"><svg class="icon" aria-hidden="true"><use href="#mail"/></svg>Draft email</button></div></div>`;
      const body=document.createElement('div');
      body.className='tables';
      for (const deep of [true,false]) {
        const marks=deep?'<i class="deep"></i>':'<i class="late"></i>'+(report.expiredOnly?'':'<i class="upcoming"></i>');
        body.insertAdjacentHTML('beforeend','<h4>'+marks+tables.heading(report,deep)+'</h4>'+
          '<div tabindex="0" class="scroll">'+tables.actions(report,group,deep,i)+'</div>');
      }
      box.append(body);
      fragment.append(box);
    });
    $('groups').append(fragment);
  }
  $('score').onclick=e=>{
    const b=e.target.closest('button[data-jump]');
    if (!b) return;
    const section=$('groups').children[Number(b.dataset.jump)];
    section.focus({preventScroll:true});section.scrollIntoView({block:'start'});
  };
  function preview(draft) {
    message('');
    const {subject,html,personal}=draft;
    openDraft=draft;
    $('preview').classList.toggle('personal',personal);
    $('previewTitle').textContent=personal?'Individual email':'Email preview';
    $('subject').textContent=subject; $('draft').innerHTML=html;
    // Keep the message in place when scrolling a wide row on a phone.
    if (personal) {
      const table=$('draft').querySelector('table');
      const scroll=document.createElement('div');
      scroll.className='memberTableScroll';
      scroll.tabIndex=0;
      table.replaceWith(scroll);
      scroll.append(table);
    }
    $('copyNote').textContent='Draft email opens your mail app with 164 AM on CC and a general subject. Paste the copied body above your signature. You can copy the detailed subject separately.';
    $('preview').showModal();
    $('draft').scrollTop=0;
  }
  $('close').onclick=dismiss;
  $('preview').oncancel=e=>{e.preventDefault();dismiss();};

  function select(node) {
    const range=document.createRange();
    range.selectNodeContents(node);
    const selection=window.getSelection();
    selection.removeAllRanges();selection.addRange(range);
  }
  function plainText(html) {
    const body=document.createElement('div');
    body.innerHTML=html;
    for (const link of body.querySelectorAll('a')) link.replaceWith(link.textContent+' ('+link.href+')');
    // Keep one blank line between paragraphs and no blank rows inside tables.
    return Array.from(body.firstElementChild.children,block=>{
      if (block.tagName!=='TABLE') return block.textContent.trim();
      return Array.from(block.rows,row=>Array.from(row.cells,c=>c.textContent.trim()).join('\t')).join('\n');
    }).join('\n\n');
  }
  function openMail(personal) {
    const link=document.createElement('a');
    link.href=tables.composeUrl(personal);
    link.rel='noreferrer noopener';
    link.click();
  }
  async function copy(draft,action='body') {
    if (!draft) return;
    const original=report, originalDialog=openDraft;
    const {html,subject,personal}=draft;
    const field=action==='subject'||action==='cc';
    const plain=action==='cc' ? tables.cc : action==='subject' ? subject : plainText(html);
    const stillActive=()=>original===report && originalDialog===openDraft;
    let copied=false;
    try {
      if (field) await navigator.clipboard.writeText(plain);
      else await navigator.clipboard.write([new ClipboardItem({
        'text/html':new Blob([html],{type:'text/html'}),
        'text/plain':new Blob([plain],{type:'text/plain'})
      })]);
      copied=true;
    } catch {
      if (!stillActive()) return;
      const transfer=e=>{
        if (!e.clipboardData) return;
        e.preventDefault();
        e.clipboardData.setData('text/plain',plain);
        if (!field) e.clipboardData.setData('text/html',html);
        copied=true;
      };
      try {
        document.addEventListener('copy',transfer,{once:true});
        if (!document.execCommand('copy')) copied=false;
      } catch { copied=false; }
      finally { document.removeEventListener('copy',transfer); }
    }
    if (!stillActive()) return;
    if (!copied) {
      if (!$('preview').open) preview(draft);
      select(field ? $(action) : $('draft'));
      $('copyNote').textContent='The browser blocked automatic copy. Copy the selected text manually, then paste it into Outlook.';
      return;
    }
    const text=action==='compose'?'Body copied. Paste it in your mail app and check that 164 AM is on CC. If no draft opens, use Preview for the subject and CC.' :
      action==='cc'?'CC address copied.':action==='subject'?'Subject copied.':personal ?
      'Individual email copied. Choose the member in Outlook and paste the message.' :
      'Email body copied. Paste into Outlook using Keep Source Formatting.';
    if ($('preview').open) $('copyNote').textContent=text;
    else message(text);
    if (action==='compose') openMail(personal);
  }
  $('groups').onclick=e=>{
    const b=e.target.closest('button');
    if (!b) return;
    const d=b.dataset;
    if (d.group!==undefined) {
      const member=groups[Number(d.group)]?.rows[Number(d.memberCopy ?? d.memberPreview ?? d.memberCompose)];
      if (!member) return;
      const draft={...tables.individual(member,report.hasShop),personal:true};
      if (d.memberCompose!==undefined) copy(draft,'compose');
      else if (d.memberCopy!==undefined) copy(draft);
      else preview(draft);
      return;
    }
    const group=groups[Number(d.copy ?? d.preview ?? d.compose)];
    if (!group) return;
    const draft={...tables.email(report,group,$('ops').checked),personal:false};
    if (d.compose!==undefined) copy(draft,'compose');
    else if (d.copy!==undefined) copy(draft);
    else preview(draft);
  };
  $('copyDraft').onclick=()=>copy(openDraft);
  $('composeDraft').onclick=()=>copy(openDraft,'compose');
  $('copySubject').onclick=()=>copy(openDraft,'subject');
  $('copyCc').onclick=()=>copy(openDraft,'cc');

  function revoke(url) {
    if (urls.delete(url)) URL.revokeObjectURL(url);
  }
  $('downloadBtn').onclick=()=>{
    if (!groups.length) return;
    try {
      const bytes=window.ADTCExcel.create(report);
      const url=URL.createObjectURL(new Blob([bytes],{type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'}));
      urls.add(url);
      const anchor=document.createElement('a');
      anchor.href=url;
      anchor.download='ADTCs-'+(view==='unit'?'By-Unit':'All')+'-'+report.reference+'.xlsx';
      anchor.click();
      setTimeout(revoke,1500,url);
      message('Workbook prepared · '+groups.length+(groups.length===1?' worksheet':' worksheets'));
    } catch { message('Workbook creation failed. Check the file and try again.'); }
  };

  // Drop references, pending reads and rendered content on every exit, including
  // when the browser keeps a page in its back/forward navigation history.
  function reset() {
    for (const url of urls) revoke(url);
    stop('current');stop('previous');
    view='all';
    $('reference').value=core.today(); $('mode').value='30'; $('custom').value='';
    $('ops').checked=$('compare').checked=false; $('previousArea').hidden=true;
    $('unitFilter').open=$('shopFilter').open=false;
    greeting();updateFilters('current');
  }
  window.addEventListener('pagehide',reset);
  window.addEventListener('pageshow',e=>{if(e.persisted) reset();});
  reset();
})();
