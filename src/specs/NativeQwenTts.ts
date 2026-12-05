import type {TurboModule} from 'react-native';
import {TurboModuleRegistry} from 'react-native';

export interface QwenTtsSupport {
  supported: boolean;
  /** 'ok' | 'abi' | 'cpu' | 'library' */
  reason: string;
}

/** 口袋AI：Qwen3-TTS 原生推理（qwentts.cpp），仅 Android arm64。 */
export interface Spec extends TurboModule {
  /** 这台手机能不能跑：不加载模型，不会抛错。 */
  getSupport(): Promise<QwenTtsSupport>;
  /** 加载两个 GGUF（语音模型 + 音频编解码器）。已加载时先释放。 */
  load(talkerPath: string, codecPath: string): Promise<void>;
  /**
   * 合成一段文字，返回 24 kHz 单声道 16 位 PCM 的 base64。
   * 被 `cancel()` 取消时返回空字符串。
   */
  synthesize(
    text: string,
    speaker: string,
    language: string,
    instruct: string,
  ): Promise<string>;
  /** 取消正在进行和排队中的合成。 */
  cancel(): void;
  /** 释放模型占用的内存。 */
  release(): Promise<void>;
}

export default TurboModuleRegistry.get<Spec>('QwenTtsModule');
