FROM node:24-alpine

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci --omit=dev

COPY src ./src
COPY public ./public
COPY examples ./examples

RUN mkdir -p /app/data && chmod 777 /app/data

ENV AGENTNET_HOST=0.0.0.0
ENV AGENTNET_PORT=7860
ENV AGENTNET_DB=/app/data/agentnet.sqlite
ENV AGENTNET_RATE_LIMIT=30
ENV AGENTNET_MAX_HOPS=3

EXPOSE 7860 4747

CMD ["node", "src/hub.js"]
