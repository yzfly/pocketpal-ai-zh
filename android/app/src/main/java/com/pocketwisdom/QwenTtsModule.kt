package com.pocketwisdom

import android.os.Build
import android.util.Base64
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.module.annotations.ReactModule
import com.pocketwisdom.specs.NativeQwenTtsSpec
import java.io.File
import java.util.concurrent.Executors

/** JNI 入口，实现在 android/qwentts/qwentts_jni.cpp（libqwentts.so）。 */
internal object QwenTtsNative {
  @JvmStatic external fun load(talkerPath: String, codecPath: String): Long
  @JvmStatic external fun free(handle: Long)
  @JvmStatic external fun generation(): Int
  @JvmStatic external fun cancel()
  @JvmStatic external fun lastError(): String
  @JvmStatic external fun synthesize(
      handle: Long,
      generation: Int,
      textUtf8: ByteArray,
      speaker: String,
      lang: String,
      instructUtf8: ByteArray,
      maxNewTokens: Int,
  ): ByteArray?
}

/**
 * 口袋AI：Qwen3-TTS 本地语音合成。
 *
 * 加载、合成、释放都排在同一个后台线程上，互不重叠；取消只改一个计数，
 * 可以随时调用。播放不在这里做，PCM 交回 JS 由语音库的播放器播放。
 */
@ReactModule(name = NativeQwenTtsSpec.NAME)
class QwenTtsModule(reactContext: ReactApplicationContext) :
    NativeQwenTtsSpec(reactContext) {

  private val executor = Executors.newSingleThreadExecutor { r -> Thread(r, "qwen-tts") }

  // 只在 executor 线程上读写
  private var handle = 0L

  override fun getName(): String = NativeQwenTtsSpec.NAME

  override fun getSupport(promise: Promise) {
    val reason = supportReason()
    val map = Arguments.createMap()
    map.putBoolean("supported", reason == "ok")
    map.putString("reason", reason)
    promise.resolve(map)
  }

  override fun load(talkerPath: String, codecPath: String, promise: Promise) {
    val reason = supportReason()
    if (reason != "ok") {
      promise.reject("ERR_QWEN_UNSUPPORTED", "Qwen3-TTS is not supported on this device: $reason")
      return
    }
    executor.execute {
      try {
        freeHandle()
        val loaded = QwenTtsNative.load(stripScheme(talkerPath), stripScheme(codecPath))
        if (loaded == 0L) {
          promise.reject("ERR_QWEN_LOAD", QwenTtsNative.lastError())
        } else {
          handle = loaded
          promise.resolve(null)
        }
      } catch (e: Throwable) {
        promise.reject("ERR_QWEN_LOAD", e.message ?: "load failed", e)
      }
    }
  }

  override fun synthesize(
      text: String,
      speaker: String,
      language: String,
      instruct: String,
      promise: Promise,
  ) {
    if (!libraryLoaded) {
      promise.reject("ERR_QWEN_NOT_LOADED", "Qwen3-TTS model is not loaded")
      return
    }
    // 入队时记下取消计数：之后任何一次 cancel() 都会让这个请求作废。
    val generation = QwenTtsNative.generation()
    executor.execute {
      try {
        if (handle == 0L) {
          promise.reject("ERR_QWEN_NOT_LOADED", "Qwen3-TTS model is not loaded")
          return@execute
        }
        val pcm =
            QwenTtsNative.synthesize(
                handle,
                generation,
                text.toByteArray(Charsets.UTF_8),
                speaker,
                language,
                instruct.toByteArray(Charsets.UTF_8),
                MAX_NEW_TOKENS,
            )
        if (pcm == null) {
          promise.reject("ERR_QWEN_SYNTHESIS", QwenTtsNative.lastError())
        } else {
          promise.resolve(Base64.encodeToString(pcm, Base64.NO_WRAP))
        }
      } catch (e: Throwable) {
        promise.reject("ERR_QWEN_SYNTHESIS", e.message ?: "synthesis failed", e)
      }
    }
  }

  override fun cancel() {
    if (libraryLoaded) {
      QwenTtsNative.cancel()
    }
  }

  override fun release(promise: Promise) {
    cancel()
    executor.execute {
      freeHandle()
      promise.resolve(null)
    }
  }

  override fun invalidate() {
    cancel()
    executor.execute { freeHandle() }
    super.invalidate()
  }

  private fun freeHandle() {
    if (handle != 0L) {
      QwenTtsNative.free(handle)
      handle = 0L
    }
  }

  private fun stripScheme(path: String): String = path.removePrefix("file://")

  private fun supportReason(): String {
    if (!Build.SUPPORTED_ABIS.contains("arm64-v8a")) {
      return "abi"
    }
    if (!cpuSupported) {
      return "cpu"
    }
    return if (libraryLoaded) "ok" else "library"
  }

  companion object {
    /** 单段最多生成的音频帧数（12.5 帧/秒，约 61 秒），与原生库的缓存大小配套。 */
    private const val MAX_NEW_TOKENS = 768

    /** 库按 armv8.2-a + dotprod + fp16 编译，缺任何一项都会非法指令崩溃。 */
    private val cpuSupported: Boolean by lazy {
      try {
        val features =
            File("/proc/cpuinfo")
                .readLines()
                .firstOrNull { it.startsWith("Features") }
                ?.substringAfter(':')
                ?.trim()
                ?.split(Regex("\\s+"))
                ?.toSet() ?: emptySet()
        features.contains("asimddp") && features.contains("asimdhp") && features.contains("fphp")
      } catch (e: Throwable) {
        false
      }
    }

    /** 先确认 CPU 支持再加载库。 */
    private val libraryLoaded: Boolean by lazy {
      if (!cpuSupported) {
        false
      } else {
        try {
          System.loadLibrary("qwentts")
          true
        } catch (e: Throwable) {
          false
        }
      }
    }
  }
}
