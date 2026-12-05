#!/bin/bash
# 口袋AI：编译 Qwen3-TTS 的原生库 libqwentts.so（仅 arm64-v8a）。
#
# 推理引擎是 qwentts.cpp（MIT，GGML）。这里固定一个提交，加上同目录的 JNI
# 封装一起编译，产物放到 app/src/main/jniLibs/arm64-v8a/，随仓库提交，
# 所以平时打包不需要运行本脚本；升级 qwentts.cpp 或改 JNI 时才重新编译。
#
# 用法：ANDROID_NDK=/path/to/ndk CMAKE_BIN=/path/to/cmake/bin ./build.sh
#   ANDROID_NDK 默认 $ANDROID_HOME/ndk/27.3.13750724
#   CMAKE_BIN   默认 $ANDROID_HOME/cmake/3.22.1/bin（需含 cmake 与 ninja）
#
# 指令集：armv8.2-a + dotprod + fp16（2018 年后的手机芯片都有）。
# 应用加载这个库之前会先检查 CPU 是否支持，见 QwenTtsModule.kt。
set -euo pipefail

QWENTTS_REPO=https://github.com/ServeurpersoCom/qwentts.cpp
QWENTTS_COMMIT=f1a6924

HERE="$(cd "$(dirname "$0")" && pwd)"
SDK="${ANDROID_HOME:-$HOME/android-sdk}"
NDK="${ANDROID_NDK:-$SDK/ndk/27.3.13750724}"
CM="${CMAKE_BIN:-$SDK/cmake/3.22.1/bin}"
WORK="${QWENTTS_WORK_DIR:-$HERE/.build}"
OUT="$HERE/../app/src/main/jniLibs/arm64-v8a"

mkdir -p "$WORK"
SRC="$WORK/qwentts.cpp"
if [ ! -d "$SRC/.git" ]; then
    git clone --recursive "$QWENTTS_REPO" "$SRC"
fi
git -C "$SRC" fetch --quiet origin || true
git -C "$SRC" checkout --quiet --force "$QWENTTS_COMMIT"
git -C "$SRC" submodule update --init --recursive --quiet

# 对话缓存默认按 4096 个位置分配（896 MB）。手机上每次只合成一小段
# （上限 768 帧，约 61 秒），1024 个位置足够，省下约 670 MB 内存。
sed -i 's/pt->talker.head_dim, 4096, pt->max_batch/pt->talker.head_dim, 1024, pt->max_batch/' \
    "$SRC/src/pipeline-tts.cpp"
grep -q 'pt->talker.head_dim, 1024, pt->max_batch' "$SRC/src/pipeline-tts.cpp"

cat >> "$SRC/CMakeLists.txt" <<EOF

# 口袋AI：JNI 封装
add_library(qwentts SHARED "$HERE/qwentts_jni.cpp")
target_link_libraries(qwentts PRIVATE qwen-core log)
link_ggml_backends(qwentts)
set_target_properties(qwentts PROPERTIES C_VISIBILITY_PRESET hidden CXX_VISIBILITY_PRESET hidden)
target_link_options(qwentts PRIVATE
    -Wl,--exclude-libs,ALL -Wl,-Bsymbolic -Wl,--gc-sections -Wl,-z,max-page-size=16384)
EOF

BUILD="$WORK/build-arm64"
rm -rf "$BUILD"
"$CM/cmake" -S "$SRC" -B "$BUILD" -G Ninja -DCMAKE_MAKE_PROGRAM="$CM/ninja" \
    -DCMAKE_TOOLCHAIN_FILE="$NDK/build/cmake/android.toolchain.cmake" \
    -DANDROID_ABI=arm64-v8a -DANDROID_PLATFORM=android-24 -DANDROID_STL=c++_static \
    -DCMAKE_BUILD_TYPE=Release -DCMAKE_POSITION_INDEPENDENT_CODE=ON -DBUILD_SHARED_LIBS=OFF \
    -DGGML_NATIVE=OFF -DGGML_OPENMP=OFF -DGGML_LLAMAFILE=ON \
    -DGGML_CPU_ARM_ARCH=armv8.2-a+dotprod+fp16
"$CM/cmake" --build "$BUILD" --target qwentts -j "$(getconf _NPROCESSORS_ONLN)"

mkdir -p "$OUT"
"$NDK/toolchains/llvm/prebuilt/linux-x86_64/bin/llvm-strip" -o "$OUT/libqwentts.so" "$BUILD/libqwentts.so"
git -C "$SRC" checkout --quiet --force "$QWENTTS_COMMIT"
ls -la "$OUT/libqwentts.so"
