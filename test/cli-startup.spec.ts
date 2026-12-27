import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '..');
const TS_NODE = require.resolve('ts-node/register/transpile-only');
const STARTUP_TIMEOUT_MS = 20_000;

/**
 * Starts the real entry point in its own process. Flags have to be applied
 * before the config module is loaded, which only the real startup order shows.
 */
describe('CLI flags at startup', () => {
  let cwd: string;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'venice-cli-'));
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  function writeDotEnv(values: Record<string, string>): void {
    const lines = Object.entries(values).map(([key, value]) => `${key}=${value}`);
    writeFileSync(join(cwd, '.env'), lines.join('\n'));
  }

  /** Resolves with the output once the server listens or the process exits. */
  function start(args: string[], env: Record<string, string | undefined> = {}): Promise<string> {
    return new Promise((done, fail) => {
      const child = spawn(process.execPath, ['-r', TS_NODE, join(ROOT, 'src/main.ts'), ...args], {
        cwd,
        // Not inherited, so settings on this machine cannot affect the result.
        env: {
          PATH: process.env.PATH ?? '',
          TS_NODE_PROJECT: join(ROOT, 'tsconfig.json'),
          NO_COLOR: '1',
          HOST: '127.0.0.1',
          BASE_URL: 'http://127.0.0.1:1',
          VERIFY_DCAP: 'false',
          ...env,
        },
      });
      let output = '';
      const timer = setTimeout(() => child.kill('SIGKILL'), STARTUP_TIMEOUT_MS);
      const collect = (data: Buffer): void => {
        output += data.toString();
        if (output.includes('Swagger UI:')) child.kill();
      };
      child.stdout.on('data', collect);
      child.stderr.on('data', collect);
      child.on('error', fail);
      child.on('close', () => {
        clearTimeout(timer);
        done(output);
      });
    });
  }

  it(
    'starts with the API key given only as a flag',
    async () => {
      const port = await freePort();
      const output = await start(['--venice-api-key', 'dummy', '--port', String(port)]);
      expect(output).toContain(`listening on http://127.0.0.1:${port}`);
      expect(output).toContain('Only e2ee- models are allowed');
    },
    STARTUP_TIMEOUT_MS + 5_000,
  );

  it(
    'lets flags override .env, including security settings',
    async () => {
      const [filePort, flagPort] = [await freePort(), await freePort()];
      writeDotEnv({
        VENICE_API_KEY: 'dummy',
        PORT: String(filePort),
        VERIFY_ATTESTATION: 'false',
        VERIFY_GPU_ATTESTATION: 'true',
      });
      const output = await start([
        '--port',
        String(flagPort),
        '--verify-attestation',
        'true',
        '--no-verify-gpu-attestation',
        '--no-e2ee-only',
      ]);
      expect(output).toContain(`listening on http://127.0.0.1:${flagPort}`);
      expect(output).toContain('verifyAttestation=true');
      expect(output).toContain('verifyGpuAttestation=false');
      expect(output).toContain('sent to Venice unencrypted');
    },
    STARTUP_TIMEOUT_MS + 5_000,
  );

  it(
    'follows flag, then environment variable, then .env',
    async () => {
      const port = await freePort();
      writeDotEnv({ VENICE_API_KEY: 'dummy', SESSION_TTL_MS: '1000', VERIFY_ATTESTATION: 'false' });
      const output = await start(['--session-ttl-ms', '3000'], {
        PORT: String(port),
        SESSION_TTL_MS: '2000',
        VERIFY_ATTESTATION: 'true',
      });
      expect(output).toContain('sessionTTL=3000ms');
      expect(output).toContain('verifyAttestation=true');
    },
    STARTUP_TIMEOUT_MS + 5_000,
  );

  it(
    'listens on this machine only by default',
    async () => {
      const port = await freePort();
      const output = await start(['--venice-api-key', 'dummy', '--port', String(port)], {
        HOST: undefined,
      });
      expect(output).toContain(`listening on http://127.0.0.1:${port}`);
    },
    STARTUP_TIMEOUT_MS + 5_000,
  );

  it(
    'prints help without an API key',
    async () => {
      const output = await start(['--help']);
      expect(output).toContain('Usage:');
      expect(output).not.toContain('Invalid environment configuration');
    },
    STARTUP_TIMEOUT_MS + 5_000,
  );

  it(
    'explains a missing API key',
    async () => {
      expect(await start([])).toContain('VENICE_API_KEY is required to start the proxy');
    },
    STARTUP_TIMEOUT_MS + 5_000,
  );
});

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.on('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => done(port));
    });
  });
}
