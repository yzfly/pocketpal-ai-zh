import {Buffer} from 'buffer';
import * as RNFS from '@dr.pogodin/react-native-fs';
import {initLlama} from '../../../../llm';
import {ASR_MODEL_VERSION, ASR_TIERS} from '../../../constants';
import {WhisperAsrEngine} from '../index';

describe('Qwen3-ASR', () => {
  const tier = 'qwen3-0.6b';
  const manifest = ASR_TIERS[tier];
  let engine: WhisperAsrEngine;
  beforeEach(() => {
    jest.clearAllMocks();
    engine = new WhisperAsrEngine();
    (RNFS.exists as jest.Mock).mockResolvedValue(true);
    (RNFS.readFile as jest.Mock).mockResolvedValue(
      JSON.stringify({version: ASR_MODEL_VERSION}),
    );
    (RNFS.downloadFile as jest.Mock).mockReturnValue({
      promise: Promise.resolve({statusCode: 200}),
    });
  });

  const makeContext = () => ({
    initMultimodal: jest.fn().mockResolvedValue(true),
    getMultimodalSupport: jest.fn().mockResolvedValue({audio: true}),
    release: jest.fn().mockResolvedValue(undefined),
  });

  it('ignores stale dictation cleanup while voice mode is preparing', async () => {
    const context = makeContext();
    (initLlama as jest.Mock).mockResolvedValueOnce(context);
    const closeDictation = engine.claim();
    const closeVoice = engine.claim();
    const ready = engine.preload(tier);
    await closeDictation();
    await ready;
    expect(context.release).not.toHaveBeenCalled();
    await closeVoice();
    expect(context.release).toHaveBeenCalledTimes(1);
  });

  it('reopens after cancellation without adopting an obsolete load', async () => {
    const first = makeContext(),
      second = makeContext();
    let resolve!: (ctx: typeof first) => void;
    (initLlama as jest.Mock)
      .mockReturnValueOnce(
        new Promise(done => {
          resolve = done;
        }),
      )
      .mockResolvedValueOnce(second);
    const close = engine.claim();
    const old = engine.preload(tier);
    await new Promise(done => setImmediate(done));
    await close();
    const exit = engine.claim();
    const ready = engine.preload(tier);
    resolve(first);
    await expect(old).rejects.toThrow('released');
    await ready;
    expect(first.release).toHaveBeenCalledTimes(1);
    expect(second.release).not.toHaveBeenCalled();
    await exit();
  });

  it('reuses a warm model and cancels the old idle timer on handoff', async () => {
    jest.useFakeTimers();
    try {
      const context = makeContext();
      (initLlama as jest.Mock).mockResolvedValueOnce(context);
      const close = engine.claim();
      await engine.preload(tier);
      await close(true);
      const next = engine.claim();
      await engine.preload(tier);
      jest.advanceTimersByTime(21000);
      expect(initLlama).toHaveBeenCalledTimes(1);
      expect(context.release).not.toHaveBeenCalled();
      await next(true);
      jest.advanceTimersByTime(21000);
      await engine.release();
      expect(context.release).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('requires the projector even with a version sentinel', async () => {
    (RNFS.exists as jest.Mock).mockImplementation(
      async path => !path.includes('mmproj'),
    );
    expect(await engine.isInstalled(tier)).toBe(false);
  });

  it('commits only after both files pass verification', async () => {
    (RNFS.hash as jest.Mock)
      .mockResolvedValueOnce(manifest.sha256)
      .mockResolvedValueOnce(manifest.projector?.sha256);
    await engine.downloadModel(tier);
    expect(RNFS.hash).toHaveBeenCalledTimes(2);
    expect(RNFS.writeFile).toHaveBeenCalledTimes(1);
  });

  it('removes the bundle if the projector is corrupt', async () => {
    (RNFS.hash as jest.Mock)
      .mockResolvedValueOnce(manifest.sha256)
      .mockResolvedValue('wrong');
    await expect(engine.downloadModel(tier)).rejects.toThrow(
      'Checksum mismatch',
    );
    expect(RNFS.writeFile).not.toHaveBeenCalled();
    expect(RNFS.unlink).toHaveBeenCalledWith(
      expect.stringContaining('/asr/qwen3-0.6b'),
    );
  });

  it('releases the context if the projector cannot encode audio', async () => {
    const context = {
      initMultimodal: jest.fn().mockResolvedValue(true),
      getMultimodalSupport: jest.fn().mockResolvedValue({audio: false}),
      release: jest.fn().mockResolvedValue(undefined),
    };
    (initLlama as jest.Mock).mockResolvedValue(context);
    await expect(engine.preload(tier)).rejects.toThrow('audio projector');
    expect(context.release).toHaveBeenCalledTimes(1);
  });

  it('wraps PCM in WAV, handles auto and forced language, releases the model', async () => {
    const context = {
      initMultimodal: jest.fn().mockResolvedValue(true),
      getMultimodalSupport: jest.fn().mockResolvedValue({audio: true}),
      completion: jest
        .fn()
        .mockResolvedValueOnce({text: 'language Chinese<asr_text>你好（测试）'})
        .mockResolvedValueOnce({text: 'Hello'}),
      release: jest.fn().mockResolvedValue(undefined),
    };
    (initLlama as jest.Mock).mockResolvedValue(context);
    expect(await engine.transcribe('AQACAA==', {tier})).toEqual({
      text: '你好（测试）',
      language: 'zh',
    });
    const wav = Buffer.from(
      context.completion.mock.calls[0][0].media_paths[0].split(',')[1],
      'base64',
    );
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.readUInt32LE(24)).toBe(16000);
    expect(wav.subarray(44).toString('base64')).toBe('AQACAA==');
    expect(await engine.transcribe('AQACAA==', {tier, language: 'en'})).toEqual(
      {text: 'Hello', language: 'en'},
    );
    expect(context.completion.mock.calls[1][0].prompt).toMatch(
      /language English<asr_text>$/,
    );
    await engine.release();
    expect(context.release).toHaveBeenCalledTimes(1);
  });
});
