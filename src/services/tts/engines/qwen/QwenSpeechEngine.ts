import {TurboModuleRegistry} from 'react-native';

import {
  createMarkdownStreamBuffer,
  isPhonemeInput,
} from '@pocketpalai/react-native-speech';
import type {
  ChunkProgressCallback,
  EngineStreamHandle,
  EngineSupport,
  ReleaseResult,
  SpeechInput,
  SynthesisOptions,
  TTSEngineInterface,
} from '@pocketpalai/react-native-speech';
import {
  EngineStreamSession,
  findFirstClauseEnd,
  neuralAudioPlayer,
} from '@pocketpalai/react-native-speech/engine-sdk';

import NativeQwenTts from '../../../../specs/NativeQwenTts';

/** 在语音库里注册用的引擎名。 */
export const QWEN_ENGINE_ID = 'qwen';

export interface QwenSpeechConfig {
  /** 语音模型 GGUF（qwen-talker-*.gguf）。 */
  talkerPath: string;
  /** 音频编解码器 GGUF（qwen-tokenizer-*.gguf）。 */
  codecPath: string;
  /** 每段最多多少个字符；段越长，等下一段的停顿越久。 */
  maxChunkSize?: number;
  ducking?: boolean;
  silentMode?: 'obey' | 'respect' | 'ignore';
}

/** 一段合成好的音频：24 kHz 单声道 16 位 PCM 的 base64，取消或无内容时为空。 */
interface QwenAudio {
  pcm: string;
}

interface NativeAudioPlayer {
  playAudio(
    audioData: string,
    config: {
      sampleRate: number;
      channels: number;
      ducking?: boolean;
      silentMode?: 'obey' | 'respect' | 'ignore';
    },
  ): Promise<void>;
}

const SAMPLE_RATE = 24000;
const DEFAULT_MAX_CHUNK_SIZE = 60;
const EMPTY: QwenAudio = {pcm: ''};

/** 只有标点、表情或空白的片段不送去合成（模型会念出杂音）。 */
const SPEAKABLE_RE = /[\p{L}\p{N}]/u;

/**
 * 口袋AI：Qwen3-TTS 引擎，按语音库的「引擎扩展」接口实现。
 *
 * 原生模块只负责把一段文字合成为 PCM；分段、边播边合成下一段、进度事件
 * 都用语音库现成的流式会话，播放走语音库的原生播放器，所以停止、暂停、
 * 音频焦点与其他引擎一致。
 *
 * 这个模型在手机上达不到实时（骁龙 865 约为播放速度的一半），所以按子句
 * 切小段：第一小段尽快出声，后面的段在前一段播放时合成。
 */
export class QwenSpeechEngine implements TTSEngineInterface<QwenSpeechConfig> {
  readonly name = QWEN_ENGINE_ID;

  private config: QwenSpeechConfig | null = null;
  private ready = false;
  private activeSession: EngineStreamSession<QwenAudio> | null = null;
  private chunkProgressCallback: ChunkProgressCallback | null = null;
  private player: NativeAudioPlayer | null = null;

  async getSupport(): Promise<EngineSupport> {
    if (!NativeQwenTts) {
      return {supported: false, reason: 'not-compiled'};
    }
    try {
      return await NativeQwenTts.getSupport();
    } catch (err) {
      return {supported: false, reason: 'probe-failed', detail: String(err)};
    }
  }

  setChunkProgressCallback(callback: ChunkProgressCallback | null): void {
    this.chunkProgressCallback = callback;
  }

  async initialize(config?: QwenSpeechConfig): Promise<void> {
    if (!NativeQwenTts) {
      throw new Error('Qwen3-TTS is not available in this build');
    }
    if (!config?.talkerPath || !config.codecPath) {
      throw new Error('Qwen3-TTS needs talkerPath and codecPath');
    }
    this.ready = false;
    await NativeQwenTts.load(config.talkerPath, config.codecPath);
    this.config = config;
    this.ready = true;
  }

  async isReady(): Promise<boolean> {
    return this.ready;
  }

  /** 朗读一整段文字，播完（或被停止）后返回。 */
  async synthesize(
    input: SpeechInput,
    options?: SynthesisOptions,
  ): Promise<void> {
    if (isPhonemeInput(input)) {
      throw new Error('Qwen3-TTS does not accept phoneme input');
    }
    if (!input || input.trim().length === 0) {
      throw new Error('Text cannot be empty');
    }
    const stream = this.synthesizeStream(options);
    // 先只给第一个子句，让它单独成段、尽快出声；剩下的随后一起给，
    // 由分段器按 maxChunkSize 并成较长的段。
    const firstEnd = findFirstClauseEnd(input);
    if (firstEnd > 0 && firstEnd < input.length) {
      stream.append(input.slice(0, firstEnd));
      stream.append(input.slice(firstEnd));
    } else {
      stream.append(input);
    }
    await stream.finalize();
  }

  synthesizeStream(options?: SynthesisOptions): EngineStreamHandle {
    this.assertReady();
    // 新的朗读开始前，作废上一次还没做完的合成。
    const previous = this.stop();

    const speaker = options?.voiceId ?? '';
    const language = options?.language ?? 'auto';
    const playbackOptions = {
      ducking: options?.ducking ?? this.config?.ducking,
      silentMode: options?.silentMode ?? this.config?.silentMode,
    };
    const mdBuffer =
      options?.stripMarkdown === false
        ? null
        : createMarkdownStreamBuffer({firstChunk: 'clause'});

    let cancelled = false;
    const session = new EngineStreamSession<QwenAudio>({
      synthesizeChunk: async chunkText => {
        await previous;
        if (cancelled) {
          return EMPTY;
        }
        return this.synthesizeChunk(chunkText, speaker, language);
      },
      playAudio: audio => this.playChunk(audio, playbackOptions),
      stopPlayback: () => neuralAudioPlayer.stop(),
      hasAudio: audio => audio.pcm.length > 0,
      onCancel: () => {
        cancelled = true;
        NativeQwenTts?.cancel();
      },
      maxChunkSize: this.config?.maxChunkSize ?? DEFAULT_MAX_CHUNK_SIZE,
      // 整句太长，等不起：第一段按子句切，后面的段由会话按合成速度定长短。
      firstChunk: 'clause',
      onChunkProgress: event => this.chunkProgressCallback?.(event),
    });
    this.activeSession = session;
    const settle = () => {
      if (this.activeSession === session) {
        this.activeSession = null;
      }
    };

    return {
      append: text => {
        if (mdBuffer) {
          const emit = mdBuffer.push(text);
          if (emit) {
            session.append(emit);
          }
        } else {
          session.append(text);
        }
      },
      finalize: async () => {
        if (mdBuffer) {
          const tail = mdBuffer.flush();
          if (tail) {
            session.append(tail);
          }
        }
        try {
          await session.finalize();
        } finally {
          settle();
        }
      },
      cancel: async () => {
        try {
          await session.cancel();
        } finally {
          settle();
        }
      },
    };
  }

  async getAvailableVoices(): Promise<string[]> {
    return [];
  }

  /** 停止播放并取消进行中的合成。不会抛错。 */
  async stop(): Promise<void> {
    const session = this.activeSession;
    this.activeSession = null;
    if (session) {
      // 会话的 cancel 里会通知原生取消并停止播放。
      await session.cancel().catch(() => {});
    }
  }

  async release(): Promise<ReleaseResult> {
    await this.stop();
    this.ready = false;
    try {
      await NativeQwenTts?.release();
      return {success: true, partialRelease: false, errors: []};
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      return {
        success: false,
        partialRelease: false,
        errors: [{component: 'model', error}],
      };
    }
  }

  async destroy(): Promise<void> {
    await this.release();
    this.config = null;
  }

  private assertReady(): void {
    if (!this.ready || !NativeQwenTts) {
      throw new Error('Qwen3-TTS is not initialized');
    }
  }

  private async synthesizeChunk(
    text: string,
    speaker: string,
    language: string,
  ): Promise<QwenAudio> {
    const clean = text.trim();
    if (!SPEAKABLE_RE.test(clean) || !NativeQwenTts) {
      return EMPTY;
    }
    const pcm = await NativeQwenTts.synthesize(clean, speaker, language, '');
    return {pcm};
  }

  private playChunk(
    audio: QwenAudio,
    options: {ducking?: boolean; silentMode?: 'obey' | 'respect' | 'ignore'},
  ): Promise<void> {
    const player = this.getPlayer();
    return neuralAudioPlayer.playNative(() =>
      player.playAudio(audio.pcm, {
        sampleRate: SAMPLE_RATE,
        channels: 1,
        ducking: options.ducking,
        silentMode: options.silentMode,
      }),
    );
  }

  /** 语音库的原生播放器；它只从包内部导出，这里按模块名取同一个实例。 */
  private getPlayer(): NativeAudioPlayer {
    if (!this.player) {
      this.player = TurboModuleRegistry.getEnforcing(
        'RNSpeech',
      ) as unknown as NativeAudioPlayer;
    }
    return this.player;
  }
}

declare module '@pocketpalai/react-native-speech' {
  interface CustomEngineConfigs {
    qwen: QwenSpeechConfig;
  }
}
