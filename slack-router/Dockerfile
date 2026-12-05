FROM oven/bun:1.4.4-slim@sha256:1846adf22496bd711036aae8be147e57bdebbaea2e5264e3e0b5af1db187d9a4
WORKDIR /app
COPY slack-router/*.ts ./slack-router/
USER bun
ENV PORT=8080
EXPOSE 8080
CMD ["bun", "slack-router/main.ts"]
