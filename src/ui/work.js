'use strict';
// 会话、用量、代码、审查、问资料. A button with data-w="name" runs ACTS.name.
const ACTS = {};
const nf = n => n >= 1e9 ? (n / 1e9).toFixed(1) + 'B' : n >= 1e6 ? (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'K' : String(n);
const usd = n => '$' + (n >= 100 ? Math.round(n).toLocaleString('en') : n.toFixed(2));
const shown = page => !$('#' + page).hidden;
let again = 0; // the timer of a page that waits for something
const later = (page, ms) => { clearTimeout(again); again = setTimeout(() => { if (shown(page)) PAGES[page]().catch(fail); }, ms); };
const copy = async text => { await navigator.clipboard.writeText(text); toast('已复制'); };

// openRef goes to where something comes from: page/<id>, task/<id>, todo/<id>, note/<id>, msg/<platform>|<chat>|<id>, report/<day>, review/<id>.
async function openRef(ref) {
  const [kind, ...rest] = decodeURIComponent(ref.replace(/^#/, '')).split('/'), id = rest.join('/');
  if (!leaving()) return;
  if (kind === 'page') await openPage(id);
  else if (kind === 'task') { show('agent'); await pick(+id); }
  else if (kind === 'todo') { tsel = +id; await go('todos'); }
  else if (kind === 'note') { await go('notes'); const n = notes.find(x => x.id === id); if (n) openNote(n); }
  else if (kind === 'report') { await go('report'); if ($('#rdate').value !== id) { $('#rdate').value = id; await changeReport(); } }
  else if (kind === 'review') { rsel = +id; await go('code'); }
  else if (kind === 'automation') { asel = {kind: '', id: 0}; await go('automation'); }
  else if (kind === 'settings') { part = id; await go('settings'); }
  else if (kind === 'msg') {
    const [platform, c, m] = id.split('|');
    chat = {platform, chat: c}; $('#q').value = '';
    await go('messages');
    const el = document.querySelector(`#stream [data-msg="${CSS.escape(m)}"]`);
    if (el) { el.classList.add('found'); el.scrollIntoView({block: 'center'}); } else toast('这条消息比较早，不在最近 200 条里');
  }
}
ACTS.ref = b => openRef(b.dataset.ref);
ACTS.copy = b => copy(b.dataset.text);

/* 会话和用量 */
let sess = null;
const pref = (k, all, def) => all.includes(localStorage[k]) ? localStorage[k] : def;
const TOOL = {claude: 'Claude', codex: 'Codex'};
const NOW_TEXT = {busy: '在干活', idle: '开着，等你', recent: '刚刚有动静'};
const segment = (name, all, now) => h`<fieldset class="seg"><legend class="off">${name}</legend>${Object.entries(all).map(([k, v]) => h`<label><input type="radio" name="${name}" value="${k}" ${k === now && 'checked'} data-seg>${v}</label>`)}</fieldset>`;
PAGES.sessions = async () => {
  if (!sess) put($('#sessions'), h`<h1>会话</h1><p class="sub">第一次要读一遍本机的会话记录，稍等。</p>`);
  sess = await api('GET', '/ui/sessions');
  drawSessions();
  later('sessions', sess.Reading ? 1500 : 20000);
};
function drawSessions() {
  const view = pref('sview', ['list', 'usage'], 'list'), which = pref('swhich', ['live', 'mine', 'all'], 'mine');
  const all = sess.Sessions, live = all.filter(s => s.Now);
  const rows = which === 'live' ? live : which === 'mine' ? all.filter(s => !s.Headless && !s.Task && (s.Title || s.Output || s.Now)) : all;
  const row = s => h`<li class="sess ${s.Now}"><i class="state" aria-hidden="true"></i><div><p class="from"><b>${s.Title || '没有标题'}</b><small>${NOW_TEXT[s.Now] || moment(s.Seen)}</small></p><p class="sub">${[nm(s.Repo), s.Branch !== 'HEAD' && s.Branch, TOOL[s.Tool], s.Model.replace(/^claude-|\[1m\]$/g, '')].filter(Boolean).join('，')}${s.Output > 0 && h`，输出 ${nf(s.Output)}${s.Priced && s.Cost >= .01 && `，约 ${usd(s.Cost)}`}`}</p></div><div class="tools">${
    s.Task > 0 ? h`<button type="button" class="act" data-id="${s.Task}">${s.Task} 号任务</button>` : h`<button type="button" class="act" data-w="copy" data-text="${s.Command}" title="${s.Command}">复制恢复命令</button>`}${!s.Headless && h`<button type="button" class="act" data-w="learn" data-tool="${s.Tool}" data-session="${s.ID}">整理成知识</button>`}</div></li>`;
  swap($('#sessions'), h`<header class="tools"><h1>${view === 'list' ? '会话' : '用量'}</h1>${segment('sview', {list: '会话', usage: '用量'}, view)}<span class="sp"></span>${sess.Reading && h`<span class="chip">正在读会话记录${sess.Total > 0 && ` ${sess.Done} / ${sess.Total}`}</span>`}${
    view === 'list' ? segment('swhich', {live: `正在跑 ${live.length}`, mine: '我开的', all: '全部'}, which) : segment('umetric', {Cost: '费用', Output: '输出 token'}, pref('umetric', ['Cost', 'Output'], 'Cost'))}</header>${
    sess.Problem && h`<p class="note stop">有些记录没读出来：${line(sess.Problem, 300)}</p>`}${
    view === 'usage' ? usagePart() : rows.length ? h`<ul class="mailbox">${rows.slice(0, 120).map(row)}</ul>${rows.length > 120 && h`<p class="sub">只列最近 120 个。</p>`}` : h`<div class="empty"><h2>${which === 'live' ? '现在没有会话在跑' : '还没有会话'}</h2><p class="sub">在终端里开的 Claude Code 和 Codex 都会出现在这里。</p></div>`}`);
}
function usagePart() {
  const metric = pref('umetric', ['Cost', 'Output'], 'Cost'), val = u => metric === 'Cost' ? u.Cost : u.Tokens.Output, fmt = metric === 'Cost' ? usd : nf;
  const U = sess.Usage, sum = rows => rows.reduce((a, u) => a + val(u), 0), days = Array.from({length: 30}, (_, i) => dayOf(i - 29, Date.now()));
  const by = key => { const m = new Map(); for (const u of U) { const k = key(u) || '不知道'; const x = m.get(k) || {k, n: 0, unpriced: false}; x.n += val(u); x.unpriced ||= !u.Priced; m.set(k, x); } return [...m.values()].sort((a, b) => b.n - a.n); };
  const table = (name, rows) => { const top = Math.max(...rows.map(r => r.n), 1e-9); return h`<section class="card"><h2>${name}</h2><table class="bars"><thead class="off"><tr><th scope="col">${name}</th><th scope="col">占比</th><th scope="col">数值</th></tr></thead><tbody>${rows.slice(0, 10).map(r => h`<tr><th scope="row">${r.k}</th><td><svg class="bar1" height="8" aria-hidden="true"><rect width="${Math.max(.5, r.n / top * 100)}%" height="8" rx="4"/></svg></td><td class="num">${metric === 'Cost' && r.unpriced && !r.n ? '没有单价' : fmt(r.n)}</td></tr>`)}</tbody></table></section>`; };
  if (!U.length) return h`<div class="empty"><h2>最近 30 天没有用量</h2></div>`;
  const per = days.map(d => ({d, n: sum(U.filter(u => u.Day === d))})), max = Math.max(...per.map(p => p.n), 1e-9);
  const W = 900, H = 190, w = W / 30, y = n => H - n / max * (H - 14);
  const name = d => `${+d.slice(5, 7)}月${+d.slice(8)}日`;
  const task = sum(U.filter(u => u.Task)), missing = U.some(u => !u.Priced);
  return h`<div class="sums"><p><small>今天</small><b>${fmt(per[29].n)}</b></p><p><small>最近 7 天</small><b>${fmt(per.slice(-7).reduce((a, p) => a + p.n, 0))}</b></p><p><small>最近 30 天</small><b>${fmt(sum(U))}</b></p><p><small>其中 agent 任务</small><b>${fmt(task)}</b></p></div>
  <section class="card"><h2>每天${metric === 'Cost' ? '费用' : '输出 token'}</h2><div class="daychart"><svg viewBox="0 0 ${W} ${H + 24}" role="img" aria-label="最近 30 天每天的${metric === 'Cost' ? '费用' : '输出 token'}，最高 ${fmt(max)}">
    <line class="grid" x1="0" x2="${W}" y1="14" y2="14"/><text x="0" y="9">${fmt(max)}</text><line class="grid" x1="0" x2="${W}" y1="${H}" y2="${H}"/>${per.map((p, i) => h`<g class="day" tabindex="0" data-tip="${name(p.d)}　${fmt(p.n)}" aria-label="${name(p.d)} ${fmt(p.n)}"><rect class="hit" x="${i * w}" y="0" width="${w}" height="${H}"/>${p.n > 0 && h`<path d="M${i * w + 4} ${H}V${Math.min(H - 1, y(p.n) + 4)}q0 -4 4 -4h${w - 16}q4 0 4 4V${H}z"/>`}</g>${i % 7 === 1 && h`<text x="${i === 29 ? W : i * w + w / 2}" y="${H + 18}" text-anchor="${i === 29 ? 'end' : 'middle'}">${name(p.d)}</text>`}`)}</svg><output id="daytip" hidden></output></div>
    <details><summary>看数字</summary><div class="wrap"><table class="hist"><thead><tr><th scope="col">日期</th><th scope="col">输入</th><th scope="col">缓存读</th><th scope="col">缓存写</th><th scope="col">输出</th><th scope="col">费用</th></tr></thead><tbody>${[...days].reverse().map(d => { const r = U.filter(u => u.Day === d), t = k => nf(r.reduce((a, u) => a + u.Tokens[k], 0)); return r.length > 0 && h`<tr><td>${name(d)}</td><td>${t('Input')}</td><td>${t('CacheRead')}</td><td>${nf(r.reduce((a, u) => a + u.Tokens.Cache5m + u.Tokens.Cache1h, 0))}</td><td>${t('Output')}</td><td>${usd(r.reduce((a, u) => a + u.Cost, 0))}</td></tr>`; })}</tbody></table></div></details></section>
  <div class="pair">${table('按仓库', by(u => nm(u.Repo)))}${table('按模型', by(u => u.Model))}</div>
  <p class="sub">费用按 Anthropic 公开的 API 单价估算，用订阅时不是实际扣款。${missing && '没有单价的模型（例如 Codex 用的）只算 token，不算钱。'}</p>`;
}
function tip(e) {
  const g = e.target.closest?.('.day'), out = $('#daytip');
  if (!out) return;
  out.hidden = !g;
  if (!g) return;
  out.textContent = g.dataset.tip;
  const box = out.parentElement.getBoundingClientRect(), r = g.getBoundingClientRect();
  out.style.left = Math.min(Math.max(r.left + r.width / 2 - box.left, 60), box.width - 60) + 'px';
}

/* 代码 */
let code = null, csel = '', rsel = 0, reviews = [], mrs = {}, picked = new Set();
const CI = {success: '通过', failed: '没过', running: '在跑', pending: '排队', canceled: '取消了', skipped: '跳过', manual: '等手动', created: '刚建'};
PAGES.code = async () => {
  [code, reviews] = await Promise.all([api('GET', '/ui/code'), api('GET', '/ui/reviews')]);
  if (rsel) csel = reviews.find(r => r.ID === rsel)?.Value.Repo || csel;
  if (!code.some(r => r.Name === csel)) csel = code.some(r => r.Name === localStorage.repo) ? localStorage.repo : code[0]?.Name || '';
  drawCode();
  loadMRs();
  if (reviews.some(r => r.Value.State === 'running')) later('code', 3000);
};
async function loadMRs() {
  const r = code.find(x => x.Name === csel);
  if (!r?.Host || !r.Token || mrs[csel] && Date.now() - mrs[csel].at < 60e3) return;
  const name = csel;
  try { mrs[name] = {...await api('GET', '/ui/code/mrs?' + new URLSearchParams({repo: name})), at: Date.now()}; } catch (e) { if (e.status === 401) throw e; mrs[name] = {MRs: [], error: e.status ? e.message : '连不上后台', at: Date.now()}; }
  if (shown('code') && name === csel) drawCode();
}
function drawCode() {
  const r = code.find(x => x.Name === csel);
  swap($('#rlist'), h`<ul class="rows">${code.map(x => h`<li><button type="button" data-w="repo" data-name="${x.Name}" ${x.Name === csel && h`aria-current="true"`}><b>${nm(x.Name)}</b><small>${[x.Branch || '没有检出分支', x.DirtyCount > 0 && `${x.DirtyCount} 个文件没提交`].filter(Boolean).join('，')}</small></button></li>`)}</ul>`);
  if (!r) return put($('#cfile'), h`<div class="empty"><h2>没有仓库</h2><p class="sub">加一个，agent 才有地方干活。</p><button type="button" class="act go" data-w="ref" data-ref="#settings/repos">加仓库</button></div>`);
  const m = mrs[r.Name], own = reviews.filter(x => x.Value.Repo === r.Name).slice(0, 8), busy = k => own.some(x => x.Value.State === 'running' && k(x.Value));
  const mrRow = x => { const wait = x.reviewers?.some(u => u.username === m.Me); const p = x.head_pipeline; return h`<li class="line ${wait && 'hot'}"><div><p><b>!${x.iid} ${x.title}</b>${wait && h`<span class="tag">等你审</span>`}${x.draft && h`<span class="tag">草稿</span>`}</p><p class="sub">${[x.author?.name, `${x.source_branch} 进 ${x.target_branch}`, p && `CI ${CI[p.status] || p.status}`, x.has_conflicts && '有冲突', moment(x.updated_at)].filter(Boolean).join('，')}</p></div><a class="act" href="${/^https?:/.test(x.web_url) ? x.web_url : ''}" target="_blank" rel="noreferrer">打开</a><button type="button" class="act" data-w="review" data-mr="${x.iid}" ${busy(c => c.MR === x.iid) && 'disabled'}>审查</button></li>`; };
  const branches = r.Branches.filter(b => !b.Name.startsWith('agent/review-')), old = branches.slice(12);
  const branch = b => h`<li class="line"><div><p><b>${b.Name}</b>${b.Current && h`<span class="tag">当前</span>`}${b.Name === r.Base && h`<span class="tag">基线</span>`}</p><p class="sub">${[b.Subject, moment(b.At), b.Ahead > 0 && `${b.Ahead} 个提交没推`, b.Behind > 0 && `落后远端 ${b.Behind} 个`, b.Gone && '远端已删', !b.Upstream && '只在本地'].filter(Boolean).join('，')}</p></div>${b.Task > 0 && h`<button type="button" class="act" data-id="${b.Task}">${b.Task} 号任务</button>`}${b.Name !== r.Base && h`<button type="button" class="act" data-w="review" data-branch="${b.Name}" ${busy(c => !c.MR && c.Branch === b.Name) && 'disabled'}>审查</button>`}</li>`;
  const at = $('#cfile .scroll')?.scrollTop, same = $('#cfile .scroll')?.dataset.repo === r.Name;
  swap($('#cfile'), h`<div class="scroll" data-repo="${r.Name}"><div class="head"><h2>${nm(r.Name)}</h2><p class="sub">${r.Branch ? `现在在 ${r.Branch}` : '没有检出分支'}，基线 ${r.Base}</p></div>
    ${r.Problem && h`<p class="note stop">${r.Problem}</p>`}
    ${own.length > 0 && sec('审查', h`${own.map(reviewCard)}`)}
    ${r.DirtyCount > 0 && fold(`${r.DirtyCount} 个文件没提交`, h`<ul class="files">${r.Dirty.map(f => h`<li class="path">${f}</li>`)}</ul>${r.DirtyCount > r.Dirty.length && h`<p class="sub">还有 ${r.DirtyCount - r.Dirty.length} 个</p>`}`)}
    ${r.Host && sec('开着的合并请求', !r.Token ? h`<p class="sub">填一个 ${r.Host} 的 token，就能看到合并请求、CI 和谁在等你审。<button type="button" class="link" data-w="ref" data-ref="#settings/sources">去设置</button></p>` : !m ? h`<p class="sub">正在问 ${r.Host}……</p>` : m.error ? h`<p class="note stop">${m.error}</p>` : m.MRs.length ? h`<ul class="lines">${[...m.MRs].sort((a, b) => !!b.reviewers?.some(u => u.username === m.Me) - !!a.reviewers?.some(u => u.username === m.Me)).map(mrRow)}</ul>` : h`<p class="sub">没有开着的。</p>`)}
    ${sec('分支', h`<ul class="lines">${branches.slice(0, 12).map(branch)}</ul>${old.length > 0 && h`<details><summary>更早的 ${old.length} 个</summary><ul class="lines">${old.map(branch)}</ul></details>`}`)}</div>`);
  if (same) $('#cfile .scroll').scrollTop = at;
}
function reviewCard({ID, Value: c}) {
  const open = ID === rsel || c.State === 'running', hot = c.Findings.filter(f => f.Blocking).length;
  const what = {running: '正在看', failed: '没做完', done: c.Findings.length ? `${c.Findings.length} 个问题${hot ? `，${hot} 个要修` : ''}` : '没发现问题'}[c.State];
  return h`<details class="rev ${c.State}" ${open && 'open'}><summary data-w="openreview" data-review="${ID}"><b>${c.Title}</b><small>${what}，${moment(c.At)}</small></summary>${
    c.State === 'running' ? h`<p class="sub">只读审查，不改任何文件。完成后会进收件箱，可以先去忙别的。</p>` : h`${c.Problem && h`<p class="note stop">${c.Problem}</p>`}<ul class="finds">${c.Findings.map((f, i) => h`<li><label><input type="checkbox" data-find="${ID}/${i}" ${picked.has(`${ID}/${i}`) && 'checked'} ${f.Posted && 'disabled'}><span><b class="${f.Blocking && 'bad'}">${f.Blocking ? '要修' : '提醒'}</b> <span class="path">${f.file}${f.line > 0 && `:${f.line}`}</span>${f.Posted && h`<span class="tag">已发</span>`}<br>${f.problem}<br><small>触发：${f.input}</small></span></label></li>`)}</ul><div class="tools">${
      c.Findings.length > 0 && h`${c.MR > 0 && h`<button type="button" class="act" data-w="comment" data-review="${ID}">把选中的发成评论</button>`}<button type="button" class="act" data-w="fix" data-review="${ID}">把选中的交给 agent 修</button>`}<span class="sp"></span><button type="button" class="quiet" data-w="dropreview" data-review="${ID}">删掉这次审查</button></div>`}</details>`;
}
const pickedOf = id => [...picked].filter(p => p.startsWith(id + '/')).map(p => +p.split('/')[1]);
ACTS.repo = async b => { csel = b.dataset.name; rsel = 0; localStorage.repo = csel; drawCode(); await loadMRs(); };
ACTS.review = async b => { const r = await api('POST', '/ui/reviews', {Repo: csel, Branch: b.dataset.branch || '', MR: +b.dataset.mr || 0}); rsel = r.ID; toast('开始审查，只读，不改文件'); await PAGES.code(); $('#cfile .scroll').scrollTop = 0; };
ACTS.openreview = b => { rsel = rsel === +b.dataset.review ? 0 : +b.dataset.review; };
ACTS.fix = async b => {
  const {Value: c} = reviews.find(r => r.ID === +b.dataset.review), all = pickedOf(b.dataset.review);
  if (!all.length) return toast('先勾选要修的问题');
  write('agent', `修好 ${c.Title} 审查出的问题：\n` + all.map(i => c.Findings[i]).map(f => `- ${f.file}${f.line ? ':' + f.line : ''} ${f.problem}（触发：${f.input}）`).join('\n'), {Repo: c.Repo});
};
ACTS.comment = async b => {
  const all = pickedOf(b.dataset.review);
  if (!all.length) return toast('先勾选要发的问题');
  if (!sure(b, `发 ${all.length} 条，同事会看到`)) return;
  await api('POST', `/ui/reviews/${b.dataset.review}/comment`, {Findings: all});
  all.forEach(i => picked.delete(`${b.dataset.review}/${i}`));
  toast('评论发出去了'); await PAGES.code();
};
ACTS.dropreview = async b => { if (!sure(b, '再点一次就删掉')) return; await api('POST', `/ui/reviews/${b.dataset.review}/delete`, {}); await PAGES.code(); };
// sure asks by changing the button; the second click means yes.
function sure(b, text) {
  if (b.dataset.sure) return true;
  b.dataset.sure = 1; b.textContent = text; b.classList.add('stop');
  return false;
}

/* 问资料 */
let answer = null, askedFor = '';
PAGES.ask = async () => { $('#askmodel').checked = localStorage.askmodel === '1'; $('#askq').focus(); drawAnswer(); };
async function askAbout(q) {
  q = q.trim();
  if (!q) return;
  $('#askq').value = askedFor = q; answer = null;
  const model = $('#askmodel').checked;
  put($('#answer'), h`<p class="sub">${model ? '在找，找到后请 Claude 组织回答……' : '在找……'}</p>`);
  $('#asksend').disabled = true;
  try { const r = await api('POST', '/ui/ask', {Q: q, Model: model}); if (q === askedFor) { answer = r; drawAnswer(); } }
  catch (e) { put($('#answer'), ''); throw e; } finally { $('#asksend').disabled = false; }
}
function drawAnswer() {
  if (!answer) return put($('#answer'), askedFor ? '' : h`<p class="sub">例如：上周谁说过限额的事？发版改到哪天了？退款是怎么算的？</p>`);
  const a = answer, KIND = {page: '知识库', message: '消息', todo: '待办', note: '笔记', task: 'agent 任务'};
  put($('#answer'), h`${a.Sentences.length > 0 && h`<div class="reply">${a.Sentences.map(s => h`<p>${s.text}${s.sources.map(n => h`<button type="button" class="cite" data-w="cite" data-n="${n}" aria-label="来源 ${n}">${n}</button>`)}</p>`)}</div>`}${a.Problem && h`<p class="note">${a.Problem}</p>`}${
    a.Sources.length ? h`<h2>${a.Sentences.length ? '依据' : `找到 ${a.Sources.length} 条`}</h2><ol class="srcs">${a.Sources.map((s, i) => h`<li data-src="${i + 1}"><button type="button" data-w="ref" data-ref="${s.Ref}"><small>${[KIND[s.Kind], s.Who, s.Kind === 'task' || s.Kind === 'page' ? nm(s.Where) : s.Where, moment(s.At)].filter(Boolean).join('，')}</small>${s.Title && h`<b>${s.Title}</b>`}<span>${line(s.Text, 260)}</span></button></li>`)}</ol>` : h`<div class="empty"><h2>没找到</h2><p class="sub">换个说法，或者去掉时间再试。只搜知识库、收到过的消息、待办、笔记和 agent 任务。</p></div>`}<div class="tools dig">${a.Sentences.some(s => s.sources.some(n => a.Sources[n - 1].Kind !== 'page')) && h`<button type="button" class="act" data-w="keepanswer">存进知识库</button>`}<label for="digrepo">答案在代码里？</label><select id="digrepo">${S.Repos.map(r => h`<option value="${r}" ${r === localStorage.repo && 'selected'}>${nm(r)}</option>`)}</select><button type="button" class="act" data-w="dig">让 Claude 去查</button></div>`);
}
ACTS.cite = b => { const el = b.closest('main').querySelector(`[data-src="${b.dataset.n}"]`); if (!el) return; const more = el.querySelector('details'); if (more) more.open = true; el.scrollIntoView({block: 'center', behavior: 'smooth'}); el.classList.add('found'); setTimeout(() => el.classList.remove('found'), 1600); };

function startWork() {
  document.addEventListener('click', async e => {
    const b = e.target.closest('[data-w]');
    if (!b || b.disabled) return;
    try { await ACTS[b.dataset.w](b, e); } catch (x) { fail(x); }
  });
  document.addEventListener('change', e => {
    const t = e.target;
    if (t.matches('[data-seg]')) { localStorage[t.name] = t.value; drawSessions(); }
    else if (t.dataset.find) picked[t.checked ? 'add' : 'delete'](t.dataset.find);
  });
  for (const type of ['pointermove', 'focusin']) $('#sessions').addEventListener(type, tip);
  $('#sessions').addEventListener('pointerleave', () => { if ($('#daytip')) $('#daytip').hidden = true; });
  $('#askform').addEventListener('submit', e => { e.preventDefault(); askAbout($('#askq').value).catch(fail); });
  $('#askmodel').addEventListener('change', e => { localStorage.askmodel = e.target.checked ? '1' : ''; });
}
