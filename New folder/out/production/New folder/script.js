// ===== Config =====
const API = '/api';

// ===== Utilities =====
const $ = (q, ctx=document) => ctx.querySelector(q);
const $$ = (q, ctx=document) => Array.from(ctx.querySelectorAll(q));

const Toast = (() => {
  const stack = $('#toastStack');
  function push(msg, type='ok', timeout=2600) {
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = msg;
    stack.appendChild(el);
    setTimeout(() => el.remove(), timeout);
  }
  return { ok:(m,t)=>push(m,'ok',t), warn:(m,t)=>push(m,'warn',t), err:(m,t)=>push(m,'err',t) };
})();

function todayDDMMYYYY(d=new Date()){
  const dd = String(d.getDate()).padStart(2,'0');
  const mm = String(d.getMonth()+1).padStart(2,'0');
  const yyyy = d.getFullYear();
  return `${dd}-${mm}-${yyyy}`;
}
function validateDate(s){
  if(!/^\d{2}-\d{2}-\d{4}$/.test(s)) return false;
  const [dd,mm,yyyy] = s.split('-').map(Number);
  const d = new Date(yyyy,mm-1,dd);
  return d.getFullYear()===yyyy && d.getMonth()===mm-1 && d.getDate()===dd;
}
function parseDDMMYYYY(s){
  const [dd,mm,yyyy] = s.split('-').map(Number);
  return new Date(yyyy,mm-1,dd);
}
function fmtMonthInput(d){
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`;
}
function monthRange(year,monthIndex){ // 0-based month
  const start = new Date(year, monthIndex, 1);
  const end = new Date(year, monthIndex+1, 0);
  return {start, end};
}
function escapeHtml(s=''){
  return s.replace(/[&<>"']/g, m => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m]));
}
function csvCell(v){ const s = v==null?'':String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g,'""')}"` : s; }
function downloadBlob(content, filename, type){
  const blob = new Blob([content], {type});
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), {href:url, download:filename});
  document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url);
}

// ===== State =====
let EMPLOYEES = [];
let FILTER = { q:'', dept:'' };
let LEAVES = []; // recent page leaves (for table)
let ATT_CACHE = new Map(); // key: `${empId}:${yyyy}-${mm}` -> {attendance:[], leaves:[]}

// ===== Fetchers =====
async function fetchEmployees(){
  const res = await fetch(`${API}/employees`);
  EMPLOYEES = await res.json() || [];
  renderEmployees();
  hydrateDeptFilter();
  hydrateEmployeeSelects();
}

async function fetchReport(){
  const res = await fetch(`${API}/report`);
  const data = await res.json();
  $('#report').textContent = JSON.stringify(data, null, 2);
}

async function fetchLeaves(){
  const res = await fetch(`${API}/leaves`);
  const json = await res.json();
  LEAVES = Array.isArray(json) ? json : [];
  renderLeaveTable();
}

// ===== Renderers =====
function hydrateDeptFilter(){
  const sel = $('#deptFilter');
  const chosen = sel.value;
  const depts = [...new Set(EMPLOYEES.map(e=>e.department).filter(Boolean))].sort();
  sel.innerHTML = '<option value="">All departments</option>' + depts.map(d=>`<option value="${d}">${d}</option>`).join('');
  if (depts.includes(chosen)) sel.value = chosen;
}
function hydrateEmployeeSelects(){
  const opts = EMPLOYEES.map(e=>`<option value="${e.id}">#${e.id} — ${escapeHtml(e.name)}</option>`).join('');
  $('#leaveEmployee').innerHTML = '<option value="">Select employee</option>' + opts;
  $('#payEmp').innerHTML = opts;
}
function renderEmployees(){
  const tbody = $('#empTable tbody'); tbody.innerHTML = '';
  const rows = EMPLOYEES
    .filter(e => FILTER.dept ? e.department === FILTER.dept : true)
    .filter(e => FILTER.q ? e.name.toLowerCase().includes(FILTER.q) : true);

  $('#emptyState').style.display = rows.length ? 'none' : 'block';

  rows.forEach(e=>{
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${e.id}</td>
      <td>${escapeHtml(e.name)}</td>
      <td><span class="pill">${escapeHtml(e.department)}</span></td>
      <td>${escapeHtml(e.joiningDate)}</td>
      <td>
        <button class="secondary" data-view-att="${e.id}">View</button>
        <button data-att="${e.id}">Mark Today</button>
      </td>
      <td>
        <button class="secondary" data-edit="${e.id}">Edit</button>
        <button class="secondary" data-del="${e.id}">Delete</button>
      </td>
    `;
    tbody.appendChild(tr);
  });

  // delete
  $$('button[data-del]').forEach(btn=>{
    btn.onclick = async ()=>{
      const id = btn.getAttribute('data-del');
      if(!confirm(`Delete employee #${id}?`)) return;
      const r = await fetch(`${API}/employees?id=${id}`, {method:'DELETE'});
      if (r.ok){ Toast.ok('Deleted'); await fetchEmployees(); await fetchReport(); }
      else Toast.err('Delete failed');
    };
  });

  // mark today
  $$('button[data-att]').forEach(btn=>{
    btn.onclick = async ()=>{
      const id = btn.getAttribute('data-att');
      const today = todayDDMMYYYY();
      // duplicate check
      const r0 = await fetch(`${API}/attendance?employeeId=${id}`);
      const list = await r0.json();
      if (Array.isArray(list) && list.some(a => a.date === today)) {
        Toast.warn(`Attendance already marked for ${today}`); return;
      }
      const r = await fetch(`${API}/attendance`, {
        method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({ employeeId:id, date: today })
      });
      if (r.ok){ Toast.ok('Attendance recorded'); fetchReport(); invalidateMonthCache(id, new Date()); }
      else Toast.err('Attendance failed');
    };
  });

  // view with calendar
  $$('button[data-view-att]').forEach(btn=>{
    btn.onclick = () => openAttendanceModal(btn.getAttribute('data-view-att'));
  });

  // edit
  $$('button[data-edit]').forEach(btn=>{
    btn.onclick = () => openEditDialog(btn.getAttribute('data-edit'));
  });
}

// ===== Edit Employee =====
function openEditDialog(empId){
  const e = EMPLOYEES.find(x=>String(x.id)===String(empId));
  if(!e){ Toast.err('Employee not found'); return; }
  $('#editId').value = e.id;
  $('#editName').value = e.name || '';
  $('#editDept').value = e.department || '';
  $('#editJoin').value = e.joiningDate || '';
  $('#editDlg').showModal();
}
$('#editClose').onclick = ()=>$('#editDlg').close();
$('#editCancel').onclick = ()=>$('#editDlg').close();
$('#editForm').onsubmit = async (ev)=>{
  ev.preventDefault();
  const id = $('#editId').value;
  const name = $('#editName').value.trim();
  const department = $('#editDept').value.trim();
  const joiningDate = $('#editJoin').value.trim();

  // validate
  let ok = true;
  const setErr = (field, msg)=>{ $(`.error[data-for="${field}"]`).textContent = msg || ''; if(msg) ok=false; };
  setErr('editName'); setErr('editDept'); setErr('editJoin');
  if(name.length<2) setErr('editName','Enter valid name');
  if(department.length<2) setErr('editDept','Enter department');
  if(!validateDate(joiningDate)) setErr('editJoin','Use dd-MM-yyyy');
  if(!ok){ Toast.warn('Fix form errors'); return; }

  const r = await fetch(`${API}/employees?id=${encodeURIComponent(id)}`, {
    method:'PUT', headers:{'Content-Type':'application/json'},
    body: JSON.stringify({ name, department, joiningDate })
  });
  if(r.ok){ Toast.ok('Employee updated'); $('#editDlg').close(); await fetchEmployees(); }
  else Toast.err('Update failed');
};

// ===== Add Employee =====
$('#addForm').onsubmit = async (ev)=>{
  ev.preventDefault();
  const name = $('#name').value.trim();
  const department = $('#department').value.trim();
  const joiningDate = $('#joiningDate').value.trim();
  let ok = true;
  const setErr = (field, msg)=>{ $(`.error[data-for="${field}"]`).textContent = msg || ''; if(msg) ok=false; };
  setErr('name'); setErr('department'); setErr('joiningDate');
  if(name.length<2) setErr('name','Please enter a valid name');
  if(department.length<2) setErr('department','Enter a department');
  if(!validateDate(joiningDate)) setErr('joiningDate','Use dd-MM-yyyy');
  if(!ok){ Toast.warn('Fix form errors'); return; }

  const r = await fetch(`${API}/employees`, {
    method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify({ name, department, joiningDate })
  });
  if(r.status===201){ $('#addForm').reset(); Toast.ok('Employee added'); fetchEmployees(); fetchReport(); }
  else { Toast.err('Add failed'); }
};

// ===== Attendance Modal with Calendar =====
function invalidateMonthCache(empId, d){
  const key = `${empId}:${d.getFullYear()}-${d.getMonth()+1}`;
  ATT_CACHE.delete(key);
}

async function getMonthData(empId, year, monthIndex){
  const key = `${empId}:${year}-${monthIndex+1}`;
  if(ATT_CACHE.has(key)) return ATT_CACHE.get(key);

  // attendance
  const r1 = await fetch(`${API}/attendance?employeeId=${empId}`);
  const attJson = await r1.json();
  const att = Array.isArray(attJson) ? attJson : [];

  // leaves
  const r2 = await fetch(`${API}/leaves?employeeId=${empId}`);
  const lvJson = await r2.json();
  const lv = Array.isArray(lvJson) ? lvJson : [];

  const out = {attendance: att, leaves: lv};
  ATT_CACHE.set(key, out);
  return out;
}

async function openAttendanceModal(empId){
  const emp = EMPLOYEES.find(x=>String(x.id)===String(empId));
  $('#modalTitle').textContent = `Attendance — #${empId} ${emp? '· '+emp.name:''}`;

  const now = new Date();
  const body = document.createElement('div');

  const bar = document.createElement('div');
  bar.className = 'calbar';
  const monthSel = document.createElement('input'); monthSel.type='month'; monthSel.value = fmtMonthInput(now);
  const refreshBtn = Object.assign(document.createElement('button'),{textContent:'Refresh', className:'secondary'});
  bar.appendChild(monthSel); bar.appendChild(refreshBtn);
  body.appendChild(bar);

  const calWrap = document.createElement('div'); body.appendChild(calWrap);

  async function render(){
    calWrap.innerHTML = '';
    const [y,m] = monthSel.value.split('-').map(Number);
    const {start, end} = monthRange(y, m-1);
    const md = await getMonthData(empId, y, m-1);
    const presentSet = new Set((md.attendance||[]).map(a=>a.date));

    // expand leaves into date map with type
    const leaveMap = new Map();
    (md.leaves||[]).forEach(L=>{
      const from = parseDDMMYYYY(L.from);
      const to = parseDDMMYYYY(L.to);
      for(let d=new Date(from); d<=to; d.setDate(d.getDate()+1)){
        const key = todayDDMMYYYY(d);
        leaveMap.set(key, (L.type||'').toUpperCase()); // last wins
      }
    });

    // header DOW
    const cal = document.createElement('div'); cal.className='calendar';
    ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'].forEach(d=>{
      const h = document.createElement('div'); h.className='dow'; h.textContent=d; cal.appendChild(h);
    });

    // pad first day
    const pad = start.getDay();
    for(let i=0;i<pad;i++){ const empty = document.createElement('div'); cal.appendChild(empty); }

    for(let d=new Date(start); d<=end; d.setDate(d.getDate()+1)){
      const cell = document.createElement('div');
      cell.className = 'day';
      const isWknd = d.getDay()===0 || d.getDay()===6;
      if(isWknd) cell.classList.add('wk');
      const ds = todayDDMMYYYY(d);
      const p = document.createElement('div'); p.className='dnum'; p.textContent = d.getDate();
      cell.appendChild(p);

      if(presentSet.has(ds)){
        cell.classList.add('p');
        cell.insertAdjacentHTML('beforeend','<span class="pill ok">Present</span>');
      } else if (leaveMap.has(ds)){
        const t = leaveMap.get(ds);
        cell.classList.add(t==='UNPAID'?'u':'l');
        cell.insertAdjacentHTML('beforeend', `<span class="pill ${t==='UNPAID'?'err':'warn'}">${t}</span>`);
      }

      cal.appendChild(cell);
    }

    calWrap.appendChild(cal);
  }

  refreshBtn.onclick = ()=>{ ATT_CACHE.clear(); render(); };
  monthSel.onchange = render;

  const modalBody = $('#modalBody'); modalBody.innerHTML=''; modalBody.appendChild(body);
  const dlg = $('#modal'); dlg.showModal();
  render();
}
$('#modalClose').onclick = ()=>$('#modal').close();
$('#modalOk').onclick = ()=>$('#modal').close();

// ===== Filters =====
$('#search').addEventListener('input', e=>{ FILTER.q = e.target.value.trim().toLowerCase(); renderEmployees(); });
$('#deptFilter').addEventListener('change', e=>{ FILTER.dept = e.target.value; renderEmployees(); });

// ===== Report helpers =====
$('#refreshReport').onclick = fetchReport;
$('#exportCsv').onclick = ()=>{
  try{
    const raw = $('#report').textContent.trim();
    if(!raw){ Toast.warn('No report to export'); return; }
    const obj = JSON.parse(raw);
    const items = Array.isArray(obj) ? obj : [obj];
    const flatten = (o,prefix='')=>Object.entries(o).reduce((acc,[k,v])=>{
      const key = prefix?`${prefix}.${k}`:k;
      if(v && typeof v==='object' && !Array.isArray(v)) Object.assign(acc, flatten(v,key));
      else acc[key] = Array.isArray(v)? v.join('|') : v;
      return acc;
    },{});
    const flat = items.map(x=>flatten(x));
    const headers = [...new Set(flat.flatMap(o=>Object.keys(o)))];
    const rows = [headers.join(',')];
    flat.forEach(o=>rows.push(headers.map(h=>csvCell(o[h])).join(',')));
    downloadBlob(rows.join('\n'),'report.csv','text/csv;charset=utf-8');
    Toast.ok('CSV exported');
  }catch(e){ console.error(e); Toast.err('Export failed'); }
};

// ===== Leave Management =====
$('#leaveForm').onsubmit = async (ev)=>{
  ev.preventDefault();
  const employeeId = $('#leaveEmployee').value;
  const type = $('#leaveType').value;
  const from = $('#leaveFrom').value.trim();
  const to = $('#leaveTo').value.trim();
  const reason = $('#leaveReason').value.trim();
  let ok=true;
  const setErr=(f,m)=>{ $(`.error[data-for="${f}"]`).textContent = m||''; if(m) ok=false; };
  setErr('leaveEmployee'); setErr('leaveType'); setErr('leaveFrom'); setErr('leaveTo');
  if(!employeeId) setErr('leaveEmployee','Select employee');
  if(!type) setErr('leaveType','Select leave type');
  if(!validateDate(from)) setErr('leaveFrom','Use dd-MM-yyyy');
  if(!validateDate(to)) setErr('leaveTo','Use dd-MM-yyyy');
  if(ok && parseDDMMYYYY(from) > parseDDMMYYYY(to)){ setErr('leaveTo','To must be after From'); ok=false; }
  if(!ok){ Toast.warn('Fix leave form'); return; }

  const r = await fetch(`${API}/leaves`, {
    method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify({ employeeId, type, from, to, reason })
  });
  if(r.ok){ Toast.ok('Leave applied'); $('#leaveForm').reset(); await fetchLeaves(); ATT_CACHE.clear(); }
  else Toast.err('Leave apply failed');
};

function renderLeaveTable(){
  const tb = $('#leaveTable tbody'); tb.innerHTML='';
  if(!LEAVES.length){ $('#leaveEmpty').style.display='block'; return; }
  $('#leaveEmpty').style.display='none';
  LEAVES.forEach(L=>{
    const emp = EMPLOYEES.find(e=>String(e.id)===String(L.employeeId));
    const tr = document.createElement('tr');
    const status = (L.status || 'PENDING').toUpperCase();
    const isPending = status === 'PENDING';
    tr.innerHTML = `
      <td>${L.id ?? ''}</td>
      <td>#${L.employeeId} ${emp ? '— ' + escapeHtml(emp.name) : ''}</td>
      <td>${L.type}</td>
      <td>${L.from}</td>
      <td>${L.to}</td>
      <td>${status}</td>
      <td>
        ${isPending
          ? `<button class="secondary" data-approve="${L.id}">Approve</button>
             <button class="secondary" data-reject="${L.id}">Reject</button>`
          : `<span class="pill ${status==='APPROVED'?'ok':'warn'}">${status}</span>`
        }
      </td>
    `;
    tb.appendChild(tr);
  });

  $$('button[data-approve]').forEach(b=>{
    b.onclick = async ()=>{
      const id = b.getAttribute('data-approve');
      const r = await fetch(`${API}/leaves/decision`, {
        method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({ leaveId:id, status:'APPROVED' })
      });
      if(r.ok){ Toast.ok('Leave approved'); await fetchLeaves(); ATT_CACHE.clear(); }
      else Toast.err('Action failed');
    };
  });
  $$('button[data-reject]').forEach(b=>{
    b.onclick = async ()=>{
      const id = b.getAttribute('data-reject');
      const r = await fetch(`${API}/leaves/decision`, {
        method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({ leaveId:id, status:'REJECTED' })
      });
      if(r.ok){ Toast.warn('Leave rejected'); await fetchLeaves(); ATT_CACHE.clear(); }
      else Toast.err('Action failed');
    };
  });
}
$('#refreshLeaves').onclick = fetchLeaves;

// ===== Salary & Payslip =====
$('#calcSalary').onclick = async ()=>{
  try {
    const empId = $('#payEmp').value;
    const monthVal = $('#payMonth').value;
    const rateRaw = $('#payRate').value;
    const rate = Number(rateRaw);

    if (!empId) { Toast.warn('Select employee'); return; }
    if (!monthVal) { Toast.warn('Select month'); return; }
    if (!Number.isFinite(rate) || rate < 0) { Toast.warn('Enter a valid per-day rate'); return; }

    const [y, m] = monthVal.split('-').map(Number);
    const { start, end } = monthRange(y, m - 1);

    const md = await getMonthData(empId, y, m - 1);
    const attendance = new Set((md.attendance || []).map(a => a.date));
    const leaves = (md.leaves || []).filter(x => (x.status || 'PENDING').toUpperCase() === 'APPROVED');

    // working days in selected month (Mon–Fri)
    const workingDates = [];
    for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
      const wd = d.getDay(); // 0 Sun ... 6 Sat
      if (wd === 0 || wd === 6) continue;
      workingDates.push(todayDDMMYYYY(d));
    }

    // count present
    let presentDays = workingDates.filter(ds => attendance.has(ds)).length;

    // expand leaves across date range, only for working days
    let paidLeaveDays = 0, unpaidLeaveDays = 0, halfDays = 0;
    const workingSet = new Set(workingDates);
    for (const L of leaves) {
      const from = parseDDMMYYYY(L.from);
      const to = parseDDMMYYYY(L.to);
      for (let d = new Date(from); d <= to; d.setDate(d.getDate() + 1)) {
        const ds = todayDDMMYYYY(d);
        if (!workingSet.has(ds)) continue; // ignore weekends
        // If both present and leave happen to exist same day, prefer Present
        if (attendance.has(ds)) continue;

        const type = (L.type || '').toUpperCase();
        if (type === 'UNPAID') unpaidLeaveDays += 1;
        else if (type === 'HALF') halfDays += 1; // 0.5 unpaid
        else paidLeaveDays += 1; // PAID, SICK, WFH
      }
    }

    const netPaidDays   = presentDays + paidLeaveDays;   // HALF doesn’t add paid time
    const netUnpaidDays = unpaidLeaveDays + (halfDays * 0.5);

    const gross     = netPaidDays * rate;
    const deduction = netUnpaidDays * rate;
    const net       = gross - deduction;

    const emp = EMPLOYEES.find(e => String(e.id) === String(empId));
    const preview = {
      employee      : `#${empId} — ${emp ? emp.name : ''}`,
      month         : monthVal,
      rate          : rate,
      workingDays   : workingDates.length,
      presentDays,
      paidLeaveDays,
      halfDays,
      unpaidLeaveDays,
      gross,
      deduction,
      net
    };
    $('#salaryPreview').textContent = JSON.stringify(preview, null, 2);
    Toast.ok('Calculated');
  } catch (err) {
    console.error(err);
    Toast.err('Salary calculation failed');
  }
};

$('#printPayslip').onclick = ()=>{
  const txt = $('#salaryPreview').textContent.trim();
  if(!txt){ Toast.warn('Calculate first'); return; }
  const data = JSON.parse(txt);
  const win = window.open('', '_blank');
  const style = `
    <style>
      body{font-family:Arial,Helvetica,sans-serif;padding:24px}
      .box{max-width:720px;margin:0 auto;border:1px solid #ddd;border-radius:10px;padding:18px}
      h2{margin:0 0 8px}
      .muted{color:#555}
      table{width:100%;border-collapse:collapse;margin-top:12px}
      th,td{padding:10px;border-bottom:1px solid #eee;text-align:left}
      .right{text-align:right}
    </style>`;
  const html = `
    <html><head><title>Payslip</title>${style}</head><body>
    <div class="box">
      <h2>Payslip</h2>
      <div class="muted">Generated on ${new Date().toLocaleString()}</div>
      <table>
        <tr><th>Employee</th><td>${escapeHtml(data.employee)}</td></tr>
        <tr><th>Month</th><td>${escapeHtml(data.month)}</td></tr>
        <tr><th>Per-Day Rate</th><td>${data.rate}</td></tr>
        <tr><th>Working Days</th><td>${data.workingDays}</td></tr>
        <tr><th>Present Days</th><td>${data.presentDays}</td></tr>
        <tr><th>Paid Leave Days</th><td>${data.paidLeaveDays}</td></tr>
        <tr><th>Half Days (0.5 unpaid)</th><td>${data.halfDays}</td></tr>
        <tr><th>Unpaid Leave Days</th><td>${data.unpaidLeaveDays}</td></tr>
        <tr><th>Gross</th><td class="right"><strong>${Number(data.gross).toFixed(2)}</strong></td></tr>
        <tr><th>Deduction</th><td class="right">${Number(data.deduction).toFixed(2)}</td></tr>
        <tr><th>Net Pay</th><td class="right"><strong>${Number(data.net).toFixed(2)}</strong></td></tr>
      </table>
    </div>
    <script>window.onload=()=>{window.print();}</script>
    </body></html>`;
  win.document.write(html); win.document.close();
};

// ===== Init =====
$('#refreshReport').onclick = fetchReport;
$('#modalClose').onclick = ()=>$('#modal').close();
$('#modalOk').onclick = ()=>$('#modal').close();
$('#search').addEventListener('input', e=>{ FILTER.q = e.target.value.trim().toLowerCase(); renderEmployees(); });
$('#deptFilter').addEventListener('change', e=>{ FILTER.dept = e.target.value; renderEmployees(); });

(async function init(){
  // Prefill payslip month = current
  $('#payMonth').value = fmtMonthInput(new Date());
  await fetchEmployees();
  await fetchReport();
  await fetchLeaves();
})();
