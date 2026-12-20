ARG TS_IMAGE=tailscale/tailscale:v1.104.7
FROM ${TS_IMAGE} AS ts
FROM ubuntu:24.04
RUN apt-get update -qq \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends python3 ca-certificates iproute2 iptables procps netcat-openbsd openssh-server openssh-client tmux sudo \
 && rm -rf /var/lib/apt/lists/* \
 && rm -f /etc/ssh/ssh_host_* \
 && gpasswd -d ubuntu sudo && id ubuntu \
 && mkdir -p /run/sshd /var/lib/tailscale /run/tailscale /home/ubuntu/.ssh \
 && chown -R ubuntu:ubuntu /home/ubuntu/.ssh && chmod 700 /home/ubuntu/.ssh
COPY --from=ts /usr/local/bin/tailscaled /usr/local/bin/tailscale /usr/local/bin/
RUN ln -s /usr/local/bin/tailscale /usr/bin/tailscale
COPY lab-force.sh /usr/local/bin/lab-force
COPY sshd_lab.conf /etc/ssh/sshd_config.d/10-lab.conf
RUN chmod 0755 /usr/local/bin/lab-force
CMD ["sleep", "infinity"]
