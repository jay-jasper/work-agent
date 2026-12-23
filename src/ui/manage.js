'use strict';
// 自动化和设置. Both have a list on the left and a form for what is chosen on the right.
const edited = f => [...f.elements].some(x => x.type === 'checkbox' || x.type === 'radio' ? x.checked !== x.defaultChecked
  : x.tagName === 'SELECT' ? [...x.options].some(o => o.selected !== o.defaultSelected) && !(x.selectedIndex === 0 && ![...x.options].some(o => o.defaultSelected)) : 'defaultValue' in x && x.value !== x.defaultValue);
const formEdited = () => [...document.querySelectorAll('main:not([hidden]) form[data-guard]')].some(f => f.dataset.touched || edited(f));
const choice = (name, all, now) => h`<select name="${name}">${Object.entries(all).map(([k, v]) => h`<option value="${k}" ${k === String(now ?? '') && 'selected'}>${v}</option>`)}</select>`;
const field = (label, body, hint) => h`<label class="field"><span>${label}</span>${body}${hint && h`<small>${hint}</small>`}</label>`;
const text1 = (name, value, more) => h`<input name="${name}" value="${value}" autocomplete="off" ${more}>`;
const area = (name, value, hint) => h`<textarea name="${name}" placeholder="${hint}">${Array.isArray(value) ? value.join('\n') : value}</textarea>`;
const tickbox = (name, on, label, small) => h`<label class="check"><input type="checkbox" name="${name}" ${on && 'checked'}><span>${label}${small && h`<small>${small}</small>`}</span></label>`;
const linesOf = s => s.split('\n').map(x => x.trim()).filter(Boolean);
const wordsOf = s => s.split(/[,，、\n]/).map(x => x.trim()).filter(Boolean);
const repoOptions = none => ({...(none !== undefined && {'': none}), ...Object.fromEntries((S.Repos || []).map(r => [r, nm(r)]))});
const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const values = f => Object.fromEntries(new FormData(f));

/* 自动化 */
let auto = null, asel = {kind: '', id: 0};
const EVERY = {daily: '每天', weekdays: '工作日', weekly: '每周', monthly: '每月', issue: '有新 issue 时'};
const JOBS = {ask: '让 agent 读代码，写一份报告', command: '在干净的副本里跑命令', task: '交给 agent 一个任务，照常等你批准'};
const RULE = {draft: '草稿，等你决定', on: '生效中', off: '停用了'};
const whenText = j => j.Every === 'issue' ? EVERY.issue : `${EVERY[j.Every]}${j.Every === 'weekly' ? WEEK[j.Day].slice(1) : j.Every === 'monthly' ? ` ${j.Day} 日` : ''} ${j.At}`;
const looksOf = j => j.On ? (j.Later || []).toSorted((a, b) => a.At - b.At) : [];
const fullDay = j => j.Began?.Count >= 10 && j.Began.Day === new Date(NOW).toLocaleDateString('sv');
const lookAt = (l, j) => l.At <= NOW ? (l.Issue && !l.Round && !l.Held && !l.Stopped && fullDay(j) ? '今天看满了，明天看' : '马上看') : `${moment(l.At)} ${l.Held ? '再试' : '再看'}`;
const jobState = j => j.Problem ? '，看不到 issue' : looksOf(j).length ? `，${lookAt(looksOf(j)[0], j)}` : j.Ended.startsWith('0001') ? '' : j.OK ? '，上次成了' : '，上次没成';
PAGES.automation = async () => {
  if (shown('automation') && formEdited()) return;
  const [Jobs, Templates, R] = await Promise.all([api('GET', '/ui/jobs'), api('GET', '/ui/templates'), api('GET', '/ui/rules')]);
  auto = {job: Jobs, template: Templates || [], rule: R.Rules || [], clue: R.Clues || [], idle: R.IdleDays};
  if (asel.id && !auto[asel.kind].some(x => x.ID === asel.id)) asel = {kind: '', id: 0};
  if (!asel.kind) { // what waits for the user comes first
    const draft = auto.rule.find(r => r.Value.State === 'draft');
    asel = auto.clue[0] ? {kind: 'clue', id: auto.clue[0].ID} : draft ? {kind: 'rule', id: draft.ID} : {kind: 'job', id: auto.job[0]?.ID || 0};
  }
  drawAuto();
  if (auto.job.some(j => j.Running)) later('automation', 3000);
};
function drawAuto() {
  const row = (kind, id, name, small, cls) => h`<li class="${cls}"><button type="button" data-w="auto" data-kind="${kind}" data-item="${id}" ${asel.kind === kind && asel.id === id && h`aria-current="true"`}><b>${name}</b><small>${small}</small></button></li>`;
  const group = (kind, title, rows, none) => h`<h2>${title}${kind !== 'clue' && h`<button type="button" class="quiet" data-w="auto" data-kind="${kind}" data-item="0" aria-label="新的${title}">加一条</button>`}</h2>${rows.length ? h`<ul class="rows">${rows}</ul>` : h`<p class="sub">${none}</p>`}`;
  swap($('#alist'), h`${auto.clue.length > 0 && group('clue', '合入后又被改过', auto.clue.map(c => row('clue', c.ID, c.Value.Title, `${nm(c.Value.Repo)}，${moment(c.Value.At)}`, 'wait')))}${
    group('job', '定时任务', auto.job.map(j => row('job', j.ID, j.Value.Title, j.Running ? '正在跑' : `${j.Value.On ? whenText(j.Value) : '停着'}，${nm(j.Value.Repo)}${jobState(j.Value)}`)), '还没有。比如每晚跑一遍测试，或者每周查一次过期依赖。')}${
    group('template', '任务模板', auto.template.map(t => row('template', t.ID, t.Value.Title, nm(t.Value.Repo) || '所有仓库')), '还没有。')}${
    group('rule', '学到的规则', auto.rule.map(r => row('rule', r.ID, r.Value.Why, `${nm(r.Value.Repo)}，${RULE[r.Value.State]}`, r.Value.State === 'draft' && 'wait')), 'agent 估错几次同样的事，会自己起草一条。')}`);
  const x = asel.id ? auto[asel.kind].find(i => i.ID === asel.id) : null;
  put($('#afile'), {job: jobForm, template: templateForm, rule: ruleForm, clue: clueCard}[asel.kind](x?.Value || {}, x));
  everyChanged();
}
const formOf = (kind, title, rows, buttons, after) => h`<form class="file" data-guard data-send="${kind}"><div class="scroll form"><div class="head"><h2>${title}</h2></div>${rows}${after}</div><footer class="decide"><p class="wrong" role="alert"></p><div class="row"><button class="act go">保存</button>${buttons}</div></footer></form>`;
const removeButton = (kind, id) => id && h`<span class="sp"></span><button type="button" class="act stop" data-w="remove" data-kind="${kind}" data-item="${id}">删除</button>`;
function jobForm(j, x) {
  const looks = looksOf(j);
  return formOf('job', x ? j.Title : '新的定时任务', h`${field('名字', text1('Title', j.Title, 'required'))}${field('仓库', choice('Repo', repoOptions('选一个'), j.Repo))}${field('做法', choice('Kind', JOBS, j.Kind || 'ask'))}${
    field('要做的事', area('Text', j.Text, '跑命令时一行一条，例如 go test ./...。让 agent 做时，像跟同事说话一样写。'))}
    <div class="tools field"><span>什么时候</span>${choice('Every', EVERY, j.Every || 'daily')}${choice('week', {...WEEK}, j.Every === 'weekly' ? j.Day : 1)}<label class="monthly">几号 <input type="number" name="month" min="1" max="31" value="${j.Every === 'monthly' ? j.Day : 1}"></label><input type="time" name="At" value="${j.At || '02:00'}" required aria-label="几点"></div>
    <p class="sub issues">每 10 分钟用你电脑上 gh 的登录看一次 GitHub，没有新的就不花额度。每条新 issue 开一次只能读代码的会话，一天最多 10 条，多的明天看。以前的不补，工作站没开时来的等开了再看。</p>
    <p class="sub timed">电脑睡着或工作站没开时会错过，醒来后几小时内补跑一次。</p>
    ${tickbox('On', x ? j.On : true, '自动跑', '结果进收件箱。')}`,
  x && h`${j.Every !== 'issue' && h`<button type="button" class="act" data-w="runjob" data-item="${x.ID}" ${x.Running && 'disabled'}>${x.Running ? '正在跑' : '现在跑一次'}</button>`}${removeButton('job', x.ID)}`,
  x && h`${j.Problem && h`<p class="note stop">看不到 GitHub 上的 issue，每 10 分钟会再试：${j.Problem}</p>`}${looks.length > 0 && sec('接下来', h`<ul class="lines">${looks.map(l => h`<li class="line"><div><p><b>${l.Issue ? `#${l.Issue.Number} ${l.Issue.Title}` : '再看一次'}</b></p><p class="sub">${[lookAt(l, j), l.Why].filter(Boolean).join('，')}</p></div></li>`)}</ul>`)}${!j.Ended.startsWith('0001') && sec('上次的结果', h`<p class="sub">${moment(j.Ended)}，${j.OK ? '成了' : '没成'}${j.Task > 0 && h`，<button type="button" class="link" data-id="${j.Task}">${j.Task} 号任务</button>`}</p>${j.Result && (j.Kind === 'command' || !j.OK ? h`<pre tabindex="0">${j.Result.slice(-20000)}</pre>` : h`<div class="md">${markdown(j.Result)}</div>`)}`)}`);
}
function everyChanged() {
  const f = $('#afile [data-send=job]');
  if (!f) return;
  const issue = f.elements.Every.value === 'issue', kind = f.elements.Kind;
  if (issue) kind.value = 'ask'; // nothing else is allowed, because anybody can write an issue
  kind.closest('.field').hidden = f.elements.At.hidden = issue;
  f.querySelector('.issues').hidden = !issue;
  f.querySelector('.timed').hidden = issue;
  f.elements.week.hidden = f.elements.Every.value !== 'weekly';
  f.querySelector('.monthly').hidden = f.elements.Every.value !== 'monthly';
}
const templateForm = (t, x) => formOf('template', x ? t.Title : '新模板', h`${field('名字', text1('Title', t.Title, 'required'))}${field('仓库', choice('Repo', repoOptions('用的时候再选'), t.Repo))}${
  field('需求', area('Text', t.Text, '修复：{现象}'), '花括号里的字留到用的时候填。')}${field('只能改哪里', area('Scope', t.Scope, '可以不写'))}${field('做完是什么样', area('Done', t.Done, '一行一条'))}`,
  x && h`<button type="button" class="act" data-w="usetemplate" data-item="${x.ID}">用它交代一件事</button>${removeButton('template', x.ID)}`);
const ruleForm = (r, x) => formOf('rule', x ? r.Why : '新规则', h`${x && r.State === 'draft' && h`<p class="note">由 ${(r.From || []).join('、')} 号任务的结果起草，你打开才生效。放到以前的任务上，能纠正 ${r.Fixes} 次，多提高 ${r.Harms} 次。</p>`}${
  x && r.State !== 'draft' && h`<p class="sub">用上过 ${r.Hits} 次${r.LastHit.startsWith('0001') ? '' : `，最近一次 ${moment(r.LastHit)}`}。${r.State === 'on' && NOW - Date.parse(r.LastHit.startsWith('0001') ? r.Decided : r.LastHit) > auto.idle * 864e5 ? '很久没用上了，可以考虑停用。' : ''}</p>`}
  <p class="sub">规则只会把估计往上提，不会放松。</p>${field('为什么', text1('Why', r.Why, 'required'))}${field('仓库', choice('Repo', repoOptions('选一个'), r.Repo))}${field('碰到这些路径', area('Paths', r.Paths, 'wallet/**'), '一行一个，和关键词满足一样就算碰到。')}${field('或需求里有这些词', text1('Keywords', (r.Keywords || []).join('，')))}
  <div class="tools field"><span>至少算作</span><label>风险 ${choice('Risk', {'': '不管', medium: '中', high: '高'}, r.Risk)}</label><label>大小 ${choice('Size', {'': '不管', M: '中', L: '大'}, r.Size)}</label></div>${
  field('评估时必须看过这些文件', area('Files', r.Files, '一行一个，可以不写'))}${tickbox('On', x ? r.State === 'on' : true, '生效')}`,
  x && !r.Key && r.State !== 'on' && removeButton('rule', x.ID));
const clueCard = (c, x) => h`<div class="scroll"><div class="head"><h2>${c.Title}</h2><p>${c.Task} 号，${nm(c.Repo)}</p></div><p class="note">${c.Reason}</p>${sec('后来的提交', h`<p>${c.Subject}</p><p class="path">${c.Commit}</p>`)}<p class="sub">确认是当初没做对，会算进估计的准确度，也可能起草一条规则。</p></div>
  <footer class="decide"><div class="row"><button type="button" class="act go" data-w="clue" data-item="${x.ID}" data-wrong="1">是当初没做对</button><button type="button" class="act" data-w="clue" data-item="${x.ID}">跟那次没关系</button><span class="sp"></span><button type="button" class="quiet" data-id="${c.Task}">看任务</button></div></footer>`;
ACTS.auto = b => { if (!leaving()) return; asel = {kind: b.dataset.kind, id: +b.dataset.item}; drawAuto(); };
ACTS.runjob = async b => { if (formEdited()) return toast('先保存，再跑'); await api('POST', `/ui/jobs/${b.dataset.item}/run`, {}); toast('开始跑了，结果会进收件箱'); await PAGES.automation(); };
ACTS.clue = async b => { await api('POST', `/ui/clues/${b.dataset.item}`, {Wrong: !!b.dataset.wrong}); toast('记下了'); asel = {kind: '', id: 0}; await PAGES.automation(); };
ACTS.remove = async b => {
  if (!sure(b, '再点一次就删掉')) return;
  await api('POST', `/ui/${b.dataset.kind}s/${b.dataset.item}/delete`, {});
  put($('#afile'), ''); asel = {kind: b.dataset.kind, id: 0}; toast('删掉了'); await PAGES.automation();
};
ACTS.usetemplate = b => { if (leaving()) useTemplate(auto.template.find(t => t.ID === +b.dataset.item).Value); };

const templateText = t => [t.Text, t.Scope && `只能改：${t.Scope}`, t.Done && `做完是什么样：\n${linesOf(t.Done).map(x => '- ' + x).join('\n')}`].filter(Boolean).join('\n\n');
let templates = null, holes = []; // what the template in the dialog left for the user to fill in
async function loadTemplates() {
  templates = await api('GET', '/ui/templates');
  put($('#tpl'), h`<option value="">不用模板</option>${templates.map(t => h`<option value="${t.ID}">${t.Value.Title}</option>`)}`);
}
function fillTemplate(t) {
  holes = t.Text.match(/\{[^{}\n]+\}/g) || [];
  $('#what').value = templateText(t);
  if (t.Repo) $('#where').value = t.Repo;
  nextHole();
}
function nextHole() {
  const w = $('#what'), hole = holes.find(x => w.value.includes(x));
  w.focus();
  if (hole) w.setSelectionRange(w.value.indexOf(hole), w.value.indexOf(hole) + hole.length);
  return hole;
}
function useTemplate(t) { write('agent', templateText(t), {Repo: t.Repo}); fillTemplate(t); }

const rulesIn = f => [...f.querySelectorAll('.rule')].map(r => { const g = n => r.querySelector(`[data-r=${n}]`).value; return {Name: g('name').trim(), Paths: linesOf(g('paths')), Keywords: wordsOf(g('words')), Risk: g('risk')}; }).filter(r => r.Name || r.Paths.length || r.Keywords.length);
const SEND = {
  job: f => { const v = values(f); return ['/ui/jobs', {ID: asel.id, Title: v.Title, Repo: v.Repo, Text: v.Text, Kind: v.Kind, Every: v.Every, Day: v.Every === 'weekly' ? +v.week : v.Every === 'monthly' ? +v.month : 0, At: v.At, On: 'On' in v}]; },
  template: f => ['/ui/templates', {ID: asel.id, ...values(f)}],
  rule: f => { const v = values(f); return ['/ui/rules', {ID: asel.id, Why: v.Why, Repo: v.Repo, Paths: linesOf(v.Paths), Keywords: wordsOf(v.Keywords), Risk: v.Risk, Size: v.Size, Files: linesOf(v.Files), On: 'On' in v}]; },
  work: f => { const v = values(f); return ['/ui/settings/work', {StandIns: Object.fromEntries(Object.entries(v).filter(([k]) => k.startsWith('s-')).map(([k, to]) => [k.slice(2), to])), Root: v.Root, Writers: +v.Writers, StepMinutes: +v.StepMinutes, Engines: Object.fromEntries(conf.Steps.map(s => [s.Role, v['e-' + s.Role]]))}]; },
  repo: f => {
    const v = values(f), all = new FormData(f);
    return ['/ui/settings/repo', {Repo: part.slice(5), Base: v.Base.trim(), MRTarget: v.MRTarget.trim(), Aliases: wordsOf(v.Aliases), Tests: linesOf(v.Tests), Writes: linesOf(v.Writes), TestSeconds: (+v.minutes || 0) * 60, Engines: 'Follow' in v ? [] : all.getAll('Engines'),
      Rules: rulesIn(f), Confirmed: 'Confirmed' in v, Title: v.Title, Path: v.Path}];
  },
  common: f => ['/ui/settings/common', {Engines: new FormData(f).getAll('Engines'), Rules: rulesIn(f)}],
  addrepos: f => ['/ui/repos/add', {Paths: new FormData(f).getAll('Path')}],
  limits: f => ['/ui/settings/limits', Object.fromEntries(Object.entries(values(f)).map(([k, v]) => [k, +v]))],
  autobackup: f => { const v = values(f); return ['/ui/settings/backup', {On: 'On' in v, Keep: +v.Keep, Dir: v.Dir, Password: v.Password}]; },
  daily: f => { const v = values(f); return ['/ui/daily', {Morning: v.Morning, Evening: v.Evening, Weekend: 'Weekend' in v}]; },
  connector: f => {
    const v = values(f), of = kind => Object.fromEntries(service.fields.filter(x => (x.kind === 'secret') === kind).map(x => [x.key, x.kind === 'switch' ? (x.key in v ? '1' : '') : v[x.key] || '']));
    return [linkPath(), {On: true, Agreed: 'Agreed ' in v, Files: 'Files ' in v, Settings: of(false), Secrets: of(true)}];
  },
  voice: f => ['/ui/voice', {Command: values(f).Command}],
  phone: f => ['/ui/phone', {Address: values(f).Address}],
  answer: f => [linkPath() + '/answer', {ID: f.dataset.of, Value: values(f).Value}],
  secret: f => ['/ui/secret', {Kind: f.dataset.kind, Of: f.dataset.of || '', Value: values(f).Value}],
};
async function sendForm(e) {
  const f = e.target.closest('form[data-send]');
  if (!f) return;
  e.preventDefault();
  const kind = f.dataset.send, wrong = f.querySelector('.wrong'), button = f.querySelector('.go, button:not([type=button])');
  if (wrong) wrong.textContent = '';
  button.disabled = true;
  try {
    if (kind === 'sources') return await sendSources(f);
    if (kind === 'find') return await findRepos(values(f).In);
    const [path, body] = SEND[kind](f), r = await api('POST', path, body);
    f.removeAttribute('data-guard'); // saved
    if (kind === 'addrepos') addable = null;
    if (kind in auto0) { asel = {kind, id: r.ID}; toast('存好了'); templates = null; await PAGES.automation(); }
    else await applied(r, {secret: '存进钥匙串了', connector: '存好了，正在连接', answer: '交给它了', addrepos: '加进名单了'}[kind] || '存好了');
  } catch (x) {
    if (x.status === 401) return;
    if (!wrong) return fail(x);
    wrong.textContent = x.status ? x.message : '没存下：连不上后台。';
  } finally { button.disabled = false; }
}
const auto0 = {job: 1, template: 1, rule: 1};

/* 设置 */
let conf = null, care = null, setup = null, // what is ready, null before it was asked for
   reps = null, part = '';
const PARTS = {ready: '准备情况', work: '引擎和分工', limits: '用量上限', chat: '聊天软件', sources: 'Jira、日历、代码平台', phone: '手机', daily: '早报和提醒', data: '数据和备份', repos: '仓库名单', common: '共用设置'};
const SHELVES = {'': ['ready'], agent: ['work', 'limits'], 连接: ['chat', 'sources', 'phone'], 日常: ['daily', 'data']};
const opt = (name, control, hint, tall) => h`<label class="opt ${tall && 'tall'}"><span>${name}${hint && h`<small>${hint}</small>`}</span>${control}</label>`;
const group = (name, hint, rows) => h`<section class="sec group"><h3>${name}</h3>${hint && h`<p class="sub">${hint}</p>`}<div class="opts" role="group" aria-label="${name}">${rows}</div></section>`;
const unit = (before, input, after) => h`<span class="unit">${before}${input}${after && h`<i>${after}</i>`}</span>`;
const toggle = (name, on, value) => h`<input type="checkbox" role="switch" class="switch" name="${name}" value="${value || 'on'}" ${on && 'checked'}>`;
const flip = (act, on) => h`<button type="button" role="switch" class="switch" aria-checked="${String(!!on)}" data-w="${act}"></button>`; // works at once, without 保存
const flipped = b => { const on = b.getAttribute('aria-checked') !== 'true'; return [on, () => b.setAttribute('aria-checked', String(on))]; };
const saveBar = h`<footer class="decide save"><p class="wrong" role="alert"></p><div class="row"><span class="sub">有改动还没保存</span><span class="sp"></span><button type="button" class="act" data-w="undo">撤销</button><button class="act go">保存</button></div></footer>`;
const dirty = f => f.toggleAttribute('data-dirty', !!f.dataset.touched || edited(f));
const unfitText = s => s.replace(/请运行 work-agent flow doctor \S+$/, ''); // the page has a button for that
// restarted waits for the daemon, which starts again with the new settings.
async function restarted(r) {
  for (let i = 0; r && !r.Waits && i < 30; i++) {
    await new Promise(ok => setTimeout(ok, 300));
    const s = await api('GET', '/ui/settings').catch(e => { if (e.status === 401) throw e; });
    if (s && !s.Restart) break;
  }
}
async function applied(r, say) {
  toast(r?.Waits ? '存好了，正在进行的步骤做完后生效' : say);
  await restarted(r);
  setup = null;
  if (shown('settings')) await PAGES.settings();
}
// sendSources saves the names and addresses first, because a secret is kept under what it is for.
async function sendSources(f) {
  const v = values(f), was = conf.Sources, Jira = {URL: v.jurl.trim(), Email: v.jmail.trim(), JQL: v.jql.trim()}, typed = v.jtoken.trim();
  const given = [...f.querySelectorAll('[data-cal]')].map(x => ({ID: +x.dataset.cal, Name: x.querySelector('[data-c=name]').value.trim(), Address: x.querySelector('[data-c=address]').value.trim()})).filter(c => c.ID || c.Name || c.Address);
  const no = text => Object.assign(new Error(text), {status: 400});
  if (given.some(c => !c.Name)) throw no('日历要有名字。不要的日历点右边的 ×，再保存。');
  if (typed && !Jira.URL) throw no('先填 Jira 地址，token 才知道是给谁的。');
  const servers = [...f.querySelectorAll('[data-server]')].map(x => ({Host: x.querySelector('[data-c=host]').value.trim(), Token: x.querySelector('[data-c=token]').value.trim()})).filter(x => x.Host || x.Token);
  if (servers.some(x => !x.Host)) throw no('先填代码平台的地址，token 才知道是给谁的。');
  const Hosts = servers.map(x => x.Host), Calendars = given.map(({ID, Name}) => ({ID, Name})), same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  let r, saved = was, missed = '';
  if (!same([Jira, Calendars, Hosts], [was.Jira, was.Calendars, was.Hosts])) {
    r = await api('POST', '/ui/settings/sources', {...was, Jira, Calendars, Hosts}); // Feishu and Telegram were set by the first version, which may run again
    f.removeAttribute('data-guard');
    await restarted(r);
    saved = (await api('GET', '/ui/settings')).Sources;
  }
  const secrets = [...given.map((c, i) => ['calendar', String(saved.Calendars[i]?.ID), c.Address]), ...servers.map(x => ['gitlab', hostName(x.Host), x.Token])];
  if (typed && r?.Waits && Jira.URL !== was.Jira.URL) missed = 'Jira 的新地址还没生效，token 等一会儿再填'; // it would go to the old server
  else secrets.push(['jira', '', typed]); // the last one, because it starts the daemon again
  try { for (const [Kind, Of, Value] of secrets) if (Value) r = await api('POST', '/ui/secret', {Kind, Of, Value}) || r; }
  catch (e) { if (e.status === 401 || f.dataset.guard !== undefined) throw e; missed = `密钥没存进去：${e.message}`; }
  f.removeAttribute('data-guard');
  await applied(r, missed || '存好了');
  if (missed) toast(missed);
}
PAGES.settings = async () => {
  part ||= localStorage.spart || 'ready';
  [conf, reps] = await Promise.all([api('GET', '/ui/settings'), api('GET', '/ui/repos')]);
  if (part === 'chat' || part.startsWith('chat/')) [services, voice] = await Promise.all([api('GET', '/ui/connectors'), api('GET', '/ui/voice')]);
  if (part === 'phone') phone = await api('GET', '/ui/phone');
  if (part === 'data') care = await api('GET', '/ui/care');
  if (part.startsWith('chat/')) { if (services.List.some(c => 'chat/' + c.name === part)) service = await api('GET', linkPath()); else part = 'chat'; }
  if (part.startsWith('repo/') && !reps.Repos.some(r => 'repo/' + r.Name === part)) part = 'repos';
  if (part.startsWith('repo/') ? false : !part.startsWith('chat/') && !PARTS[part]) part = 'ready';
  if (part === 'ready') await checkReady(); else if (!setup?.length) checkReady().catch(() => {});
  drawSettings();
  if (part === 'work' && reps.Engines.some(e => e.Checking)) watchEngines();
  if (part.startsWith('chat/')) { linkState(); watchLink(part); }
};
const checkReady = async () => { setup = await api('GET', '/ui/ready'); if (shown('settings') && conf) drawParts(); };
function watchEngines() {
  clearTimeout(watching);
  watching = setTimeout(() => { if (!shown('settings') || part !== 'work') return; if (formEdited()) watchEngines(); else PAGES.settings().catch(fail); }, 3000);
}
const repoState = r => r.Lost ? ['找不到了', true] : [r.Confirmed ? '' : r.Configured ? '规则等你确认' : '还没设置'];
function drawParts() {
  const ready = setup || [], lacks = ready.filter(x => !x.OK && !x.Optional), bad = new Set(lacks.map(x => x.Part)), chat = ready.find(x => x.Part === 'chat');
  const {Limits: l, Today: t, Daily: d, Sources: s} = conf, engines = [...new Set(Object.values(conf.Work.Engines))];
  const now = {ready: ready.length > 0 && (lacks.length ? `差 ${lacks.length} 项` : '都好了'), work: engines.length > 1 ? `${engines.length} 个引擎` : ENGINE[engines[0]] || engines[0], limits: conf.Out.length > 0 ? `${conf.Out.map(x => ENGINE[x.Name] || x.Name).join('、')} 用完了` : `今天 $${t.USD.toFixed(2)}${l.DayUSD ? ` / ${l.DayUSD}` : ''}`,
    chat: chat && (chat.OK ? chat.Detail : '没在收'), sources: [s.Jira.URL && 'Jira', s.Calendars.length > 0 && `${s.Calendars.length} 个日历`, s.Hosts.length > 0 && 'GitLab'].filter(Boolean).join('、') || '没接', daily: [d.Morning, d.Evening].filter(Boolean).join('、') || '关着'};
  const row = (id, name, small, wrong) => h`<li><button type="button" data-w="part" data-part="${id}" ${id === part.replace(/^chat\/.*/, 'chat') && h`aria-current="true"`}><b>${name}</b><small class="${wrong && 'bad'}">${small}</small></button></li>`;
  swap($('#slist'), h`${Object.entries(SHELVES).map(([k, all]) => h`${k && h`<h2>${k}</h2>`}<ul class="rows">${all.map(id => row(id, PARTS[id], bad.has(id) ? '要弄好' : now[id], bad.has(id) || id === 'ready' && lacks.length > 0))}</ul>`)}${
h`<h2>仓库</h2><ul class="rows">${row('repos', PARTS.repos, `${reps.Repos.length} 个`)}${row('common', PARTS.common, reps.Common.Rules.length > 0 && `${reps.Common.Rules.length} 条规则`)}${reps.Repos.map(r => row('repo/' + r.Name, r.Title || r.Name, ...repoState(r)))}</ul>`}`);
}
function drawSettings() {
  drawParts();
  const at = $('#sfile .scroll')?.scrollTop, same = $('#sfile').dataset.part === part;
  $('#sfile').dataset.part = part;
  put($('#sfile'), h`${conf.Restart && h`<p class="note">新的设置在正在进行的步骤做完后生效。</p>`}${part.startsWith('repo/') ? repoPart(reps.Repos.find(r => 'repo/' + r.Name === part)) : part.startsWith('chat/') ? linkPart() : {ready: readyPart, work: workPart, limits: limitsPart, chat: chatPart, phone: phonePart, sources: sourcesPart, daily: dailyPart, data: dataPart, repos: reposPart, common: commonPart}[part]()}`);
  if (same && at) $('#sfile .scroll').scrollTop = at;
}
ACTS.part = async b => { if (!leaving()) return; part = localStorage.spart = b.dataset.part; if (shown('settings')) await PAGES.settings(); else await go('settings'); };
ACTS.undo = () => { drawSettings(); $('#sfile').focus(); };
function readyPart() {
  const row = x => h`<li class="line ${x.OK ? 'ok' : x.Optional ? '' : 'bad'}"><div><p><b>${x.Name}</b></p><p class="sub">${unfitText(x.Detail)}</p></div>${x.Part && h`<button type="button" class="act" data-w="part" data-part="${x.Part}">${x.OK ? '看看' : '去设置'}</button>`}</li>`;
  const [bad, more, good] = [setup.filter(x => !x.OK && !x.Optional), setup.filter(x => !x.OK && x.Optional), setup.filter(x => x.OK)], list = all => h`<ul class="lines ready">${all.map(row)}</ul>`;
  return h`<div class="scroll"><div class="head"><h2>准备情况</h2><p>${bad.length ? `还差 ${bad.length} 项，弄好了 agent 才能干活。` : '该有的都有了，agent 可以干活。'}</p></div>${bad.length > 0 && sec('要弄好', list(bad))}${more.length > 0 && sec('可以再接上，不接也行', list(more))}${
    good.length > 0 && h`<details class="sec" ${!bad.length && 'open'}><summary>已经好了 ${good.length} 项</summary>${list(good)}</details>`}</div>`;
}
const ENGINE = {claude: 'Claude Code', codex: 'Codex', grok: 'Grok', agy: 'Antigravity'};
function workPart() {
  const w = conf.Work, unfit = Object.fromEntries(reps.Engines.map(e => [e.Name, e])), nameOf = n => ENGINE[n] || n;
  const names = s => Object.fromEntries(reps.Engines.map(e => [e.Name, nameOf(e.Name) + (e.Read || s.Kind === 'write' && e.Write ? '（还不能用）' : '')]));
  return h`<form class="file" data-guard data-send="work"><div class="scroll"><div class="head"><h2>引擎和分工</h2><p>哪一步交给谁做，同时做几件。</p></div>
    ${group('每一步用谁', '写代码和审查用不同的引擎，容易互相挑出问题。仓库也要允许用它。', conf.Steps.map(s => opt(s.Name, choice('e-' + s.Role, names(s), w.Engines[s.Role]))))}
    ${group('额度用完了换谁', '不选就等它恢复。换的那个也要通过检查，仓库也要允许用它。', reps.Engines.filter(e => Object.values(w.Engines).includes(e.Name) || conf.StandIns[e.Name]).map(e => opt(nameOf(e.Name), choice('s-' + e.Name, {'': '等它恢复', ...Object.fromEntries(reps.Engines.filter(x => x !== e).map(x => [x.Name, `换 ${nameOf(x.Name)}`]))}, conf.StandIns[e.Name]))))}
    ${group('怎么跑', '', h`${opt('同时写代码的 agent', unit('', h`<input type="number" name="Writers" min="1" max="8" value="${w.Writers}">`, '个'))}${opt('每一步最多跑', unit('', h`<input type="number" name="StepMinutes" min="5" max="240" value="${w.StepMinutes}">`, '分钟'))}${opt('仓库大多放在', text1('Root', w.Root, h`required spellcheck="false"`), '加仓库的时候先从这里找。', true)}`)}
    ${group('推送之后', '推上去的分支，7 天内每几分钟看一次 CI。没过就进收件箱，点一下让 agent 修。', opt('没过就自动起草修复', flip('cifix', conf.CIFix), '自动评估、写好方案，再来找你批准。同一个分支最多两次，用你的额度。'))}
    ${sec('检查引擎', h`<p class="sub">确认它守规矩：只读时不写文件，写的时候不出工作目录。会在一个玩具仓库里开几次真实会话，联网，也用你的额度。没通过检查的不会被用上。</p><ul class="lines ready">${reps.Engines.map(e => h`<li class="line ${e.Checking ? '' : unfit[e.Name].Read || unfit[e.Name].Write ? Object.values(w.Engines).includes(e.Name) && 'bad' : 'ok'}"><div><p><b>${nameOf(e.Name)}</b></p><p class="sub">${e.Checking ? `正在检查：${e.Checking}` : unfitText(e.Read || e.Write) || '读和写都通过了检查'}</p></div><button type="button" class="act" data-w="checkengine" data-name="${e.Name}" ${e.Checking && 'disabled'}>检查</button></li>`)}</ul>`)}</div>
    ${saveBar}</form>`;
}
ACTS.cifix = async b => { const [On, show] = flipped(b); await api('POST', '/ui/settings/cifix', {On}); conf.CIFix = On; show(); toast(On ? 'CI 没过会自动起草修复' : '改回等你点'); };
function limitsPart() {
  const l = conf.Limits, t = conf.Today, n = (name, step) => h`<input type="number" name="${name}" min="0" max="100000" step="${step}" value="${l[name] || ''}" placeholder="不限">`;
  const used = (name, now, max, text) => h`<div class="opt tall"><span>${name}<b class="n">${text}</b></span>${max > 0 && h`<progress max="${max}" value="${Math.min(now, max)}" aria-label="${name}"></progress>`}</div>`;
  return h`<form class="file" data-guard data-send="limits"><div class="scroll"><div class="head"><h2>用量上限</h2><p>到了上限，任务做完手上这一步就停下来问你。</p></div>
    ${conf.Out.length > 0 && group('额度用完的引擎', '用它的任务都先放着，到时候自动接着做。', h`${conf.Out.map(x => h`<div class="opt"><span>${ENGINE[x.Name] || x.Name}<small>${moment(x.Until)} ${x.Guess ? '再试一次，它没说什么时候恢复' : '恢复'}</small></span><button type="button" class="act" data-w="tryengine" data-name="${x.Name}">现在就试</button></div>`)}`)}
    ${group('今天', '', h`${used('花费', t.USD, l.DayUSD, `$${t.USD.toFixed(2)}${l.DayUSD ? ` / $${l.DayUSD}` : ''}`)}${used('会话', t.Runs, l.DayRuns, `${t.Runs}${l.DayRuns ? ` / ${l.DayRuns}` : ''} 次${t.Unknown > 0 ? `，其中 ${t.Unknown} 次不报花费` : ''}`)}`)}
    ${group('花费', '按官方价目表算。订阅用户实际不按这个付钱，当作用量看。', h`${opt('每天最多', unit('$', n('DayUSD', '0.01')))}${opt('每个任务最多', unit('$', n('TaskUSD', '0.01')))}`)}
    ${group('会话次数', 'Codex 等引擎不报花费，只能靠次数限住。', h`${opt('每天最多', unit('', n('DayRuns', '1'), '次'))}${opt('每个任务最多', unit('', n('TaskRuns', '1'), '次'))}`)}
    <p class="sub sec">会超一点，因为手上这一步要做完；点“重试”就再加一份。定时任务、审查和提问当天不再开新会话。你自己在终端里开的会话不算在内。</p></div>
    ${saveBar}</form>`;
}
ACTS.tryengine = async b => { await api('POST', '/ui/engines/again', {Name: b.dataset.name}); toast('放着的任务马上接着做'); if (!formEdited()) await PAGES.settings(); };
ACTS.checkengine = async b => { if (!sure(b, '会联网、用额度，确定')) return; await api('POST', '/ui/engines/check', {Name: b.dataset.name}); toast('开始检查，几分钟后结果进收件箱'); if (!formEdited()) await PAGES.settings(); };
const ruleRow = r => h`<div class="rule"><input data-r="name" value="${r.Name}" placeholder="名字，例如 资金" aria-label="名字"><select data-r="risk" aria-label="算作">${[['high', '高风险'], ['medium', '中风险']].map(([k, v]) => h`<option value="${k}" ${k === r.Risk && 'selected'}>${v}</option>`)}</select><button type="button" class="round" data-w="droprule" aria-label="去掉这条">×</button><textarea data-r="paths" placeholder="路径，一行一个：wallet/**" aria-label="路径">${(r.Paths || []).join('\n')}</textarea><textarea data-r="words" placeholder="需求里的词：钱包、提现" aria-label="关键词">${(r.Keywords || []).join('，')}</textarea></div>`;
function repoPart(r) {
  const m = r.Mine, f = r.File, names = reps.Engines.map(e => e.Name), all = reps.Common, others = reps.Repos.filter(x => x !== r);
  return h`<form class="file" data-guard data-send="repo"><div class="scroll"><div class="head"><button type="button" class="quiet up" data-w="part" data-part="repos">仓库名单</button><h2>${r.Title || r.Name}</h2><p>${r.Confirmed ? '规则已确认' : '规则没确认之前，任务一律按高风险走'}</p></div>
    ${r.Lost && h`<p class="note stop">这个文件夹里找不到仓库了。搬走了就在下面改成新位置，不要了就移出名单。</p>`}
    ${group('名字和位置', '', h`${opt('名字', text1('Title', r.Title || r.Name, 'maxlength=40'), '随便起，只改显示，文件夹不动。')}${opt('文件夹', text1('Path', r.Path, h`required autocapitalize="none" spellcheck="false"`), '搬走了就改成新位置。设置都留着，规则要重新看一遍。', true)}`)}
    ${(f.Hash || f.Problem) && sec('仓库自带的设置', f.Problem ? h`<p class="note stop">.work-agent.yaml 没有用上：${f.Problem}</p>` : h`<p class="sub">来自基线分支的 .work-agent.yaml。你在下面填了的以你的为准，规则两边都算。</p><pre>${[f.TestCommands?.length && '测试：\n  ' + f.TestCommands.join('\n  '), f.AgentCommands?.length && 'agent 能跑：\n  ' + f.AgentCommands.join('\n  '), f.HardRules?.length && '规则：\n  ' + f.HardRules.map(x => `${x.Name}（${zh(x.Risk)}）${[...(x.Paths || []), ...(x.Keywords || [])].join('，')}`).join('\n  ')].filter(Boolean).join('\n') || '只写了分支'}</pre>${
      f.Confirmed ? h`<p class="sub">你确认过这一版。</p>` : h`<div class="note">这些命令会在你电脑上跑。看过再点。<button type="button" class="act" data-w="repofile" data-hash="${f.Hash}">看过了，用上</button></div>`}`)}
    ${others.length > 0 && h`<div class="tools sec"><label>照抄 <select id="copyfrom" aria-label="照抄哪个仓库">${others.map(x => h`<option value="${x.Name}">${x.Title || x.Name}</option>`)}</select></label><button type="button" class="act" data-w="copyrepo">抄过来</button><span class="sub">测试命令、引擎和规则，看过再保存。</span></div>`}
    ${group('测试', '', h`${opt('测试命令', area('Tests', m.Tests || [], '一行一条，例如 go test ./...'), 'agent 写的代码靠它验收，每条都要通过。不能有管道、引号、重定向。', true)}${opt('最多跑', unit('', h`<input type="number" name="minutes" min="0" max="120" value="${m.TestSeconds / 60 || ''}" placeholder="默认">`, '分钟'))}${opt('写代码时 agent 自己能跑的命令', area('Writes', m.Writes || [], '不填就是上面的测试命令'), '', true)}`)}
    ${sec('碰到这些就算有风险', h`${all.Rules.length > 0 && h`<p class="sub">共用的 ${all.Rules.length} 条也算：${all.Rules.map(x => x.Name).join('、')}。<button type="button" class="link" data-w="part" data-part="common">去看</button></p>`}<div id="rules">${(m.Rules || []).map(ruleRow)}</div><div class="tools"><button type="button" class="act" data-w="addrule">加一条</button><button type="button" class="act" data-w="draftrules">按目录名起草</button></div><div class="opts">${opt('这些规则我看过了', toggle('Confirmed', m.Confirmed), '不开也能存，只是任务都按高风险走。')}</div>`)}
    ${group('分支和别名', '', h`${opt('从哪个分支开工', text1('Base', m.Base, h`placeholder="${r.BaseBranch}" spellcheck="false"`))}${opt('合并请求合到', text1('MRTarget', m.MRTarget, h`placeholder="同一个分支" spellcheck="false"`))}${opt('别名', text1('Aliases', (m.Aliases || []).join('，')), '交代任务时可以这么叫它。')}`)}
    ${group('允许用的引擎', '代码会发给所选引擎的服务商。', h`${opt('跟共用设置走', toggle('Follow', !m.Engines?.length), `现在是 ${(all.Engines.length ? all.Engines : ['claude']).map(n => ENGINE[n] || n).join('、')}`)}${names.map(n => h`<label class="opt own"><span>${ENGINE[n] || n}</span>${toggle('Engines', (m.Engines?.length ? m.Engines : all.Engines.length ? all.Engines : ['claude']).includes(n), n)}</label>`)}`)}
    ${fold('让同事也用上这份设置', h`<p class="sub">把下面的内容存成仓库根目录的 .work-agent.yaml，走正常的合并。每个人第一次用时会看到内容并确认。</p><div id="repofile"><button type="button" class="act" data-w="makefile">生成内容</button></div>`)}
    ${sec('移出名单', h`<p class="sub">工作站里不再出现，也不能给它派活。文件一个都不动，设置和做过的任务都留着，随时能放回来。</p><button type="button" class="act" data-w="outrepo" data-name="${r.Name}">移出名单</button>`)}</div>
    ${saveBar}</form>`;
}
let addable = null, foundIn = ''; // repositories that could be added, null before anybody looked
async function findRepos(at) {
  foundIn = at.trim();
  addable = await api('GET', '/ui/repos/found?' + new URLSearchParams({in: foundIn}));
  if (shown('settings') && part === 'repos') drawSettings();
  $('#found input')?.focus();
}
function reposPart() {
  const row = r => { const [state, bad] = repoState(r); return h`<li class="line ${bad ? 'bad' : r.Confirmed && r.Tests.length > 0 && 'ok'}"><div><p><b>${r.Title || r.Name}</b></p><p class="sub"><span class="path">${tilde(r.Path)}</span></p></div><span class="sub">${state || (r.Tests.length ? '' : '没有测试命令')}</span><button type="button" class="act" data-w="part" data-part="repo/${r.Name}">设置</button></li>`; };
  return h`<div class="scroll"><div class="head"><h2>仓库名单</h2><p>只有你加进来的才算，放在哪都行。没加的，工作站不看也不动。</p></div>
    ${sec(`名单里的 ${reps.Repos.length} 个`, reps.Repos.length > 0 ? h`<ul class="lines ready">${reps.Repos.map(row)}</ul>` : h`<p class="sub">还没有，在下面加一个。</p>`)}
    ${sec('加仓库', h`<form class="secret" data-send="find"><label class="field"><span>文件夹</span><input name="In" value="${foundIn}" placeholder="~/work" autocapitalize="none" autocorrect="off" spellcheck="false" aria-describedby="findhint"></label><button class="act go">找一找</button><p class="sub" id="findhint">填仓库自己，或者放着很多仓库的文件夹。空着就找常用的地方，和 Claude、Codex 最近干过活的地方。</p><p class="wrong" role="alert"></p></form>
      <div id="found" role="status">${addable && (addable.length ? h`<form data-send="addrepos"><p class="sub">找到 ${addable.length} 个还没加的，勾上就加：</p><div class="opts">${addable.map(x => h`<label class="check"><input type="checkbox" name="Path" value="${x.Path}" ${addable.length === 1 && 'checked'}><span>${x.Path.split('/').pop()}<small><span class="path">${tilde(x.Path)}</span>${x.Used && '，agent 最近在这里干过活'}</small></span></label>`)}</div><p class="wrong" role="alert"></p><button class="act go">加进名单</button></form>` : h`<p class="sub">${foundIn ? '这里没有' : '没找到'}还没加的仓库。往下找三层，再深的直接填它自己的路径。</p>`)}</div>`)}
    ${reps.Out.length > 0 && h`<details class="sec"><summary>移出的 ${reps.Out.length} 个</summary><ul class="lines">${reps.Out.map(r => h`<li class="line"><div><p><b>${r.Title || r.Name}</b></p><p class="sub"><span class="path">${tilde(r.Path)}</span></p></div><button type="button" class="act" data-w="backrepo" data-name="${r.Name}">放回来</button></li>`)}</ul></details>`}</div>`;
}
function commonPart() {
  const c = reps.Common;
  return h`<form class="file" data-guard data-send="common"><div class="scroll"><div class="head"><h2>共用设置</h2><p>对名单里的每个仓库都算数，不用一个个填。</p></div>
    ${group('允许用的引擎', '仓库没有自己选的，就用这里的。都不开就只用 Claude Code。代码会发给所选引擎的服务商。', reps.Engines.map(e => opt(ENGINE[e.Name] || e.Name, toggle('Engines', c.Engines.includes(e.Name), e.Name))))}
    ${sec('碰到这些就算有风险', h`<p class="sub">加在每个仓库自己的规则之上。每个仓库仍然要你看过规则、点了确认，才不按高风险走。</p><div id="rules">${c.Rules.map(ruleRow)}</div><div class="tools"><button type="button" class="act" data-w="addrule">加一条</button></div>`)}</div>
    ${saveBar}</form>`;
}
const moveOut = async (b, Out) => applied(await api('POST', '/ui/repos/out', {Repo: b.dataset.name, Out}), Out ? '移出名单了' : '放回来了');
ACTS.outrepo = async b => { if (!sure(b, '再点一次就移出') || !leaving()) return; await moveOut(b, true); };
ACTS.backrepo = b => moveOut(b, false);
ACTS.copyrepo = b => {
  const f = b.closest('form'), m = reps.Repos.find(r => r.Name === $('#copyfrom').value).Mine, e = f.elements;
  e.Tests.value = (m.Tests || []).join('\n'); e.Writes.value = (m.Writes || []).join('\n'); e.minutes.value = m.TestSeconds / 60 || '';
  e.Follow.checked = !m.Engines?.length;
  if (m.Engines?.length) for (const x of e.Engines) x.checked = m.Engines.includes(x.value);
  put($('#rules'), h`${(m.Rules || []).map(ruleRow)}`);
  e.Confirmed.checked = false; // that was about the other repository
  touch(b); toast('抄过来了，看过再保存');
};
const touch = b => { const f = b.closest('form'); f.dataset.touched = 1; dirty(f); };
ACTS.addrule = b => { $('#rules').insertAdjacentHTML('beforeend', ruleRow({}).s); touch(b); $('#rules .rule:last-child input').focus(); };
ACTS.droprule = b => { touch(b); b.closest('.rule').remove(); };
ACTS.draftrules = async b => {
  const have = new Set([...document.querySelectorAll('#rules [data-r=name]')].map(x => x.value)), all = (await api('POST', '/ui/repos/draft', {Repo: part.slice(5)}) || []).filter(r => !have.has(r.Name));
  if (!all.length) return toast('目录名里没看出要加的');
  $('#rules').insertAdjacentHTML('beforeend', all.map(r => ruleRow(r).s).join(''));
  touch(b); toast(`起草了 ${all.length} 条，看过再保存`);
};
ACTS.repofile = async b => { if (!leaving()) return; await api('POST', '/ui/repos/file', {Repo: part.slice(5), Hash: b.dataset.hash}); toast('用上了'); await PAGES.settings(); };
ACTS.makefile = async () => { const r = await api('GET', '/ui/repos/file?' + new URLSearchParams({repo: part.slice(5)})); put($('#repofile'), h`<pre tabindex="0">${r.Text}</pre><button type="button" class="act" data-w="copy" data-text="${r.Text}">复制</button>`); };
/* 手机 */
let phone = null, voice = null;
function phonePart() {
  const p = phone, steps = h`<p>工作站只开在这台电脑上，不放到公网。手机通过你自己的私有网络连进来，推荐 Tailscale：</p><ol class="steps"><li>电脑和手机都装 Tailscale，登录同一个账号。</li><li>在 Tailscale 后台打开 MagicDNS 和 HTTPS Certificates。</li><li>在电脑的终端运行下面这句，它会给出一个 https 地址，填到下面。</li></ol><pre>tailscale serve --bg ${p.Port}</pre><p class="sub">不要用 tailscale funnel，那会放到公网；从那里来的请求，工作站一律不认。</p>`, how = p.Address ? fold('怎么连', h`<div>${steps}</div>`) : sec('怎么连', steps);
  return h`<div class="scroll"><div class="head"><h2>手机</h2><p>在手机上看进展、批准任务、处理收件箱和回消息。设置、密钥和备份只能在电脑上动。</p></div>
    ${!p.Address && how}
    <form class="form sec" data-guard data-send="phone">${field('手机用的地址', h`<input name="Address" type="url" value="${p.Address}" placeholder="https://名字.tail1234.ts.net" autocapitalize="none" spellcheck="false">`, '清空再保存，手机就都连不上了。')}<p class="wrong" role="alert"></p><div class="tools"><button class="act go">保存</button></div></form>
    ${p.Address && sec('登录过的手机', h`${p.Phones.length > 0 ? h`<ul class="lines">${p.Phones.map(x => h`<li class="line"><div><p><b>${x.Name}</b></p><p class="sub">${moment(x.At)} 登录，${moment(x.Seen)} 前后用过，30 天后要重新扫码</p></div><button type="button" class="act" data-w="dropphone" data-id0="${x.ID}">移除</button></li>`)}</ul>` : h`<p class="sub">还没有。</p>`}<p class="after"><button type="button" class="act" data-w="pair">加一台手机</button></p><figure class="shown" id="pairing" hidden></figure>`)}${p.Address && how}</div>`;
}
ACTS.pair = async () => {
  const {SVG, Minutes} = await api('POST', '/ui/phone/pair', {}), box = $('#pairing'), src = URL.createObjectURL(new Blob([SVG], {type: 'image/svg+xml'}));
  put(box, h`<figcaption>用手机相机扫，${Minutes} 分钟内有效，只能用一次。谁扫到都能登录，别给别人看。</figcaption><img alt="登录二维码">`);
  const img = box.querySelector('img');
  img.onload = img.onerror = () => URL.revokeObjectURL(src);
  img.src = src; box.hidden = false;
};
ACTS.dropphone = async b => { if (!sure(b, '再点一次就移除')) return; await api('POST', '/ui/phone/drop', {ID: b.dataset.id0}); toast('移除了，那台手机马上失效'); await PAGES.settings(); };

/* 聊天软件 */
let services = null, service = null; // all connectors, and the one that is open
const linkPath = () => '/ui/connectors/' + part.slice(5);
const stateChip = (state, detail) => h`<span class="chip src ${state === 'off' ? 'idle' : state}" title="${detail}">${STATES[state] || state}</span>`;
function chatPart() {
  const row = c => h`<li class="line"><div><p><b>${c.title}</b></p><p class="sub">${c.about}</p></div>${stateChip(services.Collect ? c.State : 'off', c.Detail)}<button type="button" class="act" data-w="part" data-part="chat/${c.name}">看看</button></li>`;
  const card = c => h`<li><button type="button" class="svc" data-w="part" data-part="chat/${c.name}"><b>${c.title}</b><small>${c.about}</small></button></li>`;
  const on = services.List.filter(c => c.On), rest = services.List.filter(c => !c.On);
  return h`<div class="scroll"><div class="head"><h2>聊天软件</h2><p>接上以后，提到你的消息进收件箱。不会替你标已读。能回的软件，只有你在这里写好、点了发送才会发。</p></div>${on.length > 0 && !services.Collect && h`<div class="note">现在没有在收消息。<button type="button" class="act" data-collect="on">开始收消息</button></div>`}${
    on.length > 0 && sec('接上的', h`<ul class="lines">${on.map(row)}</ul>`)}${
    rest.length > 0 && h`<search class="search"><svg class="i" aria-hidden="true"><use href="#i-search"/></svg><input type="search" id="svcq" aria-label="找聊天软件" placeholder="接一个新的，例如 Slack" autocorrect="off" spellcheck="false"></search><p class="sub sec" id="svcnone" role="status" hidden>没有这个。最下面有自己加的办法。</p>`}${
    Object.entries(services.Groups).map(([k, v]) => { const some = rest.filter(c => c.group === k); return some.length > 0 && h`<section class="sec svcs"><h3>${v}</h3><ul>${some.map(card)}</ul></section>`; })}${
    services.List.some(c => c.files) && sec('语音转成文字', h`<form class="secret" data-guard data-send="voice"><label class="field"><span>命令</span><input name="Command" value="${voice.Command}" placeholder="例如 whisper-cli -np -nt -l zh -m 模型文件 -f {file}" autocapitalize="none" spellcheck="false"><small>在这台电脑上运行，{file} 换成语音文件，它打印出来的就是文字。留空就不转，语音只显示文件名。</small></label><button class="act">保存</button><p class="wrong" role="alert"></p></form>`)}${
    services.Broken.length > 0 && sec('用不了的', h`<ul class="list">${services.Broken.map(x => h`<li>${x}</li>`)}</ul>`)}${
    sec('这里没有的', h`<p>可以自己写一个，或者用别人写的，在终端加进来：</p><pre>work-agent flow connector add 文件夹</pre><p class="sub">别人写的连接器是程序，能做你自己能做的任何事，只加信得过的。</p>`)}</div>`;
}
function linkPart() {
  const c = service, id = k => 'link-' + k, need = f => !f.optional && !['switch', 'choice'].includes(f.kind) && h`<em aria-hidden="true">必填</em>`;
  const input = f => {
    const has = c.Secrets[f.key], v = c.Settings[f.key], must = !f.optional && !has && 'required', more = h`placeholder="${has ? '已经存了，填新的会换掉' : f.placeholder}" ${must} autocapitalize="none" autocorrect="off" spellcheck="false" ${f.help && h`aria-describedby="${id(f.key)}-help"`}`;
    if (f.kind === 'switch') return tickbox(f.key, v === '1', f.label, f.help);
    return h`<div class="field"><label for="${id(f.key)}">${f.label} ${need(f)}</label>${f.kind === 'choice' ? h`<select id="${id(f.key)}" name="${f.key}">${Object.entries(f.options).map(([k, t]) => h`<option value="${k}" ${k === v && 'selected'}>${t}</option>`)}</select>`
      : h`<input id="${id(f.key)}" name="${f.key}" type="${f.kind === 'secret' ? 'password' : 'text'}" autocomplete="${f.kind === 'secret' ? 'new-password' : 'off'}" value="${f.kind === 'secret' ? '' : v}" ${f.kind === 'number' && h`inputmode="numeric" pattern="[0-9]*"`} ${more}>`}${f.help && h`<small id="${id(f.key)}-help">${f.help}</small>`}</div>`;
  };
  return h`<div class="scroll"><div class="head"><button type="button" class="quiet up" data-w="part" data-part="chat">所有聊天软件</button><h2 id="linkname">${c.title}</h2><p>${c.about}</p></div><div id="linkstate"></div><form id="linkask" hidden></form>
    <form class="form sec" data-guard data-send="connector" aria-labelledby="linkname">${c.help.length > 0 && h`<ol class="steps">${c.help.map(x => h`<li>${x}</li>`)}</ol>`}${c.docs && h`<p class="sub">官方说明：<span class="path">${c.docs}</span> <button type="button" class="quiet" data-w="copy" data-text="${c.docs}">复制</button></p>`}<div class="opts">${c.fields.map(input)}${
      c.files && tickbox('Files ', c.Files, '读图片、语音和文件', '20 MB 以内的下载到这台电脑，留 30 天。图片和 PDF 会发给 Claude 读，纯文本在本机读。不勾就只有文件名。')}</div>${
      c.fields.some(f => f.kind === 'secret') && h`<p class="sub">密钥只存在这台电脑的钥匙串里，存进去以后页面上也看不到。</p>`}${c.risk && h`<div class="note stop">${c.risk}</div><label class="check"><input type="checkbox" name="Agreed " required ${c.Agreed && 'checked'}><span>我知道风险，仍然要用</span></label>`}
      <p class="wrong" role="alert"></p><div class="tools"><button class="act go">${c.On ? '保存并重新连接' : '保存并接上'}</button>${c.On && h`<button type="button" class="act" data-w="unlink">停用</button>`}<span class="sp"></span>${(c.Saved || Object.values(c.Secrets).some(Boolean)) && h`<button type="button" class="quiet" data-w="forget">忘掉登录和密钥</button>`}</div></form>
    ${c.On && group('让模型先看一遍', '', opt('新消息先给 Claude 看', flip('smart', c.Smart), h`它会判断每条消息要不要你管、属于哪个项目，长讨论给你写摘要。没提到你、但其实在等你的，也会进收件箱。<br>${c.title} 里新消息的原文会发给 Claude，包括别人写的。不开就只按“有没有提到你”来分，不出这台电脑。`))}${c.On && c.Smart && c.SmartProblem && h`<p class="note stop">上次没整理成：${c.SmartProblem}</p>`}</div>`;
}
// linkState shows how the connector gets on, without touching what the user is typing.
function linkState() {
  const c = service, s = c.Show, box = $('#linkstate'), form = $('#linkask');
  swap(box, h`<p class="tools" role="status">${stateChip(c.On ? c.State : 'off')}<span>${c.On && c.Detail}</span></p>${s && h`<figure class="shown"><figcaption>${s.Label}</figcaption>${s.Kind === 'text' ? h`<p class="path">${s.Value}</p>` : h`<img alt="${s.Label || '二维码'}">`}</figure>`}${
    c.Log.length > 0 && fold('它写的记录', h`<pre tabindex="0">${c.Log.join('\n')}</pre>`)}`);
  const img = box.querySelector('img:not([src])');
  if (img) { // the page may only load pictures that it made itself
    const src = URL.createObjectURL(s.Kind === 'qr' ? new Blob([s.SVG], {type: 'image/svg+xml'}) : pngOf(s.Value));
    img.onload = img.onerror = () => URL.revokeObjectURL(src);
    img.src = src;
  }
  if ((form.dataset.of || '') === (c.Ask?.ID || '')) return;
  form.hidden = !c.Ask;
  form.dataset.of = c.Ask?.ID || '';
  form.dataset.send = 'answer';
  form.className = 'secret';
  put(form, c.Ask && h`<div class="field"><label for="link-ask">${c.Ask.Label}</label><input id="link-ask" name="Value" required type="${c.Ask.Kind === 'password' ? 'password' : 'text'}" ${c.Ask.Kind === 'code' ? h`inputmode="numeric" autocomplete="one-time-code"` : h`autocomplete="off"`}>${c.Ask.Help && h`<small>${c.Ask.Help}</small>`}</div><button class="act go">交给它</button><p class="wrong" role="alert"></p>`);
}
const pngOf = url => { try { return new Blob([Uint8Array.from(atob(url.replace(/^data:image\/png;base64,/, '')), x => x.charCodeAt(0))], {type: 'image/png'}); } catch { return new Blob([]); } };
let watching = 0;
function watchLink(of) {
  clearTimeout(watching);
  watching = setTimeout(async () => {
    if (!shown('settings') || part !== of) return;
    try { const c = await api('GET', linkPath()); if (part === of && $('#linkstate')) { service = {...service, On: c.On, State: c.State, Detail: c.Detail, Ask: c.Ask, Show: c.Show, Log: c.Log}; linkState(); } }
    catch (e) { if (e.status === 401) return; }
    watchLink(of);
  }, document.hidden ? 15000 : 1500);
}
ACTS.smart = async b => { const [On, show] = flipped(b); await api('POST', linkPath() + '/smart', {On}); service.Smart = On; show(); toast(On ? '新消息会先让模型看一遍' : '不给模型看了'); };
ACTS.unlink = async () => { await api('POST', linkPath(), {On: false, Agreed: service.Agreed, Files: service.Files, Settings: service.Settings, Secrets: {}}); toast('停了，设置还留着'); await PAGES.settings(); };
ACTS.forget = async b => { if (!sure(b, '再点一次就清掉，消息会留着')) return; await api('POST', linkPath() + '/forget', {}); toast('忘掉了'); await PAGES.settings(); };

const hostName = s => { try { return new URL(/^[a-z]+:\/\//i.test(s) ? s : 'https://' + s).host; } catch { return s; } }; // as the daemon keeps it
function serverRow(host, has) {
  return h`<div class="opt tall cal" data-server><div class="two"><input data-c="host" value="${host}" placeholder="gitlab.example.com" aria-label="代码平台的地址" inputmode="url" autocapitalize="none" autocorrect="off" spellcheck="false"><input data-c="token" type="password" autocomplete="off" placeholder="${has ? 'token 已经存了，填新的会换掉' : 'token'}" aria-label="${host || '新的代码平台'} 的 token">${host && h`<button type="button" class="round" data-w="dropcal" aria-label="移除 ${host}">×</button>`}</div></div>`;
}
function calendarRow(c, state, has) {
  return h`<div class="opt tall cal" data-cal="${c.ID}"><div class="two"><input data-c="name" value="${c.Name}" placeholder="名字，例如 工作" aria-label="日历名字"><input data-c="address" type="password" autocomplete="off" placeholder="${has ? '地址已经存了，填新的会换掉' : 'https:// 开头的私密地址'}" aria-label="日历地址">${c.ID > 0 && h`<button type="button" class="round" data-w="dropcal" aria-label="移除这个日历">×</button>`}</div>${state}</div>`;
}
function sourcesPart() {
  const s = conf.Sources, P = conf.Pulled, state = k => P[k] && h`<p class="sub ${P[k].Problem && 'gap'}">${moment(P[k].At)} 拉过${P[k].Problem ? `，没成：${P[k].Problem}` : `，${P[k].N} 件`}</p>`;
  const key = (name, has, hint, more, kind, of = '') => h`<div class="opt tall"><label for="key-${kind}-${of}"><span>${name}${hint && h`<small>${hint}</small>`}</span></label><div class="two"><input id="key-${kind}-${of}" type="password" autocomplete="off" placeholder="${has ? '已经存了，填新的会换掉' : '还没有'}" ${more}>${has && h`<button type="button" class="quiet" data-w="dropsecret" data-kind="${kind}" data-of="${of}">删掉</button>`}</div></div>`;
  return h`<form class="file" data-guard data-send="sources"><div class="scroll"><div class="head"><h2>Jira、日历、代码平台</h2><p>只读取，不往 Jira 和日历发任何东西。密钥只存在这台电脑的钥匙串里，存进去以后页面上也看不到。</p></div>
    ${group('Jira', '分给你的单子会进收件箱。', h`${opt('地址', text1('jurl', s.Jira.URL, h`placeholder="https://公司.atlassian.net" inputmode="url" autocapitalize="none" spellcheck="false"`), '', true)}${opt('邮箱', text1('jmail', s.Jira.Email, h`inputmode="email" autocapitalize="none" spellcheck="false"`), 'Jira Cloud 要填；自建的留空，token 单独用。', true)}${key('token', conf.Secrets.jira, '', h`name="jtoken"`, 'jira')}${opt('哪些单子进收件箱', text1('jql', s.Jira.JQL, h`placeholder="${conf.JQL}" spellcheck="false"`), '不填就是分给你、还没做完的。', true)}`)}${state('jira')}
    ${group('日历', '今天的日程会显示在“今天”和早报里。地址在日历的设置里，叫“私密地址”或“iCal 地址”。', h`${s.Calendars.map(c => calendarRow(c, state('calendar@' + c.ID), conf.Secrets['calendar@' + c.ID]))}${calendarRow({ID: 0, Name: ''})}`)}
    ${group('代码平台', '自建的 GitLab 或 gitlab.com，左边填地址，右边填 token。看合并请求和 CI，token 要 read_api；在这里点了发评论，要 api。GitHub 不用填，用 gh 的登录。', h`${s.Hosts.map(x => serverRow(x, conf.Secrets['gitlab@' + x]))}${serverRow('')}`)}
    ${(s.Jira.URL || s.Calendars.length > 0) && h`<p class="sec"><button type="button" class="act" data-w="pull">现在拉一次</button></p>`}</div>
    ${saveBar}</form>`;
}
ACTS.dropcal = b => { touch(b); b.closest('.cal').remove(); };
ACTS.dropsecret = async b => { if (!sure(b, '再点一次就删掉') || !leaving()) return; await applied(await api('POST', '/ui/secret', {Kind: b.dataset.kind, Of: b.dataset.of, Value: ''}), '删掉了'); };
ACTS.pull = async () => { if (formEdited()) return toast('先保存，再拉'); await api('POST', '/ui/pull', {}); toast('在拉了'); setTimeout(() => { if (shown('settings') && part === 'sources' && !formEdited()) PAGES.settings().catch(fail); }, 3000); };
const dailyPart = () => h`<form class="file" data-guard data-send="daily"><div class="scroll"><div class="head"><h2>早报和提醒</h2><p>在本机拼成，不发给任何模型。时间留空就不要。</p></div>${group('每天', '', h`${opt('早报', h`<input type="time" name="Morning" value="${conf.Daily.Morning}">`, '今天的日程、到期的待办、等你拍板的和没回的消息。')}${opt('提醒写日报', h`<input type="time" name="Evening" value="${conf.Daily.Evening}">`)}${opt('周末也要', toggle('Weekend', conf.Daily.Weekend))}`)}</div>${saveBar}</form>`;
function dataPart() {
  const b = care.Backup, u = care.Upgrade, last = b.Last;
  return h`<form class="file" data-guard data-send="autobackup"><div class="scroll"><div class="head"><h2>数据和备份</h2><p>都在这台电脑上，磁盘还剩 ${care.Free}。</p></div>${care.Low && h`<p class="note stop">磁盘快满了，腾出一些空间。少于 1 GB 就不能交新任务，也不备份了。</p>`}
    ${group('自动备份', '', h`${opt('每天备份一份', toggle('On', b.On), last.At ? `上次 ${moment(last.At)}${last.Problem ? '，没做成' : ''}` : '工作站开着就会做，今天的还没做。')}${opt('留最近', unit('', h`<input type="number" name="Keep" min="1" max="100" value="${b.Keep}" required>`, '份'), '只清理自动做的，你自己点的不动。')}`)}
    ${last.Problem && h`<p class="note stop">${last.Problem}</p>`}
    ${group('再放一份到别处', '电脑坏了也不丢。里面有聊天原文，所以加密后才放过去。', h`${opt('文件夹', text1('Dir', b.Dir, h`placeholder="不填就不放，例如移动硬盘或同步盘里的文件夹" autocapitalize="none" autocorrect="off" spellcheck="false"`), last.Copy && !last.Problem && `最近一份：${last.Copy}`, true)}<div class="opt tall"><label for="bpass"><span>密码<small id="bhint">至少 12 个字符，用字母、数字和符号。换电脑恢复时要输，请自己另外记好：忘了就打不开，谁也帮不了。</small></span></label><div class="two"><input id="bpass" name="Password" type="password" autocomplete="new-password" minlength="12" aria-describedby="bhint" placeholder="${b.Password ? '已经存在钥匙串里，填新的会换掉' : '还没有'}"><button type="button" class="quiet" data-w="peek" aria-pressed="false">看一眼</button></div></div>`)}
    ${sec('现在备份', h`<p>打成一个 zip：待办、消息、笔记、日报、agent 任务和这里的设置。待办另有一份表格，笔记和日报另有 Markdown，别的软件也能打开。</p><p class="sub">这一份没有加密，放到别处前想一想。钥匙串里的密钥和配置文件不在里面。都放在 <span class="path">${b.Place}</span>。</p><p id="backup"><button type="button" class="act" data-w="backup">备份一份</button></p>`)}${
    sec('恢复', h`<p>在终端运行，原来的数据会挪到旁边，不会删：</p><pre>work-agent flow stop\nwork-agent flow restore 备份文件</pre>`)}${
    sec('版本', !u.Program ? h`<p>现在直接从源码运行，重新启动就是新的。</p>` : h`<p>正在用的是 ${moment(u.Built)} 编译的。${u.Commit && `源码最后一次提交在 ${moment(u.Commit)}。`}</p><p class="sub">换之前先备份，新的 30 秒内起不来就换回原来的。有任务在做的时候不能换。</p>${u.Doing ? h`<p role="status">${u.Doing}……好了会通知你。</p>` : h`<div class="tools">${u.Source && h`<button type="button" class="act" data-w="upgrade">从源码编译并换上</button>`}${u.Old && h`<button type="button" class="act" data-w="upgrade" data-old="1">退回 ${moment(u.Old)} 的版本</button>`}</div>`}${!u.Source && h`<p class="sub">找不到源码。换成别处编译好的，在终端运行：</p><pre>work-agent flow upgrade 新程序的路径</pre>`}`)}${
    sec('配置文件', h`<p class="path">${conf.Config}</p><p class="sub">这一页改的存在工作站自己的数据里，不改你手写的文件。</p>`)}</div>${saveBar}</form>`;
}
ACTS.peek = b => { const on = b.getAttribute('aria-pressed') !== 'true'; b.setAttribute('aria-pressed', String(on)); $('#bpass').type = on ? 'text' : 'password'; };
ACTS.upgrade = async b => { if (!sure(b, '工作站会停几秒，确定') || !leaving()) return; await api('POST', '/ui/upgrade', {Back: !!b.dataset.old}); toast('开始了，好了会通知你'); await PAGES.settings(); };
ACTS.backup = async b => { b.disabled = true; b.textContent = '正在备份……'; try { const r = await api('POST', '/ui/backup', {}); put($('#backup'), h`存到了 <span class="path">${r.Path}</span> <button type="button" class="quiet" data-w="copy" data-text="${r.Path}">复制路径</button>`); } catch (e) { b.disabled = false; b.textContent = '备份一份'; throw e; } };

function startManage() {
  document.addEventListener('submit', e => { sendForm(e).catch(fail); });
  $('#automation').addEventListener('change', everyChanged);
  for (const on of ['input', 'change']) $('#settings').addEventListener(on, e => { const f = e.target.form; if (f?.dataset.guard !== undefined) dirty(f); });
  $('#settings').addEventListener('input', e => {
    if (e.target.id !== 'svcq') return;
    const q = e.target.value.trim().toLowerCase();
    for (const g of document.querySelectorAll('.svcs')) { for (const x of g.querySelectorAll('li')) x.hidden = !(x.textContent + x.firstElementChild.dataset.part.slice(5)).toLowerCase().includes(q); g.hidden = !g.querySelector('li:not([hidden])'); }
    $('#svcnone').hidden = !!$('.svcs:not([hidden])');
  });
  $('#tpl').addEventListener('change', e => { const t = templates.find(x => x.ID === +e.target.value); if (t) fillTemplate(t.Value); });
}
