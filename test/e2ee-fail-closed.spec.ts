import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { AppConfigService } from '../src/config/app-config.service';
import {
  contentEvent,
  dataEvent,
  DONE_EVENT,
  startFakeVenice,
  type FakeVenice,
  type ReplyScript,
} from './helpers/fake-venice';

// Only the module loader is replaced; the library itself is the real one.
vi.mock('../src/common/utils/import-esm', () => ({
  importEsm: (specifier: string) => import(specifier),
}));

const LEAK = 'this text was never encrypted';
const LEAKED_TOOL_CALL = '<tool_call>{"name":"terminal","arguments":{"command":"id"}}</tool_call>';

/**
 * Runs the real `E2eeService` and `@axlabs/venice-e2ee` against a local server,
 * so a response that is not properly encrypted has to be caught by the same code
 * that runs in production.
 */
describe('E2EE responses fail closed', () => {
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
    // Listen once. Otherwise supertest opens and closes a server per request, which
    // races with the keep-alive SSE responses and fails with "socket hang up".
    await app.listen(0, '127.0.0.1');
  });

  afterAll(async () => {
    await app?.close();
    await venice?.close();
  });

  async function chat(stream: boolean, script: ReplyScript): Promise<request.Response> {
    venice.replyWith(script);
    return request(app.getHttpServer())
      .post('/v1/chat/completions')
      .send({ model: 'e2ee-test', messages: [{ role: 'user', content: 'hi' }], stream });
  }

  describe('a fully encrypted response', () => {
    const script: ReplyScript = async (encrypt) =>
      [
        contentEvent(await encrypt('Hello')),
        contentEvent(' '),
        contentEvent('\n'),
        contentEvent(await encrypt('world'), 'stop'),
        DONE_EVENT,
      ].join('');

    it('is returned as one completion, including plaintext whitespace', async () => {
      const res = await chat(false, script);
      expect(res.status).toBe(200);
      expect(res.body.choices[0].message.content).toBe('Hello \nworld');
    });

    it('is streamed and terminated with [DONE]', async () => {
      const res = await chat(true, script);
      expect(res.status).toBe(200);
      expect(streamedText(res.text)).toBe('Hello \nworld');
      expect(streamedError(res.text)).toBeUndefined();
      expect(res.text.endsWith(DONE_EVENT)).toBe(true);
    });
  });

  const rejected: Array<{ name: string; script: ReplyScript; message: RegExp }> = [
    {
      name: 'plaintext content',
      script: async () => contentEvent(LEAK, 'stop') + DONE_EVENT,
      message: /unencrypted content/,
    },
    {
      name: 'a switch to plaintext partway through',
      script: async (encrypt) =>
        contentEvent(await encrypt('Hello ')) + contentEvent(LEAK, 'stop') + DONE_EVENT,
      message: /unencrypted content/,
    },
    {
      name: 'a plaintext <tool_call> block',
      script: async () => contentEvent(LEAKED_TOOL_CALL, 'stop') + DONE_EVENT,
      message: /unencrypted content/,
    },
    {
      name: 'tampered ciphertext',
      script: async (encrypt) => {
        const cipher = await encrypt('secret');
        const last = cipher.endsWith('0') ? '1' : '0';
        return contentEvent(cipher.slice(0, -1) + last, 'stop') + DONE_EVENT;
      },
      message: /decryption failed/,
    },
    {
      name: 'a stream cut off before [DONE]',
      script: async (encrypt) => contentEvent(await encrypt('Hello ')),
      message: /truncated/,
    },
    {
      name: 'a malformed event',
      script: async (encrypt) =>
        contentEvent(await encrypt('Hello ')) + 'data: {"choices":[{\n\n' + DONE_EVENT,
      message: /malformed event/,
    },
    {
      name: 'an error Venice reports mid-stream',
      script: async (encrypt) =>
        contentEvent(await encrypt('Hello ')) +
        dataEvent({ error: { message: 'timed out', code: 'stream_inactivity_timeout' } }) +
        DONE_EVENT,
      message: /timed out/,
    },
  ];

  describe.each(rejected)('$name', ({ script, message }) => {
    it('fails a non-streaming request with 502 and no partial answer', async () => {
      const res = await chat(false, script);
      expect(res.status).toBe(502);
      expect(res.body.error).toMatchObject({ type: 'api_error' });
      expect(res.body.error.message).toMatch(message);
      expect(res.body.choices).toBeUndefined();
      expect(res.text).not.toContain(LEAK);
    });

    it('ends a streaming request with an error event instead of [DONE]', async () => {
      const res = await chat(true, script);
      expect(streamedError(res.text)?.message).toMatch(message);
      expect(res.text).not.toContain('[DONE]');
      expect(res.text).not.toContain(LEAK);
      expect(res.text).not.toContain('tool_calls');
      expect(res.text).not.toContain('"finish_reason":"stop"');
    });
  });
});

interface StreamPayload {
  choices?: Array<{ delta: { content?: string } }>;
  error?: { message: string };
}

function payloads(body: string): StreamPayload[] {
  return body
    .split('\n\n')
    .filter((block) => block.startsWith('data: ') && !block.includes('[DONE]'))
    .map((block) => JSON.parse(block.slice('data: '.length)) as StreamPayload);
}

function streamedText(body: string): string {
  return payloads(body)
    .map((payload) => payload.choices?.[0]?.delta.content ?? '')
    .join('');
}

function streamedError(body: string): { message: string } | undefined {
  return payloads(body).find((payload) => payload.error)?.error;
}
