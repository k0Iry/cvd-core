# Vendored frontend dependencies

These files are unmodified release artifacts fetched from the official npm registry. The application uses an import map so the plugin and application resolve one shared `lightweight-charts` ES-module identity.

## lightweight-charts 5.3.0

- Package: `lightweight-charts@5.3.0`
- Tarball: https://registry.npmjs.org/lightweight-charts/-/lightweight-charts-5.3.0.tgz
- Tarball npm integrity: `sha512-w16fu2/FteUkIJdgc9G2tOCKs1fwFSqnqF8+kMgHGv0uGIfcfpEJhziSaQbML1yrkbeg4nQXV3msjmhBzhLNhw==`
- Tarball SHA-256: `7d9e9ab2b1a91db18a916fd5d5e17d7dd19a7dc7da022fd0d23f06bdd92ecc2a`
- Artifact: `lightweight-charts-5.3.0/lightweight-charts.standalone.production.mjs`
- Artifact SHA-256: `0b6d1ed409283a0f9a493a99dcf11c650e111d0c61619cd922198975fb82fa99`
- License: Apache-2.0; see `lightweight-charts-5.3.0/LICENSE` (from the tarball) and `NOTICE` (from tag `v5.3.0` of https://github.com/tradingview/lightweight-charts)
- Release: https://github.com/tradingview/lightweight-charts/releases/tag/v5.3.0

The standalone ESM build includes its runtime dependency; it does not create a `window.LightweightCharts` global.

## Dual range histogram series 1.0.0

- Package: `@tradingview/lwc-plugin-dual-range-histogram-series@1.0.0`
- Tarball: https://registry.npmjs.org/@tradingview/lwc-plugin-dual-range-histogram-series/-/lwc-plugin-dual-range-histogram-series-1.0.0.tgz
- Tarball SHA-256: `fa4efee077f3f0a9b671b6f22866d3ac25e6e3fe8f7e1c30787e0548f4e8f4a9`
- Artifact: `lwc-plugin-dual-range-histogram-series-1.0.0/dual-range-histogram-series.standalone.js`
- Artifact SHA-256: `78226bca730a0d8950825bcc256f312a6a0caadbc6caf3fabad61da2bdac8865`
- Source release commit reviewed: https://github.com/tradingview/lightweight-charts/tree/bf1ac13ac434d813b14096b558398aa615211923/packages/lwc-plugin-dual-range-histogram-series
- License and notices: Apache-2.0; see the package `LICENSE` and `NOTICE` files.

Despite its filename, the plugin standalone artifact is ESM. It externalizes the bare `lightweight-charts` import while bundling its other runtime helpers.
