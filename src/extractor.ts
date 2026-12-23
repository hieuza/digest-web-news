import fs from 'fs';
import path from 'path';
import os from 'os';
import { WebPageContent } from './page_content';
import {
  extractPageScript,
  BrowserExtractionResult,
  ExtractionStatus,
} from './extract_script';

const GOTO_TIMEOUT_MS = 30_000;
const LOAD_RACE_TIMEOUT_MS = 6_000;
const HARD_PAGE_TIMEOUT_MS = 45_000;
const SETTLE_POLL_MS = 350;
const SETTLE_CAP_NORMAL_MS = 3_500;
const SETTLE_CAP_SPARSE_MS = 7_000;
const HN_COMMENT_BUDGET_CHARS = 24_000;

const BLOCKED_RESOURCE_TYPES = new Set(['image', 'media', 'font']);
const NON_HTML_PREFIXES = ['image/', 'video/', 'audio/'];
const NON_HTML_EXACT = new Set([
  'application/pdf',
  'application/zip',
  'application/gzip',
  'application/octet-stream',
  'application/x-tar',
]);

type DistilOptions = { extractTextOnly: boolean };

let cachedReadabilitySource: string | null = null;

export function getReadabilitySource(): string {
  if (cachedReadabilitySource === null) {
    const readabilityPath = require.resolve('@mozilla/readability/Readability.js');
    cachedReadabilitySource = fs.readFileSync(readabilityPath, 'utf8');
  }
  return cachedReadabilitySource;
}

function escapeHtmlText(str: string): string {
  return (str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#x27;|&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function htmlFragmentToText(html: string): string {
  if (!html) return '';
  const withStructure = html
    .replace(/<pre><code>([\s\S]*?)<\/code><\/pre>/gi, '\n```\n$1\n```\n')
    .replace(/<p\s*\/?>/gi, '\n\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<a\s+[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href, label) => {
      const cleanLabel = label.replace(/<[^>]+>/g, '').trim();
      return cleanLabel && cleanLabel !== href ? `${cleanLabel} (${href})` : href;
    })
    .replace(/<[^>]+>/g, '');
  return decodeHtmlEntities(withStructure)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function extractHnItemId(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.hostname.toLowerCase() === 'news.ycombinator.com' && u.pathname === '/item') {
      const id = u.searchParams.get('id');
      return id && /^\d+$/.test(id) ? id : null;
    }
  } catch {}
  return null;
}

export async function fetchHnItemViaAlgolia(
  itemId: string,
  extractTextOnly: boolean
): Promise<WebPageContent | null> {
  try {
    const resp = await fetch(`https://hn.algolia.com/api/v1/items/${itemId}`, {
      signal: AbortSignal.timeout(10_000),
    });
    if (!resp.ok) return null;
    const data: any = await resp.json();
    if (!data || typeof data !== 'object') return null;

    const title = typeof data.title === 'string' ? data.title.trim() : '';
    const textParts: string[] = [];
    const htmlParts: string[] = [];
    let totalLen = 0;
    let capped = false;

    if (typeof data.text === 'string' && data.text.trim()) {
      const opText = htmlFragmentToText(data.text);
      if (opText) {
        textParts.push(opText);
        htmlParts.push(`<div class="hn-op"><p>${escapeHtmlText(opText).replace(/\n\n+/g, '</p><p>').replace(/\n/g, '<br/>')}</p></div>`);
        totalLen += opText.length;
      }
    }

    // Breadth-first traversal of Algolia's comment tree so top-level comments come first.
    const queue: any[] = Array.isArray(data.children) ? [...data.children] : [];
    while (queue.length > 0) {
      const child = queue.shift();
      if (!child || typeof child !== 'object') continue;
      if (typeof child.text === 'string' && child.text.trim()) {
        const clean = htmlFragmentToText(child.text);
        if (clean) {
          const author = typeof child.author === 'string' && child.author ? child.author : 'anon';
          const entry = `[${author}] ${clean}`;
          if (totalLen + entry.length > HN_COMMENT_BUDGET_CHARS && textParts.length > 0) {
            capped = true;
            break;
          }
          textParts.push(entry);
          htmlParts.push(
            `<div class="hn-comment"><strong>${escapeHtmlText(author)}</strong>: ${escapeHtmlText(clean).replace(/\n/g, '<br/>')}</div>`
          );
          totalLen += entry.length;
        }
      }
      if (Array.isArray(child.children) && child.children.length > 0) {
        for (const sub of child.children) {
          queue.push(sub);
        }
      }
    }

    if (textParts.length === 0) return null;

    const text = textParts.join('\n\n');
    const html = htmlParts.join('\n');
    const content = extractTextOnly ? text : html;
    const distilled = {
      '1': title,
      '2': { '1': content },
      extractor: 'hn-api',
      status: 'ok' as ExtractionStatus,
      http_status: 200,
      content_type: 'application/json',
      visible_chars: text.length,
      baseline_chars: text.length,
      recall: 1,
      truncated: capped,
      flags: capped ? ['comment_budget_capped'] : [],
      html,
    };
    return WebPageContent.fromDistillationResult(distilled);
  } catch {
    return null;
  }
}

function classifyContentType(rawContentType: string): 'html' | 'plain' | 'non_html' {
  const ct = (rawContentType || '').split(';')[0].trim().toLowerCase();
  if (!ct) return 'html';
  if (ct === 'text/plain' || ct === 'text/markdown') return 'plain';
  if (NON_HTML_EXACT.has(ct) || NON_HTML_PREFIXES.some((p) => ct.startsWith(p))) {
    return 'non_html';
  }
  return 'html';
}

function makeStatusResult(
  status: ExtractionStatus,
  httpStatus: number | null,
  contentType: string,
  extractor: string,
  flags: string[] = []
): WebPageContent {
  return WebPageContent.fromDistillationResult({
    '1': '',
    '2': { '1': '' },
    extractor,
    status,
    http_status: httpStatus,
    content_type: contentType,
    visible_chars: 0,
    baseline_chars: 0,
    recall: null,
    truncated: false,
    flags,
  });
}

async function waitForDomSettle(page: any): Promise<void> {
  if (typeof page.evaluate !== 'function') return;

  // Race window load up to LOAD_RACE_TIMEOUT_MS so slow trackers cannot stall extraction.
  try {
    await Promise.race([
      page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            if (document.readyState === 'complete') {
              resolve();
              return;
            }
            window.addEventListener('load', () => resolve(), { once: true });
          })
      ),
      new Promise<void>((resolve) => setTimeout(resolve, LOAD_RACE_TIMEOUT_MS)),
    ]);
  } catch {}

  const startedAt = Date.now();
  let prevTextLen = -1;
  let prevNodeCount = -1;
  let stablePolls = 0;

  while (true) {
    let snap: { textLen: number; nodeCount: number };
    try {
      snap = await page.evaluate(() => ({
        textLen: ((document.body && document.body.innerText) || '').trim().length,
        nodeCount: document.querySelectorAll('*').length,
      }));
    } catch {
      return;
    }

    const elapsed = Date.now() - startedAt;
    const cap = snap.textLen < 500 ? SETTLE_CAP_SPARSE_MS : SETTLE_CAP_NORMAL_MS;

    if (snap.textLen === prevTextLen && snap.nodeCount === prevNodeCount) {
      stablePolls++;
    } else {
      stablePolls = 0;
      prevTextLen = snap.textLen;
      prevNodeCount = snap.nodeCount;
    }

    if ((stablePolls >= 2 && elapsed >= 700) || elapsed >= cap) {
      return;
    }
    await new Promise((r) => setTimeout(r, SETTLE_POLL_MS));
  }
}

async function withHardTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export class Distiller {
  private static distiller: Distiller;

  private constructor(
    private browser: any,
    private customScript: string | null,
    private extractTextOnly: boolean
  ) {}

  static async launchBrowser(): Promise<any> {
    const candidatePaths = [
      process.env.PUPPETEER_EXECUTABLE_PATH,
      process.env.CHROME_BIN,
      '/usr/bin/chromium-browser',
      '/usr/bin/chromium',
      path.join(
        os.homedir(),
        '.cache',
        'ms-playwright',
        'chromium-1243',
        'chrome-linux-arm64',
        'chrome'
      ),
    ].filter((p): p is string => Boolean(p && fs.existsSync(p)));

    const executablePath = candidatePaths[0];
    const localLibs = path.join(os.homedir(), '.local', 'lib', 'chrome-libs');
    const customEnv = fs.existsSync(localLibs)
      ? {
          ...process.env,
          LD_LIBRARY_PATH: `${localLibs}:${process.env.LD_LIBRARY_PATH || ''}`,
        }
      : process.env;

    const launchArgs = [
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--no-sandbox',
      '--disable-setuid-sandbox',
    ];

    if (executablePath) {
      const puppeteer = await import('puppeteer-core');
      return await puppeteer.launch({
        headless: true,
        executablePath,
        timeout: 60000,
        env: customEnv,
        args: launchArgs,
      });
    }

    const puppeteer = await import('puppeteer');
    return await puppeteer.launch({
      headless: true,
      env: customEnv,
      args: launchArgs,
    });
  }

  static fromBrowser(
    browser: any,
    extractTextOnly: boolean = false,
    script?: string
  ): Distiller {
    return new Distiller(browser, script ?? null, extractTextOnly);
  }

  static async create(
    options: DistilOptions = { extractTextOnly: false }
  ): Promise<Distiller> {
    if (!Distiller.distiller) {
      const browser = await this.launchBrowser();
      Distiller.distiller = new Distiller(
        browser,
        null,
        options.extractTextOnly
      );
    }

    return Distiller.distiller;
  }

  static async perform(
    options: DistilOptions,
    task: (distiller: Distiller) => Promise<void>
  ): Promise<void> {
    const distiller = await this.create(options);
    try {
      await task(distiller);
    } finally {
      await distiller.closeBrowser();
    }
  }

  async distilPage(url: string): Promise<WebPageContent> {
    // Fast-path HN items via Algolia API (falls back to browser DOM adapter on failure).
    if (!this.customScript) {
      const hnId = extractHnItemId(url);
      if (hnId) {
        const hnResult = await fetchHnItemViaAlgolia(hnId, this.extractTextOnly);
        if (hnResult) return hnResult;
      }
    }

    const page = await this.browser.newPage();
    try {
      return await withHardTimeout(
        this.extractInPage(page, url),
        HARD_PAGE_TIMEOUT_MS,
        `Distilling ${url}`
      );
    } finally {
      try {
        await page.close();
      } catch {}
    }
  }

  private async extractInPage(page: any, url: string): Promise<WebPageContent> {
    if (typeof page.setViewport === 'function') {
      await page.setViewport({ width: 1366, height: 900 });
    }
    if (typeof page.setRequestInterception === 'function' && typeof page.on === 'function') {
      await page.setRequestInterception(true);
      page.on('request', (req: any) => {
        try {
          if (BLOCKED_RESOURCE_TYPES.has(req.resourceType())) {
            req.abort().catch(() => {});
          } else {
            req.continue().catch(() => {});
          }
        } catch {}
      });
    }

    const resp = await page.goto(url, {
      waitUntil: 'domcontentloaded',
      timeout: GOTO_TIMEOUT_MS,
    });

    const httpStatus: number | null =
      resp && typeof resp.status === 'function' ? resp.status() : null;
    const rawHeaders: Record<string, string> =
      resp && typeof resp.headers === 'function' ? resp.headers() : {};
    const rawContentType: string = String(rawHeaders['content-type'] || '');

    if (httpStatus !== null && httpStatus >= 400) {
      const isCfBlocked =
        httpStatus === 503 &&
        Boolean(rawHeaders['cf-mitigated'] || rawHeaders['cf-chl-bypass']);
      const status: ExtractionStatus =
        httpStatus === 401 || httpStatus === 403 || httpStatus === 429 || isCfBlocked
          ? 'blocked'
          : 'http_error';
      return makeStatusResult(status, httpStatus, rawContentType, 'http-response', [
        `http_${httpStatus}`,
      ]);
    }

    const ctKind = classifyContentType(rawContentType);
    if (ctKind === 'non_html') {
      return makeStatusResult('non_html', httpStatus, rawContentType, 'content-type', [
        'non_html_content_type',
      ]);
    }

    if (ctKind === 'plain') {
      const rawText: string = await page.evaluate(
        () => ((document.body && document.body.innerText) || '').trim()
      );
      return WebPageContent.fromDistillationResult({
        '1': path.basename(new URL(url).pathname) || url,
        '2': { '1': rawText },
        extractor: 'plain-text',
        status: rawText ? 'ok' : 'empty',
        http_status: httpStatus,
        content_type: rawContentType,
        visible_chars: rawText.length,
        baseline_chars: rawText.length,
        recall: 1,
        truncated: false,
        flags: [],
      });
    }

    // Legacy custom script path (e.g., benchmarking DOM Distiller or unit test mocks).
    if (this.customScript) {
      await page.evaluate(this.customScript);
      const result: any = await page.evaluate(
        (extractTextOnly: boolean, targetUrl: string) => {
          const options = { 1: extractTextOnly, 2: 0, 3: targetUrl };
          return (window as any).org.chromium.distiller.DomDistiller.applyWithOptions(options);
        },
        this.extractTextOnly,
        url
      );
      return WebPageContent.fromDistillationResult(result);
    }

    // Only run SPA settling on real Puppeteer pages (skip on lightweight mock pages without setViewport).
    if (typeof page.setViewport === 'function') {
      await waitForDomSettle(page);
    }

    const evaluateExtraction = async (): Promise<BrowserExtractionResult> => {
      // Run extraction in Puppeteer's isolated world when available so page JS cannot tamper with globals.
      const mainFrame = typeof page.mainFrame === 'function' ? page.mainFrame() : null;
      const evalTarget =
        mainFrame && typeof mainFrame.isolatedRealm === 'function'
          ? mainFrame.isolatedRealm()
          : page;

      await evalTarget.evaluate(getReadabilitySource());
      await evalTarget.evaluate(extractPageScript);
      return await evalTarget.evaluate(
        (extractTextOnly: boolean, targetUrl: string) => {
          return (window as any).__digestExtractPage({
            extractTextOnly,
            url: targetUrl,
          });
        },
        this.extractTextOnly,
        url
      );
    };

    let extracted: BrowserExtractionResult;
    try {
      extracted = await evaluateExtraction();
    } catch (err: any) {
      // Retry once if a late client-side JS redirect destroyed the execution context mid-evaluation.
      if (/Execution context was destroyed/i.test(String(err?.message || err))) {
        if (typeof page.setViewport === 'function') {
          await waitForDomSettle(page);
        }
        extracted = await evaluateExtraction();
      } else {
        throw err;
      }
    }

    const content = this.extractTextOnly
      ? extracted?.text || ''
      : extracted?.html || extracted?.text || '';

    const distilled = {
      '1': extracted?.title || '',
      '2': { '1': content },
      extractor: extracted?.extractor || 'unknown',
      status: (extracted?.status || (content ? 'ok' : 'empty')) as ExtractionStatus,
      http_status: httpStatus,
      content_type: rawContentType,
      visible_chars: extracted?.visible_chars ?? 0,
      baseline_chars: extracted?.baseline_chars ?? 0,
      recall: extracted?.recall ?? null,
      prose_coverage: extracted?.prose_coverage ?? null,
      truncated: false,
      flags: extracted?.flags || [],
      drop_stats: extracted?.drop_stats || {},
      html: extracted?.html ? extracted.html.slice(0, 120_000) : '',
    };

    return WebPageContent.fromDistillationResult(distilled);
  }

  async closeBrowser(): Promise<void> {
    if (this.browser) {
      await this.browser.close();
    }
    Distiller.distiller = undefined as any;
  }
}
