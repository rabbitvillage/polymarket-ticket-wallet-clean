FROM node:20-alpine

WORKDIR /app

RUN apk add --no-cache font-noto font-noto-cjk

COPY package*.json ./
RUN npm ci --omit=dev

COPY server.mjs ./
COPY index.html app.js styles.css ./

ENV NODE_ENV=production
ENV PORT=3000

EXPOSE 3000

CMD ["node", "server.mjs"]
