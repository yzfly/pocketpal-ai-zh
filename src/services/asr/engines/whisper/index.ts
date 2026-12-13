import {Platform} from 'react-native';

import * as RNFS from '@dr.pogodin/react-native-fs';
import {initWhisper, type WhisperContext} from 'whisper.rn';

import {applyHfMirror} from '../../../../config';

import {
  ASR_MODEL_VERSION,
  ASR_PARENT_SUBDIR,
  ASR_TIERS,
  ASR_VERSION_SENTINEL_FILENAME,
} from '../../constants';
import type {
  AsrEngine,
  AsrProgressCallback,
  AsrTier,
  AsrTranscript,
} from '../../types';
import {initQwenAsr} from '../qwen';

type RecognitionContext =
  | WhisperContext
  | Awaited<ReturnType<typeof initQwenAsr>>;

// Whisper writes non-speech as bracketed tags such as "[Music]",
// "[BLANK_AUDIO]" or "(music)", and whisper.rn has no option to suppress them.
const NON_SPEECH_TAG = /\[[^\]]*\]|\([^)]*\)/g;

function stripNonSpeechTags(text: string): string {
  return text.replace(NON_SPEECH_TAG, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * The voice pipeline shares one active recognition context. Whisper uses
 * a single GGML file. Qwen3-ASR also needs a matching audio projector.
 * Both use the same verified download, sentinel and release lifecycle.
 */
export class WhisperAsrEngine implements AsrEngine {
  private context: RecognitionContext | null = null;
  private loadedTier: AsrTier | null = null;
  private loading: {
    tier: AsrTier;
    generation: number;
    promise: Promise<RecognitionContext>;
  } | null = null;
  // Bumped by release(); a load that finishes after a release frees its
  // context instead of keeping it.
  private generation = 0;
  private stopTranscription: (() => Promise<void>) | null = null;
  private inFlight: Promise<unknown> | null = null;

  private owner = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private releasing: Promise<void> | null = null;

  private clearIdleTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  // A delayed dictation cleanup must never tear down a newer voice session.
  claim() {
    this.clearIdleTimer();
    const owner = ++this.owner;
    return async (keepWarm = false) => {
      if (owner !== this.owner) {
        return;
      }
      this.clearIdleTimer();
      if (keepWarm && this.context && !this.inFlight) {
        this.idleTimer = setTimeout(() => {
          if (owner === this.owner) {
            this.release().catch(err =>
              console.warn('[ASR] idle release failed', err),
            );
          }
        }, 20000);
      } else {
        await this.release();
      }
    };
  }

  async releaseIdle() {
    if (this.idleTimer) {
      await this.release();
    }
  }

  private getRoot(): string {
    return Platform.OS === 'ios'
      ? `${RNFS.LibraryDirectoryPath}/Application Support`
      : RNFS.DocumentDirectoryPath;
  }

  private getParentDir(): string {
    return `${this.getRoot()}/${ASR_PARENT_SUBDIR}`;
  }

  private getTierDir(tier: AsrTier): string {
    return `${this.getParentDir()}/${tier}`;
  }

  private getModelPath(tier: AsrTier): string {
    return `${this.getTierDir(tier)}/${ASR_TIERS[tier].modelFilename}`;
  }

  private getSentinelPath(tier: AsrTier): string {
    return `${this.getTierDir(tier)}/${ASR_VERSION_SENTINEL_FILENAME}`;
  }

  async isInstalled(tier: AsrTier): Promise<boolean> {
    try {
      if (!(await RNFS.exists(this.getModelPath(tier)))) {
        return false;
      }
      const projector = ASR_TIERS[tier].projector;
      if (
        projector &&
        !(await RNFS.exists(
          `${this.getTierDir(tier)}/${projector.modelFilename}`,
        ))
      ) {
        return false;
      }
      return this.isSentinelAtCurrentVersion(tier);
    } catch (err) {
      console.warn('[WhisperAsrEngine] isInstalled check failed:', err);
      return false;
    }
  }

  private async isSentinelAtCurrentVersion(tier: AsrTier): Promise<boolean> {
    try {
      const sentinelPath = this.getSentinelPath(tier);
      if (!(await RNFS.exists(sentinelPath))) {
        return false;
      }
      const raw = await RNFS.readFile(sentinelPath);
      const parsed = JSON.parse(raw) as {version?: unknown};
      return parsed.version === ASR_MODEL_VERSION;
    } catch (err) {
      console.warn('[WhisperAsrEngine] sentinel check failed:', err);
      return false;
    }
  }

  async reclaimLegacySpace(tier: AsrTier): Promise<void> {
    if (await this.isSentinelAtCurrentVersion(tier)) {
      return;
    }
    const tierDir = this.getTierDir(tier);
    if (await RNFS.exists(tierDir)) {
      await RNFS.unlink(tierDir).catch(() => {});
    }
  }

  async downloadModel(
    tier: AsrTier,
    onProgress?: AsrProgressCallback,
  ): Promise<void> {
    const manifest = ASR_TIERS[tier];
    const parentDir = this.getParentDir();
    const tierDir = this.getTierDir(tier);

    // Create parent `asr/` with iOS backup exclusion, then the tier dir.
    // RNFS ignores NSURLIsExcludedFromBackupKey on Android; the Android
    // exclusion lives in backup_rules XML.
    await RNFS.mkdir(parentDir, {NSURLIsExcludedFromBackupKey: true});
    await RNFS.mkdir(tierDir, {NSURLIsExcludedFromBackupKey: true});

    try {
      const {projector, estimatedBytes} = manifest;
      const mainBytes = estimatedBytes - (projector?.estimatedBytes ?? 0);
      await this.downloadVerified(
        {...manifest, estimatedBytes: mainBytes},
        tier,
        progress => onProgress?.((progress * mainBytes) / estimatedBytes),
      );
      if (projector) {
        await this.downloadVerified(
          {...projector, mirrorUrls: []},
          tier,
          progress =>
            onProgress?.(
              (mainBytes + progress * projector.estimatedBytes) /
                estimatedBytes,
            ),
        );
      }

      // Version sentinel is the FINAL disk write: if the process is killed
      // before this, isInstalled() reports false and the download is cleanly
      // redone — an interrupted install never looks installed.
      await RNFS.writeFile(
        this.getSentinelPath(tier),
        JSON.stringify({version: ASR_MODEL_VERSION}),
      );

      onProgress?.(1);
    } catch (err) {
      try {
        if (await RNFS.exists(tierDir)) {
          await RNFS.unlink(tierDir);
        }
      } catch (cleanupErr) {
        console.warn(
          '[WhisperAsrEngine] partial-download cleanup failed:',
          cleanupErr,
        );
      }
      throw err;
    }
  }

  /**
   * 口袋AI：依次尝试 hf-mirror/HF 和 ModelScope 备用源，每个源下载后校验
   * SHA-256，校验不过就删掉换下一个。全部失败时抛出最后一个错误。
   */
  private async downloadVerified(
    manifest: Pick<
      (typeof ASR_TIERS)[AsrTier],
      'modelFilename' | 'modelUrl' | 'mirrorUrls' | 'sha256' | 'estimatedBytes'
    >,
    tier: AsrTier,
    onProgress?: AsrProgressCallback,
  ): Promise<void> {
    const modelPath = `${this.getTierDir(tier)}/${manifest.modelFilename}`;
    const sources = new Set([
      applyHfMirror(manifest.modelUrl),
      ...manifest.mirrorUrls,
    ]);
    if (ASR_TIERS[tier].projector) {
      sources.add(manifest.modelUrl);
    }
    let lastError: Error = new Error(
      `Failed to download ${manifest.modelFilename}`,
    );
    for (const fromUrl of sources) {
      try {
        const result = await RNFS.downloadFile({
          fromUrl,
          toFile: modelPath,
          background: false,
          discretionary: false,
          cacheable: false,
          progressInterval: 500,
          progress: res => {
            if (!onProgress) {
              return;
            }
            const contentLength = res.contentLength || manifest.estimatedBytes;
            onProgress(Math.min(1, res.bytesWritten / contentLength));
          },
        }).promise;
        if (result.statusCode !== 200) {
          throw new Error(
            `Failed to download ${manifest.modelFilename}: HTTP ${result.statusCode}`,
          );
        }
        const digest = await RNFS.hash(modelPath, 'sha256');
        if (digest?.toLowerCase() !== manifest.sha256) {
          throw new Error(
            `Checksum mismatch for ${manifest.modelFilename} from ${fromUrl}`,
          );
        }
        return;
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        console.warn('[WhisperAsrEngine] source failed:', lastError.message);
        await RNFS.unlink(modelPath).catch(() => {});
      }
    }
    throw lastError;
  }

  async deleteModel(tier: AsrTier): Promise<void> {
    try {
      if (this.loadedTier === tier) {
        await this.release();
      }
      const tierDir = this.getTierDir(tier);
      if (await RNFS.exists(tierDir)) {
        await RNFS.unlink(tierDir);
      }
    } catch (err) {
      console.warn('[WhisperAsrEngine] deleteModel failed:', err);
    }
  }

  private ensureContext(tier: AsrTier): Promise<RecognitionContext> {
    this.clearIdleTimer();
    if (this.releasing) {
      return this.releasing.then(() => this.ensureContext(tier));
    }
    if (this.context && this.loadedTier === tier) {
      return Promise.resolve(this.context);
    }
    if (
      this.loading?.tier === tier &&
      this.loading.generation === this.generation
    ) {
      return this.loading.promise;
    }
    const previous = this.loading?.promise;
    const generation = this.generation;
    const promise = (async () => {
      await previous?.catch(() => {});
      if (generation !== this.generation) {
        throw new Error('ASR load cancelled');
      }
      await this.releaseContext();
      const projector = ASR_TIERS[tier].projector;
      const context = projector
        ? await initQwenAsr(
            this.getModelPath(tier),
            `${this.getTierDir(tier)}/${projector.modelFilename}`,
          )
        : await initWhisper({
            filePath: this.getModelPath(tier),
            // CoreML sidecar is an optional accelerator; absence degrades to the
            // GGUF CPU path. Falling back to CPU never blocks transcription.
            useCoreMLIos: Platform.OS === 'ios',
          });
      if (generation !== this.generation) {
        await context.release().catch(() => {});
        throw new Error('ASR context released while loading');
      }
      this.context = context;
      this.loadedTier = tier;
      return context;
    })();
    const loading = {tier, promise, generation};
    this.loading = loading;
    promise
      .finally(() => {
        if (this.loading === loading) {
          this.loading = null;
        }
      })
      .catch(() => {});
    return promise;
  }

  /** Loads the `tier` context ahead of the first transcription. */
  async preload(tier: AsrTier): Promise<void> {
    await this.ensureContext(tier);
  }

  async transcribe(
    pcmBase64Int16: string,
    opts: {tier: AsrTier; language?: string; prompt?: string},
  ): Promise<AsrTranscript> {
    const {tier} = opts;
    if (!(await this.isInstalled(tier))) {
      throw new Error(`ASR model not installed for tier ${tier}`);
    }
    const context = await this.ensureContext(tier);
    // transcribeData decodes the buffer as signed 16-bit PCM, whatever
    // whisper.rn's own doc comment says.
    const {stop, promise} = context.transcribeData(pcmBase64Int16, {
      language: opts.language ?? 'auto',
      prompt: opts.prompt,
    });
    this.stopTranscription = stop;
    this.inFlight = promise;
    try {
      const result = await promise;
      return result.isAborted
        ? {text: '', language: ''}
        : {
            text: ASR_TIERS[tier].projector
              ? result.result
              : stripNonSpeechTags(result.result),
            language: result.language ?? '',
          };
    } finally {
      this.stopTranscription = null;
      if (this.inFlight === promise) {
        this.inFlight = null;
      }
    }
  }

  async cancelTranscription(): Promise<void> {
    await this.stopTranscription?.();
  }

  /** Stops an in-flight decode and waits for it before freeing the context. */
  release(): Promise<void> {
    this.clearIdleTimer();
    if (this.releasing) {
      return this.releasing;
    }
    this.generation++;
    // Let a cancelled load dispose its own result. Only a subsequent load
    // waits for it, so closing a session never blocks on initialization.
    this.releasing = (async () => {
      await this.stopTranscription?.().catch(() => {});
      await this.inFlight?.catch(() => {});
      await this.releaseContext();
    })().finally(() => {
      this.releasing = null;
    });
    return this.releasing;
  }

  private async releaseContext(): Promise<void> {
    const context = this.context;
    this.context = null;
    this.loadedTier = null;
    if (context) {
      try {
        await context.release();
      } catch (err) {
        console.warn('[WhisperAsrEngine] release failed:', err);
      }
    }
  }
}

export const whisperAsrEngine = new WhisperAsrEngine();
