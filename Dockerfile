FROM node:22-alpine
WORKDIR /app
COPY package.json server.js ./
COPY public ./public
# Persistent book clubs live in /app/data (mount a volume there).
RUN mkdir -p /app/data && chown node:node /app/data
ENV PORT=8080 ROOMS_FILE=/app/data/rooms.json
EXPOSE 8080
USER node
CMD ["node", "server.js"]
