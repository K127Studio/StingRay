# Stingray from this repository. The engine lives in /engine; the project (data, migrations,
# extensions) in /app, which is where volumes go.
FROM node:24-slim AS build
WORKDIR /engine
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:24-slim
ENV NODE_ENV=production STINGRAY_ENV=production
COPY --from=build /engine/package.json /engine/
COPY --from=build /engine/node_modules /engine/node_modules
COPY --from=build /engine/bin /engine/bin
COPY --from=build /engine/dist /engine/dist
COPY --from=build /engine/web/dist /engine/web/dist
WORKDIR /app
# Extensions import helpers from "stingray-cms": resolve that to the engine.
RUN mkdir -p data migrations extensions node_modules \
  && ln -s /engine node_modules/stingray-cms \
  && chown -R node:node /app
USER node
VOLUME ["/app/data", "/app/migrations"]
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.STINGRAY_PORT||4000)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "/engine/bin/stingray.js", "start"]
