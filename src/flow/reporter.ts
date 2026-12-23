import type {Event} from './deskstore.ts'

/**
 * The part of a report that comes from chats, as Markdown. found is what was understood in the days from start to end,
 * open is what is not done yet, whenever it was said.
 */
export function reportText(
  weekly: boolean, start: string, end: string, found: readonly Event[], open: readonly (Event & {chat_name: string})[],
): string {
  const project = (e: Event) => e.project_topic || '日常工作'
  const lines = (all: readonly Event[]) => all.map(e => `- **[${project(e)}]**：${e.key_summary}`)
  const section = (title: string, items: string[], none: string) => [`### ${title}`, ...(items.length > 0 ? items : [`- ${none}`])]

  const mine = found.filter(e => e.category === 'my_task')
  const done = lines(mine.filter(e => e.is_resolved))
  const together = lines(found.filter(e => e.category === 'collaboration'))
  const risks = mine.filter(e => !e.is_resolved && e.importance >= 4).map(e => `- [${project(e)}] 待跟进阻塞: ${e.key_summary}`)
  const todos = open.flatMap(e => (e.action_items.length > 0 ? e.action_items : [e.key_summary])
    .map(a => ({task: `- [ ] [${e.project_topic}] ${a}`, chat: e.chat_name})))

  const parts = weekly
    ? [
      `# 📊 本周工作周报 (${start} ~ ${end})`,
      ...section('🏆 本周重点成果与里程碑', done, '本周主要进行日常业务维护与跟进'),
      ...section('🤝 跨团队协作与技术对齐', together, '无跨部门重大协作事件'),
      ...section('📌 下周重点推进计划', todos.map(t => t.task), '按既定迭代计划推进'),
      ...section('⚠️ 问题、复盘与风险建议', [], '本周运行平稳，无突出系统性风险'),
    ]
    : [
      `# 📅 工作日报 - ${end}`,
      ...section('🚀 今日完成核心产出', done, '今日无已完成的明确事项记录'),
      ...section('🤝 跨部门协作与对齐', together, '今日无重大跨部门协作讨论'),
      ...section('⏳ 待办追踪与后续计划', todos.map(t => `${t.task} ${t.chat && `(来源: ${t.chat})`}`), '无待跟进待办'),
      ...section('⚠️ 风险与需协助事项', risks, '暂无风险阻塞事项'),
    ]
  return parts.join('\n\n').trim().replace(/\n[\t\n\f\r ]*\n[\t\n\f\r ]*\n/g, '\n\n') // what people wrote may have blank lines of its own
}
