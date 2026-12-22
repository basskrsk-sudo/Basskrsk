"""Private, expiring, stateless product-photo conversion pilot.

No storage, network clients, user identifiers, request logging or background jobs.
Only the platform's IAM-authenticated HTTPS invocation is supported.
"""
import base64
import hashlib
import io
import json
import os
import re
import warnings
from datetime import datetime, timezone

from PIL import Image, ImageOps

MAX_INPUT = 1536 * 1024
MAX_OUTPUT = 1024 * 1024
MAX_PIXELS = 16_000_000
MAX_BODY = ((MAX_INPUT + 2) // 3) * 4 + 128
Image.MAX_IMAGE_PIXELS = MAX_PIXELS

def response(status, error):
    return {"statusCode": status, "headers": {"Content-Type": "application/json",
            "Cache-Control": "no-store"}, "body": json.dumps({"error": error}),
            "isBase64Encoded": False}

def pilot_open():
    text = os.environ.get("HM_PRODUCT_IMAGE_CLOUD_UNTIL", "")
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z", text):
        return False
    try:
        until = datetime.strptime(text, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
        return 0 < (until - datetime.now(timezone.utc)).total_seconds() <= 6 * 3600
    except ValueError:
        return False

def convert(raw, fmt):
    allowed = {"jpg": "JPEG", "png": "PNG", "webp": "WEBP"}
    if fmt not in allowed or not 12 <= len(raw) <= MAX_INPUT:
        raise ValueError("input")
    with warnings.catch_warnings():
        warnings.simplefilter("error", Image.DecompressionBombWarning)
        with Image.open(io.BytesIO(raw), formats=[allowed[fmt]]) as source:
            if source.format != allowed[fmt] or getattr(source, "n_frames", 1) != 1:
                raise ValueError("format")
            if source.width < 1 or source.height < 1 or source.width * source.height > MAX_PIXELS:
                raise ValueError("dimensions")
            oriented = ImageOps.exif_transpose(source)
            mode = "RGBA" if "A" in oriented.getbands() or "transparency" in oriented.info else "RGB"
            with oriented.convert(mode) as normalized:
                normalized.thumbnail((800, 800), Image.Resampling.LANCZOS)
                normalized.info.clear()
                output = io.BytesIO()
                normalized.save(output, format="WEBP", quality=85, method=3,
                                exif=b"", icc_profile=b"", xmp=b"")
                result = output.getvalue()
                if not 12 <= len(result) <= MAX_OUTPUT:
                    raise ValueError("output")
                return result

def handler(event, context):
    if not pilot_open():
        return response(403, "pilot_closed")
    try:
        if not isinstance(event, dict) or event.get("httpMethod") != "POST":
            return response(405, "post_only")
        headers = event.get("headers")
        if not isinstance(headers, dict):
            return response(400, "invalid_request")
        content_type = next((v for k, v in headers.items()
                             if isinstance(k, str) and k.lower() == "content-type"), "")
        if not isinstance(content_type, str) or content_type.split(";")[0].strip().lower() != "application/json":
            return response(415, "json_only")
        body = event.get("body")
        if event.get("isBase64Encoded") is not False or not isinstance(body, str) or len(body) > MAX_BODY:
            return response(413, "body_limit")
        data = json.loads(body)
        if not isinstance(data, dict) or set(data) != {"version", "format", "image"} or type(data["version"]) is not int or data["version"] != 1:
            return response(400, "invalid_request")
        fmt, encoded = data["format"], data["image"]
        if not isinstance(fmt, str) or fmt not in ("jpg", "png", "webp") or not isinstance(encoded, str):
            return response(400, "invalid_request")
        if len(encoded) > ((MAX_INPUT + 2) // 3) * 4:
            return response(413, "image_limit")
        raw = base64.b64decode(encoded, validate=True)
        if base64.b64encode(raw).decode("ascii") != encoded:
            return response(400, "invalid_request")
        result = convert(raw, fmt)
        return {"statusCode": 200, "headers": {"Content-Type": "image/webp",
                "Cache-Control": "no-store", "X-HM-Image-SHA256": hashlib.sha256(result).hexdigest()},
                "body": base64.b64encode(result).decode("ascii"), "isBase64Encoded": True}
    except Exception:
        # Never return or log source data, decoder errors, credentials or paths.
        return response(422, "cannot_convert")
