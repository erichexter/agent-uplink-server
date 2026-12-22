# Uplink Server image. Compose runs it as the host user (user: "${UPLINK_UID}:${UPLINK_GID}", spec 2.3),
# so every file it writes belongs to that user. The default user here is only a non-root fallback.
# Pinned by digest (node:24-bookworm-slim). Bump it on purpose, in its own PR.
FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8

ARG UPLINK_VERSION=dev
ENV NODE_ENV=production \
    UPLINK_IMAGE_VERSION=${UPLINK_VERSION} \
    HOME=/tmp

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force && rm -rf /root/.npm
COPY src ./src
COPY bin ./bin
# Any uid must be able to read and run the app (the container runs as the host uid, not a fixed one).
RUN chmod -R a+rX /app && chmod 0755 /app/bin/uplink && ln -s /app/bin/uplink /usr/local/bin/uplink

USER 1000:1000
EXPOSE 8790
ENTRYPOINT ["uplink"]
CMD ["serve"]
