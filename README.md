# Tinta

CMYK and RGB tone curves, color grading and prepress checks for Adobe Illustrator (2020–2027), backed by an optional C++20 pixel engine.

Tinta grades vector paths, compound paths, gradients, live text, Pantone/Spot inks and linked photos (`PlacedItem`) directly inside Illustrator through seven floating CEP panels.

## Panels

1. **Tone Curves**: CMYK (`0–100%`) and RGB (`0–255`) curves with Fritsch-Carlson monotone cubic splines or linear segments, optional 5% print-step quantization, live 64-bin vector/photo histograms, channel ramps, `Space` hold-to-compare before/after, and `.tinta.json` / Photoshop `.acv` import and export.
2. **Wheels & Levels**: Lift / Gamma / Gain wheels, Blacks / Gamma / Whites, Shadows / Highlights, hue shift (`-180°..+180°`), and K-only grayscale conversion for CMYK vectors.
3. **Selective & Gradient Map**: 9-range selective CMYK color adjustments (`Reds`, `Yellows`, `Greens`, `Cyans`, `Blues`, `Magentas`, `Whites`, `Neutrals`, `Blacks`), non-rasterizing duotone/tritone gradient mapping with print presets, and extraction of graded colors into an Illustrator swatch group.
4. **Film & Grain**: Live 1200 px photo preview with full-resolution lossless PNG export on commit (written beside the source as `<name>_tinta.png`, incrementing if a file already exists), 1:1 grain loupe, monochrome/chromatic grain, halation, vignette, Luminosity Curve Only blend mode, temperature, tint, vibrance and saturation.
5. **Prepress & Pantone**: Print profiles (`FOGRA39 300%`, `SWOP v2 300%`, `FOGRA29 260%`, `SNAP 240%`, `Japan Color 2001 350%`), two-stage hue-invariant GCR ink-limit clamping, spot ink guards (tint only, skip, or process conversion), pure-K and paper-white protection, `[Registration]` exclusion, and CMYK soft-proof.
6. **Preflight**: Live print checks (`P101–P107`, `C201–C205`) for effective photo PPI (`<150` error, `<300` warning), non-uniform scaling (`>2%`), missing links, embedded rasters, total ink overflow, rich black on small text (`≤12 pt`), hairline strokes (`<0.25 pt`), and active Pantone plates.
7. **Film Looks**: Visual presets (*Kodak Portra 400*, *Cinestill Teal & Amber*, *Risograph Print Ink*, *S-Curve*, *Matte Film*, *Warm Editorial*, *Cool Shadows*), `.acv` export, display toggles and `EN / TR` switcher.

## Installation

Requires **Adobe Illustrator 2020–2027 (v24.0+)** on macOS or Windows.

### macOS

```bash
git clone https://github.com/artofufuk/tinta.git
cd tinta
chmod +x scripts/install-mac.sh
./scripts/install-mac.sh
```

Uninstall on macOS with `./scripts/uninstall-mac.sh`.

### Windows

```bat
git clone https://github.com/artofufuk/tinta.git
cd tinta
scripts\install-win.bat
```

Restart Illustrator and open `Window > Extensions (legacy) > Tinta`.

## Keyboard shortcuts

| Input | Action |
| :--- | :--- |
| `Click` on graph | Add control point |
| `Double-click` / `Delete` / `Backspace` | Remove selected interior point |
| Drag point outside graph | Remove interior point |
| `Shift` + Drag | Snap to 5% increments |
| `Arrow Keys` | Nudge selected point by 1% (`Shift` + Arrow for 5%) |
| Hold `Space` | Compare before / after |

## Project layout

```text
tinta/
├── CSXS/manifest.xml           # 7-panel CEP manifest
├── core/                       # Optional C++20 color & pixel engine (-O3, no dependencies)
│   ├── CMakeLists.txt
│   ├── Makefile
│   ├── include/tinta/          # Public headers
│   ├── src/
│   │   ├── main.cpp            # tinta-core CLI invoked by the panel
│   │   ├── grade_header.cpp    # Grade settings sent by raster-engine.js
│   │   ├── pixel_pipeline.cpp  # Multi-threaded RGBA grading
│   │   ├── png_writer.cpp      # Multi-threaded PNG encoder
│   │   ├── deflate.cpp         # DEFLATE, CRC-32 and Adler-32
│   │   ├── color_spaces.cpp    # Lab, Oklab, CIEDE2000, CMYK, Total Ink Limit
│   │   ├── curves.cpp          # Monotone splines, levels, auto contrast
│   │   ├── acv_codec.cpp       # Photoshop .acv and .cube
│   │   └── preflight.cpp       # Print profiles, effective PPI, palette extraction
│   └── tests/core_tests.cpp
├── client/
│   ├── index.html              # Main Tone Curves panel
│   ├── studio.html             # Floating panels (wheels, selective, grain, prepress, preflight, looks)
│   ├── css/style.css           # 4-theme Adobe Illustrator Spectrum UI
│   └── js/
│       ├── curve-math.js       # Splines, levels, LUT composition, auto-contrast, presets
│       ├── acv-codec.js        # .tinta.json and Photoshop .acv v4 codec
│       ├── raster-engine.js    # Photo previews and commits (native core + JS fallback)
│       ├── curve-canvas.js     # HiDPI curve editor, histogram, channel ramps
│       ├── CSInterface.js      # CEP evalScript & event bridge
│       ├── app.js              # Main controller & panel state
│       └── studio.js           # Satellite panel controller
├── host/
│   └── index.jsx               # ES3 ExtendScript host (vectors, TIL GCR, Pantone, PlacedItem, preflight)
├── scripts/                    # macOS & Windows installers
├── tests/                      # Node.js test suite
│   ├── curve-math.test.mjs
│   ├── acv-codec.test.mjs
│   ├── raster-engine.test.mjs
│   ├── native-core.test.mjs
│   ├── illustrator-host.test.mjs
│   └── support/
└── CHANGELOG.md
```

## Build and test

```bash
# Build, test and benchmark the C++20 core
make -C core all test
bin/tinta-core bench

# Run the JavaScript tests (Node.js 20+)
node --test
```

The native core is optional. If the binary is absent or built for a different version, the panel runs the same grading math in JavaScript.

## License

Apache-2.0 © [M. Ufuk Korkusuz](https://github.com/artofufuk). See [LICENSE](LICENSE) and [NOTICE](NOTICE).
