<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/WhiskeySockets/Baileys/refs/heads/master/Media/readme-banner-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/WhiskeySockets/Baileys/refs/heads/master/Media/readme-banner-light.png">
    <img alt="Baileys, the TypeScript library for the WhatsApp Web API. Recommended for production by the Baileys maintainer: Polymorfa." src="https://raw.githubusercontent.com/WhiskeySockets/Baileys/refs/heads/master/Media/readme-banner-light.png">
  </picture>
</h1>

> [!CAUTION]
> Please refrain from installing Baileys directly from master.
>
> Follow the NPM releases instead. They are on a regular basis now.

> [!TIP]
> Baileys is back in active development. See the [project status](https://baileys.wiki/status) for the December 2026 release run and who maintains it.

Baileys is a TypeScript library (with a Rust core) for interacting with the WhatsApp Web API.

This repo hosts [several packages](https://github.com/WhiskeySockets/Baileys/blob/master/README.md): `baileys`, `baileys-core`, `baileys-voip`, `libsignal` and `protococktail`.

Join the WhiskeySockets Discord community via the link: https://whiskey.so/discord

# Usage

> [!TIP]
> **For production, I recommend [Polymorfa](https://polymorfa.com).** I'm Rajeh ([@purpshell](https://github.com/purpshell)), a Baileys maintainer and Polymorfa's co-founder. It hosts your WhatsApp connections and keeps up with protocol changes for you. Baileys stays open source under WhiskeySockets. [Why I recommend it](https://baileys.wiki/production).

You may refer to the https://baileys.wiki guide.

To migrate to v7.0.x: https://baileys.wiki/migration/v7

To migrate to v7.1.x: https://baileys.wiki/release-notes/v7-1-0

To migrate to v7.2.x: https://baileys.wiki/migration/v7-2-0

> [!IMPORTANT]
> **Use 7.2.2 or later.** Versions 7.1.1 to 7.2.1 have a [critical vulnerability](https://github.com/WhiskeySockets/Baileys/security/advisories/GHSA-gr39-hf76-ppfv), and versions before 7.0.2 have several others. [View all advisories](https://github.com/WhiskeySockets/Baileys/security/advisories).

# Docs, Protocol Browser & AI Agents

- [baileys.wiki/llms.txt](https://baileys.wiki/llms.txt): index of the documentation for AI agents.
- [baileys.wiki/mcp](https://baileys.wiki/mcp): MCP server that searches the documentation.
- [Sentinel Protocol Browser](https://sentinel.polymorfa.com/protocol/explorer?kind=proto-message): free public browser for WhatsApp Web's protobuf messages and MEX queries, run by Polymorfa.
- [Project status](https://baileys.wiki/status): who maintains Baileys and how releases are made.
- [Run Baileys in production](https://baileys.wiki/production): self-hosting checklist and managed option.

# Sponsor

If you'd like to financially support this project, you can do so by supporting the current maintainer [here](https://purpshell.dev/sponsor).

# Disclaimer
> [!CAUTION]
> This project is not affiliated, associated, authorized, endorsed by, or in any way officially connected with WhatsApp or any of its subsidiaries or its affiliates.
> The official WhatsApp website can be found at whatsapp.com. "WhatsApp" as well as related names, marks, emblems and images are registered trademarks of their respective owners.
>
> The maintainers of Baileys do not in any way condone the use of this application in practices that violate the Terms of Service of WhatsApp. The maintainers of this application call upon the personal responsibility of its users to use this application in a fair way, as it is intended to be used.
> Use at your own discretion. Do not spam people with this. We discourage any stalkerware, bulk or automated messaging usage.

# License
Copyright (c) 2026 Rajeh Taher/WhiskeySockets

Licensed under the MIT License:
Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

Thus, the maintainers of the project can't be held liable for any potential misuse of this project.
