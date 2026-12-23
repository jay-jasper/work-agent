/* 任务走到哪、每一步说了什么：流程图、正在做的、经过 */
let station = ''; // the stop whose explanation is open
const STOP_ICON = {plan: 'search', tests: 'check', approve: 'you', build: 'code', gate: 'sessions', review: 'eye', decide: 'you', merge: 'merge', look: 'search', report: 'report'};
const BEAT_ICON = {evaluator: 'search', challenger: 'doubt', splitter: 'repos', test_writer: 'check', test_checker: 'eye', test_judge: 'eye', worker: 'code', gate: 'sessions', reviewer: 'eye', push: 'merge', investigator: 'report', conflict: 'merge'};
const SCENE_ICON = {plan: 'search', build: 'code', merge: 'merge', you: 'you'};
const took = x => { const s = Math.round(x); return s < 1 ? '' : s < 60 ? `${s} 秒` : s < 3600 ? `${s / 60 | 0} 分${s % 60 ? ` ${s % 60} 秒` : ''}` : span(s * 1e3); };
const HINT = {skip: '不用做', now: '正在做', you: '等你', bad: '停在这'};

function wayMap(d) {
  const st = d.Story, open = st.Stops.find(x => x.Key === station);
  return h`<div class="way" data-loops="${JSON.stringify(st.Loops || [])}"><svg class="loops" aria-hidden="true"></svg><ol>${st.Stops.map(x => h`<li class="${x.State} ${['approve', 'decide'].includes(x.Key) && 'mine'}"><button type="button" data-w="station" data-stop="${x.Key}" aria-expanded="${String(x.Key === station)}" ${['now', 'you'].includes(x.State) && h`aria-current="step"`}><span class="node">${icon(STOP_ICON[x.Key])}${x.Times > 1 && !['approve', 'decide'].includes(x.Key) && x.State !== 'now' && h`<i>${x.Times}</i>`}</span><b>${x.Name}</b><small>${(x.State === 'now' && d.Task.Held ? '先放着' : HINT[x.State]) || took(x.Seconds)}</small></button></li>`)}</ol>${
    (st.Loops || []).length > 0 && h`<p class="off">${st.Loops.map(l => `从${st.Stops[l.From].Name}退回${st.Stops[l.To].Name} ${l.Times} 次：${l.Why}。`)}</p>`}${
    open && h`<p class="what"><b>${open.Name}</b>${open.What}${open.Times > 1 && !['approve', 'decide'].includes(open.Key) && `这次用了 ${open.Times} 步。`}</p>`}</div>`;
}

// drawLoops draws the ways back over the map. It needs the width, so it runs after the map is in the page.
function drawLoops() {
  const way = $('.way'), svg = way?.querySelector('.loops');
  if (!svg) return;
  const loops = JSON.parse(way.dataset.loops), nodes = [...way.querySelectorAll('.node')], left = way.getBoundingClientRect().left;
  const X = i => { const r = nodes[i].getBoundingClientRect(); return r.left + r.width / 2 - left; };
  const W = way.clientWidth, tall = l => 20 + 9 * (l.From - l.To), H = loops.length ? Math.max(...loops.map(tall)) + 12 : 0;
  svg.setAttribute('width', W); svg.setAttribute('height', H);
  put(svg, h`${loops.toSorted((a, b) => tall(b) - tall(a)).map(l => {
    const a = X(l.From) - 5, b = X(l.To) + 5, top = H - tall(l), mid = (a + b) / 2, text = `${l.Why}${l.Times > 1 ? ` ${l.Times} 次` : ''}`, w = [...text].reduce((n, c) => n + (c > '\xff' ? 12.5 : 7), 18);
    return h`<path d="M${a} ${H - 3}C${a} ${top - 6} ${b} ${top - 6} ${b} ${H - 5}"/><path class="tipend" d="M${b - 4} ${H - 9}l4 6 4-6"/>${W > 520 && h`<rect x="${mid - w / 2}" y="${top + 2}" width="${w}" height="22" rx="11"/><text x="${mid}" y="${top + 17}" text-anchor="middle">${text}</text>`}`;
  })}`);
}

function liveCard(d) {
  const v = d.Story.Live;
  return v && !d.Task.Stalled && !d.Task.Held && h`<section class="onair"><span class="node">${icon('agent')}</span><div><h3>${v.Title}</h3><p>${v.What}</p></div><b class="clock" data-since="${Date.parse(v.Since)}">${took((NOW - Date.parse(v.Since)) / 1e3) || '刚开始'}</b><i class="flow" aria-hidden="true"></i></section>`;
}
const tick = () => document.querySelectorAll('[data-since]').forEach(x => { x.textContent = took((Date.now() - x.dataset.since) / 1e3) || '刚开始'; });

function beatRow(b, key) {
  const row = h`<span class="mark">${icon(BEAT_ICON[b.Kind] || 'agent')}</span><b>${b.Title}</b><span class="says">${b.Say}</span><small>${took(b.Seconds)}</small>`;
  const points = b.Points || [];
  return h`<li class="beat ${b.Tone}" data-stop="${b.Stop}">${points.length ? h`<details data-k="${key}"><summary>${row}</summary><ul>${points.map(p => h`<li>${p}</li>`)}</ul></details>` : h`<div class="row">${row}</div>`}</li>`;
}

function storyOf(d) {
  const st = d.Story, acts = st.Acts || [];
  if (!acts.length) return h`<p>刚开始，还没有哪一步做完。</p>`;
  return h`<dl class="figures"><div><dt>agent 干活</dt><dd>${took(st.Worked) || '不到 1 秒'}</dd></div><div><dt>等你决定</dt><dd>${took(st.Waited) || '没有'}</dd></div><div><dt>返工</dt><dd>${st.Reworks ? `${st.Reworks} 次` : '没有'}</dd></div>${st.Cost > 0 && h`<div><dt>费用</dt><dd>${st.CostUnknown && '至少 '}${usd(st.Cost)}</dd></div>`}</dl><ol class="scenes">${acts.map((a, i) => {
    const secs = (Date.parse(a.End) - Date.parse(a.Start)) / 1e3, mine = a.Kind === 'you';
    return h`<li class="scene ${a.Tone} ${mine && 'mine'}"><span class="node">${icon(SCENE_ICON[a.Kind] || 'agent')}</span><div class="told"><div class="top"><h4>${a.Title}</h4><small>${moment(mine ? a.End : a.Start)}${took(secs) && (mine ? `，等了 ${took(secs)}` : `，${took(secs)}`)}</small></div>${a.Say && h`<p class="${mine && a.Title !== '你决定不做' ? 'quote' : 'gist'}">${a.Say}</p>`}${!mine && h`<ul class="beats">${a.Beats.map((b, j) => beatRow(b, `${i}.${j}`))}</ul>`}</div></li>`;
  })}</ol>`;
}

ACTS.station = b => {
  station = station === b.dataset.stop ? '' : b.dataset.stop;
  const old = $('.way');
  old.outerHTML = wayMap(cur).s;
  drawLoops(); point();
  $(`.way [data-stop="${b.dataset.stop}"]`).focus({preventScroll: true});
};
// lightUp marks the steps of the chosen station.
const lightUp = () => document.querySelectorAll('.scenes .beat').forEach(x => x.classList.toggle('lit', !!station && x.dataset.stop === station));
