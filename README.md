# PeerMindful server

Source code of the PeerMindful API (`apps/api`) and the packages it links (`packages/contracts`, `packages/intelligence`, `packages/astro-engine`). It is published under the GNU Affero General Public License v3.0 (see `LICENSE`) because personal timing uses the Swiss Ephemeris (`swisseph3`, AGPL-3.0) by Astrodienst.

The Android and web apps are separate programs that talk to this server over its HTTP API and are not part of this repository.

## Build and test

Node 24 and pnpm 11 are needed.

    pnpm install
    pnpm build
    pnpm test

Configuration is read from environment variables; see `apps/api/.env.example`. No keys or member data are in this repository.

Contact: contact@peermindful.com
