# Official Playwright image, with the Chromium build that matches the library version.
FROM mcr.microsoft.com/playwright:v1.63.0-noble
# Virtual screen and noVNC, only for login mode (sign in to sites once).
RUN apt-get update && apt-get install -y --no-install-recommends xvfb x11vnc novnc websockify \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force
COPY extract.js reader.js entrypoint.sh ./
RUN chmod +x entrypoint.sh && mkdir -p /profile /state && chown -R pwuser:pwuser /profile /state /app
USER pwuser
ENV PROFILE_DIR=/profile STATE_DIR=/state
ENTRYPOINT ["./entrypoint.sh"]
CMD ["loop"]
