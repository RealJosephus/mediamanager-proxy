FROM node:24.24.0-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4 AS base

FROM base AS package
WORKDIR /build
COPY Dockerfile ./
COPY tools/package-release.mjs ./tools/
COPY tools/third-party/node-LICENSE.txt tools/third-party/node.json ./tools/third-party/
COPY package.json package-lock.json LICENSE README.md wrangler.toml /app/
COPY src /app/src
ARG SOURCE_REVISION
RUN node tools/package-release.mjs container /app

FROM base

WORKDIR /app
COPY --from=package /app ./

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=8787

EXPOSE 8787
USER node

CMD ["node", "./src/node-server.mjs"]
