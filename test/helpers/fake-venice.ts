import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { deriveAESKey, encryptMessage, fromHex, generateKeypair, toHex } from '@axlabs/venice-e2ee';

/** Encrypts one response chunk the way the enclave does: a fresh ephemeral key per chunk. */
export type EncryptChunk = (plaintext: string) => Promise<string>;

/** Produces the raw SSE body for one chat completion. */
export type ReplyScript = (encrypt: EncryptChunk) => Promise<string>;

/** One chat request as Venice receives it. */
export interface ReceivedChat {
  /** The JSON body exactly as sent. */
  raw: string;
  /** The messages after the enclave decrypts `content`. */
  messages: Array<Record<string, unknown>>;
}

export interface FakeVenice {
  baseUrl: string;
  /** The most recent chat request. */
  lastChat(): ReceivedChat | undefined;
  /** Sets the body returned by the next chat completions. */
  replyWith(script: ReplyScript): void;
  close(): Promise<void>;
}

/** Serializes one SSE event carrying `delta.content`. */
export function contentEvent(content: string, finishReason: string | null = null): string {
  return dataEvent({ choices: [{ index: 0, delta: { content }, finish_reason: finishReason }] });
}

export function dataEvent(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

export const DONE_EVENT = 'data: [DONE]\n\n';

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Local HTTP server that speaks enough of Venice's E2EE API to run the real
 * library against it: an attestation endpoint that hands out a signing key, and
 * a chat endpoint whose SSE body each test scripts. The quote is not signed, so
 * callers must run with attestation verification off.
 */
export async function startFakeVenice(): Promise<FakeVenice> {
  const model = generateKeypair();
  let script: ReplyScript = async () => DONE_EVENT;
  let lastChat: ReceivedChat | undefined;

  /** Throws when `content` is not ciphertext, as Venice does. */
  async function decryptContent(content: unknown): Promise<string> {
    const bytes = fromHex(String(content));
    const key = await deriveAESKey(model.privateKey, toHex(bytes.slice(0, 65)));
    const iv = bytes.slice(65, 77);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, bytes.slice(77));
    return new TextDecoder().decode(plain);
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch((error: unknown) => {
      res.statusCode = 500;
      res.end(String(error));
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const raw = await readBody(req);
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/api/v1/tee/attestation') {
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          verified: true,
          nonce: url.searchParams.get('nonce'),
          model: url.searchParams.get('model'),
          signing_key: model.pubKeyHex,
        }),
      );
      return;
    }
    if (url.pathname === '/api/v1/chat/completions') {
      const sent = JSON.parse(raw) as { messages: Array<Record<string, unknown>> };
      const messages = await Promise.all(
        sent.messages.map(async (message) => ({
          ...message,
          content: await decryptContent(message.content),
        })),
      );
      lastChat = { raw, messages };
      const clientPubKeyHex = String(req.headers['x-venice-tee-client-pub-key']);
      const body = await script(async (plaintext) => {
        const ephemeral = generateKeypair();
        const key = await deriveAESKey(ephemeral.privateKey, clientPubKeyHex);
        return encryptMessage(key, ephemeral.publicKey, plaintext);
      });
      res.setHeader('Content-Type', 'text/event-stream');
      res.end(body);
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ object: 'list', data: [] }));
  }

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    lastChat: () => lastChat,
    replyWith(next) {
      script = next;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}
