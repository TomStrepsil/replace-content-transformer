FROM ubuntu:24.04

ARG VALGRIND_CODSPEED_VERSION=3.26.0-0codspeed14
ARG NODE_VERSION=24.20.0

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl xz-utils \
  && arch="$(dpkg --print-architecture)" \
  && curl -fsSL -o /tmp/valgrind.deb "https://github.com/CodSpeedHQ/valgrind-codspeed/releases/download/${VALGRIND_CODSPEED_VERSION}/valgrind_${VALGRIND_CODSPEED_VERSION}_ubuntu-24.04_${arch}.deb" \
  && apt-get install -y --no-install-recommends /tmp/valgrind.deb \
  && rm -rf /var/lib/apt/lists/* /tmp/valgrind.deb

RUN case "$(dpkg --print-architecture)" in amd64) arch=x64 ;; arm64) arch=arm64 ;; *) exit 1 ;; esac \
  && curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${arch}.tar.xz" | tar -xJ -C /usr/local --strip-components=1

ENV VALGRIND_CODSPEED_VERSION=${VALGRIND_CODSPEED_VERSION} HOME=/tmp
COPY simulate.sh /usr/local/bin/simulate
