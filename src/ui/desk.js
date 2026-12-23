'use strict';
// The user's own pages. They share the helpers of app.js.
const PAGES = {inbox: inboxPage, todos: todosPage, messages: messagesPage, report: reportPage, notes: notesPage};
let K = null, kAt = 0, kErr = ''; // the overview, its time and why there is none
const swap = (el, html) => { const s = esc(html); if (el.shown !== s) { el.shown = s; el.innerHTML = s; } }; // keeps the focus if nothing changed
const RANK = {IN_PROGRESS: 0, TODO: 1, BLOCKED: 2, DONE: 3, High: 0, Medium: 1, Low: 2};
const ORDER = {IN_PROGRESS: '正在做', TODO: '还没做', BLOCKED: '卡住了', DONE: '做完了'};
const URGENT = {High: '急', Medium: '一般', Low: '不急'};
const REPEAT = {'': '不重复', daily: '每天', weekdays: '工作日', weekly: '每周', monthly: '每月'};
const dayOf = (n = 0, from = NOW) => { const d = new Date(from); d.setDate(d.getDate() + n); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const late = t => t.due && t.status !== 'DONE' && (t.due.length > 10 ? new Date(t.due) < NOW : t.due < dayOf());
function dueText(due) {
  if (!due) return '';
  const day = due.slice(0, 10), time = due.slice(11), i = [dayOf(-1), dayOf(), dayOf(1)].indexOf(day), [, m, d] = day.split('-');
  return (i < 0 ? `${+m}月${+d}日` : ['昨天', '今天', '明天'][i]) + (time && ` ${time}`);
}
const byRank = (a, b) => RANK[a.status] - RANK[b.status] || RANK[a.priority] - RANK[b.priority] || Date.parse(b.updated_at) - Date.parse(a.updated_at);
const byDue = (a, b) => (a.status === 'DONE') - (b.status === 'DONE') || (a.due || '9').localeCompare(b.due || '9') || byRank(a, b);
const keyOf = m => `msg|${m.platform}|${m.chat_id}|${m.message_id}`;

async function overview(force) {
  if (!force && Date.now() - kAt < 30e3) return;
  kAt = Date.now();
  try { K = await api('GET', '/ui/desk'); kErr = ''; } catch (e) { if (e.status === 401) throw e; K = null; kErr = e.status ? e.message : '连不上后台'; }
  const n = (K?.Todos || []).filter(t => t.status !== 'DONE').length;
  $('#tcount').hidden = !n; $('#tcount').textContent = n;
  $('#icount').hidden = !K?.Inbox; $('#icount').textContent = K?.Inbox;
}

/* 今天 */
async function home() {
  await overview();
  if ($('#today').hidden) return;
  const w = stuck(), run = S.Tasks.filter(t => !waits(t) && !over(t)).length, open = (K?.Todos || []).filter(t => t.status !== 'DONE'), m = K?.Inbox || 0;
  const now = new Date(NOW), hour = now.getHours();
  swap($('#date'), `${now.getMonth() + 1}月${now.getDate()}日 周${'日一二三四五六'[now.getDay()]}`);
  swap($('#hello'), hour < 5 ? '夜深了' : hour < 11 ? '早上好' : hour < 13 ? '中午好' : hour < 18 ? '下午好' : '晚上好');
  if (!setup) { setup = []; api('GET', '/ui/ready').then(r => { setup = r; return home(); }).catch(() => {}); }
  const lacks = setup.filter(x => !x.OK && !x.Optional).length;
  const chips = [lacks > 0 && h`<button type="button" class="chip hot" data-w="ref" data-ref="#settings/ready">还有 ${lacks} 项没准备好，agent 干不了活</button>`, w.length && h`<button type="button" class="chip hot" data-id="${w[0].ID}">${w.length} 件 agent 的事等你拍板</button>`, run > 0 && h`<button type="button" class="chip busy" data-go="agent">${run} 个 agent 在干活</button>`,
    open.length && h`<button type="button" class="chip" data-go="todos">${open.length} 件待办</button>`, m > 0 && h`<button type="button" class="chip" data-go="inbox">收件箱 ${m} 件</button>`].filter(Boolean);
  swap($('#chips'), chips.length ? h`${chips}` : h`<span class="chip">手上没有事</span>`);
  const meet = K?.Events || [], t0 = Date.parse(S.Now);
  $('#agenda').hidden = !meet.length;
  swap($('#events'), h`${meet.map(e => h`<li class="${!e.AllDay && Date.parse(e.End) < t0 ? 'past' : !e.AllDay && Date.parse(e.Start) <= t0 && 'now'}"><b>${e.AllDay ? '全天' : clock(new Date(e.Start))}</b><span>${e.Title}<small>${[!e.AllDay && `到 ${clock(new Date(e.End))}`, e.Where, meet.some(x => x.From !== e.From) && e.Calendar].filter(Boolean).join('，')}</small></span></li>`)}`);
  $('#strip').hidden = !S.Tasks.length;
  if (S.Tasks.length) {
    const held = document.activeElement?.closest('#chart2 [data-id]')?.dataset.id;
    chart($('#chart2'), 5);
    if (held) $(`#chart2 [data-id="${held}"]`)?.focus({preventScroll: true});
  }
  swap($('#mine'), h`${w.map(t => h`<li class="wait"><button type="button" data-id="${t.ID}"><b>${t.Title}</b><small>agent ${t.ID} 号，${zh(t.State)}，等了 ${span(NOW - since(t))}</small></button></li>`)}${
    [...(K?.Todos || [])].sort(byDue).slice(0, 12).map(todoRow)}${!w.length && !K?.Todos.length && h`<li class="none">${kErr || '没有要处理的事。'}</li>`}`);
  const box = K ? (await api('GET', '/ui/inbox')).Items.filter(i => i.Kind !== 'task' && i.Kind !== 'todo') : []; // those are on the left already
  swap($('#mentions'), h`${K && !K.Collect.On && h`<div class="note">没有在收消息。<button type="button" class="act" data-collect="on">开始收消息</button></div>`}${
    box.length ? h`<ul class="rows">${box.slice(0, 7).map(i => h`<li><button type="button" data-go="inbox"><b>${itemTitle(i)}</b><small>${itemFrom(i)}</small></button></li>`)}</ul>` : h`<p class="sub">${kErr || '没有要你回应的消息。'}</p>`}`);
  swap($('#rstate'), K && h`<p><b>今天的日报</b><span class="sub">${K.Reported ? '写好了' : '还没写，草稿已经能拼出来'}</span></p><button type="button" class="act" data-go="report">${K.Reported ? '看看' : '去写'}</button>`);
  if (K && pad.id === undefined) loadPad();
}

const todoRow = t => h`<li class="${t.status === 'DONE' && 'done'}"><button type="button" class="tick" data-tick="${t.id}" aria-pressed="${t.status === 'DONE'}" aria-label="${t.status === 'DONE' ? '改回没做' : '做完了'}：${t.title}"></button><button type="button" data-todo="${t.id}"><b>${t.title}</b><small>${late(t) ? h`<em>${dueText(t.due)}</em> ` : t.due && `${dueText(t.due)} `}${[t.priority === 'High' && '急', t.status !== 'TODO' && ORDER[t.status], t.project_name, t.flow_task > 0 && `agent ${t.flow_task} 号`].filter(Boolean).join('，')}</small></button></li>`;
const FILE = {photo: '图片', audio: '语音', document: '文件'};
const fileOf = m => m.media_state && h`${m.media_state === 'wait' ? h`<small class="infile">正在读这个${FILE[m.media_type] || '文件'}</small>` : m.media_text && (m.media_state === 'done' ? h`<details class="infile"><summary>${FILE[m.media_type] || '文件'}里的内容</summary><p>${m.media_text}</p></details>` : h`<small class="infile">没读出来：${m.media_text}</small>`)}${m.media_type === 'photo' && m.media_path && h`<button type="button" class="quiet" data-picture="${keyOf(m)}">看图</button>`}`;
const canAnswer = m => K?.Answering?.[m.platform];
// showPicture puts the picture in the place of its button. The session goes in a header, so a plain address would not do.
async function showPicture(b) {
  const res = await fetch('/ui/media?' + new URLSearchParams({key: b.dataset.picture}), {headers: {'X-Session': localStorage.session || ''}});
  if (!res.ok) return toast('图片已经不在了');
  const img = new Image(), src = URL.createObjectURL(await res.blob());
  img.alt = '消息里的图片'; img.className = 'picture';
  img.onload = img.onerror = () => URL.revokeObjectURL(src);
  img.src = src;
  b.replaceWith(img);
}
const message = m => h`<li class="${m.is_mention_me && 'me'}" data-msg="${m.message_id}"><p><b>${m.is_self ? '我' : m.sender_name || '未知'}</b><small>${m.chat_name || platform(m.platform)}，${moment(m.created_at)}</small></p><p class="said">${m.text || `[${m.media_name || m.media_type || '没有文字'}]`}</p>${fileOf(m)}<p class="ops">${canAnswer(m) && !m.is_self && h`<button type="button" class="quiet" data-reply="${JSON.stringify([keyOf(m)])}">回复</button>`}<button type="button" class="quiet" data-from="todo" data-keys="${JSON.stringify([keyOf(m)])}">记成待办</button><button type="button" class="quiet" data-from="agent" data-keys="${JSON.stringify([keyOf(m)])}">交给 agent</button></p></li>`;

/* 收件箱 */
let box = {Items: [], Later: [], Quiet: []};
const known = new Map(); // messages by key, for the quotes in the dialog
const itemTitle = i => i.Kind === 'message' ? i.View?.gist || line(i.Messages.at(-1).text, 90) || `[${i.Messages.at(-1).media_name || '没有文字'}]` : i.Title;
const itemFrom = i => i.Kind === 'message' ? `${i.Messages.at(-1).sender_name}${i.Messages.at(-1).sender_name !== i.Title ? `，${i.Title}` : ''}${i.Messages.length > 1 ? `，${i.Messages.length} 条` : ''}，${moment(i.At)}` : `${{task: `agent ${i.TaskID} 号，${i.Body}`, todo: '到时间的待办'}[i.Kind] || i.From || '工作站'}，${moment(i.At)}`;
const KINDS = {message: 'messages', task: 'agent', todo: 'todos', job: 'automation', brief: 'today', rule: 'automation', clue: 'automation', engine: 'settings', jira: 'todos', review: 'code', report: 'report', digest: 'messages', ci: 'code', page: 'pages', care: 'settings'};
const NEED = {act: '要你做', reply: '等你回'};
async function inboxPage() {
  await overview(true);
  if (K) box = await api('GET', '/ui/inbox');
  for (const i of [...box.Items, ...box.Later, ...box.Quiet]) for (const m of i.Messages || []) known.set(keyOf(m), m);
  collectState();
  const keys = i => JSON.stringify(i.Keys);
  const acts = i => h`<p class="ops">${i.Kind === 'message' ? h`${canAnswer(i.Messages.at(-1)) && h`<button type="button" class="quiet" data-reply="${keys(i)}">回复</button>`}<button type="button" class="quiet" data-from="todo" data-keys="${keys(i)}" data-text="${i.View?.gist}">变待办</button><button type="button" class="quiet" data-from="agent" data-keys="${keys(i)}" data-text="${i.View?.gist}" data-repo="${i.View?.project}">交给 agent</button>`
    : i.Kind === 'task' ? h`<button type="button" class="quiet" data-id="${i.TaskID}">去拍板</button>`
    : i.Kind === 'todo' ? h`<button type="button" class="quiet" data-tick="${i.TodoID}">做完了</button><button type="button" class="quiet" data-todo="${i.TodoID}">打开</button>`
    : h`${i.Kind === 'ci' && h`<button type="button" class="quiet" data-fix="${i.TaskID}">让 agent 修</button>`}<button type="button" class="quiet" data-from="todo" data-keys="${keys(i)}" data-text="${i.Title}">变待办</button>${i.TaskID > 0 && h`<button type="button" class="quiet" data-id="${i.TaskID}">看任务</button>`}${i.Link.startsWith('#') && h`<button type="button" class="quiet" data-w="ref" data-ref="${i.Link}">打开</button>`}${i.Link.startsWith('https://') && h`<a class="quiet" href="${i.Link}" target="_blank" rel="noreferrer">打开原处</a>`}`}${
    i.Until.startsWith('0001') ? h`<button type="button" class="quiet" data-later="${keys(i)}">稍后</button><button type="button" class="quiet" data-done="${keys(i)}">不用管</button>` : h`<button type="button" class="quiet" data-back="${keys(i)}">现在就看</button>`}</p>`;
  const item = i => h`<li class="mailitem ${i.Kind}"><span class="kind">${icon(KINDS[i.Kind] || 'inbox')}</span><div><p class="from"><b>${i.Kind === 'message' ? i.Title : itemTitle(i)}</b><small>${i.Until.startsWith('0001') ? moment(i.At) : `${moment(i.Until)} 再提醒`}</small>${i.Answered && h`<small>你后来回过这个会话</small>`}</p>${
    i.View?.gist && h`<p class="gist">${NEED[i.View.need] && h`<b>${NEED[i.View.need]}</b>`}${i.View.gist}${i.View.project && h`<small>${i.View.project}</small>`}</p>`}${
    i.Kind === 'message' ? i.Messages.slice(-6).map(m => h`<p class="said">${m.sender_name !== i.Title && h`<span class="who">${m.sender_name}</span>`}${m.text || `[${m.media_name || '没有文字'}]`}</p>${fileOf(m)}`) : i.Body && h`<div class="said">${['brief', 'job', 'jira', 'engine', 'digest', 'ci'].includes(i.Kind) ? markdown(i.Body) : i.Body}</div>`}${acts(i)}</div></li>`;
  put($('#box'), h`${box.Items.length ? h`<ul class="mailbox">${box.Items.map(item)}</ul>` : h`<div class="empty"><h2>${kErr ? '收件箱读不到' : '都处理完了'}</h2><p class="sub">${kErr || '有人提到你、agent 等你拍板、待办到时间，都会排在这里。'}</p></div>`}${
    box.Quiet.length > 0 && h`<details><summary>提到了你，模型觉得不用你管（${box.Quiet.length}）</summary><ul class="mailbox">${box.Quiet.map(item)}</ul></details>`}${
    box.Later.length > 0 && h`<details><summary>稍后再看（${box.Later.length}）</summary><ul class="mailbox">${box.Later.map(item)}</ul></details>`}`);
}
const platform = p => K?.Platforms[p] || p;
const STATES = {off: '停着', installing: '正在安装', connecting: '正在连接', on: '在收', retrying: '断开了，正在重连', login: '等你登录', failed: '要你处理'};
function collectState() {
  if (!K) return put($('#collect'), '');
  const {On: on, Sources: all} = K.Collect;
  put($('#collect'), h`<span class="chips">${!on ? h`<span class="chip src idle">没有在收消息</span>` : all.length ? all.map(s => h`<button type="button" class="chip src ${s.State === 'off' ? 'idle' : s.State}" title="${s.Detail}" data-w="part" data-part="chat/${s.Name}">${s.Title} ${STATES[s.State]}</button>`)
    : h`<button type="button" class="chip src idle" data-w="part" data-part="chat">还没有接上聊天软件，去接一个</button>`}</span><button type="button" class="act" data-collect="${on ? 'off' : 'on'}">${on ? '停止' : '开始收消息'}</button>`);
}
async function collect(on) {
  await api('POST', '/ui/collect', {On: on});
  toast(on ? '开始收消息' : '不收了');
  await overview(true);
  if (!$('#inbox').hidden) await inboxPage(); else if (shown('settings')) await PAGES.settings(); else await draw();
}
const LATER = [['一小时后', () => new Date(Date.now() + 3600e3)], ['今晚八点', () => new Date(dayOf(0, Date.now()) + 'T20:00')], ['明早九点', () => new Date(dayOf(1, Date.now()) + 'T09:00')],
  ['下周一早上', () => new Date(dayOf((8 - new Date().getDay()) % 7 || 7, Date.now()) + 'T09:00')]];
async function mark(change, say) {
  await api('POST', '/ui/inbox', change);
  await inboxPage();
  toast(say, !change.Done && !change.Until ? null : () => mark({Keys: change.Keys}, '放回来了'));
}

/* 待办 */
let todos = [], tsel = 0;
async function setTodo(change) {
  const t = await api('POST', '/ui/todos', change);
  await overview(true);
  return t;
}
async function todosPage() {
  await overview(true);
  todos = [...(K?.Todos || [])].sort(byDue);
  $(`#tgroup [value=${localStorage.tgroup in GROUPS ? localStorage.tgroup : 'due'}]`).checked = true;
  if (!todos.some(t => t.id === tsel)) tsel = todos[0]?.id || 0;
  drawTodos();
}
const GROUPS = {
  due: t => t.status === 'DONE' ? '9做完了' : !t.due ? '5没定日期' : late(t) ? '1过期了' : t.due.slice(0, 10) === dayOf() ? '2今天' : t.due < dayOf(7) ? '3七天内' : '4以后',
  project: t => t.status === 'DONE' ? '9做完了' : t.project_name ? '1' + t.project_name : '5没有项目',
  status: t => RANK[t.status] + ORDER[t.status],
};
function drawTodos() {
  const groups = Object.groupBy(todos, GROUPS[$('#tgroup :checked').value]);
  put($('#tlist'), todos.length ? h`${Object.keys(groups).sort().map(k => h`<h2>${k.slice(1)}</h2><ul class="rows">${groups[k].map(todoRow)}</ul>`)}` : h`<p class="sub">${kErr || '没有待办。按 N 记一条。'}</p>`);
  document.querySelectorAll('#tlist [data-todo]').forEach(b => +b.dataset.todo === tsel && b.setAttribute('aria-current', 'true'));
  const t = todos.find(x => x.id === tsel);
  if (!t) return put($('#tfile'), '');
  const pick = (name, label, all, now) => h`<label>${label} <select id="${name}">${Object.entries(all).map(([k, v]) => h`<option value="${k}" ${k === now && 'selected'}>${v}</option>`)}</select></label>`;
  put($('#tfile'), h`<div class="write"><label class="off" for="tt">标题</label><input id="tt" value="${t.title}"><label class="off" for="td">说明</label><textarea id="td" placeholder="补充说明">${t.description}</textarea>
    <div class="tools">${pick('tstatus', '状态', ORDER, t.status)}${pick('tprio', '急不急', URGENT, t.priority)}<label>截止 <input type="date" id="tday" value="${t.due.slice(0, 10)}"></label><label><span class="off">几点</span><input type="time" id="ttime" value="${t.due.slice(11)}"></label>${pick('trepeat', '重复', REPEAT, t.repeat)}<label>项目 <input id="tproj" list="projects" value="${t.project_name}"></label></div>
    <datalist id="projects">${[...new Set([...(S.Repos || []).map(nm), ...todos.map(x => x.project_name)])].filter(Boolean).map(x => h`<option value="${x}">`)}</datalist>${
    t.flow_task > 0 && h`<p class="note">交给了 agent：<button type="button" class="link" data-id="${t.flow_task}">${t.flow_task} 号任务</button>。它完成后，这条待办会自动勾掉。</p>`}${
    t.action_items?.length > 0 && sec('要点', list(t.action_items, x => h`<li>${x}</li>`))}${
    t.contexts?.length > 0 && sec('来自', h`<ul class="talk">${t.contexts.map(c => h`<li>${c.sender_name && h`<p><b>${c.sender_name}</b><small>${c.chat_name}，${moment(c.timestamp)}</small></p>`}<p class="said">${c.text}</p></li>`)}</ul>`)}
    <p class="sub">${moment(t.created_at)} 记下，${moment(t.updated_at)} 改过</p></div>
    <footer class="decide"><p class="wrong" id="terr" role="alert"></p><div class="row"><button type="button" class="act go" id="tsave">保存</button><button type="button" class="act" id="tagent" ${t.flow_task > 0 && 'hidden'}>交给 agent</button><span class="sp"></span><button type="button" class="act stop" id="tdelete">删除</button></div></footer>`);
}
const todoEdited = () => ['#tt', '#td', '#tday', '#ttime', '#tproj'].some(s => $(s) && $(s).value !== $(s).defaultValue) || [...document.querySelectorAll('#tstatus option, #tprio option, #trepeat option')].some(o => o.selected !== o.defaultSelected);

/* 消息 */
let chat = {mentions: '1'};
async function messagesPage() {
  await overview();
  const chats = await api('GET', '/ui/chats');
  if (!chats.length && chat.mentions) chat = {};
  const item = (c, name, small) => h`<li><button type="button" data-chat="${JSON.stringify(c)}" ${JSON.stringify(c) === JSON.stringify(chat) && h`aria-current="true"`}><b>${name}</b><small>${small}</small></button></li>`;
  put($('#clist'), h`<ul class="rows">${item({mentions: '1'}, '提到我的', '')}${item({}, '全部', '')}</ul>${chats.length > 0 && h`<h2>会话</h2><ul class="rows">${chats.map(c => item({platform: c.platform, chat: c.chat_id}, c.chat_name || c.chat_id, `${platform(c.platform)}，${c.message_count} 条，${moment(c.last_message_at)}`))}</ul>`}`);
  const q = $('#q').value.trim(), all = await api('GET', '/ui/messages?' + new URLSearchParams({...chat, ...(q && {q})}));
  for (const m of all) known.set(keyOf(m), m);
  put($('#stream'), all.length ? h`<ul class="talk">${all.map(message)}</ul>` : h`<p class="sub">${q ? `没有找到“${q}”。` : chats.length ? '这里没有消息。' : '还没有收到过消息。在收件箱里点“开始收消息”。'}</p>`);
  $('#stream').scrollTop = 0;
}

/* 回消息：只有点了“发送”才会发出去 */
let answering = null; // keys of the messages, the last one is the one answered
const drafts = new Map(); // what was written and not sent, by message
function reply(keys) {
  answering = keys;
  const m = known.get(keys.at(-1)), way = canAnswer(m);
  put($('#yquote'), h`${keys.slice(-3).map(k => known.get(k)).filter(Boolean).map(x => h`<li><p><b>${x.sender_name}</b>${line(x.text, 200)}</p></li>`)}`);
  $('#ytext').value = drafts.get(keys.at(-1)) || '';
  $('#yas').textContent = `发到 ${platform(m.platform)}：${m.chat_name || m.sender_name}，${way.As === 'user' ? '显示为你本人发的' : '显示为机器人发的'}。${way.Draft ? '起草会把这个会话最近的内容发给 Claude。' : ''}`;
  $('#ydraft').hidden = !way.Draft;
  $('#yerr').textContent = '';
  $('#reply').showModal();
}
async function whileBusy(button, say, fn) {
  const before = button.textContent;
  $('#ysend').disabled = $('#ydraft').disabled = true; button.textContent = say; $('#yerr').textContent = '';
  try { await fn(); } catch (e) { $('#yerr').textContent = e.status ? e.message : '连不上后台，不知道发出去没有，先到软件里看一眼。'; }
  finally { $('#ysend').disabled = $('#ydraft').disabled = false; button.textContent = before; }
}
const draftReply = () => whileBusy($('#ydraft'), '正在起草…', async () => {
  const of = answering, {Text} = await api('POST', '/ui/replies/draft', {Key: of.at(-1), Wish: $('#ytext').value.trim()});
  if (of === answering && $('#reply').open) { $('#ytext').value = Text; $('#ytext').focus(); }
});
const sendReply = () => whileBusy($('#ysend'), '正在发…', async () => {
  const of = answering;
  await api('POST', '/ui/replies', {Keys: of, Text: $('#ytext').value});
  $('#ytext').value = ''; drafts.delete(of.at(-1));
  $('#reply').close();
  toast('发出去了');
  if (!$('#inbox').hidden) await inboxPage(); else if (!$('#messages').hidden) await messagesPage();
});

/* 日报 */
let report = null;
const today = () => { const d = new Date(); return new Date(d - d.getTimezoneOffset() * min).toISOString().slice(0, 10); };
async function reportPage(fresh) {
  if (report && $('#rtext').value !== report.Content && fresh !== true) return; // still being written
  const date = $('#rdate').value ||= today(), kind = $('#rkind :checked').value;
  report = await api('GET', '/ui/report?' + new URLSearchParams({date, kind, ...(fresh === true && {fresh: '1'})}));
  Object.assign(report, {date, kind});
  $('#rtext').value = report.Content;
  reportMode();
  $('#rsave').hidden = kind === 'weekly';
  $('#rnote').textContent = kind === 'weekly' ? '不保存，改好后复制走' : report.Saved ? '已保存' : '草稿，还没保存';
}
// enough Markdown for the report template
const links = s => s.split(/(\[[^\]]*\]\((?:#|https:\/\/)[^)\s]*\))/).map((x, i) => { const m = i % 2 ? x.match(/^\[(.*)\]\((.*)\)$/) : null; return m?.[2].startsWith('https:') ? h`<a href="${m[2]}" target="_blank" rel="noreferrer" title="${m[2]}">${m[1]}</a>` : m ? h`<button type="button" class="link" data-w="ref" data-ref="${m[2]}">${m[1]}</button>` : x; });
const marks = s => s.split(/\[\^(\d+)\]/).map((x, i) => i % 2 ? h`<button type="button" class="cite" data-w="cite" data-n="${x}" aria-label="来源 ${x}">${x}</button>` : links(x));
const spans = s => s.split(/`([^`]+)`/).map((x, i) => i % 2 ? h`<code>${x}</code>` : marks(x));
const bold = s => s.split(/\*\*(.+?)\*\*/).map((x, i) => i % 2 ? h`<strong>${spans(x)}</strong>` : spans(x));
const markdown = text => { // consecutive items become one list
  const out = []; let items = [], fence = null;
  for (const l of [...text.split('\n'), '']) {
    if (l.startsWith('```')) { if (fence) { out.push(h`<pre tabindex="0">${fence.join('\n')}</pre>`); fence = null; } else { if (items.length) { out.push(h`<ul>${items}</ul>`); items = []; } fence = []; } continue; }
    if (fence) { fence.push(l); continue; }
    const item = l.match(/^\s*[-*] (?:\[( |x)\] )?(.*)/);
    if (item) { items.push(h`<li>${bold(item[2])}</li>`); continue; }
    if (!l.trim() && items.length) continue;
    if (items.length) { out.push(h`<ul>${items}</ul>`); items = []; }
    const head = l.match(/^(#{1,6}) (.*)/);
    if (head) out.push(head[1].length < 3 ? h`<h2>${head[2]}</h2>` : h`<h3>${head[2]}</h3>`);
    else if (l.trim()) out.push(h`<p>${bold(l)}</p>`);
  }
  if (items.length) out.push(h`<ul>${items}</ul>`);
  if (fence) out.push(h`<pre tabindex="0">${fence.join('\n')}</pre>`); // cut off
  return out;
};
function reportMode() {
  const edit = $('#rmode :checked').value === 'edit';
  $('#rtext').hidden = !edit; $('#rview').hidden = edit;
  put($('#rview'), h`${markdown($('#rtext').value)}`);
}
async function changeReport() {
  if (report && $('#rtext').value !== report.Content && !confirm('改过的内容还没保存，换掉吗？')) { $('#rdate').value = report.date; $(`#rkind [value=${report.kind}]`).checked = true; return; }
  report = null;
  await reportPage();
}

/* 笔记：标题和内容改了就自动保存 */
let notes = [], note = null;
function saver(read, state) { // one save at a time, the last text wins
  let timer = 0, busy = null, dirty = false;
  const run = async () => {
    clearTimeout(timer);
    if (busy) { await busy; }
    if (!dirty) return;
    dirty = false;
    busy = read().then(() => { state(dirty ? '' : '已保存'); }, e => { dirty = true; state('没保存：' + (e.status ? e.message : '连不上后台')); }).finally(() => { busy = null; });
    await busy;
  };
  return {touch() { dirty = true; state('…'); clearTimeout(timer); timer = setTimeout(run, 800); }, flush: run, get dirty() { return dirty || !!busy; }};
}
const noteSaver = saver(async () => {
  const n = note;
  Object.assign(n, await api('POST', '/ui/notes', {ID: n.id || '', Title: $('#nt').value, Content: $('#nc').value}));
  if (!notes.includes(n)) notes.unshift(n);
  noteList();
}, x => { $('#nstate').textContent = x; });
function noteList() {
  put($('#nlist'), h`<ul class="rows">${notes.map(n => h`<li><button type="button" data-notes="${n.id}" ${n === note && h`aria-current="true"`}><b>${n.title || line(n.content, 24) || '没有标题'}</b><small>${moment(n.updated_at)}</small></button></li>`)}</ul>`);
}
function openNote(n) {
  note = n;
  $('#nt').value = n.title || ''; $('#nc').value = n.content || ''; $('#nstate').textContent = '';
  $('#nacts [data-note=delete]').textContent = '删除';
  noteList();
}
async function notesPage() {
  await noteSaver.flush();
  const id = note?.id;
  notes = await api('GET', '/ui/notes');
  openNote(notes.find(n => n.id === id) || notes[0] || {});
}

/* 便签是标题叫“便签”的那条笔记 */
const pad = {id: undefined};
const padSaver = saver(async () => { pad.id = (await api('POST', '/ui/notes', {ID: pad.id, Title: '便签', Content: $('#pad').value})).id; }, x => { $('#padstate').textContent = x; });
async function loadPad() {
  pad.id = '';
  const n = (await api('GET', '/ui/notes')).find(x => x.title === '便签');
  if (n && !padSaver.dirty) { pad.id = n.id; $('#pad').value = n.content; }
}
const unsaved = () => $('#ytext').value.trim() || drafts.size > 0 || formEdited() || pageEdited() || noteSaver.dirty || padSaver.dirty || !$('#todos').hidden && todoEdited() || report && $('#rtext').value !== report.Content;

/* 记一笔 */
let ctx = {}, files = []; // what the new thing comes from, and what goes with it
const isImage = f => f.type.startsWith('image/');
// write opens the dialog. from may have Inbox (keys of items), Todo (its id), Repo and Text for quotes that have no key.
function write(as, text = '', from = {}) {
  if ($('#compose').open) return;
  ctx = {Inbox: [], ...from}; files = [];
  as ||= !$('#agent').hidden ? 'agent' : localStorage.as || 'todo';
  if (text) $('#what').value = text;
  if (from.Repo) $('#where').value = from.Repo;
  $('#cdue').value = ''; $('#tpl').value = ''; holes = [];
  const open = S.Tasks.filter(t => !over(t));
  put($('#after'), h`<option value="0">不用等别的</option>${open.map(t => h`<option value="${t.ID}">${t.ID} 号 ${line(t.Title, 24)}</option>`)}`);
  $('#cafter').hidden = !open.length; $('#urgent').checked = false;
  $(`#kinds [value=${as}]`).checked = true;
  const first = known.get(ctx.Inbox[0]);
  if (first && as === 'todo' && !text) $('#what').value = line(first.text, 80);
  kindChanged();
  $('#cerr').textContent = '';
  $('#compose').showModal();
}
const quotes = () => [...ctx.Inbox.map(k => known.get(k)).filter(Boolean).map(m => [m.sender_name, m.text, keyOf(m)]), ...(ctx.Quotes || [])];
function kindChanged() {
  const as = $('#kinds :checked').value, q = quotes();
  $('#foragent').hidden = $('#where').disabled = as !== 'agent';
  $('#fortodo').hidden = as !== 'todo';
  $('#fororder').hidden = as !== 'agent';
  $('#shots').hidden = as !== 'agent';
  $('#quotes').hidden = as === 'note' || !q.length;
  put($('#quotes'), h`${q.map(([who, text, key]) => h`<li><p><b>${who}</b>${line(text, 160)}</p>${key && h`<button type="button" class="quiet" data-drop="${key}" aria-label="不带上这一条">不带</button>`}</li>`)}`);
  $('#csend').textContent = as === 'agent' ? '交出去' : '记下';
  $('#what').placeholder = {todo: '第一行是待办，后面写补充说明。', note: '第一行当标题。', agent: q.length ? '要 agent 做什么？下面的原文会一起带上。' : '像跟同事说话一样写，可以直接粘贴截图和报错。例如：导出接口加行数上限，超过就拒绝并提示。'}[as];
  if (as === 'agent' && !templates) loadTemplates().catch(fail);
  drawFiles();
}
function drawFiles() {
  document.querySelectorAll('#shots img').forEach(i => URL.revokeObjectURL(i.src));
  put($('#shots'), h`${files.map((f, i) => h`<li>${isImage(f) ? h`<img src="${URL.createObjectURL(f)}" alt="${f.name}">` : h`<span class="path">${f.name}</span>`}<button type="button" class="round" data-unfile="${i}" aria-label="去掉 ${f.name}">×</button></li>`)}`);
}
function addFiles(list) {
  const all = [...list];
  const bad = all.find(f => f.size > 5 << 20 || !(isImage(f) || f.type === 'text/plain' || /\.(log|txt)$/i.test(f.name)));
  $('#cerr').textContent = bad ? `${bad.name} 加不了：只收 5 MB 以内的图片和文本。` : files.length + all.length > 6 ? '最多加 6 个。' : '';
  if (bad || files.length + all.length > 6) return;
  files.push(...all);
  $('#kinds [value=agent]').checked = true;
  kindChanged();
}
const encoded = f => new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok({Name: f.name, Data: r.result.split(',')[1] || ''}); r.onerror = () => no(r.error); r.readAsDataURL(f); });
async function compose(e) {
  e.preventDefault();
  const text = $('#what').value.trim(), as = $('#kinds :checked').value;
  if (!text) return $('#what').focus();
  if (as === 'agent' && !$('#where').value) return $('#where').focus();
  if (as === 'agent' && nextHole()) { $('#cerr').textContent = '模板里还有没填的。'; return; }
  const [first, ...rest] = text.split('\n');
  $('#csend').disabled = true; $('#cerr').textContent = '';
  try {
    let made;
    if (as === 'todo') made = await setTodo({Title: first, Detail: rest.join('\n'), Inbox: ctx.Inbox, Project: nm(ctx.Repo || ''), ...($('#cdue').value && {Due: $('#cdue').value})});
    else if (as === 'note') made = await api('POST', '/ui/notes', {Title: first, Content: rest.join('\n').trim() || first});
    else { made = await api('POST', '/ui/tasks', {Repo: $('#where').value, Request: text, Inbox: ctx.Inbox, Todo: ctx.Todo || 0, After: +$('#after').value || 0, Urgent: $('#urgent').checked, Files: await Promise.all(files.map(encoded))}); localStorage.repo = $('#where').value; kAt = 0; }
    if (as !== 'agent') localStorage.as = as;
    $('#what').value = ''; files = [];
    $('#compose').close();
    if (as === 'agent') {
      show('agent');
      await poll();
      await pick(made.ID);
      toast(`${made.ID} 号收到，${+$('#after').value ? `等 ${$('#after').value} 号做完就开始` : '评估好会来找你'}`);
    } else {
      toast(as === 'todo' ? '待办记下了' : '笔记记下了');
      if (!$('#today').hidden) await draw();
      else if (!$('#inbox').hidden) await inboxPage();
      else if (as === 'todo' && !$('#todos').hidden && !todoEdited()) { tsel = made.id; await todosPage(); }
      else if (as === 'note' && !$('#notes').hidden) await notesPage();
    }
  } catch (x) { $('#cerr').textContent = x.status ? x.message : '没记下：连不上后台。'; }
  $('#csend').disabled = false;
}
// leaving asks before unsaved changes of a todo are dropped.
const leaving = () => !($('#todos').hidden ? formEdited() || pageEdited() : todoEdited()) || confirm('改过的内容还没保存，离开吗？');
async function openRepo(name) { csel = name; rsel = 0; await go('code'); }

const fail = e => { if (e.status !== 401) toast(e.status ? e.message : '连不上后台'); };
async function deskClick(e) {
  const b = e.target.closest('[data-reply],[data-picture],[data-fix],[data-collect],[data-later],[data-until],[data-done],[data-back],[data-drop],[data-unfile],#tdelete,[data-tick],[data-todo],[data-from],[data-chat],[data-notes],[data-newnote],[data-note],#tsave,#tagent,#rsave,#rcopy,#rfresh');
  if (!b) return;
  const d = b.dataset;
  if (d.reply) reply(JSON.parse(d.reply));
  else if (d.picture) await showPicture(b);
  else if (d.fix) {
    b.disabled = true;
    try { const t = await api('POST', `/ui/tasks/${d.fix}/fix`, {}); show('agent'); await poll(); await pick(t.ID); toast(`${t.ID} 号在查原因，写好方案会来找你批准`); } finally { b.disabled = false; }
  } else if (d.collect) await collect(d.collect === 'on');
  else if (d.later) {
    put($('#later'), h`${LATER.filter(([, at]) => at() > Date.now()).map(([name, at]) => h`<button type="button" data-until="${at().toISOString()}" data-keys="${d.later}">${name}</button>`)}`);
    $('#later').showPopover({source: b});
  } else if (d.until) { $('#later').hidePopover(); await mark({Keys: JSON.parse(d.keys), Until: d.until}, `${moment(d.until)} 再提醒你`); }
  else if (d.done) await mark({Keys: JSON.parse(d.done), Done: true}, '收起来了');
  else if (d.back) await mark({Keys: JSON.parse(d.back)}, '放回来了');
  else if (d.drop) { ctx.Inbox = ctx.Inbox.filter(k => k !== d.drop); kindChanged(); }
  else if (d.unfile) { files.splice(+d.unfile, 1); drawFiles(); }
  else if (d.tick) {
    const t = (K?.Todos || []).find(x => x.id === +d.tick);
    await setTodo({ID: +d.tick, Status: t?.status === 'DONE' ? 'TODO' : 'DONE'});
    if (!$('#todos').hidden && !todoEdited()) await todosPage(); else if (!$('#inbox').hidden) await inboxPage(); else await draw();
  } else if (b.id === 'tdelete') {
    if (b.textContent === '删除') { b.textContent = '再点一次就删掉'; return; }
    await api('POST', '/ui/todos/delete', {ID: tsel}); await todosPage(); toast('删掉了');
  } else if (d.todo) {
    if (!$('#todos').hidden && todoEdited() && !confirm('改过的内容还没保存，换到别的待办吗？')) return;
    tsel = +d.todo;
    if ($('#todos').hidden) await go('todos'); else drawTodos();
  } else if (d.from) write(d.from, d.text || '', {Inbox: JSON.parse(d.keys), ...((S.Repos || []).includes(d.repo) && {Repo: d.repo})});
  else if (d.chat) { chat = JSON.parse(d.chat); await messagesPage(); }
  else if (d.notes) { await noteSaver.flush(); openNote(notes.find(n => n.id === d.notes)); }
  else if ('newnote' in d) { await noteSaver.flush(); openNote({}); $('#nt').focus(); }
  else if (d.note === 'delete') {
    if (b.textContent === '删除') { b.textContent = '再点一次就删掉'; return; }
    await noteSaver.flush();
    if (note.id) await api('POST', '/ui/notes/delete', {ID: note.id});
    if (note.id === pad.id) { pad.id = ''; $('#pad').value = ''; }
    note = null; await notesPage();
  } else if (d.note) write(d.note, [$('#nt').value, $('#nc').value].filter(Boolean).join('\n'));
  else if (b.id === 'tsave' || b.id === 'tagent') {
    const t = {ID: tsel, Title: $('#tt').value, Detail: $('#td').value, Status: $('#tstatus').value, Priority: $('#tprio').value, Project: $('#tproj').value.trim(), Due: $('#tday').value + ($('#tday').value && $('#ttime').value && 'T' + $('#ttime').value), Repeat: $('#trepeat').value};
    if (!t.Title.trim()) { $('#terr').textContent = '标题不能是空的。'; return; }
    await setTodo(t); await todosPage();
    if (b.id === 'tsave') toast('已保存');
    else write('agent', [t.Title, t.Detail].filter(Boolean).join('\n'), {Todo: t.ID, Repo: repoOf(t.Project), Quotes: (todos.find(x => x.id === t.ID)?.contexts || []).map(c => [c.sender_name, c.text])});
  } else if (b.id === 'rsave') {
    const Content = $('#rtext').value;
    await api('POST', '/ui/report', {Date: report.date, Content});
    Object.assign(report, {Content, Saved: true}); $('#rnote').textContent = '已保存'; kAt = 0;
  } else if (b.id === 'rcopy') { // links to things in here lead nowhere outside
    await copy($('#rtext').value.replace(/\[([^\]]*)\]\(#[^)]*\)/g, '$1'));
  } else if (b.id === 'rfresh' && ($('#rtext').value === report?.Content && !report.Saved || confirm('重新生成会换掉现在的内容，保存过的要再点保存才会变。继续吗？'))) await reportPage(true);
}

function startDesk() {
  document.addEventListener('click', e => { deskClick(e).catch(fail); });
  $('#compose form').addEventListener('submit', compose);
  $('#reply form').addEventListener('submit', e => { e.preventDefault(); sendReply(); });
  $('#reply').addEventListener('close', () => { const text = $('#ytext').value; if (text.trim()) drafts.set(answering.at(-1), text); else drafts.delete(answering.at(-1)); });
  $('#ytext').addEventListener('keydown', e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) $('#reply form').requestSubmit($('#ysend')); });
  $('#ydraft').addEventListener('click', draftReply);
  $('#ycancel').addEventListener('click', () => $('#reply').close());
  $('#kinds').addEventListener('change', kindChanged);
  $('#compose').addEventListener('paste', e => { if (e.clipboardData.files.length) { e.preventDefault(); addFiles(e.clipboardData.files); } });
  $('#compose').addEventListener('dragover', e => e.preventDefault());
  $('#compose').addEventListener('drop', e => { e.preventDefault(); addFiles(e.dataTransfer.files); });
  $('#pickfile').addEventListener('change', e => { addFiles(e.target.files); e.target.value = ''; });
  $('#tgroup').addEventListener('change', e => { localStorage.tgroup = e.target.value; if (!todoEdited()) drawTodos(); });
  $('#quick').addEventListener('submit', e => {
    e.preventDefault();
    const text = $('#qt').value.trim();
    if (text) setTodo({Title: text}).then(() => { $('#qt').value = ''; return draw(); }).catch(fail);
  });
  $('#find').addEventListener('submit', e => { e.preventDefault(); messagesPage().catch(fail); });
  $('#q').addEventListener('search', () => { if (!$('#q').value) messagesPage().catch(fail); });
  for (const s of ['#nt', '#nc']) $(s).addEventListener('input', () => noteSaver.touch());
  $('#pad').addEventListener('input', () => padSaver.touch());
  $('#rmode').addEventListener('change', reportMode);
  $('#rdate').addEventListener('change', () => changeReport().catch(fail));
  $('#rkind').addEventListener('change', () => changeReport().catch(fail));
  addEventListener('pagehide', () => { noteSaver.flush(); padSaver.flush(); });
}
