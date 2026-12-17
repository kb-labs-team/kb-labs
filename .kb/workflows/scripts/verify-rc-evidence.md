# RC evidence verification

`verifyRcEvidence` is a read-only check of GitHub metadata. Its caller must
supply the intended repository, RC tag, source commit, candidate ID, run and
attempt, artifact ID and archive digest. The GitHub reader uses authenticated
`gh api` requests. The tag must resolve to the requested commit and the
successful workflow must contain the required aggregate gate job. The
artifact must belong to that run and match the requested ID, name and digest.

The API's workflow head is the workflow revision. The build checks out an
input commit separately. **These checks do not prove that the bundle was
built from the RC commit.** Download the exact artifact by ID, verify its
archive digest, and verify the sealed payload against an independently trusted
payload digest with `verifyCandidateBundle`. Check the candidate ID, source
commit, workflow run and gate run against the verified provenance before any
promotion. Never derive the trusted digest or expected identity solely from
the downloaded bundle.

The current implementation accepts only the first run attempt. It rejects
incomplete job or artifact listings, including responses with more than 100
entries, rather than accepting a partial page. Annotated tags are followed
for at most five tag objects. A missing aggregate gate, skipped gate, failed
gate, or unexpected job name rejects the request. The experimental workflow
exposes the aggregate gate when experimental_rc_tag is set. The caller must
also provide an independently trusted workflow SHA and master branch.
The protected master SHA is checked separately and GitHub compare must show
that the RC commit is its ancestor. The OCI sidecar and Marketplace archive must each match their own distinct ID,
archive digest, name and run. This verifies metadata only. Download and
verify the OCI archive contents and their image digests separately. Verify
the Marketplace payload and its package bytes separately as well. The caller
must supply each expected ID and archive digest independently of the downloaded
archives. The verifier checks GitHub metadata against these values.

The verifier is not wired to any publication or deployment. Its tests use
mocked GitHub responses and do not establish hosted workflow behavior.

## Offline payload checks after GitHub verification

Run the combined verifier from a trusted checkout with the release CLI built
and the reviewed Marketplace configuration for this release. The intent
requires the independent payload SHA-256 in `bundleDigest` as well as the
three GitHub artifact IDs and ZIP SHA-256 values. Obtain these inputs from the
approved build record, never from files in the candidate download.

```sh
node .kb/workflows/scripts/verify-rc-oci.mjs release-intent.json candidate.zip oci.zip marketplace.zip
```

The command queries GitHub, checks each original ZIP, verifies the sealed
platform payload, compares the two Marketplace manifests to their sealed
copies, and checks Marketplace package bytes, dependency closure and OCI
archives. It prints a receipt only on success. This receipt establishes artifact
integrity. It grants no deployment permission and contains no smoke result.

The receipt includes the verified sidecar fields `images` and `archives`.
For each image name, `images[name]` is the full registry reference pinned
by OCI digest, and `archives[name]` contains the ZIP member name in `file`
and its lowercase hexadecimal SHA-256 in `sha256`. The verifier discards
temporary files. Before transfer, use the live verifier result and check
the ZIP against `ociArchiveDigest` and each member against its recorded
checksum. A saved JSON receipt by itself cannot authenticate an archive.

## Recover an interrupted local download

In `release-prepare-rc`, enter the same `version`, `number` and `commit`.
Set `sourceRun` to the numeric GitHub Actions run ID shown in the original
workflow log. For example, for a run ending in `/actions/runs/123456789`,
enter `"123456789"` as a string. Confirm the run ID in the approval step.
The default value `new` requests a new build.

Recovery downloads the three archives again by ID and repeats all checks
against the selected run. It never dispatches a replacement. The destination
`.kb/release/candidates/<candidateId>/` must be absent. A successful download
creates it with `release-intent.json`, `platform.zip`, `oci.zip` and
`marketplace.zip`. An existing directory is preserved. Recovery requires the
original first attempt and unchanged protected master revision.

## Package a verifier independently of the candidate

Use a clean checkout on a trusted builder with a frozen workspace install
and Docker Buildx supporting OCI export for Linux amd64. Supply the reviewed
verifier commit as `VERIFIER_SOURCE_SHA`. Obtain the full Node 24 Debian
image reference (`docker.io/library/node@sha256:…` with Python 3 and tar)
and the SHA-256 of the extracted Linux amd64 GitHub CLI executable from the
trusted build configuration. Keep the executable and output outside the
checkout. Never take these values from a candidate or its intent.

```sh
node tools/release/build-rc-verifier.mjs \
  "$VERIFIER_NODE_IMAGE" "$VERIFIER_GH_BINARY" "$VERIFIER_GH_SHA256" \
  "$HOME/rc-verifier-build"
```

The output directory must be new. The builder compiles the candidate verifier
from source, bundles the locked semver dependency, and runs the archive tests
inside the image without network access. It exports `verifier.oci.tar` and
`build.json` after checking the OCI manifest, config and layers. The entry
point takes four paths in the same order as the combined verifier above.
The runtime requires read access to those inputs, writable temporary storage
for extraction and authenticated read access to GitHub.

The build metadata is informational. Pin the resulting OCI digest through
an independently authenticated trusted build record. This command does not
publish the image or configure Infra. Infra must explicitly support a
digest-pinned OCI runtime before it can use this package.
