import {Platform} from 'react-native';
import * as RNFS from '@dr.pogodin/react-native-fs';
import Speech from '@pocketpalai/react-native-speech';

import {QwenEngine} from '..';
import {
  QWEN_CODEC_FILENAME,
  QWEN_MODEL_BASE_URL,
  QWEN_MODEL_FILES,
  QWEN_TALKER_FILENAME,
} from '../../../constants';
import {ttsRuntime} from '../../../runtime';
import {QWEN_VOICES} from '../voices';

const DIR = '/path/to/documents/tts/qwen3';
const MARKER = `${DIR}/installed.json`;

/** Simulated disk: path → {size, sha256}. */
type Disk = Map<string, {size: number; sha256: string}>;

const good = (name: string) => {
  const file = QWEN_MODEL_FILES.find(f => f.name === name)!;
  return {size: file.size, sha256: file.sha256};
};

const mountDisk = (disk: Disk) => {
  (RNFS.exists as jest.Mock).mockImplementation(async (p: string) =>
    disk.has(p),
  );
  (RNFS.stat as jest.Mock).mockImplementation(async (p: string) => ({
    size: disk.get(p)!.size,
  }));
  (RNFS.hash as jest.Mock).mockImplementation(
    async (p: string) => disk.get(p)!.sha256,
  );
  (RNFS.unlink as jest.Mock).mockImplementation(async (p: string) => {
    disk.delete(p);
  });
  (RNFS.writeFile as jest.Mock).mockImplementation(async (p: string) => {
    disk.set(p, {size: 1, sha256: ''});
  });
};

/** Each download writes whatever `produce` returns for that file name. */
const mountDownloads = (
  disk: Disk,
  produce: (name: string) => {size: number; sha256: string} | number,
) => {
  (RNFS.downloadFile as jest.Mock).mockImplementation(
    ({toFile}: {toFile: string}) => {
      const name = toFile.split('/').pop()!;
      const result = produce(name);
      if (typeof result === 'number') {
        return {promise: Promise.resolve({statusCode: result})};
      }
      disk.set(toFile, result);
      return {promise: Promise.resolve({statusCode: 200})};
    },
  );
};

describe('QwenEngine', () => {
  let disk: Disk;

  beforeEach(() => {
    jest.clearAllMocks();
    (RNFS as any).__resetMockState?.();
    Object.defineProperty(Platform, 'OS', {
      configurable: true,
      get: () => 'android',
    });
    ttsRuntime._resetForTests();
    disk = new Map();
    mountDisk(disk);
    (RNFS.mkdir as jest.Mock).mockResolvedValue(undefined);
  });

  it('offers the nine CustomVoice speakers', async () => {
    const voices = await new QwenEngine().getVoices();
    expect(voices).toHaveLength(9);
    expect(voices.every(v => v.engine === 'qwen')).toBe(true);
    expect(new Set(voices.map(v => v.id)).size).toBe(9);
  });

  describe('isInstalled()', () => {
    it('is false on a fresh device', async () => {
      await expect(new QwenEngine().isInstalled()).resolves.toBe(false);
    });

    it('is false when files exist but the download never finished verifying', async () => {
      disk.set(`${DIR}/${QWEN_TALKER_FILENAME}`, good(QWEN_TALKER_FILENAME));
      disk.set(`${DIR}/${QWEN_CODEC_FILENAME}`, good(QWEN_CODEC_FILENAME));
      await expect(new QwenEngine().isInstalled()).resolves.toBe(false);
    });

    it('is false when a model file went missing after install', async () => {
      disk.set(MARKER, {size: 1, sha256: ''});
      disk.set(`${DIR}/${QWEN_TALKER_FILENAME}`, good(QWEN_TALKER_FILENAME));
      await expect(new QwenEngine().isInstalled()).resolves.toBe(false);
    });
  });

  describe('downloadModel()', () => {
    it('downloads both files from ModelScope, verifies them, and marks the install', async () => {
      mountDownloads(disk, good);
      const onProgress = jest.fn();
      const engine = new QwenEngine();

      await engine.downloadModel(onProgress);

      const urls = (RNFS.downloadFile as jest.Mock).mock.calls.map(
        c => c[0].fromUrl,
      );
      expect(urls).toEqual([
        `${QWEN_MODEL_BASE_URL}/${QWEN_TALKER_FILENAME}`,
        `${QWEN_MODEL_BASE_URL}/${QWEN_CODEC_FILENAME}`,
      ]);
      expect(urls[0]).toContain('https://modelscope.cn/');
      await expect(engine.isInstalled()).resolves.toBe(true);
      expect(onProgress).toHaveBeenLastCalledWith(1);
    });

    it('rejects a file whose checksum does not match and leaves nothing installed', async () => {
      mountDownloads(disk, name =>
        name === QWEN_CODEC_FILENAME
          ? {...good(name), sha256: 'deadbeef'}
          : good(name),
      );
      const engine = new QwenEngine();

      await expect(engine.downloadModel()).rejects.toThrow('verification');

      await expect(engine.isInstalled()).resolves.toBe(false);
      expect(disk.has(`${DIR}/${QWEN_CODEC_FILENAME}`)).toBe(false);
      // the good file is kept so a retry does not download it again
      expect(disk.has(`${DIR}/${QWEN_TALKER_FILENAME}`)).toBe(true);
    });

    it('rejects a truncated file', async () => {
      mountDownloads(disk, name =>
        name === QWEN_TALKER_FILENAME
          ? {...good(name), size: 1234}
          : good(name),
      );
      await expect(new QwenEngine().downloadModel()).rejects.toThrow(
        'verification',
      );
    });

    it('fails on an HTTP error', async () => {
      mountDownloads(disk, () => 404);
      await expect(new QwenEngine().downloadModel()).rejects.toThrow(
        'HTTP 404',
      );
    });

    it('a retry only downloads the file that failed', async () => {
      mountDownloads(disk, name =>
        name === QWEN_CODEC_FILENAME ? 503 : good(name),
      );
      const engine = new QwenEngine();
      await expect(engine.downloadModel()).rejects.toThrow('HTTP 503');

      (RNFS.downloadFile as jest.Mock).mockClear();
      mountDownloads(disk, good);
      await engine.downloadModel();

      const urls = (RNFS.downloadFile as jest.Mock).mock.calls.map(
        c => c[0].fromUrl,
      );
      expect(urls).toEqual([`${QWEN_MODEL_BASE_URL}/${QWEN_CODEC_FILENAME}`]);
      await expect(engine.isInstalled()).resolves.toBe(true);
    });

    it('a re-download clears the old install marker first', async () => {
      disk.set(MARKER, {size: 1, sha256: ''});
      mountDownloads(disk, () => 500);
      const engine = new QwenEngine();
      await expect(engine.downloadModel()).rejects.toThrow();
      await expect(engine.isInstalled()).resolves.toBe(false);
    });
  });

  it('deleteModel removes the model directory', async () => {
    disk.set(DIR, {size: 0, sha256: ''});
    await new QwenEngine().deleteModel();
    expect(RNFS.unlink).toHaveBeenCalledWith(DIR);
  });

  describe('playback', () => {
    const install = () => {
      disk.set(MARKER, {size: 1, sha256: ''});
      disk.set(`${DIR}/${QWEN_TALKER_FILENAME}`, good(QWEN_TALKER_FILENAME));
      disk.set(`${DIR}/${QWEN_CODEC_FILENAME}`, good(QWEN_CODEC_FILENAME));
    };

    it('refuses to play when the model is not installed', async () => {
      await expect(
        new QwenEngine().play('你好', QWEN_VOICES[0]!),
      ).rejects.toThrow('not installed');
      expect(Speech.initialize).not.toHaveBeenCalled();
    });

    it('loads the qwen engine with both model paths, then speaks with the voice id', async () => {
      install();
      await new QwenEngine().play('你好', QWEN_VOICES[1]!);

      expect(Speech.initialize).toHaveBeenCalledWith(
        expect.objectContaining({
          engine: 'qwen',
          talkerPath: `${DIR}/${QWEN_TALKER_FILENAME}`,
          codecPath: `${DIR}/${QWEN_CODEC_FILENAME}`,
        }),
      );
      expect(Speech.speak).toHaveBeenCalledWith('你好', QWEN_VOICES[1]!.id);
    });

    it('streams through the shared speech stream with the voice id', async () => {
      install();
      const handle = new QwenEngine().playStreaming(QWEN_VOICES[0]!);
      handle.appendText('你好。');
      await handle.finalize();

      expect(Speech.createSpeechStream).toHaveBeenCalledWith(
        QWEN_VOICES[0]!.id,
        expect.any(Object),
      );
    });
  });
});
