import { appendFileSync } from 'node:fs';
import { PNG } from 'pngjs';
import { fakeSpeech } from './fake-speech';

const log = process.env.REEL_FETCH_STUB_LOG!;
const header = (init: RequestInit | undefined, k: string) => (init?.headers as Record<string, string> | undefined)?.[k];

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  const key = header(init, 'xi-api-key') ?? header(init, 'authorization')?.replace(/^Bearer /, '');
  appendFileSync(log, JSON.stringify({ url, key }) + '\n');
  if (process.env.REEL_FETCH_STUB_REJECT) return new Response(JSON.stringify({ detail: `invalid api key: ${key}` }), { status: 401 });
  if (url.includes('/text-to-speech/')) return new Response(fakeSpeech(JSON.parse(String(init?.body)).text));
  if (url.includes('api.openai.com')) {
    const png = new PNG({ width: 64, height: 32 });
    png.data.fill(200);
    return new Response(JSON.stringify({ data: [{ b64_json: PNG.sync.write(png).toString('base64') }] }));
  }
  return new Response('not stubbed', { status: 404 });
}) as typeof fetch;
