# Fast Deploy — Amvera

The 2026-12-25 build log measured 341.3 s for certificates/packages, 346.3 s for ImageMagick, 91.5 s for JPEG, followed by another WebP installation. The application starts in about 5 s; neither SQLite nor the settlement changes account for the observed package-installation delay.

## First safe improvement

- Pin the upstream Node image by the digest already observed in that build.
- Install all existing system dependencies together, with retries and a real JPEG-to-WebP smoke test. Keep Russian Trusted CA certificates and NODE_EXTRA_CA_CERTS intact.
- Catch installation failures in the real Docker PR build before a main push. If a package becomes unavailable, fix the candidate instead of disabling image or TLS support.
- Preserve the original application layers, /data volume, port 80, release fingerprint and startup command.

## Reusable dependency image

The `runtime-dependencies` target does not contain application source, customer data or secrets. The candidate workflow builds it with an isolated minimal context and pushes only this target to GHCR. A newly created GitHub package is private by default; do not activate it in Amvera until it is accessible without authentication. The workflow logs the immutable digest and checks anonymous manifest access. If the owner chooses to enable public visibility, this is the dependency-only package, not the application image or storage.

After a clean anonymous pull and full application smoke test succeed, replace the default value of `HM_RUNTIME_BASE` in Dockerfile with the verified `ghcr.io/basskrsk-sudo/hvostmarket-runtime@sha256:...` digest. This bypasses the package-installation stage in BuildKit. Do not use a mutable latest tag or embed credentials. Restore the default `runtime-dependencies` stage for rollback. Update the upstream digest/dependencies periodically in a separate tested change.

The initial optimization does not guarantee a one- or two-minute build. Measure actual savings using the next Amvera build log. The 15-minute liveness polling window is a separate reliability improvement, not a build speed improvement.

## Registry-independent alternative

The GHCR push was denied even with `packages: write`. The branch therefore prepares a small archive of original signed Alpine packages and public certificates. The dedicated workflow tests installation in the pinned Node image with networking disabled, using the existing Alpine signing keys. It then attempts to publish a dependency-only prerelease asset to the public repository, validates the anonymous download and records its SHA-256. No access settings are changed and no application image is published. Only after these checks may the Dockerfile use a pinned URL and digest; if publication fails, retain the consolidated online installation and resolve the blocker rather than weakening verification.

## Active candidate: offline APK archive

The dependency artifact was published and anonymously downloaded successfully in Actions run 51789282001, job 160106797446. The pinned archive is:

- https://github.com/basskrsk-sudo/Basskrsk/releases/download/runtime-apks-0d20fbb1a8a99dc1bfd2c1bcf581c5d40fbf670d/hm-runtime-apks.tar.gz
- SHA-256: `cb35e6960405fc90fa90f24e83b8995837116fed561a7a732f4d950c107f5fbd`

The candidate Dockerfile now selects `runtime-offline` by default, downloads exactly one immutable-by-checksum artifact, and runs its installation with Docker networking disabled. Package signatures and platform metadata are checked by the existing installer. The original `runtime-dependencies` online stage remains available as a rollback without changing the app or /data. The installer is included in the release fingerprint and CI triggers. Full container builds verify the candidate and the fallback. Actual Amvera build time and network accessibility still need production verification. Future archive publishing is manual from main, not part of routine application releases. Do not delete the pinned asset until all deployed/recoverable revisions have moved to a new one.
