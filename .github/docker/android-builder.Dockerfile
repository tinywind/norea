# syntax=docker/dockerfile:1
# Android CI/release builder assembled from official Docker Hub images.
FROM node:24-bookworm AS node_toolchain
ARG PNPM_VERSION=10.27.0
RUN --mount=type=cache,id=npm-node24,target=/root/.npm,sharing=locked \
    npm install --global --no-audit --no-fund "pnpm@${PNPM_VERSION}" \
    && test "$(pnpm --version)" = "${PNPM_VERSION}"

FROM eclipse-temurin:17-jdk-jammy AS jdk_toolchain
RUN chmod -R a+rX /opt/java/openjdk

FROM rust:1-slim-bookworm

RUN rm -f /etc/apt/apt.conf.d/docker-clean \
    && echo 'Binary::apt::APT::Keep-Downloaded-Packages "true";' > /etc/apt/apt.conf.d/keep-cache

RUN --mount=type=cache,id=apt-debian12-cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,id=apt-debian12-lib,target=/var/lib/apt,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends \
      build-essential \
      ca-certificates \
      curl \
      git \
      libssl-dev \
      libtinfo6 \
      libxml2 \
      ninja-build \
      pkg-config \
      unzip \
      zlib1g \
      zstd

RUN rustup target add aarch64-linux-android x86_64-linux-android \
    && chmod -R a+rX /usr/local/rustup /usr/local/cargo

# Copy Temurin JDK 17 from official Docker Hub eclipse-temurin image.
COPY --from=jdk_toolchain /opt/java/openjdk /opt/java/openjdk

ENV JAVA_HOME=/opt/java/openjdk \
    ANDROID_HOME=/opt/android-sdk \
    ANDROID_SDK_ROOT=/opt/android-sdk

ARG ANDROID_CMDLINE_TOOLS_ZIP=commandlinetools-linux-16111833_latest.zip
ARG ANDROID_CMDLINE_TOOLS_SHA1=e025545c62a8e64c7559119566a569fb1dec5f60
RUN --mount=type=cache,id=android-cmdline-tools,target=/var/cache/android-cmdline-tools,sharing=locked \
    set -eux; \
    archive="/var/cache/android-cmdline-tools/${ANDROID_CMDLINE_TOOLS_ZIP}"; \
    if ! (test -f "${archive}" && echo "${ANDROID_CMDLINE_TOOLS_SHA1}  ${archive}" | sha1sum -c -); then \
      curl -fsSL "https://dl.google.com/android/repository/${ANDROID_CMDLINE_TOOLS_ZIP}" -o "${archive}.tmp"; \
      echo "${ANDROID_CMDLINE_TOOLS_SHA1}  ${archive}.tmp" | sha1sum -c -; \
      mv "${archive}.tmp" "${archive}"; \
    fi; \
    mkdir -p "${ANDROID_HOME}/cmdline-tools"; \
    unzip -q "${archive}" -d /tmp/cmdline-tools-extract; \
    mv /tmp/cmdline-tools-extract/cmdline-tools "${ANDROID_HOME}/cmdline-tools/latest"; \
    rm -rf /tmp/cmdline-tools-extract; \
    chmod -R a+rX "${ANDROID_HOME}/cmdline-tools"

ARG ANDROID_NDK_VERSION=29.0.14206865
RUN --mount=type=cache,id=android-sdk-cache,target=/root/.android/cache,sharing=locked \
    set -eux; \
    printf 'y\ny\ny\ny\ny\n' | "${ANDROID_HOME}/cmdline-tools/latest/bin/sdkmanager" --install \
      "ndk;${ANDROID_NDK_VERSION}"; \
    chmod a+rX "${ANDROID_HOME}" \
    && chmod -R a+rX "${ANDROID_HOME}/licenses" "${ANDROID_HOME}/ndk"

ARG ANDROID_SDK_PLATFORM=android-36
ARG ANDROID_BUILD_TOOLS=36.0.0
ARG ANDROID_CMAKE_VERSION=3.22.1
RUN --mount=type=cache,id=android-sdk-cache,target=/root/.android/cache,sharing=locked \
    set -eux; \
    printf 'y\ny\ny\ny\ny\ny\ny\ny\ny\ny\n' | "${ANDROID_HOME}/cmdline-tools/latest/bin/sdkmanager" --install \
      "platform-tools" \
      "platforms;${ANDROID_SDK_PLATFORM}" \
      "build-tools;${ANDROID_BUILD_TOOLS}" \
      "cmake;${ANDROID_CMAKE_VERSION}"; \
    chmod -R a+rX \
      "${ANDROID_HOME}/licenses" \
      "${ANDROID_HOME}/platform-tools" \
      "${ANDROID_HOME}/platforms" \
      "${ANDROID_HOME}/build-tools" \
      "${ANDROID_HOME}/cmake"

# Copy Node.js 24 and pinned pnpm from the official Docker Hub node image.
ARG PNPM_VERSION=10.27.0
COPY --from=node_toolchain /usr/local/bin/node /usr/local/bin/node
COPY --from=node_toolchain /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -sf ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -sf ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
    && ln -sf ../lib/node_modules/pnpm/bin/pnpm.cjs /usr/local/bin/pnpm \
    && test "$(pnpm --version)" = "${PNPM_VERSION}"

ENV NDK_HOME=/opt/android-sdk/ndk/${ANDROID_NDK_VERSION} \
    ANDROID_NDK_HOME=/opt/android-sdk/ndk/${ANDROID_NDK_VERSION} \
    CMAKE=/opt/android-sdk/cmake/${ANDROID_CMAKE_VERSION}/bin/cmake \
    LIBCLANG_PATH=/opt/android-sdk/ndk/${ANDROID_NDK_VERSION}/toolchains/llvm/prebuilt/linux-x86_64/lib \
    PATH="/opt/java/openjdk/bin:/opt/android-sdk/cmdline-tools/latest/bin:/opt/android-sdk/platform-tools:/opt/android-sdk/build-tools/${ANDROID_BUILD_TOOLS}:/usr/local/cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

RUN set -eux; \
    test -x "${CMAKE}"; \
    "${CMAKE}" --version; \
    clang_bin="${NDK_HOME}/toolchains/llvm/prebuilt/linux-x86_64/bin/clang"; \
    test -x "${clang_bin}"; \
    test -x "${clang_bin}++"; \
    test -f "${LIBCLANG_PATH}/libclang.so"; \
    test -d "${NDK_HOME}/toolchains/llvm/prebuilt/linux-x86_64/sysroot"; \
    resource_dir="$("${clang_bin}" --print-resource-dir)"; \
    test -f "${resource_dir}/include/stddef.h"; \
    node --version; \
    pnpm --version; \
    java -version; \
    keytool -help >/dev/null; \
    rustc --version; \
    cargo --version
