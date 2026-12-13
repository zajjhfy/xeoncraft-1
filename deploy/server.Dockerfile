FROM rust:1.100.0-bookworm AS build
WORKDIR /workspace
COPY Cargo.toml Cargo.lock rust-toolchain.toml ./
COPY crates ./crates
COPY apps/desktop/src-tauri ./apps/desktop/src-tauri
RUN cargo build --locked --release -p server --bins

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -o 10001 -g 10001 /var/lib/xeoncraft
COPY --from=build /workspace/target/release/xeoncraft-server /usr/local/bin/
COPY --from=build /workspace/target/release/xeoncraft-admin /usr/local/bin/
USER 10001:10001
CMD ["xeoncraft-server"]
