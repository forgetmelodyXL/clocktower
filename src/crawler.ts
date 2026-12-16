import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import * as cheerio from 'cheerio'

const BASE_URL = 'https://clocktower-wiki.gstonegames.com'
const API_URL = `${BASE_URL}/api.php`
const REQUEST_INTERVAL = 120
const REQUEST_TIMEOUT = 30_000
const MAX_ATTEMPTS = 3

export const RULE_PAGES = [
  '规则概要',
  '重要细节',
  '术语汇总',
  '给说书人的建议',
  '规则解释',
  '相克规则',
  '哪些是“可以但不建议”',
  '夜晚行动顺序一览',
  '钟楼谜团隐性规则汇总',
  '规则调整提前公示',
] as const

export type PageKind = 'rule' | 'index' | 'role' | 'script'

interface ParseLink {
  ns: number
  title: string
  exists?: boolean
}

interface WikiSection {
  line: string
  level?: string
  index?: string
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
  links?: ParseLink[]
  externallinks?: string[]
  sections?: WikiSection[]
  categories?: unknown[]
  properties?: unknown[]
}

interface ParseResponse {
  parse?: ParseResult
  error?: {
    code: string
    info: string
  }
}

export interface WikiImage {
  url: string
  alt: string
  localPath?: string
}

export interface WikiPage {
  kind: PageKind
  requestedTitle: string
  title: string
  pageId: number
  revisionId?: number
  displayTitle?: string
  sourceUrl: string
  fetchedAt: string
  sourceIndexes: string[]
  html: string
  text: string
  wikitext: string
  images: WikiImage[]
  imageFiles: string[]
  links: ParseLink[]
  externalLinks: string[]
  sections: WikiSection[]
  categories: unknown[]
  properties: unknown[]
}

interface PageSummary {
  title: string
  requestedTitle: string
  sourceUrl: string
  revisionId?: number
  path: string
  sourceIndexes?: string[]
  roleTitles?: string[]
}

interface CatalogFile {
  rules?: PageSummary[]
  indexes?: PageSummary[]
  roles?: PageSummary[]
}

interface SearchCache {
  query: string
  fetchedAt: string
  titles: string[]
}

export interface PageResult {
  page: WikiPage
  offline: boolean
}

export type LookupResult =
  | { status: 'ok'; result: PageResult }
  | { status: 'candidates'; titles: string[] }
  | { status: 'not-found' }

export interface WikiOptions {
  outputDir: string
  pageCacheHours: number
  indexCacheHours: number
  logger?: (message: string) => void
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
let lastRequestAt = 0

export async function request(url: string): Promise<Response> {
  let lastError: Error | undefined
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const wait = lastRequestAt + REQUEST_INTERVAL - Date.now()
    if (wait > 0) await sleep(wait)
    lastRequestAt = Date.now()
    try {
      const response = await fetch(url, {
        headers: { 'user-agent': 'KoishiClocktower/0.2' },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT),
      })
      if (response.ok) return response
      const error = new Error(`HTTP ${response.status} ${response.statusText}`)
      if (response.status < 500 && response.status !== 429) throw error
      lastError = error
    } catch (error) {
      if (error instanceof Error && /^HTTP 4\d\d/.test(error.message) && !error.message.startsWith('HTTP 429')) {
        throw error
      }
      lastError = error instanceof Error ? error : new Error(String(error))
    }
    if (attempt < MAX_ATTEMPTS) await sleep(attempt * 1000)
  }
  throw lastError ?? new Error('请求失败')
}

function pageUrl(title: string) {
  return `${BASE_URL}/index.php?title=${encodeURIComponent(title)}`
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
  const response = await request(`${API_URL}?${params}`)
  const data = await response.json() as ParseResponse
  if (data.error) throw new Error(`${title}：${data.error.code} ${data.error.info}`)
  if (!data.parse) throw new Error(`${title}：接口未返回正文`)
  return data.parse
}

function absoluteUrl(value: string, base: string) {
  try {
    return new URL(value, base).href
  } catch {
    return value
  }
}

export function normalizeHtml(html: string, base: string) {
  const $ = cheerio.load(html)
  $('[href]').each((_, element) => {
    const href = $(element).attr('href')
    if (href) $(element).attr('href', absoluteUrl(href, base))
  })
  $('[src]').each((_, element) => {
    const src = $(element).attr('src')
    if (src) $(element).attr('src', absoluteUrl(src, base))
  })
  $('[srcset]').each((_, element) => {
    const srcset = $(element).attr('srcset')
    if (!srcset) return
    const normalized = srcset.split(',').map(part => {
      const [url, ...descriptor] = part.trim().split(/\s+/)
      return [absoluteUrl(url, base), ...descriptor].join(' ')
    }).join(', ')
    $(element).attr('srcset', normalized)
  })
  return $.root().html() ?? html
}

export function extractText(html: string) {
  const $ = cheerio.load(html)
  $('script, style, .mw-editsection, #toc').remove()
  $('br').replaceWith('\n')
  $('td, th').each((_, element) => {
    $(element).append('\t')
  })
  $('h1, h2, h3, h4, h5, h6, p, li, pre, tr, blockquote, .gallerybox').each((_, element) => {
    $(element).append('\n')
  })
  return $.root().text()
    .replace(/\r/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function extractImages(html: string): WikiImage[] {
  const $ = cheerio.load(html)
  const seen = new Set<string>()
  const images: WikiImage[] = []
  $('img[src]').each((_, element) => {
    const url = $(element).attr('src')
    if (!url || url.startsWith('data:') || seen.has(url)) return
    seen.add(url)
    images.push({ url, alt: $(element).attr('alt') ?? '' })
  })
  return images
}

function isRolePage(page: WikiPage) {
  return page.sections.some(section => section.line === '角色能力')
}

export function fileStem(title: string) {
  const safeTitle = title.replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').replace(/[. ]+$/g, '')
  const hash = createHash('sha1').update(title).digest('hex').slice(0, 8)
  return `${safeTitle || 'page'}-${hash}`
}

export function normalizeTitle(title: string) {
  return title.trim().replace(/\s+/g, '').toLocaleLowerCase()
}

export function rankTitles(titles: string[], query: string) {
  const normalizedQuery = normalizeTitle(query)
  const candidates = [...new Map(titles.map(title => [normalizeTitle(title), title])).values()]
  const exact = candidates.filter(title => normalizeTitle(title) === normalizedQuery)
  if (exact.length) return exact
  const ranked = candidates.flatMap(title => {
    const normalized = normalizeTitle(title)
    if (normalized.startsWith(normalizedQuery)) return [{ title, score: 1 }]
    if (normalized.includes(normalizedQuery)) return [{ title, score: 2 }]
    return []
  })
  if (!ranked.length) return []
  const bestScore = Math.min(...ranked.map(item => item.score))
  return ranked.filter(item => item.score === bestScore).map(item => item.title)
}

export async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T
  } catch {
    return null
  }
}

async function readPage(path: string) {
  const page = await readJson<WikiPage>(path)
  if (!page || typeof page.title !== 'string' || typeof page.text !== 'string' || !Array.isArray(page.sections)) return null
  return page
}

export async function writeJson(path: string, value: unknown) {
  await mkdir(dirname(path), { recursive: true })
  const temporaryPath = `${path}.tmp`
  await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await rename(temporaryPath, path)
}

export function isFresh(fetchedAt: string, maxAge: number) {
  const timestamp = Date.parse(fetchedAt)
  return Number.isFinite(timestamp) && Date.now() - timestamp <= maxAge
}

async function crawlPage(title: string, kind: PageKind, sourceIndexes: string[] = []): Promise<WikiPage> {
  const result = await fetchParse(title)
  const sourceUrl = pageUrl(result.title)
  const html = normalizeHtml(result.text, sourceUrl)
  return {
    kind,
    requestedTitle: title,
    title: result.title,
    pageId: result.pageid,
    revisionId: result.revid,
    displayTitle: result.displaytitle,
    sourceUrl,
    fetchedAt: new Date().toISOString(),
    sourceIndexes,
    html,
    text: extractText(html),
    wikitext: result.wikitext ?? '',
    images: extractImages(html),
    imageFiles: result.images ?? [],
    links: result.links ?? [],
    externalLinks: result.externallinks ?? [],
    sections: result.sections ?? [],
    categories: result.categories ?? [],
    properties: result.properties ?? [],
  }
}

export class ClocktowerWiki {
  private catalogs: Record<PageKind, Map<string, PageSummary>> = {
    rule: new Map(),
    index: new Map(),
    role: new Map(),
    script: new Map(),
  }
  private cacheCatalogs: Record<PageKind, Map<string, PageSummary>> = {
    rule: new Map(),
    index: new Map(),
    role: new Map(),
    script: new Map(),
  }
  private catalogTask?: Promise<void>
  private saveQueue: Promise<void> = Promise.resolve()
  private pending = new Map<string, Promise<PageResult>>()
  private logger: (message: string) => void

  constructor(private options: WikiOptions) {
    this.logger = options.logger ?? (() => {})
  }

  private cachePath(title: string, kind: PageKind) {
    return join(this.options.outputDir, 'cache/pages', kind, `${fileStem(title)}.json`)
  }

  private addSummary(catalog: Map<string, PageSummary>, summary: PageSummary) {
    catalog.set(normalizeTitle(summary.requestedTitle), summary)
  }

  private async ensureCatalog() {
    if (!this.catalogTask) this.catalogTask = this.loadCatalog()
    await this.catalogTask
  }

  private async loadCatalog() {
    const manifest = await readJson<CatalogFile>(join(this.options.outputDir, 'manifest.json'))
    const cacheManifest = await readJson<CatalogFile>(join(this.options.outputDir, 'cache/catalog.json'))
    for (const kind of ['rule', 'index', 'role'] as const) {
      const key = kind === 'rule' ? 'rules' : kind === 'index' ? 'indexes' : 'roles'
      for (const summary of manifest?.[key] ?? []) this.addSummary(this.catalogs[kind], summary)
      for (const summary of cacheManifest?.[key] ?? []) {
        this.addSummary(this.catalogs[kind], summary)
        this.addSummary(this.cacheCatalogs[kind], summary)
      }
    }
  }

  private findSummary(title: string, kind: PageKind) {
    const normalized = normalizeTitle(title)
    return [...this.catalogs[kind].values()].find(summary =>
      normalizeTitle(summary.requestedTitle) === normalized || normalizeTitle(summary.title) === normalized,
    )
  }

  private async savePage(page: WikiPage, path: string) {
    const relativePath = path.slice(this.options.outputDir.length + 1).replace(/\\/g, '/')
    const summary: PageSummary = {
      title: page.title,
      requestedTitle: page.requestedTitle,
      sourceUrl: page.sourceUrl,
      revisionId: page.revisionId,
      path: relativePath,
      sourceIndexes: page.sourceIndexes,
    }
    this.addSummary(this.catalogs[page.kind], summary)
    this.addSummary(this.cacheCatalogs[page.kind], summary)
    this.saveQueue = this.saveQueue.catch(() => {}).then(async () => {
      await writeJson(join(this.options.outputDir, 'cache/catalog.json'), {
        schemaVersion: 2,
        fetchedAt: new Date().toISOString(),
        rules: [...this.cacheCatalogs.rule.values()],
        indexes: [...this.cacheCatalogs.index.values()],
        roles: [...this.cacheCatalogs.role.values()],
      })
    })
    await this.saveQueue
  }

  async getPage(title: string, kind: PageKind, refresh = false): Promise<PageResult> {
    await this.ensureCatalog()
    const cachePath = this.cachePath(title, kind)
    const cached = await readPage(cachePath)
    const summary = this.findSummary(title, kind)
    const snapshot = summary && join(this.options.outputDir, summary.path) !== cachePath
      ? await readPage(join(this.options.outputDir, summary.path))
      : null
    const local = [cached, snapshot].filter((page): page is WikiPage => !!page)
      .sort((a, b) => Date.parse(b.fetchedAt) - Date.parse(a.fetchedAt))[0]
    const maxAge = (kind === 'index' ? this.options.indexCacheHours : this.options.pageCacheHours) * 3_600_000
    if (!refresh && local && isFresh(local.fetchedAt, maxAge)) return { page: local, offline: false }

    const key = `${kind}:${normalizeTitle(title)}`
    const pending = this.pending.get(key)
    if (pending) return pending
    const task = (async () => {
      try {
        const page = await crawlPage(title, kind, local?.sourceIndexes ?? [])
        try {
          await writeJson(cachePath, page)
          await this.savePage(page, cachePath)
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

  private async search(query: string, refresh = false) {
    const normalized = normalizeTitle(query)
    const path = join(this.options.outputDir, 'cache/search', `${fileStem(normalized)}.json`)
    const cached = await readJson<SearchCache>(path)
    const maxAge = this.options.indexCacheHours * 3_600_000
    if (!refresh && cached && isFresh(cached.fetchedAt, maxAge)) return cached.titles
    try {
      const params = new URLSearchParams({
        action: 'opensearch',
        search: query,
        limit: '10',
        namespace: '0',
        redirects: 'resolve',
        format: 'json',
        formatversion: '2',
      })
      const response = await request(`${API_URL}?${params}`)
      const data = await response.json() as [string, string[], string[], string[]]
      if (!Array.isArray(data[1])) throw new Error('搜索接口返回格式不正确')
      const titles = data[1]
      try {
        await writeJson(path, { query, fetchedAt: new Date().toISOString(), titles } satisfies SearchCache)
      } catch (error) {
        this.logger(`缓存搜索“${query}”失败：${error instanceof Error ? error.message : String(error)}`)
      }
      return titles
    } catch (error) {
      if (cached) return cached.titles
      throw error
    }
  }

  async findRole(query: string, refresh = false): Promise<LookupResult> {
    await this.ensureCatalog()
    const summaries = [...this.catalogs.role.values()]
    const exact = summaries.find(summary =>
      normalizeTitle(summary.requestedTitle) === normalizeTitle(query) || normalizeTitle(summary.title) === normalizeTitle(query),
    )
    const localTitles = exact
      ? [exact.requestedTitle]
      : rankTitles(summaries.map(summary => summary.title), query)
    if (localTitles.length === 1) {
      return { status: 'ok', result: await this.getPage(localTitles[0], 'role', refresh) }
    }
    if (localTitles.length > 1) return { status: 'candidates', titles: localTitles.slice(0, 10) }

    const remoteTitles = await this.search(query, refresh)
    if (!remoteTitles.length) return { status: 'not-found' }
    const exactRemote = remoteTitles.find(title => normalizeTitle(title) === normalizeTitle(query))
    const ranked = exactRemote ? [exactRemote] : rankTitles(remoteTitles, query)
    const candidates = ranked.length ? ranked : remoteTitles
    if (candidates.length > 1) return { status: 'candidates', titles: candidates.slice(0, 10) }
    const result = await this.getPage(candidates[0], 'role', refresh)
    if (!isRolePage(result.page)) return { status: 'not-found' }
    return { status: 'ok', result }
  }

  async findRule(query: string, refresh = false): Promise<LookupResult> {
    const titles = rankTitles([...RULE_PAGES], query)
    if (!titles.length) return { status: 'not-found' }
    if (titles.length > 1) return { status: 'candidates', titles }
    return { status: 'ok', result: await this.getPage(titles[0], 'rule', refresh) }
  }
}
