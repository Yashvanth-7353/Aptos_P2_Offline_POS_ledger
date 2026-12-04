# The API process image.
#
# Build here, run a small runtime image: dependencies and the TypeScript compiler never ship to
# production, and only `dist/` plus production dependencies are present at runtime.
# Debian slim rather than Alpine: better-sqlite3 ships a glibc prebuilt binary for Node 24, while
# the musl image falls back to node-gyp and fails without Python and a C++ toolchain.
FROM node:24-slim AS build

WORKDIR /app

COPY package.json package-lock.json ./
# `--ignore-scripts` keeps the image build from compiling native addons: better-sqlite3 ships its
# N-API prebuilt binaries in the package, and the API never imports it. It also removes the need for
# Python and a C++ toolchain in the image.
RUN npm ci --no-audit --no-fund --ignore-scripts

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM node:24-slim

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund --ignore-scripts

COPY --from=build /app/dist ./dist

# Run unprivileged. The process needs no writable path inside the image.
USER node
EXPOSE 3001

CMD ["node", "dist/main.js", "api"]
