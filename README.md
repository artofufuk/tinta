# Tinta - Color Manager & Tone Curves for Adobe Illustrator

**Open-source CMYK & RGB Tone Curves, Color Grading, and Prepress Suite for Adobe Illustrator with a native C++20 pixel engine.**

Tinta brings native Photoshop-class color correction and print-production diagnostics directly into Adobe Illustrator - across vector paths, compound paths, gradients, live text, Pantone/Spot inks, and linked raster photographs - built as a 7-panel achromatic Adobe Spectrum CEP suite.

---

## Panels & Capabilities

### 1. Tinta - Tone Curves
- **CMYK & RGB Modes**: Auto-detects the active document color space (`0-100%` ink in CMYK, `0-255` in RGB) with independent curve storage and cross-space grading.
- **Fritsch-Carlson Monotone Cubic Spline & Linear Modes**: Overshoot-free smooth curves plus piecewise polyline mode.
- **5% Print Step Quantization**: Snaps CMYK output to clean 5% ink increments (`0%, 5%, …, 100%`) with live staircase curve preview.
- **Channel Ramps & Histogram**: 1-click channel strip (`CMYK | C | M | Y | K` and `RGB | R | G | B`), X/Y ink/light gradient axis bars, live 64-bin vector and photo histograms, and draggable corner clipping triangles.
- **Non-Destructive Workflow**: Lossless color snapshots, live preview, `Space` hold-to-compare Before/After, `Hide/Show Edges` toggle, editable `In/Out` fields, and native `.tinta.json` + Photoshop `.acv` import/export.

### 2. Tinta · Wheels & Levels
- **3-Way Color Wheels (`Lift · Gamma · Gain`)**: Independent shadow, midtone, and highlight color balancing for both vectors and linked photos.
- **Levels & Tone Recovery**: `Blacks`, `Gamma`, `Whites`, `Shadows`, `Highlights`, and `Hue Shift (-180°..+180°)`.
- **Press-Safe Black & White (`K-Only`)**: Converts CMYK vectors to pure K-channel grayscale without CMY contamination.

### 3. Tinta · Selective & Gradient Map
- **Selective Color (9 Ranges)**: Independent `C / M / Y / K` adjustments for `Reds`, `Yellows`, `Greens`, `Cyans`, `Blues`, `Magentas`, `Whites`, `Neutrals`, and `Blacks`.
- **Vector + Photo Gradient Map**: True non-rasterizing Duotone/Tritone luminance mapping with `Mix %`, `Reverse`, custom 3-stop colors, and print presets (*Riso Pink/Blue*, *Cobalt Duotone*, *Sepia Archival*, *Gold/Obsidian*, *Emerald/Cream*, *Thermal*).
- **Save Graded Palette to Swatches**: Extracts the graded selection into a native Illustrator `Tinta Palette` SwatchGroup.

### 4. Tinta · Film & Grain
- **Linked Photo Pixel Grading (`PlacedItem`)**: Grades linked PNG/JPG/WEBP photos directly inside Illustrator with a 1200px live preview and a full-resolution lossless PNG on commit, keeping position, size, rotation and print density. The result is saved beside the photo as `<name>_tinta.png`, or `<name>_tinta_2.png` and so on when that file exists; existing files are never replaced.
- **Analog Film Grain & Halation**: Live 1:1 grain loupe, midtone-weighted monochrome or chromatic grain (`1-3px`), warm highlight halation, and optical vignette.
- **Color Fine-Tune**: Photoshop-exact `Luminosity Curve Only` blend mode (`SetLum + ClipColor`), `Temp`, `Tint`, skin-guarded `Vibrance`, and `Saturation`.

### 5. Tinta · Prepress & Pantone
- **Print Profiles & Total Ink Limit (TIL)**: `FOGRA39 Coated (300%)`, `US Web SWOP v2 (300%)`, `FOGRA29 Uncoated (260%)`, `Newsprint SNAP (240%)`, and `Japan Color 2001 (350%)` with live peak ink telemetry.
- **2-Stage Hue-Invariant GCR Auto-Clamp**: Transfers neutral CMY to K first (saving `2d` ink with zero hue shift), then proportionally scales CMY while preserving K.
- **Pantone / Spot & Ink Guards**: `Adjust Tint Only`, `Protect / Skip Spot`, or `Convert Spot → Process` (ICC Lab support), plus `Protect Pure K (0/0/0/100)`, `Protect Paper White (0/0/0/0)`, automatic `[Registration]` exclusion, and `CMYK Press Soft-Proof`.

### 6. Tinta · Preflight
Real-time diagnostic checks (`P101-P107`, `C201-C205`):
- Effective print PPI/DPI for linked photos (`<150` critical, `<300` warning)
- Non-uniform photo scaling (`>2%` X/Y stretch), missing links, embedded rasters, unsupported formats, and symbol instances
- Total Ink Limit overflow, rich black on small text (`≤12pt`), hairline strokes (`<0.25pt`), and active Pantone plate listing

### 7. Tinta · Film Looks
One-click visual presets (*Kodak Portra 400*, *Cinestill Teal & Amber*, *Risograph Print Ink*, *S-Curve*, *Matte Film*, *Warm Editorial*, *Cool Shadows*), Photoshop `.acv` export, display toggles, and `EN / TR` language switcher.

---

## Installation

Supports **Adobe Illustrator 2020-2027 (v24.0+)** on macOS and Windows.

### macOS

```bash
git clone https://github.com/artofufuk/tinta.git
cd tinta
chmod +x scripts/install-mac.sh
./scripts/install-mac.sh
```

### Windows

```bat
git clone https://github.com/artofufuk/tinta.git
cd tinta
scripts\install-win.bat
```

Restart Adobe Illustrator and open **`Window → Extensions (legacy) → Tinta`**.

To uninstall on macOS: `./scripts/uninstall-mac.sh`.

---

## Keyboard Shortcuts

| Input | Action |
| :--- | :--- |
| `Click` on graph | Add control point |
| `Double-click` / `Delete` / `Backspace` | Remove selected interior point |
| Drag point outside graph | Remove interior point |
| `Shift` + Drag | Snap to 5% increments |
| `Arrow Keys` | Nudge selected point by 1% (`Shift` + Arrow for 5%) |
| Hold `Space` | Compare Before / After |

---

## Project Structure

```text
tinta/
├── CSXS/manifest.xml           # 7-panel Adobe CEP extension manifest
├── core/                       # Native C++20 color & pixel engine (-O3, zero dependencies)
│   ├── CMakeLists.txt
│   ├── Makefile
│   ├── include/tinta/          # Public headers, one per module
│   ├── src/
│   │   ├── main.cpp            # tinta-core command line, called by the panel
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
│   ├── studio.html             # Satellite floating panels (wheels, selective, grain, prepress, preflight, looks)
│   ├── css/style.css           # 4-theme achromatic Adobe Illustrator Spectrum UI
│   └── js/
│       ├── curve-math.js       # Fritsch-Carlson spline, Levels, LUT composition, Auto-Contrast, Presets
│       ├── acv-codec.js        # .tinta.json and Photoshop .acv v4 binary codec
│       ├── raster-engine.js    # Photo previews and commits: C++20 native bridge + JS fallback
│       ├── curve-canvas.js     # HiDPI curve editor, histogram, X/Y channel ramps, corner triangles
│       ├── CSInterface.js      # Adobe CEP evalScript, requestOpenExtension & CSXSEvent bridge
│       ├── app.js              # Main controller & cross-panel state hub
│       └── studio.js           # Satellite panel controller
├── host/
│   └── index.jsx               # ES3 ExtendScript engine (vectors, TIL GCR, Pantone ICC, PlacedItem relink, preflight)
├── scripts/                    # macOS & Windows installers (auto-builds C++20 core)
├── tests/                      # Node.js tests, no packages needed
│   ├── curve-math.test.mjs
│   ├── acv-codec.test.mjs
│   ├── raster-engine.test.mjs
│   ├── native-core.test.mjs    # C++ and JavaScript engines give the same pixels
│   ├── illustrator-host.test.mjs
│   └── support/                # Stand-ins for Illustrator and the browser
├── CHANGELOG.md
└── llms.txt                    # Machine-readable project specification
```

## Building & Testing

```bash
# Build & test the C++20 native core, then time it
make -C core all test
bin/tinta-core bench

# Run the JavaScript tests (Node.js 20 or later)
node --test
```

The native core is optional. Without it, or when the installed binary is from another version, the panel grades photos with the same math in JavaScript.

## License

MIT © [artofufuk](https://github.com/artofufuk)
