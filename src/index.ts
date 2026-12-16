import { Context, Schema, h } from 'koishi'
import { join, resolve } from 'node:path'
import { ClocktowerWiki, LookupResult, PageResult, WikiPage } from './crawler'
import { BilibiliWiki, ScriptInfo, ScriptLookup } from './bilibili'

export const name = 'clocktower'

export interface Config {
  wikiSource: 'official' | 'bilibili'
  pageCacheHours: number
  indexCacheHours: number
}

export const Config: Schema<Config> = Schema.object({
  wikiSource: Schema.union([
    Schema.const('official').description('钟楼百科（官方 wiki）'),
    Schema.const('bilibili').description('钟楼剧本博物馆玩家创意工坊 WIKI（bilibili）'),
  ]).description('资料数据来源。默认使用官方 wiki，切换到 bilibili 后可使用剧本查询与拼音首字母检索。').default('official'),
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
  return `${text.slice(0, end).trim()}\n……内容过长，已截断。`
}

function offlineNotice(result: PageResult) {
  if (!result.offline) return ''
  return `\n【离线缓存】百科暂时不可用，内容更新于 ${result.page.fetchedAt.slice(0, 10)}。`
}

function formatPage(result: PageResult, sectionQuery?: string): string {
  const { page } = result
  const sections = splitSections(page)
  if (page.kind === 'rule') {
    if (!sectionQuery) {
      return `【${page.title}】\n请选择章节：\n${sectionList(sections)}\n\n用法：clocktower/规则 ${page.title} <章节名或编号>${offlineNotice(result)}\n来源：${page.sourceUrl}`
    }
    const section = selectSection(sections, sectionQuery)
    if (!section) {
      return `未在《${page.title}》中找到唯一匹配的“${sectionQuery}”章节。\n可选章节：\n${sectionList(sections)}`
    }
    return `【${page.title} · ${section.line}】\n${truncate(section.text || '本章节暂无文字内容。')}${offlineNotice(result)}\n来源：${page.sourceUrl}`
  }

  if (!sections.length) return `【${page.title}】\n${truncate(page.text)}${offlineNotice(result)}`
  if (!sectionQuery) {
    const ability = selectSection(sections, '角色能力')
    const intro = ['角色简介', '角色介绍', '角色信息']
      .map(query => selectSection(sections, query))
      .find((section): section is DisplaySection => !!section?.text)
    const defaults = [ability, intro]
      .filter((section): section is DisplaySection => !!section?.text)
    if (!defaults.length) return `【${page.title}】\n暂无角色能力和角色简介。${offlineNotice(result)}`
    const content = defaults.map(section => `${section.line}\n${section.text || '本章节暂无文字内容。'}`).join('\n\n')
    return `【${page.title}】\n${truncate(content, 3000)}${offlineNotice(result)}`
  }

  const section = selectSection(sections, sectionQuery)
  if (!section) return `未在《${page.title}》中找到“${sectionQuery}”章节。`
  return `【${page.title} · ${section.line}】\n${truncate(section.text || '本章节暂无文字内容。')}${offlineNotice(result)}`
}

function formatLookup(lookup: LookupResult, section?: string) {
  if (lookup.status === 'ok') return formatPage(lookup.result, section)
  if (lookup.status === 'candidates') return `找到多个匹配页面：\n${lookup.titles.join('\n')}\n请输入更完整的名称。`
  return '没有找到匹配页面，请检查名称或更换关键词。'
}

function roleSummary(roles: string[]) {
  if (!roles.length) return ''
  const shown = roles.slice(0, 40).join('、')
  const suffix = roles.length > 40 ? ` 等 ${roles.length} 个角色` : ''
  return truncate(`${shown}${suffix}`, 500)
}

function formatScript(script: ScriptInfo, offline = false) {
  const lines = [`【${script.name}】`]
  const meta = [
    script.category && `分类：${script.category}`,
    script.players && `人数：${script.players}人`,
    script.author && `作者：${script.author}`,
  ].filter(Boolean)
  if (meta.length) lines.push(meta.join('｜'))
  if (script.note) lines.push(script.note)
  if (script.roles.length) lines.push(`角色（${script.roles.length}）：${roleSummary(script.roles)}`)
  if (script.url) lines.push(`来源：${script.url}`)
  if (offline) lines.push('【离线缓存】wiki 暂时不可用，剧本数据来自本地缓存。')
  const text = lines.join('\n')
  const image = script.sheet || script.cover || script.logo
  return image ? [h.text(text), h.image(image)] : text
}

function formatScriptLookup(lookup: ScriptLookup) {
  if (lookup.status === 'ok') return formatScript(lookup.script, lookup.offline)
  if (lookup.status === 'candidates') return `找到多个匹配剧本：\n${lookup.names.join('\n')}\n请输入更完整的名称。`
  return '没有找到匹配剧本，请检查名称或更换关键词。'
}

export function apply(ctx: Context, config: Config) {
  const logger = ctx.logger(name)
  const outputDir = resolve(ctx.baseDir, 'data/clocktower')
  const official = config.wikiSource === 'bilibili' ? null : new ClocktowerWiki({
    outputDir,
    pageCacheHours: config.pageCacheHours,
    indexCacheHours: config.indexCacheHours,
    logger: message => logger.warn(message),
  })
  const bilibili = config.wikiSource === 'bilibili' ? new BilibiliWiki({
    outputDir: join(outputDir, 'bili'),
    pageCacheHours: config.pageCacheHours,
    indexCacheHours: config.indexCacheHours,
    logger: message => logger.warn(message),
  }) : null

  ctx.command('clocktower/角色 [name] [section]', '查询血染钟楼角色资料')
    .action(async (_, roleName, section) => {
      if (!roleName) return bilibili ? '请输入要查询的角色名称或拼音首字母。' : '请输入要查询的角色名称。'
      try {
        const lookup = bilibili ? await bilibili.findRole(roleName) : await official!.findRole(roleName)
        return formatLookup(lookup, section)
      } catch (error) {
        logger.warn('角色查询失败：%s', error)
        return `角色查询失败：${error instanceof Error ? error.message : String(error)}`
      }
    })

  ctx.command('clocktower/剧本 [name]', '查询剧本资料与剧本图')
    .action(async (_, scriptName) => {
      if (!bilibili) return '当前资料源为官方 wiki，未提供剧本数据。可在插件配置中将资料源切换为 bilibili。'
      if (!scriptName) return '请输入要查询的剧本名称或拼音首字母。'
      try {
        return formatScriptLookup(await bilibili.findScript(scriptName))
      } catch (error) {
        logger.warn('剧本查询失败：%s', error)
        return `剧本查询失败：${error instanceof Error ? error.message : String(error)}`
      }
    })

  ctx.command('clocktower/刷新 <name>', '刷新单个角色、剧本或规则页面', { authority: 3 })
    .action(async (_, pageName) => {
      try {
        if (bilibili) {
          const script = await bilibili.findScript(pageName)
          if (script.status === 'candidates') return formatScriptLookup(script)
          if (script.status === 'ok') {
            const refreshed = await bilibili.findScript(pageName, true)
            if (refreshed.status !== 'ok') return formatScriptLookup(refreshed)
            return refreshed.offline
              ? `wiki 连接失败，仍使用缓存的剧本库（《${refreshed.script.name}》）。`
              : `已刷新剧本《${refreshed.script.name}》。`
          }
          const role = await bilibili.findRole(pageName, true)
          if (role.status !== 'ok') return formatLookup(role)
          return role.result.offline
            ? `wiki 连接失败，仍使用《${role.result.page.title}》的离线缓存。`
            : `已刷新角色《${role.result.page.title}》。`
        }
        const rule = await official!.findRule(pageName, true)
        if (rule.status !== 'not-found') {
          if (rule.status === 'candidates') return formatLookup(rule)
          return rule.result.offline
            ? `百科连接失败，仍使用《${rule.result.page.title}》的离线缓存。`
            : `已刷新规则页《${rule.result.page.title}》。`
        }
        const role = await official!.findRole(pageName, true)
        if (role.status !== 'ok') return formatLookup(role)
        return role.result.offline
          ? `百科连接失败，仍使用《${role.result.page.title}》的离线缓存。`
          : `已刷新角色《${role.result.page.title}》。`
      } catch (error) {
        logger.warn('刷新失败：%s', error)
        return `刷新失败：${error instanceof Error ? error.message : String(error)}`
      }
    })
}
