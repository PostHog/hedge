FROM oven/bun:1.4.4-slim@sha256:1846adf22496bd711036aae8be147e57bdebbaea2e5264e3e0b5af1db187d9a4
WORKDIR /app
COPY main.ts router.ts allow-button.ts allow-revokes.ts channel-posts-button.ts channel-posts.ts code.ts counts.ts credential.ts events.ts home.ts hour-report.ts hub-connection.ts intro-limit.ts message-menu.ts mute-button.ts mute.ts notices.ts page.ts pairing.ts revoke.ts routes.ts scopes.ts seal.ts shortcuts.ts slack-api.ts slack-signature.ts slack-text.ts source-limit.ts store.ts wire.ts writes.ts ./
USER 1000
ENV PORT=8080
EXPOSE 8080
CMD ["bun", "main.ts"]
