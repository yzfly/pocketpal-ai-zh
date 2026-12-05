import {TurboModuleRegistry} from 'react-native';

import NativeQwenTts from '../../../../../specs/NativeQwenTts';
import {QwenSpeechEngine} from '../QwenSpeechEngine';

const sdk = require('@pocketpalai/react-native-speech/engine-sdk');
const native = NativeQwenTts as unknown as {
  getSupport: jest.Mock;
  load: jest.Mock;
  synthesize: jest.Mock;
  cancel: jest.Mock;
  release: jest.Mock;
};

const CONFIG = {talkerPath: '/m/talker.gguf', codecPath: '/m/codec.gguf'};

describe('QwenSpeechEngine', () => {
  const playAudio = jest.fn().mockResolvedValue(undefined);

  beforeEach(() => {
    jest.clearAllMocks();
    sdk.__resetCreatedSessions();
    native.synthesize.mockResolvedValue('AAAA');
    jest
      .spyOn(TurboModuleRegistry, 'getEnforcing')
      .mockReturnValue({playAudio} as any);
  });

  const ready = async () => {
    const engine = new QwenSpeechEngine();
    await engine.initialize(CONFIG);
    return engine;
  };

  it('reports the native probe result', async () => {
    native.getSupport.mockResolvedValueOnce({supported: true, reason: 'ok'});
    await expect(new QwenSpeechEngine().getSupport()).resolves.toEqual({
      supported: true,
      reason: 'ok',
    });
  });

  it('never throws from getSupport when the probe fails', async () => {
    native.getSupport.mockRejectedValueOnce(new Error('boom'));
    const support = await new QwenSpeechEngine().getSupport();
    expect(support.supported).toBe(false);
  });

  it('loads both model files on initialize', async () => {
    const engine = new QwenSpeechEngine();
    await expect(engine.isReady()).resolves.toBe(false);
    await engine.initialize(CONFIG);
    expect(native.load).toHaveBeenCalledWith('/m/talker.gguf', '/m/codec.gguf');
    await expect(engine.isReady()).resolves.toBe(true);
  });

  it('rejects initialize without model paths and stays not ready', async () => {
    const engine = new QwenSpeechEngine();
    await expect(engine.initialize(undefined)).rejects.toThrow('talkerPath');
    await expect(engine.isReady()).resolves.toBe(false);
  });

  it('refuses to synthesize before initialize', async () => {
    await expect(new QwenSpeechEngine().synthesize('你好')).rejects.toThrow(
      'not initialized',
    );
  });

  it('rejects empty text and phoneme input', async () => {
    const engine = await ready();
    await expect(engine.synthesize('   ')).rejects.toThrow('empty');
    await expect(engine.synthesize({phonemes: 'nǐ hǎo'})).rejects.toThrow(
      'phoneme',
    );
  });

  it('speaks the first clause on its own, then the rest, with the chosen speaker', async () => {
    const engine = await ready();
    await engine.synthesize('你好呀，我是口袋AI。很高兴认识你。', {
      voiceId: 'serena',
    });

    expect(native.synthesize.mock.calls).toEqual([
      ['你好呀，', 'serena', 'auto', ''],
      ['我是口袋AI。很高兴认识你。', 'serena', 'auto', ''],
    ]);
    expect(playAudio).toHaveBeenCalledTimes(2);
    expect(playAudio).toHaveBeenCalledWith(
      'AAAA',
      expect.objectContaining({sampleRate: 24000, channels: 1}),
    );
  });

  it('always starts at a clause, whatever the caller asks for', async () => {
    const engine = await ready();
    engine.synthesizeStream({voiceId: 'vivian', firstChunk: 'sentence'});
    expect(sdk.__getCreatedSessions()[0].config.firstChunk).toBe('clause');
  });

  it('skips chunks with nothing to say', async () => {
    const engine = await ready();
    const stream = engine.synthesizeStream({voiceId: 'vivian'});
    stream.append('……！');
    stream.append('😀');
    stream.append('好的。');
    await stream.finalize();

    expect(native.synthesize).toHaveBeenCalledTimes(1);
    expect(native.synthesize).toHaveBeenCalledWith(
      '好的。',
      'vivian',
      'auto',
      '',
    );
    expect(playAudio).toHaveBeenCalledTimes(1);
  });

  it('does not play a chunk the native side cancelled', async () => {
    const engine = await ready();
    native.synthesize.mockResolvedValueOnce('');
    const stream = engine.synthesizeStream({voiceId: 'vivian'});
    stream.append('第一句。');
    await stream.finalize();
    expect(playAudio).not.toHaveBeenCalled();
  });

  it('forwards chunk progress to the registered callback', async () => {
    const engine = await ready();
    const onProgress = jest.fn();
    engine.setChunkProgressCallback(onProgress);
    await engine.synthesize('你好。');
    expect(onProgress).toHaveBeenCalledWith(
      expect.objectContaining({chunkText: '你好。'}),
    );
  });

  it('stop cancels native synthesis and playback', async () => {
    const engine = await ready();
    const stream = engine.synthesizeStream({voiceId: 'vivian'});
    stream.append('你好。');
    await engine.stop();

    expect(native.cancel).toHaveBeenCalledTimes(1);
    expect(sdk.neuralAudioPlayer.stop).toHaveBeenCalledTimes(1);
    await stream.finalize();
    expect(native.synthesize).not.toHaveBeenCalled();
  });

  it('starting a new stream cancels the previous one', async () => {
    const engine = await ready();
    engine.synthesizeStream({voiceId: 'vivian'});
    engine.synthesizeStream({voiceId: 'vivian'});
    const [first, second] = sdk.__getCreatedSessions();
    expect(first.cancelled).toBe(true);
    expect(second.cancelled).toBe(false);
  });

  it('stop is safe when nothing is playing', async () => {
    const engine = await ready();
    await expect(engine.stop()).resolves.toBeUndefined();
    expect(native.cancel).not.toHaveBeenCalled();
  });

  it('release frees the model and requires initialize again', async () => {
    const engine = await ready();
    const result = await engine.release();
    expect(result.success).toBe(true);
    expect(native.release).toHaveBeenCalledTimes(1);
    await expect(engine.isReady()).resolves.toBe(false);
    expect(() => engine.synthesizeStream()).toThrow('not initialized');
  });

  it('reports a failed release without throwing', async () => {
    const engine = await ready();
    native.release.mockRejectedValueOnce(new Error('busy'));
    const result = await engine.release();
    expect(result.success).toBe(false);
    expect(result.errors[0]!.error.message).toBe('busy');
  });
});
