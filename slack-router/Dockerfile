FROM oven/bun:1.4-slim
WORKDIR /app
COPY main.ts router.ts allow-button.ts allow-revokes.ts channel-posts-button.ts channel-posts.ts code.ts counts.ts credential.ts events.ts home.ts hour-report.ts hub-connection.ts intro-limit.ts message-menu.ts mute-button.ts mute.ts notices.ts page.ts pairing.ts revoke.ts routes.ts scopes.ts seal.ts shortcuts.ts slack-api.ts slack-signature.ts slack-text.ts source-limit.ts store.ts wire.ts writes.ts ./
USER 1000
ENV PORT=8080
EXPOSE 8080
CMD ["bun", "main.ts"]
