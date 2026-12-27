# dsh-agent-relay broker — optional containerized deployment.
# Build:  docker build -t dsh-agent-relay-broker -f broker/Dockerfile .
# Run with the copied /app/broker/config.yaml and persistent data mount
# (RELAY_SECRET must be set): docker run -p 127.0.0.1:19121:19121 -e RELAY_HOST=0.0.0.0 -e RELAY_SECRET -v "$PWD/broker/data:/app/broker/data" dsh-agent-relay-broker
FROM node:24-alpine
WORKDIR /app
COPY broker/package.json ./broker/package.json
COPY broker/src ./broker/src
COPY broker/config.example.yaml ./broker/config.yaml
COPY broker/docker-entrypoint.sh ./broker/docker-entrypoint.sh
# broker/src/protocol.js re-exports this shared wire-protocol module.
COPY lib/protocol.js ./lib/protocol.js
RUN chmod +x ./broker/docker-entrypoint.sh
EXPOSE 19121
ENTRYPOINT ["/app/broker/docker-entrypoint.sh"]
