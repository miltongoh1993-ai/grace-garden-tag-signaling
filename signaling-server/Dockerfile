FROM node:22-alpine

WORKDIR /app
COPY --chown=node:node package.json ./
COPY --chown=node:node protocol.mjs room-store.mjs server.mjs ./

ENV NODE_ENV=production
USER node
EXPOSE 9080
CMD ["node", "server.mjs"]
