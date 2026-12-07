<p align="center"><img src="icon.svg" width="96" alt="File Light icon"></p>

# File Light for DSM

> **Install from the package source:** [mattcarvercom.github.io/packages](https://mattcarvercom.github.io/packages/) has the setup steps and every package, with update notices in Package Center.

A disk usage map for the DSM 7 desktop, in the spirit of Filelight and Baobab. Concentric rings show which folders take the space; the list beside them gives exact sizes. Click a folder to zoom in.

![File Light showing all shared folders](docs/file-light-window.png)

- **Rings and a legend.** The chart shows four levels at once. The percent bar in front of each folder uses the same color as its ring, so you can match rows to rings without hovering. Hover a ring for its name, size and share.
- **A tree that sorts and resizes.** Click Folder, Size, Contents or Modified to sort (click again to reverse). Drag the thin grip on a column's left edge to resize it, and drag the divider between the list and the chart. Your choices are remembered in the browser.
- **Zoom.** Double-click a row, click a ring, or use the breadcrumb and the back arrow. Click the middle of the chart to go up a level. The chevrons expand folders in place.
- **Right-click** a row or ring for **Open in File Station**, **Copy path** and **Copy full path** (the volume path, handy over SSH).
- **A status bar that says what is happening.** While scanning: how many folders are measured and items listed, and for how long. When finished: the totals and how long it took.
- **Rescan or stop.** The refresh icon spins while a scan runs; click it again to stop and keep what was found so far.
- **Follows DSM's own look.** Colors, text color and font come from the DSM window, never from the browser's dark setting, so a light DSM stays light and themes that restyle DSM windows are followed. With the [Dark Filter](https://github.com/mattcarvercom/dark-filter-spk) package the page darkens with the rest of DSM and the rings keep their colors.
- **No service, no root, no extra permissions.** The package is one static page in a DSM window. It reads sizes through File Station's own WebAPI (`SYNO.FileStation.List` and `SYNO.FileStation.DirSize`) with your browser session, so it shows exactly what the signed-in account may see. There is nothing to start, stop or authorise.
- **One package for every CPU** (DSM 7.2 and later).

## Requirements

DSM 7.2 or later with File Station installed (a standard DSM package). Tested on DSM 7.4 only.

## Install

### From Package Center (recommended)

Add the package source once and DSM offers new versions as updates:

1. In DSM open **Package Center > Settings > Package Sources** and choose **Add**.
2. Name it anything and enter `https://mattcarvercom.github.io/packages/index.json`. It must be the `index.json` address.
3. In the same Settings window, **Trust level** must allow publishers other than Synology.
4. Open **Community**, find **File Light** and choose **Install**. DSM warns that the package is not from Synology; that is expected for every package that is not.

The source also carries the other DSM packages from this account. How it works: [mattcarvercom/packages](https://github.com/mattcarvercom/packages).

### Manual install

Download the `.spk` from [Releases](https://github.com/mattcarvercom/file-light-spk/releases) (the `SHA256SUMS` file is next to it), then Package Center > **Manual Install** and leave **Run after installation** ticked. The package must be running: a stopped package hides its menu entry. Open **File Light** from the DSM main menu.

## Limits

- It sees shared folders only, as File Station does. System folders such as `@appdata`, `@docker` and snapshots are not visible to any package that does not run as root.
- Sizes are logical file sizes as File Station reports them, shown in kB, MB and GB (1000-based). Btrfs snapshots and shared extents are not accounted for.
- A share whose folder lies inside another share (for example `home` inside `homes`) is listed but counted once in the totals and the chart.
- **Read-only.** It never deletes, moves or renames anything. Use File Station for that; the right-click menu opens it at the right folder.
- File Station measures one folder per request, so the first scan of a very large tree takes longer; only the rings on screen are measured.

## How it works

- `recipe/spk/file-light/src/web/` is a dependency-free page: HTML, CSS and one script. `src/app/file-light.js` shows it in a DSM window (an iframe, same origin).
- The script keeps a tree of folders. For the folder in view it lists each level with `SYNO.FileStation.List` and measures each subfolder with `SYNO.FileStation.DirSize` (a few requests at a time, newest first). Folders below one percent of the view are not opened further.
- The page reads the background color, text color and font of the DSM window it sits in and mixes its whole palette from them, then checks again every 1.5 seconds.
- Icons are Material Icons by Google (Apache License 2.0), inlined into the script. Nothing is fetched from the network.

## Privacy

The package makes no requests of its own beyond the File Station calls DSM answers, sends nothing to any third party and has no telemetry. Sort order, column widths and the divider position are kept in your browser's local storage.

## Build

The package is a [SynoCommunity spksrc](https://github.com/SynoCommunity/spksrc) recipe (`recipe/spk/file-light`). CI does exactly this; by hand you need Docker:

```sh
git clone https://github.com/SynoCommunity/spksrc && cd spksrc
git checkout <SPKSRC_REF from .github/workflows/build.yml>
cp -r ../file-light-spk/recipe/spk/file-light spk/
docker run --rm -v "$PWD:/spksrc" -w /spksrc/spk/file-light ghcr.io/synocommunity/spksrc:latest make arch-noarch-7.2
# -> packages/file-light_noarch-dsm72_<version>.spk
```

Pushing a tag like `v0.1.0-6` (`SPK_VERS-SPK_REV` in the Makefile) builds the package and publishes a release.

## License

MIT (see `LICENSE`). Icons: Material Icons by Google (Apache License 2.0).
