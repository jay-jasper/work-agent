'use strict';
// 知识库. The pages are Markdown files on this computer; an agent writes them, the user reads, corrects and confirms.
let know = null, psel = '', pedit = false;
const TYPES = ['说明', '做法', '决定', '故障'];
const pageOf = id => know?.Pages.find(p => p.ID === id);
const pageForm = () => $('#pages').hidden || !pedit ? null : $('#pform');
const pageEdited = () => { const f = pageForm(); return !!f && [...f.elements].some(x => x.name && (x.tagName === 'SELECT' ? x.value !== x.dataset.was : x.value !== x.defaultValue)); };

PAGES.pages = async () => {
  if (pageEdited()) return; // never take away what the user is writing
  know = await api('GET', '/ui/pages');
  if (!pedit && !pageOf(psel)) psel = (know.Pages.find(needsLook) || know.Pages[0])?.ID || '';
  drawPages();
  if (know.Studies.some(s => s.Value.State === 'running')) later('pages', 3000);
};
async function openPage(id) { psel = id; pedit = false; await go('pages'); }
const needsLook = p => p.Draft || p.Changed.length > 0;

function drawPages() {
  const row = p => h`<li class="${needsLook(p) && 'look'}"><button type="button" data-w="page" data-page="${p.ID}" ${!pedit && p.ID === psel && h`aria-current="true"`}><b>${p.Title}</b><small>${[p.Changed.length > 0 ? h`<em>代码变了</em>` : p.Draft && h`<em>未核对</em>`, nm(p.Repo), moment(p.At)].filter(Boolean).map((x, i) => [i > 0 && '，', x])}</small></button></li>`;
  const group = (name, rows) => rows.length > 0 && h`<h2>${name}</h2><ul class="rows">${rows.map(row)}</ul>`;
  const busy = know.Studies.map(({ID, Value: s}) => h`<li class="study"><b>${s.Title}</b><small>${s.State === 'running' ? `正在${s.Kind === 'session' ? '整理' : '查'}，几分钟` : s.Problem}</small>${s.State === 'failed' && h`<button type="button" class="quiet" data-w="dropstudy" data-study="${ID}">知道了</button>`}</li>`);
  swap($('#plist'), h`${know.Asked > 0 && h`<p class="sub">最近 4 周问了 ${know.Asked} 次，${know.Known} 次知识库里有。</p>`}${busy.length > 0 && h`<ul class="rows" aria-label="在查的">${busy}</ul>`}${group('要你看一眼', know.Pages.filter(needsLook))}${TYPES.map(t => group(t, know.Pages.filter(p => p.Type === t && !needsLook(p))))}`);
  if (pedit) return;
  const p = pageOf(psel);
  swap($('#pfile'), p ? readPart(p) : h`<div class="empty"><h2>还没有页面</h2><ol><li>在“问资料”里问一件事，点“让 Claude 去查”，它读代码写成一页。</li><li>在“会话”里挑一次有收获的，点“整理成知识”。</li><li>自己写一页。</li></ol><div class="tools"><button type="button" class="act go" data-go="ask">去问</button><button type="button" class="act" data-go="sessions">看会话</button><button type="button" class="act" data-w="newpage">写一页</button></div></div>`);
}

function sourceRow(p, s, i) {
  const code = s.resource.match(/^repo:\/\/([^/]+)\/(.+?)(?:#L(\d+)(?:-L(\d+))?)?$/), gone = p.Changed.includes(i + 1);
  if (s.resource[0] === '#') return h`<li data-src="${i + 1}"><button type="button" class="link" data-w="ref" data-ref="${s.resource}">${i + 1}. ${line(s.quote, 160) || '来源'}</button></li>`;
  const name = code ? `${code[2]}${code[3] ? ':' + code[3] : ''}` : s.resource.startsWith('session:') ? '会话里的原话' : s.resource;
  return h`<li data-src="${i + 1}"><details><summary>${i + 1}. <span class="path">${name}</span>${gone ? h`<span class="tag bad">代码变了</span>` : code && !s.quote && h`<span class="tag">你确认过</span>`}</summary>${s.quote ? h`<pre tabindex="0">${s.quote}</pre>` : h`<p class="sub">原来的代码已经变了，你看过说还对。</p>`}</details></li>`;
}
function readPart(p) {
  const seen = !p.Checked.startsWith('0001');
  return h`<div class="scroll" data-id="${p.ID}"><header class="head"><h2>${p.Title}</h2><p>${[p.Type, nm(p.Repo), p.Agent ? 'Claude 写的' : '你写的', seen && `你在 ${moment(p.Checked)} 核对过`].filter(Boolean).join('，')}</p></header>${
    p.Changed.length > 0 ? h`<p class="note stop"><b>有 ${p.Changed.length} 处依据在代码里找不到了，这页可能过时。</b>可以让 Claude 重新核对，或者你看过觉得还对。</p>` : p.Draft && h`<p class="note"><b>还没核对。</b>每句话后面的数字是依据，点一下就能对着看。</p>`}<div class="prose">${markdown(p.Body)}</div>${
    p.Sources.length > 0 && sec('依据', h`<ol class="evidence">${p.Sources.map((s, i) => sourceRow(p, s, i))}</ol>`)}</div><footer class="decide"><div class="row">${
    needsLook(p) && h`<button type="button" class="act go" data-w="rightpage">${p.Changed.length > 0 ? '看过了，还对' : '对，留下'}</button>`}${p.Changed.length > 0 && h`<button type="button" class="act" data-w="checkpage">让 Claude 重新核对</button>`}<button type="button" class="act" data-w="editpage">改</button><button type="button" class="act stop" data-w="droppage">不要这页</button></div></footer>`;
}
function editPart(p) {
  pedit = true;
  put($('#pfile'), h`<form id="pform" class="write" data-id="${p.ID}"><label class="off" for="pt">标题</label><input id="pt" name="Title" value="${p.Title}" placeholder="标题" required maxlength="200"><div class="tools"><label for="ptype">哪一类</label><select id="ptype" name="Type" data-was="${p.Type}">${TYPES.map(t => h`<option ${t === p.Type && 'selected'}>${t}</option>`)}</select><span class="sub">说明和做法写现在的样子；决定和故障记下当时的事。</span></div><label class="off" for="pbody">内容</label><textarea id="pbody" name="Body" required placeholder="第一句直接写结论。可以用 Markdown。">
${p.Body}</textarea><p class="wrong" id="perr" role="alert"></p><div class="row"><button type="submit" class="act go">保存</button><button type="button" class="act" data-w="readpage">不改了</button></div></form>`);
  $('#pfile').shown = '';
  drawPages();
  $(p.ID ? '#pbody' : '#pt').focus();
}
async function savePageForm(f) {
  const [button] = f.querySelectorAll('[type=submit]');
  button.disabled = true;
  try {
    const p = await api('POST', '/ui/pages', {ID: f.dataset.id, Title: f.elements.Title.value, Type: f.elements.Type.value, Body: f.elements.Body.value, Repo: '', Sources: []});
    psel = p.ID; pedit = false;
    toast('存好了'); await PAGES.pages();
  } catch (e) { $('#perr').textContent = e.status ? e.message : '没存下：连不上后台。'; button.disabled = false; }
}

const mayLeave = () => !pageEdited() || confirm('改过的内容还没保存，离开吗？');
ACTS.page = b => { if (!mayLeave()) return; psel = b.dataset.page; pedit = false; drawPages(); $('#pfile .scroll').scrollTop = 0; if (innerWidth <= 900) $('#pfile').scrollIntoView(); };
ACTS.newpage = async () => { if (!mayLeave()) return; if (shown('pages') && know) return editPart({ID: '', Title: '', Type: '说明', Body: ''}); await go('pages'); editPart({ID: '', Title: '', Type: '说明', Body: ''}); };
ACTS.editpage = () => editPart(pageOf(psel));
ACTS.readpage = async () => { if (!mayLeave()) return; pedit = false; await PAGES.pages(); };
ACTS.rightpage = async () => { await api('POST', '/ui/pages/right', {ID: psel}); toast('记下了'); await PAGES.pages(); };
ACTS.droppage = async b => { if (!sure(b, '再点一次就删掉')) return; await api('POST', '/ui/pages/delete', {ID: psel}); psel = ''; toast('删掉了'); await PAGES.pages(); };
const study = q => api('POST', '/ui/studies', {Kind: 'code', Repo: '', Q: '', Tool: '', Session: '', Page: '', ...q});
ACTS.checkpage = async () => { await study({Kind: 'check', Page: psel}); toast('去核对了，几分钟后进收件箱'); await PAGES.pages(); };
ACTS.dropstudy = async b => { await api('POST', `/ui/studies/${b.dataset.study}/delete`, {}); await PAGES.pages(); };
ACTS.learn = async b => { if (!sure(b, '会话发给 Claude 整理')) return; b.disabled = true; await study({Kind: 'session', Tool: b.dataset.tool, Session: b.dataset.session}); toast('在整理，几分钟后进收件箱'); };
ACTS.dig = async b => { const Repo = $('#digrepo').value; if (!Repo) return toast('没有仓库可以查'); b.disabled = true; try { await study({Repo, Q: askedFor}); toast('去查了，几分钟后进收件箱和知识库'); } catch (e) { b.disabled = false; throw e; } };
ACTS.keepanswer = async b => {
  const a = answer, used = [...new Set(a.Sentences.flatMap(s => s.sources))];
  const [first, ...rest] = a.Sentences.map(s => s.text.replaceAll('](', '] (') + s.sources.map(n => `[^${used.indexOf(n) + 1}]`).join(''));
  b.disabled = true;
  try {
    const p = await api('POST', '/ui/pages', {ID: '', Title: askedFor, Type: '说明', Body: [first, '', ...rest.map(x => '- ' + x)].join('\n'), Repo: '',
      Sources: used.map(n => a.Sources[n - 1]).map(s => ({resource: '#' + encodeURIComponent(s.Ref), quote: line(s.Text || s.Title, 300)}))});
    await openPage(p.ID); toast('存进知识库了');
  } catch (e) { b.disabled = false; throw e; }
};
document.addEventListener('submit', e => { if (e.target.id === 'pform') { e.preventDefault(); savePageForm(e.target); } });
