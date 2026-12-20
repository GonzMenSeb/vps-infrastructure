ARG TS_IMAGE=tailscale/tailscale:v1.104.7
FROM ${TS_IMAGE} AS ts
FROM ubuntu:24.04
RUN apt-get update -qq \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends python3 ca-certificates iproute2 iptables procps netcat-openbsd \
 && rm -rf /var/lib/apt/lists/*
COPY --from=ts /usr/local/bin/tailscaled /usr/local/bin/tailscale /usr/local/bin/
RUN ln -s /usr/local/bin/tailscale /usr/bin/tailscale && mkdir -p /var/lib/tailscale /run/tailscale
CMD ["sleep", "infinity"]
