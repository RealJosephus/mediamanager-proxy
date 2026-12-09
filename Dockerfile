FROM node:24-alpine

WORKDIR /app
COPY package.json LICENSE ./
COPY src ./src

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=8787

EXPOSE 8787
USER node

CMD ["node", "./src/node-server.mjs"]
