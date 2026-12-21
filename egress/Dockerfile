FROM node:22-alpine
WORKDIR /app
COPY package.json proxy.js ./
USER node
EXPOSE 3128
CMD ["node", "proxy.js"]
