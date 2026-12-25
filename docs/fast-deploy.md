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
