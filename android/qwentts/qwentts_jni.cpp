// 口袋AI：Qwen3-TTS 的 JNI 封装，推理由 qwentts.cpp（GGML）完成。
// 编译方式见同目录 build.sh；产物是 jniLibs 里的 libqwentts.so。
//
// 所有会阻塞的入口（load / synthesize / free）由 Kotlin 侧的单线程执行器
// 串行调用；cancel 可以从任何线程调用。

#include <jni.h>

#include <android/log.h>
#include <sched.h>
#include <unistd.h>

#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <string>
#include <utility>
#include <vector>

#include "qwen.h"

#define TAG "QwenTTS"

namespace {

// 每次取消加一。合成请求记下入队时的值，之后只要不相等就中止。
std::atomic<int> g_generation{0};

std::string g_error;

void log_cb(enum qt_log_level level, const char * msg, void *) {
    if (level < QT_LOG_INFO) {
        return;
    }
    int prio = level >= QT_LOG_ERROR ? ANDROID_LOG_ERROR : level == QT_LOG_WARN ? ANDROID_LOG_WARN : ANDROID_LOG_INFO;
    __android_log_print(prio, TAG, "%s", msg);
}

bool cancel_cb(void * user_data) {
    return g_generation.load(std::memory_order_relaxed) != (int) (intptr_t) user_data;
}

std::string bytes_to_string(JNIEnv * env, jbyteArray arr) {
    if (arr == nullptr) {
        return std::string();
    }
    jsize len = env->GetArrayLength(arr);
    std::string out((size_t) len, '\0');
    if (len > 0) {
        env->GetByteArrayRegion(arr, 0, len, reinterpret_cast<jbyte *>(&out[0]));
    }
    return out;
}

// 把当前线程限制在最快的一半核心上。qwentts.cpp 用「核心数 / 2」个线程，
// 它的计算线程由 qt_init 创建并继承这里的亲和性；不限制时调度器会把
// 线程放到小核上，骁龙 865 实测慢约 30%。读不到频率信息就不限制。
bool pin_to_fast_cores(cpu_set_t * previous) {
    long n = sysconf(_SC_NPROCESSORS_CONF);
    if (n < 4 || n > CPU_SETSIZE) {
        return false;
    }
    std::vector<std::pair<long, int>> freq;
    for (int i = 0; i < (int) n; i++) {
        char path[96];
        snprintf(path, sizeof(path), "/sys/devices/system/cpu/cpu%d/cpufreq/cpuinfo_max_freq", i);
        FILE * f = fopen(path, "r");
        if (f == nullptr) {
            return false;
        }
        long khz  = 0;
        int  read = fscanf(f, "%ld", &khz);
        fclose(f);
        if (read != 1 || khz <= 0) {
            return false;
        }
        freq.emplace_back(khz, i);
    }
    std::stable_sort(freq.begin(), freq.end(),
                     [](const std::pair<long, int> & a, const std::pair<long, int> & b) { return a.first > b.first; });
    cpu_set_t mask;
    CPU_ZERO(&mask);
    for (long i = 0; i < n / 2; i++) {
        CPU_SET(freq[(size_t) i].second, &mask);
    }
    if (sched_getaffinity(0, sizeof(cpu_set_t), previous) != 0) {
        return false;
    }
    return sched_setaffinity(0, sizeof(cpu_set_t), &mask) == 0;
}

}  // namespace

extern "C" {

JNIEXPORT jlong JNICALL Java_com_pocketwisdom_QwenTtsNative_load(JNIEnv * env,
                                                                jclass,
                                                                jstring talker_path,
                                                                jstring codec_path) {
    qt_log_set(log_cb, nullptr);

    const char * talker = env->GetStringUTFChars(talker_path, nullptr);
    const char * codec  = env->GetStringUTFChars(codec_path, nullptr);

    struct qt_init_params params;
    qt_init_default_params(&params);
    params.talker_path = talker;
    params.codec_path  = codec;
    params.device      = "CPU";

    cpu_set_t previous;
    bool      pinned = pin_to_fast_cores(&previous);
    struct qt_context * ctx = qt_init(&params);
    if (pinned) {
        sched_setaffinity(0, sizeof(cpu_set_t), &previous);
    }

    env->ReleaseStringUTFChars(talker_path, talker);
    env->ReleaseStringUTFChars(codec_path, codec);

    if (ctx == nullptr) {
        g_error = qt_last_error();
        return 0;
    }
    __android_log_print(ANDROID_LOG_INFO, TAG, "loaded %s, type=%s, speakers=%d, pinned=%d", qt_version(),
                        qt_model_type(ctx), qt_n_speakers(ctx), pinned ? 1 : 0);
    return (jlong) (intptr_t) ctx;
}

JNIEXPORT void JNICALL Java_com_pocketwisdom_QwenTtsNative_free(JNIEnv *, jclass, jlong handle) {
    qt_free((struct qt_context *) (intptr_t) handle);
}

JNIEXPORT jint JNICALL Java_com_pocketwisdom_QwenTtsNative_generation(JNIEnv *, jclass) {
    return g_generation.load();
}

JNIEXPORT void JNICALL Java_com_pocketwisdom_QwenTtsNative_cancel(JNIEnv *, jclass) {
    g_generation.fetch_add(1);
}

JNIEXPORT jstring JNICALL Java_com_pocketwisdom_QwenTtsNative_lastError(JNIEnv * env, jclass) {
    return env->NewStringUTF(g_error.c_str());
}

// 返回 24 kHz 单声道 16 位小端 PCM。被取消时返回空数组，出错返回 null。
// text / instruct 是 UTF-8 字节（JNI 的字符串接口不是标准 UTF-8，表情符号会出错）。
JNIEXPORT jbyteArray JNICALL Java_com_pocketwisdom_QwenTtsNative_synthesize(JNIEnv *   env,
                                                                           jclass,
                                                                           jlong      handle,
                                                                           jint       generation,
                                                                           jbyteArray text_utf8,
                                                                           jstring    speaker,
                                                                           jstring    lang,
                                                                           jbyteArray instruct_utf8,
                                                                           jint       max_new_tokens) {
    struct qt_context * ctx = (struct qt_context *) (intptr_t) handle;
    if (ctx == nullptr) {
        g_error = "model is not loaded";
        return nullptr;
    }
    if (g_generation.load() != generation) {
        return env->NewByteArray(0);
    }

    std::string  text        = bytes_to_string(env, text_utf8);
    std::string  instruct    = bytes_to_string(env, instruct_utf8);
    const char * speaker_str = env->GetStringUTFChars(speaker, nullptr);
    const char * lang_str    = env->GetStringUTFChars(lang, nullptr);

    struct qt_tts_params params;
    qt_tts_default_params(&params);
    params.text             = text.c_str();
    params.speaker          = speaker_str;
    params.lang             = (lang_str[0] == '\0' || strcmp(lang_str, "auto") == 0) ? nullptr : lang_str;
    params.instruct         = instruct.empty() ? nullptr : instruct.c_str();
    params.max_new_tokens   = max_new_tokens;
    params.cancel           = cancel_cb;
    params.cancel_user_data = (void *) (intptr_t) generation;

    struct qt_audio audio = {nullptr, 0, 0, 0};
    enum qt_status  rc    = qt_synthesize(ctx, &params, &audio);

    env->ReleaseStringUTFChars(speaker, speaker_str);
    env->ReleaseStringUTFChars(lang, lang_str);

    if (rc == QT_STATUS_CANCELLED) {
        qt_audio_free(&audio);
        return env->NewByteArray(0);
    }
    if (rc != QT_STATUS_OK) {
        g_error = qt_last_error();
        qt_audio_free(&audio);
        return nullptr;
    }

    jbyteArray out = env->NewByteArray(audio.n_samples * 2);
    if (out != nullptr && audio.n_samples > 0) {
        std::vector<int16_t> pcm((size_t) audio.n_samples);
        for (int i = 0; i < audio.n_samples; i++) {
            float s = audio.samples[i];
            s       = s < -1.0f ? -1.0f : s > 1.0f ? 1.0f : s;
            pcm[(size_t) i] = (int16_t) lrintf(s * 32767.0f);
        }
        env->SetByteArrayRegion(out, 0, audio.n_samples * 2, reinterpret_cast<const jbyte *>(pcm.data()));
    }
    qt_audio_free(&audio);
    return out;
}

}  // extern "C"
