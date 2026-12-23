import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Distiller, getReadabilitySource } from '../extractor';
import { extractPageScript, BrowserExtractionResult } from '../extract_script';

describe('extract_script.ts: live Chromium extraction scenarios', () => {
  let browser: any;
  const readabilitySrc = getReadabilitySource();

  before(async () => {
    browser = await Distiller.launchBrowser();
  });

  after(async () => {
    if (browser) {
      await browser.close();
    }
  });

  async function runExtract(html: string, url = 'https://example.com/post'): Promise<BrowserExtractionResult> {
    const page = await browser.newPage();
    try {
      await page.setViewport({ width: 1366, height: 900 });
      await page.setContent(html, { waitUntil: 'domcontentloaded' });
      await page.evaluate(readabilitySrc);
      await page.evaluate(extractPageScript);
      return await page.evaluate((u: string) => {
        return (window as any).__digestExtractPage({ extractTextOnly: true, url: u });
      }, url);
    } finally {
      await page.close();
    }
  }

  test('prunes hidden closed <details> archive bloat while preserving visible report', async () => {
    const hiddenArchive = Array.from(
      { length: 200 },
      (_, i) => `<p>Archived benchmark row ${i} with historical numbers 10.0 to 20.0 FPS across kernels.</p>`
    ).join('');
    const html = `<!doctype html><html><head><title>Cyberpunk Performance</title></head><body>
      <main>
        <h1>Cyberpunk 2077 Linux Performance</h1>
        <p>At 2560x1600 High, Linux reached 101.0% of the native macOS frame rate on M5 Max.</p>
        <p>Every warm run completed with zero GPU faults and stable frame pacing across all test scenes.</p>
        <p>Detailed shader compilation measurements confirm the driver overhead dropped significantly this month.</p>
        <p>Power draw remained steady under sustained AC load with default fan curves enabled on the laptop.</p>
        <p>Users can reproduce these results using the benchmark harness linked in the repository notes below.</p>
        <p>Additional frame-time percentiles show p99 staying well below the 16ms target for smooth gameplay.</p>
        <p>Testing across three independent kernels confirmed that GPU completion dependencies reduced host stalls.</p>
        <p>Overall, Linux gaming performance on Apple Silicon has reached feature parity with native Metal rendering.</p>
        <p>Future work focuses on ray tracing pipelines and reducing first-launch pipeline cache warm-up latency.</p>
        <p>Community contributors verified identical gains across desktop and mobile workstation configurations.</p>
        <p>All raw frame-time logs are archived in the expandable disclosure panel below for reference only.</p>
        <p>Consult the methodology section for exact driver commits, Wine builds, and thermal limits used.</p>
        <p>This summary concludes the primary performance report for the December twenty twenty-six release.</p>
        <details><summary>Full Archive</summary><article>${hiddenArchive}</article></details>
      </main>
    </body></html>`;

    const res = await runExtract(html);
    assert.equal(res.status, 'ok');
    assert.ok(res.text.includes('Linux reached 101.0%'));
    assert.ok(!res.text.includes('Archived benchmark row 50'));
    assert.ok(res.text.length < 4000);
  });

  test('strips cookie modal overlay and extracts short card page without gluing words', async () => {
    const html = `<!doctype html><html><head><title>Campaign | Example</title></head><body>
      <main>
        <section>
          <h1><span style="display:block">They pirated</span><span style="display:block">the books.</span></h1>
          <p>Investigators found millions of pirated copies in the training archive.</p>
        </section>
        <section>
          <h2><span style="display:block">They built on</span><span style="display:block">open source.</span></h2>
          <p>Modern machine learning toolchains rely heavily on community libraries.</p>
        </section>
      </main>
      <div role="dialog" aria-modal="true" style="position:fixed;bottom:0;left:0">
        <h3>Privacy</h3>
        <p>Allow Google Analytics to count page views? Google receives your IP and browser details.</p>
        <button>No thanks</button><button>Allow</button>
      </div>
    </body></html>`;

    const res = await runExtract(html);
    assert.equal(res.status, 'ok');
    assert.equal(res.extractor, 'short-page');
    assert.ok(res.text.includes('They pirated'));
    assert.ok(!res.text.includes('They piratedthe books'));
    assert.ok(res.text.includes('millions of pirated copies'));
    assert.ok(!res.text.includes('Allow Google Analytics'));
  });

  test('preserves all bare <p> and <pre> blocks directly under <body> via recall guard', async () => {
    const paragraphs = Array.from(
      { length: 25 },
      (_, i) =>
        `<p>Paragraph ${i}: Investigating the macOS install -C HFS compression bug requires inspecting decmpfs xattrs and resource forks carefully.</p>` +
        (i % 5 === 0 ? `<pre><code>int check_block_${i}(int fd) {\n  return fstat(fd, &st);\n}</code></pre>` : '')
    ).join('\n');
    const html = `<!doctype html><html><head><title>A 17 year old macOS bug</title></head><body>
      <header><nav><a href="/">Home</a> <a href="/tags">Tags</a> <a href="/archive">Archive</a></nav></header>
      <h1>A 17 year old macOS bug</h1>
      ${paragraphs}
      <footer><p>Copyright 2026 Example Blog</p></footer>
    </body></html>`;

    const res = await runExtract(html);
    assert.equal(res.status, 'ok');
    assert.ok(res.text.includes('Paragraph 0:'));
    assert.ok(res.text.includes('Paragraph 24:'));
    assert.ok(res.text.includes('```'));
    assert.ok(res.text.includes('int check_block_20'));
    assert.ok(!res.text.includes('Copyright 2026 Example Blog'));
  });

  test('strips mid-article newsletter widget and keeps full article body', async () => {
    const p1 = 'Seagate has sold out its production volume for next year across enterprise and consumer HDD lines. '.repeat(8);
    const p2 = 'Speaking at the conference, executives confirmed margins surged from 20 percent to 60 percent amid ongoing shortages. '.repeat(8);
    const p3 = 'Analysts expect supply constraints to persist through 2027 as hyperscalers expand cold storage clusters. '.repeat(8);
    const html = `<!doctype html><html><head><title>Seagate HDD Supply | NewsSite</title></head><body>
      <nav><a href="/">Home</a><a href="/news">News</a></nav>
      <div id="article-body">
        <h1>Seagate sells out next year HDD supply</h1>
        <p>${p1}</p>
        <div class="newsletter-signup-box">
          <h3>Get our daily newsletter</h3>
          <form><input type="email" placeholder="you@example.com"><button>Subscribe</button></form>
        </div>
        <p>(Image credit: Example News)</p>
        <p>${p2}</p>
        <p>${p3}</p>
      </div>
      <footer><a href="/terms">Terms</a><a href="/privacy">Privacy</a></footer>
    </body></html>`;

    const res = await runExtract(html);
    assert.equal(res.status, 'ok');
    assert.ok(res.text.includes('Seagate has sold out'));
    assert.ok(res.text.includes('margins surged from 20 percent to 60 percent'));
    assert.ok(res.text.includes('hyperscalers expand cold storage clusters'));
    assert.ok(!res.text.includes('Get our daily newsletter'));
    assert.ok(!res.text.includes('Image credit:'));
  });

  test('preserves visible children inside display:contents wrappers and opacity:0 scroll-reveal elements', async () => {
    const html = `<!doctype html><html><head><title>Modern CSS Layout</title></head><body>
      <main>
        <div style="display:contents">
          <p>First visible paragraph inside a display contents wrapper that generates no CSS box itself.</p>
          <p style="opacity:0">Second paragraph revealed on scroll using opacity zero animation libraries like AOS.</p>
        </div>
      </main>
    </body></html>`;

    const res = await runExtract(html);
    assert.equal(res.status, 'ok');
    assert.ok(res.text.includes('display contents wrapper'));
    assert.ok(res.text.includes('opacity zero animation'));
  });

  test('detects Cloudflare security verification challenge as blocked', async () => {
    const html = `<!doctype html><html><head><title>Just a moment...</title></head><body>
      <div id="challenge-running">
        <h1>example.com</h1>
        <p>Performing security verification. This website uses a security service to protect against malicious bots.</p>
        <p>Ray ID: 8f12a34bc56d7890</p>
      </div>
    </body></html>`;

    const res = await runExtract(html);
    assert.equal(res.status, 'blocked');
    assert.equal(res.text, '');
  });

  test('renders tables, lists, and blockquotes cleanly', async () => {
    const html = `<!doctype html><html><head><title>Structured Content</title></head><body>
      <article>
        <h1>Structured Content <a class="anchor" href="#top">#</a></h1>
        <p>Introduction paragraph explaining the table and list below<sup>1</sup>, with inline footnote.</p>
        <ul><div><li>First wrapped item</li><li>Second wrapped item</li></div></ul>
        <blockquote><p>Quoted insight from the author.</p></blockquote>
        <pre><code>line one<br>line two</code></pre>
        <table>
          <tr><th>Metric</th><th>Value</th></tr>
          <tr><td>Latency</td><td>12ms</td></tr>
        </table>
      </article>
    </body></html>`;

    const res = await runExtract(html);
    assert.equal(res.status, 'ok');
    assert.ok(!res.title.endsWith('#'));
    assert.ok(res.text.includes('below1, with inline footnote'));
    assert.ok(res.text.includes('- First wrapped item'));
    assert.ok(res.text.includes('- Second wrapped item'));
    assert.ok(res.text.includes('> Quoted insight'));
    assert.ok(res.text.includes('line one\nline two'));
    assert.ok(res.text.includes('Metric | Value'));
    assert.ok(res.text.includes('Latency | 12ms'));
  });

  test('prunes related-posts link grid inside article and passes prose-coverage recall guard', async () => {
    const prose = Array.from(
      { length: 12 },
      (_, i) =>
        `<p>Paragraph ${i}: Microsoft Solitaire originally shipped free with Windows without intrusive subscriptions, but recent builds introduce full-screen mattress promotions and recurring yearly ad-removal fees.</p>`
    ).join('\n');
    const relatedCards = Array.from(
      { length: 8 },
      (_, i) =>
        `<div class="card"><h3><a href="/post-${i}">Related Windows story headline number ${i} about updates and features</a></h3><span>December ${i + 1}, 2026</span></div>`
    ).join('\n');
    const html = `<!doctype html><html><head><title>Solitaire Ads Story</title></head><body>
      <article>
        <h1>Solitaire Ads Story</h1>
        ${prose}
        <section class="more-stories"><h2>More Stories</h2>${relatedCards}</section>
      </article>
    </body></html>`;

    const res = await runExtract(html);
    assert.equal(res.status, 'ok');
    assert.equal(res.extractor, 'readability');
    assert.ok(res.text.includes('Paragraph 0:'));
    assert.ok(res.text.includes('Paragraph 5:'));
    assert.ok(!res.text.includes('Related Windows story headline number 3'));
  });

  test('sanitizes HTML via strict allowlist and classifies soft-404 as http_error', async () => {
    const xssHtml = `<!doctype html><html><head><title>Safe HTML Test</title></head><body>
      <article>
        <h1>Safe HTML Test</h1>
        <p>Safe paragraph with <a href="javascript:alert(1)">bad link</a> and <a href="https://example.com/ok">good link</a> and <img src="x" onerror="window.__xss=1" alt="pic">.</p>
      </article>
    </body></html>`;

    const res = await runExtract(xssHtml);
    assert.equal(res.status, 'ok');
    assert.ok(!res.html.includes('javascript:'));
    assert.ok(!res.html.includes('onerror'));
    assert.ok(res.html.includes('https://example.com/ok'));

    const soft404 = `<!doctype html><html><head><title>404 Not Found</title></head><body><h1>404</h1><p>The page you requested could not be found.</p></body></html>`;
    const r404 = await runExtract(soft404);
    assert.equal(r404.status, 'http_error');
    assert.equal(r404.text, '');
  });

  test('preserves C# in headings while stripping standalone permalink anchors and lowercase SVG text', async () => {
    const html = `<!doctype html><html><head><title>Why I love C#</title></head><body>
      <article>
        <h1>Why I love C# <a class="anchor" href="#top">#</a></h1>
        <p>C# remains productive for systems and tooling work.</p>
        <svg xmlns="http://www.w3.org/2000/svg"><style>.cls{fill:red}</style><title>icon-title</title></svg>
      </article>
    </body></html>`;

    const res = await runExtract(html);
    assert.equal(res.status, 'ok');
    assert.equal(res.title, 'Why I love C#');
    assert.ok(!res.text.includes('.cls{fill:red}'));
    assert.ok(!res.text.includes('icon-title'));
    assert.ok(!res.html.includes('icon-title'));
  });

  test('preserves sticky headings inside article root', async () => {
    const longP = 'Detailed technical explanation of how kernel page tables map virtual addresses to physical frames cleanly. '.repeat(8);
    const html = `<!doctype html><html><head><title>Sticky Section Test</title></head><body>
      <article>
        <h1>Memory Architecture</h1>
        <h2 style="position:sticky;top:0">Section One: Virtual Memory</h2>
        <p>${longP}</p>
        <p>${longP}</p>
      </article>
    </body></html>`;

    const res = await runExtract(html);
    assert.equal(res.status, 'ok');
    assert.ok(res.text.includes('Section One: Virtual Memory'));
  });
});
