import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Digestor, GenerativeModelLike } from '../digest';
import { WebPageContent } from '../page_content';

describe('digest.ts: Digestor', () => {
  const originalApiKey = process.env.GOOGLE_API_KEY;
  const originalOpenRouterKey = process.env.OPENROUTER_API_KEY;
  const originalTimeoutMs = process.env.GOOGLE_REQUEST_TIMEOUT_MS;

  beforeEach(() => {
    delete process.env.GOOGLE_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.GOOGLE_REQUEST_TIMEOUT_MS;
    Digestor.setModel(null);
    Digestor.resetCircuit();
  });

  afterEach(() => {
    if (originalApiKey !== undefined) {
      process.env.GOOGLE_API_KEY = originalApiKey;
    } else {
      delete process.env.GOOGLE_API_KEY;
    }
    if (originalOpenRouterKey !== undefined) {
      process.env.OPENROUTER_API_KEY = originalOpenRouterKey;
    } else {
      delete process.env.OPENROUTER_API_KEY;
    }
    if (originalTimeoutMs !== undefined) {
      process.env.GOOGLE_REQUEST_TIMEOUT_MS = originalTimeoutMs;
    } else {
      delete process.env.GOOGLE_REQUEST_TIMEOUT_MS;
    }
    Digestor.setModel(null);
    Digestor.resetCircuit();
  });

  test('processPage returns null when no generative model is configured', async () => {
    const page = new WebPageContent('Title', 'Short article text', {});
    const result = await Digestor.processPage(page);
    assert.equal(result, null);
  });

  test('processPage truncates content cleanly when exceeding 60000 chars instead of returning null', async () => {
    let receivedPrompt = '';
    const mockModel: GenerativeModelLike = {
      generateContent: async (prompt: string) => {
        receivedPrompt = prompt;
        return {
          response: { text: () => '{"summary": "Truncated summary.", "tags": ["release"], "about_ai": false, "full_content": true}' },
        };
      },
    };
    Digestor.setModel(mockModel);

    const paragraph = 'Sentence about darktable release notes and imaging improvements. '.repeat(20);
    const hugeContent = Array.from({ length: 60 }, (_, i) => `Section ${i}: ${paragraph}`).join('\n\n');
    assert.ok(hugeContent.length > 64000);

    const page = new WebPageContent('Huge Article', hugeContent, {});
    const result = await Digestor.processPage(page);
    assert.ok(result?.includes('Truncated summary.'));
    assert.equal(page.distilled.truncated, true);
    assert.ok(receivedPrompt.includes('[truncated]'));
    assert.ok(receivedPrompt.length < 62000);
  });

  test('processPage executes model with expected prompt structure for valid content', async () => {
    let receivedPrompt = '';
    const mockResponseText = JSON.stringify({
      summary: 'Direct summary.',
      tags: ['technology'],
      about_ai: false,
      full_content: true,
    });

    const mockModel: GenerativeModelLike = {
      generateContent: async (prompt: string) => {
        receivedPrompt = prompt;
        return {
          response: { text: () => mockResponseText },
        };
      },
    };
    Digestor.setModel(mockModel);

    const page = new WebPageContent('Testing Compilers', 'Article about AST parsing.', {});
    const result = await Digestor.processPage(page);

    assert.equal(result, mockResponseText);
    assert.match(receivedPrompt, /Title:\s*Testing Compilers/);
    assert.match(receivedPrompt, /Content:\s*Article about AST parsing\./);
  });

  test('printProcessed logs summary and tags when full_content is 1', () => {
    const logged: string[] = [];
    const origLog = console.log;
    console.log = (...args: any[]) => logged.push(args.join(' '));

    try {
      // 1. Valid AI article
      const aiJson = JSON.stringify({
        summary: 'Breakthrough transformer architecture announced.',
        tags: ['ai', 'transformers'],
        about_ai: true,
        full_content: true,
      });
      Digestor.printProcessed(aiJson);

      assert.ok(logged.some((line) => line.includes('Breakthrough transformer')));
      assert.ok(
        logged.some(
          (line) => line.includes('Tags: ai, transformers') && line.includes('| AI')
        )
      );

      // 2. Non-full content should not log summary
      logged.length = 0;
      const partialJson = JSON.stringify({
        summary: 'Paywalled content.',
        tags: ['news'],
        about_ai: false,
        full_content: false,
      });
      Digestor.printProcessed(partialJson);
      assert.equal(logged.length, 0);

      // 3. Null or invalid string should not throw
      Digestor.printProcessed(null);
      Digestor.printProcessed('broken-json');
      assert.equal(logged.length, 0);
    } finally {
      console.log = origLog;
    }
  });

  test('buildOpenRouterPayload matches Direct Google thinkingLevel, max_tokens, and JSON settings', () => {
    const payload = Digestor.buildOpenRouterPayload('Summarize', 'Be direct.', 'gemini-4-neon', 'MEDIUM');
    assert.equal(payload.model, 'google/gemini-4-neon');
    assert.deepEqual(payload.messages, [
      { role: 'system', content: 'Be direct.' },
      { role: 'user', content: 'Summarize' },
    ]);
    assert.equal(payload.max_tokens, 32768);
    assert.deepEqual(payload.response_format, { type: 'json_object' });
    assert.deepEqual(payload.reasoning, { effort: 'medium', exclude: true });

    // Non-Gemini-4 model omits reasoning
    const legacy = Digestor.buildOpenRouterPayload('Summarize', 'Be direct.', 'gemini-2.5-flash');
    assert.equal(legacy.reasoning, undefined);
  });

  test('processPage times out hung Google request and trips circuit after 2 consecutive failures', async () => {
    process.env.OPENROUTER_API_KEY = 'fake-or-key';
    process.env.GOOGLE_REQUEST_TIMEOUT_MS = '40';

    let googleCalls = 0;
    let openRouterCalls = 0;
    const mockModel: GenerativeModelLike = {
      generateContent: async () => {
        googleCalls++;
        return await new Promise(() => {
          // Intentionally hung promise to verify timeout guard
        });
      },
    };
    Digestor.setModel(mockModel);

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      openRouterCalls++;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: '{"summary":"OR fallback","tags":["ai"],"about_ai":true,"full_content":true}' } }],
        }),
      } as any;
    }) as any;

    try {
      const page = new WebPageContent('Hung API Test', 'Short content.', {});
      const r1 = await Digestor.processPage(page);
      assert.ok(r1?.includes('OR fallback'));
      assert.equal(googleCalls, 1);
      assert.equal(openRouterCalls, 1);
      assert.equal(Digestor.isCircuitOpen(), false);

      const r2 = await Digestor.processPage(page);
      assert.ok(r2?.includes('OR fallback'));
      assert.equal(googleCalls, 2);
      assert.equal(openRouterCalls, 2);
      assert.equal(Digestor.isCircuitOpen(), true);

      // 3rd call skips Direct Google completely
      const r3 = await Digestor.processPage(page);
      assert.ok(r3?.includes('OR fallback'));
      assert.equal(googleCalls, 2);
      assert.equal(openRouterCalls, 3);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test('processPage handles mid-stream Google errors without unhandledRejection and falls back to OpenRouter', async () => {
    process.env.OPENROUTER_API_KEY = 'fake-or-key';

    const unhandled: any[] = [];
    const onUnhandled = (reason: any) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    const mockModel: GenerativeModelLike = {
      generateContent: async () => {
        throw new Error('should use generateContentStream');
      },
      generateContentStream: async () => {
        const streamErr = new Error('[GoogleGenerativeAI Error]: Error reading from the stream');
        return {
          stream: {
            async *[Symbol.asyncIterator]() {
              throw streamErr;
            },
          },
          response: Promise.reject(streamErr),
        };
      },
    };
    Digestor.setModel(mockModel);

    let openRouterCalls = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      openRouterCalls++;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: '{"summary":"Recovered via OR","tags":["security"],"about_ai":false,"full_content":true}' } }],
        }),
      } as any;
    }) as any;

    try {
      const page = new WebPageContent('Stream Error Test', 'Short content.', {});
      const result = await Digestor.processPage(page);
      await new Promise((r) => setImmediate(r));
      assert.ok(result?.includes('Recovered via OR'));
      assert.equal(openRouterCalls, 1);
      assert.equal(unhandled.length, 0);

      // Without OpenRouter, error rethrows cleanly without unhandledRejection
      delete process.env.OPENROUTER_API_KEY;
      await assert.rejects(
        () => Digestor.processPage(page),
        /Error reading from the stream/
      );
      await new Promise((r) => setImmediate(r));
      assert.equal(unhandled.length, 0);
    } finally {
      globalThis.fetch = origFetch;
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
