FROM ubuntu:24.04@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391

ARG VALGRIND_CODSPEED_VERSION=3.26.0-0codspeed14
ARG NODE_VERSION=24.20.0

RUN apt-mark hold libc6 libstdc++6 libgcc-s1 \
  && apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl xz-utils \
  && arch="$(dpkg --print-architecture)" \
  && curl -fsSL -o /tmp/valgrind.deb "https://github.com/CodSpeedHQ/valgrind-codspeed/releases/download/${VALGRIND_CODSPEED_VERSION}/valgrind_${VALGRIND_CODSPEED_VERSION}_ubuntu-24.04_${arch}.deb" \
  && curl -fsSL -o /tmp/libc6-dbg.deb "https://launchpad.net/ubuntu/+archive/primary/+files/libc6-dbg_$(dpkg-query --show --showformat='${Version}' libc6)_${arch}.deb" \
  && apt-get install -y --no-install-recommends /tmp/libc6-dbg.deb /tmp/valgrind.deb \
  && rm -rf /var/lib/apt/lists/* /tmp/libc6-dbg.deb /tmp/valgrind.deb

RUN case "$(dpkg --print-architecture)" in amd64) arch=x64 ;; arm64) arch=arm64 ;; *) exit 1 ;; esac \
  && curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${arch}.tar.xz" | tar -xJ -C /usr/local --strip-components=1

ENV VALGRIND_CODSPEED_VERSION=${VALGRIND_CODSPEED_VERSION} HOME=/tmp
COPY simulate.sh /usr/local/bin/simulate
