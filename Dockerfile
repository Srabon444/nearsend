FROM node:24-alpine
WORKDIR /app
COPY package.json server.js ./
COPY public ./public
ENV PORT=7070 NODE_ENV=production
EXPOSE 7070
USER node
CMD ["node", "server.js"]
