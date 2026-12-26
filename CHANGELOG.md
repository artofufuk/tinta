# Changelog

## Unreleased

### Colors that change

- CMYK vectors keep their ink build under temperature, tint, vibrance, saturation, hue, wheels, selective color and gradient map. Before, the first step of a slider moved the whole neutral part of a color into K.
- Ink amounts below 0.1% stay that small. Before, they could come out as up to 100%.
- Vector colors with a 5% step curve are always whole 5% steps.
- Gray objects follow RGB curves in the right direction, and temperature, wheels, selective color and gradient map now reach them.
- Luminosity Curve Only works on vectors as it does on photos.
- Vectors and photos run the effects in the same order, so the same settings give the same color.
- Photos under a Total Ink Limit use the same two-stage reduction as vectors.
- Film grain in the live preview is as strong as in the full-resolution result.
- The native core matches the JavaScript engine: black and white mixer, split toning, halation before selective color and gradient map, and a gradient map at 0% mix.

### Fixed

- The native core is found inside Illustrator. The panel used to look for it at an encoded `file://` address and always fell back to JavaScript.
- Selecting another object of the same kind updates the panel, which could go on grading the earlier object.
- A new scan during a live preview keeps the original colors and photos, so Cancel restores them and no curve is applied twice.
- Text with several colors keeps them.
- A photo keeps its size and rotation while a preview with fewer pixels is linked.
- A document no longer stays linked to a temporary preview after OK.
- All selected photos are graded. The first ones were skipped when more than six were selected.
- A commit no longer replaces an existing `_tinta.png` that another object may link to.
- A photo that cannot be written no longer blocks the live preview.
- Values below zero are clamped in ExtendScript, which reads nested conditionals from the left.
- Global process swatches are not listed as Pantone plates.
- Saving the palette again adds no second group and no duplicate swatches.
- Damaged `.acv` and `.tinta.json` files are refused, and channels missing from a file no longer share one curve.
- `.acv` export stays within the 19 points Photoshop accepts.
- On Windows the native core reads and writes pixels in binary mode, the installer builds it, and CMake puts it where the panel looks.

### Faster

- The native core grades photos row by row in vectorized stages and encodes the PNG itself, on all processor cores.
- Vector colors that occur more than once are computed once, and unchanged objects are not written.

### Development

- The C++ tests stay active in release builds and run through CTest.
- New tests cover the Illustrator host script, the photo engine, the `.acv` codec, and the agreement of both engines.
