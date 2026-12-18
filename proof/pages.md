# Build and inspect the site

- The Hedge site is generated, with one HTML file for each route. No built
  file is in the repository. `bun scripts/build-page.ts` writes the site to
  `site/`, which git ignores, and the Pages workflow builds it on each push to
  `main`. After you change a `pack.json`, `src/catalog.json`, or `page/`, build the
  site and look at each route in a browser. The lessons are left out unless
  you download the `lessons` release with
  `gh release download lessons --dir lessons/media` and add
  `--lesson-media lessons/media`.
