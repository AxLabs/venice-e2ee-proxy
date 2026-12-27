import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { AppConfigService } from '../src/config/app-config.service';
import { contentEvent, DONE_EVENT, startFakeVenice, type FakeVenice } from './helpers/fake-venice';

// Only the module loader is replaced; the library itself is the real one.
vi.mock('../src/common/utils/import-esm', () => ({
  importEsm: (specifier: string) => import(specifier),
}));

/**
 * Sends the second turn of an agent loop through the real library and checks what
 * Venice receives, before and after decryption.
 */
describe('tool history on the wire', () => {
  let app: INestApplication;
  let venice: FakeVenice;

  beforeAll(async () => {
    venice = await startFakeVenice();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AppConfigService)
      .useValue({
        veniceApiKey: 'test-key',
        baseUrl: venice.baseUrl,
        sessionTtlMs: 60_000,
        verifyAttestation: false,
        verifyDcap: false,
        verifyGpuAttestation: false,
        maxBodySize: '1mb',
        logLevel: 'error',
        logLevels: ['error'],
      })
      .compile();
    app = moduleRef.createNestApplication();
    app.useLogger(false);
    configureApp(app);
    await app.listen(0, '127.0.0.1');
  });

  afterAll(async () => {
    await app?.close();
    await venice?.close();
  });

  it('encrypts tool names, arguments and results, and uses no tool roles or fields', async () => {
    venice.replyWith(
      async (encrypt) => contentEvent(await encrypt('482.50 EUR'), 'stop') + DONE_EVENT,
    );
    const res = await request(app.getHttpServer())
      .post('/v1/chat/completions')
      .send({
        model: 'e2ee-test',
        messages: [
          { role: 'system', content: 'You read email.' },
          { role: 'user', content: 'How much is the invoice?' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'call_secret',
                type: 'function',
                function: { name: 'search_messages', arguments: '{"query":"from:anna"}' },
              },
            ],
          },
          {
            role: 'tool',
            tool_call_id: 'call_secret',
            name: 'search_messages',
            content: [{ type: 'text', text: 'Total: 482.50 EUR' }],
          },
        ],
        tools: [{ type: 'function', function: { name: 'search_messages', parameters: {} } }],
      });

    expect(res.status).toBe(200);
    expect(res.body.choices[0].message.content).toBe('482.50 EUR');

    const received = venice.lastChat();
    expect(received?.raw).not.toMatch(/search_messages|from:anna|482\.50|call_secret|tool/);
    expect(received?.messages).toEqual([
      { role: 'system', content: expect.stringMatching(/^You read email\.[^]*search_messages/) },
      { role: 'user', content: 'How much is the invoice?' },
      {
        role: 'assistant',
        content:
          '<call_tool>{"name":"search_messages","arguments":{"query":"from:anna"}}</call_tool>',
      },
      {
        role: 'user',
        content: expect.stringMatching(
          /^<tool_output>\nTotal: 482\.50 EUR\n<\/tool_output>\n\nTo call a tool, write <call_tool>/,
        ),
      },
    ]);
  });
});
