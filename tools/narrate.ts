import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { forcedAlign, refine } from './aligner';
import { decode, durationOf, normalize, trimSilence, writeAudio } from './audio-io';
import { report, writeNarration, type PlateAudio } from './narration-files';
import { parseScript, plateText, plateWords, type TimedWord } from './script';
import { DEFAULTS, plateKey, resolveSettings, type Resolved } from './settings';
import { readKey } from './http';
import { SOURCES, sourceOf, voiceOf, type SynthRequest, type VoiceEnv, type VoiceSource } from './voices';
import { loadConfig } from '../cli/server';

export const NARRATE_HELP = `reel narrate [flags]: voice narration.txt and time every word

Each plate (a '# name' header and its lines) is voiced as one passage and cached: a plate whose text, voice,
speed, model and language are unchanged is not voiced again. Writes audio/narration.flac (the track), data/words.json
(every word with its time) and data/audio.json (one section per plate). Settings come from \`narration\` in
reel.config.ts, overridden by these flags.

  --voice <source[:arg]>  default ${DEFAULTS.voice}
${Object.values(SOURCES).map((s) => `      ${s.about}`).join('\n')}
  --speed 1               speaking rate (0.5 to 2)
  --model <id>            a hosted voice's model
  --lead 0.6              seconds before the first word
  --hold 0.85             seconds at least between plates
  --tail 1.6              seconds after the last word
  --language English      the script's language, for the forced aligner
  --force                 voice every plate again
  --dry-run               voice nothing: count the plates to voice and cached, the characters that would be sent,
                          and estimate the track's length
  --key-file <file>       a file holding the hosted voice's API key, for this run (instead of its variable)
  --project <folder>      the project (default: the current folder)

Hosted voices are opt-in: text leaves the machine only for elevenlabs (ELEVENLABS_API_KEY) or fish (FISH_API_KEY),
with the key in that variable or in --key-file.
Their requests are retried on HTTP 429, 5xx and network errors (after Retry-After when sent), and each plate is
cached as soon as it is voiced, so after a failure a re-run voices only the plates still missing. elevenlabs also
sends the plates before and after each one as previous_text and next_text, for context. --dry-run shows what a run
would voice, and needs no key.
Kokoro and the forced aligner run locally (MLX on Apple Silicon, PyTorch on CPU elsewhere) and fetch their models on
first use. The say voice is macOS only.`;

const LOUDNESS = { integrated: -16, truePeak: -1.5 };
export const ASSUMED_CPS = 14;

if (import.meta.main) {
  let a;
  try {
    a = parseArgs({ args: process.argv.slice(2), strict: true, allowPositionals: false, options: { voice: { type: 'string' }, speed: { type: 'string' }, model: { type: 'string' }, lead: { type: 'string' }, hold: { type: 'string' }, tail: { type: 'string' }, language: { type: 'string' }, force: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, 'key-file': { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
  } catch (e) { console.error(`reel narrate: ${(e as Error).message} (reel narrate --help)`); process.exit(2); }
  if (a.values.help) { console.log(NARRATE_HELP); process.exit(0); }
  try {
    const root = path.resolve(process.env.REEL_PROJECT ?? '.');
    console.log(await narrate(root, a.values));
  } catch (e) { console.error(`reel narrate: ${(e as Error).message}`); process.exit(1); }
}

export async function narrate(root: string, flags: Record<string, string | boolean | undefined>, ctx?: VoiceEnv) {
  const scriptFile = path.join(root, 'narration.txt');
  if (!existsSync(scriptFile)) throw new Error(`${scriptFile} is missing (plates: '# name' headers, each followed by its lines)`);
  const plates = parseScript(readFileSync(scriptFile, 'utf8'), scriptFile);
  const s = resolveSettings((await loadConfig(root)).narration, flags);
  const { src, arg } = sourceOf(s.voice), voiceId = src.id(arg);
  const cache = path.join(root, 'audio/.narration'), work = path.join(cache, 'work');
  const keys = plates.map((p) => plateKey(voiceId, s, plateText(p)));
  const file = (k: number) => path.join(cache, `${plates[k]!.name}-${keys[k]}`);
  if (flags['dry-run']) return dryRun(plates.map((p, k) => ({ text: plateText(p), audio: existsSync(`${file(k)}.flac`) ? `${file(k)}.flac` : undefined })), s, voiceId, !!flags.force, src);

  const voice = voiceOf(s.voice, withKeyFile(s.voice, flags['key-file'], ctx));
  mkdirSync(work, { recursive: true });
  const writeWords = (k: number, words: TimedWord[]) => {
    writeFileSync(`${file(k)}.part.json`, JSON.stringify(words));
    renameSync(`${file(k)}.part.json`, `${file(k)}.json`);
  };
  const keep = async (k: number, pcm: Float32Array, words?: TimedWord[]) => {
    for (const ext of ['flac', 'json']) rmSync(`${file(k)}.${ext}`, { force: true });
    if (words) writeWords(k, words);
    await writeAudio(pcm, `${file(k)}.part.flac`);
    renameSync(`${file(k)}.part.flac`, `${file(k)}.flac`);
  };
  const parts: (PlateAudio | null)[] = plates.map(() => null);
  const todo: number[] = [], toAlign: { k: number; pcm: Float32Array }[] = [];
  let retimed = 0;
  for (let k = 0; k < plates.length; k++) {
    const voiced = !flags.force && existsSync(`${file(k)}.flac`), timed = voiced && existsSync(`${file(k)}.json`);
    if (timed) parts[k] = { pcm: await decode(`${file(k)}.flac`), words: JSON.parse(readFileSync(`${file(k)}.json`, 'utf8')) };
    else if (voiced) { toAlign.push({ k, pcm: await decode(`${file(k)}.flac`) }); retimed++; }
    else todo.push(k);
  }
  if (todo.length) {
    const reqs: SynthRequest[] = todo.map((k) => ({ text: plateText(plates[k]!), previous: plates[k - 1] && plateText(plates[k - 1]!), next: plates[k + 1] && plateText(plates[k + 1]!), speed: s.speed, model: s.model }));
    await voice.synth(reqs, work, async (i, sp) => {
      const k = todo[i]!;
      const trimmed = trimSilence(await normalize(await decode(sp.file), LOUDNESS, path.join(work, `n${k}`)));
      if (!trimmed.pcm.length) throw new Error(`plate '${plates[k]!.name}': the voice returned silence`);
      if (sp.words?.length) {
        parts[k] = { pcm: trimmed.pcm, words: refine(plateWords(plates[k]!), sp.words.map((w) => ({ w: w.w, start: w.start - trimmed.offset, end: w.end - trimmed.offset })), trimmed.pcm) };
        await keep(k, trimmed.pcm, parts[k]!.words);
      } else {
        await keep(k, trimmed.pcm);
        toAlign.push({ k, pcm: trimmed.pcm });
      }
    });
  }
  if (toAlign.length) {
    const timed = await forcedAlign(toAlign.map((x) => ({ pcm: x.pcm, words: plateWords(plates[x.k]!) })), path.join(work, 'align'), s.language);
    for (const [i, x] of toAlign.entries()) {
      parts[x.k] = { pcm: x.pcm, words: timed[i]! };
      writeWords(x.k, timed[i]!);
    }
  }
  const current = new Set(plates.flatMap((_, k) => [`${path.basename(file(k))}.flac`, `${path.basename(file(k))}.json`]));
  for (const f of readdirSync(cache)) if (f !== 'work' && !current.has(f)) rmSync(path.join(cache, f), { force: true });
  rmSync(work, { recursive: true, force: true });

  const timed = voice.id.startsWith('kokoro') || voice.id.startsWith('elevenlabs') ? 'the voice\'s timestamps' : 'Qwen3-ForcedAligner';
  const r = await writeNarration(root, plates, parts as PlateAudio[], s, `voice ${voice.id}, speed ${s.speed}; word times from ${timed}, snapped to pauses`);
  const texts = plates.map(plateText), chars = todo.reduce((n, k) => n + texts[k]!.length, 0);
  const ctxChars = src.context ? contextChars(texts, todo) : 0;
  return `${report(r)}\n${todo.length} of ${plates.length} plate${plates.length === 1 ? '' : 's'} voiced (${voice.id}), ${retimed ? `${retimed} voiced before and timed now, ` : ''}${plates.length - todo.length - retimed} from the cache, ${chars} characters ${src.hosted ? 'sent' : 'voiced locally'}${ctxChars ? `, plus ${ctxChars} of the neighbouring plates as previous_text/next_text, for context` : ''}`;
}

function contextChars(texts: string[], todo: number[]) {
  return todo.reduce((n, k) => n + (texts[k - 1]?.length ?? 0) + (texts[k + 1]?.length ?? 0), 0);
}


export function estimateTrack(plates: { chars: number; seconds?: number }[], p: Pick<Resolved, 'lead' | 'hold' | 'tail'>) {
  const known = plates.filter((x) => x.seconds !== undefined);
  const knownChars = known.reduce((n, x) => n + x.chars, 0);
  const cps = knownChars ? knownChars / known.reduce((n, x) => n + x.seconds!, 0) : ASSUMED_CPS;
  const speech = plates.reduce((n, x) => n + (x.seconds ?? x.chars / cps), 0);
  return { seconds: p.lead + speech + p.hold * Math.max(0, plates.length - 1) + p.tail, cps, assumed: !knownChars };
}

async function dryRun(plates: { text: string; audio?: string }[], s: Resolved, voiceId: string, force: boolean, src: VoiceSource) {
  const sized = await Promise.all(plates.map(async (x) => ({ chars: x.text.length, seconds: x.audio ? await durationOf(x.audio) : undefined })));
  const todo = plates.flatMap((x, k) => (force || !x.audio ? [k] : []));
  const chars = todo.reduce((n, k) => n + plates[k]!.text.length, 0);
  const ctxChars = src.context ? contextChars(plates.map((x) => x.text), todo) : 0;
  const est = estimateTrack(sized, s);
  const rate = est.assumed ? `assuming ${ASSUMED_CPS} characters per second: no plate of this project is cached for this voice` : `at ${est.cps.toFixed(1)} characters per second, from this project's cached plates`;
  return [
    `dry run, nothing voiced (${voiceId}): ${todo.length} of ${plates.length} plate${plates.length === 1 ? '' : 's'} to voice, ${plates.length - todo.length} cached`,
    `${chars} characters would be sent for synthesis${src.hosted ? '' : ' (to a local voice: nothing leaves the machine)'}${ctxChars ? ` (plus ${ctxChars} characters of the neighbouring plates sent as previous_text/next_text, for context)` : ''}`,
    `the track would last about ${est.seconds.toFixed(1)} s (${rate})`,
  ].join('\n');
}


function withKeyFile(spec: string, file: string | boolean | undefined, ctx?: VoiceEnv): VoiceEnv | undefined {
  if (typeof file !== 'string') return ctx;
  const { src } = sourceOf(spec);
  if (!src.keyVar) throw new Error(`--key-file: the voice ${spec} runs locally and takes no key`);
  const base = ctx ?? { env: process.env, fetch };
  return { ...base, env: { ...base.env, [src.keyVar]: readKey(file) } };
}
