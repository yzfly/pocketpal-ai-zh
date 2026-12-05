/**
 * Jest mock for `@pocketpalai/react-native-speech/engine-sdk`.
 *
 * `EngineStreamSession` is a small working stand-in: each `append` is one
 * chunk, synthesized then played in order when `finalize` runs. Enough to
 * exercise an add-on engine's callbacks without the real chunker.
 */

interface SessionConfig {
  synthesizeChunk: (text: string) => Promise<unknown>;
  playAudio: (audio: unknown) => Promise<void>;
  stopPlayback: () => Promise<void>;
  hasAudio?: (audio: unknown) => boolean;
  onCancel?: () => void;
  onChunkProgress?: (event: unknown) => void;
  maxChunkSize: number;
  firstChunk?: string;
}

const createdSessions: EngineStreamSession[] = [];

export class EngineStreamSession {
  chunks: string[] = [];
  cancelled = false;

  constructor(public config: SessionConfig) {
    createdSessions.push(this);
  }

  append(text: string) {
    if (!this.cancelled) {
      this.chunks.push(text);
    }
  }

  async finalize() {
    let offset = 0;
    for (let i = 0; i < this.chunks.length; i++) {
      if (this.cancelled) {
        return;
      }
      const text = this.chunks[i]!;
      const audio = await this.config.synthesizeChunk(text);
      if (this.cancelled) {
        return;
      }
      if (this.config.hasAudio && !this.config.hasAudio(audio)) {
        offset += text.length;
        continue;
      }
      this.config.onChunkProgress?.({
        id: 0,
        chunkIndex: i,
        totalChunks: 0,
        chunkText: text,
        textRange: {start: offset, end: offset + text.length},
        progress: 0,
      });
      offset += text.length;
      await this.config.playAudio(audio);
    }
  }

  async cancel() {
    if (this.cancelled) {
      return;
    }
    this.cancelled = true;
    this.config.onCancel?.();
    await this.config.stopPlayback();
  }
}

/** Test helper: sessions created since the last reset. */
export const __getCreatedSessions = (): EngineStreamSession[] =>
  createdSessions;

/** Test helper: clear session history between tests. */
export const __resetCreatedSessions = () => {
  createdSessions.length = 0;
};

export const neuralAudioPlayer = {
  play: jest.fn().mockResolvedValue(undefined),
  playNative: jest.fn((start: () => Promise<void>) => start()),
  stop: jest.fn().mockResolvedValue(undefined),
};

/** First `，` or sentence end, exclusive end index; 0 when there is none. */
export const findFirstClauseEnd = (text: string): number => {
  const m = /[，。！？,.!?]/.exec(text);
  return m ? m.index + 1 : 0;
};

export const stripMarkdown = (text: string): string => text;

export const TextChunker = {
  chunkBySentences: (text: string) => [
    {text, startIndex: 0, endIndex: text.length},
  ],
};
