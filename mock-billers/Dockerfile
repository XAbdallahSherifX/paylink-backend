FROM node:26-alpine AS builder
WORKDIR /app

COPY package*.json ./
COPY tsconfig.json ./
RUN npm ci

COPY mock-billers ./mock-billers
RUN npx tsc -p mock-billers/tsconfig.json

FROM node:26-alpine AS runner
WORKDIR /app
ENV NODE_ENV=development

COPY package*.json ./
RUN npm ci --omit=dev

COPY --from=builder /app/mock-billers/dist ./mock-billers/dist

EXPOSE 4001 4002 4003
CMD ["node", "mock-billers/dist/start-all.js"]
