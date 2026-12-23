import {expect, test} from 'bun:test'
import type {Event} from '../../src/flow/deskstore.ts'
import {reportText} from '../../src/flow/reporter.ts'

const event = (given: Partial<Event & {chat_name: string}>): Event & {chat_name: string} => ({
  raw_message_id: 0, category: 'my_task', project_topic: '', action_items: [], key_summary: '', importance: 1, is_resolved: false,
  event_time: new Date('2026-10-22T00:00:00Z'), chat_name: '', ...given,
})
const found = [
  event({project_topic: '报表服务', key_summary: "完成连接池调优 <b> & 'q'", is_resolved: true}),
  event({key_summary: '补单测', is_resolved: true}),
  event({category: 'collaboration', project_topic: '客服系统', key_summary: '与前端对齐工单接入API协议', is_resolved: true}),
  event({category: 'collaboration', project_topic: '客服系统', key_summary: '第一段\n\n \n\n第二段'}),
  event({project_topic: '钱包', key_summary: '等账号', importance: 4}),
  event({key_summary: '小事', importance: 3}),
  event({category: 'notification', key_summary: '通知', importance: 5}),
  event({category: 'noise', key_summary: '闲聊', importance: 5}),
]
const open = [
  event({project_topic: '钱包', key_summary: '等账号', action_items: ['要账号', '催一下'], chat_name: '群'}), event({key_summary: '小事'}),
]

// What the first version makes of its templates, except that it wrote < & and quotes as entities of HTML.

test('the report of a day', () => {
  expect(reportText(false, '2026-10-22', '2026-10-22', found, open)).toBe(`# 📅 工作日报 - 2026-10-22

### 🚀 今日完成核心产出

- **[报表服务]**：完成连接池调优 <b> & 'q'

- **[日常工作]**：补单测

### 🤝 跨部门协作与对齐

- **[客服系统]**：与前端对齐工单接入API协议

- **[客服系统]**：第一段

第二段

### ⏳ 待办追踪与后续计划

- [ ] [钱包] 要账号 (来源: 群)

- [ ] [钱包] 催一下 (来源: 群)

- [ ] [] 小事${' '}

### ⚠️ 风险与需协助事项

- [钱包] 待跟进阻塞: 等账号`)
})

test('the report of a week', () => {
  expect(reportText(true, '2026-10-16', '2026-10-22', found.slice(0, 3), open)).toBe(`# 📊 本周工作周报 (2026-10-16 ~ 2026-10-22)

### 🏆 本周重点成果与里程碑

- **[报表服务]**：完成连接池调优 <b> & 'q'

- **[日常工作]**：补单测

### 🤝 跨团队协作与技术对齐

- **[客服系统]**：与前端对齐工单接入API协议

### 📌 下周重点推进计划

- [ ] [钱包] 要账号

- [ ] [钱包] 催一下

- [ ] [] 小事

### ⚠️ 问题、复盘与风险建议

- 本周运行平稳，无突出系统性风险`)
})

test('reports of days on which nothing was said', () => {
  expect(reportText(false, '2026-10-22', '2026-10-22', [], [])).toBe('# 📅 工作日报 - 2026-10-22\n\n### 🚀 今日完成核心产出\n\n- 今日无已完成的明确事项记录\n\n' +
    '### 🤝 跨部门协作与对齐\n\n- 今日无重大跨部门协作讨论\n\n### ⏳ 待办追踪与后续计划\n\n- 无待跟进待办\n\n### ⚠️ 风险与需协助事项\n\n- 暂无风险阻塞事项')
  expect(reportText(true, '2026-10-16', '2026-10-22', [], [])).toBe('# 📊 本周工作周报 (2026-10-16 ~ 2026-10-22)\n\n### 🏆 本周重点成果与里程碑\n\n' +
    '- 本周主要进行日常业务维护与跟进\n\n### 🤝 跨团队协作与技术对齐\n\n- 无跨部门重大协作事件\n\n### 📌 下周重点推进计划\n\n- 按既定迭代计划推进\n\n' +
    '### ⚠️ 问题、复盘与风险建议\n\n- 本周运行平稳，无突出系统性风险')
})
