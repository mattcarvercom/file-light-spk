<p align="center"><img src="icon.svg" width="96" alt="File Light icon"></p>

# File Light for DSM

A disk usage map for the DSM desktop, in the spirit of Filelight. Concentric rings show which folders take the space. Click a folder to zoom in, click the middle to go back up, and read exact sizes in the list beside the chart.

- **No service, no root.** The package is one static page in a DSM window. It reads sizes through File Station's own WebAPI (`SYNO.FileStation.List` and `SYNO.FileStation.DirSize`) with your browser session, so you see exactly what the signed-in account may see. There is nothing to start, stop or authorise.
- **Lazy scanning.** Only the rings on screen are measured; folders are opened one level further when they are a meaningful share of the view.
- **One package for every CPU** (DSM 7.2 and later).

## Limits

- It sees shared folders only, as File Station does. System folders such as `@appdata`, `@docker` and snapshots are not visible to any non-root package.
- Sizes are logical file sizes, as File Station reports them. Btrfs snapshots and shared extents are not accounted for.
- Read-only: it never deletes, moves or renames anything. Use File Station for that.
- Needs File Station installed (it is a standard DSM package).

## Build

Same as the other `*-spk` packages: a SynoCommunity spksrc recipe in `recipe/spk/file-light`.

```sh
git clone https://github.com/SynoCommunity/spksrc && cd spksrc
git checkout <SPKSRC_REF from .github/workflows/build.yml>
cp -r ../file-light-spk/recipe/spk/file-light spk/
docker run --rm -v "$PWD:/spksrc" -w /spksrc/spk/file-light ghcr.io/synocommunity/spksrc:latest make arch-noarch-7.2
# -> packages/file-light_noarch-dsm72_<version>.spk
```

## License

MIT (see `LICENSE`).

Icons: Material Icons by Google (Apache License 2.0), inlined in the page.
