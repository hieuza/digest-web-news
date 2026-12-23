import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { Distiller, extractHnItemId } from '../extractor';

describe('extractor.ts: extractHnItemId', () => {
  test('parses valid Hacker News item URLs and rejects others', () => {
    assert.equal(extractHnItemId('https://news.ycombinator.com/item?id=50977627'), '50977627');
    assert.equal(extractHnItemId('https://news.ycombinator.com/item?id=123&p=2'), '123');
    assert.equal(extractHnItemId('https://news.ycombinator.com/news'), null);
    assert.equal(extractHnItemId('https://example.com/item?id=123'), null);
    assert.equal(extractHnItemId('not a url'), null);
  });
});

describe('extractor.ts: Distiller', () => {
  test('distilPage evaluates Readability and extractPageScript and parses structured result', async () => {
    let closed = false;
    let gotoUrl = '';
    const evaluatedScripts: any[] = [];

    const mockPage = {
      goto: async (url: string) => {
        gotoUrl = url;
        return {
          status: () => 200,
          headers: () => ({ 'content-type': 'text/html; charset=utf-8' }),
        };
      },
      evaluate: async (scriptOrFn: any, ...args: any[]) => {
        evaluatedScripts.push({ scriptOrFn, args });
        if (typeof scriptOrFn === 'function') {
          return {
            title: 'Mock Extracted Title',
            text: 'Mock Clean Text',
            html: '<p>Mock Clean HTML</p>',
            status: 'ok',
            extractor: 'readability',
            visible_chars: 1200,
            baseline_chars: 1000,
            recall: 0.95,
            flags: [],
            drop_stats: { chrome: 200 },
          };
        }
        return undefined;
      },
      close: async () => {
        closed = true;
      },
    };

    const mockBrowser = {
      newPage: async () => mockPage,
      close: async () => {},
    };

    const distiller = Distiller.fromBrowser(mockBrowser, true);
    const content = await distiller.distilPage('https://example.com/article');

    assert.equal(gotoUrl, 'https://example.com/article');
    assert.equal(closed, true);
    assert.equal(content.headline, 'Mock Extracted Title');
    assert.equal(content.content, 'Mock Clean Text');
    assert.equal(content.distilled.extractor, 'readability');
    assert.equal(content.distilled.status, 'ok');
    assert.equal(content.distilled.recall, 0.95);
    assert.equal(evaluatedScripts.length, 3);
    assert.deepEqual(evaluatedScripts[2].args, [true, 'https://example.com/article']);
  });

  test('distilPage classifies HTTP 403/404 and non-HTML responses without running scripts', async () => {
    let evalCalls = 0;
    let statusToReturn = 403;
    let contentTypeToReturn = 'text/html';

    const mockPage = {
      goto: async () => ({
        status: () => statusToReturn,
        headers: () => ({ 'content-type': contentTypeToReturn }),
      }),
      evaluate: async () => {
        evalCalls++;
      },
      close: async () => {},
    };

    const mockBrowser = {
      newPage: async () => mockPage,
      close: async () => {},
    };

    const distiller = Distiller.fromBrowser(mockBrowser, true);

    const blocked = await distiller.distilPage('https://example.com/denied');
    assert.equal(blocked.content, '');
    assert.equal(blocked.distilled.status, 'blocked');
    assert.equal(blocked.distilled.http_status, 403);
    assert.equal(evalCalls, 0);

    statusToReturn = 404;
    const notFound = await distiller.distilPage('https://example.com/missing');
    assert.equal(notFound.content, '');
    assert.equal(notFound.distilled.status, 'http_error');
    assert.equal(evalCalls, 0);

    statusToReturn = 200;
    contentTypeToReturn = 'application/pdf';
    const pdf = await distiller.distilPage('https://example.com/paper.pdf');
    assert.equal(pdf.content, '');
    assert.equal(pdf.distilled.status, 'non_html');
    assert.equal(evalCalls, 0);
  });

  test('distilPage supports legacy custom script mode when script argument is passed', async () => {
    const evaluatedScripts: any[] = [];
    const mockPage = {
      goto: async () => ({
        status: () => 200,
        headers: () => ({ 'content-type': 'text/html' }),
      }),
      evaluate: async (scriptOrFn: any, ...args: any[]) => {
        evaluatedScripts.push({ scriptOrFn, args });
        if (typeof scriptOrFn === 'function') {
          return {
            '1': 'Legacy Headline',
            '2': { '1': 'Legacy Body' },
          };
        }
        return undefined;
      },
      close: async () => {},
    };

    const mockBrowser = {
      newPage: async () => mockPage,
      close: async () => {},
    };

    const distiller = Distiller.fromBrowser(mockBrowser, true, '// custom script');
    const content = await distiller.distilPage('https://example.com/legacy');
    assert.equal(content.headline, 'Legacy Headline');
    assert.equal(content.content, 'Legacy Body');
    assert.equal(evaluatedScripts.length, 2);
  });

  test('distilPage closes page cleanly even when navigation fails', async () => {
    let closed = false;
    const mockPage = {
      goto: async () => {
        throw new Error('Navigation timeout after 30000ms');
      },
      evaluate: async () => {},
      close: async () => {
        closed = true;
      },
    };

    const mockBrowser = {
      newPage: async () => mockPage,
      close: async () => {},
    };

    const distiller = Distiller.fromBrowser(mockBrowser, false);
    await assert.rejects(
      async () => await distiller.distilPage('https://timeout.com'),
      /Navigation timeout/
    );

    assert.equal(closed, true);
  });

  test('closeBrowser closes browser instance and clears singleton', async () => {
    let browserClosed = false;
    const mockBrowser = {
      close: async () => {
        browserClosed = true;
      },
    };

    const distiller = Distiller.fromBrowser(mockBrowser, false);
    await distiller.closeBrowser();
    assert.equal(browserClosed, true);
  });
});
