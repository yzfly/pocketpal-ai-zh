import {Platform} from 'react-native';

import * as RNFS from '@dr.pogodin/react-native-fs';
import Speech from '@pocketpalai/react-native-speech';
import type {EngineSupport} from '@pocketpalai/react-native-speech';

import {
  QWEN_CODEC_FILENAME,
  QWEN_MODEL_BASE_URL,
  QWEN_MODEL_FILES,
  QWEN_MODEL_SUBDIR,
  QWEN_TALKER_FILENAME,
  TTS_PARENT_SUBDIR,
} from '../../constants';
import {ttsRuntime} from '../../runtime';
import {createEngineStreamingHandle} from '../../streamingHandle';
import type {
  NeuralEngine,
  StreamOptions,
  StreamingHandle,
  Voice,
} from '../../types';
import {QWEN_ENGINE_ID, QwenSpeechEngine} from './QwenSpeechEngine';
import {QWEN_VOICES} from './voices';

Speech.registerEngine(new QwenSpeechEngine());

/** 这台手机能不能跑 Qwen3-TTS：不加载模型，不会抛错。 */
export const getQwenSupport = (): Promise<EngineSupport> =>
  Speech.getEngineSupport(QWEN_ENGINE_ID);

/**
 * 口袋AI：Qwen3-TTS 引擎（0.6B CustomVoice，9 个音色）。
 *
 * 音质和自然度是几个本地引擎里最好的，代价是体积大（约 820 MB）、
 * 合成慢：手机上生成速度跟不上播放速度，句子之间会有停顿。
 * 仅 Android arm64；推理在 QwenTtsModule（qwentts.cpp）里完成。
 */
export class QwenEngine implements NeuralEngine {
  readonly id = 'qwen' as const;

  private getRoot(): string {
    return Platform.OS === 'ios'
      ? `${RNFS.LibraryDirectoryPath}/Application Support`
      : RNFS.DocumentDirectoryPath;
  }

  getModelPath(): string {
    return `${this.getRoot()}/${QWEN_MODEL_SUBDIR}`;
  }

  private getFilePath(filename: string): string {
    return `${this.getModelPath()}/${filename}`;
  }

  /** 下载完成并通过校验后才写入，`isInstalled` 只认它。 */
  private getMarkerPath(): string {
    return this.getFilePath('installed.json');
  }

  async isInstalled(): Promise<boolean> {
    try {
      if (!(await RNFS.exists(this.getMarkerPath()))) {
        return false;
      }
      for (const file of QWEN_MODEL_FILES) {
        if (!(await RNFS.exists(this.getFilePath(file.name)))) {
          return false;
        }
      }
      return true;
    } catch (err) {
      console.warn('[QwenEngine] isInstalled check failed:', err);
      return false;
    }
  }

  async getVoices(): Promise<Voice[]> {
    return QWEN_VOICES;
  }

  async downloadModel(onProgress?: (progress: number) => void): Promise<void> {
    const modelDir = this.getModelPath();
    await RNFS.mkdir(`${this.getRoot()}/${TTS_PARENT_SUBDIR}`, {
      NSURLIsExcludedFromBackupKey: true,
    });
    await RNFS.mkdir(modelDir, {NSURLIsExcludedFromBackupKey: true});
    await RNFS.unlink(this.getMarkerPath()).catch(() => {});

    const totalBytes = QWEN_MODEL_FILES.reduce((sum, f) => sum + f.size, 0);
    // 下载占进度的 95%，校验占 5%
    const downloadWeight = 0.95;
    let doneBytes = 0;

    try {
      for (const file of QWEN_MODEL_FILES) {
        const dest = this.getFilePath(file.name);
        // 上次已经下好且校验通过的文件不再重下（另一个文件失败后重试时）
        if (!(await this.isIntact(dest, file))) {
          const result = await RNFS.downloadFile({
            fromUrl: `${QWEN_MODEL_BASE_URL}/${file.name}`,
            toFile: dest,
            background: false,
            discretionary: false,
            cacheable: false,
            progressInterval: 500,
            progress: res => {
              const written = Math.min(file.size, res.bytesWritten);
              onProgress?.(
                Math.min(
                  downloadWeight,
                  ((doneBytes + written) / totalBytes) * downloadWeight,
                ),
              );
            },
          }).promise;
          if (result.statusCode !== 200) {
            throw new Error(
              `Failed to download ${file.name}: HTTP ${result.statusCode}`,
            );
          }
          if (!(await this.isIntact(dest, file))) {
            throw new Error(`Downloaded ${file.name} failed verification`);
          }
        }
        doneBytes += file.size;
        onProgress?.((doneBytes / totalBytes) * downloadWeight);
      }
    } catch (err) {
      // 只删坏掉的文件，校验通过的留着，重试时不用重下
      for (const file of QWEN_MODEL_FILES) {
        const dest = this.getFilePath(file.name);
        if (!(await this.isIntact(dest, file).catch(() => false))) {
          await RNFS.unlink(dest).catch(() => {});
        }
      }
      throw err;
    }

    await RNFS.writeFile(
      this.getMarkerPath(),
      JSON.stringify({files: QWEN_MODEL_FILES.map(f => f.name)}, null, 2),
    );
    onProgress?.(1);
  }

  private async isIntact(
    path: string,
    file: {size: number; sha256: string},
  ): Promise<boolean> {
    if (!(await RNFS.exists(path))) {
      return false;
    }
    const stat = await RNFS.stat(path);
    if (Number(stat.size) !== file.size) {
      return false;
    }
    const hash = await RNFS.hash(path, 'sha256');
    return hash.toLowerCase() === file.sha256;
  }

  async deleteModel(): Promise<void> {
    try {
      if (await RNFS.exists(this.getModelPath())) {
        await RNFS.unlink(this.getModelPath());
      }
    } catch (err) {
      console.warn('[QwenEngine] deleteModel failed:', err);
    }
  }

  async loadInto(): Promise<void> {
    await Speech.initialize({
      engine: QWEN_ENGINE_ID,
      talkerPath: this.getFilePath(QWEN_TALKER_FILENAME),
      codecPath: this.getFilePath(QWEN_CODEC_FILENAME),
      silentMode: 'obey',
      ducking: true,
    });
  }

  async play(text: string, voice: Voice): Promise<void> {
    if (!(await this.isInstalled())) {
      throw new Error('Qwen3-TTS model is not installed');
    }
    await ttsRuntime.acquire(this, () => Speech.speak(text, voice.id));
  }

  playStreaming(
    voice: Voice,
    waitFor?: Promise<void>,
    streamOpts?: StreamOptions,
  ): StreamingHandle {
    return createEngineStreamingHandle(this, voice.id, streamOpts, waitFor);
  }

  async stop(): Promise<void> {
    await Speech.stop();
  }
}
