import { Context, Schema } from 'koishi'
import { resolve } from 'node:path'
import { ClocktowerWiki, LookupResult, PageResult, RULE_PAGES, WikiPage } from './crawler'

export const name = 'clocktower'

export interface Config {
  pageCacheHours: number
  indexCacheHours: number
}

export const Config: Schema<Config> = Schema.object({
  pageCacheHours: Schema.number().description('角色与规则页面的缓存时长（小时），过期后仅在查询时更新。').min(1).default(168),
  indexCacheHours: Schema.number().description('角色搜索索引的缓存时长（小时）。').min(1).default(24),
}).description('血染钟楼')

interface DisplaySection {
  line: string
  index?: string
  level: number
  text: string
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function splitSections(page: WikiPage): DisplaySection[] {
  const positions: { line: string; index?: string; level: number; start: number; contentStart: number }[] = []
  let cursor = 0
  for (const section of page.sections) {
    const pattern = new RegExp(`^${escapeRegExp(section.line)}[ \\t]*$`, 'gm')
    pattern.lastIndex = cursor
    const match = pattern.exec(page.text)
    if (!match) continue
    positions.push({
      line: section.line,
      index: section.index,
      level: Number(section.level) || 2,
      start: match.index,
      contentStart: match.index + match[0].length,
    })
    cursor = match.index + match[0].length
  }
  return positions.map((position, index) => {
    let end = page.text.length
    for (let next = index + 1; next < positions.length; next++) {
      if (positions[next].level <= position.level) {
        end = positions[next].start
        break
      }
    }
    return { ...position, text: page.text.slice(position.contentStart, end).trim() }
  })
}

function normalize(value: string) {
  return value.trim().replace(/\s+/g, '').toLocaleLowerCase()
}

function selectSection(sections: DisplaySection[], query: string) {
  if (/^\d+$/.test(query)) {
    const byIndex = sections.filter(section => section.index === query)
    if (byIndex.length === 1) return byIndex[0]
  }
  const normalized = normalize(query)
  const exact = sections.filter(section => normalize(section.line) === normalized)
  if (exact.length === 1) return exact[0]
  if (exact.length > 1) return null
  const prefixed = sections.filter(section => normalize(section.line).startsWith(normalized))
  if (prefixed.length === 1) return prefixed[0]
  if (prefixed.length > 1) return null
  const included = sections.filter(section => normalize(section.line).includes(normalized))
  return included.length === 1 ? included[0] : null
}

function sectionList(sections: DisplaySection[]) {
  return sections.map(section => `${section.index ? `${section.index}. ` : ''}${section.line}`).join('\n')
}

function truncate(text: string, maxLength = 2400) {
  if (text.length <= maxLength) return text
  const paragraphEnd = text.lastIndexOf('\n', maxLength)
  const end = paragraphEnd > maxLength * 0.8 ? paragraphEnd : maxLength
  return `${text.slice(0, end).trim()}\n……本节较长，完整内容请查看来源页面。`
}

function offlineNotice(result: PageResult) {
  if (!result.offline) return ''
  return `\n【离线缓存】百科暂时不可用，内容更新于 ${result.page.fetchedAt.slice(0, 10)}。`
}

function formatPage(result: PageResult, sectionQuery?: string): string {
  const { page } = result
  const sections = splitSections(page)
  const command = page.kind === 'role' ? 'clocktower/角色' : 'clocktower/规则'
  if (page.kind === 'rule' && !sectionQuery) {
    return `【${page.title}】\n请选择章节：\n${sectionList(sections)}\n\n用法：${command} ${page.title} <章节名或编号>${offlineNotice(result)}\n来源：${page.sourceUrl}`
  }
  if (!sections.length) return `【${page.title}】\n${truncate(page.text)}${offlineNotice(result)}\n来源：${page.sourceUrl}`

  const query = sectionQuery ?? '角色能力'
  const section = selectSection(sections, query)
  if (!section) {
    return `未在《${page.title}》中找到唯一匹配的“${query}”章节。\n可选章节：\n${sectionList(sections)}`
  }
  return `【${page.title} · ${section.line}】\n${truncate(section.text || '本章节暂无文字内容。')}${offlineNotice(result)}\n\n其他章节：${sections.map(item => item.line).join('、')}\n用法：${command} ${page.title} <章节名或编号>\n来源：${page.sourceUrl}`
}

function formatLookup(lookup: LookupResult, section?: string) {
  if (lookup.status === 'ok') return formatPage(lookup.result, section)
  if (lookup.status === 'candidates') return `找到多个匹配页面：\n${lookup.titles.join('\n')}\n请输入更完整的名称。`
  return '没有找到匹配页面，请检查名称或更换关键词。'
}

export function apply(ctx: Context, config: Config) {
  const logger = ctx.logger(name)
  const wiki = new ClocktowerWiki({
    outputDir: resolve(ctx.baseDir, 'data/clocktower'),
    pageCacheHours: config.pageCacheHours,
    indexCacheHours: config.indexCacheHours,
    logger: message => logger.warn(message),
  })

  ctx.command('clocktower/角色 [name] [section]', '查询血染钟楼角色资料')
    .action(async (_, roleName, section) => {
      if (!roleName) return '用法：clocktower/角色 <角色名> [章节名或编号]\n例如：clocktower/角色 洗衣妇\n默认显示“角色能力”，可指定“范例”“提示与技巧”等章节。'
      try {
        return formatLookup(await wiki.findRole(roleName), section)
      } catch (error) {
        logger.warn('角色查询失败：%s', error)
        return `角色查询失败：${error instanceof Error ? error.message : String(error)}`
      }
    })

  ctx.command('clocktower/规则 [name] [section]', '查询血染钟楼规则')
    .action(async (_, ruleName, section) => {
      if (!ruleName) return `用法：clocktower/规则 <规则页名> [章节名或编号]\n可用规则页：\n${RULE_PAGES.join('\n')}`
      try {
        return formatLookup(await wiki.findRule(ruleName), section)
      } catch (error) {
        logger.warn('规则查询失败：%s', error)
        return `规则查询失败：${error instanceof Error ? error.message : String(error)}`
      }
    })

  ctx.command('clocktower/刷新 <name>', '刷新单个角色或规则页面', { authority: 3 })
    .action(async (_, pageName) => {
      try {
        const rule = await wiki.findRule(pageName, true)
        if (rule.status !== 'not-found') {
          if (rule.status === 'candidates') return formatLookup(rule)
          return rule.result.offline
            ? `百科连接失败，仍使用《${rule.result.page.title}》的离线缓存。`
            : `已刷新规则页《${rule.result.page.title}》。`
        }
        const role = await wiki.findRole(pageName, true)
        if (role.status !== 'ok') return formatLookup(role)
        return role.result.offline
          ? `百科连接失败，仍使用《${role.result.page.title}》的离线缓存。`
          : `已刷新角色《${role.result.page.title}》。`
      } catch (error) {
        logger.warn('单页刷新失败：%s', error)
        return `刷新失败：${error instanceof Error ? error.message : String(error)}`
      }
    })
}
