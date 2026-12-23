'use strict';
const THEMES = {mist: '晨雾', sea: '海盐', moss: '苔原', dusk: '暮山', sunset: '落日', graphite: '石墨', contrast: '高对比'};
const MODES = {auto: '跟随系统', light: '浅色', dark: '深色'};
const root = document.documentElement;
if (localStorage.phone) root.dataset.phone = ''; // what a phone may not do is hidden
function look() { // runs before the first paint
  root.dataset.theme = localStorage.theme in THEMES ? localStorage.theme : 'mist';
  root.dataset.mode = localStorage.mode in MODES ? localStorage.mode : 'auto';
}
look();
addEventListener('storage', look);

const $ = s => document.querySelector(s);
class Html { constructor(s) { this.s = s; } toString() { return this.s; } }
const esc = v => v instanceof Html ? v.s : Array.isArray(v) ? v.map(esc).join('') : v == null || v === false ? ''
  : String(v).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
// Everything put into h`...` is escaped unless it comes from h itself.
const h = (parts, ...vals) => new Html(parts.reduce((all, p, i) => all + esc(vals[i - 1]) + p));
const put = (el, html) => { el.innerHTML = html instanceof Html ? html.s : esc(html); };

const waits = t => ['AWAITING_APPROVAL', 'AWAITING_MERGE', 'NEEDS_YOU'].includes(t.State);
const over = t => t.State === 'DONE' || t.State === 'CANCELLED';
const zh = v => S.Words[v] || v || '看不到';
const nm = r => S?.Titles?.[r] || r; // what the user calls a repository, which keeps its first name
const repoOf = said => (S.Repos || []).find(r => r === said || nm(r) === said) || '';
const tilde = p => p.replace(/^\/(Users|home)\/[^/]+(?=\/|$)/, '~');
const min = 60e3;
const span = ms => { const m = Math.max(0, Math.round(ms / min)); return m < 60 ? `${m} 分` : m < 1440 ? `${m / 60 | 0} 小时${m % 60 ? ` ${m % 60} 分` : ''}` : `${m / 1440 | 0} 天${m / 60 % 24 | 0 ? ` ${m / 60 % 24 | 0} 小时` : ''}`; };
const clock = d => `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
const moment = s => { const d = new Date(s); return d.toDateString() === new Date(NOW).toDateString() ? clock(d) : `${d.getMonth() + 1}月${d.getDate()}日 ${clock(d)}`; };
const line = (s, n = 200) => { s = String(s || '').trim().split('\n')[0]; return s.length > n ? s.slice(0, n) + '…' : s; };

let S = null, NOW = Date.now(); // the board and its time
let sel = 0, cur = null, shownAs = ''; // the chosen task, its details and the state of the row they belong to
let ask = null; // the open question under a card: a choice that needs words or a second click
let failed = 0, timer = 0;

/* 与后台通信 */
class Refused extends Error { constructor(status, text) { super(text); this.status = status; } }
async function api(method, path, body) {
  const res = await fetch(path, {method, headers: {'X-Session': localStorage.session || ''}, body: body && JSON.stringify(body)});
  const data = await res.json().catch(() => ({error: `后台回答 ${res.status}`}));
  if (res.status === 401) { show('out'); throw new Refused(401, data.error); }
  if (!res.ok) throw new Refused(res.status, data.error);
  return data;
}

async function poll() {
  clearTimeout(timer);
  try {
    S = await api('GET', '/ui/state');
    NOW = Date.parse(S.Now);
    failed = 0;
    await draw();
  } catch (e) {
    if (e.status === 401) return;
    if (e.status || !(e instanceof TypeError)) console.error(e);
    failed++;
  }
  $('#net').hidden = failed < 2;
  $('#net').textContent = '连不上后台，正在重试。一直不恢复的话，在终端运行 work-agent flow ui。';
  clearTimeout(timer);
  timer = setTimeout(poll, document.hidden ? 30e3 : 2e3);
}

/* 运行图 */
const since = t => Date.parse(t.Track.at(-1).Start);
const stuck = () => S.Tasks.filter(waits).sort((a, b) => since(a) - since(b));
const NAMES = ['交办', '评估', '写测试', '写代码', '跑测试', '审查', '合入'];
const ended = l => l.End.startsWith('0001') ? NOW : Date.parse(l.End);
const fit = (text, n) => { let w = 0, i = 0; for (; i < text.length && w < n; i++) w += text.charCodeAt(i) > 255 ? 2 : 1; return i < text.length ? text.slice(0, i) + '…' : text; };

/* 时间条：每个任务一行 */
function chart(svg, max = 8) {
  const tasks = [...stuck(), ...S.Tasks.filter(t => !waits(t) && !over(t)), ...S.Tasks.filter(over).reverse()].slice(0, max);
  const W = Math.max(300, svg.parentElement.clientWidth), L = W > 760 ? 236 : W > 480 ? 170 : 112, R = 14, H = 3600e3, row = 34, top = 24, bottom = top + tasks.length * row;
  const floor = x => { const d = new Date(x); d.setMinutes(0, 0, 0); return +d; };
  const day = new Date(NOW); day.setHours(0, 0, 0, 0);
  const starts = tasks.map(t => Date.parse(t.Track[0].Start)).filter(x => x >= +day);
  const from = Math.min(floor(NOW) - 2 * H, ...starts.map(floor)), to = Math.max(from + 5 * H, NOW + H * .6);
  const X = x => L + (Math.max(x, from) - from) / (to - from) * (W - L - R), every = Math.ceil((to - from) / H * 52 / (W - L - R));
  const out = [];
  for (let i = 0, x = from; x <= to; x += H, i++) {
    if (i % every) continue;
    out.push(h`<line class="hour" x1="${X(x)}" x2="${X(x)}" y1="${top}" y2="${bottom}"/>`);
    if (Math.abs(X(x) - X(NOW)) > 34) out.push(h`<text x="${X(x)}" y="13" text-anchor="middle">${clock(new Date(x))}</text>`);
  }
  tasks.forEach((t, k) => {
    const y = top + k * row, mid = y + row / 2, run = !over(t) && !waits(t);
    const say = waits(t) ? `${zh(t.State)}，已等 ${span(NOW - since(t))}` : zh(t.State);
    const legs = t.Track.map(l => {
      const x1 = X(Date.parse(l.Start)), x2 = X(ended(l)), w = x2 - x1;
      if (l.Kind === 'back') return x2 > L && h`<circle class="redo" cx="${x2}" cy="${mid}" r="5"><title>退回去改</title></circle>`;
      if (ended(l) <= from || w <= 0) return '';
      if (l.Kind === 'wait') return h`<line class="rest" x1="${x1 + 4}" x2="${Math.max(x1 + 4, x2 - 4)}" y1="${mid}" y2="${mid}"/>`;
      if (l.Kind === 'held') return h`<rect class="held" x="${x1 + 1}" y="${mid - 9}" width="${Math.max(18, w - 1)}" height="18" rx="9"/>${w > 96 && h`<text class="heldlab" x="${x1 + 12}" y="${mid + 4}">等了 ${span(NOW - since(t))}</text>`}`;
      return h`<rect class="go" x="${x1 + 1}" y="${mid - 6}" width="${Math.max(3, w - 2)}" height="12" rx="${Math.min(6, Math.max(3, w - 2) / 2)}"><title>${NAMES[Math.ceil(l.To)]}，${span(ended(l) - Date.parse(l.Start))}</title></rect>`;
    });
    out.push(h`<g class="lane ${run ? 'live' : over(t) && 'done'} ${t.ID === sel && svg.id === 'chart' && 'sel'}" data-id="${t.ID}" tabindex="0" role="button" aria-label="${t.ID} 号，${t.Title}，${say}"><rect class="bg" x="0" y="${y + 1}" width="${W}" height="${row - 2}" rx="10"/><text x="10" y="${mid + 5}">${fit(t.Title, L > 200 ? 28 : L > 150 ? 18 : 11)}</text>${legs}${run && h`<circle class="halo" cx="${X(NOW)}" cy="${mid}" r="9"/><circle class="tip" cx="${X(NOW)}" cy="${mid}" r="5"/>`}</g>`);
  });
  out.push(h`<line class="nowline" x1="${X(NOW)}" x2="${X(NOW)}" y1="${top - 4}" y2="${bottom}" pointer-events="none"/><text class="nowlab" x="${X(NOW)}" y="13" text-anchor="middle">${clock(new Date(NOW))}</text>`);
  svg.setAttribute('width', W); svg.setAttribute('height', tasks.length ? bottom + 6 : 0);
  put(svg, tasks.length ? new Html(out.join('')) : '');
}
// How far a task is: the stations it has reached and the one it is at.
function progress(t) {
  if (t.Mode === 'investigate') return null;
  const at = t.State === 'DONE' ? 7 : t.State === 'AWAITING_APPROVAL' ? 2 : t.State === 'AWAITING_MERGE' ? 6 : Math.ceil(t.Track.at(-1).To) || 1;
  return NAMES.slice(1).map((n, i) => [n, i + 1 < at || t.State === 'DONE' ? 'ok' : i + 1 === at && !over(t) ? 'at' : '']);
}

function headline() {
  const w = stuck(), r = S.Tasks.filter(t => !waits(t) && !over(t)).length;
  put($('#say'), w.length ? h`<button type="button" data-id="${w[0].ID}">${w.length} 件等你</button>，最久的等了 ${span(NOW - since(w[0]))}`
    : r ? `${r} 件正在跑，没有事等你` : '没有在跑的，也没有事等你');
  document.title = (w.length ? `(${w.length}) ` : '') + '工作站';
  $('#lamp').hidden = !w.length; $('#lamp').textContent = w.length;
}

function queue() {
  const li = (t, c, x) => h`<li class="${c}"><button type="button" data-id="${t.ID}" ${t.ID === sel && h`aria-current="true"`}><b>${t.Title}</b><small>${t.ID} 号，${nm(t.Repo)}，${x}</small>${!over(t) && progress(t) && h`<span class="prog">${progress(t).map(p => h`<i class="${p[1]}"></i>`)}</span>`}</button></li>`;
  const group = (name, rows) => rows.length > 0 && h`<h2>${name}</h2><ul>${rows}</ul>`;
  put($('#queue'), h`${group('等你', stuck().map(t => li(t, 'wait', h`<em>${zh(t.State)}</em>`)))}${
    group('正在跑', S.Tasks.filter(t => !waits(t) && !over(t)).map(t => li(t, 'busy', t.Stalled ? '卡住了，没有在处理' : t.Held ? line(t.Held, 60) : (t.Urgent ? '急，' : '') + zh(t.State) + (t.Rework ? `，返工第 ${t.Rework} 轮` : ''))))}${
    group('刚结束', S.Tasks.filter(over).map(t => li(t, '', ending(t))))}`);
}
const ending = t => t.State === 'CANCELLED' ? '你决定不做' : t.Mode === 'investigate' ? '报告已出' : t.Undo === 'done' ? '合入后撤销了' : t.MR ? '已推送' : '已合入';

/* 任务详情 */
const sec = (name, body) => h`<section class="sec"><h3>${name}</h3>${body}</section>`;
const list = (rows, f) => h`<ul class="list">${rows.map(f)}</ul>`;
const fold = (name, body) => h`<details><summary>${name}</summary>${body}</details>`;
const objection = o => h`<li class="${o.blocking ? 'eye' : ''}">${zh(o.field)}：${o.claim}${o.suggest && h`<small>建议：${zh(o.suggest)}</small>`}</li>`;
const patch = s => h`<pre tabindex="0">${s.split('\n').map(l => h`<i class="${l[0] === '+' ? 'plus' : l[0] === '-' ? 'minus' : l.startsWith('@@') ? 'at' : ''}">${l}</i>`)}</pre>`;

function remarks(d) {
  const t = d.Task;
  return h`${t.CancelRequested && h`<p class="note stop"><b>${waits(t) ? 'agent 或终端命令请求取消这个任务。' : '已经请求停下。'}</b>${waits(t) ? '同意就点“不做了”，否则照常决定。' : '做完当前这一步就会停下来找你。'}</p>`}${
    t.Stalled && h`<p class="note stop"><b>后台没有在处理这个任务。</b>在终端运行 work-agent flow stop，再运行 work-agent flow ui，它会接着做。</p>`}${
    t.Held && h`<div class="note"><b>先放着。</b>${t.Held}<div class="tools"><button type="button" class="act" data-do="now">不等了，现在就做</button></div></div>`}${
    t.Reason && t.State !== 'CANCELLED' && h`<p class="note ${t.State === 'NEEDS_YOU' && 'stop'}"><b>${t.State === 'NEEDS_YOU' ? '停下的原因：' : '注意：'}</b>${t.Reason}</p>`}${
    (d.Warnings || []).map(w => h`<p class="note">${w}</p>`)}${
    d.Suggested && h`<p class="note"><b>agent 建议了一段意见，不会自己生效：</b>
${d.Feedback}</p>`}`;
}

function approval(d) {
  const v = d.Version, a = v.Assessment, objections = (v.Rounds || []).map(r => r || []);
  return h`${a.risk === 'high' && h`<p class="note stop"><b>高风险。</b>${v.RuleHits?.length ? `碰到规则：${v.RuleHits.join('、')}。` : ''}</p>`}${
    d.Questions?.length > 0 && sec(`先回答${d.Questions.length > 1 ? `这 ${d.Questions.length} 个` : '一个'}问题`, d.Questions.map((q, i) => h`<div class="ask"><label for="q${i}">${q.Text}</label><textarea class="answer" id="q${i}" rows="1">${q.Value}</textarea></div>`))}${
    d.Questions?.length > 0 && h`<p class="sub">已经填好默认答案。改了的话，会先重新评估再请你批准。</p>`}${
    a.split_plan?.length > 0 && (d.Parts?.length > 0 ? partList(d, `可以拆成 ${d.Parts.length} 份`) : sec('太大，建议拆成', h`${list(a.split_plan, x => h`<li>${x}</li>`)}<p class="sub">没能拆成互不影响的几份，所以只能一起做，或者你分几次交代。</p>`))}${
    a.criteria?.length > 0 && sec('做完是什么样', list(a.criteria, c => c.manual_check ? h`<li class="eye">${c.text}<small>要你自己看：${c.manual_check}</small></li>` : h`<li>${c.text}<small>${c.test}</small></li>`))}${
    v.TestNote && h`<p class="sub">${v.TestNote}</p>`}${
    v.Replaced?.length > 0 && sec('撤掉的验收测试', list(v.Replaced, x => h`<li class="eye"><span class="path">${x.file}</span><small>${x.why}</small></li>`))}${
    a.files?.length > 0 && sec('会动哪些地方', list(a.files, f => h`<li><span class="path">${f.path}</span>${f.new && h`<small>新文件</small>`}</li>`))}${
    a.allow?.length > 0 && h`<p class="sub">也可以改：<span class="path">${a.allow.join('，')}</span></p>`}${
    a.files?.length > 0 && h`<p class="sub">改到别处会停下来，重新找你批准。</p>`}${
    sec('怎么做', h`<p>${S.Modes[v.Mode] || v.Mode}</p>`)}${
    objections.some(r => r.length) && sec('评估时挑出的问题', objections.map((r, i) => r.length > 0 && h`<p class="sub">第 ${i + 1} 轮</p><ul class="list">${r.map(objection)}</ul>`))}${
    v.Disputes?.length > 0 && sec('没谈拢的', h`<ul class="list">${v.Disputes.map(objection)}</ul><p class="sub">大小和风险有分歧时，按较高的算。</p>`)}${
    d.Record && h`<p class="sub">${d.Record}</p>`}`;
}

const partList = (d, title) => sec(title, h`<ul class="list">${d.Parts.map(p => h`<li class="${p.Done && 'ok'}">${p.title}${p.first && h`<span class="tag">先做</span>`}<small>${p.Done ? '已合进任务分支' : [...(p.files || []), ...(p.allow || [])].join('，')}</small></li>`)}</ul>${d.Task.State === 'AWAITING_APPROVAL' && h`<p class="sub">批准一次就够。合进一份跑一遍原有测试，全部合完再跑验收测试和整体审查。</p>`}`);

function result(d) {
  const o = d.Outcome;
  return h`${d.Leaks?.length > 0 && sec('像是密码或密钥', h`<ul class="list">${d.Leaks.map(l => h`<li class="bad"><span class="path">${l.File}:${l.Line}</span><small>${l.What} ${l.Shown}${l.Past && '，现在的文件里没有了，前面的提交里还有'}</small></li>`)}</ul><button type="button" class="act" data-do="notsecret">这些不是密码</button>`)}${d.Decisions?.length > 0 && h`<div class="note"><b>agent 替你做了 ${d.Decisions.length} 个决定</b><ul>${d.Decisions.map(x => h`<li>${x}</li>`)}</ul></div>`}${
    d.Criteria?.length > 0 && sec('做完的标准', list(d.Criteria, c => h`<li class="${{'满足': 'ok', '不满足': 'bad'}[c.Verdict] || 'eye'}">${c.text}<small>${c.Verdict}${c.Evidence && `：${c.Evidence}`}${c.manual_check && `：${c.manual_check}`}</small></li>`))}${
    d.Reminders?.length > 0 && sec('审查的提醒', list(d.Reminders, f => h`<li class="eye"><span class="path">${f.file}:${f.line}</span><small>${f.problem}</small></li>`))}${
    changes(d)}${
    sec('和当初的评估比', h`<dl class="plan"><dt>大小</dt><dd class="${o.ActualSize && o.PredictedSize !== o.ActualSize && 'gap'}">估计${zh(o.PredictedSize)}，实际${zh(o.ActualSize)}</dd><dt>风险</dt><dd class="${o.ActualRisk && o.PredictedRisk !== o.ActualRisk && 'gap'}">估计${zh(o.PredictedRisk)}，实际${zh(o.ActualRisk)}</dd><dt>没预计到</dt><dd>${d.Gone ? '看不到' : o.MissedFiles?.length ? h`<span class="path gap">${o.MissedFiles.join('，')}</span>` : '没有'}</dd><dt>返工</dt><dd>${o.ReworkReasons?.length ? o.ReworkReasons.map(x => h`<div>${x}</div>`) : '没有'}</dd></dl>`)}`;
}

function changes(d) {
  if (d.Gone || !d.Files?.length) return '';
  const parts = d.Diff.split(/^(?=diff --git )/m);
  return sec(`改了 ${d.Files.length} 个文件`, h`${d.Files.map((f, i) => {
    const p = parts.find(x => x.startsWith(`diff --git a/${f.Path} b/${f.Path}\n`));
    return h`<details ${i === 0 && d.Files.length < 9 && 'open'}><summary><span class="path">${f.Path}</span><span class="n"><span class="plus">+${f.Added}</span> <span class="minus">−${f.Deleted}</span></span></summary>${p ? patch(p.slice(p.search(/^@@/m) < 0 ? 0 : p.search(/^@@/m)).trimEnd()) : h`<p class="pre-text">这里没有显示。</p>`}</details>`;
  })}${d.DiffCut && h`<p class="sub">改动太长，只显示了前 200 KB。</p>`}<p class="sub">在终端看完整的：<span class="path">git -C ${d.Task.Worktree} diff ${d.Task.BaseCommit}...${d.Task.Branch}</span></p>`);
}

function background(d) {
  const t = d.Task, a = d.Version.Assessment, gate = d.Gate, tests = Object.keys(d.Version.LockedTests || {});
  return h`<section class="sec">${fold('你当时的原话', h`<p class="pre-text">${t.Request}</p>`)}${
    d.Attached?.length > 0 && fold(`${d.Attached.length} 个附件`, h`<div class="shots">${d.Attached.map(n => h`<button type="button" class="act" data-file="${n}">${n}</button>`)}</div>`)}${
    !d.Criteria?.length && t.State !== 'AWAITING_APPROVAL' && a.criteria?.length > 0 && fold('要做成什么样', list(a.criteria, c => h`<li>${c.text}</li>`))}${
    tests.length > 0 && fold(`${tests.length} 个验收测试文件`, h`<p class="pre-text path">${tests.join('\n')}</p>`)}${
    (a.evidence?.length || a.out_of_scope?.length || a.deny?.length) > 0 && fold('评估的依据和边界', h`<ul class="list">${(a.evidence || []).map(e => h`<li><span class="path">${e.path}:${e.line}</span><small>${e.note}</small></li>`)}${(a.out_of_scope || []).map(x => h`<li>不做：${x}</li>`)}${(a.deny || []).map(x => h`<li>不能改：<span class="path">${x}</span></li>`)}</ul>`)}${
    gate && fold('最近一次跑测试的输出', h`<pre tabindex="0">${gate.Error}\n${gate.Output}</pre>`)}${
    waits(t) && fold('经过', storyOf(d))}</section>`;
}

function body(d) {
  const t = d.Task;
  switch (t.State) {
    case 'AWAITING_APPROVAL': return approval(d);
    case 'AWAITING_MERGE': return result(d);
    case 'NEEDS_YOU': return h`${d.Version.Mode === 'split' && partList(d, '各份的进度')}${changes(d)}`;
    case 'DONE': return t.MR ? h`${sec('留给你的', h`<p>${t.Reason ? '分支推上去了，合并请求要你自己建：' : '已经推送，合并请求在这里：'}${/^https?:/.test(t.MR) ? h`<a href="${t.MR}" target="_blank" rel="noreferrer">${t.MR}</a>` : h`<span class="path">${t.MR}</span>`}</p><p class="sub">本地 ${t.BaseBranch} 没有动。</p>`)}${d.CI && sec('CI', h`<p>${{ok: '过了', running: '还在跑', failed: '没过'}[d.CI.State]}。${/^https:/.test(d.CI.URL) && h`<a href="${d.CI.URL}" target="_blank" rel="noreferrer">去看</a>`}</p>${d.CI.State === 'failed' && !d.Fixes && h`<button type="button" class="act" data-fix="${t.ID}">让 agent 修</button>`}`)}` : d.Report ? sec('结论', h`<div class="pre-text">${d.Report}</div>`) : merged(d);
    case 'CANCELLED': return h`<p class="sub">代码没有合进去，写到一半的还留在分支 <span class="path">${t.Branch}</span> 上。</p>${t.Reason.includes(' git -C ') && fold('不想留的话，清理命令', h`<pre tabindex="0">${t.Reason.slice(t.Reason.indexOf(' git -C ') + 1).replace(' && ', ' &&\n')}</pre>`)}`;
  }
  return h`<p class="sub">需要你时会来找你，你可以去做别的。</p>`;
}
function merged(d) {
  const t = d.Task, u = d.Undo;
  if (u?.State === 'done') return sec('撤销了', h`<p><span class="path">${t.BaseBranch}</span> 上多了一个撤销的提交 <span class="path">${u.Commit.slice(0, 8)}</span>，还没有推送。任务分支 <span class="path">${t.Branch}</span> 还在。</p>`);
  return h`${sec('留给你的', h`<p>代码已经合到本地 <span class="path">${t.BaseBranch}</span>，还没有推送。</p>`)}${t.MergedCommit && sec('后悔了', h`${u?.State === 'failed' && h`<p class="note stop">${u.Problem}</p>`}${u?.State === 'running' ? h`<p role="status">正在撤销，先跑一遍测试，好了会通知你。</p>` : h`<p class="sub">加一个撤销的提交，原来的历史不动。先跑一遍测试，不过就不撤。</p><button type="button" class="act" data-do="undo">撤销这次合并</button>`}`)}`;
}
function footer(d) {
  const t = d.Task, err = h`<p class="wrong" id="err" role="alert"></p>`;
  if (over(t)) return '';
  if (!waits(t)) return h`<footer class="decide">${err}<div class="row"><button type="button" class="act" data-act="pause" ${t.CancelRequested && 'disabled'}>${t.Held ? '停下' : '做完这一步就停下'}</button><button type="button" class="act" data-do="urgent" aria-pressed="${String(d.Urgent)}">${d.Urgent ? '不急了' : '这件急，排前面'}</button></div></footer>`;
  if (ask) return h`<footer class="decide">${ask.Feedback ? h`<label for="fb">${ask.Label}：写下你的意见${d.Suggested && '（先填了 agent 建议的草稿，可以改）'}</label><textarea id="fb">${d.Suggested && d.Feedback}</textarea>` : h`<p>${ask.Hint}</p>`}${err}<div class="row"><button type="button" class="act ${ask.Feedback || ask.Asks ? 'go' : 'stop'}" data-act="send">${ask.Feedback ? '发回去' : ask.Label}</button><button type="button" class="act" data-act="back">先不</button><span class="sub">${ask.Feedback && ask.Hint}</span></div></footer>`;
  const c = d.Choices || [];
  return h`<footer class="decide">${err}<div class="row">${c.map((b, i) => h`<button type="button" class="act ${b.Action === 'cancel' ? 'stop' : i === 0 && 'go'}" data-act="${b.Action}" title="${b.Hint}">${b.Action === 'merge' ? `合到本地 ${t.BaseBranch}` : b.Action === 'approve' ? '批准开工' : b.Label}</button>`)}<span class="sp"></span><span class="sub">${c[0]?.Action !== 'cancel' && c[0]?.Hint}</span></div></footer>`;
}

function card() {
  const el = $('#file');
  if (!cur) {
    put(el, S.Tasks.length ? '' : h`<div class="empty"><h2>把活交给 agent</h2><ol><li>写一句话，说清要做什么、在哪个仓库。</li><li>agent 评估、写好验收测试，再来找你批准。</li><li>批准后它自己做完、自查，你看过再决定合不合。</li></ol><button type="button" class="act go" data-new>交给 agent</button></div>`);
    return;
  }
  const d = cur, t = d.Task, a = d.Version.Assessment, old = el.querySelector('.scroll'), top = old?.dataset.id === String(t.ID) ? old.scrollTop : 0;
  const key = x => x.dataset.k || x.querySelector('summary').textContent, open = old?.dataset.id === String(t.ID) ? new Map([...el.querySelectorAll('details')].map(x => [key(x), x.open])) : new Map();
  if (old?.dataset.id !== String(t.ID)) station = '';
  put(el, h`<div class="scroll" data-id="${t.ID}"><header class="head"><h2>${t.Title}</h2><p>${t.ID} 号，${nm(t.Repo)}${a.type && `，${zh(a.type)}`}${a.size && `，规模${zh(a.size)}`}，${zh(t.State)}</p></header>${wayMap(d)}${liveCard(d)}${remarks(d)}${body(d)}${!waits(t) && sec('经过', storyOf(d))}${background(d)}</div>${footer(d)}`);
  el.querySelectorAll('details').forEach(x => { if (open.has(key(x))) x.open = open.get(key(x)); });
  drawLoops(); lightUp();
  el.querySelector('.scroll').scrollTop = top;
}

const rowState = t => t && JSON.stringify([t.ID, t.State, t.UpdatedAt, t.Stalled, t.Held, t.Urgent, t.Undo, t.CancelRequested, t.Draft, over(t) || waits(t) ? 0 : t.Track.length]);
const typed = () => ask?.Feedback || [...document.querySelectorAll('.answer')].some(x => x.value !== x.defaultValue);

async function draw() {
  const repo = $('#where').value || localStorage.repo;
  put($('#where'), h`<option value="">选一个仓库</option>${(S.Repos || []).map(r => h`<option value="${r}" ${r === repo && 'selected'}>${nm(r)}</option>`)}`);
  headline();
  if (!$('#today').hidden) return home();
  if ($('#agent').hidden) return;
  if (!S.Tasks.some(t => t.ID === sel) && !(cur?.Task.ID === sel && over(cur.Task))) { // an old one may stay open
    const w = stuck();
    sel = (w[0] || S.Tasks.find(t => !over(t)) || S.Tasks.at(-1) || {ID: 0}).ID;
  }
  const held = document.activeElement?.closest('#queue [data-id], #chart [data-id], #say [data-id]');
  const where = held && `#${held.closest('#queue, #chart, #say').id} [data-id="${held.dataset.id}"]`;
  $('#line').hidden = !S.Tasks.length;
  chart($('#chart'), 6); queue();
  if (where) $(where)?.focus({preventScroll: true});
  const state = rowState(S.Tasks.find(t => t.ID === sel));
  if (state === shownAs && (cur || !sel)) return;
  if (cur?.Task.ID === sel && typed()) { // never take away what the user is writing
    $('#err').textContent = '';
    put($('#err'), h`任务有了新内容，写完前先不刷新。<button type="button" class="quiet" data-fresh>丢掉我写的，刷新</button>`);
    return;
  }
  await load(state);
}

async function load(state = rowState(S.Tasks.find(t => t.ID === sel))) {
  const id = sel;
  const d = id ? await api('GET', `/ui/tasks/${id}`) : null;
  if (id !== sel) return; // another one was chosen meanwhile
  cur = d; shownAs = state; ask = null;
  card();
}

async function pick(id) {
  if (cur?.Task.ID !== id && typed() && !confirm('还没发出去的内容会丢，换到别的任务吗？')) return;
  sel = id; ask = null; shownAs = '';
  try {
    await load();
    await draw();
    if (innerWidth <= 900) $('#file').scrollIntoView();
  } catch (e) { toast(e.message); }
}

/* 你的操作 */
async function decide(choice) {
  const d = cur, buttons = document.querySelectorAll('.decide button');
  const words = choice.Feedback ? $('#fb').value.trim() : '';
  if (choice.Feedback && !words) { $('#fb').focus(); $('#err').textContent = '先写下你的意见。'; return; }
  buttons.forEach(b => { b.disabled = true; });
  try {
    await api('POST', `/ui/tasks/${d.Task.ID}/decide`, {Action: choice.Action, Digest: d.Digest, Draft: d.Draft, Feedback: words,
      Answers: [...document.querySelectorAll('.answer')].map(x => x.value), CancelSeen: d.Task.CancelRequested});
    ask = null; shownAs = ''; cur = null;
    toast(`${d.Task.ID} 号：${choice.Label}，已记下`);
    await poll();
    $('#file').focus({preventScroll: true});
  } catch (e) {
    buttons.forEach(b => { b.disabled = false; });
    if (e.status === 409) {
      put($('#err'), h`${e.message} <button type="button" class="quiet" data-fresh>看最新内容</button>`);
    } else $('#err').textContent = e.status ? e.message : '没发出去：连不上后台。';
  }
}

// openFile shows an attachment. The session goes in a header, so a plain link would not do.
async function openFile(id, name) {
  const res = await fetch(`/ui/tasks/${id}/files/${name}`, {headers: {'X-Session': localStorage.session || ''}});
  if (!res.ok) throw new Error('附件打不开');
  const url = URL.createObjectURL(await res.blob());
  open(url, '_blank');
  setTimeout(() => URL.revokeObjectURL(url), 60e3);
}

let toastTimer;
function toast(text, undo) {
  const el = $('#toast');
  put(el, h`${text}${undo && h`<button type="button">撤销</button>`}`);
  if (undo) el.querySelector('button').onclick = () => { el.hidePopover(); undo(); };
  el.showPopover();
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.hidePopover(), undo ? 7000 : 3500);
}

function show(page) {
  document.querySelectorAll('main').forEach(m => { m.hidden = m.id !== page; });
  $('.bar').hidden = page === 'out';
  document.querySelectorAll('[data-go]').forEach(b => b.dataset.go === page ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current'));
}
async function go(page) {
  show(page);
  try {
    if (page === 'today' || page === 'agent') { if (S) await draw(); }
    else if (page in PAGES) await PAGES[page]();
    else records(...await Promise.all([api('GET', '/ui/history'), api('GET', '/ui/stats')]));
  } catch (e) { if (e.status !== 401) toast(e.status ? e.message : '连不上后台'); }
}

function records(rows, s) {
  const sum = (t, kinds) => t.Track.filter(l => kinds.includes(l.Kind) && !l.End.startsWith('0001')).reduce((n, l) => n + Date.parse(l.End) - Date.parse(l.Start), 0);
  put($('#history'), h`<h1>记录</h1><p>做完的任务，以及当初估得准不准。</p>${s.Merged > 0 && h`<div class="sums"><p><small>合入</small><b>${s.Merged}</b></p><p><small>一次做对</small><b>${Math.round(s.FirstTry / s.Merged * 100)}%</b></p><p><small>平均返工</small><b>${s.Rework.toFixed(1)}</b></p><p><small>估错</small><b>${s.Wrong}<small> / ${s.Judged}</small></b></p><p><small>合入后又修</small><b>${s.Repaired}</b></p>${s.CostOf > 0 && h`<p><small>平均费用</small><b>${usd(s.Cost)}</b></p>`}</div>`}${rows.length ? h`<div class="wrap"><table class="hist"><thead><tr>${['编号', '任务', '大小', '返工', 'agent 用时', '停着的时间', '结果'].map(x => h`<th scope="col">${x}</th>`)}</tr></thead><tbody>${rows.map(t => {
    const o = t.Outcome || {}, off = o.ActualSize && o.PredictedSize !== o.ActualSize;
    return h`<tr><td class="n">${t.ID}</td><td><button type="button" class="link" data-id="${t.ID}">${t.Title}</button><br><span class="sub">${nm(t.Repo)}，${moment(t.UpdatedAt)}</span></td><td class="${off && 'gap'}">${t.Mode === 'investigate' ? '调研' : !o.PredictedSize ? '' : !o.ActualSize ? zh(o.PredictedSize) : off ? `估${zh(o.PredictedSize)}，实际${zh(o.ActualSize)}` : `${zh(o.ActualSize)}，估对了`}</td><td>${o.Rework ? `${o.Rework} 次` : '没有'}</td><td>${span(sum(t, ['go']))}</td><td>${span(sum(t, ['wait']))}</td><td>${ending(t)}</td></tr>`;
  })}</tbody></table></div>` : h`<p>还没有做完的任务。</p>`}`);
}

// What the buttons of a task do besides the decisions.
const doing = async (path, body, said) => { const id = sel; await api('POST', path, body); shownAs = ''; toast(`${id} 号：${said}`); await poll(); };
const DOES = {
  now: () => doing(`/ui/tasks/${sel}/now`, {}, '接着做了'),
  urgent: () => doing(`/ui/tasks/${sel}/urgent`, {On: !cur.Urgent}, cur.Urgent ? '照常排队' : '写代码时排到最前面'),
  notsecret: () => doing(`/ui/tasks/${sel}/notsecret`, {IDs: cur.Leaks.map(l => l.ID)}, '记下了，再点一次合并或推送'),
  undo: async b => { if (sure(b, '再点一次就撤销')) await doing(`/ui/tasks/${sel}/undo`, {}, '开始撤销'); },
};
function click(e) {
  const b = e.target.closest('[data-do],[data-file],[data-id],[data-act],[data-go],[data-new],[data-fresh]');
  if (!b) return;
  const {id, act} = b.dataset;
  if (b.dataset.do) DOES[b.dataset.do](b).catch(x => toast(x.message));
  else if (b.dataset.file) openFile(sel, b.dataset.file).catch(x => toast(x.message));
  else if (b.dataset.go) { if (leaving()) go(b.dataset.go); }
  else if ('new' in b.dataset) write('agent');
  else if ('fresh' in b.dataset) { ask = null; shownAs = ''; load().catch(x => toast(x.message)); }
  else if (id && b.closest('#queue, #chart, #say')) pick(+id);
  else if (id && leaving()) { show('agent'); pick(+id); }
  else if (act === 'back') { ask = null; card(); }
  else if (act === 'send') decide(ask);
  else if (act === 'pause') api('POST', `/ui/tasks/${sel}/pause`, {}).then(poll).then(() => toast(`${sel} 号做完这一步就停下`), x => { $('#err').textContent = x.message; });
  else if (act) {
    const c = cur.Choices.find(x => x.Action === act);
    if (!c.Feedback && !c.Asks && act !== 'cancel' && !('phone' in root.dataset)) return decide(c); // a thumb slips
    const answers = [...document.querySelectorAll('.answer')].map(x => x.value); // drawing again would lose them
    ask = c; card();
    document.querySelectorAll('.answer').forEach((x, i) => { x.value = answers[i]; });
    ($('#fb') || $('[data-act=back]')).focus();
  }
}

async function start() {
  const radio = (name, all, current, dot) => Object.entries(all).map(([k, v]) => h`<label ${dot && h`data-theme="${k}"`}><input type="radio" name="${name}" value="${k}" ${k === current && 'checked'}>${dot}${v}</label>`);
  $('#modes').insertAdjacentHTML('beforeend', radio('mode', MODES, root.dataset.mode).join(''));
  $('#themes').insertAdjacentHTML('beforeend', radio('theme', THEMES, root.dataset.theme, h`<i></i>`).join(''));
  $('#looks').addEventListener('change', e => { localStorage[e.target.name] = e.target.value; look(); });

  document.addEventListener('click', click);
  $('#file').addEventListener('input', () => { if ($('#err') && !$('#err button')) $('#err').textContent = ''; });
  document.addEventListener('keydown', e => { const g = e.target.closest('.lane'); if (g && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); show('agent'); pick(+g.dataset.id); } });
  $('#new').addEventListener('click', () => write());
  $('#ccancel').addEventListener('click', () => $('#compose').close());
  $('#compose form').addEventListener('submit', compose);
  $('#what').addEventListener('keydown', e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) $('#compose form').requestSubmit(); });
  document.addEventListener('keydown', e => { if (e.key === 'n' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.isComposing && S && !$('dialog[open]') && !e.target.closest('input,textarea,select')) { e.preventDefault(); write(); } });
  document.addEventListener('visibilitychange', () => { if (!document.hidden && $('#out').hidden) poll(); });
  addEventListener('resize', () => { drawLoops(); if (S) for (const c of ['#chart', '#chart2']) if ($(c).getClientRects().length) chart($(c)); });
  addEventListener('beforeunload', e => { if (cur && typed() || unsaved()) e.preventDefault(); });
  setInterval(tick, 1e3);
  startDesk();
  startFind();
  startWork();
  startManage();
  addEventListener('hashchange', enter);
  await enter();
}

// enter uses the link that the daemon opened, which works once.
async function enter() {
  const link = new URLSearchParams(location.hash.slice(1));
  history.replaceState(null, '', location.pathname);
  if (link.get('k')) {
    try {
      const made = await api('POST', '/ui/login', {Key: link.get('k')});
      localStorage.session = made.Session;
      if (made.Phone) { localStorage.phone = 1; root.dataset.phone = ''; }
    } catch (e) { if (!localStorage.session) return show('out'); } // a used link: an earlier session may still be good
    sel = +link.get('t') || 0; shownAs = ''; cur = null;
  } else if (!localStorage.session) return show('out');
  show(sel ? 'agent' : 'today');
  await poll();
}
document.addEventListener('DOMContentLoaded', start);
