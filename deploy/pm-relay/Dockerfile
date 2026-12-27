# Context must contain only this Dockerfile and the reviewed Bun bundle (see cloud-run.md).
FROM oven/bun:1.4.2-slim
WORKDIR /app
COPY --chown=bun:bun relay.mjs /app/relay.mjs
USER bun
EXPOSE 8080
ENTRYPOINT ["bun", "/app/relay.mjs"]
