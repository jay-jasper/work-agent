'use strict';
// ⌘K: searches everything and runs commands.
const ICONS = {cmd: 'plus', page: 'today', todo: 'todos', message: 'messages', note: 'notes', know: 'pages', task: 'agent', repo: 'repos'};
let found = [], at = 0, asked = 0, findTimer = 0;
const icon = n => h`<svg class="i" aria-hidden="true"><use href="#i-${n}"/></svg>`;

function commands(q) {
  const pages = [...document.querySelectorAll('.bar nav [data-go]')].map(b => ({kind: 'page', icon: b.dataset.go, title: b.querySelector('span').textContent, small: '打开', run: () => go(b.dataset.go)}));
  const fixed = [
    {kind: 'cmd', title: '记一条待办', words: 'todo 待办 记一笔', run: () => write('todo')},
    {kind: 'cmd', title: '写一条笔记', words: 'note 笔记 记一笔', run: () => write('note')},
    {kind: 'cmd', title: '交给 agent 一件事', words: 'agent 任务', run: () => write('agent')},
    ...(templates || []).map(t => ({kind: 'cmd', title: `按模板交代：${t.Value.Title}`, words: 'agent 模板', run: () => useTemplate(t.Value)})),
    K && {kind: 'cmd', title: K.Collect.On ? '停止收消息' : '开始收消息', words: '采集 聊天 telegram slack 微信', run: () => collect(!K.Collect.On)},
    {kind: 'cmd', title: '换明暗', words: '主题 深色 浅色 dark light', run: () => { localStorage.mode = matchMedia('(prefers-color-scheme:dark)').matches === (root.dataset.mode !== 'light') && root.dataset.mode !== 'dark' ? 'light' : 'dark'; look(); }},
  ].filter(Boolean);
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  return [...pages, ...fixed].filter(c => words.every(w => (c.title + ' ' + (c.words || '')).toLowerCase().includes(w)));
}

async function search() {
  const q = $('#pq').value.trim(), mine = ++asked;
  let r = null;
  if (q) try { r = await api('GET', '/ui/search?' + new URLSearchParams({q})); } catch (e) { if (e.status === 401) return; }
  if (mine !== asked) return; // a later question is under way
  const low = q.toLowerCase();
  found = [
    ...commands(q).slice(0, q ? 5 : 99),
    ...(r?.Pages || []).map(p => ({kind: 'know', title: p.Title, small: `知识库，${p.Type}`, run: () => openPage(p.ID)})),
    ...(r?.Tasks || []).map(t => ({kind: 'task', title: t.Title, small: `${t.ID} 号，${nm(t.Repo)}，${zh(t.State)}`, run: () => { show('agent'); return pick(t.ID); }})),
    ...(r?.Todos || []).map(t => ({kind: 'todo', title: t.title, small: [ORDER[t.status], t.project_name].filter(Boolean).join('，'), run: () => { tsel = t.id; return go('todos'); }})),
    ...(r?.Messages || []).map(m => ({kind: 'message', title: line(m.text, 120), small: `${m.sender_name}，${m.chat_name}，${moment(m.created_at)}`, run: () => { chat = {platform: m.platform, chat: m.chat_id}; $('#q').value = q; return go('messages'); }})),
    ...(r?.Notes || []).map(n => ({kind: 'note', title: n.title || line(n.content, 60), small: '笔记', run: async () => { await go('notes'); openNote(notes.find(x => x.id === n.id) || {}); }})),
    ...(q ? (S?.Repos || []).filter(n => n.toLowerCase().includes(low)).slice(0, 5).map(n => ({kind: 'repo', title: n, small: '仓库', run: () => { localStorage.repo = n; return openRepo(n); }})) : []),
    ...(q ? [{kind: 'cmd', icon: 'ask', title: `问资料：${q}`, run: async () => { await go('ask'); await askAbout(q); }}, {kind: 'cmd', title: `记成待办：${q}`, run: () => setTodo({Title: q}).then(() => { toast('待办记下了'); return draw(); })}, {kind: 'cmd', title: `交给 agent：${q}`, run: () => write('agent', q)}] : []),
  ];
  at = 0;
  put($('#hits'), h`${found.map((f, i) => h`<li id="hit${i}" role="option" aria-selected="${i === at}" data-hit="${i}">${icon(f.icon || ICONS[f.kind])}<b>${f.title}</b><small>${f.small}</small></li>`)}`);
  $('#hits').scrollTop = 0;
  point(0);
}
function point(i) {
  if (!found.length) return $('#pq').removeAttribute('aria-activedescendant');
  $(`#hit${at}`)?.setAttribute('aria-selected', 'false');
  at = (i + found.length) % found.length;
  const el = $(`#hit${at}`);
  el.setAttribute('aria-selected', 'true');
  el.scrollIntoView({block: 'nearest'});
  $('#pq').setAttribute('aria-activedescendant', el.id);
}
async function choose(i) {
  const f = found[i];
  if (!f) return;
  if (!leaving()) return;
  $('#palette').close();
  try { await f.run(); } catch (e) { fail(e); }
}
function openFind() {
  if (!S || $('dialog[open]')) return;
  $('#pq').value = '';
  $('#palette').showModal();
  search();
  if (!templates) loadTemplates().then(() => { if (!$('#pq').value) search(); }).catch(() => {});
}
function startFind() {
  document.addEventListener('keydown', e => { if (e.key === 'k' && (e.metaKey || e.ctrlKey) && !e.altKey) { e.preventDefault(); openFind(); } });
  $('#finder').addEventListener('click', openFind);
  $('#pq').addEventListener('input', () => { clearTimeout(findTimer); findTimer = setTimeout(search, 120); });
  $('#pq').addEventListener('keydown', e => {
    if (e.isComposing || e.keyCode === 229) return; // Enter that ends an input method's word
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); point(at + (e.key === 'ArrowDown' ? 1 : -1)); }
    else if (e.key === 'Enter') { e.preventDefault(); choose(at); }
  });
  $('#hits').addEventListener('click', e => { const b = e.target.closest('[data-hit]'); if (b) choose(+b.dataset.hit); });
}
