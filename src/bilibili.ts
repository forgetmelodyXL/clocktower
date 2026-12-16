import { join } from 'node:path'
import * as cheerio from 'cheerio'
import { pinyin } from 'pinyin-pro'
import {
  LookupResult,
  PageResult,
  WikiPage,
  extractImages,
  extractText,
  fileStem,
  isFresh,
  normalizeHtml,
  normalizeTitle,
  readJson,
  request,
  writeJson,
} from './crawler'

const BASE_URL = 'https://wiki.biligame.com/jbzlbwgwjcygf'
const API_URL = `${BASE_URL}/api.php`
const SCRIPT_DATA_PAGE = '剧本检索/数据'
const ROLE_CATEGORY = '角色'
const CATEGORY_BATCH = 500
const CATEGORY_MAX_BATCHES = 40

export interface ScriptInfo {
  name: string
  page: string
  category: string
  players: string
  author: string
  note: string
  roles: string[]
  sheet?: string
  cover?: string
  logo?: string
  url?: string
}

export type ScriptLookup =
  | { status: 'ok'; script: ScriptInfo; offline: boolean }
  | { status: 'candidates'; names: string[] }
  | { status: 'not-found' }

export interface BilibiliOptions {
  outputDir: string
  pageCacheHours: number
  indexCacheHours: number
  logger?: (message: string) => void
}

interface ScriptDataFile {
  fetchedAt: string
  scripts: ScriptInfo[]
}

interface RoleRecord {
  title: string
  name: string
}

interface RoleDataFile {
  fetchedAt: string
  roles: RoleRecord[]
}

interface SearchEntry {
  key: string
  pinyin: string
  initials: string
  title: string
  label: string
}

interface WikiSection {
  line?: string
  level?: string | number
  index?: string
  number?: string
  anchor?: string
  [key: string]: unknown
}

interface ParseResult {
  title: string
  pageid: number
  revid?: number
  displaytitle?: string
  text: string
  wikitext?: string
  images?: string[]
  links?: { ns: number; title: string; exists?: boolean }[]
  externallinks?: string[]
  sections?: WikiSection[]
  categories?: unknown[]
  properties?: unknown[]
}

interface ParseResponse {
  parse?: ParseResult
  error?: { code: string; info: string }
}

interface QueryResponse<T> {
  query?: T
  error?: { code: string; info: string }
}

interface CategoryPage {
  ns: number
  title: string
}

function compact(value: string) {
  return value.trim().replace(/\s+/g, '').toLocaleLowerCase()
}

function initialsOf(text: string) {
  return pinyin(text, { pattern: 'first', toneType: 'none', type: 'array' })
    .join('')
    .replace(/[^a-z0-9]/gi, '')
    .toLocaleLowerCase()
}

function pinyinOf(text: string) {
  return pinyin(text, { toneType: 'none', type: 'array' })
    .join('')
    .replace(/[^a-z0-9]/gi, '')
    .toLocaleLowerCase()
}

function stripDisambiguation(title: string) {
  return title.replace(/[（(][^（）()]*[）)]\s*$/, '').trim() || title
}

function pageUrl(title: string) {
  return `${BASE_URL}/${encodeURIComponent(title.replace(/ /g, '_'))}`
}

async function requestJson<T>(url: string, label: string): Promise<T> {
  const response = await request(url)
  const data = await response.json() as T & { error?: { code: string; info: string } }
  if (data.error) throw new Error(`${label}：${data.error.code} ${data.error.info}`)
  return data
}

async function fetchParse(title: string): Promise<ParseResult> {
  const params = new URLSearchParams({
    action: 'parse',
    page: title,
    redirects: '1',
    format: 'json',
    formatversion: '2',
    prop: 'text|links|images|sections|categories|properties|displaytitle|wikitext|revid|externallinks',
  })
  const data = await requestJson<ParseResponse>(`${API_URL}?${params}`, title)
  if (!data.parse) throw new Error(`${title}：接口未返回正文`)
  return data.parse
}

function cleanHtml(html: string) {
  const $ = cheerio.load(html)
  $('style, script, #toc, .mw-editsection, .bili-tabs, .navbox').remove()
  $('.ttl-title__en, .ttl-title__deco, .ttl-title__rule, .botc-char').remove()
  return $.root().html() ?? html
}

function normalizeQuery(query: string) {
  return compact(query)
}

function scoreEntry(entry: SearchEntry, query: string) {
  if (entry.key === query) return 0
  if (entry.pinyin === query) return 1
  if (entry.initials === query) return 2
  if (entry.key.startsWith(query)) return 3
  if (entry.initials.startsWith(query)) return 4
  if (entry.pinyin.startsWith(query)) return 5
  if (entry.key.includes(query)) return 6
  if (entry.initials.includes(query)) return 7
  return Number.POSITIVE_INFINITY
}

function rankEntries(entries: SearchEntry[], query: string) {
  const normalized = normalizeQuery(query)
  if (!normalized) return []
  const best = new Map<string, { entry: SearchEntry; score: number }>()
  for (const entry of entries) {
    const score = scoreEntry(entry, normalized)
    if (!Number.isFinite(score)) continue
    const current = best.get(entry.title)
    if (!current || score < current.score) best.set(entry.title, { entry, score })
  }
  const values = [...best.values()]
  if (!values.length) return []
  const bestScore = Math.min(...values.map(item => item.score))
  return values
    .filter(item => item.score === bestScore)
    .sort((a, b) => a.entry.label.length - b.entry.label.length)
    .map(item => item.entry)
}

export class BilibiliWiki {
  private scripts?: ScriptInfo[]
  private scriptsFetchedAt = ''
  private scriptsTask?: Promise<void>
  private scriptUpdateFailed = false
  private scriptEntries: SearchEntry[] = []
  private roles?: RoleRecord[]
  private rolesFetchedAt = ''
  private rolesTask?: Promise<void>
  private roleEntries: SearchEntry[] = []
  private pending = new Map<string, Promise<PageResult>>()
  private logger: (message: string) => void

  constructor(private options: BilibiliOptions) {
    this.logger = options.logger ?? (() => {})
  }

  private get scriptsPath() {
    return join(this.options.outputDir, 'cache/scripts.json')
  }

  private get rolesPath() {
    return join(this.options.outputDir, 'cache/roles.json')
  }

  private applyScripts(scripts: ScriptInfo[], fetchedAt: string) {
    this.scripts = scripts
    this.scriptsFetchedAt = fetchedAt
    const nameCounts = new Map<string, number>()
    for (const script of scripts) {
      const key = normalizeTitle(script.name)
      nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1)
    }
    const entries: SearchEntry[] = []
    for (const script of scripts) {
      const duplicate = (nameCounts.get(normalizeTitle(script.name)) ?? 0) > 1
      entries.push({
        key: compact(script.name),
        pinyin: pinyinOf(script.name),
        initials: initialsOf(script.name),
        title: script.page,
        label: duplicate ? script.page : script.name,
      })
      if (normalizeTitle(script.page) !== normalizeTitle(script.name)) {
        entries.push({
          key: compact(script.page),
          pinyin: pinyinOf(script.page),
          initials: initialsOf(script.page),
          title: script.page,
          label: script.page,
        })
      }
    }
    this.scriptEntries = entries
  }

  private applyRoles(roles: RoleRecord[], fetchedAt: string) {
    this.roles = roles
    this.rolesFetchedAt = fetchedAt
    const entries: SearchEntry[] = []
    for (const role of roles) {
      entries.push({
        key: compact(role.name),
        pinyin: pinyinOf(role.name),
        initials: initialsOf(role.name),
        title: role.title,
        label: role.title,
      })
      if (normalizeTitle(role.title) !== normalizeTitle(role.name)) {
        entries.push({
          key: compact(role.title),
          pinyin: pinyinOf(role.title),
          initials: initialsOf(role.title),
          title: role.title,
          label: role.title,
        })
      }
    }
    this.roleEntries = entries
  }

  private async ensureScripts(refresh = false) {
    if (!this.scripts) {
      const cached = await readJson<ScriptDataFile>(this.scriptsPath)
      if (cached?.scripts?.length) this.applyScripts(cached.scripts, cached.fetchedAt)
    }
    const maxAge = this.options.indexCacheHours * 3_600_000
    if (!refresh && this.scripts && isFresh(this.scriptsFetchedAt, maxAge)) return
    if (this.scriptsTask) return this.scriptsTask
    this.scriptsTask = (async () => {
      try {
        const scripts = await this.fetchScripts()
        const fetchedAt = new Date().toISOString()
        this.applyScripts(scripts, fetchedAt)
        this.scriptUpdateFailed = false
        try {
          await writeJson(this.scriptsPath, { fetchedAt, scripts } satisfies ScriptDataFile)
        } catch (error) {
          this.logger(`缓存剧本库失败：${error instanceof Error ? error.message : String(error)}`)
        }
      } catch (error) {
        if (!this.scripts) throw error
        this.scriptUpdateFailed = true
        this.logger(`更新剧本库失败，使用缓存：${error instanceof Error ? error.message : String(error)}`)
      } finally {
        this.scriptsTask = undefined
      }
    })()
    return this.scriptsTask
  }

  private async ensureRoles(refresh = false) {
    if (!this.roles) {
      const cached = await readJson<RoleDataFile>(this.rolesPath)
      if (cached?.roles?.length) this.applyRoles(cached.roles, cached.fetchedAt)
    }
    const maxAge = this.options.indexCacheHours * 3_600_000
    if (!refresh && this.roles && isFresh(this.rolesFetchedAt, maxAge)) return
    if (this.rolesTask) return this.rolesTask
    this.rolesTask = (async () => {
      try {
        const roles = await this.fetchRoles()
        const fetchedAt = new Date().toISOString()
        this.applyRoles(roles, fetchedAt)
        try {
          await writeJson(this.rolesPath, { fetchedAt, roles } satisfies RoleDataFile)
        } catch (error) {
          this.logger(`缓存角色列表失败：${error instanceof Error ? error.message : String(error)}`)
        }
      } catch (error) {
        if (!this.roles) throw error
        this.logger(`更新角色列表失败，使用缓存：${error instanceof Error ? error.message : String(error)}`)
      } finally {
        this.rolesTask = undefined
      }
    })()
    return this.rolesTask
  }

  private async fetchScripts() {
    const params = new URLSearchParams({
      action: 'query',
      prop: 'revisions',
      titles: SCRIPT_DATA_PAGE,
      rvslots: 'main',
      rvprop: 'content',
      format: 'json',
      formatversion: '2',
    })
    const data = await requestJson<QueryResponse<{ pages?: { revisions?: { slots?: { main?: { content?: string } } }[] }[] }>>(
      `${API_URL}?${params}`,
      SCRIPT_DATA_PAGE,
    )
    const content = data.query?.pages?.[0]?.revisions?.[0]?.slots?.main?.content
    if (!content) throw new Error('剧本数据页没有内容')
    let raw: unknown
    try {
      raw = JSON.parse(content.replace(/^\uFEFF/, ''))
    } catch {
      throw new Error('剧本数据不是有效的 JSON')
    }
    if (!Array.isArray(raw)) throw new Error('剧本数据格式不正确')
    const scripts: ScriptInfo[] = []
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue
      const record = item as Record<string, unknown>
      const name = String(record.name ?? '').trim()
      if (!name) continue
      const page = String(record.wiki ?? '').trim() || name
      const roles = Array.isArray(record.roles)
        ? record.roles.map(role => String(role ?? '').trim()).filter(Boolean)
        : []
      scripts.push({
        name,
        page,
        category: String(record.category ?? '').trim(),
        players: String(record.players ?? '').trim(),
        author: String(record.author ?? '').trim(),
        note: String(record.note ?? '').trim(),
        roles,
        sheet: String(record.sheet ?? '').trim() || undefined,
        cover: String(record.cover ?? '').trim() || undefined,
        logo: String(record.logo ?? '').trim() || undefined,
        url: String(record.url ?? '').trim() || undefined,
      })
    }
    if (!scripts.length) throw new Error('剧本数据为空')
    return scripts
  }

  private async fetchRoles() {
    const roles: RoleRecord[] = []
    let continuation: string | undefined
    for (let batch = 0; batch < CATEGORY_MAX_BATCHES; batch++) {
      const params = new URLSearchParams({
        action: 'query',
        list: 'categorymembers',
        cmtitle: `Category:${ROLE_CATEGORY}`,
        cmlimit: String(CATEGORY_BATCH),
        format: 'json',
        formatversion: '2',
      })
      if (continuation) params.set('cmcontinue', continuation)
      const data = await requestJson<QueryResponse<{ categorymembers?: CategoryPage[] }> & { continue?: { cmcontinue?: string } }>(
        `${API_URL}?${params}`,
        ROLE_CATEGORY,
      )
      for (const member of data.query?.categorymembers ?? []) {
        if (member.ns !== 0) continue
        const title = member.title.trim()
        if (!title || /^["“”]/.test(title)) continue
        roles.push({ title, name: stripDisambiguation(title) })
      }
      continuation = data.continue?.cmcontinue
      if (!continuation) break
    }
    if (!roles.length) throw new Error('角色分类为空')
    return roles
  }

  async findRole(query: string, refresh = false): Promise<LookupResult> {
    await this.ensureRoles(refresh)
    const matches = rankEntries(this.roleEntries, query)
    if (!matches.length) return { status: 'not-found' }
    if (matches.length > 1) return { status: 'candidates', titles: matches.slice(0, 10).map(entry => entry.label) }
    return { status: 'ok', result: await this.getPage(matches[0].title, refresh) }
  }

  async findScript(query: string, refresh = false): Promise<ScriptLookup> {
    await this.ensureScripts(refresh)
    const matches = rankEntries(this.scriptEntries, query)
    if (!matches.length) return { status: 'not-found' }
    if (matches.length > 1) return { status: 'candidates', names: matches.slice(0, 10).map(entry => entry.label) }
    const script = this.scripts?.find(item => item.page === matches[0].title)
    if (!script) return { status: 'not-found' }
    return { status: 'ok', script, offline: this.scriptUpdateFailed }
  }

  private cachePath(title: string) {
    return join(this.options.outputDir, 'cache/pages/role', `${fileStem(title)}.json`)
  }

  private async getPage(title: string, refresh = false): Promise<PageResult> {
    const path = this.cachePath(title)
    const cached = await readJson<WikiPage>(path)
    const local = cached && typeof cached.text === 'string' && Array.isArray(cached.sections) ? cached : null
    const maxAge = this.options.pageCacheHours * 3_600_000
    if (!refresh && local && isFresh(local.fetchedAt, maxAge)) return { page: local, offline: false }

    const key = normalizeTitle(title)
    const pending = this.pending.get(key)
    if (pending) return pending
    const task = (async () => {
      try {
        const page = await this.crawl(title)
        try {
          await writeJson(path, page)
        } catch (error) {
          this.logger(`缓存 ${title} 失败：${error instanceof Error ? error.message : String(error)}`)
        }
        return { page, offline: false }
      } catch (error) {
        if (local) {
          this.logger(`更新 ${title} 失败，使用离线缓存：${error instanceof Error ? error.message : String(error)}`)
          return { page: local, offline: true }
        }
        throw error
      } finally {
        this.pending.delete(key)
      }
    })()
    this.pending.set(key, task)
    return task
  }

  private async crawl(title: string): Promise<WikiPage> {
    const result = await fetchParse(title)
    const sourceUrl = pageUrl(result.title)
    const html = cleanHtml(normalizeHtml(result.text, sourceUrl))
    const sections = (result.sections ?? []).map(section => ({
      line: String(section.line ?? ''),
      level: String(section.level ?? '2'),
      index: String(section.number ?? section.index ?? ''),
      anchor: String(section.anchor ?? ''),
    }))
    return {
      kind: 'role',
      requestedTitle: title,
      title: result.title,
      pageId: result.pageid,
      revisionId: result.revid,
      displayTitle: result.displaytitle,
      sourceUrl,
      fetchedAt: new Date().toISOString(),
      sourceIndexes: [],
      html,
      text: extractText(html),
      wikitext: result.wikitext ?? '',
      images: extractImages(html),
      imageFiles: result.images ?? [],
      links: result.links ?? [],
      externalLinks: result.externallinks ?? [],
      sections,
      categories: result.categories ?? [],
      properties: result.properties ?? [],
    }
  }
}
