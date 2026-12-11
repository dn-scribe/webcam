#!/usr/bin/env python3
"""Regenerate docs/duo-qr.svg and docs/duo-qr.png (the README's QR code for the phone-to-phone page).
    python tools/duo_qr.py [URL]        (pip install qrcode pillow)"""
import sys
from pathlib import Path
import qrcode, qrcode.image.svg

URL = sys.argv[1] if len(sys.argv) > 1 else "https://dn-scribe.github.io/webcam/duo/"
docs = Path(__file__).resolve().parents[1] / "docs"
qr = qrcode.QRCode(error_correction=qrcode.constants.ERROR_CORRECT_M, box_size=10, border=3)
qr.add_data(URL); qr.make(fit=True)
qr.make_image(image_factory=qrcode.image.svg.SvgPathImage).save(docs / "duo-qr.svg")
qr.make_image().save(docs / "duo-qr.png")
print(f"{URL}  ->  docs/duo-qr.svg, docs/duo-qr.png  ({qr.modules_count}x{qr.modules_count} modules)")
