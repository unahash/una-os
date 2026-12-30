FROM docker.io/library/rust:1.100.1-bookworm AS rust-build
WORKDIR /src

FROM rust-build AS ui-build
COPY Cargo.toml Cargo.lock ./
COPY crates/ crates/
COPY ci/contract/Cargo.toml ci/contract/Cargo.toml
COPY ci/contract/src/ ci/contract/src/
COPY ui/web/ ui/web/
RUN cargo build --locked --release --package miner-ui --bin una-ui

FROM debian:bookworm-slim AS runtime
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates wget \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10001 --user-group --no-create-home una
USER una
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD wget -q --spider http://127.0.0.1:8080/healthz || exit 1

FROM runtime AS ui
COPY --from=ui-build /src/target/release/una-ui /usr/local/bin/una-ui
ENTRYPOINT ["/usr/local/bin/una-ui"]

FROM rust-build AS backend-build
COPY Cargo.toml Cargo.lock ./
COPY crates/ crates/
COPY ci/contract/Cargo.toml ci/contract/Cargo.toml
COPY ci/contract/src/ ci/contract/src/
COPY ui/web/ ui/web/
RUN cargo build --locked --release --package miner-web --bin una-backend

FROM runtime AS backend
COPY --from=backend-build /src/target/release/una-backend /usr/local/bin/una-backend
ENTRYPOINT ["/usr/local/bin/una-backend"]
