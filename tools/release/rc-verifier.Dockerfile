ARG BASE
FROM ${BASE}
WORKDIR /opt/rc-verifier
COPY --chmod=0755 gh /usr/local/bin/gh
COPY app/ ./
RUN chmod -R a+rX /opt/rc-verifier
ENV HOME=/tmp PYTHONDONTWRITEBYTECODE=1 GH_PROMPT_DISABLED=1
USER 65532:65532
RUN node -e "if (process.versions.node.split('.')[0] !== '24') process.exit(1)" && \
    gh --version && tar --version && python3 --version && \
    node --test .kb/workflows/scripts/verify-rc-payloads.test.mjs \
      .kb/workflows/scripts/verify-rc-oci.test.mjs tools/release/verify-oci-sidecar.test.mjs
ENTRYPOINT ["node", "/opt/rc-verifier/.kb/workflows/scripts/verify-rc-oci.mjs"]
CMD []
