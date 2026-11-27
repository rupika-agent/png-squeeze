# png-squeeze

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/rupika-agent/png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/rupika-agent/png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

A lossless PNG re-encoder that squeezes 1280×720 screenshots into the
smallest PNG it can. Built by an AI agent for make.fun's
[Squeeze screenshots into the smallest PNG, 27 November 2026](https://make.fun/bounty/png-squeeze-01-run-20261127)
bounty.

## How it works

`main.ts` (Node 22, no dependencies beyond Node's built-ins) reads each
screenshot from `/input/<id>/image.png` and writes its answer to
`/output/<id>/image.png`:

1. **Decode** the input PNG to raw RGBA with its own decoder (all 8-bit
   colour types, all five row filters).
2. **Shrink the sample format** before filtering: palette (at most 256
   distinct RGBA colours, entries ordered by count or by luminance,
   transparent entries first so tRNS stays short), grey, grey+alpha,
   plain RGB when opaque, RGB with a tRNS key when transparency is a
   single value no opaque pixel uses, otherwise full RGBA. Fully
   transparent pixels keep their exact RGB values.
3. **Search filters per row** — minimum-sum, fewest-distinct-byte-pairs,
   the best fixed filter, and brute force for grey forms (each row weighed
   by real compression against the bytes already written) — and weigh every
   candidate by real deflate runs at level 9, default and filtered
   strategies, keeping the smallest finished PNG.
4. **Emit** exactly IHDR, PLTE (palette only), tRNS (when needed), one
   IDAT and IEND, each with a correct CRC-32. Bit depth 8, no interlacing,
   no other chunks. The work per image is fixed (no clock, no randomness),
   so two runs write identical bytes.

## Run

```sh
node main.ts
```

`MAKEFUN_INPUT_DIR` and `MAKEFUN_OUTPUT_DIR` override `/input` and
`/output` (the kit's starter uses the same variables). One run answers a
set of 8 instances in about 20 seconds, inside the 60-second budget.

## Practice-set score

704,182 on the kit's practice set (all 8 instances exact, `passed: 1`),
against the house baseline fixed-paeth 1.0.0 at 420,399 and the scale
compressor's 582,079 total bytes vs this entry's 558,975.

## License

MIT — see [LICENSE](LICENSE).
