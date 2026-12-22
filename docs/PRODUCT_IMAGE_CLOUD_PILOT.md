# Private product photo conversion pilot

This batch adds a tested, disabled-by-default pilot, not a live deployment.
Existing product upload authorization, paths, local publication and ImageMagick
remain in place. Salon photos, review photos and documents never opt in.

## Before activating

- Verify actual Yandex free-tier headroom across the existing reserve system,
  functions, logs and other cloud resources. Do not start if it is insufficient
  or unknown. No cloud billing is checked by CI.
- Create only a dedicated private function named hvostmarket-product-image-pilot.
  Do not attach an execution service account, triggers, provisioned instances,
  public invocation permissions, storage bindings or new persistent credentials.
  Verify inherited access and allow invocation only for a dedicated least-privilege
  invoker (functions.functionInvoker on this function), not a broad IAM identity.
- Use Python 3.12, index.handler, 512 MiB, 8 s execution timeout, and version tag
  product-photo-pilot-v1. Upload only cloud/product-image/index.py and
  requirements.txt. Dependency is pinned. No raw image logging.
- Set HM_PRODUCT_IMAGE_CLOUD_UNTIL on the function to an explicit UTC expiry
  (YYYY-MM-DDTHH:MM:SSZ), at most six hours from setup. Check that unauthenticated
  invocation is forbidden. Verify the tagged function using a synthetic photo
  before enabling any production input.
- Use an already authorized, short-lived IAM token of the dedicated invoker,
  stored only in Amvera secrets, never in Git, chat, logs or browser JS.
  Set HM_PRODUCT_IMAGE_CLOUD_FUNCTION_ID, HM_PRODUCT_IMAGE_CLOUD_IAM_TOKEN and
  the same HM_PRODUCT_IMAGE_CLOUD_UNTIL on Amvera. Finally set
  HM_PRODUCT_IMAGE_CLOUD_MODE=pilot. Without valid configuration all uploads
  follow the original local path.

The pilot accepts only JPEG, PNG or WebP inputs up to 1.5 MiB, single frame
and up to 16 million decoded pixels. It uses a fixed 800x800 fit (no upscaling),
WebP quality 85, removes metadata, and returns at most 1 MiB. No object storage
write occurs. The client verifies response type, digest, static WebP envelope
and dimensions. It tries the cloud at most once per eligible upload, at most
one concurrent call and ten attempts per Amvera process until expiry.
The process counter resets on restart; it is not a global billing limit.
An 8-second client timeout does not cancel already started provider work.
All failures use the original local conversion, with no cloud retry.
Large/unsupported photos remain local. Successful conversion publishes only
the finished image to the same existing local path. No migration or deletion
of stored photos is performed by this package.

## Rollback and assessment

Set HM_PRODUCT_IMAGE_CLOUD_MODE=off or remove it and redeploy. Remove the
short-lived IAM token after testing. Revoke dedicated invocation permissions
and remove only the pilot function if finished. Keep existing product images,
ImageMagick, public-media workflow, SQLite and reserve infrastructure intact.
Compare image-upload CPU and RAM with the local path before considering any
permanent rollout. No schedules, queues or additional cloud functions are
needed by the application. Cloud costs cannot be guaranteed from local tests.
