FROM node:22-alpine
WORKDIR /app
COPY package.json proxy.js ./
# A clone made with a strict umask has files only its owner can read; the app runs as another user.
RUN chmod a+r package.json proxy.js
USER node
EXPOSE 3128
CMD ["node", "proxy.js"]
