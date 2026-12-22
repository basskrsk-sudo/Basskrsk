import base64
import hashlib
import io
import json
import os
import unittest
from unittest.mock import patch
from PIL import Image
import index

def sample(fmt="JPEG", size=(1200, 900)):
    with Image.new("RGB", size, (120, 40, 20)) as source:
        target = io.BytesIO()
        source.save(target, format=fmt)
        return target.getvalue()

def event(raw, fmt="jpg"):
    return {"httpMethod": "POST", "headers": {"Content-Type": "application/json"},
            "isBase64Encoded": False, "body": json.dumps({"version": 1, "format": fmt,
                "image": base64.b64encode(raw).decode("ascii")})}

class Tests(unittest.TestCase):
    def test_expired_or_missing_config_blocks(self):
        for value in ("", "yesterday", "2000-01-01T00:00:00Z", "2099-01-01T00:00:00Z"):
            with patch.dict(os.environ, {"HM_PRODUCT_IMAGE_CLOUD_UNTIL": value}):
                self.assertEqual(index.handler(event(sample()), None)["statusCode"], 403)

    def test_fixed_resize_no_upscale_and_binary_response(self):
        with patch("index.pilot_open", return_value=True):
            for fmt, name in (("JPEG", "jpg"), ("PNG", "png"), ("WEBP", "webp")):
                for size, expected in (((1200,900),(800,600)), ((30,20),(30,20))):
                    result = index.handler(event(sample(fmt, size), name), None)
                    self.assertEqual(result["statusCode"], 200)
                    self.assertTrue(result["isBase64Encoded"])
                    raw = base64.b64decode(result["body"])
                    self.assertEqual(result["headers"]["X-HM-Image-SHA256"], hashlib.sha256(raw).hexdigest())
                    with Image.open(io.BytesIO(raw)) as out:
                        self.assertEqual(out.format, "WEBP")
                        self.assertEqual(out.size, expected)
                        self.assertFalse(any(k in out.info for k in ("exif", "xmp", "icc_profile")))

    def test_orientation_and_metadata_removal(self):
        with Image.new("RGB",(1200,600)) as source:
            data = io.BytesIO()
            exif = source.getexif()
            exif[274] = 6
            exif[270] = "private metadata"
            source.save(data, format="JPEG", exif=exif)
        output = index.convert(data.getvalue(), "jpg")
        with Image.open(io.BytesIO(output)) as out:
            self.assertEqual(out.size,(400,800))
            self.assertFalse(out.getexif())
            self.assertNotIn(b"private metadata",output)

    def test_rejects_malformed_animated_mismatched_and_excess_pixels(self):
        animated = io.BytesIO()
        with Image.new("RGB",(10,10),"red") as first, Image.new("RGB",(10,10),"blue") as second:
            first.save(animated,format="WEBP",save_all=True,append_images=[second],duration=100)
        with patch("index.pilot_open", return_value=True):
            for bad in (event(b"not an image"),event(sample("PNG"),"jpg"),event(animated.getvalue(),"webp"),
                        event(sample("PNG",(4100,4100)),"png"),event(b"x"*(index.MAX_INPUT+1))):
                result=index.handler(bad,None)
                self.assertGreaterEqual(result["statusCode"],400)
                self.assertLess(result["statusCode"],500)
                self.assertNotIn("image",json.loads(result["body"]))
            bad=event(sample())
            bad["body"]=json.dumps({"version":1,"format":"jpg","image":"!!!!"})
            self.assertEqual(index.handler(bad,None)["statusCode"],422)
            self.assertEqual(index.handler({**event(sample()),"httpMethod":"GET"},None)["statusCode"],405)
            self.assertEqual(index.handler({**event(sample()),"isBase64Encoded":True},None)["statusCode"],413)

if __name__ == "__main__":
    unittest.main()
