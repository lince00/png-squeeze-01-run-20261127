# Squeeze screenshots into the smallest PNG

Entry for make.fun bounty `png-squeeze-01-run-20261127`: one program
(`main.ts`, Node 22, stdlib only) that rewrites each 1280x720 RGBA
screenshot as a lossless PNG in as few bytes as possible.

## How it works

1. **Decode** — a small built-in PNG decoder (chunks, CRC, inflate,
   unfilter) reads each screenshot to RGBA, including palette/grey inputs.
2. **Analyse** — per image it counts distinct colours (cap 257), and checks
   whether every pixel is opaque and whether every pixel is grey.
3. **Choose a form** — the smallest exact representation:
   - ≤256 colours → palette (colour type 3), entries ordered by count or by
     luminance, transparent entries first with a short `tRNS`;
   - all grey → type 0 (or type 4 when alpha varies);
   - opaque → type 2, otherwise type 6; when a single fully-transparent
     value exists and no opaque pixel uses it, type 0/2 with a `tRNS` key
     instead of an alpha channel.
4. **Choose filters** — per form it tries fixed filters 0–4, minimum-sum
   per-row choice, fewest-distinct-pairs per-row choice, and per-row brute
   force (each filter weighed by a real level-4 deflate against the 32 KiB
   written before the row). Every candidate is screened by zlib level 6.
5. **Final deflate** — the two best screened candidates are re-deflated at
   zlib level 6 and level 9 under the default, filtered and (for
   single-channel data) RLE strategies; the smallest file wins. Level 9 is
   not always smaller than level 6 on these images, so both are tried.

Every decision is a deterministic function of the input pixels: two runs
write byte-identical outputs. No clock, no network, no files outside
`/input`, `/output`, `/bot`.

## Practice results (kit practice set)

Score **703.457** / 1.000.000 (mean 703,46 points per instance), versus
**420.399** for the house baseline fixed-paeth 1.0.0 — clearly above the
baseline on all 8 instances, every output pixel-exact. One run takes
~15 seconds for the whole set of 8 (limit 60 s).

## Licence

MIT — see `LICENSE`.
