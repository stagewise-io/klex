# Desktop icon sources

- `icon-macos.svg` produces `icon.icns`. The body sits on Apple's macOS grid: an 824×824 rounded rectangle (corner radius 185.4) centered on a transparent 1024×1024 canvas, without a baked-in shadow.
- `icon.svg` produces every other icon: `icon.ico` for Windows, the PNGs for Linux, and `32x32.png` for the tray. These platforms don't mask or inset app icons, so the body fills the canvas.

Regenerate from `apps/desktop`:

```sh
pnpm tauri icon src-tauri/icons/source/icon-macos.svg -o /tmp/klex-icons-macos
pnpm tauri icon src-tauri/icons/source/icon.svg -o /tmp/klex-icons
cp /tmp/klex-icons-macos/icon.icns src-tauri/icons/
for f in 32x32.png 128x128.png 128x128@2x.png icon.png icon.ico; do
  cp "/tmp/klex-icons/$f" src-tauri/icons/
done
```
