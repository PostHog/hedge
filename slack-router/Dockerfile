FROM oven/bun:1.4.4-slim@sha256:1846adf22496bd711036aae8be147e57bdebbaea2e5264e3e0b5af1db187d9a4
WORKDIR /app
COPY slack-router/main.ts slack-router/router.ts slack-router/counts.ts slack-router/credential.ts slack-router/events.ts slack-router/hub-connection.ts slack-router/pairing.ts slack-router/routes.ts slack-router/seal.ts slack-router/slack-signature.ts slack-router/source-limit.ts slack-router/wire.ts slack-router/words.ts ./slack-router/
USER bun
ENV PORT=8080
EXPOSE 8080
CMD ["bun", "slack-router/main.ts"]
