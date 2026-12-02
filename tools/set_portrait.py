"""
Makes any photo the app's built-in default portrait.

    python tools/set_portrait.py                 # embeds the newest image in assets/
    python tools/set_portrait.py path/to/photo   # embeds another image

Writes assets/default-portrait.js (a data URL, required for file:// use) and
rebuilds ascii-portrait-standalone.html if Node.js is available.
"""
import base64, mimetypes, os, subprocess, sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
IMAGE_EXT = (".jpg", ".jpeg", ".png", ".webp", ".bmp", ".gif")
if len(sys.argv) > 1:
    src = sys.argv[1]
else:
    # newest image in assets/, whatever its name
    folder = os.path.join(ROOT, "assets")
    imgs = [os.path.join(folder, f) for f in os.listdir(folder) if f.lower().endswith(IMAGE_EXT)]
    if not imgs:
        sys.exit("No image found in assets/")
    src = max(imgs, key=os.path.getmtime)
mime = mimetypes.guess_type(src)[0] or "image/jpeg"
with open(src, "rb") as f:
    b64 = base64.b64encode(f.read()).decode()
out = os.path.join(ROOT, "assets", "default-portrait.js")
with open(out, "w", newline="\n") as f:
    f.write("/* Built-in default portrait, embedded as a data URL so the app works from file://.\n"
            "   Regenerate with: python tools/set_portrait.py [image] */\n")
    f.write(f'window.DEFAULT_PORTRAIT = "data:{mime};base64,{b64}";\n')
print("embedded", src, "->", out)
try:
    subprocess.run(["node", os.path.join(ROOT, "tools", "build-standalone.mjs")], check=True)
except Exception as e:
    print("standalone not rebuilt:", e)
