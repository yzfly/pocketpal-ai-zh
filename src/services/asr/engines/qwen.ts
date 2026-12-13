import {Buffer} from 'buffer';
import {initLlama} from '../../llm';

import {ASR_SAMPLE_RATE} from '../constants';

const languages: Record<string, string> = {
  zh: 'Chinese',
  en: 'English',
  ja: 'Japanese',
  ko: 'Korean',
};

// mtmd accepts encoded audio containers, not the raw PCM used by Whisper.
function wavUrl(pcm: string): string {
  const samples = Buffer.from(pcm, 'base64');
  if (!samples.length || samples.length % 2) {
    throw new Error('Expected mono PCM16');
  }
  const header = Buffer.alloc(44);
  header.write('RIFF');
  header.writeUInt32LE(36 + samples.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(ASR_SAMPLE_RATE, 24);
  header.writeUInt32LE(2 * ASR_SAMPLE_RATE, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(samples.length, 40);
  return (
    'data:audio/wav;base64,' +
    Buffer.concat([header, samples]).toString('base64')
  );
}

export async function initQwenAsr(model: string, path: string) {
  const started = Date.now();
  const ctx = await initLlama({
    model,
    n_ctx: 2048,
    n_batch: 512,
    n_ubatch: 256,
    n_gpu_layers: 0,
    use_mmap: true,
  });
  try {
    if (
      !(await ctx.initMultimodal({path, use_gpu: false})) ||
      !(await ctx.getMultimodalSupport()).audio
    ) {
      throw new Error('Qwen3-ASR audio projector unavailable');
    }
  } catch (error) {
    await ctx.release();
    throw error;
  }

  console.log(`[ASR] Qwen loadMs=${Date.now() - started}`);
  return {
    release: () => ctx.release(),
    transcribeData(pcm: string, opts: {language: string; prompt?: string}) {
      const language = languages[opts.language];
      const prefix = language ? `language ${language}<asr_text>` : '';
      // mtmd inserts audio_start/audio_end around the media marker.
      const context = (opts.prompt ?? '').replace(/<[^>]*>/g, '');
      const prompt = `<|im_start|>system\n${context}<|im_end|>\n<|im_start|>user\n<__media__><|im_end|>\n<|im_start|>assistant\n${prefix}`;
      const decodeStarted = Date.now();
      const promise = ctx
        .completion({
          prompt,
          media_paths: [wavUrl(pcm)],
          temperature: 0,
          n_predict: 1024,
          stop: ['<|im_end|>', '<|endoftext|>'],
        })
        .then(({text, interrupted}) => {
          console.log(`[ASR] Qwen decodeMs=${Date.now() - decodeStarted}`);
          const raw = text.trim();
          const detected = /^language\s+(.+?)<asr_text>/i.exec(raw);
          const code = Object.keys(languages).find(
            key => languages[key] === detected?.[1],
          );
          return {
            isAborted: interrupted,
            language: code ?? (language ? opts.language : ''),
            result: raw.replace(/^(?:language\s+.*?)?<asr_text>/i, '').trim(),
          };
        });
      return {promise, stop: () => ctx.stopCompletion()};
    },
  };
}
